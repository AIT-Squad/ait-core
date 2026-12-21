import { createHash } from "node:crypto";

import {
  hashIndexedRevisions,
  hashSnapshot,
  SpecsSnapshotSchema,
  SpecsChunkSchema,
  SpecsEdgeSchema,
  SpecsNodeFactSchema,
  SpecsArtifactBindingSchema,
  SpecsContinuationOriginSchema,
  SpecsSelectedRetirementSourceSchema,
} from "../doc-model/schemas.js";
import type { GenerationReadSelection, IndexedView, RetirementSource, SelectedGenerationView, Specs } from "../doc-model/schemas.js";
import {
  createChunkReader,
  parseSpecDocument,
  readContractOccurrences,
  readNamedContractSections,
  type ChunkReader,
  type ContractOccurrence,
  type ContractMarkdownSection,
  type NamedContractSection,
} from "../doc-model/chunk-parser.js";
import { normalizePath } from "../foundation/paths.js";
import type { Scope } from "../new-model/codegen.js";
import type * as Protocol from "../protocol/types.js";
import { namedContractTypeAlias, resolveArtifact } from "../specgraph/model.js";
import { artifactOwnerKind, directArtifactFacts, verifyContinuationOwnership } from "../specgraph/model-queries.js";
import {
  queryConfirmedImpact,
  type ConfirmedImpactBatch,
  type ConfirmedImpactGraph,
  type ConfirmedImpactTarget,
} from "../specgraph/queries.js";
import { normalizeTargetFile } from "../new-model/validator.js";

export type Profile =
  | "prd-discussion"
  | "design-discussion"
  | "generation"
  | "interface-review";

type PrdChunkIdentity = Pick<Specs.Chunk, "id" | "file" | "layer" | "source">;
type MigrationPrdSource = Omit<Specs.Chunk, "content">;
type MigrationPrdMaterial = ReadonlyMap<Protocol.ChunkId, MigrationPrdSource | Specs.Chunk>;

interface PrdChange<Chunk extends PrdChunkIdentity = Specs.Chunk> {
  chunk: Protocol.ChunkId;
  before: Chunk | null;
  after: Chunk;
  confirmationId: string;
  batchId: string;
}

interface NavigationGraph {
  nodes: readonly Specs.NodeFact[];
  edges: readonly Specs.Edge[];
  artifacts?: readonly Specs.ArtifactBinding[];
}

export interface ResolveInput {
  owner?: Protocol.ChunkId;
  prdChanges?: readonly PrdChange[];
  current: Specs.Snapshot;
  before?: Specs.Snapshot;
  navigation?: { current: NavigationGraph; before?: NavigationGraph };
  profile: Profile;
  target: Protocol.SpecFile;
  scope?: Scope extends infer T ? T extends { kind: "prd" } ? T : T & { originId?: string } : never;
  artifactAction?: "write" | "delete";
  includeChunks?: Protocol.ChunkId[];
}

/** Package-internal reuse during one synchronous context assembly. */
export interface SourceResolver {
  resolve(input: SourcesRequest): Protocol.Result<Bundle>;
}

type CorrectionSourceGraph = Omit<RetirementSource, "documents" | "chunks"> & {
  chunks: Omit<Specs.Chunk, "content">[];
};

/** The actual pre-change rows of an effective same-version TDD correction. */
export interface CorrectedTestBefore {
  batchId: string;
  revision: Specs.SemanticRevision;
  graph: CorrectionSourceGraph;
  material?: Pick<RetirementSource, "documents" | "chunks">;
}

export interface GenerationReadInput {
  mode: "generation-selection";
  view: IndexedView;
  owner: Protocol.ChunkId;
  target: Protocol.SpecFile;
  prdChanges: NonNullable<ResolveInput["prdChanges"]>;
  artifactAction?: "write" | "delete";
  /** When present, the returned selection consists of files from this old graph. */
  correctionBefore?: CorrectedTestBefore;
}

/** File-level selection is retained by the layer coordinator for discussion and apply. */
export type SourcesRequest = Omit<ResolveInput, "current" | "before"> & {
  discussionTargets?: readonly Protocol.ChunkId[];
};

export type SourceView = "before" | "current";
export type SourceProjection = "content" | "public-interface" | "document";
export type SourceRole =
  | "requirement"
  | "ancestor"
  | "target"
  | "dependency"
  | "type"
  | "test";

export interface Item {
  key: string;
  view: SourceView;
  source: Protocol.Source;
  projection: SourceProjection;
  coveredChunks: Protocol.Source[];
  text: string;
  origins: Protocol.ChunkId[];
  roles: SourceRole[];
  continuation?: { originId: string; status: "pending-origin" };
  /** UTF-8 ranges in the original complete chunk or public-interface body, according to projection. */
  ranges?: [startByte: number, endByte: number][];
}

export interface Bundle {
  items: Item[];
  edges: { view: SourceView; edge: Specs.Edge; continuation?: {
    originId: string; sourceVersion: Protocol.VersionRef; sourceRevision: Specs.SemanticRevision;
  } }[];
  fingerprint: Protocol.Sha256;
  pendingOrigins?: Specs.ContinuationOrigin[];
  retirementSource?: Specs.SelectedRetirementSource;
}

export interface Materialized {
  content: string;
  bytes: number;
  sha256: Protocol.Sha256;
}

export interface ModelInputSource<Role extends string = string> {
  id: string;
  view: SourceView;
  roles: readonly Role[];
  text: string | null;
  preserveWhole?: boolean;
}

export interface ModelInput<Role extends string = string> {
  mode: "model-input";
  text: string;
  sources: { id: string; view: SourceView; roles: Role[]; ranges: [startByte: number, endByte: number][] }[];
}

interface ModelInputInterval {
  start: number;
  end: number;
}

interface ModelInputMatch extends ModelInputInterval {
  source: ModelInputPlan;
  sourceStart: number;
  rangeCount: number;
}

interface ModelInputPlan {
  index: number;
  priority: number;
  content: Buffer;
  label: string;
  matches: ModelInputMatch[];
  retained: ModelInputInterval[];
  wholeSource?: ModelInputPlan;
}

interface ModelInputExcerpt extends ModelInputInterval {
  plan: ModelInputPlan;
  containsWholeSource?: true;
}

interface ModelInputOutputRange extends ModelInputInterval {
  outputStart: number;
}

function modelInputIntervalAt(intervals: readonly ModelInputInterval[], start: number): number {
  let low = 0;
  let high = intervals.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (intervals[middle]!.end <= start) low = middle + 1;
    else high = middle;
  }
  return low;
}

function modelInputRangeCount(plan: ModelInputPlan, start: number, end: number): number {
  let count = 0;
  let cursor = start;
  for (let index = modelInputIntervalAt(plan.matches, start); index < plan.matches.length; index += 1) {
    const match = plan.matches[index]!;
    if (match.start >= end) break;
    if (cursor < match.start) count += 1;
    count += match.rangeCount;
    cursor = match.end;
  }
  return count + Number(cursor < end);
}

function retainModelInputInterval(intervals: ModelInputInterval[], { start, end }: ModelInputInterval): void {
  const first = modelInputIntervalAt(intervals, start);
  let next = first;
  while (next < intervals.length && intervals[next]!.start < end) {
    start = Math.min(start, intervals[next]!.start);
    end = Math.max(end, intervals[next]!.end);
    next += 1;
  }
  intervals.splice(first, next - first, { start, end });
}

function modelInputLines(plan: ModelInputPlan, text: string, analysis: ContractAnalysis): (ModelInputInterval & { text: string })[] {
  const { content } = plan;
  const lines: (ModelInputInterval & { text: string })[] = [];
  const contracts = analysis.of(text).namedSections();
  if (!contracts.ok) throw new TypeError(contracts.error);
  const sections = contracts.data.map(({ startByte, endByte }) => ({ startByte, endByte,
    sha256: sha256(content.subarray(startByte, endByte)) }));
  let sectionIndex = 0;
  const append = (start: number, end: number): void => {
    while (sectionIndex < sections.length && sections[sectionIndex]!.endByte <= start) sectionIndex += 1;
    const section = sections[sectionIndex];
    const line = content.toString("utf8", start, end);
    // Avoid cutting a changed named clause into common individual lines.
    const key = section !== undefined && section.startByte < end
      ? JSON.stringify([line, section.sha256]) : line;
    lines.push({ start, end, text: key });
  };
  let start = 0;
  for (let i = 0; i < content.length; i += 1) {
    const byte = content[i];
    if (byte !== 10 && byte !== 13) continue;
    if (byte === 13 && content[i + 1] === 10) i += 1;
    const end = i + 1;
    append(start, end);
    start = end;
  }
  if (start < content.length) append(start, content.length);
  return lines;
}

/** Collect runs across the two views of the same source, including their exact line endings. */
function modelInputCommonRuns(left: ModelInputPlan, right: ModelInputPlan,
  previous: ReturnType<typeof modelInputLines>, next: ReturnType<typeof modelInputLines>): ModelInputExcerpt[][] {
  const byText = new Map<string, number>();
  for (const [i, { text }] of previous.entries()) if (!byText.has(text)) byText.set(text, i);
  const runs: ModelInputExcerpt[][] = [];
  for (let cursor = 0; cursor < next.length;) {
    const first = next[cursor]!;
    const match = byText.get(first.text);
    if (match === undefined) {
      cursor += 1;
      continue;
    }
    let count = 1;
    while (next[cursor + count] !== undefined && next[cursor + count]!.text === previous[match + count]?.text) count += 1;
    runs.push([
      { plan: left, start: previous[match]!.start, end: previous[match + count - 1]!.end },
      { plan: right, start: first.start, end: next[cursor + count - 1]!.end },
    ]);
    cursor += count;
  }
  return runs;
}

const MODEL_INPUT_EXAMPLE_HEADING = /(?:示例|样例|例子|反例|\b(?:examples?|samples?|counterexamples?|usage)\b)/iu;
const MODEL_INPUT_EXAMPLE_START = /^(?:(?:(?:本地|调用|使用|测试|典型|最小)\s*)?(?:示例|样例|例子|反例|例如|比如)|(?:(?:local|cli|node|test|worked)\s+)?(?:examples?|samples?|counterexamples?|usage|for example)\b)/iu;
const MODEL_INPUT_NON_PROSE = /^(?:[ \t#<>]|[-+*](?:[ \t]|$)|\d{1,9}[.)](?:[ \t]|$)|[-=*_]{2,}[ \t]*$|\[[^\]]+\]:)/u;

function indexModelInputParagraphs(
  index: Map<string, ModelInputExcerpt[]>,
  plan: ModelInputPlan,
  text: ContractText,
  contractSpans: readonly ModelInputInterval[],
  occurrences: readonly (ContractOccurrence | ContractMarkdownSection)[],
): void {
  const named = text.namedSections();
  if (!named.ok) throw new TypeError(named.error);
  const protectedSpans = [...contractSpans];
  for (const { startByte, endByte } of named.data) {
    retainModelInputInterval(protectedSpans, { start: startByte, end: endByte });
  }
  for (const occurrence of occurrences) {
    if (occurrence.kind === "section" && MODEL_INPUT_EXAMPLE_HEADING.test(occurrence.title)) {
      retainModelInputInterval(protectedSpans, { start: occurrence.startByte, end: occurrence.endByte });
    }
  }

  const prose = contractProseLines(text.text, "prose")[Symbol.iterator]();
  let start = 0;
  let end = 0;
  let plain = true;
  let inComment = false;
  let localExample = false;
  const appendParagraph = (): void => {
    if (!plain || start === end) return;
    const protectedSpan = protectedSpans[modelInputIntervalAt(protectedSpans, start)];
    if (protectedSpan !== undefined && protectedSpan.start < end) return;
    // Input strings have already been checked for lossless UTF-8 encoding.
    // The exact original line endings are part of the map key and the ranges.
    addMapValue(index, plan.content.toString("utf8", start, end), { plan, start, end });
  };

  for (const match of text.text.matchAll(/([^\r\n]*)(?:\r\n|[\r\n]|$)/gu)) {
    const [raw, line = ""] = match;
    if (raw === "") break;
    const visible = prose.next().value;
    const endByte = end + Buffer.byteLength(raw, "utf8");
    if (/^[ \t]*$/u.test(line)) {
      appendParagraph();
      start = endByte;
      plain = true;
    } else {
      if (!inComment && visible !== "") {
        if (/^ {0,3}#{1,6}(?:[ \t]|$)/u.test(line)) localExample = false;
        if (MODEL_INPUT_EXAMPLE_START.test(line.replace(/^[ \t*_]+/u, ""))) localExample = true;
      }
      plain &&= visible !== "" && !inComment && !localExample && !MODEL_INPUT_NON_PROSE.test(line) &&
        !line.includes("|") && !line.includes("<!--") && !line.includes("-->");
      if (inComment || visible !== "") {
        const opening = line.lastIndexOf("<!--");
        const closing = line.lastIndexOf("-->");
        if (opening !== closing) inComment = opening > closing;
      }
    }
    end = endByte;
  }
  appendParagraph();
}

/** The resolver labels separate projections with their original chunk and file. */
function modelInputOrigin(id: string): { chunk: string; file?: string; original?: string; document: boolean } {
  const projection = /^(.*?) \(((?:prd|fsd|tdd)\/.+\.md), (content|public-interface|document)\)(?: \[original ([^\]]+)\])?$/u.exec(id);
  return projection === null ? { chunk: id, document: false } :
    { chunk: projection[1]!, file: projection[2]!, document: projection[3] === "document",
      ...(projection[4] === undefined ? {} : { original: projection[4] }) };
}

/** Reuse a shorter projection of an actual declaration inside its own source. */
function modelInputContainedContracts(plans: readonly ModelInputPlan[], input: readonly ModelInputSource[],
  analysis: ContractAnalysis): ModelInputExcerpt[][] {
  const donors = new Map<string, ModelInputExcerpt[]>();
  const groups: ModelInputExcerpt[][] = [];
  for (const plan of plans) {
    if (plan.wholeSource !== undefined || plan.content.length === 0) continue;
    const source = input[plan.index]!;
    const origin = modelInputOrigin(source.id);
    const key = (chunk: string): string => JSON.stringify([source.view, origin.original ?? null, origin.file ?? null, chunk]);
    const text = source.text!;
    if (plan.priority === 2 && !text.split(/\r\n|[\r\n]/u).some((line) => MODEL_INPUT_EXAMPLE_START.test(line.trimStart()))) {
      for (const donor of donors.get(key(origin.chunk)) ?? []) {
        const bytes = donor.plan.content;
        if (bytes.length <= plan.content.length || donor.end - donor.start < plan.content.length) continue;
        const parsed = analysis.of(input[donor.plan.index]!.text!).occurrences();
        if (!parsed.ok) throw new TypeError(parsed.error);
        let start = bytes.indexOf(plan.content, donor.start);
        while (start >= 0 && start + plan.content.length <= donor.end) {
          const end = start + plan.content.length;
          const lineStart = start === 0 || bytes[start - 1] === 10 || (bytes[start - 1] === 13 && bytes[start] !== 10);
          const lineEnd = end === bytes.length || bytes[end - 1] === 10 || (bytes[end - 1] === 13 && bytes[end] !== 10);
          if (lineStart && lineEnd) {
            const contracts = parsed.data.filter((entry) => entry.kind !== "section" && entry.startByte < end && start < entry.endByte);
            const examples = parsed.data.some((entry) => entry.kind === "section" && entry.startByte < end && start < entry.endByte &&
              MODEL_INPUT_EXAMPLE_HEADING.test(entry.title));
            if (!examples && contracts.length > 0 && contracts.every(({ startByte, endByte }) =>
              start <= startByte && (endByte <= end || bytes.toString("utf8", end, endByte).trim() === ""))) {
              groups.push([{ plan: donor.plan, start, end, containsWholeSource: true },
                { plan, start: 0, end: plan.content.length }]);
              break;
            }
          }
          start = bytes.indexOf(plan.content, start + 1);
        }
      }
    }
    if (origin.file !== undefined && origin.document) {
      const parsed = parseSpecDocument({ file: origin.file, version: { kind: "baseline" }, content: text });
      if (parsed.ok) for (const { id, startByte, endByte } of parsed.data.document.chunks) {
        addMapValue(donors, key(id), { plan, start: startByte, end: endByte });
      }
    } else {
      addMapValue(donors, key(origin.chunk), { plan, start: 0, end: plan.content.length });
    }
  }
  return groups;
}

function modelInputShareNote(source: ModelInputPlan, start: number, length: number): string {
  return "\n\n> #" + (source.index + 1) + " [" + start + "," + (start + length) + ")\n\n";
}

/** Construct the model text and keep ordered, byte-exact provenance for each source. */
export function buildModelInput<Role extends string>(input: readonly ModelInputSource<Role>[]): ModelInput<Role> {
  const analysis = new ContractAnalysis();
  const plans = input.map((source, index): ModelInputPlan => {
    if (source.text !== null && hasUnpairedSurrogate(source.text)) {
      throw new TypeError("Model source " + source.id + " is not valid UTF-8 text.");
    }
    const preserve = source.preserveWhole ?? (source.view === "current" && source.roles.some((role) => role === "target"));
    const priority = preserve ? Number(source.view === "before") : 2;
    return { index, priority,
      content: Buffer.from(source.text ?? "", "utf8"),
      label: JSON.stringify(source.id) + " (" + source.view + ", source " + (index + 1) + ")",
      matches: [], retained: [] };
  });
  const renderOrder = [...plans].sort((a, b) => a.priority - b.priority);
  const preferred = (a: ModelInputPlan, b: ModelInputPlan): number => a.priority - b.priority ||
    b.content.length - a.content.length || Number(input[b.index]!.view === "current") - Number(input[a.index]!.view === "current") || a.index - b.index;
  const planningOrder = [...plans].sort(preferred);
  const contracts = new Map<string, ModelInputExcerpt[]>();
  const completeText = new Map<string, ModelInputExcerpt[]>();
  const paragraphs = new Map<string, ModelInputExcerpt[]>();
  const wholeContracts = new Map<string, ModelInputPlan>();
  const bySource = { before: new Map<string, ModelInputPlan[]>(), current: new Map<string, ModelInputPlan[]>() };
  const contractSpans = new Map<ModelInputPlan, ModelInputInterval[]>();
  for (const plan of planningOrder) {
    const { text, id, view } = input[plan.index]!;
    if (text === null || text === "") continue;
    const wholeSource = wholeContracts.get(text);
    if (wholeSource !== undefined && plan.priority === 2 &&
      plan.content.length > Buffer.byteLength("> Same text as source " + (wholeSource.index + 1) + ".\n\n")) {
      plan.wholeSource = wholeSource;
      retainModelInputInterval(wholeSource.retained, { start: 0, end: wholeSource.content.length });
      continue;
    }
    addMapValue(bySource[view], id, plan);
    addMapValue(completeText, text, { plan, start: 0, end: plan.content.length });
    const analyzed = analysis.of(text);
    const read = analyzed.occurrences();
    if (!read.ok) throw new TypeError(read.error);
    const contractRanges = new Set<string>();
    const spans: ModelInputInterval[] = [];
    for (const { kind, startByte, endByte } of read.data) {
      if (kind === "section") continue;
      contractRanges.add(startByte + ":" + endByte);
      retainModelInputInterval(spans, { start: startByte, end: endByte });
    }
    contractSpans.set(plan, spans);
    if (plan.priority === 2) indexModelInputParagraphs(paragraphs, plan, analyzed, spans, read.data);
    if (contractRanges.size !== 0 && wholeSource === undefined) wholeContracts.set(text, plan);
    for (const occurrence of read.data) {
      const { kind, startByte: start, endByte: end } = occurrence;
      if (start >= end) continue;
      const value = plan.content.toString("utf8", start, end);
      const excerpt = { plan, start, end };
      if (kind === "section") {
        if (!contractRanges.has(start + ":" + end)) addMapValue(completeText, value, excerpt);
      } else {
        for (const symbol of new Set([occurrence.symbol, ...occurrence.aliases])) {
          addMapValue(contracts, JSON.stringify([kind, symbol, value]), excerpt);
        }
      }
    }
  }

  // A complete plain excerpt can occur within a larger source without a matching heading.
  const groups = [...contracts.values(), ...completeText.values()];
  for (const [i, plan] of planningOrder.entries()) {
    if (plan.priority < 2 || plan.wholeSource !== undefined ||
      plan.content.length === 0 || (contractSpans.get(plan)?.length ?? 0) > 0) continue;
    const whole = { plan, start: 0, end: plan.content.length };
    for (let earlier = 0; earlier < i; earlier += 1) {
      const source = planningOrder[earlier]!;
      if (source.wholeSource !== undefined || source.content.length <= plan.content.length) continue;
      const start = source.content.indexOf(plan.content);
      if (start < 0) continue;
      const enclosing = { plan: source, start, end: start + plan.content.length };
      const sourceSpans = contractSpans.get(source) ?? [];
      // Keep source identity when a plain excerpt overlaps a declaration.
      if ((sourceSpans[modelInputIntervalAt(sourceSpans, start)]?.start ?? enclosing.end) < enclosing.end) continue;
      groups.push([{ ...enclosing, containsWholeSource: true }, whole]);
    }
  }
  const lineCache = new Map<ModelInputPlan, ReturnType<typeof modelInputLines>>();
  const linesOf = (plan: ModelInputPlan): ReturnType<typeof modelInputLines> => {
    const lines = lineCache.get(plan) ?? modelInputLines(plan, input[plan.index]!.text!, analysis);
    lineCache.set(plan, lines);
    return lines;
  };
  for (const [id, before] of bySource.before) {
    for (const old of before) for (const current of bySource.current.get(id) ?? []) {
      if (old.priority < 2 && current.priority < 2) continue;
      const [left, right] = preferred(old, current) < 0 ? [old, current] : [current, old];
      for (const run of modelInputCommonRuns(left, right, linesOf(left), linesOf(right))) groups.push(run);
    }
  }

  const originalSize = plans.reduce((bytes, plan) => bytes + plan.content.length + Buffer.byteLength(plan.label) +
    Buffer.byteLength(input[plan.index]!.roles.join(", ")) + 32, 32);
  const rangeCost = 4 + 2 * String(originalSize).length;
  const width = ({ start, end }: ModelInputInterval): number => end - start;
  const overlapping = (spans: readonly ModelInputInterval[], start: number, end: number): boolean =>
    (spans[modelInputIntervalAt(spans, start)]?.start ?? end) < end;
  const planMatches = (candidates: readonly ModelInputExcerpt[][]): void => {
    for (const group of candidates.filter((group) => group.length > 1).sort((a, b) => width(b[0]!) - width(a[0]!))) {
      group.sort((a, b) => preferred(a.plan, b.plan) || a.start - b.start);
      let donor: ModelInputExcerpt | undefined;
      for (const excerpt of group) {
        const { plan, start, end } = excerpt;
        const alreadyShared = overlapping(plan.matches, start, end);
        if (!alreadyShared || excerpt.containsWholeSource) donor ??= excerpt;
        if (donor === undefined || alreadyShared || donor.plan === plan || plan.priority < 2 ||
          overlapping(plan.retained, start, end)) continue;
        const position = modelInputIntervalAt(plan.matches, start);
        const previous = plan.matches[position - 1];
        const next = plan.matches[position];
        const source = donor.plan;
        const sourceStart = donor.start;
        const length = end - start;
        const joinsPrevious = previous?.end === start && previous.source === source &&
          previous.sourceStart + width(previous) === sourceStart;
        const joinsNext = next?.start === end && next.source === source && sourceStart + length === next.sourceStart;
        const mergedStart = joinsPrevious ? previous.start : start;
        const mergedEnd = joinsNext ? next.end : end;
        const mergedSourceStart = joinsPrevious ? previous.sourceStart : sourceStart;
        const noteCost = (at: number, bytes: number): number => Buffer.byteLength(JSON.stringify(modelInputShareNote(source, at, bytes)), "utf8") - 2;
        const existingCost = (joinsPrevious ? noteCost(previous.sourceStart, width(previous)) : 0) +
          (joinsNext ? noteCost(next.sourceStart, width(next)) : 0);
        const rangeCount = modelInputRangeCount(source, mergedSourceStart, mergedSourceStart + mergedEnd - mergedStart);
        const gapStart = previous?.end ?? 0;
        const gapEnd = next?.start ?? plan.content.length;
        const extraRanges = rangeCount + Number(start > gapStart) + Number(end < gapEnd) - Number(gapStart < gapEnd) -
          (joinsPrevious ? previous.rangeCount : 0) - (joinsNext ? next.rangeCount : 0);
        const excerptCost = noteCost(mergedSourceStart, mergedEnd - mergedStart) - existingCost + extraRanges * rangeCost;
        if (length <= excerptCost) continue;
        plan.matches.splice(position - Number(joinsPrevious), Number(joinsPrevious) + Number(joinsNext),
          { source, sourceStart: mergedSourceStart, start: mergedStart, end: mergedEnd, rangeCount });
        retainModelInputInterval(source.retained, { start: sourceStart, end: sourceStart + length });
      }
    }
  };

  const render = (share: boolean): ModelInput<Role> => {
    const pieces: string[] = [];
    const ownRanges = plans.map((): ModelInputOutputRange[] => []);
    const emptyPositions = new Map<number, number>();
    let offset = 0;
    const append = (text: string): void => {
      pieces.push(text);
      offset += Buffer.byteLength(text, "utf8");
    };
    append("# AIT model input\n");
    if (share) append("\n> #N [a,b) means source N, original bytes a to b.\n");
    for (const plan of renderOrder) {
      const { roles, text } = input[plan.index]!;
      append("\n## " + plan.label + "\n\nRoles: " + (roles.join(", ") || "none") + "\n\n");
      if (plan.wholeSource !== undefined) {
        append("> Same text as source " + (plan.wholeSource.index + 1) + ".\n\n");
        continue;
      }
      if (text === null) append("Source absent.\n");
      else if (text === "") {
        emptyPositions.set(plan.index, offset);
        append("Source text is empty.\n");
      }
      let start = 0;
      const appendOriginal = (end: number): void => {
        if (start >= end) return;
        ownRanges[plan.index]!.push({ start, end, outputStart: offset });
        append(plan.content.toString("utf8", start, end));
      };
      for (const match of share ? plan.matches : []) {
        appendOriginal(match.start);
        append(modelInputShareNote(match.source, match.sourceStart, width(match)));
        start = match.end;
      }
      appendOriginal(plan.content.length);
      append("\n");
    }
    // Resolve source ranges in donor order, flattening shared and local bytes of containing sources.
    const material = [...ownRanges];
    if (share) for (const plan of planningOrder) {
      if (plan.matches.length === 0) continue;
      const own = ownRanges[plan.index]!;
      const ranges: ModelInputOutputRange[] = [];
      let ownIndex = 0;
      for (const match of plan.matches) {
        const local = own[ownIndex];
        if (local !== undefined && local.start < match.start) {
          ranges.push(local);
          ownIndex += 1;
        }
        const donor = material[match.source.index]!;
        const sourceEnd = match.sourceStart + width(match);
        for (let i = modelInputIntervalAt(donor, match.sourceStart); i < donor.length; i += 1) {
          const part = donor[i]!;
          if (part.start >= sourceEnd) break;
          const start = Math.max(part.start, match.sourceStart);
          const end = Math.min(part.end, sourceEnd);
          const targetStart = match.start + start - match.sourceStart;
          ranges.push({ start: targetStart, end: targetStart + end - start, outputStart: part.outputStart + start - part.start });
        }
      }
      const last = own[ownIndex];
      if (last !== undefined) ranges.push(last);
      material[plan.index] = ranges;
    }
    const sources = input.map(({ id, view, roles, text }, index) => {
      const plan = plans[index]!;
      const ranges: ModelInput<Role>["sources"][number]["ranges"] = material[plan.wholeSource?.index ?? index]!
        .map((part) => [part.outputStart, part.outputStart + width(part)]);
      if (text === "") {
        const emptyAt = emptyPositions.get(index)!;
        ranges.push([emptyAt, emptyAt]);
      }
      return { id, view, roles: [...roles], ranges };
    });
    return { mode: "model-input", text: pieces.join(""), sources };
  };

  const newGroups = [
    ...[...paragraphs.values()].filter((group) => group.some(({ plan }) => plan !== group[0]!.plan)),
    ...modelInputContainedContracts(planningOrder, input, analysis),
  ];
  const wholeRetained = newGroups.length === 0 ? [] : plans.map(({ retained }) => [...retained]);
  const bodyBytes = (model: ModelInput<Role>): number => Buffer.byteLength(model.text, "utf8");
  const deliveryBytes = (model: ModelInput<Role>): number => Buffer.byteLength(JSON.stringify(model), "utf8");

  // First choose the existing layout, including its fallback for unprofitable references.
  const unshared = render(false);
  planMatches(groups);
  let baseline = unshared;
  if (plans.some(({ matches }) => matches.length !== 0)) {
    const shared = render(true);
    if (bodyBytes(shared) <= bodyBytes(unshared) && deliveryBytes(shared) <= deliveryBytes(unshared)) baseline = shared;
  }
  if (newGroups.length === 0) return baseline;

  // Rank all candidates together so nested intervals compete only once. Measure the
  // resulting notes and range table against the layout we would have returned before.
  for (const plan of plans) {
    plan.matches = [];
    plan.retained = wholeRetained[plan.index]!;
  }
  planMatches([...groups, ...newGroups]);
  const shared = render(true);
  return bodyBytes(shared) < bodyBytes(baseline) && deliveryBytes(shared) < deliveryBytes(baseline) ? shared : baseline;
}

export interface ImpactInput {
  before: Specs.Snapshot;
  current: Specs.Snapshot;
  changed: Protocol.ChunkId[];
  changedEdges: { view: SourceView; edge: Specs.Edge }[];
}

export interface Impact {
  affected: {
    chunk: Protocol.ChunkId;
    origins: Protocol.ChunkId[];
    views: SourceView[];
  }[];
  reasons: {
    origin: Protocol.ChunkId;
    from: Protocol.ChunkId;
    to: Protocol.ChunkId;
    view: SourceView;
    relation: Protocol.Relation;
  }[];
  issues: Protocol.Issue[];
}

type PlainRecord = Record<string, unknown>;
type PrdProjection = "content" | "document" | "changes";

type MutableItem = Omit<Item, "origins" | "roles"> & {
  originSet: Set<Protocol.ChunkId>;
  roleSet: Set<SourceRole>;
};

interface SnapshotIndex {
  originalModuleEvidence?: true;
  artifactContinuation?: Protocol.Result<null>;
  correction?: {
    binding: Specs.ArtifactBinding;
    batch: Specs.ChangeBatch;
    files: ReadonlySet<Protocol.SpecFile>;
  };
  indexed?: {
    files: ReadonlyMap<Protocol.SpecFile, Protocol.Sha256>;
    ranges: ReadonlyMap<Protocol.ChunkId, Specs.ChunkRange>;
    sections: ReadonlyMap<Protocol.ChunkId, string>;
    history?: Specs.ChangeHistory | null;
    migrationPrd?: MigrationPrdMaterial;
    material?: string;
  };
  view: SourceView;
  snapshot: Specs.Snapshot;
  chunks: Map<Protocol.ChunkId, Specs.Chunk>;
  chunksByFile: Map<Protocol.SpecFile, Specs.Chunk[]>;
  documents: Map<Protocol.SpecFile, Specs.DocumentSnapshot>;
  incoming: Map<Protocol.ChunkId, Specs.Edge[]>;
  outgoing: Map<Protocol.ChunkId, Specs.Edge[]>;
  navigation?: {
    nodes: ReadonlyMap<Protocol.ChunkId, Specs.NodeFact>;
    nodesByFile: ReadonlyMap<Protocol.SpecFile, readonly Specs.NodeFact[]>;
    artifacts?: readonly Specs.ArtifactBinding[];
  };
  coverage: Map<Protocol.ChunkId, Specs.TestCoverage>;
  parsedDocuments: Map<Protocol.SpecFile, Protocol.Result<Specs.ParsedSpecDocument>>;
  interfaces: Map<Protocol.ChunkId, Protocol.Result<Specs.InterfaceText>>;
  chunkReader?: Protocol.Result<ChunkReader>;
  signatureFacts?: {
    usesByConsumer: Map<Protocol.ChunkId, DependencyUse[]>;
    exportsByBoundary: Map<Protocol.ChunkId, InterfaceExport[]>;
    exportsByDefinition: Map<Protocol.ChunkId, InterfaceExport[]>;
  };
}

interface SourceViews {
  current: Specs.Snapshot;
  before: Specs.Snapshot | null;
}

interface SourceIndexes {
  current: SnapshotIndex;
  before: SnapshotIndex | null;
  migration: SnapshotIndex | null;
}

interface Closure {
  selected: Map<Protocol.ChunkId, Set<SourceRole>>;
  navigation: Set<Protocol.ChunkId>;
  origins: Map<Protocol.ChunkId, Set<Protocol.ChunkId>>;
  edges: Specs.Edge[];
}

interface SelectionState {
  evidence: Set<string>;
  migrationDiscussion: SnapshotIndex | null;
  legacyRetirement: SnapshotIndex | null;
}

const PROFILES: readonly Profile[] = [
  "prd-discussion",
  "design-discussion",
  "generation",
  "interface-review",
];
const STRUCTURAL_RELATIONS = new Set<Protocol.Relation>([
  "derives",
  "decomposes",
  "details",
]);
const ROLE_ORDER: readonly SourceRole[] = [
  "requirement",
  "ancestor",
  "target",
  "dependency",
  "type",
  "test",
];
const SHA256_RE = /^[0-9a-f]{64}$/;

function success<T>(data: T): Protocol.Result<T> {
  return { ok: true, data };
}

function failure<T>(
  code: Protocol.ErrorCode,
  error: string,
  issue: Partial<Omit<Protocol.Issue, "code" | "message" | "severity">> = {},
): Protocol.Result<T> {
  return {
    ok: false,
    code,
    error,
    details: {
      issues: [{ code, message: error, severity: "block", ...issue }],
      retryable: false,
      effect: "none",
    },
  };
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function compareFields(left: readonly string[], right: readonly string[]): number {
  const length = Math.max(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    const compared = compareText(left[index] ?? "", right[index] ?? "");
    if (compared !== 0) return compared;
  }
  return 0;
}

function sortedUnique(values: Iterable<string>): string[] {
  return [...new Set(values)].sort(compareText);
}

function sameVersion(left: Protocol.VersionRef, right: Protocol.VersionRef): boolean {
  return left.kind === right.kind
    && (left.kind === "baseline" || (right.kind === "version" && left.id === right.id));
}

function sha256(data: string | Uint8Array): Protocol.Sha256 {
  return createHash("sha256").update(data).digest("hex");
}

function hasUnpairedSurrogate(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function canonical(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("Non-finite numbers are not canonical JSON.");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (typeof value !== "object") throw new Error("Unsupported canonical value.");
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort(compareText).map((key) =>
    `${JSON.stringify(key)}:${canonical(record[key])}`).join(",")}}`;
}

function ownRecord(
  value: unknown,
  required: readonly string[],
  optional: readonly string[] = [],
  field = "input",
): Protocol.Result<PlainRecord> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return failure("USAGE_ERROR", `${field} must be an object.`, { field });
  }
  const allowed = new Set([...required, ...optional]);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      return failure("USAGE_ERROR", `${field} contains an unexpected field ${key}.`, {
        field: `${field}.${key}`,
      });
    }
  }
  for (const key of required) {
    if (!Object.hasOwn(value, key)) {
      return failure("USAGE_ERROR", `${field} is missing required field ${key}.`, {
        field: `${field}.${key}`,
      });
    }
  }
  return success(value as PlainRecord);
}

function denseArray(value: unknown, field: string): Protocol.Result<unknown[]> {
  if (!Array.isArray(value)) {
    return failure("USAGE_ERROR", `${field} must be a dense array.`, { field });
  }
  for (let index = 0; index < value.length; index += 1) {
    if (!Object.hasOwn(value, index)) {
      return failure("USAGE_ERROR", `${field} must be a dense array.`, { field });
    }
  }
  if (Object.keys(value).length !== value.length) {
    return failure("USAGE_ERROR", `${field} contains unexpected fields.`, { field });
  }
  return success(value);
}

function stringArray(value: unknown, field: string): Protocol.Result<string[]> {
  const array = denseArray(value, field);
  if (!array.ok) return array;
  if (!array.data.every((entry) => typeof entry === "string")) {
    return failure("USAGE_ERROR", `${field} must contain only strings.`, { field });
  }
  return success(array.data as string[]);
}

function specLayer(file: string): Protocol.Layer | null {
  if (file.startsWith("prd/")) return "prd";
  if (file.startsWith("fsd/")) return "fsd";
  if (file.startsWith("tdd/")) return "tdd";
  return null;
}

function isCanonicalSpecFile(file: string): boolean {
  if (file.length === 0 || file.includes("\\") || file.includes(":") || file.includes("\0")) return false;
  if (file.startsWith("/") || file.includes("//") || file.split("/").some((part) => part === "." || part === "..")) {
    return false;
  }
  return specLayer(file) !== null && file.endsWith(".md");
}

function isDirectGraph(snapshot: Pick<Specs.Snapshot, "graphSchema">): boolean {
  return snapshot.graphSchema === "ait-specgraph/2";
}

function stripRevision(snapshot: Specs.Snapshot): Omit<Specs.Snapshot, "revision"> {
  const { revision: _revision, ...semantic } = snapshot;
  return semantic;
}

function parseSnapshot(value: unknown, label: string): Protocol.Result<Specs.Snapshot> {
  const parsed = SpecsSnapshotSchema.safeParse(value);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    return failure("SOURCE_INVALID", `${label} is not a valid Specs.Snapshot${first === undefined ? "." : `: ${first.message}`}`, {
      field: [label, ...(first?.path ?? [])].map(String).join("."),
    });
  }
  const revision = hashSnapshot(stripRevision(parsed.data));
  if (!revision.ok) return revision;
  if (revision.data !== parsed.data.revision) {
    return failure("SOURCE_INVALID", `${label} revision does not match its complete semantic content.`, {
      field: `${label}.revision`,
    });
  }
  return success(parsed.data);
}

function addMapValue<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const values = map.get(key);
  if (values === undefined) map.set(key, [value]);
  else values.push(value);
}

function edgeIdentity(edge: Specs.Edge): string {
  return `${edge.src}\u0000${edge.rel}\u0000${edge.dst}`;
}

export interface ConfirmedDiscussionSource {
  source: Protocol.ChunkId;
  batchId: string;
  reason: string;
}

export interface DiscussionTarget {
  source: Protocol.ChunkId;
  batchId: string | null;
  file: Protocol.SpecFile;
  targetChunks: Protocol.ChunkId[];
  relations: Specs.Edge[];
  reasons: string[];
  testArtifact?: Specs.ArtifactBinding;
  confirmationId?: string | null;
  beforeRelations?: Specs.Edge[];
}

export interface DiscussionImpactSelection {
  batches: readonly ConfirmedImpactBatch[];
  pendingProviders?: readonly Protocol.ChunkId[];
}

type DiscussionGraph = Pick<ConfirmedImpactGraph, "chunks" | "edges"> & Pick<Specs.Snapshot, "graphSchema"> & {
  artifacts: readonly Specs.ArtifactBinding[];
} & Partial<Pick<ConfirmedImpactGraph, "testCoverage" | "interfaceExports" | "dependencyUses">>;

type DiscussionReadMaterial = Pick<Specs.Snapshot, "project" | "profile" | "version" | "revision" | "documents"> & {
  chunks: readonly Omit<Specs.Chunk, "content">[];
};

export interface DiscussionTargetSelection {
  targets: DiscussionTarget[];
  testArtifact?: Specs.ArtifactBinding;
  targetStates?: ConfirmedImpactTarget[];
  layer?: "fsd" | "tdd";
}

/** Select from confirmed graph facts before reading the selected target's source closure. */
export function selectDiscussionTargets(input: {
  snapshot: DiscussionGraph;
  scope: Scope;
  confirmed: readonly ConfirmedDiscussionSource[];
  impact?: DiscussionImpactSelection;
}): Protocol.Result<DiscussionTargetSelection> {
  const { snapshot, scope, confirmed, impact } = input;
  const direct = isDirectGraph(snapshot);
  if (scope.kind === "prd") return success({ targets: [] });
  const layer = scope.kind === "tdd" ? "tdd" : "fsd";
  if (!isCanonicalSpecFile(scope.file) || specLayer(scope.file) !== layer) {
    return failure("USAGE_ERROR", "Discussion target file does not match its layer.", { file: scope.file });
  }

  const nodes = new Map(snapshot.chunks.map((chunk) => [chunk.id, chunk] as const));
  const existing = new Set(snapshot.chunks.filter((chunk) => chunk.file === scope.file).map((chunk) => chunk.id));
  const outgoing = new Map<Protocol.ChunkId, Specs.Edge[]>();
  const consumers = new Map<Protocol.ChunkId, Specs.Edge[]>();
  const targetDetails = new Map<Protocol.ChunkId, Specs.Edge[]>();
  const nonLeafFiles = new Set<Protocol.SpecFile>();
  const childFiles = new Set<Protocol.SpecFile>();
  const rootFiles = new Set<Protocol.SpecFile>();
  let rootDerives: Specs.Edge | undefined;
  for (const edge of snapshot.edges) {
    addMapValue(outgoing, edge.src, edge);
    if (edge.rel === "depends_on") addMapValue(consumers, edge.dst, edge);
    if (scope.kind === "tdd" && edge.rel === "details" && existing.has(edge.dst) && nodes.get(edge.dst)?.layer === "tdd") {
      if (direct && (nodes.get(edge.dst)?.role !== "root" || nodes.get(edge.src)?.role !== "responsibility")) {
        return failure("SOURCE_INVALID", "Direct details must lead from an FSD responsibility to the TDD root.", { file: scope.file, chunk: edge.dst });
      }
      addMapValue(targetDetails, edge.src, edge);
    }
    if (edge.rel === "derives") {
      const target = nodes.get(edge.dst);
      if (target?.layer === "fsd") {
        rootFiles.add(target.file);
        if (target.file === scope.file && target.role === "root" && nodes.get(edge.src)?.role === "root") rootDerives = edge;
      }
    }
    if (edge.rel === "decomposes") {
      const parent = nodes.get(edge.src);
      const child = nodes.get(edge.dst);
      if (!direct && parent?.layer === "fsd" && parent.role === "responsibility") nonLeafFiles.add(parent.file);
      if (child?.layer === "fsd" && child.role === "root") childFiles.add(child.file);
    }
  }
  const parent = scope.parent === undefined ? undefined : nodes.get(scope.parent);
  if (scope.parent !== undefined && parent === undefined) {
    return failure("SOURCE_MISSING", `Discussion parent ${scope.parent} is missing.`, {
      file: scope.file, chunk: scope.parent,
    });
  }
  if (parent !== undefined && (scope.kind === "fsd" ? parent.layer !== "prd" :
    parent.layer !== "fsd" || (parent.role !== "responsibility" && (direct || scope.kind !== "tdd" || parent.role !== "test")))) {
    return failure("DEPENDENCY_INVALID", `Discussion parent ${parent.id} cannot own this target.`, {
      file: scope.file, chunk: parent.id,
    });
  }
  const parentIsPrdRoot = parent?.layer === "prd" && parent.role === "root" && parent.containingChunk === null;
  if (scope.kind === "fsd") {
    const prdFiles = new Set(snapshot.chunks.filter((chunk) => chunk.layer === "prd").map((chunk) => chunk.file));
    if (prdFiles.size > 1) return failure("SPEC_INVALID", "Current snapshot contains more than one PRD SpecFile.");
    if (childFiles.has(scope.file) || (rootFiles.size > 0 && !rootFiles.has(scope.file))) {
      return success({ targets: [] });
    }
    if (parent !== undefined && !parentIsPrdRoot && (direct ? rootDerives !== undefined &&
      nodes.get(rootDerives.src)?.file !== parent.file : !(outgoing.get(parent.id) ?? []).some((edge) =>
      edge.rel === "derives" && existing.has(edge.dst) && nodes.get(edge.dst)?.role !== "test"))) {
      return failure("DEPENDENCY_INVALID", `PRD source ${parent.id} does not own ${scope.file}.`, {
        file: scope.file, chunk: parent.id,
      });
    }
  }
  const cannotDetail = (node: Specs.NodeFact): boolean => direct
    ? hasDecomposition(outgoing, node.id) : nonLeafFiles.has(node.file);
  if (scope.kind === "tdd" && parent?.role === "responsibility" && cannotDetail(parent)) {
    return failure("DEPENDENCY_INVALID", `Non-leaf responsibility ${parent.id} cannot detail a TDD.`, {
      file: scope.file, chunk: parent.id,
    });
  }

  if (scope.kind === "tdd" && existing.size !== 0) {
    if (direct && [...targetDetails.values()].reduce((count, edges) => count + edges.length, 0) > 1) {
      return failure("TARGET_NOT_UNIQUE", `TDD file ${scope.file} must have one details source.`, { file: scope.file });
    }
    if (parent === undefined || !targetDetails.has(parent.id)) {
      return failure("STALE_INPUT", `Discussion parent ${scope.parent} does not own existing target ${scope.file}.`, {
        file: scope.file, chunk: scope.parent,
      });
    }
    for (const owner of targetDetails.keys()) {
      const node = nodes.get(owner);
      if (node?.layer !== "fsd" || (node.role !== "responsibility" && node.role !== "test")) {
        return failure("SOURCE_INVALID", `TDD file ${scope.file} has an invalid details source.`, {
          file: scope.file, chunk: owner,
        });
      }
      if (node.file !== parent.file) {
        return failure("TARGET_NOT_UNIQUE", `TDD file ${scope.file} aggregates details from multiple FSD files.`, {
          file: scope.file, chunk: owner,
        });
      }
    }
  }

  const selected = new Map<string, DiscussionTarget>();
  let targetStates: ConfirmedImpactTarget[] | undefined;
  if (impact !== undefined) {
    const queried = selectConfirmedDiscussionImpact({ snapshot, scope, impact, targetDetails });
    if (!queried.ok) return queried;
    targetStates = queried.data.targetStates;
    for (const target of queried.data.targets) {
      selected.set(JSON.stringify([target.source, target.batchId, target.file, target.confirmationId]), target);
    }
  }
  const add = (
    source: Omit<ConfirmedDiscussionSource, "batchId"> & { batchId: string | null },
    reasons: string[],
    edge?: Specs.Edge,
    dependency?: Specs.Edge,
  ): void => {
    const key = impact === undefined
      ? JSON.stringify([source.source, source.batchId, scope.file])
      : JSON.stringify([source.source, source.batchId, scope.file, source.batchId]);
    let target = selected.get(key);
    if (target === undefined) {
      target = {
        source: source.source, batchId: source.batchId, file: scope.file, targetChunks: [], relations: [], reasons: [],
      };
      selected.set(key, target);
    }
    target.reasons.push(source.reason, ...reasons);
    if (edge !== undefined) {
      target.targetChunks.push(edge.dst);
      target.relations.push({ ...edge });
    }
    if (dependency !== undefined) target.relations.push({ ...dependency });
  };

  for (const source of confirmed) {
    const node = nodes.get(source.source);
    if (node === undefined) {
      if (impact?.batches.some((batch) => batch.sources.some(({ source_id }) => source_id === source.source)
        && batch.before.chunks.some(({ id }) => id === source.source))) continue;
      return failure("SOURCE_MISSING", `Confirmed discussion source ${source.source} is missing.`, { chunk: source.source });
    }
    if (scope.kind === "fsd") {
      if (node.layer !== "prd" || (parent !== undefined &&
        (parentIsPrdRoot ? node.file !== parent.file : node.id !== parent.id))) continue;
      if (direct && rootDerives !== undefined && nodes.get(rootDerives.src)?.file === node.file) {
        const hasImpact = targetStates?.some(({ sources }) => sources.some((fact) =>
          fact.source_id === source.source && fact.batch_id === source.batchId)) === true;
        if (!hasImpact) {
          // The structural edge identifies the file. A concrete responsibility is
          // only selected when the confirmed impact supplies that evidence.
          add(source, ["Confirmed PRD change requires review of the root FSD."], impact === undefined ? rootDerives : undefined);
        }
        continue;
      }
      const derives = (outgoing.get(node.id) ?? []).filter((edge) => edge.rel === "derives");
      for (const edge of derives) {
        const target = nodes.get(edge.dst);
        if (target?.layer === "fsd" && target.role !== "test" && target.file === scope.file) {
          if (impact === undefined) add(source, ["Confirmed PRD change derives this FSD responsibility."], edge);
        }
      }
      if (derives.length === 0) add(source, ["Confirmed PRD change needs root FSD planning."]);
    } else if (scope.kind === "tdd") {
      if (existing.size === 0) {
        if (node.id === scope.parent) {
          add(source, ["Confirmed FSD responsibility or TEST requires a new TDD."]);
        }
        continue;
      }
      if (node.role === "responsibility" && cannotDetail(node)) continue;
      if (impact === undefined) for (const edge of targetDetails.get(node.id) ?? []) {
        add(source, ["Confirmed FSD responsibility or TEST details this TDD."], edge);
      }
    }
  }

  if (scope.kind === "decompose" && parent !== undefined) {
    const parentEdges = outgoing.get(parent.id) ?? [];
    if (direct && parentEdges.some(({ rel }) => rel === "details")) {
      return failure("DEPENDENCY_INVALID", `Responsibility ${parent.id} already details a TDD.`, {
        file: scope.file, chunk: parent.id,
      });
    }
    const decomposes = parentEdges.filter((edge) => edge.rel === "decomposes");
    const children = decomposes.filter((edge) => edge.dst === scope.childRoot && existing.has(edge.dst) &&
      nodes.get(edge.dst)?.role === "root");
    const newChild = decomposes.length === 0 && existing.size === 0 && !nodes.has(scope.childRoot);
    if (children.length !== 0 || newChild) {
      const parentSources = confirmed.filter((source) => source.source === parent.id);
      const dependencySources = impact !== undefined ? [] : confirmed.flatMap((source) => {
        const provider = nodes.get(source.source);
        if (provider?.layer !== "fsd" || provider.role !== "responsibility" || provider.file !== parent.file) return [];
        return (consumers.get(provider.id) ?? []).filter((edge) => edge.src === parent.id)
          .map((edge) => ({ source, edge }));
      });
      const child = children[0];
      const reason = child === undefined ? "The selected parent responsibility requires a new child FSD." :
        "The selected parent responsibility decomposes into this child FSD.";
      if (impact === undefined || newChild) for (const source of parentSources) add(source, [reason], child);
      for (const { source, edge } of dependencySources) {
        add(source, ["The selected parent consumes this confirmed provider in the same FSD file.", reason], child, edge);
      }
      if (selected.size === 0 && parentSources.length === 0 && dependencySources.length === 0) {
        add({ source: parent.id, batchId: null, reason: "The command selected this parent responsibility." }, [reason], child);
      }
    }
  }

  let testArtifact: Specs.ArtifactBinding | undefined;
  if (scope.kind === "tdd" && parent?.role === "test" && existing.size !== 0 &&
    [...targetDetails.keys()].every((owner) => nodes.get(owner)?.role === "test")) {
    if (targetDetails.size !== 1) {
      return failure("TARGET_NOT_UNIQUE", `Existing test TDD ${scope.file} needs one TEST details source.`, {
        file: scope.file, chunk: parent.id,
      });
    }
    const bindings = snapshot.artifacts.filter((binding) => binding.tdd === scope.file);
    const binding = bindings[0];
    if (bindings.length !== 1 || binding === undefined || !existing.has(binding.owner) ||
        nodes.get(binding.owner)?.role !== "root") {
      return failure("TARGET_NOT_UNIQUE", `Existing test TDD ${scope.file} needs one current test artifact binding.`, {
        file: scope.file, chunk: parent.id,
      });
    }
    testArtifact = { ...binding };
  }

  const targets = [...selected.values()].map((target) => ({
    ...target,
    ...(testArtifact === undefined ? {} : { testArtifact: { ...testArtifact } }),
    targetChunks: sortedUnique(target.targetChunks),
    relations: [...new Map(target.relations.map((edge) => [edgeIdentity(edge), edge])).values()]
      .sort((left, right) => compareText(edgeIdentity(left), edgeIdentity(right))),
    reasons: sortedUnique(target.reasons),
    ...(target.beforeRelations === undefined ? {} : { beforeRelations: uniqueEdges(target.beforeRelations) }),
  })).sort((left, right) => compareFields(
    [left.source, left.confirmationId ?? "", left.batchId ?? "", left.file],
    [right.source, right.confirmationId ?? "", right.batchId ?? "", right.file],
  ));
  return success({ targets, ...(testArtifact === undefined ? {} : { testArtifact }),
    ...(targetStates === undefined ? {} : { targetStates, layer }) });
}

function uniqueEdges(edges: readonly Specs.Edge[]): Specs.Edge[] {
  return [...new Map(edges.map((edge) => [edgeIdentity(edge), { ...edge }])).values()]
    .sort((a, b) => compareText(edgeIdentity(a), edgeIdentity(b)));
}

function selectConfirmedDiscussionImpact(input: {
  snapshot: DiscussionGraph;
  scope: Exclude<Scope, { kind: "prd" }>;
  impact: DiscussionImpactSelection;
  targetDetails: ReadonlyMap<Protocol.ChunkId, Specs.Edge[]>;
}): Protocol.Result<{ targets: DiscussionTarget[]; targetStates: ConfirmedImpactTarget[] }> {
  const { snapshot, scope, impact, targetDetails } = input;
  const direct = isDirectGraph(snapshot);
  const graph: ConfirmedImpactGraph = {
    graphSchema: snapshot.graphSchema,
    chunks: snapshot.chunks, edges: snapshot.edges,
    testCoverage: snapshot.testCoverage ?? [], interfaceExports: snapshot.interfaceExports ?? [],
    dependencyUses: snapshot.dependencyUses ?? [],
  };
  const queried = queryConfirmedImpact({ current: graph, batches: impact.batches,
    layer: scope.kind === "tdd" ? "tdd" : "fsd", ...(impact.pendingProviders === undefined ? {} : { pendingProviders: impact.pendingProviders }) });
  if (!queried.ok) return queried;
  const keyOf = (source: Pick<ConfirmedImpactTarget["sources"][number], "confirmation_id" | "batch_id" | "source_id">): string =>
    JSON.stringify([source.confirmation_id, source.batch_id, source.source_id]);
  const evidence = new Map<string, typeof queried.data.batches>();
  for (const batch of queried.data.batches) for (const source of batch.sources) {
    addMapValue(evidence, keyOf(source), batch);
  }
  const targetStates: ConfirmedImpactTarget[] = [];
  const grouped = new Map<string, DiscussionTarget>();
  const nodes = new Map(graph.chunks.map((node) => [node.id, node] as const));
  const ownerIds = new Set(targetDetails.keys());
  const rootResponsibilities = new Set(graph.edges.filter((edge) => edge.rel === "derives"
    && nodes.get(edge.dst)?.file === scope.file).map(({ dst }) => dst));
  for (const target of queried.data.targets) {
    if (target.file !== scope.file) continue;
    const sources: ConfirmedImpactTarget["sources"] = [];
    for (const source of target.sources) {
      const key = keyOf(source);
      const before: Specs.Edge[] = [];
      const after: Specs.Edge[] = [];
      let eligible = false;
      for (const proof of evidence.get(key) ?? []) {
        const reasons = proof.reasons.filter((reason) => reason.origin === source.source_id);
        const dependencies = new Set(reasons.filter((reason) => reason.relation === "depends_on")
          .map(({ from, to }) => JSON.stringify([to, from])));
        // The /2 trace already followed the PRD chunk through its containing
        // root. Match its actual derives edge in the corresponding graph view.
        const derivations = direct && scope.kind === "fsd" ? new Set(reasons.filter(({ relation }) => relation === "derives")
          .map(({ view, from, to }) => JSON.stringify([view, from, to]))) : undefined;
        const sourceEligible = (view: SourceView, edge: Specs.Edge): boolean => {
          if (edge.rel === "depends_on") return dependencies.has(JSON.stringify([edge.src, edge.dst]));
          if (scope.kind === "fsd") return edge.rel === "derives"
            && (derivations === undefined ? edge.src === source.source_id : derivations.has(JSON.stringify([view, edge.src, edge.dst])))
            && (edge.dst === target.id || nodes.get(edge.dst)?.file === scope.file);
          if (scope.kind === "decompose") return edge.rel === "decomposes" && edge.src === scope.parent && edge.dst === scope.childRoot;
          return edge.rel === "details" && ownerIds.has(edge.src) && nodes.get(edge.dst)?.file === scope.file;
        };
        const old = proof.beforeEdges.filter((edge) => sourceEligible("before", edge));
        const next = proof.afterEdges.filter((edge) => sourceEligible("current", edge));
        const fromSibling = scope.kind === "fsd" && rootResponsibilities.has(target.id)
          && source.reasons.some((reason) => reason.relation === "depends_on" && reason.to === target.id);
        if (fromSibling || old.some((edge) => edge.rel !== "depends_on") || next.some((edge) => edge.rel !== "depends_on")) eligible = true;
        before.push(...old);
        after.push(...next);
      }
      if (!eligible) continue;
      sources.push(source);
      const groupedTarget: DiscussionTarget = grouped.get(key) ?? {
        source: source.source_id, batchId: source.batch_id, confirmationId: source.confirmation_id,
        file: scope.file, targetChunks: [], reasons: [], relations: [], beforeRelations: [],
      };
      groupedTarget.targetChunks.push(target.id);
      groupedTarget.beforeRelations!.push(...before);
      groupedTarget.relations.push(...after);
      for (const reason of source.reasons) groupedTarget.reasons.push(canonical(reason));
      grouped.set(key, groupedTarget);
    }
    if (sources.length > 0) targetStates.push({ ...target, sources });
  }
  return success({ targets: [...grouped.values()], targetStates });
}

interface DiscussionFileSelection {
  snapshot: DiscussionGraph;
  scope: Exclude<Scope, { kind: "prd" }>;
  targetChunks: readonly Protocol.ChunkId[];
  material?: IndexedView | DiscussionReadMaterial;
  view?: SourceView;
}

/** Plan the required files, extending the selection as each selected contract becomes available. */
export function selectDiscussionSourceFiles(input: DiscussionFileSelection): Protocol.Result<Protocol.SpecFile[]> {
  return selectDiscussionFiles(input);
}

/** Locate the artifact bindings actually used to resolve qualified references in the discussion. */
export function selectDiscussionAliasFiles(input: DiscussionFileSelection & {
  material: IndexedView | DiscussionReadMaterial;
  includeChunks?: readonly Protocol.ChunkId[];
}): Protocol.Result<Protocol.SpecFile[]> {
  if (!isDirectGraph(input.snapshot)) return success([]);
  const aliases = new Set<Protocol.SpecFile>();
  const selected = selectDiscussionFiles(input, { files: aliases, includeChunks: input.includeChunks ?? [] });
  return selected.ok ? success(sortedUnique(aliases)) : selected;
}

function selectDiscussionFiles(input: DiscussionFileSelection,
  aliases?: { files: Set<Protocol.SpecFile>; includeChunks: readonly Protocol.ChunkId[] }): Protocol.Result<Protocol.SpecFile[]> {
  const { snapshot, scope, material, view = "current" } = input;
  if (!isCanonicalSpecFile(scope.file) || specLayer(scope.file) !== (scope.kind === "tdd" ? "tdd" : "fsd")) {
    return failure("USAGE_ERROR", "Discussion target file does not match its layer.", { file: scope.file });
  }
  const nodes = new Map(snapshot.chunks.map((chunk) => [chunk.id, chunk] as const));
  for (const id of input.targetChunks) {
    const node = nodes.get(id);
    if (node === undefined) continue;
    if (node.file !== scope.file) {
      return failure("SOURCE_INVALID", `Selected discussion target ${id} does not belong to ${scope.file}.`, { file: scope.file, chunk: id });
    }
  }
  const incoming = new Map<Protocol.ChunkId, Specs.Edge[]>();
  const outgoing = new Map<Protocol.ChunkId, Specs.Edge[]>();
  for (const edge of snapshot.edges) {
    addMapValue(incoming, edge.dst, edge);
    addMapValue(outgoing, edge.src, edge);
  }
  const seeds = new Map<Protocol.ChunkId, Set<SourceRole>>();
  for (const id of input.targetChunks) if (nodes.has(id)) addRole(seeds, id, "target");
  const targetNodes = snapshot.chunks.filter(({ file }) => file === scope.file);
  const files = new Set<Protocol.SpecFile>();
  if (targetNodes.length !== 0) files.add(scope.file);
  if (isDirectGraph(snapshot) && targetNodes.length !== 0) {
    // Historical files must select material under their recorded parent.
    const roots = targetNodes.filter(({ role, containingChunk }) => role === "root" && containingChunk === null);
    if (roots.length !== 1) {
      return failure("SOURCE_INVALID", `Discussion target ${scope.file} does not have exactly one real root.`, { file: scope.file });
    }
    if (seeds.size === 0) addRole(seeds, roots[0]!.id, "ancestor");
  }
  const parent = scope.parent === undefined ? undefined : nodes.get(scope.parent);
  if (isDirectGraph(snapshot) && scope.kind === "tdd" && parent !== undefined &&
      (view === "current" || targetNodes.length === 0) && hasDecomposition(outgoing, parent.id)) {
    return failure("DEPENDENCY_INVALID", `Responsibility ${parent.id} already decomposes into a child module.`, {
      file: scope.file, chunk: parent.id,
    });
  }
  if (parent !== undefined && (!isDirectGraph(snapshot) || targetNodes.length === 0 || parent.layer === "prd")) {
    addRole(seeds, parent.id, "ancestor");
  }
  if (seeds.size === 0) {
    for (const chunk of snapshot.chunks) {
      if (chunk.layer === "prd" && chunk.role === "root" && chunk.containingChunk === null) addRole(seeds, chunk.id, "ancestor");
    }
  }
  const upstream = walkUpstream({ view, chunks: nodes, incoming, graphSchema: snapshot.graphSchema }, seeds);
  if (!upstream.ok) return upstream;
  const fullPrd = scope.kind === "fsd" && !upstream.data.edges.some((edge) => edge.rel === "decomposes");
  const closure = new Set([...upstream.data.selected.keys()].filter((id) => !upstream.data.navigation.has(id)));
  for (const id of closure) {
    const node = nodes.get(id)!;
    if (!isDirectGraph(snapshot) || node.layer !== "prd" || fullPrd) files.add(node.file);
  }
  if (material !== undefined && isDirectGraph(snapshot)) {
    const index = discussionReadIndex(view, snapshot, material);
    if (!index.ok) return index;
    const selection = { files, chunks: new Map<Protocol.ChunkId, Protocol.SpecFile>() };
    const collector = new SourceCollector(selection, view, true);
    collector.aliasFiles = aliases?.files;
    const state: SelectionState = { evidence: new Set(), migrationDiscussion: null, legacyRetirement: null };
    const prdProjection = fullPrd ? "document" : "changes";
    const projected = expandDependencies({ index: index.data, closure: upstream.data, collector, state,
      prdProjection, restrictUses: true });
    if (!projected.ok) return projected;
    const owned = collectOwnedContracts(index.data, upstream.data, collector, state);
    if (!owned.ok) return owned;
    const tested = collectDiscussionModuleContracts(index.data, upstream.data, collector, state);
    if (!tested.ok) return tested;
    if (aliases !== undefined) {
      const includeChunks = view === "before" ? aliases.includeChunks.filter((id) => nodes.has(id)) : aliases.includeChunks;
      const included = collectIncludeChunks({ index: index.data, migration: null, includeChunks,
        collector, state, prdProjection, discussion: true });
      if (!included.ok) return included;
    }
    return success(sortedUnique([...files, ...selection.chunks.values()]));
  }
  const projected = walkDependencyFiles({ snapshot, nodes, outgoing, closure, selected: upstream.data.selected, files });
  if (!projected.ok) return projected;
  return success(sortedUnique(files));
}

function discussionReadIndex(view: SourceView, graph: DiscussionGraph,
  material: IndexedView | DiscussionReadMaterial): Protocol.Result<SnapshotIndex> {
  if ("index" in material) return indexedSourceView(view, material, []);
  const index = buildIndex(view, {
    project: material.project, profile: material.profile, version: material.version, revision: material.revision,
    graphSchema: "ait-specgraph/2", chunks: material.chunks.map((chunk) => ({ ...chunk, content: "" })),
    documents: material.documents, edges: [...graph.edges], artifacts: [...graph.artifacts],
    testCoverage: [...(graph.testCoverage ?? [])], interfaceExports: [...(graph.interfaceExports ?? [])],
    dependencyUses: [...(graph.dependencyUses ?? [])], retiring: [],
  });
  if (!index.ok) return index;
  const files = new Map([...index.data.documents.values()].map(({ file, sha256 }) => [file, sha256]));
  return success({ ...index.data, indexed: { files, ranges: new Map(), sections: new Map() } });
}

function walkDependencyFiles(input: {
  snapshot: DiscussionGraph;
  nodes: ReadonlyMap<Protocol.ChunkId, Specs.NodeFact>;
  outgoing: ReadonlyMap<Protocol.ChunkId, readonly Specs.Edge[]>;
  closure: ReadonlySet<Protocol.ChunkId>;
  selected: { has(chunk: Protocol.ChunkId): boolean };
  files: Set<Protocol.SpecFile>;
}): Protocol.Result<null> {
  const seeds = [...input.closure].filter((id) => input.nodes.get(id)?.layer === "fsd").map((boundary) => ({ boundary, origin: "" }));
  return visitDependencyProviders({ nodes: input.nodes, outgoing: input.outgoing, uses: input.snapshot.dependencyUses ?? [],
    selected: input.selected, seeds, visit({ provider, uses, origin, queue }) {
      input.files.add(provider.file);
      const exports = selectedContractExports(input.snapshot.interfaceExports ?? [], provider.id, dependencySymbols(uses));
      if (!exports.ok) return exports;
      for (const entry of exports.data) {
        const definition = contractDefinition(input.nodes, entry);
        if (!definition.ok) return definition;
        input.files.add(definition.data.file);
      }
      queue.push({ boundary: provider.id, origin });
      return success(null);
    } });
}

function compareSourceEdges(left: Bundle["edges"][number], right: Bundle["edges"][number]): number {
  return compareFields(
    [left.view, left.edge.src, left.edge.rel, left.edge.dst, left.continuation?.originId ?? ""],
    [right.view, right.edge.src, right.edge.rel, right.edge.dst, right.continuation?.originId ?? ""],
  );
}

function buildIndex(view: SourceView, snapshot: Specs.Snapshot): Protocol.Result<SnapshotIndex> {
  const chunks = new Map<Protocol.ChunkId, Specs.Chunk>();
  const chunksByFile = new Map<Protocol.SpecFile, Specs.Chunk[]>();
  for (const chunk of snapshot.chunks) {
    if (chunks.has(chunk.id)) {
      return failure("SOURCE_INVALID", `${view} snapshot contains duplicate chunk ${chunk.id}.`, {
        file: chunk.file,
        chunk: chunk.id,
        field: `${view}.chunks`,
      });
    }
    if (chunk.source.chunk !== chunk.id || chunk.source.file !== chunk.file
      || !sameVersion(chunk.source.version, snapshot.version) || !SHA256_RE.test(chunk.source.sha256)) {
      return failure("SOURCE_INVALID", `${view} chunk ${chunk.id} has an invalid source identity.`, {
        file: chunk.file,
        chunk: chunk.id,
        field: `${view}.chunks.source`,
      });
    }
    chunks.set(chunk.id, chunk);
    addMapValue(chunksByFile, chunk.file, chunk);
  }

  const documents = new Map<Protocol.SpecFile, Specs.DocumentSnapshot>();
  for (const document of snapshot.documents) {
    if (documents.has(document.file)) {
      return failure("SOURCE_INVALID", `${view} snapshot contains duplicate document ${document.file}.`, {
        file: document.file,
        field: `${view}.documents`,
      });
    }
    if (!sameVersion(document.version, snapshot.version) || !SHA256_RE.test(document.sha256)) {
      return failure("SOURCE_INVALID", `${view} document ${document.file} has an invalid source identity.`, {
        file: document.file,
        field: `${view}.documents`,
      });
    }
    documents.set(document.file, document);
  }

  const edges = indexEdges(view, snapshot.edges, chunks, `${view}.edges`);
  if (!edges.ok) return edges;

  const coverage = new Map<Protocol.ChunkId, Specs.TestCoverage>();
  for (const record of snapshot.testCoverage) {
    if (coverage.has(record.test)) {
      return failure("SOURCE_INVALID", `${view} snapshot contains duplicate test coverage ${record.test}.`, {
        chunk: record.test,
        field: `${view}.testCoverage`,
      });
    }
    coverage.set(record.test, record);
  }
  return success({
    view,
    snapshot,
    chunks,
    chunksByFile,
    documents,
    incoming: edges.data.incoming,
    outgoing: edges.data.outgoing,
    coverage,
    parsedDocuments: new Map(),
    interfaces: new Map(),
  });
}

function indexedSourceView(view: SourceView, input: IndexedView,
  sections: readonly SelectedGenerationView["sections"][number][] | undefined,
  migrationPrdSections: readonly SelectedGenerationView["sections"][number][] = [],
): Protocol.Result<SnapshotIndex> {
  const checked = ownRecord(input, ["project", "version", "index", "graph", "documents", "scope", "projection", "physical",
    "origins", "history", "profileState", "policy", "business", "revision", "mutationRevision", "storageFingerprint",
    "historyFingerprint"], ["deltaBase", "migrationSourceReferences", "migrationSourceOrigins", "migrationPrdSources"], `${view}.view`);
  if (!checked.ok) return checked;
  // A metadata selection may also receive an indexed view with bodies attached.
  const captured = sections === undefined ? { ...input, documents: [], scope: { ids: [], files: [] }, origins: [] } : input;
  const revisions = hashIndexedRevisions(captured);
  if (!revisions.ok) {
    if (revisions.details?.issues.some(issue => issue.message.includes("artifact owner and normalized target must each be unique"))) {
      return failure("TARGET_NOT_UNIQUE", "Indexed artifact ownership or target is not unique.", { field: `${view}.graph.artifacts` });
    }
    return revisions;
  }
  if (revisions.data.revision !== input.revision || revisions.data.mutationRevision !== input.mutationRevision ||
      revisions.data.storageFingerprint !== input.storageFingerprint || revisions.data.historyFingerprint !== input.historyFingerprint) {
    return failure("SOURCE_INVALID", "Indexed generation view does not match its captured revisions.", { field: `${view}.view.revision` });
  }
  const rows = new Map(input.index.chunks.map(row => [row.id, row]));
  const files = new Map(input.index.documents.map(row => [row.file, row.sha256]));
  const ranges = new Map(input.index.chunks.map(row => [row.id, row.range]));
  const documents = new Set(captured.documents.map(document => document.file));
  const text = new Map<Protocol.ChunkId, string>();
  const sectionOrigins = new Map<Protocol.ChunkId, { version: Protocol.VersionRef; path: Protocol.ProjectPath }>();
  for (const section of sections ?? []) {
    const fields = ownRecord(section, ["source", "originVersion", "originPath", "range", "content"], [], `${view}.sections`);
    if (!fields.ok) return fields;
    const source = parseSource(section.source, `${view}.sections.source`);
    if (!source.ok) return source;
    const origin = parseVersion(section.originVersion, `${view}.sections.originVersion`);
    if (!origin.ok) return origin;
    const { file, chunk } = source.data;
    const row = rows.get(chunk);
    const path = origin.data.kind === "baseline" ? `project-docs/docs/${file}` : `project-docs/versions/${origin.data.id}/${file}`;
    if (row === undefined || row.file !== file || documents.has(file) || text.has(chunk) || section.originPath !== path ||
        (origin.data.kind === "version" && !/^v\d+\.\d+$/.test(origin.data.id)) ||
        (input.version.kind === "baseline" && origin.data.kind !== "baseline") ||
        !sameVersion(source.data.version, input.version) || source.data.sha256 !== row.range.sha256 ||
        !section.range || !sameRanges([section.range], [row.range]) || typeof section.content !== "string" ||
        hasUnpairedSurrogate(section.content) || Buffer.byteLength(section.content, "utf8") !== row.range.endByte - row.range.startByte ||
        sha256(section.content) !== row.range.sha256) {
      return failure("SOURCE_INVALID", "Selected source section does not match its indexed identity, origin, or bytes.", { file, chunk });
    }
    text.set(chunk, section.content);
    sectionOrigins.set(chunk, { version: origin.data, path: section.originPath });
  }
  const chunks: Specs.Chunk[] = [];
  for (const node of input.graph.nodes) {
    const row = rows.get(node.id)!;
    chunks.push({ ...node, title: row.title, summary: row.summary, startLine: row.startLine,
      source: { file: node.file, chunk: node.id, version: input.version, sha256: row.range.sha256 },
      content: text.get(node.id) ?? "" });
  }
  const snapshot: Specs.Snapshot = {
    ...input.business, project: input.project, profile: input.profileState.view,
    version: input.version, revision: input.revision, projection: input.projection,
    ...(input.graph.graphSchema === undefined ? {} : { graphSchema: input.graph.graphSchema }),
    chunks, edges: input.graph.edges, documents: captured.documents, artifacts: input.graph.artifacts,
    testCoverage: input.graph.testCoverage, interfaceExports: input.graph.interfaceExports, dependencyUses: input.graph.dependencyUses,
  };
  const index = buildIndex(view, snapshot);
  if (!index.ok) return index;
  const migrationPrd = new Map<Protocol.ChunkId, MigrationPrdSource | Specs.Chunk>();
  for (const original of input.migrationPrdSources ?? []) {
    if (original.layer !== "prd" || !isCanonicalSpecFile(original.file) || specLayer(original.file) !== "prd" ||
        original.source.file !== original.file || original.source.chunk !== original.id ||
        !SHA256_RE.test(original.source.sha256) || migrationPrd.has(original.id)) {
      return failure("SOURCE_INVALID", "Migration PRD source has an invalid or duplicate identity.",
        { file: original.file, chunk: original.id });
    }
    migrationPrd.set(original.id, original);
  }
  const migrationOrigins = new Map<Protocol.ChunkId, { version: Protocol.VersionRef; path: Protocol.ProjectPath; range: Specs.ChunkRange }>();
  for (const section of migrationPrdSections) {
    const field = `${view}.migrationPrdSections`;
    const fields = ownRecord(section, ["source", "originVersion", "originPath", "range", "content"], [], field);
    if (!fields.ok) return fields;
    const source = parseSource(section.source, field + ".source");
    if (!source.ok) return source;
    const origin = parseVersion(section.originVersion, field + ".originVersion");
    if (!origin.ok) return origin;
    const { chunk, file } = source.data;
    const original = migrationPrd.get(chunk);
    const range = section.range;
    if (original === undefined || !sameSource(source.data, original.source) || migrationOrigins.has(chunk) ||
        origin.data.kind !== "version" || !/^v\d+\.\d+$/.test(origin.data.id) ||
        section.originPath !== `project-docs/versions/${origin.data.id}/${file}` ||
        !range || range.id !== chunk || range.sha256 !== source.data.sha256 ||
        !Number.isSafeInteger(range.startByte) || range.startByte < 0 || !Number.isSafeInteger(range.endByte) ||
        typeof section.content !== "string" || hasUnpairedSurrogate(section.content) ||
        Buffer.byteLength(section.content, "utf8") !== range.endByte - range.startByte ||
        sha256(section.content) !== source.data.sha256) {
      return failure("SOURCE_INVALID", "Selected migration PRD section does not match its original identity, range, or bytes.",
        { file, chunk, field });
    }
    migrationPrd.set(chunk, { ...original, content: section.content });
    migrationOrigins.set(chunk, { version: origin.data, path: section.originPath, range });
  }
  const material = sections === undefined ? undefined : canonical({
    documents: [...captured.origins].sort((left, right) => compareText(left.file, right.file)),
    sections: [...sectionOrigins].sort(([left], [right]) => compareText(left, right)),
    ...(migrationOrigins.size === 0 ? {} : { migrationPrdSections: [...migrationOrigins].sort(([left], [right]) => compareText(left, right)) }),
  });
  return success({ ...index.data, indexed: { files, ranges, sections: text, migrationPrd, history: captured.history,
    ...(material === undefined ? {} : { material }) } });
}

function indexEdges(
  view: SourceView,
  edges: readonly Specs.Edge[],
  nodes: ReadonlyMap<Protocol.ChunkId, Specs.NodeFact>,
  field: string,
): Protocol.Result<Pick<SnapshotIndex, "incoming" | "outgoing"> & { identities: Set<string> }> {
  const incoming = new Map<Protocol.ChunkId, Specs.Edge[]>();
  const outgoing = new Map<Protocol.ChunkId, Specs.Edge[]>();
  const identities = new Set<string>();
  for (const edge of edges) {
    const identity = edgeIdentity(edge);
    if (identities.has(identity)) {
      return failure("SOURCE_INVALID", `${view} snapshot contains duplicate edge ${edge.src} -> ${edge.dst}.`, { chunk: edge.src, field });
    }
    if (!nodes.has(edge.src) || !nodes.has(edge.dst)) {
      return failure("SOURCE_INVALID", `${view} edge ${edge.src} -> ${edge.dst} has a missing endpoint.`, {
        chunk: nodes.has(edge.src) ? edge.dst : edge.src, field,
      });
    }
    identities.add(identity);
    addMapValue(incoming, edge.dst, edge);
    addMapValue(outgoing, edge.src, edge);
  }
  return success({ incoming, outgoing, identities });
}

function withDiscussionNavigation(index: SnapshotIndex, value: unknown): Protocol.Result<SnapshotIndex> {
  if (value === undefined || !isDirectGraph(index.snapshot)) return success(index);
  const field = `input.navigation.${index.view}`;
  const graph = ownRecord(value, ["nodes", "edges"], ["artifacts"], field);
  if (!graph.ok) return graph;
  const nodeValues = denseArray(graph.data.nodes, `${field}.nodes`);
  if (!nodeValues.ok) return nodeValues;
  const edgeValues = denseArray(graph.data.edges, `${field}.edges`);
  if (!edgeValues.ok) return edgeValues;

  const nodes = new Map<Protocol.ChunkId, Specs.NodeFact>();
  const nodesByFile = new Map<Protocol.SpecFile, Specs.NodeFact[]>();
  for (const value of nodeValues.data) {
    const parsed = SpecsNodeFactSchema.safeParse(value);
    if (!parsed.success) return failure("SOURCE_INVALID", `${index.view} navigation requires valid node facts.`, { field: `${field}.nodes` });
    const node = parsed.data;
    if (nodes.has(node.id) || !isCanonicalSpecFile(node.file) || specLayer(node.file) !== node.layer ||
      (node.role === "root") !== (node.containingChunk === null)) {
      return failure("SOURCE_INVALID", `${index.view} navigation contains an invalid or duplicate node ${node.id}.`, {
        file: node.file, chunk: node.id, field: `${field}.nodes`,
      });
    }
    nodes.set(node.id, node);
    addMapValue(nodesByFile, node.file, node);
  }
  for (const chunk of index.chunks.values()) {
    const node = nodes.get(chunk.id);
    if (node === undefined || node.file !== chunk.file || node.layer !== chunk.layer ||
      node.role !== chunk.role || node.containingChunk !== chunk.containingChunk) {
      return failure("SOURCE_INVALID", `${index.view} navigation does not match the loaded chunk ${chunk.id}.`, {
        file: chunk.file, chunk: chunk.id, field: `${field}.nodes`,
      });
    }
  }

  const edges: Specs.Edge[] = [];
  for (const value of edgeValues.data) {
    const parsed = SpecsEdgeSchema.safeParse(value);
    if (!parsed.success) return failure("SOURCE_INVALID", `${index.view} navigation requires valid edges.`, { field: `${field}.edges` });
    edges.push(parsed.data);
  }
  const linked = indexEdges(index.view, edges, nodes, `${field}.edges`);
  if (!linked.ok) return linked;
  for (const edge of index.snapshot.edges) {
    if (!linked.data.identities.has(edgeIdentity(edge))) {
      return failure("SOURCE_INVALID", `${index.view} navigation omits a loaded relation ${edge.src} -> ${edge.dst}.`, {
        chunk: edge.dst, field: `${field}.edges`,
      });
    }
  }
  let artifacts: Specs.ArtifactBinding[] | undefined;
  if (graph.data.artifacts !== undefined) {
    const values = denseArray(graph.data.artifacts, field + ".artifacts");
    if (!values.ok) return values;
    artifacts = [];
    for (const value of values.data) {
      const parsed = SpecsArtifactBindingSchema.safeParse(value);
      if (!parsed.success || parsed.data.tdd !== undefined || !nodes.has(parsed.data.owner)) {
        return failure("SOURCE_INVALID", "Discussion navigation requires valid artifact bindings.", { field: field + ".artifacts" });
      }
      artifacts.push(parsed.data);
    }
  }
  return success({ ...index, incoming: linked.data.incoming, outgoing: linked.data.outgoing,
    navigation: { nodes, nodesByFile, ...(artifacts === undefined ? {} : { artifacts }) } });
}

function migrationSourceIndex(snapshot: Specs.Snapshot, prdOnly = false): Protocol.Result<SnapshotIndex | null> {
  const migration = snapshot.migration;
  if (migration === undefined) return success(null);
  const chunks = prdOnly ? migration.sourceChunks.filter(({ layer }) => layer === "prd") : migration.sourceChunks;
  if (chunks.length === 0) return success(null);
  const documents = prdOnly ? migration.sourceDocuments.filter(({ file }) => specLayer(file) === "prd") : migration.sourceDocuments;
  const versions: Protocol.VersionRef[] = [];
  for (const chunk of chunks) versions.push(chunk.source.version);
  for (const document of documents) versions.push(document.version);
  const version = versions[0] ?? snapshot.version;
  if (versions.some((candidate) => !sameVersion(candidate, version))) {
    return failure("SOURCE_INVALID", "Migration source view mixes multiple VersionRefs.", {
      field: "current.migration.sourceDocuments",
    });
  }
  const sourceSnapshot: Specs.Snapshot = {
    profile: migration.sourceProfile ?? "legacy-v019",
    project: snapshot.project,
    version,
    revision: migration.baselineFingerprint,
    chunks,
    edges: prdOnly ? [] : migration.sourceEdges,
    documents,
    artifacts: [],
    testCoverage: prdOnly ? [] : migration.sourceTestCoverage,
    interfaceExports: prdOnly ? [] : migration.sourceInterfaceExports,
    dependencyUses: prdOnly ? [] : migration.sourceDependencyUses,
    retiring: [],
  };
  return buildIndex("before", sourceSnapshot);
}

function sameRanges(left: readonly Specs.ChunkRange[], right: readonly Specs.ChunkRange[]): boolean {
  if (left.length !== right.length) return false;
  return left.every((range, index) => {
    const candidate = right[index];
    return candidate !== undefined && range.id === candidate.id
      && range.startByte === candidate.startByte && range.endByte === candidate.endByte
      && range.sha256 === candidate.sha256;
  });
}

function loadDocument(index: SnapshotIndex, file: Protocol.SpecFile): Protocol.Result<Specs.ParsedSpecDocument> {
  const cached = index.parsedDocuments.get(file);
  if (cached !== undefined) return cached;
  const document = index.documents.get(file);
  if (document === undefined) {
    const missing = failure<Specs.ParsedSpecDocument>(
      "SOURCE_MISSING",
      `${index.view} source document ${file} is missing.`,
      { file, field: `${index.view}.documents` },
    );
    index.parsedDocuments.set(file, missing);
    return missing;
  }
  const parsed = parseSpecDocument({ file, version: document.version, content: document.content });
  if (!parsed.ok) {
    index.parsedDocuments.set(file, parsed);
    return parsed;
  }
  if (parsed.data.document.sha256 !== document.sha256
    || parsed.data.document.headerEndByte !== document.headerEndByte
    || !sameRanges(parsed.data.document.chunks, document.chunks)) {
    const invalid = failure<Specs.ParsedSpecDocument>(
      "SOURCE_INVALID",
      `${index.view} document ${file} does not match its captured bytes and ranges.`,
      { file, field: `${index.view}.documents` },
    );
    index.parsedDocuments.set(file, invalid);
    return invalid;
  }
  const stored = index.chunksByFile.get(file) ?? [];
  if (stored.length !== parsed.data.chunks.length) {
    const invalid = failure<Specs.ParsedSpecDocument>(
      "SOURCE_INVALID",
      `${index.view} document ${file} and its chunk snapshot have different membership.`,
      { file, field: `${index.view}.chunks` },
    );
    index.parsedDocuments.set(file, invalid);
    return invalid;
  }
  for (const projected of parsed.data.chunks) {
    const chunk = index.chunks.get(projected.id);
    if (chunk === undefined || chunk.file !== file || (index.indexed === undefined && chunk.content !== projected.content)
      || chunk.title !== projected.title
      // Legacy readers preserve a graph/index summary when the original body
      // has none. An explicit body summary and all new-profile data stay exact.
      || (chunk.summary !== projected.summary &&
        !(index.snapshot.profile === "legacy-v019" && projected.summary === null))
      || chunk.startLine !== projected.startLine || chunk.source.sha256 !== projected.source.sha256) {
      const invalid = failure<Specs.ParsedSpecDocument>(
        "SOURCE_INVALID",
        `${index.view} chunk ${projected.id} does not match source document ${file}.`,
        { file, chunk: projected.id, field: `${index.view}.chunks` },
      );
      index.parsedDocuments.set(file, invalid);
      return invalid;
    }
  }
  const loaded = success(parsed.data);
  index.parsedDocuments.set(file, loaded);
  return loaded;
}

function indexedFileChunks(index: SnapshotIndex, file: Protocol.SpecFile): Protocol.Result<Specs.Chunk[]> {
  const chunks = index.chunksByFile.get(file) ?? [];
  const hasDocument = index.correction?.files.has(file) ?? index.indexed?.files.has(file) ?? index.documents.has(file);
  if (chunks.length === 0 && !hasDocument) {
    return index.navigation?.nodesByFile.has(file) === true
      ? failure("SOURCE_MISSING", `${index.view} source document ${file} is missing.`, { file, field: `${index.view}.documents` })
      : success([]);
  }
  if (chunks.length === 0 || !hasDocument) {
    return failure("SOURCE_INVALID", `${index.view} SpecFile ${file} has incomplete document/chunk state.`, {
      file,
      field: chunks.length === 0 ? `${index.view}.chunks` : `${index.view}.documents`,
    });
  }
  if (index.navigation !== undefined && index.navigation.nodesByFile.get(file)?.length !== chunks.length) {
    return failure("SOURCE_INVALID", `${index.view} SpecFile ${file} does not match its navigation membership.`, {
      file, field: `${index.view}.chunks`,
    });
  }
  return success(chunks);
}

function fileChunks(index: SnapshotIndex, file: Protocol.SpecFile): Protocol.Result<Specs.Chunk[]> {
  const chunks = indexedFileChunks(index, file);
  if (!chunks.ok || chunks.data.length === 0) return chunks;
  const loaded = loadDocument(index, file);
  return loaded.ok ? chunks : loaded;
}

function rootOfFile(index: SnapshotIndex, file: Protocol.SpecFile): Protocol.Result<Specs.Chunk> {
  const chunks = indexedFileChunks(index, file);
  if (!chunks.ok) return chunks;
  const roots = chunks.data.filter((chunk) => chunk.role === "root" && chunk.containingChunk === null);
  if (roots.length !== 1) {
    return failure("SOURCE_INVALID", `${index.view} SpecFile ${file} does not have exactly one real root.`, {
      file,
      field: `${index.view}.chunks`,
    });
  }
  return success(roots[0]!);
}

function fullChunk(index: SnapshotIndex, id: Protocol.ChunkId): Protocol.Result<Specs.ChunkText> {
  const chunk = index.chunks.get(id);
  if (chunk === undefined) {
    return failure("SOURCE_MISSING", `${index.view} chunk ${id} is missing.`, {
      chunk: id,
      field: `${index.view}.chunks`,
    });
  }
  const section = index.indexed?.sections.get(id);
  if (section !== undefined) {
    const parsed = parseSelectedSection(index, chunk, section);
    if (!parsed.ok) return parsed;
    return success({ source: chunk.source, content: section });
  }
  const document = loadDocument(index, chunk.file);
  if (!document.ok) return document;
  const parsed = document.data.chunks.find((candidate) => candidate.id === id);
  if (parsed === undefined) {
    return failure("SOURCE_INVALID", `${index.view} document ${chunk.file} does not contain ${id}.`, {
      file: chunk.file,
      chunk: id,
    });
  }
  return success({ source: parsed.source, content: parsed.content });
}

function parseSelectedSection(index: SnapshotIndex, chunk: Specs.Chunk, content: string): Protocol.Result<Specs.ParsedSpecDocument> {
  const parsed = parseSpecDocument({ file: chunk.file, version: chunk.source.version, content });
  if (!parsed.ok) {
    if (parsed.details === undefined) return parsed;
    return { ...parsed, details: { ...parsed.details, issues: parsed.details.issues.map(issue => ({
      ...issue, ...(issue.line === undefined ? {} : { line: issue.line + chunk.startLine - 1 }),
    })) } };
  }
  const [found] = parsed.data.chunks;
  if (found === undefined || parsed.data.chunks.length !== 1 || found.content !== content ||
      !sameSource(found.source, chunk.source) || found.title !== chunk.title ||
      (found.summary !== chunk.summary && !(index.snapshot.profile === "legacy-v019" && found.summary === null))) {
    return failure("SOURCE_INVALID", "Selected section does not match its indexed Markdown chunk.", { file: chunk.file, chunk: chunk.id });
  }
  return parsed;
}

function selectedInterface(index: SnapshotIndex, chunk: Specs.Chunk): Protocol.Result<Specs.InterfaceText> {
  // Reuse the Markdown projection reader with this one original chunk. Its
  // logical source and exact text survive; offsets are local to the material.
  let content = index.indexed?.sections.get(chunk.id);
  if (content === undefined) {
    const loaded = fullChunk(index, chunk.id);
    if (!loaded.ok) return loaded;
    content = loaded.data.content;
  }
  const section = parseSelectedSection(index, chunk, content);
  if (!section.ok) return section;
  const reader = createChunkReader({ snapshot: {
    project: index.snapshot.project, version: index.snapshot.version, profile: index.snapshot.profile,
    revision: index.snapshot.revision, chunks: [{ ...chunk, content, startLine: 1 }], documents: [section.data.document],
    edges: [], artifacts: [], testCoverage: [], interfaceExports: [], dependencyUses: [], retiring: [],
  } });
  return reader.ok ? reader.data.read(chunk.id, "public-interface") : reader;
}

function publicInterface(index: SnapshotIndex, id: Protocol.ChunkId): Protocol.Result<Specs.InterfaceText> {
  const cached = index.interfaces.get(id);
  if (cached !== undefined) return cached;
  const chunk = index.chunks.get(id);
  if (chunk === undefined) {
    const missing = failure<Specs.InterfaceText>("SOURCE_MISSING", `${index.view} chunk ${id} is missing.`, {
      chunk: id,
    });
    index.interfaces.set(id, missing);
    return missing;
  }
  if (index.indexed !== undefined) {
    const projected = selectedInterface(index, chunk);
    index.interfaces.set(id, projected);
    return projected;
  }
  const loaded = loadDocument(index, chunk.file);
  if (!loaded.ok) {
    index.interfaces.set(id, loaded);
    return loaded;
  }
  index.chunkReader ??= createChunkReader({ snapshot: index.snapshot });
  if (!index.chunkReader.ok) {
    index.interfaces.set(id, index.chunkReader);
    return index.chunkReader;
  }
  const projected = index.chunkReader.data.read(id, "public-interface");
  index.interfaces.set(id, projected);
  return projected;
}

function sourceVersionKey(version: Protocol.VersionRef): string {
  return version.kind === "baseline" ? "baseline" : `version:${version.id}`;
}

function sameSource(left: Protocol.Source, right: Protocol.Source): boolean {
  return left.file === right.file && left.chunk === right.chunk && left.sha256 === right.sha256 && sameVersion(left.version, right.version);
}

function copySource(source: Protocol.Source): Protocol.Source {
  return { ...source, version: { ...source.version } };
}

function itemKey(
  view: SourceView,
  source: Protocol.Source,
  projection: SourceProjection,
  text: string,
  continuation?: Item["continuation"],
  ranges?: Item["ranges"],
): string {
  return sha256(canonical({
    view,
    source: {
      file: source.file,
      chunk: source.chunk,
      version: sourceVersionKey(source.version),
      sha256: source.sha256,
    },
    projection,
    textSha256: sha256(Buffer.from(text, "utf8")),
    ...(continuation === undefined ? {} : { continuation }),
    ...(ranges === undefined ? {} : { ranges }),
  }));
}

type HistoricalContractScope = "scoped" | "provider" | "owned";

class SourceCollector {
  constructor(readonly selection?: { files: Set<Protocol.SpecFile>; chunks: Map<Protocol.ChunkId, Protocol.SpecFile> },
    private readonly selectionView: SourceView = "current", readonly signatureClosure = selection === undefined,
    readonly historicalContractLayout = false, readonly scopedContracts = !historicalContractLayout,
    private readonly historicalScope?: HistoricalContractScope, readonly analysis = new ContractAnalysis()) {}

  get originalScopedContracts(): boolean {
    return this.historicalScope === "scoped";
  }

  get ownedContracts(): boolean {
    return this.scopedContracts && (this.historicalScope === undefined || this.historicalScope === "owned");
  }

  get directDefinitionContracts(): boolean {
    return this.scopedContracts && this.historicalScope === undefined;
  }

  selectChunk(index: SnapshotIndex, id: Protocol.ChunkId): Protocol.Result<null> {
    const chunk = index.chunks.get(id);
    if (chunk === undefined) return failure("SOURCE_MISSING", `${index.view} chunk ${id} is missing.`, { chunk: id });
    if (index.view === this.selectionView) this.selection?.chunks.set(id, chunk.file);
    return success(null);
  }

  aliasFiles: Set<Protocol.SpecFile> | undefined;
  readonly items = new Map<string, MutableItem>();
  readonly documents = new Map<string, MutableItem>();
  readonly edges = new Map<string, { view: SourceView; edge: Specs.Edge }>();

  addEdge(view: SourceView, edge: Specs.Edge): void {
    this.edges.set(`${view}\u0000${edgeIdentity(edge)}`, { view, edge });
  }

  private merge(item: MutableItem, origins: Iterable<string>, roles: Iterable<SourceRole>): void {
    for (const origin of origins) item.originSet.add(origin);
    for (const role of roles) item.roleSet.add(role);
  }

  private add(
    view: SourceView,
    source: Protocol.Source,
    projection: SourceProjection,
    coveredChunks: Protocol.Source[],
    text: string,
    origins: Iterable<string>,
    roles: Iterable<SourceRole>,
    ranges?: Item["ranges"],
  ): MutableItem {
    const key = itemKey(view, source, projection, text, undefined, ranges);
    let item = this.items.get(key);
    if (item === undefined) {
      item = {
        key,
        view,
        source,
        projection,
        coveredChunks,
        text,
        originSet: new Set(),
        roleSet: new Set(),
        ...(ranges === undefined ? {} : { ranges }),
      };
      this.items.set(key, item);
    }
    this.merge(item, origins, roles);
    return item;
  }

  addDocument(
    index: SnapshotIndex,
    file: Protocol.SpecFile,
    origins: Iterable<string>,
    roles: Iterable<SourceRole>,
  ): Protocol.Result<null> {
    if (this.selection !== undefined) {
      const root = rootOfFile(index, file);
      if (!root.ok) return root;
      if (index.view === this.selectionView) this.selection.files.add(file);
      return success(null);
    }
    const document = loadDocument(index, file);
    if (!document.ok) return document;
    const root = rootOfFile(index, file);
    if (!root.ok) return root;
    const covered: Protocol.Source[] = [];
    for (const range of document.data.document.chunks) {
      const chunk = index.chunks.get(range.id);
      if (chunk === undefined) {
        return failure("SOURCE_INVALID", `${index.view} document ${file} contains ghost chunk ${range.id}.`, {
          file,
          chunk: range.id,
        });
      }
      covered.push(chunk.source);
    }
    const source: Protocol.Source = {
      file,
      chunk: root.data.id,
      version: document.data.document.version,
      sha256: document.data.document.sha256,
    };
    const docIdentity = `${index.view}\u0000${file}\u0000${sourceVersionKey(source.version)}\u0000${source.sha256}`;
    let item = this.documents.get(docIdentity);
    if (item === undefined) {
      item = this.add(
        index.view,
        source,
        "document",
        covered,
        document.data.document.content,
        origins,
        roles,
      );
      this.documents.set(docIdentity, item);
      for (const candidate of [...this.items.values()]) {
        if (candidate !== item && candidate.view === index.view && candidate.source.file === file
          && candidate.projection === "content" && covered.some((entry) =>
            entry.chunk === candidate.source.chunk && entry.sha256 === candidate.source.sha256 &&
            sameVersion(entry.version, candidate.source.version))) {
          this.merge(item, candidate.originSet, candidate.roleSet);
          this.items.delete(candidate.key);
        }
      }
    } else {
      this.merge(item, origins, roles);
    }
    return success(null);
  }

  addContent(
    index: SnapshotIndex,
    id: Protocol.ChunkId,
    origins: Iterable<string>,
    roles: Iterable<SourceRole>,
    ancestorScope?: Closure,
  ): Protocol.Result<null> {
    const chunk = index.chunks.get(id);
    if (chunk === undefined) {
      return failure("SOURCE_MISSING", `${index.view} chunk ${id} is missing.`, { chunk: id });
    }
    if (this.selection !== undefined) return this.selectChunk(index, id);
    const captured = index.documents.get(chunk.file);
    const document = captured === undefined ? undefined : this.documents.get(
      `${index.view}\u0000${chunk.file}\u0000${sourceVersionKey(captured.version)}\u0000${captured.sha256}`,
    );
    if (document !== undefined) {
      this.merge(document, origins, roles);
      return success(null);
    }
    const projected = fullChunk(index, id);
    if (!projected.ok) return projected;
    const narrowed = ancestorScope === undefined ? success(undefined) : scopedAncestor(index, projected.data, ancestorScope, this);
    if (!narrowed.ok) return narrowed;
    this.add(index.view, projected.data.source, "content", [], narrowed.data?.text ?? projected.data.content, origins, roles, narrowed.data?.ranges);
    return success(null);
  }

  addPrdChange(view: SourceView, chunk: Specs.Chunk): void {
    for (const item of this.documents.values()) {
      if (item.view === view && item.coveredChunks.some((source) => sameSource(source, chunk.source))) {
        this.merge(item, [chunk.id], ["requirement"]);
        return;
      }
    }
    this.add(view, chunk.source, "content", [], chunk.content, [chunk.id], ["requirement"]);
  }

  addInterface(
    index: SnapshotIndex,
    projected: Exclude<Specs.InterfaceText, { state: "missing" }>,
    origins: Iterable<string>,
    roles: Iterable<SourceRole>,
    selection?: OriginalSelection,
  ): void {
    const ranges = selection === undefined || !this.scopedContracts || selection.text === projected.content
      ? undefined : selection.ranges;
    this.add(index.view, projected.source, "public-interface", [], selection?.text ?? projected.content, origins, roles, ranges);
  }

  finish(): { items: Item[]; edges: Bundle["edges"] } {
    const items = [...this.items.values()].map((item): Item => ({
      key: item.key,
      view: item.view,
      source: copySource(item.source),
      projection: item.projection,
      coveredChunks: item.coveredChunks.map(copySource),
      text: item.text,
      origins: sortedUnique(item.originSet),
      roles: ROLE_ORDER.filter((role) => item.roleSet.has(role)),
      ...(item.ranges === undefined ? {} : { ranges: item.ranges.map(([start, end]) => [start, end]) }),
    })).sort((left, right) => compareText(left.key, right.key));
    const edges = [...this.edges.values()].map(({ view, edge }) => ({
      view,
      edge: { ...edge },
    })).sort((left, right) => compareFields(
      [left.view, left.edge.src, left.edge.rel, left.edge.dst],
      [right.view, right.edge.src, right.edge.rel, right.edge.dst],
    ));
    return { items, edges };
  }
}

function addRole(
  selected: Map<Protocol.ChunkId, Set<SourceRole>>,
  id: Protocol.ChunkId,
  role: SourceRole,
): void {
  const roles = selected.get(id);
  if (roles === undefined) selected.set(id, new Set([role]));
  else roles.add(role);
}

function addLink(
  links: Map<Protocol.ChunkId, Set<Protocol.ChunkId>>,
  parent: Protocol.ChunkId,
  child: Protocol.ChunkId,
): void {
  const children = links.get(parent);
  if (children === undefined) links.set(parent, new Set([child]));
  else children.add(child);
}

function hasDecomposition(outgoing: ReadonlyMap<Protocol.ChunkId, readonly Specs.Edge[]>, id: Protocol.ChunkId): boolean {
  return (outgoing.get(id) ?? []).some(({ rel }) => rel === "decomposes");
}

function isDirectStructuralParent(child: Specs.NodeFact, parent: Specs.NodeFact | undefined, relation: Protocol.Relation): boolean {
  if (relation === "derives") {
    return child.layer === "fsd" && parent?.layer === "prd" && parent.role === "root" && parent.containingChunk === null;
  }
  return parent?.layer === "fsd" && parent.role === "responsibility" && parent.file !== child.file &&
    (child.layer === "tdd" ? relation === "details" : relation === "decomposes");
}

function walkUpstream(
  index: { view: SourceView; chunks: ReadonlyMap<Protocol.ChunkId, Specs.NodeFact>;
    incoming: ReadonlyMap<Protocol.ChunkId, readonly Specs.Edge[]>;
    graphSchema?: Specs.Snapshot["graphSchema"] },
  seeds: Map<Protocol.ChunkId, Set<SourceRole>>,
  historicalDiscussion = false,
): Protocol.Result<Closure> {
  const direct = isDirectGraph(index);
  // Historical discussion follows the original edges and uses containment to locate roots.
  const selected = new Map<Protocol.ChunkId, Set<SourceRole>>();
  const navigation = new Set<Protocol.ChunkId>();
  const links = new Map<Protocol.ChunkId, Set<Protocol.ChunkId>>();
  const traversed = new Map<string, Specs.Edge>();
  const queue: Protocol.ChunkId[] = [];
  for (const [id, roles] of seeds) {
    for (const role of roles) addRole(selected, id, role);
    queue.push(id);
  }
  const expanded = new Set<Protocol.ChunkId>();
  for (let cursor = 0; cursor < queue.length; cursor += 1) {
    const id = queue[cursor]!;
    const chunk = index.chunks.get(id);
    if (chunk === undefined) {
      return failure("SOURCE_MISSING", `${index.view} source chunk ${id} is missing.`, {
        chunk: id,
        field: `${index.view}.chunks`,
      });
    }
    if (expanded.has(id)) continue;
    expanded.add(id);
    if (chunk.containingChunk !== null) {
      const container = index.chunks.get(chunk.containingChunk);
      if (container === undefined || container.file !== chunk.file || (direct &&
        (container.layer !== chunk.layer || container.role !== "root" || container.containingChunk !== null))) {
        return failure("SOURCE_INVALID", `${index.view} chunk ${id} has an invalid containing chunk.`, {
          file: chunk.file,
          chunk: id,
          field: `${index.view}.chunks.containingChunk`,
        });
      }
      if ((direct || historicalDiscussion) && container.layer !== "prd" && !seeds.has(container.id)) {
        navigation.add(container.id);
      }
      addRole(selected, container.id, "ancestor");
      addLink(links, container.id, id);
      queue.push(container.id);
    }
    const structural = (index.incoming.get(id) ?? []).filter((edge) => STRUCTURAL_RELATIONS.has(edge.rel));
    if (direct && chunk.layer === "prd" && structural.length !== 0) {
      return failure("SOURCE_INVALID", `${index.view} PRD chunk ${id} cannot have a structural parent.`, {
        file: chunk.file, chunk: id, field: `${index.view}.edges`,
      });
    }
    if (direct && chunk.layer !== "prd") {
      const relationship = structural[0];
      if (chunk.role === "root" && structural.length !== 1) {
        return failure(structural.length === 0 ? "SOURCE_MISSING" : "TARGET_NOT_UNIQUE", `${index.view} root ${id} needs one structural parent.`, {
          file: chunk.file, chunk: id, field: `${index.view}.edges`,
        });
      }
      if ((chunk.role !== "root" && relationship !== undefined) || (relationship !== undefined &&
        !isDirectStructuralParent(chunk, index.chunks.get(relationship.src), relationship.rel))) {
        return failure("SOURCE_INVALID", `${index.view} chunk ${id} has an invalid structural parent.`, {
          file: chunk.file, chunk: id, field: `${index.view}.edges`,
        });
      }
    }
    for (const edge of structural) {
      traversed.set(edgeIdentity(edge), edge);
      addRole(selected, edge.src, "ancestor");
      addLink(links, edge.src, id);
      queue.push(edge.src);
    }
  }

  const origins = new Map<Protocol.ChunkId, Set<Protocol.ChunkId>>();
  const originQueue: { node: Protocol.ChunkId; origin: Protocol.ChunkId }[] = [];
  for (const id of selected.keys()) {
    if (index.chunks.get(id)?.layer === "prd") originQueue.push({ node: id, origin: id });
  }
  for (let cursor = 0; cursor < originQueue.length; cursor += 1) {
    const state = originQueue[cursor]!;
    let known = origins.get(state.node);
    if (known === undefined) {
      known = new Set();
      origins.set(state.node, known);
    }
    if (known.has(state.origin)) continue;
    known.add(state.origin);
    for (const child of links.get(state.node) ?? []) {
      originQueue.push({ node: child, origin: state.origin });
    }
  }
  for (const id of selected.keys()) {
    if ((origins.get(id)?.size ?? 0) === 0) {
      const file = index.chunks.get(id)?.file;
      return failure("SOURCE_MISSING", `${index.view} source ${id} cannot be traced to a real PRD origin.`, {
        ...(file === undefined ? {} : { file }),
        chunk: id,
        field: `${index.view}.edges`,
      });
    }
  }
  return success({ selected, navigation, origins, edges: [...traversed.values()] });
}

/** Identify definitions inside the tested module so only the exported public clause can be read. */
function isInternalModuleDefinition(index: SnapshotIndex, definition: Protocol.ChunkId, moduleRoot: Protocol.ChunkId): boolean {
  const nodes = index.navigation?.nodes ?? index.chunks;
  const members = index.navigation?.nodesByFile ?? index.chunksByFile;
  let file = nodes.get(definition)?.file;
  const seen = new Set<Protocol.ChunkId>();
  while (file !== undefined) {
    const root = members.get(file)?.find(node => node.role === "root" && node.containingChunk === null);
    if (root === undefined || seen.has(root.id)) return false;
    if (root.id === moduleRoot) return true;
    seen.add(root.id);
    const parent = (index.incoming.get(root.id) ?? []).find(edge => edge.rel === "decomposes" || edge.rel === "details");
    file = parent === undefined ? undefined : nodes.get(parent.src)?.file;
  }
  return false;
}

type InterfaceExport = Specs.Snapshot["interfaceExports"][number];
type ContractRequest = Parameters<typeof collectLegacyInterface>[0] & {
  followSignatureTypes?: boolean;
  scopeSymbols?: boolean;
  projectPublic?: true;
  directSymbols?: ReadonlySet<string>;
};

function selectedContractExports(records: readonly InterfaceExport[], boundary: Protocol.ChunkId,
  symbols?: ReadonlySet<string>): Protocol.Result<InterfaceExport[]> {
  const selected = records.filter((record) => record.boundary === boundary && (symbols === undefined || symbols.has(record.symbol)))
    .sort((left, right) => compareText(left.symbol, right.symbol));
  if (selected.some((record, index) => selected[index - 1]?.symbol === record.symbol)) {
    return failure("SOURCE_INVALID", `Duplicate interface export on ${boundary}.`, { chunk: boundary, field: "interfaceExports" });
  }
  return success(selected);
}

function contractDefinition(nodes: ReadonlyMap<Protocol.ChunkId, Specs.NodeFact>, record: InterfaceExport): Protocol.Result<Specs.NodeFact> {
  const definition = nodes.get(record.definition);
  return definition === undefined
    ? failure("SOURCE_MISSING", `Exported definition ${record.definition} is missing.`, {
      chunk: record.definition, field: "interfaceExports.definition",
    })
    : success(definition);
}

function dependencySymbols(uses: readonly Specs.Snapshot["dependencyUses"][number][]): ReadonlySet<string> | undefined {
  const symbols = new Set(uses.flatMap((use) => use.symbols));
  return symbols.size === 0 ? undefined : symbols;
}

function contractSymbolPresent(text: string, symbol: string): boolean {
  const escaped = symbol.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^$\\p{ID_Continue}.])${escaped}(?![$\\p{ID_Continue}.])`, "u").test(text);
}

type PresentInterface = Extract<Specs.InterfaceText, { state: "present" }>;

function contractTitleMatches(title: string, symbol: string): boolean {
  const name = title.split("<", 1)[0]!;
  return title === symbol || name === symbol || (!symbol.includes(".") && name.endsWith(`.${symbol}`));
}

const CONTRACT_SIGNATURE_ROWS = new Set([
  "完整声明", "接口声明", "完整签名", "函数签名", "声明", "签名", "declaration", "signature", "调用签名", "包内声明", "调用",
]);
const CONTRACT_TYPE_ROWS = /^(?:完整声明|完整类型声明|接口声明|类型声明|包内声明|声明|declaration)$/iu;
const CONTRACT_ARGUMENT_ROWS = /^(?:输入|参数|调用条件|(?:input|parameters?|arguments?)\b)/iu;
const CONTRACT_RESULT_ROWS = /(?:返回|结果|成功|失败|行为|副作用|\b(?:returns?|results?|outputs?|success|errors?|behavio[u]?r)\b)/iu;

type ContractProseMode = "declarations" | "prose" | "historical";

function* contractProseLines(text: string, mode: ContractProseMode): Iterable<string> {
  const headings: { level: number; title: string }[] = [];
  let fence: { marker: string; width: number; declaration: boolean } | undefined;
  for (const line of text.split(/\r\n|\n|\r/)) {
    if (fence !== undefined) {
      const close = /^ {0,3}(`+|~+)[ \t]*$/.exec(line)?.[1];
      if (close !== undefined && close[0] === fence.marker && close.length >= fence.width) {
        fence = undefined;
        yield "";
      } else {
        yield fence.declaration ? line : "";
      }
      continue;
    }
    const heading = /^ {0,3}(#{1,6})[ \t]+(.+?)[ \t]*$/.exec(line);
    if (heading !== null) {
      const level = heading[1]!.length;
      while (headings.at(-1) !== undefined && headings.at(-1)!.level >= level) headings.pop();
      headings.push({ level, title: heading[2]!.replace(/[ \t]+#+$/, "") });
    }
    const example = mode !== "historical" && headings.some(({ title }) => /^(?:(?:Node|CLI) 用法|[^|]*(?:示例|样例)|Example|Usage)$/iu.test(title));
    const open = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (open !== null && (open[1]![0] === "~" || !open[2]!.includes("`"))) {
      const declaration = mode === "declarations" && !example && /^(?:ts|typescript)$/iu.test(open[2]!.trim()) &&
        headings.some(({ title }) => /^(?:对外接口|(?:完整|同版本完整)?(?:数据与函数|值与函数|函数|数据|共用类型|类型|接口)?声明|规格语义与存储值类型)$/u.test(title));
      fence = { marker: open[1]![0]!, width: open[1]!.length, declaration };
      yield "";
      continue;
    }
    yield example || /^(?: {4}| {0,3}\t| {0,3}>)/.test(line) ? "" : line;
  }
}

function contractDeclarationSyntax(symbol: string): { type: RegExp; signature: RegExp } {
  const qualified = symbol.split("<", 1)[0]!;
  const name = qualified.split(".").at(-1)!;
  const escape = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const modifiers = String.raw`(?:export[ \t]+)?(?:declare[ \t]+)?(?:async[ \t]+)?`;
  const identifiers = `(?:${escape(qualified)}|${escape(name)})`;
  return {
    type: new RegExp(`^${modifiers}(?:type|interface|class|enum|namespace|const|let|var)[ \\t]+${escape(name)}(?![$\\p{ID_Continue}])(?:[ \\t]*[<={:]|[ \\t]+(?:extends|implements)\\b)`, "u"),
    signature: new RegExp(`^${modifiers}(?:function[ \\t]+)?${identifiers}(?:[ \\t]*<[^>]*>)?[ \\t]*\\([^\r\n]*\\)[ \\t]*:[ \\t]*[^ \\t=]`, "u"),
  };
}

function contractDeclaresSymbol(lines: Iterable<string>, symbol: string): boolean {
  const syntax = contractDeclarationSyntax(symbol);
  for (const line of lines) {
    const declaration = line.trim().replace(/^[-*][ \t]+/, "").replace(/^`([^`]+)`$/, "$1");
    if (syntax.type.test(declaration) || (declaration.endsWith(";") && /^(?:export\s+)?(?:declare\s+)?(?:async\s+)?function\s/.test(declaration) &&
      syntax.signature.test(declaration))) return true;
  }
  return false;
}

function contractTableCells(line: string): string[] | undefined {
  const row = line.trim();
  if (!row.startsWith("|") || !row.endsWith("|")) return undefined;
  const cells = row.slice(1, -1).split(/(?<!\\)\|/u).map((cell) => cell.trim().replaceAll("\\|", "|"));
  return cells.length < 2 ? undefined : cells;
}

function contractTableLabel(label: string): string {
  return label.replace(/^\*\*([^*]+)\*\*$/, "$1").replace(/^`([^`]+)`$/, "$1").trim().toLowerCase();
}

function declarationLines(lines: readonly string[], symbol: string): string[] {
  const syntax = contractDeclarationSyntax(symbol);
  const declarations: string[] = [];
  for (const [index, line] of lines.entries()) {
    const declaration = line.trim().replace(/^[-*][ \t]+/, "").replace(/^`([^`]+)`$/, "$1");
    const type = syntax.type.test(declaration);
    const callable = /^(?:export\s+)?(?:declare\s+)?(?:async\s+)?function\s/.test(declaration);
    if (!type && !callable) continue;
    const body = [declaration];
    if (/[{=|(:,<]\s*$/.test(declaration)) {
      const indent = line.search(/\S/);
      for (const next of lines.slice(index + 1)) {
        if (next.trim() !== "" && next.search(/\S/) <= indent && !/^\s*[|&})\]>;]/.test(next)) break;
        body.push(next);
        if (next.search(/\S/) <= indent && /[;}]\s*$/.test(next)) break;
      }
    }
    if (type || (body.at(-1)?.trimEnd().endsWith(";") && syntax.signature.test(body.join(" ")))) {
      declarations.push(body.join("\n"));
    }
  }
  return declarations;
}

/** Select declaration text from the public clause, without including descriptions and example rows. */
function namedClauseDeclarations(body: string, lines: readonly string[], symbol: string, historical: boolean): string[] {
  if (historical && contractDeclaresSymbol(lines, symbol)) return [body];
  const declarations = historical ? [] : declarationLines(lines, symbol);
  const syntax = contractDeclarationSyntax(symbol);
  const rows = lines.map(contractTableCells);
  for (let i = 0; i < rows.length - 1; i += 1) {
    const header = rows[i];
    const separator = rows[i + 1];
    if (header === undefined || separator?.length !== header.length || !separator.every((cell) => /^:?-+:?$/u.test(cell))) continue;
    const dataRows: string[][] = [];
    for (i += 2; i < rows.length; i += 1) {
      const row = rows[i];
      if (row === undefined) break;
      if (row.length === header.length) dataRows.push(row);
    }
    const alias = namedContractTypeAlias(symbol, dataRows);
    if (historical && alias !== undefined) return [body];
    const aliasType = alias === undefined ? undefined : contractDeclarationSyntax(alias).type;
    const table = dataRows.map(([label, declaration]) => ({ label: contractTableLabel(label!), declaration: declaration! }));
    const overloads: string[] = [];
    for (const { label, declaration } of table) {
      if (!historical && /^(?:(?:node|typescript)\s*)?(?:返回重载|调用重载|签名重载|重载|overloads?)$/iu.test(label)) {
        overloads.push(...[...declaration.matchAll(/`([^`]+)`/gu)].map(([, code]) => code!));
        continue;
      }
      if (!CONTRACT_SIGNATURE_ROWS.has(label) && (aliasType === undefined || !CONTRACT_TYPE_ROWS.test(label))) continue;
      // A generic call row also needs the input and result rows that distinguish it from usage or an example.
      if (label === "调用" && (!table.some((row) => CONTRACT_ARGUMENT_ROWS.test(row.label)) ||
        !table.some((row) => CONTRACT_RESULT_ROWS.test(row.label)))) continue;
      const codeSpans = historical ? [/^`([^`]+)`/.exec(declaration)?.[1] ?? declaration]
        : [...declaration.matchAll(/`([^`]+)`/gu)].map(([, code]) => code!);
      for (const code of codeSpans.length === 0 ? [declaration] : codeSpans) {
        if (syntax.type.test(code) || syntax.signature.test(code) || aliasType?.test(code)) declarations.push(code);
      }
    }
    if (declarations.length > 0) declarations.push(...overloads);
  }
  return declarations;
}

function remembered<Key, Value>(entries: Map<Key, Value>, key: Key, read: () => Value): Value {
  const cached = entries.get(key);
  if (cached !== undefined) return cached;
  const value = read();
  entries.set(key, value);
  return value;
}

/** Reuse text analysis while source identities, roles and selection stay request-local. */
class ContractAnalysis {
  private readonly texts = new Map<string, ContractText>();
  private readonly references = new Map<readonly string[], string>();

  of(text: string): ContractText {
    return remembered(this.texts, text, () => new ContractText(text, this));
  }

  signature(declarations: readonly string[]): ContractText {
    return this.of(remembered(this.references, declarations, () => signatureReferences(declarations)));
  }
}

interface ContractSpans {
  byName: Map<string, NamedContractSection[]>;
  byPrimaryName: Map<string, NamedContractSection[]>;
  declarations: Map<string, NamedContractSection[]>;
}

class ContractText {
  private named?: Protocol.Result<NamedContractSection[]>;
  private found?: Protocol.Result<(ContractOccurrence | ContractMarkdownSection)[]>;
  private byShortName?: Map<string, string[]>;
  private bytes?: Buffer;
  private readonly matches = new Map<string, boolean>();
  private readonly proseLines = new Map<ContractProseMode, readonly string[]>();
  private readonly declarations = new Map<string, readonly string[]>();
  private readonly modernClauses = new Map<string, readonly string[]>();
  private readonly historicalClauses = new Map<string, readonly string[]>();
  private readonly clauseMatches = new Map<string, NamedContractSection[]>();
  private scopeSpans?: Protocol.Result<ContractSpans>;
  private readonly declaredMatches = new Map<string, boolean>();
  private readonly historicalMatches = new Map<string, boolean>();
  private rowReferences?: readonly string[];
  private aliases?: readonly string[];

  constructor(readonly text: string, private readonly analysis: ContractAnalysis) {}

  namedSections(): Protocol.Result<NamedContractSection[]> {
    return this.named ??= readNamedContractSections(this.text);
  }

  occurrences(): Protocol.Result<(ContractOccurrence | ContractMarkdownSection)[]> {
    return this.found ??= readContractOccurrences(this.text, { includeSections: true });
  }

  namedMatches(symbol: string): Protocol.Result<NamedContractSection[]> {
    const sections = this.namedSections();
    return sections.ok ? success(remembered(this.clauseMatches, symbol,
      () => sections.data.filter((section) => contractTitleMatches(section.symbol, symbol)))) : sections;
  }

  occurrenceRanges(symbol: string): Protocol.Result<NamedContractSection[]> {
    const spans = this.scopedSpans();
    return spans.ok ? success(spans.data.declarations.get(symbol) ?? []) : spans;
  }

  scopedSpans(): Protocol.Result<ContractSpans> {
    if (this.scopeSpans !== undefined) return this.scopeSpans;
    const sections = this.namedSections();
    if (!sections.ok) return this.scopeSpans = sections;
    const parsed = this.occurrences();
    if (!parsed.ok) return this.scopeSpans = parsed;
    const byName = new Map<string, NamedContractSection[]>();
    const byPrimaryName = new Map<string, NamedContractSection[]>();
    const declarations = new Map<string, NamedContractSection[]>();
    for (const entry of sections.data) {
      const name = contractIdentity(entry.symbol);
      addMapValue(byName, name, entry);
      addMapValue(byPrimaryName, name, entry);
    }
    for (const entry of parsed.data) {
      if (entry.kind === "section") continue;
      const name = contractIdentity(entry.symbol);
      addMapValue(byPrimaryName, name, entry);
      for (const key of new Set([name, ...entry.aliases.map(contractIdentity)])) {
        addMapValue(byName, key, entry);
        addMapValue(declarations, key, entry);
      }
    }
    return this.scopeSpans = success({ byName, byPrimaryName, declarations });
  }

  buffer(): Buffer {
    return this.bytes ??= Buffer.from(this.text, "utf8");
  }

  contains(symbol: string): boolean {
    return remembered(this.matches, symbol, () => contractSymbolPresent(this.text, symbol));
  }

  qualified(shortName: string): readonly string[] {
    if (this.byShortName === undefined) {
      this.byShortName = new Map();
      for (const [name] of this.text.matchAll(/[$_\p{ID_Start}][$_\p{ID_Continue}]*(?:\.[$_\p{ID_Start}][$_\p{ID_Continue}]*)+/gu)) {
        addMapValue(this.byShortName, name.slice(name.lastIndexOf(".") + 1), name);
      }
    }
    return this.byShortName.get(shortName) ?? [];
  }

  prose(mode: ContractProseMode): readonly string[] {
    return remembered(this.proseLines, mode, () => [...contractProseLines(this.text, mode)]);
  }

  declares(symbol: string, historical: boolean): boolean {
    const matches = historical ? this.historicalMatches : this.declaredMatches;
    return remembered(matches, symbol, () => contractDeclaresSymbol(this.prose(historical ? "historical" : "prose"), symbol));
  }

  declarationLines(symbol: string): readonly string[] {
    return remembered(this.declarations, symbol, () => declarationLines(this.prose("declarations"), symbol));
  }

  namedDeclarations(symbol: string, historical: boolean): readonly string[] {
    const clauses = historical ? this.historicalClauses : this.modernClauses;
    return remembered(clauses, symbol, () => {
      const body = this.analysis.of(this.text.replace(/^[^\r\n]*(?:\r\n|\n|\r|$)/, ""));
      return namedClauseDeclarations(body.text, body.prose(historical ? "historical" : "declarations"), symbol, historical);
    });
  }

  tableRowReferences(): readonly string[] {
    return this.rowReferences ??= this.text.split(/\r\n|\n|\r/u).flatMap((line) => {
      const row = contractTableCells(line);
      return row === undefined ? [] : row.slice(1).flatMap((cell) => [...cell.matchAll(/`([^`]+)`/gu)].map((match) => match[1]!));
    });
  }

  moduleAliases(): readonly string[] {
    return this.aliases ??= this.prose("prose").map(contractTableCells).flatMap((row) => {
      if (row === undefined || !/^(?:入口取得与运行环境|入口|类型(?:说明)?|source|module)$/iu.test(contractTableLabel(row[0]!))) return [];
      return [...row[1]!.matchAll(/`src\/([\w/\-]+)\.(?:tsx?|jsx?)`/gu)].map(([, path]) => path!.replace(/[/-]/g, "_"));
    });
  }
}

function compatibleBoundaryDeclaration(projected: Exclude<Specs.InterfaceText, { state: "missing" }> | undefined,
  record: InterfaceExport, hash: Protocol.Sha256 | undefined, historical: boolean, analysis: ContractAnalysis): boolean {
  const declaration = testedBoundaryDeclaresSymbol(projected, record, hash, historical, analysis);
  return declaration.ok && declaration.data;
}

function testedBoundaryDeclaresSymbol(projected: Exclude<Specs.InterfaceText, { state: "missing" }> | undefined,
  record: InterfaceExport, hash: Protocol.Sha256 | undefined, historical: boolean, analysis: ContractAnalysis): Protocol.Result<boolean> {
  if (projected?.state !== "present" || (historical && record.contractSha256 !== hash)) return success(false);
  const clause = namedContractSelection(analysis, projected, record.symbol);
  if (!clause.ok) return clause;
  if (record.contractSha256 !== hash && (clause.data === undefined || record.contractSha256 !== sha256(clause.data.text))) {
    return success(false);
  }
  return success(clause.data === undefined
    ? analysis.of(projected.content).declares(record.symbol, historical)
    : analysis.of(clause.data.text).namedDeclarations(record.symbol, historical).length > 0);
}

function namedContractSelection(analysis: ContractAnalysis, projected: PresentInterface, symbol: string, allowOccurrences = false):
  Protocol.Result<OriginalSelection | undefined> {
  const text = analysis.of(projected.content);
  const sections = text.namedMatches(symbol);
  if (!sections.ok) return sections;
  const matches = sections.data;
  if (matches.length > 1) {
    return failure("SOURCE_INVALID", `Public contract ${symbol} has more than one clause in its owning chunk.`, {
      chunk: projected.source.chunk, file: projected.source.file, field: "interfaceExports.symbol",
    });
  }
  const match = matches[0];
  if (match !== undefined) return readSourceRanges(text.buffer(), [[match.startByte, match.endByte]], projected.source);
  if (!allowOccurrences) return success(undefined);
  const occurrences = text.occurrenceRanges(contractIdentity(symbol));
  if (!occurrences.ok) return occurrences;
  const ranges: ModelInputInterval[] = [];
  for (const occurrence of occurrences.data) retainModelInputInterval(ranges, { start: occurrence.startByte, end: occurrence.endByte });
  const bytes = text.buffer();
  return ranges.length === 0 ? success(undefined) : readSourceRanges(bytes, ranges.map(({ start, end }) => [start, end]), projected.source);
}

type OriginalRange = NonNullable<Item["ranges"]>[number];

interface OriginalSelection {
  text: string;
  ranges: OriginalRange[];
}

function contractIdentity(symbol: string): string {
  return symbol.replace(/^ait(?:\.cmd|\.exe)?[ \t]+/iu, "").replace(/<[^<>]*>$/u, "");
}

interface DefinitionTableAlias {
  name: string;
  file?: Protocol.SpecFile;
}

/** Record the ordinary artifact owners of a contract selected from this view. */
function includeContractOwnerFiles(index: SnapshotIndex, collector: SourceCollector, record: InterfaceExport): void {
  if (collector.aliasFiles === undefined) return;
  const nodes = index.navigation?.nodes ?? index.chunks;
  const owners = new Set([record.definition, record.implementation]);
  for (const id of [...owners]) {
    for (const { rel, dst } of index.outgoing.get(id) ?? []) {
      if (rel === "details") owners.add(dst);
    }
  }
  for (const { owner, target } of index.navigation?.artifacts ?? index.snapshot.artifacts) {
    const node = nodes.get(owner);
    if (node !== undefined && owners.has(owner) && artifactOwnerKind(node) === "tdd-root" && artifactModuleAlias(target) !== undefined) {
      collector.aliasFiles.add(node.file);
    }
  }
}

/** Resolve declaration-table identities using the selected definition and its artifact bindings. */
function definitionTableAliases(index: SnapshotIndex, definition: Protocol.ChunkId,
  records: readonly InterfaceExport[], content?: ContractText): ReadonlyMap<string, DefinitionTableAlias[]> {
  const nodes = index.navigation?.nodes ?? index.chunks;
  const owners = new Set([definition, ...(index.outgoing.get(definition) ?? []).filter(({ rel }) => rel === "details").map(({ dst }) => dst)]);
  const moduleOwners = new Map<string, Protocol.ChunkId | null>();
  for (const { owner, target } of index.navigation?.artifacts ?? index.snapshot.artifacts) {
    const node = nodes.get(owner);
    if (node === undefined || artifactOwnerKind(node) !== "tdd-root") continue;
    const module = artifactModuleAlias(target);
    if (module === undefined) continue;
    const previous = moduleOwners.get(module);
    moduleOwners.set(module, previous === undefined || previous === owner ? owner : null);
  }
  const modules = [...moduleOwners].flatMap(([module, owner]) =>
    owner !== null && owners.has(owner) ? [{ module, file: nodes.get(owner)!.file }] : []);
  const aliases = new Map<string, DefinitionTableAlias[]>();
  if (modules.length === 0 && content === undefined) return aliases;

  const publicNames = new Set(records.map(({ symbol }) => contractIdentity(symbol)));
  const localNames = new Map<string, Set<string>>();
  for (const { definition: owner, symbol } of records) {
    if (owner !== definition) continue;
    const identity = contractIdentity(symbol);
    const short = identity.split(".").at(-1)!;
    const names = localNames.get(short) ?? new Set<string>();
    names.add(identity);
    localNames.set(short, names);
  }
  const declaredTypes = new Map<string, Set<string>>();
  if (modules.length === 0 && content !== undefined) {
    const parsed = content.occurrences();
    if (parsed.ok) for (const entry of parsed.data) {
      if (entry.kind !== "type" || !entry.symbol.includes(".") || !isContractTableRow(content, entry)) continue;
      const name = contractIdentity(entry.symbol);
      const short = name.split(".").at(-1)!;
      const qualified = declaredTypes.get(short) ?? new Set<string>();
      qualified.add(name);
      declaredTypes.set(short, qualified);
    }
  }
  for (const { definition: owner, symbol } of records) {
    if (owner !== definition) continue;
    const identity = contractIdentity(symbol);
    const short = identity.split(".").at(-1)!;
    const declared = declaredTypes.get(short);
    if (identity.includes(".") && localNames.get(short)?.size === 1 && declared?.size === 1) {
      const [name] = declared;
      if (name !== undefined && !publicNames.has(name)) addMapValue(aliases, symbol, { name });
    }
    for (const { module, file } of modules) {
      const qualified = new Set([module + "." + identity]);
      if (localNames.get(short)?.size === 1) qualified.add(module + "." + short);
      for (const name of qualified) if (!publicNames.has(name)) addMapValue(aliases, symbol, { name, file });
    }
  }
  return aliases;
}

function isContractTableRow(content: ContractText, { startByte, endByte }: NamedContractSection): boolean {
  return /^[ \t]*\|[^\r\n]+\|[ \t]*(?:\r\n|\r|\n)?$/u.test(content.buffer().toString("utf8", startByte, endByte));
}

function definitionContractSelection(input: ContractRequest, projected: PresentInterface,
  symbol: string): Protocol.Result<OriginalSelection | undefined> {
  const { index, collector } = input;
  const selection = namedContractSelection(collector.analysis, projected, symbol, input.scopeSymbols === true);
  if (!selection.ok || selection.data !== undefined || !collector.directDefinitionContracts) return selection;
  const owner = projected.source.chunk;
  const text = collector.analysis.of(projected.content);
  const occurrences = text.occurrenceRanges(contractIdentity(symbol));
  if (!occurrences.ok) return occurrences;
  const records = definitionPublications(index, owner);
  const aliases = definitionTableAliases(index, owner, records, text).get(symbol) ?? [];
  const spans = text.scopedSpans();
  if (!spans.ok) return spans;
  const ranges: ModelInputInterval[] = [];
  // A standalone declaration without a named clause stays on the original path.
  // Formal declaration-table rows have an independent public identity.
  for (const entry of occurrences.data) {
    if (isContractTableRow(text, entry)) retainModelInputInterval(ranges, { start: entry.startByte, end: entry.endByte });
  }
  for (const { name, file } of aliases) {
    for (const entry of spans.data.byPrimaryName.get(name) ?? []) {
      if (!isContractTableRow(text, entry)) continue;
      if (file !== undefined) collector.aliasFiles?.add(file);
      retainModelInputInterval(ranges, { start: entry.startByte, end: entry.endByte });
    }
  }
  return ranges.length === 0 ? selection :
    readSourceRanges(text.buffer(), ranges.map(({ start, end }) => [start, end]), projected.source);
}

/** Keep common prose and complete selected contracts, with all original line endings. */
function scopedContractRanges(content: ContractText, registered: ReadonlySet<string>,
  selected: ReadonlySet<string>, tableAliases?: ReadonlyMap<string, DefinitionTableAlias[]>,
  aliasFiles?: Set<Protocol.SpecFile>): Protocol.Result<OriginalRange[] | undefined> {
  const parsed = content.scopedSpans();
  if (!parsed.ok) return parsed;
  const { byName, byPrimaryName } = parsed.data;
  const shortNames = new Map<string, number>();
  for (const symbol of registered) {
    const short = contractIdentity(symbol).split(".").at(-1)!;
    shortNames.set(short, (shortNames.get(short) ?? 0) + 1);
  }
  const named = [...registered].map((symbol) => {
    const identity = contractIdentity(symbol);
    const matching = byName.get(identity) ?? [];
    // Bare declarations often use the implementation name from the qualified contract.
    const short = identity.split(".").at(-1)!;
    const unambiguous = shortNames.get(short) === 1;
    const spans = matching.length !== 0 || !unambiguous ? matching : byPrimaryName.get(short) ?? [];
    const rows = (tableAliases?.get(symbol) ?? []).flatMap(({ name, file }) => {
      const matched = (byPrimaryName.get(name) ?? []).filter((entry) => isContractTableRow(content, entry));
      if (file !== undefined && matched.length > 0 && selected.has(symbol)) aliasFiles?.add(file);
      return matched;
    });
    return { symbol, spans: [...spans, ...rows] };
  });
  const included = named.filter(({ symbol }) => selected.has(symbol)).flatMap(({ spans }) => spans);
  const excluded = named.filter(({ symbol }) => !selected.has(symbol)).flatMap(({ spans }) => spans)
    .filter((span) => !included.some((required) => required.startByte < span.endByte && span.startByte < required.endByte))
    .sort((left, right) => left.startByte - right.startByte || right.endByte - left.endByte);
  if (excluded.length === 0) return success(undefined);
  const ranges: OriginalRange[] = [];
  let cursor = 0;
  for (const { startByte, endByte } of excluded) {
    if (cursor < startByte) ranges.push([cursor, startByte]);
    cursor = Math.max(cursor, endByte);
  }
  const end = content.buffer().length;
  if (cursor < end) ranges.push([cursor, end]);
  return success(ranges);
}

function isUtf8Boundary(bytes: Uint8Array, offset: number): boolean {
  return Number.isSafeInteger(offset) && offset >= 0 && (offset === bytes.length ||
    (offset < bytes.length && (bytes[offset]! & 0xc0) !== 0x80));
}

function readSourceRanges(bytes: Buffer, ranges: OriginalRange[], source: Protocol.Source): Protocol.Result<OriginalSelection> {
  const parts: Buffer[] = [];
  let previous = 0;
  for (const [start, end] of ranges) {
    if (start < previous || end <= start || !isUtf8Boundary(bytes, start) || !isUtf8Boundary(bytes, end)) {
      return failure("SOURCE_INVALID", "Selected source ranges must be ordered UTF-8 byte ranges in the original projection.", {
        file: source.file, chunk: source.chunk, field: "ranges",
      });
    }
    parts.push(bytes.subarray(start, end));
    previous = end;
  }
  return success({ ranges, text: Buffer.concat(parts).toString("utf8") });
}

/** A re-export through a decomposed responsibility belongs to its actual defining branch. */
function implementingContractResponsibility(index: SnapshotIndex, record: InterfaceExport): Protocol.ChunkId {
  const { boundary, definition, implementation } = record;
  if (definition === boundary || definition === implementation) return implementation;
  const forwarded = (index.outgoing.get(implementation) ?? []).some(({ rel, dst }) =>
    rel === "decomposes" && isInternalModuleDefinition(index, definition, dst));
  return forwarded ? definition : implementation;
}

function ownsContractInClosure(index: SnapshotIndex, closure: Closure, record: InterfaceExport): boolean {
  const nodes = index.navigation?.nodes ?? index.chunks;
  const directlySelected = (id: Protocol.ChunkId): boolean => {
    const roles = closure.selected.get(id);
    const node = nodes.get(id);
    if (roles === undefined || closure.navigation.has(id) || node === undefined) return false;
    if (node.layer === "tdd") return node.role === "root" && (roles.has("target") || roles.has("test"));
    // A boundary on the ancestor chain does not claim all contracts that it forwards. An actual
    // definition or implementation below that boundary may itself delegate part of its work.
    return node.layer === "fsd" && node.role === "responsibility" &&
      (id !== record.boundary || roles.has("target") || !hasDecomposition(index.outgoing, id));
  };
  return directlySelected(record.definition) || directlySelected(implementingContractResponsibility(index, record));
}

function scopedAncestor(index: SnapshotIndex, chunk: Specs.ChunkText,
  closure: Closure, collector: SourceCollector): Protocol.Result<OriginalSelection | undefined> {
  const { analysis } = collector;
  const boundary = chunk.source.chunk;
  const records = index.snapshot.interfaceExports.filter((entry) => entry.boundary === boundary);
  // A contract assigned to an actual descendant or used by a separate consumer can
  // be distinguished from constraints carried by the responsibility itself.
  const uses = index.snapshot.dependencyUses.filter((use) => use.provider === boundary || use.boundaryProvider === boundary);
  const independentlyScoped = records.filter((record) => record.implementation !== boundary ||
    (collector.ownedContracts && record.definition !== boundary) ||
    uses.some((use) => use.consumer !== boundary && use.symbols.includes(record.symbol)));
  if (independentlyScoped.length === 0 || (collector.directDefinitionContracts && uses.some((use) =>
    use.symbols.length === 0 && closure.selected.has(use.consumer) && !closure.navigation.has(use.consumer)))) {
    return success(undefined);
  }
  const registered = new Set(independentlyScoped.map(({ symbol }) => symbol));
  const selected = new Set(uses.filter(({ consumer }) => closure.selected.has(consumer) &&
    (!collector.ownedContracts || !closure.navigation.has(consumer))).flatMap(({ symbols }) => symbols));
  for (const record of independentlyScoped) {
    if (collector.ownedContracts) {
      if (ownsContractInClosure(index, closure, record)) selected.add(record.symbol);
    } else {
      const implementation = implementingContractResponsibility(index, record);
      if (implementation !== boundary && closure.selected.has(implementation)) selected.add(record.symbol);
    }
  }
  const section = publicInterface(index, boundary);
  if (!section.ok) return section;
  if (section.data.state !== "present") {
    return failure("INTERFACE_MISSING", "The ancestor's registered contracts require a public-interface section.", {
      file: chunk.source.file, chunk: boundary, field: index.view + ".interfaceExports.symbol",
    });
  }
  const projection = analysis.of(section.data.content);
  const aliases = collector.directDefinitionContracts ? definitionTableAliases(index, boundary, records, projection) : undefined;
  const ranges = scopedContractRanges(projection, registered, selected, aliases, collector.aliasFiles);
  if (!ranges.ok) return ranges;
  if (ranges.data === undefined) return success(undefined);
  const text = analysis.of(chunk.content);
  const headings = text.occurrences();
  if (!headings.ok) return headings;
  const heading = headings.data.find((entry) => entry.kind === "section" && entry.title === "对外接口" && entry.level === 3);
  if (heading === undefined) return success(undefined);
  const bytes = text.buffer();
  const headingLine = /^[^\r\n]*(?:\r\n|\r|\n)/u.exec(bytes.toString("utf8", heading.startByte, heading.endByte));
  if (headingLine === null) return success(undefined);
  const start = heading.startByte + Buffer.byteLength(headingLine[0], "utf8");
  const end = start + Buffer.byteLength(section.data.content, "utf8");
  if (end !== heading.endByte || bytes.toString("utf8", start, end) !== section.data.content) {
    return failure("SOURCE_INVALID", "The ancestor interface ranges do not match its original chunk.", {
      file: chunk.source.file, chunk: boundary, field: "ranges",
    });
  }
  const original: OriginalRange[] = [[0, start]];
  for (const [from, to] of ranges.data) {
    const previous = original.at(-1)!;
    if (previous[1] === start + from) previous[1] = start + to;
    else original.push([start + from, start + to]);
  }
  if (end < bytes.length) {
    const previous = original.at(-1)!;
    if (previous[1] === end) previous[1] = bytes.length;
    else original.push([end, bytes.length]);
  }
  return readSourceRanges(bytes, original, chunk.source);
}

interface ContractDeclaration {
  owner: Protocol.ChunkId;
  publication: InterfaceExport;
  text: readonly string[];
  directDefinition?: true;
}

type DependencyUse = Specs.Snapshot["dependencyUses"][number];

function signatureReferences(declarations: readonly string[]): string {
  return declarations.map((declaration) => declaration
    .replace(/^\s*(?:(?:(?:export|declare|async)\s+)*(?:type|interface|class|enum|namespace|function|const|let|var)\s+[$_\p{ID_Start}][$_\p{ID_Continue}]*|[$_\p{ID_Start}][$_\p{ID_Continue}]*(?:\.[$_\p{ID_Start}][$_\p{ID_Continue}]*)*(?=\s*\())/u, " ")
    .replace(/\/\*[\s\S]*?\*\/|\/\/[^\r\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`/gu, " ")
    .replace(/([,({;\[\n])\s*(?:readonly\s+)?[$_\p{ID_Start}][$_\p{ID_Continue}]*\s*\??\s*:/gu, "$1 "))
    .join("\n");
}

function contractReferenceText(input: ContractRequest, projection: PresentInterface, symbol: string,
  clause: string | undefined): readonly string[] {
  const { analysis } = input.collector;
  if (clause === undefined) return analysis.of(projection.content).declarationLines(symbol);
  const text = analysis.of(clause);
  if ((!input.scopeSymbols && !input.collector.directDefinitionContracts) || !clause.trimStart().startsWith("|")) {
    const named = text.namedDeclarations(symbol, false);
    if (!input.scopeSymbols || input.collector.originalScopedContracts || named.length > 0) return named;
    return text.declarationLines(symbol);
  }
  // readContractOccurrences already matched the complete declaration row and its explicit alias.
  return text.tableRowReferences();
}

function artifactModuleAlias(target: Protocol.ProjectPath): string | undefined {
  return /^src\/([\w/\-]+)\.(?:tsx?|jsx?)$/u.exec(target)?.[1]?.replace(/[/-]/g, "_");
}

function scopedContractReferences(index: SnapshotIndex, collector: SourceCollector, exports: readonly InterfaceExport[], provider: Protocol.ChunkId,
  symbol: string, references: ContractText): boolean {
  const name = symbol.split("<", 1)[0]!;
  const short = name.split(".").at(-1)!;
  const named = references.contains(name) || references.contains(short);
  const original = collector.originalScopedContracts;
  if (named && (original || collector.aliasFiles === undefined)) return true;
  const isModuleAlias = (name: string): boolean => name.split(".", 1)[0]!.includes("_");
  const names = references.qualified(short);
  const qualified = original ? names.filter(isModuleAlias) : names;
  if (qualified.length === 0) return named;
  const record = exports.find((entry) => entry.symbol === symbol);
  const owner = record?.definition ?? provider;
  const implementations = new Set([owner, provider, record?.implementation ?? owner]);
  for (const id of [...implementations]) {
    for (const edge of index.outgoing.get(id) ?? []) if (edge.rel === "details") implementations.add(edge.dst);
  }
  const matches = (alias: string): boolean => qualified.includes(alias + "." + short) || qualified.includes(alias + "." + name);
  const nodes = index.navigation?.nodes ?? index.chunks;
  let hasArtifactOwner = false;
  let matched = false;
  for (const { owner, target } of index.navigation?.artifacts ?? index.snapshot.artifacts) {
    if (!implementations.has(owner)) continue;
    const node = nodes.get(owner);
    const module = artifactModuleAlias(target);
    const ordinaryOwner = node?.layer === "tdd" && node.role === "root";
    if (module === undefined || (!original && !ordinaryOwner)) continue;
    hasArtifactOwner = true;
    if (!matches(module)) continue;
    matched = true;
    if (ordinaryOwner) collector.aliasFiles?.add(node.file);
  }
  if (matched || named) return true;
  // A different registered owner with the same short name needs no body read.
  if (!index.chunks.has(owner) || (!original && (hasArtifactOwner || !qualified.some(isModuleAlias)))) return false;
  // An explicitly registered symbol with this qualified spelling may be an alias.
  // Read only its actual owner, and accept the name only if the declaration binds it.
  const projection = captureContractInterface(index, collector, owner);
  if (!projection.ok || projection.data?.state !== "present") return false;
  const clause = namedContractSelection(collector.analysis, projection.data, symbol);
  if (!clause.ok) return false;
  // The formal clause can identify its module before a target artifact exists.
  if (clause.data !== undefined && collector.analysis.of(clause.data.text).moduleAliases().some(matches)) return true;
  if (!collector.directDefinitionContracts || hasArtifactOwner) return false;
  const text = collector.analysis.of(projection.data.content);
  return (definitionTableAliases(index, owner, definitionPublications(index, owner), text).get(symbol) ?? [])
    .some(({ name }) => qualified.includes(name));
}

function* providerBoundaryLevels(index: SnapshotIndex, provider: Protocol.ChunkId): Iterable<readonly Protocol.ChunkId[]> {
  const nodes = index.navigation?.nodes ?? index.chunks;
  let frontier = [provider];
  const visited = new Set(frontier);
  while (frontier.length > 0) {
    yield frontier;
    const next = new Set<Protocol.ChunkId>();
    for (const id of frontier) {
      const containing = nodes.get(id)?.containingChunk;
      if (containing != null && !visited.has(containing)) next.add(containing);
      for (const edge of index.incoming.get(id) ?? []) {
        if ((edge.rel === "details" || edge.rel === "decomposes") && !visited.has(edge.src)) next.add(edge.src);
      }
    }
    for (const id of next) visited.add(id);
    frontier = [...next];
  }
}

/** Find the closest publication using the original direct-provider lookup. */
function directProviderPublications(index: SnapshotIndex, byBoundary: ReadonlyMap<Protocol.ChunkId, readonly InterfaceExport[]>,
  provider: Protocol.ChunkId, symbol: string): InterfaceExport[] {
  for (const level of providerBoundaryLevels(index, provider)) {
    const matches = level.flatMap((boundary) => (byBoundary.get(boundary) ?? []).filter((record) => record.symbol === symbol));
    if (matches.length > 0) return matches;
  }
  return [];
}

/** Match the defining chunk and its actual publishing lineage in this view. */
function definitionPublications(index: SnapshotIndex, definition: Protocol.ChunkId): InterfaceExport[] {
  const registered = signatureFacts(index).exportsByDefinition.get(definition) ?? [];
  if (registered.every(({ boundary }) => boundary === definition)) return registered;
  const recordsByBoundary = new Map<Protocol.ChunkId, InterfaceExport[]>();
  for (const record of registered) addMapValue(recordsByBoundary, record.boundary, record);
  const reachable: InterfaceExport[] = [];
  for (const level of providerBoundaryLevels(index, definition)) {
    for (const boundary of level) {
      for (const record of recordsByBoundary.get(boundary) ?? []) reachable.push(record);
    }
  }
  return reachable;
}

/** Follow registered bindings only after the consuming declaration was read. */
function signatureFacts(index: SnapshotIndex): NonNullable<SnapshotIndex["signatureFacts"]> {
  if (index.signatureFacts !== undefined) return index.signatureFacts;
  const usesByConsumer = new Map<Protocol.ChunkId, DependencyUse[]>();
  for (const use of index.snapshot.dependencyUses) addMapValue(usesByConsumer, use.consumer, use);
  const exportsByBoundary = new Map<Protocol.ChunkId, InterfaceExport[]>();
  const exportsByDefinition = new Map<Protocol.ChunkId, InterfaceExport[]>();
  for (const record of index.snapshot.interfaceExports) {
    addMapValue(exportsByBoundary, record.boundary, record);
    addMapValue(exportsByDefinition, record.definition, record);
  }
  return index.signatureFacts = { usesByConsumer, exportsByBoundary, exportsByDefinition };
}

function collectSignatureTypes(input: ContractRequest, declarations: readonly ContractDeclaration[],
  retainedLocalTypes?: Set<string>): Protocol.Result<null> {
  const { index, collector, state, origins } = input;
  if (declarations.length === 0) return success(null);
  const original = collector.originalScopedContracts;
  const nodes = index.navigation?.nodes ?? index.chunks;
  const { usesByConsumer, exportsByBoundary } = signatureFacts(index);
  const queue = [...declarations];
  const visited = new Set<string>();
  for (let i = 0; i < queue.length; i += 1) {
    const { owner, text, publication, directDefinition } = queue[i]!;
    const references = collector.analysis.signature(text);
    const bindings = new Map<string, { boundary: Protocol.ChunkId; symbol: string; use?: DependencyUse; publication?: InterfaceExport }>();
    for (const use of usesByConsumer.get(owner) ?? []) {
      const exports = exportsByBoundary.get(use.boundaryProvider) ?? [];
      const whole = collector.directDefinitionContracts && use.symbols.length === 0;
      const definitionExports = whole && use.provider === use.boundaryProvider ? definitionPublications(index, use.provider) : [];
      const symbols = whole ? sortedUnique([...exports, ...definitionExports].map(({ symbol }) => symbol)) : use.symbols;
      for (const symbol of symbols) {
        const publications = !original && use.provider === use.boundaryProvider && !exports.some((record) => record.symbol === symbol)
          ? directProviderPublications(index, exportsByBoundary, use.provider, symbol).filter((record) => record.definition === use.provider)
          : exports;
        if (!scopedContractReferences(index, collector, publications, use.provider, symbol, references)) continue;
        const previous = bindings.get(symbol);
        if (previous !== undefined &&
          (previous.boundary !== use.boundaryProvider || previous.use?.provider !== use.provider)) {
          return failure("DEPENDENCY_INVALID", `Public type ${symbol} has conflicting providers.`, {
            file: nodes.get(owner)!.file, chunk: owner, field: `${index.view}.dependencyUses.symbols`,
          });
        }
        bindings.set(symbol,
          { boundary: use.boundaryProvider, use, symbol });
      }
    }
    const publications = exportsByBoundary.get(publication.boundary) ?? [];
    const local = directDefinition ? definitionPublications(index, owner) : [];
    // Locally defined types may be registered at another reachable publication.
    for (const record of local) {
      if (record.symbol === publication.symbol || bindings.has(record.symbol)) continue;
      if (scopedContractReferences(index, collector, local, owner, record.symbol, references)) {
        bindings.set(record.symbol, { boundary: record.boundary, symbol: record.symbol, publication: record });
      }
    }
    // The original rule supplements exports from the declaration's registered boundary.
    for (const record of publications) {
      if (record.symbol === publication.symbol) continue;
      const previous = bindings.get(record.symbol);
      if (original ? record.definition !== owner : previous !== undefined) continue;
      if (!scopedContractReferences(index, collector, publications, record.definition, record.symbol, references)) continue;
      if (previous !== undefined && previous.boundary !== record.boundary) {
        return failure("DEPENDENCY_INVALID", `Public type ${record.symbol} has conflicting providers.`, {
          file: nodes.get(owner)!.file, chunk: owner, field: `${index.view}.dependencyUses.symbols`,
        });
      }
      if (previous === undefined) bindings.set(record.symbol, { boundary: record.boundary, symbol: record.symbol });
    }
    for (const { boundary: providerBoundary, use, symbol, publication: localPublication } of bindings.values()) {
      const exports = exportsByBoundary.get(providerBoundary) ?? [];
      let matching = localPublication === undefined ? exports.filter((record) => record.symbol === symbol) : [localPublication];
      const directProvider = matching.length === 0 && use?.provider === providerBoundary;
      if (directProvider) matching = directProviderPublications(index, exportsByBoundary, providerBoundary, symbol);
      const provider = nodes.get(providerBoundary);
      const location = { ...(provider === undefined ? {} : { file: provider.file }), chunk: providerBoundary,
        field: `${index.view}.interfaceExports.symbol` };
      if (matching.length !== 1) {
        return failure(matching.length === 0 ? "SOURCE_MISSING" : "SOURCE_INVALID",
          `Public type ${symbol} does not have a unique registered export from ${providerBoundary}.`, location);
      }
      const record = matching[0]!;
      const identityName = contractIdentity(record.symbol);
      const shortName = identityName.split(".").at(-1)!;
      // A module TEST can read a type by its registered qualified name without
      // requiring the implementation binding. Actual module-qualified matches
      // already record their bound file in scopedContractReferences.
      const usesRegisteredName = input.publicModule !== undefined && use?.symbols.length !== 0 &&
        identityName !== shortName && references.contains(identityName) && !references.contains(shortName);
      if (!usesRegisteredName) includeContractOwnerFiles(index, collector, record);
      if (directProvider && record.definition !== providerBoundary) {
        return failure("SOURCE_INVALID", `Public type ${symbol} is published from a different provider definition.`, location);
      }
      if (use !== undefined) {
        const edge = (index.outgoing.get(use.boundaryConsumer) ?? []).find((entry) =>
          entry.rel === "depends_on" && entry.dst === providerBoundary);
        if (edge === undefined) {
          return failure("DEPENDENCY_INVALID", `Public type ${symbol} has no recorded provider relation.`, {
            file: nodes.get(owner)!.file, chunk: owner, field: `${index.view}.dependencyUses`,
          });
        }
        if (collector.selection === undefined) {
          collector.addEdge(index.view, edge);
          state.evidence.add(canonical({ view: index.view, dependencyEdge: edge }));
          state.evidence.add(canonical({ view: index.view, dependencyUse: use.symbols.length === 0 ? use : { ...use, symbols: [symbol] } }));
        }
      }
      const identity = canonical([record.boundary, record.symbol]);
      if (collector.selection === undefined) state.evidence.add(canonical({ view: index.view, interfaceExport: record }));
      if (visited.has(identity)) continue;
      visited.add(identity);
      const owned = contractDefinition(nodes, record);
      if (!owned.ok) {
        return failure("SOURCE_MISSING", `Definition ${record.definition} for public type ${symbol} is missing.`, {
          ...location, field: `${index.view}.interfaceExports.definition`,
        });
      }
      const definition = owned.data;
      if (definition.role === "test") {
        return failure("SOURCE_INVALID", `Public type ${symbol} resolves to a TEST.`, {
          file: definition.file, chunk: definition.id, field: `${index.view}.interfaceExports.definition`,
        });
      }
      const projected = captureContractInterface(index, collector, definition.id);
      if (!projected.ok) return projected;
      if (projected.data === undefined) continue;
      if (projected.data.state !== "present") {
        return failure("INTERFACE_MISSING", `Public type ${symbol} has no definition at its registered source.`, {
          file: definition.file, chunk: definition.id, field: `${index.view}.interfaceExports.definition`,
        });
      }
      const clause = definitionContractSelection(input, projected.data, symbol);
      if (!clause.ok) return clause;
      const declared = contractReferenceText(input, projected.data, symbol, clause.data?.text);
      const publishedAbove = localPublication !== undefined && localPublication.boundary !== definition.id;
      if (declared.length === 0 || ((directProvider || publishedAbove || input.projectPublic) && clause.data === undefined)) {
        return failure("SOURCE_INVALID", `Public type ${symbol} is absent from its owning declaration.`, {
          file: definition.file, chunk: definition.id, field: `${index.view}.interfaceExports.symbol`,
        });
      }
      const content = clause.data?.text ?? projected.data.content;
      if (record.contractSha256 !== sha256(content)) {
        const boundary = captureContractInterface(index, collector, record.boundary);
        if (!boundary.ok) return boundary;
        if (boundary.data === undefined) continue;
        if (boundary.data.state !== "present") {
          return failure("INTERFACE_MISSING", `Public type ${symbol} has no provider interface at ${record.boundary}.`, location);
        }
        if (record.contractSha256 !== sha256(boundary.data.content)) {
          return failure("SOURCE_INVALID", `Public type ${symbol} has a stale contract hash.`, {
            file: definition.file, chunk: definition.id, field: `${index.view}.interfaceExports.contractSha256`,
          });
        }
      }
      const roles: SourceRole[] = input.publicModule === undefined ? ["type"] : ["type", "test"];
      const direct = collector.directDefinitionContracts && (localPublication !== undefined ||
        (use?.provider === providerBoundary && definition.id === use.provider &&
          definitionPublications(index, definition.id).some(({ boundary }) => boundary !== definition.id)));
      if (retainedLocalTypes !== undefined && definition.id === input.boundary) retainedLocalTypes.add(symbol);
      else collector.addInterface(index, projected.data, origins, roles, clause.data);
      queue.push({ owner: definition.id, publication: record, text: declared, ...(direct ? { directDefinition: true } : {}) });
    }
  }
  return success(null);
}

/** Plan a public projection without consulting any file that has not arrived from the reader. */
function captureContractInterface(index: SnapshotIndex, collector: SourceCollector,
  id: Protocol.ChunkId): Protocol.Result<Specs.InterfaceText | undefined> {
  if (collector.selection !== undefined) {
    const requested = collector.selectChunk(index, id);
    if (!requested.ok) return requested;
    const owner = index.chunks.get(id)!;
    if (!collector.signatureClosure || (!index.indexed?.sections.has(id) && !index.documents.has(owner.file))) {
      return success(undefined);
    }
  }
  return publicInterface(index, id);
}
function interfaceWithTypes(input: ContractRequest): Protocol.Result<boolean> {
  const { index, collector, boundary, symbols, origins, roles } = input;
  if (!isDirectGraph(index.snapshot) || index.originalModuleEvidence) return collectLegacyInterface(input);
  const historical = collector.historicalContractLayout;
  const followSignatures = collector.signatureClosure || input.projectPublic === true;
  const registered = signatureFacts(index).exportsByBoundary.get(boundary) ?? [];
  const selected = selectedContractExports(registered, boundary, symbols);
  if (!selected.ok) return selected;
  const directPublications = input.directSymbols === undefined ? [] :
    definitionPublications(index, boundary).filter((record) => record.boundary !== boundary);
  const requestedPublications = selected.data;
  if (input.directSymbols !== undefined && directPublications.length > 0) {
    const localSymbols = new Set(registered.map(({ symbol }) => symbol));
    for (const symbol of input.directSymbols) {
      if (localSymbols.has(symbol)) continue;
      const publication = directPublications.find((record) => record.symbol === symbol);
      if (publication !== undefined) requestedPublications.push(publication);
    }
    requestedPublications.sort((left, right) => compareText(left.symbol, right.symbol));
  }
  const section = captureContractInterface(index, collector, boundary);
  if (!section.ok) return section;
  if (section.data === undefined && collector.signatureClosure) return success(true);
  if (section.data?.state === "missing" || (section.data?.state === "empty" && (input.requireNonEmpty || requestedPublications.length > 0))) {
    return failure("INTERFACE_MISSING", `Interface boundary ${boundary} has no required public contract.`, {
      chunk: boundary, file: section.data.source.file,
    });
  }
  const projected = section.data;

  const nodes = index.navigation?.nodes ?? index.chunks;
  const definitions = new Map<Protocol.ChunkId, { projection: PresentInterface; whole: boolean; clauses: Map<string, OriginalSelection>;
    testedDefinition: boolean }>();
  const exposed = new Set<string>();
  const declarations: ContractDeclaration[] = [];
  const boundaryClauses = new Map<string, OriginalSelection>();
  const contractHash = projected?.state === "present" ? sha256(projected.content) : undefined;
  const typeRoles: SourceRole[] = input.publicModule === undefined ? ["type"] : ["type", "test"];
  let boundaryDefinesType = false;
  for (const record of requestedPublications) {
    includeContractOwnerFiles(index, collector, record);
    input.state.evidence.add(canonical({ view: index.view, interfaceExport: record }));
    exposed.add(record.symbol);
    const actual = contractDefinition(nodes, record);
    if (!actual.ok) return actual;
    const definition = actual.data;
    const atBoundary = definition.id === boundary;
    const publishedAbove = record.boundary !== boundary;
    const directDefinition = atBoundary && directPublications.length > 0 && input.directSymbols?.has(record.symbol);
    const onTestedModule = input.publicModule !== undefined && isInternalModuleDefinition(index, definition.id, input.publicModule);
    const testedBoundary = !input.projectPublic && onTestedModule
      ? testedBoundaryDeclaresSymbol(projected, record, contractHash, historical, collector.analysis) : success(false);
    if (!testedBoundary.ok) return testedBoundary;
    const boundaryIsDefinition = atBoundary || testedBoundary.data;
    const includeBoundaryClause = boundaryIsDefinition || (!historical && (input.scopeSymbols || (!input.projectPublic && input.publicModule !== undefined)));
    const boundaryClause = projected?.state === "present" && includeBoundaryClause
      ? definitionContractSelection(input, projected, record.symbol) : success(undefined);
    if (!boundaryClause.ok) return boundaryClause;
    if (boundaryClause.data !== undefined) boundaryClauses.set(canonical(boundaryClause.data.ranges), boundaryClause.data);
    if (projected?.state === "present" && boundaryIsDefinition) {
      if (publishedAbove && boundaryClause.data === undefined) {
        return failure("SOURCE_INVALID", "Public contract " + record.symbol + " has no declaration at its definition.", {
          file: projected.source.file, chunk: boundary, field: index.view + ".interfaceExports.symbol",
        });
      }
      if (record.contractSha256 !== contractHash &&
        (boundaryClause.data === undefined || record.contractSha256 !== sha256(boundaryClause.data.text))) {
        const publication = publishedAbove ? captureContractInterface(index, collector, record.boundary) : success(projected);
        if (!publication.ok) return publication;
        if (publication.data === undefined) continue;
        if (!publishedAbove || publication.data.state !== "present" || record.contractSha256 !== sha256(publication.data.content)) {
          return failure("SOURCE_INVALID", "Interface export " + record.boundary + ":" + record.symbol + " has a stale contract hash.", {
            chunk: record.boundary, file: publication.data.source.file, field: index.view + ".interfaceExports.contractSha256",
          });
        }
      }
    }
    if (input.projectPublic || boundaryIsDefinition) {
      if (projected?.state === "present" && !publishedAbove &&
        (!collector.directDefinitionContracts || boundaryClause.data === undefined) &&
        !collector.analysis.of(projected.content).contains(record.symbol)) {
        return failure("SOURCE_INVALID", `Exported symbol ${record.symbol} is absent from ${boundary}'s public contract.`, {
          chunk: boundary, file: projected.source.file,
        });
      }
    }
    if (boundaryIsDefinition) {
      if (followSignatures && projected?.state === "present") {
        const text = contractReferenceText(input, projected, record.symbol, boundaryClause.data?.text);
        const requiresDeclaration = publishedAbove || input.projectPublic || (input.publicModule !== undefined && boundaryClause.data !== undefined);
        if ((input.projectPublic && boundaryClause.data === undefined) || (requiresDeclaration && text.length === 0)) {
          return failure("SOURCE_INVALID", `Public contract ${record.symbol} has no declaration at its boundary.`, {
            file: projected.source.file, chunk: boundary, field: `${index.view}.interfaceExports.symbol`,
          });
        }
        declarations.push({ owner: definition.role === "test" ? boundary : definition.id, publication: record, text,
          ...(directDefinition ? { directDefinition: true } : {}) });
      }
      boundaryDefinesType ||= atBoundary;
      continue;
    }
    if (input.publicModule !== undefined && definition.role === "test") {
      // The metadata cannot tell whether a historical boundary already declares this symbol.
      // TEST bodies must never be read as a fallback contract source.
      if (collector.selection !== undefined) continue;
      return failure("SOURCE_INVALID", `Public contract ${record.symbol} resolves to a TEST.`, {
        file: definition.file, chunk: definition.id,
      });
    }
    const source = captureContractInterface(index, collector, definition.id);
    if (!source.ok) return source;
    if (source.data === undefined) continue;
    if (source.data.state !== "present") {
      if (source.data.state === "missing" && input.publicModule === undefined && compatibleBoundaryDeclaration(projected, record, contractHash, historical, collector.analysis)) continue;
      return failure("INTERFACE_MISSING", `Exported symbol ${record.symbol} has no public definition.`, {
        file: definition.file, chunk: definition.id,
      });
    }
    const clause = definitionContractSelection(input, source.data, record.symbol);
    if (!clause.ok) return clause;
    const requiresDeclaration = input.projectPublic || onTestedModule;
    const hasDeclaration = clause.data === undefined
      ? !requiresDeclaration && collector.analysis.of(source.data.content).contains(record.symbol)
      : !requiresDeclaration || (historical
        ? collector.analysis.of(clause.data.text).namedDeclarations(record.symbol, true).length > 0
        : contractReferenceText(input, source.data, record.symbol, clause.data.text).length > 0);
    if (!hasDeclaration) {
      if (input.publicModule === undefined && compatibleBoundaryDeclaration(projected, record, contractHash, historical, collector.analysis)) continue;
      return failure("SOURCE_INVALID", `Exported symbol ${record.symbol} is absent from its owning chunk's public interface.`, {
        file: definition.file, chunk: definition.id,
      });
    }
    if (record.contractSha256 !== contractHash && record.contractSha256 !== sha256(clause.data?.text ?? source.data.content)) {
      return failure("SOURCE_INVALID", `Interface export ${boundary}:${record.symbol} has a stale contract hash.`, {
        file: definition.file, chunk: definition.id, field: `${index.view}.interfaceExports.contractSha256`,
      });
    }
    const picked = definitions.get(definition.id) ?? { projection: source.data, whole: false, clauses: new Map<string, OriginalSelection>(),
      testedDefinition: onTestedModule };
    if (clause.data === undefined) picked.whole = true;
    else picked.clauses.set(canonical(clause.data.ranges), clause.data);
    definitions.set(definition.id, picked);
    if (followSignatures) {
      declarations.push({ owner: definition.id, publication: record, text: contractReferenceText(input, source.data, record.symbol, clause.data?.text) });
    }
  }
  if (projected?.state === "present" && symbols !== undefined) {
    for (const symbol of symbols) {
      if (exposed.has(symbol) || collector.analysis.of(projected.content).contains(symbol)) continue;
      return failure("DEPENDENCY_INVALID", `Dependency symbol ${symbol} is not exposed by ${boundary}.`, {
        chunk: boundary, file: projected.source.file, field: `${index.view}.dependencyUses.symbols`,
      });
    }
  }
  const retainedLocal = directPublications.length > 0 ? new Set(symbols) : undefined;
  if (retainedLocal !== undefined && followSignatures && (input.followSignatureTypes || input.publicModule !== undefined)) {
    const nested = collectSignatureTypes(input, declarations, retainedLocal);
    if (!nested.ok) return nested;
  }
  if (projected !== undefined && !input.boundaryInFull) {
    const boundaryRoles: SourceRole[] = boundaryDefinesType ? [...roles, "type"] : roles;
    if (!historical && projected.state === "present" && input.scopeSymbols && symbols !== undefined) {
      const records = [...registered, ...directPublications];
      const available = new Set(records.map(({ symbol }) => symbol));
      const projectedText = collector.analysis.of(projected.content);
      const tableAliases = !collector.directDefinitionContracts ? undefined : definitionTableAliases(index, boundary, records, projectedText);
      const ranges = scopedContractRanges(projectedText, available, retainedLocal ?? symbols,
        tableAliases, collector.aliasFiles);
      if (!ranges.ok) return ranges;
      if (ranges.data === undefined) collector.addInterface(index, projected, origins, boundaryRoles);
      else {
        const bytes = Buffer.from(projected.content, "utf8");
        for (const range of ranges.data) {
          const selection = readSourceRanges(bytes, [range], projected.source);
          if (!selection.ok) return selection;
          collector.addInterface(index, projected, origins, boundaryRoles, selection.data);
        }
      }
    } else if (!historical && projected.state === "present" && input.publicModule !== undefined && boundaryClauses.size > 0) {
      for (const clause of boundaryClauses.values()) collector.addInterface(index, projected, origins, boundaryRoles, clause);
    } else if (!input.projectPublic) {
      collector.addInterface(index, projected, origins, boundaryRoles);
    }
  }
  for (const { projection, whole, clauses, testedDefinition } of definitions.values()) {
    const definitionRoles: SourceRole[] = input.projectPublic || testedDefinition ? ["dependency", "test"] : typeRoles;
    if (historical && testedDefinition) {
      const content = [...new Set([...clauses.values()].map(({ text }) => text))].join("");
      collector.addInterface(index, { ...projection, content }, origins, definitionRoles);
    } else if (whole) collector.addInterface(index, projection, origins, definitionRoles);
    else for (const clause of clauses.values()) collector.addInterface(index, projection, origins, definitionRoles, clause);
  }
  if (retainedLocal === undefined && followSignatures && (input.followSignatureTypes || input.publicModule !== undefined)) {
    const nested = collectSignatureTypes(input, declarations);
    if (!nested.ok) return nested;
  }
  return success(projected?.state !== "empty");
}

function collectLegacyInterface(input: {
  index: SnapshotIndex;
  collector: SourceCollector;
  state: SelectionState;
  boundary: Protocol.ChunkId;
  origins: Iterable<Protocol.ChunkId>;
  roles: SourceRole[];
  symbols?: ReadonlySet<string>;
  requireNonEmpty: boolean;
  publicModule?: Protocol.ChunkId;
  boundaryInFull?: boolean;
}): Protocol.Result<boolean> {
  let projected: Extract<Specs.InterfaceText, { state: "present" }> | undefined;
  if (input.collector.selection !== undefined) {
    const selected = input.collector.selectChunk(input.index, input.boundary);
    if (!selected.ok) return selected;
  } else {
    const result = publicInterface(input.index, input.boundary);
    if (!result.ok) return result;
    if (result.data.state === "missing") {
      return failure("INTERFACE_MISSING", `Interface boundary ${input.boundary} has no real public-interface section.`, {
        file: result.data.source.file, chunk: input.boundary,
      });
    }
    if (result.data.state === "empty") {
      if (input.requireNonEmpty) {
        return failure("INTERFACE_MISSING", `Interface boundary ${input.boundary} is empty but is required by a consumer.`, {
          file: result.data.source.file, chunk: input.boundary,
        });
      }
      if (!input.boundaryInFull) input.collector.addInterface(input.index, result.data, input.origins, input.roles);
      return success(false);
    }
    projected = result.data;
    if (!input.boundaryInFull) input.collector.addInterface(input.index, projected, input.origins, input.roles);
  }
  const exports = input.index.snapshot.interfaceExports
    .filter((record) => record.boundary === input.boundary
      && (input.symbols === undefined || input.symbols.has(record.symbol)))
    .sort((left, right) => compareText(left.symbol, right.symbol));
  const seenSymbols = new Set<string>();
  const contractHash = projected === undefined ? undefined : sha256(projected.content);
  for (const record of exports) {
    if (seenSymbols.has(record.symbol)) {
      return failure("SOURCE_INVALID", `Interface export ${input.boundary}:${record.symbol} is duplicated.`, {
        chunk: input.boundary,
        field: `${input.index.view}.interfaceExports`,
      });
    }
    seenSymbols.add(record.symbol);
    if (contractHash !== undefined && record.contractSha256 !== contractHash) {
      return failure("SOURCE_INVALID", `Interface export ${input.boundary}:${record.symbol} has a stale contract hash.`, {
        chunk: input.boundary,
        field: `${input.index.view}.interfaceExports.contractSha256`,
      });
    }
    if (projected !== undefined && !projected.content.includes(record.symbol)) {
      return failure("SOURCE_INVALID", `Exported symbol ${record.symbol} is absent from ${input.boundary}'s public interface.`, {
        chunk: input.boundary,
        field: `${input.index.view}.interfaceExports.symbol`,
      });
    }
    input.state.evidence.add(canonical({ view: input.index.view, interfaceExport: record }));
    if (input.publicModule !== undefined && record.definition !== input.boundary &&
        isInternalModuleDefinition(input.index, record.definition, input.publicModule)) {
      // The confirmed public section declares this symbol. Its private implementing or defining body is not a test input.
      continue;
    }
    if (record.definition === input.boundary) {
      if (projected !== undefined && !input.boundaryInFull) {
        input.collector.addInterface(input.index, projected, input.origins, [...input.roles, "type"]);
      }
    } else {
      const definition = input.index.chunks.get(record.definition);
      if (definition === undefined) {
        return failure("SOURCE_MISSING", `Exported type definition ${record.definition} is missing.`, {
          chunk: record.definition,
          field: `${input.index.view}.interfaceExports.definition`,
        });
      }
      if (input.collector.selection !== undefined) {
        const selected = input.collector.selectChunk(input.index, definition.id);
        if (!selected.ok) return selected;
      } else if (input.publicModule !== undefined) {
        const source = publicInterface(input.index, definition.id);
        if (!source.ok) return source;
        if (source.data.state !== "present") {
          return failure("INTERFACE_MISSING", "Exported type has no public definition: " + record.symbol,
            { file: definition.file, chunk: definition.id });
        }
        input.collector.addInterface(input.index, source.data, input.origins, ["type", "test"]);
      } else {
        const added = input.collector.addContent(input.index, definition.id, input.origins, ["type"]);
        if (!added.ok) return added;
      }
    }
  }
  if (projected !== undefined && input.symbols !== undefined) {
    for (const symbol of input.symbols) {
      if (!projected.content.includes(symbol) && !seenSymbols.has(symbol)) {
        return failure("DEPENDENCY_INVALID", `Dependency symbol ${symbol} is not exposed by ${input.boundary}.`, {
          chunk: input.boundary,
          field: `${input.index.view}.dependencyUses.symbols`,
        });
      }
    }
  }
  return success(true);
}

function scopedDependencyUses(
  recorded: readonly Specs.Snapshot["dependencyUses"][number][],
  selected: { has(chunk: Protocol.ChunkId): boolean },
  boundary: Protocol.ChunkId,
): readonly Specs.Snapshot["dependencyUses"][number][] {
  if (!selected.has(boundary)) return recorded;
  return recorded.filter((use) => use.consumer === use.boundaryConsumer || selected.has(use.consumer));
}

interface DependencyVisit {
  boundary: Protocol.ChunkId;
  origin: Protocol.ChunkId;
  viaContract?: true;
}

function visitDependencyProviders(input: {
  nodes: ReadonlyMap<Protocol.ChunkId, Specs.NodeFact>;
  outgoing: ReadonlyMap<Protocol.ChunkId, readonly Specs.Edge[]>;
  uses: readonly Specs.Snapshot["dependencyUses"][number][];
  seeds: readonly DependencyVisit[];
  selected?: { has(chunk: Protocol.ChunkId): boolean };
  visit(input: { edge: Specs.Edge; provider: Specs.NodeFact; origin: Protocol.ChunkId;
    uses: readonly DependencyUse[];
    queue: DependencyVisit[] }): Protocol.Result<null>;
}): Protocol.Result<null> {
  const key = (consumer: Protocol.ChunkId, provider: Protocol.ChunkId): string => JSON.stringify([consumer, provider]);
  const byBoundary = new Map<string, Specs.Snapshot["dependencyUses"][number][]>();
  for (const use of input.uses) addMapValue(byBoundary, key(use.boundaryConsumer, use.boundaryProvider), use);
  const queue = [...input.seeds];
  const seen = new Set<string>();
  for (let cursor = 0; cursor < queue.length; cursor += 1) {
    const current = queue[cursor]!;
    const state = canonical([current.boundary, current.origin, current.viaContract ?? false]);
    if (seen.has(state)) continue;
    seen.add(state);
    for (const edge of input.outgoing.get(current.boundary) ?? []) {
      if (edge.rel !== "depends_on") continue;
      const provider = input.nodes.get(edge.dst);
      if (provider === undefined || provider.layer !== "fsd") {
        return failure("DEPENDENCY_INVALID", `Dependency ${edge.src} -> ${edge.dst} has no real FSD provider.`, { chunk: edge.dst });
      }
      const all = byBoundary.get(key(edge.src, edge.dst)) ?? [];
      // A provider reached through a named contract contributes common graph uses here.
      // Its actual declaration owners supply the referenced symbols through collectSignatureTypes.
      const uses = current.viaContract ? all.filter((use) => use.consumer === current.boundary && use.symbols.length === 0)
        : input.selected === undefined ? all : scopedDependencyUses(all, input.selected, current.boundary);
      if (all.length > 0 && uses.length === 0) continue;
      const result = input.visit({ edge, provider, origin: current.origin, uses, queue });
      if (!result.ok) return result;
    }
  }
  return success(null);
}

function expandDependencies(input: {
  index: SnapshotIndex;
  closure: Closure;
  collector: SourceCollector;
  state: SelectionState;
  prdProjection: PrdProjection;
  restrictUses?: boolean;
  followSignatureTypes?: boolean;
}): Protocol.Result<null> {
  const queue: DependencyVisit[] = [];
  const nodes = input.index.navigation?.nodes ?? input.index.chunks;
  const scoped = input.restrictUses === true && isDirectGraph(input.index.snapshot) &&
    input.collector.scopedContracts && input.collector.signatureClosure;
  for (const [id, origins] of input.closure.origins) {
    if (nodes.get(id)?.layer !== "fsd" || input.closure.navigation.has(id)) continue;
    for (const origin of origins) queue.push({ boundary: id, origin });
  }
  return visitDependencyProviders({ nodes, outgoing: input.index.outgoing,
    uses: input.index.snapshot.dependencyUses, seeds: queue,
    ...(input.restrictUses ? { selected: input.closure.selected } : {}),
    visit({ edge, provider, origin, uses, queue }) {
      if (input.index.navigation !== undefined) {
        const consumer = nodes.get(edge.src)!;
        if (consumer.id === provider.id || consumer.layer !== "fsd" || consumer.role !== "responsibility" ||
          provider.role !== "responsibility" || consumer.file !== provider.file || consumer.containingChunk === null ||
          consumer.containingChunk !== provider.containingChunk) {
          return failure("DEPENDENCY_INVALID", `Dependency ${edge.src} -> ${edge.dst} does not connect sibling FSD responsibilities.`, {
            chunk: edge.dst, field: `input.navigation.${input.index.view}.edges`,
          });
        }
      }
      input.collector.addEdge(input.index.view, edge);
      input.state.evidence.add(canonical({ view: input.index.view, dependencyEdge: edge }));
      const symbols = dependencySymbols(uses);
      // A whole-interface use also applies when another consumer names symbols on this edge.
      const wholeInterface = input.collector.directDefinitionContracts && uses.some(({ symbols }) => symbols.length === 0);
      const directSymbols = scoped && input.collector.directDefinitionContracts
        ? new Set(uses.filter((use) => use.provider === provider.id).flatMap((use) => use.symbols.length > 0
          ? use.symbols : definitionPublications(input.index, provider.id).map(({ symbol }) => symbol))) : undefined;
      for (const use of uses) input.state.evidence.add(canonical({ view: input.index.view, dependencyUse: use }));
      if (input.collector.selection === undefined &&
          (input.index === input.state.migrationDiscussion || input.index === input.state.legacyRetirement)) {
        const historical = publicInterface(input.index, provider.id);
        if (!historical.ok) return historical;
        if (historical.data.state === "missing" && symbols === undefined &&
            !input.index.snapshot.interfaceExports.some((record) => record.boundary === provider.id)) {
          // This unmodeled old dependency is historical evidence, not a
          // public-interface projection or a fulfilled typed/symbol contract.
          const upstream = walkUpstream(input.index, new Map([
            [provider.id, new Set<SourceRole>(["dependency"])],
          ]), input.index === input.state.migrationDiscussion && input.prdProjection === "changes");
          if (!upstream.ok) return upstream;
          for (const originalEdge of upstream.data.edges) input.collector.addEdge(input.index.view, originalEdge);
          for (const [id, roles] of upstream.data.selected) {
            const chunk = input.index.chunks.get(id)!;
            if (upstream.data.navigation.has(id) || (chunk.layer === "prd" && input.prdProjection === "changes")) continue;
            const origins = new Set([origin, ...upstream.data.origins.get(id)!]);
            const sourceRoles = new Set(roles);
            if (chunk.layer === "prd") sourceRoles.add("requirement");
            const added = chunk.layer === "prd" && input.prdProjection === "document"
              ? input.collector.addDocument(input.index, chunk.file, origins, sourceRoles)
              : input.collector.addContent(input.index, id, origins, sourceRoles);
            if (!added.ok) return added;
            if (chunk.layer === "fsd") {
              for (const origin of origins) queue.push({ boundary: id, origin });
            }
          }
          return success(null);
        }
      }
      const projected = interfaceWithTypes({
        index: input.index,
        collector: input.collector,
        state: input.state,
        boundary: provider.id,
        origins: [origin],
        roles: ["dependency"],
        ...(symbols === undefined || wholeInterface ? {} : { symbols }),
        requireNonEmpty: true,
        ...(input.followSignatureTypes || scoped ? { followSignatureTypes: true } : {}),
        ...(scoped && symbols !== undefined && !wholeInterface ? { scopeSymbols: true } : {}),
        ...(directSymbols !== undefined && directSymbols.size > 0 ? { directSymbols } : {}),
      });
      if (!projected.ok) return projected;
      queue.push({ boundary: provider.id, origin, ...(scoped && symbols !== undefined && !wholeInterface ? { viaContract: true } : {}) });
      return success(null);
    },
  });
}

function collectOwnedContracts(index: SnapshotIndex, closure: Closure, collector: SourceCollector,
  state: SelectionState, suppressed?: ReadonlySet<Protocol.ChunkId>): Protocol.Result<null> {
  if (!collector.ownedContracts || !isDirectGraph(index.snapshot)) return success(null);
  const nodes = index.navigation?.nodes ?? index.chunks;
  const { exportsByBoundary } = signatureFacts(index);
  for (const [boundary, origins] of closure.origins) {
    const node = nodes.get(boundary);
    if (closure.navigation.has(boundary) || suppressed?.has(boundary) || node?.layer !== "fsd" || node.role !== "responsibility") continue;
    const symbols = new Set((exportsByBoundary.get(boundary) ?? []).filter((record) => ownsContractInClosure(index, closure, record))
      .map(({ symbol }) => symbol));
    if (symbols.size === 0) continue;
    // The chosen responsibility already supplies its body. Follow its owned signatures to the real definitions.
    const projected = interfaceWithTypes({ index, collector, state, boundary, origins, symbols, roles: ["ancestor"],
      requireNonEmpty: true, boundaryInFull: true, scopeSymbols: true, followSignatureTypes: true });
    if (!projected.ok) return projected;
  }
  return success(null);
}

function collectClosure(input: {
  index: SnapshotIndex;
  collector: SourceCollector;
  state: SelectionState;
  seeds: Map<Protocol.ChunkId, Set<SourceRole>>;
  fullDocuments: Set<Protocol.SpecFile>;
  prdProjection: PrdProjection;
  suppressContent?: ReadonlySet<Protocol.ChunkId>;
  childBoundaries?: ReadonlySet<Protocol.ChunkId>;
  restrictUses?: boolean;
  followSignatureTypes?: boolean;
}): Protocol.Result<Closure> {
  const nodes = input.index.navigation?.nodes ?? input.index.chunks;
  const graph = { view: input.index.view, chunks: nodes, incoming: input.index.incoming,
    graphSchema: input.index.snapshot.graphSchema };
  const historicalDiscussion = input.index === input.state.migrationDiscussion && input.prdProjection === "changes";
  const closure = walkUpstream(graph, input.seeds, historicalDiscussion);
  if (!closure.ok) return closure;
  for (const edge of closure.data.edges) input.collector.addEdge(input.index.view, edge);
  for (const [id, roles] of closure.data.selected) {
    const chunk = nodes.get(id)!;
    const origins = closure.data.origins.get(id)!;
    const effectiveRoles = new Set(roles);
    if (chunk.layer === "prd") effectiveRoles.add("requirement");
    let added: Protocol.Result<null>;
    if ((chunk.layer === "prd" && input.prdProjection === "document") || input.fullDocuments.has(chunk.file)) {
      added = input.collector.addDocument(input.index, chunk.file, origins, effectiveRoles);
    } else if (closure.data.navigation.has(id) || input.suppressContent?.has(id) === true ||
      (input.prdProjection === "changes" && chunk.layer === "prd")) {
      added = success(null);
    } else {
      const ancestorScope = input.restrictUses && isDirectGraph(input.index.snapshot) && input.collector.scopedContracts &&
        chunk.layer === "fsd" && chunk.role === "responsibility" && effectiveRoles.size === 1 && effectiveRoles.has("ancestor")
        ? closure.data : undefined;
      added = input.collector.addContent(input.index, id, origins, effectiveRoles, ancestorScope);
    }
    if (!added.ok) return added;
  }
  const dependencies = expandDependencies({
    index: input.index,
    closure: closure.data,
    collector: input.collector,
    state: input.state,
    prdProjection: input.prdProjection,
    ...(input.restrictUses === undefined ? {} : { restrictUses: input.restrictUses }),
    ...(input.followSignatureTypes ? { followSignatureTypes: true } : {}),
  });
  if (!dependencies.ok) return dependencies;
  if (input.restrictUses) {
    const owned = collectOwnedContracts(input.index, closure.data, input.collector, input.state, input.suppressContent);
    if (!owned.ok) return owned;
  }
  for (const boundary of input.childBoundaries ?? []) {
    const origins = closure.data.origins.get(boundary);
    if (origins === undefined) continue;
    if (input.collector.selection === undefined && isDirectGraph(input.index.snapshot)) {
      const section = publicInterface(input.index, boundary);
      if (!section.ok) return section;
      if (section.data.state === "missing" && !input.index.snapshot.interfaceExports.some((entry) => entry.boundary === boundary)) continue;
    }
    const projected = interfaceWithTypes({
      index: input.index,
      collector: input.collector,
      state: input.state,
      boundary,
      origins,
      roles: ["test", "dependency"],
      requireNonEmpty: false,
    });
    if (!projected.ok) return projected;
  }
  return success(closure.data);
}

function addSeed(
  seeds: Map<Protocol.ChunkId, Set<SourceRole>>,
  id: Protocol.ChunkId,
  role: SourceRole,
): void {
  addRole(seeds, id, role);
}

function addFileSeeds(
  index: SnapshotIndex,
  file: Protocol.SpecFile,
  seeds: Map<Protocol.ChunkId, Set<SourceRole>>,
  role: SourceRole,
): Protocol.Result<Specs.Chunk[]> {
  const chunks = indexedFileChunks(index, file);
  if (!chunks.ok) return chunks;
  for (const chunk of chunks.data) addSeed(seeds, chunk.id, role);
  return chunks;
}

function generationTestSeeds(input: {
  index: SnapshotIndex;
  target: Protocol.SpecFile;
  targetChunks: Specs.Chunk[];
  seeds: Map<Protocol.ChunkId, Set<SourceRole>>;
  fullDocuments: Set<Protocol.SpecFile>;
  childBoundaries: Set<Protocol.ChunkId>;
  state: SelectionState;
}): Protocol.Result<null> {
  const targetIds = new Set(input.targetChunks.map((chunk) => chunk.id));
  const parents = new Map<string, Specs.Chunk>();
  for (const id of targetIds) {
    for (const edge of input.index.incoming.get(id) ?? []) {
      if (edge.rel !== "details") continue;
      const source = input.index.chunks.get(edge.src);
      if (source !== undefined) parents.set(source.id, source);
    }
  }
  const testParents = [...parents.values()].filter((chunk) => chunk.layer === "fsd" && chunk.role === "test");
  if (testParents.length === 0) return success(null);
  if (testParents.length !== 1) {
    return failure("SOURCE_INVALID", `Test TDD ${input.target} has multiple FSD TEST owners.`, {
      file: input.target,
      field: `${input.index.view}.edges`,
    });
  }
  const test = testParents[0]!;
  const coverage = input.index.coverage.get(test.id);
  if (coverage === undefined) {
    return failure("SOURCE_MISSING", `TEST ${test.id} has no real test coverage.`, {
      file: test.file,
      chunk: test.id,
      field: `${input.index.view}.testCoverage`,
    });
  }
  if (!coverage.testTdds.includes(input.target)) {
    return failure("SOURCE_INVALID", `TEST ${test.id} coverage does not own test TDD ${input.target}.`, {
      file: input.target,
      chunk: test.id,
      field: `${input.index.view}.testCoverage.testTdds`,
    });
  }
  input.state.evidence.add(canonical({ view: input.index.view, testCoverage: coverage }));
  for (const subject of coverage.subjects) {
    const chunk = input.index.chunks.get(subject);
    if (chunk === undefined) {
      return failure("SOURCE_INVALID", `TEST ${test.id} references ghost subject ${subject}.`, {
        chunk: subject,
        field: `${input.index.view}.testCoverage.subjects`,
      });
    }
    addSeed(input.seeds, subject, "test");
    if (chunk.layer === "tdd") {
      input.fullDocuments.add(chunk.file);
      const added = addFileSeeds(input.index, chunk.file, input.seeds, "test");
      if (!added.ok) return added;
    }
  }
  for (const unit of coverage.unitTargets) {
    const chunk = input.index.chunks.get(unit);
    if (chunk === undefined || chunk.layer !== "tdd") {
      return failure("SOURCE_INVALID", `TEST ${test.id} references invalid unit target ${unit}.`, {
        chunk: unit,
        field: `${input.index.view}.testCoverage.unitTargets`,
      });
    }
    input.fullDocuments.add(chunk.file);
    const added = addFileSeeds(input.index, chunk.file, input.seeds, "test");
    if (!added.ok) return added;
  }
  for (const childTest of coverage.childTests) {
    const chunk = input.index.chunks.get(childTest);
    if (chunk === undefined || chunk.layer !== "fsd" || chunk.role !== "test") {
      return failure("SOURCE_INVALID", `TEST ${test.id} references invalid child TEST ${childTest}.`, {
        chunk: childTest,
        field: `${input.index.view}.testCoverage.childTests`,
      });
    }
    addSeed(input.seeds, childTest, "test");
    const root = rootOfFile(input.index, chunk.file);
    if (!root.ok) return root;
    addSeed(input.seeds, root.data.id, "test");
    input.childBoundaries.add(root.data.id);
  }
  return success(null);
}

function indexedGenerationBinding(index: SnapshotIndex, target: Protocol.SpecFile,
  owner: Protocol.ChunkId | undefined): Protocol.Result<Specs.ArtifactBinding> {
  const selected = generationOwner(index, target, owner);
  return selected.ok ? indexedArtifactBinding(index, selected.data) : selected;
}

function indexedArtifactBinding(index: SnapshotIndex, owner: Specs.Chunk): Protocol.Result<Specs.ArtifactBinding> {
  if (isDirectGraph(index.snapshot)) {
    if (artifactOwnerKind(owner) === undefined) {
      return failure("SOURCE_INVALID", "Generation owner must be an ordinary TDD root or its actual TEST owner.",
        { file: owner.file, chunk: owner.id });
    }
    const facts = directArtifactFacts(index.snapshot, owner);
    return facts.ok ? success(facts.data.binding) : facts;
  }
  const bindings = index.snapshot.artifacts.filter(binding => binding.owner === owner.id || binding.tdd === owner.file);
  const location = { file: owner.file, chunk: owner.id, field: `${index.view}.artifacts` };
  if (bindings.length === 0) return failure("SOURCE_MISSING", "Generation owner has no artifact binding.", location);
  const [binding] = bindings;
  if (bindings.length !== 1 || binding === undefined || binding.owner !== owner.id || binding.tdd !== owner.file ||
      index.snapshot.artifacts.some(other => other !== binding && normalizeTargetFile(other.target) === normalizeTargetFile(binding.target))) {
    return failure("TARGET_NOT_UNIQUE", "Generation requires a unique root-owned artifact binding and target.", location);
  }
  if (owner.layer !== "tdd" || owner.role !== "root" || owner.containingChunk !== null) {
    return failure("SOURCE_INVALID", "Original graph generation owner must be a TDD root.", location);
  }
  return success(binding);
}

/** The full view was checked at entry; retain the public graph query diagnostics. */
function directSnapshotGenerationArtifact(index: SnapshotIndex, target: Protocol.SpecFile, ownerId?: Protocol.ChunkId):
  Protocol.Result<{ owner: Specs.Chunk; binding: Specs.ArtifactBinding }> {
  if (index.snapshot.continuation !== undefined) {
    index.artifactContinuation ??= verifyContinuationOwnership(index.snapshot);
    if (!index.artifactContinuation.ok) return index.artifactContinuation;
  }
  let owner: Specs.Chunk;
  if (ownerId === undefined) {
    const path = normalizePath({ scope: { root: index.snapshot.project.cwd }, path: target });
    if (!/^tdd\/.+\.md$/.test(target) || !path.ok || path.data.relative !== target) {
      return failure("USAGE_ERROR", "tdd must be a canonical TDD SpecFile.", { field: "input.tdd" });
    }
    const members = index.chunksByFile.get(target) ?? [];
    const roots = members.filter((member) => artifactOwnerKind(member) === "tdd-root");
    if (roots.length !== 1) {
      return failure(members.length === 0 ? "SOURCE_MISSING" : "TARGET_NOT_UNIQUE", `Cannot find one TDD root for ${target}.`, { file: target });
    }
    owner = roots[0]!;
  } else {
    const selected = index.chunks.get(ownerId);
    if (selected === undefined) {
      return failure("SOURCE_MISSING", `Artifact owner ${ownerId} is not present in the active snapshot.`, { chunk: ownerId });
    }
    owner = selected;
  }
  const facts = directArtifactFacts(index.snapshot, owner);
  if (!facts.ok) return facts;
  if (owner.file !== target) {
    return failure("USAGE_ERROR", "Generation owner does not belong to target.", { file: target, chunk: owner.id, field: "input.owner" });
  }
  return success({ owner, binding: facts.data.binding });
}

function generationOwner(index: SnapshotIndex, target: Protocol.SpecFile, owner?: Protocol.ChunkId): Protocol.Result<Specs.Chunk> {
  if (owner === undefined && specLayer(target) !== "tdd") {
    return failure("USAGE_ERROR", "An FSD generation target requires its TEST owner.", { file: target, field: "input.owner" });
  }
  if (index.indexed !== undefined) {
    const selected = owner === undefined ? rootOfFile(index, target) : success(index.chunks.get(owner));
    if (!selected.ok) return selected;
    if (selected.data === undefined) {
      return failure("SOURCE_MISSING", "Generation owner is absent from the source index.", { file: target, ...(owner === undefined ? {} : { chunk: owner }) });
    }
    if (selected.data.file !== target) return failure("SOURCE_INVALID", "Generation owner does not belong to target.", { file: target, chunk: selected.data.id });
    const binding = indexedArtifactBinding(index, selected.data);
    return binding.ok ? success(selected.data) : binding;
  }
  if (isDirectGraph(index.snapshot)) {
    const selected = directSnapshotGenerationArtifact(index, target, owner);
    return selected.ok ? success(selected.data.owner) : selected;
  }
  const resolved = resolveArtifact(owner === undefined
    ? { snapshot: index.snapshot, tdd: target }
    : { snapshot: index.snapshot, owner });
  if (!resolved.ok) return resolved;
  const selected = index.chunks.get(resolved.data.owner)!;
  if (selected.file !== target) {
    return failure("USAGE_ERROR", "Generation owner does not belong to target.", { file: target, chunk: selected.id, field: "input.owner" });
  }
  return success(selected);
}

/** Material available to an external caller of the tested module. */
function moduleAcceptanceSources(index: SnapshotIndex, owner: Specs.Chunk, root: Specs.Chunk,
  collector: SourceCollector, state: SelectionState, prdProjection: "content" | "changes"): Protocol.Result<Closure> {
  const seeds = new Map<Protocol.ChunkId, Set<SourceRole>>();
  addSeed(seeds, root.id, "test");
  addSeed(seeds, owner.id, "target");
  addSeed(seeds, owner.id, "test");
  const graph = { view: index.view, chunks: index.navigation?.nodes ?? index.chunks, incoming: index.incoming, graphSchema: index.snapshot.graphSchema };
  const ancestry = walkUpstream(graph, seeds);
  if (!ancestry.ok) return ancestry;
  const origins = ancestry.data.origins.get(owner.id) ?? new Set([owner.id]);
  for (const edge of ancestry.data.edges) collector.addEdge(index.view, edge);
  for (const [id, roles] of seeds) {
    const added = collector.addContent(index, id, origins, roles);
    if (!added.ok) return added;
  }
  if (prdProjection === "content") {
    for (const id of ancestry.data.selected.keys()) {
      if (graph.chunks.get(id)?.layer !== "prd") continue;
      const added = collector.addContent(index, id, origins, ["requirement"]);
      if (!added.ok) return added;
    }
  }
  const contract = collectModulePublicContracts(index, root, origins, collector, state);
  return contract.ok ? ancestry : contract;
}

/** Follow the registered public input of each actual module TEST in the discussion. */
function collectDiscussionModuleContracts(index: SnapshotIndex, closure: Closure,
  collector: SourceCollector, state: SelectionState): Protocol.Result<null> {
  if (!isDirectGraph(index.snapshot)) return success(null);
  const nodes = index.navigation?.nodes ?? index.chunks;
  for (const id of closure.selected.keys()) {
    const test = nodes.get(id);
    if (test?.layer !== "fsd" || test.role !== "test") continue;
    const root = test.containingChunk === null ? undefined : nodes.get(test.containingChunk);
    if (root?.role !== "root" || root.layer !== "fsd" || root.file !== test.file) {
      return failure("SOURCE_INVALID", "Module TEST " + id + " has no containing FSD root.", { file: test.file, chunk: id });
    }
    const selected = collectModulePublicContracts(index, root, closure.origins.get(id)!, collector, state, false);
    if (!selected.ok) return selected;
  }
  return success(null);
}

function collectModulePublicContracts(index: SnapshotIndex, root: Specs.NodeFact, origins: Iterable<Protocol.ChunkId>,
  collector: SourceCollector, state: SelectionState, projectUnregisteredBoundary = true): Protocol.Result<null> {
  const boundary = (index.incoming.get(root.id) ?? []).find(edge => edge.rel === "decomposes")?.src ?? root.id;
  if (projectUnregisteredBoundary || index.snapshot.interfaceExports.some((record) => record.boundary === boundary)) {
    const contract = interfaceWithTypes({ index, collector, state, boundary, origins,
      roles: ["test"], requireNonEmpty: false, publicModule: root.id, boundaryInFull: boundary === root.id });
    if (!contract.ok) return contract;
  }
  if (boundary === root.id && !collector.historicalContractLayout) {
    const boundaries = new Map<Protocol.ChunkId, Set<string>>();
    const modules = index.navigation?.nodesByFile ?? index.chunksByFile;
    const members = new Set((modules.get(root.file) ?? []).filter((node) =>
      node.layer === "fsd" && node.role === "responsibility" && node.containingChunk === root.id).map(({ id }) => id));
    for (const record of index.snapshot.interfaceExports) {
      if (record.projectPublic !== true || !members.has(record.boundary)) continue;
      const symbols = boundaries.get(record.boundary) ?? new Set<string>();
      symbols.add(record.symbol);
      boundaries.set(record.boundary, symbols);
    }
    for (const [boundary, symbols] of boundaries) {
      const projected = interfaceWithTypes({ index, collector, state, boundary, symbols, origins,
        roles: ["test"], requireNonEmpty: true, publicModule: root.id, projectPublic: true });
      if (!projected.ok) return projected;
    }
  }
  return success(null);
}

function collectDirectGeneration(input: {
  index: SnapshotIndex;
  target: Protocol.SpecFile;
  owner?: Protocol.ChunkId | undefined;
  collector: SourceCollector;
  state: SelectionState;
  prdProjection: "content" | "changes";
}): Protocol.Result<Closure> {
  const { index, target, collector, state } = input;
  const selected = generationOwner(index, target, input.owner);
  if (!selected.ok) return selected;
  const owner = selected.data;
  const seeds = new Map<Protocol.ChunkId, Set<SourceRole>>();
  const fullDocuments = new Set<Protocol.SpecFile>();
  const childBoundaries = new Set<Protocol.ChunkId>();
  addSeed(seeds, owner.id, "target");
  if (owner.layer === "tdd") {
    const chunks = addFileSeeds(index, target, seeds, owner.role === "test" ? "test" : "target");
    if (!chunks.ok) return chunks;
    fullDocuments.add(target);
  }
  if (owner.role === "test") {
    const root = rootOfFile(index, owner.file);
    if (!root.ok) return root;
    addSeed(seeds, root.data.id, "test");
    addSeed(seeds, owner.id, "test");
    const coverage = index.coverage.get(owner.id);
    if (coverage === undefined || coverage.requiredRuns.length === 0) {
      return failure("SOURCE_MISSING", `TEST ${owner.id} has no complete test coverage.`, { file: target, chunk: owner.id });
    }
    if (owner.layer === "fsd" && !index.originalModuleEvidence) {
      if (coverage.kind !== "module") return failure("SOURCE_INVALID", "Module TEST requires module coverage", { file: target, chunk: owner.id });
      return moduleAcceptanceSources(index, owner, root.data, collector, state, input.prdProjection);
    }
    state.evidence.add(canonical({ view: index.view, testCoverage: coverage }));
    if (owner.layer === "tdd") {
      if (coverage.kind !== "unit" || coverage.subjects.length !== 1 || coverage.subjects[0] !== root.data.id ||
          coverage.childTests.length !== 0 || coverage.unitTargets.length !== 0 ||
          coverage.requiredRuns.some((run) => run.scenario !== null)) {
        return failure("SOURCE_INVALID", `TEST ${owner.id} must cover its own TDD root.`, { file: target, chunk: owner.id });
      }
      const tested = generationOwner(index, owner.file, root.data.id);
      if (!tested.ok) return tested;
    } else {
      if (coverage.kind !== "module") {
        return failure("SOURCE_INVALID", `TEST ${owner.id} requires module coverage.`, { file: target, chunk: owner.id });
      }
      const responsibilities = (index.chunksByFile.get(target) ?? []).filter((chunk) => chunk.role === "responsibility");
      const covered = new Set(coverage.subjects);
      for (const responsibility of responsibilities) {
        if (!covered.has(responsibility.id)) {
          return failure("SOURCE_INVALID", `TEST ${owner.id} omits module responsibility ${responsibility.id}.`, {
            file: target, chunk: responsibility.id, field: "testCoverage.subjects",
          });
        }
        addSeed(seeds, responsibility.id, "test");
      }
      for (const subject of coverage.subjects) {
        const chunk = index.chunks.get(subject);
        if (chunk === undefined || chunk.role === "test") {
          return failure("SOURCE_INVALID", `TEST ${owner.id} has an invalid subject ${subject}.`, { file: target, chunk: subject });
        }
      }
      for (const { scenario } of coverage.requiredRuns) {
        if (scenario === null) continue;
        const chunk = index.chunks.get(scenario);
        if (chunk?.file !== target || chunk.role === "root") {
          return failure("SOURCE_INVALID", `TEST ${owner.id} has an invalid module scenario ${scenario}.`, { file: target, chunk: scenario });
        }
        addSeed(seeds, scenario, "test");
      }
      for (const childId of coverage.childTests) {
        const child = index.chunks.get(childId);
        const childRoot = child?.containingChunk == null ? undefined : index.chunks.get(child.containingChunk);
        const parentEdge = childRoot === undefined ? undefined : (index.incoming.get(childRoot.id) ?? []).find((edge) =>
          edge.rel === "decomposes" && index.chunks.get(edge.src)?.file === target);
        const parent = parentEdge === undefined ? undefined : index.chunks.get(parentEdge.src);
        if (child?.layer !== "fsd" || child.role !== "test" || childRoot?.role !== "root" || parent?.role !== "responsibility") {
          return failure("SOURCE_INVALID", `TEST ${owner.id} references invalid direct child TEST ${childId}.`, { file: target, chunk: childId });
        }
        addSeed(seeds, child.id, "test");
        childBoundaries.add(childRoot.id);
        childBoundaries.add(parent.id);
      }
      for (const unitId of coverage.unitTargets) {
        const unit = index.chunks.get(unitId);
        const parent = unit?.containingChunk == null ? undefined : (index.incoming.get(unit.containingChunk) ?? []).find((edge) =>
          edge.rel === "details" && index.chunks.get(edge.src)?.file === target);
        if (unit?.layer !== "tdd" || unit.role !== "test" || parent === undefined) {
          return failure("SOURCE_INVALID", `TEST ${owner.id} references invalid covered unit TEST ${unitId}.`, { file: target, chunk: unitId });
        }
      }
    }
  }
  return collectClosure({ index, collector, state, seeds, fullDocuments, childBoundaries, prdProjection: input.prdProjection,
    restrictUses: true, followSignatureTypes: true });
}

function collectExistingTarget(input: {
  index: SnapshotIndex;
  target: Protocol.SpecFile;
  profile: Profile;
  collector: SourceCollector;
  state: SelectionState;
  discussionTargets?: ReadonlySet<Protocol.ChunkId>;
  discussionScope?: Exclude<Scope, { kind: "prd" }>;
  owner?: Protocol.ChunkId | undefined;
  prdProjection?: PrdProjection;
}): Protocol.Result<Closure> {
  const direct = isDirectGraph(input.index.snapshot);
  if (direct && input.profile === "generation") {
    return collectDirectGeneration({ ...input, prdProjection: input.prdProjection === "changes" ? "changes" : "content" });
  }
  const seeds = new Map<Protocol.ChunkId, Set<SourceRole>>();
  const fullDocuments = new Set<Protocol.SpecFile>();
  const childBoundaries = new Set<Protocol.ChunkId>();
  const chunks = indexedFileChunks(input.index, input.target);
  if (!chunks.ok) return chunks;
  if (chunks.data.length === 0) {
    return failure("SOURCE_MISSING", `${input.index.view} target ${input.target} is missing.`, {
      file: input.target,
    });
  }
  const scopedReview = input.profile === "interface-review" && input.discussionTargets !== undefined;
  const subjects = scopedReview ? chunks.data.filter((chunk) => input.discussionTargets!.has(chunk.id)) : chunks.data;
  for (const chunk of subjects) {
    if (input.discussionTargets === undefined || input.discussionTargets.has(chunk.id)) addSeed(seeds, chunk.id, "target");
  }
  if (input.profile !== "interface-review") fullDocuments.add(input.target);
  if (input.discussionTargets !== undefined && !scopedReview) {
    const scope = input.discussionScope;
    const nodes = input.index.navigation?.nodes ?? input.index.chunks;
    // The previous target leads to its own parent through its own graph.
    const parent = scope?.parent === undefined ? undefined : nodes.get(scope.parent);
    if (parent !== undefined && (!direct || parent.layer === "prd")) {
      addSeed(seeds, parent.id, "ancestor");
    }
    if (!chunks.data.some((chunk) => input.discussionTargets!.has(chunk.id))) {
      const root = rootOfFile(input.index, input.target);
      if (!root.ok) return root;
      if (direct) addSeed(seeds, root.data.id, "ancestor");
      else {
        const captured = input.collector.addDocument(input.index, input.target, [root.data.id], ["ancestor"]);
        if (!captured.ok) return captured;
      }
    }
    if (seeds.size === 0) {
      const prd = uniquePrdFile(input.index);
      if (!prd.ok) return prd;
      if (prd.data !== null) {
        const root = rootOfFile(input.index, prd.data);
        if (!root.ok) return root;
        addSeed(seeds, root.data.id, "requirement");
      }
    }
  }
  if (input.profile === "generation") {
    const tests = generationTestSeeds({
      index: input.index,
      target: input.target,
      targetChunks: chunks.data,
      seeds,
      fullDocuments,
      childBoundaries,
      state: input.state,
    });
    if (!tests.ok) return tests;
  }
  const suppressContent = input.profile === "interface-review"
    ? new Set(chunks.data.map((chunk) => chunk.id))
    : undefined;
  const closure = collectClosure({
    index: input.index,
    collector: input.collector,
    state: input.state,
    seeds,
    fullDocuments,
    prdProjection: input.prdProjection ?? (input.profile === "generation" ? "content" : "document"),
    ...(suppressContent === undefined ? {} : { suppressContent }),
    childBoundaries,
    ...(direct || input.discussionTargets !== undefined ? { restrictUses: true } : {}),
  });
  if (!closure.ok) return closure;
  if (input.profile === "design-discussion") {
    const tested = collectDiscussionModuleContracts(input.index, closure.data, input.collector, input.state);
    if (!tested.ok) return tested;
  }
  if (input.profile === "interface-review") {
    if (specLayer(input.target) !== "fsd") {
      return failure("USAGE_ERROR", "interface-review target must be an FSD SpecFile.", {
        file: input.target,
        field: "input.target",
      });
    }
    let count = 0;
    for (const chunk of subjects) {
      const projected = interfaceWithTypes({
        index: input.index,
        collector: input.collector,
        state: input.state,
        boundary: chunk.id,
        origins: closure.data.origins.get(chunk.id) ?? [],
        roles: ["target", "dependency"],
        requireNonEmpty: scopedReview,
        ...(scopedReview ? { scopeSymbols: true, followSignatureTypes: true } : {}),
      });
      if (!projected.ok) return projected;
      if (projected.data) count += 1;
    }
    if (count === 0) {
      return failure("INTERFACE_MISSING", `FSD target ${input.target} has no non-empty public interface.`, {
        file: input.target,
      });
    }
  }
  return closure;
}

function validateScope(
  value: unknown,
  target: Protocol.SpecFile,
  index: SnapshotIndex,
  targetExists: boolean,
): Protocol.Result<Scope> {
  const base = ownRecord(value, ["kind", "file"], ["parent", "childRoot", "originId"], "input.scope");
  if (!base.ok) return base;
  if (base.data.file !== target) {
    return failure("USAGE_ERROR", "scope.file must equal target.", { field: "input.scope.file" });
  }
  const kind = base.data.kind;
  if (kind !== "prd" && kind !== "fsd" && kind !== "decompose" && kind !== "tdd") {
    return failure("USAGE_ERROR", "scope.kind is invalid.", { field: "input.scope.kind" });
  }
  const parent = base.data.parent;
  const childRoot = base.data.childRoot;
  const originId = base.data.originId;
  const nodes = index.navigation?.nodes ?? index.chunks;
  const nodesByFile = index.navigation?.nodesByFile ?? index.chunksByFile;
  if (originId !== undefined && (typeof originId !== "string" || !/^po-[0-9a-f]{64}$/.test(originId))) {
    return failure("USAGE_ERROR", "scope.originId must be an exact pending origin identity.", { field: "input.scope.originId" });
  }
  if (parent !== undefined && (typeof parent !== "string" || parent.length === 0)) {
    return failure("USAGE_ERROR", "scope.parent must be a non-empty chunk id.", {
      field: "input.scope.parent",
    });
  }
  if (childRoot !== undefined && (typeof childRoot !== "string" || childRoot.length === 0)) {
    return failure("USAGE_ERROR", "scope.childRoot must be a non-empty chunk id.", {
      field: "input.scope.childRoot",
    });
  }
  if (kind === "prd") {
    if (specLayer(target) !== "prd" || parent !== undefined || childRoot !== undefined || originId !== undefined) {
      return failure("USAGE_ERROR", "prd scope accepts only a PRD file.", { field: "input.scope" });
    }
    return success({ kind, file: target } as Scope);
  }
  if (kind === "fsd") {
    if (specLayer(target) !== "fsd" || childRoot !== undefined) {
      return failure("USAGE_ERROR", "fsd scope is invalid for target.", { field: "input.scope" });
    }
    if (parent !== undefined && !nodes.has(parent as string)) {
      return failure("SOURCE_MISSING", `scope parent ${String(parent)} is missing.`, {
        chunk: parent as string,
        field: "input.scope.parent",
      });
    }
    if (targetExists && typeof parent === "string") {
      const root = rootOfFile(index, target);
      if (!root.ok) return root;
      const anchor = nodes.get(parent)!;
      const fromPrdFile = anchor.layer === "prd" && anchor.role === "root" && anchor.containingChunk === null;
      const linked = anchor.layer === "prd"
        ? (nodesByFile.get(target) ?? []).some((chunk) => chunk.role !== "test" &&
          (index.incoming.get(chunk.id) ?? []).some((edge) => edge.rel === "derives" &&
            (fromPrdFile || isDirectGraph(index.snapshot) ? nodes.get(edge.src)?.file === anchor.file : edge.src === parent)))
        : (index.outgoing.get(parent) ?? []).some((edge) => edge.dst === root.data.id && edge.rel === "decomposes");
      if (!linked) {
        return failure("STALE_INPUT", `scope parent ${parent} does not own existing target ${target}.`, {
          file: target,
          chunk: parent,
          field: "input.scope.parent",
        });
      }
    }
    return success({ kind, file: target, ...(parent === undefined ? {} : { parent }), ...(originId === undefined ? {} : { originId }) } as Scope);
  }
  if (kind === "decompose") {
    if (specLayer(target) !== "fsd" || typeof parent !== "string" || typeof childRoot !== "string") {
      return failure("USAGE_ERROR", "decompose scope requires parent, childRoot, and an FSD file.", {
        field: "input.scope",
      });
    }
    const parentNode = nodes.get(parent);
    if (parentNode === undefined) {
      return failure("SOURCE_MISSING", `scope parent ${parent} is missing.`, {
        chunk: parent,
        field: "input.scope.parent",
      });
    }
    if (isDirectGraph(index.snapshot) && (parentNode.layer !== "fsd" || parentNode.role !== "responsibility" ||
        parentNode.file === target || (index.outgoing.get(parent) ?? []).some(({ rel }) => rel === "details"))) {
      return failure("DEPENDENCY_INVALID", "Direct decomposition requires an FSD responsibility without a TDD.", { file: target, chunk: parent });
    }
    if (!targetExists && nodes.has(childRoot)) {
      return failure("USAGE_ERROR", `scope childRoot ${childRoot} already exists.`, {
        chunk: childRoot,
        field: "input.scope.childRoot",
      });
    }
    if (targetExists) {
      const root = rootOfFile(index, target);
      if (!root.ok) return root;
      const linked = root.data.id === childRoot && (index.outgoing.get(parent) ?? []).some((edge) =>
        edge.dst === childRoot && edge.rel === "decomposes");
      if (!linked) {
        return failure("STALE_INPUT", `decompose scope does not match existing target ${target}.`, {
          file: target,
          chunk: childRoot,
          field: "input.scope",
        });
      }
    }
    return success({ kind, file: target, parent, childRoot, ...(originId === undefined ? {} : { originId }) } as Scope);
  }
  if (specLayer(target) !== "tdd" || typeof parent !== "string" || childRoot !== undefined) {
    return failure("USAGE_ERROR", "tdd scope requires parent and a TDD file.", { field: "input.scope" });
  }
  const parentNode = nodes.get(parent);
  if (parentNode === undefined) {
    return failure("SOURCE_MISSING", `scope parent ${parent} is missing.`, {
      chunk: parent,
      field: "input.scope.parent",
    });
  }
  if (isDirectGraph(index.snapshot) && (parentNode.layer !== "fsd" || parentNode.role !== "responsibility" ||
      hasDecomposition(index.outgoing, parent))) {
    return failure("DEPENDENCY_INVALID", "A direct TDD requires an FSD responsibility without a child module.", { file: target, chunk: parent });
  }
  if (targetExists) {
    const targetIds = new Set(nodesByFile.get(target)?.map((chunk) => chunk.id) ?? []);
    const linked = (index.outgoing.get(parent) ?? []).some((edge) =>
      edge.rel === "details" && targetIds.has(edge.dst));
    if (!linked) {
      return failure("STALE_INPUT", `tdd scope parent ${parent} does not own existing target ${target}.`, {
        file: target,
        chunk: parent,
        field: "input.scope.parent",
      });
    }
  }
  return success({ kind, file: target, parent, ...(originId === undefined ? {} : { originId }) } as Scope);
}

function seedsForMissingTarget(
  index: SnapshotIndex,
  scope: Scope,
): Protocol.Result<Map<Protocol.ChunkId, Set<SourceRole>>> {
  const seeds = new Map<Protocol.ChunkId, Set<SourceRole>>();
  if (scope.kind === "prd") return success(seeds);
  if (scope.kind === "decompose" || scope.kind === "tdd") {
    addSeed(seeds, scope.parent, "ancestor");
    return success(seeds);
  }
  if (scope.parent !== undefined) {
    addSeed(seeds, scope.parent, "ancestor");
    return success(seeds);
  }
  const roots = [...(index.navigation?.nodes ?? index.chunks).values()].filter((chunk) =>
    chunk.layer === "prd" && chunk.role === "root" && chunk.containingChunk === null);
  if (roots.length !== 1) {
    return failure("SOURCE_MISSING", "A new root FSD requires one real PRD root anchor.", {
      field: "input.scope.parent",
    });
  }
  addSeed(seeds, roots[0]!.id, "ancestor");
  return success(seeds);
}

function collectMissingTarget(input: {
  index: SnapshotIndex;
  scope: Scope;
  prdProjection?: PrdProjection;
  collector: SourceCollector;
  state: SelectionState;
}): Protocol.Result<Closure | null> {
  const seeds = seedsForMissingTarget(input.index, input.scope);
  if (!seeds.ok) return seeds;
  if (seeds.data.size === 0) return success(null);
  return collectClosure({
    index: input.index,
    collector: input.collector,
    state: input.state,
    seeds: seeds.data,
    fullDocuments: new Set(),
    prdProjection: input.prdProjection ?? "document",
    restrictUses: isDirectGraph(input.index.snapshot),
  });
}

interface OriginSource {
  origin: Specs.ContinuationOrigin;
  slice: Specs.RetiringSlice;
  index: SnapshotIndex;
}

function originSource(snapshot: Specs.Snapshot, id: string): Protocol.Result<OriginSource> {
  const origins = snapshot.continuation?.origins.filter((origin) => origin.id === id) ?? [];
  if (origins.length !== 1) return failure("SOURCE_MISSING", `Origin ${id} is not a unique current source.`, { field: "input.scope.originId" });
  const origin = origins[0]!;
  const slice = snapshot.retiring.find((candidate) => candidate.id === origin.sourceSliceId);
  if (slice === undefined || slice.sourceRevision !== origin.sourceRevision || !slice.roots.includes(origin.root)
    || snapshot.version.kind !== "version" || !sameVersion(snapshot.version, origin.sourceVersion)) {
    return failure("SOURCE_INVALID", `Origin ${id} does not select its exact working-version quarantine source.`, { file: origin.file, chunk: origin.root });
  }
  const historical: Omit<Specs.Snapshot, "revision"> = {
    profile: snapshot.profile, project: snapshot.project, version: origin.sourceVersion,
    chunks: slice.chunks, documents: slice.documents, edges: slice.edges, artifacts: slice.artifacts,
    testCoverage: slice.testCoverage, interfaceExports: slice.interfaceExports, dependencyUses: slice.dependencyUses, retiring: [],
  };
  // The archive projection has its own integrity digest. The original complete
  // sourceRevision remains provenance and is never replaced by this digest.
  const revision = hashSnapshot(historical); if (!revision.ok) return revision;
  const index = buildIndex("before", { ...historical, revision: revision.data }); if (!index.ok) return index;
  for (const document of slice.documents) { const loaded = loadDocument(index.data, document.file); if (!loaded.ok) return loaded; }
  const roots = new Map<Protocol.SpecFile, Specs.Chunk>();
  for (const file of index.data.documents.keys()) {
    const root = rootOfFile(index.data, file); if (!root.ok) return root;
    roots.set(file, root.data);
  }
  if ([...roots.values()].filter((chunk) => chunk.layer === "prd").length !== 1) {
    return failure("SOURCE_INVALID", `Origin ${id} has no unique real original PRD.`, { file: origin.file });
  }
  const structural: [string, string][] = [];
  const dependencies: [string, string][] = [];
  for (const chunk of slice.chunks) if (chunk.containingChunk !== null) {
    if (roots.get(chunk.file)?.id !== chunk.containingChunk) return failure("SOURCE_INVALID", `Origin ${id} contains invalid original containment for ${chunk.id}.`, { file: chunk.file, chunk: chunk.id });
    structural.push([chunk.containingChunk, chunk.id]);
  }
  for (const edge of slice.edges) {
    const dst = index.data.chunks.get(edge.dst)!;
    if (edge.rel === "depends_on") dependencies.push([edge.src, edge.dst]);
    else structural.push([edge.src, (edge.rel === "derives" || edge.rel === "details") ? roots.get(dst.file)!.id : edge.dst]);
  }
  const cyclic = (pairs: [string, string][]): boolean => {
    const outgoing = new Map<string, Set<string>>(), degrees = new Map<string, number>();
    for (const [src, dst] of pairs) {
      if (!degrees.has(src)) degrees.set(src, 0);
      if (!degrees.has(dst)) degrees.set(dst, 0);
      const targets = outgoing.get(src) ?? new Set<string>();
      if (!targets.has(dst)) { targets.add(dst); degrees.set(dst, degrees.get(dst)! + 1); }
      outgoing.set(src, targets);
    }
    const queue = [...degrees].filter(([, degree]) => degree === 0).map(([node]) => node);
    for (let cursor = 0; cursor < queue.length; cursor += 1) for (const dst of outgoing.get(queue[cursor]!) ?? []) {
      const degree = degrees.get(dst)! - 1; degrees.set(dst, degree); if (degree === 0) queue.push(dst);
    }
    return queue.length !== degrees.size;
  };
  if (cyclic(structural) || cyclic(dependencies)) return failure("SOURCE_INVALID", `Origin ${id} original graph contains a cycle.`, { file: origin.file });
  const root = rootOfFile(index.data, origin.file); if (!root.ok) return root;
  if (root.data.id !== origin.root || index.data.documents.get(origin.file)?.sha256 !== origin.documentSha256) {
    return failure("SOURCE_INVALID", `Origin ${id} does not match its original complete document.`, { file: origin.file, chunk: origin.root });
  }
  const traced = walkUpstream(index.data, new Map([[origin.root, new Set<SourceRole>(["target"])]]));
  if (!traced.ok) return traced;
  return success({ origin, slice, index: index.data });
}

function validateContinuationOwners(snapshot: Specs.Snapshot): Protocol.Result<null> {
  if (snapshot.continuation === undefined) return success(null);
  const targets = new Map<string, string>();
  const reserve = (target: string, owner: string): Protocol.Result<null> => {
    let identity: string;
    try { identity = normalizeTargetFile(target); }
    catch { return failure("SOURCE_INVALID", `Continuation target ${target} is not a valid project artifact path.`, { field: "input.current.continuation" }); }
    const previous = targets.get(identity);
    if (previous !== undefined) return failure("SOURCE_INVALID", `Target ${target} is owned by both ${previous} and ${owner}.`, { field: "input.current.continuation" });
    targets.set(identity, owner); return success(null);
  };
  for (const binding of snapshot.artifacts) { const checked = reserve(binding.target, `current:${binding.owner}`); if (!checked.ok) return checked; }
  const obligations = new Set<string>();
  for (const slice of snapshot.retiring) for (const obligation of slice.obligations) {
    const identity = normalizeTargetFile(obligation.target);
    if (obligations.has(identity)) continue;
    obligations.add(identity);
    const checked = reserve(obligation.target, `retirement:${obligation.owner}`); if (!checked.ok) return checked;
  }
  for (const origin of snapshot.continuation.origins) {
    const slice = snapshot.retiring.find((item) => item.id === origin.sourceSliceId)!;
    const originalChunks = slice.chunks.filter((chunk) => chunk.file === origin.file);
    if (snapshot.documents.some((item) => item.file === origin.file)
      || originalChunks.some((chunk) => snapshot.chunks.some((item) => item.id === chunk.id))) {
      return failure("SOURCE_INVALID", `Origin ${origin.id} is ambiguous with current document identities.`, { file: origin.file, chunk: origin.root });
    }
    if (origin.layer !== "tdd") continue;
    const bindings = slice.artifacts.filter((item) => item.owner === origin.root && item.tdd === origin.file);
    if (bindings.length !== 1) return failure("SOURCE_INVALID", `Origin ${origin.id} has no unique original TDD/target binding.`, { file: origin.file, chunk: origin.root });
    const checked = reserve(bindings[0]!.target, `origin:${origin.id}`); if (!checked.ok) return checked;
  }
  return success(null);
}

function collectOriginSource(input: {
  source: OriginSource;
  profile: Profile;
  state: SelectionState;
}): Protocol.Result<{ items: Item[]; edges: Bundle["edges"] }> {
  const collector = new SourceCollector();
  const collected = collectExistingTarget({ index: input.source.index, target: input.source.origin.file,
    profile: input.profile, collector, state: input.state });
  if (!collected.ok) return collected;
  const seeds = new Map<Protocol.ChunkId, Set<SourceRole>>();
  const fullDocuments = new Set<Protocol.SpecFile>();
  const ids = new Set(collected.data.selected.keys());
  // Preserve real TEST/run sources without treating their coverage as a second
  // structural parent. The flat immutable slice already carries the full files.
  let changed = true;
  while (changed) {
    changed = false;
    for (const coverage of input.source.slice.testCoverage) {
      const referenced = [coverage.test, ...coverage.subjects, ...coverage.childTests, ...coverage.unitTargets,
        ...coverage.requiredRuns.flatMap((run) => run.scenario === null ? [] : [run.scenario])];
      if (!referenced.some((id) => ids.has(id))) continue;
      input.state.evidence.add(canonical({ view: "before", originId: input.source.origin.id, testCoverage: coverage }));
      for (const id of referenced) {
        if (!input.source.index.chunks.has(id)) return failure("SOURCE_MISSING", `Origin TEST ${coverage.test} has missing source ${id}.`, { chunk: id });
        if (!ids.has(id)) { ids.add(id); addSeed(seeds, id, "test"); changed = true; }
      }
      const testFiles = new Set([...coverage.testTdds, ...coverage.requiredRuns.flatMap(({ testTdd }) =>
        testTdd === undefined ? [] : [testTdd])]);
      for (const file of testFiles) {
        const chunks = fileChunks(input.source.index, file); if (!chunks.ok) return chunks;
        if (chunks.data.length === 0) return failure("SOURCE_MISSING", `Origin TEST ${coverage.test} is missing original test TDD ${file}.`, { file });
        fullDocuments.add(file);
        for (const chunk of chunks.data) if (!ids.has(chunk.id)) { ids.add(chunk.id); addSeed(seeds, chunk.id, "test"); changed = true; }
      }
    }
  }
  if (seeds.size > 0) {
    const closure = collectClosure({ index: input.source.index, collector, state: input.state, seeds, fullDocuments,
      prdProjection: input.profile === "generation" ? "content" : "document" });
    if (!closure.ok) return closure;
  }
  const complete = collector.finish();
  const continuation: NonNullable<Item["continuation"]> = { originId: input.source.origin.id, status: "pending-origin" };
  return success({
    items: complete.items.map((item) => ({ ...item, continuation,
      key: itemKey(item.view, item.source, item.projection, item.text, continuation, item.ranges) })),
    edges: complete.edges.map((item) => ({ ...item, continuation: { originId: input.source.origin.id,
      sourceVersion: { ...input.source.origin.sourceVersion }, sourceRevision: input.source.origin.sourceRevision } })),
  });
}

/** Package-internal format identity for an already parsed retiring source. */
export function resolveRetiringSourceProfile(input: {
  snapshot: Specs.Snapshot;
  slice: Specs.RetiringSlice;
}): Protocol.Result<Specs.Snapshot["profile"]> {
  const { snapshot, slice } = input;
  const migration = snapshot.migration;
  if (migration === undefined || slice.sourceRevision !== migration.observation.specRevision) {
    return success(snapshot.profile);
  }
  const facts: { field: string; captured: readonly unknown[]; source: readonly unknown[] }[] = [
    { field: "chunks", captured: slice.chunks, source: migration.sourceChunks },
    { field: "documents", captured: slice.documents, source: migration.sourceDocuments },
    { field: "edges", captured: slice.edges, source: migration.sourceEdges },
    { field: "testCoverage", captured: slice.testCoverage, source: migration.sourceTestCoverage },
    { field: "interfaceExports", captured: slice.interfaceExports, source: migration.sourceInterfaceExports },
    { field: "dependencyUses", captured: slice.dependencyUses, source: migration.sourceDependencyUses },
  ];
  for (const { field, captured, source } of facts) {
    const originals = new Set(source.map(canonical));
    if (captured.some((fact) => !originals.has(canonical(fact)))) {
      return failure("SOURCE_INVALID", `Retiring source ${slice.id} does not match its original migration ${field}.`, {
        field: `input.slice.${field}`,
      });
    }
  }
  return success(migration.sourceProfile ?? "legacy-v019");
}

interface ApprovedRetiringSource {
  slice: Specs.RetiringSlice;
  binding: Specs.ArtifactBinding;
  retirementSource?: Specs.SelectedRetirementSource;
}

function approvedRetiringSource(snapshot: Specs.Snapshot, target: Protocol.SpecFile, owner: Protocol.ChunkId,
  ownsTarget: (binding: Specs.ArtifactBinding) => boolean, ambiguity: "SOURCE_INVALID" | "TARGET_NOT_UNIQUE"): Protocol.Result<ApprovedRetiringSource> {
  const selected = (snapshot.continuation?.resolutions ?? []).flatMap((resolution) => {
    const origin = snapshot.continuation!.origins.find((candidate) => candidate.id === resolution.originId);
    if (origin === undefined || origin.file !== target || origin.root !== owner) return [];
    const slice = snapshot.retiring.find((candidate) => candidate.id === origin.sourceSliceId);
    if (slice === undefined) return [];
    const binding = slice.artifacts.find((candidate) => candidate.owner === origin.root && ownsTarget(candidate));
    if (binding === undefined) return [];
    const retirementSource: Specs.SelectedRetirementSource = {
      originId: origin.id, decisionSha256: resolution.decisionSha256, bindingSha256: resolution.retirement.bindingSha256,
      sourceSliceId: origin.sourceSliceId, sourceVersion: origin.sourceVersion, sourceRevision: origin.sourceRevision,
      documentSha256: origin.documentSha256, tddRoot: origin.root, target: resolution.retirement.target,
    };
    return [{ slice, binding, retirementSource }];
  });
  const legacy = snapshot.retiring.flatMap((slice) =>
    slice.artifacts.filter(ownsTarget)
      .flatMap((binding) => slice.obligations.filter((obligation) =>
        obligation.owner === binding.owner && obligation.target === binding.target)
        .map(() => ({ slice, binding }))));
  const matches: ApprovedRetiringSource[] = [...selected, ...legacy];
  if (matches.length !== 1) {
    return failure(
      matches.length === 0 ? "SOURCE_MISSING" : ambiguity,
      `Delete target ${target} has no unique approved retiring source.`,
      {
        file: target,
        chunk: owner,
        field: "current.retiring",
      },
    );
  }
  return success(matches[0]!);
}

function retiringGenerationBefore(current: SnapshotIndex, target: Protocol.SpecFile, owner: Protocol.ChunkId,
  selectionOnly: boolean): Protocol.Result<SnapshotIndex> {
  const matched = approvedRetiringSource(current.snapshot, target, owner,
    binding => binding.owner === owner && (binding.tdd === undefined || binding.tdd === target), "TARGET_NOT_UNIQUE");
  if (!matched.ok) return matched;
  const { slice, binding } = matched.data;
  const historicalOwner = slice.chunks.find(chunk => chunk.id === owner && chunk.file === target);
  if (historicalOwner === undefined) {
    return failure("SOURCE_INVALID", "Approved retirement does not contain its actual historical owner.", { file: target, chunk: owner });
  }
  const migration = current.snapshot.migration;
  const profile = selectionOnly
    ? success(migration !== undefined && slice.sourceRevision === migration.observation.specRevision
      ? migration.sourceProfile ?? "legacy-v019" : current.snapshot.profile)
    : resolveRetiringSourceProfile({ snapshot: current.snapshot, slice });
  if (!profile.ok) return profile;
  const historical: Omit<Specs.Snapshot, "revision"> = {
    project: current.snapshot.project, profile: profile.data, version: historicalOwner.source.version,
    ...(binding.tdd === undefined ? { graphSchema: "ait-specgraph/2" as const } : {}),
    chunks: slice.chunks, documents: slice.documents, edges: slice.edges, artifacts: slice.artifacts,
    testCoverage: slice.testCoverage, interfaceExports: slice.interfaceExports, dependencyUses: slice.dependencyUses, retiring: [],
  };
  const revision = selectionOnly ? success(slice.sourceRevision) : hashSnapshot(historical);
  if (!revision.ok) return revision;
  const indexed = buildIndex("before", { ...historical, revision: revision.data });
  if (!indexed.ok || !selectionOnly) return indexed;
  return success({ ...indexed.data, indexed: {
    files: new Map(slice.documents.map(document => [document.file, document.sha256])), ranges: new Map(), sections: new Map(),
  } });
}

function correctedTestBeforeIndex(input: {
  current: SnapshotIndex;
  history: Specs.ChangeHistory | null;
  before: CorrectedTestBefore;
  target: Protocol.SpecFile;
  owner: Protocol.ChunkId;
  selectionOnly: boolean;
}): Protocol.Result<SnapshotIndex> {
  const { current, history, before, target, owner, selectionOnly } = input;
  const fields = ownRecord(before, ["batchId", "revision", "graph"], ["material"], "input.correctionBefore");
  if (!fields.ok) return fields;
  const location = { file: target, chunk: owner };
  const batch = history?.batches.find(({ id }) => id === before.batchId);
  const correction = batch?.changes.testInputCorrection;
  if (batch === undefined || correction === undefined || correction.testOwner !== owner ||
      current.snapshot.version.kind !== "version" || !isDirectGraph(current.snapshot) ||
      batch.validation.stage !== "tdd" || batch.changes.migration !== undefined || batch.changes.continuation !== undefined ||
      !SHA256_RE.test(before.revision) || before.revision === current.snapshot.revision ||
      before.revision === batch.candidateSemanticRevision) {
    return failure("SOURCE_INVALID", "The selected old graph is not for this same-version TEST correction.", location);
  }
  const { graph, material } = before;
  const { chunks: rows, ...relations } = graph;
  const oldChunks = new Map(rows.filter(({ file }) => file === target).map((row) => [row.id, row]));
  const test = oldChunks.get(owner);
  const root = oldChunks.get(correction.owner);
  const retired = relations.artifacts.filter(({ owner: id }) => id === owner);
  const retained = relations.artifacts.filter(({ owner: id }) => id === correction.owner);
  const [binding] = retired;
  const [inputBinding] = retained;
  const paths = new Set([normalizeTargetFile(correction.testFile), normalizeTargetFile(correction.inputFile)]);
  const { decisions } = batch.changes;
  const deleted = new Set(decisions.map(({ id }) => id));
  if (test === undefined || artifactOwnerKind(test) !== "tdd-test" || test.containingChunk !== correction.owner ||
      root === undefined || artifactOwnerKind(root) !== "tdd-root" ||
      retired.length !== 1 || binding === undefined || binding.tdd !== undefined || binding.target !== correction.testFile ||
      retained.length !== 1 || inputBinding === undefined || inputBinding.tdd !== undefined || inputBinding.target !== correction.inputFile ||
      paths.size !== 2 || relations.artifacts.filter(({ target: path }) => paths.has(normalizeTargetFile(path))).length !== 2 ||
      deleted.size !== decisions.length || deleted.size !== oldChunks.size || decisions.some((decision) => {
        const chunk = oldChunks.get(decision.id);
        return decision.action !== "delete" || decision.reason !== correction.reason || chunk === undefined ||
          decision.before.file !== target || decision.before.range.id !== chunk.id ||
          decision.before.range.sha256 !== chunk.source.sha256;
      })) {
    return failure("SOURCE_INVALID", "The correction does not match the original TEST, containing TDD, and retained input.", location);
  }
  if (current.snapshot.chunks.some(({ id, file }) => file === target || oldChunks.has(id)) ||
      current.snapshot.artifacts.some(({ owner: id, target: path }) => oldChunks.has(id) || paths.has(normalizeTargetFile(path)))) {
    return failure("STALE_INPUT", "The original TDD or one of its correction bindings is still active.", location);
  }
  if (!selectionOnly && material === undefined) {
    return failure("SOURCE_MISSING", "The original correction source needs the selected Markdown files.", location);
  }
  const captured = new Map((material?.chunks ?? []).map(({ content, ...row }) => [row.id, { row, content }]));
  const files = new Set(rows.map(({ file }) => file));
  const loadedFiles = new Set(material?.documents.map(({ file }) => file));
  const chunks: Specs.Chunk[] = [];
  for (const row of rows) {
    const value = captured.get(row.id);
    if (loadedFiles.has(row.file) && (value === undefined || canonical(value.row) !== canonical(row))) {
      return failure("SOURCE_INVALID", "Selected correction source differs from its old graph.", { file: row.file, chunk: row.id });
    }
    chunks.push({ ...row, content: value?.content ?? "" });
  }
  const indexed = buildIndex("before", {
    ...relations, project: current.snapshot.project, version: current.snapshot.version,
    profile: current.snapshot.profile, graphSchema: "ait-specgraph/2", revision: before.revision,
    chunks, documents: material?.documents ?? [], retiring: [],
  });
  if (!indexed.ok) return indexed;
  const oldBodies = { files: new Map(indexed.data.snapshot.documents.map(({ file, sha256 }) => [file, sha256])),
    ranges: new Map(), sections: new Map() };
  const old: SnapshotIndex = { ...indexed.data, correction: { binding, batch, files }, indexed: oldBodies };
  if (material === undefined) return success(old);
  const original = loadDocument(old, target);
  if (!original.ok) return original;
  const document = original.data.document;
  const ranges = new Map(document.chunks.map((range) => [range.id, range]));
  if (ranges.size !== decisions.length || decisions.some((decision) => {
    const range = ranges.get(decision.id);
    return decision.action !== "delete" || range === undefined || decision.before.documentSha256 !== document.sha256 ||
      !sameRanges([decision.before.range], [range]);
  })) {
    return failure("SOURCE_INVALID", "The correction decisions do not identify the complete original TDD bytes.", location);
  }
  const identity = sha256(canonical({ batch: batch.id, graph, documents: material.documents.map(({ file, content }) =>
    ({ file, sha256: sha256(content) })).sort((left, right) => compareText(left.file, right.file)) }));
  return success({ ...old, indexed: { ...oldBodies, material: identity } });
}

function validateRetiringTarget(input: {
  before: SnapshotIndex;
  current: SnapshotIndex;
  target: Protocol.SpecFile;
  owner?: Protocol.ChunkId | undefined;
  selectionOnly?: boolean;
}): Protocol.Result<{ binding: Specs.ArtifactBinding; retirementSource?: Specs.SelectedRetirementSource }> {
  const direct = isDirectGraph(input.before.snapshot);
  const beforeOwner = direct || input.owner !== undefined
    ? generationOwner(input.before, input.target, input.owner) : rootOfFile(input.before, input.target);
  if (!beforeOwner.ok) return beforeOwner;
  const ownsTarget = (binding: Specs.ArtifactBinding): boolean => direct
    ? binding.owner === beforeOwner.data.id : binding.tdd === input.target;
  const matched = approvedRetiringSource(input.current.snapshot, input.target, beforeOwner.data.id, ownsTarget,
    input.current.indexed === undefined ? "SOURCE_INVALID" : "TARGET_NOT_UNIQUE");
  if (!matched.ok) return matched;
  const { slice, binding, retirementSource } = matched.data;
  const result = { binding, ...(retirementSource === undefined ? {} : { retirementSource }) };
  if (retirementSource !== undefined && !input.selectionOnly) {
    const exactSource = originSource(input.current.snapshot, retirementSource.originId);
    if (!exactSource.ok) return exactSource;
  }
  const beforeBindings = input.before.snapshot.artifacts.filter(ownsTarget);
  if (binding.owner !== beforeOwner.data.id
    || slice.artifacts.filter(ownsTarget).length !== 1
    || beforeBindings.length !== 1 || canonical(beforeBindings[0]) !== canonical(binding)) {
    return failure("SOURCE_INVALID", `Retiring source for ${input.target} has no matching artifact binding.`, {
      file: input.target,
      chunk: beforeOwner.data.id,
      field: "current.retiring.artifacts",
    });
  }
  const version = input.before.snapshot.version;
  if (slice.documents.some((document) => !sameVersion(document.version, version))
    || slice.chunks.some((chunk) => !sameVersion(chunk.source.version, version))) {
    return failure("SOURCE_INVALID", `Retiring source for ${input.target} has a different historical VersionRef.`, {
      file: input.target,
      chunk: beforeOwner.data.id,
      field: "current.retiring",
    });
  }
  if (input.selectionOnly) return success(result);
  const sourceProfile = resolveRetiringSourceProfile({ snapshot: input.current.snapshot, slice });
  if (!sourceProfile.ok) return sourceProfile;
  if (sourceProfile.data !== input.before.snapshot.profile) {
    return failure("SOURCE_INVALID", `Retiring source for ${input.target} has a different historical profile.`, {
      file: input.target,
      chunk: beforeOwner.data.id,
      field: "input.before.profile",
    });
  }
  if (input.before.indexed !== undefined) {
    const source = input.before.indexed;
    const verified = slice.documents.every(document => source.files.get(document.file) === document.sha256) &&
      slice.chunks.every(chunk => {
        const candidate = input.before.chunks.get(chunk.id);
        return candidate?.role === chunk.role && candidate.containingChunk === chunk.containingChunk && sameSource(candidate.source, chunk.source);
      }) && slice.edges.every(edge => input.before.outgoing.get(edge.src)?.some(candidate => edgeIdentity(candidate) === edgeIdentity(edge))) &&
      slice.interfaceExports.every(record => input.before.snapshot.interfaceExports.some(candidate => canonical(candidate) === canonical(record))) &&
      slice.dependencyUses.every(record => input.before.snapshot.dependencyUses.some(candidate => canonical(candidate) === canonical(record))) &&
      slice.testCoverage.every(record => canonical(input.before.coverage.get(record.test) ?? null) === canonical(record));
    return verified ? success(result) : failure("SOURCE_INVALID", "Selected before view does not match the approved retirement source.",
      { file: input.target, chunk: beforeOwner.data.id });
  }
  const historical: Omit<Specs.Snapshot, "revision"> = {
    profile: sourceProfile.data,
    ...(direct ? { graphSchema: "ait-specgraph/2" as const } : {}),
    project: input.current.snapshot.project,
    version,
    chunks: slice.chunks,
    edges: slice.edges,
    documents: slice.documents,
    artifacts: slice.artifacts,
    testCoverage: slice.testCoverage,
    interfaceExports: slice.interfaceExports,
    dependencyUses: slice.dependencyUses,
    retiring: [],
  };
  const revision = hashSnapshot(historical);
  if (!revision.ok) return revision;
  const historicalIndex = buildIndex("before", { ...historical, revision: revision.data });
  if (!historicalIndex.ok) return historicalIndex;
  if (historicalIndex.data.chunks.get(binding.owner)?.file !== input.target) {
    return failure("SOURCE_INVALID", `Retiring source for ${input.target} has a different artifact owner.`, {
      file: input.target,
      chunk: binding.owner,
      field: "current.retiring.artifacts",
    });
  }
  for (const document of slice.documents) {
    const loaded = loadDocument(historicalIndex.data, document.file);
    if (!loaded.ok) return loaded;
  }
  if (revision.data === input.before.snapshot.revision) return success(result);

  // A selected historical slice has its own hash. The original full-graph
  // sourceRevision only identifies an explicitly supplied, complete old view.
  const fullBefore = sameVersion(version, input.current.snapshot.version)
    && input.before.snapshot.revision === slice.sourceRevision;
  const files = new Set(slice.documents.map((document) => document.file));
  const ids = new Set(slice.chunks.map((chunk) => chunk.id));
  const chunks = input.before.snapshot.chunks.filter((chunk) => files.has(chunk.file));
  const edges = input.before.snapshot.edges.filter((edge) => ids.has(edge.src) && ids.has(edge.dst));
  const facts: { captured: readonly unknown[]; expected: readonly unknown[] }[] = [
    { captured: chunks, expected: slice.chunks },
    { captured: input.before.snapshot.documents, expected: slice.documents },
    { captured: edges, expected: slice.edges },
    { captured: input.before.snapshot.artifacts, expected: slice.artifacts },
    { captured: input.before.snapshot.testCoverage, expected: slice.testCoverage },
    { captured: input.before.snapshot.interfaceExports, expected: slice.interfaceExports },
    { captured: input.before.snapshot.dependencyUses, expected: slice.dependencyUses },
  ];
  if (!fullBefore || chunks.length !== slice.chunks.length || edges.length !== slice.edges.length
    || facts.some(({ captured, expected }) => {
      const identities = new Set(captured.map(canonical));
      return expected.some((fact) => !identities.has(canonical(fact)));
    })) {
    return failure("SOURCE_INVALID", `Retiring source for ${input.target} does not preserve its complete immutable before state.`, {
      file: input.target,
      chunk: beforeOwner.data.id,
      field: "current.retiring",
    });
  }
  return success(result);
}

function sameProject(left: Specs.Snapshot, right: Specs.Snapshot): boolean {
  return left.project.cwd === right.project.cwd
    && left.project.docsRoot === right.project.docsRoot
    && left.project.metaRoot === right.project.metaRoot;
}

function parseSourceViews(current: unknown, before: unknown): Protocol.Result<SourceViews> {
  const currentSnapshot = parseSnapshot(current, "input.current");
  if (!currentSnapshot.ok) return currentSnapshot;
  const ownership = validateContinuationOwners(currentSnapshot.data);
  if (!ownership.ok) return ownership;
  const beforeSnapshot = before === undefined
    ? success<Specs.Snapshot | null>(null)
    : parseSnapshot(before, "input.before");
  if (!beforeSnapshot.ok) return beforeSnapshot;
  if (beforeSnapshot.data !== null && !sameProject(beforeSnapshot.data, currentSnapshot.data)) {
    return failure("STALE_INPUT", "before and current snapshots belong to different projects.", {
      field: "input.before.project",
    });
  }
  return success({ current: currentSnapshot.data, before: beforeSnapshot.data });
}

function addMigrationTestSources(input: {
  index: SnapshotIndex;
  seeds: Map<Protocol.ChunkId, Set<SourceRole>>;
  fullDocuments: Set<Protocol.SpecFile>;
  state: SelectionState;
}): Protocol.Result<null> {
  const { index, seeds, fullDocuments, state } = input;
  const explicitIds = new Set(seeds.keys());
  const explicitTdds = new Set<Protocol.SpecFile>();
  for (const id of explicitIds) {
    const chunk = index.chunks.get(id)!;
    if (chunk.layer === "tdd") explicitTdds.add(chunk.file);
  }
  for (const coverage of index.coverage.values()) {
    // Legacy test TDDs use a separate file, and their coverage identifies the tested design.
    if (!explicitIds.has(coverage.test) && !coverage.testTdds.some((file) => explicitTdds.has(file))) continue;
    const test = index.chunks.get(coverage.test);
    if (test?.role !== "test" || test.layer !== (coverage.kind === "module" ? "fsd" : "tdd")) {
      return failure("SOURCE_INVALID", `Historical coverage ${coverage.test} has no real TEST owner.`, {
        chunk: coverage.test, field: `${index.view}.testCoverage`,
      });
    }
    const root = rootOfFile(index, test.file);
    if (!root.ok) return root;
    state.evidence.add(canonical({ view: index.view, testCoverage: coverage }));
    addSeed(seeds, test.id, "test");
    addSeed(seeds, root.data.id, "test");
    for (const id of [...coverage.subjects, ...coverage.childTests, ...coverage.unitTargets]) {
      if (!index.chunks.has(id)) {
        return failure("SOURCE_MISSING", `Historical TEST ${test.id} has missing coverage source ${id}.`, {
          chunk: id, field: `${index.view}.testCoverage`,
        });
      }
      addSeed(seeds, id, "test");
    }
    const testedTdds = new Set<Protocol.SpecFile>(coverage.kind === "unit" ? [test.file] : []);
    for (const id of [...coverage.subjects, ...coverage.unitTargets]) {
      const subject = index.chunks.get(id)!;
      if (subject.layer === "tdd") testedTdds.add(subject.file);
    }
    for (const file of testedTdds) {
      const design = addFileSeeds(index, file, seeds, "test");
      if (!design.ok) return design;
      fullDocuments.add(file);
    }
  }
  return success(null);
}

function collectIncludeChunks(input: {
  index: SnapshotIndex;
  migration: SnapshotIndex | null;
  includeChunks: readonly Protocol.ChunkId[];
  collector: SourceCollector;
  state: SelectionState;
  prdProjection: PrdProjection;
  discussion?: boolean;
}): Protocol.Result<null> {
  if (input.includeChunks.length === 0) return success(null);
  const activeSeeds = new Map<Protocol.ChunkId, Set<SourceRole>>();
  const migrationSeeds = new Map<Protocol.ChunkId, Set<SourceRole>>();
  const lowerMigrationDiscussion = input.migration !== null && input.migration === input.state.migrationDiscussion &&
    input.prdProjection === "changes";
  for (const id of input.includeChunks) {
    const selected = input.index.chunks.get(id);
    const active = selected !== undefined;
    const historical = input.migration?.chunks.get(id);
    if ((selected?.layer === "prd" && input.prdProjection === "changes") ||
        (lowerMigrationDiscussion && historical?.layer === "prd")) {
      return failure("USAGE_ERROR", "Lower-layer inputs receive PRD text through confirmed changes.", { chunk: id, field: "input.includeChunks" });
    }
    if (active) addSeed(activeSeeds, id, "ancestor");
    // One stable ID can identify both the new design and its immutable
    // migration source. Resolve each graph independently, preserving both hashes.
    if (historical !== undefined) addSeed(migrationSeeds, id, "ancestor");
    if (!active && historical === undefined) {
      return failure("SOURCE_MISSING", `Included chunk ${id} is missing from current and migration snapshots.`, {
        chunk: id,
        field: "input.includeChunks",
      });
    }
  }
  if (activeSeeds.size !== 0) {
    const active = collectClosure({
      index: input.index,
      collector: input.collector,
      state: input.state,
      seeds: activeSeeds,
      fullDocuments: new Set(),
      prdProjection: input.prdProjection,
      restrictUses: isDirectGraph(input.index.snapshot),
    });
    if (!active.ok) return active;
    if (input.discussion) {
      const tested = collectDiscussionModuleContracts(input.index, active.data, input.collector, input.state);
      if (!tested.ok) return tested;
    }
  }
  if (input.migration !== null && migrationSeeds.size !== 0) {
    const fullDocuments = new Set<Protocol.SpecFile>();
    if (lowerMigrationDiscussion) {
      const tests = addMigrationTestSources({ index: input.migration, seeds: migrationSeeds, fullDocuments, state: input.state });
      if (!tests.ok) return tests;
    }
    const migration = collectClosure({
      index: input.migration,
      collector: input.collector,
      state: input.state,
      seeds: migrationSeeds,
      fullDocuments,
      prdProjection: input.prdProjection === "changes" && !lowerMigrationDiscussion ? "content" : input.prdProjection,
    });
    if (!migration.ok) return migration;
  }
  return success(null);
}

function uniquePrdFile(index: SnapshotIndex): Protocol.Result<Protocol.SpecFile | null> {
  const nodes = index.navigation?.nodes ?? index.chunks;
  const files = new Set([...nodes.values()]
    .filter((chunk) => chunk.layer === "prd")
    .map((chunk) => chunk.file));
  if (files.size > 1) {
    return failure("SPEC_INVALID", "Current snapshot contains more than one PRD SpecFile.", {
      field: `${index.view}.chunks`,
    });
  }
  return success(files.size === 0 ? null : [...files][0]!);
}

function parsePrdChunkIdentity(value: unknown): PrdChunkIdentity | null {
  const row = ownRecord(value, ["id", "file", "layer", "title", "summary", "startLine", "containingChunk", "role", "source"],
    ["content"], "PRD change source");
  if (!row.ok) return null;
  const { id, file, layer, containingChunk, role, source } = row.data;
  const node = SpecsNodeFactSchema.safeParse({ id, file, layer, containingChunk, role });
  const identity = parseSource(source, "PRD change source");
  return node.success && identity.ok
    ? { id: node.data.id, file: node.data.file, layer: node.data.layer, source: identity.data }
    : null;
}

function parsePrdChunkBody(value: unknown): Specs.Chunk | null {
  const parsed = SpecsChunkSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

function parsePrdChanges(value: unknown, version: Protocol.VersionRef): Protocol.Result<PrdChange[]> {
  return parsePrdChangeInputs(value, version, parsePrdChunkBody, source =>
    !hasUnpairedSurrogate(source.content) && source.source.sha256 === sha256(source.content));
}

function parsePrdChangeInputs<Chunk extends PrdChunkIdentity>(value: unknown, version: Protocol.VersionRef,
  parseChunk: (value: unknown) => Chunk | null, bytesMatch?: (source: Chunk) => boolean): Protocol.Result<PrdChange<Chunk>[]> {
  if (value === undefined) return success([]);
  const array = denseArray(value, "input.prdChanges");
  if (!array.ok) return array;
  const changes: PrdChange<Chunk>[] = [];
  const seen = new Set<string>();
  for (const [position, entry] of array.data.entries()) {
    const field = `input.prdChanges[${position}]`;
    const record = ownRecord(entry, ["chunk", "before", "after", "confirmationId", "batchId"], [], field);
    if (!record.ok) return record;
    const { chunk, confirmationId, batchId } = record.data;
    if (typeof chunk !== "string" || chunk.length === 0 || typeof confirmationId !== "string" || confirmationId.trim().length === 0 ||
        typeof batchId !== "string" || batchId.trim().length === 0) {
      return failure("USAGE_ERROR", "PRD changes require a chunk, confirmation, and accepted batch.", { field });
    }
    const after = parseChunk(record.data.after);
    const before = record.data.before === null ? null : parseChunk(record.data.before);
    if (after === null || (record.data.before !== null && before === null)) {
      return failure("SOURCE_INVALID", `PRD change ${chunk} lacks a complete source chunk.`, { field, chunk });
    }
    const validSource = (source: Chunk): boolean => source.layer === "prd" && source.id === chunk &&
      isCanonicalSpecFile(source.file) && specLayer(source.file) === "prd" && source.source.file === source.file &&
      source.source.chunk === chunk && sameVersion(source.source.version, version) && SHA256_RE.test(source.source.sha256) &&
      (bytesMatch === undefined || bytesMatch(source));
    if (!validSource(after) || (before !== null && (!validSource(before) || before.source.sha256 === after.source.sha256))) {
      return failure("SOURCE_INVALID", `PRD change ${chunk} does not match its version, identity, or original bytes.`, { field, chunk });
    }
    const key = canonical([confirmationId, batchId, chunk]);
    if (seen.has(key)) return failure("USAGE_ERROR", `PRD change ${chunk} repeats the same confirmation and batch.`, { field, chunk });
    seen.add(key);
    changes.push({ chunk, confirmationId, batchId, before, after });
  }
  return success(changes);
}

type SelectedPrdChange<Chunk extends PrdChunkIdentity = Specs.Chunk> = PrdChange<Chunk> & {
  // Keep the confirmed input and its migration source together for re-verification, including omitted carries.
  migrationBefore?: MigrationPrdSource | Specs.Chunk;
};

function hasPrdChunkContent(chunk: MigrationPrdSource | Specs.Chunk): chunk is Specs.Chunk {
  return "content" in chunk && typeof chunk.content === "string";
}

function missingMigrationPrdSection(original: MigrationPrdSource): Protocol.Result<never> {
  return failure("SOURCE_MISSING", `Migration PRD change ${original.id} has no selected original section.`,
    { file: original.file, chunk: original.id, field: "input.current.migrationPrdSections" });
}

function selectPrdChanges<Chunk extends PrdChunkIdentity>(
  changes: readonly PrdChange<Chunk>[],
  snapshot: Specs.Snapshot,
  migrationPrd?: MigrationPrdMaterial,
  validateContent = true,
): Protocol.Result<readonly SelectedPrdChange<Chunk>[]> {
  const migration = snapshot.migration;
  if (!isDirectGraph(snapshot) || snapshot.version.kind !== "version" || migration?.targetGraphSchema !== "ait-specgraph/2"
    || !changes.some(({ before }) => before === null)) return success(changes);

  const bySource = new Map(migration.dispositions.chunks.map((disposition) => [disposition.source_id, disposition] as const));
  const selected: SelectedPrdChange<Chunk>[] = [];
  let migrationIndex: SnapshotIndex | null | undefined;
  for (const change of changes) {
    const disposition = bySource.get(change.chunk);
    // A later confirmation has its own immediate before body.
    if (change.before !== null || disposition === undefined
      || (disposition.action !== "retain" && disposition.action !== "replace")
      || !disposition.target_ids.includes(change.chunk)) {
      selected.push(change);
      continue;
    }
    const referenced = migrationPrd?.get(change.chunk);
    if (referenced === undefined && migrationIndex === undefined) {
      const indexed = migrationSourceIndex(snapshot, true);
      if (!indexed.ok) return indexed;
      migrationIndex = indexed.data;
    }
    const original = referenced ?? migrationIndex?.chunks.get(change.chunk);
    if (original === undefined) {
      return failure("SOURCE_MISSING", `Migration PRD change ${change.chunk} has no original chunk.`, {
        chunk: change.chunk, field: "input.current.migration.sourceChunks",
      });
    }
    if (original.layer !== "prd" || !isCanonicalSpecFile(original.file) || specLayer(original.file) !== "prd") {
      return failure("SOURCE_INVALID", `Migration source ${original.id} is not a PRD chunk.`, { file: original.file, chunk: original.id });
    }
    if (original.source.sha256 !== disposition.before_hash) {
      return failure("STALE_INPUT", `Migration source ${original.id} does not match its accepted before_hash.`, {
        file: original.file, chunk: original.id, field: "input.current.migration.dispositions.chunks.before_hash",
      });
    }
    if (validateContent && original.source.sha256 !== change.after.source.sha256 && !hasPrdChunkContent(original)) {
      return missingMigrationPrdSection(original);
    }
    if (validateContent && referenced === undefined && migrationIndex != null) {
      const document = loadDocument(migrationIndex, original.file);
      if (!document.ok) return document;
    }
    selected.push({ ...change, migrationBefore: original });
  }
  return success(selected);
}

function collectPrdReadSelection(changes: readonly SelectedPrdChange<PrdChunkIdentity>[],
  current: SnapshotIndex, collector: SourceCollector): Protocol.Result<null> {
  for (const { chunk, after, migrationBefore } of changes) {
    if (migrationBefore?.source.sha256 === after.source.sha256) continue;
    const indexed = current.chunks.get(chunk);
    if (indexed === undefined) continue;
    if (indexed.layer !== "prd") {
      return failure("SOURCE_INVALID", "Confirmed PRD change does not belong to a PRD node in the current graph.",
        { file: indexed.file, chunk });
    }
    // Earlier confirmations retain their own hashes. Only the current matching
    // range can be read from the index; the owning confirmation supplies history.
    if (current.indexed?.ranges.get(chunk)?.sha256 !== after.source.sha256 || !sameSource(indexed.source, after.source)) continue;
    const read = collector.selectChunk(current, chunk);
    if (!read.ok) return read;
  }
  return success(null);
}

function collectPrdChanges(changes: readonly SelectedPrdChange[], collector: SourceCollector, state: SelectionState,
  current: SnapshotIndex): Protocol.Result<null> {
  for (const change of changes) {
    const { chunk, after, confirmationId, batchId, migrationBefore } = change;
    if (migrationBefore?.source.sha256 === after.source.sha256) continue;
    const before = change.before ?? migrationBefore ?? null;
    if (before !== null && !hasPrdChunkContent(before)) return missingMigrationPrdSection(before);
    const indexed = current.indexed?.ranges.get(chunk);
    const indexedChunk = current.chunks.get(chunk);
    if (indexed?.sha256 === after.source.sha256 && indexedChunk?.file === after.file) {
      const source = fullChunk(current, chunk);
      if (!source.ok) return source;
    }
    state.evidence.add(canonical({ prdChange: { chunk, confirmationId, batchId, before: before?.source ?? null, after: after.source } }));
    if (before !== null) collector.addPrdChange("before", before);
    collector.addPrdChange("current", after);
  }
  return success(null);
}

interface BundleFingerprintInput {
  profile: Profile;
  target: Protocol.SpecFile;
  owner?: Protocol.ChunkId;
  scope: Scope | null;
  artifactAction: "write" | "delete";
  includeChunks: readonly string[];
  currentRevision: Protocol.Sha256;
  beforeRevision: Protocol.Sha256 | null;
  items: readonly Item[];
  edges: readonly Bundle["edges"][number][];
  evidence: readonly string[];
  pendingOrigins?: Specs.ContinuationOrigin[];
  retirementSource?: Specs.SelectedRetirementSource;
}

function fingerprintBundle(input: BundleFingerprintInput): Protocol.Sha256 {
  return sha256(canonical(input));
}

type GenerationSelectionInput = Pick<ResolveInput, "current" | "before" | "target" | "owner" | "prdChanges"> & {
  artifactAction: "write" | "delete";
  bundle: Bundle;
};

type SelectedGenerationVerification = Omit<GenerationSelectionInput, "current" | "before"> & SelectedSourceInput;

// The captured facts travel with the trusted selection inside the current operation.
const generationSelection = Symbol("generationSelection");
interface GenerationSelection {
  current: string;
  before: string | null;
  target: Protocol.SpecFile;
  owner: Protocol.ChunkId | null;
  prdChanges: string | null;
  material?: string;
  action: "write" | "delete";
  fingerprint: Protocol.Sha256;
  metadata: string;
  texts: readonly string[];
}

type SelectedGenerationBundle = Bundle & { [generationSelection]?: GenerationSelection };

function generationSnapshotIdentity(snapshot: Specs.Snapshot): string {
  return canonical({
    project: snapshot.project, version: snapshot.version, revision: snapshot.revision, profile: snapshot.profile,
    ...(snapshot.graphSchema === undefined ? {} : { graphSchema: snapshot.graphSchema }),
    ...(snapshot.projection === undefined ? {} : { projection: snapshot.projection }),
  });
}

function generationSelectionMetadata(bundle: Bundle): string {
  return canonical({
    items: bundle.items.map(({ text: _text, ...item }) => item),
    edges: bundle.edges,
    ...(bundle.retirementSource === undefined ? {} : { retirementSource: bundle.retirementSource }),
  });
}

/** Verify the complete selection already made for this generation request. */
export function verifySelectedGenerationSources(input: GenerationSelectionInput): Protocol.Result<null>;
export function verifySelectedGenerationSources(input: SelectedGenerationVerification): Protocol.Result<null>;
export function verifySelectedGenerationSources(input: GenerationSelectionInput | SelectedGenerationVerification): Protocol.Result<null> {
  if (input === null || typeof input !== "object" || !("selected" in input)) {
    return verifyBoundGenerationSources(input as GenerationSelectionInput);
  }
  const record = ownRecord(input, ["selected", "bundle", "target", "owner", "prdChanges", "artifactAction"],
    ["beforeSelected", "correctionBefore"]);
  if (!record.ok) return record;
  if (typeof input.owner !== "string" || input.owner.length === 0 || !Array.isArray(input.prdChanges) ||
      typeof input.target !== "string" || !isCanonicalSpecFile(input.target)) {
    return failure("USAGE_ERROR", "Selected generation verification requires a target, owner, and PRD changes.", { field: "input" });
  }
  if (input.artifactAction !== "write" && input.artifactAction !== "delete") {
    return failure("USAGE_ERROR", "artifactAction must be write or delete.", { field: "input.artifactAction" });
  }
  const binding = verifyGenerationRequestBinding(input, "SOURCE_INVALID");
  if (!binding.ok) return binding;
  const current = selectedGenerationIndex("current", input.selected);
  if (!current.ok) return current;
  if (input.correctionBefore !== undefined && (input.artifactAction !== "delete" || input.beforeSelected !== undefined)) {
    return failure("USAGE_ERROR", "An old correction source requires a delete request and its own before selection.");
  }
  const before = input.correctionBefore !== undefined ? correctedTestBeforeIndex({ current: current.data,
    history: current.data.indexed?.history ?? null, before: input.correctionBefore, target: input.target, owner: input.owner, selectionOnly: false })
    : input.beforeSelected !== undefined ? selectedGenerationIndex("before", input.beforeSelected)
    : input.artifactAction === "delete" ? retiringGenerationBefore(current.data, input.target, input.owner, false) : success(null);
  if (!before.ok) return before;
  const { bundle, target, owner, prdChanges, artifactAction } = input;
  return verifyBoundGenerationSources({ bundle, target, owner, prdChanges, artifactAction, current: current.data.snapshot,
    ...(before.data === null ? {} : { before: before.data.snapshot }) }, generationMaterialIdentity(current.data, before.data),
    binding.data, current.data.indexed?.migrationPrd);
}

function generationMaterialIdentity(current: SnapshotIndex, before: SnapshotIndex | null): string | undefined {
  if (current.indexed === undefined) return undefined;
  return canonical([current.indexed.material ?? null, before?.indexed?.material ?? null]);
}

function verifyGenerationRequestBinding(input: Pick<GenerationSelectionInput, "bundle" | "target" | "owner" | "artifactAction">,
  mismatch: "SOURCE_INVALID" | "STALE_INPUT"): Protocol.Result<GenerationSelection> {
  const bundle = input.bundle as SelectedGenerationBundle | null | undefined;
  const selected = bundle?.[generationSelection];
  if (selected === undefined) {
    return failure("SOURCE_INVALID", "Generation sources have no original selection for this request.", { field: "input.bundle" });
  }
  if (input.target !== selected.target || (input.owner ?? null) !== selected.owner || input.artifactAction !== selected.action) {
    return failure(mismatch, "Selected generation sources belong to a different target, owner, or action.", { field: "input.bundle" });
  }
  return success(selected);
}

function verifyBoundGenerationSources(input: GenerationSelectionInput, material?: string,
  verifiedBinding?: GenerationSelection, migrationPrd?: MigrationPrdMaterial): Protocol.Result<null> {
  const fields = ownRecord(input, ["bundle", "current", "target", "artifactAction"], ["before", "owner", "prdChanges"]);
  if (!fields.ok) return fields;
  if (input.artifactAction !== "write" && input.artifactAction !== "delete") {
    return failure("USAGE_ERROR", "artifactAction must be write or delete.", { field: "input.artifactAction" });
  }
  if (input.artifactAction === "delete" && input.before === undefined) {
    return failure("SOURCE_MISSING", "Generation delete requires its original before selection.", { field: "input.before" });
  }
  const binding = verifiedBinding === undefined ? verifyGenerationRequestBinding(input, "STALE_INPUT") : success(verifiedBinding);
  if (!binding.ok) return binding;
  const { bundle } = input;
  const { data: selected } = binding;
  const bundleFields = ownRecord(bundle, ["items", "edges", "fingerprint"], ["retirementSource"], "input.bundle");
  if (!bundleFields.ok) return bundleFields;
  try {
    const changes = parsePrdChanges(input.prdChanges, input.current.version);
    if (!changes.ok) return changes;
    const resolved = input.artifactAction === "write" ? selectPrdChanges(changes.data, input.current, migrationPrd) : changes;
    if (!resolved.ok) return resolved;
    if ((input.prdChanges === undefined ? null : canonical(resolved.data)) !== selected.prdChanges) {
      return failure("STALE_INPUT", "Selected generation sources belong to different confirmed PRD changes.", { field: "input.prdChanges" });
    }
    const before = input.before === undefined ? null : generationSnapshotIdentity(input.before);
    if (generationSnapshotIdentity(input.current) !== selected.current || before !== selected.before) {
      return failure("STALE_INPUT", "Selected generation sources belong to a different snapshot revision.", { field: "input.bundle" });
    }
    if (material !== selected.material) {
      return failure("SOURCE_INVALID", "Generation sources do not match the selected file and section origins.", { field: "input.bundle" });
    }
    if (bundle.fingerprint === selected.fingerprint && bundle.items.length === selected.texts.length
      && generationSelectionMetadata(bundle) === selected.metadata
      && selected.texts.every((text, index) => bundle.items[index]?.text === text)) {
      return success(null);
    }
  } catch {
    // Malformed ordinary source facts fail the same integrity check.
  }
  return failure("SOURCE_INVALID", "Selected generation source content or relationships changed.", { field: "input.bundle" });
}

function bindGenerationSelection(bundle: Bundle, input: Omit<GenerationSelectionInput, "bundle" | "artifactAction">,
  action: "write" | "delete", material?: string): void {
  const selected: GenerationSelection = {
    current: generationSnapshotIdentity(input.current),
    before: input.before === undefined ? null : generationSnapshotIdentity(input.before),
    target: input.target,
    owner: input.owner ?? null,
    prdChanges: input.prdChanges === undefined ? null : canonical(input.prdChanges),
    ...(material === undefined ? {} : { material }),
    action,
    fingerprint: bundle.fingerprint,
    metadata: generationSelectionMetadata(bundle),
    texts: bundle.items.map(({ text }) => text),
  };
  Object.defineProperty(bundle, generationSelection, { value: selected });
}

interface SourceResolverOptions {
  /** Set false for recorded generation evidence issued before signature closure. */
  signatureClosure?: boolean;
  /** Set false for recorded evidence issued with signature closure before scoped projections. */
  scopedContracts?: boolean;
}

const SOURCE_RESOLVER_OPTIONS = ["signatureClosure", "scopedContracts"] as const;

function validateSourceResolverOptions(input: PlainRecord): Protocol.Result<null> {
  for (const field of SOURCE_RESOLVER_OPTIONS) {
    if (input[field] !== undefined && typeof input[field] !== "boolean") {
      return failure("USAGE_ERROR", `${field} must be boolean.`, { field: `input.${field}` });
    }
  }
  return success(null);
}

type SelectedSourceInput = SourceResolverOptions & {
  selected: SelectedGenerationView;
  beforeSelected?: SelectedGenerationView;
  correctionBefore?: CorrectedTestBefore;
};

function selectedGenerationIndex(view: SourceView, input: SelectedGenerationView): Protocol.Result<SnapshotIndex> {
  const fields = ownRecord(input, ["view", "sections"], ["migrationPrdSections"], `${view}.selected`);
  if (!fields.ok) return fields;
  const sections = denseArray(input.sections, `${view}.sections`);
  if (!sections.ok) return sections;
  const migrationPrd = denseArray(input.migrationPrdSections ?? [], `${view}.migrationPrdSections`);
  if (!migrationPrd.ok) return migrationPrd;
  let captured: SelectedGenerationView;
  try {
    captured = structuredClone(input);
  } catch {
    return failure("SOURCE_INVALID", "Selected generation sources must have ordinary transferable values.", { field: `${view}.selected` });
  }
  return indexedSourceView(view, captured.view, captured.sections, captured.migrationPrdSections);
}

interface SnapshotSourceInput extends SourceResolverOptions {
  current: Specs.Snapshot;
  before?: Specs.Snapshot;
}

function captureCorrection(input: CorrectedTestBefore | undefined): Protocol.Result<CorrectedTestBefore | undefined> {
  try {
    return success(structuredClone(input));
  } catch {
    return failure("SOURCE_INVALID", "Selected correction sources must have ordinary transferable values.", { field: "input.correctionBefore" });
  }
}

export function createSourceResolver(input: SnapshotSourceInput): Protocol.Result<SourceResolver>;
export function createSourceResolver(input: SelectedSourceInput): Protocol.Result<SourceResolver>;
export function createSourceResolver(input: SnapshotSourceInput | SelectedSourceInput): Protocol.Result<SourceResolver> {
  if (input === null || typeof input !== "object" || !Object.hasOwn(input, "selected")) {
    return sourceResolverForViews(input as SnapshotSourceInput);
  }
  const record = ownRecord(input, ["selected"], ["beforeSelected", "correctionBefore", ...SOURCE_RESOLVER_OPTIONS]);
  if (!record.ok) return record;
  const validated = validateSourceResolverOptions(record.data);
  if (!validated.ok) return validated;
  const { selected, beforeSelected, correctionBefore: suppliedCorrection, signatureClosure, scopedContracts } = input as SelectedSourceInput;
  if (beforeSelected !== undefined && suppliedCorrection !== undefined) {
    return failure("USAGE_ERROR", "Select one original source for generation.");
  }
  const current = selectedGenerationIndex("current", selected);
  if (!current.ok) return current;
  const before = beforeSelected === undefined ? success(null) : selectedGenerationIndex("before", beforeSelected);
  if (!before.ok) return before;
  if (before.data !== null && !sameProject(current.data.snapshot, before.data.snapshot)) {
    return failure("SOURCE_INVALID", "Selected before and current sources belong to different projects.", { field: "input.beforeSelected.view.project" });
  }
  const hasCorrection = suppliedCorrection !== undefined;
  const correction = captureCorrection(suppliedCorrection);
  const analysis = new ContractAnalysis();
  return success({ resolve(request: SourcesRequest) {
    const options = ownRecord(request, ["profile", "target", "owner", "prdChanges"], ["artifactAction"]);
    if (!options.ok) return options;
    if (request.profile !== "generation" || typeof request.owner !== "string" || request.owner.length === 0 ||
        typeof request.target !== "string" || !isCanonicalSpecFile(request.target) || !Array.isArray(request.prdChanges)) {
      return failure("USAGE_ERROR", "Selected source resolution requires generation and its exact owner.", { field: "input.owner" });
    }
    if (hasCorrection && request.artifactAction !== "delete") {
      return failure("USAGE_ERROR", "An old correction source requires a delete request.");
    }
    if (!correction.ok) return structuredClone(correction);
    const correctionBefore = correction.data;
    const original = correctionBefore !== undefined ? correctedTestBeforeIndex({ current: current.data,
      history: current.data.indexed?.history ?? null, before: correctionBefore, target: request.target, owner: request.owner, selectionOnly: false })
      : request.artifactAction === "delete" && before.data === null
        ? retiringGenerationBefore(current.data, request.target, request.owner, false) : before;
    if (!original.ok) return original;
    const historical = signatureClosure === false || request.artifactAction === "delete";
    const collector = new SourceCollector(undefined, "current", !historical, historical, !historical && scopedContracts !== false, undefined, analysis);
    const resolved = resolveSourcesWithIndexes({ ...request, current: current.data.snapshot },
      { current: current.data, before: original.data, migration: null }, collector);
    return resolved.ok ? resolved : structuredClone(resolved);
  } });
}

/** Reconstruct the original inputs solely to validate a recorded module TEST receipt. */
export function historicalModuleEvidenceResolver(snapshot: Specs.Snapshot): Protocol.Result<SourceResolver> {
  return sourceResolverForViews({ current: snapshot, scopedContracts: false }, "module");
}

/** Reconstruct issued scoped inputs, optionally including the original owned declarations. */
export function historicalScopedEvidenceResolver(snapshot: Specs.Snapshot, scope?: "owned"): Protocol.Result<SourceResolver> {
  return sourceResolverForViews({ current: snapshot }, scope ?? "scoped");
}

/** Reconstruct issued generation and whole-file review evidence with its original provider rules. */
export function historicalProviderEvidenceResolver(snapshot: Specs.Snapshot): Protocol.Result<SourceResolver> {
  return sourceResolverForViews({ current: snapshot }, "provider");
}

function sourceResolverForViews(input: SnapshotSourceInput,
  originalEvidence?: "module" | HistoricalContractScope): Protocol.Result<SourceResolver> {
  const record = ownRecord(input, ["current"], ["before", ...SOURCE_RESOLVER_OPTIONS]);
  if (!record.ok) return record;
  const validated = validateSourceResolverOptions(record.data);
  if (!validated.ok) return validated;
  const { signatureClosure, scopedContracts } = record.data;
  const views = parseSourceViews(record.data.current, record.data.before);
  if (!views.ok) return views;
  const current = buildIndex("current", views.data.current);
  if (!current.ok) return current;
  const originalScope = originalEvidence === "module" ? undefined : originalEvidence;
  if (originalScope !== undefined && !isDirectGraph(current.data.snapshot)) {
    return failure("SOURCE_INVALID", "Historical scoped evidence requires a direct TEST graph.", { field: "input.current.graphSchema" });
  }
  if (originalEvidence === "module") current.data.originalModuleEvidence = true;
  const migration = migrationSourceIndex(views.data.current);
  if (!migration.ok) return migration;
  const before = views.data.before === null
    ? success<SnapshotIndex | null>(null)
    : buildIndex("before", views.data.before);
  if (!before.ok) return before;
  const indexes: SourceIndexes = { current: current.data, migration: migration.data, before: before.data };
  const analysis = new ContractAnalysis();
  return success({
    resolve(request: SourcesRequest) {
      const historicalReview = originalScope === "provider" && request?.profile === "interface-review";
      const options = ownRecord(request, ["profile", "target"], historicalReview ? [] :
        ["scope", "artifactAction", "includeChunks", "discussionTargets", "owner", "prdChanges", "navigation"]);
      if (!options.ok) return options;
      if (originalScope !== undefined && !historicalReview && (options.data.profile !== "generation" ||
        (options.data.artifactAction !== undefined && options.data.artifactAction !== "write"))) {
        return failure("USAGE_ERROR", "Historical scoped evidence requires an ordinary generation request.");
      }
      const historical = signatureClosure === false || options.data.artifactAction === "delete";
      const collector = new SourceCollector(undefined, "current", !historical, historical, !historical && scopedContracts !== false, originalScope, analysis);
      // Each caller owns its result while these indexes stay reusable.
      return structuredClone(resolveSourcesWithIndexes({
        ...options.data,
        current: indexes.current.snapshot,
        ...(indexes.before === null ? {} : { before: indexes.before.snapshot }),
      } as ResolveInput & SourcesRequest, indexes, collector));
    },
  });
}

export function resolveSources(input: ResolveInput): Protocol.Result<Bundle>;
export function resolveSources(input: GenerationReadInput): Protocol.Result<GenerationReadSelection>;
export function resolveSources(input: ResolveInput | GenerationReadInput): Protocol.Result<Bundle | GenerationReadSelection> {
  return input !== null && typeof input === "object" && Object.hasOwn(input, "mode")
    ? resolveGenerationReadSelection(input as GenerationReadInput)
    : resolveSourcesWithIndexes(input as ResolveInput);
}

function sameGenerationView(left: IndexedView, right: IndexedView): boolean {
  return sameVersion(left.version, right.version) && left.mutationRevision === right.mutationRevision &&
    left.project.cwd === right.project.cwd && left.project.docsRoot === right.project.docsRoot && left.project.metaRoot === right.project.metaRoot;
}

/** Determine required entry ranges, then extend the request as verified public declarations become available. */
export function planGenerationSources(input: GenerationReadInput, selected?: SelectedGenerationView): Protocol.Result<GenerationReadSelection> {
  return resolveGenerationReadSelection(input, { material: selected, analysis: new ContractAnalysis() });
}

function combineGenerationMaterial(view: IndexedView, previous: SelectedGenerationView | undefined,
  part: SelectedGenerationView, request: GenerationReadSelection): Protocol.Result<SelectedGenerationView> {
  if (!sameGenerationView(view, part.view)) {
    return failure("STALE_INPUT", "Declaration source reads belong to different generation views.", { field: "input.view" });
  }
  const sections = part.sections.map(({ source }) => source.chunk);
  const migration = (part.migrationPrdSections ?? []).map(({ source }) => source.chunk);
  const files = part.view.documents.map(({ file }) => file);
  for (const [requested, received] of [[request.files, files], [request.chunks, sections], [request.migrationPrdChunks ?? [], migration]] as const) {
    if (canonical([...requested].sort(compareText)) !== canonical([...received].sort(compareText))) {
      return failure("SOURCE_INVALID", "The source reader returned different files or sections from the requested ranges.", { field: "input.read" });
    }
  }
  if (previous === undefined) return success(part);
  const documents = [...previous.view.documents, ...part.view.documents].sort((left, right) => compareText(left.file, right.file));
  const documentFiles = new Set(documents.map(({ file }) => file));
  const origins = [...previous.view.origins, ...part.view.origins].sort((left, right) => compareText(left.file, right.file));
  const physical = new Map(previous.view.physical.map((state) => [state.path, state]));
  for (const state of part.view.physical) physical.set(state.path, state);
  const allSections = [...previous.sections, ...part.sections].filter(({ source }) => !documentFiles.has(source.file))
    .sort((left, right) => compareText(left.source.chunk, right.source.chunk));
  const migrationPrdSections = [...(previous.migrationPrdSections ?? []), ...(part.migrationPrdSections ?? [])]
    .sort((left, right) => compareText(left.source.chunk, right.source.chunk));
  return success({
    view: { ...part.view, documents, origins, scope: { files: [...documentFiles], ids: [] },
      physical: [...physical.values()].sort((left, right) => compareText(left.path, right.path)) },
    sections: allSections,
    ...(migrationPrdSections.length === 0 ? {} : { migrationPrdSections }),
  });
}

/** Read only newly discovered ranges. The returned material can be reused by the generation resolver. */
export async function readGenerationSources(input: Omit<GenerationReadInput, "mode"> & {
  read(selection: GenerationReadSelection): Protocol.AsyncResult<SelectedGenerationView>;
}): Protocol.AsyncResult<{ selection: GenerationReadSelection; selected: SelectedGenerationView }> {
  const { read, ...request } = input;
  const generation = { ...request, mode: "generation-selection" as const };
  // Share only analysis of exact text. Every round validates the returned material.
  const analysis = new ContractAnalysis();
  let selected: SelectedGenerationView | undefined;
  for (;;) {
    const next = resolveGenerationReadSelection(generation, { material: selected, analysis });
    if (!next.ok) return next;
    const files = new Set(selected?.view.documents.map(({ file }) => file));
    const chunks = new Set(selected?.sections.map(({ source }) => source.chunk));
    const migrationPrd = new Set(selected?.migrationPrdSections?.map(({ source }) => source.chunk));
    const migrationPrdChunks = next.data.migrationPrdChunks?.filter((chunk) => !migrationPrd.has(chunk)) ?? [];
    const missing = { files: next.data.files.filter((file) => !files.has(file)),
      chunks: next.data.chunks.filter((chunk) => !chunks.has(chunk)),
      ...(migrationPrdChunks.length === 0 ? {} : { migrationPrdChunks }) };
    if (selected !== undefined && missing.files.length === 0 && missing.chunks.length === 0 && migrationPrdChunks.length === 0) {
      return success({ selection: next.data, selected });
    }
    const part = await read(missing);
    if (!part.ok) return part;
    const combined = combineGenerationMaterial(request.view, selected, part.data, missing);
    if (!combined.ok) return combined;
    selected = combined.data;
  }
}

function resolveGenerationReadSelection(input: GenerationReadInput,
  planning?: { material: SelectedGenerationView | undefined; analysis: ContractAnalysis },
): Protocol.Result<GenerationReadSelection> {
  const record = ownRecord(input, ["mode", "view", "owner", "target", "prdChanges"], ["artifactAction", "correctionBefore"]);
  if (!record.ok) return record;
  if (input.mode !== "generation-selection" || typeof input.owner !== "string" || input.owner.length === 0 ||
      typeof input.target !== "string" || !isCanonicalSpecFile(input.target) || !Array.isArray(input.prdChanges) ||
      (input.artifactAction !== undefined && input.artifactAction !== "write" && input.artifactAction !== "delete")) {
    return failure("USAGE_ERROR", "Generation selection requires a valid mode, owner, target, PRD changes, and action.", { field: "input" });
  }
  const progressive = input.artifactAction === "delete" ? undefined : planning;
  const material = progressive?.material;
  const current = material === undefined ? indexedSourceView("current", input.view, undefined) : selectedGenerationIndex("current", material);
  if (material !== undefined && !sameGenerationView(input.view, material.view)) {
    return failure("STALE_INPUT", "Selected declaration material belongs to a different generation view.", { field: "input.view" });
  }
  if (!current.ok) return current;
  const correctionBefore = input.correctionBefore;
  if (correctionBefore !== undefined && input.artifactAction !== "delete") {
    return failure("USAGE_ERROR", "An old correction source requires a delete request.");
  }
  const before = correctionBefore !== undefined ? correctedTestBeforeIndex({ current: current.data,
    history: input.view.history, before: correctionBefore, target: input.target, owner: input.owner, selectionOnly: true })
    : input.artifactAction === "delete" ? retiringGenerationBefore(current.data, input.target, input.owner, true) : success(null);
  if (!before.ok) return before;
  const prdChanges = parsePrdChangeInputs(input.prdChanges, current.data.snapshot.version, parsePrdChunkIdentity);
  if (!prdChanges.ok) return prdChanges;
  const selection = { files: new Set<Protocol.SpecFile>(), chunks: new Map<Protocol.ChunkId, Protocol.SpecFile>() };
  const collector = new SourceCollector(selection, correctionBefore === undefined ? "current" : "before",
    progressive !== undefined, input.artifactAction === "delete", undefined, undefined, planning?.analysis);
  const resolved = resolveSourcesWithIndexes({ profile: "generation", current: current.data.snapshot,
    target: input.target, owner: input.owner, prdChanges: [],
    ...(input.artifactAction === undefined ? {} : { artifactAction: input.artifactAction }) },
  { current: current.data, before: before.data, migration: null }, collector);
  if (!resolved.ok) return resolved;
  if (correctionBefore !== undefined) {
    return success({ files: sortedUnique([...selection.files, ...selection.chunks.values()]), chunks: [] });
  }
  const migrationPrd = current.data.indexed?.migrationPrd;
  const migrationPrdChunks = new Set<Protocol.ChunkId>();
  if (input.artifactAction !== "delete" && isDirectGraph(current.data.snapshot)) {
    const selectedChanges = selectPrdChanges(prdChanges.data, current.data.snapshot, migrationPrd, false);
    if (!selectedChanges.ok) return selectedChanges;
    const selected = collectPrdReadSelection(selectedChanges.data, current.data, collector);
    if (!selected.ok) return selected;
    for (const { chunk, after, migrationBefore } of selectedChanges.data) {
      if (migrationBefore !== undefined && migrationPrd?.has(chunk) && migrationBefore.source.sha256 !== after.source.sha256) {
        migrationPrdChunks.add(chunk);
      }
    }
  }
  return success({ files: sortedUnique(selection.files), chunks: sortedUnique(
    [...selection.chunks].filter(([, file]) => !selection.files.has(file)).map(([id]) => id)),
    ...(migrationPrdChunks.size === 0 ? {} : { migrationPrdChunks: sortedUnique(migrationPrdChunks) }) });
}

function resolveSourcesWithIndexes(input: ResolveInput & SourcesRequest, indexes?: SourceIndexes,
  collector = new SourceCollector(undefined, "current", input?.artifactAction !== "delete", input?.artifactAction === "delete")): Protocol.Result<Bundle> {
  const record = ownRecord(
    input,
    ["current", "profile", "target"],
    ["before", "scope", "artifactAction", "includeChunks", "owner", "prdChanges", "navigation",
      ...(indexes === undefined ? [] : ["discussionTargets"])],
  );
  if (!record.ok) return record;
  if (typeof record.data.profile !== "string" || !(PROFILES as readonly string[]).includes(record.data.profile)) {
    return failure("USAGE_ERROR", "profile is invalid.", { field: "input.profile" });
  }
  const profile = record.data.profile as Profile;
  const owner = record.data.owner;
  if (owner !== undefined && (profile !== "generation" || typeof owner !== "string" || owner.length === 0)) {
    return failure("USAGE_ERROR", "owner must be an exact chunk id and is valid only for generation.", { field: "input.owner" });
  }
  if (typeof record.data.target !== "string" || !isCanonicalSpecFile(record.data.target)) {
    return failure("USAGE_ERROR", "target must be a canonical PRD/FSD/TDD SpecFile.", {
      field: "input.target",
    });
  }
  const target = record.data.target;
  const artifactAction = record.data.artifactAction === undefined ? "write" : record.data.artifactAction;
  if (artifactAction !== "write" && artifactAction !== "delete") {
    return failure("USAGE_ERROR", "artifactAction must be write or delete.", {
      field: "input.artifactAction",
    });
  }
  if (record.data.artifactAction !== undefined && profile !== "generation") {
    return failure("USAGE_ERROR", "artifactAction is only valid for generation.", {
      field: "input.artifactAction",
    });
  }
  const includes = record.data.includeChunks === undefined
    ? success<string[]>([])
    : stringArray(record.data.includeChunks, "input.includeChunks");
  if (!includes.ok) return includes;
  if (new Set(includes.data).size !== includes.data.length) {
    return failure("USAGE_ERROR", "includeChunks cannot contain duplicates.", {
      field: "input.includeChunks",
    });
  }

  const views = indexes === undefined
    ? parseSourceViews(record.data.current, record.data.before)
    : success<SourceViews>({ current: indexes.current.snapshot, before: indexes.before?.snapshot ?? null });
  if (!views.ok) return views;
  const currentSnapshot = views.data.current;
  const beforeSnapshot = views.data.before;
  const changes = parsePrdChanges(record.data.prdChanges, currentSnapshot.version);
  if (!changes.ok) return changes;
  const direct = isDirectGraph(currentSnapshot);
  if (beforeSnapshot !== null && artifactAction !== "delete"
    && !sameVersion(beforeSnapshot.version, currentSnapshot.version)) {
    return failure("STALE_INPUT", "before and current snapshots belong to different VersionRefs.", {
      field: "input.before.version",
    });
  }
  const navigation = direct && profile === "design-discussion" && record.data.navigation !== undefined
    ? ownRecord(record.data.navigation, ["current"], ["before"], "input.navigation")
    : success<PlainRecord>({});
  if (!navigation.ok) return navigation;
  if (Object.hasOwn(navigation.data, "current") && navigation.data.current === undefined) {
    return failure("USAGE_ERROR", "Current navigation is required when passing discussion navigation.", { field: "input.navigation.current" });
  }
  if (beforeSnapshot === null && navigation.data.before !== undefined) {
    return failure("USAGE_ERROR", "Before navigation requires a before snapshot.", { field: "input.navigation.before" });
  }
  const currentIndex = indexes === undefined ? buildIndex("current", currentSnapshot) : success(indexes.current);
  if (!currentIndex.ok) return currentIndex;
  const current = withDiscussionNavigation(currentIndex.data, navigation.data.current);
  if (!current.ok) return current;
  const migration = indexes === undefined ? migrationSourceIndex(currentSnapshot) : success(indexes.migration);
  if (!migration.ok) return migration;
  const beforeIndex = indexes === undefined
    ? beforeSnapshot === null ? success<SnapshotIndex | null>(null) : buildIndex("before", beforeSnapshot)
    : success(indexes.before);
  if (!beforeIndex.ok) return beforeIndex;
  const before = beforeIndex.data === null ? success<SnapshotIndex | null>(null)
    : withDiscussionNavigation(beforeIndex.data, navigation.data.before);
  if (!before.ok) return before;

  let scope: Scope | null = null;
  let origin: OriginSource | null = null;
  if (record.data.scope !== undefined) {
    const rawScope = ownRecord(record.data.scope, ["kind", "file"], ["parent", "childRoot", "originId"], "input.scope");
    if (!rawScope.ok) return rawScope;
    if (rawScope.data.originId !== undefined) {
      if (profile !== "design-discussion" || typeof rawScope.data.originId !== "string") {
        return failure("USAGE_ERROR", "scope.originId is only valid for explicit design-discussion source selection.", { field: "input.scope.originId" });
      }
      const selected = originSource(currentSnapshot, rawScope.data.originId); if (!selected.ok) return selected;
      origin = selected.data;
      if (specLayer(target) !== origin.origin.layer || rawScope.data.kind === "prd") {
        return failure("USAGE_ERROR", "Origin scope must select the original specification layer.", { file: target, field: "input.scope" });
      }
    }
    const targetFiles = current.data.navigation?.nodesByFile ?? current.data.chunksByFile;
    const targetExists = targetFiles.has(target) || current.data.documents.has(target);
    const parent = rawScope.data.parent;
    const scopeIndex = origin !== null && typeof parent === "string" && !current.data.chunks.has(parent)
      ? origin.index : current.data;
    const checked = validateScope(record.data.scope, target, scopeIndex, origin === null && targetExists);
    if (!checked.ok) return checked;
    scope = checked.data;
  }
  const state: SelectionState = { evidence: new Set(),
    migrationDiscussion: profile === "prd-discussion" || profile === "design-discussion" ? migration.data : null,
    legacyRetirement: null };
  const currentTarget = indexedFileChunks(current.data, target);
  if (!currentTarget.ok) return currentTarget;
  const currentTargetNodes = current.data.navigation?.nodesByFile.get(target) ?? currentTarget.data;
  const lowerDiscussion = profile === "design-discussion" && (specLayer(target) === "tdd" || scope?.kind === "decompose" ||
    currentTargetNodes.some((node) => node.role === "root" &&
      (current.data.incoming.get(node.id) ?? []).some((edge) => edge.rel === "decomposes")));
  const usesPrdChanges = direct && origin === null && artifactAction === "write" && (profile === "generation" || lowerDiscussion);
  if (usesPrdChanges && currentSnapshot.version.kind === "version" && record.data.prdChanges === undefined) {
    return failure("SOURCE_MISSING", "The active version's confirmed PRD changes are required.", { field: "input.prdChanges" });
  }
  const prdProjection: PrdProjection = usesPrdChanges && (profile === "design-discussion" || currentSnapshot.version.kind === "version")
    ? "changes" : profile === "generation" ? "content" : "document";
  const beforeTarget = before.data === null ? success<Specs.Chunk[]>([]) : indexedFileChunks(before.data, target);
  if (!beforeTarget.ok) return beforeTarget;
  let discussionTargets: Set<Protocol.ChunkId> | undefined;
  const scopedReview = profile === "interface-review" && direct && record.data.discussionTargets !== undefined;
  if (record.data.discussionTargets !== undefined) {
    if (!scopedReview && (profile !== "design-discussion" || origin !== null || currentSnapshot.migration !== undefined)) {
      return failure("USAGE_ERROR", "Selected discussion targets require an ordinary design discussion.", { field: "input.discussionTargets" });
    }
    const ids = stringArray(record.data.discussionTargets, "input.discussionTargets");
    if (!ids.ok) return ids;
    if (new Set(ids.data).size !== ids.data.length) {
      return failure("USAGE_ERROR", "discussionTargets cannot contain duplicates.", { field: "input.discussionTargets" });
    }
    if (scopedReview && (specLayer(target) !== "fsd" || ids.data.length === 0)) {
      return failure("USAGE_ERROR", "A scoped interface review requires at least one FSD chunk.", {
        file: target, field: "input.discussionTargets",
      });
    }
    const existing = new Set(currentTarget.data.filter(({ layer }) => !scopedReview || layer === "fsd").map(({ id }) => id));
    for (const id of ids.data) {
      if (!existing.has(id)) return failure("SOURCE_MISSING", `Discussion target ${id} is not present in ${target}.`, { file: target, chunk: id });
    }
    discussionTargets = new Set(ids.data);
    state.evidence.add(canonical({ target, discussionTargets: sortedUnique(discussionTargets) }));
  }
  const pendingOrigins = currentSnapshot.continuation?.origins.filter((item) =>
    !currentSnapshot.continuation!.resolutions.some((resolution) => resolution.originId === item.id)) ?? [];
  const pendingTarget = pendingOrigins.filter((item) => item.file === target);
  if (origin === null && pendingTarget.length > 0) return failure("SOURCE_MISSING", `Target ${target} has pending original sources; select one explicit originId: ${pendingTarget.map((item) => item.id).join(", ")}.`, {
    file: target, field: "input.scope.originId",
  });
  let originalMaterial: { items: Item[]; edges: Bundle["edges"] } | null = null;
  let retirementSource: Specs.SelectedRetirementSource | undefined;

  if (origin !== null) {
    const collected = collectOriginSource({ source: origin, profile, state }); if (!collected.ok) return collected;
    originalMaterial = collected.data;
    if (currentTarget.data.length !== 0) return failure("SOURCE_INVALID", `Origin ${origin.origin.id} conflicts with a current target file ${target}.`, { file: target });
    const prd = uniquePrdFile(current.data); if (!prd.ok) return prd;
    if (prd.data === null) return failure("SOURCE_MISSING", "Origin discussion requires the full real current PRD.", { field: "input.current" });
    const prdChunks = current.data.chunksByFile.get(prd.data) ?? [];
    const added = collector.addDocument(current.data, prd.data, prdChunks.map((chunk) => chunk.id), ["requirement"]); if (!added.ok) return added;
    const parent = scope !== null && "parent" in scope ? scope.parent : undefined;
    if (typeof parent === "string") {
      const parentIndex = current.data.chunks.has(parent) ? current.data : origin.index;
      const parentChunk = parentIndex.chunks.get(parent);
      if (parentChunk === undefined) return failure("SOURCE_MISSING", `Origin discussion parent ${parent} is missing.`, { chunk: parent });
      if (parentIndex === origin.index) {
        const upstream = walkUpstream(origin.index, new Map([[origin.origin.root, new Set<SourceRole>(["target"])]])); if (!upstream.ok) return upstream;
        if (!upstream.data.selected.has(parent)) return failure("SOURCE_INVALID", `Origin discussion parent ${parent} is not an actual original ancestor.`, { chunk: parent, field: "input.scope.parent" });
      } else {
        const parents = collectClosure({ index: current.data, collector, state,
          seeds: new Map([[parent, new Set<SourceRole>(["ancestor"])]]), fullDocuments: new Set(), prdProjection: "document" });
        if (!parents.ok) return parents;
      }
    }
    state.evidence.add(canonical({ origin: origin.origin, sourceSliceId: origin.slice.id }));
  } else if (profile === "prd-discussion") {
    if (artifactAction !== "write") {
      return failure("USAGE_ERROR", "prd-discussion does not support artifact deletion.");
    }
    const prd = uniquePrdFile(current.data);
    if (!prd.ok) return prd;
    if (prd.data === null) {
      if (specLayer(target) !== "prd") {
        return failure("USAGE_ERROR", "An empty PRD baseline requires a PRD target.", { field: "input.target" });
      }
      if (scope !== null && scope.kind !== "prd") {
        return failure("USAGE_ERROR", "Empty PRD discussion requires prd scope.", { field: "input.scope" });
      }
    } else if (prd.data !== target) {
      return failure("USAGE_ERROR", `PRD discussion target must be the unique PRD ${prd.data}.`, {
        file: target,
        field: "input.target",
      });
    } else {
      const roots = new Set(currentTarget.data.map((chunk) => chunk.id));
      const added = collector.addDocument(current.data, target, roots, ["target", "requirement"]);
      if (!added.ok) return added;
    }
    if (before.data !== null && beforeTarget.data.length !== 0) {
      const roots = new Set(beforeTarget.data.map((chunk) => chunk.id));
      const added = collector.addDocument(before.data, target, roots, ["target", "requirement"]);
      if (!added.ok) return added;
    }
  } else {
    if (profile === "generation" && specLayer(target) !== "tdd" &&
      (specLayer(target) !== "fsd" || owner === undefined || !isDirectGraph((artifactAction === "delete" ? beforeSnapshot : currentSnapshot) ?? currentSnapshot))) {
      return failure("USAGE_ERROR", "generation target must be a TDD SpecFile.", {
        file: target,
        field: "input.target",
      });
    }
    if (artifactAction === "delete") {
      if (profile !== "generation" || before.data === null || beforeTarget.data.length === 0) {
        return failure("SOURCE_MISSING", "Generation delete requires the real before target snapshot.", {
          file: target,
          field: "input.before",
        });
      }
      const correction = before.data.correction;
      const retiring = correction === undefined
        ? validateRetiringTarget({ before: before.data, current: current.data, target, owner, selectionOnly: collector.selection !== undefined })
        : success({ binding: correction.binding, retirementSource: undefined });
      if (!retiring.ok) return retiring;
      retirementSource = retiring.data.retirementSource;
      if (current.data.snapshot.artifacts.some((binding) => normalizeTargetFile(binding.target) === normalizeTargetFile(retiring.data.binding.target))) {
        return failure("SOURCE_INVALID", `Retiring artifact ${retiring.data.binding.target} still has an active owner.`, {
          file: target,
          field: "input.current.artifacts",
        });
      }
      if (currentTarget.data.length !== 0 && (owner === undefined ||
        current.data.snapshot.artifacts.some((binding) => binding.owner === owner))) {
        const active = current.data.indexed !== undefined ? indexedGenerationBinding(current.data, target, owner)
          : isDirectGraph(current.data.snapshot) ? directSnapshotGenerationArtifact(current.data, target, owner)
            : resolveArtifact(owner === undefined ? { snapshot: current.data.snapshot, tdd: target } : { snapshot: current.data.snapshot, owner });
        if (!active.ok) return active;
        const binding = "binding" in active.data ? active.data.binding : active.data;
        if (binding.owner !== retiring.data.binding.owner || binding.target === retiring.data.binding.target) {
          return failure("SOURCE_INVALID", `Active TDD ${target} does not have a distinct successor artifact binding.`, {
            file: target,
            field: "input.current.artifacts",
          });
        }
      }
      if (retirementSource !== undefined) state.evidence.add(canonical({ kind: "graph", view: "before", projection: "record",
        version: retirementSource.sourceVersion, id: `continuation:${retirementSource.originId}`, state: "loaded",
        sha256: sha256(canonical(retirementSource)) }));
      if (correction !== undefined) state.evidence.add(canonical({ view: "before", batch: correction.batch.id,
        testInputCorrection: correction.batch.changes.testInputCorrection }));
      if (before.data.snapshot.profile === "legacy-v019") state.legacyRetirement = before.data;
      const old = collectExistingTarget({
        index: before.data,
        target,
        profile,
        collector,
        state,
        owner,
        prdProjection: "content",
      });
      if (!old.ok) return old;
      if (correction === undefined) {
        const survivingSeeds = new Map<Protocol.ChunkId, Set<SourceRole>>();
        for (const id of old.data.selected.keys()) {
          if (old.data.navigation.has(id)) continue;
          const chunk = current.data.chunks.get(id);
          if (chunk !== undefined && chunk.file !== target) addSeed(survivingSeeds, id, "ancestor");
        }
        if (survivingSeeds.size !== 0) {
          const surviving = collectClosure({
            index: current.data,
            collector,
            state,
            seeds: survivingSeeds,
            fullDocuments: new Set(),
            prdProjection,
          });
          if (!surviving.ok) return surviving;
        }
      }
    } else {
      if (currentTarget.data.length === 0) {
        if (profile === "generation" || profile === "interface-review") {
          return failure("SOURCE_MISSING", `${profile} target ${target} is missing.`, { file: target });
        }
        if (beforeTarget.data.length === 0 && scope === null) {
          return failure("USAGE_ERROR", "A new design target requires an explicit scope.", {
            field: "input.scope",
          });
        }
        if (scope !== null) {
          const added = collectMissingTarget({ index: current.data, scope, collector, state, prdProjection });
          if (!added.ok) return added;
        }
      } else {
        if (profile === "generation" && owner !== undefined && !direct) {
          const selected = generationOwner(current.data, target, owner);
          if (!selected.ok) return selected;
        }
        const added = collectExistingTarget({
          index: current.data,
          target,
          profile,
          collector,
          state,
          owner,
          prdProjection,
          ...(discussionTargets === undefined ? {} : { discussionTargets,
            ...(scope === null || scope.kind === "prd" ? {} : { discussionScope: scope }) }),
        });
        if (!added.ok) return added;
      }
      if (before.data !== null && beforeTarget.data.length !== 0 &&
        (!scopedReview || beforeTarget.data.some(({ id }) => discussionTargets?.has(id))) &&
        (profile !== "generation" || owner === undefined || before.data.chunks.has(owner))) {
        const added = collectExistingTarget({
          index: before.data,
          target,
          profile,
          collector,
          state,
          owner,
          prdProjection,
          ...(discussionTargets === undefined ? {} : { discussionTargets,
            ...(scope === null || scope.kind === "prd" ? {} : { discussionScope: scope }) }),
        });
        if (!added.ok) return added;
      }
    }
  }

  const included = collectIncludeChunks({
    index: current.data,
    migration: migration.data,
    includeChunks: includes.data,
    collector,
    state,
    prdProjection,
    discussion: profile === "design-discussion" && origin === null,
  });
  if (!included.ok) return included;
  if (profile === "design-discussion" && origin === null && direct && before.data !== null && isDirectGraph(before.data.snapshot)) {
    const original = before.data;
    const historical = collectIncludeChunks({ index: original, migration: null,
      includeChunks: includes.data.filter((id) => original.chunks.has(id)),
      collector, state, prdProjection, discussion: true });
    if (!historical.ok) return historical;
  }
  let selectedChanges: readonly SelectedPrdChange[] = changes.data;
  if (collector.selection === undefined && direct && origin === null && artifactAction === "write" &&
      (profile === "generation" || profile === "design-discussion")) {
    const selected = selectPrdChanges(changes.data, currentSnapshot, current.data.indexed?.migrationPrd);
    if (!selected.ok) return selected;
    selectedChanges = selected.data;
    const captured = collectPrdChanges(selectedChanges, collector, state, current.data);
    if (!captured.ok) return captured;
  }
  const complete = collector.finish();
  if (originalMaterial !== null) {
    for (const item of originalMaterial.items) complete.items.push(item);
    complete.items.sort((left, right) => compareText(left.key, right.key));
    for (const edge of originalMaterial.edges) complete.edges.push(edge);
    complete.edges.sort(compareSourceEdges);
  }
  const optional = {
    ...(origin === null ? {} : { pendingOrigins: [{
      ...origin.origin,
      sourceVersion: { ...origin.origin.sourceVersion },
      isolation: { ...origin.origin.isolation, providerRoots: [...origin.origin.isolation.providerRoots] },
      trigger: { ...origin.origin.trigger },
    }] }),
    ...(retirementSource === undefined ? {} : { retirementSource: {
      ...retirementSource,
      sourceVersion: { ...retirementSource.sourceVersion },
    } }),
  };
  const fingerprintInput: BundleFingerprintInput = {
    profile,
    target,
    ...(owner === undefined ? {} : { owner }),
    scope,
    artifactAction,
    includeChunks: sortedUnique(includes.data),
    currentRevision: current.data.snapshot.revision,
    beforeRevision: before.data?.snapshot.revision ?? null,
    items: complete.items,
    edges: complete.edges,
    evidence: sortedUnique(state.evidence),
    ...optional,
  };
  const bundle: Bundle = { ...complete, fingerprint: fingerprintBundle(fingerprintInput), ...optional };
  if (collector.selection === undefined && (indexes === undefined || current.data.indexed !== undefined) &&
      profile === "generation" && scope === null && includes.data.length === 0) {
    bindGenerationSelection(bundle, { current: currentSnapshot, target,
      ...(owner === undefined ? {} : { owner }),
      ...(record.data.prdChanges === undefined ? {} : { prdChanges: selectedChanges }),
      ...(beforeSnapshot === null ? {} : { before: beforeSnapshot }) }, artifactAction, generationMaterialIdentity(current.data, before.data));
  }
  return success(bundle);
}

function parseVersion(value: unknown, field: string): Protocol.Result<Protocol.VersionRef> {
  const record = ownRecord(value, ["kind"], ["id"], field);
  if (!record.ok) return record;
  if (record.data.kind === "baseline" && record.data.id === undefined) return success({ kind: "baseline" });
  if (record.data.kind === "version" && typeof record.data.id === "string" && record.data.id.length !== 0) {
    return success({ kind: "version", id: record.data.id });
  }
  return failure("SOURCE_INVALID", `${field} is not a valid VersionRef.`, { field });
}

function parseSource(value: unknown, field: string): Protocol.Result<Protocol.Source> {
  const record = ownRecord(value, ["file", "chunk", "version", "sha256"], [], field);
  if (!record.ok) return record;
  if (typeof record.data.file !== "string" || typeof record.data.chunk !== "string"
    || typeof record.data.sha256 !== "string" || !SHA256_RE.test(record.data.sha256)) {
    return failure("SOURCE_INVALID", `${field} is not a valid Source.`, { field });
  }
  const version = parseVersion(record.data.version, `${field}.version`);
  if (!version.ok) return version;
  return success({
    file: record.data.file,
    chunk: record.data.chunk,
    version: version.data,
    sha256: record.data.sha256,
  });
}

function parseMaterialItem(value: unknown, index: number): Protocol.Result<Item> {
  const field = `input.bundle.items[${index}]`;
  const record = ownRecord(
    value,
    ["key", "view", "source", "projection", "coveredChunks", "text", "origins", "roles"],
    ["continuation", "ranges"],
    field,
  );
  if (!record.ok) return record;
  if (typeof record.data.key !== "string" || !SHA256_RE.test(record.data.key)
    || (record.data.view !== "before" && record.data.view !== "current")
    || (record.data.projection !== "content" && record.data.projection !== "public-interface"
      && record.data.projection !== "document")
    || typeof record.data.text !== "string" || hasUnpairedSurrogate(record.data.text)) {
    return failure("SOURCE_INVALID", `${field} has invalid scalar fields.`, { field });
  }
  const source = parseSource(record.data.source, `${field}.source`);
  if (!source.ok) return source;
  let continuation: Item["continuation"];
  if (Object.hasOwn(record.data, "continuation")) {
    const parsed = ownRecord(record.data.continuation, ["originId", "status"], [], `${field}.continuation`);
    if (!parsed.ok) return parsed;
    if (record.data.view !== "before" || typeof parsed.data.originId !== "string" || !/^po-[0-9a-f]{64}$/.test(parsed.data.originId)
      || parsed.data.status !== "pending-origin") return failure("SOURCE_INVALID", `${field}.continuation is not an exact original source identity.`, { field });
    continuation = { originId: parsed.data.originId, status: "pending-origin" };
  }
  const coveredArray = denseArray(record.data.coveredChunks, `${field}.coveredChunks`);
  if (!coveredArray.ok) return coveredArray;
  const covered: Protocol.Source[] = [];
  for (let coveredIndex = 0; coveredIndex < coveredArray.data.length; coveredIndex += 1) {
    const parsed = parseSource(coveredArray.data[coveredIndex], `${field}.coveredChunks[${coveredIndex}]`);
    if (!parsed.ok) return parsed;
    covered.push(parsed.data);
  }
  const origins = stringArray(record.data.origins, `${field}.origins`);
  if (!origins.ok) return origins;
  const roles = stringArray(record.data.roles, `${field}.roles`);
  if (!roles.ok) return roles;
  if (origins.data.length === 0 || new Set(origins.data).size !== origins.data.length
    || origins.data.some((entry, entryIndex) => entryIndex > 0 && compareText(origins.data[entryIndex - 1]!, entry) >= 0)) {
    return failure("SOURCE_INVALID", `${field}.origins must be non-empty, unique, and sorted.`, {
      field: `${field}.origins`,
    });
  }
  if (roles.data.length === 0 || roles.data.some((role) => !(ROLE_ORDER as readonly string[]).includes(role))) {
    return failure("SOURCE_INVALID", `${field}.roles is invalid.`, { field: `${field}.roles` });
  }
  const typedRoles = roles.data as SourceRole[];
  if (ROLE_ORDER.filter((role) => typedRoles.includes(role)).join("\0") !== typedRoles.join("\0")) {
    return failure("SOURCE_INVALID", `${field}.roles must be unique and canonically ordered.`, {
      field: `${field}.roles`,
    });
  }
  const projection = record.data.projection as SourceProjection;
  if ((projection === "document") !== (covered.length > 0)) {
    return failure("SOURCE_INVALID", `${field} has invalid document coverage.`, {
      field: `${field}.coveredChunks`,
    });
  }
  let ranges: OriginalRange[] | undefined;
  if (Object.hasOwn(record.data, "ranges")) {
    const raw = denseArray(record.data.ranges, field + ".ranges");
    if (!raw.ok) return raw;
    const rangedAncestor = projection === "content" && typedRoles.includes("ancestor");
    if ((!rangedAncestor && projection !== "public-interface") || raw.data.length === 0) {
      return failure("SOURCE_INVALID", "Only a projected ancestor body or public interface may carry original byte ranges.", { field: field + ".ranges" });
    }
    ranges = [];
    const bytes = Buffer.from(record.data.text, "utf8");
    let previous = 0;
    let length = 0;
    for (const entry of raw.data) {
      const range = denseArray(entry, field + ".ranges");
      if (!range.ok) return range;
      const [start, end] = range.data;
      if (range.data.length !== 2 || typeof start !== "number" || typeof end !== "number" ||
          !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < previous || end <= start) {
        return failure("SOURCE_INVALID", "Source byte ranges must be nonempty, ordered, and disjoint.", { field: field + ".ranges" });
      }
      previous = end;
      length += end - start;
      if (!isUtf8Boundary(bytes, length)) {
        return failure("SOURCE_INVALID", "Source ranges do not reconstruct valid UTF-8 fragments of the projected text.", { field: field + ".ranges" });
      }
      ranges.push([start, end]);
    }
    if (length !== bytes.length) {
      return failure("SOURCE_INVALID", "Source byte ranges do not match the projected text length.", { field: field + ".ranges" });
    }
  }
  if ((projection === "content" || projection === "document") && ranges === undefined
    && source.data.sha256 !== sha256(Buffer.from(record.data.text, "utf8"))) {
    return failure("SOURCE_INVALID", `${field} text does not match its source hash.`, {
      field: `${field}.source.sha256`,
    });
  }
  const item: Item = {
    key: record.data.key,
    view: record.data.view as SourceView,
    source: source.data,
    projection,
    coveredChunks: covered,
    text: record.data.text,
    origins: origins.data,
    roles: typedRoles,
    ...(continuation === undefined ? {} : { continuation }),
    ...(ranges === undefined ? {} : { ranges }),
  };
  if (item.key !== itemKey(item.view, item.source, item.projection, item.text, continuation, ranges)) {
    return failure("SOURCE_INVALID", `${field}.key does not match the source projection.`, {
      field: `${field}.key`,
    });
  }
  return success(item);
}

function parseMaterialEdge(value: unknown, index: number): Protocol.Result<Bundle["edges"][number]> {
  const field = `input.bundle.edges[${index}]`;
  const record = ownRecord(value, ["view", "edge"], ["continuation"], field);
  if (!record.ok) return record;
  if (record.data.view !== "before" && record.data.view !== "current") {
    return failure("SOURCE_INVALID", `${field}.view is invalid.`, { field: `${field}.view` });
  }
  const edgeRecord = ownRecord(record.data.edge, ["src", "dst", "rel"], [], `${field}.edge`);
  if (!edgeRecord.ok) return edgeRecord;
  if (typeof edgeRecord.data.src !== "string" || typeof edgeRecord.data.dst !== "string"
    || (edgeRecord.data.rel !== "derives" && edgeRecord.data.rel !== "decomposes"
      && edgeRecord.data.rel !== "details" && edgeRecord.data.rel !== "depends_on")) {
    return failure("SOURCE_INVALID", `${field}.edge is invalid.`, { field: `${field}.edge` });
  }
  let continuation: Bundle["edges"][number]["continuation"];
  if (Object.hasOwn(record.data, "continuation")) {
    const parsed = ownRecord(record.data.continuation, ["originId", "sourceVersion", "sourceRevision"], [], `${field}.continuation`);
    if (!parsed.ok) return parsed;
    const version = parseVersion(parsed.data.sourceVersion, `${field}.continuation.sourceVersion`); if (!version.ok) return version;
    if (record.data.view !== "before" || typeof parsed.data.originId !== "string" || !/^po-[0-9a-f]{64}$/.test(parsed.data.originId)
      || typeof parsed.data.sourceRevision !== "string" || !SHA256_RE.test(parsed.data.sourceRevision)) {
      return failure("SOURCE_INVALID", `${field}.continuation is invalid or placed on a current edge.`, { field });
    }
    continuation = { originId: parsed.data.originId, sourceVersion: version.data, sourceRevision: parsed.data.sourceRevision };
  }
  return success({
    view: record.data.view,
    edge: {
      src: edgeRecord.data.src,
      dst: edgeRecord.data.dst,
      rel: edgeRecord.data.rel,
    },
    ...(continuation === undefined ? {} : { continuation }),
  });
}

export function materializeSources(input: { bundle: Bundle }): Protocol.Result<Materialized> {
  const record = ownRecord(input, ["bundle"]);
  if (!record.ok) return record;
  const bundleRecord = ownRecord(record.data.bundle, ["items", "edges", "fingerprint"], ["pendingOrigins", "retirementSource"], "input.bundle");
  if (!bundleRecord.ok) return bundleRecord;
  if (typeof bundleRecord.data.fingerprint !== "string" || !SHA256_RE.test(bundleRecord.data.fingerprint)) {
    return failure("SOURCE_INVALID", "input.bundle.fingerprint is invalid.", {
      field: "input.bundle.fingerprint",
    });
  }
  let pendingOrigins: Specs.ContinuationOrigin[] | undefined;
  if (Object.hasOwn(bundleRecord.data, "pendingOrigins")) {
    const raw = denseArray(bundleRecord.data.pendingOrigins, "input.bundle.pendingOrigins"); if (!raw.ok) return raw;
    pendingOrigins = [];
    for (const value of raw.data) {
      const parsed = SpecsContinuationOriginSchema.safeParse(value);
      if (!parsed.success) return failure("SOURCE_INVALID", "Bundle pending origin failed its strict source identity schema.", { field: "input.bundle.pendingOrigins" });
      if (pendingOrigins.some((item) => item.id === parsed.data.id)
        || (pendingOrigins.length > 0 && compareText(pendingOrigins[pendingOrigins.length - 1]!.id, parsed.data.id) >= 0)) {
        return failure("SOURCE_INVALID", "Bundle pending origins must be unique and sorted.", { field: "input.bundle.pendingOrigins" });
      }
      pendingOrigins.push(parsed.data);
    }
  }
  let retirementSource: Specs.SelectedRetirementSource | undefined;
  if (Object.hasOwn(bundleRecord.data, "retirementSource")) {
    const parsed = SpecsSelectedRetirementSourceSchema.safeParse(bundleRecord.data.retirementSource);
    if (!parsed.success) return failure("SOURCE_INVALID", "Bundle retirement source failed its strict selected binding schema.", { field: "input.bundle.retirementSource" });
    retirementSource = parsed.data;
  }
  const rawItems = denseArray(bundleRecord.data.items, "input.bundle.items");
  if (!rawItems.ok) return rawItems;
  const items: Item[] = [];
  const seenKeys = new Set<string>();
  for (let index = 0; index < rawItems.data.length; index += 1) {
    const parsed = parseMaterialItem(rawItems.data[index], index);
    if (!parsed.ok) return parsed;
    if (seenKeys.has(parsed.data.key)
      || (items.length > 0 && compareText(items[items.length - 1]!.key, parsed.data.key) >= 0)) {
      return failure("SOURCE_INVALID", "Bundle items must have unique keys in canonical order.", {
        field: "input.bundle.items",
      });
    }
    seenKeys.add(parsed.data.key);
    items.push(parsed.data);
  }
  const documents = new Set(items.filter((item) => item.projection === "document")
    .flatMap((item) => item.coveredChunks.map((source) => `${item.view}\u0000${item.continuation?.originId ?? ""}\u0000${canonical(source)}`)));
  if (items.some((item) => item.projection === "content"
    && documents.has(`${item.view}\u0000${item.continuation?.originId ?? ""}\u0000${canonical(item.source)}`))) {
    return failure("SOURCE_INVALID", "Bundle repeats chunk content already covered by a document projection.", {
      field: "input.bundle.items",
    });
  }

  const rawEdges = denseArray(bundleRecord.data.edges, "input.bundle.edges");
  if (!rawEdges.ok) return rawEdges;
  const edges: Bundle["edges"] = [];
  const edgeKeys = new Set<string>();
  for (let index = 0; index < rawEdges.data.length; index += 1) {
    const parsed = parseMaterialEdge(rawEdges.data[index], index);
    if (!parsed.ok) return parsed;
    const key = `${parsed.data.view}\u0000${edgeIdentity(parsed.data.edge)}\u0000${parsed.data.continuation?.originId ?? ""}`;
    if (edgeKeys.has(key)) {
      return failure("SOURCE_INVALID", "Bundle edges must be unique.", { field: "input.bundle.edges" });
    }
    edgeKeys.add(key);
    edges.push(parsed.data);
  }
  const sortedEdges = [...edges].sort(compareSourceEdges);
  if (canonical(edges) !== canonical(sortedEdges)) {
    return failure("SOURCE_INVALID", "Bundle edges are not in canonical order.", {
      field: "input.bundle.edges",
    });
  }
  const originsById = new Map((pendingOrigins ?? []).map((origin) => [origin.id, origin]));
  for (const item of items) if (item.continuation !== undefined) {
    const origin = originsById.get(item.continuation.originId);
    if (origin === undefined || !sameVersion(item.source.version, origin.sourceVersion)
      || item.coveredChunks.some((source) => !sameVersion(source.version, origin.sourceVersion))) {
      return failure("SOURCE_INVALID", "Original source item has no matching bundle origin/VersionRef.", { field: "input.bundle.items.continuation" });
    }
  }
  for (const edge of edges) if (edge.continuation !== undefined) {
    const origin = originsById.get(edge.continuation.originId);
    if (origin === undefined || !sameVersion(edge.continuation.sourceVersion, origin.sourceVersion)
      || edge.continuation.sourceRevision !== origin.sourceRevision) {
      return failure("SOURCE_INVALID", "Original source edge has no matching bundle origin identity.", { field: "input.bundle.edges.continuation" });
    }
  }
  for (const origin of pendingOrigins ?? []) {
    const documents = items.filter((item) => item.continuation?.originId === origin.id && item.projection === "document"
      && item.source.file === origin.file && item.source.chunk === origin.root && item.source.sha256 === origin.documentSha256);
    if (documents.length !== 1) return failure("SOURCE_INVALID", `Bundle origin ${origin.id} requires its exact complete original target document.`, { file: origin.file, field: "input.bundle.pendingOrigins" });
    const parsed = parseSpecDocument({ file: origin.file, version: origin.sourceVersion, content: documents[0]!.text });
    if (!parsed.ok) return parsed;
    if (canonical(parsed.data.chunks.map((chunk) => chunk.source)) !== canonical(documents[0]!.coveredChunks)) {
      return failure("SOURCE_INVALID", `Bundle origin ${origin.id} document coverage does not match its actual raw source.`, { file: origin.file });
    }
  }
  if (retirementSource !== undefined) {
    if ((pendingOrigins?.length ?? 0) > 0 || items.some((item) => item.continuation !== undefined)) {
      return failure("SOURCE_INVALID", "A selected retirement bundle cannot also claim unresolved origin discussion sources.", { field: "input.bundle.retirementSource" });
    }
    const source = items.find((item) => item.view === "before" && item.projection === "document"
      && item.source.chunk === retirementSource!.tddRoot && item.source.sha256 === retirementSource!.documentSha256
      && sameVersion(item.source.version, retirementSource!.sourceVersion));
    if (source === undefined) return failure("SOURCE_INVALID", "Selected retirement bundle lacks its complete exact original TDD source.", { field: "input.bundle.retirementSource" });
  }

  const parts: string[] = [];
  parts.push("# AIT source bundle\n\n");
  parts.push(`${canonical({ fingerprint: bundleRecord.data.fingerprint, edges,
    ...(pendingOrigins === undefined ? {} : { pendingOrigins }), ...(retirementSource === undefined ? {} : { retirementSource }) })}\n`);
  for (const item of items) {
    parts.push(`\n## Source ${item.key}\n`);
    parts.push(`${canonical({
      view: item.view,
      source: item.source,
      projection: item.projection,
      coveredChunks: item.coveredChunks,
      origins: item.origins,
      roles: item.roles,
      ...(item.continuation === undefined ? {} : { continuation: item.continuation }),
      ...(item.ranges === undefined ? {} : { ranges: item.ranges }),
      textBytes: Buffer.byteLength(item.text, "utf8"),
      textSha256: sha256(Buffer.from(item.text, "utf8")),
    })}\n\n`);
    parts.push(item.text);
    parts.push(`\n\n<!-- end-source:${item.key} -->\n`);
  }
  const content = parts.join("");
  const bytes = Buffer.byteLength(content, "utf8");
  return success({
    content,
    bytes,
    sha256: sha256(Buffer.from(content, "utf8")),
  });
}
