import { createHash } from "node:crypto";
import { TextDecoder, types as utilTypes } from "node:util";

import { z } from "zod";

import type * as Configuration from "../foundation/config-types.js";
import type * as Foundation from "../foundation/types.js";
import type * as Protocol from "../protocol/types.js";

// ─────────────────────────────────────────────────────────────
// 内部辅助（不导出）
// 持久化 schema 采用"读时归一 → 严格校验"管线：字段级 preprocess 把
// Python 历史形态归一为当前形态，对象级 .strict() 拒绝剩余未知字段。
// ─────────────────────────────────────────────────────────────

const strictObj = <T extends z.ZodRawShape>(shape: T) => z.object(shape).strict();

/** 开放字典：已知键约束类型，未知键原样保留（仅用于配置）。 */
const openObj = <T extends z.ZodRawShape>(shape: T) => z.object(shape).passthrough();

/** 缺失或 null → 默认值（对象/数组默认值每次克隆，避免共享引用）。 */
const opt = <S extends z.ZodTypeAny>(schema: S, dflt: z.input<S>) =>
  z.preprocess(
    (v) => (v === undefined || v === null ? structuredClone(dflt) : v),
    schema,
  );

/** 可空字段：缺失 → null。 */
const nullableOpt = <S extends z.ZodTypeAny>(schema: S) =>
  z.preprocess((v) => (v === undefined ? null : v), schema.nullable());

const summary120 = z.string().max(120, "summary must be <= 120 characters");

/** 时间字段：接受 YAML 解析出的 Date 或 ISO 字符串，统一输出 ISO 字符串。 */
const toIso = (v: unknown): unknown =>
  v instanceof Date && !Number.isNaN(v.getTime()) ? v.toISOString() : v;
const datetime = z.preprocess(toIso, z.string());
const datetimeNullableOpt = z.preprocess(
  (v) => (v === undefined ? null : toIso(v)),
  z.string().nullable(),
);

const intSchema = z.number().int();
const metadataSchema = z.record(z.unknown());
const sha256Schema = z
  .string()
  .regex(/^[0-9a-f]{64}$/, "must be a lowercase SHA-256 hex digest");
const generationEnforcementSchema = z.enum(["report", "block"]);
const canonicalVersionTagPattern =
  /^v(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)$/;
const canonicalVersionTagSchema = z
  .string()
  .regex(canonicalVersionTagPattern, "must be a canonical v<major>.<minor> version tag");
const docsRefSchema = z
  .string()
  .refine(
    (v) => v.startsWith("refs/tags/") || canonicalVersionTagPattern.test(v),
    "docs_ref must be a persistent full tag ref or canonical v<major>.<minor> tag",
  );

// ─────────────────────────────────────────────────────────────
// 类型别名
// ─────────────────────────────────────────────────────────────

export const ActionSchema = z.enum(["add", "modify", "delete"]);
export type Action = z.infer<typeof ActionSchema>;

export const StateSchema = z.enum(["working", "staged", "committed"]);
export type State = z.infer<typeof StateSchema>;

export const VersionPhaseSchema = z.enum([
  // legacy lifecycle
  "empty",
  "prd_locked",
  "impl_locked",
  "coding",
  // new-model layer flow
  "prd-creating",
  "prd-confirm",
  "fsd-creating",
  "fsd-confirm",
  "tdd-creating",
  "tdd-confirm",
  // terminal
  "merged",
]);
export type VersionPhase = z.infer<typeof VersionPhaseSchema>;

export const ChangeTypeSchema = z.enum(["ADD", "MODIFY", "DELETE"]);
export type ChangeType = z.infer<typeof ChangeTypeSchema>;

// ─────────────────────────────────────────────────────────────
// 配置（开放字典：已知键约束类型，未知键 passthrough）
// ─────────────────────────────────────────────────────────────

const generationReceiptPolicySchema = openObj({
  enforcement: generationEnforcementSchema,
});

export const ArtifactScopeSchema = openObj({
  parent_suffix: z
    .string()
    .refine((v) => v.startsWith(":"), "parent_suffix must start with ':' (e.g. ':TEST')"),
  enforcement: opt(z.enum(["warn", "block"]), "warn"),
  exempt_test_splits: opt(z.array(z.string()), []),
  exempt_paths: opt(z.array(z.string()), []),
});
export type ArtifactScope = z.infer<typeof ArtifactScopeSchema>;

export const ProjectConfigSchema = openObj({
  id_prefix_separator: opt(z.string(), "-"),
  version_format: opt(z.string(), "{major}.{minor}"),
  auto_snapshot_on_merge: opt(z.boolean(), false),
  custom_relations: opt(z.array(z.string()), []),
  id_prefixes: opt(z.record(z.string()), {}),
  mvp_scope_tags: opt(z.array(z.string()), []),
  artifact_scopes: opt(z.record(ArtifactScopeSchema), {}),
  initialized: z.boolean().optional(),
  generation_receipts: generationReceiptPolicySchema.optional(),
});
export type ProjectConfig = z.infer<typeof ProjectConfigSchema>;

export const LocalConfigSchema = openObj({
  skill_dir: z.string().nullable().optional(),
  cli_path: z.string().nullable().optional(),
  wrapper_path: z.string().nullable().optional(),
  acceptance_command: z.string().nullable().optional(),
  generation_receipts: generationReceiptPolicySchema.optional(),
});
export type LocalConfig = z.infer<typeof LocalConfigSchema>;

// ─────────────────────────────────────────────────────────────
// 索引
// ─────────────────────────────────────────────────────────────

export const BaselineChunkEntrySchema = strictObj({
  id: z.string(),
  file: z.string(),
  heading: z.string(),
  level: intSchema,
  summary: nullableOpt(summary120),
  metadata: opt(metadataSchema, {}),
});
export type BaselineChunkEntry = z.infer<typeof BaselineChunkEntrySchema>;

export const BaselineIndexSchema = strictObj({
  version: opt(intSchema, 1),
  scope: opt(z.literal("global"), "global"),
  updated: datetimeNullableOpt,
  chunks: opt(z.array(BaselineChunkEntrySchema), []),
});
export type BaselineIndex = z.infer<typeof BaselineIndexSchema>;

export const DiscussionUsageSchema = strictObj({
  mode: z.enum(["receipt", "skipped"]),
  receipt_digest: nullableOpt(z.string()),
}).superRefine((v, ctx) => {
  if (v.mode === "receipt") {
    if (v.receipt_digest === null || !/^sha256:[0-9a-f]{64}$/.test(v.receipt_digest)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["receipt_digest"],
        message: "receipt discussion usage requires a sha256 digest",
      });
    }
  } else if (v.receipt_digest !== null) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["receipt_digest"],
      message: "skipped discussion usage must not include a receipt digest",
    });
  }
});
export type DiscussionUsage = z.infer<typeof DiscussionUsageSchema>;

export const VersionChunkEntrySchema = strictObj({
  id: z.string(),
  file: z.string().nullable(), // null when action=delete
  heading: z.string().nullable(), // null when action=delete
  level: intSchema.nullable(), // null when action=delete
  action: ActionSchema,
  state: StateSchema,
  commit_id: nullableOpt(z.string()),
  overrides: nullableOpt(z.string()),
  amends: nullableOpt(z.string()),
  insert_after: nullableOpt(z.string()),
  base_hash: nullableOpt(z.string()),
  source_req: nullableOpt(z.string()),
  discussion_usage: nullableOpt(DiscussionUsageSchema),
  summary: nullableOpt(summary120),
  metadata: opt(metadataSchema, {}),
});
export type VersionChunkEntry = z.infer<typeof VersionChunkEntrySchema>;

export const CommitEntrySchema = strictObj({
  id: z.string(),
  timestamp: datetime,
  message: z.string(),
  chunks: z.array(z.string()),
  req_id: nullableOpt(z.string()),
});
export type CommitEntry = z.infer<typeof CommitEntrySchema>;

export const VersionIndexStatsSchema = strictObj({
  total_chunks: opt(intSchema, 0),
  by_action: opt(z.record(intSchema), {}),
  by_state: opt(z.record(intSchema), {}),
  tasks_summary: opt(z.record(intSchema), {}),
});
export type VersionIndexStats = z.infer<typeof VersionIndexStatsSchema>;

export const VersionIndexSchema = strictObj({
  version: opt(intSchema, 1),
  scope: opt(z.literal("version"), "version"),
  version_name: z.string(),
  based_on_hash: nullableOpt(z.string()),
  status: opt(z.enum(["developing", "committed", "merged"]), "developing"),
  chunks: opt(z.array(VersionChunkEntrySchema), []),
  commits: opt(z.array(CommitEntrySchema), []),
  stats: opt(VersionIndexStatsSchema, {}),
});
export type VersionIndex = z.infer<typeof VersionIndexSchema>;

// ─────────────────────────────────────────────────────────────
// 关系图（specs 为按 uri 排序的数组；节点身份为 uri）
// ─────────────────────────────────────────────────────────────

export const SpecSchema = strictObj({
  uri: z.string(),
  title: opt(z.string(), ""),
  type: opt(z.string(), "other"),
  version: opt(z.string(), "baseline"),
  chunk_id: z.string(),
  file: opt(z.string(), ""),
  metadata: opt(metadataSchema, {}),
});
export type Spec = z.infer<typeof SpecSchema>;

export const EdgeSchema = strictObj({
  src: z.string(),
  dst: z.string(),
  rel: opt(z.string(), "related"),
  weight: opt(
    z.preprocess(
      (v) => (typeof v === "string" && v.trim() !== "" ? Number(v) : v),
      z.number().finite(),
    ),
    1.0,
  ),
  metadata: opt(metadataSchema, {}),
});
export type Edge = z.infer<typeof EdgeSchema>;

export const SpecGraphSchema = strictObj({
  version: opt(intSchema, 1),
  updated: datetimeNullableOpt,
  specs: opt(z.array(SpecSchema), []),
  edges: opt(z.array(EdgeSchema), []),
});
export type SpecGraph = z.infer<typeof SpecGraphSchema>;

// ─────────────────────────────────────────────────────────────
// 生成交付与回执
// ─────────────────────────────────────────────────────────────

const generationDatetime = z.preprocess(toIso, z.string().datetime({ offset: true, local: true }));

export const GenerationArtifactStateSchema = strictObj({
  state: z.enum(["loaded", "absent", "unreadable"]),
  sha256: sha256Schema.nullable(),
}).superRefine((v, ctx) => {
  if ((v.state === "loaded") !== (v.sha256 !== null)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["sha256"],
      message: "loaded artifacts require a SHA-256 digest; absent/unreadable artifacts require null",
    });
  }
});
export type GenerationArtifactState = z.infer<typeof GenerationArtifactStateSchema>;

export const StoredGenerationReceiptSchema = strictObj({
  version: z.string().nullable(),
  tdd_root: z.string(),
  target_file: z.string(),
  bundle_sha256: sha256Schema,
  artifact_sha256: sha256Schema,
  generated_at: generationDatetime,
  delivery_id: z.string(),
});
export type StoredGenerationReceipt = z.infer<typeof StoredGenerationReceiptSchema>;
export type GenerationReceipt = Omit<StoredGenerationReceipt, "delivery_id">;

export const GenerationDeliveryRecordSchema = strictObj({
  delivery_id: z.string(),
  token_digest: sha256Schema,
  version: z.string().nullable(),
  version_created_at: generationDatetime.nullable(),
  tdd_root: z.string(),
  target_file: z.string(),
  bundle_sha256: sha256Schema,
  spec_fingerprint: sha256Schema,
  before_artifact: GenerationArtifactStateSchema,
  receipt: StoredGenerationReceiptSchema.nullable(),
}).superRefine((v, ctx) => {
  if (v.receipt === null) return;
  for (const field of ["delivery_id", "version", "tdd_root", "target_file", "bundle_sha256"] as const) {
    if (v.receipt[field] !== v[field]) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["receipt", field],
        message: `receipt ${field} must match its delivery record`,
      });
    }
  }
});
export type GenerationDeliveryRecord = z.infer<typeof GenerationDeliveryRecordSchema>;

export const GenerationStateSchema = strictObj({
  epoch: z.string(),
  deliveries: z.array(GenerationDeliveryRecordSchema),
}).superRefine((v, ctx) => {
  for (const field of ["tdd_root", "delivery_id", "token_digest"] as const) {
    const seen = new Set<string>();
    v.deliveries.forEach((delivery, index) => {
      if (seen.has(delivery[field])) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["deliveries", index, field],
          message: `generation deliveries must have unique ${field}`,
        });
      }
      seen.add(delivery[field]);
    });
  }
});
export type GenerationState = z.infer<typeof GenerationStateSchema>;

const generationDeliveryInputFields = {
  version: z.string().nullable(),
  tdd_root: z.string(),
  target_file: z.string(),
  bundle_sha256: sha256Schema,
  bytes: intSchema.nonnegative(),
};

export const GenerationDeliveryInputSchema = z.union([
  strictObj({
    ...generationDeliveryInputFields,
    content: z.string(),
    bundle_path: z.never().optional(),
  }),
  strictObj({
    ...generationDeliveryInputFields,
    bundle_path: z.string(),
    content: z.never().optional(),
  }),
]);
export type GenerationDeliveryInput = z.infer<typeof GenerationDeliveryInputSchema>;

export const GenerationVerificationSchema = strictObj({
  enforcement: generationEnforcementSchema,
  passed: z.boolean(),
  findings: z.array(strictObj({
    code: z.string(),
    tdd_root: z.string(),
    target_file: z.string(),
    message: z.string(),
  })),
});
export type GenerationVerification = z.infer<typeof GenerationVerificationSchema>;

// ─────────────────────────────────────────────────────────────
// 版本元数据
// ─────────────────────────────────────────────────────────────

export const VersionDependenciesSchema = strictObj({
  based_on: nullableOpt(z.string()),
  conflicts_with: opt(z.array(z.string()), []),
  merge_after: opt(z.array(z.string()), []),
});
export type VersionDependencies = z.infer<typeof VersionDependenciesSchema>;

/** 相对 posix 路径：非空、无 `\`、非绝对、无 `.`/`..` 段。 */
const isRelativeDocsPath = (value: string): boolean =>
  value.length > 0 &&
  !value.includes("\\") &&
  !value.startsWith("/") &&
  !value.split("/").some((part) => part === "." || part === "..");

export const ReconciliationOperationSchema = strictObj({
  file: z
    .string()
    .refine(isRelativeDocsPath, "reconciliation operation file must be a relative docs path"),
  chunk_id: z.string(),
  action: ActionSchema,
  target_id: nullableOpt(z.string()),
  insert_after: nullableOpt(z.string()),
  base_hash: nullableOpt(z.string()),
  new_content: nullableOpt(z.string()),
}).superRefine((v, ctx) => {
  if ((v.action === "add" || v.action === "modify") && !v.new_content) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["new_content"],
      message: "add/modify reconciliation operations require new_content",
    });
  }
});
export type ReconciliationOperation = z.infer<typeof ReconciliationOperationSchema>;

export const ReconciliationPlanSchema = strictObj({
  operations: opt(z.array(ReconciliationOperationSchema), []),
  input_fingerprint: z
    .string()
    .regex(/^[0-9a-f]{64}$/, "input_fingerprint must be a lowercase SHA-256 hex digest"),
  conflict_policy: z.enum(["abort", "use-version", "use-baseline"]),
});
export type ReconciliationPlan = z.infer<typeof ReconciliationPlanSchema>;

export const RevertAnchorSchema = strictObj({
  docs_ref: docsRefSchema,
  code_result: nullableOpt(z.string()),
});
export type RevertAnchor = z.infer<typeof RevertAnchorSchema>;

export const RecoveryJournalSchema = strictObj({
  docs_head: z.string(),
  host_head: nullableOpt(z.string()),
  docs_target: z.string(),
  host_target: nullableOpt(z.string()),
  later_versions: opt(z.array(z.string()), []),
  phase: opt(z.enum(["prepared", "applying", "compensating", "recovery_pending"]), "prepared"),
  diagnostic: nullableOpt(z.string()),
});
export type RecoveryJournal = z.infer<typeof RecoveryJournalSchema>;

export const HistoricalAnchorRepairSchema = strictObj({
  version: z.string(),
  source: z.string(),
  docs_ref: docsRefSchema,
  verified: opt(z.boolean(), true),
  // Python 缺省为 datetime.now；schema 不含运行时行为，故此处必填
  repaired_at: datetime,
});
export type HistoricalAnchorRepair = z.infer<typeof HistoricalAnchorRepairSchema>;

export interface VersionLifecycleProjection {
  protocol: "spec-lifecycle/1";
  mutationRevision: Specs.MutationRevision;
  committedBatchIds: string[];
  invalidatedBatchIds: string[];
  startCheckpoint: Specs.MutationRevision;
  checkpoints: Partial<Record<Protocol.Layer, Specs.MutationRevision>>;
}

const versionLifecycleBatchIdsSchema = z
  .array(z.string().min(1, "batch IDs must be non-empty"))
  .superRefine((batchIds, ctx) => {
    const seen = new Set<string>();
    batchIds.forEach((batchId, index) => {
      if (seen.has(batchId)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [index],
          message: "batch IDs must be unique",
        });
      }
      seen.add(batchId);
    });
  });

const versionLifecycleCheckpointsSchema: z.ZodType<
  Partial<Record<Protocol.Layer, Specs.MutationRevision>>
> = z.record(z.enum(["prd", "fsd", "tdd"]), sha256Schema);

/**
 * Strict persisted lifecycle projection. The caller remains responsible for
 * enforcing the actual project profile; JSON metadata alone cannot prove it.
 */
export const VersionLifecycleProjectionSchema: z.ZodType<VersionLifecycleProjection> =
  strictObj({
    protocol: z.literal("spec-lifecycle/1"),
    mutationRevision: sha256Schema,
    committedBatchIds: versionLifecycleBatchIdsSchema,
    invalidatedBatchIds: versionLifecycleBatchIdsSchema,
    startCheckpoint: sha256Schema,
    checkpoints: versionLifecycleCheckpointsSchema,
  }).superRefine((lifecycle, ctx) => {
    const committed = new Set(lifecycle.committedBatchIds);
    lifecycle.invalidatedBatchIds.forEach((batchId, index) => {
      if (committed.has(batchId)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["invalidatedBatchIds", index],
          message: "committed and invalidated batch IDs must not overlap",
        });
      }
    });
  });

export const VersionMetaSchema = strictObj({
  version: z.string(),
  created_at: datetime,
  merged_at: datetimeNullableOpt,
  owner: opt(z.string(), "system"),
  changes: opt(z.array(z.string()), []),
  dependencies: opt(VersionDependenciesSchema, {}),
  snapshot: nullableOpt(z.string()),
  phase: opt(VersionPhaseSchema, "empty"),
  title: nullableOpt(z.string()),
  prd_locked: opt(z.boolean(), false),
  impl_locked: opt(z.boolean(), false),
  docs_commit: nullableOpt(z.string()),
  code_base: nullableOpt(z.string()),
  code_result: nullableOpt(z.string()),
  confirmed_plan: nullableOpt(ReconciliationPlanSchema),
  revert_anchor: nullableOpt(RevertAnchorSchema),
  recovery_journal: nullableOpt(RecoveryJournalSchema),
  historical_anchor_repairs: opt(z.array(HistoricalAnchorRepairSchema), []),
  generation: nullableOpt(GenerationStateSchema),
  lifecycle: VersionLifecycleProjectionSchema.optional(),
}).superRefine((meta, ctx) => {
  const docsRef = meta.revert_anchor?.docs_ref;
  if (
    docsRef !== undefined &&
    canonicalVersionTagPattern.test(docsRef) &&
    docsRef !== meta.version
  ) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["revert_anchor", "docs_ref"],
      message: "a short docs_ref must equal the version metadata identity",
    });
  }
});
export type VersionMeta = z.infer<typeof VersionMetaSchema>;

/** Strict persisted metadata profile for spec-evolution/1 writes and recovery. */
export const SpecEvolutionVersionMetaSchema = VersionMetaSchema.superRefine(
  (meta, ctx) => {
    if (!canonicalVersionTagPattern.test(meta.version)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["version"],
        message: "spec-evolution/1 version must be a canonical v<major>.<minor> tag",
      });
    }
    if (meta.docs_commit !== null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["docs_commit"],
        message: "spec-evolution/1 metadata must not persist a self-referential docs commit",
      });
    }
    if (meta.revert_anchor !== null) {
      if (meta.revert_anchor.docs_ref !== meta.version) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["revert_anchor", "docs_ref"],
          message: "spec-evolution/1 docs_ref must equal the canonical version tag",
        });
      }
      if (meta.revert_anchor.code_result !== meta.code_result) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["revert_anchor", "code_result"],
          message: "spec-evolution/1 anchor code_result must match metadata code_result",
        });
      }
    }
  },
);
export type SpecEvolutionVersionMeta = z.infer<
  typeof SpecEvolutionVersionMetaSchema
>;

// ─────────────────────────────────────────────────────────────
// 变更记录（.meta/changes/chg-NNN.yaml 单文件单记录）
// ─────────────────────────────────────────────────────────────

export const ChangeRecordSchema = strictObj({
  id: z.string(),
  version: z.string(),
  // 大小写不敏感：add/Modify/DELETE → 大写
  type: z.preprocess((v) => (typeof v === "string" ? v.toUpperCase() : v), ChangeTypeSchema),
  target: z.string(), // "<file>#<chunk_id>"
  author: opt(z.string(), "system"),
  date: datetime,
  message: z.string(),
  base_hash: nullableOpt(z.string()),
  discussion_usage: nullableOpt(DiscussionUsageSchema),
  base_content: nullableOpt(z.string()),
  new_content: nullableOpt(z.string()),
});
export type ChangeRecord = z.infer<typeof ChangeRecordSchema>;

// ─────────────────────────────────────────────────────────────
// 输出契约
// ─────────────────────────────────────────────────────────────

// CoreResult 输出契约：{ok:true,data} / {ok:false,error,code}
const OkResult = strictObj({
  ok: z.literal(true),
  data: z.object({}).passthrough(),
});
const ErrResult = strictObj({
  ok: z.literal(false),
  error: z.string(),
  code: z.string(),
});

export const CoreResultSchema = z.union([OkResult, ErrResult]);
export type CoreResult = z.infer<typeof CoreResultSchema>;

// ─────────────────────────────────────────────────────────────
// spec-evolution/1 shared contracts
//
// These declarations deliberately live in a type namespace so the legacy
// top-level persisted models above keep their existing names and behavior.
// Runtime validation is provided by the strict Specs<Name>Schema exports below.
// ─────────────────────────────────────────────────────────────

export namespace Specs {
  export type SemanticRevision = Protocol.Sha256;
  export type StorageFingerprint = Protocol.Sha256;
  export type MutationRevision = Protocol.Sha256;
  export type HistoryFingerprint = Protocol.Sha256;
  export type ReportFingerprint = Protocol.Sha256;
  export type EvidenceFingerprint = Protocol.Sha256;

  export interface BaselineRecord {
    id: Protocol.ChunkId;
    file: Protocol.SpecFile;
    heading: string;
    level: number;
    summary: string | null;
    metadata: Readonly<Record<string, Foundation.JsonValue>>;
  }

  export interface BaselineIndex {
    version: number;
    scope: "global";
    updated: string | null;
    chunks: BaselineRecord[];
  }

  export interface StoredGraph {
    version: number;
    updated: string | null;
    specs: {
      uri: string;
      title: string;
      type: string;
      version: string;
      chunk_id: string;
      file: string;
      metadata: Record<string, Foundation.JsonValue>;
    }[];
    edges: {
      src: string;
      dst: string;
      rel: string;
      weight: number;
      metadata: Record<string, Foundation.JsonValue>;
    }[];
  }

  export interface Chunk {
    id: Protocol.ChunkId;
    file: Protocol.SpecFile;
    layer: Protocol.Layer;
    title: string;
    content: string;
    source: Protocol.Source;
    /** Explicit metadata only; never synthesized from a title or body. */
    summary: string | null;
    startLine: number;
    /** null is reserved for a file root. */
    containingChunk: Protocol.ChunkId | null;
    role: "root" | "responsibility" | "test";
  }

  export interface Edge {
    src: Protocol.ChunkId;
    dst: Protocol.ChunkId;
    rel: Protocol.Relation;
  }

  export interface ArtifactBinding {
    tdd: Protocol.SpecFile;
    owner: Protocol.ChunkId;
    target: Protocol.ProjectPath;
  }

  export interface TestCoverage {
    test: Protocol.ChunkId;
    kind: "unit" | "module";
    subjects: Protocol.ChunkId[];
    testTdds: Protocol.SpecFile[];
    childTests: Protocol.ChunkId[];
    unitTargets: Protocol.ChunkId[];
    requiredRuns: {
      id: string;
      testTdd: Protocol.SpecFile;
      scenario: Protocol.ChunkId | null;
    }[];
  }

  export interface ChunkRange {
    id: Protocol.ChunkId;
    startByte: number;
    endByte: number;
    sha256: Protocol.Sha256;
  }

  export interface DocumentSnapshot {
    file: Protocol.SpecFile;
    version: Protocol.VersionRef;
    /** Complete original Markdown, including header and trailing bytes. */
    content: string;
    sha256: Protocol.Sha256;
    headerEndByte: number;
    chunks: ChunkRange[];
  }

  export interface ChunkSourceRef {
    file: Protocol.SpecFile;
    documentSha256: Protocol.Sha256;
    range: ChunkRange;
  }

  export interface Placement {
    file: Protocol.SpecFile;
    /** null means immediately after the preserved document header. */
    after: Protocol.ChunkId | null;
  }

  export interface NodeFact {
    id: Protocol.ChunkId;
    file: Protocol.SpecFile;
    layer: Protocol.Layer;
    containingChunk: Protocol.ChunkId | null;
    role: "root" | "responsibility" | "test";
  }

  export type Decision = { id: Protocol.ChunkId; reason: string } & (
    | { action: "add"; content: string; placement: Placement }
    | {
        action: "modify";
        before: ChunkSourceRef;
        content: string;
        placement?: Placement;
      }
    | { action: "keep" | "delete"; before: ChunkSourceRef }
  );

  export interface GraphDelta {
    nodes: { set: NodeFact[]; remove: Protocol.ChunkId[] };
    add: Edge[];
    remove: Edge[];
    artifactBindings: {
      set: ArtifactBinding[];
      removeOwners: Protocol.ChunkId[];
    };
    testCoverage: {
      set: TestCoverage[];
      removeTests: Protocol.ChunkId[];
    };
    interfaceExports: {
      set: Omit<Snapshot["interfaceExports"][number], "contractSha256">[];
      remove: { boundary: Protocol.ChunkId; symbol: string }[];
    };
    dependencyUses: {
      set: Snapshot["dependencyUses"];
      remove: {
        consumer: Protocol.ChunkId;
        provider: Protocol.ChunkId;
        symbol: string;
      }[];
    };
  }

  export interface ChangeSet {
    decisions: Decision[];
    graph: GraphDelta;
    migration?: {
      protocol: "spec-migration/1";
      chunks: {
        source_id: string;
        before_hash: string;
        action: "retain" | "replace" | "retire";
        target_ids: string[];
        reason: string;
      }[];
      artifacts: {
        source_path: string;
        before_sha256: string;
        action: "reuse" | "regenerate" | "retire";
        target_tdd_root: string | null;
        reason: string;
      }[];
      auxiliary_files: {
        path: string;
        before_sha256: string;
        action: "keep" | "archive";
        reason: string;
      }[];
    };
  }

  export interface RetiringSlice {
    id: string;
    sourceRevision: SemanticRevision;
    roots: Protocol.ChunkId[];
    chunks: Chunk[];
    documents: DocumentSnapshot[];
    edges: Edge[];
    artifacts: ArtifactBinding[];
    testCoverage: TestCoverage[];
    interfaceExports: Snapshot["interfaceExports"];
    dependencyUses: Snapshot["dependencyUses"];
    reason: string;
    obligations: {
      owner: Protocol.ChunkId;
      target: Protocol.ProjectPath;
      /** A historical reference, never a stored closed-status assertion. */
      evidenceId: string | null;
    }[];
  }

  export interface Snapshot {
    profile: Configuration.Profile;
    project: Protocol.ProjectContext;
    version: Protocol.VersionRef;
    revision: SemanticRevision;
    chunks: Chunk[];
    edges: Edge[];
    documents: DocumentSnapshot[];
    artifacts: ArtifactBinding[];
    testCoverage: TestCoverage[];
    migration?: {
      protocol: "spec-migration/1";
      baselineFingerprint: Protocol.Sha256;
      sourceChunks: Chunk[];
      sourceEdges: Edge[];
      sourceDocuments: DocumentSnapshot[];
      sourceTestCoverage: TestCoverage[];
      sourceInterfaceExports: Snapshot["interfaceExports"];
      sourceDependencyUses: Snapshot["dependencyUses"];
      artifacts: {
        path: Protocol.ProjectPath;
        sha256: Protocol.Sha256;
        owner: Protocol.ChunkId | null;
      }[];
      auxiliaryFiles: {
        path: Protocol.SpecFile;
        sha256: Protocol.Sha256;
      }[];
      dispositions: NonNullable<ChangeSet["migration"]>;
      observation: {
        revision: Protocol.Sha256;
        hostCommit: string;
        docsCommit: string;
        specRevision: Protocol.Sha256;
        configRevision: Protocol.Sha256;
      };
      expectedArtifacts: {
        path: Protocol.ProjectPath;
        sha256: Protocol.Sha256 | null;
      }[];
      authorizedEffects: {
        mutationId: string;
        kind:
          | "specification"
          | "review"
          | "acceptance-plan"
          | "acceptance-evidence"
          | "receipt"
          | "reuse"
          | "restore"
          | "confirm"
          | "merge";
        before: Protocol.Sha256;
        after: Protocol.Sha256;
        paths: Protocol.ProjectPath[];
      }[];
      artifactStates: {
        sourcePath: Protocol.ProjectPath;
        targetTddRoot: Protocol.ChunkId | null;
        action: "reuse" | "regenerate" | "retire";
        status: "pending" | "verified" | "stale";
        beforeSha256: Protocol.Sha256;
        currentSha256: Protocol.Sha256 | null;
        evidenceId: string | null;
      }[];
    };
    interfaceExports: {
      boundary: Protocol.ChunkId;
      symbol: string;
      definition: Protocol.ChunkId;
      implementation: Protocol.ChunkId;
      contractSha256: Protocol.Sha256;
    }[];
    dependencyUses: {
      consumer: Protocol.ChunkId;
      provider: Protocol.ChunkId;
      symbols: string[];
      boundaryConsumer: Protocol.ChunkId;
      boundaryProvider: Protocol.ChunkId;
    }[];
    retiring: RetiringSlice[];
  }

  export interface ChunkText {
    source: Protocol.Source;
    content: string;
  }

  export type InterfaceText =
    | { state: "missing"; source: Protocol.Source }
    | {
        state: "empty";
        source: Protocol.Source;
        heading: "对外接口";
        content: "";
      }
    | {
        state: "present";
        source: Protocol.Source;
        heading: "对外接口";
        content: string;
      };

  export interface ValidationPolicy {
    profile: Configuration.Profile;
    configuredPolicy: Configuration.Policy;
    strictCore: boolean;
    fingerprint: Protocol.Sha256;
  }

  export interface ValidationInput {
    stage: Protocol.Layer | "codegen" | "final";
    required: Protocol.ChunkId[];
    pendingAllowed: boolean;
    policy: ValidationPolicy;
  }

  export interface ChangeBatch {
    id: string;
    baseRevision: MutationRevision;
    changes: ChangeSet;
    validation: ValidationInput;
    candidateSemanticRevision: SemanticRevision;
    reportFingerprint: ReportFingerprint;
  }

  export interface ChangeHistory {
    protocol: "spec-change/1";
    /** Captured before this history file existed. */
    basedOnRevision: MutationRevision;
    batches: ChangeBatch[];
  }

  export type StorageRole =
    | "document"
    | "graph"
    | "index"
    | "profile"
    | "history"
    | "migration"
    | "retiring"
    | "auxiliary";

  export interface StorageKey {
    role: StorageRole;
    version: Protocol.VersionRef | null;
    file: Protocol.SpecFile | null;
  }

  export type StorageEntry = { path: Protocol.ProjectPath; key: StorageKey } & (
    | { state: "absent" }
    | { state: "loaded"; sha256: Protocol.Sha256; bytes: Uint8Array }
  );

  export interface LayoutView {
    version: Protocol.VersionRef;
    documentsRoot: Protocol.ProjectPath;
    graphPath: Protocol.ProjectPath;
    indexPath: Protocol.ProjectPath;
    historyPath: Protocol.ProjectPath | null;
    migrationPath: Protocol.ProjectPath | null;
    retiringPath: Protocol.ProjectPath;
  }

  export interface StorageSnapshot {
    protocol: "spec-storage/1";
    project: Protocol.ProjectContext;
    layout: { view: LayoutView; profilePath: Protocol.ProjectPath };
    completeRoots: {
      version: Protocol.VersionRef;
      role: "document";
      root: Protocol.ProjectPath;
      filePaths: Protocol.ProjectPath[];
    }[];
    entries: StorageEntry[];
    fingerprint: StorageFingerprint;
  }

  export interface ProfileState {
    persisted: Configuration.Profile;
    view: Configuration.Profile;
    sourceFingerprint: Protocol.Sha256;
    transition: {
      from: Configuration.Profile;
      to: "spec-evolution/1";
      migrationRevision: Protocol.Sha256;
    } | null;
  }

  export interface MutationSnapshot {
    semantic: Snapshot;
    storage: StorageSnapshot;
    policy: ValidationPolicy;
    profileState: ProfileState;
    /** Baseline has no active change history. */
    history: ChangeHistory | null;
    revision: MutationRevision;
  }

  export interface EvidenceCheck {
    id: string;
    kind: "review" | "generation" | "acceptance" | "retirement" | "reuse";
    subjects: Protocol.ChunkId[];
    targets: Protocol.ProjectPath[];
    runId: string | null;
    status: "valid" | "missing" | "stale" | "failed";
    recordFingerprint: Protocol.Sha256 | null;
    sourceFingerprint: Protocol.Sha256;
    checkFingerprint: Protocol.Sha256;
  }

  export interface VerifiedEvidenceSnapshot {
    protocol: "spec-evidence/1";
    semanticRevision: SemanticRevision;
    policyFingerprint: Protocol.Sha256;
    checks: EvidenceCheck[];
    fingerprint: EvidenceFingerprint;
  }

  export interface Confirmation {
    semanticRevision: SemanticRevision;
    storageFingerprint: StorageFingerprint;
    policyFingerprint: Protocol.Sha256;
    historyFingerprint: HistoryFingerprint;
    evidenceFingerprint: EvidenceFingerprint;
    reportFingerprint: ReportFingerprint;
  }

  export interface RestoreScope {
    layer?: Protocol.Layer;
    chunks?: Protocol.ChunkId[];
  }

  export interface RestorePlan {
    currentRevision: MutationRevision;
    checkpointRevision: MutationRevision;
    scope: RestoreScope;
    reason: string;
    changes: ChangeSet;
  }

  export interface Proposal {
    before: MutationRevision;
    after: MutationSnapshot;
    history: ChangeHistory;
    writes: Foundation.WriteSet;
    report: Protocol.CheckReport;
    touched: Protocol.ChunkId[];
  }

  export interface TestTarget {
    id: Protocol.ChunkId;
    kind: "unit" | "module";
    ownerFile: Protocol.SpecFile;
    subjectChunks: Protocol.ChunkId[];
    testTdds: Protocol.SpecFile[];
    childTests: Protocol.ChunkId[];
    unitTargets: Protocol.ChunkId[];
    requiredRuns: TestCoverage["requiredRuns"];
  }

  export interface TestScope {
    revision: Protocol.Sha256;
    targets: TestTarget[];
    pending: Protocol.Issue[];
  }

  export interface ArtifactResolution {
    tdd: Protocol.SpecFile;
    fsd: Protocol.SpecFile;
    owner: Protocol.ChunkId;
    target: Protocol.ProjectPath;
    revision: Protocol.Sha256;
  }

  export interface ParsedSpecChunk {
    id: Protocol.ChunkId;
    title: string;
    content: string;
    summary: string | null;
    startLine: number;
    source: Protocol.Source;
  }

  export interface ParsedSpecDocument {
    document: DocumentSnapshot;
    chunks: ParsedSpecChunk[];
  }
}

type StrictCloneResult =
  | { ok: true; value: unknown }
  | { ok: false };

/**
 * Copy caller data using own data descriptors only.  The copy is what Zod sees,
 * so validation and hashing never execute getters, proxy traps, toJSON hooks,
 * iterators, or prototype methods supplied by a caller.
 */
function cloneStrictInput(
  value: unknown,
  active: WeakSet<object> = new WeakSet(),
): StrictCloneResult {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean"
  ) {
    return { ok: true, value };
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? { ok: true, value } : { ok: false };
  }
  if (typeof value !== "object" || value === undefined) return { ok: false };

  try {
    if (utilTypes.isProxy(value)) return { ok: false };
    if (active.has(value)) return { ok: false };
    active.add(value);

    if (value instanceof Uint8Array) {
      const descriptors = Object.getOwnPropertyDescriptors(value);
      if (Object.getOwnPropertySymbols(value).length !== 0) return { ok: false };
      const keys = Object.keys(descriptors);
      if (
        keys.length !== value.byteLength ||
        keys.some((key, index) => key !== String(index))
      ) {
        return { ok: false };
      }
      return { ok: true, value: new Uint8Array(value) };
    }

    if (Array.isArray(value)) {
      if (Object.getPrototypeOf(value) !== Array.prototype) return { ok: false };
      if (Object.getOwnPropertySymbols(value).length !== 0) return { ok: false };
      const descriptors = Object.getOwnPropertyDescriptors(value);
      const keys = Object.keys(descriptors);
      const expected = new Set<string>(["length"]);
      const output: unknown[] = [];
      for (let index = 0; index < value.length; index += 1) {
        const key = String(index);
        expected.add(key);
        const descriptor = descriptors[key];
        if (
          descriptor === undefined ||
          descriptor.enumerable !== true ||
          !("value" in descriptor)
        ) {
          return { ok: false };
        }
        const item = cloneStrictInput(descriptor.value, active);
        if (!item.ok) return item;
        output.push(item.value);
      }
      if (keys.some((key) => !expected.has(key))) return { ok: false };
      return { ok: true, value: output };
    }

    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      return { ok: false };
    }
    if (Object.getOwnPropertySymbols(value).length !== 0) return { ok: false };
    const descriptors = Object.getOwnPropertyDescriptors(value);
    const output = Object.create(null) as Record<string, unknown>;
    for (const key of Object.keys(descriptors)) {
      const descriptor = descriptors[key]!;
      if (descriptor.enumerable !== true || !("value" in descriptor)) {
        return { ok: false };
      }
      const item = cloneStrictInput(descriptor.value, active);
      if (!item.ok) return item;
      output[key] = item.value;
    }
    return { ok: true, value: output };
  } catch {
    return { ok: false };
  } finally {
    active.delete(value);
  }
}

function hardenedSchema<T>(schema: z.ZodTypeAny): z.ZodType<T> {
  return z.preprocess((value) => {
    const cloned = cloneStrictInput(value);
    return cloned.ok ? cloned.value : undefined;
  }, schema) as unknown as z.ZodType<T>;
}

const specsNonEmptyString = z.string().min(1);
const specsInteger = z.number().int();
const specsNonNegativeInteger = specsInteger.nonnegative();
const specsPositiveInteger = specsInteger.positive();
const specsSha256 = z
  .string()
  .regex(/^[0-9a-f]{64}$/, "must be a lowercase SHA-256 hex digest");
const specsVersionId = canonicalVersionTagSchema;
const specsProfile = z.enum(["legacy-v019", "spec-evolution/1"]);
const specsLayer = z.enum(["prd", "fsd", "tdd"]);
const specsRelation = z.enum([
  "derives",
  "decomposes",
  "details",
  "depends_on",
]);
const specsRole = z.enum(["root", "responsibility", "test"]);

const specsJsonValue: z.ZodType<Foundation.JsonValue> = z.lazy(() =>
  z.union([
    z.null(),
    z.boolean(),
    z.number().finite(),
    z.string(),
    z.array(specsJsonValue),
    z.record(specsJsonValue),
  ]),
);

const specsVersionRefRaw = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("baseline") }).strict(),
  z.object({ kind: z.literal("version"), id: specsVersionId }).strict(),
]);

const specsProjectContextRaw = z
  .object({
    cwd: specsNonEmptyString,
    docsRoot: specsNonEmptyString,
    metaRoot: specsNonEmptyString,
  })
  .strict();

const specsSourceRaw = z
  .object({
    file: specsNonEmptyString,
    chunk: specsNonEmptyString,
    version: specsVersionRefRaw,
    sha256: specsSha256,
  })
  .strict();

const specsIssueRaw = z
  .object({
    code: specsNonEmptyString,
    message: z.string(),
    severity: z.enum(["block", "warning"]),
    file: z.string().optional(),
    chunk: z.string().optional(),
    field: z.string().optional(),
    line: specsPositiveInteger.optional(),
  })
  .strict();

const specsConfiguredArtifactScopeRaw = z
  .object({
    prefix: specsNonEmptyString,
    parentSuffix: specsNonEmptyString,
    enforcement: z.enum(["warn", "block"]),
    exemptPaths: z.array(specsNonEmptyString),
    exemptTestSplits: z.array(specsNonEmptyString),
  })
  .strict();

const specsConfiguredPolicyRaw = z
  .object({
    generationReceipts: z.enum(["report", "block"]),
    targetFileExistence: z.enum(["warn", "block"]),
    derivesResidue: z.enum(["warn", "block"]),
    artifactScopes: z.array(specsConfiguredArtifactScopeRaw),
  })
  .strict();

const specsPathScopeRaw = z
  .object({
    root: specsNonEmptyString,
    allowRoot: z.boolean().optional(),
    directoryMode: specsInteger.min(0).max(0o777).optional(),
  })
  .strict();

const specsBeforeRaw = z.discriminatedUnion("state", [
  z.object({ state: z.literal("absent") }).strict(),
  z.object({ state: z.literal("loaded"), sha256: specsSha256 }).strict(),
]);

const specsWriteRaw = z.discriminatedUnion("action", [
  z
    .object({
      path: specsNonEmptyString,
      before: specsBeforeRaw,
      action: z.literal("write"),
      bytes: z.custom<Uint8Array>((value) => value instanceof Uint8Array),
      afterMode: specsInteger.min(0).max(0o777).optional(),
    })
    .strict(),
  z
    .object({
      path: specsNonEmptyString,
      before: specsBeforeRaw,
      action: z.literal("delete"),
    })
    .strict(),
]);

const specsWriteSetRaw = z
  .object({
    scope: specsPathScopeRaw,
    changes: z.array(specsWriteRaw),
  })
  .strict();

const specsCheckReportRaw = z
  .object({
    passed: z.boolean(),
    issues: z.array(specsIssueRaw),
    fingerprint: specsSha256,
  })
  .strict();

export const SpecsSemanticRevisionSchema = hardenedSchema<Specs.SemanticRevision>(
  specsSha256,
);
export const SpecsStorageFingerprintSchema =
  hardenedSchema<Specs.StorageFingerprint>(specsSha256);
export const SpecsMutationRevisionSchema = hardenedSchema<Specs.MutationRevision>(
  specsSha256,
);
export const SpecsHistoryFingerprintSchema =
  hardenedSchema<Specs.HistoryFingerprint>(specsSha256);
export const SpecsReportFingerprintSchema = hardenedSchema<Specs.ReportFingerprint>(
  specsSha256,
);
export const SpecsEvidenceFingerprintSchema =
  hardenedSchema<Specs.EvidenceFingerprint>(specsSha256);

const specsBaselineRecordRaw = z
  .object({
    id: specsNonEmptyString,
    file: specsNonEmptyString,
    heading: specsNonEmptyString,
    level: specsPositiveInteger,
    summary: z.string().nullable(),
    metadata: z.record(specsJsonValue),
  })
  .strict();

const specsBaselineIndexRaw = z
  .object({
    version: specsNonNegativeInteger,
    scope: z.literal("global"),
    updated: z.string().nullable(),
    chunks: z.array(specsBaselineRecordRaw),
  })
  .strict();

const specsStoredGraphRaw = z
  .object({
    version: specsNonNegativeInteger,
    updated: z.string().nullable(),
    specs: z.array(
      z
        .object({
          uri: specsNonEmptyString,
          title: z.string(),
          type: z.string(),
          version: z.string(),
          chunk_id: specsNonEmptyString,
          file: z.string(),
          metadata: z.record(specsJsonValue),
        })
        .strict(),
    ),
    edges: z.array(
      z
        .object({
          src: specsNonEmptyString,
          dst: specsNonEmptyString,
          rel: specsNonEmptyString,
          weight: z.number().finite(),
          metadata: z.record(specsJsonValue),
        })
        .strict(),
    ),
  })
  .strict();

const specsChunkRaw = z
  .object({
    id: specsNonEmptyString,
    file: specsNonEmptyString,
    layer: specsLayer,
    title: specsNonEmptyString,
    content: specsNonEmptyString,
    source: specsSourceRaw,
    summary: z.string().nullable(),
    startLine: specsPositiveInteger,
    containingChunk: specsNonEmptyString.nullable(),
    role: specsRole,
  })
  .strict();

const specsEdgeRaw = z
  .object({
    src: specsNonEmptyString,
    dst: specsNonEmptyString,
    rel: specsRelation,
  })
  .strict();

const specsArtifactBindingRaw = z
  .object({
    tdd: specsNonEmptyString,
    owner: specsNonEmptyString,
    target: specsNonEmptyString,
  })
  .strict();

const specsRequiredRunRaw = z
  .object({
    id: specsNonEmptyString,
    testTdd: specsNonEmptyString,
    scenario: specsNonEmptyString.nullable(),
  })
  .strict();

const specsTestCoverageRaw = z
  .object({
    test: specsNonEmptyString,
    kind: z.enum(["unit", "module"]),
    subjects: z.array(specsNonEmptyString),
    testTdds: z.array(specsNonEmptyString),
    childTests: z.array(specsNonEmptyString),
    unitTargets: z.array(specsNonEmptyString),
    requiredRuns: z.array(specsRequiredRunRaw).min(1),
  })
  .strict();

const specsChunkRangeRaw = z
  .object({
    id: specsNonEmptyString,
    startByte: specsNonNegativeInteger,
    endByte: specsNonNegativeInteger,
    sha256: specsSha256,
  })
  .strict();

const specsDocumentSnapshotRaw = z
  .object({
    file: specsNonEmptyString,
    version: specsVersionRefRaw,
    content: z.string(),
    sha256: specsSha256,
    headerEndByte: specsNonNegativeInteger,
    chunks: z.array(specsChunkRangeRaw),
  })
  .strict();

const specsChunkSourceRefRaw = z
  .object({
    file: specsNonEmptyString,
    documentSha256: specsSha256,
    range: specsChunkRangeRaw,
  })
  .strict();

const specsPlacementRaw = z
  .object({
    file: specsNonEmptyString,
    after: specsNonEmptyString.nullable(),
  })
  .strict();

const specsNodeFactRaw = z
  .object({
    id: specsNonEmptyString,
    file: specsNonEmptyString,
    layer: specsLayer,
    containingChunk: specsNonEmptyString.nullable(),
    role: specsRole,
  })
  .strict();

const specsDecisionRaw = z.discriminatedUnion("action", [
  z
    .object({
      id: specsNonEmptyString,
      reason: specsNonEmptyString,
      action: z.literal("add"),
      content: specsNonEmptyString,
      placement: specsPlacementRaw,
    })
    .strict(),
  z
    .object({
      id: specsNonEmptyString,
      reason: specsNonEmptyString,
      action: z.literal("modify"),
      before: specsChunkSourceRefRaw,
      content: specsNonEmptyString,
      placement: specsPlacementRaw.optional(),
    })
    .strict(),
  z
    .object({
      id: specsNonEmptyString,
      reason: specsNonEmptyString,
      action: z.literal("keep"),
      before: specsChunkSourceRefRaw,
    })
    .strict(),
  z
    .object({
      id: specsNonEmptyString,
      reason: specsNonEmptyString,
      action: z.literal("delete"),
      before: specsChunkSourceRefRaw,
    })
    .strict(),
]);

const specsInterfaceExportRaw = z
  .object({
    boundary: specsNonEmptyString,
    symbol: specsNonEmptyString,
    definition: specsNonEmptyString,
    implementation: specsNonEmptyString,
    contractSha256: specsSha256,
  })
  .strict();

const specsInterfaceExportSetRaw = z
  .object({
    boundary: specsNonEmptyString,
    symbol: specsNonEmptyString,
    definition: specsNonEmptyString,
    implementation: specsNonEmptyString,
  })
  .strict();

const specsDependencyUseRaw = z
  .object({
    consumer: specsNonEmptyString,
    provider: specsNonEmptyString,
    symbols: z.array(specsNonEmptyString),
    boundaryConsumer: specsNonEmptyString,
    boundaryProvider: specsNonEmptyString,
  })
  .strict();

const specsGraphDeltaRaw = z
  .object({
    nodes: z
      .object({
        set: z.array(specsNodeFactRaw),
        remove: z.array(specsNonEmptyString),
      })
      .strict(),
    add: z.array(specsEdgeRaw),
    remove: z.array(specsEdgeRaw),
    artifactBindings: z
      .object({
        set: z.array(specsArtifactBindingRaw),
        removeOwners: z.array(specsNonEmptyString),
      })
      .strict(),
    testCoverage: z
      .object({
        set: z.array(specsTestCoverageRaw),
        removeTests: z.array(specsNonEmptyString),
      })
      .strict(),
    interfaceExports: z
      .object({
        set: z.array(specsInterfaceExportSetRaw),
        remove: z.array(
          z
            .object({
              boundary: specsNonEmptyString,
              symbol: specsNonEmptyString,
            })
            .strict(),
        ),
      })
      .strict(),
    dependencyUses: z
      .object({
        set: z.array(specsDependencyUseRaw),
        remove: z.array(
          z
            .object({
              consumer: specsNonEmptyString,
              provider: specsNonEmptyString,
              symbol: specsNonEmptyString,
            })
            .strict(),
        ),
      })
      .strict(),
  })
  .strict();

const specsMigrationDispositionRaw = z
  .object({
    protocol: z.literal("spec-migration/1"),
    chunks: z.array(
      z
        .object({
          source_id: specsNonEmptyString,
          before_hash: specsSha256,
          action: z.enum(["retain", "replace", "retire"]),
          target_ids: z.array(specsNonEmptyString),
          reason: specsNonEmptyString,
        })
        .strict(),
    ),
    artifacts: z.array(
      z
        .object({
          source_path: specsNonEmptyString,
          before_sha256: specsSha256,
          action: z.enum(["reuse", "regenerate", "retire"]),
          target_tdd_root: specsNonEmptyString.nullable(),
          reason: specsNonEmptyString,
        })
        .strict(),
    ),
    auxiliary_files: z.array(
      z
        .object({
          path: specsNonEmptyString,
          before_sha256: specsSha256,
          action: z.enum(["keep", "archive"]),
          reason: specsNonEmptyString,
        })
        .strict(),
    ),
  })
  .strict();

const specsChangeSetRaw = z
  .object({
    decisions: z.array(specsDecisionRaw),
    graph: specsGraphDeltaRaw,
    migration: specsMigrationDispositionRaw.optional(),
  })
  .strict();

const specsRetiringSliceRaw = z
  .object({
    id: specsNonEmptyString,
    sourceRevision: specsSha256,
    roots: z.array(specsNonEmptyString),
    chunks: z.array(specsChunkRaw),
    documents: z.array(specsDocumentSnapshotRaw),
    edges: z.array(specsEdgeRaw),
    artifacts: z.array(specsArtifactBindingRaw),
    testCoverage: z.array(specsTestCoverageRaw),
    interfaceExports: z.array(specsInterfaceExportRaw),
    dependencyUses: z.array(specsDependencyUseRaw),
    reason: specsNonEmptyString,
    obligations: z.array(
      z
        .object({
          owner: specsNonEmptyString,
          target: specsNonEmptyString,
          evidenceId: specsNonEmptyString.nullable(),
        })
        .strict(),
    ),
  })
  .strict();

const specsSnapshotMigrationRaw = z
  .object({
    protocol: z.literal("spec-migration/1"),
    baselineFingerprint: specsSha256,
    sourceChunks: z.array(specsChunkRaw),
    sourceEdges: z.array(specsEdgeRaw),
    sourceDocuments: z.array(specsDocumentSnapshotRaw),
    sourceTestCoverage: z.array(specsTestCoverageRaw),
    sourceInterfaceExports: z.array(specsInterfaceExportRaw),
    sourceDependencyUses: z.array(specsDependencyUseRaw),
    artifacts: z.array(
      z
        .object({
          path: specsNonEmptyString,
          sha256: specsSha256,
          owner: specsNonEmptyString.nullable(),
        })
        .strict(),
    ),
    auxiliaryFiles: z.array(
      z
        .object({ path: specsNonEmptyString, sha256: specsSha256 })
        .strict(),
    ),
    dispositions: specsMigrationDispositionRaw,
    observation: z
      .object({
        revision: specsSha256,
        hostCommit: specsNonEmptyString,
        docsCommit: specsNonEmptyString,
        specRevision: specsSha256,
        configRevision: specsSha256,
      })
      .strict(),
    expectedArtifacts: z.array(
      z
        .object({
          path: specsNonEmptyString,
          sha256: specsSha256.nullable(),
        })
        .strict(),
    ),
    authorizedEffects: z.array(
      z
        .object({
          mutationId: specsNonEmptyString,
          kind: z.enum([
            "specification",
            "review",
            "acceptance-plan",
            "acceptance-evidence",
            "receipt",
            "reuse",
            "restore",
            "confirm",
            "merge",
          ]),
          before: specsSha256,
          after: specsSha256,
          paths: z.array(specsNonEmptyString),
        })
        .strict(),
    ),
    artifactStates: z.array(
      z
        .object({
          sourcePath: specsNonEmptyString,
          targetTddRoot: specsNonEmptyString.nullable(),
          action: z.enum(["reuse", "regenerate", "retire"]),
          status: z.enum(["pending", "verified", "stale"]),
          beforeSha256: specsSha256,
          currentSha256: specsSha256.nullable(),
          evidenceId: specsNonEmptyString.nullable(),
        })
        .strict(),
    ),
  })
  .strict();

const specsSnapshotRaw = z
  .object({
    profile: specsProfile,
    project: specsProjectContextRaw,
    version: specsVersionRefRaw,
    revision: specsSha256,
    chunks: z.array(specsChunkRaw),
    edges: z.array(specsEdgeRaw),
    documents: z.array(specsDocumentSnapshotRaw),
    artifacts: z.array(specsArtifactBindingRaw),
    testCoverage: z.array(specsTestCoverageRaw),
    migration: specsSnapshotMigrationRaw.optional(),
    interfaceExports: z.array(specsInterfaceExportRaw),
    dependencyUses: z.array(specsDependencyUseRaw),
    retiring: z.array(specsRetiringSliceRaw),
  })
  .strict();

const specsSnapshotWithoutRevisionRaw = specsSnapshotRaw.omit({ revision: true });

const specsChunkTextRaw = z
  .object({ source: specsSourceRaw, content: z.string() })
  .strict();

const specsInterfaceTextRaw = z.discriminatedUnion("state", [
  z.object({ state: z.literal("missing"), source: specsSourceRaw }).strict(),
  z
    .object({
      state: z.literal("empty"),
      source: specsSourceRaw,
      heading: z.literal("对外接口"),
      content: z.literal(""),
    })
    .strict(),
  z
    .object({
      state: z.literal("present"),
      source: specsSourceRaw,
      heading: z.literal("对外接口"),
      content: specsNonEmptyString,
    })
    .strict(),
]);

export const SpecsBaselineRecordSchema = hardenedSchema<Specs.BaselineRecord>(
  specsBaselineRecordRaw,
);
export const SpecsBaselineIndexSchema = hardenedSchema<Specs.BaselineIndex>(
  specsBaselineIndexRaw,
);
export const SpecsStoredGraphSchema = hardenedSchema<Specs.StoredGraph>(
  specsStoredGraphRaw,
);
export const SpecsChunkSchema = hardenedSchema<Specs.Chunk>(specsChunkRaw);
export const SpecsEdgeSchema = hardenedSchema<Specs.Edge>(specsEdgeRaw);
export const SpecsArtifactBindingSchema = hardenedSchema<Specs.ArtifactBinding>(
  specsArtifactBindingRaw,
);
export const SpecsTestCoverageSchema = hardenedSchema<Specs.TestCoverage>(
  specsTestCoverageRaw,
);
export const SpecsChunkRangeSchema = hardenedSchema<Specs.ChunkRange>(
  specsChunkRangeRaw,
);
export const SpecsDocumentSnapshotSchema =
  hardenedSchema<Specs.DocumentSnapshot>(specsDocumentSnapshotRaw);
export const SpecsChunkSourceRefSchema = hardenedSchema<Specs.ChunkSourceRef>(
  specsChunkSourceRefRaw,
);
export const SpecsPlacementSchema = hardenedSchema<Specs.Placement>(
  specsPlacementRaw,
);
export const SpecsNodeFactSchema = hardenedSchema<Specs.NodeFact>(
  specsNodeFactRaw,
);
export const SpecsDecisionSchema = hardenedSchema<Specs.Decision>(
  specsDecisionRaw,
);
export const SpecsGraphDeltaSchema = hardenedSchema<Specs.GraphDelta>(
  specsGraphDeltaRaw,
);
export const SpecsChangeSetSchema = hardenedSchema<Specs.ChangeSet>(
  specsChangeSetRaw,
);
export const SpecsRetiringSliceSchema = hardenedSchema<Specs.RetiringSlice>(
  specsRetiringSliceRaw,
);
export const SpecsSnapshotSchema = hardenedSchema<Specs.Snapshot>(
  specsSnapshotRaw,
);
export const SpecsChunkTextSchema = hardenedSchema<Specs.ChunkText>(
  specsChunkTextRaw,
);
export const SpecsInterfaceTextSchema = hardenedSchema<Specs.InterfaceText>(
  specsInterfaceTextRaw,
);

export namespace Specs {
  export interface ParseSpecDocumentInput {
    file: Protocol.SpecFile;
    version: Protocol.VersionRef;
    content: string;
  }

  export interface ReadChunkInput {
    snapshot: Snapshot;
    chunk: Protocol.ChunkId;
    projection: "full" | "public-interface";
  }
}

const specsParseSpecDocumentInputRaw = z
  .object({
    file: z
      .string()
      .refine(
        isCanonicalSpecFile,
        "must be a canonical prd|fsd|tdd relative Markdown SpecFile",
      ),
    version: specsVersionRefRaw,
    content: z.string(),
  })
  .strict();

const specsReadChunkInputRaw = z
  .object({
    snapshot: specsSnapshotRaw,
    chunk: specsNonEmptyString,
    projection: z.enum(["full", "public-interface"]),
  })
  .strict();

export const SpecsParseSpecDocumentInputSchema =
  hardenedSchema<Specs.ParseSpecDocumentInput>(specsParseSpecDocumentInputRaw);
export const SpecsReadChunkInputSchema = hardenedSchema<Specs.ReadChunkInput>(
  specsReadChunkInputRaw,
);

const specsValidationPolicyRaw = z
  .object({
    profile: specsProfile,
    configuredPolicy: specsConfiguredPolicyRaw,
    strictCore: z.boolean(),
    fingerprint: specsSha256,
  })
  .strict()
  .superRefine((value, context) => {
    if (value.profile === "spec-evolution/1" && value.strictCore !== true) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["strictCore"],
        message: "spec-evolution/1 requires strictCore=true",
      });
    }
  });

const specsValidationInputRaw = z
  .object({
    stage: z.enum(["prd", "fsd", "tdd", "codegen", "final"]),
    required: z.array(specsNonEmptyString),
    pendingAllowed: z.boolean(),
    policy: specsValidationPolicyRaw,
  })
  .strict();

const specsChangeBatchRaw = z
  .object({
    id: specsNonEmptyString,
    baseRevision: specsSha256,
    changes: specsChangeSetRaw,
    validation: specsValidationInputRaw,
    candidateSemanticRevision: specsSha256,
    reportFingerprint: specsSha256,
  })
  .strict();

const specsChangeBatchWithoutIdRaw = specsChangeBatchRaw.omit({ id: true });

const specsChangeHistoryRaw = z
  .object({
    protocol: z.literal("spec-change/1"),
    basedOnRevision: specsSha256,
    batches: z.array(specsChangeBatchRaw),
  })
  .strict();

const specsStorageRoleRaw = z.enum([
  "document",
  "graph",
  "index",
  "profile",
  "history",
  "migration",
  "retiring",
  "auxiliary",
]);

const specsStorageKeyRaw = z
  .object({
    role: specsStorageRoleRaw,
    version: specsVersionRefRaw.nullable(),
    file: specsNonEmptyString.nullable(),
  })
  .strict();

const specsStorageEntryRaw = z.discriminatedUnion("state", [
  z
    .object({
      path: specsNonEmptyString,
      key: specsStorageKeyRaw,
      state: z.literal("absent"),
    })
    .strict(),
  z
    .object({
      path: specsNonEmptyString,
      key: specsStorageKeyRaw,
      state: z.literal("loaded"),
      sha256: specsSha256,
      bytes: z.custom<Uint8Array>((value) => value instanceof Uint8Array),
    })
    .strict(),
]);

const specsLayoutViewRaw = z
  .object({
    version: specsVersionRefRaw,
    documentsRoot: specsNonEmptyString,
    graphPath: specsNonEmptyString,
    indexPath: specsNonEmptyString,
    historyPath: specsNonEmptyString.nullable(),
    migrationPath: specsNonEmptyString.nullable(),
    retiringPath: specsNonEmptyString,
  })
  .strict();

const specsStorageSnapshotRaw = z
  .object({
    protocol: z.literal("spec-storage/1"),
    project: specsProjectContextRaw,
    layout: z
      .object({
        view: specsLayoutViewRaw,
        profilePath: specsNonEmptyString,
      })
      .strict(),
    completeRoots: z.array(
      z
        .object({
          version: specsVersionRefRaw,
          role: z.literal("document"),
          root: specsNonEmptyString,
          filePaths: z.array(specsNonEmptyString),
        })
        .strict(),
    ),
    entries: z.array(specsStorageEntryRaw),
    fingerprint: specsSha256,
  })
  .strict();

const specsStorageSnapshotWithoutFingerprintRaw = specsStorageSnapshotRaw.omit({
  fingerprint: true,
});

const specsProfileStateRaw = z
  .object({
    persisted: specsProfile,
    view: specsProfile,
    sourceFingerprint: specsSha256,
    transition: z
      .object({
        from: specsProfile,
        to: z.literal("spec-evolution/1"),
        migrationRevision: specsSha256,
      })
      .strict()
      .nullable(),
  })
  .strict();

const specsMutationSnapshotRaw = z
  .object({
    semantic: specsSnapshotRaw,
    storage: specsStorageSnapshotRaw,
    policy: specsValidationPolicyRaw,
    profileState: specsProfileStateRaw,
    history: specsChangeHistoryRaw.nullable(),
    revision: specsSha256,
  })
  .strict();

const specsMutationSnapshotWithoutRevisionRaw = specsMutationSnapshotRaw.omit({
  revision: true,
});

const specsEvidenceCheckRaw = z
  .object({
    id: specsNonEmptyString,
    kind: z.enum([
      "review",
      "generation",
      "acceptance",
      "retirement",
      "reuse",
    ]),
    subjects: z.array(specsNonEmptyString),
    targets: z.array(specsNonEmptyString),
    runId: specsNonEmptyString.nullable(),
    status: z.enum(["valid", "missing", "stale", "failed"]),
    recordFingerprint: specsSha256.nullable(),
    sourceFingerprint: specsSha256,
    checkFingerprint: specsSha256,
  })
  .strict();

const specsVerifiedEvidenceSnapshotRaw = z
  .object({
    protocol: z.literal("spec-evidence/1"),
    semanticRevision: specsSha256,
    policyFingerprint: specsSha256,
    checks: z.array(specsEvidenceCheckRaw),
    fingerprint: specsSha256,
  })
  .strict();

const specsVerifiedEvidenceWithoutFingerprintRaw =
  specsVerifiedEvidenceSnapshotRaw.omit({ fingerprint: true });

const specsConfirmationRaw = z
  .object({
    semanticRevision: specsSha256,
    storageFingerprint: specsSha256,
    policyFingerprint: specsSha256,
    historyFingerprint: specsSha256,
    evidenceFingerprint: specsSha256,
    reportFingerprint: specsSha256,
  })
  .strict();

const specsRestoreScopeRaw = z
  .object({
    layer: specsLayer.optional(),
    chunks: z.array(specsNonEmptyString).optional(),
  })
  .strict();

const specsRestorePlanRaw = z
  .object({
    currentRevision: specsSha256,
    checkpointRevision: specsSha256,
    scope: specsRestoreScopeRaw,
    reason: specsNonEmptyString,
    changes: specsChangeSetRaw,
  })
  .strict();

const specsProposalRaw = z
  .object({
    before: specsSha256,
    after: specsMutationSnapshotRaw,
    history: specsChangeHistoryRaw,
    writes: specsWriteSetRaw,
    report: specsCheckReportRaw,
    touched: z.array(specsNonEmptyString),
  })
  .strict();

const specsTestTargetRaw = z
  .object({
    id: specsNonEmptyString,
    kind: z.enum(["unit", "module"]),
    ownerFile: specsNonEmptyString,
    subjectChunks: z.array(specsNonEmptyString),
    testTdds: z.array(specsNonEmptyString),
    childTests: z.array(specsNonEmptyString),
    unitTargets: z.array(specsNonEmptyString),
    requiredRuns: z.array(specsRequiredRunRaw).min(1),
  })
  .strict();

const specsTestScopeRaw = z
  .object({
    revision: specsSha256,
    targets: z.array(specsTestTargetRaw),
    pending: z.array(specsIssueRaw),
  })
  .strict();

const specsArtifactResolutionRaw = z
  .object({
    tdd: specsNonEmptyString,
    fsd: specsNonEmptyString,
    owner: specsNonEmptyString,
    target: specsNonEmptyString,
    revision: specsSha256,
  })
  .strict();

const specsParsedSpecChunkRaw = z
  .object({
    id: specsNonEmptyString,
    title: specsNonEmptyString,
    content: specsNonEmptyString,
    summary: z.string().nullable(),
    startLine: specsPositiveInteger,
    source: specsSourceRaw,
  })
  .strict();

const specsParsedSpecDocumentRaw = z
  .object({
    document: specsDocumentSnapshotRaw,
    chunks: z.array(specsParsedSpecChunkRaw),
  })
  .strict();

export const SpecsValidationPolicySchema =
  hardenedSchema<Specs.ValidationPolicy>(specsValidationPolicyRaw);
export const SpecsValidationInputSchema = hardenedSchema<Specs.ValidationInput>(
  specsValidationInputRaw,
);
export const SpecsChangeBatchSchema = hardenedSchema<Specs.ChangeBatch>(
  specsChangeBatchRaw,
);
export const SpecsChangeHistorySchema = hardenedSchema<Specs.ChangeHistory>(
  specsChangeHistoryRaw,
);
export const SpecsStorageRoleSchema = hardenedSchema<Specs.StorageRole>(
  specsStorageRoleRaw,
);
export const SpecsStorageKeySchema = hardenedSchema<Specs.StorageKey>(
  specsStorageKeyRaw,
);
export const SpecsStorageEntrySchema = hardenedSchema<Specs.StorageEntry>(
  specsStorageEntryRaw,
);
export const SpecsLayoutViewSchema = hardenedSchema<Specs.LayoutView>(
  specsLayoutViewRaw,
);
export const SpecsStorageSnapshotSchema =
  hardenedSchema<Specs.StorageSnapshot>(specsStorageSnapshotRaw);
export const SpecsProfileStateSchema = hardenedSchema<Specs.ProfileState>(
  specsProfileStateRaw,
);
export const SpecsMutationSnapshotSchema =
  hardenedSchema<Specs.MutationSnapshot>(specsMutationSnapshotRaw);
export const SpecsEvidenceCheckSchema = hardenedSchema<Specs.EvidenceCheck>(
  specsEvidenceCheckRaw,
);
export const SpecsVerifiedEvidenceSnapshotSchema =
  hardenedSchema<Specs.VerifiedEvidenceSnapshot>(specsVerifiedEvidenceSnapshotRaw);
export const SpecsConfirmationSchema = hardenedSchema<Specs.Confirmation>(
  specsConfirmationRaw,
);
export const SpecsRestoreScopeSchema = hardenedSchema<Specs.RestoreScope>(
  specsRestoreScopeRaw,
);
export const SpecsRestorePlanSchema = hardenedSchema<Specs.RestorePlan>(
  specsRestorePlanRaw,
);
export const SpecsProposalSchema = hardenedSchema<Specs.Proposal>(
  specsProposalRaw,
);
export const SpecsTestTargetSchema = hardenedSchema<Specs.TestTarget>(
  specsTestTargetRaw,
);
export const SpecsTestScopeSchema = hardenedSchema<Specs.TestScope>(
  specsTestScopeRaw,
);
export const SpecsArtifactResolutionSchema =
  hardenedSchema<Specs.ArtifactResolution>(specsArtifactResolutionRaw);
export const SpecsParsedSpecChunkSchema =
  hardenedSchema<Specs.ParsedSpecChunk>(specsParsedSpecChunkRaw);
export const SpecsParsedSpecDocumentSchema =
  hardenedSchema<Specs.ParsedSpecDocument>(specsParsedSpecDocumentRaw);

function specsSuccess<T>(data: T): Protocol.Result<T> {
  return { ok: true, data };
}

function specsFailure(
  code: Protocol.ErrorCode,
  error: string,
  field?: string,
): Protocol.Failure {
  return {
    ok: false,
    code,
    error,
    details: {
      issues: [
        {
          code,
          message: error,
          severity: "block",
          ...(field === undefined ? {} : { field }),
        },
      ],
      retryable: false,
      effect: "none",
      recoveryId: null,
    },
  };
}

function parseSpecs<T>(
  schema: z.ZodType<T>,
  value: unknown,
  label: string,
): Protocol.Result<T> {
  try {
    const parsed = schema.safeParse(value);
    if (parsed.success) return specsSuccess(parsed.data);
    const issue = parsed.error.issues[0];
    const location = issue?.path.length ? issue.path.join(".") : label;
    return specsFailure(
      "USAGE_ERROR",
      `${label} is not valid spec-evolution/1 data${
        issue === undefined ? "" : `: ${issue.message}`
      }`,
      location,
    );
  } catch {
    return specsFailure(
      "USAGE_ERROR",
      `${label} could not be inspected safely`,
      label,
    );
  }
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function compareFields(
  left: readonly string[],
  right: readonly string[],
): number {
  const count = Math.max(left.length, right.length);
  for (let index = 0; index < count; index += 1) {
    const compared = compareText(left[index] ?? "", right[index] ?? "");
    if (compared !== 0) return compared;
  }
  return 0;
}

function identityKey(parts: readonly (string | number | null)[]): string {
  return JSON.stringify(parts);
}

function sortUniqueBy<T>(
  items: readonly T[],
  identity: (item: T) => string,
  order: (left: T, right: T) => number,
  label: string,
): Protocol.Result<T[]> {
  const seen = new Set<string>();
  const output: T[] = [];
  for (const item of items) {
    const key = identity(item);
    if (seen.has(key)) {
      return specsFailure(
        "SOURCE_INVALID",
        `${label} contains duplicate identity ${key}`,
        label,
      );
    }
    seen.add(key);
    output.push(item);
  }
  output.sort(order);
  return specsSuccess(output);
}

function sortUniqueStrings(
  items: readonly string[],
  label: string,
): Protocol.Result<string[]> {
  return sortUniqueBy(items, (item) => item, compareText, label);
}

function canonicalJson(value: unknown): Protocol.Result<string> {
  if (value === null) return specsSuccess("null");
  if (typeof value === "string") return specsSuccess(JSON.stringify(value));
  if (typeof value === "boolean") return specsSuccess(value ? "true" : "false");
  if (typeof value === "number") {
    return Number.isFinite(value)
      ? specsSuccess(JSON.stringify(value))
      : specsFailure("SOURCE_INVALID", "canonical data contains a non-finite number");
  }
  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (const item of value) {
      const encoded = canonicalJson(item);
      if (!encoded.ok) return encoded;
      parts.push(encoded.data);
    }
    return specsSuccess(`[${parts.join(",")}]`);
  }
  if (typeof value !== "object" || value === undefined) {
    return specsFailure("SOURCE_INVALID", "canonical data is not JSON-compatible");
  }
  if (value instanceof Uint8Array) {
    return specsFailure(
      "SOURCE_INVALID",
      "raw bytes must be projected to a verified byte descriptor before encoding",
    );
  }
  const parts: string[] = [];
  for (const key of Object.keys(value).sort(compareText)) {
    const encoded = canonicalJson((value as Record<string, unknown>)[key]);
    if (!encoded.ok) return encoded;
    parts.push(`${JSON.stringify(key)}:${encoded.data}`);
  }
  return specsSuccess(`{${parts.join(",")}}`);
}

type SpecsHashDomain =
  | "semantic"
  | "storage"
  | "mutation"
  | "change"
  | "history"
  | "report"
  | "evidence";

function rawSha256(bytes: Uint8Array): Protocol.Sha256 {
  return createHash("sha256").update(bytes).digest("hex");
}

function domainHash(
  domain: SpecsHashDomain,
  projection: unknown,
): Protocol.Result<Protocol.Sha256> {
  const json = canonicalJson(projection);
  if (!json.ok) return json;
  const digest = createHash("sha256")
    .update(Buffer.from(`ait-spec/1/${domain}`, "utf8"))
    .update(Buffer.from([0]))
    .update(Buffer.from(json.data, "utf8"))
    .digest("hex");
  return specsSuccess(digest);
}

function sameVersion(
  left: Protocol.VersionRef,
  right: Protocol.VersionRef,
): boolean {
  return (
    left.kind === right.kind &&
    (left.kind === "baseline" ||
      (right.kind === "version" && left.id === right.id))
  );
}

function versionIdentity(version: Protocol.VersionRef | null): string {
  if (version === null) return "";
  return version.kind === "baseline" ? "baseline" : `version:${version.id}`;
}

function sameProject(
  left: Protocol.ProjectContext,
  right: Protocol.ProjectContext,
): boolean {
  return (
    left.cwd === right.cwd &&
    left.docsRoot === right.docsRoot &&
    left.metaRoot === right.metaRoot
  );
}

function canonicalEdges(
  edges: readonly Specs.Edge[],
  label: string,
): Protocol.Result<Specs.Edge[]> {
  return sortUniqueBy(
    edges,
    (edge) => identityKey([edge.rel, edge.src, edge.dst]),
    (left, right) =>
      compareFields(
        [left.rel, left.src, left.dst],
        [right.rel, right.src, right.dst],
      ),
    label,
  );
}

function canonicalChunks(
  chunks: readonly Specs.Chunk[],
  label: string,
): Protocol.Result<Specs.Chunk[]> {
  return sortUniqueBy(
    chunks,
    (chunk) => chunk.id,
    (left, right) => compareText(left.id, right.id),
    label,
  );
}

function canonicalDocuments(
  documents: readonly Specs.DocumentSnapshot[],
  label: string,
): Protocol.Result<Specs.DocumentSnapshot[]> {
  return sortUniqueBy(
    documents,
    (document) => document.file,
    (left, right) => compareText(left.file, right.file),
    label,
  );
}

function canonicalArtifacts(
  artifacts: readonly Specs.ArtifactBinding[],
  label: string,
): Protocol.Result<Specs.ArtifactBinding[]> {
  return sortUniqueBy(
    artifacts,
    (artifact) => identityKey([artifact.tdd, artifact.owner]),
    (left, right) =>
      compareFields([left.tdd, left.owner], [right.tdd, right.owner]),
    label,
  );
}

function canonicalCoverageRecord(
  coverage: Specs.TestCoverage,
  label: string,
): Protocol.Result<Specs.TestCoverage> {
  const subjects = sortUniqueStrings(coverage.subjects, `${label}.subjects`);
  if (!subjects.ok) return subjects;
  const testTdds = sortUniqueStrings(coverage.testTdds, `${label}.testTdds`);
  if (!testTdds.ok) return testTdds;
  const childTests = sortUniqueStrings(
    coverage.childTests,
    `${label}.childTests`,
  );
  if (!childTests.ok) return childTests;
  const unitTargets = sortUniqueStrings(
    coverage.unitTargets,
    `${label}.unitTargets`,
  );
  if (!unitTargets.ok) return unitTargets;
  const requiredRuns = sortUniqueBy(
    coverage.requiredRuns,
    (run) => run.id,
    (left, right) => compareText(left.id, right.id),
    `${label}.requiredRuns`,
  );
  if (!requiredRuns.ok) return requiredRuns;
  return specsSuccess({
    ...coverage,
    subjects: subjects.data,
    testTdds: testTdds.data,
    childTests: childTests.data,
    unitTargets: unitTargets.data,
    requiredRuns: requiredRuns.data,
  });
}

function canonicalCoverage(
  records: readonly Specs.TestCoverage[],
  label: string,
): Protocol.Result<Specs.TestCoverage[]> {
  const normalized: Specs.TestCoverage[] = [];
  const globalRuns = new Set<string>();
  for (let index = 0; index < records.length; index += 1) {
    const record = canonicalCoverageRecord(records[index]!, `${label}[${index}]`);
    if (!record.ok) return record;
    for (const run of record.data.requiredRuns) {
      if (globalRuns.has(run.id)) {
        return specsFailure(
          "SOURCE_INVALID",
          `${label} contains duplicate required run ${run.id}`,
          label,
        );
      }
      globalRuns.add(run.id);
    }
    normalized.push(record.data);
  }
  return sortUniqueBy(
    normalized,
    (record) => record.test,
    (left, right) => compareText(left.test, right.test),
    label,
  );
}

type InterfaceExport = Specs.Snapshot["interfaceExports"][number];
type DependencyUse = Specs.Snapshot["dependencyUses"][number];

function canonicalInterfaceExports(
  records: readonly InterfaceExport[],
  label: string,
): Protocol.Result<InterfaceExport[]> {
  return sortUniqueBy(
    records,
    (record) => identityKey([record.boundary, record.symbol]),
    (left, right) =>
      compareFields(
        [left.boundary, left.symbol],
        [right.boundary, right.symbol],
      ),
    label,
  );
}

function canonicalDependencyUses(
  records: readonly DependencyUse[],
  label: string,
): Protocol.Result<DependencyUse[]> {
  const normalized: DependencyUse[] = [];
  for (let index = 0; index < records.length; index += 1) {
    const symbols = sortUniqueStrings(records[index]!.symbols, `${label}[${index}].symbols`);
    if (!symbols.ok) return symbols;
    normalized.push({ ...records[index]!, symbols: symbols.data });
  }
  return sortUniqueBy(
    normalized,
    (record) =>
      identityKey([
        record.consumer,
        record.provider,
        record.boundaryConsumer,
        record.boundaryProvider,
      ]),
    (left, right) =>
      compareFields(
        [
          left.consumer,
          left.provider,
          left.boundaryConsumer,
          left.boundaryProvider,
        ],
        [
          right.consumer,
          right.provider,
          right.boundaryConsumer,
          right.boundaryProvider,
        ],
      ),
    label,
  );
}

function canonicalPolicy(
  policy: Specs.ValidationPolicy,
  label: string,
): Protocol.Result<Specs.ValidationPolicy> {
  const scopes: Configuration.ArtifactScope[] = [];
  for (let index = 0; index < policy.configuredPolicy.artifactScopes.length; index += 1) {
    const scope = policy.configuredPolicy.artifactScopes[index]!;
    const exemptPaths = sortUniqueStrings(
      scope.exemptPaths,
      `${label}.configuredPolicy.artifactScopes[${index}].exemptPaths`,
    );
    if (!exemptPaths.ok) return exemptPaths;
    const exemptTestSplits = sortUniqueStrings(
      scope.exemptTestSplits,
      `${label}.configuredPolicy.artifactScopes[${index}].exemptTestSplits`,
    );
    if (!exemptTestSplits.ok) return exemptTestSplits;
    scopes.push({
      ...scope,
      exemptPaths: exemptPaths.data,
      exemptTestSplits: exemptTestSplits.data,
    });
  }
  const sortedScopes = sortUniqueBy(
    scopes,
    (scope) =>
      identityKey([scope.prefix, scope.parentSuffix, scope.enforcement]),
    (left, right) =>
      compareFields(
        [left.prefix, left.parentSuffix, left.enforcement],
        [right.prefix, right.parentSuffix, right.enforcement],
      ),
    `${label}.configuredPolicy.artifactScopes`,
  );
  if (!sortedScopes.ok) return sortedScopes;
  return specsSuccess({
    ...policy,
    configuredPolicy: {
      ...policy.configuredPolicy,
      artifactScopes: sortedScopes.data,
    },
  });
}

function canonicalValidationInput(
  input: Specs.ValidationInput,
  label: string,
): Protocol.Result<Specs.ValidationInput> {
  const required = sortUniqueStrings(input.required, `${label}.required`);
  if (!required.ok) return required;
  const policy = canonicalPolicy(input.policy, `${label}.policy`);
  if (!policy.ok) return policy;
  return specsSuccess({ ...input, required: required.data, policy: policy.data });
}

function decodeUtf8(bytes: Uint8Array, label: string): Protocol.Result<string> {
  try {
    return specsSuccess(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return specsFailure("SOURCE_INVALID", `${label} is not valid UTF-8`, label);
  }
}

function validateDocumentSet(
  documents: readonly Specs.DocumentSnapshot[],
  chunks: readonly Specs.Chunk[],
  label: string,
  expectedVersion?: Protocol.VersionRef,
): Protocol.Result<null> {
  const documentsByFile = new Map<string, Specs.DocumentSnapshot>();
  for (const document of documents) {
    if (documentsByFile.has(document.file)) {
      return specsFailure(
        "SOURCE_INVALID",
        `${label}.documents contains duplicate file ${document.file}`,
        `${label}.documents`,
      );
    }
    if (expectedVersion !== undefined && !sameVersion(document.version, expectedVersion)) {
      return specsFailure(
        "SOURCE_INVALID",
        `${label} document ${document.file} has the wrong version`,
        `${label}.documents`,
      );
    }
    documentsByFile.set(document.file, document);
  }

  const chunksById = new Map<string, Specs.Chunk>();
  for (const chunk of chunks) {
    if (chunksById.has(chunk.id)) {
      return specsFailure(
        "SOURCE_INVALID",
        `${label}.chunks contains duplicate id ${chunk.id}`,
        `${label}.chunks`,
      );
    }
    if (
      chunk.source.chunk !== chunk.id ||
      chunk.source.file !== chunk.file ||
      (expectedVersion !== undefined && !sameVersion(chunk.source.version, expectedVersion))
    ) {
      return specsFailure(
        "SOURCE_INVALID",
        `${label} chunk ${chunk.id} has an inconsistent source`,
        `${label}.chunks`,
      );
    }
    if (!documentsByFile.has(chunk.file)) {
      return specsFailure(
        "SOURCE_MISSING",
        `${label} chunk ${chunk.id} has no complete document snapshot`,
        `${label}.documents`,
      );
    }
    chunksById.set(chunk.id, chunk);
  }

  const rangedChunks = new Set<string>();
  for (const document of documents) {
    const bytes = Buffer.from(document.content, "utf8");
    const roundTrip = decodeUtf8(bytes, `${label}.documents.${document.file}.content`);
    if (!roundTrip.ok) return roundTrip;
    if (roundTrip.data !== document.content) {
      return specsFailure(
        "SOURCE_INVALID",
        `${label} document ${document.file} is not lossless UTF-8 text`,
        `${label}.documents`,
      );
    }
    if (rawSha256(bytes) !== document.sha256) {
      return specsFailure(
        "SOURCE_INVALID",
        `${label} document ${document.file} SHA-256 does not match its bytes`,
        `${label}.documents`,
      );
    }
    if (document.headerEndByte > bytes.byteLength) {
      return specsFailure(
        "SOURCE_INVALID",
        `${label} document ${document.file} headerEndByte is out of range`,
        `${label}.documents`,
      );
    }
    const header = decodeUtf8(
      bytes.subarray(0, document.headerEndByte),
      `${label}.documents.${document.file}.header`,
    );
    if (!header.ok) return header;

    let priorEnd = document.headerEndByte;
    const documentIds = new Set<string>();
    for (let index = 0; index < document.chunks.length; index += 1) {
      const range = document.chunks[index]!;
      if (documentIds.has(range.id) || rangedChunks.has(range.id)) {
        return specsFailure(
          "SOURCE_INVALID",
          `${label} contains duplicate range for chunk ${range.id}`,
          `${label}.documents.${document.file}.chunks`,
        );
      }
      documentIds.add(range.id);
      rangedChunks.add(range.id);
      if (
        range.startByte < priorEnd ||
        range.endByte <= range.startByte ||
        range.endByte > bytes.byteLength
      ) {
        return specsFailure(
          "SOURCE_INVALID",
          `${label} range ${range.id} is out of order or out of bounds`,
          `${label}.documents.${document.file}.chunks[${index}]`,
        );
      }
      const rangeBytes = bytes.subarray(range.startByte, range.endByte);
      if (rawSha256(rangeBytes) !== range.sha256) {
        return specsFailure(
          "SOURCE_INVALID",
          `${label} range ${range.id} SHA-256 does not match its bytes`,
          `${label}.documents.${document.file}.chunks[${index}]`,
        );
      }
      const content = decodeUtf8(
        rangeBytes,
        `${label}.documents.${document.file}.chunks[${index}]`,
      );
      if (!content.ok) return content;
      const prefix = decodeUtf8(
        bytes.subarray(0, range.startByte),
        `${label}.documents.${document.file}.prefix`,
      );
      if (!prefix.ok) return prefix;
      const chunk = chunksById.get(range.id);
      if (
        chunk === undefined ||
        chunk.file !== document.file ||
        !sameVersion(chunk.source.version, document.version) ||
        chunk.content !== content.data ||
        chunk.source.sha256 !== range.sha256 ||
        chunk.startLine !== prefix.data.split("\n").length
      ) {
        return specsFailure(
          "SOURCE_INVALID",
          `${label} range ${range.id} does not match its chunk source`,
          `${label}.documents.${document.file}.chunks[${index}]`,
        );
      }
      priorEnd = range.endByte;
    }
  }

  for (const chunk of chunks) {
    if (!rangedChunks.has(chunk.id)) {
      return specsFailure(
        "SOURCE_MISSING",
        `${label} chunk ${chunk.id} has no byte range`,
        `${label}.documents`,
      );
    }
  }
  return specsSuccess(null);
}

function canonicalNodeFacts(
  facts: readonly Specs.NodeFact[],
  label: string,
): Protocol.Result<Specs.NodeFact[]> {
  return sortUniqueBy(
    facts,
    (fact) => fact.id,
    (left, right) => compareText(left.id, right.id),
    label,
  );
}

function canonicalMigrationDisposition(
  migration: NonNullable<Specs.ChangeSet["migration"]>,
  label: string,
): Protocol.Result<NonNullable<Specs.ChangeSet["migration"]>> {
  const chunks: NonNullable<Specs.ChangeSet["migration"]>["chunks"] = [];
  for (let index = 0; index < migration.chunks.length; index += 1) {
    const targetIds = sortUniqueStrings(
      migration.chunks[index]!.target_ids,
      `${label}.chunks[${index}].target_ids`,
    );
    if (!targetIds.ok) return targetIds;
    chunks.push({ ...migration.chunks[index]!, target_ids: targetIds.data });
  }
  const sortedChunks = sortUniqueBy(
    chunks,
    (item) => item.source_id,
    (left, right) => compareText(left.source_id, right.source_id),
    `${label}.chunks`,
  );
  if (!sortedChunks.ok) return sortedChunks;
  const artifacts = sortUniqueBy(
    migration.artifacts,
    (item) => item.source_path,
    (left, right) => compareText(left.source_path, right.source_path),
    `${label}.artifacts`,
  );
  if (!artifacts.ok) return artifacts;
  const auxiliaryFiles = sortUniqueBy(
    migration.auxiliary_files,
    (item) => item.path,
    (left, right) => compareText(left.path, right.path),
    `${label}.auxiliary_files`,
  );
  if (!auxiliaryFiles.ok) return auxiliaryFiles;
  return specsSuccess({
    ...migration,
    chunks: sortedChunks.data,
    artifacts: artifacts.data,
    auxiliary_files: auxiliaryFiles.data,
  });
}

function canonicalGraphDelta(
  graph: Specs.GraphDelta,
  label: string,
): Protocol.Result<Specs.GraphDelta> {
  const nodesSet = canonicalNodeFacts(graph.nodes.set, `${label}.nodes.set`);
  if (!nodesSet.ok) return nodesSet;
  const nodesRemove = sortUniqueStrings(
    graph.nodes.remove,
    `${label}.nodes.remove`,
  );
  if (!nodesRemove.ok) return nodesRemove;
  const add = canonicalEdges(graph.add, `${label}.add`);
  if (!add.ok) return add;
  const remove = canonicalEdges(graph.remove, `${label}.remove`);
  if (!remove.ok) return remove;
  const artifactSet = canonicalArtifacts(
    graph.artifactBindings.set,
    `${label}.artifactBindings.set`,
  );
  if (!artifactSet.ok) return artifactSet;
  if (new Set(artifactSet.data.map((item) => item.owner)).size !== artifactSet.data.length) {
    return specsFailure(
      "SOURCE_INVALID",
      `${label}.artifactBindings.set contains duplicate owners`,
      `${label}.artifactBindings.set`,
    );
  }
  const artifactRemove = sortUniqueStrings(
    graph.artifactBindings.removeOwners,
    `${label}.artifactBindings.removeOwners`,
  );
  if (!artifactRemove.ok) return artifactRemove;
  const testSet = canonicalCoverage(
    graph.testCoverage.set,
    `${label}.testCoverage.set`,
  );
  if (!testSet.ok) return testSet;
  const testRemove = sortUniqueStrings(
    graph.testCoverage.removeTests,
    `${label}.testCoverage.removeTests`,
  );
  if (!testRemove.ok) return testRemove;

  const exportSet = sortUniqueBy(
    graph.interfaceExports.set,
    (item) => identityKey([item.boundary, item.symbol]),
    (left, right) =>
      compareFields(
        [left.boundary, left.symbol],
        [right.boundary, right.symbol],
      ),
    `${label}.interfaceExports.set`,
  );
  if (!exportSet.ok) return exportSet;
  const exportRemove = sortUniqueBy(
    graph.interfaceExports.remove,
    (item) => identityKey([item.boundary, item.symbol]),
    (left, right) =>
      compareFields(
        [left.boundary, left.symbol],
        [right.boundary, right.symbol],
      ),
    `${label}.interfaceExports.remove`,
  );
  if (!exportRemove.ok) return exportRemove;

  const usesSet = canonicalDependencyUses(
    graph.dependencyUses.set,
    `${label}.dependencyUses.set`,
  );
  if (!usesSet.ok) return usesSet;
  if (
    new Set(
      usesSet.data.map((item) => identityKey([item.consumer, item.provider])),
    ).size !== usesSet.data.length
  ) {
    return specsFailure(
      "SOURCE_INVALID",
      `${label}.dependencyUses.set contains duplicate consumer/provider pairs`,
      `${label}.dependencyUses.set`,
    );
  }
  const usesRemove = sortUniqueBy(
    graph.dependencyUses.remove,
    (item) => identityKey([item.consumer, item.provider, item.symbol]),
    (left, right) =>
      compareFields(
        [left.consumer, left.provider, left.symbol],
        [right.consumer, right.provider, right.symbol],
      ),
    `${label}.dependencyUses.remove`,
  );
  if (!usesRemove.ok) return usesRemove;

  const nodeSetIds = new Set(nodesSet.data.map((item) => item.id));
  if (nodesRemove.data.some((id) => nodeSetIds.has(id))) {
    return specsFailure(
      "SOURCE_INVALID",
      `${label}.nodes sets and removes the same identity`,
      `${label}.nodes`,
    );
  }
  const addedEdges = new Set(
    add.data.map((edge) => identityKey([edge.rel, edge.src, edge.dst])),
  );
  if (
    remove.data.some((edge) =>
      addedEdges.has(identityKey([edge.rel, edge.src, edge.dst])),
    )
  ) {
    return specsFailure(
      "SOURCE_INVALID",
      `${label} adds and removes the same edge`,
      label,
    );
  }
  const setOwners = new Set(artifactSet.data.map((item) => item.owner));
  if (artifactRemove.data.some((owner) => setOwners.has(owner))) {
    return specsFailure(
      "SOURCE_INVALID",
      `${label}.artifactBindings sets and removes the same owner`,
      `${label}.artifactBindings`,
    );
  }
  const setTests = new Set(testSet.data.map((item) => item.test));
  if (testRemove.data.some((test) => setTests.has(test))) {
    return specsFailure(
      "SOURCE_INVALID",
      `${label}.testCoverage sets and removes the same TEST`,
      `${label}.testCoverage`,
    );
  }
  const setExports = new Set(
    exportSet.data.map((item) => identityKey([item.boundary, item.symbol])),
  );
  if (
    exportRemove.data.some((item) =>
      setExports.has(identityKey([item.boundary, item.symbol])),
    )
  ) {
    return specsFailure(
      "SOURCE_INVALID",
      `${label}.interfaceExports sets and removes the same export`,
      `${label}.interfaceExports`,
    );
  }
  const setUsePairs = new Set(
    usesSet.data.map((item) => identityKey([item.consumer, item.provider])),
  );
  if (
    usesRemove.data.some((item) =>
      setUsePairs.has(identityKey([item.consumer, item.provider])),
    )
  ) {
    return specsFailure(
      "SOURCE_INVALID",
      `${label}.dependencyUses replaces and removes the same dependency pair`,
      `${label}.dependencyUses`,
    );
  }

  return specsSuccess({
    nodes: { set: nodesSet.data, remove: nodesRemove.data },
    add: add.data,
    remove: remove.data,
    artifactBindings: {
      set: artifactSet.data,
      removeOwners: artifactRemove.data,
    },
    testCoverage: { set: testSet.data, removeTests: testRemove.data },
    interfaceExports: { set: exportSet.data, remove: exportRemove.data },
    dependencyUses: { set: usesSet.data, remove: usesRemove.data },
  });
}

function canonicalChangeSet(
  changes: Specs.ChangeSet,
  label: string,
): Protocol.Result<Specs.ChangeSet> {
  const decisionIds = new Set<string>();
  for (const decision of changes.decisions) {
    if (decisionIds.has(decision.id)) {
      return specsFailure(
        "SOURCE_INVALID",
        `${label}.decisions contains duplicate id ${decision.id}`,
        `${label}.decisions`,
      );
    }
    decisionIds.add(decision.id);
  }
  const graph = canonicalGraphDelta(changes.graph, `${label}.graph`);
  if (!graph.ok) return graph;
  if (changes.migration === undefined) {
    return specsSuccess({ decisions: changes.decisions, graph: graph.data });
  }
  const migration = canonicalMigrationDisposition(
    changes.migration,
    `${label}.migration`,
  );
  if (!migration.ok) return migration;
  return specsSuccess({
    decisions: changes.decisions,
    graph: graph.data,
    migration: migration.data,
  });
}

function canonicalRetiringSlice(
  slice: Specs.RetiringSlice,
  label: string,
): Protocol.Result<Record<string, unknown>> {
  const documentsValid = validateDocumentSet(
    slice.documents,
    slice.chunks,
    label,
  );
  if (!documentsValid.ok) return documentsValid;
  const roots = sortUniqueStrings(slice.roots, `${label}.roots`);
  if (!roots.ok) return roots;
  const chunks = canonicalChunks(slice.chunks, `${label}.chunks`);
  if (!chunks.ok) return chunks;
  const documents = canonicalDocuments(slice.documents, `${label}.documents`);
  if (!documents.ok) return documents;
  const edges = canonicalEdges(slice.edges, `${label}.edges`);
  if (!edges.ok) return edges;
  const artifacts = canonicalArtifacts(slice.artifacts, `${label}.artifacts`);
  if (!artifacts.ok) return artifacts;
  const coverage = canonicalCoverage(
    slice.testCoverage,
    `${label}.testCoverage`,
  );
  if (!coverage.ok) return coverage;
  const exports = canonicalInterfaceExports(
    slice.interfaceExports,
    `${label}.interfaceExports`,
  );
  if (!exports.ok) return exports;
  const uses = canonicalDependencyUses(
    slice.dependencyUses,
    `${label}.dependencyUses`,
  );
  if (!uses.ok) return uses;
  const obligations = sortUniqueBy(
    slice.obligations,
    (item) => identityKey([item.owner, item.target]),
    (left, right) =>
      compareFields([left.owner, left.target], [right.owner, right.target]),
    `${label}.obligations`,
  );
  if (!obligations.ok) return obligations;
  return specsSuccess({
    ...slice,
    roots: roots.data,
    chunks: chunks.data,
    documents: documents.data,
    edges: edges.data,
    artifacts: artifacts.data,
    testCoverage: coverage.data,
    interfaceExports: exports.data,
    dependencyUses: uses.data,
    obligations: obligations.data,
  });
}

function semanticProjection(
  snapshot: Omit<Specs.Snapshot, "revision">,
): Protocol.Result<Record<string, unknown>> {
  const parsed = parseSpecs(
    hardenedSchema<Omit<Specs.Snapshot, "revision">>(
      specsSnapshotWithoutRevisionRaw,
    ),
    snapshot,
    "snapshot",
  );
  if (!parsed.ok) return parsed;
  const value = parsed.data;
  const documentsValid = validateDocumentSet(
    value.documents,
    value.chunks,
    "snapshot",
    value.version,
  );
  if (!documentsValid.ok) return documentsValid;

  const chunks = canonicalChunks(value.chunks, "snapshot.chunks");
  if (!chunks.ok) return chunks;
  const documents = canonicalDocuments(value.documents, "snapshot.documents");
  if (!documents.ok) return documents;
  const edges = canonicalEdges(value.edges, "snapshot.edges");
  if (!edges.ok) return edges;
  const artifacts = canonicalArtifacts(value.artifacts, "snapshot.artifacts");
  if (!artifacts.ok) return artifacts;
  const coverage = canonicalCoverage(
    value.testCoverage,
    "snapshot.testCoverage",
  );
  if (!coverage.ok) return coverage;
  const exports = canonicalInterfaceExports(
    value.interfaceExports,
    "snapshot.interfaceExports",
  );
  if (!exports.ok) return exports;
  const uses = canonicalDependencyUses(
    value.dependencyUses,
    "snapshot.dependencyUses",
  );
  if (!uses.ok) return uses;

  const retiring = sortUniqueBy(
    value.retiring,
    (slice) => slice.id,
    (left, right) => compareText(left.id, right.id),
    "snapshot.retiring",
  );
  if (!retiring.ok) return retiring;
  const projectedRetiring: Record<string, unknown>[] = [];
  for (let index = 0; index < retiring.data.length; index += 1) {
    const projected = canonicalRetiringSlice(
      retiring.data[index]!,
      `snapshot.retiring[${index}]`,
    );
    if (!projected.ok) return projected;
    projectedRetiring.push(projected.data);
  }

  let migration: Record<string, unknown> | undefined;
  if (value.migration !== undefined) {
    const sourceDocumentsValid = validateDocumentSet(
      value.migration.sourceDocuments,
      value.migration.sourceChunks,
      "snapshot.migration.source",
    );
    if (!sourceDocumentsValid.ok) return sourceDocumentsValid;
    const sourceChunks = canonicalChunks(
      value.migration.sourceChunks,
      "snapshot.migration.sourceChunks",
    );
    if (!sourceChunks.ok) return sourceChunks;
    const sourceDocuments = canonicalDocuments(
      value.migration.sourceDocuments,
      "snapshot.migration.sourceDocuments",
    );
    if (!sourceDocuments.ok) return sourceDocuments;
    const sourceEdges = canonicalEdges(
      value.migration.sourceEdges,
      "snapshot.migration.sourceEdges",
    );
    if (!sourceEdges.ok) return sourceEdges;
    const sourceCoverage = canonicalCoverage(
      value.migration.sourceTestCoverage,
      "snapshot.migration.sourceTestCoverage",
    );
    if (!sourceCoverage.ok) return sourceCoverage;
    const sourceExports = canonicalInterfaceExports(
      value.migration.sourceInterfaceExports,
      "snapshot.migration.sourceInterfaceExports",
    );
    if (!sourceExports.ok) return sourceExports;
    const sourceUses = canonicalDependencyUses(
      value.migration.sourceDependencyUses,
      "snapshot.migration.sourceDependencyUses",
    );
    if (!sourceUses.ok) return sourceUses;
    const migrationArtifacts = sortUniqueBy(
      value.migration.artifacts,
      (item) => item.path,
      (left, right) => compareText(left.path, right.path),
      "snapshot.migration.artifacts",
    );
    if (!migrationArtifacts.ok) return migrationArtifacts;
    const auxiliaryFiles = sortUniqueBy(
      value.migration.auxiliaryFiles,
      (item) => item.path,
      (left, right) => compareText(left.path, right.path),
      "snapshot.migration.auxiliaryFiles",
    );
    if (!auxiliaryFiles.ok) return auxiliaryFiles;
    const dispositions = canonicalMigrationDisposition(
      value.migration.dispositions,
      "snapshot.migration.dispositions",
    );
    if (!dispositions.ok) return dispositions;
    const expectedArtifacts = sortUniqueBy(
      value.migration.expectedArtifacts,
      (item) => item.path,
      (left, right) => compareText(left.path, right.path),
      "snapshot.migration.expectedArtifacts",
    );
    if (!expectedArtifacts.ok) return expectedArtifacts;
    const artifactStates = sortUniqueBy(
      value.migration.artifactStates,
      (item) => item.sourcePath,
      (left, right) => compareText(left.sourcePath, right.sourcePath),
      "snapshot.migration.artifactStates",
    );
    if (!artifactStates.ok) return artifactStates;
    const authorizedEffects: typeof value.migration.authorizedEffects = [];
    for (
      let index = 0;
      index < value.migration.authorizedEffects.length;
      index += 1
    ) {
      const effect = value.migration.authorizedEffects[index]!;
      const paths = sortUniqueStrings(
        effect.paths,
        `snapshot.migration.authorizedEffects[${index}].paths`,
      );
      if (!paths.ok) return paths;
      authorizedEffects.push({ ...effect, paths: paths.data });
    }
    migration = {
      ...value.migration,
      sourceChunks: sourceChunks.data,
      sourceDocuments: sourceDocuments.data,
      sourceEdges: sourceEdges.data,
      sourceTestCoverage: sourceCoverage.data,
      sourceInterfaceExports: sourceExports.data,
      sourceDependencyUses: sourceUses.data,
      artifacts: migrationArtifacts.data,
      auxiliaryFiles: auxiliaryFiles.data,
      dispositions: dispositions.data,
      expectedArtifacts: expectedArtifacts.data,
      artifactStates: artifactStates.data,
      // Effects remain in actual execution order; each finite path scope is a set.
      authorizedEffects,
    };
  }

  return specsSuccess({
    profile: value.profile,
    version: value.version,
    chunks: chunks.data,
    edges: edges.data,
    documents: documents.data,
    artifacts: artifacts.data,
    testCoverage: coverage.data,
    ...(migration === undefined ? {} : { migration }),
    interfaceExports: exports.data,
    dependencyUses: uses.data,
    retiring: projectedRetiring,
  });
}

export function hashSnapshot(
  snapshot: Omit<Specs.Snapshot, "revision">,
): Protocol.Result<Specs.SemanticRevision> {
  const projection = semanticProjection(snapshot);
  return projection.ok ? domainHash("semantic", projection.data) : projection;
}

function storageProjection(
  storage: Omit<Specs.StorageSnapshot, "fingerprint">,
): Protocol.Result<Record<string, unknown>> {
  const parsed = parseSpecs(
    hardenedSchema<Omit<Specs.StorageSnapshot, "fingerprint">>(
      specsStorageSnapshotWithoutFingerprintRaw,
    ),
    storage,
    "storage",
  );
  if (!parsed.ok) return parsed;
  const value = parsed.data;
  const completeRoots = sortUniqueBy(
    value.completeRoots,
    (root) => identityKey([versionIdentity(root.version), root.role, root.root]),
    (left, right) =>
      compareFields(
        [versionIdentity(left.version), left.role, left.root],
        [versionIdentity(right.version), right.role, right.root],
      ),
    "storage.completeRoots",
  );
  if (!completeRoots.ok) return completeRoots;
  const projectedRoots: Record<string, unknown>[] = [];
  for (let index = 0; index < completeRoots.data.length; index += 1) {
    const root = completeRoots.data[index]!;
    const filePaths = sortUniqueStrings(
      root.filePaths,
      `storage.completeRoots[${index}].filePaths`,
    );
    if (!filePaths.ok) return filePaths;
    projectedRoots.push({ ...root, filePaths: filePaths.data });
  }

  const entries = sortUniqueBy(
    value.entries,
    (entry) => entry.path,
    (left, right) => compareText(left.path, right.path),
    "storage.entries",
  );
  if (!entries.ok) return entries;
  const projectedEntries: Record<string, unknown>[] = [];
  for (const entry of entries.data) {
    if (entry.state === "absent") {
      projectedEntries.push(entry);
      continue;
    }
    const actualSha256 = rawSha256(entry.bytes);
    if (actualSha256 !== entry.sha256) {
      return specsFailure(
        "SOURCE_INVALID",
        `storage entry ${entry.path} SHA-256 does not match its bytes`,
        "storage.entries",
      );
    }
    projectedEntries.push({
      path: entry.path,
      key: entry.key,
      state: entry.state,
      bytes: {
        $bytes: { sha256: entry.sha256, length: entry.bytes.byteLength },
      },
    });
  }
  return specsSuccess({
    protocol: value.protocol,
    layout: value.layout,
    completeRoots: projectedRoots,
    entries: projectedEntries,
  });
}

export function hashStorage(
  storage: Omit<Specs.StorageSnapshot, "fingerprint">,
): Protocol.Result<Specs.StorageFingerprint> {
  const projection = storageProjection(storage);
  return projection.ok ? domainHash("storage", projection.data) : projection;
}

function canonicalHistory(
  history: Specs.ChangeHistory | null,
  label: string,
): Protocol.Result<Record<string, unknown> | null> {
  if (history === null) return specsSuccess(null);
  const parsed = parseSpecs(SpecsChangeHistorySchema, history, label);
  if (!parsed.ok) return parsed;
  const batches: Record<string, unknown>[] = [];
  const ids = new Set<string>();
  for (let index = 0; index < parsed.data.batches.length; index += 1) {
    const batch = parsed.data.batches[index]!;
    if (ids.has(batch.id)) {
      return specsFailure(
        "SOURCE_INVALID",
        `${label}.batches contains duplicate id ${batch.id}`,
        `${label}.batches`,
      );
    }
    ids.add(batch.id);
    const changes = canonicalChangeSet(batch.changes, `${label}.batches[${index}].changes`);
    if (!changes.ok) return changes;
    const validation = canonicalValidationInput(
      batch.validation,
      `${label}.batches[${index}].validation`,
    );
    if (!validation.ok) return validation;
    const withoutId = {
      baseRevision: batch.baseRevision,
      changes: changes.data,
      validation: validation.data,
      candidateSemanticRevision: batch.candidateSemanticRevision,
      reportFingerprint: batch.reportFingerprint,
    };
    const expected = domainHash("change", withoutId);
    if (!expected.ok) return expected;
    if (batch.id !== `chg-${expected.data}`) {
      return specsFailure(
        "SOURCE_INVALID",
        `${label}.batches[${index}] id does not match its change hash`,
        `${label}.batches[${index}].id`,
      );
    }
    batches.push({ id: batch.id, ...withoutId });
  }
  return specsSuccess({
    protocol: parsed.data.protocol,
    basedOnRevision: parsed.data.basedOnRevision,
    batches,
  });
}

export function hashChangeBatch(
  batch: Omit<Specs.ChangeBatch, "id">,
): Protocol.Result<Protocol.Sha256> {
  const parsed = parseSpecs(
    hardenedSchema<Omit<Specs.ChangeBatch, "id">>(
      specsChangeBatchWithoutIdRaw,
    ),
    batch,
    "changeBatch",
  );
  if (!parsed.ok) return parsed;
  const changes = canonicalChangeSet(parsed.data.changes, "changeBatch.changes");
  if (!changes.ok) return changes;
  const validation = canonicalValidationInput(
    parsed.data.validation,
    "changeBatch.validation",
  );
  if (!validation.ok) return validation;
  return domainHash("change", {
    baseRevision: parsed.data.baseRevision,
    changes: changes.data,
    validation: validation.data,
    candidateSemanticRevision: parsed.data.candidateSemanticRevision,
    reportFingerprint: parsed.data.reportFingerprint,
  });
}

export function hashHistory(
  history: Specs.ChangeHistory | null,
): Protocol.Result<Specs.HistoryFingerprint> {
  const projection = canonicalHistory(history, "history");
  return projection.ok ? domainHash("history", projection.data) : projection;
}

export function hashMutation(
  snapshot: Omit<Specs.MutationSnapshot, "revision">,
): Protocol.Result<Specs.MutationRevision> {
  const parsed = parseSpecs(
    hardenedSchema<Omit<Specs.MutationSnapshot, "revision">>(
      specsMutationSnapshotWithoutRevisionRaw,
    ),
    snapshot,
    "mutation",
  );
  if (!parsed.ok) return parsed;
  const semantic = hashSnapshot((({ revision: _revision, ...rest }) => rest)(parsed.data.semantic));
  if (!semantic.ok) return semantic;
  if (semantic.data !== parsed.data.semantic.revision) {
    return specsFailure(
      "SOURCE_INVALID",
      "mutation semantic revision does not match semantic content",
      "mutation.semantic.revision",
    );
  }
  const storage = hashStorage(
    (({ fingerprint: _fingerprint, ...rest }) => rest)(parsed.data.storage),
  );
  if (!storage.ok) return storage;
  if (storage.data !== parsed.data.storage.fingerprint) {
    return specsFailure(
      "SOURCE_INVALID",
      "mutation storage fingerprint does not match storage content",
      "mutation.storage.fingerprint",
    );
  }
  const history = hashHistory(parsed.data.history);
  if (!history.ok) return history;
  const policy = canonicalPolicy(parsed.data.policy, "mutation.policy");
  if (!policy.ok) return policy;
  return domainHash("mutation", {
    semanticRevision: parsed.data.semantic.revision,
    storageFingerprint: parsed.data.storage.fingerprint,
    policy: policy.data,
    profileState: parsed.data.profileState,
    historyFingerprint: history.data,
  });
}

function compareIssues(left: Protocol.Issue, right: Protocol.Issue): number {
  const prefix = compareFields(
    [
      left.severity,
      left.code,
      left.file ?? "",
      left.chunk ?? "",
      left.field ?? "",
    ],
    [
      right.severity,
      right.code,
      right.file ?? "",
      right.chunk ?? "",
      right.field ?? "",
    ],
  );
  if (prefix !== 0) return prefix;
  if (left.line === undefined && right.line !== undefined) return -1;
  if (left.line !== undefined && right.line === undefined) return 1;
  if (left.line !== undefined && right.line !== undefined && left.line !== right.line) {
    return left.line - right.line;
  }
  return compareText(left.message, right.message);
}

export function hashReport(input: {
  candidateRevision: Specs.SemanticRevision;
  validation: Specs.ValidationInput;
  issues: Protocol.Issue[];
}): Protocol.Result<Specs.ReportFingerprint> {
  const raw = z
    .object({
      candidateRevision: specsSha256,
      validation: specsValidationInputRaw,
      issues: z.array(specsIssueRaw),
    })
    .strict();
  const parsed = parseSpecs(
    hardenedSchema<{
      candidateRevision: Specs.SemanticRevision;
      validation: Specs.ValidationInput;
      issues: Protocol.Issue[];
    }>(raw),
    input,
    "report",
  );
  if (!parsed.ok) return parsed;
  const validation = canonicalValidationInput(
    parsed.data.validation,
    "report.validation",
  );
  if (!validation.ok) return validation;
  const issues = [...parsed.data.issues].sort(compareIssues);
  return domainHash("report", {
    candidateRevision: parsed.data.candidateRevision,
    validation: validation.data,
    issues,
  });
}

export function hashEvidence(
  evidence: Omit<Specs.VerifiedEvidenceSnapshot, "fingerprint">,
): Protocol.Result<Specs.EvidenceFingerprint> {
  const parsed = parseSpecs(
    hardenedSchema<Omit<Specs.VerifiedEvidenceSnapshot, "fingerprint">>(
      specsVerifiedEvidenceWithoutFingerprintRaw,
    ),
    evidence,
    "evidence",
  );
  if (!parsed.ok) return parsed;
  const checks: Specs.EvidenceCheck[] = [];
  for (let index = 0; index < parsed.data.checks.length; index += 1) {
    const check = parsed.data.checks[index]!;
    const subjects = sortUniqueStrings(
      check.subjects,
      `evidence.checks[${index}].subjects`,
    );
    if (!subjects.ok) return subjects;
    const targets = sortUniqueStrings(
      check.targets,
      `evidence.checks[${index}].targets`,
    );
    if (!targets.ok) return targets;
    checks.push({ ...check, subjects: subjects.data, targets: targets.data });
  }
  const sorted = sortUniqueBy(
    checks,
    (check) => identityKey([check.kind, check.id]),
    (left, right) => compareFields([left.kind, left.id], [right.kind, right.id]),
    "evidence.checks",
  );
  if (!sorted.ok) return sorted;
  return domainHash("evidence", {
    protocol: parsed.data.protocol,
    semanticRevision: parsed.data.semanticRevision,
    policyFingerprint: parsed.data.policyFingerprint,
    checks: sorted.data,
  });
}

type CanonicalGraphFile = {
  schema: "ait-specgraph/1";
  nodes: Specs.NodeFact[];
  edges: Specs.Edge[];
  artifacts: Specs.ArtifactBinding[];
  testCoverage: Specs.TestCoverage[];
  interfaceExports: Specs.Snapshot["interfaceExports"];
  dependencyUses: Specs.Snapshot["dependencyUses"];
};

type CanonicalIndexFile = {
  schema: "ait-spec-index/1";
  documents: { file: Protocol.SpecFile; sha256: Protocol.Sha256 }[];
  chunks: {
    id: Protocol.ChunkId;
    file: Protocol.SpecFile;
    title: string;
    summary: string | null;
    startLine: number;
    range: Specs.ChunkRange;
  }[];
};

type CanonicalProfileFile = {
  schema: "ait-project-profile/1";
  profile: "spec-evolution/1";
  basedOnVersion: Protocol.VersionId | null;
};

const specsGraphFileRaw = z
  .object({
    schema: z.literal("ait-specgraph/1"),
    nodes: z.array(specsNodeFactRaw),
    edges: z.array(specsEdgeRaw),
    artifacts: z.array(specsArtifactBindingRaw),
    testCoverage: z.array(specsTestCoverageRaw),
    interfaceExports: z.array(specsInterfaceExportRaw),
    dependencyUses: z.array(specsDependencyUseRaw),
  })
  .strict();

const specsIndexFileRaw = z
  .object({
    schema: z.literal("ait-spec-index/1"),
    documents: z.array(
      z
        .object({ file: specsNonEmptyString, sha256: specsSha256 })
        .strict(),
    ),
    chunks: z.array(
      z
        .object({
          id: specsNonEmptyString,
          file: specsNonEmptyString,
          title: specsNonEmptyString,
          summary: z.string().nullable(),
          startLine: specsPositiveInteger,
          range: specsChunkRangeRaw,
        })
        .strict(),
    ),
  })
  .strict();

const specsHistoryFileRaw = z
  .object({
    schema: z.literal("ait-spec-history/1"),
    history: specsChangeHistoryRaw,
  })
  .strict();

const specsMigrationFileRaw = z
  .object({
    schema: z.literal("spec-migration/1"),
    state: specsSnapshotMigrationRaw,
  })
  .strict();

const specsRetiringFileRaw = z
  .object({
    schema: z.literal("ait-spec-retiring/1"),
    slices: z.array(specsRetiringSliceRaw),
  })
  .strict();

const specsProfileFileRaw = z
  .object({
    schema: z.literal("ait-project-profile/1"),
    profile: z.literal("spec-evolution/1"),
    basedOnVersion: specsVersionId.nullable(),
  })
  .strict();

function canonicalGraphFile(
  snapshot: Specs.Snapshot,
): Protocol.Result<CanonicalGraphFile> {
  const nodes = canonicalNodeFacts(
    snapshot.chunks.map(({ id, file, layer, containingChunk, role }) => ({
      id,
      file,
      layer,
      containingChunk,
      role,
    })),
    "graph.nodes",
  );
  if (!nodes.ok) return nodes;
  const edges = canonicalEdges(snapshot.edges, "graph.edges");
  if (!edges.ok) return edges;
  const artifacts = canonicalArtifacts(snapshot.artifacts, "graph.artifacts");
  if (!artifacts.ok) return artifacts;
  const testCoverage = canonicalCoverage(
    snapshot.testCoverage,
    "graph.testCoverage",
  );
  if (!testCoverage.ok) return testCoverage;
  const interfaceExports = canonicalInterfaceExports(
    snapshot.interfaceExports,
    "graph.interfaceExports",
  );
  if (!interfaceExports.ok) return interfaceExports;
  const dependencyUses = canonicalDependencyUses(
    snapshot.dependencyUses,
    "graph.dependencyUses",
  );
  if (!dependencyUses.ok) return dependencyUses;
  return specsSuccess({
    schema: "ait-specgraph/1",
    nodes: nodes.data,
    edges: edges.data,
    artifacts: artifacts.data,
    testCoverage: testCoverage.data,
    interfaceExports: interfaceExports.data,
    dependencyUses: dependencyUses.data,
  });
}

function canonicalIndexFile(
  snapshot: Specs.Snapshot,
): Protocol.Result<CanonicalIndexFile> {
  const valid = validateDocumentSet(
    snapshot.documents,
    snapshot.chunks,
    "index",
    snapshot.version,
  );
  if (!valid.ok) return valid;
  const documents = canonicalDocuments(snapshot.documents, "index.documents");
  if (!documents.ok) return documents;
  const chunks = canonicalChunks(snapshot.chunks, "index.chunks");
  if (!chunks.ok) return chunks;
  const ranges = new Map<string, Specs.ChunkRange>();
  for (const document of snapshot.documents) {
    for (const range of document.chunks) ranges.set(range.id, range);
  }
  return specsSuccess({
    schema: "ait-spec-index/1",
    documents: documents.data.map(({ file, sha256 }) => ({ file, sha256 })),
    chunks: chunks.data.map((chunk) => ({
      id: chunk.id,
      file: chunk.file,
      title: chunk.title,
      summary: chunk.summary,
      startLine: chunk.startLine,
      range: ranges.get(chunk.id)!,
    })),
  });
}

function encodeCanonicalFile(value: unknown): Protocol.Result<Uint8Array> {
  const encoded = canonicalJson(value);
  return encoded.ok
    ? specsSuccess(new Uint8Array(Buffer.from(`${encoded.data}\n`, "utf8")))
    : encoded;
}

function decodeStrictJsonFile<T>(
  entry: Extract<Specs.StorageEntry, { state: "loaded" }>,
  schema: z.ZodType<T>,
  label: string,
): Protocol.Result<T> {
  if (rawSha256(entry.bytes) !== entry.sha256) {
    return specsFailure(
      "SOURCE_INVALID",
      `${label} raw SHA-256 does not match its captured bytes`,
      label,
    );
  }
  const decoded = decodeUtf8(entry.bytes, label);
  if (!decoded.ok) return decoded;
  if (!decoded.data.endsWith("\n") || decoded.data.endsWith("\n\n")) {
    return specsFailure(
      "SOURCE_INVALID",
      `${label} must be UTF-8 JSON followed by exactly one LF`,
      label,
    );
  }
  let value: unknown;
  try {
    value = JSON.parse(decoded.data.slice(0, -1));
  } catch {
    return specsFailure(
      "SOURCE_INVALID",
      `${label} is not a valid JSON record`,
      label,
    );
  }
  const parsed = parseSpecs(schema, value, label);
  if (!parsed.ok) {
    return specsFailure(
      "SOURCE_INVALID",
      `${label} does not match its strict storage envelope`,
      label,
    );
  }
  return parsed;
}

function compareCanonicalFile(
  entry: Extract<Specs.StorageEntry, { state: "loaded" }>,
  parsedProjection: unknown,
  expectedProjection: unknown,
  label: string,
): Protocol.Result<null> {
  const parsed = canonicalJson(parsedProjection);
  if (!parsed.ok) return parsed;
  const expected = canonicalJson(expectedProjection);
  if (!expected.ok) return expected;
  if (parsed.data !== expected.data) {
    return specsFailure(
      "SOURCE_INVALID",
      `${label} does not agree with the captured semantic prestate`,
      label,
    );
  }
  const expectedBytes = encodeCanonicalFile(expectedProjection);
  if (!expectedBytes.ok) return expectedBytes;
  if (!bytesEqual(entry.bytes, expectedBytes.data)) {
    return specsFailure(
      "SOURCE_INVALID",
      `${label} is not encoded with the canonical storage codec`,
      label,
    );
  }
  return specsSuccess(null);
}

function canonicalGraphEnvelope(
  value: CanonicalGraphFile,
  label: string,
): Protocol.Result<CanonicalGraphFile> {
  const nodes = canonicalNodeFacts(value.nodes, `${label}.nodes`);
  if (!nodes.ok) return nodes;
  const edges = canonicalEdges(value.edges, `${label}.edges`);
  if (!edges.ok) return edges;
  const artifacts = canonicalArtifacts(value.artifacts, `${label}.artifacts`);
  if (!artifacts.ok) return artifacts;
  const testCoverage = canonicalCoverage(
    value.testCoverage,
    `${label}.testCoverage`,
  );
  if (!testCoverage.ok) return testCoverage;
  const interfaceExports = canonicalInterfaceExports(
    value.interfaceExports,
    `${label}.interfaceExports`,
  );
  if (!interfaceExports.ok) return interfaceExports;
  const dependencyUses = canonicalDependencyUses(
    value.dependencyUses,
    `${label}.dependencyUses`,
  );
  if (!dependencyUses.ok) return dependencyUses;
  return specsSuccess({
    schema: "ait-specgraph/1",
    nodes: nodes.data,
    edges: edges.data,
    artifacts: artifacts.data,
    testCoverage: testCoverage.data,
    interfaceExports: interfaceExports.data,
    dependencyUses: dependencyUses.data,
  });
}

function canonicalIndexEnvelope(
  value: CanonicalIndexFile,
  label: string,
): Protocol.Result<CanonicalIndexFile> {
  const documents = sortUniqueBy(
    value.documents,
    (document) => document.file,
    (left, right) => compareText(left.file, right.file),
    `${label}.documents`,
  );
  if (!documents.ok) return documents;
  const chunks = sortUniqueBy(
    value.chunks,
    (chunk) => chunk.id,
    (left, right) => compareText(left.id, right.id),
    `${label}.chunks`,
  );
  if (!chunks.ok) return chunks;
  return specsSuccess({
    schema: "ait-spec-index/1",
    documents: documents.data,
    chunks: chunks.data,
  });
}

function canonicalRetiringEnvelope(
  value: { schema: "ait-spec-retiring/1"; slices: Specs.RetiringSlice[] },
  label: string,
): Protocol.Result<{ schema: "ait-spec-retiring/1"; slices: Record<string, unknown>[] }> {
  const slices = sortUniqueBy(
    value.slices,
    (slice) => slice.id,
    (left, right) => compareText(left.id, right.id),
    `${label}.slices`,
  );
  if (!slices.ok) return slices;
  const projected: Record<string, unknown>[] = [];
  for (let index = 0; index < slices.data.length; index += 1) {
    const slice = canonicalRetiringSlice(
      slices.data[index]!,
      `${label}.slices[${index}]`,
    );
    if (!slice.ok) return slice;
    projected.push(slice.data);
  }
  return specsSuccess({ schema: "ait-spec-retiring/1", slices: projected });
}

function isExplicitInitializedEmpty(snapshot: Specs.Snapshot): boolean {
  return (
    snapshot.chunks.length === 0 &&
    snapshot.edges.length === 0 &&
    snapshot.documents.length === 0 &&
    snapshot.artifacts.length === 0 &&
    snapshot.testCoverage.length === 0 &&
    snapshot.migration === undefined &&
    snapshot.interfaceExports.length === 0 &&
    snapshot.dependencyUses.length === 0 &&
    snapshot.retiring.length === 0
  );
}

function requireLoadedEntry(
  entry: Specs.StorageEntry | undefined,
  label: string,
): Protocol.Result<Extract<Specs.StorageEntry, { state: "loaded" }>> {
  if (entry === undefined || entry.state !== "loaded") {
    return specsFailure(
      "SOURCE_INVALID",
      `${label} is required and must be loaded`,
      label,
    );
  }
  return specsSuccess(entry);
}

function expectedLayout(
  version: Protocol.VersionRef,
  migration: boolean,
): Specs.LayoutView {
  if (version.kind === "baseline") {
    return {
      version,
      documentsRoot: "project-docs/docs",
      graphPath: "project-docs/.meta/specgraph.yaml",
      indexPath: "project-docs/.meta/chunks-index.yaml",
      historyPath: null,
      migrationPath: null,
      retiringPath: "project-docs/.meta/spec-retiring/baseline.json",
    };
  }
  return {
    version,
    documentsRoot: `project-docs/versions/${version.id}`,
    graphPath: `project-docs/.meta/specgraph-${version.id}.yaml`,
    indexPath: `project-docs/.meta/chunks-index-${version.id}.yaml`,
    historyPath: `project-docs/.meta/spec-history/${version.id}.json`,
    migrationPath: migration
      ? `project-docs/.meta/spec-migration/${version.id}.json`
      : null,
    retiringPath: `project-docs/.meta/spec-retiring/${version.id}.json`,
  };
}

function layoutMatches(
  actual: Specs.LayoutView,
  expected: Specs.LayoutView,
): boolean {
  return (
    sameVersion(actual.version, expected.version) &&
    actual.documentsRoot === expected.documentsRoot &&
    actual.graphPath === expected.graphPath &&
    actual.indexPath === expected.indexPath &&
    actual.historyPath === expected.historyPath &&
    actual.migrationPath === expected.migrationPath &&
    actual.retiringPath === expected.retiringPath
  );
}

function documentStoragePath(
  version: Protocol.VersionRef,
  file: Protocol.SpecFile,
): Protocol.ProjectPath {
  return version.kind === "baseline"
    ? `project-docs/docs/${file}`
    : `project-docs/versions/${version.id}/${file}`;
}

function isCanonicalProjectPath(value: string): boolean {
  return (
    value.length > 0 &&
    !value.includes("\0") &&
    !value.includes("\\") &&
    !value.startsWith("/") &&
    !/^[a-z]:/i.test(value) &&
    value.split("/").every((part) => part !== "" && part !== "." && part !== "..")
  );
}

function isCanonicalSpecFile(value: string): boolean {
  if (!isCanonicalProjectPath(value) || !value.endsWith(".md")) return false;
  const segments = value.split("/");
  return (
    segments.length >= 2 &&
    (segments[0] === "prd" || segments[0] === "fsd" || segments[0] === "tdd") &&
    segments[segments.length - 1] !== ".md"
  );
}

function storageKeyIdentity(key: Specs.StorageKey): string {
  return identityKey([key.role, versionIdentity(key.version), key.file]);
}

function sameStorageKey(left: Specs.StorageKey, right: Specs.StorageKey): boolean {
  return storageKeyIdentity(left) === storageKeyIdentity(right);
}

function beforeFor(entry: Specs.StorageEntry): Foundation.Before {
  return entry.state === "loaded"
    ? { state: "loaded", sha256: entry.sha256 }
    : { state: "absent" };
}

function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  return (
    left.byteLength === right.byteLength && Buffer.from(left).equals(Buffer.from(right))
  );
}

function rawEntry(
  path: Protocol.ProjectPath,
  key: Specs.StorageKey,
  bytes: Uint8Array,
): Specs.StorageEntry {
  return {
    path,
    key,
    state: "loaded",
    sha256: rawSha256(bytes),
    bytes: new Uint8Array(bytes),
  };
}

function checkSnapshotIntegrity(snapshot: Specs.Snapshot): Protocol.Result<null> {
  const revision = hashSnapshot(
    (({ revision: _revision, ...rest }) => rest)(snapshot),
  );
  if (!revision.ok) return revision;
  return revision.data === snapshot.revision
    ? specsSuccess(null)
    : specsFailure(
        "SOURCE_INVALID",
        "snapshot revision does not match its semantic content",
        "snapshot.revision",
      );
}

function checkStorageIntegrity(storage: Specs.StorageSnapshot): Protocol.Result<null> {
  const fingerprint = hashStorage(
    (({ fingerprint: _fingerprint, ...rest }) => rest)(storage),
  );
  if (!fingerprint.ok) return fingerprint;
  return fingerprint.data === storage.fingerprint
    ? specsSuccess(null)
    : specsFailure(
        "SOURCE_INVALID",
        "storage fingerprint does not match its captured entries",
        "storage.fingerprint",
      );
}

function checkMutationIntegrity(
  mutation: Specs.MutationSnapshot,
): Protocol.Result<null> {
  const revision = hashMutation(
    (({ revision: _revision, ...rest }) => rest)(mutation),
  );
  if (!revision.ok) return revision;
  return revision.data === mutation.revision
    ? specsSuccess(null)
    : specsFailure(
        "SOURCE_INVALID",
        "mutation revision does not match its complete state",
        "before.revision",
      );
}

function verifyNewProfileStorageConsistency(
  before: Specs.MutationSnapshot,
  expected: Specs.LayoutView,
  entryByPath: ReadonlyMap<string, Specs.StorageEntry>,
  enumeratedPaths: ReadonlySet<string>,
): Protocol.Result<null> {
  if (before.semantic.profile !== "spec-evolution/1") {
    // Legacy bytes are interpreted only by the explicit legacy reader/migration
    // source path. They are never presumed to use the new JSON envelopes here.
    return specsSuccess(null);
  }

  const allowMissingCore =
    before.history === null && isExplicitInitializedEmpty(before.semantic);
  const expectedDocumentPaths = sortUniqueStrings(
    before.semantic.documents.map((document) =>
      documentStoragePath(before.semantic.version, document.file),
    ),
    "before.semantic.documents",
  );
  if (!expectedDocumentPaths.ok) return expectedDocumentPaths;
  const enumeratedDocumentPaths = new Set(
    [...enumeratedPaths].filter(
      (pathValue) => entryByPath.get(pathValue)?.key.role === "document",
    ),
  );
  if (
    expectedDocumentPaths.data.length !== enumeratedDocumentPaths.size ||
    expectedDocumentPaths.data.some(
      (pathValue) => !enumeratedDocumentPaths.has(pathValue),
    )
  ) {
    return specsFailure(
      "SOURCE_INVALID",
      "complete root document entries do not agree with the semantic document set",
      "before.storage.completeRoots",
    );
  }
  for (const document of before.semantic.documents) {
    const pathValue = documentStoragePath(before.semantic.version, document.file);
    const loaded = requireLoadedEntry(
      entryByPath.get(pathValue),
      `before.storage.entries.${pathValue}`,
    );
    if (!loaded.ok) return loaded;
    const expectedBytes = new Uint8Array(Buffer.from(document.content, "utf8"));
    if (
      loaded.data.sha256 !== document.sha256 ||
      rawSha256(expectedBytes) !== document.sha256 ||
      !bytesEqual(loaded.data.bytes, expectedBytes)
    ) {
      return specsFailure(
        "SOURCE_INVALID",
        `captured document ${document.file} does not agree with semantic bytes`,
        `before.storage.entries.${pathValue}`,
      );
    }
  }

  if (before.profileState.persisted === "spec-evolution/1") {
    const profile = requireLoadedEntry(
      entryByPath.get(before.storage.layout.profilePath),
      "before.storage.profile",
    );
    if (!profile.ok) return profile;
    const parsedProfile = decodeStrictJsonFile(
      profile.data,
      hardenedSchema<CanonicalProfileFile>(specsProfileFileRaw),
      "before.storage.profile",
    );
    if (!parsedProfile.ok) return parsedProfile;
    const profileCanonical = compareCanonicalFile(
      profile.data,
      parsedProfile.data,
      parsedProfile.data,
      "before.storage.profile",
    );
    if (!profileCanonical.ok) return profileCanonical;
  }

  const expectedGraph = canonicalGraphFile(before.semantic);
  if (!expectedGraph.ok) return expectedGraph;
  const graphEntry = entryByPath.get(expected.graphPath);
  if (graphEntry?.state === "absent" && allowMissingCore) {
    // Explicit initialization captures absent metadata before its first materialization.
  } else {
    const loaded = requireLoadedEntry(graphEntry, "before.storage.graph");
    if (!loaded.ok) return loaded;
    const parsed = decodeStrictJsonFile(
      loaded.data,
      hardenedSchema<CanonicalGraphFile>(specsGraphFileRaw),
      "before.storage.graph",
    );
    if (!parsed.ok) return parsed;
    const normalized = canonicalGraphEnvelope(parsed.data, "before.storage.graph");
    if (!normalized.ok) return normalized;
    const compared = compareCanonicalFile(
      loaded.data,
      normalized.data,
      expectedGraph.data,
      "before.storage.graph",
    );
    if (!compared.ok) return compared;
  }

  const expectedIndex = canonicalIndexFile(before.semantic);
  if (!expectedIndex.ok) return expectedIndex;
  const indexEntry = entryByPath.get(expected.indexPath);
  if (indexEntry?.state === "absent" && allowMissingCore) {
    // Same explicit initialization exception as graph.
  } else {
    const loaded = requireLoadedEntry(indexEntry, "before.storage.index");
    if (!loaded.ok) return loaded;
    const parsed = decodeStrictJsonFile(
      loaded.data,
      hardenedSchema<CanonicalIndexFile>(specsIndexFileRaw),
      "before.storage.index",
    );
    if (!parsed.ok) return parsed;
    const normalized = canonicalIndexEnvelope(parsed.data, "before.storage.index");
    if (!normalized.ok) return normalized;
    const compared = compareCanonicalFile(
      loaded.data,
      normalized.data,
      expectedIndex.data,
      "before.storage.index",
    );
    if (!compared.ok) return compared;
  }

  const expectedRetiring = canonicalRetiringEnvelope(
    { schema: "ait-spec-retiring/1", slices: before.semantic.retiring },
    "before.semantic.retiring",
  );
  if (!expectedRetiring.ok) return expectedRetiring;
  const retiringEntry = entryByPath.get(expected.retiringPath);
  if (retiringEntry?.state === "absent" && allowMissingCore) {
    // Same explicit initialization exception as graph/index.
  } else {
    const loaded = requireLoadedEntry(retiringEntry, "before.storage.retiring");
    if (!loaded.ok) return loaded;
    const parsed = decodeStrictJsonFile(
      loaded.data,
      hardenedSchema<{
        schema: "ait-spec-retiring/1";
        slices: Specs.RetiringSlice[];
      }>(specsRetiringFileRaw),
      "before.storage.retiring",
    );
    if (!parsed.ok) return parsed;
    const normalized = canonicalRetiringEnvelope(
      parsed.data,
      "before.storage.retiring",
    );
    if (!normalized.ok) return normalized;
    const compared = compareCanonicalFile(
      loaded.data,
      normalized.data,
      expectedRetiring.data,
      "before.storage.retiring",
    );
    if (!compared.ok) return compared;
  }

  if (expected.historyPath !== null) {
    const historyEntry = entryByPath.get(expected.historyPath);
    if (before.history === null) {
      if (historyEntry?.state !== "absent") {
        return specsFailure(
          "SOURCE_INVALID",
          "loaded history exists while mutation history is null",
          "before.storage.history",
        );
      }
    } else {
      const loaded = requireLoadedEntry(historyEntry, "before.storage.history");
      if (!loaded.ok) return loaded;
      const parsed = decodeStrictJsonFile(
        loaded.data,
        hardenedSchema<{
          schema: "ait-spec-history/1";
          history: Specs.ChangeHistory;
        }>(specsHistoryFileRaw),
        "before.storage.history",
      );
      if (!parsed.ok) return parsed;
      const parsedHistory = canonicalHistory(
        parsed.data.history,
        "before.storage.history.history",
      );
      if (!parsedHistory.ok || parsedHistory.data === null) {
        return specsFailure(
          "SOURCE_INVALID",
          "captured history is invalid",
          "before.storage.history",
        );
      }
      const expectedHistory = canonicalHistory(before.history, "before.history");
      if (!expectedHistory.ok || expectedHistory.data === null) {
        return specsFailure(
          "SOURCE_INVALID",
          "semantic history is invalid",
          "before.history",
        );
      }
      const compared = compareCanonicalFile(
        loaded.data,
        { schema: "ait-spec-history/1", history: parsedHistory.data },
        { schema: "ait-spec-history/1", history: expectedHistory.data },
        "before.storage.history",
      );
      if (!compared.ok) return compared;
    }
  }

  if (expected.migrationPath !== null) {
    const migrationEntry = entryByPath.get(expected.migrationPath);
    if (before.semantic.migration === undefined) {
      if (allowMissingCore && migrationEntry?.state === "absent") {
        return specsSuccess(null);
      }
      return specsFailure(
        "SOURCE_INVALID",
        "migration storage exists without semantic migration state",
        "before.storage.migration",
      );
    }
    const loaded = requireLoadedEntry(
      migrationEntry,
      "before.storage.migration",
    );
    if (!loaded.ok) return loaded;
    const parsed = decodeStrictJsonFile(
      loaded.data,
      hardenedSchema<{
        schema: "spec-migration/1";
        state: NonNullable<Specs.Snapshot["migration"]>;
      }>(specsMigrationFileRaw),
      "before.storage.migration",
    );
    if (!parsed.ok) return parsed;
    const expectedProjection = semanticProjection(
      (({ revision: _revision, ...rest }) => rest)(before.semantic),
    );
    if (!expectedProjection.ok) return expectedProjection;
    const migration = (expectedProjection.data as { migration?: unknown }).migration;
    if (migration === undefined) {
      return specsFailure(
        "SOURCE_INVALID",
        "migration storage exists without semantic migration state",
        "before.storage.migration",
      );
    }
    const parsedSnapshotProjection = semanticProjection({
      ...(({ revision: _revision, ...rest }) => rest)(before.semantic),
      migration: parsed.data.state,
    });
    if (!parsedSnapshotProjection.ok) return parsedSnapshotProjection;
    const parsedMigration = (
      parsedSnapshotProjection.data as { migration?: unknown }
    ).migration;
    const compared = compareCanonicalFile(
      loaded.data,
      { schema: "spec-migration/1", state: parsedMigration },
      { schema: "spec-migration/1", state: migration },
      "before.storage.migration",
    );
    if (!compared.ok) return compared;
  }

  return specsSuccess(null);
}

export function materializeSpecStorage(input: {
  before: Specs.MutationSnapshot;
  after: Specs.Snapshot;
  history: Specs.ChangeHistory | null;
  profileState: Specs.ProfileState;
}): Protocol.Result<{
  storage: Specs.StorageSnapshot;
  writes: Foundation.WriteSet;
}> {
  const inputSchema = hardenedSchema<{
    before: Specs.MutationSnapshot;
    after: Specs.Snapshot;
    history: Specs.ChangeHistory | null;
    profileState: Specs.ProfileState;
  }>(
    z
      .object({
        before: specsMutationSnapshotRaw,
        after: specsSnapshotRaw,
        history: specsChangeHistoryRaw.nullable(),
        profileState: specsProfileStateRaw,
      })
      .strict(),
  );
  const parsed = parseSpecs(inputSchema, input, "materializeSpecStorage");
  if (!parsed.ok) return parsed;
  const { before, after, history, profileState } = parsed.data;

  if (history !== null) {
    const historyIntegrity = hashHistory(history);
    if (!historyIntegrity.ok) return historyIntegrity;
  }

  const beforeIntegrity = checkMutationIntegrity(before);
  if (!beforeIntegrity.ok) return beforeIntegrity;
  const afterIntegrity = checkSnapshotIntegrity(after);
  if (!afterIntegrity.ok) return afterIntegrity;
  const storageIntegrity = checkStorageIntegrity(before.storage);
  if (!storageIntegrity.ok) return storageIntegrity;
  if (
    !sameProject(before.semantic.project, before.storage.project) ||
    !sameProject(before.semantic.project, after.project)
  ) {
    return specsFailure(
      "MUTATION_CONFLICT",
      "semantic, storage, and after snapshots must identify the same project",
      "after.project",
    );
  }
  if (!sameVersion(before.semantic.version, after.version)) {
    return specsFailure(
      "MUTATION_CONFLICT",
      "after snapshot belongs to a different view version",
      "after.version",
    );
  }
  if (
    before.profileState.view !== before.semantic.profile ||
    before.profileState.view !== before.policy.profile
  ) {
    return specsFailure(
      "SOURCE_INVALID",
      "before semantic, policy, and profile view do not agree",
      "before.profileState.view",
    );
  }
  const isPromotion = before.profileState.persisted !== profileState.persisted;
  if (
    after.profile !== profileState.view ||
    (!isPromotion && after.profile !== before.policy.profile)
  ) {
    return specsFailure(
      "MUTATION_CONFLICT",
      "profileState.view, semantic profile, and policy profile must match",
      "profileState.view",
    );
  }
  if (
    after.profile !== "spec-evolution/1" ||
    (!isPromotion && before.policy.strictCore !== true)
  ) {
    return specsFailure(
      "MIGRATION_REQUIRED",
      "new storage materialization requires a strict spec-evolution/1 view",
      "after.profile",
    );
  }
  if (!isPromotion) {
    const beforeProfile = canonicalJson(before.profileState);
    if (!beforeProfile.ok) return beforeProfile;
    const afterProfile = canonicalJson(profileState);
    if (!afterProfile.ok) return afterProfile;
    if (beforeProfile.data !== afterProfile.data) {
      return specsFailure(
        "MUTATION_CONFLICT",
        "ordinary materialization cannot change persisted profile state",
        "profileState",
      );
    }
  } else if (
    before.semantic.version.kind !== "baseline" ||
    after.version.kind !== "baseline" ||
    before.profileState.persisted !== "legacy-v019" ||
    profileState.persisted !== "spec-evolution/1" ||
    profileState.view !== "spec-evolution/1" ||
    profileState.transition !== null
  ) {
    return specsFailure(
      "MUTATION_CONFLICT",
      "profile promotion must atomically promote a migrated baseline view",
      "profileState",
    );
  }
  if (
    profileState.persisted === "spec-evolution/1" &&
    profileState.transition !== null
  ) {
    return specsFailure(
      "SOURCE_INVALID",
      "a persisted spec-evolution/1 profile cannot retain a migration transition",
      "profileState.transition",
    );
  }
  if (
    profileState.persisted === "legacy-v019" &&
    (profileState.transition === null ||
      profileState.transition.from !== "legacy-v019" ||
      profileState.transition.to !== "spec-evolution/1")
  ) {
    return specsFailure(
      "MIGRATION_REQUIRED",
      "a legacy persisted profile requires an explicit migration transition",
      "profileState.transition",
    );
  }
  if (
    !isPromotion &&
    ((profileState.transition === null) !== (after.migration === undefined))
  ) {
    return specsFailure(
      "MIGRATION_INCOMPLETE",
      "migration transition and semantic migration state must appear together",
      "after.migration",
    );
  }
  if (
    after.migration !== undefined &&
    profileState.transition?.migrationRevision !==
      after.migration.baselineFingerprint
  ) {
    return specsFailure(
      "MIGRATION_STALE",
      "migration transition is not bound to the immutable baseline fingerprint",
      "profileState.transition.migrationRevision",
    );
  }
  if (
    before.semantic.version.kind === "baseline" &&
    before.history !== null
  ) {
    return specsFailure(
      "SOURCE_INVALID",
      "baseline storage cannot persist active change history",
      "history",
    );
  }

  const expected = expectedLayout(
    after.version,
    after.migration !== undefined || profileState.transition !== null,
  );
  if (
    [
      expected.documentsRoot,
      expected.graphPath,
      expected.indexPath,
      expected.retiringPath,
      ...(expected.historyPath === null ? [] : [expected.historyPath]),
      ...(expected.migrationPath === null ? [] : [expected.migrationPath]),
      before.storage.layout.profilePath,
    ].some((pathValue) => !isCanonicalProjectPath(pathValue))
  ) {
    return specsFailure(
      "INVALID_PATH",
      "version identity produces a non-canonical fixed storage path",
      "after.version",
    );
  }
  if (!layoutMatches(before.storage.layout.view, expected)) {
    return specsFailure(
      "SOURCE_INVALID",
      "captured storage layout does not match the fixed version layout",
      "before.storage.layout.view",
    );
  }
  if (before.storage.layout.profilePath !== "project-docs/.meta/profile.json") {
    return specsFailure(
      "SOURCE_INVALID",
      "captured profile path is not the fixed project profile path",
      "before.storage.layout.profilePath",
    );
  }

  const rootsForVersion = before.storage.completeRoots.filter(
    (root) =>
      root.role === "document" &&
      sameVersion(root.version, after.version),
  );
  if (
    rootsForVersion.length !== 1 ||
    rootsForVersion[0]!.root !== expected.documentsRoot
  ) {
    return specsFailure(
      "SOURCE_MISSING",
      "exactly one fixed complete document root is required before materialization",
      "before.storage.completeRoots",
    );
  }
  const completeRoot = rootsForVersion[0]!;
  const completeRootFiles = sortUniqueStrings(
    completeRoot.filePaths,
    "before.storage.completeRoots.filePaths",
  );
  if (!completeRootFiles.ok) return completeRootFiles;
  if (
    !isCanonicalProjectPath(completeRoot.root) ||
    completeRootFiles.data.some((pathValue) => !isCanonicalProjectPath(pathValue))
  ) {
    return specsFailure(
      "INVALID_PATH",
      "complete document root contains a non-canonical project path",
      "before.storage.completeRoots",
    );
  }
  const enumeratedPaths = new Set(completeRootFiles.data);

  const entryByPath = new Map<string, Specs.StorageEntry>();
  for (const entry of before.storage.entries) {
    if (!isCanonicalProjectPath(entry.path)) {
      return specsFailure(
        "INVALID_PATH",
        `storage entry path is not canonical: ${entry.path}`,
        "before.storage.entries",
      );
    }
    if (entryByPath.has(entry.path)) {
      return specsFailure(
        "SOURCE_INVALID",
        `storage contains duplicate path ${entry.path}`,
        "before.storage.entries",
      );
    }
    entryByPath.set(entry.path, entry);
  }

  for (const enumeratedPath of enumeratedPaths) {
    const entry = entryByPath.get(enumeratedPath);
    if (entry === undefined || entry.state !== "loaded") {
      return specsFailure(
        "SOURCE_MISSING",
        `complete root file ${enumeratedPath} has no loaded storage entry`,
        "before.storage.entries",
      );
    }
    if (
      (entry.key.role !== "document" && entry.key.role !== "auxiliary") ||
      entry.key.version === null ||
      entry.key.file === null ||
      !sameVersion(entry.key.version, after.version) ||
      documentStoragePath(entry.key.version, entry.key.file) !== entry.path
    ) {
      return specsFailure(
        "SOURCE_INVALID",
        `complete root file ${enumeratedPath} has no matching document or auxiliary key`,
        "before.storage.entries",
      );
    }
  }
  for (const entry of before.storage.entries) {
    if (entry.key.role === "document") {
      if (
        entry.key.version === null ||
        entry.key.file === null ||
        documentStoragePath(entry.key.version, entry.key.file) !== entry.path
      ) {
        return specsFailure(
          "SOURCE_INVALID",
          `document storage key does not match path ${entry.path}`,
          "before.storage.entries",
        );
      }
    }
    if (entry.key.role === "auxiliary" && entry.key.version !== null) {
      if (
        entry.key.file === null ||
        documentStoragePath(entry.key.version, entry.key.file) !== entry.path
      ) {
        return specsFailure(
          "SOURCE_INVALID",
          `auxiliary storage key does not match path ${entry.path}`,
          "before.storage.entries",
        );
      }
      if (
        sameVersion(entry.key.version, after.version) &&
        entry.state === "loaded" &&
        !enumeratedPaths.has(entry.path)
      ) {
        return specsFailure(
          "SOURCE_INVALID",
          `loaded auxiliary ${entry.path} is missing from the complete root enumeration`,
          "before.storage.completeRoots",
        );
      }
    }
    if (entry.key.role === "profile") {
      if (
        entry.path !== before.storage.layout.profilePath ||
        entry.key.version !== null ||
        entry.key.file !== null
      ) {
        return specsFailure(
          "SOURCE_INVALID",
          `profile entry ${entry.path} does not use the fixed profile key`,
          "before.storage.entries",
        );
      }
    }
    if (
      entry.key.version !== null &&
      sameVersion(entry.key.version, after.version) &&
      ["graph", "index", "history", "migration", "retiring"].includes(
        entry.key.role,
      )
    ) {
      const fixedPath =
        entry.key.role === "graph"
          ? expected.graphPath
          : entry.key.role === "index"
            ? expected.indexPath
            : entry.key.role === "history"
              ? expected.historyPath
              : entry.key.role === "migration"
                ? expected.migrationPath
                : expected.retiringPath;
      if (
        fixedPath === null ||
        entry.path !== fixedPath ||
        entry.key.file !== null
      ) {
        return specsFailure(
          "SOURCE_INVALID",
          `metadata entry ${entry.path} is outside the fixed layout`,
          "before.storage.entries",
        );
      }
    }
    if (
      entry.key.role === "document" &&
      entry.key.version !== null &&
      sameVersion(entry.key.version, after.version) &&
      entry.state === "loaded" &&
      !enumeratedPaths.has(entry.path)
    ) {
      return specsFailure(
        "SOURCE_INVALID",
        `loaded document ${entry.path} is missing from the complete root enumeration`,
        "before.storage.completeRoots",
      );
    }
  }

  const requiredMeta: {
    path: Protocol.ProjectPath;
    key: Specs.StorageKey;
  }[] = [
    {
      path: expected.graphPath,
      key: { role: "graph", version: after.version, file: null },
    },
    {
      path: expected.indexPath,
      key: { role: "index", version: after.version, file: null },
    },
    {
      path: expected.retiringPath,
      key: { role: "retiring", version: after.version, file: null },
    },
    {
      path: before.storage.layout.profilePath,
      key: { role: "profile", version: null, file: null },
    },
  ];
  if (expected.historyPath !== null) {
    requiredMeta.push({
      path: expected.historyPath,
      key: { role: "history", version: after.version, file: null },
    });
  }
  if (expected.migrationPath !== null) {
    requiredMeta.push({
      path: expected.migrationPath,
      key: { role: "migration", version: after.version, file: null },
    });
  }
  for (const { path, key } of requiredMeta) {
    const entry = entryByPath.get(path);
    if (entry === undefined || !sameStorageKey(entry.key, key)) {
      return specsFailure(
        "SOURCE_MISSING",
        `storage is missing an explicit fixed-path entry for ${path}`,
        "before.storage.entries",
      );
    }
  }
  const capturedProfile = entryByPath.get(before.storage.layout.profilePath)!;
  if (
    capturedProfile.state === "loaded" &&
    capturedProfile.sha256 !== before.profileState.sourceFingerprint
  ) {
    return specsFailure(
      "SOURCE_INVALID",
      "before profile source fingerprint does not match captured profile bytes",
      "before.profileState.sourceFingerprint",
    );
  }
  if (
    before.profileState.persisted === "spec-evolution/1" &&
    capturedProfile.state !== "loaded"
  ) {
    return specsFailure(
      "SOURCE_MISSING",
      "a persisted spec-evolution/1 profile requires a loaded profile file",
      "before.storage.entries",
    );
  }
  const physicalPrestate = verifyNewProfileStorageConsistency(
    before,
    expected,
    entryByPath,
    enumeratedPaths,
  );
  if (!physicalPrestate.ok) return physicalPrestate;

  const graph = canonicalGraphFile(after);
  if (!graph.ok) return graph;
  const graphBytes = encodeCanonicalFile(graph.data);
  if (!graphBytes.ok) return graphBytes;
  const index = canonicalIndexFile(after);
  if (!index.ok) return index;
  const indexBytes = encodeCanonicalFile(index.data);
  if (!indexBytes.ok) return indexBytes;
  const retiringSlices = sortUniqueBy(
    after.retiring,
    (slice) => slice.id,
    (left, right) => compareText(left.id, right.id),
    "after.retiring",
  );
  if (!retiringSlices.ok) return retiringSlices;
  const canonicalSlices: Record<string, unknown>[] = [];
  for (let indexValue = 0; indexValue < retiringSlices.data.length; indexValue += 1) {
    const slice = canonicalRetiringSlice(
      retiringSlices.data[indexValue]!,
      `after.retiring[${indexValue}]`,
    );
    if (!slice.ok) return slice;
    canonicalSlices.push(slice.data);
  }
  const retiringBytes = encodeCanonicalFile({
    schema: "ait-spec-retiring/1",
    slices: canonicalSlices,
  });
  if (!retiringBytes.ok) return retiringBytes;

  let historyBytes: Uint8Array | null = null;
  if (history !== null && expected.historyPath !== null) {
    const historyProjection = canonicalHistory(history, "history");
    if (!historyProjection.ok) return historyProjection;
    const encodedHistory = encodeCanonicalFile({
      schema: "ait-spec-history/1",
      history: historyProjection.data,
    });
    if (!encodedHistory.ok) return encodedHistory;
    historyBytes = encodedHistory.data;
  }

  let migrationBytes: Uint8Array | null = null;
  if (after.migration !== undefined) {
    const projection = semanticProjection(
      (({ revision: _revision, ...rest }) => rest)(after),
    );
    if (!projection.ok) return projection;
    const encodedMigration = encodeCanonicalFile({
      schema: "spec-migration/1",
      state: (projection.data as { migration?: unknown }).migration,
    });
    if (!encodedMigration.ok) return encodedMigration;
    migrationBytes = encodedMigration.data;
  }

  const desired = new Map<string, Specs.StorageEntry>();
  for (const document of after.documents) {
    const path = documentStoragePath(after.version, document.file);
    if (
      !isCanonicalProjectPath(document.file) ||
      !isCanonicalProjectPath(path)
    ) {
      return specsFailure(
        "INVALID_PATH",
        `document file is not canonical: ${document.file}`,
        "after.documents",
      );
    }
    const bytes = new Uint8Array(Buffer.from(document.content, "utf8"));
    if (rawSha256(bytes) !== document.sha256) {
      return specsFailure(
        "SOURCE_INVALID",
        `document ${document.file} SHA-256 changed during materialization`,
        "after.documents",
      );
    }
    if (!enumeratedPaths.has(path) && entryByPath.has(path)) {
      return specsFailure(
        "SOURCE_INVALID",
        `new document path ${path} is outside the complete root proof`,
        "before.storage.completeRoots",
      );
    }
    const beforeEntry = entryByPath.get(path);
    const key: Specs.StorageKey = {
      role: "document",
      version: after.version,
      file: document.file,
    };
    if (beforeEntry !== undefined && !sameStorageKey(beforeEntry.key, key)) {
      return specsFailure(
        "SOURCE_INVALID",
        `document path ${path} has an unexpected storage role`,
        "before.storage.entries",
      );
    }
    desired.set(path, rawEntry(path, key, bytes));
  }
  desired.set(
    expected.graphPath,
    rawEntry(
      expected.graphPath,
      { role: "graph", version: after.version, file: null },
      graphBytes.data,
    ),
  );
  desired.set(
    expected.indexPath,
    rawEntry(
      expected.indexPath,
      { role: "index", version: after.version, file: null },
      indexBytes.data,
    ),
  );
  desired.set(
    expected.retiringPath,
    rawEntry(
      expected.retiringPath,
      { role: "retiring", version: after.version, file: null },
      retiringBytes.data,
    ),
  );
  if (expected.historyPath !== null && historyBytes !== null) {
    desired.set(
      expected.historyPath,
      rawEntry(
        expected.historyPath,
        { role: "history", version: after.version, file: null },
        historyBytes,
      ),
    );
  }
  if (expected.migrationPath !== null && migrationBytes !== null) {
    desired.set(
      expected.migrationPath,
      rawEntry(
        expected.migrationPath,
        { role: "migration", version: after.version, file: null },
        migrationBytes,
      ),
    );
  }

  if (isPromotion) {
    if (
      before.profileState.persisted !== "legacy-v019" ||
      profileState.persisted !== "spec-evolution/1" ||
      profileState.transition !== null
    ) {
      return specsFailure(
        "MUTATION_CONFLICT",
        "only legacy-to-spec-evolution promotion may change persisted profile",
        "profileState.persisted",
      );
    }
    const profileBytes = encodeCanonicalFile({
      schema: "ait-project-profile/1",
      profile: "spec-evolution/1",
      basedOnVersion:
        before.semantic.version.kind === "version"
          ? before.semantic.version.id
          : null,
    });
    if (!profileBytes.ok) return profileBytes;
    desired.set(
      before.storage.layout.profilePath,
      rawEntry(
        before.storage.layout.profilePath,
        { role: "profile", version: null, file: null },
        profileBytes.data,
      ),
    );
  } else {
    const profileEntry = entryByPath.get(before.storage.layout.profilePath)!;
    desired.set(profileEntry.path, profileEntry);
  }

  // Explicitly retain every untouched entry.  Only document files proven absent
  // from the complete root and an explicitly archived migration auxiliary may be
  // deleted.
  const auxiliaryDispositions = new Map<
    string,
    NonNullable<Specs.ChangeSet["migration"]>["auxiliary_files"][number]
  >();
  if (isPromotion && history !== null) {
    for (const batch of history.batches) {
      for (const disposition of batch.changes.migration?.auxiliary_files ?? []) {
        auxiliaryDispositions.set(disposition.path, disposition);
      }
    }
  }
  const desiredDocumentPaths = new Set(
    after.documents.map((document) =>
      documentStoragePath(after.version, document.file),
    ),
  );
  const deletedPaths = new Set<string>();
  const archivedApplied = new Set<string>();
  for (const entry of before.storage.entries) {
    if (desired.has(entry.path)) continue;
    if (
      entry.key.role === "document" &&
      entry.key.version !== null &&
      sameVersion(entry.key.version, after.version) &&
      enumeratedPaths.has(entry.path) &&
      !desiredDocumentPaths.has(entry.path)
    ) {
      deletedPaths.add(entry.path);
      continue;
    }
    const auxiliaryDisposition =
      (entry.key.file === null
        ? undefined
        : auxiliaryDispositions.get(entry.key.file)) ??
      auxiliaryDispositions.get(entry.path);
    if (
      entry.key.role === "auxiliary" &&
      auxiliaryDisposition?.action === "archive"
    ) {
      if (
        entry.state !== "loaded" ||
        entry.sha256 !== auxiliaryDisposition.before_sha256
      ) {
        return specsFailure(
          "MIGRATION_STALE",
          `auxiliary archive source ${entry.path} does not match its approved bytes`,
          "history",
        );
      }
      if (archivedApplied.has(auxiliaryDisposition.path)) {
        return specsFailure(
          "TARGET_NOT_UNIQUE",
          `approved auxiliary archive ${auxiliaryDisposition.path} resolves to multiple storage entries`,
          "before.storage.entries",
        );
      }
      deletedPaths.add(entry.path);
      archivedApplied.add(auxiliaryDisposition.path);
      continue;
    }
    if (
      entry.key.role === "history" &&
      expected.historyPath === entry.path &&
      history === null
    ) {
      // A newly prepared working version may legitimately retain an absent
      // history entry. A loaded history cannot be silently removed.
      if (entry.state === "absent") desired.set(entry.path, entry);
      else {
        return specsFailure(
          "MUTATION_CONFLICT",
          "a loaded history cannot be removed by materialization",
          "history",
        );
      }
      continue;
    }
    if (
      entry.key.role === "migration" &&
      expected.migrationPath === entry.path &&
      after.migration === undefined
    ) {
      if (entry.state === "absent") desired.set(entry.path, entry);
      else {
        return specsFailure(
          "MUTATION_CONFLICT",
          "a loaded migration record requires promotion or explicit migration state",
          "after.migration",
        );
      }
      continue;
    }
    desired.set(entry.path, entry);
  }
  for (const [pathValue, disposition] of auxiliaryDispositions) {
    if (disposition.action === "archive" && !archivedApplied.has(pathValue)) {
      return specsFailure(
        "SOURCE_MISSING",
        `approved auxiliary archive source ${pathValue} is not captured`,
        "history",
      );
    }
  }

  const changes: Foundation.Write[] = [];
  for (const pathValue of [...new Set([
    ...entryByPath.keys(),
    ...desired.keys(),
    ...deletedPaths,
  ])].sort(compareText)) {
    const beforeEntry = entryByPath.get(pathValue);
    const afterEntry = desired.get(pathValue);
    if (deletedPaths.has(pathValue)) {
      if (beforeEntry?.state === "loaded") {
        changes.push({
          path: pathValue,
          before: beforeFor(beforeEntry),
          action: "delete",
        });
      }
      continue;
    }
    if (afterEntry === undefined) continue;
    if (afterEntry.state === "absent") continue;
    if (
      beforeEntry?.state === "loaded" &&
      beforeEntry.sha256 === afterEntry.sha256 &&
      bytesEqual(beforeEntry.bytes, afterEntry.bytes)
    ) {
      continue;
    }
    changes.push({
      path: pathValue,
      before: beforeEntry === undefined ? { state: "absent" } : beforeFor(beforeEntry),
      action: "write",
      bytes: new Uint8Array(afterEntry.bytes),
    });
  }

  const entries: Specs.StorageEntry[] = [];
  for (const pathValue of [...desired.keys()].sort(compareText)) {
    if (!deletedPaths.has(pathValue)) entries.push(desired.get(pathValue)!);
  }
  const nextCompleteRootPaths = [...new Set([
    ...desiredDocumentPaths,
    ...[...enumeratedPaths].filter((pathValue) => {
      const entry = desired.get(pathValue);
      return (
        !deletedPaths.has(pathValue) &&
        entry !== undefined &&
        entry.state === "loaded"
      );
    }),
  ])].sort(compareText);
  const nextWithoutFingerprint: Omit<Specs.StorageSnapshot, "fingerprint"> = {
    protocol: "spec-storage/1",
    project: before.storage.project,
    layout: before.storage.layout,
    completeRoots: before.storage.completeRoots.map((root) =>
      sameVersion(root.version, after.version) && root.root === expected.documentsRoot
        ? {
            ...root,
            filePaths: nextCompleteRootPaths,
          }
        : root,
    ),
    entries,
  };
  const fingerprint = hashStorage(nextWithoutFingerprint);
  if (!fingerprint.ok) return fingerprint;
  return specsSuccess({
    storage: { ...nextWithoutFingerprint, fingerprint: fingerprint.data },
    writes: {
      scope: { root: before.storage.project.cwd },
      changes,
    },
  });
}
