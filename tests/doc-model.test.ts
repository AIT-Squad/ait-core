// [TDD]-doc_model_tests：doc_model 域（chunk-parser/schemas）集成验收
// 覆盖 chunk 解析、正常数据模型、历史读取及既有纯语义组合。
//
// 约定：
// - 解析用例以内联 markdown 文本为主（少落盘），围栏用行数组书写避免模板字符串自嵌套；
// - schema 用例直接构造数据对象断言；
// - 历史形态样本以内联对象书写，每个样本注明它对应的 Python 历史形态；
// - 真实语料用例只读、不写；语料根经 AIT_CORPUS_DIRS（";" 分隔的 .meta 目录列表）给出，
//   缺省为 ait-core 自身 project-docs/.meta；目录不存在时该组 skip 并打印原因；
// - 每个用例独立，零共享状态（临时目录用毕即删，语料只读）。

import { execFileSync } from "node:child_process";
import { createHash, Hash } from "node:crypto";
import fs, {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { parse as parseYaml } from "yaml";
import { ZodError, type z } from "zod";

import {
  ChunkParseError,
  createChunkReader,
  isLegalChunkId,
  parseSpecDocument,
  parseText,
  readChunk,
} from "../src/doc-model/chunk-parser.js";
import * as chunkParser from "../src/doc-model/chunk-parser.js";
import type { Chunk, ParsedFile } from "../src/doc-model/chunk-parser.js";
import * as docModelSchemas from "../src/doc-model/schemas.js";
import {
  ActionSchema,
  ArtifactOriginalsSchema,
  ArtifactScopeSchema,
  BaselineChunkEntrySchema,
  BaselineIndexSchema,
  ChangeRecordSchema,
  ChangeTypeSchema,
  CommitEntrySchema,
  CoreResultSchema,
  DiscussionUsageSchema,
  EdgeSchema,
  GenerationArtifactStateSchema,
  GenerationDeliveryInputSchema,
  GenerationDeliveryRecordSchema,
  GenerationStateSchema,
  HistoricalAnchorRepairSchema,
  HistoricalVersionLifecycleProjectionSchema,
  LayerLifecycleStateSchema,
  LocalConfigSchema,
  ProjectConfigSchema,
  ReconciliationOperationSchema,
  ReconciliationPlanSchema,
  RecoveryJournalSchema,
  RevertAnchorSchema,
  SpecEvolutionVersionMetaSchema,
  SpecGraphSchema,
  SpecSchema,
  SpecsBaselineRecordSchema,
  SpecsChunkSchema,
  SpecsProposalSchema,
  SpecsSnapshotSchema,
  SpecsStorageSnapshotSchema,
  StateSchema,
  StoredGenerationReceiptSchema,
  VersionChunkEntrySchema,
  VersionIndexSchema,
  VersionIndexStatsSchema,
  VersionLifecycleProjectionSchema,
  VersionMetaSchema,
  VersionPhaseSchema,
  hashChangeBatch,
  hashEvidence,
  hashHistory,
  hashMutation,
  hashReport,
  hashSnapshot,
  hashStorage,
  finalizeCapturedMutation,
  materializeSpecStorage,
  validateCapturedSemanticStorage,
} from "../src/doc-model/schemas.js";
import type {
  Action,
  ArtifactOriginals,
  ArtifactScope,
  BaselineIndex,
  ChangeRecord,
  CoreResult,
  GenerationArtifactState,
  GenerationDeliveryInput,
  GenerationDeliveryRecord,
  GenerationReceipt,
  GenerationState,
  GenerationVerification,
  HistoricalVersionLifecycleProjection,
  LayerLifecycleState,
  LocalConfig,
  ProjectConfig,
  SpecGraph,
  State,
  StoredGenerationReceipt,
  VersionChunkEntry,
  VersionIndex,
  VersionLifecycleProjection,
  VersionMeta,
  VersionPhase,
  Specs,
} from "../src/doc-model/schemas.js";
import { commitWriteSet } from "../src/foundation/io.js";
import { dumpModel, loadModel, saveModel } from "../src/foundation/yaml.js";
import { applyLayerDecision, reviewLayer } from "../src/new-model/model-manager.js";
import { scanContentRelations, validateSpec } from "../src/new-model/validator.js";
import type * as Protocol from "../src/protocol/types.js";
import {
  checkMigrationArtifactClosure,
  projectHistoricalSpecChange,
  proposeConfirmedPromotion,
  proposePromotion,
  proposeSpecChange,
  proposeSpecRestore,
  queryRelations,
  readMigrationArtifactSelection,
  readTestScope,
  resolveArtifact,
} from "../src/specgraph/model.js";
import { readMutationSnapshot, readSpecSnapshot } from "../src/specgraph/snapshot.js";
import { openVersion } from "../src/versioning/version-manager.js";

// ---------------------------------------------------------------------------
// 通用助手（不承载任何断言语义）
// ---------------------------------------------------------------------------

/** 取数组第 n 项并显式失败：规避 noUncheckedIndexedAccess 的 undefined 噪声。 */
function at<T>(list: readonly T[], index: number, label: string): T {
  const value = list[index];
  if (value === undefined) {
    throw new Error(`${label}: 期望存在第 ${index} 项，实际数组长度 ${list.length}`);
  }
  return value;
}

/** 捕获同步调用抛出的错误（比 expect(...).toThrow 更能拿到错误对象本身）。 */
function catchError(fn: () => unknown): unknown {
  try {
    fn();
  } catch (err) {
    return err;
  }
  return undefined;
}

/** 断言返回 ChunkParseError 并给出类型收窄后的对象。 */
function expectChunkParseError(fn: () => unknown, label: string): ChunkParseError {
  const caught = catchError(fn);
  if (!(caught instanceof ChunkParseError)) {
    throw new Error(
      `${label}: 期望抛出 ChunkParseError，实际为 ${caught === undefined ? "未抛出错误" : String(caught)}`,
    );
  }
  return caught;
}

/** safeParse 失败的 issue path 字符串集合（"." 连接）。 */
function issuePaths(error: z.ZodError): string[] {
  return error.issues.map((issue) => issue.path.join("."));
}

/**
 * 未知字段拒绝的"字段路径"报告。
 * zod 对 .strict() 的尾随未知键使用 code=unrecognized_keys，其 path 指向**宿主对象**
 * （对象级未知键即根，嵌套对象为宿主路径），具体字段名在 `keys` 里；因此字段路径
 * 由 `path` 与 `keys` 组合得出。
 *
 * 判别联合（z.union）失败时外层只有一个 invalid_union issue，真实字段信息在
 * `unionErrors` 的成员 issue 里，故一并展开——每个成员都是"另一种解释"，任一成员
 * 的字段路径都算命中（测试只需证明"报得出该字段"）。
 */
function issuePathsDeep(issues: readonly z.ZodIssue[]): string[] {
  const paths: string[] = [];
  for (const issue of issues) {
    const prefix = issue.path.join(".");
    const keys =
      issue.code === "unrecognized_keys"
        ? (issue as { keys?: readonly string[] }).keys ?? []
        : [];
    if (keys.length > 0) {
      for (const key of keys) {
        paths.push(prefix === "" ? key : `${prefix}.${key}`);
      }
    } else if (prefix !== "") {
      paths.push(prefix);
    }
    const nested = (issue as { unionErrors?: readonly z.ZodError[] }).unionErrors;
    if (nested !== undefined) {
      for (const err of nested) {
        paths.push(...issuePathsDeep(err.issues));
      }
    }
  }
  return paths;
}

/** 未知字段路径集合（含判别联合成员展开）。 */
function unknownFieldPaths(error: z.ZodError): string[] {
  return issuePathsDeep(error.issues);
}

/** 独立临时目录助手：每个用例独立，零共享状态。 */
function withTempDir(fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "ait-doc-model-test-"));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// fixtures 区（minimal-valid 样本随 schema 演进漂移时集中在此维护，禁止散落）
// 形态一律取自 Python 版 ait 当前 dump（AIT-project/project-docs/.meta 真实文件）。
// ---------------------------------------------------------------------------

const ISO = "2026-10-02T10:23:41.952192+00:00";
const DIGEST = `sha256:${"a".repeat(64)}`;
const FINGERPRINT = "e10db69c55f7e633ec42e33b230f69f654e8eb374418d1d304294166bad6a26d";

/** 基线索引最小样本（chunks-index.yaml）。 */
const MIN_BASELINE_INDEX = {
  version: 1,
  scope: "global",
  updated: ISO,
  chunks: [
    {
      id: "[FSD]-ait-core-doc_model",
      file: "fsd/[FSD]-ait-core-doc_model",
      heading: "doc_model 域功能分解根",
      level: 2,
      summary: null,
      metadata: {},
    },
  ],
} as const;

/** 版本索引最小样本（chunks-index-<version>.yaml）。 */
const MIN_VERSION_INDEX = {
  version: 1,
  scope: "version",
  version_name: "v2.10",
  based_on_hash: null,
  status: "merged",
  chunks: [
    {
      id: "[FSD]-ait-core-doc_model",
      file: "fsd/[FSD]-ait-core-doc_model",
      heading: "doc_model 域功能分解根",
      level: 2,
      action: "modify",
      state: "committed",
      commit_id: "c1",
      overrides: null,
      amends: null,
      insert_after: null,
      base_hash: null,
      source_req: null,
      discussion_usage: null,
      summary: null,
      metadata: {},
    },
  ],
  commits: [
    {
      id: "c1",
      timestamp: ISO,
      message: "doc_model 对齐 Python 形态",
      chunks: ["[FSD]-ait-core-doc_model"],
      req_id: null,
    },
  ],
  stats: {
    total_chunks: 1,
    by_action: { modify: 1 },
    by_state: { committed: 1 },
    tasks_summary: {},
  },
} as const;

/** 关系图最小样本（specgraph.yaml）——specs 为按 uri 排序的数组，节点身份为 uri。 */
const MIN_SPEC_GRAPH = {
  version: 1,
  updated: ISO,
  specs: [
    {
      uri: "spec:fsd:baseline:[FSD]-ait-core-doc_model",
      title: "doc_model 域功能分解根",
      type: "fsd",
      version: "baseline",
      chunk_id: "[FSD]-ait-core-doc_model",
      file: "fsd/[FSD]-ait-core-doc_model",
      metadata: { source: "baseline" },
    },
  ],
  edges: [
    {
      src: "spec:prd:baseline:[PRD]-ait-core",
      dst: "spec:fsd:baseline:[FSD]-ait-core-doc_model",
      rel: "derives",
      weight: 1.0,
      metadata: { source: "fsd-declaration" },
    },
  ],
} as const;

/** 版本元数据最小样本（versions/<version>.yaml，含 confirmed_plan/revert_anchor/recovery_journal）。 */
const MIN_VERSION_META = {
  version: "v3.5",
  created_at: ISO,
  merged_at: ISO,
  owner: "system",
  changes: ["chg-1102"],
  dependencies: { based_on: null, conflicts_with: [], merge_after: [] },
  snapshot: null,
  phase: "merged",
  title: null,
  prd_locked: false,
  impl_locked: false,
  docs_commit: "1a931eca2bdfa5c8120e28859efaade06a8d5bf6",
  code_base: "de7b16661d7fb11dc548ca603a28b82c144e32fa",
  code_result: "de7b16661d7fb11dc548ca603a28b82c144e32fa",
  confirmed_plan: {
    operations: [
      {
        file: "prd/[PRD]-ait-core",
        chunk_id: "[PRD]-ait-core",
        action: "modify",
        target_id: "[PRD]-ait-core",
        insert_after: null,
        base_hash: null,
        new_content: "<!-- @id:[PRD]-ait-core -->\n## ait-core 产品 PRD\n",
      },
    ],
    input_fingerprint: FINGERPRINT,
    conflict_policy: "use-version",
  },
  revert_anchor: { docs_ref: "refs/tags/ait/v3.5", code_result: "de7b16661d7fb11dc548ca603a28b82c144e32fa" },
  recovery_journal: null,
  historical_anchor_repairs: [],
} as const;

/** 变更记录最小样本（changes/chg-NNN.yaml，单文件单记录）。 */
const MIN_CHANGE_RECORD = {
  id: "chg-1000",
  version: "v3.1",
  type: "MODIFY",
  target: "fsd/[FSD]-ait-core#[FSD]-ait-core:doc_model",
  author: "system",
  date: ISO,
  message: "fsd layer confirm",
  base_hash: null,
  discussion_usage: { mode: "receipt", receipt_digest: DIGEST },
  base_content: null,
  new_content: "<!-- @id:[FSD]-ait-core:doc_model -->\n## doc_model 域功能分解根\n",
} as const;

/** 共享配置最小样本（config.yaml）——开放字典，artifact_scopes 为以范围名为键的对象。 */
const MIN_PROJECT_CONFIG = {
  id_prefix_separator: "-",
  version_format: "{major}.{minor}",
  auto_snapshot_on_merge: false,
  custom_relations: ["refines", "depends-on"],
  id_prefixes: { prd: "产品需求与设计意图" },
  mvp_scope_tags: [],
  artifact_scopes: {
    "tests/": {
      parent_suffix: ":TEST",
      enforcement: "block",
      exempt_test_splits: ["[FSD]-ait-state:TEST"],
      exempt_paths: ["tests/__init__.py"],
    },
  },
  initialized: true,
} as const;

/** 本地配置最小样本（config.local.yaml）——开放字典，字段可空。 */
const MIN_LOCAL_CONFIG = {
  skill_dir: "C:\\Users\\n4ll_\\.claude\\skills\\ait",
  cli_path: null,
  wrapper_path: "project-docs/.ait/ait-cli.cmd",
  acceptance_command: null,
} as const;

/** Node 生成状态样本；与上方 Python 历史持久化样本分开维护。 */
const GENERATION_HASH = "a".repeat(64);
const ARTIFACT_HASH = "b".repeat(64);
const MIN_GENERATION_RECEIPT = {
  version: "v0.10",
  tdd_root: "[TDD]-doc_model_tests",
  target_file: "tests/doc-model.test.ts",
  bundle_sha256: GENERATION_HASH,
  artifact_sha256: ARTIFACT_HASH,
  generated_at: ISO,
  delivery_id: "delivery-doc-model",
} as const;

const MIN_GENERATION_DELIVERY = {
  delivery_id: MIN_GENERATION_RECEIPT.delivery_id,
  token_digest: "c".repeat(64),
  version: MIN_GENERATION_RECEIPT.version,
  version_created_at: ISO,
  tdd_root: MIN_GENERATION_RECEIPT.tdd_root,
  target_file: MIN_GENERATION_RECEIPT.target_file,
  bundle_sha256: MIN_GENERATION_RECEIPT.bundle_sha256,
  spec_fingerprint: FINGERPRINT,
  before_artifact: { state: "loaded", sha256: GENERATION_HASH },
  receipt: MIN_GENERATION_RECEIPT,
} as const;

const MIN_GENERATION_STATE = {
  epoch: "epoch-doc-model",
  deliveries: [MIN_GENERATION_DELIVERY],
} as const;

const MIN_BASELINE_GENERATION_STATE = {
  epoch: "epoch-baseline",
  deliveries: [{
    ...MIN_GENERATION_DELIVERY,
    version: null,
    version_created_at: null,
    before_artifact: { state: "absent", sha256: null },
    receipt: { ...MIN_GENERATION_RECEIPT, version: null },
  }],
} as const;

const MIN_GENERATION_VERSION_META = {
  ...MIN_VERSION_META,
  version: MIN_GENERATION_DELIVERY.version,
  generation: MIN_GENERATION_STATE,
} as const;

const GENERATION_CONTENT = "<!-- @id:[TDD]-doc_model_tests -->\n## 内存交付\n保留中文与完整正文。\n";
const MIN_GENERATION_INPUT = {
  version: MIN_GENERATION_DELIVERY.version,
  tdd_root: MIN_GENERATION_DELIVERY.tdd_root,
  target_file: MIN_GENERATION_DELIVERY.target_file,
  bundle_sha256: createHash("sha256").update(GENERATION_CONTENT, "utf8").digest("hex"),
  bytes: Buffer.byteLength(GENERATION_CONTENT, "utf8"),
} as const;

/** 当前形态样本矩阵：合法通过 / 加未知字段拒绝（报路径）/ 非法值拒绝。 */
interface CurrentShapeCase {
  name: string;
  schema: z.ZodType;
  valid: unknown;
  /** 归一后仍存在的未知字段名（.strict() 必须拒绝并报此路径）。 */
  unknownField: string;
}

const CURRENT_SHAPE_CASES: CurrentShapeCase[] = [
  {
    name: "BaselineIndex",
    schema: BaselineIndexSchema,
    valid: MIN_BASELINE_INDEX,
    unknownField: "__drift",
  },
  {
    name: "BaselineChunkEntry",
    schema: BaselineChunkEntrySchema,
    valid: MIN_BASELINE_INDEX.chunks[0],
    unknownField: "hash",
  },
  {
    name: "VersionIndex",
    schema: VersionIndexSchema,
    valid: MIN_VERSION_INDEX,
    unknownField: "__drift",
  },
  {
    name: "VersionChunkEntry",
    schema: VersionChunkEntrySchema,
    valid: MIN_VERSION_INDEX.chunks[0],
    unknownField: "hash",
  },
  {
    name: "CommitEntry",
    schema: CommitEntrySchema,
    valid: MIN_VERSION_INDEX.commits[0],
    unknownField: "extra_field",
  },
  {
    name: "VersionIndexStats",
    schema: VersionIndexStatsSchema,
    valid: MIN_VERSION_INDEX.stats,
    unknownField: "notes",
  },
  {
    name: "SpecGraph",
    schema: SpecGraphSchema,
    valid: MIN_SPEC_GRAPH,
    unknownField: "__drift",
  },
  {
    name: "Spec",
    schema: SpecSchema,
    valid: MIN_SPEC_GRAPH.specs[0],
    unknownField: "heading",
  },
  {
    name: "Edge",
    schema: EdgeSchema,
    valid: MIN_SPEC_GRAPH.edges[0],
    unknownField: "source",
  },
  {
    name: "VersionMeta",
    schema: VersionMetaSchema,
    valid: MIN_VERSION_META,
    unknownField: "__drift",
  },
  {
    name: "ChangeRecord",
    schema: ChangeRecordSchema,
    valid: MIN_CHANGE_RECORD,
    unknownField: "action",
  },
];

/** 配置类：开放字典，未知键必须保留而非拒绝。 */
interface OpenConfigCase {
  name: string;
  schema: z.ZodType;
  valid: unknown;
  /** 语料中真实出现的未知键（Python config 扩展键）。 */
  extraKey: string;
  extraValue: unknown;
}

const OPEN_CONFIG_CASES: OpenConfigCase[] = [
  {
    name: "ProjectConfig",
    schema: ProjectConfigSchema,
    valid: MIN_PROJECT_CONFIG,
    extraKey: "target_file_existence",
    extraValue: { enforcement: "block" },
  },
  {
    name: "LocalConfig",
    schema: LocalConfigSchema,
    valid: MIN_LOCAL_CONFIG,
    extraKey: "derives_residue",
    extraValue: { enforcement: "warn" },
  },
];

// ---------------------------------------------------------------------------
// chunk_parser 边界
// ---------------------------------------------------------------------------

describe("chunk_parser 边界", () => {
  // [:TEST 1] 多 chunk 边界正确、围栏内标记屏蔽、首段归入 fileHeader
  it("多 chunk 归属：边界、heading/level、行号、fileHeader、尾段", () => {
    const text = [
      "# 文档标题", // 1
      "头部说明。", // 2
      "<!-- @id:[PRD]-alpha -->", // 3
      "## Alpha", // 4
      "alpha 内容。", // 5
      "<!-- @id:[PRD]-beta:TEST -->", // 6
      "### Beta", // 7
      "beta 内容。", // 8
      "结尾散段。", // 9
    ].join("\n");
    const parsed: ParsedFile = parseText(text, "docs/demo.md");

    expect(parsed.file).toBe("docs/demo.md");
    // 首个 @id 之前的非空内容归 fileHeader（不含 @id 注释行）
    expect(parsed.fileHeader).toBe("# 文档标题\n头部说明。");
    expect(parsed.chunks).toHaveLength(2);

    const alpha = at(parsed.chunks, 0, "chunks");
    expect(alpha.id).toBe("[PRD]-alpha");
    expect(alpha.heading).toBe("Alpha");
    expect(alpha.level).toBe(2);
    expect(alpha.startLine).toBe(3);
    // 上一个 chunk 止于下一个 @id 行之前
    expect(alpha.endLine).toBe(5);
    expect(alpha.content).toContain("alpha 内容。");
    expect(alpha.content).not.toContain("beta 内容。");

    const beta = at(parsed.chunks, 1, "chunks");
    expect(beta.id).toBe("[PRD]-beta:TEST");
    expect(beta.heading).toBe("Beta");
    expect(beta.level).toBe(3);
    expect(beta.startLine).toBe(6);
    // 无标记尾段归入最后一个 chunk
    expect(beta.content).toContain("beta 内容。");
    expect(beta.content).toContain("结尾散段。");
  });

  it("chunk 内无标题时 heading=id、level=0", () => {
    const text = ["<!-- @id:[TDD]-no_heading -->", "直接正文。"].join("\n");
    const parsed = parseText(text, "t.md");
    expect(parsed.chunks).toHaveLength(1);
    const chunk = at(parsed.chunks, 0, "chunks");
    expect(chunk.heading).toBe("[TDD]-no_heading");
    expect(chunk.level).toBe(0);
    expect(chunk.content).toContain("直接正文。");
  });

  it("空文件：空 chunks、空 fileHeader、空 refs", () => {
    const parsed = parseText("", "empty.md");
    expect(parsed.file).toBe("empty.md");
    expect(parsed.fileHeader).toBe("");
    expect(parsed.chunks).toEqual([]);
    expect(parsed.refs).toEqual([]);
  });

  it("无 @id 文件：全部内容归 fileHeader（仅去尾部空白，保留前导空行）", () => {
    const parsed = parseText("# 只有标题\n正文。\n", "plain.md");
    expect(parsed.chunks).toEqual([]);
    expect(parsed.refs).toEqual([]);
    expect(parsed.fileHeader).toBe("# 只有标题\n正文。");
  });

  // [:TEST 1] 文本口径以 Python 为准：fileHeader 走 rstrip（仅尾部），前导空行原样保留
  it("fileHeader 保留前导空行、仅去尾部空白（Python rstrip 口径）", () => {
    const parsed = parseText(
      "\n\n# 标题\n正文。\n\n\n<!-- @id:[PRD]-lead_blanks -->\n内容。",
      "lead.md",
    );
    expect(parsed.chunks).toHaveLength(1);
    // 前导两个空行保留（trim 会连带吃掉，与 Python 不一致）
    expect(parsed.fileHeader).toBe("\n\n# 标题\n正文。");
    expect(parsed.fileHeader.startsWith("\n\n#")).toBe(true);
    // 尾部空白已去除
    expect(parsed.fileHeader.endsWith("正文。")).toBe(true);
  });

  it("无 @id 文件的 fileHeader 同样保留前导空行、仅去尾部空白", () => {
    const parsed = parseText("\n\n# 标题\n正文。\n\n\n", "plain-lead.md");
    expect(parsed.chunks).toEqual([]);
    expect(parsed.fileHeader).toBe("\n\n# 标题\n正文。");
  });

  // [:TEST 1] Chunk.content 含 @id 注释行（Python lines[line_idx:end_idx+1]），尾部空行已去除
  it("Chunk.content 含 @id 注释行本身，且无尾部空行", () => {
    const text = [
      "<!-- @id:[PRD]-content_shape -->", // 1
      "正文。", // 2
      "", // 3
      "", // 4
      "<!-- @id:[PRD]-next_chunk -->", // 5
      "乙。", // 6
    ].join("\n");
    const parsed = parseText(text, "shape.md");
    const first = at(parsed.chunks, 0, "chunks");

    // @id 行留在 content 内：两版对同一 chunk 取到同一段文本
    expect(first.content).toContain("<!-- @id:[PRD]-content_shape -->");
    expect(first.content.startsWith("<!-- @id:[PRD]-content_shape -->")).toBe(true);
    // 尾部空行不计入 content（endLine 亦收在正文末行）
    expect(first.content).toBe("<!-- @id:[PRD]-content_shape -->\n正文。");
    expect(first.endLine).toBe(2);
    // 区间不含下一个 chunk 的任何内容
    expect(first.content).not.toContain("next_chunk");
    expect(first.content).not.toContain("乙。");
  });

  it("单行 chunk（仅 @id 行）：content 即该行本身，无尾部换行", () => {
    const chunk = at(parseText("<!-- @id:[PRD]-id_only -->", "only.md").chunks, 0, "chunks");
    expect(chunk.content).toBe("<!-- @id:[PRD]-id_only -->");
    expect(chunk.startLine).toBe(1);
    expect(chunk.endLine).toBe(1);
    // 无标题行：heading 回退为 id、level 为 0
    expect(chunk.heading).toBe("[PRD]-id_only");
    expect(chunk.level).toBe(0);
  });

  it("chunk 起止行号覆盖整段区间（含 @id 注释行本身）", () => {
    const text = [
      "<!-- @id:[TDD]-first -->", // 1
      "第一段。", // 2
      "<!-- @id:[TDD]-second -->", // 3
      "第二段。", // 4
    ].join("\n");
    const parsed = parseText(text, "lines.md");
    const first = at(parsed.chunks, 0, "chunks");
    const second = at(parsed.chunks, 1, "chunks");
    expect(first.startLine).toBe(1);
    expect(first.endLine).toBe(2);
    expect(second.startLine).toBe(3);
    expect(second.endLine).toBe(4);
  });
});

// ---------------------------------------------------------------------------
// chunk_parser 围栏
// ---------------------------------------------------------------------------

describe("chunk_parser 围栏", () => {
  // [:TEST 1] 围栏内示例 @id 被屏蔽
  it("围栏内 @id/@ref 屏蔽，作为普通文本保留在 chunk 内容中", () => {
    // 以行数组书写围栏定界，避免模板字符串自嵌套
    const text = [
      "<!-- @id:[FSD]-doc -->", // 1
      "正文。", // 2
      "```", // 3
      "<!-- @id:[PRD]-example -->", // 4
      "<!-- @ref:fsd/[FSD]-doc#[FSD]-doc:schemas rel:decomposes -->", // 5
      "示例内容", // 6
      "```", // 7
      "尾部。", // 8
    ].join("\n");
    const parsed = parseText(text, "fence.md");

    expect(parsed.chunks).toHaveLength(1);
    const chunk = at(parsed.chunks, 0, "chunks");
    expect(chunk.id).toBe("[FSD]-doc");
    expect(chunk.content).toContain("<!-- @id:[PRD]-example -->");
    expect(chunk.content).toContain("示例内容");
    expect(chunk.content).toContain("尾部。");
    // 围栏内标记不产生 ref 记录
    expect(parsed.refs).toEqual([]);
  });

  it("围栏未闭合：容忍，按文本结束处理且不报错", () => {
    const text = [
      "<!-- @id:[TDD]-open_fence -->",
      "开头。",
      "```",
      "<!-- @id:[PRD]-hidden -->",
      "仍在围栏内。",
    ].join("\n");

    const caught = catchError(() => parseText(text, "unclosed.md"));
    expect(caught).toBeUndefined();

    const parsed = parseText(text, "unclosed.md");
    expect(parsed.chunks).toHaveLength(1);
    const chunk = at(parsed.chunks, 0, "chunks");
    expect(chunk.content).toContain("<!-- @id:[PRD]-hidden -->");
    expect(chunk.content).toContain("仍在围栏内。");
  });

  it("围栏关闭后标记重新生效：围栏后 @id 正常定界", () => {
    const text = [
      "<!-- @id:[TDD]-before -->", // 1
      "```", // 2
      "<!-- @id:[PRD]-masked -->", // 3
      "```", // 4
      "<!-- @id:[TDD]-after -->", // 5
      "正文。", // 6
    ].join("\n");
    const parsed = parseText(text, "toggle.md");
    expect(parsed.chunks.map((c: Chunk) => c.id)).toEqual([
      "[TDD]-before",
      "[TDD]-after",
    ]);
    expect(at(parsed.chunks, 0, "chunks").content).toContain("<!-- @id:[PRD]-masked -->");
  });
});

// ---------------------------------------------------------------------------
// chunk_parser id 形态
// ---------------------------------------------------------------------------

describe("chunk_parser id 形态", () => {
  const LEGAL_IDS = [
    "[PRD]-ait-core",
    "[PRD]-a",
    "[FSD]-ait-core-doc_model",
    "[FSD]-x-y_z-1",
    "[TDD]-chunk_parser",
    "[TDD]-doc_model_tests",
    "[PRD]-ait-core:chunk_versioning",
    "[FSD]-ait-core-doc_model:chunk_parser",
    // 内部 split 保留大写 :TEST
    "[FSD]-ait-core-doc_model:TEST",
    "[TDD]-doc_model_tests:TEST",
  ] as const;

  it.each(LEGAL_IDS)("合法 id 通过：%s", (id) => {
    expect(isLegalChunkId(id)).toBe(true);
    const parsed = parseText(`<!-- @id:${id} -->\n内容。`, "ids.md");
    expect(parsed.chunks).toHaveLength(1);
    expect(at(parsed.chunks, 0, "chunks").id).toBe(id);
  });

  const ILLEGAL_IDS = [
    "[XXX]-foo", // 错误前缀
    "[prd]-foo", // 小写前缀
    "PRD-foo", // 缺方括号
    "[PRD]-", // 空名称
    "[PRD]-Foo", // 名称含大写
    "[PRD]-foo.bar", // 名称含非法字符
    "[PRD]-foo:bar:baz", // 两段 split
    "[PRD]-foo:", // split 名为空
  ] as const;

  // [:TEST 2] 非法 id 报含文件与行号的结构化错误，不静默容错
  it.each(ILLEGAL_IDS)("非法 id 拒绝（含文件与行号）：%s", (id) => {
    const text = ["# 头部", "", `<!-- @id:${id} -->`, "内容。"].join("\n");
    const err = expectChunkParseError(() => parseText(text, "bad/ids.md"), `非法 id ${id}`);

    expect(err.code).toBe("CHUNK_PARSE_ERROR");
    expect(err.file).toBe("bad/ids.md");
    expect(err.line).toBe(3);
    // 错误信息须给出可定位的描述，不静默容错
    expect(err.message).toContain("id");
    expect(err.message.length).toBeGreaterThan(0);
    expect(isLegalChunkId(id)).toBe(false);
  });

  it("@id 行尾有多余文本：整行不匹配 id 注释形态，视为普通内容行", () => {
    // 行内 id 形态 `[^\s>]+?` 吃掉 `[PRD]-foo` 后遇空格无法闭合，故整行不是 @id 注释
    const text = [
      "<!-- @id:[PRD]-ok -->",
      "内容。",
      "<!-- @id:[PRD]-foo bar -->",
    ].join("\n");
    const parsed = parseText(text, "tail.md");
    expect(parsed.chunks).toHaveLength(1);
    expect(at(parsed.chunks, 0, "chunks").id).toBe("[PRD]-ok");
    expect(at(parsed.chunks, 0, "chunks").content).toContain("<!-- @id:[PRD]-foo bar -->");
  });

  it("非法 id 的行号反映其真实位置（非固定首行）", () => {
    const text = [
      "<!-- @id:[PRD]-ok -->",
      "内容。",
      "",
      "<!-- @id:[XXX]-bad -->",
    ].join("\n");
    const err = expectChunkParseError(() => parseText(text, "late.md"), "非法 id 行号");
    expect(err.file).toBe("late.md");
    expect(err.line).toBe(4);
  });

  it("重复 chunk id 拒绝：错误含重复行号与首个出现行号", () => {
    const text = [
      "<!-- @id:[PRD]-dup -->", // 1
      "甲。", // 2
      "<!-- @id:[PRD]-dup -->", // 3
      "乙。", // 4
    ].join("\n");
    const err = expectChunkParseError(() => parseText(text, "dup.md"), "重复 id");
    expect(err.code).toBe("CHUNK_PARSE_ERROR");
    expect(err.file).toBe("dup.md");
    // 报重复出现处
    expect(err.line).toBe(3);
    // message 说明首个出现行号
    expect(err.message).toContain("1");
  });

  it("同一文件不同 id 不误判为重复", () => {
    const text = [
      "<!-- @id:[PRD]-one -->",
      "甲。",
      "<!-- @id:[PRD]-two -->",
      "乙。",
    ].join("\n");
    expect(() => parseText(text, "twice.md")).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// chunk_parser refs
// ---------------------------------------------------------------------------

describe("chunk_parser refs", () => {
  it("@ref/@extract 记录 kind/raw/line，不建边", () => {
    const text = [
      "<!-- @id:[PRD]-refs-demo -->", // 1
      "内容。", // 2
      "<!-- @ref:fsd/[FSD]-ait-core-doc_model#[FSD]-ait-core-doc_model rel:derives -->", // 3
      "<!-- @extract:dynamic/schema#[PRD]-refs-demo -->", // 4
    ].join("\n");
    const parsed = parseText(text, "refs.md");

    expect(parsed.chunks).toHaveLength(1);
    expect(parsed.refs).toHaveLength(2);

    const ref = at(parsed.refs, 0, "refs");
    expect(ref.kind).toBe("ref");
    expect(ref.line).toBe(3);
    expect(ref.raw).toContain("@ref:");
    expect(ref.raw).toContain("[FSD]-ait-core-doc_model");

    const extract = at(parsed.refs, 1, "refs");
    expect(extract.kind).toBe("extract");
    expect(extract.line).toBe(4);
    expect(extract.raw).toContain("@extract:");
  });

  it("@ref 记录不进入 content 剥离逻辑（作为普通正文保留）", () => {
    const text = [
      "<!-- @id:[PRD]-keep -->",
      "<!-- @ref:fsd/[FSD]-a#[FSD]-a rel:derives -->",
      "正文。",
    ].join("\n");
    const parsed = parseText(text, "keep.md");
    const chunk = at(parsed.chunks, 0, "chunks");
    expect(chunk.content).toContain("@ref:");
    expect(chunk.content).toContain("正文。");
  });

  it("文首（chunk 之外）的 @ref 不归属任何 chunk", () => {
    const text = [
      "<!-- @ref:fsd/[FSD]-a#[FSD]-a rel:derives -->",
      "<!-- @id:[PRD]-root -->",
      "正文。",
    ].join("\n");
    const parsed = parseText(text, "header-ref.md");
    expect(parsed.chunks).toHaveLength(1);
    // 文件头区的 @ref 不计入 chunk 的 refs 归属（解析层不建边，也不归属）
    expect(parsed.refs.every((r) => r.kind === "ref")).toBe(true);
  });

  it("空 refs：无 @ref/@extract 时为空数组", () => {
    const parsed = parseText("<!-- @id:[PRD]-plain -->\n正文。", "plain.md");
    expect(parsed.refs).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// chunk_parser 摘要（@summary / @prd-no-impl 元注释）
// ---------------------------------------------------------------------------

describe("chunk_parser 摘要", () => {
  // [:TEST 3] summary 无注释即 null，不得由首行/标题派生
  it("① 无 @summary 的 chunk：summary === null，且不等于首行文本", () => {
    const text = [
      "<!-- @id:[PRD]-no_summary -->",
      "## 这是标题行",
      "正文内容。",
    ].join("\n");
    const parsed = parseText(text, "no-summary.md");
    const chunk = at(parsed.chunks, 0, "chunks");

    expect(chunk.summary).toBeNull();
    // 显式锁死"不派生"：不得回退为标题或首行
    expect(chunk.summary).not.toBe("## 这是标题行");
    expect(chunk.summary).not.toBe("这是标题行");
    expect(chunk.heading).toBe("这是标题行");
  });

  it("① 正文首行非空但仍无 @summary：summary 仍为 null", () => {
    const parsed = parseText(
      "<!-- @id:[TDD]-body_only -->\n这是一句很长的正文首行，绝不应被当作摘要。",
      "body.md",
    );
    expect(at(parsed.chunks, 0, "chunks").summary).toBeNull();
  });

  // [:TEST 3] @summary 取 trim 后文本且注释行不出现在 content
  it("② @summary 取值 trim 且行被剥离出 content", () => {
    const text = [
      "<!-- @id:[PRD]-with_summary -->",
      "<!-- @summary:   摘要文本   -->",
      "## 标题",
      "正文内容。",
    ].join("\n");
    const parsed = parseText(text, "summary.md");
    const chunk = at(parsed.chunks, 0, "chunks");

    expect(chunk.summary).toBe("摘要文本");
    expect(chunk.content).not.toContain("@summary");
    expect(chunk.content).not.toContain("摘要文本");
    expect(chunk.content).toContain("## 标题");
    expect(chunk.content).toContain("正文内容。");
  });

  it("② 剥离 @summary 时连同其后紧邻的一个空行", () => {
    const text = [
      "<!-- @id:[PRD]-strip_blank -->",
      "<!-- @summary: 摘要 -->",
      "",
      "正文。",
    ].join("\n");
    const parsed = parseText(text, "strip.md");
    const chunk = at(parsed.chunks, 0, "chunks");
    expect(chunk.summary).toBe("摘要");
    expect(chunk.content).not.toContain("@summary");
    // @summary 行与其后紧邻的一个空行一并剥离：区间内只余 @id 行与正文
    expect(chunk.content).toBe("<!-- @id:[PRD]-strip_blank -->\n\n正文。");
    expect(chunk.content.endsWith("正文。")).toBe(true);
  });

  // [:TEST 3] 多条 @summary 取末条
  it("③ 一 chunk 内多条 @summary：取最后一条", () => {
    const text = [
      "<!-- @id:[PRD]-multi_summary -->",
      "<!-- @summary: 第一条 -->",
      "正文。",
      "<!-- @summary: 最后一条 -->",
    ].join("\n");
    const parsed = parseText(text, "multi.md");
    const chunk = at(parsed.chunks, 0, "chunks");
    expect(chunk.summary).toBe("最后一条");
    expect(chunk.content).not.toContain("@summary");
  });

  it("③ 末条 @summary 随 chunk 边界收敛：不跨 chunk 取用", () => {
    const text = [
      "<!-- @id:[PRD]-first -->",
      "<!-- @summary: 甲的摘要 -->",
      "甲。",
      "<!-- @id:[PRD]-second -->",
      "乙。",
    ].join("\n");
    const parsed = parseText(text, "boundary.md");
    expect(at(parsed.chunks, 0, "chunks").summary).toBe("甲的摘要");
    expect(at(parsed.chunks, 1, "chunks").summary).toBeNull();
  });

  it("④ 围栏内 @summary 不生效：summary 仍为 null 且该行保留在 content", () => {
    const text = [
      "<!-- @id:[TDD]-fenced_summary -->", // 1
      "正文。", // 2
      "```", // 3
      "<!-- @summary: 围栏内的假摘要 -->", // 4
      "```", // 5
    ].join("\n");
    const parsed = parseText(text, "fenced-summary.md");
    const chunk = at(parsed.chunks, 0, "chunks");

    expect(chunk.summary).toBeNull();
    // 围栏内行不参与匹配、不参与剥离，原样保留
    expect(chunk.content).toContain("<!-- @summary: 围栏内的假摘要 -->");
  });

  it("@summary: 后为空不匹配该行形态 → summary 为 null（不是空字符串）", () => {
    const text = [
      "<!-- @id:[PRD]-empty_summary -->",
      "<!-- @summary: -->",
      "正文。",
    ].join("\n");
    const parsed = parseText(text, "empty-summary.md");
    expect(at(parsed.chunks, 0, "chunks").summary).toBeNull();
  });

  it("@summary 行必须独占一行：行尾多余文本不匹配", () => {
    const text = [
      "<!-- @id:[PRD]-inline_summary -->",
      "<!-- @summary: 摘要 --> 尾随文本",
      "正文。",
    ].join("\n");
    const parsed = parseText(text, "inline-summary.md");
    expect(at(parsed.chunks, 0, "chunks").summary).toBeNull();
  });

  // [:TEST 3] 元注释标记名以 Python 为准：`@prd-no-impl`
  it("⑤ @prd-no-impl 置 noImpl 且该行被剥离", () => {
    const text = [
      "<!-- @id:[PRD]-no_impl -->",
      "<!-- @prd-no-impl -->",
      "正文。",
    ].join("\n");
    const parsed = parseText(text, "noimpl.md");
    const chunk = at(parsed.chunks, 0, "chunks");

    expect(chunk.noImpl).toBe(true);
    expect(chunk.content).not.toContain("@prd-no-impl");
    expect(chunk.content).toContain("正文。");
  });

  it("⑤ @prd-no-impl 剥离时连同其后紧邻的一个空行", () => {
    const text = [
      "<!-- @id:[PRD]-noimpl_blank -->",
      "<!-- @prd-no-impl -->",
      "",
      "正文。",
    ].join("\n");
    const chunk = at(parseText(text, "noimpl-blank.md").chunks, 0, "chunks");
    expect(chunk.noImpl).toBe(true);
    expect(chunk.content).not.toContain("@prd-no-impl");
    expect(chunk.content).toBe("<!-- @id:[PRD]-noimpl_blank -->\n\n正文。");
  });

  it("无 @prd-no-impl 的 chunk：noImpl 为 false", () => {
    const parsed = parseText("<!-- @id:[PRD]-normal -->\n正文。", "normal.md");
    expect(at(parsed.chunks, 0, "chunks").noImpl).toBe(false);
  });

  // [:TEST 3] 裸 @no-impl（无 prd- 前缀）Python 不识别：不得为兼容而额外放宽
  it("⑥ 裸 @no-impl 不识别：noImpl 为 false 且该行留在 content", () => {
    const text = [
      "<!-- @id:[PRD]-bare_noimpl -->",
      "<!-- @no-impl -->",
      "正文。",
    ].join("\n");
    const parsed = parseText(text, "bare-noimpl.md");
    const chunk = at(parsed.chunks, 0, "chunks");

    expect(chunk.noImpl).toBe(false);
    // 不属元注释：原样保留在 content
    expect(chunk.content).toContain("<!-- @no-impl -->");
    expect(chunk.content).toContain("正文。");
  });

  it("围栏内 @prd-no-impl 不生效且保留在 content", () => {
    const text = [
      "<!-- @id:[PRD]-fenced_noimpl -->",
      "```",
      "<!-- @prd-no-impl -->",
      "```",
      "正文。",
    ].join("\n");
    const parsed = parseText(text, "fenced-noimpl.md");
    const chunk = at(parsed.chunks, 0, "chunks");
    expect(chunk.noImpl).toBe(false);
    expect(chunk.content).toContain("<!-- @prd-no-impl -->");
  });

  it("@summary 与 @prd-no-impl 并存：两者各自生效、均被剥离", () => {
    const text = [
      "<!-- @id:[PRD]-both_meta -->",
      "<!-- @summary: 并存摘要 -->",
      "",
      "<!-- @prd-no-impl -->",
      "正文。",
    ].join("\n");
    const parsed = parseText(text, "both.md");
    const chunk = at(parsed.chunks, 0, "chunks");
    expect(chunk.summary).toBe("并存摘要");
    expect(chunk.noImpl).toBe(true);
    expect(chunk.content).not.toContain("@summary");
    expect(chunk.content).not.toContain("@prd-no-impl");
    expect(chunk.content).toContain("正文。");
  });
});

// ---------------------------------------------------------------------------
// chunk_parser 确定性
// ---------------------------------------------------------------------------

describe("chunk_parser 确定性", () => {
  it("同一文本两次解析深度相等", () => {
    const text = [
      "# 头部",
      "<!-- @id:[PRD]-det -->",
      "<!-- @summary: 摘要 -->",
      "## 标题",
      "内容。",
      "```",
      "<!-- @id:[FSD]-fenced -->",
      "```",
      "<!-- @ref:fsd/[FSD]-det#[FSD]-det:two rel:decomposes -->",
      "<!-- @id:[FSD]-det-two:TEST -->", // 10
      "第二段。", // 11
      "<!-- @prd-no-impl -->", // 12
    ].join("\n");
    const first = parseText(text, "det.md");
    const second = parseText(text, "det.md");
    expect(second).toEqual(first);
  });

  it("同一文本解析两次：chunk 数与 refs 数稳定且互不共享引用", () => {
    const text = "<!-- @id:[PRD]-share -->\n正文。";
    const first = parseText(text, "share.md");
    const second = parseText(text, "share.md");
    expect(second.chunks).toHaveLength(first.chunks.length);
    first.chunks[0]!.content = "被改写";
    expect(at(second.chunks, 0, "chunks").content).toContain("正文。");
  });
});

// ---------------------------------------------------------------------------
// schemas 当前形态
// ---------------------------------------------------------------------------

describe("schemas 当前形态", () => {
  // [:TEST 4] 每个持久化 schema 的当前形态样本通过；归一后仍有未知字段即拒绝并按字段路径报告
  for (const c of CURRENT_SHAPE_CASES) {
    it(`${c.name}：Python 当前形态样本通过、未知字段 ${c.unknownField} 拒绝且报字段路径`, () => {
      const valid = c.schema.safeParse(c.valid);
      if (!valid.success) {
        throw new Error(
          `${c.name} 当前形态样本被拒：${valid.error.issues
            .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
            .join(" | ")}`,
        );
      }
      expect(valid.success).toBe(true);

      const polluted = { ...(c.valid as Record<string, unknown>), [c.unknownField]: 1 };
      const rejected = c.schema.safeParse(polluted);
      expect(rejected.success).toBe(false);
      if (rejected.success) {
        return;
      }
      expect(unknownFieldPaths(rejected.error)).toContain(c.unknownField);
    });
  }

  it("嵌套未知字段报完整路径（chunks.0.<field>）", () => {
    const polluted = {
      ...MIN_BASELINE_INDEX,
      chunks: [{ ...MIN_BASELINE_INDEX.chunks[0], bogus_nested: true }],
    };
    const result = BaselineIndexSchema.safeParse(polluted);
    expect(result.success).toBe(false);
    if (result.success) {
      return;
    }
    expect(unknownFieldPaths(result.error)).toContain("chunks.0.bogus_nested");
  });

  it("枚举别名：Action/State/ChangeType/VersionPhase 合法取值通过、枚举外拒绝", () => {
    for (const value of ["add", "modify", "delete"]) {
      expect(ActionSchema.safeParse(value).success).toBe(true);
    }
    expect(ActionSchema.safeParse("remove").success).toBe(false);

    for (const value of ["working", "staged", "committed"]) {
      expect(StateSchema.safeParse(value).success).toBe(true);
    }
    expect(StateSchema.safeParse("merged").success).toBe(false);

    for (const value of ["ADD", "MODIFY", "DELETE"]) {
      expect(ChangeTypeSchema.safeParse(value).success).toBe(true);
    }
    expect(ChangeTypeSchema.safeParse("add").success).toBe(false);

    // 当前流程取值
    for (const phase of [
      "empty",
      "prd-creating",
      "prd-confirm",
      "fsd-creating",
      "fsd-confirm",
      "tdd-creating",
      "tdd-confirm",
      "merged",
    ]) {
      expect(VersionPhaseSchema.safeParse(phase).success).toBe(true);
    }
    // legacy phase 可读
    for (const phase of ["prd_locked", "impl_locked", "coding"]) {
      expect(VersionPhaseSchema.safeParse(phase).success).toBe(true);
    }
    expect(VersionPhaseSchema.safeParse("done").success).toBe(false);
  });

  // [:TEST 4] 合法数据往返 dump/load 语义一致
  it("BaselineIndex dump→load 语义一致", () => {
    withTempDir((dir) => {
      const path = join(dir, "chunks-index.yaml");
      const model = BaselineIndexSchema.parse(MIN_BASELINE_INDEX) as BaselineIndex;
      writeFileSync(path, dumpModel(model), "utf-8");
      expect(loadModel(path, BaselineIndexSchema)).toEqual(model);
    });
  });

  it("VersionIndex dump→load 语义一致", () => {
    withTempDir((dir) => {
      const path = join(dir, "chunks-index-v2.10.yaml");
      const model = VersionIndexSchema.parse(MIN_VERSION_INDEX) as VersionIndex;
      writeFileSync(path, dumpModel(model), "utf-8");
      expect(loadModel(path, VersionIndexSchema)).toEqual(model);
    });
  });

  it("SpecGraph dump→load 语义一致", () => {
    withTempDir((dir) => {
      const path = join(dir, "specgraph.yaml");
      const model = SpecGraphSchema.parse(MIN_SPEC_GRAPH) as SpecGraph;
      writeFileSync(path, dumpModel(model), "utf-8");
      expect(loadModel(path, SpecGraphSchema)).toEqual(model);
    });
  });

  it("VersionMeta dump→load 语义一致", () => {
    withTempDir((dir) => {
      const versionsDir = join(dir, "versions");
      mkdirSync(versionsDir, { recursive: true });
      const path = join(versionsDir, "v3.5.yaml");
      const model = VersionMetaSchema.parse(MIN_VERSION_META) as VersionMeta;
      writeFileSync(path, dumpModel(model), "utf-8");
      expect(loadModel(path, VersionMetaSchema)).toEqual(model);
    });
  });

  it("ChangeRecord dump→load 语义一致", () => {
    withTempDir((dir) => {
      const path = join(dir, "chg-1000.yaml");
      const model = ChangeRecordSchema.parse(MIN_CHANGE_RECORD) as ChangeRecord;
      writeFileSync(path, dumpModel(model), "utf-8");
      expect(loadModel(path, ChangeRecordSchema)).toEqual(model);
    });
  });

  it("往返后未知字段仍被拒绝（严格模式在读侧保持）", () => {
    withTempDir((dir) => {
      const path = join(dir, "chunks-index.yaml");
      writeFileSync(path, `${dumpModel(MIN_BASELINE_INDEX)}__drift: 1\n`, "utf-8");
      expect(() => loadModel(path, BaselineIndexSchema)).toThrow();
    });
  });
});

// ---------------------------------------------------------------------------
// schemas 历史形态归一
// ---------------------------------------------------------------------------

describe("schemas 历史形态归一", () => {
  // [:TEST 7] Python 早期形态（缺后期字段）归一后与 Python 默认值语义一致

  it("版本元数据缺 docs_commit/code_base/code_result/confirmed_plan/revert_anchor/recovery_journal/historical_anchor_repairs（Python v2.3 形态）", () => {
    // Python v2.3 dump：仅到 prd_locked/impl_locked，后期字段尚未引入
    const legacy = {
      version: "v2.3",
      created_at: "2026-06-27T07:17:25.748980+00:00",
      merged_at: "2026-06-27T07:21:06.544981+00:00",
      owner: "system",
      changes: ["chg-001"],
      dependencies: { based_on: null, conflicts_with: [], merge_after: [] },
      snapshot: "snapshots/v2.3/",
      phase: "merged",
      title: null,
      prd_locked: false,
      impl_locked: false,
    };

    const parsed = VersionMetaSchema.parse(legacy) as VersionMeta;
    expect(parsed.version).toBe("v2.3");
    expect(parsed.docs_commit).toBeNull();
    expect(parsed.code_base).toBeNull();
    expect(parsed.code_result).toBeNull();
    expect(parsed.confirmed_plan).toBeNull();
    expect(parsed.revert_anchor).toBeNull();
    expect(parsed.recovery_journal).toBeNull();
    expect(parsed.historical_anchor_repairs).toEqual([]);
    // 与"补齐 Python 默认值后的对象"整体一致
    expect(parsed).toEqual({
      ...legacy,
      docs_commit: null,
      code_base: null,
      code_result: null,
      confirmed_plan: null,
      revert_anchor: null,
      recovery_journal: null,
      historical_anchor_repairs: [],
      generation: null,
    });
  });

  it("版本元数据 recovery_journal 显式为 null（Python 当前形态的空值写法）", () => {
    const parsed = VersionMetaSchema.parse(MIN_VERSION_META) as VersionMeta;
    expect(parsed.recovery_journal).toBeNull();
    expect(parsed.confirmed_plan).not.toBeNull();
    expect(parsed.revert_anchor).not.toBeNull();
  });

  it("版本元数据字段级 null 与缺省等价（可空字段显式 null）", () => {
    const withNulls = VersionMetaSchema.parse({
      version: "v0.1",
      created_at: ISO,
      merged_at: null,
      snapshot: null,
      title: null,
      docs_commit: null,
      code_base: null,
      code_result: null,
      confirmed_plan: null,
      revert_anchor: null,
      recovery_journal: null,
    }) as VersionMeta;
    const withOmissions = VersionMetaSchema.parse({
      version: "v0.1",
      created_at: ISO,
    }) as VersionMeta;
    expect(withNulls).toEqual(withOmissions);
    expect(withNulls.owner).toBe("system");
    expect(withNulls.phase).toBe("empty");
    expect(withNulls.prd_locked).toBe(false);
    expect(withNulls.impl_locked).toBe(false);
    expect(withNulls.changes).toEqual([]);
    expect(withNulls.dependencies).toEqual({
      based_on: null,
      conflicts_with: [],
      merge_after: [],
    });
  });

  it("变更记录缺 discussion_usage（早期 Python 形态）补 null", () => {
    const legacy = {
      id: "chg-001",
      version: "v2.3",
      type: "MODIFY",
      target: "prd/[PRD]-ait#[PRD]-ait",
      author: "system",
      date: "2026-06-27T07:21:04.540179+00:00",
      message: "ait v2.3 baseline as-built",
      base_hash: null,
      base_content: "旧内容",
      new_content: "新内容",
    };

    const parsed = ChangeRecordSchema.parse(legacy) as ChangeRecord;
    expect(parsed.discussion_usage).toBeNull();
    expect(parsed).toEqual({ ...legacy, discussion_usage: null });
  });

  it("变更记录 type 旧取值写法归一为大写（modify/add/delete）", () => {
    const cases: Array<[string, string]> = [
      ["modify", "MODIFY"],
      ["Modify", "MODIFY"],
      ["add", "ADD"],
      ["delete", "DELETE"],
      ["DELETE", "DELETE"],
    ];
    for (const [input, expected] of cases) {
      const parsed = ChangeRecordSchema.parse({
        ...MIN_CHANGE_RECORD,
        type: input,
      }) as ChangeRecord;
      expect(parsed.type, `type=${input}`).toBe(expected);
    }
  });

  it("变更记录缺 author 补 Python 默认值 system", () => {
    const { author: _omitted, ...rest } = MIN_CHANGE_RECORD;
    const parsed = ChangeRecordSchema.parse(rest) as ChangeRecord;
    expect(parsed.author).toBe("system");
  });

  it("关系图节点 metadata: null 视同 {}，节点缺可选字段补默认值（早期 Python 形态）", () => {
    const legacySpec = {
      uri: "spec:fsd:baseline:[FSD]-ait-core",
      chunk_id: "[FSD]-ait-core",
      metadata: null,
    };
    const parsedSpec = SpecSchema.parse(legacySpec);
    expect(parsedSpec.metadata).toEqual({});
    expect(parsedSpec.title).toBe("");
    expect(parsedSpec.type).toBe("other");
    expect(parsedSpec.version).toBe("baseline");
    expect(parsedSpec.file).toBe("");
  });

  it("关系图边缺 weight 补 1.0；weight 为数字字符串归一为数字", () => {
    const noWeight = EdgeSchema.parse({ src: "a", dst: "b" });
    expect(noWeight.weight).toBe(1);
    expect(noWeight.rel).toBe("related");
    expect(noWeight.metadata).toEqual({});

    const legacyWeight = EdgeSchema.parse({ src: "a", dst: "b", weight: "2.5" });
    expect(legacyWeight.weight).toBe(2.5);
  });

  it("关系图整体缺 version/updated 补默认值，specs/edges 缺省为空数组", () => {
    const parsed = SpecGraphSchema.parse({});
    expect(parsed.version).toBe(1);
    expect(parsed.updated).toBeNull();
    expect(parsed.specs).toEqual([]);
    expect(parsed.edges).toEqual([]);
  });

  it("基线索引缺 updated/summary/metadata 补默认值（早期 Python 形态）", () => {
    const legacy = {
      chunks: [
        { id: "[FSD]-ait-core", file: "fsd/[FSD]-ait-core", heading: "根", level: 2 },
      ],
    };
    const parsed = BaselineIndexSchema.parse(legacy) as BaselineIndex;
    expect(parsed.version).toBe(1);
    expect(parsed.scope).toBe("global");
    expect(parsed.updated).toBeNull();
    const entry = at(parsed.chunks, 0, "chunks");
    expect(entry.summary).toBeNull();
    expect(entry.metadata).toEqual({});
  });

  it("版本索引缺 based_on_hash/commits/stats 补默认值", () => {
    const legacy = { version_name: "v0.1", chunks: [] };
    const parsed = VersionIndexSchema.parse(legacy) as VersionIndex;
    expect(parsed.version).toBe(1);
    expect(parsed.scope).toBe("version");
    expect(parsed.based_on_hash).toBeNull();
    expect(parsed.status).toBe("developing");
    expect(parsed.commits).toEqual([]);
    expect(parsed.stats).toEqual({
      total_chunks: 0,
      by_action: {},
      by_state: {},
      tasks_summary: {},
    });
  });

  it("版本 chunk 条目缺可选字段（action=delete 形态）补默认值", () => {
    const legacy = {
      id: "[PRD]-ait-core",
      file: null,
      heading: null,
      level: null,
      action: "delete",
      state: "committed",
    };
    const parsed = VersionChunkEntrySchema.parse(legacy) as VersionChunkEntry;
    expect(parsed.commit_id).toBeNull();
    expect(parsed.overrides).toBeNull();
    expect(parsed.amends).toBeNull();
    expect(parsed.insert_after).toBeNull();
    expect(parsed.base_hash).toBeNull();
    expect(parsed.source_req).toBeNull();
    expect(parsed.discussion_usage).toBeNull();
    expect(parsed.summary).toBeNull();
    expect(parsed.metadata).toEqual({});
  });

  it("时间字段接受 YAML 的 Date 对象与 ISO 字符串，统一输出 ISO 字符串", () => {
    const fromDate = ChangeRecordSchema.parse({
      ...MIN_CHANGE_RECORD,
      date: new Date("2026-10-02T10:23:41.952Z"),
    }) as ChangeRecord;
    expect(typeof fromDate.date).toBe("string");
    expect(fromDate.date.startsWith("2026-10-02T10:23:41")).toBe(true);

    const fromString = ChangeRecordSchema.parse({
      ...MIN_CHANGE_RECORD,
      date: "2026-10-02T10:23:41.952192+00:00",
    }) as ChangeRecord;
    expect(fromString.date).toBe("2026-10-02T10:23:41.952192+00:00");
  });
});

// ---------------------------------------------------------------------------
// schemas 约束
// ---------------------------------------------------------------------------

describe("schemas 约束", () => {
  // [:TEST 6] summary 120 通过、121 拒绝
  it("summary 120 字通过（VersionChunkEntry / BaselineChunkEntry / ChangeRecord）", () => {
    const summary = "x".repeat(120);
    expect(
      VersionChunkEntrySchema.safeParse({
        ...at(MIN_VERSION_INDEX.chunks, 0, "chunks"),
        summary,
      }).success,
    ).toBe(true);
    expect(
      BaselineChunkEntrySchema.safeParse({
        ...at(MIN_BASELINE_INDEX.chunks, 0, "chunks"),
        summary,
      }).success,
    ).toBe(true);
  });

  it("summary 121 字拒绝", () => {
    const summary = "x".repeat(121);
    expect(
      VersionChunkEntrySchema.safeParse({
        ...at(MIN_VERSION_INDEX.chunks, 0, "chunks"),
        summary,
      }).success,
    ).toBe(false);
    expect(
      BaselineChunkEntrySchema.safeParse({
        ...at(MIN_BASELINE_INDEX.chunks, 0, "chunks"),
        summary,
      }).success,
    ).toBe(false);
  });

  it("DiscussionUsage：receipt 必带 sha256:<64hex> 摘要", () => {
    expect(DiscussionUsageSchema.safeParse({ mode: "receipt", receipt_digest: DIGEST }).success).toBe(true);
    // 缺摘要
    expect(DiscussionUsageSchema.safeParse({ mode: "receipt" }).success).toBe(false);
    // 摘要格式非法
    expect(
      DiscussionUsageSchema.safeParse({ mode: "receipt", receipt_digest: "sha256:zzzz" }).success,
    ).toBe(false);
    // 哈希长度不足
    expect(
      DiscussionUsageSchema.safeParse({
        mode: "receipt",
        receipt_digest: `sha256:${"a".repeat(63)}`,
      }).success,
    ).toBe(false);
    // 大写 hex 非法
    expect(
      DiscussionUsageSchema.safeParse({
        mode: "receipt",
        receipt_digest: `sha256:${"A".repeat(64)}`,
      }).success,
    ).toBe(false);
  });

  it("DiscussionUsage：skipped 不带摘要", () => {
    expect(DiscussionUsageSchema.safeParse({ mode: "skipped" }).success).toBe(true);
    expect(DiscussionUsageSchema.safeParse({ mode: "skipped", receipt_digest: null }).success).toBe(true);
    expect(
      DiscussionUsageSchema.safeParse({ mode: "skipped", receipt_digest: DIGEST }).success,
    ).toBe(false);
  });

  it("DiscussionUsage 经 ChangeRecord / VersionChunkEntry 内建生效", () => {
    expect(
      ChangeRecordSchema.safeParse({
        ...MIN_CHANGE_RECORD,
        discussion_usage: { mode: "skipped", receipt_digest: DIGEST },
      }).success,
    ).toBe(false);
    expect(
      VersionChunkEntrySchema.safeParse({
        ...at(MIN_VERSION_INDEX.chunks, 0, "chunks"),
        discussion_usage: { mode: "receipt" },
      }).success,
    ).toBe(false);
    expect(
      VersionChunkEntrySchema.safeParse({
        ...at(MIN_VERSION_INDEX.chunks, 0, "chunks"),
        discussion_usage: { mode: "receipt", receipt_digest: DIGEST },
      }).success,
    ).toBe(true);
  });

  it("ReconciliationOperation：file 必须为相对 posix 路径", () => {
    const base = {
      chunk_id: "[PRD]-ait-core",
      action: "modify",
      new_content: "内容",
    };
    expect(ReconciliationOperationSchema.safeParse({ ...base, file: "prd/[PRD]-ait-core" }).success).toBe(true);
    // 空路径
    expect(ReconciliationOperationSchema.safeParse({ ...base, file: "" }).success).toBe(false);
    // 反斜杠（Windows 分隔符）
    expect(ReconciliationOperationSchema.safeParse({ ...base, file: "prd\\[PRD]-ait-core" }).success).toBe(false);
    // 绝对路径
    expect(ReconciliationOperationSchema.safeParse({ ...base, file: "/prd/[PRD]-ait-core" }).success).toBe(false);
    // 含 .. 段
    expect(ReconciliationOperationSchema.safeParse({ ...base, file: "prd/../secret" }).success).toBe(false);
    // 含 . 段
    expect(ReconciliationOperationSchema.safeParse({ ...base, file: "prd/./a" }).success).toBe(false);
  });

  it("ReconciliationOperation：add/modify 必带非空 new_content，delete 可省", () => {
    const op = {
      file: "prd/[PRD]-ait-core",
      chunk_id: "[PRD]-ait-core",
    };
    expect(ReconciliationOperationSchema.safeParse({ ...op, action: "add", new_content: "内容" }).success).toBe(true);
    expect(ReconciliationOperationSchema.safeParse({ ...op, action: "modify", new_content: "内容" }).success).toBe(true);
    // add 缺 new_content
    expect(ReconciliationOperationSchema.safeParse({ ...op, action: "add" }).success).toBe(false);
    // modify 的 new_content 为空串
    expect(ReconciliationOperationSchema.safeParse({ ...op, action: "modify", new_content: "" }).success).toBe(false);
    // 违例 issue path 指向 new_content
    const result = ReconciliationOperationSchema.safeParse({ ...op, action: "add" });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(issuePaths(result.error)).toContain("new_content");
    }
    // delete 无需 new_content
    expect(ReconciliationOperationSchema.safeParse({ ...op, action: "delete" }).success).toBe(true);
  });

  it("ReconciliationPlan：input_fingerprint 为 64 位小写 hex", () => {
    expect(
      ReconciliationPlanSchema.safeParse({
        operations: [],
        input_fingerprint: FINGERPRINT,
        conflict_policy: "abort",
      }).success,
    ).toBe(true);
    // 大写
    expect(
      ReconciliationPlanSchema.safeParse({
        input_fingerprint: FINGERPRINT.toUpperCase(),
        conflict_policy: "abort",
      }).success,
    ).toBe(false);
    // 位数不足
    expect(
      ReconciliationPlanSchema.safeParse({
        input_fingerprint: FINGERPRINT.slice(0, 63),
        conflict_policy: "abort",
      }).success,
    ).toBe(false);
    // 带前缀
    expect(
      ReconciliationPlanSchema.safeParse({
        input_fingerprint: `sha256:${FINGERPRINT}`,
        conflict_policy: "abort",
      }).success,
    ).toBe(false);
  });

  it("ReconciliationPlan：conflict_policy 取值受限", () => {
    for (const policy of ["abort", "use-version", "use-baseline"]) {
      expect(
        ReconciliationPlanSchema.safeParse({
          input_fingerprint: FINGERPRINT,
          conflict_policy: policy,
        }).success,
      ).toBe(true);
    }
    expect(
      ReconciliationPlanSchema.safeParse({
        input_fingerprint: FINGERPRINT,
        conflict_policy: "use-host",
      }).success,
    ).toBe(false);
  });

  it("RevertAnchor：旧 full ref 与 canonical 短 tag 均可读，分支/路径仍拒绝", () => {
    expect(RevertAnchorSchema.safeParse({ docs_ref: "refs/tags/ait/v3.5" }).success).toBe(true);
    expect(RevertAnchorSchema.safeParse({ docs_ref: "v3.5" }).success).toBe(true);
    expect(RevertAnchorSchema.safeParse({ docs_ref: "ait/v3.5" }).success).toBe(false);
    expect(RevertAnchorSchema.safeParse({ docs_ref: "refs/heads/main" }).success).toBe(false);
    expect(RevertAnchorSchema.parse({ docs_ref: "refs/tags/v1" }).code_result).toBeNull();
  });

  it("SpecEvolutionVersionMeta：只接受自身 canonical 短 tag、null docs_commit 与一致代码绑定", () => {
    const codeResult = MIN_VERSION_META.code_result;
    const { recovery_journal: _historicalJournal, ...metadata } = MIN_VERSION_META;
    const current = {
      ...metadata,
      docs_commit: null,
      generation: null,
      revert_anchor: {
        docs_ref: MIN_VERSION_META.version,
        code_result: codeResult,
      },
    };
    expect(SpecEvolutionVersionMetaSchema.parse(current)).toEqual(current);
    expect(VersionMetaSchema.parse(MIN_VERSION_META).revert_anchor?.docs_ref)
      .toBe("refs/tags/ait/v3.5");
    expect(SpecEvolutionVersionMetaSchema.safeParse({
      ...current,
      revert_anchor: null,
    }).success).toBe(true);

    const rejected = [
      { ...current, version: "v03.5", revert_anchor: { ...current.revert_anchor, docs_ref: "v03.5" } },
      { ...current, revert_anchor: { ...current.revert_anchor, docs_ref: "refs/tags/ait/v3.5" } },
      { ...current, revert_anchor: { ...current.revert_anchor, docs_ref: "v3.6" } },
      { ...current, docs_commit: "self-referential-docs-commit" },
      { ...current, revert_anchor: { ...current.revert_anchor, code_result: "other-code-commit" } },
    ];
    for (const value of rejected) {
      expect(SpecEvolutionVersionMetaSchema.safeParse(value).success).toBe(false);
    }
  });

  it("历史 RecoveryJournal 只读形态：phase 取值受限且默认 prepared", () => {
    const minimal = RecoveryJournalSchema.parse({ docs_head: "a", docs_target: "b" });
    expect(minimal.phase).toBe("prepared");
    expect(minimal.host_head).toBeNull();
    expect(minimal.host_target).toBeNull();
    expect(minimal.later_versions).toEqual([]);
    expect(minimal.diagnostic).toBeNull();
    for (const phase of ["prepared", "applying", "compensating", "recovery_pending"]) {
      expect(
        RecoveryJournalSchema.safeParse({ docs_head: "a", docs_target: "b", phase }).success,
      ).toBe(true);
    }
    expect(
      RecoveryJournalSchema.safeParse({ docs_head: "a", docs_target: "b", phase: "done" }).success,
    ).toBe(false);
  });

  it("HistoricalAnchorRepair：verified 默认 true，docs_ref 受限", () => {
    const parsed = HistoricalAnchorRepairSchema.parse({
      version: "v3.0",
      source: "manual",
      docs_ref: "refs/tags/ait/v3.0",
      repaired_at: ISO,
    });
    expect(parsed.verified).toBe(true);
    expect(
      HistoricalAnchorRepairSchema.safeParse({
        version: "v3.0",
        source: "manual",
        docs_ref: "ait/v3.0",
        repaired_at: ISO,
      }).success,
    ).toBe(false);
  });

  it("全部 schema 运行期导出存在", () => {
    const schemas: Record<string, z.ZodType> = {
      ActionSchema,
      StateSchema,
      VersionPhaseSchema,
      ChangeTypeSchema,
      ArtifactScopeSchema,
      ProjectConfigSchema,
      LocalConfigSchema,
      BaselineChunkEntrySchema,
      BaselineIndexSchema,
      DiscussionUsageSchema,
      VersionChunkEntrySchema,
      CommitEntrySchema,
      VersionIndexStatsSchema,
      VersionIndexSchema,
      SpecSchema,
      EdgeSchema,
      SpecGraphSchema,
      GenerationArtifactStateSchema,
      GenerationDeliveryInputSchema,
      StoredGenerationReceiptSchema,
      GenerationDeliveryRecordSchema,
      GenerationStateSchema,
      ReconciliationOperationSchema,
      ReconciliationPlanSchema,
      RevertAnchorSchema,
      SpecEvolutionVersionMetaSchema,
      RecoveryJournalSchema,
      HistoricalAnchorRepairSchema,
      VersionMetaSchema,
      ChangeRecordSchema,
      CoreResultSchema,
    };
    for (const [name, schema] of Object.entries(schemas)) {
      expect(typeof schema.parse, name).toBe("function");
      expect(typeof schema.safeParse, name).toBe("function");
    }
    // 编译期同名类型存在性见证（运行期恒真）
    const typeWitness: [
      Action?,
      State?,
      VersionPhase?,
      ArtifactScope?,
      BaselineIndex?,
      VersionIndex?,
      VersionChunkEntry?,
      VersionMeta?,
      ChangeRecord?,
      SpecGraph?,
      ProjectConfig?,
      LocalConfig?,
      CoreResult?,
      GenerationArtifactState?,
      StoredGenerationReceipt?,
      GenerationReceipt?,
      GenerationDeliveryRecord?,
      GenerationState?,
      GenerationDeliveryInput?,
      GenerationVerification?,
    ] = [];
    expect(typeWitness).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// schemas 生成状态
// ---------------------------------------------------------------------------

describe("schemas 生成状态", () => {
  it.each([
    { name: "版本", state: MIN_GENERATION_STATE, file: "generation-version.yaml" },
    { name: "baseline", state: MIN_BASELINE_GENERATION_STATE, file: "generation-baseline.yaml" },
  ])("$name 交付与回执合法，dump→load 保留全部绑定字段", ({ state, file }) => {
    const parsed = GenerationStateSchema.parse(state);
    expect(parsed).toEqual(state);
    withTempDir((dir) => {
      const path = join(dir, file);
      writeFileSync(path, dumpModel(parsed), "utf-8");
      expect(loadModel(path, GenerationStateSchema)).toEqual(state);
    });
  });

  it("VersionMeta 携带 generation 往返不丢失交付、回执与生成前制品状态", () => {
    const parsed = VersionMetaSchema.parse(MIN_GENERATION_VERSION_META);
    expect(parsed.generation).toEqual(MIN_GENERATION_STATE);
    withTempDir((dir) => {
      const path = join(dir, "version.yaml");
      writeFileSync(path, dumpModel(parsed), "utf-8");
      expect(loadModel(path, VersionMetaSchema)).toEqual(parsed);
    });
  });

  it("无回执交付与空交付列表合法；epoch 必须由写入方提供", () => {
    const delivery = { ...MIN_GENERATION_DELIVERY, receipt: null };
    expect(GenerationDeliveryRecordSchema.parse(delivery)).toEqual(delivery);
    expect(GenerationStateSchema.parse({ epoch: "empty-epoch", deliveries: [] })).toEqual({
      epoch: "empty-epoch", deliveries: [],
    });
    const result = GenerationStateSchema.safeParse({ deliveries: [] });
    expect(result.success).toBe(false);
    if (!result.success) expect(issuePaths(result.error)).toContain("epoch");
  });

  it("Python 历史 VersionMeta 缺 generation 或显式 null 时归一为无交付/回执", () => {
    // Python 历史形态没有 generation；显式 null 也表示未记录生成信息。
    const omitted = VersionMetaSchema.parse(MIN_VERSION_META);
    const explicitNull = VersionMetaSchema.parse({ ...MIN_VERSION_META, generation: null });
    expect(omitted.generation).toBeNull();
    expect(explicitNull).toEqual(omitted);
  });

  it.each([
    { state: "loaded", sha256: GENERATION_HASH },
    { state: "absent", sha256: null },
    { state: "unreadable", sha256: null },
  ])("生成前制品状态 $state 合法", (artifact) => {
    expect(GenerationArtifactStateSchema.parse(artifact)).toEqual(artifact);
    const input = {
      ...MIN_GENERATION_STATE,
      deliveries: [{ ...MIN_GENERATION_DELIVERY, before_artifact: artifact }],
    };
    expect(GenerationStateSchema.parse(input)).toEqual(input);
  });

  it.each([
    { state: "loaded", sha256: null, field: "sha256" },
    { state: "absent", sha256: GENERATION_HASH, field: "sha256" },
    { state: "unreadable", sha256: GENERATION_HASH, field: "sha256" },
    { state: "unknown", sha256: null, field: "state" },
    { state: "loaded", sha256: GENERATION_HASH.toUpperCase(), field: "sha256" },
  ])("非法制品状态 $state/$sha256 拒绝并报告 $field", ({ state, sha256, field }) => {
    const result = GenerationStateSchema.safeParse({
      ...MIN_GENERATION_STATE,
      deliveries: [{ ...MIN_GENERATION_DELIVERY, before_artifact: { state, sha256 } }],
    });
    expect(result.success).toBe(false);
    if (!result.success) expect(issuePaths(result.error)).toContain(
      "deliveries.0.before_artifact." + field,
    );
  });

  it.each(["token_digest", "bundle_sha256", "spec_fingerprint"] as const)(
    "交付 %s 只接受 64 位小写 SHA-256，错误定位到该字段",
    (field) => {
      for (const hash of ["a".repeat(63), "a".repeat(65), "A".repeat(64), "g".repeat(64), DIGEST]) {
        const result = GenerationStateSchema.safeParse({
          ...MIN_GENERATION_STATE,
          deliveries: [{ ...MIN_GENERATION_DELIVERY, [field]: hash, receipt: null }],
        });
        expect(result.success, field + "=" + hash).toBe(false);
        if (!result.success) expect(issuePaths(result.error)).toContain("deliveries.0." + field);
      }
    },
  );

  it.each(["bundle_sha256", "artifact_sha256"] as const)(
    "回执 %s 的非法 hash 拒绝并报告嵌套路径",
    (field) => {
      const result = GenerationStateSchema.safeParse({
        ...MIN_GENERATION_STATE,
        deliveries: [{
          ...MIN_GENERATION_DELIVERY,
          receipt: { ...MIN_GENERATION_RECEIPT, [field]: "not-a-sha256" },
        }],
      });
      expect(result.success).toBe(false);
      if (!result.success) expect(issuePaths(result.error)).toContain("deliveries.0.receipt." + field);
    },
  );

  it.each([
    { field: "version_created_at", path: "deliveries.0.version_created_at" },
    { field: "generated_at", path: "deliveries.0.receipt.generated_at" },
  ])("非法时间 $field 拒绝并报告字段路径", ({ field, path }) => {
    const delivery = field === "version_created_at"
      ? { ...MIN_GENERATION_DELIVERY, version_created_at: "not-a-date" }
      : { ...MIN_GENERATION_DELIVERY, receipt: { ...MIN_GENERATION_RECEIPT, generated_at: "not-a-date" } };
    const result = GenerationStateSchema.safeParse({
      ...MIN_GENERATION_STATE, deliveries: [delivery],
    });
    expect(result.success).toBe(false);
    if (!result.success) expect(issuePaths(result.error)).toContain(path);
  });

  it.each([
    { field: "delivery_id", value: "delivery-other" },
    { field: "version", value: "v0.11" },
    { field: "version", value: null },
    { field: "tdd_root", value: "[TDD]-other" },
    { field: "target_file", value: "src/other.ts" },
    { field: "bundle_sha256", value: ARTIFACT_HASH },
  ])("回执 $field=$value 不匹配交付时拒绝并报告回执字段", ({ field, value }) => {
    const result = GenerationStateSchema.safeParse({
      ...MIN_GENERATION_STATE,
      deliveries: [{
        ...MIN_GENERATION_DELIVERY,
        receipt: { ...MIN_GENERATION_RECEIPT, [field]: value },
      }],
    });
    expect(result.success).toBe(false);
    if (!result.success) expect(issuePaths(result.error)).toContain("deliveries.0.receipt." + field);
  });

  it.each(["tdd_root", "delivery_id", "token_digest"] as const)(
    "重复交付 %s 拒绝并定位第二条记录",
    (field) => {
      const other = {
        ...MIN_GENERATION_DELIVERY,
        delivery_id: "delivery-other",
        tdd_root: "[TDD]-other",
        token_digest: "d".repeat(64),
        receipt: null,
      };
      const distinct = { ...MIN_GENERATION_STATE, deliveries: [MIN_GENERATION_DELIVERY, other] };
      expect(GenerationStateSchema.safeParse(distinct).success).toBe(true);
      const result = GenerationStateSchema.safeParse({
        ...distinct,
        deliveries: [MIN_GENERATION_DELIVERY, { ...other, [field]: MIN_GENERATION_DELIVERY[field] }],
      });
      expect(result.success).toBe(false);
      if (!result.success) expect(issuePaths(result.error)).toContain("deliveries.1." + field);
    },
  );

  it.each([
    { name: "制品状态", schema: GenerationArtifactStateSchema, valid: MIN_GENERATION_DELIVERY.before_artifact },
    { name: "持久化回执", schema: StoredGenerationReceiptSchema, valid: MIN_GENERATION_RECEIPT },
    { name: "交付记录", schema: GenerationDeliveryRecordSchema, valid: MIN_GENERATION_DELIVERY },
    { name: "生成状态", schema: GenerationStateSchema, valid: MIN_GENERATION_STATE },
  ])("$name 保持严格校验，未知字段不被静默丢弃", ({ schema, valid }) => {
    expect(schema.parse(valid)).toEqual(valid);
    const result = schema.safeParse({ ...valid, __drift: true });
    expect(result.success).toBe(false);
    if (!result.success) expect(unknownFieldPaths(result.error)).toContain("__drift");
  });

  it.each([
    { generation: "damaged", path: "generation" },
    { generation: { deliveries: [] }, path: "generation.epoch" },
    { generation: { ...MIN_GENERATION_STATE, __drift: true }, path: "generation.__drift" },
    {
      generation: {
        ...MIN_GENERATION_STATE,
        deliveries: [{ ...MIN_GENERATION_DELIVERY, token_digest: "bad-hash" }],
      },
      path: "generation.deliveries.0.token_digest",
    },
  ])("VersionMeta 损坏的新字段 $path 必须拒绝，不能归一成 null", ({ generation, path }) => {
    const result = VersionMetaSchema.safeParse({ ...MIN_VERSION_META, generation });
    expect(result.success).toBe(false);
    if (!result.success) expect(unknownFieldPaths(result.error)).toContain(path);
  });
});

// ---------------------------------------------------------------------------
// schemas 配置
// ---------------------------------------------------------------------------

describe("schemas 配置", () => {
  for (const c of OPEN_CONFIG_CASES) {
    it(c.name + "：generation_receipts 缺省/report/block 合法且未知配置保留", () => {
      // 缺省策略由消费方归一为 report；schema 允许历史配置没有该键。
      const omitted = c.schema.parse(c.valid) as Record<string, unknown>;
      expect(omitted["generation_receipts"]).toBeUndefined();
      for (const enforcement of ["report", "block"]) {
        const parsed = c.schema.parse({
          ...(c.valid as Record<string, unknown>),
          generation_receipts: { enforcement },
          [c.extraKey]: c.extraValue,
        }) as Record<string, unknown>;
        expect(parsed["generation_receipts"]).toEqual({ enforcement });
        expect(parsed[c.extraKey]).toEqual(c.extraValue);
      }
    });

    it.each(["warn", "ignore", "", null, false])(
      c.name + "：非法 generation_receipts.enforcement=%s 拒绝，不当作缺省",
      (enforcement) => {
        const result = c.schema.safeParse({ generation_receipts: { enforcement } });
        expect(result.success).toBe(false);
        if (!result.success) expect(issuePaths(result.error)).toContain("generation_receipts.enforcement");
      },
    );
  }

  // [:TEST 4] 配置含未知键时读取成功且未知键保留
  for (const c of OPEN_CONFIG_CASES) {
    it(`${c.name}：已知键通过且未知键保留`, () => {
      const known = c.schema.safeParse(c.valid);
      expect(known.success).toBe(true);

      const withExtra = c.schema.parse({
        ...(c.valid as Record<string, unknown>),
        [c.extraKey]: c.extraValue,
      }) as Record<string, unknown>;
      expect(withExtra[c.extraKey]).toEqual(c.extraValue);
      // 已知键类型仍受约束
      expect(withExtra.id_prefix_separator ?? withExtra.skill_dir).toBeDefined();
    });
  }

  it("ProjectConfig：artifact_scopes 是以范围名为键的对象，ArtifactScope 内建校验", () => {
    const parsed = ProjectConfigSchema.parse(MIN_PROJECT_CONFIG) as ProjectConfig;
    expect(Object.keys(parsed.artifact_scopes)).toEqual(["tests/"]);
    const scope = parsed.artifact_scopes["tests/"];
    expect(scope?.parent_suffix).toBe(":TEST");
    expect(scope?.enforcement).toBe("block");

    // parent_suffix 必须以 ":" 开头
    expect(ArtifactScopeSchema.safeParse({ parent_suffix: "TEST" }).success).toBe(false);
    expect(ArtifactScopeSchema.safeParse({ parent_suffix: ":TEST" }).success).toBe(true);
    // enforcement 取值受限
    expect(
      ArtifactScopeSchema.safeParse({ parent_suffix: ":TEST", enforcement: "ignore" }).success,
    ).toBe(false);
    expect(
      ArtifactScopeSchema.safeParse({ parent_suffix: ":TEST", enforcement: "warn" }).success,
    ).toBe(true);
    // 缺省值
    const minimal = ArtifactScopeSchema.parse({ parent_suffix: ":TEST" });
    expect(minimal.enforcement).toBe("warn");
    expect(minimal.exempt_test_splits).toEqual([]);
    expect(minimal.exempt_paths).toEqual([]);
  });

  it("ProjectConfig：artifact_scopes 非法成员被拒（嵌套路径报错）", () => {
    const result = ProjectConfigSchema.safeParse({
      ...MIN_PROJECT_CONFIG,
      artifact_scopes: { "tests/": { parent_suffix: "TEST" } },
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(issuePaths(result.error).some((p) => p.startsWith("artifact_scopes.tests/"))).toBe(true);
    }
  });

  it("ProjectConfig：已知键类型违例被拒", () => {
    expect(ProjectConfigSchema.safeParse({ auto_snapshot_on_merge: "yes" }).success).toBe(false);
    expect(ProjectConfigSchema.safeParse({ custom_relations: "refines" }).success).toBe(false);
    expect(ProjectConfigSchema.safeParse({ initialized: "true" }).success).toBe(false);
  });

  it("LocalConfig：字段可空、可缺省，未知键保留", () => {
    expect(LocalConfigSchema.safeParse({}).success).toBe(true);
    const parsed = LocalConfigSchema.parse(MIN_LOCAL_CONFIG) as LocalConfig;
    expect(parsed.cli_path).toBeNull();
    expect(parsed.wrapper_path).toBe("project-docs/.ait/ait-cli.cmd");
    expect(LocalConfigSchema.safeParse({ skill_dir: 42 }).success).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// schemas 生成交付输入
// ---------------------------------------------------------------------------

describe("schemas 生成交付输入", () => {
  it.each(["v0.10", null])("内存交付 version=%s 保留正文、UTF-8 字节数与 hash，不添加文件来源", (version) => {
    const input: GenerationDeliveryInput = { ...MIN_GENERATION_INPUT, version, content: GENERATION_CONTENT };
    const parsed = GenerationDeliveryInputSchema.parse(input);
    expect(parsed).toEqual(input);
    expect(parsed).not.toHaveProperty("bundle_path");
    expect(parsed.content).toBe(GENERATION_CONTENT);
    expect(parsed.bytes).toBe(Buffer.byteLength(GENERATION_CONTENT, "utf8"));
    expect(parsed.bytes).toBeGreaterThan(GENERATION_CONTENT.length);
    expect(parsed.bundle_sha256).toBe(createHash("sha256").update(GENERATION_CONTENT, "utf8").digest("hex"));
  });

  it.each(["v0.10", null])("内部文件交付 version=%s 继续支持 bundle_path，且不添加 content", (version) => {
    // schema 只校验输入形态；路径存在性与完整内容核验由内部签发负责。
    const input: GenerationDeliveryInput = {
      ...MIN_GENERATION_INPUT, version, bundle_path: join(tmpdir(), "ait-schema-input-only.md"),
    };
    expect(GenerationDeliveryInputSchema.parse(input)).toEqual(input);
    expect(GenerationDeliveryInputSchema.parse(input)).not.toHaveProperty("content");
  });

  it("两种来源必须恰选一种，编译期和运行期都拒绝同时给出或全部缺失", () => {
    // @ts-expect-error 内存正文与文件路径不能同时作为同一交付的来源。
    const both: GenerationDeliveryInput = { ...MIN_GENERATION_INPUT, content: GENERATION_CONTENT, bundle_path: "bundle.md" };
    // @ts-expect-error 交付必须提供 content 或 bundle_path。
    const neither: GenerationDeliveryInput = { ...MIN_GENERATION_INPUT };
    for (const input of [both, neither]) {
      const result = GenerationDeliveryInputSchema.safeParse(input);
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(unknownFieldPaths(result.error)).toEqual(expect.arrayContaining(["content", "bundle_path"]));
      }
    }
  });

  it.each([
    { source: { content: null }, field: "content" },
    { source: { content: 42 }, field: "content" },
    { source: { content: [GENERATION_CONTENT] }, field: "content" },
    { source: { bundle_path: null }, field: "bundle_path" },
    { source: { bundle_path: 42 }, field: "bundle_path" },
  ])("来源 $source 的非法类型拒绝并定位 $field", ({ source, field }) => {
    const result = GenerationDeliveryInputSchema.safeParse({ ...MIN_GENERATION_INPUT, ...source });
    expect(result.success).toBe(false);
    if (!result.success) expect(unknownFieldPaths(result.error)).toContain(field);
  });

  it.each([
    { field: "version", value: undefined },
    { field: "version", value: 13 },
    { field: "tdd_root", value: undefined },
    { field: "tdd_root", value: null },
    { field: "target_file", value: undefined },
    { field: "target_file", value: false },
    { field: "bundle_sha256", value: "a".repeat(63) },
    { field: "bundle_sha256", value: "a".repeat(65) },
    { field: "bundle_sha256", value: "A".repeat(64) },
    { field: "bundle_sha256", value: "g".repeat(64) },
    { field: "bundle_sha256", value: DIGEST },
    { field: "bundle_sha256", value: undefined },
    { field: "bytes", value: -1 },
    { field: "bytes", value: 1.5 },
    { field: "bytes", value: "123" },
    { field: "bytes", value: undefined },
  ])("两种交付来源均拒绝非法 $field=$value 并报告字段", ({ field, value }) => {
    for (const source of [{ content: GENERATION_CONTENT }, { bundle_path: "bundle.md" }]) {
      const result = GenerationDeliveryInputSchema.safeParse({ ...MIN_GENERATION_INPUT, ...source, [field]: value });
      expect(result.success).toBe(false);
      if (!result.success) expect(unknownFieldPaths(result.error)).toContain(field);
    }
  });

  it.each([{ content: GENERATION_CONTENT }, { bundle_path: "bundle.md" }])("交付来源 %j 的未知字段保持严格拒绝", (source) => {
    const result = GenerationDeliveryInputSchema.safeParse({ ...MIN_GENERATION_INPUT, ...source, __drift: true });
    expect(result.success).toBe(false);
    if (!result.success) expect(unknownFieldPaths(result.error)).toContain("__drift");
  });
});

// ---------------------------------------------------------------------------
// schemas CoreResult
// ---------------------------------------------------------------------------

describe("schemas CoreResult", () => {
  it.each([
    {},
    { value: 1, nested: { items: ["item"] } },
    { ran: true, passed: false, exitCode: 1, violations: ["待处理"] },
  ])("成功形态 {ok:true,data} 保留开放业务数据，无下一步建议字段：%j", (data) => {
    const input: CoreResult = { ok: true, data };
    const parsed = CoreResultSchema.parse(input);
    expect(parsed).toEqual(input);
    if (!parsed.ok) throw new Error("成功信封被解析成失败结果");
    for (const field of ["next_action", "next_call", "required_next_call"]) {
      expect(parsed).not.toHaveProperty(field);
      expect(parsed.data).not.toHaveProperty(field);
    }
  });

  it("失败形态 {ok:false,error,code} 保留错误事实，不添加业务数据或建议", () => {
    const input: CoreResult = { ok: false, error: "出错了", code: "SOME_ERROR" };
    const parsed = CoreResultSchema.parse(input);
    expect(parsed).toEqual(input);
    for (const field of ["data", "next_action", "next_call", "required_next_call"]) {
      expect(parsed).not.toHaveProperty(field);
    }
  });

  it("NextAction 运行期 schema 已退役", () => {
    expect(Object.keys(docModelSchemas).filter((name) => name.includes("NextAction"))).toEqual([]);
  });

  it("失败缺 code 拒绝，issue path 指向 code", () => {
    const result = CoreResultSchema.safeParse({ ok: false, error: "出错了" });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(unknownFieldPaths(result.error)).toContain("code");
    }
  });

  it.each([
    { input: { ok: false, code: "SOME_ERROR" }, field: "error" },
    { input: { ok: false, error: { message: "出错了" }, code: "SOME_ERROR" }, field: "error" },
    { input: { ok: false, error: "出错了", code: 42 }, field: "code" },
    { input: { ok: true, data: {}, error: "出错了" }, field: "error" },
    { input: { ok: true, data: {}, code: "SOME_ERROR" }, field: "code" },
    { input: { ok: false, error: "出错了", code: "SOME_ERROR", data: {} }, field: "data" },
  ])("成功与错误字段互斥，错误结构违例定位到 $field", ({ input, field }) => {
    const result = CoreResultSchema.safeParse(input);
    expect(result.success).toBe(false);
    if (!result.success) expect(unknownFieldPaths(result.error)).toContain(field);
  });

  it.each(["next_action", "next_call", "required_next_call", "__drift"])("信封顶层未知字段 %s 拒绝而非静默丢弃", (field) => {
    for (const input of [{ ok: true, data: {} }, { ok: false, error: "出错了", code: "SOME_ERROR" }]) {
      const result = CoreResultSchema.safeParse({ ...input, [field]: null });
      expect(result.success).toBe(false);
      if (!result.success) expect(unknownFieldPaths(result.error)).toContain(field);
    }
  });

  it.each([null, undefined, [], "data", 42, false])("成功 data 必须为对象，非法值 %j 拒绝", (data) => {
    const result = CoreResultSchema.safeParse({ ok: true, data });
    expect(result.success).toBe(false);
    if (!result.success) expect(unknownFieldPaths(result.error)).toContain("data");
  });

  it("判别联合的非法判别值被拒", () => {
    expect(CoreResultSchema.safeParse({ ok: "yes", data: {} }).success).toBe(false);
    expect(CoreResultSchema.safeParse({ ok: true }).success).toBe(false);
    expect(CoreResultSchema.safeParse({ data: {} }).success).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 真实语料
// ---------------------------------------------------------------------------

const REPO_PROJECT_DOCS_META = resolve(
  import.meta.dirname,
  "..",
  "project-docs",
  ".meta",
);

/** AIT_CORPUS_DIRS（";" 分隔的 .meta 目录列表）→ 存在的目录列表；缺省为 ait-core 自身。 */
function corpusDirs(): { configured: string[]; existing: string[] } {
  const raw = process.env["AIT_CORPUS_DIRS"];
  const configured =
    raw !== undefined && raw.trim() !== ""
      ? raw
          .split(";")
          .map((item) => item.trim())
          .filter((item) => item !== "")
          .map((item) => {
            const path = resolve(item);
            return basename(path) === ".meta" ? path : join(path, ".meta");
          })
      : [REPO_PROJECT_DOCS_META];
  const existing = configured.filter((dir) => {
    try {
      return statSync(dir).isDirectory();
    } catch {
      return false;
    }
  });
  return { configured, existing };
}

interface CorpusTarget {
  /** 目录内匹配的文件名正则。 */
  pattern: RegExp;
  /** 参与匹配的目录名（相对 .meta 根）。 */
  subdir: string;
  schema: z.ZodType;
  /** 用 schema 校验文件后做语义归属断言（区分基线索引与版本索引）。 */
  label: string;
}

/** 语料文件类型 → schema 映射（文件名区分基线/版本索引）。 */
const CORPUS_TARGETS: CorpusTarget[] = [
  { pattern: /^chunks-index\.yaml$/, subdir: "", schema: BaselineIndexSchema, label: "基线索引" },
  { pattern: /^chunks-index-.+\.yaml$/, subdir: "", schema: VersionIndexSchema, label: "版本索引" },
  { pattern: /^specgraph(-.+)?\.yaml$/, subdir: "", schema: SpecGraphSchema, label: "关系图" },
  { pattern: /^config\.yaml$/, subdir: "", schema: ProjectConfigSchema, label: "共享配置" },
  { pattern: /^config\.local\.yaml$/, subdir: "", schema: LocalConfigSchema, label: "本地配置" },
  { pattern: /^generation-baseline\.yaml$/, subdir: "", schema: GenerationStateSchema, label: "基线生成状态" },
  { pattern: /^.+\.yaml$/, subdir: "versions", schema: VersionMetaSchema, label: "版本元数据" },
  { pattern: /^.+\.yaml$/, subdir: "changes", schema: ChangeRecordSchema, label: "变更记录" },
];

describe("真实语料", () => {
  // [:TEST 7] 用全部 schema 读取 Python 版 ait 真实仓库（含 ait-core 自身 project-docs）
  it("语料目录下全部 .meta 文件通过对应 schema", (ctx) => {
    const { configured, existing } = corpusDirs();

    if (existing.length === 0) {
      const reason =
        `AIT_CORPUS_DIRS 未指向任何存在的 .meta 目录，跳过真实语料校验。` +
        `配置值: [${configured.join(", ")}]`;
      console.warn(reason);
      ctx.skip();
      return;
    }

    const failures: string[] = [];
    const counts = new Map<string, number>();
    const bump = (label: string): void => {
      counts.set(label, (counts.get(label) ?? 0) + 1);
    };

    const checkFile = (filePath: string, target: CorpusTarget): void => {
      bump(target.label);
      let data: unknown;
      try {
        data = parseYaml(readFileSync(filePath, "utf-8"));
      } catch (err) {
        // YAML 非法计为失败并报文件路径（不 skip）
        failures.push(`[${target.label}] ${filePath}\n    YAML 解析失败: ${(err as Error).message}`);
        return;
      }
      const result = target.schema.safeParse(data);
      if (!result.success) {
        const detail = result.error.issues
          .slice(0, 6)
          .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
          .join("\n      ");
        failures.push(`[${target.label}] ${filePath}\n      ${detail}`);
      }
    };

    for (const dir of existing) {
      for (const target of CORPUS_TARGETS) {
        const base = target.subdir === "" ? dir : join(dir, target.subdir);
        let entries: string[];
        try {
          entries = readdirSync(base);
        } catch {
          // 目录不存在（如某语料缺 changes/）→ 该类型无文件，不算失败
          continue;
        }
        for (const entry of entries) {
          if (!target.pattern.test(entry)) {
            continue;
          }
          const filePath = join(base, entry);
          if (!statSync(filePath).isFile()) {
            continue;
          }
          checkFile(filePath, target);
        }
      }
    }

    // 一次报出全部失败文件
    expect(
      failures,
      `真实语料校验失败 ${failures.length} 个文件（语料根: ${existing.join(" ; ")}）:\n` +
        failures.slice(0, 40).join("\n"),
    ).toEqual([]);

    // 语料非空自检：确认确实读到了文件（避免"零文件全绿"的假通过）
    const total = [...counts.values()].reduce((a, b) => a + b, 0);
    expect(total, `语料目录中未读到任何受校验文件: ${existing.join(" ; ")}`).toBeGreaterThan(0);
    // 基线索引与版本元数据必须存在（接管验收的关键制品）
    expect(counts.get("基线索引"), "缺少基线索引 chunks-index.yaml").toBeGreaterThan(0);
    expect(counts.get("版本元数据"), "缺少版本元数据 versions/*.yaml").toBeGreaterThan(0);
  });

  // [:TEST 7] 从真实语料中挑出 Python 早期形态样本，归一后与 Python 默认值语义一致
  it("语料中的早期形态样本归一后与 Python 默认值语义一致", (ctx) => {
    const { existing } = corpusDirs();
    if (existing.length === 0) {
      const reason = "AIT_CORPUS_DIRS 未指向任何存在的 .meta 目录，跳过早期形态样本校验。";
      console.warn(reason);
      ctx.skip();
      return;
    }

    let legacyVersionMetas = 0;
    let legacyChangeRecords = 0;
    let legacyGraphNodes = 0;
    let legacyGraphEdges = 0;

    for (const dir of existing) {
      // 版本元数据：缺后期字段（docs_commit/code_result/confirmed_plan/revert_anchor）
      const versionsDir = join(dir, "versions");
      let versionFiles: string[] = [];
      try {
        versionFiles = readdirSync(versionsDir).filter((f) => f.endsWith(".yaml"));
      } catch {
        versionFiles = [];
      }
      for (const file of versionFiles) {
        const raw = parseYaml(readFileSync(join(versionsDir, file), "utf-8")) as Record<string, unknown>;
        const legacy = !("docs_commit" in raw) || !("confirmed_plan" in raw) || raw["recovery_journal"] === null;
        if (!legacy) {
          continue;
        }
        legacyVersionMetas += 1;
        const parsed = VersionMetaSchema.parse(raw) as VersionMeta;
        // 缺省字段一律落到 Python 默认值
        expect(parsed.docs_commit === null || typeof parsed.docs_commit === "string").toBe(true);
        expect(parsed.code_result === null || typeof parsed.code_result === "string").toBe(true);
        expect(parsed.confirmed_plan === null || typeof parsed.confirmed_plan === "object").toBe(true);
        expect(parsed.revert_anchor === null || typeof parsed.revert_anchor === "object").toBe(true);
        expect(parsed.recovery_journal === null || typeof parsed.recovery_journal === "object").toBe(true);
        expect(Array.isArray(parsed.historical_anchor_repairs)).toBe(true);
        if (!("generation" in raw) || raw["generation"] === null) {
          expect(parsed.generation, join(versionsDir, file)).toBeNull();
        }
        expect(parsed.owner.length).toBeGreaterThan(0);
        expect(typeof parsed.phase).toBe("string");
      }

      // 变更记录：缺 discussion_usage（早期 Python 形态）
      const changesDir = join(dir, "changes");
      let changeFiles: string[] = [];
      try {
        changeFiles = readdirSync(changesDir).filter((f) => f.endsWith(".yaml"));
      } catch {
        changeFiles = [];
      }
      for (const file of changeFiles) {
        const raw = parseYaml(readFileSync(join(changesDir, file), "utf-8")) as Record<string, unknown>;
        if ("discussion_usage" in raw) {
          continue;
        }
        legacyChangeRecords += 1;
        const parsed = ChangeRecordSchema.parse(raw) as ChangeRecord;
        expect(parsed.discussion_usage).toBeNull();
        expect(["ADD", "MODIFY", "DELETE"]).toContain(parsed.type);
      }

      // 关系图：节点 metadata: null / 边缺 weight 的旧写法
      let graphFiles: string[] = [];
      try {
        graphFiles = readdirSync(dir).filter((f) => /^specgraph(-.+)?\.yaml$/.test(f));
      } catch {
        graphFiles = [];
      }
      for (const file of graphFiles) {
        const raw = parseYaml(readFileSync(join(dir, file), "utf-8")) as {
          specs?: Array<Record<string, unknown>>;
          edges?: Array<Record<string, unknown>>;
        };
        // 关系图历史写法：节点 metadata 为 null（视同 {}）、边缺 weight 或写数字字符串。
        // 归一后必须给出确定形态，不得残留 null/字符串。
        for (const spec of raw.specs ?? []) {
          const isLegacyShape = spec["metadata"] === null || !("title" in spec);
          if (!isLegacyShape) {
            continue;
          }
          legacyGraphNodes += 1;
          const parsed = SpecSchema.parse(spec);
          expect(parsed.metadata).toEqual({});
          expect(typeof parsed.title).toBe("string");
        }
        for (const edge of raw.edges ?? []) {
          const isLegacyShape = !("weight" in edge) || typeof edge["weight"] === "string";
          if (!isLegacyShape) {
            continue;
          }
          legacyGraphEdges += 1;
          const parsed = EdgeSchema.parse(edge);
          expect(typeof parsed.weight).toBe("number");
          expect(Number.isFinite(parsed.weight)).toBe(true);
        }
      }
    }

    // 早期形态样本的覆盖度：样本存在则上方断言已逐条核验；不存在不算失败。
    // ait-core 自身语料全部由 ait-core 写出（恒为当前形态），故只有 AIT-project 语料
    // 会提供"缺后期字段/缺 discussion_usage"的历史样本——用 AIT_CORPUS_DIRS 指向它时
    // 覆盖度自检才有下界。这里只要求"至少有一类历史样本被真实验证过"，避免整段空转。
    const legacySamples =
      legacyVersionMetas + legacyChangeRecords + legacyGraphNodes + legacyGraphEdges;
    expect(
      legacySamples,
      `语料中未发现任何 Python 历史形态样本（已扫描语料根: ${existing.join(" ; ")}），` +
        `该用例退化为空转——请确认 AIT_CORPUS_DIRS 是否包含 Python 版 ait 的历史语料`,
    ).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// spec-evolution/1 独立 fixture 与普通写集
// ---------------------------------------------------------------------------

const ZERO_SHA256 = "0".repeat(64);
const POLICY_SHA256 = "1".repeat(64);

function rawSha256(value: string | Uint8Array): string {
  const bytes = typeof value === "string" ? Buffer.from(value, "utf8") : Buffer.from(value);
  return createHash("sha256").update(bytes).digest("hex");
}

function expectOk<T>(result: Protocol.Result<T>, label: string): T {
  if (!result.ok) {
    throw new Error(`${label}: ${result.code}: ${result.error}`);
  }
  return result.data;
}

function expectFailure<T>(result: Protocol.Result<T>, label: string): Protocol.Failure {
  if (result.ok) {
    throw new Error(`${label}: 期望失败，实际成功 ${JSON.stringify(result.data)}`);
  }
  return result;
}

function cloneFixture<T>(value: T): T {
  return structuredClone(value);
}

interface FixtureChunkInput {
  id: Protocol.ChunkId;
  layer: Protocol.Layer;
  role: Specs.Chunk["role"];
  containingChunk: Protocol.ChunkId | null;
  title: string;
  summary?: string | null;
  raw: string;
}

function makeDocumentFixture(
  file: Protocol.SpecFile,
  version: Protocol.VersionRef,
  inputs: readonly FixtureChunkInput[],
  header = "",
): { document: Specs.DocumentSnapshot; chunks: Specs.Chunk[] } {
  let content = header;
  const ranges: Specs.ChunkRange[] = [];
  const chunks: Specs.Chunk[] = [];
  for (const input of inputs) {
    const startByte = Buffer.byteLength(content, "utf8");
    const startLine = (content.match(/\n/g)?.length ?? 0) + 1;
    content += input.raw;
    const endByte = Buffer.byteLength(content, "utf8");
    const sha256 = rawSha256(input.raw);
    const range: Specs.ChunkRange = { id: input.id, startByte, endByte, sha256 };
    ranges.push(range);
    chunks.push({
      id: input.id,
      file,
      layer: input.layer,
      title: input.title,
      content: input.raw,
      source: { file, chunk: input.id, version: cloneFixture(version), sha256 },
      summary: input.summary ?? null,
      startLine,
      containingChunk: input.containingChunk,
      role: input.role,
    });
  }
  return {
    document: {
      file,
      version: cloneFixture(version),
      content,
      sha256: rawSha256(content),
      headerEndByte: Buffer.byteLength(header, "utf8"),
      chunks: ranges,
    },
    chunks,
  };
}

function emptyGraphDelta(): Specs.GraphDelta {
  return {
    nodes: { set: [], remove: [] },
    add: [],
    remove: [],
    artifactBindings: { set: [], removeOwners: [] },
    testCoverage: { set: [], removeTests: [] },
    interfaceExports: { set: [], remove: [] },
    dependencyUses: { set: [], remove: [] },
  };
}

function rehashSnapshot(snapshot: Specs.Snapshot): Specs.Snapshot {
  const { revision: _revision, ...withoutRevision } = snapshot;
  return {
    ...snapshot,
    revision: expectOk(hashSnapshot(withoutRevision), "hashSnapshot fixture"),
  };
}

function validationFor(
  snapshot: Specs.Snapshot,
  stage: Specs.ValidationInput["stage"] = "final",
  pendingAllowed = false,
  required: Protocol.ChunkId[] = snapshot.chunks.map((chunk) => chunk.id),
): Specs.ValidationInput {
  return {
    stage,
    required: [...required],
    pendingAllowed,
    policy: {
      profile: snapshot.profile,
      configuredPolicy: {
        generationReceipts: "block",
        targetFileExistence: "block",
        derivesResidue: "block",
        artifactScopes: [],
      },
      strictCore: snapshot.profile === "spec-evolution/1",
      fingerprint: POLICY_SHA256,
    },
  };
}

// The original Node graph uses the /1 envelope and omits graphSchema in memory.
function makeCompleteSnapshot(
  project: Protocol.ProjectContext = {
    cwd: "D:/ait-fixture",
    docsRoot: "D:/ait-fixture/project-docs/docs",
    metaRoot: "D:/ait-fixture/project-docs/.meta",
  },
  version: Protocol.VersionRef = { kind: "version", id: "v0.1" },
): Specs.Snapshot {
  const prd = makeDocumentFixture("prd/[PRD]-product.md", version, [
    {
      id: "[PRD]-product",
      layer: "prd",
      role: "root",
      containingChunk: null,
      title: "Product",
      raw: [
        "<!-- @id:[PRD]-product -->",
        "# Product",
        "用户故事：开发者持续演进一份完整产品规格。",
        "1. 验收：递归模块、文件设计和测试均可追溯。",
        "",
      ].join("\n"),
    },
  ]);

  const rootFsd = makeDocumentFixture("fsd/[FSD]-product.md", version, [
    {
      id: "[FSD]-product",
      layer: "fsd",
      role: "root",
      containingChunk: null,
      title: "Product module",
      raw: [
        "<!-- @id:[FSD]-product -->",
        "## Product module",
        "根模块组织两个递归子模块。",
        "### 对外接口",
        "",
      ].join("\n"),
    },
    {
      id: "[FSD]-product:model",
      layer: "fsd",
      role: "responsibility",
      containingChunk: "[FSD]-product",
      title: "Model boundary",
      raw: [
        "<!-- @id:[FSD]-product:model -->",
        "## Model boundary",
        "模型边界使用存储能力。",
        "### 对外接口",
        "export interface ModelApi { run(input: string): string }",
        "",
      ].join("\n"),
    },
    {
      id: "[FSD]-product:storage",
      layer: "fsd",
      role: "responsibility",
      containingChunk: "[FSD]-product",
      title: "Storage boundary",
      raw: [
        "<!-- @id:[FSD]-product:storage -->",
        "## Storage boundary",
        "存储边界提供确定接口。",
        "### 对外接口",
        "export interface StorageApi { load(key: string): string }",
        "",
      ].join("\n"),
    },
    {
      id: "[FSD]-product:TEST",
      layer: "fsd",
      role: "test",
      containingChunk: "[FSD]-product",
      title: "Product TEST",
      raw: [
        "<!-- @id:[FSD]-product:TEST -->",
        "## Product TEST",
        "验证：父模块组合、依赖失败和子模块结果必须独立验收。",
        "### 对外接口",
        "",
      ].join("\n"),
    },
  ]);

  const modelFsd = makeDocumentFixture("fsd/[FSD]-product-model.md", version, [
    {
      id: "[FSD]-product-model",
      layer: "fsd",
      role: "root",
      containingChunk: null,
      title: "Model module",
      raw: [
        "<!-- @id:[FSD]-product-model -->",
        "## Model module",
        "模型子模块。",
        "### 对外接口",
        "",
      ].join("\n"),
    },
    {
      id: "[FSD]-product-model:worker",
      layer: "fsd",
      role: "responsibility",
      containingChunk: "[FSD]-product-model",
      title: "Model worker",
      raw: [
        "<!-- @id:[FSD]-product-model:worker -->",
        "## Model worker",
        "文件级模型实现。",
        "### 对外接口",
        "",
      ].join("\n"),
    },
    {
      id: "[FSD]-product-model:TEST",
      layer: "fsd",
      role: "test",
      containingChunk: "[FSD]-product-model",
      title: "Model TEST",
      raw: [
        "<!-- @id:[FSD]-product-model:TEST -->",
        "## Model TEST",
        "验证：模型子模块正常与失败路径均必须通过。",
        "### 对外接口",
        "",
      ].join("\n"),
    },
  ]);

  const storageFsd = makeDocumentFixture("fsd/[FSD]-product-storage.md", version, [
    {
      id: "[FSD]-product-storage",
      layer: "fsd",
      role: "root",
      containingChunk: null,
      title: "Storage module",
      raw: [
        "<!-- @id:[FSD]-product-storage -->",
        "## Storage module",
        "存储子模块。",
        "### 对外接口",
        "",
      ].join("\n"),
    },
    {
      id: "[FSD]-product-storage:repository",
      layer: "fsd",
      role: "responsibility",
      containingChunk: "[FSD]-product-storage",
      title: "Repository",
      raw: [
        "<!-- @id:[FSD]-product-storage:repository -->",
        "## Repository",
        "文件级存储实现。",
        "### 对外接口",
        "",
      ].join("\n"),
    },
    {
      id: "[FSD]-product-storage:TEST",
      layer: "fsd",
      role: "test",
      containingChunk: "[FSD]-product-storage",
      title: "Storage TEST",
      raw: [
        "<!-- @id:[FSD]-product-storage:TEST -->",
        "## Storage TEST",
        "验证：存储子模块正常与损坏输入路径均必须通过。",
        "### 对外接口",
        "",
      ].join("\n"),
    },
  ]);

  const makeTdd = (
    root: string,
    file: string,
    title: string,
    testText: string,
    extras: FixtureChunkInput[] = [],
  ): { document: Specs.DocumentSnapshot; chunks: Specs.Chunk[] } =>
    makeDocumentFixture(file, version, [
      {
        id: root,
        layer: "tdd",
        role: "root",
        containingChunk: null,
        title,
        raw: [`<!-- @id:${root} -->`, `## ${title}`, "完整文件设计。", ""].join("\n"),
      },
      ...extras,
      {
        id: `${root}:TEST`,
        layer: "tdd",
        role: "test",
        containingChunk: root,
        title: `${title} TEST`,
        raw: [
          `<!-- @id:${root}:TEST -->`,
          `## ${title} TEST`,
          `验证：${testText}`,
          "",
        ].join("\n"),
      },
    ]);

  const modelTdd = makeTdd(
    "[TDD]-model",
    "tdd/[TDD]-model.md",
    "Model file",
    "模型文件单元行为与错误分支。\n",
    [{
      id: "[TDD]-model:legacy_helper",
      layer: "tdd",
      role: "responsibility",
      containingChunk: "[TDD]-model",
      title: "Legacy helper",
      raw: [
        "<!-- @id:[TDD]-model:legacy_helper -->",
        "## Legacy helper",
        "待本轮显式退役的旧内部设计。",
        "",
      ].join("\n"),
    }],
  );
  const storageTdd = makeTdd("[TDD]-storage", "tdd/[TDD]-storage.md", "Storage file", "存储文件单元行为与错误分支。\n");
  const productTestsTdd = makeTdd(
    "[TDD]-product_module_tests",
    "tdd/[TDD]-product_module_tests.md",
    "Product module tests",
    "父模块测试制品自身质量与模块场景。\n",
  );
  const modelTestsTdd = makeTdd(
    "[TDD]-model_module_tests",
    "tdd/[TDD]-model_module_tests.md",
    "Model module tests",
    "模型模块测试制品自身质量与模块场景。\n",
  );
  const storageTestsTdd = makeTdd(
    "[TDD]-storage_module_tests",
    "tdd/[TDD]-storage_module_tests.md",
    "Storage module tests",
    "存储模块测试制品自身质量与模块场景。\n",
  );

  const chunks = [
    ...prd.chunks,
    ...rootFsd.chunks,
    ...modelFsd.chunks,
    ...storageFsd.chunks,
    ...modelTdd.chunks,
    ...storageTdd.chunks,
    ...productTestsTdd.chunks,
    ...modelTestsTdd.chunks,
    ...storageTestsTdd.chunks,
  ];
  const documents = [
    prd.document,
    rootFsd.document,
    modelFsd.document,
    storageFsd.document,
    modelTdd.document,
    storageTdd.document,
    productTestsTdd.document,
    modelTestsTdd.document,
    storageTestsTdd.document,
  ];
  const edges: Specs.Edge[] = [
    { src: "[PRD]-product", dst: "[FSD]-product", rel: "derives" },
    { src: "[FSD]-product:model", dst: "[FSD]-product-model", rel: "decomposes" },
    { src: "[FSD]-product:storage", dst: "[FSD]-product-storage", rel: "decomposes" },
    { src: "[FSD]-product:model", dst: "[FSD]-product:storage", rel: "depends_on" },
    { src: "[FSD]-product:TEST", dst: "[TDD]-product_module_tests", rel: "details" },
    { src: "[FSD]-product-model:worker", dst: "[TDD]-model", rel: "details" },
    { src: "[FSD]-product-model:TEST", dst: "[TDD]-model_module_tests", rel: "details" },
    { src: "[FSD]-product-storage:repository", dst: "[TDD]-storage", rel: "details" },
    { src: "[FSD]-product-storage:TEST", dst: "[TDD]-storage_module_tests", rel: "details" },
  ];
  const artifacts: Specs.ArtifactBinding[] = [
    { tdd: "tdd/[TDD]-model.md", owner: "[TDD]-model", target: "src/model.ts" },
    { tdd: "tdd/[TDD]-storage.md", owner: "[TDD]-storage", target: "src/storage.ts" },
    {
      tdd: "tdd/[TDD]-product_module_tests.md",
      owner: "[TDD]-product_module_tests",
      target: "tests/product-module.test.ts",
    },
    {
      tdd: "tdd/[TDD]-model_module_tests.md",
      owner: "[TDD]-model_module_tests",
      target: "tests/model.test.ts",
    },
    {
      tdd: "tdd/[TDD]-storage_module_tests.md",
      owner: "[TDD]-storage_module_tests",
      target: "tests/storage.test.ts",
    },
  ];
  const testCoverage: Specs.TestCoverage[] = [
    {
      test: "[FSD]-product:TEST",
      kind: "module",
      subjects: ["[FSD]-product:model", "[FSD]-product:storage"],
      testTdds: ["tdd/[TDD]-product_module_tests.md"],
      childTests: ["[FSD]-product-model:TEST", "[FSD]-product-storage:TEST"],
      unitTargets: [],
      requiredRuns: [{
        id: "module_product",
        testTdd: "tdd/[TDD]-product_module_tests.md",
        scenario: "[TDD]-product_module_tests:TEST",
      }],
    },
    {
      test: "[FSD]-product-model:TEST",
      kind: "module",
      subjects: ["[FSD]-product-model:worker"],
      testTdds: ["tdd/[TDD]-model_module_tests.md"],
      childTests: [],
      unitTargets: ["[TDD]-model:TEST"],
      requiredRuns: [{
        id: "module_model",
        testTdd: "tdd/[TDD]-model_module_tests.md",
        scenario: "[TDD]-model_module_tests:TEST",
      }],
    },
    {
      test: "[FSD]-product-storage:TEST",
      kind: "module",
      subjects: ["[FSD]-product-storage:repository"],
      testTdds: ["tdd/[TDD]-storage_module_tests.md"],
      childTests: [],
      unitTargets: ["[TDD]-storage:TEST"],
      requiredRuns: [{
        id: "module_storage",
        testTdd: "tdd/[TDD]-storage_module_tests.md",
        scenario: "[TDD]-storage_module_tests:TEST",
      }],
    },
    {
      test: "[TDD]-model:TEST",
      kind: "unit",
      subjects: ["[TDD]-model"],
      testTdds: ["tdd/[TDD]-model_module_tests.md"],
      childTests: [],
      unitTargets: [],
      requiredRuns: [{ id: "unit_model", testTdd: "tdd/[TDD]-model_module_tests.md", scenario: null }],
    },
    {
      test: "[TDD]-storage:TEST",
      kind: "unit",
      subjects: ["[TDD]-storage"],
      testTdds: ["tdd/[TDD]-storage_module_tests.md"],
      childTests: [],
      unitTargets: [],
      requiredRuns: [{ id: "unit_storage", testTdd: "tdd/[TDD]-storage_module_tests.md", scenario: null }],
    },
    {
      test: "[TDD]-product_module_tests:TEST",
      kind: "unit",
      subjects: ["[TDD]-product_module_tests"],
      testTdds: ["tdd/[TDD]-product_module_tests.md"],
      childTests: [],
      unitTargets: [],
      requiredRuns: [{
        id: "quality_product_tests",
        testTdd: "tdd/[TDD]-product_module_tests.md",
        scenario: null,
      }],
    },
    {
      test: "[TDD]-model_module_tests:TEST",
      kind: "unit",
      subjects: ["[TDD]-model_module_tests"],
      testTdds: ["tdd/[TDD]-model_module_tests.md"],
      childTests: [],
      unitTargets: [],
      requiredRuns: [{
        id: "quality_model_tests",
        testTdd: "tdd/[TDD]-model_module_tests.md",
        scenario: null,
      }],
    },
    {
      test: "[TDD]-storage_module_tests:TEST",
      kind: "unit",
      subjects: ["[TDD]-storage_module_tests"],
      testTdds: ["tdd/[TDD]-storage_module_tests.md"],
      childTests: [],
      unitTargets: [],
      requiredRuns: [{
        id: "quality_storage_tests",
        testTdd: "tdd/[TDD]-storage_module_tests.md",
        scenario: null,
      }],
    },
  ];

  return rehashSnapshot({
    profile: "spec-evolution/1",
    project: cloneFixture(project),
    version: cloneFixture(version),
    revision: ZERO_SHA256,
    chunks,
    edges,
    documents,
    artifacts,
    testCoverage,
    interfaceExports: [],
    dependencyUses: [{
      consumer: "[FSD]-product:model",
      provider: "[FSD]-product:storage",
      symbols: ["StorageApi"],
      boundaryConsumer: "[FSD]-product:model",
      boundaryProvider: "[FSD]-product:storage",
    }],
    retiring: [],
  });
}

function sourceRef(snapshot: Specs.Snapshot, id: Protocol.ChunkId): Specs.ChunkSourceRef {
  const chunk = snapshot.chunks.find((candidate) => candidate.id === id);
  if (chunk === undefined) throw new Error(`fixture chunk missing: ${id}`);
  const document = snapshot.documents.find((candidate) => candidate.file === chunk.file);
  const range = document?.chunks.find((candidate) => candidate.id === id);
  if (document === undefined || range === undefined) throw new Error(`fixture source missing: ${id}`);
  return { file: chunk.file, documentSha256: document.sha256, range: cloneFixture(range) };
}

function fileInputs(snapshot: Specs.Snapshot, file: Protocol.SpecFile): FixtureChunkInput[] {
  const document = snapshot.documents.find((candidate) => candidate.file === file);
  if (document === undefined) throw new Error(`fixture document missing: ${file}`);
  return document.chunks.map((range) => {
    const chunk = snapshot.chunks.find((candidate) => candidate.id === range.id);
    if (chunk === undefined) throw new Error(`fixture chunk missing: ${range.id}`);
    return {
      id: chunk.id,
      layer: chunk.layer,
      role: chunk.role,
      containingChunk: chunk.containingChunk,
      title: chunk.title,
      summary: chunk.summary,
      raw: chunk.content,
    };
  });
}

function rebuildFile(
  snapshot: Specs.Snapshot,
  oldFile: Protocol.SpecFile,
  inputs: readonly FixtureChunkInput[],
  newFile = oldFile,
): Specs.Snapshot {
  const next = cloneFixture(snapshot);
  next.documents = next.documents.filter((document) => document.file !== oldFile);
  next.chunks = next.chunks.filter((chunk) => chunk.file !== oldFile);
  const rebuilt = makeDocumentFixture(newFile, next.version, inputs);
  next.documents.push(rebuilt.document);
  next.chunks.push(...rebuilt.chunks);
  return rehashSnapshot(next);
}

function replaceChunkRaw(
  snapshot: Specs.Snapshot,
  id: Protocol.ChunkId,
  raw: string,
): Specs.Snapshot {
  const chunk = snapshot.chunks.find((candidate) => candidate.id === id);
  if (chunk === undefined) throw new Error(`fixture chunk missing: ${id}`);
  const inputs = fileInputs(snapshot, chunk.file).map((input) =>
    input.id === id ? { ...input, raw } : input);
  return rebuildFile(snapshot, chunk.file, inputs);
}

function layoutFor(version: Protocol.VersionRef, migration = false): Specs.LayoutView {
  if (version.kind === "baseline") {
    return {
      version: { kind: "baseline" },
      documentsRoot: "project-docs/docs",
      graphPath: "project-docs/.meta/specgraph.yaml",
      indexPath: "project-docs/.meta/chunks-index.yaml",
      historyPath: null,
      migrationPath: null,
      retiringPath: "project-docs/.meta/spec-retiring/baseline.json",
    };
  }
  return {
    version: cloneFixture(version),
    documentsRoot: `project-docs/versions/${version.id}`,
    graphPath: `project-docs/.meta/specgraph-${version.id}.yaml`,
    indexPath: `project-docs/.meta/chunks-index-${version.id}.yaml`,
    historyPath: `project-docs/.meta/spec-history/${version.id}.json`,
    migrationPath: migration ? `project-docs/.meta/spec-migration/${version.id}.json` : null,
    retiringPath: `project-docs/.meta/spec-retiring/${version.id}.json`,
  };
}

function rehashStorage(storage: Specs.StorageSnapshot): Specs.StorageSnapshot {
  const { fingerprint: _fingerprint, ...withoutFingerprint } = storage;
  return {
    ...storage,
    fingerprint: expectOk(hashStorage(withoutFingerprint), "hashStorage fixture"),
  };
}

function rehashMutation(mutation: Specs.MutationSnapshot): Specs.MutationSnapshot {
  const { revision: _revision, ...withoutRevision } = mutation;
  return {
    ...mutation,
    revision: expectOk(hashMutation(withoutRevision), "hashMutation fixture"),
  };
}

function makeMaterializedMutation(
  snapshot: Specs.Snapshot,
  auxiliaryText = "preserve auxiliary bytes\n",
): Specs.MutationSnapshot {
  const layout = layoutFor(snapshot.version);
  const profileBytes = new Uint8Array(Buffer.from(
    '{"basedOnVersion":null,"profile":"spec-evolution/1","schema":"ait-project-profile/1"}\n',
    "utf8",
  ));
  const profileSha = rawSha256(profileBytes);
  const absent = (
    path: Protocol.ProjectPath,
    role: Specs.StorageRole,
    version: Protocol.VersionRef | null,
  ): Specs.StorageEntry => ({ path, key: { role, version, file: null }, state: "absent" });
  const entries: Specs.StorageEntry[] = [
    absent(layout.graphPath, "graph", cloneFixture(snapshot.version)),
    absent(layout.indexPath, "index", cloneFixture(snapshot.version)),
    absent(layout.retiringPath, "retiring", cloneFixture(snapshot.version)),
    {
      path: "project-docs/.meta/profile.json",
      key: { role: "profile", version: null, file: null },
      state: "loaded",
      sha256: profileSha,
      bytes: profileBytes,
    },
    {
      path: "project-docs/notes/keep.txt",
      key: { role: "auxiliary", version: null, file: null },
      state: "loaded",
      sha256: rawSha256(auxiliaryText),
      bytes: new Uint8Array(Buffer.from(auxiliaryText, "utf8")),
    },
  ];
  if (layout.historyPath !== null) {
    entries.push(absent(layout.historyPath, "history", cloneFixture(snapshot.version)));
  }
  const emptySemantic = rehashSnapshot({
    ...(snapshot.graphSchema === undefined ? {} : { graphSchema: snapshot.graphSchema }),
    profile: "spec-evolution/1",
    project: cloneFixture(snapshot.project),
    version: cloneFixture(snapshot.version),
    revision: ZERO_SHA256,
    chunks: [],
    edges: [],
    documents: [],
    artifacts: [],
    testCoverage: [],
    interfaceExports: [],
    dependencyUses: [],
    retiring: [],
  });
  const storage = rehashStorage({
    protocol: "spec-storage/1",
    project: cloneFixture(snapshot.project),
    layout: { view: layout, profilePath: "project-docs/.meta/profile.json" },
    completeRoots: [{
      version: cloneFixture(snapshot.version),
      role: "document",
      root: layout.documentsRoot,
      filePaths: [],
    }],
    entries,
    fingerprint: ZERO_SHA256,
  });
  const policy = validationFor(snapshot).policy;
  const profileState: Specs.ProfileState = {
    persisted: "spec-evolution/1",
    view: "spec-evolution/1",
    sourceFingerprint: profileSha,
    transition: null,
  };
  const emptyMutation = rehashMutation({
    semantic: emptySemantic,
    storage,
    policy,
    profileState,
    history: null,
    revision: ZERO_SHA256,
  });
  const materialized = expectOk(materializeSpecStorage({
    before: emptyMutation,
    after: snapshot,
    history: null,
    profileState,
  }), "materialize complete fixture");
  return rehashMutation({
    semantic: cloneFixture(snapshot),
    storage: materialized.storage,
    policy,
    profileState,
    history: null,
    revision: ZERO_SHA256,
  });
}

function rematerializeMutation(
  before: Specs.MutationSnapshot,
  semanticInput: Specs.Snapshot,
  history: Specs.ChangeHistory | null = before.history,
): Specs.MutationSnapshot {
  const semantic = rehashSnapshot(semanticInput);
  let nextHistory = cloneFixture(history);
  if (
    nextHistory !== null &&
    nextHistory.batches.at(-1)?.candidateSemanticRevision !== semantic.revision
  ) {
    const validation = validationFor(semantic, "final", false, []);
    const report = expectOk(validateSpec({ snapshot: semantic, validation }), "fact-state report");
    const batchWithoutId: Omit<Specs.ChangeBatch, "id"> = {
      baseRevision: before.revision,
      changes: { decisions: [], graph: emptyGraphDelta() },
      validation,
      candidateSemanticRevision: semantic.revision,
      reportFingerprint: report.fingerprint,
    };
    nextHistory = {
      protocol: "spec-change/1",
      basedOnRevision: nextHistory.basedOnRevision,
      batches: [
        ...nextHistory.batches,
        {
          id: `chg-${expectOk(hashChangeBatch(batchWithoutId), "fact-state batch")}`,
          ...batchWithoutId,
        },
      ],
    };
  }
  const materialized = expectOk(materializeSpecStorage({
    before,
    after: semantic,
    history: nextHistory,
    profileState: before.profileState,
  }), "rematerialize mutation fixture");
  return rehashMutation({
    semantic,
    storage: materialized.storage,
    policy: cloneFixture(before.policy),
    profileState: cloneFixture(before.profileState),
    history: nextHistory,
    revision: ZERO_SHA256,
  });
}

type MigrationArtifactState = NonNullable<Specs.Snapshot["migration"]>["artifactStates"][number];
type LegacyMigrationArtifactState = Extract<MigrationArtifactState, { targetTddRoot: Protocol.ChunkId | null }>;
type MigrationAuthorizedEffect = NonNullable<Specs.Snapshot["migration"]>["authorizedEffects"][number];

interface IncompleteMigrationFixtureOptions {
  artifactState?: Partial<LegacyMigrationArtifactState>;
  authorizedEffects?: MigrationAuthorizedEffect[];
}

function makeIncompleteMigrationWorking(
  project: Protocol.ProjectContext,
  options: IncompleteMigrationFixtureOptions = {},
): Specs.MutationSnapshot {
  const version: Protocol.VersionRef = { kind: "version", id: "v0.6" };
  const active = makeCompleteSnapshot(project, version);
  const legacy = makeDocumentFixture("tdd/[TDD]-legacy_source.md", version, [{
    id: "[TDD]-legacy_source",
    layer: "tdd",
    role: "root",
    containingChunk: null,
    title: "Legacy source",
    raw: "<!-- @id:[TDD]-legacy_source -->\n## Legacy source\nold design\n",
  }]);
  const baselineFingerprint = "a".repeat(64);
  const auxiliaryBytes = new Uint8Array(Buffer.from("legacy auxiliary\n", "utf8"));
  const artifactState: LegacyMigrationArtifactState = {
    sourcePath: "src/legacy.ts",
    targetTddRoot: null,
    action: "retire",
    status: "verified",
    beforeSha256: "b".repeat(64),
    currentSha256: null,
    evidenceId: null,
    ...options.artifactState,
  };
  const semantic = rehashSnapshot({
    ...cloneFixture(active),
    migration: {
      protocol: "spec-migration/1",
      baselineFingerprint,
      sourceChunks: legacy.chunks,
      sourceEdges: [],
      sourceDocuments: [legacy.document],
      sourceTestCoverage: [],
      sourceInterfaceExports: [],
      sourceDependencyUses: [],
      artifacts: [{
        path: "src/legacy.ts",
        sha256: "b".repeat(64),
        owner: "[TDD]-legacy_source",
      }],
      auxiliaryFiles: [{
        path: "legacy/old-note.md",
        sha256: rawSha256(auxiliaryBytes),
      }],
      dispositions: {
        protocol: "spec-migration/1",
        chunks: [],
        artifacts: [],
        auxiliary_files: [],
      },
      observation: {
        revision: "c".repeat(64),
        hostCommit: "host",
        docsCommit: "docs",
        specRevision: "d".repeat(64),
        configRevision: "e".repeat(64),
      },
      expectedArtifacts: [{ path: "src/legacy.ts", sha256: null }],
      authorizedEffects: cloneFixture(options.authorizedEffects ?? []),
      artifactStates: [artifactState],
    },
  });
  const policy = validationFor(semantic).policy;
  const profileState: Specs.ProfileState = {
    persisted: "legacy-v019",
    view: "spec-evolution/1",
    sourceFingerprint: "f".repeat(64),
    transition: {
      from: "legacy-v019",
      to: "spec-evolution/1",
      migrationRevision: baselineFingerprint,
    },
  };
  const layout = layoutFor(version, true);
  const absent = (
    path: Protocol.ProjectPath,
    role: Specs.StorageRole,
    entryVersion: Protocol.VersionRef | null,
  ): Specs.StorageEntry => ({
    path,
    key: { role, version: entryVersion, file: null },
    state: "absent",
  });
  const storage = rehashStorage({
    protocol: "spec-storage/1",
    project: cloneFixture(project),
    layout: { view: layout, profilePath: "project-docs/.meta/profile.json" },
    completeRoots: [{
      version: cloneFixture(version),
      role: "document",
      root: layout.documentsRoot,
      filePaths: [],
    }],
    entries: [
      absent(layout.graphPath, "graph", cloneFixture(version)),
      absent(layout.indexPath, "index", cloneFixture(version)),
      absent(layout.historyPath!, "history", cloneFixture(version)),
      absent(layout.migrationPath!, "migration", cloneFixture(version)),
      absent(layout.retiringPath, "retiring", cloneFixture(version)),
      absent("project-docs/.meta/profile.json", "profile", null),
      {
        path: "legacy/old-note.md",
        key: { role: "auxiliary", version: null, file: null },
        state: "loaded",
        sha256: rawSha256(auxiliaryBytes),
        bytes: auxiliaryBytes,
      },
    ],
    fingerprint: ZERO_SHA256,
  });
  const emptySemantic = rehashSnapshot({
    profile: "spec-evolution/1",
    project: cloneFixture(project),
    version: cloneFixture(version),
    revision: ZERO_SHA256,
    chunks: [],
    edges: [],
    documents: [],
    artifacts: [],
    testCoverage: [],
    interfaceExports: [],
    dependencyUses: [],
    retiring: [],
  });
  const before = rehashMutation({
    semantic: emptySemantic,
    storage,
    policy,
    profileState,
    history: null,
    revision: ZERO_SHA256,
  });
  const validation = validationFor(semantic, "final", false);
  const report = expectOk(validateSpec({ snapshot: semantic, validation }), "incomplete migration report");
  expect(report.passed).toBe(true);
  const batchWithoutId: Omit<Specs.ChangeBatch, "id"> = {
    baseRevision: before.revision,
    changes: { decisions: [], graph: emptyGraphDelta() },
    validation,
    candidateSemanticRevision: semantic.revision,
    reportFingerprint: report.fingerprint,
  };
  const history: Specs.ChangeHistory = {
    protocol: "spec-change/1",
    basedOnRevision: before.revision,
    batches: [{
      id: `chg-${expectOk(hashChangeBatch(batchWithoutId), "incomplete migration batch")}`,
      ...batchWithoutId,
    }],
  };
  const materialized = expectOk(materializeSpecStorage({
    before,
    after: semantic,
    history,
    profileState,
  }), "incomplete migration storage");
  return rehashMutation({
    semantic,
    storage: materialized.storage,
    policy,
    profileState,
    history,
    revision: ZERO_SHA256,
  });
}

function makeLegacyMigrationBaseline(
  project: Protocol.ProjectContext,
  baselineFingerprint = "a".repeat(64),
): Specs.MutationSnapshot {
  const newBaseline = makeMaterializedMutation(makeCompleteSnapshot(project, { kind: "baseline" }));
  const baselineDraft = cloneFixture(newBaseline);
  baselineDraft.storage.entries = baselineDraft.storage.entries.map((entry) =>
    entry.key.role === "profile"
      ? { path: entry.path, key: cloneFixture(entry.key), state: "absent" as const }
      : entry);
  baselineDraft.storage = rehashStorage(baselineDraft.storage);
  baselineDraft.profileState = {
    persisted: "legacy-v019",
    view: "spec-evolution/1",
    sourceFingerprint: "f".repeat(64),
    transition: {
      from: "legacy-v019",
      to: "spec-evolution/1",
      migrationRevision: baselineFingerprint,
    },
  };
  return rehashMutation(baselineDraft);
}

function completeMigrationRetirementChanges(
  snapshot: Specs.Snapshot,
): Specs.ChangeSet {
  const migration = snapshot.migration;
  if (migration === undefined) throw new Error("migration fixture missing");
  const source = migration.sourceChunks.find((chunk) => chunk.id === "[TDD]-legacy_source");
  const artifact = migration.artifacts.find((item) => item.path === "src/legacy.ts");
  const auxiliary = migration.auxiliaryFiles.find((item) => item.path === "legacy/old-note.md");
  if (source === undefined || artifact === undefined || auxiliary === undefined) {
    throw new Error("migration fixture sources missing");
  }
  return {
    decisions: [],
    graph: emptyGraphDelta(),
    migration: {
      protocol: "spec-migration/1",
      chunks: [{
        source_id: source.id,
        before_hash: source.source.sha256,
        action: "retire",
        target_ids: [],
        reason: "legacy source leaves active identity",
      }],
      artifacts: [{
        source_path: artifact.path,
        before_sha256: artifact.sha256,
        action: "retire",
        target_tdd_root: null,
        reason: "legacy artifact is explicitly retired",
      }],
      auxiliary_files: [{
        path: auxiliary.path,
        before_sha256: auxiliary.sha256,
        action: "keep",
        reason: "unmanaged note remains preserved",
      }],
    },
  };
}

interface MigrationDispositionUpdateOptions {
  chunk?: {
    action: "replace" | "retire";
    targetIds: Protocol.ChunkId[];
  };
  artifact?: {
    action: "reuse" | "regenerate" | "retire";
    targetTddRoot: Protocol.ChunkId | null;
  };
  auxiliary?: {
    action: "keep" | "archive";
  };
}

function migrationDispositionUpdateChanges(
  snapshot: Specs.Snapshot,
  options: MigrationDispositionUpdateOptions = {},
): Specs.ChangeSet {
  const migration = snapshot.migration;
  if (migration === undefined) throw new Error("migration fixture missing");
  const source = migration.sourceChunks.find((chunk) => chunk.id === "[TDD]-legacy_source");
  const artifact = migration.artifacts.find((item) => item.path === "src/legacy.ts");
  const auxiliary = migration.auxiliaryFiles.find((item) => item.path === "legacy/old-note.md");
  if (source === undefined || artifact === undefined || auxiliary === undefined) {
    throw new Error("migration update fixture sources missing");
  }
  const chunk = options.chunk ?? { action: "retire" as const, targetIds: [] };
  return {
    decisions: [],
    graph: emptyGraphDelta(),
    migration: {
      protocol: "spec-migration/1",
      chunks: [{
        source_id: source.id,
        before_hash: source.source.sha256,
        action: chunk.action,
        target_ids: [...chunk.targetIds],
        reason: "replace the current cumulative source disposition",
      }],
      artifacts: options.artifact === undefined ? [] : [{
        source_path: artifact.path,
        before_sha256: artifact.sha256,
        action: options.artifact.action,
        target_tdd_root: options.artifact.targetTddRoot,
        reason: "replace the current cumulative artifact disposition",
      }],
      auxiliary_files: options.auxiliary === undefined ? [] : [{
        path: auxiliary.path,
        before_sha256: auxiliary.sha256,
        action: options.auxiliary.action,
        reason: "replace the current cumulative auxiliary disposition",
      }],
    },
  };
}

function proposeInitialMigrationRetirement(
  before: Specs.MutationSnapshot,
): Specs.Proposal {
  const changes = completeMigrationRetirementChanges(before.semantic);
  return expectOk(proposeSpecChange({
    before,
    changes,
    validation: validationFor(before.semantic, "tdd", false, ["[TDD]-legacy_source"]),
  }), "initial migration retirement");
}

function safeDiskPath(root: string, projectPath: Protocol.ProjectPath): string {
  if (projectPath === "" || isAbsolute(projectPath) || projectPath.split("/").includes("..")) {
    throw new Error(`unsafe project path: ${projectPath}`);
  }
  const target = resolve(root, ...projectPath.split("/"));
  const fromRoot = relative(root, target);
  if (fromRoot === ".." || fromRoot.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) || isAbsolute(fromRoot)) {
    throw new Error(`path escapes fixture root: ${projectPath}`);
  }
  return target;
}

function seedStorage(root: string, storage: Specs.StorageSnapshot): void {
  for (const entry of storage.entries) {
    const path = safeDiskPath(root, entry.path);
    if (entry.state === "absent") {
      rmSync(path, { force: true });
      continue;
    }
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, entry.bytes);
  }
}

function expectValidationIssue(snapshot: Specs.Snapshot, code: string): Protocol.CheckReport {
  const result = expectOk(validateSpec({ snapshot, validation: validationFor(snapshot) }), `validate ${code}`);
  expect(result.passed).toBe(false);
  expect(result.issues.map((issue) => issue.code)).toContain(code);
  return result;
}

// ---------------------------------------------------------------------------
// quality_doc_model_tests
// ---------------------------------------------------------------------------

describe("quality_doc_model_tests | fixture 与原文", () => {
  it("完整 fixture 的每份原文、range 与 parser 独立重读完全一致", () => {
    const snapshot = makeCompleteSnapshot();
    expect(SpecsSnapshotSchema.parse(snapshot)).toEqual(snapshot);
    for (const document of snapshot.documents) {
      const parsed = expectOk(parseSpecDocument({
        file: document.file,
        version: document.version,
        content: document.content,
      }), document.file);
      expect(parsed.document).toEqual(document);
      const expected = snapshot.chunks
        .filter((chunk) => chunk.file === document.file)
        .map(({ id, title, content, summary, startLine, source }) => ({
          id, title, content, summary, startLine, source,
        }));
      expect(parsed.chunks).toEqual(expected);
    }
  });

  it("fixture 路径解析只允许显式 root 内有限相对路径", () => {
    withTempDir((dir) => {
      const first = safeDiskPath(dir, "project-docs/a.txt");
      expect(first.startsWith(resolve(dir))).toBe(true);
      expect(() => safeDiskPath(dir, "../escape.txt")).toThrow(/unsafe|escapes/);
      expect(() => safeDiskPath(dir, "/absolute.txt")).toThrow(/unsafe|escapes/);
      expect(existsSync(resolve(dir, "..", "escape.txt"))).toBe(false);
    });
  });
});

// ---------------------------------------------------------------------------
// unit_chunk_parser
// ---------------------------------------------------------------------------

describe("unit_chunk_parser | spec-evolution/1 原字节与接口投影", () => {
  it("legacy graph-only summaries preserve actual parsed full bytes and public interfaces without weakening explicit summary checks", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "ait-parser-legacy-summary-"));
    const project: Protocol.ProjectContext = { cwd, docsRoot: join(cwd, "project-docs", "docs"),
      metaRoot: join(cwd, "project-docs", ".meta") };
    const version: Protocol.VersionRef = { kind: "baseline" };
    const definitions = [
      { id: "[PRD]-legacy_summary", layer: "prd", title: "Historical product", summary: "index-only product summary",
        raw: "<!-- @id:[PRD]-legacy_summary -->\r\n## Historical product\r\nOriginal requirement Ω.\r\n" },
      { id: "[FSD]-legacy_summary", layer: "fsd", title: "Historical module", summary: "index-only module summary",
        raw: "<!-- @id:[FSD]-legacy_summary -->\r\n## Historical module\r\n### 对外接口\r\nexport function legacyValue(input: string): string;\r\n" },
    ] as const;
    try {
      mkdirSync(project.metaRoot, { recursive: true });
      for (const definition of definitions) {
        const file = join(project.docsRoot, definition.layer, `${definition.id}.md`);
        mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, definition.raw);
      }
      saveModel(join(project.metaRoot, "chunks-index.yaml"), BaselineIndexSchema.parse({ chunks: definitions.map((definition) => ({
        id: definition.id, file: `${definition.layer}/${definition.id}`, heading: definition.title, level: 2,
        summary: definition.summary, metadata: { summary: definition.summary },
      })) }));
      const uri = (definition: typeof definitions[number]): string => `spec:${definition.layer}:baseline:${definition.id}`;
      saveModel(join(project.metaRoot, "specgraph.yaml"), SpecGraphSchema.parse({
        specs: definitions.map((definition) => ({ uri: uri(definition), type: definition.layer, chunk_id: definition.id,
          file: `${definition.layer}/${definition.id}`, title: definition.title, metadata: { summary: definition.summary } })),
        edges: [{ src: uri(definitions[0]), dst: uri(definitions[1]), rel: "derives" }],
      }));
      const snapshot = expectOk(await readSpecSnapshot({ project, version }), "actual legacy summary snapshot");
      expect(snapshot.profile).toBe("legacy-v019");
      for (const definition of definitions) {
        const file = `${definition.layer}/${definition.id}.md`;
        const parsed = expectOk(parseSpecDocument({ file, version, content: definition.raw }), "actual raw legacy document");
        expect(parsed.chunks[0]?.summary).toBeNull();
        const selected = snapshot.chunks.find((chunk) => chunk.id === definition.id);
        expect(selected).toMatchObject({ summary: definition.summary, content: definition.raw,
          source: { sha256: rawSha256(definition.raw) } });
        expect(snapshot.documents.find((document) => document.file === file)).toEqual(parsed.document);
        const full = expectOk(readChunk({ snapshot, chunk: definition.id, projection: "full" }), "legacy metadata summary full bytes");
        expect(full.content).toBe(definition.raw); expect(full.content).not.toContain(definition.summary);
        expect(full.source).toEqual(parsed.chunks[0]?.source); expect(full).not.toHaveProperty("summary");
        const strict = rehashSnapshot({ ...snapshot, profile: "spec-evolution/1" });
        expect(readChunk({ snapshot: strict, chunk: definition.id, projection: "full" }))
          .toMatchObject({ ok: false, code: "SOURCE_INVALID" });
      }
      const projected = expectOk(readChunk({ snapshot, chunk: definitions[1].id, projection: "public-interface" }), "legacy metadata summary public interface");
      expect(projected).toMatchObject({ state: "present", content: "export function legacyValue(input: string): string;\r\n",
        source: { sha256: rawSha256(definitions[1].raw) } });
      expect(JSON.stringify(projected)).not.toContain(definitions[1].summary);

      const explicitRaw = definitions[1].raw.replace("## Historical module\r\n", "## Historical module\r\n<!-- @summary: explicit body summary -->\r\n");
      writeFileSync(join(project.docsRoot, "fsd", `${definitions[1].id}.md`), explicitRaw);
      const explicit = expectOk(await readSpecSnapshot({ project, version }), "actual explicit legacy summary snapshot");
      const explicitChunk = explicit.chunks.find((chunk) => chunk.id === definitions[1].id);
      if (explicitChunk === undefined) throw new Error("Actual explicit legacy chunk is missing");
      expect(explicitChunk.summary).toBe("explicit body summary");
      explicitChunk.summary = definitions[1].summary;
      expect(readChunk({ snapshot: rehashSnapshot(explicit), chunk: definitions[1].id, projection: "full" }))
        .toMatchObject({ ok: false, code: "SOURCE_INVALID" });
    } finally { rmSync(cwd, { recursive: true, force: true }); }
  });

  it("CRLF、Unicode、尾白与无末尾换行保持精确 UTF-8 range/hash", () => {
    const prefix = [
      "前言Ω",
      "~~~~md",
      "<!-- @id:[FSD]-fake -->",
      "### 对外接口",
      "~~~~",
      "",
    ].join("\r\n");
    const raw = [
      "<!-- @id:[FSD]-real -->",
      "## 真实模块",
      "<!-- @summary:  精确摘要  -->",
      "### 对外接口 ###",
      "接口Ω",
      "### 后续",
      "尾白  ",
    ].join("\r\n");
    const content = prefix + raw;
    const parsed = expectOk(parseSpecDocument({
      file: "fsd/[FSD]-real.md",
      version: { kind: "version", id: "v0.3" },
      content,
    }), "parse exact raw");
    expect(parsed.chunks).toHaveLength(1);
    const chunk = at(parsed.chunks, 0, "parsed chunks");
    expect(chunk.id).toBe("[FSD]-real");
    expect(chunk.content).toBe(raw);
    expect(chunk.title).toBe("真实模块");
    expect(chunk.summary).toBe("精确摘要");
    expect(chunk.source.sha256).toBe(rawSha256(raw));
    expect(parsed.document.content).toBe(content);
    expect(parsed.document.sha256).toBe(rawSha256(content));
    expect(parsed.document.headerEndByte).toBe(Buffer.byteLength(prefix, "utf8"));
    expect(parsed.document.chunks).toEqual([{
      id: "[FSD]-real",
      startByte: Buffer.byteLength(prefix, "utf8"),
      endByte: Buffer.byteLength(content, "utf8"),
      sha256: rawSha256(raw),
    }]);
  });

  it.each([
    {
      label: "missing",
      raw: "<!-- @id:[FSD]-one -->\n## One\n正文。\n",
      state: "missing",
      projected: undefined,
    },
    {
      label: "empty",
      raw: "<!-- @id:[FSD]-one -->\n## One\n### 对外接口\n \t\n",
      state: "empty",
      projected: "",
    },
    {
      label: "present",
      raw: "<!-- @id:[FSD]-one -->\n## One\n### 对外接口\nApiΩ\n#### 细节\n仍属接口\n### 后续\n停止\n",
      state: "present",
      projected: "ApiΩ\n#### 细节\n仍属接口\n",
    },
  ])("接口 $label 与完整 source 独立返回", ({ raw, state, projected }) => {
    const built = makeDocumentFixture("fsd/[FSD]-one.md", { kind: "baseline" }, [{
      id: "[FSD]-one",
      layer: "fsd",
      role: "root",
      containingChunk: null,
      title: "One",
      raw,
    }]);
    const snapshot = rehashSnapshot({
      profile: "spec-evolution/1",
      project: { cwd: "C:/one", docsRoot: "C:/one/docs", metaRoot: "C:/one/meta" },
      version: { kind: "baseline" },
      revision: ZERO_SHA256,
      chunks: built.chunks,
      edges: [],
      documents: [built.document],
      artifacts: [],
      testCoverage: [],
      interfaceExports: [],
      dependencyUses: [],
      retiring: [],
    });
    const result = expectOk(readChunk({
      snapshot,
      chunk: "[FSD]-one",
      projection: "public-interface",
    }), `read ${state}`);
    expect(result.state).toBe(state);
    expect(result.source.sha256).toBe(rawSha256(raw));
    if (result.state === "present") expect(result.content).toBe(projected);
    if (result.state === "empty") expect(result.content).toBe("");
    if (result.state === "missing") expect(result).not.toHaveProperty("content");
  });

  it("较长围栏、波浪围栏、缩进代码与引用中的伪标记/标题均不生效", () => {
    const content = [
      "````markdown",
      "<!-- @id:[FSD]-fenced -->",
      "### 对外接口",
      "```",
      "````",
      "~~~~",
      "<!-- @id:[FSD]-tilde -->",
      "~~~~",
      "    <!-- @id:[FSD]-indented -->",
      "> <!-- @id:[FSD]-quoted -->",
      "<!-- @id:[FSD]-real -->",
      "## Real",
      "### 对外接口",
      "Api",
      "",
    ].join("\n");
    const parsed = expectOk(parseSpecDocument({
      file: "fsd/[FSD]-real.md",
      version: { kind: "baseline" },
      content,
    }), "fence parser");
    expect(parsed.chunks.map((chunk) => chunk.id)).toEqual(["[FSD]-real"]);
  });

  it("重复真实接口标题和不成对 surrogate 明确拒绝", () => {
    const duplicate = parseSpecDocument({
      file: "fsd/[FSD]-dup.md",
      version: { kind: "baseline" },
      content: [
        "<!-- @id:[FSD]-dup -->",
        "## Dup",
        "### 对外接口",
        "A",
        "### 对外接口 ###",
        "B",
        "",
      ].join("\n"),
    });
    expect(expectFailure(duplicate, "duplicate interface").code).toBe("SPEC_INVALID");
    const invalidUtf16 = parseSpecDocument({
      file: "fsd/[FSD]-bad.md",
      version: { kind: "baseline" },
      content: "<!-- @id:[FSD]-bad -->\n## Bad\n\ud800",
    });
    const failure = expectFailure(invalidUtf16, "unpaired surrogate");
    expect(failure.code).toBe("SPEC_INVALID");
    expect(failure.details?.issues[0]?.code).toBe("SPEC_UTF8_INVALID");
  });

  it("readChunk 对篡改 document/range/source 不回退为看似正常内容", () => {
    const snapshot = makeCompleteSnapshot();
    const damaged = cloneFixture(snapshot);
    const document = damaged.documents.find((candidate) => candidate.file === "fsd/[FSD]-product.md")!;
    document.sha256 = "f".repeat(64);
    const result = readChunk({
      snapshot: damaged,
      chunk: "[FSD]-product:storage",
      projection: "full",
    });
    const failure = expectFailure(result, "damaged document");
    expect(failure.code).toBe("SOURCE_INVALID");
    expect(failure.details?.issues.map((issue) => issue.code)).toContain("DOCUMENT_IDENTITY_MISMATCH");
  });
});

// ---------------------------------------------------------------------------
// unit_schemas
// ---------------------------------------------------------------------------

describe("unit_schemas | 严格 Specs schema 与共享 hash/storage", () => {
  it("type namespace 的全部具名 runtime schema 与共享函数真实导出", () => {
    const names = [
      "SpecsSemanticRevisionSchema", "SpecsStorageFingerprintSchema", "SpecsMutationRevisionSchema",
      "SpecsHistoryFingerprintSchema", "SpecsReportFingerprintSchema", "SpecsEvidenceFingerprintSchema",
      "SpecsBaselineRecordSchema", "SpecsBaselineIndexSchema", "SpecsStoredGraphSchema",
      "SpecsChunkSchema", "SpecsEdgeSchema", "SpecsArtifactBindingSchema", "SpecsTestCoverageSchema",
      "SpecsChunkRangeSchema", "SpecsDocumentSnapshotSchema", "SpecsChunkSourceRefSchema",
      "SpecsPlacementSchema", "SpecsNodeFactSchema", "SpecsDecisionSchema", "SpecsGraphDeltaSchema",
      "SpecsChangeSetSchema", "SpecsRetiringSliceSchema", "SpecsSnapshotSchema", "SpecsChunkTextSchema",
      "SpecsContinuationOriginSchema", "SpecsContinuationResolutionSchema", "SpecsSpecContinuationSchema",
      "SpecsContinuationDecisionInputSchema", "SpecsSelectedRetirementSourceSchema",
      "SpecsInterfaceTextSchema", "SpecsParseSpecDocumentInputSchema", "SpecsReadChunkInputSchema",
      "SpecsValidationPolicySchema", "SpecsValidationInputSchema", "SpecsChangeBatchSchema",
      "SpecsChangeHistorySchema", "SpecsStorageRoleSchema", "SpecsStorageKeySchema",
      "SpecsStorageEntrySchema", "SpecsLayoutViewSchema", "SpecsStorageSnapshotSchema",
      "SpecsProfileStateSchema", "SpecsMutationSnapshotSchema", "SpecsEvidenceCheckSchema",
      "SpecsVerifiedEvidenceSnapshotSchema", "SpecsConfirmationSchema", "SpecsRestoreScopeSchema",
      "SpecsRestorePlanSchema", "SpecsProposalSchema", "SpecsTestTargetSchema", "SpecsTestScopeSchema",
      "SpecsArtifactResolutionSchema", "SpecsParsedSpecChunkSchema", "SpecsParsedSpecDocumentSchema",
      "VersionLifecycleProjectionSchema", "HistoricalVersionLifecycleProjectionSchema",
      "LayerLifecycleStateSchema", "ArtifactOriginalsSchema", "SpecEvolutionVersionMetaSchema",
      "hashSnapshot", "hashStorage", "hashMutation", "hashChangeBatch", "hashHistory",
      "hashReport", "hashEvidence", "materializeSpecStorage",
    ];
    for (const name of names) expect(docModelSchemas, name).toHaveProperty(name);
  });

  it("migration restore correlation 与既有 receipt/reuse effects 经实际 storage codec 往返不丢字段或改写状态", () => {
    withTempDir((dir) => {
      const project: Protocol.ProjectContext = {
        cwd: dir, docsRoot: join(dir, "project-docs", "docs"), metaRoot: join(dir, "project-docs", ".meta"),
      };
      const receipt: MigrationAuthorizedEffect = {
        mutationId: "old-receipt-request", kind: "receipt", before: "1".repeat(64), after: "2".repeat(64), paths: ["src/legacy.ts"],
      };
      const reuse: MigrationAuthorizedEffect = {
        mutationId: "old-reuse-request", kind: "reuse", before: "2".repeat(64), after: "3".repeat(64), paths: ["src/other.ts"],
      };
      const restore: MigrationAuthorizedEffect = {
        mutationId: "restore-frozen-preview-correlation", kind: "restore", before: "3".repeat(64), after: "4".repeat(64), paths: ["src/legacy.ts"],
      };
      const before = makeIncompleteMigrationWorking(project, {
        artifactState: { status: "pending", evidenceId: null }, authorizedEffects: [receipt, reuse],
      });
      const original = cloneFixture(before);
      const semantic = cloneFixture(before.semantic);
      semantic.migration!.authorizedEffects = [receipt, restore, reuse];
      const materialized = rematerializeMutation(before, semantic);
      seedStorage(dir, materialized.storage);
      const migrationPath = materialized.storage.layout.view.migrationPath!;
      const entry = materialized.storage.entries.find((item) => item.path === migrationPath)!;
      if (entry.state !== "loaded") throw new Error("migration codec did not produce loaded bytes");
      const bytes = readFileSync(safeDiskPath(dir, migrationPath));
      expect(rawSha256(bytes)).toBe(entry.sha256);
      expect(bytes.toString("utf8").endsWith("\n")).toBe(true);
      const envelope = parseYaml(bytes.toString("utf8")) as { schema: string; state: unknown };
      expect(envelope.schema).toBe("spec-migration/1");
      const parsed = SpecsSnapshotSchema.parse({ ...materialized.semantic, migration: envelope.state });
      expect(parsed).toEqual(materialized.semantic);
      expect(parsed.migration?.authorizedEffects).toEqual([receipt, restore, reuse]);
      expect(parsed.migration?.artifactStates).toEqual(before.semantic.migration?.artifactStates);
      expect(parsed.migration?.artifactStates[0]).toMatchObject({ status: "pending", evidenceId: null });
      expect(parsed.migration?.baselineFingerprint).toBe(before.semantic.migration?.baselineFingerprint);
      expect(parsed.migration?.dispositions).toEqual(before.semantic.migration?.dispositions);
      expect(expectOk(materializeSpecStorage({
        before: materialized, after: parsed, history: materialized.history, profileState: materialized.profileState,
      }), "revalidate round-tripped migration codec").writes.changes).toEqual([]);
      expect(before).toEqual(original);
    });
  });

  it.each([
    { label: "unknown kind", patch: { kind: "restored" }, field: "kind" },
    { label: "invented verification field", patch: { verified: true }, field: "verified" },
    { label: "invalid paths type", patch: { paths: "src/legacy.ts" }, field: "paths" },
  ])("migration restore effect 严格拒绝 $label 并定位实际字段", ({ patch, field }) => {
    const fixture = makeIncompleteMigrationWorking({
      cwd: "D:/restore-schema", docsRoot: "D:/restore-schema/project-docs/docs", metaRoot: "D:/restore-schema/project-docs/.meta",
    }, {
      artifactState: { status: "pending", evidenceId: null },
      authorizedEffects: [{
        mutationId: "restore-preview-correlation", kind: "restore", before: "1".repeat(64), after: "2".repeat(64), paths: ["src/legacy.ts"],
      }],
    });
    const original = cloneFixture(fixture.semantic);
    const damaged = cloneFixture(fixture.semantic);
    const effect = damaged.migration!.authorizedEffects[0]!;
    const result = SpecsSnapshotSchema.safeParse({
      ...damaged, migration: { ...damaged.migration!, authorizedEffects: [{ ...effect, ...patch }] },
    });
    expect(result.success).toBe(false);
    if (!result.success) expect(unknownFieldPaths(result.error)).toContain(`migration.authorizedEffects.0.${field}`);
    expect(fixture.semantic).toEqual(original);
  });

  it("embedded WriteSet 接受 directoryMode/afterMode 的 0 与 0777 边界", () => {
    const snapshot = makeCompleteSnapshot();
    const before = makeMaterializedMutation(snapshot);
    const changes = currentModelChanges(snapshot);
    const proposal = expectOk(proposeSpecChange({
      before,
      changes,
      validation: validationFor(
        snapshot,
        "final",
        false,
        changes.decisions.map((decision) => decision.id),
      ),
    }), "proposal mode schema fixture");

    for (const mode of [0, 0o777]) {
      const candidate = cloneFixture(proposal);
      candidate.writes = {
        scope: { root: "D:/schema-write-set", directoryMode: mode },
        changes: [{
          path: "nested/output.bin",
          before: { state: "absent" },
          action: "write",
          bytes: new Uint8Array([0, 1, 255]),
          afterMode: mode,
        }],
      };
      const parsed = SpecsProposalSchema.parse(candidate);
      expect(parsed.writes.scope.directoryMode).toBe(mode);
      expect(parsed.writes.changes[0]).toMatchObject({ action: "write", afterMode: mode });
    }
  });

  it("embedded WriteSet 拒绝非法 mode、delete 分支字段与未知字段", () => {
    const snapshot = makeCompleteSnapshot();
    const before = makeMaterializedMutation(snapshot);
    const changes = currentModelChanges(snapshot);
    const proposal = expectOk(proposeSpecChange({
      before,
      changes,
      validation: validationFor(
        snapshot,
        "final",
        false,
        changes.decisions.map((decision) => decision.id),
      ),
    }), "proposal invalid mode fixture");
    const writeSet = (directoryMode: unknown, afterMode: unknown): unknown => ({
      ...cloneFixture(proposal),
      writes: {
        scope: { root: "D:/schema-write-set", directoryMode },
        changes: [{
          path: "nested/output.bin",
          before: { state: "absent" },
          action: "write",
          bytes: new Uint8Array([1]),
          afterMode,
        }],
      },
    });
    for (const mode of [-1, 0o1000, 1.5]) {
      expect(SpecsProposalSchema.safeParse(writeSet(mode, 0)).success).toBe(false);
      expect(SpecsProposalSchema.safeParse(writeSet(0, mode)).success).toBe(false);
    }

    for (const writes of [
      {
        scope: { root: "D:/schema-write-set" },
        changes: [{
          path: "nested/output.bin",
          before: { state: "loaded", sha256: "a".repeat(64) },
          action: "delete",
          afterMode: 0o600,
        }],
      },
      {
        scope: { root: "D:/schema-write-set", __drift: true },
        changes: [],
      },
      {
        scope: { root: "D:/schema-write-set" },
        changes: [{
          path: "nested/output.bin",
          before: { state: "absent" },
          action: "write",
          bytes: new Uint8Array([1]),
          __drift: true,
        }],
      },
    ]) {
      expect(SpecsProposalSchema.safeParse({ ...cloneFixture(proposal), writes }).success)
        .toBe(false);
    }
  });

  it("历史 VersionMeta.lifecycle/1 只读兼容并保留原顺序，checkpoints 可只含层子集", () => {
    const lifecycle: HistoricalVersionLifecycleProjection = {
      protocol: "spec-lifecycle/1" as const,
      mutationRevision: "a".repeat(64),
      committedBatchIds: ["chg-prd-1", "chg-fsd-1"],
      invalidatedBatchIds: ["chg-old-prd"],
      startCheckpoint: "b".repeat(64),
      checkpoints: {
        prd: "c".repeat(64),
        tdd: "d".repeat(64),
      },
    };
    expect(HistoricalVersionLifecycleProjectionSchema.parse(lifecycle)).toEqual(lifecycle);
    expect(VersionLifecycleProjectionSchema.safeParse(lifecycle).success).toBe(false);
    const parsed = VersionMetaSchema.parse({ ...MIN_VERSION_META, lifecycle });
    expect(parsed.lifecycle).toEqual(lifecycle);
    expect(parsed.lifecycle?.committedBatchIds).toEqual(["chg-prd-1", "chg-fsd-1"]);
    expect(HistoricalVersionLifecycleProjectionSchema.parse({ ...lifecycle, checkpoints: {} }).checkpoints)
      .toEqual({});
    withTempDir((dir) => {
      const path = join(dir, "version-with-lifecycle.yaml");
      writeFileSync(path, dumpModel(parsed), "utf8");
      const bytes = readFileSync(path);
      expect(loadModel(path, VersionMetaSchema)).toEqual(parsed);
      expect(readFileSync(path)).toEqual(bytes);
    });
  });

  it("legacy VersionMeta 缺 lifecycle 时保持 absent；schema 不伪造外部 profile 判定", () => {
    const legacy = VersionMetaSchema.parse(MIN_VERSION_META);
    expect(legacy).not.toHaveProperty("lifecycle");

    const lifecycle = {
      protocol: "spec-lifecycle/1" as const,
      mutationRevision: "1".repeat(64),
      committedBatchIds: [],
      invalidatedBatchIds: [],
      startCheckpoint: "2".repeat(64),
      checkpoints: {},
    };
    const structurallyValid = VersionMetaSchema.parse({ ...MIN_VERSION_META, lifecycle });
    expect(structurallyValid.lifecycle).toEqual(lifecycle);
    expect(structurallyValid).not.toHaveProperty("profile");
    expect(VersionMetaSchema.safeParse({
      ...MIN_VERSION_META,
      lifecycle,
      profile: "spec-evolution/1",
    }).success).toBe(false);
  });

  it.each([
    {
      label: "committed 重复 batch ID",
      path: "lifecycle.committedBatchIds.1",
      mutate(value: Record<string, unknown>) {
        value["committedBatchIds"] = ["chg-a", "chg-a"];
      },
    },
    {
      label: "invalidated 重复 batch ID",
      path: "lifecycle.invalidatedBatchIds.1",
      mutate(value: Record<string, unknown>) {
        value["invalidatedBatchIds"] = ["chg-z", "chg-z"];
      },
    },
    {
      label: "committed/invalidated 交集",
      path: "lifecycle.invalidatedBatchIds.0",
      mutate(value: Record<string, unknown>) {
        value["committedBatchIds"] = ["chg-same"];
        value["invalidatedBatchIds"] = ["chg-same"];
      },
    },
    {
      label: "空 batch ID",
      path: "lifecycle.committedBatchIds.0",
      mutate(value: Record<string, unknown>) {
        value["committedBatchIds"] = [""];
      },
    },
    {
      label: "mutationRevision 非小写 SHA256",
      path: "lifecycle.mutationRevision",
      mutate(value: Record<string, unknown>) {
        value["mutationRevision"] = "A".repeat(64);
      },
    },
    {
      label: "startCheckpoint 长度错误",
      path: "lifecycle.startCheckpoint",
      mutate(value: Record<string, unknown>) {
        value["startCheckpoint"] = "b".repeat(63);
      },
    },
    {
      label: "checkpoint hash 错误",
      path: "lifecycle.checkpoints.prd",
      mutate(value: Record<string, unknown>) {
        value["checkpoints"] = { prd: "not-a-sha256" };
      },
    },
    {
      label: "checkpoint 非法 codegen key",
      path: "lifecycle.checkpoints.codegen",
      mutate(value: Record<string, unknown>) {
        value["checkpoints"] = { codegen: "c".repeat(64) };
      },
    },
    {
      label: "lifecycle 未知字段",
      path: "lifecycle.request",
      mutate(value: Record<string, unknown>) {
        value["request"] = "不得进入版本头";
      },
    },
    {
      label: "lifecycle 缺完整字段",
      path: "lifecycle.checkpoints",
      mutate(value: Record<string, unknown>) {
        delete value["checkpoints"];
      },
    },
  ])("VersionMeta.lifecycle 拒绝 $label", ({ path, mutate }) => {
    const lifecycle: Record<string, unknown> = {
      protocol: "spec-lifecycle/1",
      mutationRevision: "a".repeat(64),
      committedBatchIds: ["chg-a"],
      invalidatedBatchIds: ["chg-z"],
      startCheckpoint: "b".repeat(64),
      checkpoints: { fsd: "c".repeat(64) },
    };
    mutate(lifecycle);
    const result = VersionMetaSchema.safeParse({ ...MIN_VERSION_META, lifecycle });
    expect(result.success).toBe(false);
    if (!result.success) expect(unknownFieldPaths(result.error)).toContain(path);
  });

  it("未知字段、缺失值、稀疏数组、循环数据与非有限数字按真实类型拒绝", () => {
    const snapshot = makeCompleteSnapshot();
    const chunk = cloneFixture(snapshot.chunks[0]!);
    expect(SpecsChunkSchema.safeParse({ ...chunk, unknown: true }).success).toBe(false);
    expect(SpecsChunkSchema.safeParse({ ...chunk, title: undefined }).success).toBe(false);
    expect(SpecsBaselineRecordSchema.safeParse({
      id: "x", file: "prd/x.md", heading: "x", level: Number.POSITIVE_INFINITY,
      summary: null, metadata: {},
    }).success).toBe(false);

    const cyclic: Record<string, unknown> = {};
    cyclic["self"] = cyclic;
    expect(SpecsBaselineRecordSchema.safeParse({
      id: "x", file: "prd/x.md", heading: "x", level: 1, summary: null, metadata: cyclic,
    }).success).toBe(false);

    const sparse = cloneFixture(snapshot);
    const sparseChunks = new Array<Specs.Chunk>(1);
    sparse.chunks = sparseChunks;
    expect(SpecsSnapshotSchema.safeParse(sparse).success).toBe(false);

  });

  it("实际 NUL 域前缀与 bytes 描述符固定向量稳定", () => {
    expect(expectOk(hashHistory(null), "hashHistory null")).toBe(
      "b4e76fae1e37db364cad047044eed3a6e222ab0dcd4f585a2c860f09f796ca17",
    );
    const bytes = new Uint8Array([0, 255]);
    const storage: Omit<Specs.StorageSnapshot, "fingerprint"> = {
      protocol: "spec-storage/1",
      project: { cwd: "C:/ignored", docsRoot: "C:/ignored/docs", metaRoot: "C:/ignored/meta" },
      layout: {
        view: {
          version: { kind: "baseline" },
          documentsRoot: "d",
          graphPath: "g",
          indexPath: "i",
          historyPath: null,
          migrationPath: null,
          retiringPath: "r",
        },
        profilePath: "p",
      },
      completeRoots: [],
      entries: [{
        path: "p",
        key: { role: "auxiliary", version: null, file: null },
        state: "loaded",
        sha256: "06eb7d6a69ee19e5fbdf749018d3d2abfa04bcbd1365db312eb86dc7169389b8",
        bytes,
      }],
    };
    expect(expectOk(hashStorage(storage), "hashStorage bytes vector")).toBe(
      "357fbd0b8a9b66f59441e5c7894b2955de5cc728ebf0cd812150a51ac4fd410e",
    );
  });

  it("set-like 集合与绝对项目路径不影响 semantic hash，decision 顺序仍影响 change hash", () => {
    const snapshot = makeCompleteSnapshot();
    const { revision: _revision, ...base } = snapshot;
    const shuffled = cloneFixture(base);
    shuffled.project = { cwd: "Z:/other", docsRoot: "Z:/other/docs", metaRoot: "Z:/other/meta" };
    shuffled.chunks.reverse();
    shuffled.documents.reverse();
    shuffled.edges.reverse();
    shuffled.artifacts.reverse();
    shuffled.testCoverage.reverse();
    shuffled.dependencyUses.reverse();
    expect(expectOk(hashSnapshot(base), "base semantic hash")).toBe(
      expectOk(hashSnapshot(shuffled), "shuffled semantic hash"),
    );

    const decisions: Specs.Decision[] = [
      { id: "[TDD]-model", action: "keep", before: sourceRef(snapshot, "[TDD]-model"), reason: "keep model" },
      { id: "[TDD]-storage", action: "keep", before: sourceRef(snapshot, "[TDD]-storage"), reason: "keep storage" },
    ];
    const common = {
      baseRevision: "2".repeat(64),
      validation: validationFor(snapshot),
      candidateSemanticRevision: snapshot.revision,
      reportFingerprint: "3".repeat(64),
    };
    const first = expectOk(hashChangeBatch({
      ...common,
      changes: { decisions, graph: emptyGraphDelta() },
    }), "ordered decisions");
    const second = expectOk(hashChangeBatch({
      ...common,
      changes: { decisions: [...decisions].reverse(), graph: emptyGraphDelta() },
    }), "reversed decisions");
    expect(first).not.toBe(second);
  });

  it("report/evidence 对规定集合稳定排序，同时拒绝重复身份", () => {
    const snapshot = makeCompleteSnapshot();
    const validation = validationFor(snapshot);
    const issues: Protocol.Issue[] = [
      { code: "B", message: "b", severity: "warning", chunk: "z" },
      { code: "A", message: "a", severity: "block", chunk: "a" },
    ];
    expect(expectOk(hashReport({ candidateRevision: snapshot.revision, validation, issues }), "report one")).toBe(
      expectOk(hashReport({ candidateRevision: snapshot.revision, validation, issues: [...issues].reverse() }), "report two"),
    );
    const evidenceBase = {
      protocol: "spec-evidence/1" as const,
      semanticRevision: snapshot.revision,
      policyFingerprint: validation.policy.fingerprint,
    };
    const checks: Specs.EvidenceCheck[] = [
      {
        id: "b", kind: "acceptance", subjects: ["b", "a"], targets: ["z", "a"], runId: "run-b",
        status: "valid", recordFingerprint: "4".repeat(64), sourceFingerprint: "5".repeat(64),
        checkFingerprint: "6".repeat(64),
      },
      {
        id: "a", kind: "review", subjects: ["x"], targets: ["y"], runId: null,
        status: "valid", recordFingerprint: "7".repeat(64), sourceFingerprint: "8".repeat(64),
        checkFingerprint: "9".repeat(64),
      },
    ];
    expect(expectOk(hashEvidence({ ...evidenceBase, checks }), "evidence one")).toBe(
      expectOk(hashEvidence({ ...evidenceBase, checks: [...checks].reverse() }), "evidence two"),
    );
    const duplicate = hashEvidence({
      ...evidenceBase,
      checks: [{ ...checks[0]!, subjects: ["a", "a"] }],
    });
    expect(expectFailure(duplicate, "duplicate evidence subject").code).toBe("SOURCE_INVALID");
  });

  it("完整 storage 前态无操作零写入、保留未知 auxiliary，缺 root/meta 明确失败", () => {
    const snapshot = makeCompleteSnapshot();
    const mutation = makeMaterializedMutation(snapshot);
    const noOp = expectOk(materializeSpecStorage({
      before: mutation,
      after: snapshot,
      history: null,
      profileState: mutation.profileState,
    }), "no-op materialization");
    expect(noOp.writes.changes).toEqual([]);
    expect(noOp.storage.fingerprint).toBe(mutation.storage.fingerprint);
    const auxiliary = noOp.storage.entries.find((entry) => entry.path === "project-docs/notes/keep.txt");
    expect(auxiliary?.state).toBe("loaded");

    const missingRoot = rehashMutation({
      ...cloneFixture(mutation),
      storage: rehashStorage({ ...cloneFixture(mutation.storage), completeRoots: [] }),
      revision: ZERO_SHA256,
    });
    expect(expectFailure(materializeSpecStorage({
      before: missingRoot,
      after: snapshot,
      history: null,
      profileState: missingRoot.profileState,
    }), "missing complete root").code).toBe("SOURCE_MISSING");

    const damagedStorage = cloneFixture(mutation.storage);
    damagedStorage.entries = damagedStorage.entries.filter((entry) => entry.key.role !== "index");
    const missingMeta = rehashMutation({
      ...cloneFixture(mutation),
      storage: rehashStorage(damagedStorage),
      revision: ZERO_SHA256,
    });
    expect(expectFailure(materializeSpecStorage({
      before: missingMeta,
      after: snapshot,
      history: null,
      profileState: missingMeta.profileState,
    }), "missing index prestate").code).toBe("SOURCE_MISSING");
  });

  it("相同 semantic 与不同真实 raw storage 产生不同 storage/mutation 身份", () => {
    const snapshot = makeCompleteSnapshot();
    const first = makeMaterializedMutation(snapshot, "aux-a\n");
    const second = makeMaterializedMutation(snapshot, "aux-b\n");
    expect(first.semantic.revision).toBe(second.semantic.revision);
    expect(first.storage.fingerprint).not.toBe(second.storage.fingerprint);
    expect(first.revision).not.toBe(second.revision);
  });

  it("数字样式 metadata 键按字符串身份完整保留，不执行或丢弃", () => {
    const parsed = SpecsBaselineRecordSchema.parse({
      id: "record",
      file: "prd/record.md",
      heading: "Record",
      level: 1,
      summary: null,
      metadata: { "10": "ten", "2": "two", alpha: true },
    });
    expect(parsed.metadata).toEqual({ "2": "two", "10": "ten", alpha: true });
  });

  it("新 Specs VersionRef 只接受 v<major>.<minor>，SpecFile 拒绝 alias/遍历/缺后缀", () => {
    const parseInput = docModelSchemas.SpecsParseSpecDocumentInputSchema;
    expect(parseInput.safeParse({
      file: "fsd/[FSD]-valid.md",
      version: { kind: "version", id: "v0.21" },
      content: "",
    }).success).toBe(true);
    for (const id of ["v-test", "v01.2", "v1", "1.2", "v1.-1", "v1.2.3"]) {
      expect(parseInput.safeParse({
        file: "fsd/[FSD]-valid.md",
        version: { kind: "version", id },
        content: "",
      }).success, id).toBe(false);
    }
    for (const file of [
      "../fsd/[FSD]-escape.md",
      "fsd/../[FSD]-escape.md",
      "/fsd/[FSD]-absolute.md",
      "fsd\\[FSD]-windows.md",
      "fsd/[FSD]-missing_suffix",
      "docs/[FSD]-wrong_layer.md",
    ]) {
      expect(parseInput.safeParse({
        file,
        version: { kind: "baseline" },
        content: "",
      }).success, file).toBe(false);
    }
  });
});

// ---------------------------------------------------------------------------
// 普通生命周期与所选制品原态
// ---------------------------------------------------------------------------

describe("unit_schemas | 普通生命周期/2 与所选制品原态", () => {
  it("reads the physical delta format only with the indexed projection and preserves the real parent", () => {
    const parent = { based_on: "v0.1", conflicts_with: [], merge_after: [] };
    const base = { version: "v0.2", created_at: ISO, phase: "empty", dependencies: parent, projection: "indexed/1" };
    const current = { ...base, storage_format: "delta/1" };
    const original = cloneFixture(current);
    const decoded = SpecEvolutionVersionMetaSchema.parse(parseYaml(dumpModel(current)));
    expect(decoded).toMatchObject({ version: "v0.2", projection: "indexed/1", storage_format: "delta/1", dependencies: parent });
    expect(SpecEvolutionVersionMetaSchema.parse(parseYaml(dumpModel(base)))).not.toHaveProperty("storage_format");
    const { projection: _projection, ...unmarked } = current;
    const withoutProjection = SpecEvolutionVersionMetaSchema.safeParse(unmarked);
    expect(withoutProjection.success).toBe(false);
    if (withoutProjection.success) throw new Error("Physical delta metadata requires its logical projection");
    expect(issuePaths(withoutProjection.error)).toContain("storage_format");
    expect(SpecEvolutionVersionMetaSchema.safeParse({ ...current, storage_format: "delta/2" }).success).toBe(false);
    const historical = VersionMetaSchema.parse(MIN_VERSION_META);
    expect(historical.revert_anchor?.docs_ref).toBe("refs/tags/ait/v3.5");
    expect(historical).not.toHaveProperty("storage_format");
    expect(current).toEqual(original);
  });

  it("LayerLifecycleState 保留完整 base、原始诉求、工作轮次和层 epoch；新 lifecycle/2 配对 base.revision", () => {
    const base = makeMaterializedMutation(makeCompleteSnapshot());
    const text = "完整原始诉求\r\n保留 Unicode Ω 与尾白。  \r\n";
    const state: LayerLifecycleState = {
      schema: "ait-layer-lifecycle/2",
      version: "v0.1",
      instanceId: "round-doc-model",
      epochs: { prd: 2, fsd: 1, tdd: 0 },
      originalRequest: { text, fingerprint: rawSha256(text) },
      base,
    };
    const parsed: LayerLifecycleState = LayerLifecycleStateSchema.parse(state);
    expect(parsed).toEqual(state);
    expect(parsed.originalRequest?.text).toBe(text);
    expect(LayerLifecycleStateSchema.parse({ ...state, originalRequest: null }).originalRequest).toBeNull();

    const originalBytes = base.storage.entries.find((entry) => entry.state === "loaded");
    const copiedBytes = parsed.base.storage.entries.find((entry) => entry.state === "loaded");
    if (originalBytes?.state !== "loaded" || copiedBytes?.state !== "loaded") {
      throw new Error("Ordinary lifecycle base must retain its complete raw storage bytes");
    }
    expect(copiedBytes.bytes).toEqual(originalBytes.bytes);
    expect(copiedBytes.bytes.buffer === originalBytes.bytes.buffer).toBe(false);
    const beforeBytes = new Uint8Array(originalBytes.bytes);
    copiedBytes.bytes[0] = (copiedBytes.bytes[0]! + 1) & 255;
    expect(originalBytes.bytes).toEqual(beforeBytes);

    const lifecycle: VersionLifecycleProjection = {
      protocol: "spec-lifecycle/2",
      mutationRevision: base.revision,
      committedBatchIds: ["chg-prd", "chg-fsd"],
      invalidatedBatchIds: ["chg-old"],
      baseRevision: state.base.revision,
    };
    expect(VersionLifecycleProjectionSchema.parse(lifecycle)).toEqual(lifecycle);
    const current = SpecEvolutionVersionMetaSchema.parse({
      version: state.version, created_at: ISO, phase: "prd-creating", lifecycle,
    });
    expect(current.lifecycle).toEqual(lifecycle);
    expect(current.lifecycle?.baseRevision).toBe(state.base.revision);
    expect(current).not.toHaveProperty("recovery_journal");
    expect(current.lifecycle).not.toHaveProperty("startCheckpoint");
    expect(current.lifecycle).not.toHaveProperty("checkpoints");
    expect(VersionMetaSchema.parse(current).lifecycle).toEqual(lifecycle);
    expect(SpecEvolutionVersionMetaSchema.parse(JSON.parse(JSON.stringify(current)))).toEqual(current);
    withTempDir((dir) => {
      const file = join(dir, "ordinary-lifecycle.yaml");
      writeFileSync(file, dumpModel(current), "utf8");
      expect(loadModel(file, SpecEvolutionVersionMetaSchema)).toEqual(current);
    });

    for (const value of [
      { ...state, instanceId: "" },
      { ...state, epochs: { ...state.epochs, prd: -1 } },
      { ...state, originalRequest: { text, fingerprint: "invalid" } },
      { ...state, schema: "ait-layer-lifecycle/1" },
    ]) expect(LayerLifecycleStateSchema.safeParse(value).success).toBe(false);
  });

  it("新 lifecycle/2 拒绝缺失/非法 baseRevision、批次冲突与旧检查点字段", () => {
    const lifecycle: VersionLifecycleProjection = {
      protocol: "spec-lifecycle/2", mutationRevision: "a".repeat(64),
      committedBatchIds: ["chg-a"], invalidatedBatchIds: ["chg-z"], baseRevision: "b".repeat(64),
    };
    const { baseRevision: _baseRevision, ...missingBase } = lifecycle;
    const invalid = [
      { field: "baseRevision", value: missingBase },
      { field: "baseRevision", value: { ...lifecycle, baseRevision: "B".repeat(64) } },
      { field: "committedBatchIds.1", value: { ...lifecycle, committedBatchIds: ["chg-a", "chg-a"] } },
      { field: "invalidatedBatchIds.0", value: { ...lifecycle, invalidatedBatchIds: ["chg-a"] } },
      { field: "startCheckpoint", value: { ...lifecycle, startCheckpoint: "c".repeat(64) } },
      { field: "checkpoints", value: { ...lifecycle, checkpoints: {} } },
    ];
    for (const { field, value } of invalid) {
      const result = VersionLifecycleProjectionSchema.safeParse(value);
      expect(result.success, field).toBe(false);
      if (result.success) throw new Error("Invalid ordinary lifecycle accepted: " + field);
      expect(unknownFieldPaths(result.error)).toContain(field);
      expect(SpecEvolutionVersionMetaSchema.safeParse({
        version: "v0.1", created_at: ISO, lifecycle: value,
      }).success).toBe(false);
    }
    const historical = {
      protocol: "spec-lifecycle/1", mutationRevision: lifecycle.mutationRevision,
      committedBatchIds: [], invalidatedBatchIds: [], startCheckpoint: lifecycle.baseRevision, checkpoints: {},
    };
    expect(VersionMetaSchema.parse({ version: "v0.1", created_at: ISO, lifecycle: historical }).lifecycle)
      .toEqual(historical);
    expect(SpecEvolutionVersionMetaSchema.safeParse({
      version: "v0.1", created_at: ISO, lifecycle: historical,
    }).success).toBe(false);
  });

  it("ArtifactOriginals 只保存所选目标的 absent/loaded 原态，JSON 往返保留字节文件与模式", () => {
    const target = "src/model.ts";
    const originals: ArtifactOriginals = {
      schema: "ait-artifact-originals/1", version: "v0.1", instanceId: "round-doc-model",
      entries: [
        { target: "src/new.ts", owner: "[TDD]-new", tdd: "tdd/[TDD]-new.md", state: "absent" },
        { target, owner: "[TDD]-model", tdd: "tdd/[TDD]-model.md", state: "loaded",
          sha256: rawSha256(new Uint8Array([0, 13, 10, 255])), mode: 0o644,
          bytesFile: "originals/" + rawSha256(target) + ".bin" },
      ],
    };
    const parsed: ArtifactOriginals = ArtifactOriginalsSchema.parse(originals);
    expect(parsed).toEqual(originals);
    expect(ArtifactOriginalsSchema.parse(JSON.parse(JSON.stringify(parsed)))).toEqual(originals);
    expect(ArtifactOriginalsSchema.parse({ ...originals, entries: [] }).entries).toEqual([]);
    expect(parsed.entries[0]).not.toHaveProperty("bytesFile");
    expect(parsed.entries[0]).not.toHaveProperty("sha256");
    const loaded = originals.entries[1]!;
    for (const entries of [
      [loaded, cloneFixture(loaded)],
      [{ ...loaded, target: "../foreign.ts" }],
      [{ ...loaded, sha256: "invalid" }],
      [{ ...loaded, mode: -1 }],
      [{ ...loaded, bytesFile: "originals/" + ZERO_SHA256 + ".bin" }],
      [{ ...originals.entries[0]!, sha256: ZERO_SHA256 }],
    ]) expect(ArtifactOriginalsSchema.safeParse({ ...originals, entries }).success).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// unit_model_validator
// ---------------------------------------------------------------------------

describe("unit_model_validator | 完整图与严格结构门禁", () => {
  it("递归模块、真实 TEST、唯一制品、接口依赖的完整正例 final 零 issue", () => {
    const snapshot = makeCompleteSnapshot();
    const report = expectOk(validateSpec({ snapshot, validation: validationFor(snapshot) }), "complete graph");
    expect(report.passed).toBe(true);
    expect(report.issues).toEqual([]);
    expect(report.fingerprint).toMatch(/^[0-9a-f]{64}$/);
  });

  it("初始化空 prestate 可作为存储输入，但 fsd/tdd/final candidate 不得冒充有效规格", () => {
    const complete = makeCompleteSnapshot();
    const empty = rehashSnapshot({
      ...cloneFixture(complete),
      chunks: [], edges: [], documents: [], artifacts: [], testCoverage: [],
      interfaceExports: [], dependencyUses: [], retiring: [], revision: ZERO_SHA256,
    });
    for (const stage of ["fsd", "tdd", "final"] as const) {
      const report = expectOk(validateSpec({
        snapshot: empty,
        validation: validationFor(empty, stage, stage !== "final", []),
      }), `empty ${stage}`);
      expect(report.passed, stage).toBe(false);
      expect(report.issues.map((issue) => issue.code), stage).toContain("PRD_NOT_UNIQUE");
    }
  });

  it.each([
    {
      label: "幽灵端点",
      code: "MISSING_ENDPOINT",
      mutate(snapshot: Specs.Snapshot) {
        snapshot.edges.push({ src: "[FSD]-product-model:worker", dst: "[TDD]-ghost", rel: "details" });
      },
    },
    {
      label: "第二根 FSD",
      code: "ROOT_FSD_NOT_UNIQUE",
      mutate(snapshot: Specs.Snapshot) {
        snapshot.edges.push({ src: "[PRD]-product", dst: "[FSD]-product-model", rel: "derives" });
      },
    },
    {
      label: "TDD 跨 FSD 多父",
      code: "STRUCTURE_INVALID",
      mutate(snapshot: Specs.Snapshot) {
        snapshot.edges.push({ src: "[FSD]-product:model", dst: "[TDD]-model", rel: "details" });
      },
    },
    {
      label: "制品路径撞车",
      code: "TARGET_NOT_UNIQUE",
      mutate(snapshot: Specs.Snapshot) {
        const binding = snapshot.artifacts.find((item) => item.owner === "[TDD]-storage")!;
        binding.target = "src/model.ts";
      },
    },
    {
      label: "结构断链孤儿",
      code: "ORPHAN_CHUNK",
      mutate(snapshot: Specs.Snapshot) {
        snapshot.edges = snapshot.edges.filter((edge) => edge.rel !== "derives");
      },
    },
    {
      label: "跨层 depends_on",
      code: "DEPENDENCY_INVALID",
      mutate(snapshot: Specs.Snapshot) {
        snapshot.edges.push({ src: "[FSD]-product:model", dst: "[TDD]-storage", rel: "depends_on" });
      },
    },
    {
      label: "依赖环",
      code: "DEPENDENCY_CYCLE",
      mutate(snapshot: Specs.Snapshot) {
        snapshot.edges.push({ src: "[FSD]-product:storage", dst: "[FSD]-product:model", rel: "depends_on" });
        snapshot.dependencyUses.push({
          consumer: "[FSD]-product:storage", provider: "[FSD]-product:model", symbols: ["ModelApi"],
          boundaryConsumer: "[FSD]-product:storage", boundaryProvider: "[FSD]-product:model",
        });
      },
    },
    {
      label: "结构树成环",
      code: "SPEC_CYCLE",
      mutate(snapshot: Specs.Snapshot) {
        snapshot.edges.push({
          src: "[FSD]-product-model:worker",
          dst: "[FSD]-product",
          rel: "decomposes",
        });
      },
    },
    {
      label: "非叶普通职责直接 details",
      code: "FSD_CHILD_MODE_INVALID",
      mutate(snapshot: Specs.Snapshot) {
        snapshot.edges.push({ src: "[FSD]-product:model", dst: "[TDD]-model", rel: "details" });
      },
    },
  ])("$label 返回 $code 且不是 schema 假失败", ({ code, mutate }) => {
    const snapshot = cloneFixture(makeCompleteSnapshot());
    mutate(snapshot);
    expectValidationIssue(rehashSnapshot(snapshot), code);
  });

  it("非叶父 TEST 直接 details 测试 TDD 是明确正例，普通职责仍全部 decomposes", () => {
    const snapshot = makeCompleteSnapshot();
    const parentTestEdge = snapshot.edges.find((edge) => edge.src === "[FSD]-product:TEST");
    expect(parentTestEdge).toEqual({
      src: "[FSD]-product:TEST", dst: "[TDD]-product_module_tests", rel: "details",
    });
    const report = expectOk(validateSpec({ snapshot, validation: validationFor(snapshot) }), "non-leaf TEST exception");
    expect(report.passed).toBe(true);
  });

  it("新 profile 文件名与真实根不一致、依赖提供方空接口分别阻断", () => {
    const snapshot = makeCompleteSnapshot();
    const moved = rebuildFile(
      snapshot,
      "fsd/[FSD]-product.md",
      fileInputs(snapshot, "fsd/[FSD]-product.md"),
      "fsd/[FSD]-wrong.md",
    );
    expectValidationIssue(moved, "NAMING_INVALID");

    const emptyProvider = replaceChunkRaw(snapshot, "[FSD]-product:storage", [
      "<!-- @id:[FSD]-product:storage -->",
      "## Storage boundary",
      "### 对外接口",
      "",
    ].join("\n"));
    expectValidationIssue(emptyProvider, "INTERFACE_MISSING");
  });

  it.each(["derives", "decomposes", "details", "depends_on"])(
    "已存储新 profile 正文中的真实 YAML %s 关系声明阻断",
    (relation) => {
      const snapshot = makeCompleteSnapshot();
      const contaminated = replaceChunkRaw(snapshot, "[TDD]-storage", [
        "<!-- @id:[TDD]-storage -->",
        "## Storage file",
        "```yaml",
        `${relation}:`,
        "  - src: a",
        "    dst: b",
        "```",
        "",
      ].join("\n"));
      expectValidationIssue(contaminated, "MARKDOWN_CONTAINS_RELATION");
    },
  );

  it("真实 @ref/@extract 阻断，普通 prose、inline code 与非 YAML fenced 示例不误判", () => {
    for (const marker of ["ref", "extract"] as const) {
      const snapshot = makeCompleteSnapshot();
      const contaminated = replaceChunkRaw(snapshot, "[TDD]-storage", [
        "<!-- @id:[TDD]-storage -->",
        "## Storage file",
        `<!-- @${marker}:fsd/[FSD]-product#[FSD]-product:storage -->`,
        "",
      ].join("\n"));
      expectValidationIssue(contaminated, "MARKDOWN_CONTAINS_RELATION");
    }
    const harmless = [
      "<!-- @id:[TDD]-storage -->",
      "## Storage file",
      "正文讨论 depends_on 这个词，但没有关系实例。",
      "`<!-- @ref:example -->`",
      "```text",
      "derives:",
      "  - src: example",
      "```",
      "",
    ].join("\n");
    const safe = replaceChunkRaw(makeCompleteSnapshot(), "[TDD]-storage", harmless);
    const report = expectOk(validateSpec({ snapshot: safe, validation: validationFor(safe) }), "harmless examples");
    expect(report.passed).toBe(true);
    expect(scanContentRelations("```yaml\nderives:\n  - a\n```", "fsd")).toEqual([]);
  });

  it("required 只接受显式退役 root，slice context 与不存在 migration source 均不算删除", () => {
    const base = makeCompleteSnapshot();
    const version = base.version;
    const retiredRoot = makeDocumentFixture("tdd/[TDD]-retired_root.md", version, [{
      id: "[TDD]-retired_root",
      layer: "tdd",
      role: "root",
      containingChunk: null,
      title: "Retired root",
      raw: "<!-- @id:[TDD]-retired_root -->\n## Retired root\nold\n",
    }]);
    const context = makeDocumentFixture("prd/[PRD]-retired_context.md", version, [{
      id: "[PRD]-retired_context",
      layer: "prd",
      role: "root",
      containingChunk: null,
      title: "Context only",
      raw: "<!-- @id:[PRD]-retired_context -->\n## Context only\nold context\n",
    }]);
    const withRetiring = rehashSnapshot({
      ...cloneFixture(base),
      retiring: [{
        id: `ret-${"a".repeat(64)}`,
        sourceRevision: base.revision,
        roots: ["[TDD]-retired_root"],
        chunks: [...retiredRoot.chunks, ...context.chunks],
        documents: [retiredRoot.document, context.document],
        edges: [],
        artifacts: [{
          tdd: "tdd/[TDD]-retired_root.md",
          owner: "[TDD]-retired_root",
          target: "src/retired.ts",
        }],
        testCoverage: [],
        interfaceExports: [],
        dependencyUses: [],
        reason: "explicit old root plus context",
        obligations: [{ owner: "[TDD]-retired_root", target: "src/retired.ts", evidenceId: null }],
      }],
    });
    const explicit = expectOk(validateSpec({
      snapshot: withRetiring,
      validation: validationFor(withRetiring, "final", false, ["[TDD]-retired_root"]),
    }), "explicit retired root");
    expect(explicit.issues.map((issue) => issue.code)).not.toContain("REQUIRED_INVALID");
    const contextOnly = expectOk(validateSpec({
      snapshot: withRetiring,
      validation: validationFor(withRetiring, "final", false, ["[PRD]-retired_context"]),
    }), "retiring context only");
    expect(contextOnly.issues.map((issue) => issue.code)).toContain("REQUIRED_INVALID");

    const migrationSource = makeDocumentFixture("tdd/[TDD]-old_source.md", version, [{
      id: "[TDD]-old_source",
      layer: "tdd",
      role: "root",
      containingChunk: null,
      title: "Old source",
      raw: "<!-- @id:[TDD]-old_source -->\n## Old source\nold\n",
    }]);
    const invalidMigration = cloneFixture(base);
    invalidMigration.migration = {
      protocol: "spec-migration/1",
      baselineFingerprint: "b".repeat(64),
      sourceChunks: migrationSource.chunks,
      sourceEdges: [],
      sourceDocuments: [migrationSource.document],
      sourceTestCoverage: [],
      sourceInterfaceExports: [],
      sourceDependencyUses: [],
      artifacts: [],
      auxiliaryFiles: [],
      dispositions: {
        protocol: "spec-migration/1",
        chunks: [{
          source_id: "[TDD]-nonexistent_old",
          before_hash: "c".repeat(64),
          action: "retire",
          target_ids: [],
          reason: "invalid ghost disposition",
        }],
        artifacts: [],
        auxiliary_files: [],
      },
      observation: {
        revision: "d".repeat(64), hostCommit: "host", docsCommit: "docs",
        specRevision: "e".repeat(64), configRevision: "f".repeat(64),
      },
      expectedArtifacts: [],
      authorizedEffects: [],
      artifactStates: [],
    };
    const migrationSnapshot = rehashSnapshot(invalidMigration);
    const ghostMigration = expectOk(validateSpec({
      snapshot: migrationSnapshot,
      validation: validationFor(migrationSnapshot, "final", false, ["[TDD]-nonexistent_old"]),
    }), "ghost migration disposition");
    expect(ghostMigration.issues.map((issue) => issue.code)).toContain("REQUIRED_INVALID");
  });
});

// ---------------------------------------------------------------------------
// unit_spec_model 查询
// ---------------------------------------------------------------------------

describe("unit_spec_model | 查询、制品与 TEST 范围", () => {
  it("queryRelations 三方向/关系过滤、默认全部与空 rels 的语义精确", () => {
    const snapshot = makeCompleteSnapshot();
    const target = "[FSD]-product:model";
    const both = expectOk(queryRelations({ snapshot, target }), "query both");
    expect(both.found).toBe(true);
    expect(both.edges).toEqual([
      { src: "[FSD]-product:model", dst: "[FSD]-product-model", rel: "decomposes" },
      { src: "[FSD]-product:model", dst: "[FSD]-product:storage", rel: "depends_on" },
    ]);
    expect(expectOk(queryRelations({ snapshot, target, direction: "out", rels: ["depends_on"] }), "query filtered").edges)
      .toEqual([{ src: target, dst: "[FSD]-product:storage", rel: "depends_on" }]);
    expect(expectOk(queryRelations({ snapshot, target, rels: [] }), "query empty rels")).toEqual({
      found: true,
      edges: [],
    });
    expect(expectOk(queryRelations({ snapshot, target: "[FSD]-ghost" }), "query ghost")).toEqual({
      found: false,
      edges: [],
    });
  });

  it("resolveArtifact 使用精确 TDD SpecFile、真实根 owner 与聚合 FSD", () => {
    const snapshot = makeCompleteSnapshot();
    expect(expectOk(resolveArtifact({ snapshot, tdd: "tdd/[TDD]-model.md" }), "resolve model"))
      .toEqual({
        tdd: "tdd/[TDD]-model.md",
        fsd: "fsd/[FSD]-product-model.md",
        owner: "[TDD]-model",
        target: "src/model.ts",
        revision: snapshot.revision,
      });
    expect(expectFailure(resolveArtifact({ snapshot, tdd: "[TDD]-model" }), "non-file tdd"))
      .toMatchObject({ code: "USAGE_ERROR", details: { issues: [expect.objectContaining({ field: "input.tdd" })] } });
  });

  it("readTestScope 先精确 chunk 后精确文件，只返回本文件主 TEST 且保留 child/unit 字段", () => {
    const snapshot = makeCompleteSnapshot();
    const byChunk = expectOk(readTestScope({ snapshot, target: "[FSD]-product:model" }), "scope by chunk");
    const byFile = expectOk(readTestScope({ snapshot, target: "fsd/[FSD]-product.md" }), "scope by file");
    expect(byChunk).toEqual(byFile);
    expect(byChunk.targets).toEqual([{
      id: "[FSD]-product:TEST",
      kind: "module",
      ownerFile: "fsd/[FSD]-product.md",
      subjectChunks: ["[FSD]-product:model", "[FSD]-product:storage"],
      testTdds: ["tdd/[TDD]-product_module_tests.md"],
      childTests: ["[FSD]-product-model:TEST", "[FSD]-product-storage:TEST"],
      unitTargets: [],
      requiredRuns: [{
        id: "module_product",
        testTdd: "tdd/[TDD]-product_module_tests.md",
        scenario: "[TDD]-product_module_tests:TEST",
      }],
    }]);
    expect(byChunk.pending).toEqual([]);
  });

  it("缺 coverage 返回 SPEC_PENDING；幽灵 coverage 返回 SPEC_INVALID", () => {
    const snapshot = makeCompleteSnapshot();
    const pendingSnapshot = rehashSnapshot({
      ...cloneFixture(snapshot),
      testCoverage: snapshot.testCoverage.filter((coverage) => coverage.test !== "[FSD]-product-model:TEST"),
    });
    const pending = expectOk(readTestScope({
      snapshot: pendingSnapshot,
      target: "fsd/[FSD]-product-model.md",
    }), "pending scope");
    expect(pending.targets).toEqual([]);
    expect(pending.pending.map((issue) => issue.code)).toEqual(["SPEC_PENDING"]);

    const ghost = cloneFixture(snapshot);
    ghost.testCoverage[0]!.subjects.push("[FSD]-ghost");
    const failure = expectFailure(readTestScope({
      snapshot: rehashSnapshot(ghost),
      target: "fsd/[FSD]-product.md",
    }), "ghost coverage");
    expect(failure.code).toBe("SPEC_INVALID");
  });

  it("49 节点深链/共享 DAG 查询只返回单跳边，不枚举组合路径", () => {
    const base = makeCompleteSnapshot();
    const file = "fsd/[FSD]-product.md";
    const extras: FixtureChunkInput[] = Array.from({ length: 49 }, (_, index) => {
      const suffix = `node_${String(index).padStart(2, "0")}`;
      return {
        id: `[FSD]-product:${suffix}`,
        layer: "fsd" as const,
        role: "responsibility" as const,
        containingChunk: "[FSD]-product",
        title: suffix,
        raw: [
          `<!-- @id:[FSD]-product:${suffix} -->`,
          `## ${suffix}`,
          "### 对外接口",
          `export interface Api_${suffix} { value: string }`,
          "",
        ].join("\n"),
      };
    });
    let snapshot = rebuildFile(base, file, [...fileInputs(base, file), ...extras]);
    const edges: Specs.Edge[] = [];
    for (let index = 0; index < 48; index += 1) {
      edges.push({
        src: `[FSD]-product:node_${String(index).padStart(2, "0")}`,
        dst: `[FSD]-product:node_${String(index + 1).padStart(2, "0")}`,
        rel: "depends_on",
      });
      if (index % 2 === 0 && index + 2 < 49) {
        edges.push({
          src: `[FSD]-product:node_${String(index).padStart(2, "0")}`,
          dst: `[FSD]-product:node_${String(index + 2).padStart(2, "0")}`,
          rel: "depends_on",
        });
      }
    }
    snapshot = rehashSnapshot({ ...snapshot, edges: [...snapshot.edges, ...edges] });
    const result = expectOk(queryRelations({
      snapshot,
      target: "[FSD]-product:node_24",
      direction: "both",
      rels: ["depends_on"],
    }), "bounded graph query");
    expect(result.found).toBe(true);
    expect(result.edges.length).toBeLessThanOrEqual(4);
    expect(result.edges.every((edge) => edge.src.endsWith("node_24") || edge.dst.endsWith("node_24"))).toBe(true);
  });
});

function modifyChunkChange(
  snapshot: Specs.Snapshot,
  id: Protocol.ChunkId,
  content: string,
  reason = "modify exact chunk",
): Specs.ChangeSet {
  return {
    decisions: [{
      id,
      action: "modify",
      before: sourceRef(snapshot, id),
      content,
      reason,
    }],
    graph: emptyGraphDelta(),
  };
}

function currentModelChanges(snapshot: Specs.Snapshot): Specs.ChangeSet {
  const root = snapshot.chunks.find((chunk) => chunk.id === "[TDD]-model")!;
  const modifiedRoot = [
    "<!-- @id:[TDD]-model -->",
    "## Model file",
    "完整文件设计 v2，保持原身份。",
    "",
  ].join("\n");
  const added = [
    "<!-- @id:[TDD]-model:new_helper -->",
    "## New helper",
    "新增内部设计。",
    "",
  ].join("\n");
  return {
    decisions: [
      {
        id: root.id,
        action: "modify",
        before: sourceRef(snapshot, root.id),
        content: modifiedRoot,
        reason: "update model design",
      },
      {
        id: "[TDD]-model:new_helper",
        action: "add",
        content: added,
        placement: { file: root.file, after: root.id },
        reason: "add an independent helper",
      },
    ],
    graph: {
      ...emptyGraphDelta(),
      nodes: {
        set: [{
          id: "[TDD]-model:new_helper",
          file: root.file,
          layer: "tdd",
          containingChunk: root.id,
          role: "responsibility",
        }],
        remove: [],
      },
    },
  };
}

function historicalModelChanges(snapshot: Specs.Snapshot): Specs.ChangeSet {
  const changes = currentModelChanges(snapshot);
  const legacyHelper = "[TDD]-model:legacy_helper";
  const test = "[TDD]-model:TEST";
  changes.decisions.splice(1, 0, {
    id: legacyHelper,
    action: "delete",
    before: sourceRef(snapshot, legacyHelper),
    reason: "retire the old helper in the archived batch",
  });
  changes.decisions.push({
    id: test,
    action: "keep",
    before: sourceRef(snapshot, test),
    reason: "preserve the original TEST contract",
  });
  changes.graph.nodes.remove.push(legacyHelper);
  return changes;
}

type HistoricalChangeFixture = Pick<Specs.Proposal, "after" | "history" | "report"> & {
  writes: Specs.Proposal["writes"] | null;
};

function projectHistoryFixture(input: {
  before: Specs.MutationSnapshot;
  changes: Specs.ChangeSet;
  validation: Specs.ValidationInput;
}): Protocol.Result<HistoricalChangeFixture> {
  const { before, changes, validation } = input;
  const previousHistory: Specs.ChangeHistory = before.history ?? {
    protocol: "spec-change/1",
    basedOnRevision: before.revision,
    batches: [],
  };
  // The archive request is fixture data. Projection computes the resulting
  // semantic and report fingerprints from the complete source snapshot.
  const archivedBatch: Omit<Specs.ChangeBatch, "id"> = {
    baseRevision: before.revision,
    changes,
    validation,
    candidateSemanticRevision: before.semantic.revision,
    reportFingerprint: ZERO_SHA256,
  };
  const digest = hashChangeBatch(archivedBatch);
  if (!digest.ok) return digest;
  const history = docModelSchemas.SpecsChangeHistorySchema.parse({
    ...previousHistory,
    batches: [...previousHistory.batches, { ...archivedBatch, id: "chg-" + digest.data }],
  });
  const projected = projectHistoricalSpecChange({
    before,
    history,
    batchIndex: previousHistory.batches.length,
    changes,
  });
  if (!projected.ok) return projected;
  const { after, report } = projected.data;
  if (!report.passed) {
    return { ok: true, data: { after, report, history: previousHistory, writes: null } };
  }
  if (after.history === null) throw new Error("A projected design batch must include its history");
  const materialized = materializeSpecStorage({ before, after: after.semantic, history: after.history,
    profileState: after.profileState });
  if (!materialized.ok) return materialized;
  return { ok: true, data: { after, report, history: after.history, writes: materialized.data.writes } };
}

function evidenceFor(working: Specs.MutationSnapshot): Specs.VerifiedEvidenceSnapshot {
  const checks: Specs.EvidenceCheck[] = [];
  let sequence = 0;
  const addCheck = (
    kind: Specs.EvidenceCheck["kind"],
    id: string,
    subjects: Protocol.ChunkId[],
    targets: Protocol.ProjectPath[],
    runId: string | null,
  ): void => {
    sequence += 1;
    checks.push({
      id,
      kind,
      subjects,
      targets,
      runId,
      status: "valid",
      recordFingerprint: rawSha256(`record:${kind}:${id}:${sequence}`),
      sourceFingerprint: rawSha256(`source:${working.semantic.revision}:${kind}:${id}`),
      checkFingerprint: rawSha256(`check:${working.policy.fingerprint}:${kind}:${id}`),
    });
  };
  addCheck(
    "review",
    "review-storage-boundary",
    ["[FSD]-product:storage"],
    ["fsd/[FSD]-product.md"],
    null,
  );
  for (const binding of working.semantic.artifacts) {
    addCheck("generation", `generation-${binding.owner}`, [binding.owner], [binding.target], null);
  }
  for (const coverage of working.semantic.testCoverage) {
    for (const run of coverage.requiredRuns) {
      if (run.testTdd === undefined) throw new Error(`The /1 evidence fixture requires a test TDD for ${run.id}`);
      addCheck("acceptance", `acceptance-${run.id}`, [coverage.test], [run.testTdd], run.id);
    }
  }
  for (const slice of working.semantic.retiring) {
    for (const obligation of slice.obligations) {
      addCheck(
        "retirement",
        `retirement-${obligation.owner}-${obligation.target}`,
        [obligation.owner],
        [obligation.target],
        null,
      );
    }
  }
  const withoutFingerprint = {
    protocol: "spec-evidence/1" as const,
    semanticRevision: working.semantic.revision,
    policyFingerprint: working.policy.fingerprint,
    checks,
  };
  return {
    ...withoutFingerprint,
    fingerprint: expectOk(hashEvidence(withoutFingerprint), "evidence fixture"),
  };
}

function confirmationFor(
  working: Specs.MutationSnapshot,
  evidence: Specs.VerifiedEvidenceSnapshot,
  validation: Specs.ValidationInput,
): Specs.Confirmation {
  const report = expectOk(validateSpec({ snapshot: working.semantic, validation }), "promotion report");
  expect(report.passed).toBe(true);
  return {
    semanticRevision: working.semantic.revision,
    storageFingerprint: working.storage.fingerprint,
    policyFingerprint: working.policy.fingerprint,
    historyFingerprint: expectOk(hashHistory(working.history), "promotion history"),
    evidenceFingerprint: evidence.fingerprint,
    reportFingerprint: report.fingerprint,
  };
}

function expectStorageOnDisk(root: string, storage: Specs.StorageSnapshot): void {
  for (const entry of storage.entries) {
    const path = safeDiskPath(root, entry.path);
    if (entry.state === "absent") {
      expect(existsSync(path), entry.path).toBe(false);
    } else {
      expect(existsSync(path), entry.path).toBe(true);
      expect(new Uint8Array(readFileSync(path)), entry.path).toEqual(entry.bytes);
      expect(rawSha256(readFileSync(path)), entry.path).toBe(entry.sha256);
    }
  }
}

// ---------------------------------------------------------------------------
// unit_spec_model 变更提案
// ---------------------------------------------------------------------------

describe("unit_spec_model | apply/retiring/冲突与不可变性", () => {
  it("当前提案整批拒绝重复新增、同文修改、显式删留和移除现行节点", () => {
    const before = makeMaterializedMutation(makeCompleteSnapshot());
    const original = cloneFixture(before);
    const snapshot = before.semantic;
    const root = snapshot.chunks.find((chunk) => chunk.id === "[TDD]-model")!;
    const legacy = snapshot.chunks.find((chunk) => chunk.id === "[TDD]-model:legacy_helper")!;
    const validation = validationFor(snapshot, "tdd", false, []);

    const duplicate = currentModelChanges(snapshot);
    duplicate.decisions = [{ id: root.id, action: "add", content: root.content,
      placement: { file: root.file, after: null }, reason: "attempt to add an existing identity" }];
    const sameBody = currentModelChanges(snapshot);
    sameBody.decisions[0] = { id: root.id, action: "modify", before: sourceRef(snapshot, root.id),
      content: root.content, reason: "attempt to record unchanged bytes as a modification" };
    const beforeHash = currentModelChanges(snapshot);
    const modification = beforeHash.decisions.find((decision) => decision.action === "modify")!;
    modification.before.documentSha256 = ZERO_SHA256;
    expect(expectFailure(proposeSpecChange({ before, changes: beforeHash, validation }), "stale document hash").code)
      .toBe("STALE_INPUT");

    const replacement = currentModelChanges(snapshot);
    replacement.graph.nodes.remove.push(legacy.id);
    const cases: { changes: Specs.ChangeSet; field: string; chunk: string }[] = [
      { changes: duplicate, field: "changes.decisions", chunk: root.id },
      { changes: sameBody, field: "changes.decisions.content", chunk: root.id },
      { changes: replacement, field: "changes.graph.nodes.remove", chunk: legacy.id },
    ];
    for (const action of ["keep", "delete"] as const) {
      const changes = currentModelChanges(snapshot);
      changes.decisions.push({ id: legacy.id, action, before: sourceRef(snapshot, legacy.id), reason: "legacy action" });
      cases.push({ changes, field: "changes.decisions.action", chunk: legacy.id });
    }
    for (const { changes, field, chunk } of cases) {
      const rejected = expectFailure(proposeSpecChange({ before, changes, validation }), field);
      expect(rejected.code).toBe("MUTATION_CONFLICT");
      expect(rejected.details).toMatchObject({ effect: "none", issues: [expect.objectContaining({ field, chunk })] });
      expect(before).toEqual(original);
    }
  });

  it("最后结构来源被移除时保留候选节点供诊断且不产生写集", () => {
    const original = makeMaterializedMutation(makeCompleteSnapshot());
    const before = cloneFixture(original);
    const beforeBody = before.semantic.chunks.find((chunk) => chunk.id === "[TDD]-model")!;
    const changes = isolateFileChanges(before);
    const rejected = expectOk(proposeSpecChange({ before, changes,
      validation: validationFor(before.semantic, "fsd", true, [beforeBody.id]),
    }), "reject removal of the last structural source");
    expect(rejected.report.passed).toBe(false);
    expect(rejected.report.issues).toContainEqual(expect.objectContaining({
      code: "ORPHAN_CHUNK", severity: "block", chunk: beforeBody.id,
    }));
    expect(rejected.after.semantic.chunks).toContainEqual(beforeBody);
    expect(rejected.after.semantic.retiring).toEqual([]);
    expect(rejected.after.semantic.continuation).toBeUndefined();
    expect(rejected.after.storage).toEqual(original.storage);
    expect(rejected.after.history).toEqual(original.history);
    expect(rejected.writes.changes).toEqual([]);
    expect(before).toEqual(original);
  });

  it("读取旧批次的 add/modify/delete/keep 保留原义及完整来源", () => {
    const snapshot = makeCompleteSnapshot();
    const before = makeMaterializedMutation(snapshot);
    const original = cloneFixture(before);
    const changes = historicalModelChanges(snapshot);
    const required = changes.decisions.map((decision) => decision.id);
    const proposal = expectOk(projectHistoryFixture({
      before,
      changes,
      validation: validationFor(snapshot, "tdd", false, required),
    }), "historical four-action batch");
    expect(before).toEqual(original);
    expect(proposal.report.passed).toBe(true);
    expect(proposal.writes?.changes.length).toBeGreaterThan(0);
    expect(proposal.writes?.changes.every((change) => change.path.startsWith("project-docs/"))).toBe(true);
    expect(proposal.after.semantic.chunks.some((chunk) => chunk.id === "[TDD]-model:new_helper")).toBe(true);
    expect(proposal.after.semantic.chunks.some((chunk) => chunk.id === "[TDD]-model:legacy_helper")).toBe(false);
    expect(proposal.after.semantic.chunks.find((chunk) => chunk.id === "[TDD]-model")?.content)
      .toContain("完整文件设计 v2");
    expect(proposal.history.batches).toHaveLength(1);
    expect(proposal.history.batches[0]?.changes).toEqual(changes);
    expect(proposal.history.batches[0]?.id).toMatch(/^chg-[0-9a-f]{64}$/);
    expect(proposal.after.history).toEqual(proposal.history);
    const stored = proposal.after.storage.entries.find((entry) => entry.key.role === "history");
    if (stored?.state !== "loaded") throw new Error("Expected persisted history bytes");
    const { history } = JSON.parse(Buffer.from(stored.bytes).toString("utf8")) as { history: unknown };
    const decoded = docModelSchemas.SpecsChangeHistorySchema.parse(history);
    expect(decoded.batches[0]?.changes.decisions.map((decision) => decision.action))
      .toEqual(["modify", "delete", "add", "keep"]);
    expect(decoded.batches[0]?.changes).toEqual(changes);
    expect(decoded.batches[0]?.candidateSemanticRevision).toBe(proposal.after.semantic.revision);
    expect(decoded.batches[0]?.reportFingerprint).toBe(proposal.report.fingerprint);
    const replayed = expectOk(projectHistoricalSpecChange({ before, history: decoded, batchIndex: 0, changes }),
      "reproject the actual decoded batch");
    const expected = cloneFixture({ after: proposal.after, report: proposal.report });
    const expectedBatch = expected.after.history?.batches[0];
    if (expectedBatch === undefined) throw new Error("Expected the historical change batch");
    // The history codec sorts required chunk identities as a set.
    expectedBatch.validation.required.sort();
    expect(decoded.batches[0]?.validation.required).toEqual(expectedBatch.validation.required);
    expect(replayed).toEqual(expected);
    const archivedRemoval: Specs.ChangeSet = {
      decisions: [changes.decisions.find((decision) => decision.action === "delete")!],
      graph: emptyGraphDelta(),
    };
    const rejected = expectFailure(proposeSpecChange({ before: proposal.after, changes: archivedRemoval,
      validation: validationFor(proposal.after.semantic, "tdd", false, []),
    }), "reject an archived chunk as a current delete");
    expect(rejected.details).toMatchObject({ effect: "none", issues: [expect.objectContaining({
      field: "changes.decisions.action", chunk: "[TDD]-model:legacy_helper",
    })] });
    expect(proposal.after.semantic.retiring.length).toBeGreaterThan(0);
    expect(proposal.after.semantic.retiring.flatMap((slice) => slice.chunks.map((chunk) => chunk.id)))
      .toContain("[TDD]-model:legacy_helper");
  });

  it("陈旧 before hash、node set/remove 冲突与不存在 edge remove 均在候选前拒绝", () => {
    const snapshot = makeCompleteSnapshot();
    const before = makeMaterializedMutation(snapshot);
    const stale = modifyChunkChange(snapshot, "[TDD]-model", [
      "<!-- @id:[TDD]-model -->", "## Model file", "stale", "",
    ].join("\n"));
    (stale.decisions[0] as Extract<Specs.Decision, { action: "modify" }>).before.range.sha256 = "f".repeat(64);
    expect(expectFailure(proposeSpecChange({
      before,
      changes: stale,
      validation: validationFor(snapshot, "final", false, ["[TDD]-model"]),
    }), "stale before").code).toBe("STALE_INPUT");

    const conflicting = modifyChunkChange(snapshot, "[TDD]-model", [
      "<!-- @id:[TDD]-model -->", "## Model file", "conflict", "",
    ].join("\n"));
    conflicting.graph.nodes.set.push({
      id: "[TDD]-model", file: "tdd/[TDD]-model.md", layer: "tdd",
      containingChunk: null, role: "root",
    });
    conflicting.graph.nodes.remove.push("[TDD]-model");
    expect(expectFailure(proposeSpecChange({
      before,
      changes: conflicting,
      validation: validationFor(snapshot, "final", false, ["[TDD]-model"]),
    }), "node conflict").code).toBe("MUTATION_CONFLICT");

    const missingEdge = modifyChunkChange(snapshot, "[TDD]-model", [
      "<!-- @id:[TDD]-model -->", "## Model file", "edge", "",
    ].join("\n"));
    missingEdge.graph.remove.push({ src: "[PRD]-product", dst: "[TDD]-model", rel: "details" });
    expect(expectFailure(proposeSpecChange({
      before,
      changes: missingEdge,
      validation: validationFor(snapshot, "final", false, ["[TDD]-model"]),
    }), "missing edge remove").code).toBe("MUTATION_CONFLICT");
  });

  it("同 anchor 多 add 严格按 decisions 顺序；显式移动保留身份；循环/缺 node 拒绝", () => {
    const snapshot = makeCompleteSnapshot();
    const before = makeMaterializedMutation(snapshot);
    const root = "[TDD]-model";
    const additions = ["a_helper", "b_helper"].map((name) => ({
      id: `[TDD]-model:${name}`,
      raw: [`<!-- @id:[TDD]-model:${name} -->`, `## ${name}`, name, ""].join("\n"),
    }));
    const changes: Specs.ChangeSet = {
      decisions: additions.map((item) => ({
        id: item.id,
        action: "add" as const,
        content: item.raw,
        placement: { file: "tdd/[TDD]-model.md", after: root },
        reason: `add ${item.id}`,
      })),
      graph: {
        ...emptyGraphDelta(),
        nodes: {
          set: additions.map((item) => ({
            id: item.id,
            file: "tdd/[TDD]-model.md",
            layer: "tdd" as const,
            containingChunk: root,
            role: "responsibility" as const,
          })),
          remove: [],
        },
      },
    };
    const proposal = expectOk(proposeSpecChange({
      before,
      changes,
      validation: validationFor(snapshot, "final", false, additions.map((item) => item.id)),
    }), "same-anchor adds");
    const order = proposal.after.semantic.documents
      .find((document) => document.file === "tdd/[TDD]-model.md")!.chunks
      .map((range) => range.id);
    expect(order.slice(0, 3)).toEqual([root, additions[0]!.id, additions[1]!.id]);

    const move: Specs.ChangeSet = {
      decisions: [{
        id: "[TDD]-model:legacy_helper",
        action: "modify",
        before: sourceRef(snapshot, "[TDD]-model:legacy_helper"),
        content: snapshot.chunks.find((chunk) => chunk.id === "[TDD]-model:legacy_helper")!.content
          + "已重新整理内部设计。\n",
        placement: { file: "tdd/[TDD]-model.md", after: "[TDD]-model:TEST" },
        reason: "move helper after TEST",
      }],
      graph: emptyGraphDelta(),
    };
    const moved = expectOk(proposeSpecChange({
      before,
      changes: move,
      validation: validationFor(snapshot, "final", false, ["[TDD]-model:legacy_helper"]),
    }), "move existing chunk");
    expect(moved.after.semantic.documents.find((document) => document.file === "tdd/[TDD]-model.md")?.chunks
      .map((range) => range.id).slice(-2)).toEqual(["[TDD]-model:TEST", "[TDD]-model:legacy_helper"]);

    const cycleIds = ["[TDD]-model:cycle_a", "[TDD]-model:cycle_b"];
    const cycle: Specs.ChangeSet = {
      decisions: [
        {
          id: cycleIds[0]!, action: "add",
          content: `<!-- @id:${cycleIds[0]} -->\n## A\na\n`,
          placement: { file: "tdd/[TDD]-model.md", after: cycleIds[1]! }, reason: "cycle a",
        },
        {
          id: cycleIds[1]!, action: "add",
          content: `<!-- @id:${cycleIds[1]} -->\n## B\nb\n`,
          placement: { file: "tdd/[TDD]-model.md", after: cycleIds[0]! }, reason: "cycle b",
        },
      ],
      graph: {
        ...emptyGraphDelta(),
        nodes: {
          set: cycleIds.map((id) => ({
            id, file: "tdd/[TDD]-model.md", layer: "tdd" as const,
            containingChunk: root, role: "responsibility" as const,
          })),
          remove: [],
        },
      },
    };
    expect(expectFailure(proposeSpecChange({
      before,
      changes: cycle,
      validation: validationFor(snapshot, "final", false, cycleIds),
    }), "placement cycle").code).toBe("MUTATION_CONFLICT");

    const missingNode = cloneFixture(cycle);
    missingNode.decisions = [missingNode.decisions[0]!];
    missingNode.graph.nodes.set = [];
    expect(expectFailure(proposeSpecChange({
      before,
      changes: missingNode,
      validation: validationFor(snapshot, "final", false, [cycleIds[0]!]),
    }), "missing add node").code).toBe("MUTATION_CONFLICT");
  });

  it("GraphDelta interface export 的合同 hash 由 core 从真实投影计算，同键 set/remove 冲突", () => {
    const snapshot = makeCompleteSnapshot();
    const before = makeMaterializedMutation(snapshot);
    const boundary = "[FSD]-product:storage";
    const changes: Specs.ChangeSet = {
      decisions: [],
      graph: {
        ...emptyGraphDelta(),
        interfaceExports: {
          set: [{
            boundary,
            symbol: "StorageApi",
            definition: boundary,
            implementation: boundary,
          }],
          remove: [],
        },
      },
    };
    const proposal = expectOk(proposeSpecChange({
      before,
      changes,
      validation: validationFor(snapshot, "final", false, [boundary]),
    }), "interface export proposal");
    const projected = expectOk(readChunk({ snapshot, chunk: boundary, projection: "public-interface" }), "provider projection");
    if (projected.state !== "present") throw new Error("provider interface should be present");
    expect(proposal.after.semantic.interfaceExports).toEqual([{
      boundary,
      symbol: "StorageApi",
      definition: boundary,
      implementation: boundary,
      contractSha256: rawSha256(projected.content),
    }]);

    const conflict = cloneFixture(changes);
    conflict.graph.interfaceExports.remove.push({ boundary, symbol: "StorageApi" });
    expect(expectFailure(proposeSpecChange({
      before,
      changes: conflict,
      validation: validationFor(snapshot, "final", false, [boundary]),
    }), "interface set/remove conflict").code).toBe("MUTATION_CONFLICT");
  });

  it("语义校验失败返回可检查 candidate 与真实 report，但零写入且调用方前态/磁盘不变", () => {
    const snapshot = makeCompleteSnapshot();
    const before = makeMaterializedMutation(snapshot);
    const originalBefore = cloneFixture(before);
    const content = [
      "<!-- @id:[FSD]-product:storage -->",
      "## Storage boundary",
      "### 对外接口",
      "",
    ].join("\n");
    const changes = modifyChunkChange(snapshot, "[FSD]-product:storage", content, "empty provider");
    const proposal = expectOk(proposeSpecChange({
      before,
      changes,
      validation: validationFor(snapshot, "final", false, ["[FSD]-product:storage"]),
    }), "failed validation proposal");
    expect(proposal.report.passed).toBe(false);
    expect(proposal.report.issues.map((issue) => issue.code)).toContain("INTERFACE_MISSING");
    expect(proposal.writes.changes).toEqual([]);
    expect(before).toEqual(originalBefore);
    expect(proposal.after.semantic.chunks.find((chunk) => chunk.id === "[FSD]-product:storage")?.content)
      .not.toContain("StorageApi");
    withTempDir((dir) => {
      seedStorage(dir, before.storage);
      expect(proposal.writes.changes).toEqual([]);
      expectStorageOnDisk(dir, before.storage);
    });
    expect(before.semantic.chunks.find((chunk) => chunk.id === "[FSD]-product:storage")?.content)
      .toContain("StorageApi");
  });

  it("读取历史同 ID TDD 改绑新 target 显式保存旧 binding/原字节 obligation，active 仅一个 owner", () => {
    const snapshot = makeCompleteSnapshot();
    const before = makeMaterializedMutation(snapshot);
    const changes: Specs.ChangeSet = {
      decisions: [{
        id: "[TDD]-model",
        action: "keep",
        before: sourceRef(snapshot, "[TDD]-model"),
        reason: "move artifact target without losing old ownership",
      }],
      graph: {
        ...emptyGraphDelta(),
        artifactBindings: {
          set: [{
            tdd: "tdd/[TDD]-model.md",
            owner: "[TDD]-model",
            target: "src/model-v2.ts",
          }],
          removeOwners: [],
        },
      },
    };
    const proposal = expectOk(projectHistoryFixture({
      before,
      changes,
      validation: validationFor(snapshot, "tdd", false, ["[TDD]-model"]),
    }), "binding move");
    expect(proposal.report.passed).toBe(true);
    expect(proposal.after.semantic.artifacts.filter((binding) => binding.owner === "[TDD]-model"))
      .toEqual([{ tdd: "tdd/[TDD]-model.md", owner: "[TDD]-model", target: "src/model-v2.ts" }]);
    const oldEvidence = proposal.after.semantic.retiring.find((slice) =>
      slice.obligations.some((obligation) => obligation.target === "src/model.ts"));
    expect(oldEvidence).toBeDefined();
    expect(oldEvidence?.sourceRevision).toBe(snapshot.revision);
    expect(oldEvidence?.artifacts).toContainEqual({
      tdd: "tdd/[TDD]-model.md", owner: "[TDD]-model", target: "src/model.ts",
    });
    expect(oldEvidence?.documents.find((document) => document.file === "tdd/[TDD]-model.md")?.content)
      .toBe(snapshot.documents.find((document) => document.file === "tdd/[TDD]-model.md")?.content);
  });

  it("source-only migration 通过纯 proposeSpecChange 累计完整 retire/keep 处置并物化 retiring", () => {
    const project: Protocol.ProjectContext = {
      cwd: "D:/migration-change",
      docsRoot: "D:/migration-change/project-docs/docs",
      metaRoot: "D:/migration-change/project-docs/.meta",
    };
    const before = makeIncompleteMigrationWorking(project);
    const original = cloneFixture(before);
    const changes = completeMigrationRetirementChanges(before.semantic);
    const proposal = expectOk(proposeSpecChange({
      before,
      changes,
      validation: validationFor(before.semantic, "tdd", false, ["[TDD]-legacy_source"]),
    }), "source-only migration proposal");
    expect(proposal.history.batches.at(-1)?.changes.decisions).toEqual([]);
    expect(proposal.after.semantic.migration?.sourceChunks).toEqual(original.semantic.migration?.sourceChunks);
    expect(proposal.after.semantic.migration?.sourceDocuments).toEqual(original.semantic.migration?.sourceDocuments);
    expect(before).toEqual(original);
    expect(proposal.report.passed).toBe(true);
    expect(proposal.after.semantic.chunks.some((chunk) => chunk.id === "[TDD]-legacy_source"))
      .toBe(false);
    expect(proposal.after.semantic.migration?.dispositions).toEqual(changes.migration);
    const retiring = proposal.after.semantic.retiring.find((slice) =>
      slice.roots.includes("[TDD]-legacy_source"));
    expect(retiring).toBeDefined();
    expect(retiring?.chunks.map((chunk) => chunk.id)).toContain("[TDD]-legacy_source");
    expect(retiring?.artifacts).toContainEqual({
      tdd: "tdd/[TDD]-legacy_source.md",
      owner: "[TDD]-legacy_source",
      target: "src/legacy.ts",
    });
    expect(retiring?.obligations).toContainEqual({
      owner: "[TDD]-legacy_source",
      target: "src/legacy.ts",
      evidenceId: null,
    });
    expect(proposal.writes.changes.map((change) => change.path)).toEqual(expect.arrayContaining([
      "project-docs/.meta/spec-history/v0.6.json",
      "project-docs/.meta/spec-migration/v0.6.json",
      "project-docs/.meta/spec-retiring/v0.6.json",
    ]));
  });

  it("历史完整 TDD 删除保留 retiring/obligation，required 删除身份合法而 ghost 仍阻断", () => {
    const snapshot = makeCompleteSnapshot();
    const before = makeMaterializedMutation(snapshot);
    const deletedIds = ["[TDD]-model", "[TDD]-model:legacy_helper", "[TDD]-model:TEST"];
    const moduleCoverage = cloneFixture(snapshot.testCoverage.find((coverage) =>
      coverage.test === "[FSD]-product-model:TEST")!);
    moduleCoverage.unitTargets = [];
    const changes: Specs.ChangeSet = {
      decisions: deletedIds.map((id) => ({
        id,
        action: "delete" as const,
        before: sourceRef(snapshot, id),
        reason: "retire model implementation TDD",
      })),
      graph: {
        ...emptyGraphDelta(),
        nodes: { set: [], remove: [...deletedIds] },
        remove: [{ src: "[FSD]-product-model:worker", dst: "[TDD]-model", rel: "details" }],
        artifactBindings: { set: [], removeOwners: ["[TDD]-model"] },
        testCoverage: {
          set: [moduleCoverage],
          removeTests: ["[TDD]-model:TEST"],
        },
      },
    };
    const validation = validationFor(snapshot, "fsd", true, deletedIds);
    const proposal = expectOk(projectHistoryFixture({ before, changes, validation }), "historical TDD deletion");
    expect(proposal.report.passed).toBe(true);
    expect(proposal.report.issues.filter((issue) => issue.severity === "block")).toEqual([]);
    expect(proposal.after.semantic.chunks.some((chunk) => deletedIds.includes(chunk.id))).toBe(false);
    expect(proposal.after.semantic.artifacts.some((binding) => binding.owner === "[TDD]-model")).toBe(false);
    expect(proposal.after.semantic.retiring.flatMap((slice) => slice.obligations))
      .toContainEqual({ owner: "[TDD]-model", target: "src/model.ts", evidenceId: null });
    expect(proposal.writes?.changes).toContainEqual(expect.objectContaining({
      path: "project-docs/versions/v0.1/tdd/[TDD]-model.md",
      action: "delete",
    }));

    const requiredDeletion = expectOk(validateSpec({
      snapshot: proposal.after.semantic,
      validation: validationFor(proposal.after.semantic, "fsd", true, deletedIds),
    }), "required retired ids");
    expect(requiredDeletion.issues.map((issue) => issue.code)).not.toContain("REQUIRED_INVALID");
    const ghost = expectOk(validateSpec({
      snapshot: proposal.after.semantic,
      validation: validationFor(proposal.after.semantic, "fsd", true, ["[TDD]-ghost"]),
    }), "required ghost id");
    expect(ghost.passed).toBe(false);
    expect(ghost.issues.map((issue) => issue.code)).toContain("REQUIRED_INVALID");
  });
});

// ---------------------------------------------------------------------------
// unit_spec_model migration cumulative disposition updates
// ---------------------------------------------------------------------------

describe("unit_spec_model | migration 累计处置更新与已执行效果保护", () => {
  const migrationProject = (name: string): Protocol.ProjectContext => ({
    cwd: `D:/${name}`,
    docsRoot: `D:/${name}/project-docs/docs`,
    metaRoot: `D:/${name}/project-docs/.meta`,
  });

  it("新 source-bound 请求原位更新 source/artifact/aux，同源多 target；旧 history 原样且只清相关 pending retire 义务", () => {
    const initial = makeIncompleteMigrationWorking(
      migrationProject("migration-cumulative-update"),
      { artifactState: { status: "pending" } },
    );
    const archivedBindingMove: Specs.ChangeSet = {
      decisions: [{
        id: "[TDD]-storage",
        action: "keep",
        before: sourceRef(initial.semantic, "[TDD]-storage"),
        reason: "create one unrelated real retiring slice",
      }],
      graph: {
        ...emptyGraphDelta(),
        artifactBindings: {
          set: [{
            tdd: "tdd/[TDD]-storage.md",
            owner: "[TDD]-storage",
            target: "src/storage-v2.ts",
          }],
          removeOwners: [],
        },
      },
    };
    const moved = expectOk(projectHistoryFixture({
      before: initial,
      changes: archivedBindingMove,
      validation: validationFor(initial.semantic, "tdd", false, ["[TDD]-storage"]),
    }), "project the older, unrelated binding move");
    const unrelatedBefore = moved.after.semantic.retiring.find((slice) =>
      slice.roots.includes("[TDD]-storage"));
    expect(unrelatedBefore?.obligations).toContainEqual({
      owner: "[TDD]-storage",
      target: "src/storage.ts",
      evidenceId: null,
    });

    const retired = proposeInitialMigrationRetirement(moved.after);
    const priorHistory = cloneFixture(retired.after.history?.batches ?? []);
    const update = migrationDispositionUpdateChanges(retired.after.semantic, {
      chunk: {
        action: "replace",
        targetIds: ["[TDD]-model", "[TDD]-storage"],
      },
      artifact: {
        action: "regenerate",
        targetTddRoot: "[TDD]-model",
      },
      auxiliary: { action: "archive" },
    });
    const model = retired.after.semantic.chunks.find((chunk) => chunk.id === "[TDD]-model")!;
    const updatedModel = model.content + "承接旧制品的数据读取兼容要求。\n";
    update.decisions = modifyChunkChange(retired.after.semantic, model.id, updatedModel,
      "carry the legacy reader contract forward in the current model").decisions;
    const proposal = expectOk(proposeSpecChange({
      before: retired.after,
      changes: update,
      validation: validationFor(retired.after.semantic, "tdd", false, ["[TDD]-legacy_source"]),
    }), "cumulative migration update");
    expect(proposal.report.passed).toBe(true);
    expect(proposal.after.semantic.chunks.find((chunk) => chunk.id === model.id)?.content).toBe(updatedModel);
    expect(proposal.after.semantic.artifacts).toEqual(retired.after.semantic.artifacts);

    const migration = proposal.after.semantic.migration!;
    expect(migration.sourceDocuments).toEqual(retired.after.semantic.migration!.sourceDocuments);
    expect(migration.dispositions.chunks).toEqual([{
      source_id: "[TDD]-legacy_source",
      before_hash: migration.sourceChunks[0]!.source.sha256,
      action: "replace",
      target_ids: ["[TDD]-model", "[TDD]-storage"],
      reason: "replace the current cumulative source disposition",
    }]);
    expect(migration.dispositions.artifacts).toEqual([{
      source_path: "src/legacy.ts",
      before_sha256: "b".repeat(64),
      action: "regenerate",
      target_tdd_root: "[TDD]-model",
      reason: "replace the current cumulative artifact disposition",
    }]);
    expect(migration.dispositions.auxiliary_files).toEqual([{
      path: "legacy/old-note.md",
      before_sha256: rawSha256("legacy auxiliary\n"),
      action: "archive",
      reason: "replace the current cumulative auxiliary disposition",
    }]);
    expect(migration.artifactStates).toContainEqual({
      sourcePath: "src/legacy.ts",
      targetTddRoot: "[TDD]-model",
      action: "regenerate",
      status: "pending",
      beforeSha256: "b".repeat(64),
      currentSha256: null,
      evidenceId: null,
    });

    expect(proposal.history.batches.slice(0, priorHistory.length)).toEqual(priorHistory);
    expect(proposal.history.batches).toHaveLength(priorHistory.length + 1);
    expect(proposal.history.batches.at(-1)?.changes).toEqual(update);
    expect(priorHistory.at(-1)?.changes.migration?.chunks[0]?.action).toBe("retire");

    const unrelatedAfter = proposal.after.semantic.retiring.find((slice) =>
      slice.roots.includes("[TDD]-storage"));
    expect(unrelatedAfter).toEqual(unrelatedBefore);
    const migrationSlice = proposal.after.semantic.retiring.find((slice) =>
      slice.roots.includes("[TDD]-legacy_source"));
    expect(migrationSlice).toBeDefined();
    expect(migrationSlice?.obligations).not.toContainEqual(expect.objectContaining({
      owner: "[TDD]-legacy_source",
      target: "src/legacy.ts",
    }));
    expect(proposal.after.semantic.retiring.flatMap((slice) => slice.obligations)).toContainEqual({
      owner: "[TDD]-storage",
      target: "src/storage.ts",
      evidenceId: null,
    });
  });

  it.each(["chunks", "artifacts", "auxiliary_files"] as const)(
    "同一次请求内重复 migration.%s key 仍拒绝且前态不变",
    (field) => {
      const retired = proposeInitialMigrationRetirement(makeIncompleteMigrationWorking(
        migrationProject(`migration-duplicate-${field}`),
        { artifactState: { status: "pending" } },
      ));
      const original = cloneFixture(retired.after);
      const changes = migrationDispositionUpdateChanges(retired.after.semantic, {
        chunk: { action: "replace", targetIds: ["[TDD]-model", "[TDD]-storage"] },
        artifact: { action: "regenerate", targetTddRoot: "[TDD]-model" },
        auxiliary: { action: "archive" },
      });
      if (field === "chunks") {
        changes.migration!.chunks.push(cloneFixture(changes.migration!.chunks[0]!));
      } else if (field === "artifacts") {
        changes.migration!.artifacts.push(cloneFixture(changes.migration!.artifacts[0]!));
      } else {
        changes.migration!.auxiliary_files.push(
          cloneFixture(changes.migration!.auxiliary_files[0]!),
        );
      }
      const result = proposeSpecChange({
        before: retired.after,
        changes,
        validation: validationFor(retired.after.semantic, "tdd", false, ["[TDD]-legacy_source"]),
      });
      expect(expectFailure(result, `duplicate migration ${field}`).code).toBe("MUTATION_CONFLICT");
      expect(retired.after).toEqual(original);
    },
  );

  it.each(["chunk", "artifact", "auxiliary"] as const)(
    "累计 migration 更新的旧 %s hash 拒绝为 STALE_INPUT",
    (field) => {
      const retired = proposeInitialMigrationRetirement(makeIncompleteMigrationWorking(
        migrationProject(`migration-stale-${field}`),
        { artifactState: { status: "pending" } },
      ));
      const changes = migrationDispositionUpdateChanges(retired.after.semantic, {
        chunk: { action: "replace", targetIds: ["[TDD]-model"] },
        artifact: { action: "regenerate", targetTddRoot: "[TDD]-model" },
        auxiliary: { action: "archive" },
      });
      if (field === "chunk") changes.migration!.chunks[0]!.before_hash = "0".repeat(64);
      if (field === "artifact") changes.migration!.artifacts[0]!.before_sha256 = "0".repeat(64);
      if (field === "auxiliary") changes.migration!.auxiliary_files[0]!.before_sha256 = "0".repeat(64);
      const result = proposeSpecChange({
        before: retired.after,
        changes,
        validation: validationFor(retired.after.semantic, "tdd", false, ["[TDD]-legacy_source"]),
      });
      expect(expectFailure(result, `stale migration ${field}`).code).toBe("STALE_INPUT");
    },
  );

  it("replace 的错层 target 与 ghost target 均拒绝，不产生候选 history", () => {
    const retired = proposeInitialMigrationRetirement(makeIncompleteMigrationWorking(
      migrationProject("migration-invalid-chunk-targets"),
      { artifactState: { status: "pending" } },
    ));
    const priorHistory = cloneFixture(retired.after.history);
    const wrongLayer = migrationDispositionUpdateChanges(retired.after.semantic, {
      chunk: { action: "replace", targetIds: ["[FSD]-product"] },
    });
    expect(expectFailure(proposeSpecChange({
      before: retired.after,
      changes: wrongLayer,
      validation: validationFor(retired.after.semantic, "tdd", false, ["[TDD]-legacy_source"]),
    }), "wrong-layer replacement").code).toBe("MUTATION_CONFLICT");

    const outsideStage = migrationDispositionUpdateChanges(retired.after.semantic, {
      chunk: { action: "replace", targetIds: ["[TDD]-model"] },
    });
    const rejectedStage = expectFailure(proposeSpecChange({
      before: retired.after,
      changes: outsideStage,
      validation: validationFor(retired.after.semantic, "fsd", true, []),
    }), "migration disposition outside its source layer");
    expect(rejectedStage.code).toBe("MUTATION_CONFLICT");
    expect(rejectedStage.details?.issues).toContainEqual(expect.objectContaining({
      chunk: "[TDD]-legacy_source", field: "changes.migration.chunks",
    }));

    const ghost = migrationDispositionUpdateChanges(retired.after.semantic, {
      chunk: { action: "replace", targetIds: ["[TDD]-ghost"] },
    });
    expect(expectFailure(proposeSpecChange({
      before: retired.after,
      changes: ghost,
      validation: validationFor(retired.after.semantic, "tdd", false, ["[TDD]-legacy_source"]),
    }), "ghost replacement").code).toBe("MIGRATION_INCOMPLETE");
    expect(retired.after.history).toEqual(priorHistory);
  });

  it.each([
    { label: "FSD 非 TDD owner", target: "[FSD]-product", code: "MIGRATION_INCOMPLETE" as const },
    { label: "ghost owner", target: "[TDD]-ghost", code: "MIGRATION_INCOMPLETE" as const },
  ])("artifact 更新拒绝 $label", ({ target, code }) => {
    const retired = proposeInitialMigrationRetirement(makeIncompleteMigrationWorking(
      migrationProject(`migration-invalid-owner-${target.replace(/[^a-z]/gi, "-")}`),
      { artifactState: { status: "pending" } },
    ));
    const changes = migrationDispositionUpdateChanges(retired.after.semantic, {
      artifact: { action: "regenerate", targetTddRoot: target },
    });
    const result = proposeSpecChange({
      before: retired.after,
      changes,
      validation: validationFor(retired.after.semantic, "tdd", false, ["[TDD]-legacy_source"]),
    });
    expect(expectFailure(result, `invalid artifact owner ${target}`).code).toBe(code);
  });

  it("真实已执行 retire 不能靠清 evidence/降 pending 反改；只有 verified current state 加授权事实后允许", () => {
    const sourcePath = "src/legacy.ts";
    const executed = proposeInitialMigrationRetirement(makeIncompleteMigrationWorking(
      migrationProject("migration-executed-effect"),
      {
        artifactState: {
          status: "verified",
          evidenceId: "retirement-evidence",
        },
        authorizedEffects: [{
          mutationId: "retirement-effect",
          kind: "receipt",
          before: "3".repeat(64),
          after: "4".repeat(64),
          paths: [sourcePath],
        }],
      },
    ));
    const reverse = migrationDispositionUpdateChanges(executed.after.semantic, {
      artifact: { action: "regenerate", targetTddRoot: "[TDD]-model" },
    });
    expect(expectFailure(proposeSpecChange({
      before: executed.after,
      changes: reverse,
      validation: validationFor(executed.after.semantic, "tdd", false, ["[TDD]-legacy_source"]),
    }), "reverse executed retirement").code).toBe("MIGRATION_INCOMPLETE");

    const downgradedSemantic = cloneFixture(executed.after.semantic);
    const downgradedMigration = downgradedSemantic.migration!;
    downgradedMigration.artifactStates[0] = {
      ...downgradedMigration.artifactStates[0]!,
      status: "pending",
      evidenceId: null,
    };
    const downgraded = rematerializeMutation(executed.after, downgradedSemantic);
    expect(expectFailure(proposeSpecChange({
      before: downgraded,
      changes: migrationDispositionUpdateChanges(downgraded.semantic, {
        artifact: { action: "regenerate", targetTddRoot: "[TDD]-model" },
      }),
      validation: validationFor(downgraded.semantic, "tdd", false, ["[TDD]-legacy_source"]),
    }), "downgraded executed retirement").code).toBe("MIGRATION_INCOMPLETE");

    const retiredArtifact = at(executed.after.semantic.migration!.artifactStates, 0, "legacy retired artifact");
    expect(retiredArtifact.targetTddRoot).toBeNull();
    expect(retiredArtifact).not.toHaveProperty("targetOwnerChunk");
    const regeneratedArtifact: LegacyMigrationArtifactState = {
      sourcePath: retiredArtifact.sourcePath,
      beforeSha256: retiredArtifact.beforeSha256,
      action: "regenerate",
      targetTddRoot: "[TDD]-model",
      status: "verified",
      currentSha256: "5".repeat(64),
      evidenceId: "regeneration-evidence",
    };
    const unverifiedSemantic = cloneFixture(executed.after.semantic);
    const unverifiedMigration = unverifiedSemantic.migration!;
    unverifiedMigration.artifactStates[0] = cloneFixture(regeneratedArtifact);
    unverifiedMigration.authorizedEffects = [];
    const unverified = rematerializeMutation(executed.after, unverifiedSemantic);
    expect(expectFailure(proposeSpecChange({
      before: unverified,
      changes: migrationDispositionUpdateChanges(unverified.semantic, {
        artifact: { action: "regenerate", targetTddRoot: "[TDD]-model" },
      }),
      validation: validationFor(unverified.semantic, "tdd", false, ["[TDD]-legacy_source"]),
    }), "verified state without authorized effect").code).toBe("MIGRATION_INCOMPLETE");

    const recoveredSemantic = cloneFixture(executed.after.semantic);
    const recoveredMigration = recoveredSemantic.migration!;
    recoveredMigration.artifactStates[0] = cloneFixture(regeneratedArtifact);
    recoveredMigration.authorizedEffects = [{
      mutationId: "regeneration-effect",
      kind: "receipt",
      before: "6".repeat(64),
      after: "7".repeat(64),
      paths: [sourcePath],
    }];
    const recovered = rematerializeMutation(executed.after, recoveredSemantic);
    const allowed = expectOk(proposeSpecChange({
      before: recovered,
      changes: migrationDispositionUpdateChanges(recovered.semantic, {
        artifact: { action: "regenerate", targetTddRoot: "[TDD]-model" },
      }),
      validation: validationFor(recovered.semantic, "tdd", false, ["[TDD]-legacy_source"]),
    }), "verified recovery permits disposition update");
    expect(allowed.report.passed).toBe(true);
    expect(allowed.after.semantic.migration?.dispositions.artifacts).toContainEqual(expect.objectContaining({
      source_path: sourcePath,
      action: "regenerate",
      target_tdd_root: "[TDD]-model",
    }));
    expect(allowed.after.semantic.migration?.artifactStates).toContainEqual(expect.objectContaining({
      sourcePath,
      action: "regenerate",
      targetTddRoot: "[TDD]-model",
      status: "verified",
      currentSha256: "5".repeat(64),
      evidenceId: "regeneration-evidence",
    }));
  });
});

// ---------------------------------------------------------------------------
// module_specgraph_model_doc_model_tests
// ---------------------------------------------------------------------------

describe("module_specgraph_model_doc_model_tests | 完整提案、范围恢复与提升", () => {
  it("共享根模块承接连续稀疏修改、空决定和纯关系调整，保留真实 TEST 与制品归属", () => {
    const initial = makeCompleteSnapshot();
    const prdFile = "prd/[PRD]-product.md";
    const secondRequirement = "[PRD]-product:compatibility";
    const requirementBody = "<!-- @id:[PRD]-product:compatibility -->\n## Compatibility\n"
      + "**用户故事:** 维护者需要保留原工作流。\n### 验收标准\n1. 两项需求可由同一个根模块承接。\n";
    const sharedSource: Specs.Edge = { src: secondRequirement, dst: "[FSD]-product:storage", rel: "derives" };
    const withRequirement = rebuildFile(initial, prdFile, [...fileInputs(initial, prdFile), {
      id: secondRequirement, layer: "prd", role: "responsibility", containingChunk: "[PRD]-product",
      title: "Compatibility", raw: requirementBody,
    }]);
    const snapshot = rehashSnapshot({ ...withRequirement, edges: [...withRequirement.edges, sharedSource] });
    const before = makeMaterializedMutation(snapshot);
    const original = cloneFixture(before);
    const validation = validationFor(snapshot, "tdd", false, []);
    const root = "[TDD]-model";
    const helper = "[TDD]-model:legacy_helper";
    const test = "[TDD]-model:TEST";
    const file = "tdd/[TDD]-model.md";
    const firstChanges = currentModelChanges(snapshot);
    const first = expectOk(proposeSpecChange({ before, changes: firstChanges, validation }), "initial add and modify");
    expect(first.report.passed).toBe(true);
    expect(first.after.semantic.chunks.find((chunk) => chunk.id === helper)?.content)
      .toBe(snapshot.chunks.find((chunk) => chunk.id === helper)?.content);
    expect(first.after.semantic.chunks.find((chunk) => chunk.id === "[TDD]-model:new_helper")?.content)
      .toBe("<!-- @id:[TDD]-model:new_helper -->\n## New helper\n新增内部设计。\n");

    const newHelperText = "<!-- @id:[TDD]-model:legacy_helper -->\n## Legacy helper\n保留旧身份并更新完整实现约束。\n";
    const secondChanges = modifyChunkChange(first.after.semantic, helper, newHelperText);
    const stale = proposeSpecChange({ before: first.after,
      changes: modifyChunkChange(snapshot, helper, newHelperText), validation });
    expect(expectFailure(stale, "second edit cannot use the original document hash").code).toBe("STALE_INPUT");
    const second = expectOk(proposeSpecChange({ before: first.after, changes: secondChanges, validation }), "modify from latest document bytes");
    expect(second.report.passed).toBe(true);
    expect(second.after.semantic.chunks.find((chunk) => chunk.id === helper)?.content).toBe(newHelperText);
    expect(second.after.semantic.chunks.find((chunk) => chunk.id === root)?.content)
      .toBe("<!-- @id:[TDD]-model -->\n## Model file\n完整文件设计 v2，保持原身份。\n");
    expect(second.after.semantic.chunks.find((chunk) => chunk.id === test)?.content)
      .toBe(snapshot.chunks.find((chunk) => chunk.id === test)?.content);
    const documentWrite = second.writes.changes.filter((write) => write.path.endsWith("/" + file));
    expect(documentWrite).toHaveLength(1);
    expect(documentWrite[0]).toMatchObject({ action: "write", before: { state: "loaded",
      sha256: first.after.semantic.documents.find((document) => document.file === file)!.sha256,
    } });

    const empty = expectOk(proposeSpecChange({ before: second.after,
      changes: { decisions: [], graph: emptyGraphDelta() }, validation,
    }), "an empty change continues the latest semantic state");
    expect(empty.report.passed).toBe(true);
    expect(empty.after.semantic).toEqual(second.after.semantic);
    expect(empty.touched).toEqual([]);
    expect(empty.writes.changes.filter((write) => write.path !== second.after.storage.layout.view.historyPath)).toEqual([]);

    const newSource: Specs.Edge = { ...sharedSource, dst: "[FSD]-product:model" };
    const relationOnly: Specs.ChangeSet = { decisions: [],
      graph: { ...emptyGraphDelta(), add: [newSource], remove: [sharedSource] },
    };
    const related = expectOk(proposeSpecChange({ before: empty.after, changes: relationOnly, validation }), "legal change to the shared root relation");
    expect(related.report.passed).toBe(true);
    expect(related.after.semantic.edges).toContainEqual(newSource);
    expect(related.after.semantic.edges).not.toContainEqual(sharedSource);
    expect(related.after.semantic.edges).toContainEqual({ src: "[PRD]-product", dst: "[FSD]-product", rel: "derives" });
    expect(related.after.semantic.documents).toEqual(empty.after.semantic.documents);
    expect(related.after.semantic.artifacts).toEqual(empty.after.semantic.artifacts);
    expect(related.after.semantic.testCoverage).toEqual(empty.after.semantic.testCoverage);
    expect(related.after.semantic.retiring).toEqual([]);
    expect(related.writes.changes.some((write) => write.path === empty.after.storage.layout.view.graphPath)).toBe(true);
    expect(related.writes.changes.some((write) => write.path.startsWith(empty.after.storage.layout.view.documentsRoot + "/"))).toBe(false);
    expect(related.history.batches.flatMap((batch) => batch.changes.decisions.map(({ id, action }) => [id, action])))
      .toEqual([[root, "modify"], ["[TDD]-model:new_helper", "add"], [helper, "modify"]]);
    expect(before).toEqual(original);
  });

  it("完整 storage prestate → 旧四动作投影 → 完整写集解析 → 主动范围恢复", () => {
    const dir = mkdtempSync(join(tmpdir(), "ait-doc-model-module-"));
    try {
      const project: Protocol.ProjectContext = {
        cwd: dir,
        docsRoot: join(dir, "project-docs", "docs"),
        metaRoot: join(dir, "project-docs", ".meta"),
      };
      const checkpoint = makeMaterializedMutation(makeCompleteSnapshot(project));
      const changes = historicalModelChanges(checkpoint.semantic);
      const required = changes.decisions.map((decision) => decision.id);
      const proposal = expectOk(projectHistoryFixture({
        before: checkpoint,
        changes,
        validation: validationFor(checkpoint.semantic, "tdd", false, required),
      }), "module history projection");
      expect(proposal.report.passed).toBe(true);

      for (const document of proposal.after.semantic.documents) {
        const path = "project-docs/versions/v0.1/" + document.file;
        const change = proposal.writes?.changes.find((item) => item.path === path);
        const prior = checkpoint.storage.entries.find((item) => item.path === path);
        const bytes = change?.action === "write" ? change.bytes
          : change === undefined && prior?.state === "loaded" ? prior.bytes : undefined;
        if (bytes === undefined) throw new Error("Missing complete document bytes: " + path);
        const parsed = expectOk(parseSpecDocument({
          file: document.file,
          version: document.version,
          content: Buffer.from(bytes).toString("utf8"),
        }), "parse proposed bytes " + document.file);
        expect(parsed.document).toEqual(document);
      }

      const current = proposal.after;
      const currentRoot = current.semantic.chunks.find((chunk) => chunk.id === "[TDD]-model")!;
      const currentTest = current.semantic.chunks.find((chunk) => chunk.id === "[TDD]-model:TEST")!;
      const checkpointRoot = checkpoint.semantic.chunks.find((chunk) => chunk.id === "[TDD]-model")!;
      const checkpointLegacy = checkpoint.semantic.chunks.find((chunk) => chunk.id === "[TDD]-model:legacy_helper")!;
      const restoreChanges: Specs.ChangeSet = {
        decisions: [
          {
            id: currentRoot.id,
            action: "modify",
            before: sourceRef(current.semantic, currentRoot.id),
            content: checkpointRoot.content,
            reason: "restore checkpoint root bytes",
          },
          {
            id: "[TDD]-model:new_helper",
            action: "delete",
            before: sourceRef(current.semantic, "[TDD]-model:new_helper"),
            reason: "remove post-checkpoint helper",
          },
          {
            id: checkpointLegacy.id,
            action: "add",
            content: checkpointLegacy.content,
            placement: { file: checkpointLegacy.file, after: checkpointRoot.id },
            reason: "restore checkpoint helper",
          },
          {
            id: currentTest.id,
            action: "keep",
            before: sourceRef(current.semantic, currentTest.id),
            reason: "unchanged TEST bytes",
          },
        ],
        graph: {
          ...emptyGraphDelta(),
          nodes: {
            set: [{
              id: checkpointLegacy.id,
              file: checkpointLegacy.file,
              layer: checkpointLegacy.layer,
              containingChunk: checkpointLegacy.containingChunk,
              role: checkpointLegacy.role,
            }],
            remove: ["[TDD]-model:new_helper"],
          },
        },
      };
      const restoreIds = restoreChanges.decisions.map((decision) => decision.id);
      const restored = expectOk(proposeSpecRestore({
        current,
        checkpoint,
        plan: {
          currentRevision: current.revision,
          checkpointRevision: checkpoint.revision,
          scope: { chunks: restoreIds },
          reason: "restore model TDD checkpoint",
          changes: restoreChanges,
        },
        validation: validationFor(current.semantic, "final", false, restoreIds),
      }), "restore proposal");
      expect(restored.report.passed).toBe(true);
      for (const id of ["[TDD]-model", "[TDD]-model:legacy_helper", "[TDD]-model:TEST"]) {
        expect(restored.after.semantic.chunks.find((chunk) => chunk.id === id))
          .toEqual(checkpoint.semantic.chunks.find((chunk) => chunk.id === id));
      }
      expect(restored.after.semantic.chunks.some((chunk) => chunk.id === "[TDD]-model:new_helper")).toBe(false);
      expect(restored.history.batches).toHaveLength(2);
      expect(restored.after.semantic.retiring).toEqual(expect.arrayContaining(current.semantic.retiring));

      const stalePlan = proposeSpecRestore({
        current,
        checkpoint,
        plan: {
          currentRevision: "f".repeat(64),
          checkpointRevision: checkpoint.revision,
          scope: { chunks: restoreIds },
          reason: "stale restore",
          changes: restoreChanges,
        },
        validation: validationFor(current.semantic, "final", false, restoreIds),
      });
      expect(expectFailure(stalePlan, "stale restore plan").code).toBe("REVERT_PRECHECK_FAILED");

      const underscoped = proposeSpecRestore({
        current,
        checkpoint,
        plan: {
          currentRevision: current.revision,
          checkpointRevision: checkpoint.revision,
          scope: { chunks: ["[TDD]-model"] },
          reason: "underscoped restore",
          changes: restoreChanges,
        },
        validation: validationFor(current.semantic, "final", false, restoreIds),
      });
      expect(expectFailure(underscoped, "underscoped restore").code).toBe("REVERT_PRECHECK_FAILED");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("promotion 保留原 working Proposal.history，但 baseline after.history=null 且不写 history", () => {
    const project: Protocol.ProjectContext = {
      cwd: "D:/promotion",
      docsRoot: "D:/promotion/project-docs/docs",
      metaRoot: "D:/promotion/project-docs/.meta",
    };
    const baseline = makeMaterializedMutation(makeCompleteSnapshot(project, { kind: "baseline" }));
    const workingBefore = makeMaterializedMutation(makeCompleteSnapshot(project, { kind: "version", id: "v0.2" }));
    const changes = currentModelChanges(workingBefore.semantic);
    const required = changes.decisions.map((decision) => decision.id);
    const workingProposal = expectOk(proposeSpecChange({
      before: workingBefore,
      changes,
      validation: validationFor(workingBefore.semantic, "final", false, required),
    }), "working proposal");
    const working = workingProposal.after;
    const finalValidation = validationFor(working.semantic, "final", false);
    const evidence = evidenceFor(working);
    const confirmed = confirmationFor(working, evidence, finalValidation);
    const originalWorking = cloneFixture(working);
    const promoted = expectOk(proposePromotion({
      baseline,
      working,
      confirmed,
      evidence,
      validation: finalValidation,
    }), "promotion");
    expect(working).toEqual(originalWorking);
    expect(promoted.history).toEqual(working.history);
    expect(promoted.after.history).toBeNull();
    expect(promoted.after.semantic.version).toEqual({ kind: "baseline" });
    expect(promoted.after.semantic.migration).toBeUndefined();
    expect(promoted.after.storage.layout.view.historyPath).toBeNull();
    expect(promoted.after.storage.entries.some((entry) => entry.key.role === "history")).toBe(false);
    expect(promoted.writes.changes.some((change) => change.path.includes("spec-history"))).toBe(false);
    expect(promoted.report.passed).toBe(true);

    const missingAcceptance = cloneFixture(evidence);
    missingAcceptance.checks = missingAcceptance.checks.filter((check) => check.runId !== "module_product");
    missingAcceptance.fingerprint = expectOk(hashEvidence({
      protocol: missingAcceptance.protocol,
      semanticRevision: missingAcceptance.semanticRevision,
      policyFingerprint: missingAcceptance.policyFingerprint,
      checks: missingAcceptance.checks,
    }), "missing acceptance evidence hash");
    const rejected = proposePromotion({
      baseline,
      working,
      confirmed: { ...confirmed, evidenceFingerprint: missingAcceptance.fingerprint },
      evidence: missingAcceptance,
      validation: finalValidation,
    });
    expect(expectFailure(rejected, "missing acceptance").code).toBe("ACCEPTANCE_FAILED");
  });

  it.each(["graph", "index", "history"] as const)(
    "promotion 拒绝 rawhash 自洽但与 semantic/history 不一致的 %s storage",
    (role) => {
      const project: Protocol.ProjectContext = {
        cwd: "D:/promotion-storage-mismatch",
        docsRoot: "D:/promotion-storage-mismatch/project-docs/docs",
        metaRoot: "D:/promotion-storage-mismatch/project-docs/.meta",
      };
      const baseline = makeMaterializedMutation(makeCompleteSnapshot(project, { kind: "baseline" }));
      const workingBefore = makeMaterializedMutation(makeCompleteSnapshot(project, { kind: "version", id: "v0.5" }));
      const changes = currentModelChanges(workingBefore.semantic);
      const working = expectOk(proposeSpecChange({
        before: workingBefore,
        changes,
        validation: validationFor(
          workingBefore.semantic,
          "final",
          false,
          changes.decisions.map((decision) => decision.id),
        ),
      }), "storage mismatch working").after;
      const damaged = cloneFixture(working);
      const entry = damaged.storage.entries.find((candidate) => candidate.key.role === role);
      if (entry === undefined || entry.state !== "loaded") throw new Error(`missing loaded ${role}`);
      entry.bytes = new Uint8Array(Buffer.from(
        role === "history"
          ? '{"history":null,"schema":"ait-spec-history/1"}\n'
          : role === "graph"
            ? '{"artifacts":[],"dependencyUses":[],"edges":[],"interfaceExports":[],"nodes":[],"schema":"ait-specgraph/1","testCoverage":[]}\n'
            : '{"chunks":[],"documents":[],"schema":"ait-spec-index/1"}\n',
        "utf8",
      ));
      entry.sha256 = rawSha256(entry.bytes);
      damaged.storage = rehashStorage(damaged.storage);
      const mismatched = rehashMutation(damaged);
      const finalValidation = validationFor(mismatched.semantic, "final", false);
      const evidence = evidenceFor(mismatched);
      const confirmed = confirmationFor(mismatched, evidence, finalValidation);
      const originalMismatched = cloneFixture(mismatched);
      const result = proposePromotion({
        baseline,
        working: mismatched,
        confirmed,
        evidence,
        validation: finalValidation,
      });
      const failure = expectFailure(result, `${role} semantic/storage mismatch`);
      expect(["SOURCE_INVALID", "STALE_INPUT"]).toContain(failure.code);
      expect(mismatched).toEqual(originalMismatched);
    },
  );

  it("promotion 即使 active/confirmation/evidence 看似完整，也拒绝旧 source/artifact/auxiliary 未处置与 origin 错配", () => {
    const project: Protocol.ProjectContext = {
      cwd: "D:/promotion-incomplete-migration",
      docsRoot: "D:/promotion-incomplete-migration/project-docs/docs",
      metaRoot: "D:/promotion-incomplete-migration/project-docs/.meta",
    };
    const newBaseline = makeMaterializedMutation(makeCompleteSnapshot(project, { kind: "baseline" }));
    const baselineDraft = cloneFixture(newBaseline);
    baselineDraft.storage.entries = baselineDraft.storage.entries.map((entry) =>
      entry.key.role === "profile"
        ? { path: entry.path, key: cloneFixture(entry.key), state: "absent" as const }
        : entry);
    baselineDraft.storage = rehashStorage(baselineDraft.storage);
    baselineDraft.profileState = {
      persisted: "legacy-v019",
      view: "spec-evolution/1",
      sourceFingerprint: "f".repeat(64),
      transition: {
        from: "legacy-v019",
        to: "spec-evolution/1",
        migrationRevision: "a".repeat(64),
      },
    };
    const baseline = rehashMutation(baselineDraft);
    const working = makeIncompleteMigrationWorking(project);
    const validation = validationFor(working.semantic, "final", false);
    const evidence = evidenceFor(working);
    const confirmed = confirmationFor(working, evidence, validation);
    const incomplete = proposePromotion({ baseline, working, confirmed, evidence, validation });
    const incompleteFailure = expectFailure(incomplete, "incomplete migration promotion");
    expect(incompleteFailure.code, incompleteFailure.error).toBe("MIGRATION_INCOMPLETE");

    const staleOrigin = cloneFixture(working);
    if (staleOrigin.profileState.transition === null) throw new Error("migration transition missing");
    staleOrigin.profileState.transition.migrationRevision = "9".repeat(64);
    const staleWorking = rehashMutation(staleOrigin);
    const staleValidation = validationFor(staleWorking.semantic, "final", false);
    const staleEvidence = evidenceFor(staleWorking);
    const staleConfirmed = confirmationFor(staleWorking, staleEvidence, staleValidation);
    const stale = proposePromotion({
      baseline,
      working: staleWorking,
      confirmed: staleConfirmed,
      evidence: staleEvidence,
      validation: staleValidation,
    });
    expect(expectFailure(stale, "stale migration origin").code).toBe("MIGRATION_STALE");
  });

  it("完整 source-only migration 经真实 dispositions/retiring/evidence 后可正向 promotion", () => {
    const project: Protocol.ProjectContext = {
      cwd: "D:/promotion-complete-migration",
      docsRoot: "D:/promotion-complete-migration/project-docs/docs",
      metaRoot: "D:/promotion-complete-migration/project-docs/.meta",
    };
    const baseline = makeLegacyMigrationBaseline(project);
    const incompleteWorking = makeIncompleteMigrationWorking(project);
    const changes = completeMigrationRetirementChanges(incompleteWorking.semantic);
    const completedChange = expectOk(proposeSpecChange({
      before: incompleteWorking,
      changes,
      validation: validationFor(
        incompleteWorking.semantic,
        "tdd",
        false,
        ["[TDD]-legacy_source"],
      ),
    }), "complete migration change");
    expect(completedChange.report.passed).toBe(true);
    const working = completedChange.after;
    const validation = validationFor(working.semantic, "final", false);
    const evidence = evidenceFor(working);
    const confirmed = confirmationFor(working, evidence, validation);
    const promoted = expectOk(proposePromotion({
      baseline,
      working,
      confirmed,
      evidence,
      validation,
    }), "complete migration promotion");
    expect(promoted.report.passed).toBe(true);
    expect(promoted.history).toEqual(working.history);
    expect(promoted.after.history).toBeNull();
    expect(promoted.after.semantic.migration).toBeUndefined();
    expect(promoted.after.profileState).toMatchObject({
      persisted: "spec-evolution/1",
      view: "spec-evolution/1",
      transition: null,
    });
    expect(promoted.after.semantic.chunks.some((chunk) => chunk.id === "[TDD]-legacy_source"))
      .toBe(false);
    expect(working.semantic.retiring.some((slice) =>
      slice.obligations.some((obligation) => obligation.target === "src/legacy.ts")))
      .toBe(true);
    expect(promoted.writes.changes.some((change) =>
      change.path === "project-docs/.meta/profile.json" && change.action === "write"))
      .toBe(true);
  });

  it("legacy→new profile promotion codec 只归档累计批准 auxiliary，核对原字节并保留未知文件", () => {
    const project: Protocol.ProjectContext = {
      cwd: "D:/migration",
      docsRoot: "D:/migration/project-docs/docs",
      metaRoot: "D:/migration/project-docs/.meta",
    };
    const base = makeMaterializedMutation(makeCompleteSnapshot(project, { kind: "baseline" }));
    const archivePath = "project-docs/legacy/obsolete-note.md";
    const archiveBytes = new Uint8Array(Buffer.from("legacy bytes\n", "utf8"));
    const baselineFingerprint = "a".repeat(64);
    const storage = cloneFixture(base.storage);
    storage.entries = storage.entries.map((entry) => entry.key.role === "profile"
      ? {
          path: entry.path,
          key: cloneFixture(entry.key),
          state: "absent" as const,
        }
      : entry);
    storage.entries.push({
      path: archivePath,
      key: { role: "auxiliary", version: null, file: null },
      state: "loaded",
      sha256: rawSha256(archiveBytes),
      bytes: archiveBytes,
    });
    const semantic = cloneFixture(base.semantic);
    semantic.migration = {
      protocol: "spec-migration/1",
      baselineFingerprint,
      sourceChunks: cloneFixture(base.semantic.chunks),
      sourceEdges: cloneFixture(base.semantic.edges),
      sourceDocuments: cloneFixture(base.semantic.documents),
      sourceTestCoverage: cloneFixture(base.semantic.testCoverage),
      sourceInterfaceExports: cloneFixture(base.semantic.interfaceExports),
      sourceDependencyUses: cloneFixture(base.semantic.dependencyUses),
      artifacts: [],
      auxiliaryFiles: [{ path: archivePath, sha256: rawSha256(archiveBytes) }],
      dispositions: {
        protocol: "spec-migration/1",
        chunks: [],
        artifacts: [],
        auxiliary_files: [],
      },
      observation: {
        revision: "b".repeat(64),
        hostCommit: "host",
        docsCommit: "docs",
        specRevision: "c".repeat(64),
        configRevision: "d".repeat(64),
      },
      expectedArtifacts: [],
      authorizedEffects: [],
      artifactStates: [],
    };
    const migrationSemantic = rehashSnapshot(semantic);
    const legacyBefore = rehashMutation({
      semantic: migrationSemantic,
      storage: rehashStorage(storage),
      policy: base.policy,
      profileState: {
        persisted: "legacy-v019",
        view: "spec-evolution/1",
        sourceFingerprint: "e".repeat(64),
        transition: {
          from: "legacy-v019",
          to: "spec-evolution/1",
          migrationRevision: baselineFingerprint,
        },
      },
      history: null,
      revision: ZERO_SHA256,
    });
    const after = cloneFixture(base.semantic);
    delete after.migration;
    const promotedSemantic = rehashSnapshot(after);
    const validation = validationFor(promotedSemantic, "final", false, []);
    const batchWithoutId: Omit<Specs.ChangeBatch, "id"> = {
      baseRevision: legacyBefore.revision,
      changes: {
        decisions: [],
        graph: emptyGraphDelta(),
        migration: {
          protocol: "spec-migration/1",
          chunks: [],
          artifacts: [],
          auxiliary_files: [{
            path: archivePath,
            before_sha256: rawSha256(archiveBytes),
            action: "archive",
            reason: "approved obsolete note archive",
          }],
        },
      },
      validation,
      candidateSemanticRevision: promotedSemantic.revision,
      reportFingerprint: "f".repeat(64),
    };
    const history: Specs.ChangeHistory = {
      protocol: "spec-change/1",
      basedOnRevision: legacyBefore.revision,
      batches: [{
        id: `chg-${expectOk(hashChangeBatch(batchWithoutId), "migration batch")}`,
        ...batchWithoutId,
      }],
    };
    const profileState: Specs.ProfileState = {
      persisted: "spec-evolution/1",
      view: "spec-evolution/1",
      sourceFingerprint: ZERO_SHA256,
      transition: null,
    };
    const materialized = expectOk(materializeSpecStorage({
      before: legacyBefore,
      after: promotedSemantic,
      history,
      profileState,
    }), "migration promotion materialization");
    expect(materialized.writes.changes).toContainEqual(expect.objectContaining({
      path: archivePath,
      action: "delete",
      before: { state: "loaded", sha256: rawSha256(archiveBytes) },
    }));
    expect(materialized.writes.changes).toContainEqual(expect.objectContaining({
      path: "project-docs/.meta/profile.json",
      action: "write",
      before: { state: "absent" },
    }));
    expect(materialized.storage.entries.some((entry) => entry.path === archivePath)).toBe(false);
    expect(materialized.storage.entries.some((entry) => entry.path === "project-docs/notes/keep.txt")).toBe(true);
    expect(materialized.storage.entries.some((entry) => entry.key.role === "history")).toBe(false);

    const staleBatch = cloneFixture(batchWithoutId);
    staleBatch.changes.migration!.auxiliary_files[0]!.before_sha256 = "0".repeat(64);
    const staleHistory: Specs.ChangeHistory = {
      protocol: "spec-change/1",
      basedOnRevision: legacyBefore.revision,
      batches: [{
        id: `chg-${expectOk(hashChangeBatch(staleBatch), "stale migration batch")}`,
        ...staleBatch,
      }],
    };
    expect(expectFailure(materializeSpecStorage({
      before: legacyBefore,
      after: promotedSemantic,
      history: staleHistory,
      profileState,
    }), "stale archive bytes").code).toBe("MIGRATION_STALE");
  });
});

// These read-side fixtures exercise the interpretation of stored continuation batches
// and the explicit restore/promotion paths that consume their original sources.
function continuationFixture(): Specs.MutationSnapshot {
  return makeMaterializedMutation(makeCompleteSnapshot());
}

function isolateFileChanges(
  before: Specs.MutationSnapshot,
  owner = "[FSD]-product-model:worker",
  tdd = "[TDD]-model",
): Specs.ChangeSet {
  const chunk = before.semantic.chunks.find((item) => item.id === owner)!;
  const changes = modifyChunkChange(before.semantic, owner,
    `${chunk.content}上层决定：重新讨论该文件的承接，尚未授权删除制品。\n`, "reconsider the existing downstream file");
  changes.graph.remove.push({ src: owner, dst: tdd, rel: "details" });
  return changes;
}

function proposeIsolation(
  before: Specs.MutationSnapshot,
  owner = "[FSD]-product-model:worker",
  tdd = "[TDD]-model",
): HistoricalChangeFixture {
  const changes = isolateFileChanges(before, owner, tdd);
  return expectOk(projectHistoryFixture({
    before, changes,
    validation: validationFor(before.semantic, "fsd", true, changes.decisions.map((item) => item.id)),
  }), `isolate ${tdd}`);
}

function removeLeafResponsibility(before: Specs.MutationSnapshot): HistoricalChangeFixture {
  const id = "[FSD]-product-model:worker";
  const coverage = cloneFixture(before.semantic.testCoverage.find((item) => item.test === "[FSD]-product-model:TEST")!);
  coverage.subjects = [];
  const changes: Specs.ChangeSet = {
    decisions: [{ id, action: "delete", before: sourceRef(before.semantic, id), reason: "remove one obsolete module responsibility" }],
    graph: { ...emptyGraphDelta(), nodes: { set: [], remove: [id] },
      remove: [{ src: id, dst: "[TDD]-model", rel: "details" }], testCoverage: { set: [coverage], removeTests: [] } },
  };
  return expectOk(projectHistoryFixture({ before, changes,
    validation: validationFor(before.semantic, "fsd", true, [id]),
  }), "delete actual leaf responsibility");
}

function originFile(
  snapshot: Specs.Snapshot,
  root = "[TDD]-model",
): { origin: Specs.ContinuationOrigin; slice: Specs.RetiringSlice; document: Specs.DocumentSnapshot; chunks: Specs.Chunk[] } {
  const matches = snapshot.continuation?.origins.filter((item) => item.root === root) ?? [];
  if (matches.length !== 1) throw new Error(`expected one current origin for ${root}, got ${matches.length}`);
  const origin = matches[0]!;
  const slice = snapshot.retiring.find((item) => item.id === origin.sourceSliceId);
  const document = slice?.documents.find((item) => item.file === origin.file);
  if (slice === undefined || document === undefined) throw new Error(`origin source missing: ${root}`);
  return { origin, slice, document, chunks: slice.chunks.filter((item) => item.file === origin.file) };
}

function originDecisions(
  before: Specs.MutationSnapshot,
  action: Specs.ContinuationDecisionInput["action"],
  root = "[TDD]-model",
  parent = "[FSD]-product-model:worker",
): Specs.ChangeSet {
  const source = originFile(before.semantic, root);
  const changes: Specs.ChangeSet = {
    continuation: { originId: source.origin.id, action },
    decisions: source.chunks.map((chunk): Specs.Decision => {
      const range = source.document.chunks.find((item) => item.id === chunk.id)!;
      const beforeRef = { file: source.document.file, documentSha256: source.document.sha256, range: cloneFixture(range) };
      if (action === "modify" && chunk.role === "root") return {
        id: chunk.id, action: "modify", before: beforeRef,
        content: `${chunk.content}本轮完整文件设计经过修改，原制品路径继续承接。\n`, reason: "modify the explicit original file design",
      };
      return { id: chunk.id, action: action === "delete" ? "delete" : "keep", before: beforeRef, reason: `explicit whole-file ${action}` };
    }),
    graph: emptyGraphDelta(),
  };
  if (action !== "delete") {
    changes.graph.nodes.set = source.chunks.map(({ id, file, layer, containingChunk, role }) => ({ id, file, layer, containingChunk, role }));
    changes.graph.add.push({ src: parent, dst: root, rel: "details" });
    changes.graph.artifactBindings.set = cloneFixture(source.slice.artifacts.filter((binding) => binding.owner === root));
    changes.graph.testCoverage.set = cloneFixture(source.slice.testCoverage.filter((coverage) => source.chunks.some((chunk) => chunk.id === coverage.test)));
  }
  return changes;
}

function applyOrigin(
  before: Specs.MutationSnapshot,
  action: Specs.ContinuationDecisionInput["action"],
  root = "[TDD]-model",
  parent = "[FSD]-product-model:worker",
): HistoricalChangeFixture {
  const changes = originDecisions(before, action, root, parent);
  return expectOk(projectHistoryFixture({ before, changes,
    validation: validationFor(before.semantic, "tdd", true, changes.decisions.map((item) => item.id)),
  }), `origin ${action} ${root}`);
}

function originRestoreChanges(
  current: Specs.MutationSnapshot,
  checkpoint: Specs.MutationSnapshot,
  root = "[TDD]-model",
  parent = "[FSD]-product-model:worker",
): Specs.ChangeSet {
  const changes = originDecisions(current, "retain", root, parent);
  const originalParent = checkpoint.semantic.chunks.find((item) => item.id === parent)!;
  changes.decisions.push({ id: parent, action: "modify", before: sourceRef(current.semantic, parent),
    content: originalParent.content, reason: "restore exact checkpoint parent contract" });
  const moduleTest = checkpoint.semantic.chunks.find((item) => item.file === originalParent.file && item.role === "test")!;
  changes.graph.testCoverage.set.push(cloneFixture(checkpoint.semantic.testCoverage.find((item) => item.test === moduleTest.id)!));
  return changes;
}

describe("unit_spec_model | 历史 continuation 隔离、整文件处置与连续性", () => {
  it("真实删除 leaf FSD 责任立即移除该 chunk，旧 TDD 仍须独立明确 delete", () => {
    const before = continuationFixture(), original = cloneFixture(before);
    const id = "[FSD]-product-model:worker";
    const proposal = removeLeafResponsibility(before);
    expect(proposal.report.passed).toBe(true);
    expect(proposal.after.semantic.chunks.some((item) => item.id === id)).toBe(false);
    const source = originFile(proposal.after.semantic);
    expect(source.document.content).toContain("[TDD]-model:TEST");
    expect(source.slice.obligations).toEqual([]);
    expect(proposal.after.semantic.continuation?.resolutions).toEqual([]);
    const selected = applyOrigin(proposal.after, "delete");
    expect(selected.report.passed).toBe(true);
    expect(selected.after.semantic.continuation?.resolutions.map((item) => item.originId)).toEqual([source.origin.id]);
    expect(selected.writes?.changes.every((item) => item.path.startsWith("project-docs/"))).toBe(true);
    expect(before).toEqual(original);
  });

  it("上层正文立即生效，完整旧 TDD/TEST/原 PRD 链留作 pending，current 零孤儿且制品零写入", () => {
    const before = continuationFixture(), original = cloneFixture(before);
    const proposal = proposeIsolation(before);
    expect(proposal.report.passed).toBe(true);
    expect(proposal.after.semantic.chunks.find((item) => item.id === "[FSD]-product-model:worker")?.content)
      .toContain("重新讨论该文件的承接");
    expect(proposal.report.issues.filter((item) => ["ORPHAN_CHUNK", "MISSING_ENDPOINT"].includes(item.code))).toEqual([]);
    const source = originFile(proposal.after.semantic);
    expect(source.document).toEqual(before.semantic.documents.find((item) => item.file === source.origin.file));
    expect(source.chunks).toEqual(before.semantic.chunks.filter((item) => item.file === source.origin.file)
      .sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    expect(source.slice.chunks.map((item) => item.id)).toContain("[PRD]-product");
    expect(source.slice.edges).toContainEqual({ src: "[PRD]-product", dst: "[FSD]-product", rel: "derives" });
    expect(source.slice.artifacts).toContainEqual({ tdd: source.origin.file, owner: source.origin.root, target: "src/model.ts" });
    expect(source.slice.obligations).toEqual([]);
    expect(source.origin).toMatchObject({ sourceRevision: before.semantic.revision, sourceVersion: before.semantic.version,
      documentSha256: source.document.sha256, isolation: { kind: "structural", providerRoots: [] },
      trigger: { baseRevision: before.revision, layer: "fsd" } });
    expect(proposal.after.semantic.chunks.some((item) => item.file === source.origin.file)).toBe(false);
    expect(proposal.after.semantic.artifacts.some((item) => item.owner === source.origin.root)).toBe(false);
    expect(proposal.after.semantic.testCoverage.find((item) => item.test === "[FSD]-product-model:TEST")?.unitTargets).toEqual([]);
    expect(proposal.after.semantic.testCoverage.find((item) => item.test === "[FSD]-product:TEST"))
      .toEqual(before.semantic.testCoverage.find((item) => item.test === "[FSD]-product:TEST"));
    expect(proposal.writes?.changes.every((item) => item.path.startsWith("project-docs/"))).toBe(true);
    expect(proposal.writes?.changes.some((item) => item.path === "src/model.ts")).toBe(false);
    expect(before).toEqual(original);
  });

  it("同一上层批次多个 lower origin 共享一份去重原切片；FSD delete 不关闭其子模块或 TDD origin", () => {
    const before = continuationFixture();
    const prd = before.semantic.chunks.find((item) => item.layer === "prd")!;
    const changes = modifyChunkChange(before.semantic, prd.id, `${prd.content}本轮重新组织全部模块。\n`);
    changes.graph.remove.push({ src: prd.id, dst: "[FSD]-product", rel: "derives" });
    const proposal = expectOk(projectHistoryFixture({ before, changes, validation: validationFor(before.semantic, "prd", true, [prd.id]) }), "isolate all lower files");
    expect(proposal.report.passed).toBe(true);
    const origins = proposal.after.semantic.continuation?.origins ?? [];
    expect(origins).toHaveLength(before.semantic.documents.filter((item) => !item.file.startsWith("prd/")).length);
    expect(new Set(origins.map((item) => item.sourceSliceId)).size).toBe(1);
    const slice = proposal.after.semantic.retiring.find((item) => item.id === origins[0]!.sourceSliceId)!;
    expect(new Set(slice.chunks.map((item) => item.id)).size).toBe(slice.chunks.length);
    expect(new Set(slice.documents.map((item) => item.file)).size).toBe(slice.documents.length);
    expect(slice.obligations).toEqual([]);
    const root = originFile(proposal.after.semantic, "[FSD]-product");
    const deleteRoot = originDecisions(proposal.after, "delete", root.origin.root);
    const closed = expectOk(projectHistoryFixture({ before: proposal.after, changes: deleteRoot,
      validation: validationFor(proposal.after.semantic, "fsd", true, deleteRoot.decisions.map((item) => item.id)),
    }), "close parent FSD only");
    expect(closed.report.passed).toBe(true);
    expect(closed.after.semantic.continuation?.origins.some((item) => item.id === root.origin.id)).toBe(false);
    expect(closed.after.semantic.continuation?.origins.map((item) => item.root))
      .toEqual(expect.arrayContaining(["[FSD]-product-model", "[FSD]-product-storage", "[TDD]-model"]));

    // Establish the replacement root through an actual FSD add proposal. A TDD
    // creating candidate still needs a current PRD -> root FSD, and every old
    // FSD origin must be explicitly closed before entering that lower stage.
    const replacementFile = "fsd/[FSD]-replacement.md";
    const replacement = makeDocumentFixture(replacementFile, before.semantic.version, [
      { id: "[FSD]-replacement", layer: "fsd", role: "root", containingChunk: null,
        title: "Replacement module", raw: "<!-- @id:[FSD]-replacement -->\n## Replacement module\n承接本轮重组后的整体模块规划。\n### 对外接口\n\n" },
      { id: "[FSD]-replacement:continuity", layer: "fsd", role: "responsibility", containingChunk: "[FSD]-replacement",
        title: "Continuity", raw: "<!-- @id:[FSD]-replacement:continuity -->\n## Continuity\n后续按旧来源明确规划新的连续演进实现。\n### 对外接口\nexport interface ContinuityApi { read(input: string): string }\n" },
      { id: "[FSD]-replacement:TEST", layer: "fsd", role: "test", containingChunk: "[FSD]-replacement",
        title: "Replacement TEST", raw: "<!-- @id:[FSD]-replacement:TEST -->\n## Replacement TEST\n验证：旧设计逐项处置，完整需求和真实模块验收必须持续可追溯。\n### 对外接口\n\n" },
    ]);
    const replacementChanges: Specs.ChangeSet = {
      decisions: replacement.chunks.map((chunk, index): Specs.Decision => ({
        id: chunk.id, action: "add", content: chunk.content,
        placement: { file: replacementFile, after: index === 0 ? null : replacement.chunks[index - 1]!.id },
        reason: "create the replacement current root module from the existing PRD",
      })),
      graph: { ...emptyGraphDelta(),
        nodes: { set: replacement.chunks.map(({ id, file, layer, containingChunk, role }) => ({ id, file, layer, containingChunk, role })), remove: [] },
        add: [{ src: prd.id, dst: "[FSD]-replacement", rel: "derives" }],
      },
    };
    const replacementProposal = expectOk(proposeSpecChange({ before: closed.after, changes: replacementChanges,
      validation: validationFor(closed.after.semantic, "fsd", true, replacementChanges.decisions.map((item) => item.id)),
    }), "create actual replacement root FSD");
    expect(replacementProposal.report.passed).toBe(true);
    expect(replacementProposal.after.semantic.edges).toContainEqual({ src: prd.id, dst: "[FSD]-replacement", rel: "derives" });
    expect(replacementProposal.after.semantic.chunks.find((item) => item.id === "[FSD]-replacement:TEST")?.role).toBe("test");
    const child = originDecisions(replacementProposal.after, "delete", "[FSD]-product-model");
    const childClosed = expectOk(projectHistoryFixture({ before: replacementProposal.after, changes: child,
      validation: validationFor(replacementProposal.after.semantic, "fsd", true, child.decisions.map((item) => item.id)),
    }), "close child after parent");
    expect(childClosed.report.passed).toBe(true);

    const premature = applyOrigin(childClosed.after, "delete");
    expect(premature.report.passed).toBe(false);
    expect(premature.after.storage).toEqual(childClosed.after.storage);
    expect(premature.report.issues).toContainEqual(expect.objectContaining({
      code: "SPEC_PENDING", severity: "block", chunk: "[FSD]-product-storage",
    }));
    const remainingFsd = originDecisions(childClosed.after, "delete", "[FSD]-product-storage");
    const fsdClosed = expectOk(projectHistoryFixture({ before: childClosed.after, changes: remainingFsd,
      validation: validationFor(childClosed.after.semantic, "fsd", true, remainingFsd.decisions.map((item) => item.id)),
    }), "close every remaining original FSD before TDD stage");
    expect(fsdClosed.report.passed).toBe(true);
    expect(fsdClosed.after.semantic.continuation?.origins.filter((item) => item.layer === "fsd")).toEqual([]);
    const tddClosed = applyOrigin(fsdClosed.after, "delete");
    expect(tddClosed.report.passed).toBe(true);
    expect(tddClosed.after.semantic.continuation?.resolutions).toHaveLength(1);
    expect(tddClosed.after.semantic.continuation?.origins.map((item) => item.root))
      .toEqual(expect.arrayContaining(["[TDD]-storage", "[TDD]-product_module_tests", "[TDD]-model_module_tests"]));
    expect(tddClosed.report.issues.filter((item) => ["ORPHAN_CHUNK", "MISSING_ENDPOINT"].includes(item.code))).toEqual([]);
    expect(tddClosed.after.semantic.retiring.find((item) => item.id === slice.id)).toEqual(slice);
  });

  it("仍有同 FSD 到同 TDD 内部 chunk 的备用路径时不隔离完整文件", () => {
    let snapshot = makeCompleteSnapshot();
    const file = "fsd/[FSD]-product-model.md";
    snapshot = rebuildFile(snapshot, file, [...fileInputs(snapshot, file), {
      id: "[FSD]-product-model:alternate", layer: "fsd", role: "responsibility", containingChunk: "[FSD]-product-model",
      title: "Alternate", raw: "<!-- @id:[FSD]-product-model:alternate -->\n## Alternate\n共享完整文件实现。\n### 对外接口\n\n",
    }]);
    snapshot.edges.push({ src: "[FSD]-product-model:alternate", dst: "[TDD]-model:legacy_helper", rel: "details" });
    snapshot.testCoverage.find((item) => item.test === "[FSD]-product-model:TEST")!.subjects.push("[FSD]-product-model:alternate");
    snapshot = rehashSnapshot(snapshot);
    expect(expectOk(validateSpec({ snapshot, validation: validationFor(snapshot) }), "shared source graph").passed).toBe(true);
    const before = makeMaterializedMutation(snapshot);
    const changes = isolateFileChanges(before);
    const proposal = expectOk(proposeSpecChange({ before, changes,
      validation: validationFor(snapshot, "fsd", true, changes.decisions.map((decision) => decision.id)),
    }), "legal removal with an alternate structural source");
    expect(proposal.report.passed).toBe(true);
    expect(proposal.after.semantic.continuation).toBeUndefined();
    expect(proposal.after.semantic.documents.find((item) => item.file === "tdd/[TDD]-model.md"))
      .toEqual(before.semantic.documents.find((item) => item.file === "tdd/[TDD]-model.md"));
    expect(proposal.after.semantic.artifacts).toContainEqual({ tdd: "tdd/[TDD]-model.md", owner: "[TDD]-model", target: "src/model.ts" });
  });

  it.each(["retain", "modify"] as const)("%s 必须完整消费原文件并显式绑定真实 current 父/原 target", (action) => {
    const isolated = proposeIsolation(continuationFixture());
    const source = originFile(isolated.after.semantic), originalSlice = cloneFixture(source.slice);
    const proposal = applyOrigin(isolated.after, action);
    expect(proposal.report.passed).toBe(true);
    expect(proposal.after.semantic.continuation?.origins).toEqual([]);
    expect(proposal.after.semantic.continuation?.resolutions).toEqual([]);
    expect(proposal.after.semantic.artifacts.filter((item) => item.owner === source.origin.root))
      .toEqual([{ tdd: source.origin.file, owner: source.origin.root, target: "src/model.ts" }]);
    expect(proposal.after.semantic.edges).toContainEqual({ src: "[FSD]-product-model:worker", dst: source.origin.root, rel: "details" });
    const document = proposal.after.semantic.documents.find((item) => item.file === source.origin.file)!;
    if (action === "retain") expect(document).toEqual(source.document);
    else { expect(document.content).toContain("本轮完整文件设计经过修改"); expect(document.sha256).not.toBe(source.document.sha256); }
    expect(proposal.after.semantic.testCoverage.find((item) => item.test === "[FSD]-product-model:TEST")?.unitTargets)
      .toEqual(["[TDD]-model:TEST"]);
    expect(proposal.after.semantic.retiring.find((item) => item.id === source.slice.id)).toEqual(originalSlice);
    expect(proposal.history.batches.at(-1)?.changes.continuation).toEqual({ originId: source.origin.id, action });
  });

  it("TDD delete 只选择唯一原绑定，保留完整 archive，不能重用选中的 delete 请求", () => {
    const isolated = proposeIsolation(continuationFixture());
    const source = originFile(isolated.after.semantic);
    const deleted = applyOrigin(isolated.after, "delete");
    expect(deleted.report.passed).toBe(true);
    const resolution = deleted.after.semantic.continuation?.resolutions[0];
    expect(resolution).toMatchObject({ originId: source.origin.id, action: "delete", targetRoots: [],
      retirement: { tddRoot: source.origin.root, target: "src/model.ts" } });
    expect(resolution?.decisionSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(resolution?.retirement.bindingSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(deleted.after.semantic.continuation?.origins).toEqual([source.origin]);
    expect(deleted.after.semantic.retiring.find((item) => item.id === source.slice.id)).toEqual(source.slice);
    expect(deleted.writes?.changes.some((item) => item.path === "src/model.ts")).toBe(false);
    const repeat = originDecisions(deleted.after, "delete");
    expect(expectFailure(projectHistoryFixture({ before: deleted.after, changes: repeat,
      validation: validationFor(deleted.after.semantic, "tdd", true, repeat.decisions.map((item) => item.id)),
    }), "repeat selected delete").code).toBe("MUTATION_CONFLICT");
  });

  it.each(["partial", "stale-source", "wrong-origin", "changed-target", "missing-parent"] as const)(
    "%s 在效果前拒绝，原 Snapshot/history/storage 完整不变", (kind) => {
      const isolated = proposeIsolation(continuationFixture());
      const before = isolated.after, original = cloneFixture(before);
      const changes = originDecisions(before, "retain");
      if (kind === "partial") changes.decisions.pop();
      if (kind === "stale-source") {
        const decision = changes.decisions[0]!;
        if (decision.action === "add") throw new Error("origin fixture cannot add");
        decision.before.documentSha256 = ZERO_SHA256;
      }
      if (kind === "wrong-origin") changes.continuation!.originId = `po-${"f".repeat(64)}`;
      if (kind === "changed-target") changes.graph.artifactBindings.set[0]!.target = "src/model-other.ts";
      if (kind === "missing-parent") changes.graph.add = [];
      const result = projectHistoryFixture({ before, changes,
        validation: validationFor(before.semantic, "tdd", true, originFile(before.semantic).chunks.map((item) => item.id)),
      });
      if (result.ok) {
        expect(result.data.report.passed).toBe(false);
        expect(result.data.after.storage).toEqual(before.storage);
      } else {
        expect(["MUTATION_CONFLICT", "STALE_INPUT", "SOURCE_MISSING"]).toContain(result.code);
        expect(result.details?.effect).toBe("none");
      }
      expect(before).toEqual(original);
    },
  );

  it("同版本多 epoch 以 origin/source 原字节选择；O1 archive 不复活为 O2 当前选择", () => {
    const first = proposeIsolation(continuationFixture());
    const o1 = originFile(first.after.semantic);
    const reintroduced = applyOrigin(first.after, "modify");
    expect(reintroduced.report.passed).toBe(true);
    const second = proposeIsolation(reintroduced.after);
    expect(second.report.passed).toBe(true);
    const o2 = originFile(second.after.semantic);
    expect(o2.origin.id).not.toBe(o1.origin.id);
    expect(o2.document.sha256).not.toBe(o1.document.sha256);
    expect(o2.origin.trigger.baseRevision).toBe(reintroduced.after.revision);
    expect(second.after.semantic.retiring.find((item) => item.id === o1.slice.id)).toEqual(o1.slice);
    const selected = applyOrigin(second.after, "delete");
    expect(selected.report.passed).toBe(true);
    expect(selected.after.semantic.continuation?.origins).toEqual([o2.origin]);
    expect(selected.after.semantic.continuation?.resolutions.map((item) => item.originId)).toEqual([o2.origin.id]);
    expect(selected.history.batches.slice(0, first.history.batches.length)).toEqual(first.history.batches);
    const oldSelection = applyOrigin(first.after, "delete").after.semantic.continuation!.resolutions[0]!;
    const duplicateOwnership: Specs.SpecContinuation = {
      protocol: "spec-continuation/1",
      origins: [o1.origin, o2.origin].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
      resolutions: [oldSelection, selected.after.semantic.continuation!.resolutions[0]!]
        .sort((a, b) => a.originId < b.originId ? -1 : a.originId > b.originId ? 1 : 0),
    };
    expect(docModelSchemas.SpecsSpecContinuationSchema.safeParse(duplicateOwnership).success).toBe(false);
  });

  it("缺完整 source/history 不得把 pending 装成成功", () => {
    const isolated = proposeIsolation(continuationFixture());
    const source = originFile(isolated.after.semantic);
    const noHistory = rehashMutation({ ...cloneFixture(isolated.after), history: null });
    const changes = originDecisions(noHistory, "delete");
    const failure = expectFailure(projectHistoryFixture({ before: noHistory, changes,
      validation: validationFor(noHistory.semantic, "tdd", true, source.chunks.map((item) => item.id)),
    }), "missing origin trigger history");
    expect(failure.code).toBe("SOURCE_INVALID");
    expect(failure.error).toContain("source change batch");
    expect(failure.details?.effect).toBe("none");
    const missingSource = cloneFixture(isolated.after.semantic);
    missingSource.retiring = [];
    expect(SpecsSnapshotSchema.safeParse(missingSource).success).toBe(false);
  });

  it("FSD 仍暴露失链 TDD 的真实 provider 时必须复核 common-parent，不能偷删 export", () => {
    let snapshot = makeCompleteSnapshot();
    const provider = snapshot.chunks.find((item) => item.id === "[TDD]-storage")!;
    snapshot = replaceChunkRaw(snapshot, provider.id,
      `${provider.content}### 对外接口\nexport interface StorageApi { load(key: string): string }\n`);
    const projected = expectOk(readChunk({ snapshot, chunk: provider.id, projection: "public-interface" }), "delegated provider interface");
    if (projected.state !== "present") throw new Error("real delegated interface is required");
    snapshot.interfaceExports.push({ boundary: "[FSD]-product:storage", symbol: "StorageApi",
      definition: provider.id, implementation: provider.id, contractSha256: rawSha256(projected.content) });
    snapshot = rehashSnapshot(snapshot);
    expect(expectOk(validateSpec({ snapshot, validation: validationFor(snapshot) }), "delegated source graph").passed).toBe(true);
    const before = makeMaterializedMutation(snapshot), original = cloneFixture(before);
    const changes = isolateFileChanges(before, "[FSD]-product-storage:repository", provider.id);
    const rejected = expectFailure(projectHistoryFixture({ before, changes,
      validation: validationFor(snapshot, "fsd", true, changes.decisions.map((item) => item.id)),
    }), "current FSD must review delegated provider");
    expect(rejected.code).toBe("DEPENDENCY_INVALID");
    expect(rejected.error).toContain("[FSD]-product:storage");
    expect(rejected.details?.effect).toBe("none");
    const stolen = cloneFixture(changes);
    stolen.graph.interfaceExports.remove.push({ boundary: "[FSD]-product:storage", symbol: "StorageApi" });
    expect(expectFailure(projectHistoryFixture({ before, changes: stolen,
      validation: validationFor(snapshot, "fsd", true, stolen.decisions.map((item) => item.id)),
    }), "cannot silently erase sibling export").code).toBe("DEPENDENCY_INVALID");
    const reviewed = cloneFixture(stolen);
    reviewed.decisions.push(...snapshot.chunks.filter((item) => item.file === "fsd/[FSD]-product.md").map((chunk): Specs.Decision => ({
      id: chunk.id, action: "keep", before: sourceRef(snapshot, chunk.id), reason: "explicitly review the complete common-parent API contract",
    })));
    const allowed = expectOk(projectHistoryFixture({ before, changes: reviewed,
      validation: validationFor(snapshot, "fsd", true, reviewed.decisions.map((item) => item.id)),
    }), "explicit common-parent review resolves delegated implementation");
    expect(allowed.report.passed).toBe(true);
    expect(originFile(allowed.after.semantic, "[TDD]-storage").origin.isolation).toEqual({ kind: "structural", providerRoots: [] });
    expect(allowed.after.semantic.chunks.find((item) => item.id === "[FSD]-product:storage")?.content)
      .toBe(snapshot.chunks.find((item) => item.id === "[FSD]-product:storage")?.content);
    expect(before).toEqual(original);
  });

  it.each(["cycle", "orphan"] as const)("原 %s source 不能通过隔离洗成新合法 pending", (kind) => {
    const snapshot = makeCompleteSnapshot();
    if (kind === "cycle") snapshot.edges.push({ src: "[FSD]-product-model:worker", dst: "[FSD]-product", rel: "decomposes" });
    else snapshot.edges = snapshot.edges.filter((item) => item.rel !== "derives");
    const before = makeMaterializedMutation(rehashSnapshot(snapshot)), original = cloneFixture(before);
    const changes = isolateFileChanges(before);
    const result = projectHistoryFixture({ before, changes,
      validation: validationFor(before.semantic, "fsd", true, changes.decisions.map((item) => item.id)),
    });
    const failure = expectFailure(result, `invalid original ${kind}`);
    expect(failure.code).toBe("SPEC_INVALID");
    expect(failure.details?.effect).toBe("none");
    expect(before).toEqual(original);
  });

  it("full restore 到 origin 产生前恢复 current 与 absence，同时保留完整 archive union", () => {
    const checkpoint = continuationFixture();
    const current = proposeIsolation(checkpoint).after;
    const originalCurrent = cloneFixture(current), originalCheckpoint = cloneFixture(checkpoint);
    const changes = originRestoreChanges(current, checkpoint);
    const restored = expectOk(proposeSpecRestore({ current, checkpoint,
      plan: { currentRevision: current.revision, checkpointRevision: checkpoint.revision, scope: {},
        reason: "restore checkpoint before isolation", changes },
      validation: validationFor(current.semantic, "fsd", true, changes.decisions.map((item) => item.id)),
    }), "restore origin prehistory checkpoint");
    expect(restored.report.passed).toBe(true);
    expect(restored.after.semantic).not.toHaveProperty("continuation");
    for (const document of checkpoint.semantic.documents) {
      expect(restored.after.semantic.documents.find((item) => item.file === document.file)).toEqual(document);
    }
    for (const slice of current.semantic.retiring) {
      expect(restored.after.semantic.retiring.find((item) => item.id === slice.id)).toEqual(slice);
    }
    expect(restored.after.semantic.retiring.flatMap((item) => item.obligations)).toEqual([]);
    expect(restored.after.semantic.revision).not.toBe(checkpoint.semantic.revision);
    expect(restored.history.batches).toHaveLength((current.history?.batches.length ?? 0) + 1);
    expect(restored.writes.changes.every((item) => item.path.startsWith("project-docs/"))).toBe(true);
    expect(current).toEqual(originalCurrent);
    expect(checkpoint).toEqual(originalCheckpoint);
  });

  it("scoped restore 只恢复完整指定 origin，其它 pending 保留；部分文件 scope 拒绝", () => {
    const first = proposeIsolation(continuationFixture()).after;
    const current = proposeIsolation(first, "[FSD]-product-storage:repository", "[TDD]-storage").after;
    const unchanged = cloneFixture(originFile(current.semantic).origin);
    const storageOrigin = originFile(current.semantic, "[TDD]-storage");
    const changes = originRestoreChanges(current, first, "[TDD]-storage", "[FSD]-product-storage:repository");
    const selectedIds = [...storageOrigin.chunks.map((item) => item.id), "[FSD]-product-storage:repository", "[FSD]-product-storage:TEST"];
    const request = { current, checkpoint: first,
      plan: { currentRevision: current.revision, checkpointRevision: first.revision,
        scope: { chunks: selectedIds }, reason: "restore storage only", changes },
      validation: validationFor(current.semantic, "fsd", true, changes.decisions.map((item) => item.id)),
    };
    const restored = expectOk(proposeSpecRestore(request), "scoped restore storage origin");
    expect(restored.report.passed).toBe(true);
    expect(restored.after.semantic.continuation?.origins).toEqual([unchanged]);
    expect(restored.after.semantic.documents.find((item) => item.file === storageOrigin.origin.file))
      .toEqual(first.semantic.documents.find((item) => item.file === storageOrigin.origin.file));
    for (const slice of current.semantic.retiring) expect(restored.after.semantic.retiring.find((item) => item.id === slice.id)).toEqual(slice);
    const original = cloneFixture(current);
    const partial = proposeSpecRestore({ ...request, plan: { ...request.plan, scope: { chunks: [storageOrigin.origin.root] } } });
    expect(expectFailure(partial, "partial origin restore scope").code).toBe("REVERT_PRECHECK_FAILED");
    expect(current).toEqual(original);
  });

  it("selected delete 的纯证据交接可 promotion；baseline 不携带 working 当前选择或改历史 hash", () => {
    const before = continuationFixture();
    const isolated = removeLeafResponsibility(before);
    const working = applyOrigin(isolated.after, "delete").after;
    const validation = validationFor(working.semantic, "final", false);
    expect(expectOk(validateSpec({ snapshot: working.semantic, validation }), "closed selected graph").passed).toBe(true);
    const baseline = makeMaterializedMutation(makeCompleteSnapshot(working.semantic.project, { kind: "baseline" }));
    const evidence = evidenceFor(working), originalHistory = cloneFixture(working.history);
    const source = originFile(working.semantic), resolution = working.semantic.continuation!.resolutions[0]!;
    // Internal VerifiedEvidenceSnapshot fixture only. Actual receipt provenance
    // belongs to generation/lifecycle tests; this test checks pure composition.
    evidence.checks.push({ id: `retirement-${source.origin.id}`, kind: "retirement",
      subjects: [source.origin.root], targets: [resolution.retirement.target], runId: null, status: "valid",
      recordFingerprint: rawSha256(`record:${resolution.decisionSha256}`),
      sourceFingerprint: rawSha256(`source:${source.origin.id}:${resolution.retirement.bindingSha256}`),
      checkFingerprint: rawSha256(`check:${working.policy.fingerprint}:${resolution.decisionSha256}`) });
    const { fingerprint: _fingerprint, ...evidenceInput } = evidence;
    evidence.fingerprint = expectOk(hashEvidence(evidenceInput), "selected internal handoff hash");
    const confirmed = confirmationFor(working, evidence, validation);
    const historyHash = expectOk(hashHistory(working.history), "working history before promotion");
    const promoted = expectOk(proposePromotion({ baseline, working, confirmed, evidence, validation }), "selected delete promotion");
    expect(promoted.report.passed).toBe(true);
    expect(promoted.after.semantic).not.toHaveProperty("continuation");
    expect(promoted.after.history).toBeNull();
    expect(promoted.history).toEqual(originalHistory);
    expect(expectOk(hashHistory(working.history), "working history after promotion")).toBe(historyHash);
    expect(working.history).toEqual(originalHistory);
    const baselineRetiring = promoted.after.storage.entries.find((item) => item.key.role === "retiring")!;
    if (baselineRetiring.state !== "loaded") throw new Error("baseline archive expected");
    expect(JSON.parse(Buffer.from(baselineRetiring.bytes).toString("utf8"))).not.toHaveProperty("continuation");
    expect(promoted.after.semantic.retiring).toEqual([]);
    expect(working.semantic.retiring.find((item) => item.id === source.slice.id)).toEqual(source.slice);
  });
});

describe("unit_schemas | continuation 严格中性结构与旧 hash", () => {
  it("candidate schema 保留原缺字段固定向量，普通快照克隆仍保 absence", () => {
    const before = continuationFixture();
    expect(before.semantic).not.toHaveProperty("continuation");
    const empty = { ...before.semantic, chunks: [], edges: [], documents: [], artifacts: [], testCoverage: [],
      interfaceExports: [], dependencyUses: [], retiring: [] };
    const { revision: _revision, ...withoutRevision } = empty;
    expect(expectOk(hashSnapshot(withoutRevision), "old absent continuation fixed vector"))
      .toBe("1de35cf720f1ca3b105d34a29376a1d1894050c2d5681be38bf84744062f1cc0");
    expect(SpecsSnapshotSchema.parse(before.semantic)).not.toHaveProperty("continuation");
    expect(SpecsSnapshotSchema.parse(cloneFixture(before.semantic))).not.toHaveProperty("continuation");
    const isolated = proposeIsolation(before), source = originFile(isolated.after.semantic);
    expect(docModelSchemas.SpecsContinuationOriginSchema.parse(source.origin)).toEqual(source.origin);
    // This schema receives ordinary source data without an execution claim.
    expect(SpecsSnapshotSchema.parse(isolated.after.semantic)).toEqual(isolated.after.semantic);
    expect(docModelSchemas.SpecsSpecContinuationSchema.parse(isolated.after.semantic.continuation))
      .toEqual(isolated.after.semantic.continuation);
    expect(source.origin.trigger.baseRevision).toBe(before.revision);
    expect(source.origin.trigger.baseRevision).not.toBe(isolated.after.revision);
  });

  it("坏 resolution/source/binding、未知键与缺失字段严格拒绝，不能隐藏 pending", () => {
    const isolated = proposeIsolation(continuationFixture());
    const selected = applyOrigin(isolated.after, "delete");
    const current = selected.after.semantic.continuation!, source = originFile(selected.after.semantic);
    for (const mutation of [
      (value: Specs.SpecContinuation) => { value.resolutions[0]!.originId = `po-${"f".repeat(64)}`; },
      (value: Specs.SpecContinuation) => { value.resolutions[0]!.retirement.bindingSha256 = ZERO_SHA256; },
      (value: Specs.SpecContinuation) => { value.resolutions.push(cloneFixture(value.resolutions[0]!)); },
      (value: Specs.SpecContinuation) => { value.origins.push(cloneFixture(value.origins[0]!)); },
    ]) {
      const damaged = cloneFixture(current); mutation(damaged);
      expect(docModelSchemas.SpecsSpecContinuationSchema.safeParse(damaged).success).toBe(false);
    }
    expect(docModelSchemas.SpecsContinuationDecisionInputSchema.safeParse({ originId: source.origin.id, action: "retain", resolved: true }).success).toBe(false);
    expect(docModelSchemas.SpecsSpecContinuationSchema.safeParse({ ...current, origins: new Array(1) }).success).toBe(false);
    expect(docModelSchemas.SpecsContinuationOriginSchema.safeParse({
      ...source.origin, trigger: undefined,
    }).success).toBe(false);
    const resolution = current.resolutions[0]!;
    const retirementSource: Specs.SelectedRetirementSource = {
      originId: source.origin.id, decisionSha256: resolution.decisionSha256,
      bindingSha256: resolution.retirement.bindingSha256, sourceSliceId: source.slice.id,
      sourceVersion: source.origin.sourceVersion, sourceRevision: source.origin.sourceRevision,
      documentSha256: source.document.sha256, tddRoot: source.origin.root, target: "src/model.ts",
    };
    expect(docModelSchemas.SpecsSelectedRetirementSourceSchema.parse(retirementSource)).toEqual(retirementSource);
    expect(docModelSchemas.SpecsSelectedRetirementSourceSchema.safeParse({ ...retirementSource, target: "src/foreign.ts" }).success).toBe(false);
  });

  it("optional retiring codec 往返保留当前 origin，raw tamper 与缺失源不能以自报 hash 放行", () => {
    const original = continuationFixture();
    const isolated = proposeIsolation(original);
    const entry = isolated.after.storage.entries.find((item) => item.key.role === "retiring")!;
    if (entry.state !== "loaded") throw new Error("expected loaded retiring envelope");
    const envelope = JSON.parse(Buffer.from(entry.bytes).toString("utf8")) as {
      schema: string; slices: { sourceRevision: string; files: string[] }[]; continuation: Specs.SpecContinuation;
    };
    expect(envelope.schema).toBe("ait-retirement-decisions/1");
    const sources = new Map([[original.semantic.revision, {
      chunks: original.semantic.chunks, documents: original.semantic.documents,
      edges: original.semantic.edges, artifacts: original.semantic.artifacts,
      testCoverage: original.semantic.testCoverage, interfaceExports: original.semantic.interfaceExports,
      dependencyUses: original.semantic.dependencyUses,
    }]]);
    const decoded = expectOk(docModelSchemas.decodeRetiringRecord(envelope, new Map(), sources), "actual compact retiring source decode");
    expect(docModelSchemas.decodeRetiringRecord(envelope).ok).toBe(false);
    const parsed = SpecsSnapshotSchema.parse({ ...isolated.after.semantic, retiring: decoded.slices, continuation: decoded.continuation });
    expect(parsed).toEqual(isolated.after.semantic);
    expect(expectOk(materializeSpecStorage({ before: isolated.after, after: parsed, history: isolated.after.history,
      profileState: isolated.after.profileState }), "round-trip continuation physical source").writes.changes).toEqual([]);
    const changed = cloneFixture(isolated.after);
    const physical = changed.storage.entries.find((item) => item.key.role === "retiring")!;
    if (physical.state !== "loaded") throw new Error("expected physical source");
    const tampered = cloneFixture(envelope);
    tampered.continuation.origins = [];
    physical.bytes = new Uint8Array(Buffer.from(`${JSON.stringify(tampered)}\n`));
    physical.sha256 = rawSha256(physical.bytes);
    changed.storage = rehashStorage(changed.storage);
    const selfConsistent = rehashMutation(changed);
    const rejected = materializeSpecStorage({ before: selfConsistent, after: parsed,
      history: selfConsistent.history, profileState: selfConsistent.profileState });
    expect(expectFailure(rejected, "self-hashed stale physical continuation").code).toBe("SOURCE_INVALID");
  });
});

describe("unit_schemas | E4 phase metadata", () => {
  const codeResult = "a".repeat(40);
  const currentMetadata = (phase: "version-confirmed") => ({
    version: "v0.22", created_at: ISO, phase, docs_commit: null, code_result: codeResult,
    revert_anchor: { docs_ref: "v0.22", code_result: codeResult },
  });

  it.each(["version-confirmed"] as const)(
    "%s survives strict JSON and real YAML round trips without rewriting the source", (phase) => {
      const input = currentMetadata(phase);
      const before = structuredClone(input);
      expect(VersionPhaseSchema.parse(phase)).toBe(phase);
      const parsed = SpecEvolutionVersionMetaSchema.parse(input);
      const { recovery_journal, ...historicalRead } = VersionMetaSchema.parse(input);
      expect(recovery_journal).toBeNull();
      expect(historicalRead).toEqual(parsed);
      expect(parsed.phase).toBe(phase);
      expect(parsed.docs_commit).toBeNull();
      expect(parsed.revert_anchor).toEqual({ docs_ref: "v0.22", code_result: codeResult });
      expect(parsed.confirmed_plan).toBeNull();
      expect(parsed).not.toHaveProperty("final_confirmation");
      expect(SpecEvolutionVersionMetaSchema.parse(JSON.parse(JSON.stringify(parsed)))).toEqual(parsed);
      withTempDir((dir) => {
        const file = join(dir, `${phase}.yaml`);
        const bytes = Buffer.from(dumpModel(parsed), "utf8");
        writeFileSync(file, bytes);
        expect(loadModel(file, SpecEvolutionVersionMetaSchema)).toEqual(parsed);
        expect(readFileSync(file)).toEqual(bytes);
      });
      expect(input).toEqual(before);
    },
  );

  it.each(["version-confirmed"] as const)(
    "%s retains unknown-field, short-tag, code binding and self-commit rejection", (phase) => {
      const base = currentMetadata(phase);
      const invalid = [
        { field: "final_confirmation", value: { ...base, final_confirmation: { passed: true } } },
        { field: "docs_commit", value: { ...base, docs_commit: "self-referential-docs-commit" } },
        { field: "revert_anchor.docs_ref", value: { ...base,
          revert_anchor: { ...base.revert_anchor, docs_ref: "refs/tags/v0.22" } } },
        { field: "revert_anchor.docs_ref", value: { ...base,
          revert_anchor: { ...base.revert_anchor, docs_ref: "v0.23" } } },
        { field: "revert_anchor.code_result", value: { ...base,
          revert_anchor: { ...base.revert_anchor, code_result: "b".repeat(40) } } },
        { field: "created_at", value: { ...base, created_at: false } },
      ];
      for (const { field, value } of invalid) {
        const before = structuredClone(value);
        const result = SpecEvolutionVersionMetaSchema.safeParse(value);
        expect(result.success, `${phase}: ${field}`).toBe(false);
        if (result.success) throw new Error(`invalid ${phase} metadata accepted: ${field}`);
        expect(unknownFieldPaths(result.error), `${phase}: ${field}`).toContain(field);
        expect(value).toEqual(before);
      }
    },
  );

  it("历史 recovery-pending 与 recovery_journal 原意可读，新写明确拒绝且不改写历史字节", () => {
    const journal = RecoveryJournalSchema.parse({ docs_head: "old-docs", docs_target: "target-docs", phase: "recovery_pending" });
    const input = { ...currentMetadata("version-confirmed"), phase: "recovery-pending", recovery_journal: journal };
    expect(VersionPhaseSchema.parse(input.phase)).toBe("recovery-pending");
    const parsed = VersionMetaSchema.parse(input);
    expect(parsed.phase).toBe("recovery-pending");
    expect(parsed.recovery_journal).toEqual(journal);
    expect(VersionMetaSchema.parse(JSON.parse(JSON.stringify(parsed)))).toEqual(parsed);
    expect(SpecEvolutionVersionMetaSchema.safeParse(input).success).toBe(false);
    expect(docModelSchemas.SpecEvolutionVersionPhaseSchema.safeParse(input.phase).success).toBe(false);
    for (const recovery_journal of [null, journal]) {
      const result = SpecEvolutionVersionMetaSchema.safeParse({
        ...currentMetadata("version-confirmed"), recovery_journal,
      });
      expect(result.success).toBe(false);
      if (result.success) throw new Error("Historical recovery journal entered current metadata");
      expect(unknownFieldPaths(result.error)).toContain("recovery_journal");
    }
    withTempDir((dir) => {
      const file = join(dir, "historical-recovery.yaml");
      const bytes = Buffer.from(dumpModel(input), "utf8");
      writeFileSync(file, bytes);
      expect(loadModel(file, VersionMetaSchema)).toEqual(parsed);
      expect(readFileSync(file)).toEqual(bytes);
    });
  });

  it.each(["version_confirmed", "recovery_pending", "confirmed", "version-confirmed-extra"])(
    "rejects unknown phase %s in the enum and both metadata profiles", (phase) => {
      expect(VersionPhaseSchema.safeParse(phase).success).toBe(false);
      const input = { ...currentMetadata("version-confirmed"), phase };
      for (const schema of [VersionMetaSchema, SpecEvolutionVersionMetaSchema]) {
        const result = schema.safeParse(input);
        expect(result.success).toBe(false);
        if (result.success) throw new Error(`unknown phase accepted: ${phase}`);
        expect(issuePaths(result.error)).toContain("phase");
      }
    },
  );

  it.each([
    { label: "omitted", phase: undefined, expected: "empty" },
    { label: "null", phase: null, expected: "empty" },
    { label: "prd_locked", phase: "prd_locked", expected: "prd_locked" },
    { label: "impl_locked", phase: "impl_locked", expected: "impl_locked" },
    { label: "coding", phase: "coding", expected: "coding" },
    { label: "merged", phase: "merged", expected: "merged" },
  ])("preserves legacy $label phase and full-ref bytes without introducing final fields", ({ phase, expected }) => {
    const input = {
      version: "v2.3", created_at: new Date("2026-06-27T07:17:25.748Z"),
      docs_commit: "legacy-docs-commit", revert_anchor: { docs_ref: "refs/tags/ait/v2.3", code_result: null },
      ...(phase === undefined ? {} : { phase }),
    };
    withTempDir((dir) => {
      const file = join(dir, "legacy-version.yaml");
      const bytes = Buffer.from(dumpModel(input), "utf8");
      writeFileSync(file, bytes);
      const parsed = loadModel(file, VersionMetaSchema);
      expect(parsed.phase).toBe(expected);
      expect(parsed.docs_commit).toBe("legacy-docs-commit");
      expect(parsed.revert_anchor?.docs_ref).toBe("refs/tags/ait/v2.3");
      expect(parsed.created_at).toBe("2026-06-27T07:17:25.748000+00:00");
      expect(new Date(parsed.created_at).toISOString()).toBe(input.created_at.toISOString());
      expect(parsed).not.toHaveProperty("lifecycle");
      expect(parsed).not.toHaveProperty("final_confirmation");
      expect(readFileSync(file)).toEqual(bytes);
    });
  });
});

const WHOLE_COVERAGE_ROOTS = {
  fsd: ["[FSD]-product", "[FSD]-product-model", "[FSD]-product-storage"],
  rootTests: "[TDD]-product_module_tests",
  modelTests: "[TDD]-model_module_tests",
  model: "[TDD]-model",
  storageTests: "[TDD]-storage_module_tests",
  storage: "[TDD]-storage",
} as const;
function coverageRecords(snapshot: Specs.Snapshot): Specs.TestCoverage[] {
  return snapshot.testCoverage.map((coverage) => ({ ...cloneFixture(coverage),
    subjects: [...coverage.subjects].sort(), childTests: [...coverage.childTests].sort(), unitTargets: [...coverage.unitTargets].sort(),
    testTdds: [...coverage.testTdds].sort(), requiredRuns: [...coverage.requiredRuns].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  })).sort((a, b) => a.test < b.test ? -1 : a.test > b.test ? 1 : 0);
}
function expectCurrentCoverageEndpoints(snapshot: Specs.Snapshot): void {
  const chunks = new Map(snapshot.chunks.map((chunk) => [chunk.id, chunk])), files = new Set(snapshot.documents.map((document) => document.file));
  for (const coverage of snapshot.testCoverage) {
    expect(chunks.get(coverage.test)?.role, coverage.test).toBe("test");
    for (const id of [...coverage.subjects, ...coverage.childTests, ...coverage.unitTargets]) expect(chunks.has(id), `${coverage.test} -> ${id}`).toBe(true);
    for (const file of coverage.testTdds) expect(files.has(file), `${coverage.test} -> ${file}`).toBe(true);
    for (const run of coverage.requiredRuns) {
      expect(coverage.testTdds, run.id).toContain(run.testTdd);
      if (run.scenario !== null) expect(chunks.get(run.scenario)?.file, run.id).toBe(run.testTdd);
    }
  }
}
function isolateWholeCoverageModule() {
  const before = continuationFixture(), original = cloneFixture(before), root = "[PRD]-product";
  expect(expectOk(validateSpec({ snapshot: before.semantic, validation: validationFor(before.semantic) }), "complete whole-module source").passed).toBe(true);
  const chunk = before.semantic.chunks.find((item) => item.id === root)!;
  const changes = modifyChunkChange(before.semantic, root, `${chunk.content}本轮完整模块需要逐文件明确承接，制品暂不删除。\n`);
  changes.graph.remove.push({ src: root, dst: WHOLE_COVERAGE_ROOTS.fsd[0], rel: "derives" });
  const isolated = expectOk(projectHistoryFixture({ before, changes, validation: validationFor(before.semantic, "prd", true, [root]) }), "actual whole-module isolation");
  expect(isolated.report.passed, JSON.stringify(isolated.report.issues)).toBe(true);
  expect(before).toEqual(original); expect(isolated.after.semantic.testCoverage).toEqual([]);
  const origins = isolated.after.semantic.continuation!.origins;
  expect(origins).toHaveLength(before.semantic.documents.length - 1);
  expect(new Set(origins.map((origin) => origin.sourceSliceId)).size).toBe(1);
  const slice = cloneFixture(originFile(isolated.after.semantic, WHOLE_COVERAGE_ROOTS.fsd[0]).slice);
  expect(slice.testCoverage).toHaveLength(before.semantic.testCoverage.length); expect(slice.obligations).toEqual([]);
  return { before, isolated, slice };
}
function wholeCoverageRetainChanges(before: Specs.MutationSnapshot, root: string): Specs.ChangeSet {
  const source = originFile(before.semantic, root), changes = originDecisions(before, "retain", root);
  const owned = new Set(source.chunks.map((chunk) => chunk.id)), current = new Set(before.semantic.chunks.map((chunk) => chunk.id));
  // Every edge below is an explicit original graph request. Never reconstruct
  // an edge whose other endpoint is still a pending source file.
  changes.graph.add = cloneFixture(source.slice.edges.filter((edge) => owned.has(edge.src) && owned.has(edge.dst)
    || edge.dst === root && current.has(edge.src) && ["derives", "decomposes", "details"].includes(edge.rel)));
  changes.graph.dependencyUses.set = cloneFixture(source.slice.dependencyUses.filter((use) =>
    [use.consumer, use.provider, use.boundaryConsumer, use.boundaryProvider].every((id) => owned.has(id))));
  changes.graph.interfaceExports.set = source.slice.interfaceExports.filter((value) => [value.boundary, value.definition, value.implementation].every((id) => owned.has(id)))
    .map(({ contractSha256: _contract, ...value }) => cloneFixture(value));
  // The missing module record is the provider's administrative obligation.
  // No test supplies an out-of-scope parent coverage set to make it pass.
  if (source.origin.layer === "fsd") changes.graph.testCoverage.set = [];
  return changes;
}
function retainWholeCoverageFile(before: Specs.MutationSnapshot, root: string): HistoricalChangeFixture {
  const source = originFile(before.semantic, root), changes = wholeCoverageRetainChanges(before, root), original = cloneFixture(before);
  const proposal = expectOk(projectHistoryFixture({ before, changes, validation: validationFor(before.semantic, source.origin.layer, true, changes.decisions.map((decision) => decision.id)) }), `actual whole-file retain ${root}`);
  expect(proposal.report.passed, JSON.stringify(proposal.report.issues)).toBe(true); expect(before).toEqual(original);
  expectCurrentCoverageEndpoints(proposal.after.semantic);
  expect(proposal.history.batches.at(-1)!.changes.continuation).toEqual({ originId: source.origin.id, action: "retain" });
  return proposal;
}
function retainWholeCoverageFsds(input: ReturnType<typeof isolateWholeCoverageModule>) {
  let current = input.isolated.after;
  for (const root of WHOLE_COVERAGE_ROOTS.fsd) {
    const proposal = retainWholeCoverageFile(current, root);
    expect(proposal.history.batches.at(-1)!.changes.graph.testCoverage.set).toEqual([]);
    expect(proposal.after.semantic.retiring.find((slice) => slice.id === input.slice.id)).toEqual(input.slice);
    current = proposal.after;
  }
  expect(current.semantic.continuation!.origins.every((origin) => origin.layer === "tdd")).toBe(true);
  expect(current.semantic.testCoverage).toEqual([]);
  return current;
}
function addCurrentCoverageRun(before: Specs.MutationSnapshot, test: string, run: Specs.TestCoverage["requiredRuns"][number], replace = false): Specs.Proposal {
  const coverage = cloneFixture(before.semantic.testCoverage.find((item) => item.test === test)!);
  if (coverage === undefined) throw new Error(`Current coverage ${test} is not yet available`);
  coverage.requiredRuns = replace ? [cloneFixture(run)] : [...coverage.requiredRuns, cloneFixture(run)];
  const changes: Specs.ChangeSet = { decisions: [],
    graph: { ...emptyGraphDelta(), testCoverage: { set: [coverage], removeTests: [] } } };
  const proposal = expectOk(proposeSpecChange({ before, changes, validation: validationFor(before.semantic, "fsd", true, [test]) }), "actual current run proposal");
  expect(proposal.report.passed, JSON.stringify(proposal.report.issues)).toBe(true);
  return proposal;
}

describe("unit_spec_model | source-bound whole-module coverage reentry", () => {
  it("未齐的原 module coverage 保持真实 pending，不能裁剪旧 run 或将未决端点装入 current", () => {
    const fixture = isolateWholeCoverageModule(), current = retainWholeCoverageFsds(fixture), original = cloneFixture(current);
    for (const test of ["[FSD]-product:TEST", "[FSD]-product-model:TEST", "[FSD]-product-storage:TEST"]) {
      const scope = expectOk(readTestScope({ snapshot: current.semantic, target: test }), `pending whole module ${test}`);
      expect(scope.targets).toEqual([]); expect(scope.pending).toContainEqual(expect.objectContaining({ code: "SPEC_PENDING", chunk: test }));
    }
    const changes = wholeCoverageRetainChanges(current, WHOLE_COVERAGE_ROOTS.model);
    const premature = expectOk(projectHistoryFixture({ before: current, changes, validation: validationFor(current.semantic, "tdd", true, changes.decisions.map((decision) => decision.id)) }), "premature code TDD before its actual test artifact");
    expect(premature.report.passed).toBe(false);
    expect(premature.after.storage).toEqual(current.storage);
    expect(premature.report.issues).toContainEqual(expect.objectContaining({ code: "TEST_COVERAGE_INVALID", severity: "block" }));
    expect(current).toEqual(original); expectCurrentCoverageEndpoints(current.semantic);
    expect(current.semantic.retiring.find((slice) => slice.id === fixture.slice.id)).toEqual(fixture.slice);
  });

  it("同父的现行独立 run 在另一个模块重入和原 run 重接后逐项保留", () => {
    const fixture = isolateWholeCoverageModule(); let current = retainWholeCoverageFsds(fixture);
    current = retainWholeCoverageFile(current, WHOLE_COVERAGE_ROOTS.rootTests).after;
    const rootTest = "[FSD]-product:TEST", root = cloneFixture(current.semantic.testCoverage.find((item) => item.test === rootTest)!);
    const run = { id: "current_root_independent_run", testTdd: root.testTdds[0]!, scenario: "[TDD]-product_module_tests:TEST" };
    current = addCurrentCoverageRun(current, rootTest, run).after;
    const preserved = cloneFixture(current.semantic.testCoverage.find((item) => item.test === rootTest)!);
    for (const id of [WHOLE_COVERAGE_ROOTS.modelTests, WHOLE_COVERAGE_ROOTS.model, WHOLE_COVERAGE_ROOTS.storageTests, WHOLE_COVERAGE_ROOTS.storage]) {
      current = retainWholeCoverageFile(current, id).after;
      expect(current.semantic.testCoverage.find((item) => item.test === rootTest)).toEqual(preserved);
    }
    const modelCoverage = current.semantic.testCoverage.find((item) => item.test === "[FSD]-product-model:TEST")!;
    expect(modelCoverage).toEqual(fixture.before.semantic.testCoverage.find((item) => item.test === modelCoverage.test));
    expect(preserved.requiredRuns).toContainEqual(run); expect(current.semantic.continuation!.origins).toEqual([]);
    expect(expectOk(validateSpec({ snapshot: current.semantic, validation: validationFor(current.semantic) }), "complete independent root run").passed).toBe(true);
  });

  it("当前同 ID 但异 owner/tuple 的 run 不能被原 slice 覆写或静默丢弃", () => {
    const fixture = isolateWholeCoverageModule(); let current = retainWholeCoverageFsds(fixture);
    current = retainWholeCoverageFile(current, WHOLE_COVERAGE_ROOTS.rootTests).after;
    const collision = { id: "module_model", testTdd: "tdd/[TDD]-product_module_tests.md", scenario: "[TDD]-product_module_tests:TEST" };
    current = addCurrentCoverageRun(current, "[FSD]-product:TEST", collision).after;
    current = retainWholeCoverageFile(current, WHOLE_COVERAGE_ROOTS.modelTests).after;
    const original = cloneFixture(current), changes = wholeCoverageRetainChanges(current, WHOLE_COVERAGE_ROOTS.model);
    const failure = expectFailure(projectHistoryFixture({ before: current, changes, validation: validationFor(current.semantic, "tdd", true, changes.decisions.map((decision) => decision.id)) }), "current run collision rejects source restoration");
    expect(failure.code).toBe("MUTATION_CONFLICT"); expect(failure.error).toContain("module_model"); expect(failure.details?.effect).toBe("none");
    expect(current).toEqual(original); expect(current.semantic.testCoverage.find((item) => item.test === "[FSD]-product:TEST")!.requiredRuns).toContainEqual(collision);
    expectCurrentCoverageEndpoints(current.semantic);
  });

  it("真实 TDD 新父只取得当前明确覆盖，不能带入旧模块的 run 或 unit membership", () => {
    const fixture = continuationFixture(), isolated = proposeIsolation(fixture), source = originFile(isolated.after.semantic), originalSlice = cloneFixture(source.slice);
    const storageBefore = cloneFixture(isolated.after.semantic.testCoverage.find((item) => item.test === "[FSD]-product-storage:TEST")!);
    const modelBefore = cloneFixture(isolated.after.semantic.testCoverage.find((item) => item.test === "[FSD]-product-model:TEST")!);
    const changes = originDecisions(isolated.after, "retain", WHOLE_COVERAGE_ROOTS.model, "[FSD]-product-storage:repository");
    const unit = changes.graph.testCoverage.set.find((item) => item.test === "[TDD]-model:TEST")!;
    unit.testTdds = ["tdd/[TDD]-storage_module_tests.md"];
    unit.requiredRuns = [{ id: "unit_model_rehomed", testTdd: unit.testTdds[0]!, scenario: null }];
    const proposal = expectOk(projectHistoryFixture({ before: isolated.after, changes, validation: validationFor(isolated.after.semantic, "tdd", true, changes.decisions.map((decision) => decision.id)) }), "explicit current rehome coverage");
    expect(proposal.report.passed, JSON.stringify(proposal.report.issues)).toBe(true);
    const storage = proposal.after.semantic.testCoverage.find((item) => item.test === storageBefore.test)!;
    expect(storage.requiredRuns).toEqual(storageBefore.requiredRuns); expect(storage.subjects).toEqual(storageBefore.subjects); expect(storage.testTdds).toEqual(storageBefore.testTdds);
    expect(storage.unitTargets).toEqual(expect.arrayContaining([...storageBefore.unitTargets, "[TDD]-model:TEST"]));
    expect(storage.requiredRuns.some((run) => run.id === "module_model")).toBe(false);
    expect(proposal.after.semantic.testCoverage.find((item) => item.test === modelBefore.test)).toEqual(modelBefore);
    expect(expectOk(resolveArtifact({ snapshot: proposal.after.semantic, tdd: source.origin.file }), "actual rehomed file").fsd).toBe("fsd/[FSD]-product-storage.md");
    expect(proposal.after.semantic.testCoverage.find((item) => item.test === unit.test)!.requiredRuns).toEqual(unit.requiredRuns);
    expect(proposal.after.semantic.retiring.find((slice) => slice.id === originalSlice.id)).toEqual(originalSlice); expectCurrentCoverageEndpoints(proposal.after.semantic);
  });

  it("同名多 epoch 的非所选旧 slice 不得把过期 module run 重新接入当前图", () => {
    const first = proposeIsolation(continuationFixture()), oldSource = cloneFixture(originFile(first.after.semantic).slice);
    const retained = applyOrigin(first.after, "retain"); expect(retained.report.passed).toBe(true);
    const run = { id: "module_model_current_epoch", testTdd: "tdd/[TDD]-model_module_tests.md", scenario: "[TDD]-model_module_tests:TEST" };
    const changed = addCurrentCoverageRun(retained.after, "[FSD]-product-model:TEST", run, true), second = proposeIsolation(changed.after);
    expect(second.report.passed).toBe(true); const selected = originFile(second.after.semantic);
    expect(selected.slice.id).not.toBe(oldSource.id); expect(second.after.semantic.retiring.find((slice) => slice.id === oldSource.id)).toEqual(oldSource);
    const result = applyOrigin(second.after, "retain"); expect(result.report.passed).toBe(true);
    const actual = result.after.semantic.testCoverage.find((item) => item.test === "[FSD]-product-model:TEST")!;
    expect(actual.requiredRuns).toEqual([run]); expect(actual.requiredRuns.some((item) => item.id === "module_model")).toBe(false);
    expect(result.after.semantic.retiring.find((slice) => slice.id === oldSource.id)).toEqual(oldSource);
    expect(result.after.semantic.retiring.find((slice) => slice.id === selected.slice.id)).toEqual(selected.slice);
    expect(result.history.batches.slice(0, second.history.batches.length)).toEqual(second.history.batches); expectCurrentCoverageEndpoints(result.after.semantic);
  });
});

const INDEXED_PRD_FILE = "prd/[PRD]-product.md";
const INDEXED_PRD_ROOT = "[PRD]-product";
const INDEXED_PRD_NEIGHBOR = "[PRD]-product:scope";
const INDEXED_SIBLING_FILE = "fsd/[FSD]-product-storage.md";
const INDEXED_WORK = { kind: "version", id: "v0.2" } as const;
const INDEXED_BASE = { kind: "baseline" } as const;
const INDEXED_SCOPE = { ids: [INDEXED_PRD_ROOT], files: [INDEXED_PRD_FILE] };
const INDEXED_REQUEST = "调整共享需求的交付说明，继续保留模型与存储两个模块的归属和测试。";

function indexedPrdRoot(note: string, closeFence = true): string {
  return [
    "<!-- @id:[PRD]-product -->",
    "# Product",
    "## 概述",
    note,
    "~~~markdown",
    "<!-- @id:[PRD]-product:fenced -->",
    ...(closeFence ? ["~~~", "    <!-- @id:[PRD]-product:indented -->"] : []),
    "",
  ].join("\r\n");
}

const INDEXED_NEIGHBOR_BYTES = [
  "<!-- @id:[PRD]-product:scope -->",
  "## 原有需求",
  "**用户故事:** 作为开发者，我希望继承原有规格，以便持续维护两个模块。",
  "#### 验收标准",
  "1. 当读取原有规格时，系统应保留字节 Ω。",
  "",
].join("\r\n");

async function withIndexedProject(run: (project: Protocol.ProjectContext, original: Specs.Snapshot) => Promise<void>) {
  const cwd = mkdtempSync(join(tmpdir(), "ait-doc-model-indexed-"));
  try {
    const { documentsRoot } = layoutFor(INDEXED_BASE);
    const project = { cwd, docsRoot: safeDiskPath(cwd, documentsRoot), metaRoot: join(cwd, "project-docs", ".meta") };
    const home = join(cwd, "home");
    const template = join(home, "git-template");
    mkdirSync(template, { recursive: true });
    for (const [key, value] of Object.entries({
      HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: home, GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: join(home, "gitconfig"), GIT_CONFIG_COUNT: "0", GIT_TERMINAL_PROMPT: "0",
      GIT_TEMPLATE_DIR: template, GIT_ASKPASS: "", SSH_ASKPASS: "",
      GIT_CONFIG: undefined, GIT_CONFIG_PARAMETERS: undefined, GIT_DIR: undefined, GIT_WORK_TREE: undefined,
      GIT_INDEX_FILE: undefined, GIT_OBJECT_DIRECTORY: undefined, GIT_ALTERNATE_OBJECT_DIRECTORIES: undefined,
      GIT_COMMON_DIR: undefined, GIT_NAMESPACE: undefined, GIT_AUTHOR_DATE: undefined, GIT_COMMITTER_DATE: undefined,
    })) vi.stubEnv(key, value);

    // Import a committed, pre-indexed baseline to exercise the ordinary historical upgrade path.
    const original = rebuildFile(makeCompleteSnapshot(project, INDEXED_BASE), INDEXED_PRD_FILE, [
      { id: INDEXED_PRD_ROOT, layer: "prd", role: "root", containingChunk: null, title: "Product", raw: indexedPrdRoot("基线 α") },
      { id: INDEXED_PRD_NEIGHBOR, layer: "prd", role: "responsibility", containingChunk: INDEXED_PRD_ROOT,
        title: "原有需求", raw: INDEXED_NEIGHBOR_BYTES },
    ]);
    seedStorage(cwd, makeMaterializedMutation(original).storage);
    const prior = { kind: "version", id: "v0.1" } as const;
    const historical = rehashSnapshot({ ...original, version: prior,
      documents: original.documents.map((document) => ({ ...document, version: prior })),
      chunks: original.chunks.map((chunk) => ({ ...chunk, source: { ...chunk.source, version: prior } })),
    });
    const historicalStorage = makeMaterializedMutation(historical).storage;
    seedStorage(cwd, { ...historicalStorage, entries: historicalStorage.entries.filter(({ key }) => key.role !== "document") });
    mkdirSync(safeDiskPath(cwd, layoutFor(prior).documentsRoot), { recursive: true });
    const versions = join(project.metaRoot, "versions");
    mkdirSync(versions, { recursive: true });
    writeFileSync(join(versions, "v0.1.yaml"), [
      "version: v0.1", "created_at: 2026-01-01T00:00:00Z", "phase: merged",
      "revert_anchor:", "  docs_ref: refs/tags/ait/v0.1", "  code_result: null", "",
    ].join("\n"));
    const docsRepo = dirname(project.docsRoot);
    const git = (...args: string[]) => execFileSync("git", args, { cwd: docsRepo, stdio: "pipe" });
    git("init", "--quiet");
    git("config", "core.autocrlf", "false");
    git("config", "core.hooksPath", home);
    git("add", "--", ".");
    git("-c", "user.name=AIT Fixture", "-c", "user.email=ait@example.invalid", "commit", "--quiet", "-m", "historical two-module baseline");
    git("tag", "ait/v0.1");
    const baseline = expectOk(await readSpecSnapshot({ project, version: INDEXED_BASE }), "historical full baseline");
    expect(baseline.revision).toBe(original.revision);
    expect(baseline.projection).toBeUndefined();
    expect(expectOk(await openVersion({ project, version: INDEXED_WORK.id }), "open indexed version"))
      .toMatchObject({ version: INDEXED_WORK.id, basedOn: "v0.1", phase: "empty" });
    await run(project, original);
  } finally {
    vi.unstubAllEnvs();
    rmSync(cwd, { recursive: true, force: true });
  }
}

async function observeIndexedWork<T>(project: Protocol.ProjectContext, run: () => T | Promise<T>) {
  const read = vi.spyOn(fs.promises, "readFile");
  const parse = vi.spyOn(chunkParser, "parseSpecDocument");
  const hash = vi.spyOn(Hash.prototype, "update");
  try {
    const value = await run();
    const reads = read.mock.calls.flatMap(([path]) => {
      if (typeof path !== "string" || !path.endsWith(".md")) return [];
      const file = relative(project.cwd, path).replaceAll("\\", "/");
      return file.startsWith("project-docs/") ? [file] : [];
    });
    const parses = parse.mock.calls.map(([input]) => input.file);
    const digests = hash.mock.calls.flatMap(([input]: [unknown, ...unknown[]]) => {
      if (typeof input === "string") return [input];
      if (!ArrayBuffer.isView(input)) return [];
      return [Buffer.from(input.buffer, input.byteOffset, input.byteLength).toString("utf8")];
    });
    return { value, reads, parses, digests };
  } finally {
    hash.mockRestore();
    parse.mockRestore();
    read.mockRestore();
  }
}

function indexedValidation(view: docModelSchemas.IndexedView): Specs.ValidationInput {
  return { stage: "final", required: [], pendingAllowed: false, policy: view.policy };
}

function indexedModify(view: docModelSchemas.IndexedView, content: string): Specs.ChangeSet {
  const row = view.index.chunks.find(({ id }) => id === INDEXED_PRD_ROOT)!;
  const document = view.documents.find(({ file }) => file === INDEXED_PRD_FILE)!;
  return { decisions: [{ action: "modify", id: row.id, reason: "修改共享需求原文", content,
    before: { file: row.file, documentSha256: document.sha256, range: row.range } }], graph: emptyGraphDelta() };
}
function captureInheritedDelta(source: Specs.Snapshot, files: readonly Protocol.SpecFile[]): docModelSchemas.IndexedView {
  const deltaBase = expectOk(docModelSchemas.projectIndexedDeltaBase(source), "project complete parent index and graph");
  const parentLayout = layoutFor(source.version), layout = layoutFor(INDEXED_WORK);
  const storage = makeMaterializedMutation(source);
  const oldMetadata = (role: "profile" | "retiring") => {
    const entry = storage.storage.entries.find((item) => item.key.role === role);
    if (entry?.state !== "loaded") throw new Error("Missing pure inherited fixture metadata for " + role);
    return { state: "loaded" as const, sha256: entry.sha256 };
  };
  const documents = files.map((file) => {
    const document = source.documents.find((item) => item.file === file);
    if (document === undefined) throw new Error("Missing pure inherited fixture document " + file);
    return { ...cloneFixture(document), version: INDEXED_WORK };
  });
  const origins = documents.map(({ file }) => ({ file, path: parentLayout.documentsRoot + "/" + file }));
  const physical: docModelSchemas.IndexedPhysical[] = [
    ...[layout.graphPath, layout.indexPath, layout.historyPath!].map((path) => ({ path, before: { state: "absent" as const } })),
    { path: storage.storage.layout.profilePath, before: oldMetadata("profile") },
    { path: layout.retiringPath, before: oldMetadata("retiring") },
    ...documents.flatMap(({ file, sha256 }, index): docModelSchemas.IndexedPhysical[] => [
      { path: origins[index]!.path, before: { state: "loaded", sha256 } },
      { path: layout.documentsRoot + "/" + file, before: { state: "absent" } },
    ]),
  ];
  const input: docModelSchemas.IndexedViewInput = { projection: "indexed/1", project: source.project, version: INDEXED_WORK,
    deltaBase, ...cloneFixture(deltaBase), documents, physical, origins, scope: { ids: [], files: [...files] },
    history: null, policy: storage.policy, profileState: storage.profileState, business: { retiring: [] } };
  return { ...input, ...expectOk(docModelSchemas.hashIndexedRevisions(input), "capture inherited indexed identity") };
}

describe("module_specgraph_model_doc_model_tests | source-bound whole-module coverage reentry", () => {
  it("composes a physical graph delta over the parent and blocks both inherited and same-batch cycles before writing", () => {
    const source = makeCompleteSnapshot();
    const file = "fsd/[FSD]-product.md";
    const a = "[FSD]-product:model", b = "[FSD]-product:storage", c = "[FSD]-product:diagnostic";
    const edge = (src: string, dst: string): Specs.Edge => ({ src, dst, rel: "depends_on" });
    const use = (consumer: string, provider: string, symbol: string): Specs.Snapshot["dependencyUses"][number] =>
      ({ consumer, provider, boundaryConsumer: consumer, boundaryProvider: provider, symbols: [symbol] });
    const oldEdge = edge(a, b), newEdge = edge(b, a);
    source.interfaceExports = ([[a, "ModelApi"], [b, "StorageApi"]] as const).map(([boundary, symbol]) => {
      const contract = expectOk(readChunk({ snapshot: source, chunk: boundary, projection: "public-interface" }), "real parent contract");
      if (contract.state !== "present") throw new Error("Missing fixture contract " + symbol);
      return { boundary, symbol, definition: boundary, implementation: boundary, contractSha256: rawSha256(contract.content) };
    });
    const parent = rehashSnapshot(source);
    const current = captureInheritedDelta(parent, [file]);
    const layout = layoutFor(INDEXED_WORK);
    const original = cloneFixture(current), originalParent = cloneFixture(parent);
    const validation: Specs.ValidationInput = { stage: "fsd", required: [], pendingAllowed: true, policy: current.policy };
    const emptyRows = { set: [], remove: [] };
    const empty = expectOk(proposeSpecChange({ before: current, validation, changes: { decisions: [], graph: emptyGraphDelta() } }), "legal empty proposal");
    expect(empty.report.passed, JSON.stringify(empty.report.issues)).toBe(true);
    expect(empty).toMatchObject({ batch: null, touched: [], writes: { changes: [] } });
    expect(empty.after).toEqual(current);
    expect(expectOk(docModelSchemas.materializeIndexedSpecStorage({ before: current, after: current }), "intentionally absent empty delta"))
      .toEqual({ after: current, writes: { scope: { root: current.project.cwd }, changes: [] } });
    const emptyGraph = { schema: "ait-specgraph/1", nodes: emptyRows, edges: emptyRows, artifacts: emptyRows, testCoverage: emptyRows,
      interfaceExports: emptyRows, dependencyUses: emptyRows };
    const unchanged = expectOk(docModelSchemas.encodeIndexedGraphDelta(current.graph, current.graph), "explicit empty graph envelope");
    expect(JSON.parse(Buffer.from(unchanged).toString("utf8"))).toEqual(emptyGraph);
    expect(expectOk(docModelSchemas.decodeIndexedGraphDelta(emptyGraph, current.graph), "inherit rows omitted from the empty delta")).toEqual(current.graph);

    const cycleCandidate = (before: docModelSchemas.IndexedView, additions: Specs.Edge[], uses: Specs.Snapshot["dependencyUses"], ids: string[]) => {
      const seen = cloneFixture(before);
      const graph = emptyGraphDelta(); graph.add = additions; graph.dependencyUses.set = uses;
      const proposal = expectOk(proposeSpecChange({ before, validation, changes: { decisions: [], graph } }), "inspect blocked dependency candidate");
      expect(proposal.report.passed).toBe(false);
      const issue = proposal.report.issues.find(({ code }) => code === "DEPENDENCY_CYCLE");
      expect(issue?.severity).toBe("block");
      for (const id of ids) expect(issue?.message).toContain(id);
      expect(proposal.batch).toBeNull();
      expect(proposal.writes).toEqual({ scope: { root: before.project.cwd }, changes: [] });
      expect(proposal.after.graph.edges).toEqual(expect.arrayContaining([...before.graph.edges, ...additions]));
      expect(proposal.after.physical).toEqual(before.physical);
      expect(before).toEqual(seen);
    };
    cycleCandidate(current, [newEdge], [use(b, a, "ModelApi")], [a, b]);
    const thirdContract = "export interface DiagnosticApi { diagnose(): string }\n";
    const noDependencies = rebuildFile(parent, file, [...fileInputs(parent, file), {
      id: c, role: "responsibility", layer: "fsd", containingChunk: "[FSD]-product", title: "Diagnostic boundary",
      raw: "<!-- @id:" + c + " -->\n## Diagnostic boundary\n### 对外接口\n" + thirdContract,
    }]);
    noDependencies.edges = noDependencies.edges.filter(({ rel }) => rel !== "depends_on");
    noDependencies.dependencyUses = [];
    noDependencies.interfaceExports.push({ boundary: c, symbol: "DiagnosticApi", definition: c, implementation: c, contractSha256: rawSha256(thirdContract) });
    noDependencies.testCoverage.find(({ test }) => test === "[FSD]-product:TEST")!.subjects.push(c);
    cycleCandidate(captureInheritedDelta(rehashSnapshot(noDependencies), [file]), [oldEdge, edge(b, c), edge(c, a)],
      [use(a, b, "StorageApi"), use(b, c, "DiagnosticApi"), use(c, a, "ModelApi")], [a, b, c]);

    const coverage = cloneFixture(current.graph.testCoverage.find(({ test }) => test === "[FSD]-product:TEST")!);
    coverage.requiredRuns.push({ ...coverage.requiredRuns[0]!, id: "module_product_followup" });
    const replacementUse = use(b, a, "ModelApi");
    const delta = emptyGraphDelta();
    delta.add = [newEdge]; delta.remove = [oldEdge];
    delta.dependencyUses.set = [replacementUse]; delta.dependencyUses.remove = [{ consumer: a, provider: b, symbol: "StorageApi" }];
    delta.testCoverage.set = [coverage];
    const changes = { decisions: [], graph: delta } satisfies Specs.ChangeSet;
    const result = expectOk(proposeSpecChange({ before: current, validation, changes }), "swap a valid inherited dependency and extend its module coverage");
    expect(result.report.passed, JSON.stringify(result.report.issues)).toBe(true);
    expect(result.batch?.changes).toEqual(changes);
    expect(result.writes.changes.map(({ path }) => path)).toEqual([layout.graphPath, layout.historyPath!].sort());
    const graphWrite = result.writes.changes.find(({ path }) => path === layout.graphPath);
    if (graphWrite?.action !== "write") throw new Error("The accepted graph change must emit a row delta");
    expect(graphWrite.before).toEqual({ state: "absent" });
    const encoded = JSON.parse(Buffer.from(graphWrite.bytes).toString("utf8"));
    expect(encoded).toEqual({ ...emptyGraph, edges: { set: [newEdge], remove: [["depends_on", a, b]] },
      dependencyUses: { set: [replacementUse], remove: [[a, b]] }, testCoverage: { set: [coverage], remove: [] } });
    const expectedGraph = { ...current.graph, edges: current.graph.edges.map((item) => item.rel === "depends_on" ? newEdge : item),
      dependencyUses: [replacementUse], testCoverage: current.graph.testCoverage.map((item) => item.test === coverage.test ? coverage : item) };
    expect(expectOk(docModelSchemas.decodeIndexedGraphDelta(encoded, current.graph), "read the effective graph over the original parent"))
      .toEqual(expectedGraph);
    expect(result.after.graph).toEqual(expectedGraph);
    expect(graphWrite.bytes).toEqual(expectOk(docModelSchemas.encodeIndexedGraphDelta(current.graph, expectedGraph), "canonical physical graph delta"));
    expect(result.after.documents).toEqual(current.documents);
    expect(result.after.index).toEqual(current.index);
    expect(result.after.deltaBase).toEqual(current.deltaBase);
    const unchangedRow = expectFailure(docModelSchemas.decodeIndexedGraphDelta({ ...encoded,
      nodes: { set: [current.graph.nodes[0]!], remove: [] } }, current.graph), "reject the redundant inherited node declaration");
    expect(unchangedRow).toMatchObject({ code: "SOURCE_INVALID", details: { effect: "none", issues: [expect.objectContaining({ field: "graph.nodes" })] } });
    expect(current).toEqual(original);
    expect(parent).toEqual(originalParent);
  });

  it("materializes only inherited source range changes and refuses a write target without a physical prestate", () => {
    const previousRoot = indexedPrdRoot("原始 α"), replacement = indexedPrdRoot("扩充真实范围 🧪\r\n第二行 Ω");
    const parent = rebuildFile(makeCompleteSnapshot(), INDEXED_PRD_FILE, [
      { id: INDEXED_PRD_ROOT, layer: "prd", role: "root", containingChunk: null, title: "Product", raw: previousRoot },
      { id: INDEXED_PRD_NEIGHBOR, layer: "prd", role: "responsibility", containingChunk: INDEXED_PRD_ROOT,
        title: "原有需求", raw: INDEXED_NEIGHBOR_BYTES },
    ]);
    const before = captureInheritedDelta(parent, [INDEXED_PRD_FILE]), original = cloneFixture(before);
    const layout = layoutFor(INDEXED_WORK), target = layout.documentsRoot + "/" + INDEXED_PRD_FILE;
    const changes = indexedModify(before, replacement);
    const proposal = expectOk(proposeSpecChange({ before, changes, validation: indexedValidation(before) }), "accept the selected inherited range");
    expect(proposal.report.passed, JSON.stringify(proposal.report.issues)).toBe(true);
    expect(proposal.batch?.changes.decisions).toEqual([expect.objectContaining({ id: INDEXED_PRD_ROOT, action: "modify", content: replacement })]);
    expect(proposal.writes.changes.map(({ path }) => path)).toEqual([target, layout.indexPath, layout.historyPath!].sort());
    const content = replacement + INDEXED_NEIGHBOR_BYTES;
    expect(proposal.writes.changes).toContainEqual({ path: target, before: { state: "absent" }, action: "write", bytes: new Uint8Array(Buffer.from(content)) });
    const indexWrite = proposal.writes.changes.find(({ path }) => path === layout.indexPath);
    if (indexWrite?.action !== "write") throw new Error("Missing actual sparse index envelope");
    const indexDelta = JSON.parse(Buffer.from(indexWrite.bytes).toString("utf8"));
    const rootRange = { id: INDEXED_PRD_ROOT, startByte: 0, endByte: Buffer.byteLength(replacement), sha256: rawSha256(replacement) };
    const neighborRange = { id: INDEXED_PRD_NEIGHBOR, startByte: rootRange.endByte, endByte: Buffer.byteLength(content), sha256: rawSha256(INDEXED_NEIGHBOR_BYTES) };
    const rootRow = { ...before.index.chunks.find(({ id }) => id === INDEXED_PRD_ROOT)!, range: rootRange };
    const neighborRow = { ...before.index.chunks.find(({ id }) => id === INDEXED_PRD_NEIGHBOR)!, range: neighborRange, startLine: replacement.split("\r\n").length };
    const documentRow = { file: INDEXED_PRD_FILE, sha256: rawSha256(content) };
    expect(indexDelta).toEqual({ schema: "ait-spec-index/1", documents: { set: [documentRow], remove: [] },
      chunks: { set: [rootRow, neighborRow], remove: [] } });
    const expectedIndex = { documents: before.index.documents.map((row) => row.file === INDEXED_PRD_FILE ? documentRow : row),
      chunks: before.index.chunks.map((row) => row.id === INDEXED_PRD_ROOT ? rootRow : row.id === INDEXED_PRD_NEIGHBOR ? neighborRow : row) };
    expect(expectOk(docModelSchemas.decodeIndexedIndexDelta(indexDelta, before.index), "reconstruct inherited index with only changed rows"))
      .toEqual(expectedIndex);
    expect(proposal.after.index).toEqual(expectedIndex);
    expect(indexWrite.bytes).toEqual(expectOk(docModelSchemas.encodeIndexedIndexDelta(before.index, expectedIndex), "canonical physical index delta"));
    expect(proposal.after.documents).toEqual([{ ...before.documents[0]!, content, sha256: documentRow.sha256, chunks: [rootRange, neighborRange] }]);
    expect(proposal.after.origins).toEqual([{ file: INDEXED_PRD_FILE, path: target }]);
    expect(expectFailure(docModelSchemas.decodeIndexedIndexDelta({ ...indexDelta,
      documents: { set: [documentRow], remove: ["prd/[PRD]-ghost.md"] } }, before.index), "reject removing an unobserved parent row").code).toBe("SOURCE_INVALID");
    const partial = { ...before, physical: before.physical.filter(({ path }) => path !== target) };
    const undeclared = { ...partial, ...expectOk(docModelSchemas.hashIndexedRevisions(partial), "inherited read does not declare a local write prestate") };
    const missing = expectFailure(docModelSchemas.materializeIndexedSpecStorage({ before: undeclared, after: proposal.after }), "cannot write an undeclared inherited target");
    expect(missing).toMatchObject({ code: "SOURCE_MISSING", details: { effect: "none", issues: [expect.objectContaining({ file: target })] } });
    expect(before).toEqual(original);
  });

  it("renders a missing target_file from the unique graph binding and rejects a conflicting authored declaration", () => {
    const source = makeCompleteSnapshot(), file = "tdd/[TDD]-model.md", id = "[TDD]-model";
    const before = captureInheritedDelta(source, [file]), original = cloneFixture(before);
    const initial = source.chunks.find((chunk) => chunk.id === id)!.content;
    expect(initial).not.toContain("target_file:");
    const content = initial + "以原来的唯一文件为目标，保留相邻的原始规格。\n";
    const change = (body: string) => ({ before, changes: modifyChunkChange(source, id, body), validation: indexedValidation(before) });
    const declaration = ["", "```yaml", 'target_file: "src/model.ts"', "```", "", ""].join("\n");
    const marker = "<!-- @id:" + id + " -->\n";
    const projected = content.replace(marker, marker + declaration);
    const target = layoutFor(INDEXED_WORK).documentsRoot + "/" + file;
    const result = expectOk(proposeSpecChange(change(content)), "render inherited graph binding in the actual selected root");
    expect(result.report.passed, JSON.stringify(result.report.issues)).toBe(true);
    const parsed = result.after.documents.find((document) => document.file === file)!;
    expect(parsed.content).toBe(projected + source.chunks.filter((chunk) => chunk.file === file && chunk.id !== id).map(({ content }) => content).join(""));
    expect(result.writes.changes.find(({ path }) => path === target)).toEqual({ path: target, before: { state: "absent" },
      action: "write", bytes: new Uint8Array(Buffer.from(parsed.content)) });
    expect(result.after.graph.artifacts).toEqual(before.graph.artifacts);
    const conflicting = expectFailure(proposeSpecChange(change(projected.replace("src/model.ts", "src/storage.ts"))), "reject a declaration that disagrees with the graph");
    expect(conflicting).toMatchObject({ code: "MUTATION_CONFLICT", details: { effect: "none", issues: [expect.objectContaining({ file, chunk: id, field: "target_file" })] } });
    expect(before).toEqual(original);
  });

  it("indexed/1 经正常讨论和受理两次写同一继承 ID，按有效批次提升最新原字节", { timeout: 60_000 }, async () => {
    await withIndexedProject(async (project, original) => {
      const layout = layoutFor(INDEXED_WORK);
      const workingPath = `${layout.documentsRoot}/${INDEXED_PRD_FILE}`;
      const baselinePath = `${layoutFor(INDEXED_BASE).documentsRoot}/${INDEXED_PRD_FILE}`;
      const first = indexedPrdRoot("第一次增写 🧪\r\n保留中文和相邻块");
      const second = indexedPrdRoot("第二次调整 Ω\r\n末次内容\r\n仍保留相邻块");
      const baselineText = indexedPrdRoot("基线 α") + INDEXED_NEIGHBOR_BYTES;
      let previousDocument = baselineText;
      for (const [index, content] of [first, second].entries()) {
        const discussion = expectOk(await reviewLayer({ project, layer: "prd", request: INDEXED_REQUEST,
          scope: { kind: "prd", file: INDEXED_PRD_FILE } }), "review actual inherited PRD");
        const before = expectOk(await readMutationSnapshot({ project, version: INDEXED_WORK, scope: INDEXED_SCOPE }), "selected before");
        expect(before.projection).toBe("indexed/1");
        expect(before.documents.map(({ file, content }) => ({ file, content })))
          .toEqual([{ file: INDEXED_PRD_FILE, content: previousDocument }]);
        expect(before.origins).toContainEqual({ file: INDEXED_PRD_FILE, path: index === 0 ? baselinePath : workingPath });
        const physicalBefore = index === 0 ? { state: "absent" } : { state: "loaded", sha256: rawSha256(previousDocument) };
        expect(before.physical).toContainEqual({ path: workingPath, before: physicalBefore });
        const changes = indexedModify(before, content);
        const proposal = expectOk(proposeSpecChange({ before, changes, validation: indexedValidation(before) }), "inspect finite proposal");
        expect(proposal.report.passed, JSON.stringify(proposal.report.issues)).toBe(true);
        expect(proposal.writes.changes.filter(({ path }) => path.endsWith(".md")))
          .toEqual([{ path: workingPath, before: physicalBefore, action: "write", bytes: new Uint8Array(Buffer.from(content + INDEXED_NEIGHBOR_BYTES)) }]);
        expect(proposal.batch?.changes.decisions.map(({ id }) => id)).toEqual([INDEXED_PRD_ROOT]);

        const accepted = await observeIndexedWork(project, () => applyLayerDecision({ project, layer: "prd",
          request: INDEXED_REQUEST, contextToken: discussion.contextToken, changes }));
        expectOk(accepted.value, `accept change ${index + 1}`);
        expect(accepted.reads).toContain(index === 0 ? baselinePath : workingPath);
        expect([...new Set(accepted.reads)]).toEqual([index === 0 ? baselinePath : workingPath]);
        expect([...new Set(accepted.parses)]).toEqual([INDEXED_PRD_FILE]);
        expect(accepted.digests).toContain(content);
        expect(accepted.digests).toContain(content + INDEXED_NEIGHBOR_BYTES);
        expect(accepted.digests).not.toContain(INDEXED_NEIGHBOR_BYTES);
        for (const chunk of original.chunks.filter(({ file }) => file === INDEXED_SIBLING_FILE)) {
          expect(accepted.digests).not.toContain(chunk.content);
        }
        expect(readFileSync(safeDiskPath(project.cwd, workingPath))).toEqual(Buffer.from(content + INDEXED_NEIGHBOR_BYTES));
        expect(readFileSync(safeDiskPath(project.cwd, baselinePath))).toEqual(Buffer.from(baselineText));
        previousDocument = content + INDEXED_NEIGHBOR_BYTES;
      }

      const selected = expectOk(await readMutationSnapshot({ project, version: INDEXED_WORK, scope: INDEXED_SCOPE }), "selected current");
      const fullObservation = await observeIndexedWork(project, () => readMutationSnapshot({ project, version: INDEXED_WORK }));
      const full = expectOk(fullObservation.value, "full current");
      expect(fullObservation.reads).toContain(`${layoutFor(INDEXED_BASE).documentsRoot}/${INDEXED_SIBLING_FILE}`);
      expect(fullObservation.parses).toContain(INDEXED_SIBLING_FILE);
      expect(fullObservation.digests).toContain(INDEXED_NEIGHBOR_BYTES);
      expect(full.semantic.revision).toBe(selected.revision);
      expect(full.revision).toBe(selected.mutationRevision);
      expect(full.storage.fingerprint).toBe(selected.storageFingerprint);
      expect(expectOk(hashHistory(full.history), "full history identity")).toBe(selected.historyFingerprint);
      const { revision: _revision, ...fullInput } = full.semantic;
      expect(expectOk(hashSnapshot(fullInput), "explicit full semantic digest")).toBe(selected.revision);
      expect(expectOk(hashSnapshot(selected), "indexed semantic digest")).toBe(selected.revision);
      expect(selected.history?.batches.flatMap(({ changes }) => changes.decisions.map(({ id, action }) => ({ id, action }))))
        .toEqual([{ id: INDEXED_PRD_ROOT, action: "modify" }, { id: INDEXED_PRD_ROOT, action: "modify" }]);
      expect(full.semantic.chunks.find(({ id }) => id === INDEXED_PRD_NEIGHBOR)).toMatchObject({
        startLine: second.split("\r\n").length, content: INDEXED_NEIGHBOR_BYTES, source: { sha256: rawSha256(INDEXED_NEIGHBOR_BYTES) },
      });
      expect(selected.documents[0]?.chunks).toEqual([
        { id: INDEXED_PRD_ROOT, startByte: 0, endByte: Buffer.byteLength(second), sha256: rawSha256(second) },
        { id: INDEXED_PRD_NEIGHBOR, startByte: Buffer.byteLength(second), endByte: Buffer.byteLength(previousDocument),
          sha256: rawSha256(INDEXED_NEIGHBOR_BYTES) },
      ]);
      const coverage = readTestScope({ snapshot: full.semantic, target: "[FSD]-product-storage:TEST" });
      expect(expectOk(coverage, "preserved real TEST use").targets[0]).toMatchObject({
        id: "[FSD]-product-storage:TEST", testTdds: ["tdd/[TDD]-storage_module_tests.md"],
        unitTargets: ["[TDD]-storage:TEST"],
        requiredRuns: [{ id: "module_storage", testTdd: "tdd/[TDD]-storage_module_tests.md", scenario: "[TDD]-storage_module_tests:TEST" }],
      });

      // Exercise the promotion model against the actual admitted history and original source bindings.
      const baseline = expectOk(await readMutationSnapshot({ project, version: INDEXED_BASE, scope: INDEXED_SCOPE }), "selected baseline");
      const report = expectOk(validateSpec({ snapshot: full.semantic, validation: indexedValidation(selected) }), "explicit full gate");
      expect(report.passed, JSON.stringify(report.issues)).toBe(true);
      const promoted = await observeIndexedWork(project, () => proposeConfirmedPromotion({ baseline, working: selected,
        changes: full.history!.batches, confirmed: {
          semanticRevision: selected.revision, storageFingerprint: selected.storageFingerprint,
          historyFingerprint: selected.historyFingerprint, policyFingerprint: selected.policy.fingerprint,
          reportFingerprint: report.fingerprint, evidenceFingerprint: ZERO_SHA256,
        } }));
      const proposal = expectOk(promoted.value, "promote the effective repeated edits");
      expect(proposal.writes.changes.filter(({ path }) => path.endsWith(".md")).map(({ path }) => path)).toEqual([baselinePath]);
      expect(promoted.reads).toEqual([]);
      expect(promoted.parses.filter((file) => file !== INDEXED_PRD_FILE)).toEqual([]);
      expect(promoted.digests).not.toContain(INDEXED_NEIGHBOR_BYTES);
      expectOk(await commitWriteSet({ writeSet: proposal.writes }), "persist baseline proposal");
      const promotedFull = expectOk(await readSpecSnapshot({ project, version: INDEXED_BASE }), "promoted baseline");
      expect(promotedFull).toMatchObject({ projection: "indexed/1", revision: proposal.after.revision });
      expect(promotedFull.documents.find(({ file }) => file === INDEXED_PRD_FILE)?.content).toBe(previousDocument);
      expect(promotedFull.documents.find(({ file }) => file === INDEXED_SIBLING_FILE))
        .toEqual(original.documents.find(({ file }) => file === INDEXED_SIBLING_FILE));
    });
  });

  it("indexed/1 拒绝吞掉相邻 ID、图属主损坏及真实无关原文损坏", { timeout: 60_000 }, async () => {
    await withIndexedProject(async (project) => {
      const before = expectOk(await readMutationSnapshot({ project, version: INDEXED_WORK, scope: INDEXED_SCOPE }), "selected original");
      const badContent = indexedPrdRoot("未闭合围栏 🧪", false);
      const swallowed = expectFailure(proposeSpecChange({ before, changes: indexedModify(before, badContent),
        validation: indexedValidation(before) }), "unclosed fence suppresses the next real boundary");
      expect(["SOURCE_INVALID", "SPEC_INVALID"]).toContain(swallowed.code);
      expect(swallowed.details?.issues).toEqual(expect.arrayContaining([expect.objectContaining({
        file: INDEXED_PRD_FILE, chunk: INDEXED_PRD_NEIGHBOR,
      })]));
      const neighborChanged = expectFailure(parseSpecDocument({
        file: INDEXED_PRD_FILE, version: INDEXED_WORK, content: indexedPrdRoot("合法变更") + INDEXED_NEIGHBOR_BYTES.replace("Ω", "β"),
        selection: { before: before.documents[0]!, changedIds: [INDEXED_PRD_ROOT], expectedIds: [INDEXED_PRD_ROOT, INDEXED_PRD_NEIGHBOR] },
      }), "unselected bytes cannot change");
      expect(neighborChanged).toMatchObject({ code: "SOURCE_INVALID", details: { issues: [expect.objectContaining({
        file: INDEXED_PRD_FILE, chunk: INDEXED_PRD_NEIGHBOR,
      })] } });

      const empty = expectOk(await readMutationSnapshot({ project, version: INDEXED_WORK, scope: { ids: [], files: [] } }), "graph-only original");
      expect(empty.documents).toEqual([]);
      const graph = emptyGraphDelta();
      graph.remove.push({ src: INDEXED_PRD_ROOT, dst: "[FSD]-product", rel: "derives" });
      const parentless = expectFailure(proposeSpecChange({ before: empty, changes: { decisions: [], graph },
        validation: indexedValidation(empty) }), "remove the last structural source");
      expect(parentless).toMatchObject({ code: "SPEC_INVALID", details: { issues: expect.arrayContaining([
        expect.objectContaining({ file: expect.stringMatching(/^fsd\//), chunk: expect.stringMatching(/^\[FSD\]-product/) }),
      ]) } });

      const modelTest = "[FSD]-product-model:TEST";
      const storageTestTdd = "tdd/[TDD]-storage_module_tests.md";
      const modelTdd = "tdd/[TDD]-model.md";
      const worker = "[FSD]-product-model:worker";
      const provider = expectOk(await readMutationSnapshot({ project, version: INDEXED_WORK,
        scope: { ids: [worker], files: [modelTdd, storageTestTdd] } }), "only changed graph content bindings");
      const missingInterface = emptyGraphDelta();
      missingInterface.add.push({ src: "[FSD]-product-storage:repository", dst: worker, rel: "depends_on" });
      const duplicateTarget = emptyGraphDelta();
      duplicateTarget.artifactBindings.set.push({ owner: "[TDD]-model", tdd: modelTdd, target: "src/storage.ts" });
      const wrongTestOwner = emptyGraphDelta();
      const coverage = provider.graph.testCoverage.find(({ test }) => test === modelTest)!;
      wrongTestOwner.testCoverage.set.push({ ...coverage, testTdds: [storageTestTdd] });
      for (const [graph, issue] of [
        [missingInterface, { code: "INTERFACE_MISSING", file: "fsd/[FSD]-product-model.md", chunk: worker }],
        [duplicateTarget, { code: "TARGET_NOT_UNIQUE", file: "src/storage.ts" }],
        [wrongTestOwner, { code: "TEST_COVERAGE_INVALID", file: "fsd/[FSD]-product-model.md", chunk: modelTest }],
      ] as const) {
        const proposal = expectOk(proposeSpecChange({ before: provider, changes: { decisions: [], graph },
          validation: indexedValidation(provider) }), issue.code);
        expect(proposal.report.passed).toBe(false);
        expect(proposal.report.issues).toEqual(expect.arrayContaining([expect.objectContaining(issue)]));
        expect(proposal.writes.changes).toEqual([]);
        expect(proposal.batch).toBeNull();
      }
      const after = expectOk(await readMutationSnapshot({ project, version: INDEXED_WORK, scope: INDEXED_SCOPE }), "all rejected writes leave original identity");
      expect(after.mutationRevision).toBe(before.mutationRevision);
      expect(after.history).toEqual(before.history);
      expect(existsSync(safeDiskPath(project.cwd, `${layoutFor(INDEXED_WORK).documentsRoot}/${INDEXED_PRD_FILE}`))).toBe(false);

      // Explicit fault injection in the other module. Scoped reads still succeed, while an audit finds the real file.
      const broken = `${layoutFor(INDEXED_BASE).documentsRoot}/${INDEXED_SIBLING_FILE}`;
      writeFileSync(safeDiskPath(project.cwd, broken), "changed bytes outside the accepted scope\r\n损坏");
      const scoped = await observeIndexedWork(project, () => readMutationSnapshot({ project, version: INDEXED_WORK, scope: INDEXED_SCOPE,
        expectedMutationRevision: before.mutationRevision }));
      expectOk(scoped.value, "unrelated corruption does not expand the limited read");
      expect(scoped.reads).not.toContain(broken);
      const full = await observeIndexedWork(project, () => readSpecSnapshot({ project, version: INDEXED_WORK }));
      expect(full.reads).toContain(broken);
      expect(expectFailure(full.value, "explicit full audit finds corrupted inherited source")).toMatchObject({
        code: "SOURCE_INVALID", details: { issues: expect.arrayContaining([expect.objectContaining({
          file: INDEXED_SIBLING_FILE, chunk: "[FSD]-product-storage",
        })]) },
      });
    });
  });


  it.each(["root-run-first", "leaf-runs-first"] as const)("真实隔离与完整 retain 的 %s 顺序恢复全部模块绑定及 required runs", (order) => {
    const fixture = isolateWholeCoverageModule(), originalBefore = cloneFixture(fixture.before); let current = retainWholeCoverageFsds(fixture);
    const ids = order === "root-run-first"
      ? [WHOLE_COVERAGE_ROOTS.rootTests, WHOLE_COVERAGE_ROOTS.modelTests, WHOLE_COVERAGE_ROOTS.model, WHOLE_COVERAGE_ROOTS.storageTests, WHOLE_COVERAGE_ROOTS.storage]
      : [WHOLE_COVERAGE_ROOTS.storageTests, WHOLE_COVERAGE_ROOTS.storage, WHOLE_COVERAGE_ROOTS.modelTests, WHOLE_COVERAGE_ROOTS.model, WHOLE_COVERAGE_ROOTS.rootTests];
    const originalOrigins = new Map(fixture.isolated.after.semantic.continuation!.origins.map((origin) => [origin.root, origin]));
    for (const id of ids) {
      const origin = originalOrigins.get(id)!, before = cloneFixture(current), proposal = retainWholeCoverageFile(current, id);
      expect(proposal.after.semantic.continuation!.origins.some((item) => item.id === origin.id)).toBe(false);
      expect(proposal.after.semantic.retiring.find((slice) => slice.id === fixture.slice.id)).toEqual(fixture.slice);
      expect(current).toEqual(before); current = proposal.after;
      const modelReady = current.semantic.chunks.some((chunk) => chunk.id === WHOLE_COVERAGE_ROOTS.model)
        && current.semantic.chunks.some((chunk) => chunk.id === WHOLE_COVERAGE_ROOTS.modelTests);
      const model = current.semantic.testCoverage.find((coverage) => coverage.test === "[FSD]-product-model:TEST");
      if (modelReady) expect(model).toEqual(fixture.before.semantic.testCoverage.find((coverage) => coverage.test === "[FSD]-product-model:TEST"));
      else expect(model).toBeUndefined();
    }
    expect(current.semantic.continuation!.origins).toEqual([]); expect(current.semantic.continuation!.resolutions).toEqual([]);
    expect(coverageRecords(current.semantic)).toEqual(coverageRecords(fixture.before.semantic));
    expect(current.semantic.artifacts).toEqual(expect.arrayContaining(fixture.before.semantic.artifacts));
    for (const coverage of fixture.before.semantic.testCoverage) {
      const scope = expectOk(readTestScope({ snapshot: current.semantic, target: coverage.test }), `actual restored TEST ${coverage.test}`);
      expect(scope.pending).toEqual([]); expect(scope.targets).toHaveLength(1); expect(scope.targets[0]!.requiredRuns).toEqual(coverage.requiredRuns);
    }
    expect(expectOk(validateSpec({ snapshot: current.semantic, validation: validationFor(current.semantic, "final", false) }), "whole-module final coverage").passed).toBe(true);
    expect(current.history!.batches[0]).toEqual(fixture.isolated.history.batches[0]); expect(fixture.before).toEqual(originalBefore);
    expect(current.semantic.retiring.find((slice) => slice.id === fixture.slice.id)).toEqual(fixture.slice);
    expect(current.storage.entries.some((entry) => entry.key.role === "retiring" && entry.state === "loaded")).toBe(true);
  });
});

const MODEL_TDD = "tdd/[TDD]-model.md";
const MODEL_ROOT = "[TDD]-model";
const MODEL_TEST = "[TDD]-model:TEST";
const MODEL_MODULE_TEST = "[FSD]-product-model:TEST";
const MODEL_SOURCE = "src/model.ts";
const MODEL_UNIT_FILE = "tests/model-unit.test.ts";
const OLD_MODEL_TEST_TDD = "tdd/[TDD]-model_module_tests.md";

function targetDeclarationFixture(target: string): string {
  return ["", "```yaml", `target_file: "${target}"`, "```", "", ""].join("\n");
}

function makeDirectGraphSnapshot(legacy = makeCompleteSnapshot()): Specs.Snapshot {
  const oldTestFiles = new Set([
    "tdd/[TDD]-product_module_tests.md", OLD_MODEL_TEST_TDD, "tdd/[TDD]-storage_module_tests.md",
  ]);
  const artifacts: Specs.ArtifactBinding[] = [
    { owner: MODEL_ROOT, target: MODEL_SOURCE },
    { owner: MODEL_TEST, target: MODEL_UNIT_FILE },
    { owner: "[TDD]-storage", target: "src/storage.ts" },
    { owner: "[TDD]-storage:TEST", target: "tests/storage-unit.test.ts" },
    { owner: "[FSD]-product:TEST", target: "tests/product.test.ts" },
    { owner: MODEL_MODULE_TEST, target: "tests/model.test.ts" },
    { owner: "[FSD]-product-storage:TEST", target: "tests/storage.test.ts" },
  ];
  const targets = new Map(artifacts.map(({ owner, target }) => [owner, target]));
  const files = legacy.documents.filter(({ file }) => !oldTestFiles.has(file)).map(({ file, version }) =>
    makeDocumentFixture(file, version, fileInputs(legacy, file).map((part) => {
      const target = targets.get(part.id);
      return target === undefined ? part : {
        ...part, raw: part.raw.replace(`<!-- @id:${part.id} -->\n`, (marker) => marker + targetDeclarationFixture(target)),
      };
    })));
  const chunks = files.flatMap((file) => file.chunks);
  const testIds = new Set(chunks.filter(({ role }) => role === "test").map(({ id }) => id));
  return rehashSnapshot({
    ...legacy, graphSchema: "ait-specgraph/2", chunks, artifacts,
    documents: files.map(({ document }) => document),
    edges: legacy.edges.filter(({ src }) => !testIds.has(src)),
    testCoverage: legacy.testCoverage.filter(({ test }) => testIds.has(test)).map((coverage) => ({
      ...coverage, testTdds: [],
      requiredRuns: coverage.requiredRuns.map(({ id }) => ({ id, scenario: coverage.kind === "module" ? coverage.test : null })),
    })),
  });
}

describe("unit_schemas | /1 and /2 graph codec readback", () => {
  it.each(["ait-specgraph/1", "ait-specgraph/2"] as const)("round-trips %s graph rows and original file bytes", async (schema) => {
    const cwd = mkdtempSync(join(tmpdir(), "ait-doc-model-graph-codec-"));
    try {
      const project = { cwd, docsRoot: join(cwd, "project-docs", "docs"), metaRoot: join(cwd, "project-docs", ".meta") };
      const version = { kind: "baseline" } as const;
      const legacy = makeCompleteSnapshot(project, version);
      const oldRoot = "<!-- @id:[TDD]-model_module_tests -->\r\n## Model module tests\r\n历史验收 Ω。  \r\n";
      const oldTest = "<!-- @id:[TDD]-model_module_tests:TEST -->\r\n## Model module tests TEST\r\n验证：保留原设计。  ";
      const snapshot = schema === "ait-specgraph/1"
        ? rebuildFile(legacy, OLD_MODEL_TEST_TDD, fileInputs(legacy, OLD_MODEL_TEST_TDD).map((part) => ({
          ...part, raw: part.role === "root" ? oldRoot : oldTest,
        })))
        : makeDirectGraphSnapshot(legacy);
      expect(SpecsSnapshotSchema.parse(snapshot)).toEqual(snapshot);
      const { graph } = expectOk(docModelSchemas.projectIndexedDeltaBase(snapshot), "project real graph rows");
      const { graphSchema, ...rows } = graph;
      expect(graphSchema).toBe(schema === "ait-specgraph/1" ? undefined : schema);
      const encoded = expectOk(docModelSchemas.encodeIndexedGraph(graph), "encode full graph");
      expect(JSON.parse(Buffer.from(encoded).toString("utf8"))).toEqual({ schema, ...rows });
      const empty: docModelSchemas.Graph = {
        nodes: [], edges: [], artifacts: [], testCoverage: [], interfaceExports: [], dependencyUses: [],
      };
      const delta = expectOk(docModelSchemas.encodeIndexedGraphDelta(empty, graph), "encode graph delta");
      const payload: unknown = JSON.parse(Buffer.from(delta).toString("utf8"));
      expect(payload).toMatchObject({ schema, edges: { set: rows.edges, remove: [] } });
      expect(expectOk(docModelSchemas.decodeIndexedGraphDelta(payload, empty), "decode graph delta")).toEqual(graph);
      const emptyBytes = expectOk(docModelSchemas.encodeIndexedGraph({
        ...empty, ...(graphSchema === undefined ? {} : { graphSchema }),
      }), "encode empty graph in the selected format");
      expect(JSON.parse(Buffer.from(emptyBytes).toString("utf8"))).toEqual({ schema, ...empty });
      const reordered = { ...graph, artifacts: [...graph.artifacts].reverse(), testCoverage: [...graph.testCoverage].reverse() };
      expect(expectOk(docModelSchemas.encodeIndexedGraph(reordered), "canonical graph ordering")).toEqual(encoded);

      const mutation = makeMaterializedMutation(snapshot);
      expect(mutation.storage.entries.find(({ key }) => key.role === "graph")).toMatchObject({ state: "loaded", bytes: encoded });
      seedStorage(cwd, mutation.storage);
      const readback = expectOk(await readSpecSnapshot({ project, version }), "actual full storage readback");
      expect(readback.revision).toBe(snapshot.revision);
      expect(expectOk(docModelSchemas.projectIndexedDeltaBase(readback), "read-back graph rows").graph).toEqual(graph);
      if (schema === "ait-specgraph/1") {
        const body = expectOk(readChunk({ snapshot: readback, chunk: "[TDD]-model_module_tests:TEST", projection: "full" }), "historical TEST bytes");
        expect(body.content).toBe(oldTest);
        expect(body.source.sha256).toBe(rawSha256(oldTest));
        expect(readFileSync(join(project.docsRoot, OLD_MODEL_TEST_TDD))).toEqual(Buffer.from(oldRoot + oldTest));
        expect(expectOk(queryRelations({ snapshot: readback, target: MODEL_MODULE_TEST }), "historical TEST details").edges).toEqual([
          { src: MODEL_MODULE_TEST, dst: "[TDD]-model_module_tests", rel: "details" },
        ]);
        expect(expectOk(resolveArtifact({ snapshot: readback, tdd: OLD_MODEL_TEST_TDD }), "historical artifact"))
          .toMatchObject({ tdd: OLD_MODEL_TEST_TDD, owner: "[TDD]-model_module_tests", target: "tests/model.test.ts" });
        expect(expectOk(readTestScope({ snapshot: readback, target: MODEL_MODULE_TEST }), "historical TEST run").targets[0])
          .toMatchObject({ testTdds: [OLD_MODEL_TEST_TDD], requiredRuns: [{
            id: "module_model", testTdd: OLD_MODEL_TEST_TDD, scenario: "[TDD]-model_module_tests:TEST",
          }] });
      }
      expectStorageOnDisk(cwd, mutation.storage);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("rejects cross-format ownership and run fields and duplicate normalized paths", () => {
    const legacy = makeCompleteSnapshot();
    const direct = makeDirectGraphSnapshot(legacy);
    const coverage = direct.testCoverage.find(({ test }) => test === MODEL_TEST)!;
    const invalid = [
      { input: { ...direct, artifacts: [{ ...direct.artifacts[0]!, tdd: MODEL_TDD }] }, field: "artifacts.0.tdd" },
      { input: { ...legacy, artifacts: [{ owner: MODEL_ROOT, target: MODEL_SOURCE }] }, field: "artifacts.0.tdd" },
      { input: { ...direct, testCoverage: [{ ...coverage, testTdds: [OLD_MODEL_TEST_TDD] }] }, field: "testCoverage.0.testTdds" },
      { input: { ...direct, testCoverage: [{ ...coverage, requiredRuns: [{ id: "unit_model", scenario: null, testTdd: OLD_MODEL_TEST_TDD }] }] },
        field: "testCoverage.0.requiredRuns.0.testTdd" },
      { input: { ...direct, artifacts: [{ owner: "[TDD]-model:legacy_helper", target: MODEL_SOURCE }] }, field: "artifacts.0.owner" },
      { input: { ...direct, artifacts: [{ owner: MODEL_ROOT, target: MODEL_SOURCE },
        { owner: MODEL_TEST, target: "src/./model.ts" }] }, field: "artifacts.1.target" },
    ];
    for (const { input, field } of invalid) {
      const parsed = SpecsSnapshotSchema.safeParse(input);
      if (parsed.success) throw new Error(`Invalid graph field accepted: ${field}`);
      expect(issuePaths(parsed.error)).toContain(field);
    }
    const { graph } = expectOk(docModelSchemas.projectIndexedDeltaBase(direct), "direct graph rows");
    const artifacts = [{ owner: MODEL_ROOT, target: MODEL_SOURCE }, { owner: MODEL_TEST, target: MODEL_SOURCE }];
    expect(expectFailure(docModelSchemas.encodeIndexedGraph({ ...graph, artifacts }), "duplicate target in graph codec"))
      .toMatchObject({ code: "USAGE_ERROR", details: { effect: "none", issues: [expect.objectContaining({ field: "artifacts.1" })] } });
  });
});

describe("unit_schemas | direct graph migration targets", () => {
  it("retains the opening pending source observation and binds each accepted disposition to its owner state", () => {
    const snapshot = makeDirectGraphSnapshot();
    const source = makeCompleteSnapshot(snapshot.project, { kind: "baseline" });
    const actions = [
      { path: MODEL_SOURCE, action: "reuse", target: MODEL_ROOT },
      { path: "tests/model.test.ts", action: "regenerate", target: MODEL_MODULE_TEST },
      { path: "tests/product-module.test.ts", action: "retire", target: null },
    ] as const;
    const artifacts = actions.map(({ path }) => {
      const original = source.artifacts.find(({ target }) => target === path);
      if (original === undefined) throw new Error(`Missing original /1 owner for ${path}`);
      return { path, owner: original.owner, sha256: rawSha256(`original ${path}\r\n`) };
    });
    const dispositions: NonNullable<Specs.ChangeSet["migration"]> = {
      protocol: "spec-migration/1", chunks: [], artifacts: [], auxiliary_files: [],
    };
    const openingStates = artifacts.map(({ path, sha256 }) => ({
      sourcePath: path, targetOwnerChunk: null, action: "regenerate" as const,
      status: "pending" as const, beforeSha256: sha256, currentSha256: sha256, evidenceId: null,
    }));
    const migration: NonNullable<Specs.Snapshot["migration"]> = {
      protocol: "spec-migration/1", sourceProfile: "spec-evolution/1",
      sourceGraphSchema: "ait-specgraph/1", targetGraphSchema: "ait-specgraph/2", baselineFingerprint: source.revision,
      sourceChunks: source.chunks, sourceDocuments: source.documents, sourceEdges: source.edges,
      sourceTestCoverage: source.testCoverage, sourceInterfaceExports: source.interfaceExports,
      sourceDependencyUses: source.dependencyUses, artifacts, auxiliaryFiles: [], dispositions,
      observation: { revision: FINGERPRINT, hostCommit: "1".repeat(40), docsCommit: "2".repeat(40),
        specRevision: source.revision, configRevision: POLICY_SHA256 },
      expectedArtifacts: artifacts.map(({ path, sha256 }) => ({ path, sha256 })), authorizedEffects: [],
      artifactStates: openingStates,
    };
    const opening = rehashSnapshot({ ...snapshot, migration });
    expect(SpecsSnapshotSchema.parse(JSON.parse(JSON.stringify(opening)))).toEqual(opening);
    const first = migration.artifactStates[0]!;
    for (const patch of [
      { targetOwnerChunk: MODEL_ROOT }, { action: "retire" }, { status: "verified" },
      { currentSha256: null }, { evidenceId: "unexpected-evidence" },
      { beforeSha256: ZERO_SHA256, currentSha256: ZERO_SHA256 },
    ]) {
      const result = SpecsSnapshotSchema.safeParse({ ...opening, migration: {
        ...migration, artifactStates: [{ ...first, ...patch }, ...migration.artifactStates.slice(1)],
      } });
      if (result.success) throw new Error(`Invalid opening observation accepted: ${JSON.stringify(patch)}`);
      expect(issuePaths(result.error)).toContain("migration.artifactStates.0");
    }

    const decided = rehashSnapshot({ ...snapshot, migration: {
      ...migration,
      dispositions: { ...dispositions, artifacts: actions.map(({ path, action, target }, index) => ({
        source_path: path, before_sha256: artifacts[index]!.sha256, action, target_owner_chunk: target,
        reason: `Approve ${action} of the original file`,
      })) },
      artifactStates: actions.map(({ action, target }, index) => ({
        ...openingStates[index]!, action, targetOwnerChunk: target,
      })),
    } });
    const parsed = SpecsSnapshotSchema.parse(JSON.parse(JSON.stringify(decided)));
    expect(parsed).toEqual(decided);
    expect(parsed.migration?.artifactStates.map(({ targetOwnerChunk }) => targetOwnerChunk)).toEqual([
      MODEL_ROOT, MODEL_MODULE_TEST, null,
    ]);
    const accepted = decided.migration!;
    for (const [index, wrong] of [[0, null], [0, ""], [1, null], [1, ""], [2, MODEL_ROOT]] as const) {
      const wrongDisposition = cloneFixture(accepted.dispositions.artifacts[index]!);
      Object.assign(wrongDisposition, { target_owner_chunk: wrong });
      const changes = docModelSchemas.SpecsChangeSetSchema.safeParse({ decisions: [], graph: emptyGraphDelta(),
        migration: { ...dispositions, artifacts: [wrongDisposition] } });
      if (changes.success) throw new Error(`Invalid ${wrongDisposition.action} disposition target accepted`);
      expect(unknownFieldPaths(changes.error)).toContain("migration.artifacts.0.target_owner_chunk");
      const wrongState = cloneFixture(accepted.artifactStates);
      Object.assign(wrongState[index]!, { targetOwnerChunk: wrong });
      const state = SpecsSnapshotSchema.safeParse({ ...decided, migration: { ...accepted, artifactStates: wrongState } });
      if (state.success) throw new Error(`Mismatched ${wrongDisposition.action} state target accepted`);
      expect(issuePaths(state.error)).toContain(`migration.artifactStates.${index}.targetOwnerChunk`);
    }
    const ownerMix = { ...accepted.artifactStates[0]!, targetTddRoot: MODEL_ROOT };
    expect(SpecsSnapshotSchema.safeParse({ ...decided, migration: {
      ...accepted, artifactStates: [ownerMix, ...accepted.artifactStates.slice(1)],
    } }).success).toBe(false);
    expect(opening.migration?.dispositions.artifacts).toEqual([]);
    expect(opening.migration?.artifactStates.every(({ targetOwnerChunk }) => targetOwnerChunk === null)).toBe(true);
  });
});

describe("module_specgraph_model_doc_model_tests | direct TEST owners", () => {
  it("resolves the real TDD root and two independent TEST owners without a test TDD", () => {
    const snapshot = makeDirectGraphSnapshot();
    const original = cloneFixture(snapshot);
    const report = expectOk(validateSpec({ snapshot, validation: validationFor(snapshot) }), "complete direct graph");
    expect(report).toMatchObject({ passed: true, issues: [] });
    const fsd = "fsd/[FSD]-product-model.md";
    const common = { fsd, revision: snapshot.revision };
    expect(expectOk(resolveArtifact({ snapshot, tdd: MODEL_TDD }), "ordinary TDD lookup")).toEqual({
      ...common, tdd: MODEL_TDD, owner: MODEL_ROOT, target: MODEL_SOURCE,
    });
    expect(expectOk(resolveArtifact({ snapshot, owner: MODEL_ROOT }), "explicit ordinary owner")).toEqual({
      ...common, tdd: MODEL_TDD, owner: MODEL_ROOT, target: MODEL_SOURCE, ownerFile: MODEL_TDD, ownerKind: "tdd-root",
    });
    expect(expectOk(resolveArtifact({ snapshot, owner: MODEL_TEST }), "unit TEST owner")).toEqual({
      ...common, owner: MODEL_TEST, target: MODEL_UNIT_FILE, ownerFile: MODEL_TDD, ownerKind: "tdd-test",
    });
    expect(expectOk(resolveArtifact({ snapshot, owner: MODEL_MODULE_TEST }), "module TEST owner")).toEqual({
      ...common, owner: MODEL_MODULE_TEST, target: "tests/model.test.ts", ownerFile: fsd, ownerKind: "fsd-test",
    });
    expect(expectOk(queryRelations({ snapshot, target: MODEL_ROOT }), "ordinary root details")).toEqual({
      found: true, edges: [{ src: "[FSD]-product-model:worker", dst: MODEL_ROOT, rel: "details" }],
    });
    for (const target of [MODEL_TEST, MODEL_MODULE_TEST]) {
      expect(expectOk(queryRelations({ snapshot, target }), "TEST has no business edges")).toEqual({ found: true, edges: [] });
    }
    expect(snapshot.documents.filter(({ file }) => file.startsWith("tdd/")).map(({ file }) => file)).toEqual([
      MODEL_TDD, "tdd/[TDD]-storage.md",
    ]);
    expect(expectOk(readTestScope({ snapshot, target: "[TDD]-model:legacy_helper" }), "unit scope through file membership")).toEqual({
      revision: snapshot.revision, pending: [], targets: [{
        id: MODEL_TEST, targetFile: MODEL_UNIT_FILE, ownerFile: MODEL_TDD, kind: "unit", subjectChunks: [MODEL_ROOT],
        testTdds: [], childTests: [], unitTargets: [], requiredRuns: [{ id: "unit_model", scenario: null }],
      }],
    });
    expect(expectOk(readTestScope({ snapshot, target: MODEL_MODULE_TEST }), "independent module run")).toEqual({
      revision: snapshot.revision, pending: [], targets: [{
        id: MODEL_MODULE_TEST, targetFile: "tests/model.test.ts", ownerFile: fsd, kind: "module",
        subjectChunks: ["[FSD]-product-model:worker"], testTdds: [], childTests: [], unitTargets: [MODEL_TEST],
        requiredRuns: [{ id: "module_model", scenario: MODEL_MODULE_TEST }],
      }],
    });
    expect(snapshot).toEqual(original);
  });

  it("projects two independent targets into one TDD and rejects a conflicting declared test target", () => {
    const snapshot = makeDirectGraphSnapshot();
    const before = captureInheritedDelta(snapshot, [MODEL_TDD]);
    const original = cloneFixture(before);
    const ordinaryMarker = "<!-- @id:[TDD]-model -->\n";
    const testMarker = "<!-- @id:[TDD]-model:TEST -->\n";
    const ordinaryBody = "## Model file\n更新普通文件设计。\n";
    const testBody = "## Model file TEST\n验证更新后的模型行为。\n";
    const ordinary = modifyChunkChange(snapshot, MODEL_ROOT, ordinaryMarker + ordinaryBody);
    const test = modifyChunkChange(snapshot, MODEL_TEST, testMarker + testBody);
    const changes = { decisions: [...ordinary.decisions, ...test.decisions], graph: emptyGraphDelta() };
    const validation = indexedValidation(before);
    const proposal = expectOk(proposeSpecChange({ before, changes, validation }), "project both owners");
    expect(proposal.report).toMatchObject({ passed: true, issues: [] });
    const helper = at(fileInputs(snapshot, MODEL_TDD), 1, "original adjacent chunk");
    const projected = ordinaryMarker + targetDeclarationFixture(MODEL_SOURCE) + ordinaryBody + helper.raw
      + testMarker + targetDeclarationFixture(MODEL_UNIT_FILE) + testBody;
    const layout = layoutFor(INDEXED_WORK);
    const target = `${layout.documentsRoot}/${MODEL_TDD}`;
    expect(proposal.after.documents[0]?.content).toBe(projected);
    expect(proposal.after.graph).toEqual(before.graph);
    expect(proposal.writes.changes.map(({ path }) => path)).toEqual([target, layout.indexPath, layout.historyPath!].sort());
    expect(proposal.writes.changes).toContainEqual({ path: target, action: "write", before: { state: "absent" },
      bytes: new Uint8Array(Buffer.from(projected)) });
    const wrong = modifyChunkChange(snapshot, MODEL_TEST, testMarker + targetDeclarationFixture(MODEL_SOURCE) + testBody);
    expect(expectFailure(proposeSpecChange({ before, changes: wrong, validation }), "test chunk cannot write the ordinary target"))
      .toMatchObject({ code: "MUTATION_CONFLICT", details: { effect: "none", issues: [expect.objectContaining({
        file: MODEL_TDD, chunk: MODEL_TEST, field: "target_file",
      })] } });
    expect(before).toEqual(original);
  });

  it.each([
    { src: "[FSD]-product-model:worker", dst: "[TDD]-missing", rel: "details" },
    { src: "[PRD]-product", dst: "[FSD]-product-model", rel: "derives" },
    { src: "[FSD]-product-model:worker", dst: "[TDD]-model:legacy_helper", rel: "details" },
    { src: MODEL_MODULE_TEST, dst: MODEL_ROOT, rel: "details" },
    { src: "[FSD]-product-model:worker", dst: MODEL_TEST, rel: "details" },
  ] satisfies Specs.Edge[])("rejects $src -> $dst ($rel) before applying a direct graph change", (edge) => {
    const before = captureInheritedDelta(makeDirectGraphSnapshot(), []);
    const original = cloneFixture(before);
    const graph = emptyGraphDelta();
    graph.add.push(edge);
    expect(expectFailure(proposeSpecChange({ before, changes: { decisions: [], graph }, validation: indexedValidation(before) }), "invalid business edge"))
      .toMatchObject({ code: "SPEC_INVALID", details: { effect: "none", issues: [expect.objectContaining({
        chunk: edge.dst, field: "changes.graph",
      })] } });
    expect(before).toEqual(original);
  });
});

type CapturedMutationInput = Parameters<typeof finalizeCapturedMutation>[0];

describe("unit_chunk_parser | invocation-local ChunkReader", () => {
  const file = "fsd/[FSD]-reader.md";
  const api = "[FSD]-reader:api";
  const version: Protocol.VersionRef = { kind: "version", id: "v0.25" };
  function readerFixture(apiBody = "export function readValue(input: string): string;") {
    const definitions = [
      { id: "[FSD]-reader", role: "root" as const, containingChunk: null,
        raw: "<!-- @id:[FSD]-reader -->\r\n## Reader root\r\nOriginal root Ω.\r\n" },
      { id: api, role: "responsibility" as const, containingChunk: "[FSD]-reader",
        raw: `<!-- @id:${api} -->\r\n## API\r\n### 对外接口 ###\r\n${apiBody}\r\n#### Detail\r\nApi Ω\r\n### Implementation\r\nPrivate body.\r\n` },
      { id: "[FSD]-reader:empty", role: "responsibility" as const, containingChunk: "[FSD]-reader",
        raw: "<!-- @id:[FSD]-reader:empty -->\r\n## Empty\r\n### 对外接口\r\n \t\r\n" },
      { id: "[FSD]-reader:missing", role: "responsibility" as const, containingChunk: "[FSD]-reader",
        raw: "<!-- @id:[FSD]-reader:missing -->\r\n## Missing\r\nNo public section.  " },
    ];
    const content = "Complete document header Ω\r\n" + definitions.map((entry) => entry.raw).join("");
    const parsed = expectOk(parseSpecDocument({ file, version, content }), "actual reader fixture document");
    const snapshot = rehashSnapshot({
      profile: "spec-evolution/1",
      project: { cwd: "D:/reader-fixture", docsRoot: "D:/reader-fixture/project-docs/docs", metaRoot: "D:/reader-fixture/project-docs/.meta" },
      version: cloneFixture(version), revision: ZERO_SHA256,
      documents: [parsed.document],
      chunks: parsed.chunks.map((chunk): Specs.Chunk => {
        const declared = definitions.find((entry) => entry.id === chunk.id);
        if (declared === undefined) throw new Error(`Undeclared reader fixture chunk ${chunk.id}`);
        return { ...chunk, file, layer: "fsd", role: declared.role, containingChunk: declared.containingChunk };
      }),
      edges: [], artifacts: [], testCoverage: [], interfaceExports: [], dependencyUses: [], retiring: [],
    });
    return { snapshot, definitions, content };
  }

  it("reads every chunk repeatedly with exact raw bytes, independent interface states and original readChunk parity", () => {
    const fixture = readerFixture(), original = cloneFixture(fixture.snapshot);
    const reader = expectOk(createChunkReader({ snapshot: fixture.snapshot }), "create one document reader");
    for (let pass = 0; pass < 2; pass += 1) for (const declared of fixture.definitions) {
      const full = reader.read(declared.id, "full");
      expect(full).toEqual(readChunk({ snapshot: fixture.snapshot, chunk: declared.id, projection: "full" }));
      expect(expectOk(full, `complete ${declared.id}`)).toEqual({
        source: { file, chunk: declared.id, version, sha256: rawSha256(declared.raw) },
        content: declared.raw,
      });
      const projected = reader.read(declared.id, "public-interface");
      expect(projected).toEqual(readChunk({ snapshot: fixture.snapshot, chunk: declared.id, projection: "public-interface" }));
      const result = expectOk(projected, `interface ${declared.id}`);
      expect(result.source).toEqual(expectOk(full, "full source").source);
      if (declared.id === api) {
        expect(result).toMatchObject({ state: "present",
          content: "export function readValue(input: string): string;\r\n#### Detail\r\nApi Ω\r\n" });
      } else if (declared.id.endsWith(":empty")) {
        expect(result).toMatchObject({ state: "empty", content: "" });
      } else {
        expect(result.state).toBe("missing"); expect(result).not.toHaveProperty("content");
      }
    }
    expect(fixture.snapshot.documents[0]?.content).toBe(fixture.content);
    expect(fixture.snapshot.documents[0]?.sha256).toBe(rawSha256(fixture.content));
    expect(fixture.snapshot).toEqual(original);
  });

  it("isolates returned values and captured input while a new reader observes changed bytes on the same input object", () => {
    const fixture = readerFixture(), original = cloneFixture(fixture.snapshot);
    const reader = expectOk(createChunkReader({ snapshot: fixture.snapshot }), "capture original reader");
    const full = expectOk(reader.read(api, "full"), "original full");
    const projection = expectOk(reader.read(api, "public-interface"), "original interface");
    const expectedFull = cloneFixture(full), expectedProjection = cloneFixture(projection);
    full.source.chunk = "changed-returned-source";
    full.source.version = { kind: "baseline" };
    full.content = "changed returned full text";
    if (projection.state !== "present") throw new Error("Real reader interface is required");
    projection.content = "changed returned interface";
    projection.source.sha256 = ZERO_SHA256;
    expect(reader.read(api, "full")).toEqual({ ok: true, data: expectedFull });
    expect(reader.read(api, "public-interface")).toEqual({ ok: true, data: expectedProjection });
    expect(fixture.snapshot).toEqual(original);

    const changed = readerFixture("export function readNewValue(input: string): string;");
    Object.assign(fixture.snapshot, changed.snapshot);
    const next = expectOk(createChunkReader({ snapshot: fixture.snapshot }), "capture changed same-object input");
    expect(reader.read(api, "full")).toEqual({ ok: true, data: expectedFull });
    expect(reader.read(api, "public-interface")).toEqual({ ok: true, data: expectedProjection });
    const fresh = expectOk(next.read(api, "full"), "new reader full bytes");
    expect(fresh.content).toContain("readNewValue"); expect(fresh.content).not.toContain("readValue(");
    expect(fresh.source.sha256).toBe(rawSha256(changed.definitions[1]!.raw));
    expect(fresh.source.sha256).not.toBe(expectedFull.source.sha256);
    fixture.snapshot.documents[0]!.sha256 = ZERO_SHA256;
    const invalid = expectOk(createChunkReader({ snapshot: fixture.snapshot }), "new reader still validates changed source");
    expect(expectFailure(invalid.read(api, "full"), "damaged new reader source").code).toBe("SOURCE_INVALID");
    expect(next.read(api, "full")).toEqual({ ok: true, data: fresh });
  });

  const damages: { name: string; code: Protocol.ErrorCode; issue: string; change(snapshot: Specs.Snapshot): void }[] = [
    { name: "missing source document", code: "SOURCE_MISSING", issue: "SNAPSHOT_DOCUMENT_MISSING", change: (snapshot) => { snapshot.documents = []; } },
    { name: "duplicate source document", code: "SOURCE_INVALID", issue: "SNAPSHOT_DOCUMENT_DUPLICATE", change: (snapshot) => { snapshot.documents.push(cloneFixture(snapshot.documents[0]!)); } },
    { name: "duplicate chunk", code: "SOURCE_INVALID", issue: "SNAPSHOT_CHUNK_DUPLICATE", change: (snapshot) => { snapshot.chunks.push(cloneFixture(snapshot.chunks.find((chunk) => chunk.id === api)!)); } },
    { name: "source identity", code: "SOURCE_INVALID", issue: "CHUNK_SOURCE_INVALID", change: (snapshot) => { snapshot.chunks.find((chunk) => chunk.id === api)!.source.file = "fsd/[FSD]-foreign.md"; } },
    { name: "source hash", code: "SOURCE_INVALID", issue: "CHUNK_SOURCE_MISMATCH", change: (snapshot) => { snapshot.chunks.find((chunk) => chunk.id === api)!.source.sha256 = ZERO_SHA256; } },
    { name: "chunk body", code: "SOURCE_INVALID", issue: "CHUNK_SOURCE_MISMATCH", change: (snapshot) => { snapshot.chunks.find((chunk) => chunk.id === api)!.content += "unrecorded text"; } },
    { name: "document hash", code: "SOURCE_INVALID", issue: "DOCUMENT_IDENTITY_MISMATCH", change: (snapshot) => { snapshot.documents[0]!.sha256 = ZERO_SHA256; } },
    { name: "document range", code: "SOURCE_INVALID", issue: "DOCUMENT_IDENTITY_MISMATCH", change: (snapshot) => { snapshot.documents[0]!.chunks[1]!.endByte--; } },
    { name: "document range hash", code: "SOURCE_INVALID", issue: "DOCUMENT_IDENTITY_MISMATCH", change: (snapshot) => { snapshot.documents[0]!.chunks[1]!.sha256 = ZERO_SHA256; } },
    { name: "document version", code: "SOURCE_INVALID", issue: "DOCUMENT_VERSION_INVALID", change: (snapshot) => { snapshot.documents[0]!.version = { kind: "baseline" }; } },
    { name: "missing raw chunk", code: "SOURCE_INVALID", issue: "DOCUMENT_CHUNK_MISSING", change: (snapshot) => {
      snapshot.documents[0] = expectOk(parseSpecDocument({ file, version, content: snapshot.chunks[0]!.content }), "parse actual missing API document").document;
    } },
    { name: "duplicate raw marker", code: "SPEC_INVALID", issue: "CHUNK_ID_DUPLICATE", change: (snapshot) => {
      snapshot.documents[0]!.content += "\r\n" + snapshot.chunks.find((chunk) => chunk.id === api)!.content;
      snapshot.documents[0]!.sha256 = rawSha256(snapshot.documents[0]!.content);
    } },
    { name: "duplicate actual interface heading", code: "SPEC_INVALID", issue: "PUBLIC_INTERFACE_DUPLICATE", change: (snapshot) => {
      snapshot.documents[0]!.content = snapshot.documents[0]!.content.replace("### Implementation\r\n", "### 对外接口\r\nsecond\r\n### Implementation\r\n");
      snapshot.documents[0]!.sha256 = rawSha256(snapshot.documents[0]!.content);
    } },
  ];
  it.each(damages)("keeps original failure and source location for $name in both projections", ({ name, code, issue, change }) => {
    const snapshot = readerFixture().snapshot;
    change(snapshot);
    const original = cloneFixture(snapshot), reader = expectOk(createChunkReader({ snapshot }), `reader for ${name}`);
    const full = expectFailure(reader.read(api, "full"), `${name} full`);
    const projected = expectFailure(reader.read(api, "public-interface"), `${name} interface`);
    expect(full).toEqual(readChunk({ snapshot, chunk: api, projection: "full" }));
    expect(projected).toEqual(readChunk({ snapshot, chunk: api, projection: "public-interface" }));
    expect(full.code).toBe(code); expect(projected.code).toBe(code);
    expect(full.details?.issues.map((entry) => entry.code)).toContain(issue);
    expect(projected.details?.issues.map((entry) => entry.code)).toContain(issue);
    expect(full.details?.effect).toBe("none"); expect(snapshot).toEqual(original);
    const expected = cloneFixture(full);
    full.details!.issues[0]!.message = "mutated returned diagnostic";
    expect(reader.read(api, "full")).toEqual(expected);
  });

  it("distinguishes a missing chunk and retains strict ordinary factory input validation", () => {
    const snapshot = readerFixture().snapshot, reader = expectOk(createChunkReader({ snapshot }), "missing chunk reader");
    for (const projection of ["full", "public-interface"] as const) {
      const failed = projection === "full"
        ? expectFailure(reader.read("[FSD]-reader:absent", "full"), "actual missing full chunk")
        : expectFailure(reader.read("[FSD]-reader:absent", "public-interface"), "actual missing interface chunk");
      expect(failed.code).toBe("SOURCE_MISSING");
      expect(failed.details?.issues[0]).toMatchObject({ code: "SNAPSHOT_CHUNK_MISSING", chunk: "[FSD]-reader:absent" });
    }
    const cyclic: { snapshot: unknown } = { snapshot };
    cyclic.snapshot = cyclic;
    for (const input of [{ snapshot, trusted: true }, { snapshot: { ...snapshot, chunks: new Array(1) } }, cyclic]) {
      const failed = expectFailure(createChunkReader(input as Parameters<typeof createChunkReader>[0]), "invalid ordinary reader input");
      expect(failed.code).toBe("USAGE_ERROR");
      expect(failed.details?.issues[0]?.code).toBe("CREATE_CHUNK_READER_INPUT_INVALID");
    }
  });
});

function capturedMutationInput(snapshot: Specs.MutationSnapshot): CapturedMutationInput {
  const { fingerprint: _fingerprint, ...storage } = snapshot.storage;
  return cloneFixture({ semantic: snapshot.semantic, storage, policy: snapshot.policy,
    profileState: snapshot.profileState, history: snapshot.history });
}

/** The old independently strict API composition is the compatibility oracle. */
function oldCapturedMutationComposition(input: CapturedMutationInput): {
  snapshot: Specs.MutationSnapshot;
  materialization: { storage: Specs.StorageSnapshot; writes: import("../src/foundation/types.js").WriteSet };
} {
  const storage = { ...cloneFixture(input.storage),
    fingerprint: expectOk(hashStorage(input.storage), "old captured storage") };
  const body = { ...cloneFixture(input), storage };
  const snapshot = { ...body, revision: expectOk(hashMutation(body), "old captured mutation") };
  const materialization = expectOk(materializeSpecStorage({ before: snapshot,
    after: snapshot.semantic, history: snapshot.history, profileState: snapshot.profileState }), "old captured self materialization");
  return { snapshot, materialization };
}

describe("unit_schemas | semantic storage validation without materialized results", () => {
  it("canonical storage ordering preserves actual mutation identity and a no-write result", () => {
    const mutation = makeMaterializedMutation(makeCompleteSnapshot());
    const input = capturedMutationInput(mutation);
    input.storage.entries.reverse();
    for (const root of input.storage.completeRoots) root.filePaths.reverse();
    const original = cloneFixture(input), full = oldCapturedMutationComposition(input);
    expect(full.materialization.writes.changes).toEqual([]);
    expect(full.materialization.storage.fingerprint).toBe(full.snapshot.storage.fingerprint);
    expect(validateCapturedSemanticStorage(input)).toEqual({ ok: true, data: {
      revision: mutation.revision, storageIsMaterialized: true, hasChanges: false,
    } });
    expect(full.snapshot.revision).toBe(mutation.revision);
    expect(input).toEqual(original);
  });

  const cases = (["graph", "index", "history"] as const).flatMap((role) =>
    (["semantic-mismatch", "noncanonical", "raw-corruption"] as const).map((kind) => ({ role, kind })));
  it.each(cases)("matches full refusal for actual $role $kind storage, including complete diagnostics", ({ role, kind }) => {
    const before = makeMaterializedMutation(makeCompleteSnapshot());
    const changes = currentModelChanges(before.semantic);
    const proposal = expectOk(proposeSpecChange({ before, changes,
      validation: validationFor(before.semantic, "final", false, changes.decisions.map((decision) => decision.id)),
    }), "real changed storage for semantic validation");
    expect(proposal.report.passed).toBe(true);
    expect(proposal.after.history?.batches.length).toBeGreaterThan(0);
    const input = capturedMutationInput(proposal.after);
    const entry = input.storage.entries.find((candidate) => candidate.key.role === role);
    if (entry?.state !== "loaded") throw new Error(`Actual loaded ${role} storage is required`);
    const raw = Buffer.from(entry.bytes).toString("utf8");
    if (kind === "raw-corruption") {
      entry.bytes[0] = entry.bytes[0]! ^ 1;
    } else {
      const envelope = JSON.parse(raw) as {
        nodes?: { layer: string }[];
        chunks?: { title: string }[];
        history?: { batches: { reportFingerprint: string }[] };
      };
      if (kind === "semantic-mismatch") {
        if (role === "graph") {
          const node = envelope.nodes?.[0];
          if (node === undefined) throw new Error("Actual graph node missing");
          node.layer = node.layer === "fsd" ? "prd" : "fsd";
        } else if (role === "index") {
          const chunk = envelope.chunks?.[0];
          if (chunk === undefined) throw new Error("Actual index chunk missing");
          chunk.title += " changed outside the semantic document";
        } else {
          const batch = envelope.history?.batches[0];
          if (batch === undefined) throw new Error("Actual history batch missing");
          batch.reportFingerprint = ZERO_SHA256;
        }
      }
      entry.bytes = new Uint8Array(Buffer.from(`${JSON.stringify(envelope, null, kind === "noncanonical" ? 2 : undefined)}\n`, "utf8"));
      expect(Buffer.from(entry.bytes).toString("utf8")).not.toBe(raw);
      entry.sha256 = rawSha256(entry.bytes);
    }
    const original = cloneFixture(input);
    const refused = expectFailure(finalizeCapturedMutation(input), `${role} ${kind} full refusal`);
    expect(refused.code).toBe("SOURCE_INVALID");
    expect(refused.details?.effect).toBe("none");
    expect(refused.details?.issues.length).toBeGreaterThan(0);
    if (kind === "noncanonical") expect(refused.error).toContain("canonical storage codec");
    expect(validateCapturedSemanticStorage(input)).toEqual(refused);
    expect(input).toEqual(original);
  });

  it("keeps missing-root diagnostics behind actual raw-storage damage while reporting a sole missing root accurately", () => {
    const missing = capturedMutationInput(makeMaterializedMutation(makeCompleteSnapshot()));
    missing.storage.completeRoots = [];
    const rootFailure = expectFailure(finalizeCapturedMutation(missing), "sole missing complete root");
    expect(rootFailure.code).toBe("SOURCE_MISSING");
    expect(rootFailure.details?.issues[0]?.field).toBe("before.storage.completeRoots");
    expect(validateCapturedSemanticStorage(missing)).toEqual(rootFailure);
    const damaged = cloneFixture(missing), graph = damaged.storage.entries.find((entry) => entry.key.role === "graph");
    if (graph?.state !== "loaded") throw new Error("Actual graph raw source is required");
    graph.sha256 = ZERO_SHA256;
    const original = cloneFixture(damaged), rawFailure = expectFailure(finalizeCapturedMutation(damaged), "raw damage before missing root");
    expect(rawFailure.code).toBe("SOURCE_INVALID");
    expect(rawFailure.details?.issues[0]?.field).toBe("storage.entries");
    expect(validateCapturedSemanticStorage(damaged)).toEqual(rawFailure);
    expect(damaged).toEqual(original);
  });
});

function capturedMutableReferences(value: unknown, seen = new Set<object>()): Set<object> {
  if (value === null || typeof value !== "object" || seen.has(value)) return seen;
  seen.add(value);
  if (!(value instanceof Uint8Array)) for (const item of Object.values(value)) capturedMutableReferences(item, seen);
  return seen;
}

describe("unit_schemas | complete captured mutation composition", () => {
  it.each(["working", "baseline", "migration", "history-continuation", "explicit-empty", "crlf-unicode"] as const)(
    "preserves the old complete snapshot, raw sources and actual materialization: %s", (kind) => {
      let fixture = makeMaterializedMutation(makeCompleteSnapshot());
      if (kind === "baseline") fixture = makeMaterializedMutation(makeCompleteSnapshot(undefined, { kind: "baseline" }));
      else if (kind === "migration") fixture = makeIncompleteMigrationWorking(fixture.semantic.project);
      else if (kind === "history-continuation") fixture = proposeIsolation(continuationFixture()).after;
      else if (kind === "crlf-unicode") {
        const semantic = cloneFixture(fixture.semantic);
        for (const document of semantic.documents) {
          const chunks = semantic.chunks.filter((chunk) => chunk.file === document.file);
          const changed = makeDocumentFixture(document.file, semantic.version, chunks.map((chunk, index) => ({
            id: chunk.id, layer: chunk.layer, role: chunk.role, containingChunk: chunk.containingChunk,
            title: chunk.title, summary: chunk.summary,
            raw: chunk.content.replace(/\r?\n/g, "\r\n") + (index === chunks.length - 1 ? "最后原字节 Ω" : ""),
          })), "非 ASCII 文档头\r\n");
          Object.assign(document, changed.document);
          for (const chunk of changed.chunks) Object.assign(semantic.chunks.find((item) => item.id === chunk.id)!, chunk);
        }
        fixture = makeMaterializedMutation(rehashSnapshot(semantic), "保留辅助字节\r\nΩ");
      }
      const input = capturedMutationInput(fixture);
      if (kind === "explicit-empty") {
        input.semantic = rehashSnapshot({ ...input.semantic, chunks: [], edges: [], documents: [], artifacts: [],
          testCoverage: [], interfaceExports: [], dependencyUses: [], retiring: [] });
        input.storage.completeRoots[0]!.filePaths = [];
        input.storage.entries = input.storage.entries.filter((entry) => entry.key.role !== "document").map((entry) =>
          ["graph", "index", "retiring"].includes(entry.key.role)
            ? { path: entry.path, key: entry.key, state: "absent" as const } : entry);
      }
      const original = cloneFixture(input), expected = oldCapturedMutationComposition(input);
      const actual = expectOk(finalizeCapturedMutation(input), `${kind} actual captured composition`);
      expect(actual).toEqual(expected); expect(input).toEqual(original);
      const summary = expectOk(validateCapturedSemanticStorage(input), `${kind} captured semantic validation`);
      expect(summary).toEqual({
        revision: expected.snapshot.revision,
        storageIsMaterialized: expected.materialization.writes.changes.length === 0 &&
          expected.materialization.storage.fingerprint === expected.snapshot.storage.fingerprint,
        hasChanges: expected.materialization.writes.changes.length !== 0,
      });
      expect(Object.keys(summary).sort()).toEqual(["hasChanges", "revision", "storageIsMaterialized"]);
      expect(input).toEqual(original);
      if (kind === "explicit-empty") expect(actual.materialization.writes.changes.length).toBeGreaterThan(0);
      else expect(actual.materialization.writes.changes).toEqual([]);
      if (kind === "history-continuation") {
        expect(actual.snapshot.history).not.toBeNull(); expect(actual.snapshot.semantic.continuation?.origins.length).toBeGreaterThan(0);
      } else if (kind !== "migration") expect(actual.snapshot.semantic).not.toHaveProperty("continuation");
    },
  );

  it("isolates every nested mutable result branch and raw buffer from its caller and next invocation", () => {
    const input = capturedMutationInput(makeMaterializedMutation(makeCompleteSnapshot()));
    const original = cloneFixture(input), first = expectOk(finalizeCapturedMutation(input), "first isolated composition");
    const snapshotBefore = cloneFixture(first.snapshot), materializationBefore = cloneFixture(first.materialization);
    const callerRefs = capturedMutableReferences(input), snapshotRefs = capturedMutableReferences(first.snapshot);
    for (const object of capturedMutableReferences(first.materialization)) {
      expect(callerRefs.has(object)).toBe(false); expect(snapshotRefs.has(object)).toBe(false);
    }
    for (const object of snapshotRefs) expect(callerRefs.has(object)).toBe(false);
    const raw = first.materialization.storage.entries.find((entry) => entry.state === "loaded");
    if (raw?.state !== "loaded") throw new Error("Complete raw materialization is required");
    raw.bytes[0] = (raw.bytes[0]! + 1) & 255; raw.key.file = "changed-file";
    first.materialization.storage.layout.view.graphPath = "changed-graph";
    first.materialization.storage.completeRoots[0]!.filePaths.push("changed-member");
    expect(first.snapshot).toEqual(snapshotBefore); expect(input).toEqual(original);
    first.snapshot.storage.layout.view.indexPath = "changed-index";
    first.snapshot.storage.completeRoots[0]!.filePaths.push("changed-snapshot-member");
    const inputRaw = input.storage.entries.find((entry) => entry.state === "loaded");
    if (inputRaw?.state !== "loaded") throw new Error("Complete caller raw source is required");
    inputRaw.bytes[0] = (inputRaw.bytes[0]! + 1) & 255;
    expect(first.materialization.storage.layout.view.indexPath).toBe(materializationBefore.storage.layout.view.indexPath);
    expect(first.materialization.storage.completeRoots[0]!.filePaths).not.toContain("changed-snapshot-member");
    expect(expectOk(finalizeCapturedMutation(original), "new invocation cannot reuse mutated outputs"))
      .toEqual(oldCapturedMutationComposition(original));
    expect(expectFailure(finalizeCapturedMutation(input), "changed caller bytes require a new raw proof").code).toBe("SOURCE_INVALID");
  });

  it.each(["unknown", "undefined", "infinite", "sparse", "cycle", "supplied-fingerprint", "supplied-revision"] as const)(
    "完整输入拒绝未知字段、普通类型错误与循环数据：%s", (kind) => {
      const input = capturedMutationInput(makeMaterializedMutation(makeCompleteSnapshot()));
      if (kind === "unknown") Object.assign(input, { trusted: true });
      else if (kind === "undefined") Object.assign(input, { history: undefined });
      else if (kind === "infinite") Object.assign(input.semantic.documents[0]!, { headerEndByte: Infinity });
      else if (kind === "sparse") input.storage.entries = new Array(1);
      else if (kind === "cycle") Object.assign(input, { history: input });
      else if (kind === "supplied-fingerprint") Object.assign(input.storage, { fingerprint: ZERO_SHA256 });
      else Object.assign(input, { revision: ZERO_SHA256 });
      const result = expectFailure(finalizeCapturedMutation(input), kind);
      expect(validateCapturedSemanticStorage(input)).toEqual(result);
      expect(result.code).toBe("USAGE_ERROR");
      expect(result.details?.effect).toBe("none");
    },
  );

  const damages: { name: string; change(input: CapturedMutationInput): void }[] = [
    { name: "semantic revision", change: (input) => { input.semantic.revision = ZERO_SHA256; } },
    { name: "raw hash", change: (input) => { const entry = input.storage.entries.find((row) => row.state === "loaded")!; if (entry.state === "loaded") entry.sha256 = ZERO_SHA256; } },
    { name: "duplicate entry", change: (input) => { input.storage.entries.push(cloneFixture(input.storage.entries[0]!)); } },
    { name: "duplicate root", change: (input) => { input.storage.completeRoots.push(cloneFixture(input.storage.completeRoots[0]!)); } },
    { name: "duplicate member", change: (input) => { input.storage.completeRoots[0]!.filePaths.push(input.storage.completeRoots[0]!.filePaths[0]!); } },
    { name: "layout root", change: (input) => { input.storage.layout.view.documentsRoot = "project-docs/foreign"; } },
    { name: "layout version", change: (input) => { input.storage.layout.view.version = { kind: "version", id: "v9.9" }; } },
    { name: "missing required metadata", change: (input) => { input.storage.entries = input.storage.entries.filter((row) => row.key.role !== "graph"); } },
    { name: "absent required metadata", change: (input) => { const index = input.storage.entries.findIndex((row) => row.key.role === "index"); const row = input.storage.entries[index]!; input.storage.entries[index] = { path: row.path, key: row.key, state: "absent" }; } },
    { name: "wrong role", change: (input) => { input.storage.entries.find((row) => row.key.role === "graph")!.key.role = "index"; } },
    { name: "foreign project", change: (input) => { input.storage.project = { cwd: "D:/foreign", docsRoot: "D:/foreign/project-docs/docs", metaRoot: "D:/foreign/project-docs/.meta" }; } },
    { name: "document bytes", change: (input) => { const row = input.storage.entries.find((entry) => entry.key.role === "document")!; if (row.state === "loaded") { row.bytes[0] = 0; row.sha256 = rawSha256(row.bytes); } } },
    { name: "document header", change: (input) => { input.semantic.documents[0]!.headerEndByte++; } },
    { name: "document range", change: (input) => { input.semantic.documents[0]!.chunks[0]!.endByte--; } },
    { name: "profile binding", change: (input) => { input.profileState.sourceFingerprint = ZERO_SHA256; } },
    { name: "profile view", change: (input) => { input.profileState.view = "legacy-v019"; } },
    { name: "orphan loaded member", change: (input) => { input.storage.completeRoots[0]!.filePaths.pop(); } },
    { name: "unobserved extra member", change: (input) => { input.storage.completeRoots[0]!.filePaths.push("project-docs/versions/v0.1/notes/uncaptured.txt"); } },
  ];
  it.each(damages)("keeps full integrity and storage correlation: $name", ({ name, change }) => {
    const input = capturedMutationInput(makeMaterializedMutation(makeCompleteSnapshot())); change(input);
    const original = cloneFixture(input), result = expectFailure(finalizeCapturedMutation(input), name);
    expect(validateCapturedSemanticStorage(input)).toEqual(result);
    expect(["USAGE_ERROR", "SOURCE_INVALID", "MUTATION_CONFLICT", "SOURCE_MISSING", "INVALID_PATH"]).toContain(result.code);
    expect(result.details?.effect).toBe("none"); expect(input).toEqual(original);
  });

  it.each(["history-batch", "history-storage", "migration-binding", "migration-auxiliary"] as const)(
    "retains complete history, migration and auxiliary correlation: %s", (kind) => {
      const fixture = kind.startsWith("history")
        ? proposeIsolation(continuationFixture()).after
        : makeIncompleteMigrationWorking(makeCompleteSnapshot().project);
      const input = capturedMutationInput(fixture);
      if (kind === "history-batch") input.history!.batches[0]!.id = `chg-${ZERO_SHA256}`;
      else if (kind === "history-storage") {
        const row = input.storage.entries.find((entry) => entry.key.role === "history")!;
        if (row.state !== "loaded") throw new Error("Actual history storage is required");
        row.bytes = new Uint8Array(Buffer.from('{"schema":"ait-spec-history/1","history":null}\n'));
        row.sha256 = rawSha256(row.bytes);
      } else if (kind === "migration-binding") input.profileState.transition!.migrationRevision = ZERO_SHA256;
      else {
        const auxiliary = input.semantic.migration!.auxiliaryFiles[0]!;
        const row = input.storage.entries.find((entry) => entry.path === auxiliary.path)!;
        if (row.state !== "loaded") throw new Error("Actual migration auxiliary storage is required");
        // The pure owner checks actual captured raw integrity here.  Authority
        // of the original migration source is still the Snapshot reader's job.
        row.bytes = new Uint8Array(Buffer.from("different original auxiliary\n"));
      }
      const original = cloneFixture(input), result = expectFailure(finalizeCapturedMutation(input), kind);
      expect(validateCapturedSemanticStorage(input)).toEqual(result);
      expect(["USAGE_ERROR", "SOURCE_INVALID", "MIGRATION_STALE"]).toContain(result.code);
      expect(result.details?.effect).toBe("none"); expect(input).toEqual(original);
    },
  );
});

describe("unit_schemas | 完整二进制字节与复制隔离", () => {
  it.each(["Uint8Array", "Buffer", "pooled-buffer-slice", "uint8-subarray", "empty"] as const)(
    "%s 只复制可见完整字节，输入和两次结果互不共享缓冲区", (kind) => {
      const expected = kind === "empty" ? [] : [0, 13, 10, 255];
      let bytes: Uint8Array = new Uint8Array(expected);
      if (kind === "Buffer") bytes = Buffer.from(expected);
      else if (kind === "pooled-buffer-slice") {
        const pool = Buffer.allocUnsafe(32).fill(0xa5);
        pool.set(expected, 7);
        bytes = pool.subarray(7, 11);
      } else if (kind === "uint8-subarray") {
        const source = new Uint8Array(12).fill(0xa5);
        source.set(expected, 3);
        bytes = source.subarray(3, 7);
      }
      const sha256 = rawSha256(bytes);
      const entry = {
        path: "view.bin", key: { role: "auxiliary", version: null, file: null },
        state: "loaded", sha256, bytes,
      };
      const first = docModelSchemas.SpecsStorageEntrySchema.parse(entry);
      const second = docModelSchemas.SpecsStorageEntrySchema.parse(entry);
      if (first.state !== "loaded" || second.state !== "loaded") throw new Error("Loaded bytes are required");
      expect([...first.bytes]).toEqual(expected);
      expect([...second.bytes]).toEqual(expected);
      expect(first.bytes.byteLength).toBe(expected.length);
      expect(first.bytes.byteOffset).toBe(0);
      expect(first.bytes.buffer.byteLength).toBe(expected.length);
      expect(first.bytes.buffer === bytes.buffer).toBe(false);
      expect(first.bytes.buffer === second.bytes.buffer).toBe(false);
      expect(rawSha256(first.bytes)).toBe(sha256);
      if (expected.length !== 0) {
        first.bytes[0] = 77;
        expect(bytes[0]).toBe(0);
        expect(second.bytes[0]).toBe(0);
        bytes[0] = 99;
        expect(second.bytes[0]).toBe(0);
        const reparsed = docModelSchemas.SpecsStorageEntrySchema.parse(entry);
        if (reparsed.state !== "loaded") throw new Error("Reparsed bytes must remain loaded");
        expect(reparsed.bytes[0]).toBe(99);
        const storage = makeMaterializedMutation(makeCompleteSnapshot()).storage;
        const loaded = storage.entries.find((item) => item.key.role === "auxiliary");
        if (loaded?.state !== "loaded") throw new Error("Complete raw fixture required");
        loaded.bytes = bytes;
        loaded.sha256 = sha256;
        const { fingerprint: _fingerprint, ...body } = storage;
        expect(expectFailure(hashStorage(body), "changed original bytes").code).toBe("SOURCE_INVALID");
      }
    },
  );

  it.each([
    { name: "string", bytes: "000d0aff" },
    { name: "array", bytes: [0, 13, 10, 255] },
    { name: "Int8Array", bytes: new Int8Array([0, 13, 10, -1]) },
    { name: "Uint8ClampedArray", bytes: new Uint8ClampedArray([0, 13, 10, 255]) },
    { name: "DataView", bytes: new DataView(new ArrayBuffer(4)) },
    { name: "ArrayBuffer", bytes: new ArrayBuffer(4) },
  ])("$name 不能冒充 Uint8Array 二进制字段", ({ bytes }) => {
    const entry = {
      path: "invalid.bin", key: { role: "auxiliary", version: null, file: null },
      state: "loaded", sha256: rawSha256(new Uint8Array([0, 13, 10, 255])), bytes,
    };
    const parsed = docModelSchemas.SpecsStorageEntrySchema.safeParse(entry);
    expect(parsed.success).toBe(false);
    if (parsed.success) throw new Error("Unsupported binary value was accepted");
    expect(parsed.error).toBeInstanceOf(ZodError);
    expect(issuePaths(parsed.error)).toContain("bytes");
    expect(() => docModelSchemas.SpecsStorageEntrySchema.parse(entry)).toThrow(ZodError);
    const storage = makeMaterializedMutation(makeCompleteSnapshot()).storage;
    const loaded = storage.entries.find((item) => item.key.role === "auxiliary");
    if (loaded?.state !== "loaded") throw new Error("Complete raw fixture required");
    Object.assign(loaded, { bytes });
    const { fingerprint: _fingerprint, ...body } = storage;
    const failure = expectFailure(hashStorage(body), "invalid ordinary binary type");
    expect(failure.code).toBe("USAGE_ERROR");
    expect(failure.details?.effect).toBe("none");
  });

  it("retains a full multi-megabyte raw source SHA and returns independent bytes for each parse", () => {
    const size = 4 * 1024 * 1024 + 17, bytes = new Uint8Array(size);
    for (let index = 0; index < size; index++) bytes[index] = (index * 37 + 13) & 255;
    const expectedRaw = createHash("sha256").update(bytes).digest("hex");
    const entry = { path: "large-source.bin", key: { role: "auxiliary", version: null, file: null },
      state: "loaded", sha256: expectedRaw, bytes };
    const first = docModelSchemas.SpecsStorageEntrySchema.parse(entry);
    const second = docModelSchemas.SpecsStorageEntrySchema.parse(entry);
    if (first.state !== "loaded" || second.state !== "loaded") throw new Error("Large raw source lost its loaded branch");
    expect(first.bytes.byteLength).toBe(size); expect(second.bytes.byteLength).toBe(size);
    expect(createHash("sha256").update(first.bytes).digest("hex")).toBe(expectedRaw);
    expect(createHash("sha256").update(second.bytes).digest("hex")).toBe(expectedRaw);
    // Compare identities as booleans: a negative object matcher may build a
    // multi-megabyte deep-equality diagnostic even when this assertion passes.
    expect(first.bytes === bytes).toBe(false); expect(second.bytes === bytes).toBe(false);
    expect(first.bytes === second.bytes).toBe(false);
    first.bytes[0] = 200;
    expect(bytes[0]).toBe(13); expect(second.bytes[0]).toBe(13);
    bytes[size - 1] = 0;
    expect(second.bytes[size - 1]).toBe(((size - 1) * 37 + 13) & 255);
    const storage = makeMaterializedMutation(makeCompleteSnapshot()).storage;
    const loaded = storage.entries.find((item) => item.key.role === "auxiliary");
    if (loaded?.state !== "loaded") throw new Error("Raw source fixture has no auxiliary carrier");
    loaded.bytes = second.bytes; loaded.sha256 = expectedRaw;
    const { fingerprint: _fingerprint, ...body } = storage;
    const actual = expectOk(hashStorage(body), "full raw source storage hash");
    const changed = { ...body, entries: body.entries.map((item) => item === loaded ? { ...loaded, bytes: first.bytes,
      sha256: createHash("sha256").update(first.bytes).digest("hex") } : item) };
    expect(expectOk(hashStorage(changed), "one-byte changed full source storage hash")).not.toBe(actual);
  });
});

// Pure structural handoffs only. Real file provenance, generated receipts and
// actual acceptance belong to their lifecycle owners.
function trackedUnownedCandidate(
  snapshot: Specs.Snapshot,
  artifactPath: string,
  owner: string | null = null,
): void {
  const migration = snapshot.migration;
  if (migration === undefined) throw new Error("tracked-unowned pure fixture requires migration metadata");
  const hash = rawSha256(`original protected bytes:${artifactPath}\r\n`);
  migration.artifacts.push({ path: artifactPath, sha256: hash, owner });
  migration.expectedArtifacts.push({ path: artifactPath, sha256: hash });
  migration.artifactStates.push({ sourcePath: artifactPath, targetTddRoot: null, action: "regenerate",
    status: "pending", beforeSha256: hash, currentSha256: hash, evidenceId: null });
}

function trackedUnownedSnapshot(): Specs.Snapshot {
  const snapshot = makeCompleteSnapshot();
  snapshot.migration = { protocol: "spec-migration/1", baselineFingerprint: "a".repeat(64),
    sourceChunks: [], sourceEdges: [], sourceDocuments: [], sourceTestCoverage: [], sourceInterfaceExports: [], sourceDependencyUses: [],
    artifacts: [], auxiliaryFiles: [], dispositions: { protocol: "spec-migration/1", chunks: [], artifacts: [], auxiliary_files: [] },
    observation: { revision: "b".repeat(64), hostCommit: "c".repeat(40), docsCommit: "d".repeat(40), specRevision: "e".repeat(64), configRevision: "f".repeat(64) },
    expectedArtifacts: [], authorizedEffects: [], artifactStates: [] };
  return snapshot;
}

function trackedUnownedDisposition(
  snapshot: Specs.Snapshot,
  artifactPath: string,
  action: "reuse" | "regenerate" | "retire",
  target: string | null,
): void {
  const migration = snapshot.migration!;
  const source = migration.artifacts.find((row) => row.path === artifactPath)!;
  migration.dispositions.artifacts.push({ source_path: artifactPath, before_sha256: source.sha256,
    action, target_tdd_root: target, reason: "explicit pure structural disposition; no external execution claim" });
  const state = migration.artifactStates.find((row) => row.sourcePath === artifactPath)!;
  state.action = action; state.targetTddRoot = target;
}

/** A corrupt input may be unhashable; the public owner must reject that input itself. */
function trackedUnownedSeal(snapshot: Specs.Snapshot): Specs.Snapshot {
  const { revision: _revision, ...body } = snapshot;
  const hash = hashSnapshot(body);
  return hash.ok ? { ...snapshot, revision: hash.data } : snapshot;
}

describe("unit_spec_model | tracked-unowned pure selection and closure", () => {
  it("unions old owner, explicit disposition and current binding while optional protection and governed expected extras stay separate", { timeout: 5_000 }, () => {
    const ordinary = makeCompleteSnapshot();
    expect(expectOk(readMigrationArtifactSelection({ snapshot: ordinary }), "ordinary empty selection"))
      .toEqual({ requiredPaths: [], optionalPaths: [] });
    expect(checkMigrationArtifactClosure({ snapshot: ordinary, stage: "final", evidence: "verified" })).toEqual({ ok: true, data: null });
    const snapshot = trackedUnownedSnapshot(), migration = snapshot.migration!;
    const old = makeDocumentFixture("tdd/[TDD]-old_owned.md", snapshot.version, [{ id: "[TDD]-old_owned", layer: "tdd", role: "root",
      containingChunk: null, title: "Original owned source", raw: "<!-- @id:[TDD]-old_owned -->\n## Original owned source\ncomplete original design\n" }]);
    migration.sourceChunks = old.chunks; migration.sourceDocuments = [old.document];
    trackedUnownedCandidate(snapshot, "config/old_owned.json", "[TDD]-old_owned");
    trackedUnownedCandidate(snapshot, "config/disposed.json");
    trackedUnownedDisposition(snapshot, "config/disposed.json", "regenerate", "[TDD]-storage");
    trackedUnownedCandidate(snapshot, "src/model.ts");
    trackedUnownedCandidate(snapshot, "config/optional.json");
    migration.authorizedEffects.push({ mutationId: "pure-protective-restore", kind: "restore", before: "1".repeat(64), after: "2".repeat(64), paths: ["config/optional.json"] });
    migration.expectedArtifacts.push({ path: "tests/product-module.test.ts", sha256: "3".repeat(64) });
    snapshot.artifacts.find((binding) => binding.owner === "[TDD]-storage")!.target = "src/storage-next.ts";
    migration.expectedArtifacts.push({ path: "src/storage-next.ts", sha256: "4".repeat(64) });
    snapshot.retiring.push({ id: `ret-${"5".repeat(64)}`, sourceRevision: ordinary.revision, roots: ["[TDD]-storage"],
      chunks: cloneFixture(ordinary.chunks.filter((chunk) => chunk.file === "tdd/[TDD]-storage.md")),
      documents: cloneFixture(ordinary.documents.filter((document) => document.file === "tdd/[TDD]-storage.md")), edges: [],
      artifacts: [{ tdd: "tdd/[TDD]-storage.md", owner: "[TDD]-storage", target: "src/storage.ts" }],
      testCoverage: [], interfaceExports: [], dependencyUses: [], reason: "pure old-target protection",
      obligations: [{ owner: "[TDD]-storage", target: "src/storage.ts", evidenceId: null }] });
    migration.expectedArtifacts.push({ path: "src/storage.ts", sha256: null });
    const sealed = trackedUnownedSeal(snapshot), original = cloneFixture(sealed);
    const expected = { requiredPaths: ["config/disposed.json", "config/old_owned.json", "src/model.ts"], optionalPaths: ["config/optional.json"] };
    expect(expectOk(readMigrationArtifactSelection({ snapshot: sealed }), "exact required union")).toEqual(expected);
    const reordered = cloneFixture(sealed);
    reordered.migration!.artifacts.reverse(); reordered.migration!.artifactStates.reverse(); reordered.migration!.expectedArtifacts.reverse();
    expect(expectOk(readMigrationArtifactSelection({ snapshot: reordered }), "stable canonical selection")).toEqual(expected);
    expect(sealed).toEqual(original);
    expect(sealed.migration!.artifacts.map((row) => row.path)).not.toContain("tests/product-module.test.ts");
    expect(sealed.migration!.artifactStates.find((row) => row.sourcePath === "config/optional.json"))
      .toMatchObject({ action: "regenerate", status: "pending", targetTddRoot: null, evidenceId: null });
  });

  it("rejects malformed or foreign source/state/expected paths, optional adoption effects and lost real old owners without changing inputs", { timeout: 5_000 }, () => {
    const base = trackedUnownedSnapshot(); trackedUnownedCandidate(base, "config/optional.json");
    const rows: { name: string; mutate(snapshot: Specs.Snapshot): void }[] = [
      { name: "duplicate source", mutate: (s) => { s.migration!.artifacts.push(cloneFixture(s.migration!.artifacts[0]!)); } },
      { name: "duplicate state", mutate: (s) => { s.migration!.artifactStates.push(cloneFixture(s.migration!.artifactStates[0]!)); } },
      { name: "missing state", mutate: (s) => { s.migration!.artifactStates = []; } },
      { name: "unknown state", mutate: (s) => { s.migration!.artifactStates[0]!.sourcePath = "config/unknown.json"; } },
      { name: "missing source expected", mutate: (s) => { s.migration!.expectedArtifacts = []; } },
      { name: "duplicate expected", mutate: (s) => { s.migration!.expectedArtifacts.push(cloneFixture(s.migration!.expectedArtifacts[0]!)); } },
      { name: "unowned extra expected", mutate: (s) => { s.migration!.expectedArtifacts.push({ path: "config/unknown.json", sha256: "1".repeat(64) }); } },
      { name: "unknown disposition", mutate: (s) => { s.migration!.dispositions.artifacts.push({ source_path: "config/unknown.json", before_sha256: "1".repeat(64), action: "regenerate", target_tdd_root: "[TDD]-model", reason: "negative foreign source" }); } },
      { name: "noncanonical dot alias", mutate: (s) => { s.migration!.artifacts[0]!.path = "config/./optional.json"; } },
      { name: "traversal", mutate: (s) => { s.migration!.artifacts[0]!.path = "../optional.json"; } },
      { name: "before hash differs", mutate: (s) => { s.migration!.artifactStates[0]!.beforeSha256 = "1".repeat(64); } },
      { name: "optional expected changed", mutate: (s) => { s.migration!.expectedArtifacts[0]!.sha256 = "1".repeat(64); } },
      { name: "optional current changed", mutate: (s) => { s.migration!.artifactStates[0]!.currentSha256 = "1".repeat(64); } },
      { name: "optional target", mutate: (s) => { s.migration!.artifactStates[0]!.targetTddRoot = "[TDD]-model"; } },
      { name: "optional evidence", mutate: (s) => { s.migration!.artifactStates[0]!.evidenceId = "invented-evidence"; } },
      { name: "optional verified", mutate: (s) => { s.migration!.artifactStates[0]!.status = "verified"; } },
      { name: "optional retire", mutate: (s) => { s.migration!.artifactStates[0]!.action = "retire"; } },
      { name: "optional receipt", mutate: (s) => { s.migration!.authorizedEffects.push({ mutationId: "negative-receipt", kind: "receipt", before: "1".repeat(64), after: "2".repeat(64), paths: ["config/optional.json"] }); } },
      { name: "optional reuse", mutate: (s) => { s.migration!.authorizedEffects.push({ mutationId: "negative-reuse", kind: "reuse", before: "1".repeat(64), after: "2".repeat(64), paths: ["config/optional.json"] }); } },
      { name: "missing real old owner", mutate: (s) => { s.migration!.artifacts[0]!.owner = "[TDD]-missing_old_owner"; } },
    ];
    if (process.platform === "win32") rows.push({ name: "case alias", mutate: (s) => {
      s.migration!.expectedArtifacts.push({ path: "CONFIG/OPTIONAL.JSON", sha256: s.migration!.artifacts[0]!.sha256 });
    } });
    for (const row of rows) {
      const damaged = cloneFixture(base); row.mutate(damaged);
      const input = trackedUnownedSeal(damaged), original = cloneFixture(input);
      const result = expectFailure(readMigrationArtifactSelection({ snapshot: input }), row.name);
      expect(result.code, row.name).toBe("SOURCE_INVALID"); expect(result.details?.effect, row.name).toBe("none");
      expect(input, row.name).toEqual(original);
    }
    expect(base.migration!.artifactStates[0]!.status).toBe("pending");
  });

  it("separates complete design from verified structural handoff and refuses missing disposition, null retirement and competing file owners", { timeout: 5_000 }, () => {
    const base = trackedUnownedSnapshot(); trackedUnownedCandidate(base, "src/model.ts"); trackedUnownedCandidate(base, "config/optional.json");
    const missing = trackedUnownedSeal(base);
    expect(expectFailure(checkMigrationArtifactClosure({ snapshot: missing, stage: "tdd", evidence: "design" }), "bound candidate with no disposition").code).toBe("MIGRATION_INCOMPLETE");
    trackedUnownedDisposition(base, "src/model.ts", "reuse", "[TDD]-model");
    const pending = trackedUnownedSeal(base), original = cloneFixture(pending);
    expect(checkMigrationArtifactClosure({ snapshot: pending, stage: "tdd", evidence: "design" })).toEqual({ ok: true, data: null });
    expect(checkMigrationArtifactClosure({ snapshot: pending, stage: "final", evidence: "design" })).toEqual({ ok: true, data: null });
    expect(expectFailure(checkMigrationArtifactClosure({ snapshot: pending, stage: "final", evidence: "verified" }), "pending is not runtime evidence").code).toBe("MIGRATION_INCOMPLETE");
    const verified = cloneFixture(pending); const state = verified.migration!.artifactStates.find((row) => row.sourcePath === "src/model.ts")!;
    state.status = "verified"; state.evidenceId = "pure-structural-handoff-only";
    expect(checkMigrationArtifactClosure({ snapshot: trackedUnownedSeal(verified), stage: "final", evidence: "verified" })).toEqual({ ok: true, data: null });
    const wrongBytes = cloneFixture(verified); wrongBytes.migration!.artifactStates.find((row) => row.sourcePath === "src/model.ts")!.currentSha256 = "1".repeat(64);
    expect(expectFailure(checkMigrationArtifactClosure({ snapshot: trackedUnownedSeal(wrongBytes), stage: "final", evidence: "verified" }), "reuse cannot change bytes").code).toBe("MIGRATION_STALE");
    const withoutBinding = cloneFixture(pending); withoutBinding.artifacts = withoutBinding.artifacts.filter((row) => row.owner !== "[TDD]-model");
    expect(expectOk(readMigrationArtifactSelection({ snapshot: trackedUnownedSeal(withoutBinding) }), "disposition keeps path required").requiredPaths).toEqual(["src/model.ts"]);
    expect(expectFailure(checkMigrationArtifactClosure({ snapshot: trackedUnownedSeal(withoutBinding), stage: "tdd", evidence: "design" }), "missing target binding").code).toBe("MIGRATION_INCOMPLETE");
    const duplicateOwner = cloneFixture(pending); duplicateOwner.artifacts.find((row) => row.owner === "[TDD]-storage")!.target = "src/model.ts";
    expect(expectFailure(checkMigrationArtifactClosure({ snapshot: trackedUnownedSeal(duplicateOwner), stage: "tdd", evidence: "design" }), "competing file owners").code).toBe("MIGRATION_INCOMPLETE");
    const retire = trackedUnownedSnapshot(); trackedUnownedCandidate(retire, "config/unowned.json"); trackedUnownedDisposition(retire, "config/unowned.json", "retire", null);
    expect(expectFailure(checkMigrationArtifactClosure({ snapshot: trackedUnownedSeal(retire), stage: "tdd", evidence: "design" }), "null owner cannot retire").code).toBe("MUTATION_CONFLICT");
    const duplicateDisposition = cloneFixture(pending); duplicateDisposition.migration!.dispositions.artifacts.push(cloneFixture(duplicateDisposition.migration!.dispositions.artifacts[0]!));
    expect(expectFailure(checkMigrationArtifactClosure({ snapshot: trackedUnownedSeal(duplicateDisposition), stage: "tdd", evidence: "design" }), "duplicate disposition").code).toBe("SOURCE_INVALID");
    expect(pending).toEqual(original);
  });

  it("allows an empty owned-only proposal and a pending unowned design, while promotion requires evidence", { timeout: 5_000 }, () => {
    const project: Protocol.ProjectContext = { cwd: "D:/tracked-unowned-pure", docsRoot: "D:/tracked-unowned-pure/project-docs/docs", metaRoot: "D:/tracked-unowned-pure/project-docs/.meta" };
    const old = makeIncompleteMigrationWorking(project, { artifactState: { status: "pending" } });
    const noDelta: Specs.ChangeSet = { decisions: [], graph: emptyGraphDelta() };
    expect(expectOk(proposeSpecChange({ before: old, changes: noDelta, validation: validationFor(old.semantic, "final", false, ["[TDD]-model"]) }), "empty current design proposal").report.passed).toBe(true);
    const draft = cloneFixture(old.semantic), migration = draft.migration!;
    const source = migration.artifacts[0]!; source.owner = null;
    migration.expectedArtifacts[0]!.sha256 = source.sha256;
    migration.artifactStates[0] = { sourcePath: source.path, targetTddRoot: null, action: "regenerate", status: "pending", beforeSha256: source.sha256, currentSha256: source.sha256, evidenceId: null };
    draft.artifacts.find((binding) => binding.owner === "[TDD]-model")!.target = source.path;
    trackedUnownedCandidate(draft, "config/unselected.json");
    const before = rematerializeMutation(old, draft), originalBefore = cloneFixture(before);
    expect(expectFailure(proposeSpecChange({ before, changes: noDelta,
      validation: validationFor(before.semantic, "final", false, ["[TDD]-model"]) }), "unowned bound source cannot omit disposition even without migration delta").code).toBe("MIGRATION_INCOMPLETE");
    const changes = completeMigrationRetirementChanges(before.semantic);
    changes.migration!.artifacts[0] = { source_path: source.path, before_sha256: source.sha256, action: "regenerate", target_tdd_root: "[TDD]-model", reason: "explicit pure new-owner full design" };
    const designed = expectOk(proposeSpecChange({ before, changes,
      validation: validationFor(before.semantic, "tdd", false, ["[TDD]-legacy_source"]) }), "TDD design does not require a future receipt");
    expect(designed.report.passed).toBe(true); expect(designed.after.semantic.migration!.artifactStates.find((row) => row.sourcePath === source.path)).toMatchObject({ status: "pending", evidenceId: null, targetTddRoot: "[TDD]-model" });
    expect(checkMigrationArtifactClosure({ snapshot: designed.after.semantic, stage: "final", evidence: "design" })).toEqual({ ok: true, data: null });
    const baseline = makeLegacyMigrationBaseline(project), validation = validationFor(designed.after.semantic, "final", false);
    const evidence = evidenceFor(designed.after), confirmed = confirmationFor(designed.after, evidence, validation);
    const rejected = expectFailure(proposePromotion({ baseline, working: designed.after, confirmed, evidence, validation }), "pure valid handoff does not verify pending source");
    expect(rejected.code).toBe("MIGRATION_INCOMPLETE"); expect(rejected.details?.effect).toBe("none");
    // A pure verified handoff exercises only promotion structure. Real source
    // and receipt validation belong to versioning tests.
    const verifiedSemantic = cloneFixture(designed.after.semantic);
    const verifiedState = verifiedSemantic.migration!.artifactStates.find((row) => row.sourcePath === source.path)!;
    verifiedState.status = "verified"; verifiedState.evidenceId = "pure-source-bound-handoff";
    const working = rematerializeMutation(designed.after, verifiedSemantic), finalValidation = validationFor(working.semantic, "final", false);
    const finalEvidence = evidenceFor(working), finalConfirmed = confirmationFor(working, finalEvidence, finalValidation);
    const promoted = expectOk(proposePromotion({ baseline, working, confirmed: finalConfirmed, evidence: finalEvidence, validation: finalValidation }), "pure promotion ignores protected unselected candidate debt");
    expect(promoted.report.passed).toBe(true); expect(promoted.after.semantic).not.toHaveProperty("migration");
    expect(working.semantic.migration!.artifactStates.find((row) => row.sourcePath === "config/unselected.json"))
      .toMatchObject({ status: "pending", evidenceId: null, targetTddRoot: null });
    expect(promoted.after.semantic.artifacts.some((binding) => binding.target === "config/unselected.json")).toBe(false);
    expect(before).toEqual(originalBefore);
  });
});
