import { createHash } from "node:crypto";
import { isDeepStrictEqual, TextDecoder, types as utilTypes } from "node:util";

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
  "version-confirmed",
  // terminal
  "merged",
  // Historical reads only; current spec-evolution writes use the schema below.
  "recovery-pending",
]);
export type VersionPhase = z.infer<typeof VersionPhaseSchema>;

export const SpecEvolutionVersionPhaseSchema = z.enum([
  "empty",
  "prd-creating",
  "prd-confirm",
  "fsd-creating",
  "fsd-confirm",
  "tdd-creating",
  "tdd-confirm",
  "version-confirmed",
  "merged",
]);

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

const generationOwnerFields = {
  tdd_root: z.string().optional(),
  owner: z.string().min(1).optional(),
  ownerFile: z.string().refine((file) => isCanonicalSpecFile(file) && !file.startsWith("prd/")).optional(),
};

type StoredGenerationOwner = {
  tdd_root?: string | undefined;
  owner?: string | undefined;
  ownerFile?: string | undefined;
};

function refineStoredGenerationOwner(
  value: StoredGenerationOwner,
  context: z.RefinementCtx,
): void {
  const { tdd_root, owner, ownerFile } = value;
  if (owner === undefined && ownerFile === undefined && tdd_root !== undefined) return;
  if (owner === undefined || ownerFile === undefined ||
      (tdd_root !== undefined && (tdd_root !== owner || !ownerFile.startsWith("tdd/")))) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ["ownerFile"],
      message: "generation requires the historical TDD root or the actual owner and specification file" });
  }
}

function refineStoredGenerationTarget(
  value: StoredGenerationOwner & { target_file: string },
  context: z.RefinementCtx,
): void {
  refineStoredGenerationOwner(value, context);
  if (value.owner !== undefined && !isCanonicalProjectPath(value.target_file)) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ["target_file"],
      message: "a direct generation record must bind a canonical project target" });
  }
}

function storedGenerationOwner(value: StoredGenerationOwner): string | undefined {
  return value.owner ?? value.tdd_root;
}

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
  ...generationOwnerFields,
  target_file: z.string(),
  bundle_sha256: sha256Schema,
  artifact_sha256: sha256Schema,
  generated_at: generationDatetime,
  delivery_id: z.string(),
}).superRefine(refineStoredGenerationTarget);
export type StoredGenerationReceipt = z.infer<typeof StoredGenerationReceiptSchema>;
export type GenerationReceipt = Omit<StoredGenerationReceipt, "delivery_id">;

export const GenerationDeliveryRecordSchema = strictObj({
  delivery_id: z.string(),
  token_digest: sha256Schema,
  version: z.string().nullable(),
  version_created_at: generationDatetime.nullable(),
  ...generationOwnerFields,
  target_file: z.string(),
  bundle_sha256: sha256Schema,
  spec_fingerprint: sha256Schema,
  before_artifact: GenerationArtifactStateSchema,
  receipt: StoredGenerationReceiptSchema.nullable(),
}).superRefine((v, ctx) => {
  refineStoredGenerationTarget(v, ctx);
  if (v.receipt === null) return;
  for (const field of ["delivery_id", "version", "tdd_root", "owner", "ownerFile", "target_file", "bundle_sha256"] as const) {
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
  for (const field of ["owner", "delivery_id", "token_digest"] as const) {
    const seen = new Set<string>();
    for (const [index, delivery] of v.deliveries.entries()) {
      const identity = field === "owner" ? storedGenerationOwner(delivery) : delivery[field];
      if (identity === undefined) continue;
      if (seen.has(identity)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["deliveries", index, field === "owner" && delivery.owner === undefined ? "tdd_root" : field],
          message: `generation deliveries must have unique ${field}`,
        });
      }
      seen.add(identity);
    }
  }
});
export type GenerationState = z.infer<typeof GenerationStateSchema>;

const generationDeliveryInputFields = {
  version: z.string().nullable(),
  ...generationOwnerFields,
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
]).superRefine(refineStoredGenerationTarget);
export type GenerationDeliveryInput = z.infer<typeof GenerationDeliveryInputSchema>;

export const GenerationVerificationSchema = strictObj({
  enforcement: generationEnforcementSchema,
  passed: z.boolean(),
  findings: z.array(strictObj({
    code: z.string(),
    ...generationOwnerFields,
    target_file: z.string(),
    message: z.string(),
  }).superRefine(refineStoredGenerationOwner)),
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

/** Historical metadata only; current writes do not contain recovery journals. */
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
  protocol: "spec-lifecycle/2";
  mutationRevision: Specs.MutationRevision;
  committedBatchIds: string[];
  invalidatedBatchIds: string[];
  baseRevision: Specs.MutationRevision;
}

/** Read-only compatibility with already persisted lifecycle records. */
export interface HistoricalVersionLifecycleProjection {
  protocol: "spec-lifecycle/1";
  mutationRevision: Specs.MutationRevision;
  committedBatchIds: string[];
  invalidatedBatchIds: string[];
  startCheckpoint: Specs.MutationRevision;
  checkpoints: Partial<Record<Protocol.Layer, Specs.MutationRevision>>;
}

export interface LayerLifecycleState {
  schema: "ait-layer-lifecycle/2";
  version: Protocol.VersionId;
  instanceId: string;
  epochs: { prd: number; fsd: number; tdd: number };
  originalRequest: { text: string; fingerprint: Protocol.Sha256 } | null;
  base: Specs.MutationSnapshot;
}

export interface ArtifactOriginals {
  schema: "ait-artifact-originals/1";
  version: Protocol.VersionId;
  instanceId: string;
  entries: ({
    target: Protocol.ProjectPath;
    owner: Protocol.ChunkId;
    tdd?: Protocol.SpecFile | undefined;
    ownerFile?: Protocol.SpecFile | undefined;
  } & (
    | { state: "absent" }
    | { state: "loaded"; sha256: Protocol.Sha256; mode: number; bytesFile: string }
    | {
        state: "git";
        sha256: Protocol.Sha256;
        mode: number;
        commit: string;
        blob: string;
        executable: boolean;
        representation: "raw" | "crlf";
      }
  ))[];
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

function refineVersionLifecycleBatchIds(
  lifecycle: { committedBatchIds: string[]; invalidatedBatchIds: string[] },
  ctx: z.RefinementCtx,
): void {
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
}

/** Normal business state; the starting revision identifies its ordinary base. */
export const VersionLifecycleProjectionSchema: z.ZodType<VersionLifecycleProjection> =
  strictObj({
    protocol: z.literal("spec-lifecycle/2"),
    mutationRevision: sha256Schema,
    committedBatchIds: versionLifecycleBatchIdsSchema,
    invalidatedBatchIds: versionLifecycleBatchIdsSchema,
    baseRevision: sha256Schema,
  }).superRefine(refineVersionLifecycleBatchIds);

export const HistoricalVersionLifecycleProjectionSchema: z.ZodType<HistoricalVersionLifecycleProjection> =
  strictObj({
    protocol: z.literal("spec-lifecycle/1"),
    mutationRevision: sha256Schema,
    committedBatchIds: versionLifecycleBatchIdsSchema,
    invalidatedBatchIds: versionLifecycleBatchIdsSchema,
    startCheckpoint: sha256Schema,
    checkpoints: versionLifecycleCheckpointsSchema,
  }).superRefine(refineVersionLifecycleBatchIds);

export const VersionMetaSchema = strictObj({
  version: z.string(),
  projection: z.literal("indexed/1").optional(),
  storage_format: z.literal("delta/1").optional(),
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
  lifecycle: z.union([
    VersionLifecycleProjectionSchema,
    HistoricalVersionLifecycleProjectionSchema,
  ]).optional(),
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

/** Current write shape. Historical records are read through VersionMetaSchema. */
export const SpecEvolutionVersionMetaSchema = VersionMetaSchema.innerType()
  .omit({ recovery_journal: true, phase: true, lifecycle: true })
  .extend({
    phase: opt(SpecEvolutionVersionPhaseSchema, "empty"),
    lifecycle: VersionLifecycleProjectionSchema.optional(),
  })
  .superRefine((meta, ctx) => {
    if (meta.storage_format === "delta/1" && meta.projection !== "indexed/1") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["storage_format"],
        message: "delta/1 storage requires the indexed/1 projection",
      });
    }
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
  });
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
    /** Present in the original graph format only. */
    tdd?: Protocol.SpecFile | undefined;
    owner: Protocol.ChunkId;
    target: Protocol.ProjectPath;
  }

  export interface TestRunExecution {
    select: "file" | { group: string };
    after?: { test: Protocol.ChunkId; run: string }[] | undefined;
    prepare?: string[] | undefined;
    timeoutMs?: number | undefined;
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
      testTdd?: Protocol.SpecFile | undefined;
      scenario: Protocol.ChunkId | null;
      execution?: TestRunExecution | undefined;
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
    testInputCorrection?: {
      owner: Protocol.ChunkId;
      inputFile: Protocol.ProjectPath;
      inputSha256: Protocol.Sha256;
      testOwner: Protocol.ChunkId;
      testFile: Protocol.ProjectPath;
      testSha256: Protocol.Sha256;
      reason: string;
    };
    continuation?: ContinuationDecisionInput;
    migration?: {
      protocol: "spec-migration/1";
      chunks: {
        source_id: string;
        before_hash: string;
        action: "retain" | "replace" | "retire";
        target_ids: string[];
        reason: string;
      }[];
      artifacts: ({
        source_path: string;
        before_sha256: string;
        action: "reuse" | "regenerate" | "retire";
        reason: string;
      } & (
        | { target_tdd_root: string | null; target_owner_chunk?: never }
        | { target_owner_chunk: string | null; target_tdd_root?: never }
      ))[];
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

  export interface ContinuationOrigin {
    id: string;
    sourceSliceId: string;
    sourceVersion: Protocol.VersionRef;
    sourceRevision: SemanticRevision;
    file: Protocol.SpecFile;
    root: Protocol.ChunkId;
    documentSha256: Protocol.Sha256;
    layer: "fsd" | "tdd";
    isolation: {
      kind: "structural" | "dependency";
      providerRoots: Protocol.ChunkId[];
    };
    trigger: {
      baseRevision: MutationRevision;
      changesSha256: Protocol.Sha256;
      layer: Protocol.Layer;
    };
  }

  export interface ContinuationResolution {
    originId: string;
    action: "delete";
    targetRoots: [];
    decisionSha256: Protocol.Sha256;
    retirement: {
      tddRoot: Protocol.ChunkId;
      target: Protocol.ProjectPath;
      bindingSha256: Protocol.Sha256;
    };
  }

  export interface SpecContinuation {
    protocol: "spec-continuation/1";
    origins: ContinuationOrigin[];
    resolutions: ContinuationResolution[];
  }

  export interface ContinuationDecisionInput {
    originId: string;
    action: "retain" | "modify" | "delete";
  }

  export interface SelectedRetirementSource {
    originId: string;
    decisionSha256: Protocol.Sha256;
    bindingSha256: Protocol.Sha256;
    sourceSliceId: string;
    sourceVersion: Protocol.VersionRef;
    sourceRevision: SemanticRevision;
    documentSha256: Protocol.Sha256;
    tddRoot: Protocol.ChunkId;
    target: Protocol.ProjectPath;
  }

  export interface Snapshot {
    /** Missing for the original graph format. */
    graphSchema?: "ait-specgraph/2" | undefined;
    /** Missing for the original full-text revision projection. */
    projection?: IndexedProjection | undefined;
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
      sourceProfile?: Configuration.Profile | undefined;
      sourceGraphSchema?: "ait-specgraph/1" | undefined;
      targetGraphSchema?: "ait-specgraph/2" | undefined;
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
      artifactStates: ({
        sourcePath: Protocol.ProjectPath;
        action: "reuse" | "regenerate" | "retire";
        status: "pending" | "verified" | "stale";
        beforeSha256: Protocol.Sha256;
        currentSha256: Protocol.Sha256 | null;
        evidenceId: string | null;
      } & (
        | { targetTddRoot: Protocol.ChunkId | null; targetOwnerChunk?: never }
        | { targetOwnerChunk: Protocol.ChunkId | null; targetTddRoot?: never }
      ))[];
    };
    interfaceExports: {
      boundary: Protocol.ChunkId;
      symbol: string;
      definition: Protocol.ChunkId;
      implementation: Protocol.ChunkId;
      contractSha256: Protocol.Sha256;
      projectPublic?: true;
    }[];
    dependencyUses: {
      consumer: Protocol.ChunkId;
      provider: Protocol.ChunkId;
      symbols: string[];
      boundaryConsumer: Protocol.ChunkId;
      boundaryProvider: Protocol.ChunkId;
    }[];
    retiring: RetiringSlice[];
    continuation?: SpecContinuation;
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
    /** Present only for a working version stored relative to its effective parent. */
    deltaBase?: IndexedDeltaBase | undefined;
    projection?: IndexedProjection | undefined;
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
    targetFile?: Protocol.ProjectPath | undefined;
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
    tdd?: Protocol.SpecFile | undefined;
    ownerFile?: Protocol.SpecFile | undefined;
    ownerKind?: "tdd-root" | "fsd-test" | "tdd-test" | undefined;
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

export type IndexedProjection = "indexed/1";

/** Effective parent facts used to encode a working version's physical delta. */
export interface IndexedDeltaBase {
  index: Index;
  graph: Graph;
}


export interface Scope {
  ids: Protocol.ChunkId[];
  files: Protocol.SpecFile[];
}

/** Complete files and individual chunk ranges requested for generation. */
export interface GenerationReadSelection {
  files: Protocol.SpecFile[];
  chunks: Protocol.ChunkId[];
  /** Historical PRD ranges needed for the before side of actual migration changes. */
  migrationPrdChunks?: Protocol.ChunkId[];
}

export interface Index {
  documents: { file: Protocol.SpecFile; sha256: Protocol.Sha256 }[];
  chunks: {
    id: Protocol.ChunkId;
    file: Protocol.SpecFile;
    title: string;
    summary: string | null;
    startLine: number;
    range: Specs.ChunkRange;
  }[];
}

export interface Graph {
  /** Present when the effective graph uses direct TEST ownership. */
  graphSchema?: "ait-specgraph/2" | undefined;
  nodes: Specs.NodeFact[];
  edges: Specs.Edge[];
  artifacts: Specs.ArtifactBinding[];
  testCoverage: Specs.TestCoverage[];
  interfaceExports: Specs.Snapshot["interfaceExports"];
  dependencyUses: Specs.Snapshot["dependencyUses"];
}

/** Verified original identities for a settled retirement. */
export type IndexedRetirementBinding = Pick<Specs.RetiringSlice, "id" | "sourceRevision" | "roots" | "reason"> & {
  obligations: Specs.RetiringSlice["obligations"];
  /** Original owner chunk identities verified against the historical index. */
  obligationSources?: Protocol.Source[] | undefined;
  documents: MigrationSourceReference[];
  /** Members of the selected historical documents, verified against the source index. */
  chunkIds?: Protocol.ChunkId[] | undefined;
};

export type IndexedBusiness = Pick<Specs.Snapshot, "retiring" | "continuation" | "migration"> & {
  retirementBindings?: IndexedRetirementBinding[] | undefined;
};
export type IndexedPhysical = { path: Protocol.ProjectPath; before: Foundation.Before };
export type IndexedOrigin = { file: Protocol.SpecFile; path: Protocol.ProjectPath };

export type IndexedRevisions = {
  revision: Specs.SemanticRevision;
  mutationRevision: Specs.MutationRevision;
  storageFingerprint: Specs.StorageFingerprint;
  historyFingerprint: Specs.HistoryFingerprint;
};

export interface IndexedView extends IndexedRevisions {
  deltaBase?: IndexedDeltaBase | undefined;
  project: Protocol.ProjectContext;
  version: Protocol.VersionRef;
  index: Index;
  graph: Graph;
  documents: Specs.DocumentSnapshot[];
  scope: Scope;
  projection: IndexedProjection;
  physical: IndexedPhysical[];
  origins: IndexedOrigin[];
  history: Specs.ChangeHistory | null;
  profileState: Specs.ProfileState;
  policy: Specs.ValidationPolicy;
  business: IndexedBusiness;
  /** Original document identities referenced by the captured migration envelope. */
  migrationSourceReferences?: MigrationSourceReference[] | undefined;
  /** Logical migration sources bound to their physically captured original locations. */
  migrationSourceOrigins?: MigrationSourceOrigin[] | undefined;
  /** Referenced PRD chunk identities bound to the original merged index by the generation reader. */
  migrationPrdSources?: MigrationPrdSource[] | undefined;
}

type GenerationSection = {
  source: Protocol.Source;
  originVersion: Protocol.VersionRef;
  originPath: Protocol.ProjectPath;
  range: Specs.ChunkRange;
  content: string;
};

export interface SelectedGenerationView {
  view: IndexedView;
  sections: GenerationSection[];
  migrationPrdSections?: GenerationSection[];
}

export interface IndexedProposal {
  before: Specs.MutationRevision;
  after: IndexedView;
  touched: Protocol.ChunkId[];
  writes: Foundation.WriteSet;
  report: Protocol.CheckReport;
  batch: Specs.ChangeBatch | null;
}

type SpecsInputCopyResult =
  | { ok: true; value: unknown }
  | { ok: false };

/**
 * Copy ordinary input values and their visible bytes before schema validation.
 * Only recursive data cycles are rejected here; the schemas own type and field
 * validation. Byte views become independent Uint8Arrays, including Buffer views.
 */
function copySpecsInput(
  value: unknown,
  active: WeakSet<object> = new WeakSet(),
): SpecsInputCopyResult {
  if (
    value === null ||
    value === undefined ||
    typeof value === "string" ||
    typeof value === "boolean"
  ) {
    return { ok: true, value };
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? { ok: true, value } : { ok: false };
  }
  if (typeof value !== "object") return { ok: false };

  if (active.has(value)) return { ok: false };
  active.add(value);
  try {
    if (utilTypes.isUint8Array(value)) {
      return { ok: true, value: new Uint8Array(value) };
    }

    if (Array.isArray(value)) {
      const output: unknown[] = [];
      for (let index = 0; index < value.length; index += 1) {
        const item = copySpecsInput(value[index], active);
        if (!item.ok) return item;
        output.push(item.value);
      }
      return { ok: true, value: output };
    }

    // Preserve ordinary non-record types so Zod reports their actual type.
    if (value instanceof Date || value instanceof Map || value instanceof Set ||
        value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
      return { ok: true, value: structuredClone(value) };
    }
    const output = Object.create(null) as Record<string, unknown>;
    for (const [key, entry] of Object.entries(value)) {
      const item = copySpecsInput(entry, active);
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

function specsSchema<T>(schema: z.ZodTypeAny): z.ZodType<T> {
  return z.preprocess((value) => {
    const cloned = copySpecsInput(value);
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
    graphTestExecution: z.literal(true).optional(),
  })
  .strict()
  .refine((policy) => !Object.hasOwn(policy, "graphTestExecution") || policy.graphTestExecution === true, {
    path: ["graphTestExecution"],
    message: "graphTestExecution must be omitted or true",
  });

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

export const SpecsSemanticRevisionSchema = specsSchema<Specs.SemanticRevision>(
  specsSha256,
);
export const SpecsStorageFingerprintSchema =
  specsSchema<Specs.StorageFingerprint>(specsSha256);
export const SpecsMutationRevisionSchema = specsSchema<Specs.MutationRevision>(
  specsSha256,
);
export const SpecsHistoryFingerprintSchema =
  specsSchema<Specs.HistoryFingerprint>(specsSha256);
export const SpecsReportFingerprintSchema = specsSchema<Specs.ReportFingerprint>(
  specsSha256,
);
export const SpecsEvidenceFingerprintSchema =
  specsSchema<Specs.EvidenceFingerprint>(specsSha256);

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
    tdd: specsNonEmptyString.optional(),
    owner: specsNonEmptyString,
    target: specsNonEmptyString,
  })
  .strict();

const specsRunIdentity = specsNonEmptyString.refine(
  (value) => value.trim().length > 0,
  "a TEST execution identity must not be blank",
);
const specsTestRunExecutionRaw = strictObj({
  select: z.union([z.literal("file"), strictObj({ group: specsRunIdentity })]),
  after: z.array(strictObj({ test: specsRunIdentity, run: specsRunIdentity })).optional(),
  prepare: z.array(specsRunIdentity).optional(),
  timeoutMs: specsPositiveInteger.max(2_147_483_647).optional(),
}).superRefine(({ after, prepare }, context) => {
  const references = new Set<string>();
  for (const [index, { test, run }] of (after ?? []).entries()) {
    const key = identityKey([test, run]);
    if (references.has(key)) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ["after", index],
        message: "TEST execution prerequisite references must be unique" });
    }
    references.add(key);
  }
  const preparations = new Set<string>();
  for (const [index, name] of (prepare ?? []).entries()) {
    if (preparations.has(name)) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ["prepare", index],
        message: "TEST execution preparation identities must be unique" });
    }
    preparations.add(name);
  }
});

const specsRequiredRunRaw = strictObj({
  id: specsNonEmptyString,
  testTdd: specsNonEmptyString.optional(),
  scenario: specsNonEmptyString.nullable(),
  execution: specsTestRunExecutionRaw.optional(),
}).superRefine((run, context) => {
  if (Object.hasOwn(run, "execution") && (Object.hasOwn(run, "testTdd") || run.execution === undefined)) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ["execution"],
      message: "execution requires a direct TEST run without testTdd" });
  }
});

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
  .strict()
  .superRefine((coverage, context) => {
    const direct = coverage.requiredRuns[0]?.testTdd === undefined;
    refineTestCoverageFormat(coverage, direct, context);
  });

function refineTestCoverageFormat(
  value: Pick<Specs.TestCoverage, "testTdds" | "requiredRuns">,
  direct: boolean,
  context: z.RefinementCtx,
  path: (string | number)[] = [],
): void {
  if (direct && value.testTdds.length !== 0) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: [...path, "testTdds"],
      message: "direct TEST coverage requires an empty testTdds list" });
  }
  for (const [index, run] of value.requiredRuns.entries()) {
    if ((run.testTdd === undefined) !== direct || (direct && Object.hasOwn(run, "testTdd"))) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: [...path, "requiredRuns", index, "testTdd"],
        message: direct ? "a direct TEST run must omit testTdd" : "a historical TEST run requires testTdd" });
    }
  }
}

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

const specsInterfaceExportFields = strictObj({
  boundary: specsNonEmptyString,
  symbol: specsNonEmptyString,
  definition: specsNonEmptyString,
  implementation: specsNonEmptyString,
  projectPublic: z.literal(true).optional(),
});

function hasValidProjectPublic<T extends { projectPublic?: true | undefined }>(
  record: T,
): record is T & { projectPublic?: true } {
  return !Object.hasOwn(record, "projectPublic") || record.projectPublic === true;
}

const projectPublicIssue = {
  path: ["projectPublic"],
  message: "projectPublic must be omitted or true",
};

const specsInterfaceExportRaw = specsInterfaceExportFields
  .extend({ contractSha256: specsSha256 })
  .refine(hasValidProjectPublic, projectPublicIssue);

const specsInterfaceExportSetRaw = specsInterfaceExportFields
  .refine(hasValidProjectPublic, projectPublicIssue);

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

const migrationDispositionArtifactFields = {
  source_path: specsNonEmptyString,
  before_sha256: specsSha256,
  action: z.enum(["reuse", "regenerate", "retire"]),
  reason: specsNonEmptyString,
};
const migrationDispositionArtifactRaw = z.union([
  strictObj({ ...migrationDispositionArtifactFields, target_tdd_root: specsNonEmptyString.nullable() }),
  strictObj({ ...migrationDispositionArtifactFields, target_owner_chunk: specsNonEmptyString.nullable() })
    .superRefine((value, context) => refineMigrationOwner(value.action, value.target_owner_chunk,
      "target_owner_chunk", context)),
]);

function refineMigrationOwner(
  action: "reuse" | "regenerate" | "retire",
  owner: Protocol.ChunkId | null,
  field: string,
  context: z.RefinementCtx,
): void {
  if ((action === "retire") !== (owner === null)) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: [field],
      message: "retirement requires a null target; reuse and regeneration require a target owner" });
  }
}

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
    artifacts: z.array(migrationDispositionArtifactRaw),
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

const specsOriginId = z.string().regex(/^po-[0-9a-f]{64}$/);
const specsContinuationOriginRaw = z
  .object({
    id: specsOriginId,
    sourceSliceId: specsNonEmptyString,
    sourceVersion: specsVersionRefRaw,
    sourceRevision: specsSha256,
    file: specsNonEmptyString.refine(isCanonicalSpecFile),
    root: specsNonEmptyString,
    documentSha256: specsSha256,
    layer: z.enum(["fsd", "tdd"]),
    isolation: z
      .object({
        kind: z.enum(["structural", "dependency"]),
        providerRoots: z.array(specsNonEmptyString),
      })
      .strict(),
    trigger: z
      .object({
        baseRevision: specsSha256,
        changesSha256: specsSha256,
        layer: specsLayer,
      })
      .strict(),
  })
  .strict()
  .superRefine((value, context) => {
    const result = validateContinuationOrigin(value, "origin");
    if (!result.ok) context.addIssue({ code: z.ZodIssueCode.custom, message: result.error });
  });

const specsContinuationResolutionRaw = z
  .object({
    originId: specsOriginId,
    action: z.literal("delete"),
    targetRoots: z.tuple([]),
    decisionSha256: specsSha256,
    retirement: z
      .object({
        tddRoot: specsNonEmptyString,
        target: specsNonEmptyString.refine(isCanonicalProjectPath),
        bindingSha256: specsSha256,
      })
      .strict(),
  })
  .strict();

const specsSpecContinuationRaw = z
  .object({
    protocol: z.literal("spec-continuation/1"),
    origins: z.array(specsContinuationOriginRaw),
    resolutions: z.array(specsContinuationResolutionRaw),
  })
  .strict()
  .superRefine((value, context) => {
    const result = canonicalContinuation(value, "continuation");
    if (!result.ok) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: result.error });
    } else if (
      result.data.origins.some((origin, index) => origin.id !== value.origins[index]!.id) ||
      result.data.resolutions.some((resolution, index) => resolution.originId !== value.resolutions[index]!.originId)
    ) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: "continuation collections must be sorted by origin identity" });
    }
  });

const specsContinuationDecisionInputRaw = z
  .object({
    originId: specsOriginId,
    action: z.enum(["retain", "modify", "delete"]),
  })
  .strict();

const specsSelectedRetirementSourceRaw = z
  .object({
    originId: specsOriginId,
    decisionSha256: specsSha256,
    bindingSha256: specsSha256,
    sourceSliceId: specsNonEmptyString,
    sourceVersion: specsVersionRefRaw,
    sourceRevision: specsSha256,
    documentSha256: specsSha256,
    tddRoot: specsNonEmptyString,
    target: specsNonEmptyString.refine(isCanonicalProjectPath),
  })
  .strict()
  .superRefine((value, context) => {
    const binding = continuationBindingHash(value);
    if (!binding.ok || binding.data !== value.bindingSha256) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: "retirement binding SHA-256 does not match its source" });
    }
  });

const specsTestInputCorrectionRaw = strictObj({
  owner: specsNonEmptyString,
  inputFile: specsNonEmptyString.refine(isCanonicalProjectPath),
  inputSha256: specsSha256,
  testOwner: specsNonEmptyString,
  testFile: specsNonEmptyString.refine(isCanonicalProjectPath),
  testSha256: specsSha256,
  reason: specsNonEmptyString,
}).superRefine((correction, context) => {
  if (correction.owner === correction.testOwner) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["testOwner"],
      message: "the input and its test must have distinct owners",
    });
  }
  if (projectPathIdentity(correction.inputFile) === projectPathIdentity(correction.testFile)) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["testFile"],
      message: "the input and its test must have distinct project paths",
    });
  }
});

const specsChangeSetRaw = z
  .object({
    decisions: z.array(specsDecisionRaw),
    graph: specsGraphDeltaRaw,
    testInputCorrection: specsTestInputCorrectionRaw.optional(),
    migration: specsMigrationDispositionRaw.optional(),
    continuation: specsContinuationDecisionInputRaw.optional(),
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

const migrationArtifactStateFields = {
  sourcePath: specsNonEmptyString,
  action: z.enum(["reuse", "regenerate", "retire"]),
  status: z.enum(["pending", "verified", "stale"]),
  beforeSha256: specsSha256,
  currentSha256: specsSha256.nullable(),
  evidenceId: specsNonEmptyString.nullable(),
};
const migrationArtifactStateRaw = z.union([
  strictObj({ ...migrationArtifactStateFields, targetTddRoot: specsNonEmptyString.nullable() }),
  strictObj({ ...migrationArtifactStateFields, targetOwnerChunk: specsNonEmptyString.nullable() }),
]);

const specsSnapshotMigrationRaw = z
  .object({
    protocol: z.literal("spec-migration/1"),
    sourceProfile: specsProfile.optional(),
    sourceGraphSchema: z.literal("ait-specgraph/1").optional(),
    targetGraphSchema: z.literal("ait-specgraph/2").optional(),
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
    artifactStates: z.array(migrationArtifactStateRaw),
  })
  .strict()
  .superRefine((migration, context) => {
    const direct = migration.targetGraphSchema === "ait-specgraph/2";
    if (migration.sourceGraphSchema === "ait-specgraph/1") {
      for (const [index, coverage] of migration.sourceTestCoverage.entries()) {
        const run = coverage.requiredRuns.findIndex(({ execution }) => execution !== undefined);
        if (run !== -1) {
          context.addIssue({ code: z.ZodIssueCode.custom,
            path: ["sourceTestCoverage", index, "requiredRuns", run, "execution"],
            message: "a historical graph source must omit TEST execution" });
        }
      }
    }
    for (const [index, disposition] of migration.dispositions.artifacts.entries()) {
      if (("target_owner_chunk" in disposition) !== direct) {
        context.addIssue({ code: z.ZodIssueCode.custom, path: ["dispositions", "artifacts", index],
          message: "migration disposition target must match the target graph format" });
      }
    }
    const dispositionsBySource = direct
      ? new Map(migration.dispositions.artifacts.map((entry) => [entry.source_path, entry]))
      : undefined;
    const sourceDigests = direct
      ? new Map(migration.artifacts.map((entry) => [entry.path, entry.sha256]))
      : undefined;
    for (const [index, state] of migration.artifactStates.entries()) {
      const directState = "targetOwnerChunk" in state;
      const path = ["artifactStates", index];
      if (directState !== direct) {
        context.addIssue({ code: z.ZodIssueCode.custom, path,
          message: "migration artifact state target must match the target graph format" });
        continue;
      }
      if (!directState) continue;

      const disposition = dispositionsBySource?.get(state.sourcePath);
      if (disposition === undefined) {
        // The opening observation has no new owner until this source is dispositioned.
        if (state.targetOwnerChunk !== null || state.action !== "regenerate" ||
            state.status !== "pending" || state.evidenceId !== null ||
            state.currentSha256 !== state.beforeSha256 ||
            sourceDigests?.get(state.sourcePath) !== state.beforeSha256) {
          context.addIssue({ code: z.ZodIssueCode.custom, path,
            message: "migration artifact without a disposition must retain its pending source observation" });
        }
        continue;
      }
      if (!("target_owner_chunk" in disposition) || state.action !== disposition.action ||
          state.beforeSha256 !== disposition.before_sha256 ||
          state.targetOwnerChunk !== disposition.target_owner_chunk) {
        context.addIssue({ code: z.ZodIssueCode.custom, path: [...path, "targetOwnerChunk"],
          message: "migration artifact state must match the accepted disposition for its source path" });
      }
    }
  });

const specsSnapshotObjectRaw = z
  .object({
    graphSchema: z.literal("ait-specgraph/2").optional(),
    projection: z.literal("indexed/1").optional(),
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
    continuation: specsSpecContinuationRaw.optional(),
  })
  .strict();

function refineSnapshot(
  value: Pick<Specs.Snapshot, "chunks" | "artifacts" | "testCoverage" | "retiring" | "graphSchema"> & {
    continuation?: Specs.SpecContinuation | undefined;
    migration?: Pick<NonNullable<Specs.Snapshot["migration"]>, "targetGraphSchema"> | undefined;
  },
  context: z.RefinementCtx,
): void {
  refineGraphFormat(value, value.chunks, value.graphSchema ?? "ait-specgraph/1", context);
  if (value.migration?.targetGraphSchema !== undefined && value.migration.targetGraphSchema !== value.graphSchema) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ["migration", "targetGraphSchema"],
      message: "migration target graph format must match its snapshot" });
  }
  if (value.continuation === undefined) return;
  const result = canonicalContinuation(value.continuation, "snapshot.continuation", value.retiring);
  if (!result.ok) context.addIssue({ code: z.ZodIssueCode.custom, message: result.error });
}

const specsSnapshotRaw = specsSnapshotObjectRaw.superRefine(refineSnapshot);
const specsSnapshotWithoutRevisionRaw = specsSnapshotObjectRaw
  .omit({ revision: true })
  .superRefine(refineSnapshot);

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

export const SpecsBaselineRecordSchema = specsSchema<Specs.BaselineRecord>(
  specsBaselineRecordRaw,
);
export const SpecsBaselineIndexSchema = specsSchema<Specs.BaselineIndex>(
  specsBaselineIndexRaw,
);
export const SpecsStoredGraphSchema = specsSchema<Specs.StoredGraph>(
  specsStoredGraphRaw,
);
export const SpecsChunkSchema = specsSchema<Specs.Chunk>(specsChunkRaw);
export const SpecsEdgeSchema = specsSchema<Specs.Edge>(specsEdgeRaw);
export const SpecsArtifactBindingSchema = specsSchema<Specs.ArtifactBinding>(
  specsArtifactBindingRaw,
);
export const SpecsTestCoverageSchema = specsSchema<Specs.TestCoverage>(
  specsTestCoverageRaw,
);
export const SpecsChunkRangeSchema = specsSchema<Specs.ChunkRange>(
  specsChunkRangeRaw,
);
export const SpecsDocumentSnapshotSchema =
  specsSchema<Specs.DocumentSnapshot>(specsDocumentSnapshotRaw);
export const SpecsChunkSourceRefSchema = specsSchema<Specs.ChunkSourceRef>(
  specsChunkSourceRefRaw,
);
export const SpecsPlacementSchema = specsSchema<Specs.Placement>(
  specsPlacementRaw,
);
export const SpecsNodeFactSchema = specsSchema<Specs.NodeFact>(
  specsNodeFactRaw,
);
export const SpecsDecisionSchema = specsSchema<Specs.Decision>(
  specsDecisionRaw,
);
export const SpecsGraphDeltaSchema = specsSchema<Specs.GraphDelta>(
  specsGraphDeltaRaw,
);
export const SpecsChangeSetSchema = specsSchema<Specs.ChangeSet>(
  specsChangeSetRaw,
);
export const SpecsRetiringSliceSchema = specsSchema<Specs.RetiringSlice>(
  specsRetiringSliceRaw,
);
export const SpecsContinuationOriginSchema = specsSchema<Specs.ContinuationOrigin>(
  specsContinuationOriginRaw,
);
export const SpecsContinuationResolutionSchema = specsSchema<Specs.ContinuationResolution>(
  specsContinuationResolutionRaw,
);
export const SpecsSpecContinuationSchema = specsSchema<Specs.SpecContinuation>(
  specsSpecContinuationRaw,
);
export const SpecsContinuationDecisionInputSchema = specsSchema<Specs.ContinuationDecisionInput>(
  specsContinuationDecisionInputRaw,
);
export const SpecsSelectedRetirementSourceSchema = specsSchema<Specs.SelectedRetirementSource>(
  specsSelectedRetirementSourceRaw,
);
export const SpecsSnapshotSchema = specsSchema<Specs.Snapshot>(
  specsSnapshotRaw,
);
export const SpecsChunkTextSchema = specsSchema<Specs.ChunkText>(
  specsChunkTextRaw,
);
export const SpecsInterfaceTextSchema = specsSchema<Specs.InterfaceText>(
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
  specsSchema<Specs.ParseSpecDocumentInput>(specsParseSpecDocumentInputRaw);
export const SpecsReadChunkInputSchema = specsSchema<Specs.ReadChunkInput>(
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
    deltaBase: z.lazy(() => indexedDeltaBaseRaw).optional(),
    projection: z.literal("indexed/1").optional(),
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
    targetFile: specsNonEmptyString.refine(isCanonicalProjectPath).optional(),
    ownerFile: specsNonEmptyString,
    subjectChunks: z.array(specsNonEmptyString),
    testTdds: z.array(specsNonEmptyString),
    childTests: z.array(specsNonEmptyString),
    unitTargets: z.array(specsNonEmptyString),
    requiredRuns: z.array(specsRequiredRunRaw).min(1),
  })
  .strict()
  .superRefine((test, context) => refineTestCoverageFormat(test,
    test.targetFile !== undefined || test.requiredRuns[0]?.testTdd === undefined, context));

const specsTestScopeRaw = z
  .object({
    revision: specsSha256,
    targets: z.array(specsTestTargetRaw),
    pending: z.array(specsIssueRaw),
  })
  .strict();

const specsArtifactResolutionRaw = z
  .object({
    tdd: specsNonEmptyString.optional(),
    ownerFile: specsNonEmptyString.refine(isCanonicalSpecFile).optional(),
    ownerKind: z.enum(["tdd-root", "fsd-test", "tdd-test"]).optional(),
    fsd: specsNonEmptyString,
    owner: specsNonEmptyString,
    target: specsNonEmptyString,
    revision: specsSha256,
  })
  .strict()
  .superRefine(({ tdd, ownerFile, ownerKind, target }, context) => {
    const legacy = ownerFile === undefined && ownerKind === undefined;
    if (legacy ? tdd === undefined : (
      ownerFile === undefined || ownerKind === undefined ||
      !ownerFile.startsWith(ownerKind === "fsd-test" ? "fsd/" : "tdd/") ||
      (tdd !== undefined && (ownerKind !== "tdd-root" || tdd !== ownerFile)) ||
      !isCanonicalProjectPath(target)
    )) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ["ownerFile"],
        message: "artifact resolution must identify its actual owner file and kind" });
    }
  });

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
  specsSchema<Specs.ValidationPolicy>(specsValidationPolicyRaw);
export const SpecsValidationInputSchema = specsSchema<Specs.ValidationInput>(
  specsValidationInputRaw,
);
export const SpecsChangeBatchSchema = specsSchema<Specs.ChangeBatch>(
  specsChangeBatchRaw,
);
export const SpecsChangeHistorySchema = specsSchema<Specs.ChangeHistory>(
  specsChangeHistoryRaw,
);
export const SpecsStorageRoleSchema = specsSchema<Specs.StorageRole>(
  specsStorageRoleRaw,
);
export const SpecsStorageKeySchema = specsSchema<Specs.StorageKey>(
  specsStorageKeyRaw,
);
export const SpecsStorageEntrySchema = specsSchema<Specs.StorageEntry>(
  specsStorageEntryRaw,
);
export const SpecsLayoutViewSchema = specsSchema<Specs.LayoutView>(
  specsLayoutViewRaw,
);
export const SpecsStorageSnapshotSchema =
  specsSchema<Specs.StorageSnapshot>(specsStorageSnapshotRaw);
export const SpecsProfileStateSchema = specsSchema<Specs.ProfileState>(
  specsProfileStateRaw,
);
export const SpecsMutationSnapshotSchema =
  specsSchema<Specs.MutationSnapshot>(specsMutationSnapshotRaw);

export const LayerLifecycleStateSchema = specsSchema<LayerLifecycleState>(
  strictObj({
    schema: z.literal("ait-layer-lifecycle/2"),
    version: specsVersionId,
    instanceId: specsNonEmptyString,
    epochs: strictObj({
      prd: specsNonNegativeInteger,
      fsd: specsNonNegativeInteger,
      tdd: specsNonNegativeInteger,
    }),
    originalRequest: strictObj({
      text: z.string(),
      fingerprint: specsSha256,
    }).nullable(),
    base: specsMutationSnapshotRaw,
  }),
);

const artifactOriginalFields = {
  target: specsNonEmptyString.refine(isCanonicalProjectPath),
  owner: specsNonEmptyString,
  tdd: specsNonEmptyString.refine(
    (file) => isCanonicalSpecFile(file) && file.startsWith("tdd/"),
  ).optional(),
  ownerFile: specsNonEmptyString.refine(
    (file) => isCanonicalSpecFile(file) && !file.startsWith("prd/"),
  ).optional(),
};

const artifactOriginalMode = specsNonNegativeInteger.max(0o777);
const artifactOriginalGitObjectId = z.string().regex(
  /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/,
  "must be a full lowercase Git object ID",
);

export const ArtifactOriginalsSchema = specsSchema<ArtifactOriginals>(
  strictObj({
    schema: z.literal("ait-artifact-originals/1"),
    version: specsVersionId,
    instanceId: specsNonEmptyString,
    entries: z.array(z.discriminatedUnion("state", [
      strictObj({ ...artifactOriginalFields, state: z.literal("absent") }),
      strictObj({
        ...artifactOriginalFields,
        state: z.literal("loaded"),
        sha256: specsSha256,
        mode: artifactOriginalMode,
        bytesFile: z.string().regex(/^originals\/[0-9a-f]{64}\.bin$/),
      }),
      strictObj({
        ...artifactOriginalFields,
        state: z.literal("git"),
        sha256: specsSha256,
        mode: artifactOriginalMode,
        commit: artifactOriginalGitObjectId,
        blob: artifactOriginalGitObjectId,
        executable: z.boolean(),
        representation: z.enum(["raw", "crlf"]),
      }),
    ])),
  }).superRefine((originals, ctx) => {
    const targets = new Set<string>();
    originals.entries.forEach((entry, index) => {
      if ((entry.tdd === undefined && entry.ownerFile === undefined) ||
          (entry.tdd !== undefined && entry.ownerFile !== undefined && entry.tdd !== entry.ownerFile)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["entries", index, "ownerFile"],
          message: "artifact original requires its actual owner file" });
      }
      const targetKey = projectPathIdentity(entry.target);
      if (targets.has(targetKey)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["entries", index, "target"],
          message: "artifact originals must have unique targets",
        });
      }
      targets.add(targetKey);
      if (entry.state === "loaded") {
        const pathHash = rawSha256(Buffer.from(entry.target, "utf8"));
        if (entry.bytesFile !== `originals/${pathHash}.bin`) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["entries", index, "bytesFile"],
            message: "artifact original bytesFile must match its target path hash",
          });
        }
      } else if (entry.state === "git" && entry.commit.length !== entry.blob.length) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["entries", index, "blob"],
          message: "artifact original commit and blob must use the same Git object ID length",
        });
      }
    });
  }),
);

/** Existing decoder entry for historical snapshot bytes. Version reads the
 * storage envelope and reconstructs its byte arrays before this shape parse;
 * ordinary semantic, storage and history validation remains in the hash path. */
export function parseDecodedCheckpointSnapshot(
  value: unknown,
): z.SafeParseReturnType<unknown, Specs.MutationSnapshot> {
  return (specsMutationSnapshotRaw as unknown as z.ZodType<Specs.MutationSnapshot>)
    .safeParse(value);
}

/** Reuse the ordinary hash algorithm for the decoder's parsed snapshot. */
export function hashDecodedMutationSnapshot(
  snapshot: Omit<Specs.MutationSnapshot, "revision">,
): Protocol.Result<Specs.MutationRevision> {
  return hashParsedMutation(snapshot);
}

export const SpecsEvidenceCheckSchema = specsSchema<Specs.EvidenceCheck>(
  specsEvidenceCheckRaw,
);
export const SpecsVerifiedEvidenceSnapshotSchema =
  specsSchema<Specs.VerifiedEvidenceSnapshot>(specsVerifiedEvidenceSnapshotRaw);
export const SpecsConfirmationSchema = specsSchema<Specs.Confirmation>(
  specsConfirmationRaw,
);
export const SpecsRestoreScopeSchema = specsSchema<Specs.RestoreScope>(
  specsRestoreScopeRaw,
);
export const SpecsRestorePlanSchema = specsSchema<Specs.RestorePlan>(
  specsRestorePlanRaw,
);
export const SpecsProposalSchema = specsSchema<Specs.Proposal>(
  specsProposalRaw,
);
export const SpecsTestTargetSchema = specsSchema<Specs.TestTarget>(
  specsTestTargetRaw,
);
export const SpecsTestScopeSchema = specsSchema<Specs.TestScope>(
  specsTestScopeRaw,
);
export const SpecsArtifactResolutionSchema =
  specsSchema<Specs.ArtifactResolution>(specsArtifactResolutionRaw);
export const SpecsParsedSpecChunkSchema =
  specsSchema<Specs.ParsedSpecChunk>(specsParsedSpecChunkRaw);
export const SpecsParsedSpecDocumentSchema =
  specsSchema<Specs.ParsedSpecDocument>(specsParsedSpecDocumentRaw);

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
      `${label} could not be read as specification data`,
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
  | "semantic-indexed"
  | "storage-indexed"
  | "mutation-indexed"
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

function canonicalDocuments<T extends MigrationSourceReference>(
  documents: readonly T[],
  label: string,
): Protocol.Result<T[]> {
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
  schema?: SpecGraphFormat,
): Protocol.Result<Specs.ArtifactBinding[]> {
  if (schema === "ait-specgraph/2" || (schema === undefined && artifacts.every(({ tdd }) => tdd === undefined))) {
    return sortUniqueBy(artifacts, (artifact) => artifact.owner,
      (left, right) => compareText(left.owner, right.owner), label);
  }
  return sortUniqueBy(
    artifacts,
    (artifact) => identityKey([artifact.tdd ?? null, artifact.owner]),
    (left, right) => compareFields([left.tdd ?? "", left.owner], [right.tdd ?? "", right.owner]),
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
    requiredRuns: requiredRuns.data.map((run) => {
      if (run.execution === undefined) return run;
      const { select, after, prepare, timeoutMs } = run.execution;
      return {
        ...run,
        execution: {
          select,
          ...(after === undefined ? {} : {
            after: [...after].sort((left, right) => compareFields([left.test, left.run], [right.test, right.run])),
          }),
          ...(prepare === undefined ? {} : { prepare: [...prepare].sort(compareText) }),
          ...(timeoutMs === undefined ? {} : { timeoutMs }),
        },
      };
    }),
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
  const outputOwners = new Set<Protocol.ChunkId>();
  const sourcePaths = new Set<Protocol.ProjectPath>();
  for (const artifact of artifacts.data) {
    if (artifact.target_owner_chunk === undefined) continue;
    const key = projectPathIdentity(artifact.source_path);
    if (!isCanonicalProjectPath(artifact.source_path) || sourcePaths.has(key)) {
      return specsFailure("SOURCE_INVALID", "Migration must identify a unique canonical source path", `${label}.artifacts`);
    }
    sourcePaths.add(key);
    if (artifact.target_owner_chunk === null) continue;
    if (outputOwners.has(artifact.target_owner_chunk)) {
      return specsFailure("TARGET_NOT_UNIQUE", "Migration requires a distinct output owner for each source file", `${label}.artifacts`);
    }
    outputOwners.add(artifact.target_owner_chunk);
  }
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

/** New continuation identities use raw canonical JSON, not a spec hash domain. */
function continuationJsonHash(value: unknown): Protocol.Result<Protocol.Sha256> {
  const encoded = canonicalJson(value);
  return encoded.ok
    ? specsSuccess(rawSha256(Buffer.from(encoded.data, "utf8")))
    : encoded;
}

function continuationBindingHash(value: {
  tddRoot: Protocol.ChunkId;
  target: Protocol.ProjectPath;
  sourceSliceId: string;
  sourceRevision: Specs.SemanticRevision;
  documentSha256: Protocol.Sha256;
}): Protocol.Result<Protocol.Sha256> {
  return continuationJsonHash({
    tddRoot: value.tddRoot,
    target: value.target,
    sourceSliceId: value.sourceSliceId,
    sourceRevision: value.sourceRevision,
    documentSha256: value.documentSha256,
  });
}

function validateContinuationOrigin(
  origin: Specs.ContinuationOrigin,
  label: string,
): Protocol.Result<null> {
  const providers = sortUniqueStrings(origin.isolation.providerRoots, `${label}.isolation.providerRoots`);
  if (!providers.ok) return providers;
  if (
    providers.data.some((id, index) => id !== origin.isolation.providerRoots[index]) ||
    (origin.isolation.kind === "structural" && providers.data.length !== 0) ||
    (origin.isolation.kind === "dependency" && providers.data.length === 0) ||
    !origin.file.startsWith(`${origin.layer}/`)
  ) {
    return specsFailure("SOURCE_INVALID", `${label} has an invalid layer or isolation provider set`, label);
  }
  const { id: _id, layer: _layer, ...source } = origin;
  const expected = continuationJsonHash({ domain: "ait-pending-origin/1", ...source });
  if (!expected.ok) return expected;
  if (origin.id !== `po-${expected.data}`) {
    return specsFailure("SOURCE_INVALID", `${label} id does not match its immutable origin`, `${label}.id`);
  }
  return specsSuccess(null);
}

function canonicalContinuation(
  value: Specs.SpecContinuation,
  label: string,
  sourceSlices?: readonly Specs.RetiringSlice[],
): Protocol.Result<Specs.SpecContinuation> {
  const origins = sortUniqueBy(value.origins, (origin) => origin.id,
    (left, right) => compareText(left.id, right.id), `${label}.origins`);
  if (!origins.ok) return origins;
  const resolutions = sortUniqueBy(value.resolutions, (resolution) => resolution.originId,
    (left, right) => compareText(left.originId, right.originId), `${label}.resolutions`);
  if (!resolutions.ok) return resolutions;
  const byId = new Map(origins.data.map((origin) => [origin.id, origin]));
  const slices = new Map<string, Specs.RetiringSlice>();
  for (const slice of sourceSlices ?? []) {
    if (slices.has(slice.id)) {
      return specsFailure("SOURCE_INVALID", `${label} source slice id is duplicated`, label);
    }
    slices.set(slice.id, slice);
  }
  const verifiedSlices = new Set<string>();
  for (const origin of origins.data) {
    const valid = validateContinuationOrigin(origin, `${label}.origins.${origin.id}`);
    if (!valid.ok) return valid;
    if (sourceSlices === undefined) continue;
    const slice = slices.get(origin.sourceSliceId);
    if (slice === undefined || slice.sourceRevision !== origin.sourceRevision) {
      return specsFailure("SOURCE_MISSING", `${label} origin has no exact source slice/revision`, label);
    }
    if (!verifiedSlices.has(slice.id)) {
      const documentSet = validateDocumentSet(slice.documents, slice.chunks, `${label}.source.${slice.id}`);
      if (!documentSet.ok) return documentSet;
      verifiedSlices.add(slice.id);
    }
    const document = slice.documents.find((item) => item.file === origin.file);
    const fileChunks = slice.chunks.filter((chunk) => chunk.file === origin.file);
    const roots = fileChunks.filter((chunk) => chunk.role === "root");
    if (
      document === undefined || document.sha256 !== origin.documentSha256 ||
      !sameVersion(document.version, origin.sourceVersion) ||
      roots.length !== 1 || roots[0]!.id !== origin.root ||
      roots[0]!.containingChunk !== null ||
      fileChunks.some((chunk) => chunk.layer !== origin.layer) ||
      !fileChunks.some((chunk) => chunk.role === "test") ||
      slice.obligations.length !== 0
    ) {
      return specsFailure("SOURCE_INVALID", `${label} origin does not match its complete original file/root/TEST`, label);
    }
    for (const provider of origin.isolation.providerRoots) {
      if (!slice.chunks.some((chunk) => chunk.id === provider && chunk.role === "root")) {
        return specsFailure("SOURCE_MISSING", `${label} isolation provider has no original file root`, label);
      }
    }
  }
  const selectedOrigins = new Set<string>();
  const selectedOwners = new Set<string>();
  const selectedTargets = new Set<string>();
  for (const resolution of resolutions.data) {
    const origin = byId.get(resolution.originId);
    if (origin === undefined || origin.layer !== "tdd" || resolution.retirement.tddRoot !== origin.root) {
      return specsFailure("SOURCE_INVALID", `${label} resolution has no exact TDD origin`, label);
    }
    const expected = continuationBindingHash({ ...origin, ...resolution.retirement });
    if (!expected.ok) return expected;
    if (expected.data !== resolution.retirement.bindingSha256) {
      return specsFailure("SOURCE_INVALID", `${label} resolution binding SHA-256 does not match its source`, label);
    }
    if (sourceSlices !== undefined) {
      const bindings = slices.get(origin.sourceSliceId)!.artifacts.filter((binding) => binding.owner === origin.root);
      const binding = bindings[0];
      const owner = slices.get(origin.sourceSliceId)!.chunks.find((chunk) => chunk.id === origin.root);
      if (bindings.length !== 1 || binding === undefined ||
          (binding.tdd ?? owner?.file) !== origin.file || binding.target !== resolution.retirement.target) {
        return specsFailure("SOURCE_INVALID", `${label} resolution does not select the unique original binding`, label);
      }
    }
    // Canonical project paths already exclude slashes/dot aliases. Match the
    // existing target identity's platform case rule without importing its owner.
    const targetKey = process.platform === "win32"
      ? resolution.retirement.target.toLowerCase()
      : resolution.retirement.target;
    if (selectedOwners.has(origin.root) || selectedTargets.has(targetKey)) {
      return specsFailure("TARGET_NOT_UNIQUE", `${label} selected delete has a duplicate owner or target`, label);
    }
    selectedOrigins.add(origin.id);
    selectedOwners.add(origin.root);
    selectedTargets.add(targetKey);
  }
  const pendingSources = new Set<string>();
  for (const origin of origins.data) {
    if (selectedOrigins.has(origin.id)) continue;
    const key = identityKey([
      versionIdentity(origin.sourceVersion), origin.file, origin.root,
      origin.sourceRevision, origin.documentSha256,
    ]);
    if (pendingSources.has(key)) {
      return specsFailure("SOURCE_INVALID", `${label} contains duplicate pending file/root/source references`, label);
    }
    pendingSources.add(key);
  }
  return specsSuccess({ protocol: "spec-continuation/1", origins: origins.data, resolutions: resolutions.data });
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
  const continuation = changes.continuation === undefined ? {} : { continuation: changes.continuation };
  const testInputCorrection = changes.testInputCorrection === undefined
    ? {}
    : { testInputCorrection: changes.testInputCorrection };
  if (changes.migration === undefined) {
    return specsSuccess({ decisions: changes.decisions, graph: graph.data, ...continuation, ...testInputCorrection });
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
    ...continuation,
    ...testInputCorrection,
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

function canonicalSnapshotMigration(migration: NonNullable<Specs.Snapshot["migration"]>): Protocol.Result<Record<string, unknown>> {
  const sourceDocumentsValid = validateDocumentSet(
    migration.sourceDocuments,
    migration.sourceChunks,
    "snapshot.migration.source",
  );
  if (!sourceDocumentsValid.ok) return sourceDocumentsValid;
  const sourceChunks = canonicalChunks(
    migration.sourceChunks,
    "snapshot.migration.sourceChunks",
  );
  if (!sourceChunks.ok) return sourceChunks;
  const sourceDocuments = canonicalDocuments(
    migration.sourceDocuments,
    "snapshot.migration.sourceDocuments",
  );
  if (!sourceDocuments.ok) return sourceDocuments;
  const sourceEdges = canonicalEdges(
    migration.sourceEdges,
    "snapshot.migration.sourceEdges",
  );
  if (!sourceEdges.ok) return sourceEdges;
  const sourceCoverage = canonicalCoverage(
    migration.sourceTestCoverage,
    "snapshot.migration.sourceTestCoverage",
  );
  if (!sourceCoverage.ok) return sourceCoverage;
  const sourceExports = canonicalInterfaceExports(
    migration.sourceInterfaceExports,
    "snapshot.migration.sourceInterfaceExports",
  );
  if (!sourceExports.ok) return sourceExports;
  const sourceUses = canonicalDependencyUses(
    migration.sourceDependencyUses,
    "snapshot.migration.sourceDependencyUses",
  );
  if (!sourceUses.ok) return sourceUses;
  const migrationArtifacts = sortUniqueBy(
    migration.artifacts,
    (item) => item.path,
    (left, right) => compareText(left.path, right.path),
    "snapshot.migration.artifacts",
  );
  if (!migrationArtifacts.ok) return migrationArtifacts;
  const auxiliaryFiles = sortUniqueBy(
    migration.auxiliaryFiles,
    (item) => item.path,
    (left, right) => compareText(left.path, right.path),
    "snapshot.migration.auxiliaryFiles",
  );
  if (!auxiliaryFiles.ok) return auxiliaryFiles;
  const dispositions = canonicalMigrationDisposition(
    migration.dispositions,
    "snapshot.migration.dispositions",
  );
  if (!dispositions.ok) return dispositions;
  const expectedArtifacts = sortUniqueBy(
    migration.expectedArtifacts,
    (item) => item.path,
    (left, right) => compareText(left.path, right.path),
    "snapshot.migration.expectedArtifacts",
  );
  if (!expectedArtifacts.ok) return expectedArtifacts;
  const artifactStates = sortUniqueBy(
    migration.artifactStates,
    (item) => item.sourcePath,
    (left, right) => compareText(left.sourcePath, right.sourcePath),
    "snapshot.migration.artifactStates",
  );
  if (!artifactStates.ok) return artifactStates;
  const authorizedEffects: typeof migration.authorizedEffects = [];
  for (
    let index = 0;
    index < migration.authorizedEffects.length;
    index += 1
  ) {
    const effect = migration.authorizedEffects[index]!;
    const paths = sortUniqueStrings(
      effect.paths,
      `snapshot.migration.authorizedEffects[${index}].paths`,
    );
    if (!paths.ok) return paths;
    authorizedEffects.push({ ...effect, paths: paths.data });
  }
  return specsSuccess({
    ...migration,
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
  });
}

/** Canonical projection over this call's validated input copy. */
function semanticProjectionFromParsed(
  value: Omit<Specs.Snapshot, "revision">,
): Protocol.Result<Record<string, unknown>> {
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
  const artifacts = canonicalArtifacts(value.artifacts, "snapshot.artifacts", value.graphSchema ?? "ait-specgraph/1");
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
  const continuation = value.continuation === undefined
    ? undefined
    : canonicalContinuation(value.continuation, "snapshot.continuation", value.retiring);
  if (continuation !== undefined && !continuation.ok) return continuation;
  const projectedRetiring: Record<string, unknown>[] = [];
  for (let index = 0; index < retiring.data.length; index += 1) {
    const projected = canonicalRetiringSlice(
      retiring.data[index]!,
      `snapshot.retiring[${index}]`,
    );
    if (!projected.ok) return projected;
    projectedRetiring.push(projected.data);
  }

  const migration = value.migration === undefined ? undefined : canonicalSnapshotMigration(value.migration);
  if (migration !== undefined && !migration.ok) return migration;

  return specsSuccess({
    ...(value.graphSchema === undefined ? {} : { graphSchema: value.graphSchema }),
    profile: value.profile,
    version: value.version,
    chunks: chunks.data,
    edges: edges.data,
    documents: documents.data,
    artifacts: artifacts.data,
    testCoverage: coverage.data,
    ...(migration === undefined ? {} : { migration: migration.data }),
    interfaceExports: exports.data,
    dependencyUses: uses.data,
    retiring: projectedRetiring,
    ...(continuation === undefined ? {} : { continuation: continuation.data }),
  });
}

export function hashSnapshot(snapshot: Omit<Specs.Snapshot, "revision">): Protocol.Result<Specs.SemanticRevision>;
export function hashSnapshot(view: IndexedView): Protocol.Result<Specs.SemanticRevision>;
export function hashSnapshot(
  input: Omit<Specs.Snapshot, "revision"> | IndexedView,
): Protocol.Result<Specs.SemanticRevision> {
  if (input !== null && typeof input === "object" && "index" in input && "graph" in input) {
    const parsed = parseIndexedView(input);
    return parsed.ok ? hashIndexedSemantic(parsed.data) : parsed;
  }
  const parsed = parseSpecs(
    specsSchema<Omit<Specs.Snapshot, "revision">>(specsSnapshotWithoutRevisionRaw),
    input,
    "snapshot",
  );
  return parsed.ok ? hashParsedSnapshot(parsed.data) : parsed;
}

function hashParsedSnapshot(
  snapshot: Omit<Specs.Snapshot, "revision">,
): Protocol.Result<Specs.SemanticRevision> {
  if (snapshot.projection === "indexed/1") {
    const index = canonicalIndexFile(snapshot);
    if (!index.ok) return index;
    const graph = canonicalGraphFile(snapshot);
    if (!graph.ok) return graph;
    return hashIndexedSemantic({
      version: snapshot.version,
      projection: snapshot.projection,
      index: index.data,
      graph: graphFacts(graph.data),
      business: snapshot,
    });
  }
  const projection = semanticProjectionFromParsed(snapshot);
  return projection.ok ? domainHash("semantic", projection.data) : projection;
}

/** Shape validation is complete; raw bytes and canonical storage invariants
 * are checked against this call's captured values below. */
function storageProjectionFromParsed(
  value: Omit<Specs.StorageSnapshot, "fingerprint">,
): Protocol.Result<Record<string, unknown>> {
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
  const parsed = parseSpecs(
    specsSchema<Omit<Specs.StorageSnapshot, "fingerprint">>(specsStorageSnapshotWithoutFingerprintRaw),
    storage,
    "storage",
  );
  return parsed.ok ? hashParsedStorage(parsed.data) : parsed;
}

function hashParsedStorage(
  storage: Omit<Specs.StorageSnapshot, "fingerprint">,
): Protocol.Result<Specs.StorageFingerprint> {
  if (storage.deltaBase !== undefined &&
      (storage.projection !== "indexed/1" || storage.layout.view.version.kind !== "version")) {
    return specsFailure("SOURCE_INVALID", "A delta base requires indexed working-version storage", "storage.deltaBase");
  }
  if (storage.projection === "indexed/1") {
    const physical: IndexedPhysical[] = [];
    const paths = new Set<Protocol.ProjectPath>();
    for (const entry of storage.entries) {
      if (paths.has(entry.path) || !isCanonicalProjectPath(entry.path)) {
        return indexedSourceFailure("SOURCE_INVALID", "Invalid or duplicate captured storage path", { file: entry.path });
      }
      paths.add(entry.path);
      if (entry.state === "loaded" && entry.sha256 !== rawSha256(entry.bytes)) {
        return indexedSourceFailure("SOURCE_INVALID", "Captured storage bytes do not match their digest", { file: entry.path });
      }
      physical.push({ path: entry.path, before: beforeFor(entry) });
    }
    return hashIndexedStorage(physical, storage.layout.view, storage.layout.profilePath);
  }
  const projection = storageProjectionFromParsed(storage);
  return projection.ok ? domainHash("storage", projection.data) : projection;
}

function canonicalHistory(
  history: Specs.ChangeHistory | null,
  label: string,
): Protocol.Result<Record<string, unknown> | null> {
  if (history === null) return specsSuccess(null);
  const parsed = parseSpecs(SpecsChangeHistorySchema, history, label);
  if (!parsed.ok) return parsed;
  return canonicalHistoryFromParsed(parsed.data, label);
}

function canonicalHistoryFromParsed(
  history: Specs.ChangeHistory | null,
  label: string,
): Protocol.Result<Record<string, unknown> | null> {
  if (history === null) return specsSuccess(null);
  const batches: Record<string, unknown>[] = [];
  const ids = new Set<string>();
  for (let index = 0; index < history.batches.length; index += 1) {
    const batch = history.batches[index]!;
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
    protocol: history.protocol,
    basedOnRevision: history.basedOnRevision,
    batches,
  });
}

export function hashChangeBatch(
  batch: Omit<Specs.ChangeBatch, "id">,
): Protocol.Result<Protocol.Sha256> {
  const parsed = parseSpecs(
    specsSchema<Omit<Specs.ChangeBatch, "id">>(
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

function hashParsedHistory(
  history: Specs.ChangeHistory | null,
): Protocol.Result<Specs.HistoryFingerprint> {
  const projection = canonicalHistoryFromParsed(history, "history");
  return projection.ok ? domainHash("history", projection.data) : projection;
}

export function hashMutation(
  snapshot: Omit<Specs.MutationSnapshot, "revision">,
): Protocol.Result<Specs.MutationRevision> {
  const parsed = parseSpecs(
    specsSchema<Omit<Specs.MutationSnapshot, "revision">>(
      specsMutationSnapshotWithoutRevisionRaw,
    ),
    snapshot,
    "mutation",
  );
  if (!parsed.ok) return parsed;
  return hashParsedMutation(parsed.data);
}

/** Reuse already parsed values while retaining all ordinary content checks. */
function hashParsedMutation(
  snapshot: Omit<Specs.MutationSnapshot, "revision">,
): Protocol.Result<Specs.MutationRevision> {
  if (snapshot.semantic.projection !== snapshot.storage.projection) {
    return specsFailure("SOURCE_INVALID", "Semantic and storage revision projections differ", "mutation.storage.projection");
  }
  const semantic = hashParsedSnapshot((({ revision: _revision, ...rest }) => rest)(snapshot.semantic));
  if (!semantic.ok) return semantic;
  if (semantic.data !== snapshot.semantic.revision) {
    return specsFailure(
      "SOURCE_INVALID",
      "mutation semantic revision does not match semantic content",
      "mutation.semantic.revision",
    );
  }
  const storage = hashParsedStorage(snapshot.storage);
  if (!storage.ok) return storage;
  if (storage.data !== snapshot.storage.fingerprint) {
    return specsFailure(
      "SOURCE_INVALID",
      "mutation storage fingerprint does not match storage content",
      "mutation.storage.fingerprint",
    );
  }
  const history = hashParsedHistory(snapshot.history);
  if (!history.ok) return history;
  if (snapshot.semantic.projection === "indexed/1") {
    return hashIndexedMutation({
      revision: semantic.data,
      storageFingerprint: storage.data,
      historyFingerprint: history.data,
      policy: snapshot.policy,
      profileState: snapshot.profileState,
    });
  }
  const policy = canonicalPolicy(snapshot.policy, "mutation.policy");
  if (!policy.ok) return policy;
  return domainHash("mutation", {
    semanticRevision: snapshot.semantic.revision,
    storageFingerprint: snapshot.storage.fingerprint,
    policy: policy.data,
    profileState: snapshot.profileState,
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
    specsSchema<{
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
    specsSchema<Omit<Specs.VerifiedEvidenceSnapshot, "fingerprint">>(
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

type SpecGraphFormat = "ait-specgraph/1" | "ait-specgraph/2";
type GraphRows = Omit<Graph, "graphSchema">;
type CanonicalGraphFile = GraphRows & { schema: SpecGraphFormat };

function refineGraphFormat(
  graph: Pick<GraphRows, "artifacts" | "testCoverage">,
  nodes: readonly Specs.NodeFact[],
  schema: SpecGraphFormat,
  context: z.RefinementCtx,
): void {
  const direct = schema === "ait-specgraph/2";
  const nodesById = direct ? new Map(nodes.map(node => [node.id, node])) : undefined;
  const owners = new Set<Protocol.ChunkId>();
  const targets = new Set<Protocol.ProjectPath>();
  for (const [index, binding] of graph.artifacts.entries()) {
    if ((binding.tdd === undefined) !== direct || (direct && Object.hasOwn(binding, "tdd"))) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ["artifacts", index, "tdd"],
        message: direct ? "a direct graph binding must omit tdd" : "an original graph binding requires tdd" });
    }
    if (nodesById === undefined) continue;
    const owner = nodesById.get(binding.owner);
    const root = owner?.containingChunk == null ? undefined : nodesById.get(owner.containingChunk);
    const ordinary = owner?.layer === "tdd" && owner.role === "root" && owner.containingChunk === null;
    const test = owner?.role === "test" && owner.layer !== "prd" && root?.role === "root" &&
      root.layer === owner.layer && root.file === owner.file && root.containingChunk === null;
    if ((!ordinary && !test) || owner === undefined || !isCanonicalSpecFile(owner.file) ||
        !owner.file.startsWith(`${owner.layer}/`)) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ["artifacts", index, "owner"],
        message: "artifact owner must be a TDD root or a TEST belonging to its actual file root" });
    }
    if (!isCanonicalProjectPath(binding.target)) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ["artifacts", index, "target"],
        message: "a direct graph target must be a canonical project path" });
    }
    const target = projectPathIdentity(binding.target);
    if (owners.has(binding.owner) || targets.has(target)) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ["artifacts", index],
        message: "artifact owner and normalized target must each be unique" });
    }
    owners.add(binding.owner);
    targets.add(target);
  }
  for (const [index, coverage] of graph.testCoverage.entries()) {
    refineTestCoverageFormat(coverage, direct, context, ["testCoverage", index]);
    if (nodesById === undefined) continue;
    const owner = nodesById.get(coverage.test);
    if (owner?.role !== "test" || owner.layer !== (coverage.kind === "unit" ? "tdd" : "fsd")) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ["testCoverage", index, "test"],
        message: "unit and module coverage require a TEST in the corresponding TDD or FSD" });
    }
  }
}

function graphFacts(value: CanonicalGraphFile): Graph {
  const { schema, ...rows } = value;
  return schema === "ait-specgraph/2" ? { ...rows, graphSchema: schema } : rows;
}
type CanonicalIndexFile = Index & { schema: "ait-spec-index/1"; projection?: IndexedProjection | undefined };

type CanonicalProfileFile = {
  schema: "ait-project-profile/1";
  profile: "spec-evolution/1";
  basedOnVersion: Protocol.VersionId | null;
};

const indexedGraphRowsRaw = z
  .object({
    nodes: z.array(specsNodeFactRaw),
    edges: z.array(specsEdgeRaw),
    artifacts: z.array(specsArtifactBindingRaw),
    testCoverage: z.array(specsTestCoverageRaw),
    interfaceExports: z.array(specsInterfaceExportRaw),
    dependencyUses: z.array(specsDependencyUseRaw),
  })
  .strict();

const indexedIndexRaw = z
  .object({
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

const indexedGraphRaw = indexedGraphRowsRaw.extend({ graphSchema: z.literal("ait-specgraph/2").optional() })
  .superRefine((graph, context) => refineGraphFormat(graph, graph.nodes, graph.graphSchema ?? "ait-specgraph/1", context));
const specsGraphFileRaw = indexedGraphRowsRaw.extend({ schema: z.enum(["ait-specgraph/1", "ait-specgraph/2"]) })
  .superRefine((graph, context) => refineGraphFormat(graph, graph.nodes, graph.schema, context));
const specsIndexFileRaw = indexedIndexRaw.extend({
  schema: z.literal("ait-spec-index/1"),
  projection: z.literal("indexed/1").optional(),
});

const indexedDeltaBaseRaw = strictObj({ index: indexedIndexRaw, graph: indexedGraphRaw });

const migrationSourceReferenceRaw = strictObj({
  file: specsNonEmptyString.refine(isCanonicalSpecFile),
  version: specsVersionRefRaw,
  sha256: specsSha256,
});
const indexedRetirementBindingRaw = specsRetiringSliceRaw.pick({
  id: true, sourceRevision: true, roots: true, reason: true, obligations: true,
}).extend({
  obligationSources: z.array(specsSourceRaw).optional(),
  documents: z.array(migrationSourceReferenceRaw),
  // Keep the chunk parser's ID grammar without a runtime dependency on the parser.
  chunkIds: z.array(z.string().regex(/^\[(PRD|FSD|TDD)\]-[a-z0-9_]+(-[a-z0-9_]+)*(:[A-Za-z0-9_]+)?$/)).optional(),
}).superRefine(({ chunkIds, roots, obligations, obligationSources }, context) => {
  if (obligations.length !== (obligationSources?.length ?? 0)) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ["obligations"],
      message: "Each indexed retirement obligation requires one original owner source" });
  }
  if (chunkIds === undefined) return;
  const members = new Set(chunkIds);
  if (members.size !== chunkIds.length) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ["chunkIds"], message: "Duplicate retirement chunk identity" });
  }
  if (roots.some((root) => !members.has(root))) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ["chunkIds"], message: "Retirement chunk identities must include every root" });
  }
});
const indexedBusinessRaw = specsSnapshotObjectRaw.pick({ retiring: true, continuation: true, migration: true })
  .extend({ retirementBindings: z.array(indexedRetirementBindingRaw).optional() });
const indexedPhysicalRaw = strictObj({ path: specsNonEmptyString, before: specsBeforeRaw });
const indexedOriginRaw = strictObj({ file: specsNonEmptyString, path: specsNonEmptyString });
const migrationSourceOriginRaw = migrationSourceReferenceRaw.extend({
  originPath: specsNonEmptyString,
  originVersion: specsVersionRefRaw,
});
const migrationChunkReferenceRaw = specsChunkRaw.omit({ content: true });
const indexedViewRaw = strictObj({
  deltaBase: indexedDeltaBaseRaw.optional(),
  project: specsProjectContextRaw,
  version: specsVersionRefRaw,
  index: indexedIndexRaw,
  graph: indexedGraphRaw,
  documents: z.array(specsDocumentSnapshotRaw),
  scope: strictObj({ ids: z.array(specsNonEmptyString), files: z.array(specsNonEmptyString) }),
  projection: z.literal("indexed/1"),
  physical: z.array(indexedPhysicalRaw),
  origins: z.array(indexedOriginRaw),
  history: specsChangeHistoryRaw.nullable(),
  profileState: specsProfileStateRaw,
  policy: specsValidationPolicyRaw,
  business: indexedBusinessRaw,
  migrationSourceReferences: z.array(migrationSourceReferenceRaw).optional(),
  migrationSourceOrigins: z.array(migrationSourceOriginRaw).optional(),
  migrationPrdSources: z.array(migrationChunkReferenceRaw).optional(),
  revision: specsSha256.optional(),
  mutationRevision: specsSha256.optional(),
  storageFingerprint: specsSha256.optional(),
  historyFingerprint: specsSha256.optional(),
});

export type IndexedViewInput = Omit<IndexedView, keyof IndexedRevisions> & Partial<IndexedRevisions>;

function parseIndexedView(input: IndexedViewInput, captured = false): Protocol.Result<IndexedViewInput> {
  const parsed = parseSpecs(specsSchema<IndexedViewInput>(indexedViewRaw), input, "indexedView");
  if (!parsed.ok) return parsed;
  const valid = validateIndexedSources(parsed.data, captured);
  return valid.ok ? parsed : valid;
}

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

type MigrationStorageState = NonNullable<Specs.Snapshot["migration"]>;
export type MigrationSourceReference = Pick<Specs.DocumentSnapshot, "file" | "version" | "sha256">;
export type MigrationSourceOrigin = MigrationSourceReference & {
  originPath: Protocol.ProjectPath;
  originVersion: Protocol.VersionRef;
};

export type MigrationPrdSource = Omit<Specs.Chunk, "content">;

const compactMigrationFileRaw = strictObj({
  schema: z.literal("spec-migration/1"),
  sourceEncoding: z.literal("document-references/1"),
  state: z.object({
    sourceDocuments: z.array(z.union([specsDocumentSnapshotRaw, migrationSourceReferenceRaw])),
    sourceChunks: z.array(z.union([specsChunkRaw, migrationChunkReferenceRaw])),
  }).passthrough().refine((state) => state.sourceDocuments.some((document) => !("content" in document))),
});

const specsRetiringFileLegacyRaw = z
  .object({
    schema: z.literal("ait-spec-retiring/1"),
    slices: z.array(specsRetiringSliceRaw),
    continuation: specsSpecContinuationRaw.optional(),
  })
  .strict()
  .superRefine((value, context) => {
    if (value.continuation === undefined) return;
    const result = canonicalContinuation(value.continuation, "retiring.continuation", value.slices);
    if (!result.ok) context.addIssue({ code: z.ZodIssueCode.custom, message: result.error });
  });

/** Decode shared original documents; legacy inline records remain readable. */
export type RetirementSource = Pick<Specs.RetiringSlice,
  "chunks" | "documents" | "edges" | "artifacts" | "testCoverage" | "interfaceExports" | "dependencyUses">;
function retirementMemberKey(group: keyof RetirementSource, value: unknown): string {
  const row = value as Record<string, unknown>;
  const fields = group === "documents" ? [row.file] : group === "chunks" ? [row.id] :
    group === "edges" ? [row.rel, row.src, row.dst] : group === "artifacts" ? [row.owner] :
      group === "testCoverage" ? [row.test] : group === "interfaceExports" ? [row.boundary, row.symbol] :
        [row.consumer, row.provider, row.boundaryConsumer, row.boundaryProvider];
  return JSON.stringify(fields);
}
export function decodeRetiringRecord(value: unknown, originals: ReadonlyMap<string, string> = new Map(),
  sources: ReadonlyMap<string, RetirementSource> = new Map()): Protocol.Result<{
  schema: "ait-spec-retiring/1"; slices: Specs.RetiringSlice[]; continuation?: Specs.SpecContinuation;
}> {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    return specsFailure("SOURCE_INVALID", "retiring record is invalid", "retiring");
  const input = value as Record<string, unknown>;
  if (input.schema === "ait-spec-retiring/1") {
    const parsed = specsRetiringFileLegacyRaw.safeParse(value);
    return parsed.success ? specsSuccess(parsed.data as { schema: "ait-spec-retiring/1"; slices: Specs.RetiringSlice[]; continuation?: Specs.SpecContinuation }) :
      specsFailure("SOURCE_INVALID", "legacy retiring record is invalid", "retiring");
  }
  try {
    if (input.schema === "ait-retirement-decisions/1") {
      if (!Array.isArray(input.slices) || Object.keys(input).some(key => !["schema", "slices", "continuation"].includes(key)))
        throw new Error("invalid retirement decisions");
      const slices = input.slices.map((value: Record<string, unknown>) => {
        const source = sources.get(String(value.sourceRevision));
        if (source === undefined) throw new Error("retirement source version is missing");
        const { files, ...body } = value;
        if (!Array.isArray(files) || files.some(file => typeof file !== "string") || new Set(files).size !== files.length)
          throw new Error("invalid retirement source file selection");
        const selected = new Set(files), documents = source.documents.filter(document => selected.has(document.file));
        if (documents.length !== selected.size) throw new Error("retirement source file is missing");
        const chunks = source.chunks.filter(chunk => selected.has(chunk.file)), ids = new Set(chunks.map(chunk => chunk.id));
        const restored = { ...body, documents, chunks,
          edges: source.edges.filter(edge => ids.has(edge.src) && ids.has(edge.dst)),
          artifacts: source.artifacts.filter(item => ids.has(item.owner)),
          testCoverage: source.testCoverage.filter(item => ids.has(item.test) || [...item.subjects, ...item.childTests, ...item.unitTargets].some(id => ids.has(id))),
          interfaceExports: source.interfaceExports.filter(item => [item.boundary, item.definition, item.implementation].some(id => ids.has(id))),
          dependencyUses: source.dependencyUses.filter(item => [item.consumer, item.provider, item.boundaryConsumer, item.boundaryProvider].some(id => ids.has(id))) };
        const parsed = specsRetiringSliceRaw.safeParse(restored);
        if (!parsed.success) throw new Error("retirement source selection is invalid");
        const normalized = canonicalRetiringSlice(parsed.data as Specs.RetiringSlice, "retirement");
        if (!normalized.ok) throw new Error(normalized.error);
        return normalized.data;
      });
      const parsed = specsRetiringFileLegacyRaw.safeParse({ schema: "ait-spec-retiring/1", slices,
        ...(input.continuation === undefined ? {} : { continuation: input.continuation }) });
      return parsed.success ? specsSuccess(parsed.data as { schema: "ait-spec-retiring/1"; slices: Specs.RetiringSlice[]; continuation?: Specs.SpecContinuation }) :
        specsFailure("SOURCE_INVALID", "retirement decision source is invalid", "retiring");
    }
    if (input.schema !== "ait-spec-retiring/2" || !Array.isArray(input.documents) || !Array.isArray(input.chunks) || !Array.isArray(input.slices) ||
        Object.keys(input).some(key => !["schema", "documents", "chunks", "slices", "continuation"].includes(key)))
      throw new Error("invalid shared retiring envelope");
    const documents = new Map<string, Specs.DocumentSnapshot>();
    for (const entry of input.documents as { key: string; document: Specs.DocumentSnapshot & {
      body?: { path: string; sha256: string; byteLength: number };
    } }[]) {
      const { body, ...stored } = entry.document;
      if (body !== undefined && (Object.keys(body).sort().join(",") !== "byteLength,path,sha256" ||
          !isCanonicalProjectPath(body.path) || body.sha256 !== stored.sha256 ||
          !Number.isSafeInteger(body.byteLength) || body.byteLength < 0 || Object.hasOwn(stored, "content")))
        throw new Error("invalid original document reference");
      const content = body === undefined ? stored.content : originals.get(body.path);
      if (typeof content !== "string" || (body !== undefined &&
          (Buffer.byteLength(content, "utf8") !== body.byteLength || rawSha256(Buffer.from(content, "utf8")) !== body.sha256)))
        throw new Error("missing or changed original document");
      const parsed = SpecsDocumentSnapshotSchema.safeParse({ ...stored, content });
      if (!parsed.success || Object.keys(entry).length !== 2 || typeof entry.key !== "string" || documents.has(entry.key)) throw new Error("invalid original document");
      documents.set(entry.key, parsed.data);
    }
    const chunks = new Map<string, Specs.Chunk>();
    for (const entry of input.chunks as { key: string; document: string; chunk: Omit<Specs.Chunk, "content"> }[]) {
      const document = documents.get(entry.document), range = document?.chunks.find(item => item.id === entry.chunk.id);
      if (document === undefined || range === undefined || Object.keys(entry).length !== 3 || typeof entry.key !== "string" || chunks.has(entry.key)) throw new Error("missing original chunk");
      const bytes = Buffer.from(document.content, "utf8").subarray(range.startByte, range.endByte);
      if (rawSha256(bytes) !== entry.chunk.source.sha256) throw new Error("original chunk bytes differ");
      chunks.set(entry.key, { ...entry.chunk, content: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes) });
    }
    const slices = (input.slices as Record<string, unknown>[]).map(entry => {
      if (!Array.isArray(entry.documents) || !Array.isArray(entry.chunks)) throw new Error("invalid original member references");
      return { ...entry, documents: entry.documents.map(key => {
        const document = documents.get(String(key)); if (document === undefined) throw new Error("missing original document reference"); return document;
      }), chunks: entry.chunks.map(key => {
        const chunk = chunks.get(String(key)); if (chunk === undefined) throw new Error("missing original chunk reference"); return chunk;
      }) };
    });
    const parsed = specsRetiringFileLegacyRaw.safeParse({ schema: "ait-spec-retiring/1", slices,
      ...(input.continuation === undefined ? {} : { continuation: input.continuation }) });
    return parsed.success ? specsSuccess(parsed.data as { schema: "ait-spec-retiring/1"; slices: Specs.RetiringSlice[]; continuation?: Specs.SpecContinuation }) :
      specsFailure("SOURCE_INVALID", "shared retiring record has invalid source relationships", "retiring");
  } catch (error) {
    return specsFailure("SOURCE_INVALID", error instanceof Error ? error.message : "invalid retiring record", "retiring");
  }
}

const specsProfileFileRaw = z
  .object({
    schema: z.literal("ait-project-profile/1"),
    profile: z.literal("spec-evolution/1"),
    basedOnVersion: specsVersionId.nullable(),
  })
  .strict();

function canonicalGraphFile(
  snapshot: Omit<Specs.Snapshot, "revision">,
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
  return canonicalGraphEnvelope({
    schema: snapshot.graphSchema ?? "ait-specgraph/1",
    nodes: nodes.data,
    edges: snapshot.edges,
    artifacts: snapshot.artifacts,
    testCoverage: snapshot.testCoverage,
    interfaceExports: snapshot.interfaceExports,
    dependencyUses: snapshot.dependencyUses,
  }, "graph");
}

function canonicalIndexFile(
  snapshot: Omit<Specs.Snapshot, "revision">,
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
    ...(snapshot.version.kind === "baseline" && snapshot.projection !== undefined ? { projection: snapshot.projection } : {}),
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

/** Project a full, verified parent snapshot to the facts needed by a physical delta. */
export function projectIndexedDeltaBase(snapshot: Specs.Snapshot): Protocol.Result<IndexedDeltaBase> {
  const index = canonicalIndexFile(snapshot);
  if (!index.ok) return index;
  const graph = canonicalGraphFile(snapshot);
  if (!graph.ok) return graph;
  return specsSuccess({ index: { documents: index.data.documents, chunks: index.data.chunks }, graph: graphFacts(graph.data) });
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
  const artifacts = canonicalArtifacts(value.artifacts, `${label}.artifacts`, value.schema);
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
    schema: value.schema,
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
    ...(value.projection === undefined ? {} : { projection: value.projection }),
    documents: documents.data,
    chunks: chunks.data,
  });
}

function normalizeIndexedIndex(index: Index, label: string, projection?: IndexedProjection): Protocol.Result<CanonicalIndexFile> {
  const parsed = parseSpecs(specsSchema<CanonicalIndexFile>(specsIndexFileRaw), {
    ...index,
    schema: "ait-spec-index/1",
    ...(projection === undefined ? {} : { projection }),
  }, label);
  return parsed.ok ? canonicalIndexEnvelope(parsed.data, label) : parsed;
}

function normalizeIndexedGraph(graph: Graph, label: string): Protocol.Result<CanonicalGraphFile> {
  if (graph === null || typeof graph !== "object" || Array.isArray(graph)) {
    return specsFailure("USAGE_ERROR", "Graph must be an object", label);
  }
  const { graphSchema, ...rows } = graph;
  const parsed = parseSpecs(specsSchema<CanonicalGraphFile>(specsGraphFileRaw), {
    ...rows,
    schema: graphSchema ?? "ait-specgraph/1",
  }, label);
  return parsed.ok ? canonicalGraphEnvelope(parsed.data, label) : parsed;
}

/** The baseline index records the selected logical projection. */
export function encodeIndexedIndex(index: Index, projection?: IndexedProjection): Protocol.Result<Uint8Array> {
  const normalized = normalizeIndexedIndex(index, "index", projection);
  return normalized.ok ? encodeCanonicalFile(normalized.data) : normalized;
}

export function encodeIndexedGraph(graph: Graph): Protocol.Result<Uint8Array> {
  const normalized = normalizeIndexedGraph(graph, "graph");
  return normalized.ok ? encodeCanonicalFile(normalized.data) : normalized;
}

type DeltaRowKey = string | readonly string[];
type RowDelta<Row, Key extends DeltaRowKey> = { set: Row[]; remove: Key[] };

function rowDeltaSchema<Row extends z.ZodTypeAny, Key extends z.ZodTypeAny>(
  rows: z.ZodArray<Row>,
  key: Key,
) {
  return strictObj({ set: rows, remove: z.array(key) });
}

const indexedIndexDeltaRaw = strictObj({
  schema: z.literal("ait-spec-index/1"),
  documents: rowDeltaSchema(indexedIndexRaw.shape.documents, specsNonEmptyString),
  chunks: rowDeltaSchema(indexedIndexRaw.shape.chunks, specsNonEmptyString),
});
const indexedGraphDeltaRaw = strictObj({
  schema: z.enum(["ait-specgraph/1", "ait-specgraph/2"]),
  nodes: rowDeltaSchema(indexedGraphRowsRaw.shape.nodes, specsNonEmptyString),
  edges: rowDeltaSchema(indexedGraphRowsRaw.shape.edges, z.tuple([specsRelation, specsNonEmptyString, specsNonEmptyString])),
  artifacts: rowDeltaSchema(indexedGraphRowsRaw.shape.artifacts, specsNonEmptyString),
  testCoverage: rowDeltaSchema(indexedGraphRowsRaw.shape.testCoverage, specsNonEmptyString),
  interfaceExports: rowDeltaSchema(indexedGraphRowsRaw.shape.interfaceExports, z.tuple([specsNonEmptyString, specsNonEmptyString])),
  dependencyUses: rowDeltaSchema(indexedGraphRowsRaw.shape.dependencyUses, z.tuple([specsNonEmptyString, specsNonEmptyString])),
});

type IndexDelta = z.infer<typeof indexedIndexDeltaRaw>;
type GraphFileDelta = z.infer<typeof indexedGraphDeltaRaw>;

const documentKey = (row: Index["documents"][number]) => row.file;
const chunkKey = (row: { id: Protocol.ChunkId }) => row.id;
const graphEdgeKey = (row: Specs.Edge): [Protocol.Relation, string, string] => [row.rel, row.src, row.dst];
const artifactOwnerKey = (row: Specs.ArtifactBinding) => row.owner;
const coverageTestKey = (row: Specs.TestCoverage) => row.test;
const interfaceExportKey = (row: InterfaceExport): [string, string] => [row.boundary, row.symbol];
const dependencyUseKey = (row: DependencyUse): [string, string] => [row.consumer, row.provider];

function deltaRowIdentity(key: DeltaRowKey): string {
  return typeof key === "string" ? key : identityKey(key);
}

function mapDeltaRows<Row, Key extends DeltaRowKey>(
  rows: readonly Row[],
  keyOf: (row: Row) => Key,
  label: string,
): Protocol.Result<Map<string, Row>> {
  const byKey = new Map<string, Row>();
  for (const row of rows) {
    const key = deltaRowIdentity(keyOf(row));
    if (byKey.has(key)) return specsFailure("SOURCE_INVALID", `${label} contains duplicate identity ${key}`, label);
    byKey.set(key, row);
  }
  return specsSuccess(byKey);
}

function diffDeltaRows<Row, Key extends DeltaRowKey>(
  parent: readonly Row[],
  current: readonly Row[],
  keyOf: (row: Row) => Key,
  label: string,
): Protocol.Result<RowDelta<Row, Key>> {
  const previous = mapDeltaRows(parent, keyOf, label);
  if (!previous.ok) return previous;
  const next = mapDeltaRows(current, keyOf, label);
  if (!next.ok) return next;
  const set = current.filter((row) => {
    const old = previous.data.get(deltaRowIdentity(keyOf(row)));
    return old === undefined || !sameCanonicalData(old, row);
  });
  const remove = parent.map(keyOf).filter((key) => !next.data.has(deltaRowIdentity(key)));
  return specsSuccess({ set, remove });
}

function applyDeltaRows<Row, Key extends DeltaRowKey>(
  parent: readonly Row[],
  delta: RowDelta<Row, Key>,
  keyOf: (row: Row) => Key,
  label: string,
): Protocol.Result<Row[]> {
  const mapped = mapDeltaRows(parent, keyOf, label);
  if (!mapped.ok) return mapped;
  const affected = new Set<string>();
  for (const identity of delta.remove) {
    const key = deltaRowIdentity(identity);
    if (!mapped.data.delete(key)) return specsFailure("SOURCE_INVALID", `${label} cannot remove missing or repeated identity ${key}`, label);
    affected.add(key);
  }
  for (const row of delta.set) {
    const key = deltaRowIdentity(keyOf(row));
    const previous = mapped.data.get(key);
    if (affected.has(key) || (previous !== undefined && sameCanonicalData(previous, row))) {
      return specsFailure("SOURCE_INVALID", `${label} has a repeated or unchanged set row for ${key}`, label);
    }
    affected.add(key);
    mapped.data.set(key, row);
  }
  return specsSuccess([...mapped.data.values()]);
}

function projectIndexedIndexDelta(parent: Index, current: Index): Protocol.Result<IndexDelta> {
  const before = normalizeIndexedIndex(parent, "index.parent");
  if (!before.ok) return before;
  const after = normalizeIndexedIndex(current, "index");
  if (!after.ok) return after;
  const documents = diffDeltaRows(before.data.documents, after.data.documents, documentKey, "index.documents");
  if (!documents.ok) return documents;
  const chunks = diffDeltaRows(before.data.chunks, after.data.chunks, chunkKey, "index.chunks");
  if (!chunks.ok) return chunks;
  return specsSuccess({ schema: "ait-spec-index/1", documents: documents.data, chunks: chunks.data });
}

/** Encode differences against the fixed parent, independent of earlier writes to this version. */
export function encodeIndexedIndexDelta(parent: Index, current: Index): Protocol.Result<Uint8Array> {
  const delta = projectIndexedIndexDelta(parent, current);
  return delta.ok ? encodeCanonicalFile(delta.data) : delta;
}

export function decodeIndexedIndexDelta(value: unknown, parent: Index): Protocol.Result<Index> {
  const input = parseSpecs(specsSchema<IndexDelta>(indexedIndexDeltaRaw), value, "index.delta");
  if (!input.ok) return specsFailure("SOURCE_INVALID", input.error, input.details?.issues[0]?.field);
  const documents = applyDeltaRows(parent.documents, input.data.documents, documentKey, "index.documents");
  if (!documents.ok) return documents;
  const chunks = applyDeltaRows(parent.chunks, input.data.chunks, chunkKey, "index.chunks");
  if (!chunks.ok) return chunks;
  const normalized = normalizeIndexedIndex({ documents: documents.data, chunks: chunks.data }, "index");
  if (!normalized.ok) return normalized;
  return specsSuccess({ documents: normalized.data.documents, chunks: normalized.data.chunks });
}

function projectIndexedGraphDelta(parent: Graph, current: Graph): Protocol.Result<GraphFileDelta> {
  if (parent.graphSchema !== undefined && current.graphSchema === undefined) {
    return specsFailure("SOURCE_INVALID", "An indexed graph delta cannot return to the original graph format", "graph.schema");
  }
  const before = normalizeIndexedGraph(parent, "graph.parent");
  if (!before.ok) return before;
  const after = normalizeIndexedGraph(current, "graph");
  if (!after.ok) return after;
  const nodes = diffDeltaRows(before.data.nodes, after.data.nodes, chunkKey, "graph.nodes");
  if (!nodes.ok) return nodes;
  const edges = diffDeltaRows(before.data.edges, after.data.edges, graphEdgeKey, "graph.edges");
  if (!edges.ok) return edges;
  const artifacts = diffDeltaRows(before.data.artifacts, after.data.artifacts, artifactOwnerKey, "graph.artifacts");
  if (!artifacts.ok) return artifacts;
  const testCoverage = diffDeltaRows(before.data.testCoverage, after.data.testCoverage, coverageTestKey, "graph.testCoverage");
  if (!testCoverage.ok) return testCoverage;
  const interfaceExports = diffDeltaRows(before.data.interfaceExports, after.data.interfaceExports, interfaceExportKey, "graph.interfaceExports");
  if (!interfaceExports.ok) return interfaceExports;
  const dependencyUses = diffDeltaRows(before.data.dependencyUses, after.data.dependencyUses, dependencyUseKey, "graph.dependencyUses");
  if (!dependencyUses.ok) return dependencyUses;
  return specsSuccess({ schema: after.data.schema, nodes: nodes.data, edges: edges.data,
    artifacts: artifacts.data, testCoverage: testCoverage.data, interfaceExports: interfaceExports.data,
    dependencyUses: dependencyUses.data });
}

export function encodeIndexedGraphDelta(parent: Graph, current: Graph): Protocol.Result<Uint8Array> {
  const delta = projectIndexedGraphDelta(parent, current);
  return delta.ok ? encodeCanonicalFile(delta.data) : delta;
}

/** A captured absent file is already materialized when its effective delta is empty. */
function encodePhysicalDelta(
  delta: Protocol.Result<IndexDelta | GraphFileDelta>,
  before: Foundation.Before | undefined,
  persistEmpty = false,
): Protocol.Result<Uint8Array | null> {
  if (!delta.ok) return delta;
  const { schema: _schema, ...rows } = delta.data;
  if (!persistEmpty && before?.state === "absent" && Object.values(rows).every(({ set, remove }) => set.length === 0 && remove.length === 0)) {
    return specsSuccess(null);
  }
  return encodeCanonicalFile(delta.data);
}

export function decodeIndexedGraphDelta(value: unknown, parent: Graph): Protocol.Result<Graph> {
  const input = parseSpecs(specsSchema<GraphFileDelta>(indexedGraphDeltaRaw), value, "graph.delta");
  if (!input.ok) return specsFailure("SOURCE_INVALID", input.error, input.details?.issues[0]?.field);
  if (parent.graphSchema !== undefined && input.data.schema !== parent.graphSchema) {
    return specsFailure("SOURCE_INVALID", "An indexed graph delta cannot return to the original graph format", "graph.delta.schema");
  }
  const nodes = applyDeltaRows(parent.nodes, input.data.nodes, chunkKey, "graph.nodes");
  if (!nodes.ok) return nodes;
  const edges = applyDeltaRows(parent.edges, input.data.edges, graphEdgeKey, "graph.edges");
  if (!edges.ok) return edges;
  const artifacts = applyDeltaRows(parent.artifacts, input.data.artifacts, artifactOwnerKey, "graph.artifacts");
  if (!artifacts.ok) return artifacts;
  const testCoverage = applyDeltaRows(parent.testCoverage, input.data.testCoverage, coverageTestKey, "graph.testCoverage");
  if (!testCoverage.ok) return testCoverage;
  const interfaceExports = applyDeltaRows(parent.interfaceExports, input.data.interfaceExports, interfaceExportKey, "graph.interfaceExports");
  if (!interfaceExports.ok) return interfaceExports;
  const dependencyUses = applyDeltaRows(parent.dependencyUses, input.data.dependencyUses, dependencyUseKey, "graph.dependencyUses");
  if (!dependencyUses.ok) return dependencyUses;
  const normalized = normalizeIndexedGraph(graphFacts({ schema: input.data.schema,
    nodes: nodes.data, edges: edges.data, artifacts: artifacts.data, testCoverage: testCoverage.data,
    interfaceExports: interfaceExports.data, dependencyUses: dependencyUses.data }), "graph");
  return normalized.ok ? specsSuccess(graphFacts(normalized.data)) : normalized;
}

export function encodeIndexedHistory(history: Specs.ChangeHistory): Protocol.Result<Uint8Array> {
  const normalized = canonicalHistory(history, "history");
  return normalized.ok
    ? encodeCanonicalFile({ schema: "ait-spec-history/1", history: normalized.data })
    : normalized;
}

function indexedSourceFailure(
  code: "SOURCE_MISSING" | "SOURCE_INVALID" | "INVALID_PATH",
  error: string,
  location: { file?: string; chunk?: Protocol.ChunkId; field?: string },
): Protocol.Failure {
  return {
    ok: false,
    code,
    error,
    details: {
      issues: [{ code, message: error, severity: "block", ...location }],
      retryable: false,
      effect: "none",
    },
  };
}

/** Source bytes are verified by the reader/parser. This binds its results to the index. */
function validateIndexedSources(view: IndexedViewInput, checkPhysical: boolean): Protocol.Result<null> {
  if (view.deltaBase !== undefined && view.version.kind !== "version") {
    return specsFailure("SOURCE_INVALID", "The formal baseline uses complete storage", "indexedView.deltaBase");
  }
  const files = new Map<Protocol.SpecFile, Protocol.Sha256>();
  for (const entry of view.index.documents) {
    const { file, sha256 } = entry;
    if (!isCanonicalSpecFile(file) || files.has(file)) {
      return indexedSourceFailure("SOURCE_INVALID", "Invalid or duplicate indexed document", { file });
    }
    files.set(file, sha256);
  }

  const chunks = new Map<Protocol.ChunkId, Index["chunks"][number]>();
  const byFile = new Map<Protocol.SpecFile, Index["chunks"]>();
  for (const entry of view.index.chunks) {
    const { id, file, range } = entry;
    if (chunks.has(id) || !files.has(file) || range.id !== id || range.endByte <= range.startByte) {
      return indexedSourceFailure("SOURCE_INVALID", "Chunk index has an invalid file, identity, or range", { file, chunk: id });
    }
    chunks.set(id, entry);
    const siblings = byFile.get(file);
    if (siblings === undefined) byFile.set(file, [entry]);
    else siblings.push(entry);
  }
  for (const entries of byFile.values()) {
    entries.sort((left, right) => left.range.startByte - right.range.startByte);
    let end = 0;
    for (const { file, id, range } of entries) {
      if (range.startByte < end) {
        return indexedSourceFailure("SOURCE_INVALID", "Indexed chunk ranges overlap", { file, chunk: id });
      }
      end = range.endByte;
    }
  }
  const nodes = new Set<Protocol.ChunkId>();
  for (const { id, file, layer } of view.graph.nodes) {
    if (nodes.has(id) || chunks.get(id)?.file !== file || !file.startsWith(layer + "/")) {
      return indexedSourceFailure("SOURCE_INVALID", "A graph node does not match the chunk index", { file, chunk: id });
    }
    nodes.add(id);
  }
  for (const { id, file } of chunks.values()) {
    if (!nodes.has(id)) return indexedSourceFailure("SOURCE_INVALID", "Indexed chunk lacks a graph node", { file, chunk: id });
  }

  const physical = new Map<Protocol.ProjectPath, Foundation.Before>();
  for (const { path, before } of view.physical) {
    if (!isCanonicalProjectPath(path) || physical.has(path)) {
      return indexedSourceFailure("SOURCE_INVALID", "Invalid or duplicate physical path", { file: path });
    }
    physical.set(path, before);
  }
  if (view.migrationSourceOrigins !== undefined) {
    const sources = new Set(view.business.migration?.sourceDocuments.map(migrationReferenceKey));
    const boundFiles = new Set<Protocol.SpecFile>();
    for (const origin of view.migrationSourceOrigins) {
      const { file, originPath, originVersion, sha256 } = origin;
      if (boundFiles.has(file) || !sources.has(migrationReferenceKey(origin)) || sameVersion(view.version, originVersion) ||
          originPath !== documentStoragePath(originVersion, file)) {
        return indexedSourceFailure("SOURCE_INVALID", "Invalid or duplicate migration original location", { file });
      }
      const captured = physical.get(originPath);
      if (checkPhysical && (captured?.state !== "loaded" || captured.sha256 !== sha256)) {
        return indexedSourceFailure(captured?.state === "loaded" ? "SOURCE_INVALID" : "SOURCE_MISSING",
          "Migration original does not match its captured bytes", { file: originPath });
      }
      boundFiles.add(file);
    }
  }
  if (view.migrationPrdSources !== undefined) {
    const documents = new Map(view.migrationSourceReferences?.map((reference) => [reference.file, reference]));
    const ids = new Set<Protocol.ChunkId>();
    for (const { id, file, layer, source } of view.migrationPrdSources) {
      const document = documents.get(file);
      if (view.version.kind !== "version" || view.business.migration?.targetGraphSchema !== "ait-specgraph/2" ||
          document === undefined || !file.startsWith("prd/") || layer !== "prd" || source.file !== file || source.chunk !== id ||
          !sameVersion(source.version, document.version) || ids.has(id)) {
        return indexedSourceFailure("SOURCE_INVALID", "Invalid or duplicate referenced migration PRD chunk", { file, chunk: id });
      }
      ids.add(id);
    }
  }
  const origins = new Map<Protocol.SpecFile, Protocol.ProjectPath>();
  for (const { file, path } of view.origins) {
    if (origins.has(file) || (checkPhysical && !files.has(file)) || !isCanonicalProjectPath(path) ||
        (path !== documentStoragePath({ kind: "baseline" }, file) &&
          (!path.startsWith("project-docs/versions/") ||
           !canonicalVersionTagPattern.test(path.split("/")[2] ?? "") ||
           !path.endsWith("/" + file) || path.split("/").length !== 3 + file.split("/").length))) {
      return indexedSourceFailure("SOURCE_INVALID", "Invalid or duplicate selected document origin", { file });
    }
    origins.set(file, path);
  }

  const selected = new Set<Protocol.SpecFile>();
  for (const id of view.scope.ids) {
    const chunk = chunks.get(id);
    if (chunk === undefined) {
      if (checkPhysical) return indexedSourceFailure("SOURCE_MISSING", "Selected chunk is missing from the index", { chunk: id });
      continue;
    }
    selected.add(chunk.file);
  }
  for (const file of view.scope.files) {
    if (!isCanonicalSpecFile(file)) return indexedSourceFailure("INVALID_PATH", "Invalid scoped specification path", { file });
    if (files.has(file)) selected.add(file);
    else if (checkPhysical) {
      const target = physical.get(documentStoragePath(view.version, file));
      if (target?.state !== "absent") {
        return indexedSourceFailure("SOURCE_MISSING", "Selected file has neither indexed content nor a captured absent target", { file });
      }
    }
  }
  const documents = new Set<Protocol.SpecFile>();
  for (const document of view.documents) {
    const { file } = document;
    if (documents.has(file) || !selected.has(file) || files.get(file) !== document.sha256) {
      return indexedSourceFailure("SOURCE_INVALID", "Selected document does not match the index and scope", { file });
    }
    const origin = origins.get(file);
    const captured = origin === undefined ? undefined : physical.get(origin);
    if (checkPhysical && (captured?.state !== "loaded" || captured.sha256 !== document.sha256)) {
      return indexedSourceFailure(captured === undefined ? "SOURCE_MISSING" : "SOURCE_INVALID", "Selected origin does not match its physical prestate", { file });
    }
    const expected = byFile.get(file) ?? [];
    const byteLength = Buffer.byteLength(document.content, "utf8");
    if (document.headerEndByte > (expected[0]?.range.startByte ?? byteLength) ||
        (expected.at(-1)?.range.endByte ?? 0) > byteLength) {
      return indexedSourceFailure("SOURCE_INVALID", "A selected document range exceeds its content", { file });
    }
    if (document.chunks.length !== expected.length) {
      return indexedSourceFailure("SOURCE_INVALID", "Selected document has a different set of chunk ranges", { file });
    }
    for (const [position, range] of document.chunks.entries()) {
      const indexed = expected[position]!.range;
      if (range.id !== indexed.id || range.startByte !== indexed.startByte ||
          range.endByte !== indexed.endByte || range.sha256 !== indexed.sha256) {
        return indexedSourceFailure("SOURCE_INVALID", "Selected document range does not match the index", { file, chunk: range.id });
      }
    }
    documents.add(file);
  }
  for (const file of selected) {
    if (!documents.has(file)) return indexedSourceFailure("SOURCE_MISSING", "Selected document is missing", { file });
  }
  if (checkPhysical) for (const file of origins.keys()) {
    if (!documents.has(file)) return indexedSourceFailure("SOURCE_INVALID", "Document origin has no selected document", { file });
  }
  return specsSuccess(null);
}

function hashIndexedSemantic(input: Pick<IndexedView, "projection" | "version" | "index" | "graph" | "business">): Protocol.Result<Specs.SemanticRevision> {
  const index = canonicalIndexEnvelope({
    schema: "ait-spec-index/1",
    documents: input.index.documents,
    chunks: input.index.chunks,
  }, "index");
  if (!index.ok) return index;
  const { graphSchema, ...graphRows } = input.graph;
  const graph = canonicalGraphEnvelope({ ...graphRows, schema: graphSchema ?? "ait-specgraph/1" }, "graph");
  if (!graph.ok) return graph;
  const migrationGraph = input.business.migration?.targetGraphSchema;
  if (migrationGraph !== undefined && migrationGraph !== graphSchema) {
    return specsFailure("SOURCE_INVALID", "Migration target graph format must match its indexed view", "indexedView.business.migration.targetGraphSchema");
  }
  const retiring = indexedRetirementBinding(input.business);
  if (!retiring.ok) return retiring;
  const migration = indexedMigrationBinding(input.business.migration);
  if (!migration.ok) return migration;
  const { schema: _indexSchema, projection: _storedProjection, ...indexedFacts } = index.data;
  const { schema: _graphSchema, ...graphFacts } = graph.data;
  return domainHash("semantic-indexed", {
    projection: input.projection,
    version: input.version,
    ...(graphSchema === undefined ? {} : { graphSchema }),
    index: indexedFacts,
    graph: graphFacts,
    retiring: retiring.data,
    migration: migration.data,
  });
}

/** Scoped reads use the verified original identities without rehashing historical text. */
function indexedRetirementBinding(business: IndexedBusiness): Protocol.Result<Record<string, unknown>> {
  const label = "indexedView.business.retiring";
  const bindings = business.retirementBindings ?? [];
  if (bindings.length > 0 && business.continuation !== undefined) {
    return specsFailure("SOURCE_INVALID", "Retirement with continuation requires the complete source slices", label);
  }
  const slices = sortUniqueBy([...business.retiring, ...bindings], (slice) => slice.id,
    (left, right) => compareText(left.id, right.id), label);
  if (!slices.ok) return slices;
  const projected: Record<string, unknown>[] = [];
  const sources = bindings.length === 0 ? undefined : new Map<string, string>();
  const compactTargets = bindings.some(({ obligations }) => obligations.length !== 0)
    ? new Set(business.retiring.flatMap(({ obligations }) => obligations.map(({ target }) => projectPathIdentity(target))))
    : undefined;
  for (const slice of slices.data) {
    const { id, sourceRevision, roots, documents, reason, obligations } = slice;
    const files = canonicalDocuments(documents, label + ".documents");
    if (!files.ok) return files;
    if (sources !== undefined) {
      for (const document of files.data) {
        const key = identityKey([sourceRevision, document.file]);
        const identity = migrationReferenceKey(document);
        const previous = sources.get(key);
        if (previous !== undefined && previous !== identity) {
          return indexedSourceFailure("SOURCE_INVALID", "Conflicting document identities for the same retirement source revision", { file: document.file });
        }
        sources.set(key, identity);
      }
    }
    const identities = sortUniqueStrings(roots, label + ".roots");
    if (!identities.ok) return identities;
    const targets = sortUniqueBy(obligations, (item) => identityKey([item.owner, item.target]),
      (left, right) => compareFields([left.owner, left.target], [right.owner, right.target]), label + ".obligations");
    if (!targets.ok) return targets;
    if (!("chunks" in slice) && compactTargets !== undefined && targets.data.length !== 0) {
      const originalOwners = new Set(identities.data);
      const originalDocuments = new Map(files.data.map((document) => [document.file, document]));
      const obligationSources = new Map(slice.obligationSources?.map((source) => [source.chunk, source]));
      if (obligationSources.size !== targets.data.length) {
        return specsFailure("SOURCE_INVALID", "Indexed retirement requires a unique source for each obligation owner", label + ".obligations");
      }
      for (const { owner, target } of targets.data) {
        const source = obligationSources.get(owner);
        const document = source === undefined ? undefined : originalDocuments.get(source.file);
        const targetKey = projectPathIdentity(target);
        if (!originalOwners.has(owner) || source === undefined || document === undefined ||
            !source.file.startsWith("tdd/") || !sameVersion(source.version, document.version) ||
            !isCanonicalProjectPath(target) || compactTargets.has(targetKey)) {
          return indexedSourceFailure("SOURCE_INVALID", "Indexed retirement obligation does not match a unique original TDD owner and target", { file: target, chunk: owner });
        }
        obligationSources.delete(owner);
        compactTargets.add(targetKey);
      }
    }
    projected.push({ id, sourceRevision, roots: identities.data, reason, obligations: targets.data,
      documents: files.data.map(({ file, sha256, version }) => ({ file, sha256, version })) });
  }
  if (business.continuation === undefined) return specsSuccess({ retiring: projected });
  const continuation = canonicalContinuation(business.continuation, "indexedView.business.continuation");
  return continuation.ok ? specsSuccess({ retiring: projected, continuation: continuation.data }) : continuation;
}

function indexedMigrationBinding(migration: Specs.Snapshot["migration"]): Protocol.Result<Record<string, unknown> | null> {
  if (migration === undefined) return specsSuccess(null);
  const label = "indexedView.business.migration";
  const dispositions = canonicalMigrationDisposition(migration.dispositions, label + ".dispositions");
  if (!dispositions.ok) return dispositions;
  const artifactStates = sortUniqueBy(migration.artifactStates, (item) => item.sourcePath,
    (left, right) => compareText(left.sourcePath, right.sourcePath), label + ".artifactStates");
  if (!artifactStates.ok) return artifactStates;
  // The baseline fingerprint binds verified immutable sources, their original graph and artifact inventory.
  // Observation revisions and operation evidence can contain derived revisions and are checked separately.
  return specsSuccess({ baselineFingerprint: migration.baselineFingerprint,
    ...(migration.sourceProfile === undefined ? {} : { sourceProfile: migration.sourceProfile }),
    ...(migration.sourceGraphSchema === undefined ? {} : { sourceGraphSchema: migration.sourceGraphSchema }),
    ...(migration.targetGraphSchema === undefined ? {} : { targetGraphSchema: migration.targetGraphSchema }),
    dispositions: dispositions.data, artifactStates: artifactStates.data });
}

function validateGraphFormatChange(
  before: Graph["graphSchema"],
  after: Graph["graphSchema"],
  version: Protocol.VersionRef,
  migration: Specs.Snapshot["migration"],
): Protocol.Result<null> {
  if (before === after) return specsSuccess(null);
  if (after !== undefined && (version.kind === "baseline" || migration?.targetGraphSchema === after)) {
    return specsSuccess(null);
  }
  return specsFailure("MIGRATION_REQUIRED", "Changing the graph format requires explicit conversion", "graphSchema");
}

function indexedMetadataPaths(layout: Specs.LayoutView, profilePath: Protocol.ProjectPath): Protocol.ProjectPath[] {
  return [layout.graphPath, layout.indexPath, layout.retiringPath, profilePath,
    ...(layout.historyPath === null ? [] : [layout.historyPath]),
    ...(layout.migrationPath === null ? [] : [layout.migrationPath])].sort(compareText);
}

function hashIndexedStorage(physical: readonly IndexedPhysical[], layout: Specs.LayoutView, profilePath: Protocol.ProjectPath): Protocol.Result<Specs.StorageFingerprint> {
  const byPath = new Map(physical.map(({ path, before }) => [path, before]));
  const metadata: IndexedPhysical[] = [];
  for (const path of indexedMetadataPaths(layout, profilePath)) {
    const before = byPath.get(path);
    if (before === undefined) return indexedSourceFailure("SOURCE_MISSING", "Metadata has no captured physical state", { file: path });
    metadata.push({ path, before });
  }
  return domainHash("storage-indexed", { version: layout.version, metadata });
}

function hashIndexedMutation(input: Pick<IndexedRevisions, "revision" | "storageFingerprint" | "historyFingerprint"> & {
  policy: Specs.ValidationPolicy;
  profileState: Specs.ProfileState;
}): Protocol.Result<Specs.MutationRevision> {
  if (input.profileState.view !== input.policy.profile) {
    return specsFailure("SOURCE_INVALID", "Indexed policy and profile state do not agree", "indexedView.profileState.view");
  }
  const policy = canonicalPolicy(input.policy, "mutation.policy");
  if (!policy.ok) return policy;
  return domainHash("mutation-indexed", {
    semanticRevision: input.revision,
    storageFingerprint: input.storageFingerprint,
    historyFingerprint: input.historyFingerprint,
    policy: policy.data,
    profileState: input.profileState,
  });
}

/** Revisions of a captured view or a candidate whose physical facts describe its metadata. */
export function hashIndexedRevisions(input: IndexedViewInput): Protocol.Result<IndexedRevisions> {
  const parsed = parseIndexedView(input, true);
  return parsed.ok ? hashParsedIndexedRevisions(parsed.data) : parsed;
}

function hashParsedIndexedRevisions(view: IndexedViewInput): Protocol.Result<IndexedRevisions> {
  const revision = hashIndexedSemantic(view);
  if (!revision.ok) return revision;
  if (view.version.kind === "baseline" && view.history !== null) {
    return specsFailure("SOURCE_INVALID", "Baseline has no active change history", "indexedView.history");
  }
  const layout = expectedLayout(view.version, view.business.migration !== undefined || view.profileState.transition !== null);
  const storage = hashIndexedStorage(view.physical, layout, "project-docs/.meta/profile.json");
  if (!storage.ok) return storage;
  const history = hashParsedHistory(view.history);
  if (!history.ok) return history;
  const revisions = { revision: revision.data, storageFingerprint: storage.data, historyFingerprint: history.data };
  const mutation = hashIndexedMutation({ ...revisions, policy: view.policy, profileState: view.profileState });
  return mutation.ok ? specsSuccess({ ...revisions, mutationRevision: mutation.data }) : mutation;
}

function bindIndexedTestInputCorrection(
  before: IndexedViewInput,
  after: IndexedViewInput,
  removedDocuments: ReadonlyMap<Protocol.SpecFile, Protocol.Sha256>,
): Protocol.Result<Specs.ChangeBatch> {
  const field = "after.history.testInputCorrection";
  const history = after.history;
  const priorBatches = before.history?.batches ?? [];
  const batch = history?.batches.at(-1);
  const correction = batch?.changes.testInputCorrection;
  if (batch === undefined || correction === undefined || history === null) {
    return specsFailure("MUTATION_CONFLICT", "Ordinary indexed materialization cannot remove current specification files", "after.index.documents");
  }
  if (removedDocuments.size !== 1 || before.graph.graphSchema !== "ait-specgraph/2" ||
      after.graph.graphSchema !== "ait-specgraph/2" || batch.validation.stage !== "tdd" ||
      batch.baseRevision !== before.mutationRevision ||
      history.basedOnRevision !== (before.history?.basedOnRevision ?? before.mutationRevision) ||
      history.batches.length !== priorBatches.length + 1 ||
      !isDeepStrictEqual(history.batches.slice(0, -1), priorBatches) ||
      !isDeepStrictEqual(batch.validation.policy, before.policy) ||
      !isDeepStrictEqual(after.policy, before.policy) ||
      !isDeepStrictEqual(after.profileState, before.profileState) ||
      !isDeepStrictEqual(after.business, before.business) ||
      batch.changes.migration !== undefined || batch.changes.continuation !== undefined) {
    return specsFailure("MUTATION_CONFLICT", "Removing a working specification requires exactly one new bound TDD correction batch", field);
  }

  const { owner, testOwner, inputFile, testFile, reason } = correction;
  const root = before.graph.nodes.find((node) => node.id === owner);
  const test = before.graph.nodes.find((node) => node.id === testOwner);
  if (root === undefined || !removedDocuments.has(root.file) || root.layer !== "tdd" ||
      root.role !== "root" || root.containingChunk !== null || test?.layer !== "tdd" ||
      test.role !== "test" || test.file !== root.file || test.containingChunk !== owner || testOwner !== owner + ":TEST" ||
      before.graph.artifacts.find((binding) => binding.owner === owner)?.target !== inputFile ||
      before.graph.artifacts.find((binding) => binding.owner === testOwner)?.target !== testFile) {
    return specsFailure("MUTATION_CONFLICT", "The removed specification must match the original TDD and both artifact bindings", field);
  }
  const { file } = root;
  const document = before.documents.find((selected) => selected.file === file);
  if (document === undefined) {
    return indexedSourceFailure("SOURCE_MISSING", "The correction has no captured specification document", { file, chunk: owner });
  }
  const decisions = document.chunks.map((range) => ({
    id: range.id, action: "delete", reason, before: { file, documentSha256: document.sha256, range },
  }));
  if (!isDeepStrictEqual(batch.changes.decisions, decisions)) {
    return indexedSourceFailure("SOURCE_INVALID", "The correction decisions do not bind the captured document and ranges", { file, chunk: owner });
  }

  const ids = document.chunks.map(({ id }) => id).sort(compareText);
  const members = new Set(ids);
  const incident = before.graph.edges.filter((edge) => members.has(edge.src) || members.has(edge.dst));
  const detail = incident[0];
  const coverage = before.graph.testCoverage.filter((row) => row.unitTargets.includes(testOwner));
  const parent = coverage[0];
  if (incident.length !== 1 || detail?.rel !== "details" || detail.dst !== owner ||
      coverage.length !== 1 || parent?.kind !== "module" ||
      parent.unitTargets.filter((id) => id === testOwner).length !== 1) {
    return specsFailure("MUTATION_CONFLICT", "The correction must have one original detail edge and one module TEST prerequisite", field);
  }
  const expected = canonicalGraphDelta({
    nodes: { set: [], remove: ids }, add: [], remove: incident,
    artifactBindings: { set: [], removeOwners: [owner, testOwner] },
    testCoverage: { set: [{ ...parent, unitTargets: parent.unitTargets.filter((id) => id !== testOwner) }], removeTests: [testOwner] },
    interfaceExports: { set: [], remove: [] }, dependencyUses: { set: [], remove: [] },
  }, field);
  if (!expected.ok) return expected;
  const recorded = canonicalGraphDelta(batch.changes.graph, field);
  if (!recorded.ok) return recorded;
  if (!sameCanonicalData(recorded.data, expected.data)) {
    return specsFailure("MUTATION_CONFLICT", "The correction batch records graph changes outside the selected TDD", field);
  }

  const index = projectIndexedIndexDelta(before.index, after.index);
  if (!index.ok) return index;
  const graph = projectIndexedGraphDelta(before.graph, after.graph);
  if (!graph.ok) return graph;
  if (!sameCanonicalData(index.data, {
    schema: "ait-spec-index/1", documents: { set: [], remove: [file] }, chunks: { set: [], remove: ids },
  }) || !sameCanonicalData(graph.data, {
    schema: "ait-specgraph/2",
    nodes: expected.data.nodes,
    edges: { set: [], remove: incident.map(graphEdgeKey) },
    artifacts: { set: [], remove: expected.data.artifactBindings.removeOwners },
    testCoverage: { set: expected.data.testCoverage.set, remove: [testOwner] },
    interfaceExports: { set: [], remove: [] }, dependencyUses: { set: [], remove: [] },
  })) {
    return specsFailure("MUTATION_CONFLICT", "The candidate index or graph does not match the recorded correction", field);
  }
  return specsSuccess(batch);
}

/** Build the write set from the captured target states and the selected changed documents. */
export function materializeIndexedSpecStorage(input: {
  before: IndexedView;
  after: IndexedView;
}): Protocol.Result<{ after: IndexedView; writes: Foundation.WriteSet }> {
  const before = parseIndexedView(input.before, true);
  if (!before.ok) return before;
  const after = parseIndexedView(input.after);
  if (!after.ok) return after;
  if (before.data.business.retirementBindings?.length || after.data.business.retirementBindings?.length) {
    return specsFailure("MUTATION_CONFLICT", "Indexed spec materialization requires complete retirement source slices", "retiring");
  }
  if (!sameProject(before.data.project, after.data.project) || !sameVersion(before.data.version, after.data.version) ||
      before.data.projection !== after.data.projection) {
    return specsFailure("MUTATION_CONFLICT", "Indexed before and after must identify the same project and version", "after.version");
  }
  const graphFormat = validateGraphFormatChange(before.data.graph.graphSchema, after.data.graph.graphSchema,
    after.data.version, after.data.business.migration);
  if (!graphFormat.ok) return graphFormat;
  const bound = hashParsedIndexedRevisions(before.data);
  if (!bound.ok) return bound;
  for (const field of ["revision", "storageFingerprint", "historyFingerprint", "mutationRevision"] as const) {
    if (before.data[field] !== bound.data[field]) {
      return specsFailure("SOURCE_INVALID", "Captured indexed revision does not match its sources", "before." + field);
    }
  }

  const candidate = after.data;
  const layout = expectedLayout(candidate.version, candidate.business.migration !== undefined || candidate.profileState.transition !== null);
  const baseline = candidate.version.kind === "baseline";
  const physical = new Map(before.data.physical.map(({ path, before }) => [path, before]));
  const changes: Foundation.Write[] = [];
  const write = (path: Protocol.ProjectPath, bytes: Uint8Array, sha256 = rawSha256(bytes)): Protocol.Result<null> => {
    const prior = physical.get(path);
    if (prior === undefined) return indexedSourceFailure("SOURCE_MISSING", "Write target has no captured physical prestate", { file: path });
    if (prior.state === "loaded" && prior.sha256 === sha256) return specsSuccess(null);
    changes.push({ path, before: prior, action: "write", bytes });
    physical.set(path, { state: "loaded", sha256 });
    return specsSuccess(null);
  };
  const loaded = new Map(candidate.documents.map((document) => [document.file, document]));
  const previousDocuments = new Map(before.data.index.documents.map(({ file, sha256 }) => [file, sha256]));
  const originByFile = new Map(before.data.origins.map(({ file, path }) => [file, path]));
  const migrationOriginals = reusableMigrationDocuments(candidate.version, before.data.business.migration, candidate.business.migration);
  const migrationOrigins = new Map(before.data.migrationSourceOrigins?.map((origin) => [origin.file, origin]));
  for (const { file, sha256 } of candidate.index.documents) {
    const previous = previousDocuments.get(file);
    previousDocuments.delete(file);
    if (previous === sha256) continue;
    const document = loaded.get(file);
    if (document === undefined) return indexedSourceFailure("SOURCE_MISSING", "Changed document has no complete selected content", { file });
    const bytes = new Uint8Array(Buffer.from(document.content, "utf8"));
    const exact = decodeUtf8(bytes, file);
    if (!exact.ok || exact.data !== document.content || rawSha256(bytes) !== sha256) {
      return indexedSourceFailure("SOURCE_INVALID", "Changed document bytes do not match the candidate index", { file });
    }
    const path = documentStoragePath(candidate.version, file);
    const original = migrationOriginals.get(file);
    const origin = migrationOrigins.get(file);
    if (original !== undefined && origin !== undefined && migrationReferenceKey(origin) === migrationReferenceKey(original) &&
        matchesOriginalDocument(document, original) && physical.get(path)?.state === "absent") {
      originByFile.set(file, origin.originPath);
      continue;
    }
    const written = write(path, bytes, sha256);
    if (!written.ok) return written;
    originByFile.set(file, path);
  }
  const newBatches = candidate.history?.batches.slice(before.data.history?.batches.length ?? 0) ?? [];
  let correctionBatch: Specs.ChangeBatch | undefined;
  if (!baseline && (previousDocuments.size !== 0 || newBatches.some(({ changes }) => changes.testInputCorrection !== undefined))) {
    const boundCorrection = bindIndexedTestInputCorrection(before.data, candidate, previousDocuments);
    if (!boundCorrection.ok) return boundCorrection;
    correctionBatch = boundCorrection.data;
  }
  for (const [file, sha256] of previousDocuments) {
    const path = documentStoragePath(candidate.version, file);
    const prior = physical.get(path);
    const origin = originByFile.get(file);
    originByFile.delete(file);
    if (correctionBatch !== undefined && prior?.state === "absent") {
      // Only the current index and graph exit; the inherited original still belongs to its source version.
      continue;
    }
    if (prior?.state !== "loaded" || prior.sha256 !== sha256 || (correctionBatch !== undefined && origin !== path)) {
      return indexedSourceFailure(prior === undefined ? "SOURCE_MISSING" : "SOURCE_INVALID", "Removed document has no matching physical prestate", { file });
    }
    changes.push({ path, before: prior, action: "delete" });
    physical.set(path, { state: "absent" });
  }

  const deltaBase = before.data.deltaBase;
  const graph = deltaBase === undefined
    ? encodeIndexedGraph(candidate.graph)
    : encodePhysicalDelta(projectIndexedGraphDelta(deltaBase.graph, candidate.graph), physical.get(layout.graphPath),
      deltaBase.graph.graphSchema !== candidate.graph.graphSchema);
  if (!graph.ok) return graph;
  if (graph.data !== null) {
    const graphWrite = write(layout.graphPath, graph.data);
    if (!graphWrite.ok) return graphWrite;
  }
  const index = deltaBase === undefined
    ? encodeIndexedIndex(candidate.index, baseline ? candidate.projection : undefined)
    : encodePhysicalDelta(projectIndexedIndexDelta(deltaBase.index, candidate.index), physical.get(layout.indexPath));
  if (!index.ok) return index;
  if (index.data !== null) {
    const indexWrite = write(layout.indexPath, index.data);
    if (!indexWrite.ok) return indexWrite;
  }

  if (layout.historyPath !== null && candidate.history !== null) {
    const history = encodeIndexedHistory(candidate.history);
    if (!history.ok) return history;
    const historyWrite = write(layout.historyPath, history.data);
    if (!historyWrite.ok) return historyWrite;
  } else if (layout.historyPath !== null && physical.get(layout.historyPath)?.state === "loaded") {
    return specsFailure("MUTATION_CONFLICT", "A loaded indexed history cannot be removed by materialization", "after.history");
  }

  const retiring = materializeIndexedRetiringRecord(
    before.data.business,
    candidate.business,
    physical.get(layout.retiringPath)?.state === "loaded",
  );
  if (!retiring.ok) return retiring;
  if (retiring.data !== null) {
    const retiringWrite = write(layout.retiringPath, retiring.data);
    if (!retiringWrite.ok) return retiringWrite;
  }

  let migrationSourceReferences: MigrationSourceReference[] | undefined;
  if (layout.migrationPath !== null && candidate.business.migration !== undefined) {
    const path = layout.migrationPath;
    const prior = physical.get(path);
    migrationSourceReferences = before.data.migrationSourceReferences;
    if (!isDeepStrictEqual(before.data.business.migration, candidate.business.migration) || prior?.state === "absent") {
      const originals = indexedMigrationOriginals(before.data, path, prior);
      if (!originals.ok) return originals;
      const migration = encodeMigrationEnvelope(candidate.business.migration, originals.data);
      if (!migration.ok) return migration;
      const migrationWrite = write(path, migration.data.bytes);
      if (!migrationWrite.ok) return migrationWrite;
      migrationSourceReferences = migration.data.references;
    }
  }

  const origins: IndexedOrigin[] = [];
  for (const document of candidate.documents) {
    const path = originByFile.get(document.file);
    if (path === undefined) return indexedSourceFailure("SOURCE_MISSING", "Candidate document has no physical origin", { file: document.file });
    origins.push({ file: document.file, path });
  }
  const entries = new Set(candidate.index.chunks.map(({ id }) => id));
  const { deltaBase: _candidateBase, migrationSourceReferences: _candidateReferences,
    migrationSourceOrigins: _candidateOrigins, migrationPrdSources: _candidateMigrationPrdSources, ...nextCandidate } = candidate;
  const next: IndexedViewInput = {
    ...nextCandidate,
    ...(deltaBase === undefined ? {} : { deltaBase }),
    ...(migrationSourceReferences?.length ? { migrationSourceReferences } : {}),
    ...(migrationOrigins.size === 0 ? {} : { migrationSourceOrigins: [...migrationOrigins.values()] }),
    scope: { ids: candidate.scope.ids.filter((id) => entries.has(id)), files: candidate.scope.files },
    origins,
    physical: [...physical].map(([path, before]) => ({ path, before })),
  };
  const valid = validateIndexedSources(next, true);
  if (!valid.ok) return valid;
  const revisions = hashParsedIndexedRevisions(next);
  if (!revisions.ok) return revisions;
  if (correctionBatch !== undefined && correctionBatch.candidateSemanticRevision !== revisions.data.revision) {
    return specsFailure("MUTATION_CONFLICT", "The correction batch does not bind the materialized candidate revision", "after.history.testInputCorrection");
  }
  return specsSuccess({
    after: { ...next, ...revisions.data },
    writes: { scope: { root: candidate.project.cwd }, changes: changes.sort((a, b) => compareText(a.path, b.path)) },
  });
}

function sameCanonicalData(left: unknown, right: unknown): boolean {
  const a = canonicalJson(left);
  const b = canonicalJson(right);
  return a.ok && b.ok && a.data === b.data;
}

function migrationReferenceKey(ref: MigrationSourceReference): string {
  return identityKey([versionIdentity(ref.version), ref.file, ref.sha256]);
}

/** Read the physical references before the storage reader resolves their original documents. */
export function readMigrationSourceReferences(value: unknown): Protocol.Result<MigrationSourceReference[]> {
  const compact = compactMigrationFileRaw.safeParse(value);
  if (compact.success) {
    return specsSuccess(compact.data.state.sourceDocuments.filter((document) => !("content" in document)));
  }
  return specsMigrationFileRaw.safeParse(value).success
    ? specsSuccess([])
    : specsFailure("SOURCE_INVALID", "Invalid migration storage envelope", "migration");
}

/** Expand only from documents captured from the original source, never from current text. */
export function decodeMigrationStorage(
  value: unknown,
  originals: readonly Specs.DocumentSnapshot[] = [],
): Protocol.Result<MigrationStorageState> {
  const compact = compactMigrationFileRaw.safeParse(value);
  if (!compact.success) {
    const inline = specsMigrationFileRaw.safeParse(value);
    return inline.success ? specsSuccess(inline.data.state)
      : specsFailure("SOURCE_INVALID", "Invalid migration storage envelope", "migration");
  }
  const { sourceDocuments, sourceChunks, ...fields } = compact.data.state;
  const origins = new Map(originals.map((document) => [migrationReferenceKey(document), document]));
  const availableFiles = new Set(originals.map((document) => document.file));
  const references = new Map<Protocol.SpecFile, { bytes: Buffer; ranges: Map<string, Specs.ChunkRange> }>();
  const documents: Specs.DocumentSnapshot[] = [];
  for (const entry of sourceDocuments) {
    if ("content" in entry) {
      documents.push(entry);
      continue;
    }
    const document = origins.get(migrationReferenceKey(entry));
    if (document === undefined) {
      return availableFiles.has(entry.file)
        ? indexedSourceFailure("SOURCE_INVALID", "Migration reference differs from its captured original identity", { file: entry.file })
        : indexedSourceFailure("SOURCE_MISSING", "Migration reference has no captured original document", { file: entry.file });
    }
    const bytes = Buffer.from(document.content, "utf8");
    if (rawSha256(bytes) !== entry.sha256 || references.has(entry.file)) {
      return indexedSourceFailure("SOURCE_INVALID", "Migration reference differs from its original document", { file: entry.file });
    }
    documents.push(document);
    references.set(entry.file, { bytes, ranges: new Map(document.chunks.map((range) => [range.id, range])) });
  }
  const chunks: Specs.Chunk[] = [];
  for (const entry of sourceChunks) {
    const original = references.get(entry.file);
    if ("content" in entry) {
      if (original !== undefined) return indexedSourceFailure("SOURCE_INVALID", "Referenced migration chunk contains inline content", { file: entry.file, chunk: entry.id });
      chunks.push(entry);
      continue;
    }
    const range = original?.ranges.get(entry.id);
    if (original === undefined || range === undefined || range.startByte < 0 || range.endByte <= range.startByte ||
        range.endByte > original.bytes.length || range.sha256 !== entry.source.sha256) {
      return indexedSourceFailure("SOURCE_INVALID", "Referenced migration chunk must match its original byte range", { file: entry.file, chunk: entry.id });
    }
    const content = decodeUtf8(original.bytes.subarray(range.startByte, range.endByte), "migration.sourceChunks");
    if (!content.ok) return content;
    chunks.push({ ...entry, content: content.data });
  }
  const restored = specsSnapshotMigrationRaw.safeParse({ ...fields, sourceDocuments: documents, sourceChunks: chunks });
  if (!restored.success) return specsFailure("SOURCE_INVALID", "Invalid expanded migration state", "migration.state");
  const valid = validateDocumentSet(restored.data.sourceDocuments, restored.data.sourceChunks, "migration.source");
  return valid.ok ? specsSuccess(restored.data) : valid;
}

/** Store proven originals by reference. An unproven source remains self-contained. */
export function encodeMigrationStorage(
  migration: MigrationStorageState,
  originals: readonly Specs.DocumentSnapshot[] = [],
): Protocol.Result<Uint8Array> {
  const encoded = encodeMigrationEnvelope(migration, originals);
  return encoded.ok ? specsSuccess(encoded.data.bytes) : encoded;
}

function encodeMigrationEnvelope(
  migration: MigrationStorageState,
  originals: readonly Specs.DocumentSnapshot[],
): Protocol.Result<{ bytes: Uint8Array; references: MigrationSourceReference[] }> {
  const parsed = parseSpecs(specsSchema<MigrationStorageState>(specsSnapshotMigrationRaw), migration, "migration");
  if (!parsed.ok) return parsed;
  const normalized = canonicalSnapshotMigration(parsed.data);
  if (!normalized.ok) return normalized;
  const originByKey = new Map(originals.map((document) => [migrationReferenceKey(document), document]));
  const referenced = new Set<Protocol.SpecFile>();
  const references: MigrationSourceReference[] = [];
  const documents = (normalized.data.sourceDocuments as Specs.DocumentSnapshot[]).map((document) => {
    const { file, version, sha256 } = document;
    if (!isCanonicalSpecFile(file) || !isDeepStrictEqual(document, originByKey.get(migrationReferenceKey(document)))) return document;
    const reference = { file, version, sha256 };
    referenced.add(file);
    references.push(reference);
    return reference;
  });
  if (references.length === 0) {
    const bytes = encodeCanonicalFile({ schema: "spec-migration/1", state: normalized.data });
    return bytes.ok ? specsSuccess({ bytes: bytes.data, references }) : bytes;
  }
  const chunks = (normalized.data.sourceChunks as Specs.Chunk[]).map((chunk) => {
    if (!referenced.has(chunk.file)) return chunk;
    const { content: _content, ...reference } = chunk;
    return reference;
  });
  const bytes = encodeCanonicalFile({ schema: "spec-migration/1", sourceEncoding: "document-references/1",
    state: { ...normalized.data, sourceDocuments: documents, sourceChunks: chunks } });
  return bytes.ok ? specsSuccess({ bytes: bytes.data, references }) : bytes;
}

function indexedMigrationOriginals(
  before: IndexedViewInput,
  file: Protocol.ProjectPath,
  physical: Foundation.Before | undefined,
): Protocol.Result<Specs.DocumentSnapshot[]> {
  const references = before.migrationSourceReferences;
  if (references === undefined || references.length === 0) return specsSuccess([]);
  const migration = before.business.migration;
  if (migration === undefined || physical?.state !== "loaded") {
    return indexedSourceFailure("SOURCE_MISSING", "Migration references have no captured storage bytes", { file });
  }
  const keys = new Set(references.map(migrationReferenceKey));
  const originals = migration.sourceDocuments.filter((document) => keys.has(migrationReferenceKey(document)));
  if (keys.size !== references.length || originals.length !== keys.size) {
    return indexedSourceFailure("SOURCE_INVALID", "Migration references differ from the captured originals", { file });
  }
  const encoded = encodeMigrationStorage(migration, originals);
  if (!encoded.ok) return encoded;
  return rawSha256(encoded.data) === physical.sha256 ? specsSuccess(originals)
    : indexedSourceFailure("SOURCE_INVALID", "Migration references do not match the captured storage digest", { file });
}

/** Plan migration bookkeeping over a captured indexed state without rebuilding project storage. */
export function materializeIndexedMigrationStorage(input: {
  before: IndexedView;
  migration: MigrationStorageState;
  originals?: readonly Specs.DocumentSnapshot[];
}): Protocol.Result<{ after: IndexedView; writes: Foundation.WriteSet }> {
  const { before, migration } = input;
  const priorMigration = before.business.migration;
  if (before.version.kind !== "version" || priorMigration === undefined) {
    return specsFailure("MUTATION_CONFLICT", "Migration bookkeeping requires a captured working migration", "before.business.migration");
  }
  const immutableSources = (state: MigrationStorageState) => {
    const { dispositions, artifactStates: _states, expectedArtifacts: _expected, authorizedEffects: _effects, ...origins } = state;
    return { ...origins, dispositions: { ...dispositions, artifacts: [] } };
  };
  if (!isDeepStrictEqual(immutableSources(priorMigration), immutableSources(migration))) {
    return specsFailure("MUTATION_CONFLICT", "Migration bookkeeping changed immutable sources or non-artifact dispositions", "migration");
  }
  const layout = expectedLayout(before.version, true);
  const path = layout.migrationPath!;
  const prior = before.physical.find((entry) => entry.path === path)?.before;
  if (prior?.state !== "loaded") return indexedSourceFailure("SOURCE_MISSING", "Migration has no captured storage bytes", { file: path });
  const originals = input.originals === undefined ? indexedMigrationOriginals(before, path, prior) : specsSuccess(input.originals);
  if (!originals.ok) return originals;
  const encoded = encodeMigrationEnvelope(migration, originals.data);
  if (!encoded.ok) return encoded;
  const { bytes, references } = encoded.data;
  const sha256 = rawSha256(bytes);
  const business = { ...before.business, migration };
  const priorBinding = indexedMigrationBinding(priorMigration);
  if (!priorBinding.ok) return priorBinding;
  const binding = indexedMigrationBinding(migration);
  if (!binding.ok) return binding;
  const revision = isDeepStrictEqual(priorBinding.data, binding.data)
    ? specsSuccess(before.revision) : hashIndexedSemantic({ ...before, business });
  if (!revision.ok) return revision;
  const physical = before.physical.map((entry): IndexedPhysical => entry.path === path
    ? { path, before: { state: "loaded", sha256 } } : entry);
  const storage = hashIndexedStorage(physical, layout, "project-docs/.meta/profile.json");
  if (!storage.ok) return storage;
  const mutation = hashIndexedMutation({ ...before, revision: revision.data, storageFingerprint: storage.data });
  if (!mutation.ok) return mutation;
  const { migrationSourceReferences: _priorReferences, ...captured } = before;
  return specsSuccess({
    after: { ...captured, business, physical, revision: revision.data, storageFingerprint: storage.data, mutationRevision: mutation.data,
      ...(references.length === 0 ? {} : { migrationSourceReferences: references }) },
    writes: { scope: { root: before.project.cwd }, changes: prior.sha256 === sha256 ? [] : [
      { action: "write", path, before: prior, bytes },
    ] },
  });
}

function canonicalRetiringEnvelope(
  value: { schema: "ait-spec-retiring/1"; slices: Specs.RetiringSlice[]; continuation?: Specs.SpecContinuation },
  label: string,
  legacy = false,
  references: ReadonlyMap<string, string> = new Map(),
  sharedLegacy = false,
): Protocol.Result<Record<string, unknown>> {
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
  const continuation = value.continuation === undefined
    ? undefined
    : canonicalContinuation(value.continuation, `${label}.continuation`, value.slices);
  if (continuation !== undefined && !continuation.ok) return continuation;
  const expanded = {
    schema: "ait-spec-retiring/1",
    slices: projected,
    ...(continuation === undefined ? {} : { continuation: continuation.data }),
  };
  if (legacy) return specsSuccess(expanded);
  if (!sharedLegacy) {
    const slices = projected.map(slice => {
      const { chunks, documents, edges, artifacts, testCoverage, interfaceExports, dependencyUses, ...decision } = slice;
      return { ...decision, files: (documents as Specs.DocumentSnapshot[]).map(document => document.file) };
    });
    return specsSuccess({ schema: "ait-retirement-decisions/1", slices,
      ...(continuation === undefined ? {} : { continuation: continuation.data }) });
  }
  const documents = new Map<string, { key: string; document: unknown }>();
  const chunks = new Map<string, { key: string; document: string; chunk: unknown }>();
  const compact: Record<string, unknown>[] = [];
  for (const slice of projected) {
    const docKeys = new Map<string, string>();
    for (const document of slice.documents as Specs.DocumentSnapshot[]) {
      const identity = continuationJsonHash(document); if (!identity.ok) return identity;
      const key = identity.data;
      const original = references.get(document.file + ":" + document.sha256);
      const { content, ...metadata } = document;
      documents.set(key, { key, document: original === undefined ? document : { ...metadata,
        body: { path: original, sha256: document.sha256, byteLength: Buffer.byteLength(content, "utf8") } } });
      docKeys.set(document.file, key);
    }
    const members: string[] = [];
    for (const { content: _content, ...chunk } of slice.chunks as Specs.Chunk[]) {
      const document = docKeys.get(chunk.file)!;
      const identity = continuationJsonHash({ document, chunk }); if (!identity.ok) return identity;
      const key = identity.data; chunks.set(key, { key, document, chunk }); members.push(key);
    }
    compact.push({ ...slice, documents: [...docKeys.values()], chunks: members });
  }
  return specsSuccess({ schema: "ait-spec-retiring/2", documents: [...documents.values()].sort((a,b)=>compareText(a.key,b.key)),
    chunks: [...chunks.values()].sort((a,b)=>compareText(a.key,b.key)), slices: compact,
    ...(continuation === undefined ? {} : { continuation: continuation.data }) });
}

function retiringDocumentPaths(bytes: Uint8Array | undefined): Map<string, string> {
  const paths = new Map<string, string>();
  if (bytes === undefined) return paths;
  try {
    const value = JSON.parse(Buffer.from(bytes).toString("utf8")) as {
      schema?: string; documents?: { document: { file: string; sha256: string; body?: { path: string } } }[];
    };
    if (value.schema === "ait-spec-retiring/2") for (const { document } of value.documents ?? [])
      if (document.body !== undefined) paths.set(document.file + ":" + document.sha256, document.body.path);
  } catch { /* The strict record decoder reports malformed input. */ }
  return paths;
}

/** Encode one shared source view; existing original files remain references. */
export function encodeRetiringRecord(value: { schema: "ait-spec-retiring/1";
  slices: Specs.RetiringSlice[]; continuation?: Specs.SpecContinuation }): Protocol.Result<Uint8Array> {
  const envelope = canonicalRetiringEnvelope(value, "retiring");
  return envelope.ok ? encodeCanonicalFile(envelope.data) : envelope;
}

type RetirementBusiness = Pick<IndexedBusiness, "retiring" | "continuation">;

function canonicalRetirementBusiness(value: RetirementBusiness, label: string): Protocol.Result<Record<string, unknown>> {
  return canonicalRetiringEnvelope({
    schema: "ait-spec-retiring/1",
    slices: value.retiring,
    ...(value.continuation === undefined ? {} : { continuation: value.continuation }),
  }, label);
}

function materializeIndexedRetiringRecord(
  before: RetirementBusiness,
  after: RetirementBusiness,
  isLoaded: boolean,
): Protocol.Result<Uint8Array | null> {
  // Indexed physical facts identify loaded bytes by their digest.
  const candidate = canonicalRetirementBusiness(after, "after.retiring");
  if (!candidate.ok) return candidate;
  if (isLoaded) {
    const previous = canonicalRetirementBusiness(before, "before.retiring");
    if (!previous.ok) return previous;
    if (isDeepStrictEqual(previous.data, candidate.data)) return specsSuccess(null);
  }
  return encodeCanonicalFile(candidate.data);
}

function materializeRetiringRecord(
  before: RetirementBusiness,
  after: RetirementBusiness,
  prior: Specs.StorageEntry,
  hasCompactRetirement: boolean,
): Protocol.Result<Uint8Array | null> {
  const candidate = canonicalRetirementBusiness(after, "after.retiring");
  if (!candidate.ok) return candidate;
  // Inline and shared records also bind the expanded source facts.
  if (prior.state === "loaded" && !hasCompactRetirement &&
      isDeepStrictEqual(before.continuation, after.continuation) &&
      isDeepStrictEqual(before.retiring, after.retiring)) return specsSuccess(null);
  const bytes = encodeCanonicalFile(candidate.data);
  if (!bytes.ok) return bytes;
  return prior.state === "loaded" && hasCompactRetirement && bytesEqual(prior.bytes, bytes.data)
    ? specsSuccess(null) : bytes;
}

function isExplicitInitializedEmpty(snapshot: Specs.Snapshot): boolean {
  return (
    snapshot.chunks.length === 0 &&
    snapshot.edges.length === 0 &&
    snapshot.documents.length === 0 &&
    snapshot.artifacts.length === 0 &&
    snapshot.testCoverage.length === 0 &&
    snapshot.migration === undefined &&
    snapshot.continuation === undefined &&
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

/** An unchanged file remains in its original baseline/version location. */
function inheritedDocument(
  entries: Iterable<Specs.StorageEntry>, version: Protocol.VersionRef,
  document: Pick<Specs.DocumentSnapshot, "file" | "sha256">,
): Extract<Specs.StorageEntry, { state: "loaded" }> | undefined {
  if (version.kind !== "version") return undefined;
  return [...entries].find((entry): entry is Extract<Specs.StorageEntry, { state: "loaded" }> =>
    entry.state === "loaded" && entry.key.role === "document" && entry.key.file === document.file &&
    entry.key.version !== null && !sameVersion(entry.key.version, version) &&
    documentStoragePath(entry.key.version, document.file) === entry.path && entry.sha256 === document.sha256);
}

/** Reuse the bound origin when the accepted dispositions keep every original ID in the exact file. */
function reusableMigrationDocuments(
  version: Protocol.VersionRef,
  before: MigrationStorageState | undefined,
  after: MigrationStorageState | undefined,
): Map<Protocol.SpecFile, Specs.DocumentSnapshot> {
  const documents = new Map<Protocol.SpecFile, Specs.DocumentSnapshot>();
  if (version.kind !== "version" || before === undefined || after === undefined ||
      before.baselineFingerprint !== after.baselineFingerprint) return documents;
  const dispositions = new Map(after.dispositions.chunks.map((disposition) => [disposition.source_id, disposition]));
  for (const document of before.sourceDocuments) {
    if (document.chunks.length === 0) continue;
    if (document.chunks.every((range) => {
      const disposition = dispositions.get(range.id);
      return disposition !== undefined && disposition.action !== "retire" &&
        disposition.before_hash === range.sha256 && disposition.target_ids.includes(range.id);
    })) documents.set(document.file, document);
  }
  return documents;
}

function matchesOriginalDocument(document: Specs.DocumentSnapshot, original: Specs.DocumentSnapshot): boolean {
  return document.file === original.file && document.sha256 === original.sha256 && document.content === original.content &&
    document.headerEndByte === original.headerEndByte && isDeepStrictEqual(document.chunks, original.chunks);
}

function projectPathIdentity(value: Protocol.ProjectPath): string {
  return process.platform === "win32" ? value.toLowerCase() : value;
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
  const revision = hashParsedSnapshot(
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
  const fingerprint = hashParsedStorage(storage);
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
  const revision = hashParsedMutation(mutation);
  if (!revision.ok) return revision;
  return revision.data === mutation.revision
    ? specsSuccess(null)
    : specsFailure(
        "SOURCE_INVALID",
        "mutation revision does not match its complete state",
        "before.revision",
      );
}

function compareDeltaFile(
  entry: Specs.StorageEntry | undefined,
  delta: Protocol.Result<IndexDelta | GraphFileDelta>,
  file: Protocol.ProjectPath,
  persistEmpty = false,
): Protocol.Result<null> {
  const expected = encodePhysicalDelta(delta, entry, persistEmpty);
  if (!expected.ok) return expected;
  if (expected.data === null) return specsSuccess(null);
  if (entry?.state !== "loaded") {
    return indexedSourceFailure("SOURCE_MISSING", "Captured storage is missing a nonempty delta", { file });
  }
  return bytesEqual(entry.bytes, expected.data)
    ? specsSuccess(null)
    : indexedSourceFailure("SOURCE_INVALID", "Captured delta does not match its parent and effective rows", { file });
}

function compareCapturedHistoryFile(
  entry: Extract<Specs.StorageEntry, { state: "loaded" }>,
  history: Specs.ChangeHistory,
): Protocol.Result<null> {
  const label = "before.storage.history";
  const expected = canonicalHistoryFromParsed(history, "before.history");
  // Only reuse the strictly parsed history when its canonical projection
  // preserves its shape and the captured original has those exact bytes.
  if (expected.ok && expected.data !== null && isDeepStrictEqual(expected.data, history)) {
    const canonical = encodeCanonicalFile({ schema: "ait-spec-history/1", history: expected.data });
    if (
      canonical.ok &&
      rawSha256(entry.bytes) === entry.sha256 &&
      bytesEqual(entry.bytes, canonical.data)
    ) {
      return specsSuccess(null);
    }
  }

  const parsed = decodeStrictJsonFile(
    entry,
    specsSchema<{ schema: "ait-spec-history/1"; history: Specs.ChangeHistory }>(specsHistoryFileRaw),
    label,
  );
  if (!parsed.ok) return parsed;
  const parsedHistory = canonicalHistory(parsed.data.history, "before.storage.history.history");
  if (!parsedHistory.ok || parsedHistory.data === null) {
    return specsFailure("SOURCE_INVALID", "captured history is invalid", label);
  }
  if (!expected.ok || expected.data === null) {
    return specsFailure("SOURCE_INVALID", "semantic history is invalid", "before.history");
  }
  return compareCanonicalFile(
    entry,
    { schema: "ait-spec-history/1", history: parsedHistory.data },
    { schema: "ait-spec-history/1", history: expected.data },
    label,
  );
}

function verifyNewProfileStorageConsistency(
  before: Specs.MutationSnapshot,
  expected: Specs.LayoutView,
  entryByPath: ReadonlyMap<string, Specs.StorageEntry>,
  enumeratedPaths: ReadonlySet<string>,
): Protocol.Result<{ hasCompactRetirement: boolean; migrationOriginals: Specs.DocumentSnapshot[] }> {
  if (before.semantic.profile !== "spec-evolution/1") {
    // Legacy bytes are interpreted only by the explicit legacy reader/migration
    // source path. They are never presumed to use the new JSON envelopes here.
    return specsSuccess({ hasCompactRetirement: false, migrationOriginals: [] });
  }

  const allowMissingCore =
    before.history === null && isExplicitInitializedEmpty(before.semantic);
  const expectedDocumentPaths = sortUniqueStrings(
    before.semantic.documents.filter(document => entryByPath.get(documentStoragePath(before.semantic.version, document.file))?.state === "loaded" ||
      inheritedDocument(entryByPath.values(), before.semantic.version, document) === undefined)
      .map(document => documentStoragePath(before.semantic.version, document.file)),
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
    const ownPath = documentStoragePath(before.semantic.version, document.file);
    const pathValue = entryByPath.get(ownPath)?.state === "loaded" ? ownPath :
      inheritedDocument(entryByPath.values(), before.semantic.version, document)?.path ?? ownPath;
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
      specsSchema<CanonicalProfileFile>(specsProfileFileRaw),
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

  const deltaBase = before.storage.deltaBase;
  const expectedGraph = canonicalGraphFile(before.semantic);
  if (!expectedGraph.ok) return expectedGraph;
  const graphEntry = entryByPath.get(expected.graphPath);
  if (deltaBase !== undefined) {
    const compared = compareDeltaFile(graphEntry,
      projectIndexedGraphDelta(deltaBase.graph, graphFacts(expectedGraph.data)), expected.graphPath,
      deltaBase.graph.graphSchema !== before.semantic.graphSchema);
    if (!compared.ok) return compared;
  } else if (graphEntry?.state !== "absent" || !allowMissingCore) {
    const loaded = requireLoadedEntry(graphEntry, "before.storage.graph");
    if (!loaded.ok) return loaded;
    const parsed = decodeStrictJsonFile(
      loaded.data,
      specsSchema<CanonicalGraphFile>(specsGraphFileRaw),
      "before.storage.graph",
    );
    if (!parsed.ok) return parsed;
    const normalized = canonicalGraphEnvelope(parsed.data, "before.storage.graph");
    if (!normalized.ok) return normalized;
    const compared = compareCanonicalFile(loaded.data, normalized.data, expectedGraph.data, "before.storage.graph");
    if (!compared.ok) return compared;
  }

  const expectedIndex = canonicalIndexFile(before.semantic);
  if (!expectedIndex.ok) return expectedIndex;
  const indexEntry = entryByPath.get(expected.indexPath);
  if (deltaBase !== undefined) {
    const compared = compareDeltaFile(indexEntry, projectIndexedIndexDelta(deltaBase.index, expectedIndex.data), expected.indexPath);
    if (!compared.ok) return compared;
  } else if (indexEntry?.state !== "absent" || !allowMissingCore) {
    const loaded = requireLoadedEntry(indexEntry, "before.storage.index");
    if (!loaded.ok) return loaded;
    const parsed = decodeStrictJsonFile(
      loaded.data,
      specsSchema<CanonicalIndexFile>(specsIndexFileRaw),
      "before.storage.index",
    );
    if (!parsed.ok) return parsed;
    const normalized = canonicalIndexEnvelope(parsed.data, "before.storage.index");
    if (!normalized.ok) return normalized;
    const compared = compareCanonicalFile(loaded.data, normalized.data, expectedIndex.data, "before.storage.index");
    if (!compared.ok) return compared;
  }

  const retiringEntry = entryByPath.get(expected.retiringPath);
  const originalPaths = retiringDocumentPaths(retiringEntry?.state === "loaded" ? retiringEntry.bytes : undefined);
  let storedRetiringSchema = "ait-retirement-decisions/1";
  if (retiringEntry?.state === "loaded") {
    try { storedRetiringSchema = (JSON.parse(Buffer.from(retiringEntry.bytes).toString("utf8")) as { schema: string }).schema; }
    catch { return specsFailure("SOURCE_INVALID", "retiring record is invalid JSON", "before.storage.retiring"); }
  }
  const expectedRetiring = canonicalRetiringEnvelope(
    {
      schema: "ait-spec-retiring/1",
      slices: before.semantic.retiring,
      ...(before.semantic.continuation === undefined ? {} : { continuation: before.semantic.continuation }),
    },
    "before.semantic.retiring",
    storedRetiringSchema === "ait-spec-retiring/1", originalPaths, storedRetiringSchema === "ait-spec-retiring/2",
  );
  if (!expectedRetiring.ok) return expectedRetiring;
  if (retiringEntry?.state === "absent" && allowMissingCore) {
    // Same explicit initialization exception as graph/index.
  } else {
    const loaded = requireLoadedEntry(retiringEntry, "before.storage.retiring");
    if (!loaded.ok) return loaded;
    const raw = decodeStrictJsonFile(loaded.data, z.unknown(), "before.storage.retiring");
    if (!raw.ok) return raw;
    const originals = new Map<string, string>();
    for (const slice of before.semantic.retiring) for (const document of slice.documents) {
      const original = originalPaths.get(document.file + ":" + document.sha256);
      if (original !== undefined) originals.set(original, document.content);
    }
    const sources = new Map<string, RetirementSource>();
    for (const slice of before.semantic.retiring) {
      const old = sources.get(slice.sourceRevision);
      if (old === undefined) { sources.set(slice.sourceRevision, slice); continue; }
      const merged: Record<string, unknown> = {};
      for (const group of ["chunks", "documents", "edges", "artifacts", "testCoverage", "interfaceExports", "dependencyUses"] as const)
        merged[group] = [...new Map([...old[group], ...slice[group]].map(item => [retirementMemberKey(group, item), item])).values()];
      sources.set(slice.sourceRevision, merged as unknown as RetirementSource);
    }
    const parsed = decodeRetiringRecord(raw.data, originals, sources);
    if (!parsed.ok) return parsed;
    const normalized = canonicalRetiringEnvelope(
      parsed.data,
      "before.storage.retiring",
      storedRetiringSchema === "ait-spec-retiring/1",
      originalPaths,
      storedRetiringSchema === "ait-spec-retiring/2",
    );
    if (!normalized.ok) return normalized;
    if (!isDeepStrictEqual(normalized.data, expectedRetiring.data)) {
      return specsFailure("SOURCE_INVALID", "before.storage.retiring does not agree with the captured semantic prestate",
        "before.storage.retiring");
    }
    const expectedBytes = encodeCanonicalFile(expectedRetiring.data);
    if (!expectedBytes.ok) return expectedBytes;
    if (!bytesEqual(loaded.data.bytes, expectedBytes.data)) {
      return specsFailure("SOURCE_INVALID", "before.storage.retiring is not encoded with the canonical storage codec",
        "before.storage.retiring");
    }
  }

  const hasCompactRetirement = retiringEntry?.state === "loaded" && storedRetiringSchema === "ait-retirement-decisions/1";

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
      const compared = compareCapturedHistoryFile(loaded.data, before.history);
      if (!compared.ok) return compared;
    }
  }

  let migrationOriginals: Specs.DocumentSnapshot[] = [];
  if (expected.migrationPath !== null) {
    const migrationEntry = entryByPath.get(expected.migrationPath);
    if (before.semantic.migration === undefined) {
      if (allowMissingCore && migrationEntry?.state === "absent") {
        return specsSuccess({ hasCompactRetirement, migrationOriginals });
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
    const parsed = decodeStrictJsonFile(loaded.data, z.unknown(), "before.storage.migration");
    if (!parsed.ok) return parsed;
    const refs = readMigrationSourceReferences(parsed.data);
    if (!refs.ok) return refs;
    const referenceKeys = new Set(refs.data.map(migrationReferenceKey));
    // The snapshot reader has already resolved these documents to their real originals.
    migrationOriginals = before.semantic.migration.sourceDocuments.filter((document) => referenceKeys.has(migrationReferenceKey(document)));
    const stored = decodeMigrationStorage(parsed.data, migrationOriginals);
    if (!stored.ok) return stored;
    const expectedMigration = canonicalSnapshotMigration(before.semantic.migration);
    if (!expectedMigration.ok) return expectedMigration;
    const observedMigration = canonicalSnapshotMigration(stored.data);
    if (!observedMigration.ok) return observedMigration;
    if (referenceKeys.size === 0) {
      const compared = compareCanonicalFile(loaded.data, { schema: "spec-migration/1", state: observedMigration.data },
        { schema: "spec-migration/1", state: expectedMigration.data }, "before.storage.migration");
      if (!compared.ok) return compared;
    } else if (!isDeepStrictEqual(observedMigration.data, expectedMigration.data)) {
      return specsFailure("SOURCE_INVALID", "before.storage.migration does not agree with the captured semantic prestate", "before.storage.migration");
    }
    if (referenceKeys.size > 0) {
      const expectedBytes = encodeMigrationStorage(before.semantic.migration, migrationOriginals);
      if (!expectedBytes.ok) return expectedBytes;
      if (!bytesEqual(loaded.data.bytes, expectedBytes.data)) {
        return specsFailure("SOURCE_INVALID", "before.storage.migration is not encoded with the canonical storage codec", "before.storage.migration");
      }
    }
  }

  return specsSuccess({ hasCompactRetirement, migrationOriginals });
}

type CapturedMutationInput = {
  semantic: Specs.Snapshot;
  storage: Omit<Specs.StorageSnapshot, "fingerprint">;
  policy: Specs.ValidationPolicy;
  profileState: Specs.ProfileState;
  history: Specs.ChangeHistory | null;
};

/** Parse and bind the captured values once for either package-internal read. */
function parseCapturedMutation(
  input: CapturedMutationInput,
): Protocol.Result<Specs.MutationSnapshot> {
  const cloned = copySpecsInput(input);
  if (!cloned.ok) {
    return specsFailure(
      "USAGE_ERROR",
      "finalizeCapturedMutation contains cyclic or unsupported data",
      "finalizeCapturedMutation",
    );
  }
  const inputSchema = z
      .object({
        semantic: specsSnapshotRaw,
        storage: specsStorageSnapshotWithoutFingerprintRaw,
        policy: specsValidationPolicyRaw,
        profileState: specsProfileStateRaw,
        history: specsChangeHistoryRaw.nullable(),
      })
      .strict() as unknown as z.ZodType<CapturedMutationInput>;
  const parsed = parseSpecs(inputSchema, cloned.value, "finalizeCapturedMutation");
  if (!parsed.ok) return parsed;

  const semanticIntegrity = checkSnapshotIntegrity(parsed.data.semantic);
  if (!semanticIntegrity.ok) return semanticIntegrity;
  const storageFingerprint = hashParsedStorage(parsed.data.storage);
  if (!storageFingerprint.ok) return storageFingerprint;
  const storage: Specs.StorageSnapshot = {
    ...parsed.data.storage,
    fingerprint: storageFingerprint.data,
  };
  const withoutRevision = {
    semantic: parsed.data.semantic,
    storage,
    policy: parsed.data.policy,
    profileState: parsed.data.profileState,
    history: parsed.data.history,
  };
  const revision = hashParsedMutation(withoutRevision);
  if (!revision.ok) return revision;
  return specsSuccess({
    ...withoutRevision,
    revision: revision.data,
  });
}

/**
 * Compose one captured semantic/storage/policy view into the complete mutation
 * snapshot and its real materialization.  This is intentionally package
 * internal: callers provide the complete captured view, while this owner still
 * recomputes every fingerprint and applies the existing materialization checks.
 */
export function finalizeCapturedMutation(input: {
  semantic: Specs.Snapshot;
  storage: Omit<Specs.StorageSnapshot, "fingerprint">;
  policy: Specs.ValidationPolicy;
  profileState: Specs.ProfileState;
  history: Specs.ChangeHistory | null;
}): Protocol.Result<{
  snapshot: Specs.MutationSnapshot;
  materialization: {
    storage: Specs.StorageSnapshot;
    writes: Foundation.WriteSet;
  };
}> {
  const captured = parseCapturedMutation(input);
  if (!captured.ok) return captured;
  const snapshot = captured.data;

  // Reuse the materialization algorithm after copying and validating input.
  const materialized = materializeParsedSpecStorage({
    before: snapshot,
    after: snapshot.semantic,
    history: snapshot.history,
    profileState: snapshot.profileState,
  });
  if (!materialized.ok) return materialized;

  try {
    // The snapshot already belongs to this invocation's isolated input copy.
    // Clone only the other complete branch: cloning the combined result would
    // retain aliases between snapshot and materialization.
    const isolatedMaterialization = structuredClone(materialized.data) as {
      storage: Specs.StorageSnapshot;
      writes: Foundation.WriteSet;
    };
    return specsSuccess({
      snapshot,
      materialization: isolatedMaterialization,
    });
  } catch {
    return specsFailure(
      "INTERNAL_ERROR",
      "finalizeCapturedMutation could not isolate its result branches",
    );
  }
}

/** Validate the captured read without assembling desired storage or writes. */
export function validateCapturedSemanticStorage(input: {
  semantic: Specs.Snapshot;
  storage: Omit<Specs.StorageSnapshot, "fingerprint">;
  policy: Specs.ValidationPolicy;
  profileState: Specs.ProfileState;
  history: Specs.ChangeHistory | null;
}): Protocol.Result<{
  revision: Specs.MutationRevision;
  storageIsMaterialized: boolean;
  hasChanges: boolean;
}> {
  const captured = parseCapturedMutation(input);
  if (!captured.ok) return captured;
  const snapshot = captured.data;
  const validated = materializeParsedSpecStorage({
    before: snapshot,
    after: snapshot.semantic,
    history: snapshot.history,
    profileState: snapshot.profileState,
  }, true);
  return validated.ok
    ? specsSuccess({ revision: snapshot.revision, ...validated.data })
    : validated;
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
  const inputSchema = specsSchema<{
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
  return materializeParsedSpecStorage(parsed.data);
}

type ParsedSpecStorageInput = {
  before: Specs.MutationSnapshot;
  after: Specs.Snapshot;
  history: Specs.ChangeHistory | null;
  profileState: Specs.ProfileState;
};

type MaterializedSpecStorage = {
  storage: Specs.StorageSnapshot;
  writes: Foundation.WriteSet;
};

type CapturedStorageValidation = {
  storageIsMaterialized: boolean;
  hasChanges: boolean;
};

function materializeParsedSpecStorage(
  input: ParsedSpecStorageInput,
): Protocol.Result<MaterializedSpecStorage>;
function materializeParsedSpecStorage(
  input: ParsedSpecStorageInput,
  validateCapturedOnly: true,
): Protocol.Result<CapturedStorageValidation>;
/** Input entries validate before calling this core. The summary branch is used
 * only for the identical captured before/after/history/profile view above. */
function materializeParsedSpecStorage(
  input: ParsedSpecStorageInput,
  validateCapturedOnly = false,
): Protocol.Result<MaterializedSpecStorage | CapturedStorageValidation> {
  const { before, after, history, profileState } = input;

  if (history !== null) {
    const historyIntegrity = hashParsedHistory(history);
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
  const graphFormat = validateGraphFormatChange(before.semantic.graphSchema, after.graphSchema, after.version, after.migration);
  if (!graphFormat.ok) return graphFormat;
  const nodeConversion = after.migration?.sourceGraphSchema === "ait-specgraph/1" &&
    after.migration.targetGraphSchema === after.graphSchema && after.graphSchema !== undefined &&
    profileState.persisted === "spec-evolution/1";
  if (
    !isPromotion && !nodeConversion &&
    ((profileState.transition === null) !== (after.migration === undefined))
  ) {
    return specsFailure(
      "MIGRATION_INCOMPLETE",
      "migration transition and semantic migration state must appear together",
      "after.migration",
    );
  }
  if (
    after.migration !== undefined && !nodeConversion &&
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

  const deltaBase = before.storage.deltaBase;
  if (validateCapturedOnly) {
    // A validated absent graph or index already represents an empty delta.
    const requiredFiles = deltaBase === undefined
      ? [expected.graphPath, expected.indexPath, expected.retiringPath]
      : [expected.retiringPath];
    const hasChanges = requiredFiles.some((path) => entryByPath.get(path)?.state === "absent");
    return specsSuccess({ storageIsMaterialized: !hasChanges, hasChanges });
  }

  const graph = canonicalGraphFile(after);
  if (!graph.ok) return graph;
  const graphEntry = entryByPath.get(expected.graphPath)!;
  const graphBytes = deltaBase === undefined
    ? encodeCanonicalFile(graph.data)
    : encodePhysicalDelta(projectIndexedGraphDelta(deltaBase.graph, graphFacts(graph.data)), graphEntry,
      deltaBase.graph.graphSchema !== after.graphSchema);
  if (!graphBytes.ok) return graphBytes;
  const index = canonicalIndexFile(after);
  if (!index.ok) return index;
  const indexEntry = entryByPath.get(expected.indexPath)!;
  const indexBytes = deltaBase === undefined
    ? encodeCanonicalFile(index.data)
    : encodePhysicalDelta(projectIndexedIndexDelta(deltaBase.index, index.data), indexEntry);
  if (!indexBytes.ok) return indexBytes;
  const storedRetiring = entryByPath.get(expected.retiringPath)!;
  // Finalization uses the same captured semantic state that was verified above.
  const retiringBytes = storedRetiring.state === "loaded" && before.semantic === after
    ? specsSuccess(null)
    : materializeRetiringRecord(before.semantic, after, storedRetiring, physicalPrestate.data.hasCompactRetirement);
  if (!retiringBytes.ok) return retiringBytes;

  let historyBytes: Uint8Array | null = null;
  if (history !== null && expected.historyPath !== null) {
    const historyProjection = canonicalHistoryFromParsed(history, "history");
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
    const storedMigration = expected.migrationPath === null ? undefined : entryByPath.get(expected.migrationPath);
    const encoded = storedMigration?.state === "loaded" && before.semantic === after
      ? specsSuccess(storedMigration.bytes)
      : encodeMigrationStorage(after.migration, physicalPrestate.data.migrationOriginals);
    if (!encoded.ok) return encoded;
    migrationBytes = encoded.data;
  }

  const desired = new Map<string, Specs.StorageEntry>();
  const previousFiles = new Set(before.semantic.documents.map(({ file }) => file));
  const migrationOriginals = reusableMigrationDocuments(after.version, before.semantic.migration, after.migration);
  for (const document of after.documents) {
    const path = documentStoragePath(after.version, document.file);
    const beforeEntry = entryByPath.get(path);
    const original = migrationOriginals.get(document.file);
    const canInherit = after.migration === undefined || previousFiles.has(document.file) ||
      (original !== undefined && matchesOriginalDocument(document, original));
    const inherited = beforeEntry?.state === "loaded" || !canInherit
      ? undefined : inheritedDocument(entryByPath.values(), after.version, document);
    if (inherited !== undefined) {
      if (!bytesEqual(inherited.bytes, Buffer.from(document.content, "utf8")))
        return specsFailure("SOURCE_INVALID", "inherited document content differs from its original bytes", "after.documents");
      desired.set(inherited.path, inherited);
      continue;
    }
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
    if (!enumeratedPaths.has(path) && beforeEntry?.state === "loaded") {
      return specsFailure(
        "SOURCE_INVALID",
        `new document path ${path} is outside the complete root proof`,
        "before.storage.completeRoots",
      );
    }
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
    graphBytes.data === null ? graphEntry : rawEntry(expected.graphPath, graphEntry.key, graphBytes.data),
  );
  desired.set(
    expected.indexPath,
    indexBytes.data === null ? indexEntry : rawEntry(expected.indexPath, indexEntry.key, indexBytes.data),
  );
  desired.set(
    expected.retiringPath,
    retiringBytes.data === null ? storedRetiring : rawEntry(expected.retiringPath, storedRetiring.key, retiringBytes.data),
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
    after.documents.filter(document => desired.has(documentStoragePath(after.version, document.file)))
      .map(document => documentStoragePath(after.version, document.file)),
  );
  const deletedPaths = new Set<string>();
  const archivedApplied = new Set<string>();
  for (const entry of before.storage.entries) {
    if (desired.has(entry.path)) continue;
    if (entry.key.role === "document" && entry.key.version !== null &&
        !sameVersion(entry.key.version, after.version)) {
      // The prior file remains owned by its version. Once the working version
      // changes/deletes that document it is no longer part of this read view.
      continue;
    }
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
    ...(deltaBase === undefined ? {} : { deltaBase }),
    ...(after.projection === undefined ? {} : { projection: after.projection }),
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
  // Every source entry is from this call's isolated parsed input or a new
  // module-created rawEntry; no external callback runs during construction.
  const fingerprint = hashParsedStorage(nextWithoutFingerprint);
  if (!fingerprint.ok) return fingerprint;
  return specsSuccess({
    storage: { ...nextWithoutFingerprint, fingerprint: fingerprint.data },
    writes: {
      scope: { root: before.storage.project.cwd },
      changes,
    },
  });
}
