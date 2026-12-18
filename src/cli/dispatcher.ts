/**
 * [TDD]-cli_dispatcher — argv 解析、公共 API 适配与 CLI 输出。
 *
 * 业务只调用 createCoreApi 的分组接口；正文文件读取是输入转换。
 * dispatch 返回事实信封及可选展示描述，runCli 序列化并返回退出码，不终止宿主。
 */

import fs from "node:fs";
import { stringify } from "yaml";
import { createCoreApi } from "../api/core.js";
import { requestGitCredential } from "./authentication.js";
import type {
  ApiResult,
  CliDispatchResult,
  CliPresentation,
  CoreApi,
  CoreApiOptions,
  CoreResult,
  DeliveryPrepareInput,
  Direction,
  DocumentInput,
  PrdInput,
  DecomposeInput,
  LegacyDocumentInput,
  EvolutionInput,
  InterfaceReviewSubmission,
  MigrationRequest,
  AcceptancePlan,
  AcceptanceSetInput,
  RollbackScope,
  VersionRevertInput,
  EdgeRel,
  GraphQueryInput,
} from "../api/types.js";

// ---------------------------------------------------------------------------
// 内部类型与辅助（不导出）
// ---------------------------------------------------------------------------

type FlagKind = "value" | "boolean";
type DocLayer = "prd" | "fsd" | "tdd";
type DocumentOptions = Omit<LegacyDocumentInput, "id">;

interface CommandContext {
  core: CoreApi;
  /** 位置参数（个数已在 parseArgs 按命令规格校验）。 */
  args: string[];
  flags: Record<string, string | boolean>;
}

interface CommandSpec {
  positionals: readonly string[];
  minimumPositionals?: number;
  rejectDuplicateFlags?: true | readonly string[];
  flags: Record<string, FlagKind>;
  enums?: Record<string, readonly string[]>;
  requiredFlags?: readonly string[];
  /** 解析及正文输入转换先于 API 调用；不在这里解析项目或选择版本。 */
  validate?(args: string[], flags: Record<string, string | boolean>): void;
  presentation?(flags: Record<string, string | boolean>): CliPresentation;
  run(ctx: CommandContext): Promise<ApiResult<object>>;
}

/** 用法错误：解析/匹配阶段抛出，dispatch 统一转 USAGE_ERROR，不进业务逻辑。 */
class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UsageError";
  }
}

function usageError(message: string): CoreResult {
  return { ok: false, error: message, code: "USAGE_ERROR" };
}

// ---------------------------------------------------------------------------
// parseArgs：--flag value / --flag=value / 布尔 flag / 位置参数；未知 flag 报错
// ---------------------------------------------------------------------------

function parseArgs(
  tokens: string[],
  spec: CommandSpec,
): { positionals: string[]; flags: Record<string, string | boolean> } {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (tok.startsWith("--")) {
      const eq = tok.indexOf("=");
      const name = eq === -1 ? tok.slice(2) : tok.slice(2, eq);
      const kind = Object.hasOwn(spec.flags, name) ? spec.flags[name] : undefined;
      if (kind === undefined) {
        throw new UsageError(`未知 flag：--${name}`);
      }
      if (Object.hasOwn(flags, name) &&
          (spec.rejectDuplicateFlags === true || spec.rejectDuplicateFlags?.includes(name))) {
        throw new UsageError(`参数非法：重复 flag --${name}`);
      }
      if (kind === "boolean") {
        if (eq !== -1) {
          throw new UsageError(`参数非法：布尔 flag 不接受值 --${name}`);
        }
        flags[name] = true;
      } else {
        let value: string;
        if (eq !== -1) {
          value = tok.slice(eq + 1);
        } else {
          i += 1;
          if (i >= tokens.length || tokens[i]!.startsWith("--")) {
            throw new UsageError(`缺参数：flag --${name} 缺参数值`);
          }
          value = tokens[i]!;
        }
        // 显式空正文仍是写入请求，由 API 校验正文；其它 flag 不接受空值。
        if (value.length === 0 && name !== "content") {
          throw new UsageError(`缺参数：flag --${name} 参数值为空`);
        }
        flags[name] = value;
      }
    } else {
      positionals.push(tok);
    }
  }

  if (positionals.length < (spec.minimumPositionals ?? spec.positionals.length)) {
    throw new UsageError(
      `缺参数：${spec.positionals[positionals.length] ?? spec.positionals[spec.positionals.length - 1]}`,
    );
  }
  if (positionals.length > spec.positionals.length) {
    throw new UsageError(
      `参数非法：多余的位置参数 ${positionals.slice(spec.positionals.length).join(" ")}`,
    );
  }
  for (const [name, allowed] of Object.entries(spec.enums ?? {})) {
    const v = flags[name];
    if (typeof v === "string" && !allowed.includes(v)) {
      throw new UsageError(
        `参数非法：--${name} 须为 ${allowed.join("|")}，实际 ${v}`,
      );
    }
  }
  for (const name of spec.requiredFlags ?? []) {
    if (flags[name] === undefined) {
      throw new UsageError(`缺参数：--${name}`);
    }
  }
  return { positionals, flags };
}

// ---------------------------------------------------------------------------
// COMMANDS：命令直接映射公共 API（精确匹配；未匹配 → USAGE_ERROR）
// ---------------------------------------------------------------------------

const CREATE_FLAGS: Record<string, FlagKind> = {
  parent: "value",
  content: "value",
  "content-file": "value",
  overrides: "value",
  action: "value",
  "context-token": "value",
  "context-token-file": "value",
  "skip-context": "boolean",
  file: "value",
  "evolution-file": "value",
};

const DECOMPOSE_FLAGS: Record<string, FlagKind> = {
  content: "value",
  "content-file": "value",
  overrides: "value",
  action: "value",
  "context-token": "value",
  "context-token-file": "value",
  "skip-context": "boolean",
  file: "value",
  "evolution-file": "value",
};

const ACTION_ENUM = { action: ["add", "modify"] as const };
const DIRECTION_ENUM = { direction: ["in", "out", "both"] as const };

function createOptsFrom(flags: Record<string, string | boolean>): DocumentOptions {
  const opts: DocumentOptions = {};
  if (typeof flags.parent === "string") opts.parent = flags.parent;
  if (typeof flags.content === "string") opts.content = flags.content;
  if (typeof flags.action === "string") {
    opts.action = flags.action as "add" | "modify";
  }
  if (typeof flags["context-token"] === "string") {
    opts.contextToken = flags["context-token"];
  }
  if (flags["skip-context"] === true) opts.skipContext = true;
  if (typeof flags.file === "string") opts.file = flags.file;
  if (typeof flags.overrides === "string") opts.overrides = flags.overrides;
  return opts;
}

/**
 * 正文来源解析（解析层职责，落在任何域调用之前 → 同现/不可读均零落盘）：
 * `--content-file <path>` 从文件读正文，与 `--content` 互斥；读取失败一律
 * USAGE_ERROR，不把 fs 异常漏成 INTERNAL_ERROR。
 */
function readContentFileOrThrow(file: string): string {
  try {
    return fs.readFileSync(file, "utf-8");
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new UsageError(`参数非法：--content-file 不可读（${file}）：${reason}`);
  }
}

/** 校验 --content 与 --content-file 互斥（不读文件，只做形态检查）。 */
function assertContentSourceExclusive(
  flags: Record<string, string | boolean>,
): void {
  if (
    typeof flags.content === "string" &&
    typeof flags["content-file"] === "string"
  ) {
    throw new UsageError("参数非法：--content 与 --content-file 互斥，不可同时给出");
  }
}

/** 每次调用只读取一次正文，结果保存在本次解析的 flags 中供 API 输入装配。 */
function resolveContentSource(
  flags: Record<string, string | boolean>,
): void {
  assertContentSourceExclusive(flags);
  const file = flags["content-file"];
  if (typeof file === "string") {
    flags.content = readContentFileOrThrow(file);
  }
}

function readContextTokenFileOrThrow(file: string): string {
  let text: string;
  try {
    // The decoder accepts a single leading UTF-8 BOM and rejects malformed bytes.
    text = new TextDecoder("utf-8", { fatal: true }).decode(fs.readFileSync(file));
  } catch {
    throw new UsageError("参数非法：--context-token-file 不可读或不是有效的 UTF-8 文本");
  }
  const token = text.replace(/\r?\n$/, "");
  if (token.length === 0 || /[\r\n]/.test(token) || token.startsWith("\uFEFF")) {
    throw new UsageError("参数非法：--context-token-file 须包含一行完整的讨论令牌");
  }
  return token;
}

/** JSON is a UTF-8 input carrier; concrete payload validation remains in core. */
function readJsonFlag<T>(flags: Record<string, string | boolean>, name: string): T | undefined {
  const file = flags[name];
  if (typeof file !== "string") return undefined;
  try {
    const bytes = fs.readFileSync(file);
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    const value: unknown = JSON.parse(text);
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      throw new Error("JSON须为对象");
    }
    return value as T;
  } catch {
    throw new UsageError(`参数非法：--${name} 不是可读的UTF-8 JSON对象（${file}）`);
  }
}

function validateDocumentFlags(flags: Record<string, string | boolean>): void {
  if (flags["context-token-file"] !== undefined && flags["context-token"] !== undefined) {
    throw new UsageError("参数非法：--context-token 与 --context-token-file 互斥");
  }
  if (typeof flags["evolution-file"] === "string") {
    for (const key of ["content", "content-file", "action", "overrides", "skip-context"]) {
      if (flags[key] !== undefined) throw new UsageError(`参数非法：--evolution-file 与 --${key} 互斥`);
    }
  } else resolveContentSource(flags);
}

function controlledDocumentOptions(flags: Record<string, string | boolean>): DocumentOptions & { evolution?: EvolutionInput } {
  const options = createOptsFrom(flags);
  const evolution = readJsonFlag<EvolutionInput>(flags, "evolution-file");
  const tokenFile = flags["context-token-file"];
  if (typeof tokenFile === "string") {
    if (evolution?.kind !== "apply") {
      throw new UsageError("参数非法：--context-token-file 仅用于 --evolution-file 的 apply 输入");
    }
    options.contextToken = readContextTokenFileOrThrow(tokenFile);
  }
  return evolution === undefined ? options : { ...options, evolution };
}

function docCreate(layer: DocLayer): CommandSpec {
  return {
    positionals: ["id"],
    rejectDuplicateFlags: ["context-token-file"],
    flags: CREATE_FLAGS,
    enums: ACTION_ENUM,
    validate: (_args, flags) => {
      validateDocumentFlags(flags);
    },
    // parent 保持原样送入；PRD 不支持父锚点，由公共 API 返回 USAGE_ERROR。
    run: ({ core, args, flags }) => {
      const input = { id: args[0]!, ...controlledDocumentOptions(flags) };
      if (layer === "prd") return core.prd.create(input as PrdInput);
      if (layer === "fsd") return core.fsd.create(input as DocumentInput);
      return core.tdd.create(input as DocumentInput);
    },
  };
}

function docConfirm(layer: DocLayer): CommandSpec {
  return {
    positionals: [],
    flags: layer === "fsd" ? { "review-context": "boolean", "review-file": "value", "content-mode": "value" } : {},
    ...(layer === "fsd" ? {
      rejectDuplicateFlags: ["content-mode"],
      enums: { "content-mode": ["model"] },
    } : {}),
    validate: (_args, flags) => {
      if (flags["review-context"] === true && flags["review-file"] !== undefined) {
        throw new UsageError("参数非法：--review-context 与 --review-file 互斥");
      }
      if (flags["content-mode"] !== undefined && flags["review-context"] !== true) {
        throw new UsageError("参数非法：--content-mode 仅与 --review-context 同用");
      }
    },
    run: ({ core, flags }) => {
      if (layer !== "fsd") return core[layer].confirm();
      if (flags["review-context"] === true) {
        return flags["content-mode"] === "model"
          ? core.fsd.confirm({ reviewContext: true, contentMode: "model" })
          : core.fsd.confirm({ reviewContext: true });
      }
      const review = readJsonFlag<InterfaceReviewSubmission>(flags, "review-file");
      return core.fsd.confirm(review === undefined ? undefined : { review });
    },
  };
}

function docRevert(layer: DocLayer): CommandSpec {
  return {
    positionals: [],
    flags: {},
    run: ({ core }) => core[layer].revert(),
  };
}

/** 两种命令共用图查询，只有 specgraph query 暴露关系与版本选项。 */
function depsLike(withFilters = false): CommandSpec {
  return {
    positionals: ["target"],
    ...(withFilters ? { rejectDuplicateFlags: ["include-pending-origins"] } : {}),
    flags: {
      direction: "value",
      ...(withFilters ? {
        derives: "boolean",
        decomposes: "boolean",
        details: "boolean",
        "depends-on": "boolean",
        "include-pending-origins": "boolean",
        version: "value",
      } as const : {}),
    },
    enums: DIRECTION_ENUM,
    run: ({ core, args, flags }) => {
      const input: GraphQueryInput = {
        target: args[0]!,
        direction: typeof flags.direction === "string" ? flags.direction as Direction : "both",
      };
      if (withFilters) {
        const rels: EdgeRel[] = [];
        if (flags.derives === true) rels.push("derives");
        if (flags.decomposes === true) rels.push("decomposes");
        if (flags.details === true) rels.push("details");
        if (flags["depends-on"] === true) rels.push("depends_on");
        if (rels.length > 0) input.rels = rels;
        if (typeof flags.version === "string") input.version = flags.version;
        if (flags["include-pending-origins"] === true) input.includePendingOrigins = true;
      }
      return core.graph.query(input);
    },
  };
}

const COMMANDS: Record<string, CommandSpec> = {
  // 项目初始化的分支优先级由公共 API 保持。
  init: {
    positionals: [],
    flags: {
      name: "value",
      "refresh-wrapper": "boolean",
      check: "boolean",
      // 已废弃空操作：仅为使既有调用不因未知参数报 USAGE_ERROR，指定与否行为相同。
      "new-model": "boolean",
    },
    run: ({ core, flags }) => core.project.init({
      ...(typeof flags.name === "string" ? { name: flags.name } : {}),
      ...(flags.check === true ? { check: true } : {}),
      ...(flags["refresh-wrapper"] === true ? { refreshWrapper: true } : {}),
    }),
  },
  clone: {
    positionals: ["docs-url"],
    flags: {
      "host-url": "value",
      branch: "value",
      "docs-branch": "value",
      "git-username": "value",
    },
    run: ({ core, args, flags }) => core.project.clone({
      docsUrl: args[0]!,
      ...(typeof flags["host-url"] === "string" ? { hostUrl: flags["host-url"] } : {}),
      ...(typeof flags.branch === "string" ? { branch: flags.branch } : {}),
      ...(typeof flags["docs-branch"] === "string" ? { docsBranch: flags["docs-branch"] } : {}),
    }),
  },
  "repos show": {
    positionals: [],
    flags: {},
    run: ({ core }) => core.project.getRepositories(),
  },
  "repos set": {
    positionals: [],
    flags: {
      "host-url": "value",
      "docs-url": "value",
      "host-branch": "value",
      "docs-branch": "value",
    },
    requiredFlags: ["host-url", "docs-url"],
    run: ({ core, flags }) => core.project.setRepositories({
      hostUrl: flags["host-url"] as string,
      docsUrl: flags["docs-url"] as string,
      ...(typeof flags["host-branch"] === "string" ? { hostBranch: flags["host-branch"] } : {}),
      ...(typeof flags["docs-branch"] === "string" ? { docsBranch: flags["docs-branch"] } : {}),
    }),
  },

  // versioning 域：version_manager / merge_engine / publish 三 split
  "version create": {
    positionals: ["id"],
    flags: { "migration-file": "value" },
    run: ({ core, args, flags }) => {
      const migration = readJsonFlag<MigrationRequest>(flags, "migration-file");
      return core.version.create({ version: args[0]!, ...(migration === undefined ? {} : { migration }) });
    },
  },
  "version commit": {
    positionals: ["id"],
    flags: {},
    run: ({ core, args }) => core.version.commit({ version: args[0]! }),
  },
  "version status": {
    positionals: ["id"],
    minimumPositionals: 0,
    rejectDuplicateFlags: true,
    flags: { capabilities: "boolean", inspect: "boolean", "include-review-context": "boolean" },
    validate: (args, flags) => {
      if (flags.capabilities === true && flags.inspect === true) {
        throw new UsageError("参数非法：--capabilities 与 --inspect 互斥");
      }
      if (flags["include-review-context"] === true && flags.inspect !== true) {
        throw new UsageError("参数非法：--include-review-context 仅与 --inspect 同用");
      }
      if (flags.capabilities === true && args.length !== 0) {
        throw new UsageError("参数非法：--capabilities 不接受版本位置参数");
      }
      if (flags.capabilities !== true && args.length !== 1) {
        throw new UsageError("缺参数：version");
      }
    },
    run: ({ core, args, flags }) => {
      if (flags.capabilities === true) return core.governance.getPolicy();
      if (flags.inspect === true) return core.version.inspect({ version: args[0]!,
        ...(flags["include-review-context"] === true ? { includeReviewContext: true } : {}) });
      return core.version.status({ version: args[0]! });
    },
  },
  "version confirm": {
    positionals: ["id"],
    flags: {},
    run: ({ core, args }) => core.version.confirm({ version: args[0]! }),
  },
  "version merge": {
    positionals: ["id"],
    flags: {},
    run: ({ core, args }) => core.version.merge({ version: args[0]! }),
  },
  "version revert": {
    positionals: ["id"],
    flags: { confirm: "boolean", preview: "boolean", "rollback-file": "value", "expected-fingerprint": "value" },
    run: ({ core, args, flags }) => {
      const rollback = readJsonFlag<RollbackScope>(flags, "rollback-file");
      const input: VersionRevertInput = { version: args[0]!, confirm: flags.confirm === true,
        ...(rollback === undefined ? {} : { rollback }),
        ...(flags.preview === true ? { preview: true } : {}),
        ...(typeof flags["expected-fingerprint"] === "string" ? { expectedFingerprint: flags["expected-fingerprint"] } : {}) };
      return core.version.revert(input);
    },
  },
  // 幂等补齐已合入版本的 `ait/<v>` 锚点标签；无参数（遍历全部已合入版本）。
  "version backfill-tags": {
    positionals: [],
    flags: {},
    run: ({ core }) => core.version.backfillTags(),
  },

  // new_model 域：三层 create/confirm/revert 与 fsd decompose、codegen prepare
  "prd create": docCreate("prd"),
  "prd confirm": docConfirm("prd"),
  "prd revert": docRevert("prd"),
  "fsd create": docCreate("fsd"),
  "fsd confirm": docConfirm("fsd"),
  "fsd revert": docRevert("fsd"),
  "tdd create": docCreate("tdd"),
  "tdd confirm": docConfirm("tdd"),
  "tdd revert": docRevert("tdd"),
  "fsd decompose": {
    positionals: ["parentSplit", "childRootId"],
    rejectDuplicateFlags: ["context-token-file"],
    flags: DECOMPOSE_FLAGS,
    enums: ACTION_ENUM,
    validate: (_args, flags) => {
      validateDocumentFlags(flags);
    },
    run: ({ core, args, flags }) => core.fsd.decompose({
      parentSplit: args[0]!,
      childRootId: args[1]!,
      ...controlledDocumentOptions(flags),
    } as DecomposeInput),
  },
  "codegen prepare": {
    positionals: ["ownerChunkId"],
    rejectDuplicateFlags: ["content-mode"],
    flags: { version: "value", "artifact-action": "value", "content-mode": "value" },
    enums: { "artifact-action": ["delete"], "content-mode": ["inline", "references", "model"] },
    run: async ({ core, args, flags }) => {
      const ownerChunkId = args[0]!;
      const options: Omit<DeliveryPrepareInput, "ownerChunkId" | "tddRootId"> = { output: "file" };
      if (typeof flags.version === "string") options.version = flags.version;
      if (flags["artifact-action"] === "delete") options.artifactAction = "delete";
      const contentMode = flags["content-mode"];
      if (contentMode === "inline" || contentMode === "references" || contentMode === "model") options.contentMode = contentMode;

      const result = await core.delivery.prepare({ ...options, ownerChunkId });
      if (result.ok || result.code !== "USAGE_ERROR" || result.details?.effect !== "none" ||
          result.error !== "ownerChunkId requires a Node specification graph") {
        return result;
      }

      // The original graph needs the TDD selector and an explicit version for delivery.
      let version = options.version;
      if (version === undefined) {
        const history = await core.version.list();
        if (!history.ok) return history;
        const active = history.data.versions.find((entry) => !entry.merged);
        if (active === undefined) {
          return { ok: false, code: "NO_ACTIVE_VERSION", error: "There is no active version",
            details: { effect: "none", retryable: false, issues: [] } };
        }
        version = active.version;
      }
      return core.delivery.prepare({ ...options, version, tddRootId: ownerChunkId });
    },
  },
  "codegen receipt": {
    positionals: [],
    flags: { "generation-token": "value", "artifact-action": "value" },
    enums: { "artifact-action": ["delete"] },
    requiredFlags: ["generation-token"],
    run: ({ core, flags }) => core.generation.registerReceipt({
      generationToken: flags["generation-token"] as string,
      ...(flags["artifact-action"] === "delete" ? { artifactAction: "delete" } : {}),
    }),
  },
  "codegen verify": {
    positionals: [],
    flags: { version: "value" },
    requiredFlags: ["version"],
    run: ({ core, flags }) => core.generation.verifyReceipts({ version: flags.version as string }),
  },

  // specgraph 域：deps/impact/query/sync/export/validate-new-model
  deps: depsLike(),
  impact: {
    positionals: ["target"],
    flags: {},
    run: ({ core, args }) => core.graph.impact({ target: args[0]! }),
  },
  "specgraph query": depsLike(true),
  "specgraph sync": {
    positionals: [],
    flags: {},
    run: ({ core }) => core.graph.sync(),
  },
  "specgraph export": {
    positionals: [],
    rejectDuplicateFlags: ["include-pending-origins"],
    flags: { version: "value", "include-pending-origins": "boolean" },
    run: ({ core, flags }) => {
      const input = { ...(typeof flags.version === "string" ? { version: flags.version } : {}),
        ...(flags["include-pending-origins"] === true ? { includePendingOrigins: true } : {}) };
      return Object.keys(input).length === 0 ? core.graph.export() : core.graph.export(input);
    },
  },
  // 校验类：违规 → {ok:true,data:{passed:false,violations}}，退出码 0
  "specgraph validate-new-model": {
    positionals: [],
    flags: { version: "value" },
    run: ({ core, flags }) => core.graph.validateNewModel(
      typeof flags.version === "string" ? { version: flags.version } : undefined,
    ),
  },

  // search 域
  search: {
    positionals: ["query"],
    flags: { scope: "value", regexp: "boolean" },
    enums: { scope: ["baseline", "all"] as const },
    run: ({ core, args, flags }) => core.search.query({
      query: args[0]!,
      ...(typeof flags.scope === "string" ? { scope: flags.scope as "baseline" | "all" } : {}),
      ...(flags.regexp === true ? { regexp: true } : {}),
    }),
  },
  "baseline-summary": {
    positionals: [],
    flags: { scope: "value", format: "value" },
    enums: { scope: ["prd", "fsd", "tdd", "all"] as const, format: ["yaml", "json"] as const },
    presentation: (flags) => ({
      format: typeof flags.format === "string" ? flags.format as "yaml" | "json" : "yaml",
      projection: "baseline-items",
    }),
    run: ({ core, flags }) => flags.scope === "prd" || flags.scope === "fsd" || flags.scope === "tdd"
      ? core.search.baselineSummary({ scope: flags.scope })
      : core.search.baselineSummary(),
  },

  // 状态输出归 core.state；CLI 只选择读模型及展示格式。
  state: {
    positionals: [],
    flags: { version: "value", save: "boolean", format: "value" },
    enums: { format: ["markdown", "json"] as const },
    run: ({ core, flags }) => {
      const version = typeof flags.version === "string" ? { version: flags.version } : {};
      const fmt = typeof flags.format === "string" ? flags.format as "markdown" | "json" : "markdown";
      if (flags.save === true) return core.state.save({ ...version, format: fmt });
      if (fmt === "json") return core.state.get(version);
      return core.state.render(version);
    },
  },

  reindex: {
    positionals: [],
    flags: {},
    run: ({ core }) => core.index.rebuild(),
  },

  "acceptance set": {
    positionals: ["command"],
    minimumPositionals: 0,
    rejectDuplicateFlags: ["runner-file"],
    flags: { "plan-file": "value", "runner-file": "value" },
    validate: (args, flags) => {
      if (flags["runner-file"] === undefined) {
        if (args.length === 0) throw new UsageError("缺参数：command");
      } else if (args.length > 0 || flags["plan-file"] !== undefined) {
        throw new UsageError("参数非法：--runner-file 与命令位置参数或 --plan-file 互斥");
      }
    },
    run: ({ core, args, flags }) => {
      const runner = readJsonFlag<NonNullable<AcceptanceSetInput["runner"]>>(flags, "runner-file");
      if (runner !== undefined) return core.acceptance.set({ runner });
      const plan = readJsonFlag<AcceptancePlan>(flags, "plan-file");
      return core.acceptance.set({ command: args[0]!, ...(plan === undefined ? {} : { plan }) });
    },
  },
  "acceptance run": {
    positionals: [],
    flags: {},
    run: ({ core }) => core.acceptance.run(),
  },
  "acceptance show": {
    positionals: [],
    flags: {},
    run: ({ core }) => core.acceptance.show(),
  },
  push: {
    positionals: [],
    flags: { "dry-run": "boolean", "git-username": "value" },
    run: ({ core, flags }) => core.publish.push(
      flags["dry-run"] === true ? { dryRun: true } : undefined,
    ),
  },
};

/** 两词命令优先；未匹配命令统一为 USAGE_ERROR。 */
function matchCommand(argv: string[]): string {
  const t0 = argv[0]!;
  if (t0.startsWith("--")) throw new UsageError(`未知命令：${t0}`);
  const t1 = argv[1];
  if (t1 !== undefined && !t1.startsWith("--")) {
    const two = `${t0} ${t1}`;
    if (Object.hasOwn(COMMANDS, two)) return two;
    if (!Object.hasOwn(COMMANDS, t0)) throw new UsageError(`未知命令：${two}`);
    return t0;
  }
  if (Object.hasOwn(COMMANDS, t0)) return t0;
  throw new UsageError(`未知命令：${t0}`);
}

/** 具体 DTO 的字段保持原样，只把类型收敛到 argv 通用信封。 */
function cliResult(result: ApiResult<object>): CliDispatchResult {
  if (!result.ok) return result;
  return { ok: true, data: { ...result.data } };
}

function emit(result: CliDispatchResult): void {
  if (!result.ok) {
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return;
  }
  if (result.presentation?.projection === "baseline-items") {
    const items = result.data.items;
    if (result.presentation.format === "json") {
      process.stdout.write(`${JSON.stringify({ ok: true, data: items })}\n`);
    } else {
      process.stdout.write(stringify(items, { lineWidth: 0 }));
    }
    return;
  }
  process.stdout.write(`${JSON.stringify({ ok: true, data: result.data })}\n`);
}

function commandCoreOptions(
  options: CoreApiOptions | undefined,
  key: string,
  flags: Record<string, string | boolean>,
): CoreApiOptions | undefined {
  if (key !== "clone" && key !== "push") return options;
  const gitUsername = flags["git-username"];
  if (typeof gitUsername !== "string") return options;
  return { ...options, gitUsername };
}

export async function dispatch(
  argv: string[],
  options?: CoreApiOptions,
): Promise<CliDispatchResult> {
  try {
    if (argv.length === 0) {
      throw new UsageError(
        "缺命令：init / clone / repos show|set / version <sub> / prd|fsd|tdd <sub> / fsd decompose / codegen prepare|receipt|verify / deps / impact / state / search / specgraph <sub> / reindex / baseline-summary / acceptance <sub> / push / --version",
      );
    }
    if (argv[0] === "--version") {
      if (argv.length !== 1) throw new UsageError("参数非法：--version 不接受额外参数");
      return cliResult(await createCoreApi(options).project.documentVersion());
    }
    const key = matchCommand(argv);
    const spec = COMMANDS[key]!;
    const { positionals, flags } = parseArgs(argv.slice(key.split(" ").length), spec);
    spec.validate?.(positionals, flags);
    const core = createCoreApi(commandCoreOptions(options, key, flags));
    const result = cliResult(await spec.run({ core, args: positionals, flags }));
    if (result.ok && spec.presentation !== undefined) {
      return { ...result, presentation: spec.presentation(flags) };
    }
    return result;
  } catch (err) {
    if (err instanceof UsageError) return usageError(err.message);
    const message = err instanceof Error ? err.message : String(err);
    const code = (err as { code?: unknown } | null)?.code;
    if (typeof code === "string" && code.length > 0) return { ok: false, error: message, code };
    return { ok: false, error: message, code: "INTERNAL_ERROR" };
  }
}

/** 进度只写 stderr；stdout 为选定的业务展示，退出码只镜像外层 ok。 */
export async function runCli(argv: string[]): Promise<number> {
  let promptActive = false;
  const pendingProgress: string[] = [];

  const writeProgress = (serialized: string): void => {
    try {
      process.stderr.write(`${serialized}\n`);
    } catch {
      // 进度展示失败不能改变 API 的业务结果。
    }
  };

  const flushProgress = (): void => {
    for (const serialized of pendingProgress.splice(0)) writeProgress(serialized);
  };

  const result = await dispatch(argv, {
    onProgress(event) {
      try {
        const serialized = JSON.stringify(event);
        if (promptActive) pendingProgress.push(serialized);
        else writeProgress(serialized);
      } catch {
        // 进度展示失败不能改变 API 的业务结果。
      }
    },
    async onCredential(request) {
      promptActive = true;
      try {
        return await requestGitCredential(request);
      } finally {
        promptActive = false;
        flushProgress();
      }
    },
  });
  flushProgress();
  emit(result);
  return result.ok ? 0 : 1;
}
