// [TDD]-cli_tests — cli 域制品的集成验收，覆盖 [FSD]-ait-core-cli:TEST 第 1~13 条：
// 1. 双入口一致（dispatch() 返回值 vs bin 子进程 stdout JSON deep-equal，单段输出）
// 2. USAGE_ERROR 矩阵（未知命令/缺参数/非法 flag 值/未知 flag/布尔 flag 带值，exit 1，不进业务逻辑）
// 3. 校验类语义（违规 {ok:true,data:{passed:false,violations}} 且 exit 0）
// 4. --version 三场景（数值序最大 / unversioned / unversioned，只读零副作用）
// 5. 错误包装（带 code 透传；无 code 包 INTERNAL_ERROR 保留原始 message）
// 6. 参数形态（--content-file 与 --content 等价/同现互斥/不可读；--overrides 透传；
//    未知参数指明参数名）
// 7. state（markdown 只含 phase 与三态/ID；json 字段与 counts；--save 只写 state.md；
//    无活动版本 NO_VERSION）
// 8. backfill-tags（缺标签补齐、已存在幂等、非 git 仓 git=unavailable）
// 9. search --regexp（正则命中、非法正则 USAGE_ERROR、未给 --regexp 按字面量）
// 10. init 参数（--check 只读且与 --refresh-wrapper 互斥 / wrapper 重写 / --new-model 空操作，
//     三者均不改动既有 .meta）
//
// 约束：每个用例在 os.tmpdir() 下自建最小 project-docs 骨架，用例间零共享。
// bin 入口使用实际构建的 dist/src/bin.js；运行本文件前先 npm run build。
// v0.13：成功信封不含编排建议，讨论通过 context_token 保留写入意图，交付文件可校验，
// dispatch/runCli 返回后调用者继续运行；安装与包根导入由 dogfood/system tests 覆盖。
// v0.11：共享治理诊断、有效版本选择、confirm/merge 定位一致和 init 未就绪透传。

import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { execFileSync, spawn, spawnSync, type ChildProcessByStdio } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { performance } from "node:perf_hooks";
import type { Readable } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parse as parseYaml } from "yaml";
import { confirm, input, password } from "@inquirer/prompts";

import { dispatch } from "../src/cli/dispatcher.js";
import { requestGitCredential } from "../src/cli/authentication.js";
import { executeGit } from "../src/git/runner.js";
import type { GitCredentialRequest } from "../src/git/types.js";
import { createCoreApi } from "../src/index.js";
import type { ApiResult, CliDispatchResult, CoreApi, CoreProgressEvent, CoreResult, Decision, DeliveryPointer, Direction, EdgeRel, GraphChanges, RollbackScope, SpecGraph } from "../src/index.js";
import { CoreResultSchema, VersionIndexSchema, type VersionIndex } from "../src/doc-model/schemas.js";
import { loadModel } from "../src/foundation/yaml.js";

// ---------------------------------------------------------------------------
// 常量与临时目录管理
// ---------------------------------------------------------------------------

const NODE_EXE = process.execPath;

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BIN_PATH = path.resolve(HERE, "../dist/src/bin.js");
const DISPATCHER_JS = path.resolve(HERE, "../dist/src/cli/dispatcher.js");

type SuccessData = Extract<CoreResult, { ok: true }>["data"];

let tmpDirs: string[] = [];

function mkTmp(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ait-cli-"));
	tmpDirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of tmpDirs) {
		try {
			if (path.dirname(path.resolve(dir)) !== path.resolve(os.tmpdir()) || !/^(ait-cli-|ait-codegen-)/.test(path.basename(dir))) throw new Error(`Unsafe CLI fixture cleanup: ${dir}`);
			fs.rmSync(dir, { recursive: true, force: true });
		} catch (err) {
			// 清理失败仅告警不 fail（Windows 文件锁容忍）。
			console.warn(`afterEach 清理失败（忽略）: ${dir}`, err);
		}
	}
	tmpDirs = [];
});

// ---------------------------------------------------------------------------
// 实际 bin 与库调用的子进程装置
// ---------------------------------------------------------------------------

let checkedCompiledInputs = false;
function ensureCompiledInputs(): void {
	if (checkedCompiledInputs) return;
	for (const file of [BIN_PATH, DISPATCHER_JS]) {
		expect(fs.existsSync(file), "缺少构建产物，请先运行 npm run build").toBe(true);
	}
	const sourceRoot = path.resolve(HERE, "../src");
	const checkFresh = (dir: string): void => {
		for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
			const source = path.join(dir, entry.name);
			if (entry.isDirectory()) checkFresh(source);
			else if (entry.name.endsWith(".ts")) {
				const compiled = path.resolve(HERE, "../dist/src", path.relative(sourceRoot, source).replace(/\.ts$/, ".js"));
				expect(fs.existsSync(compiled), "缺少构建产物：" + compiled).toBe(true);
				expect(fs.statSync(compiled).mtimeMs, "源码已更新，请先重新构建：" + source).toBeGreaterThanOrEqual(fs.statSync(source).mtimeMs);
			}
		}
	};
	checkFresh(sourceRoot);
	checkedCompiledInputs = true;
}

interface BinRun {
	status: number;
	stdout: string;
	stderr: string;
}

/** close 发生在 stdout/stderr 排空后，避免截断最后一段 JSON。 */
function runNode(cwd: string, argv: string[]): Promise<BinRun> {
	ensureCompiledInputs();
	return new Promise((resolve, reject) => {
		const child = spawn(NODE_EXE, argv, { cwd, stdio: ["ignore", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		child.stdout.setEncoding("utf8");
		child.stderr.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => { stdout += chunk; });
		child.stderr.on("data", (chunk: string) => { stderr += chunk; });
		child.on("error", reject);
		child.on("close", (code) => resolve({ status: code ?? -1, stdout, stderr }));
	});
}

function runBin(cwd: string, argv: string[]): Promise<BinRun> {
	return runNode(cwd, [BIN_PATH, ...argv]);
}

/** 校验原始信封，不用 schema 输出或删字段掩盖遗漏。 */
function expectEnvelope(result: unknown): asserts result is CoreResult {
	const record = (value: unknown): Record<string, unknown> => {
		expect(typeof value === "object" && value !== null && !Array.isArray(value)).toBe(true);
		const object = value as Record<string, unknown>;
		expect([Object.prototype, null]).toContain(Object.getPrototypeOf(object));
		return object;
	};
	const exactKeys = (value: object, keys: string[]): void => {
		expect(Reflect.ownKeys(value).sort((left, right) => String(left).localeCompare(String(right)))).toEqual(keys.sort());
	};
	const envelope = record(result);
	expect([true, false]).toContain(envelope.ok);
	expect(result).not.toHaveProperty("next_action");
	if (envelope.ok === true) {
		exactKeys(envelope, ["data", "ok"]);
		expect(CoreResultSchema.safeParse(result).success).toBe(true);
		for (const field of ["next_action", "next_call", "required_next_call"]) {
			expect((result as Extract<CoreResult, { ok: true }>).data).not.toHaveProperty(field);
		}
		return;
	}
	expect(typeof envelope.code === "string" && envelope.code.length > 0).toBe(true);
	expect(typeof envelope.error).toBe("string");
	const hasDetails = Object.hasOwn(envelope, "details");
	exactKeys(envelope, hasDetails ? ["code", "details", "error", "ok"] : ["code", "error", "ok"]);
	if (envelope.code === "TRANSPORT_RESULT_UNKNOWN") expect(envelope).not.toHaveProperty("details");
	if (!hasDetails) {
		// 历史无 details 信封继续逐字使用旧的 strict schema。
		expect(CoreResultSchema.safeParse(result).success).toBe(true);
		return;
	}
	const details = record(envelope.details);
	exactKeys(details, ["effect", "issues", "retryable"]);
	expect(["none", "rolled_back", "partial"]).toContain(details.effect);
	expect(typeof details.retryable).toBe("boolean");
	expect(Array.isArray(details.issues)).toBe(true);
	for (const value of details.issues as unknown[]) {
		const issue = record(value);
		const optionalKeys = ["chunk_id", "file"].filter((key) => Object.hasOwn(issue, key));
		exactKeys(issue, ["code", "message", ...optionalKeys]);
		expect(typeof issue.code === "string" && issue.code.length > 0).toBe(true);
		expect(typeof issue.message).toBe("string");
		for (const key of optionalKeys) expect(typeof issue[key]).toBe("string");
	}
}

function successData(result: CoreResult): Extract<CoreResult, { ok: true }>["data"] {
	expect(result.ok).toBe(true);
	if (!result.ok) throw new Error(result.error);
	return result.data;
}

/** stdout 必须恰为单行 JSON（“成功输出信封后无第二段输出”由单段性覆盖）。 */
function parseSingleJson(stdout: string): CoreResult {
	const lines = stdout.split(/\r?\n/).filter((l) => l.trim().length > 0);
	expect(lines.length).toBe(1);
	const result: unknown = JSON.parse(lines[0] as string);
	expectEnvelope(result);
	return result;
}

/** 进程内 dispatch：dispatcher 以 process.cwd() 解析项目根，调用期间临时 chdir。 */
async function dispatchIn(cwd: string, argv: string[]): Promise<CliDispatchResult> {
	const prev = process.cwd();
	process.chdir(cwd);
	try {
		const result = await dispatch(argv);
		expect(process.cwd()).toBe(cwd);
		if (result.ok && result.presentation !== undefined) {
			expect(Object.keys(result).sort()).toEqual(["data", "ok", "presentation"]);
			expect(result.presentation).toEqual({ format: expect.stringMatching(/^(json|yaml)$/), projection: "baseline-items" });
			expectEnvelope({ ok: true, data: result.data });
		} else expectEnvelope(result);
		return result;
	} finally {
		process.chdir(prev);
	}
}

async function apiIn<T extends object>(cwd: string, work: (core: CoreApi) => Promise<ApiResult<T>>): Promise<ApiResult<T>> {
	const previous = process.cwd();
	process.chdir(cwd);
	const core = createCoreApi();
	process.chdir(previous);
	const result = await work(core);
	expectEnvelope(result);
	return result;
}

function apiData<T extends object>(result: ApiResult<T>): T {
	expect(result.ok, result.ok ? undefined : result.code + ": " + result.error).toBe(true);
	if (!result.ok) throw new Error(result.error);
	return result.data;
}

type EdgeView = { src: string; dst: string; rel: string; metadata: Record<string, unknown> };
type DepsView = { found: boolean; target: string; direction: Direction; edges: EdgeView[] };
function depsData(result: CliDispatchResult): DepsView {
	return successData(result) as unknown as DepsView;
}

function parseProgress(stderr: string): CoreProgressEvent[] {
	const events = stderr.split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line) as CoreProgressEvent);
	for (const event of events) {
		expect(Object.keys(event).sort()).toEqual(["operation", "operationId", "stage", "status"]);
		expect(event.operationId).toEqual(expect.any(String));
		expect(["read", "validate", "assemble", "write_bundle", "register_delivery", "acceptance", "git", "persist"]).toContain(event.stage);
		expect(["started", "completed", "failed"]).toContain(event.status);
	}
	return events;
}


/** 两入口只读对拍：连失败路径也核对整树字节与单 JSON 退出语义。 */
async function readOnlyBoth(dir: string, argv: string[], status = 0): Promise<CoreResult> {
	const before = digestTree(dir);
	const viaDispatch = await dispatchIn(dir, argv);
	const viaBin = await runBin(dir, argv);
	expect(digestTree(dir)).toEqual(before);
	expect(viaBin.status, viaBin.stderr || viaBin.stdout).toBe(status);
	expect(parseSingleJson(viaBin.stdout)).toEqual(viaDispatch);
	return viaDispatch;
}

// ---------------------------------------------------------------------------
// 骨架与快照
// ---------------------------------------------------------------------------

/** 最小 project-docs 骨架：docs/{prd,fsd,tdd} + .meta/versions，返回宿主目录。 */
function makeSkeleton(): string {
	const dir = mkTmp();
	for (const d of [
		"project-docs/docs/prd",
		"project-docs/docs/fsd",
		"project-docs/docs/tdd",
		"project-docs/.meta/versions",
	]) {
		fs.mkdirSync(path.join(dir, d), { recursive: true });
	}
	return dir;
}

function writeBaselineGraph(dir: string, graph: unknown): void {
	fs.writeFileSync(
		path.join(dir, "project-docs", ".meta", "specgraph.yaml"),
		JSON.stringify(graph),
	);
}

/** 目录树快照（相对路径 → 文件内容），用于“零副作用 / 不进业务逻辑”断言。 */
function treeSnapshot(dir: string): Map<string, string> {
	const out = new Map<string, string>();
	const walk = (cur: string): void => {
		for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
			const abs = path.join(cur, entry.name);
			if (entry.isDirectory()) {
				walk(abs);
			} else {
				out.set(path.relative(dir, abs), fs.readFileSync(abs, "utf-8"));
			}
		}
	};
	walk(dir);
	return out;
}

/** 目录树字节摘要（相对路径 → 文件字节 sha256），用于"零落盘 / 字节不变"断言。 */
function digestTree(dir: string): Map<string, string> {
	const out = new Map<string, string>();
	const walk = (cur: string): void => {
		for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
			const abs = path.join(cur, entry.name);
			if (entry.isDirectory()) {
				if (entry.name === ".git") continue;
				walk(abs);
			} else {
				const rel = path.relative(dir, abs).split(path.sep).join("/");
				out.set(rel, createHash("sha256").update(fs.readFileSync(abs)).digest("hex"));
			}
		}
	};
	walk(dir);
	return out;
}

/** `.meta/` 下全部文件的字节摘要（init 三参数"不改动既有 .meta"的核对面）。 */
function metaDigest(dir: string): Map<string, string> {
	const picked = new Map<string, string>();
	const all = digestTree(path.join(dir, "project-docs", ".meta"));
	for (const [rel, digest] of all) {
		picked.set(rel, digest);
	}
	return picked;
}

/** 规范化读取（CRLF→LF，换行不敏感）。 */
function readNorm(abs: string): string {
	return fs.readFileSync(abs, "utf-8").replace(/\r\n/g, "\n");
}

/** 去除信封中唯一非确定字段（skip-context 审计时间戳），供两入口/两来源的 deep-equal。 */
function stripAuditTimestamp(result: CoreResult): unknown {
	const clone = JSON.parse(JSON.stringify(result)) as Record<string, unknown>;
	const data = clone.data as Record<string, unknown> | undefined;
	const audit = data?.audit as Record<string, unknown> | undefined;
	if (audit !== undefined) {
		delete audit.at;
	}
	return clone;
}

/** 毫秒级同步休眠（供 EBUSY 重试退避）。 */
function sleepSync(ms: number): void {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** 在指定目录执行 git 并返回 stdout（Windows 下 EBUSY 做有限次退避重试）。 */
function gitAt(cwd: string, args: string[]): string {
	let lastErr: unknown;
	for (let attempt = 0; attempt < 5; attempt += 1) {
		try {
			return execFileSync("git", args, {
				cwd,
				encoding: "utf-8",
				// stdin 必须 ignore：本环境下 stdin=pipe 的 spawn 会被拒（EBUSY）
				stdio: ["ignore", "pipe", "pipe"],
			});
		} catch (err) {
			lastErr = err;
			if ((err as NodeJS.ErrnoException).code !== "EBUSY") throw err;
			sleepSync(100 * (attempt + 1));
		}
	}
	throw lastErr;
}

// ---------------------------------------------------------------------------
// 版本骨架装置（活动版本元数据 + 版本索引 + 基线文档）
// ---------------------------------------------------------------------------

const VERSION = "v0.4";

/**
 * 写版本元数据 `.meta/versions/<v>.yaml`（Python 当前形态；summary 外的字段
 * 按 VersionMetaSchema 给全，缺失即有默认值）。
 */
function writeVersionMeta(
	dir: string,
	version: string,
	overrides: Record<string, unknown> = {},
): void {
	const meta = {
		version,
		created_at: "2026-01-01T00:00:00+00:00",
		merged_at: null,
		owner: "system",
		changes: [],
		dependencies: {},
		snapshot: null,
		phase: "empty",
		title: null,
		prd_locked: false,
		impl_locked: false,
		docs_commit: null,
		code_base: null,
		code_result: null,
		confirmed_plan: null,
		revert_anchor: null,
		historical_anchor_repairs: [],
		...overrides,
	};
	fs.writeFileSync(
		path.join(dir, "project-docs", ".meta", "versions", `${version}.yaml`),
		JSON.stringify(meta),
	);
}

/** 写版本索引 `.meta/chunks-index-<v>.yaml`（chunks 条目形状按 Python 当前形态）。 */
function writeVersionIndex(
	dir: string,
	version: string,
	chunks: Array<Record<string, unknown>>,
): void {
	const index = {
		version: 1,
		scope: "version",
		version_name: version,
		based_on_hash: null,
		status: "developing",
		chunks,
		commits: [],
		stats: {},
	};
	fs.writeFileSync(
		path.join(dir, "project-docs", ".meta", `chunks-index-${version}.yaml`),
		JSON.stringify(index),
	);
}

/** 版本索引 chunk 条目的最小合法形态（VersionChunkEntrySchema）。 */
function idxEntry(
	id: string,
	state: "working" | "staged" | "committed",
	action: "add" | "modify" | "delete" = "add",
): Record<string, unknown> {
	return {
		id,
		file: id.includes(":") ? id.slice(0, id.indexOf(":")) : id,
		heading: `${id} heading`,
		level: 2,
		action,
		state,
		commit_id: null,
		overrides: null,
		amends: null,
		insert_after: null,
		base_hash: null,
		source_req: null,
		discussion_usage: null,
		summary: null,
		metadata: {},
	};
}

/** 写 baseline 文档：key 为相对 docs 的路径，value 为全文。 */
function writeDoc(dir: string, rel: string, text: string): void {
	const abs = path.join(dir, "project-docs", "docs", rel);
	fs.mkdirSync(path.dirname(abs), { recursive: true });
	fs.writeFileSync(abs, `${text}\n`);
}

/** 最小合法 PRD 根文档（根 chunk 无 :split，故不触发 PRD 内容契约）。 */
function prdDoc(id: string): string {
	return [`<!-- @id:${id} -->`, `## ${id} 产品 PRD`, "", "### 功能描述", "demo。", ""].join(
		"\n",
	);
}

/** 读版本索引的落盘形态（落盘为 YAML，经项目 schema 校验读取）。 */
function readVersionIndex(dir: string, version: string): VersionIndex {
	return loadModel(
		path.join(dir, "project-docs", ".meta", `chunks-index-${version}.yaml`),
		VersionIndexSchema,
	);
}

/** 带活动版本与空基线的骨架（prd/fsd/tdd 目录、.meta/versions 已就位）。 */
function makeVersionSkeleton(phase = "empty"): string {
	const dir = makeSkeleton();
	writeVersionMeta(dir, VERSION, { phase });
	return dir;
}

const FSD_BODY = [
	"<!-- @id:[FSD]-demo -->", "## demo FSD", "", "### 功能描述", "演示功能。", "",
	"<!-- @id:[FSD]-demo:feature -->", "### feature", "", "实现演示功能。", "",
].join("\n");

function tddDoc(body = "按规格生成演示制品。"): string {
	return [
		"<!-- @id:[TDD]-demo -->", "## demo TDD", "", "```yaml",
		"target_file: src/demo.ts", "```", "", body, "",
	].join("\n");
}

/** 完整基线链；图与索引均使用 Python 当前持久化形态。 */
function makeBaselineSkeleton(tddBody?: string): string {
	const dir = makeSkeleton();
	writeDoc(dir, "prd/[PRD]-demo.md", prdDoc("[PRD]-demo"));
	writeDoc(dir, "fsd/[FSD]-demo.md", FSD_BODY);
	writeDoc(dir, "tdd/[TDD]-demo.md", tddDoc(tddBody));
	const rows = [
		["[PRD]-demo", "prd", "prd/[PRD]-demo"],
		["[FSD]-demo", "fsd", "fsd/[FSD]-demo"],
		["[FSD]-demo:feature", "fsd", "fsd/[FSD]-demo"],
		["[TDD]-demo", "tdd", "tdd/[TDD]-demo"],
	] as const;
	const specs = rows.map(([id, type, file]) => ({
		uri: "spec:" + type + ":baseline:" + id, title: id, type, version: "baseline",
		chunk_id: id, file, metadata: { source: "baseline" },
	}));
	writeBaselineGraph(dir, {
		version: 1, updated: "2026-01-01T00:00:00+00:00", specs,
		edges: [
			{ src: specs[0]!.uri, dst: specs[1]!.uri, rel: "derives", weight: 1, metadata: { source: "new-model-cli" } },
			{ src: specs[2]!.uri, dst: specs[3]!.uri, rel: "details", weight: 1, metadata: { source: "new-model-cli" } },
		],
	});
	fs.writeFileSync(path.join(dir, "project-docs/.meta/chunks-index.yaml"), JSON.stringify({
		version: 1, scope: "global", updated: "2026-01-01T00:00:00+00:00",
		chunks: rows.map(([id, , file]) => ({ id, file, heading: id, level: 2, summary: null, metadata: {} })),
	}));
	return dir;
}

function makeQuerySkeleton(): string {
	const dir = makeBaselineSkeleton();
	const baseFile = path.join(dir, "project-docs/.meta/specgraph.yaml");
	const graph = JSON.parse(fs.readFileSync(baseFile, "utf8")) as {
		specs: Array<Record<string, unknown>>;
		edges: Array<Record<string, unknown>>;
	};
	const addNode = (id: string, type: string, version: string): string => {
		const uri = `spec:${type}:${version}:${id}`;
		graph.specs.push({ uri, title: id, type, version, chunk_id: id, file: `${type}/${id}`, metadata: { source: version } });
		return uri;
	};
	const root = graph.specs.find((spec) => spec.chunk_id === "[PRD]-demo")!.uri as string;
	const target = graph.specs.find((spec) => spec.chunk_id === "[FSD]-demo:feature")!.uri as string;
	const tdd = graph.specs.find((spec) => spec.chunk_id === "[TDD]-demo")!.uri as string;
	const other = addNode("[FSD]-other:split", "fsd", "baseline");
	const dependency = addNode("[FSD]-dependency:split", "fsd", "baseline");
	const versionTdd = `spec:tdd:${VERSION}:[TDD]-current`;
	graph.edges.push(
		{ src: root, dst: target, rel: "derives", weight: 1, metadata: { source: "test" } },
		{ src: other, dst: target, rel: "decomposes", weight: 1, metadata: { source: "test" } },
		{ src: target, dst: dependency, rel: "depends_on", weight: 1, metadata: { source: "test" } },
		{ src: target, dst: root, rel: "legacy_relation", weight: 1, metadata: { source: "history" } },
		{ src: target, dst: tdd, rel: "details", weight: 1, metadata: { source: "test" } },
	);
	writeVersionMeta(dir, VERSION);
	writeVersionIndex(dir, VERSION, []);
	writeBaselineGraph(dir, graph);
	const versionGraph = {
		version: 1,
		updated: "2026-01-01T00:00:00+00:00",
		specs: [{ uri: versionTdd, title: "current", type: "tdd", version: VERSION, chunk_id: "[TDD]-current", file: "tdd/[TDD]-current", metadata: { source: "version" } }],
		edges: [{ src: target, dst: versionTdd, rel: "details", weight: 1, metadata: { source: "test" } }],
	};
	fs.writeFileSync(path.join(dir, "project-docs/.meta/specgraph-" + VERSION + ".yaml"), JSON.stringify(versionGraph));
	return dir;
}

function makeReceiptSkeleton(): string {
	const dir = makeBaselineSkeleton();
	writeVersionMeta(dir, VERSION, { phase: "tdd-confirm" });
	writeVersionIndex(dir, VERSION, [{ ...idxEntry("[TDD]-demo", "committed", "modify"), file: "tdd/[TDD]-demo" }]);
	writeDoc(dir, path.join("..", "versions", VERSION, "tdd/[TDD]-demo.md"), tddDoc());
	const target = path.join(dir, "src/demo.ts");
	fs.mkdirSync(path.dirname(target), { recursive: true });
	fs.writeFileSync(target, "export const demo = true;\n");
	return dir;
}

// ---------------------------------------------------------------------------
// :TEST 1 — 双入口一致
// ---------------------------------------------------------------------------

describe("双入口一致", () => {
	it("search 空命中：dispatch() 与 bin stdout deep-equal，成功输出单段", async () => {
		const dir = makeSkeleton();
		const argv = ["search", "不存在的关键词-zqx"];
		const viaDispatch = await dispatchIn(dir, argv);
		expect(viaDispatch).toEqual({
			ok: true,
			data: { query: "不存在的关键词-zqx", count: 0, hits: [] },
		});
		const viaBin = await runBin(dir, argv);
		expect(viaBin.status).toBe(0);
		expect(parseSingleJson(viaBin.stdout)).toEqual(viaDispatch);
	});

	it("specgraph export：dispatch() 与 bin stdout deep-equal，成功输出单段", async () => {
		const dir = makeSkeleton();
		// v0.5：specs 为按 uri 排序的数组，节点带 uri/type/version/title/metadata
		const graph = {
			version: 1,
			updated: new Date().toISOString(),
			specs: [
				{
					uri: "spec:prd:baseline:[PRD]-demo",
					title: "demo",
					type: "prd",
					version: "baseline",
					chunk_id: "[PRD]-demo",
					file: "prd/[PRD]-demo",
					metadata: { source: "baseline" },
				},
			],
			edges: [],
		};
		writeBaselineGraph(dir, graph);
		const argv = ["specgraph", "export"];
		const viaDispatch = await dispatchIn(dir, argv);
		expect(viaDispatch.ok).toBe(true);
		expect(successData(viaDispatch)).not.toHaveProperty("next_action");
		const viaBin = await runBin(dir, argv);
		expect(viaBin.status).toBe(0);
		expect(parseSingleJson(viaBin.stdout)).toEqual(viaDispatch);
	});
	for (const argv of [
		["version", "status", VERSION],
		["deps", "[FSD]-demo:feature"], ["impact", "[PRD]-demo"],
		["specgraph", "query", "[FSD]-demo:feature"],
	]) {
		it(argv.join(" ") + "：确定性只读查询双入口一致且无 next_action", async () => {
			const dir = makeBaselineSkeleton();
			writeVersionMeta(dir, VERSION);
			const before = digestTree(dir);
			const viaDispatch = await dispatchIn(dir, argv);
			expect(successData(viaDispatch)).not.toHaveProperty("next_action");
			const viaBin = await runBin(dir, argv);
			expect(viaBin.status, viaBin.stderr || viaBin.stdout).toBe(0);
			expect(parseSingleJson(viaBin.stdout)).toEqual(viaDispatch);
			expect(digestTree(dir)).toEqual(before);
		});
	}

	it("legacy 无验收配置时保留空结果和真实未运行状态", async () => {
		const dir = makeBaselineSkeleton();
		const show = await readOnlyBoth(dir, ["acceptance", "show"]);
		const run = await readOnlyBoth(dir, ["acceptance", "run"]);
		expect(show).toEqual({ ok: true, data: { command: null } });
		expect(run).toEqual({ ok: true, data: { ran: false, passed: true, exitCode: null } });
		expect(await apiIn(dir, (core) => core.acceptance.show())).toEqual(show);
		expect(await apiIn(dir, (core) => core.acceptance.run())).toEqual(run);
	});
});

describe("specgraph query 的方向、关系与版本", () => {
	const target = "[FSD]-demo:feature";
	const relations: Array<[string, EdgeRel]> = [
		["--derives", "derives"], ["--decomposes", "decomposes"],
		["--details", "details"], ["--depends-on", "depends_on"],
	];

	it("四种关系过滤逐一对应 API，方向独立，默认读活动版本", async () => {
		const dir = makeQuerySkeleton();
		const before = digestTree(dir);
		for (const [flag, rel] of relations) {
			for (const direction of ["in", "out", "both"] as const satisfies readonly Direction[]) {
				const argv = ["specgraph", "query", target, "--direction", direction, flag];
				const cli = depsData(await readOnlyBoth(dir, argv));
				const api = apiData(await apiIn(dir, (core) => core.graph.query({ target, direction, rels: [rel] })));
				expect(cli).toEqual(api);
				expect(cli.direction).toBe(direction);
				const incoming = rel === "derives" || rel === "decomposes";
				const expectedCount = (direction === "in" && !incoming) || (direction === "out" && incoming)
					? 0 : rel === "details" ? 2 : 1;
				expect(cli.edges).toHaveLength(expectedCount);
				expect(cli.edges.every((edge) => edge.rel === rel)).toBe(true);
			}
		}
		const combinedArgv = ["specgraph", "query", target, "--details", "--depends-on"];
		const combined = depsData(await readOnlyBoth(dir, combinedArgv));
		const combinedApi = apiData(await apiIn(dir, (core) => core.graph.query({ target, rels: ["details", "depends_on"] })));
		expect(combined).toEqual(combinedApi);
		expect(combined.direction).toBe("both");
		expect(combined.edges).toHaveLength(3);
		for (const direction of ["in", "out", "both"] as const) {
			const cli = depsData(await readOnlyBoth(dir, [...combinedArgv, "--direction", direction]));
			const api = apiData(await apiIn(dir, (core) => core.graph.query({ target, direction, rels: ["details", "depends_on", "details"] })));
			expect(cli).toEqual(api);
			expect(cli.edges).toHaveLength(direction === "in" ? 0 : 3);
		}
		const all = depsData(await readOnlyBoth(dir, ["deps", target]));
		expect(all).toEqual(apiData(await apiIn(dir, (core) => core.graph.query({ target }))));
		expect(depsData(await readOnlyBoth(dir, ["specgraph", "query", target]))).toEqual(all);
		expect(all.edges.some((edge) => edge.rel === "legacy_relation")).toBe(true);
		const selected = depsData(await readOnlyBoth(dir, ["specgraph", "query", target, "--derives", "--decomposes", "--details", "--depends-on"]));
		expect(selected.edges.every((edge) => ["derives", "decomposes", "details", "depends_on"].includes(String(edge.rel)))).toBe(true);
		expect(selected.edges.some((edge) => edge.rel === "legacy_relation")).toBe(false);
		const empty = apiData(await apiIn(dir, (core) => core.graph.query({ target, rels: [] })));
		expect(empty.edges).toEqual([]);
		const missing = depsData(await readOnlyBoth(dir, ["specgraph", "query", "[FSD]-unknown"]));
		expect(missing).toMatchObject({ found: false, target: "[FSD]-unknown", edges: [] });
		expect(digestTree(dir)).toEqual(before);
	}, 45_000);

	it("--version overlay、baseline、未知版本及活动版本冲突保持只读", async () => {
		const dir = makeQuerySkeleton();
		const before = digestTree(dir);
		const baselineArgv = ["specgraph", "query", target, "--direction", "out", "--version", "baseline"];
		const baseline = depsData(await readOnlyBoth(dir, baselineArgv));
		expect(baseline.edges.some((edge) => edge.dst === "[TDD]-current")).toBe(false);
		const versionArgv = ["specgraph", "query", target, "--direction", "out", "--details", "--version", VERSION];
		const cli = depsData(await readOnlyBoth(dir, versionArgv));
		const api = apiData(await apiIn(dir, (core) => core.graph.query({ target, direction: "out", rels: ["details"], version: VERSION })));
		expect(cli).toEqual(api);
		expect(cli.edges.some((edge) => edge.dst === "[TDD]-current")).toBe(true);
		const implicit = depsData(await readOnlyBoth(dir, ["specgraph", "query", target, "--direction", "out", "--details"]));
		expect(implicit).toEqual(cli);
		const missing = await readOnlyBoth(dir, ["specgraph", "query", target, "--version", "v9.9"], 1);
		expect(missing).toMatchObject({ ok: false, code: "VERSION_NOT_FOUND" });
		expect(digestTree(dir)).toEqual(before);
		writeVersionMeta(dir, "v0.5");
		const beforeConflict = digestTree(dir);
		const ambiguous = await readOnlyBoth(dir, ["specgraph", "query", target], 1);
		expect(ambiguous).toMatchObject({ ok: false, code: "ACTIVE_VERSION_CONFLICT" });
		expect(digestTree(dir)).toEqual(beforeConflict);
	}, 20_000);

	for (const argv of [
		["deps", target, "--direction", "from"],
		["deps", target, "--direction", "to"],
		["deps", target, "--details"],
		["deps", target, "--version", VERSION],
		["specgraph", "query", target, "--direction", "from"],
		["specgraph", "query", target, "--direction", "to"],
		["specgraph", "query", target, "--deps"],
		["specgraph", "query", target, "--implements"],
		["specgraph", "query", target, "--version"],
		["specgraph", "query", target, "--details=true"],
	]) {
		it(`${argv.slice(3).join(" ")}：USAGE_ERROR 且零写入`, async () => {
			const dir = makeQuerySkeleton();
			const before = digestTree(dir);
			const result = await readOnlyBoth(dir, argv, 1);
			expect(result).toMatchObject({ ok: false, code: "USAGE_ERROR" });
			expect(digestTree(dir)).toEqual(before);
		});
	}
});

describe("baseline-summary 摘要展示", () => {
	it("默认/all/yaml 输出 YAML items；json 投影与 API summary 一致，stats 保持独立", async () => {
		const dir = makeBaselineSkeleton();
		const indexFile = path.join(dir, "project-docs/.meta/chunks-index.yaml");
		const index = JSON.parse(fs.readFileSync(indexFile, "utf8")) as { chunks: Array<Record<string, unknown>> };
		index.chunks.splice(1, 0, { id: "[PRD]-demo:behavior", file: "prd/[PRD]-demo", heading: "行为", level: 3, summary: "业务总结", metadata: {} });
		fs.writeFileSync(indexFile, JSON.stringify(index));
		writeVersionMeta(dir, VERSION);
		writeVersionIndex(dir, VERSION, [{ ...idxEntry("[PRD]-version_only", "working"), file: "prd/[PRD]-version_only", summary: "不属于基线" }]);
		const before = digestTree(dir);
		const apiAll = apiData(await apiIn(dir, (core) => core.search.baselineSummary()));
		expect(apiAll.scope).toBe("all");
		expect(apiAll.items.some((item) => item.id === "[PRD]-demo:behavior")).toBe(true);
		expect(apiAll.items.find((item) => item.id === "[PRD]-demo")?.summary).toBeNull();
		expect(apiAll.items.map((item) => item.id)).not.toContain("[PRD]-version_only");
		for (const argv of [["baseline-summary"], ["baseline-summary", "--scope", "all"], ["baseline-summary", "--format", "yaml"]]) {
			const dispatched = await dispatchIn(dir, argv);
			expect(dispatched.ok).toBe(true);
			if (!dispatched.ok) throw new Error(dispatched.error);
			expect(dispatched.data).toEqual(apiAll);
			expect(dispatched.presentation?.format).toBe("yaml");
			const viaBin = await runBin(dir, argv);
			expect(viaBin.status, viaBin.stderr).toBe(0);
			expect(parseYaml(viaBin.stdout)).toEqual(apiAll.items);
		}
		const prd = apiData(await apiIn(dir, (core) => core.search.baselineSummary({ scope: "prd" })));
		const prdArgv = ["baseline-summary", "--scope", "prd", "--format", "json"];
		const dispatchResult = await dispatchIn(dir, prdArgv);
		expect(dispatchResult.ok && dispatchResult.presentation).toEqual({ format: "json", projection: "baseline-items" });
		const viaBin = await runBin(dir, prdArgv);
		expect(viaBin.status, viaBin.stderr).toBe(0);
		expect(JSON.parse(viaBin.stdout)).toEqual({ ok: true, data: prd.items });
		expect(prd.items.every((item) => item.id.startsWith("[PRD]-"))).toBe(true);
		expect(prd.items).toEqual(apiAll.items.filter((item) => item.id.startsWith("[PRD]-")));
		const stats = apiData(await apiIn(dir, (core) => core.search.baselineStats()));
		expect(stats).toEqual({ docs: { prd: 1, fsd: 1, tdd: 1 }, chunks: 4, edges: { derives: 1, decomposes: 0, details: 1, depends_on: 0 }, versions: [VERSION] });
		expect(dispatchResult).not.toMatchObject({ data: stats });
		const bad = await readOnlyBoth(dir, ["baseline-summary", "--format", "csv"], 1);
		expect(bad).toMatchObject({ ok: false, code: "USAGE_ERROR" });
		expect(digestTree(dir)).toEqual(before);
	}, 20_000);

	it("空摘要正常输出空列表，损坏索引仍输出单 JSON 错误且 exit 1", async () => {
		const dir = makeSkeleton();
		for (const argv of [["baseline-summary"], ["baseline-summary", "--scope", "prd", "--format", "json"]]) {
			const before = digestTree(dir);
			const child = await runBin(dir, argv);
			expect(child.status, child.stderr).toBe(0);
			expect(parseYaml(child.stdout)).toEqual(argv.includes("json") ? { ok: true, data: [] } : []);
			expect(digestTree(dir)).toEqual(before);
		}
		fs.writeFileSync(path.join(dir, "project-docs/.meta/chunks-index.yaml"), "chunks: [\n");
		for (const argv of [["baseline-summary"], ["baseline-summary", "--format", "json"]]) {
			const result = await readOnlyBoth(dir, argv, 1);
			expect(result).toMatchObject({ ok: false, code: "INDEX_UNREADABLE" });
			expect(result).not.toHaveProperty("presentation");
		}
	}, 10_000);
});


// ---------------------------------------------------------------------------
// v0.13 — 无编排建议，业务数据与门禁继续覆盖两入口
// ---------------------------------------------------------------------------

describe("讨论事实与写入意图", () => {
	const cases: Array<{ name: string; phase: string; argv: string[] }> = [
		{ name: "PRD", phase: "empty", argv: ["prd", "create", "[PRD]-renamed", "--action", "modify", "--file", "prd/renamed", "--overrides", "[PRD]-demo"] },
		{ name: "FSD", phase: "prd-confirm", argv: ["fsd", "create", "[FSD]-renamed", "--parent", "[PRD]-demo", "--action", "modify", "--file", "fsd/renamed", "--overrides", "[FSD]-demo"] },
		{ name: "TDD", phase: "fsd-confirm", argv: ["tdd", "create", "[TDD]-renamed", "--parent", "[FSD]-demo:feature", "--action", "modify", "--file", "tdd/renamed", "--overrides", "[TDD]-demo"] },
		{ name: "FSD decompose", phase: "prd-confirm", argv: ["fsd", "decompose", "[FSD]-demo:feature", "[FSD]-child", "--action", "add", "--file", "fsd/child"] },
	];

	for (const { name, phase, argv } of cases) {
		it(name + "：返回讨论背景与 token，绑定 parent/action/file/overrides 且零写入", async () => {
			const dir = makeBaselineSkeleton();
			writeVersionMeta(dir, VERSION, { phase });
			const before = digestTree(dir);
			const viaDispatch = await dispatchIn(dir, argv);
			const viaBin = await runBin(dir, argv);
			expect(viaBin.status).toBe(0);
			for (const result of [viaDispatch, parseSingleJson(viaBin.stdout)]) {
				const data = successData(result);
				expect(data.mode).toBe("discussion-context");
				expect(data.version).toBe(VERSION);
				expect(data.context_token).toEqual(expect.any(String));
				expect(data.id).toBe(name === "FSD decompose" ? "[FSD]-child" : argv[2]);
				expect(data.parent).toBe(name === "FSD decompose" ? argv[2] : argv.includes("--parent") ? argv[argv.indexOf("--parent") + 1] : null);
				expect(typeof data.background).toBe("string");
				expect(String(data.background).length).toBeGreaterThan(0);
				expect(data).not.toHaveProperty("next_action");
			}
			expect(parseSingleJson(viaBin.stdout)).toEqual(viaDispatch);
			const changedIntent = [...argv];
			changedIntent[changedIntent.indexOf("--file") + 1] += "_other";
			const changed = successData(await dispatchIn(dir, changedIntent));
			expect(changed.context_token).not.toBe(successData(viaDispatch).context_token);
			expect(digestTree(dir)).toEqual(before);
		});
	}
});

describe("写入、confirm/revert 的成功信封", () => {
	for (const entry of ["dispatch", "bin"] as const) {
		it(entry + "：版本与三层规格返回业务事实且落盘状态一致", async () => {
			const dir = makeSkeleton();
			const run = async (argv: string[]): Promise<CoreResult> => {
				if (entry === "dispatch") return dispatchIn(dir, argv);
				const result = await runBin(dir, argv);
				expect(result.status, result.stderr).toBe(0);
				return parseSingleJson(result.stdout);
			};
			const created = successData(await run(["version", "create", VERSION]));
			expect(created.version).toBe(VERSION);
			expect(created).not.toHaveProperty("next_action");
			const layers = [
				{ layer: "prd", id: "[PRD]-demo", body: prdDoc("[PRD]-demo"), parent: [], chunks: ["[PRD]-demo"] },
				{ layer: "fsd", id: "[FSD]-demo", body: FSD_BODY, parent: ["--parent", "[PRD]-demo"], chunks: ["[FSD]-demo", "[FSD]-demo:feature"] },
				{ layer: "tdd", id: "[TDD]-demo", body: tddDoc(), parent: ["--parent", "[FSD]-demo:feature"], chunks: ["[TDD]-demo"] },
			];
			for (const { layer, id, body, parent, chunks } of layers) {
				const written = successData(await run([layer, "create", id, ...parent, "--content", body, "--skip-context"]));
				expect(written).toMatchObject({ mode: "written", id, phase: layer + "-creating" });
				expect(readNorm(path.join(dir, "project-docs", "versions", VERSION, layer, id + ".md"))).toContain(body.trim());
				const confirmed = successData(await run([layer, "confirm"]));
				expect(confirmed).toEqual({
					version: VERSION, confirmed: chunks, phase: layer + "-confirm",
				});
				const reverted = successData(await run([layer, "revert"]));
				expect(reverted).toEqual({ version: VERSION, reverted: chunks, phase: layer + "-creating" });
				expect(readVersionIndex(dir, VERSION).chunks.filter((chunk) => chunks.includes(chunk.id)).every((chunk) => chunk.state === "working")).toBe(true);
				expect(successData(await run([layer, "confirm"]))).toEqual({ version: VERSION, confirmed: chunks, phase: layer + "-confirm" });
			}
			const confirmedVersion = successData(await run(["version", "confirm", VERSION]));
			expect(confirmedVersion).toMatchObject({ version: VERSION, passed: true });
			expect(confirmedVersion).not.toHaveProperty("next_action");
			const revertedVersion = successData(await run(["version", "revert", VERSION, "--confirm"]));
			expect(revertedVersion).toMatchObject({ version: VERSION });
			expect(fs.existsSync(path.join(dir, "project-docs", "versions", VERSION))).toBe(false);
		}, 20_000);
	}
});


describe("codegen 文件交付", () => {
	it("baseline：无活动版本时既有旧图制品不能生成", async () => {
		const dir = makeBaselineSkeleton();
		const result = await readOnlyBoth(dir, ["codegen", "prepare", "[TDD]-demo"], 1);
		expect(result).toMatchObject({ ok: false, code: "NO_ACTIVE_VERSION", details: { effect: "none" } });
	});

	for (const mode of ["活动版本默认", "显式版本"] as const) {
		it(mode + "：两入口只返回小指针，各自交付的全文、字节数与 SHA256 可核验", async () => {
			const marker = "CODEGEN_完整规格正文_不得出现在stdout。".repeat(400);
			const dir = makeBaselineSkeleton(marker);
			writeVersionMeta(dir, VERSION, { phase: "tdd-confirm" });
			writeVersionIndex(dir, VERSION, []);
			const target = path.join(dir, "src/demo.ts");
			fs.mkdirSync(path.dirname(target), { recursive: true });
			fs.writeFileSync(target, 'export const existingArtifact = "target-source-sentinel";\n');
			const argv = ["codegen", "prepare", "[TDD]-demo", ...(mode === "显式版本" ? ["--version", VERSION] : [])];
			const viaDispatch = await dispatchIn(dir, argv);
			const viaBin = await runBin(dir, argv);
			expect(viaBin.status, viaBin.stderr || viaBin.stdout).toBe(0);
			const results = [viaDispatch, parseSingleJson(viaBin.stdout)];
			for (const result of results) {
				const data = successData(result);
				expect(Object.keys(data).sort()).toEqual([
					"bundle_path", "bytes", "generation_token", "sha256",
					"source_file", "target_file", "tdd_root", "version",
				]);
				expect(data).toMatchObject({
					version: VERSION,
					target_file: "src/demo.ts", tdd_root: "[TDD]-demo",
					source_file: path.join(dir, "project-docs/docs/tdd/[TDD]-demo.md"),
					generation_token: expect.any(String),
				});
				expect(String(data.generation_token).length).toBeGreaterThan(0);
				expect(typeof data.bundle_path).toBe("string");
				const bundlePath = data.bundle_path as string;
				expect(path.isAbsolute(bundlePath)).toBe(true);
				const deliveryDir = path.dirname(bundlePath);
				// 仅接管本次交付在系统 temp 创建的目录，供 afterEach 安全清理。
				expect(path.dirname(deliveryDir)).toBe(fs.realpathSync(os.tmpdir()));
				expect(path.basename(deliveryDir)).toMatch(/^ait-codegen-/);
				expect(path.relative(dir, bundlePath).startsWith(".." + path.sep)).toBe(true);
				tmpDirs.push(deliveryDir);
				const bytes = fs.readFileSync(bundlePath);
				expect(bytes.length).toBe(data.bytes);
				expect(createHash("sha256").update(bytes).digest("hex")).toBe(data.sha256);
				const text = bytes.toString("utf8");
				for (const content of [marker, "target-source-sentinel", "[TDD]-demo", "[FSD]-demo:feature", "[PRD]-demo"]) {
					expect(text).toContain(content);
				}
				expect(data).not.toHaveProperty("next_action");
				expect(data).not.toHaveProperty("content");
				expect(text).not.toContain("registerGenerationReceipt(root");
				const envelope = JSON.stringify(result);
				expect(Buffer.byteLength(envelope)).toBeLessThan(bytes.length);
				expect(envelope).not.toContain("CODEGEN_完整规格正文_");
				expect(envelope).not.toContain("target-source-sentinel");
			}
			expect(successData(results[0]!).generation_token).not.toBe(successData(results[1]!).generation_token);
			expect(readNorm(target)).toBe('export const existingArtifact = "target-source-sentinel";\n');
		});
	}

	it("Node API 缺省内存交付不创建 bundle 文件，字节 hash 与元数据一致", async () => {
		const dir = makeBaselineSkeleton("MEMORY_DELIVERY_COMPLETE_SPEC");
		writeVersionMeta(dir, VERSION, { phase: "tdd-confirm" });
		writeVersionIndex(dir, VERSION, []);
		const temporaryRoot = mkTmp();
		const variables = ["TMP", "TEMP", "TMPDIR"];
		const previous = variables.map((key) => process.env[key]);
		try {
			for (const key of variables) process.env[key] = temporaryRoot;
			const result = apiData(await apiIn(dir, (core) => core.delivery.prepare({ tddRootId: "[TDD]-demo" })));
			expect(result).toMatchObject({ target_file: "src/demo.ts", tdd_root: "[TDD]-demo", target_state: "absent" });
			expect(result.content).toContain("MEMORY_DELIVERY_COMPLETE_SPEC");
			expect(result).not.toHaveProperty("bundle_path");
			expect(result).not.toHaveProperty("next_action");
			expect(Buffer.byteLength(result.content, "utf8")).toBe(result.bytes);
			expect(createHash("sha256").update(result.content, "utf8").digest("hex")).toBe(result.sha256);
			expect(fs.readdirSync(temporaryRoot)).toEqual([]);
			const file = apiData(await apiIn(dir, (core) => core.delivery.prepare({ tddRootId: "[TDD]-demo", output: "file" })));
			expect(fs.readFileSync(file.bundle_path, "utf8")).toBe(result.content);
			for (const key of ["sha256", "bytes", "target_file", "tdd_root", "source_file", "version"] as const) expect(file[key]).toBe(result[key]);
		} finally {
			variables.forEach((key, index) => {
				const value = previous[index];
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			});
		}
	});
});

describe("codegen receipt 与 verify CLI", () => {
	it("真实 CLI prepare → receipt → verify 闭环，API 结果一致且制品 hash 由 core 读取", async () => {
		const dir = makeReceiptSkeleton();
		const before = digestTree(dir);
		const missing = successData(await readOnlyBoth(dir, ["codegen", "verify", "--version", VERSION]));
		expect(missing.enforcement).toBe("report");
		expect(missing.passed).toBe(true);
		expect(missing.findings).toEqual([expect.objectContaining({ code: "GENERATION_RECEIPT_MISSING", tdd_root: "[TDD]-demo", target_file: "src/demo.ts" })]);
		const prepareBin = await runBin(dir, ["codegen", "prepare", "[TDD]-demo", "--version", VERSION]);
		expect(prepareBin.status, prepareBin.stderr || prepareBin.stdout).toBe(0);
		const prepared = successData(parseSingleJson(prepareBin.stdout));
		tmpDirs.push(path.dirname(String(prepared.bundle_path)));
		const token = prepared.generation_token;
		expect(typeof token).toBe("string");
		const receiptArgv = ["codegen", "receipt", "--generation-token", String(token)];
		const viaBin = await runBin(dir, receiptArgv);
		expect(viaBin.status, viaBin.stderr || viaBin.stdout).toBe(0);
		const cliReceipt = parseSingleJson(viaBin.stdout);
		expect(cliReceipt.ok).toBe(true);
		if (!cliReceipt.ok) throw new Error(cliReceipt.error);
		const apiReceipt = apiData(await apiIn(dir, (core) => core.generation.registerReceipt({ generationToken: String(token) })));
		expect(cliReceipt.data).toEqual(apiReceipt);
		expect(apiReceipt).toMatchObject({ version: VERSION, tdd_root: "[TDD]-demo", target_file: "src/demo.ts", bundle_sha256: prepared.sha256 });
		expect(apiReceipt.artifact_sha256).toBe(createHash("sha256").update(fs.readFileSync(path.join(dir, "src/demo.ts"))).digest("hex"));
		const verifyArgv = ["codegen", "verify", "--version", VERSION];
		const dispatched = await dispatchIn(dir, verifyArgv);
		const apiVerification = apiData(await apiIn(dir, (core) => core.generation.verifyReceipts({ version: VERSION })));
		expect(dispatched.ok && dispatched.data).toEqual(apiVerification);
		expect(apiVerification).toMatchObject({ enforcement: "report", passed: true, findings: [] });
		const verifyBin = await runBin(dir, verifyArgv);
		expect(verifyBin.status, verifyBin.stderr || verifyBin.stdout).toBe(0);
		expect(parseSingleJson(verifyBin.stdout)).toEqual(dispatched);
		expect(digestTree(dir)).not.toEqual(before); // prepare 和 receipt 持久化生成记录。
	}, 20_000);

	it("receipt 缺少 token/多余位置参数与 verify 缺少版本均为 USAGE_ERROR", async () => {
		const dir = makeReceiptSkeleton();
		for (const argv of [
			["codegen", "receipt"], ["codegen", "receipt", "extra", "--generation-token", "invalid"],
			["codegen", "verify"], ["codegen", "verify", "--version"],
		]) {
			const before = digestTree(dir);
			const result = await readOnlyBoth(dir, argv, 1);
			expect(result).toMatchObject({ ok: false, code: "USAGE_ERROR" });
			expect(digestTree(dir)).toEqual(before);
		}
	});

	it("伪造/过期令牌拒绝，CLI 与 API envelope 同形且零写入", async () => {
		const dir = makeReceiptSkeleton();
		const argv = ["codegen", "receipt", "--generation-token", "invalid"];
		const before = digestTree(dir);
		const cli = await readOnlyBoth(dir, argv, 1);
		expect(cli).toMatchObject({ ok: false, code: "GENERATION_TOKEN_INVALID" });
		const api = await apiIn(dir, (core) => core.generation.registerReceipt({ generationToken: "invalid" }));
		expect(api).toEqual(cli);
		expect(digestTree(dir)).toEqual(before);
		const first = apiData(await apiIn(dir, (core) => core.delivery.prepare({ tddRootId: "[TDD]-demo" })));
		apiData(await apiIn(dir, (core) => core.delivery.prepare({ tddRootId: "[TDD]-demo" })));
		const stale = await readOnlyBoth(dir, ["codegen", "receipt", "--generation-token", first.generation_token], 1);
		expect(stale).toMatchObject({ ok: false, code: "GENERATION_TOKEN_STALE" });
	});

	it("制品变化在 report/block 均可诊断，block passed=false 仍 exit 0", async () => {
		const dir = makeReceiptSkeleton();
		const prepared = apiData(await apiIn(dir, (core) => core.delivery.prepare({ tddRootId: "[TDD]-demo" })));
		const receipt = await runBin(dir, ["codegen", "receipt", "--generation-token", prepared.generation_token]);
		expect(receipt.status, receipt.stderr || receipt.stdout).toBe(0);
		expectEnvelope(parseSingleJson(receipt.stdout));
		fs.writeFileSync(path.join(dir, "src/demo.ts"), "export const demo = false;\n");
		for (const enforcement of ["report", "block"] as const) {
			fs.writeFileSync(path.join(dir, "project-docs/.meta/config.yaml"), JSON.stringify({ generation_receipts: { enforcement } }));
			const verified = successData(await readOnlyBoth(dir, ["codegen", "verify", "--version", VERSION]));
			expect(verified).toEqual({ enforcement, passed: enforcement === "report", findings: [expect.objectContaining({ code: "GENERATION_ARTIFACT_CHANGED", tdd_root: "[TDD]-demo", target_file: "src/demo.ts" })] });
		}
		const rejected = await readOnlyBoth(dir, ["codegen", "receipt", "--generation-token", prepared.generation_token], 1);
		expect(rejected).toMatchObject({ ok: false, code: "GENERATION_ARTIFACT_CHANGED" });
	}, 20_000);
});

describe("库调用存活与零导入副作用", () => {
	const moduleUrl = JSON.stringify(pathToFileURL(DISPATCHER_JS).href);

	it("非项目目录 import dispatcher 不输出或写盘", async () => {
		const dir = mkTmp();
		const before = digestTree(dir);
		const child = await runNode(dir, ["--input-type=module", "--eval", "await import(" + moduleUrl + ");"]);
		expect(child).toEqual({ status: 0, stdout: "", stderr: "" });
		expect(digestTree(dir)).toEqual(before);
	});

	it("dispatch 成功与失败都返回，第二条调用及后续语句继续执行且不写 stdout", async () => {
		const dir = mkTmp();
		const script = [
			"const { dispatch } = await import(" + moduleUrl + ");",
			"const before = process.cwd();",
			'const first = await dispatch(["--version"]);',
			'const second = await dispatch(["no-such-command"]);',
			"process.stdout.write(JSON.stringify({ first, second, continued: true, sameCwd: before === process.cwd() }) + '\\n');",
		].join("\n");
		const child = await runNode(dir, ["--input-type=module", "--eval", script]);
		expect(child.status, child.stderr).toBe(0);
		expect(child.stderr).toBe("");
		expect(child.stdout.trim().split(/\r?\n/)).toHaveLength(1);
		const result = JSON.parse(child.stdout) as { first: CoreResult; second: CoreResult; continued: boolean; sameCwd: boolean };
		expect(result.first).toEqual({ ok: true, data: { version: "unversioned" } });
		expectEnvelope(result.second);
		expect(result.second).toMatchObject({ ok: false, code: "USAGE_ERROR" });
		expect(result.continued).toBe(true);
		expect(result.sameCwd).toBe(true);
		expect(fs.readdirSync(dir)).toEqual([]);
	});

	for (const [argv, expectedCode] of [[["--version"], 0], [["no-such-command"], 1]] as const) {
		it("runCli 返回 " + expectedCode + "，只输出一个信封且不终止调用者", async () => {
			const dir = mkTmp();
			const script = [
				"const { runCli } = await import(" + moduleUrl + ");",
				"const code = await runCli(" + JSON.stringify(argv) + ");",
				"process.stdout.write(JSON.stringify({ code, continued: true }) + '\\n');",
			].join("\n");
			const child = await runNode(dir, ["--input-type=module", "--eval", script]);
			expect(child.status, child.stderr).toBe(0);
			const events = parseProgress(child.stderr);
			if (expectedCode === 0) expect(events).toEqual(expect.arrayContaining([expect.objectContaining({ operation: "project.documentVersion", stage: "validate", status: "completed" })]));
			else expect(events).toEqual([]);
			const lines = child.stdout.trim().split(/\r?\n/);
			expect(lines).toHaveLength(2);
			const envelope = parseSingleJson(lines[0]!);
			expect(envelope.ok).toBe(expectedCode === 0);
			expect(JSON.parse(lines[1]!)).toEqual({ code: expectedCode, continued: true });
			expect(fs.readdirSync(dir)).toEqual([]);
		});
	}

	it("dispatch 透传真实验收进度且回调异常不改变结果，CLI stdout 不混入子进程输出", async () => {
		const dir = makeSkeleton();
		const script = path.join(dir, "acceptance script.cjs");
		fs.writeFileSync(script, "process.stdout.write('child-output'); process.stderr.write('child-error'); setTimeout(() => process.exit(2), 200);\n");
		successData(await dispatchIn(dir, ["acceptance", "set", `"${NODE_EXE}" "${script}"`]));
		const previous = process.cwd();
		const events: CoreProgressEvent[] = [];
		let ticks = 0;
		const ticker = setInterval(() => { ticks += 1; }, 10);
		let result: CliDispatchResult;
		try {
			process.chdir(dir);
			result = await dispatch(["acceptance", "run"], {
				onProgress(event) { events.push(event); throw new Error("display failure"); },
			});
		} finally {
			process.chdir(previous);
			clearInterval(ticker);
		}
		expectEnvelope(result);
		expect(result).toEqual({ ok: true, data: { ran: true, passed: false, exitCode: 2 } });
		expect(ticks).toBeGreaterThan(0);
		const acceptanceEvents = events.filter((event) => event.stage === "acceptance");
		expect(acceptanceEvents).toHaveLength(2);
		expect(acceptanceEvents[0]?.status).toBe("started");
		expect(["completed", "failed"]).toContain(acceptanceEvents[1]?.status);
		expect(new Set(events.map((event) => event.operationId)).size).toBe(1);
		expect(events.every((event) => event.operation === "acceptance.run")).toBe(true);
		const bin = await runBin(dir, ["acceptance", "run"]);
		expect(bin.status, bin.stderr || bin.stdout).toBe(0);
		expect(parseSingleJson(bin.stdout)).toEqual(result);
		const binAcceptance = parseProgress(bin.stderr).filter((event) => event.stage === "acceptance");
		expect(binAcceptance.map((event) => event.status)).toEqual(acceptanceEvents.map((event) => event.status));
		expect(bin.stdout + bin.stderr).not.toContain("child-output");
		expect(bin.stdout + bin.stderr).not.toContain("child-error");
	}, 10_000);
});

// ---------------------------------------------------------------------------
// :TEST 2 — USAGE_ERROR 矩阵
// ---------------------------------------------------------------------------

describe("USAGE_ERROR", () => {
	const matrix: Array<[string, string[]]> = [
		["未知命令", ["frobnicate"]],
		["内部函数名不是 CLI 命令", ["registerGenerationReceipt", "token"]],
		["缺参数", ["search"]],
		["非法 flag 值（enum 外）", ["search", "x", "--scope", "bogus"]],
		["未知 flag", ["search", "x", "--bogus"]],
		["布尔 flag 带值", ["version", "revert", "v1", "--confirm=yes"]],
		["退役 --mutation-id", ["version", "confirm", VERSION, "--mutation-id", "retired"]],
		["退役 --recovery-id", ["version", "status", VERSION, "--recovery-id", "retired"]],
		["退役 --recovery", ["version", "revert", VERSION, "--confirm", "--recovery", "resume"]],
		["退役 --checkpoint", ["prd", "revert", "--checkpoint", "retired"]],
	];

	for (const [name, argv] of matrix) {
		it(`${name}：code=USAGE_ERROR、exit 1、不进业务逻辑（骨架零副作用）`, async () => {
			const dir = makeSkeleton();
			const before = treeSnapshot(dir);

			const viaDispatch = await dispatchIn(dir, argv);
			expect(viaDispatch.ok).toBe(false);
			if (viaDispatch.ok === false) {
				expect(viaDispatch.code).toBe("USAGE_ERROR");
				expect(viaDispatch.error.length).toBeGreaterThan(0);
				if (name.startsWith("退役 ")) expect(viaDispatch.error).toContain(name.slice("退役 ".length));
			}

			const viaBin = await runBin(dir, argv);
			expect(viaBin.status).toBe(1);
			expect(parseSingleJson(viaBin.stdout)).toEqual(viaDispatch);

			// 解析/匹配阶段即拒，骨架字节级不动（未进任何业务逻辑）。
			expect(treeSnapshot(dir)).toEqual(before);
		});
	}
});

// ---------------------------------------------------------------------------
// :TEST 3 — 校验类语义
// ---------------------------------------------------------------------------

describe("校验类语义", () => {
	it("违规时 {ok:true,data:{passed:false,violations}} 且 exit 0", async () => {
		const dir = makeSkeleton();
		// 孤立 TDD 节点：无 details 父、无 target_file、不可达 PRD → 必然违规。
		writeBaselineGraph(dir, {
			version: 1,
			updated: new Date().toISOString(),
			specs: [
				{
					uri: "spec:tdd:baseline:[TDD]-lone",
					title: "lone",
					type: "tdd",
					version: "baseline",
					chunk_id: "[TDD]-lone",
					file: "tdd/[TDD]-lone",
					metadata: { source: "baseline" },
				},
			],
			edges: [],
		});
		const argv = ["specgraph", "validate-new-model"];
		const viaDispatch = await dispatchIn(dir, argv);
		expect(viaDispatch.ok).toBe(true);
		expect(successData(viaDispatch)).not.toHaveProperty("next_action");
		if (viaDispatch.ok === true) {
			const data = viaDispatch.data as SuccessData & {
				passed: unknown;
				violations: Array<{ code: unknown; message: unknown }>;
			};
			expect(data.passed).toBe(false);
			expect(data).toMatchObject({
				version: "baseline", policy_violations: [], warnings: [],
				target_file_missing: [], derives_residue: [],
			});
			expect(Array.isArray(data.violations)).toBe(true);
			expect(data.violations.length).toBeGreaterThan(0);
			for (const v of data.violations) {
				expect(typeof v.code).toBe("string");
				expect(typeof v.message).toBe("string");
			}
		}
		const viaBin = await runBin(dir, argv);
		expect(viaBin.status).toBe(0); // 校验违规不是进程失败：退出码仍 0
		expect(parseSingleJson(viaBin.stdout)).toEqual(viaDispatch);
	});

	it("无违规时 passed:true 且 exit 0", async () => {
		const dir = makeSkeleton();
		writeBaselineGraph(dir, { version: 1, updated: new Date().toISOString(), specs: [], edges: [] });
		const argv = ["specgraph", "validate-new-model"];
		const viaDispatch = await dispatchIn(dir, argv);
		expect(viaDispatch).toEqual({
			ok: true,
			data: {
				version: "baseline", passed: true, violations: [], policy_violations: [],
				warnings: [], target_file_missing: [], derives_residue: [],
			},
		});
		const viaBin = await runBin(dir, argv);
		expect(viaBin.status).toBe(0);
		expect(parseSingleJson(viaBin.stdout)).toEqual(viaDispatch);
	});
});

// ---------------------------------------------------------------------------
// v0.11 — 只读策略诊断与有效版本选择
// ---------------------------------------------------------------------------

describe("共享治理诊断", () => {
	const diagnosticArgv = ["specgraph", "validate-new-model"];
	const missingTarget = {
		code: "TDD_TARGET_FILE_MISSING", chunkId: "[TDD]-demo",
		file: "tdd/[TDD]-demo", targetFile: "src/demo.ts", message: expect.any(String),
	};
	const residue = {
		code: "DERIVES_RESIDUE", chunkId: "[FSD]-demo:feature",
		file: "fsd/[FSD]-demo", message: expect.any(String),
	};

	/** 使用实际重建入口使索引/图与正文一致，治理和版本门禁均不 mock。 */
	async function makeGovernanceSkeleton(policy: Record<string, unknown> = {}): Promise<string> {
		const dir = makeBaselineSkeleton();
		writeDoc(dir, "fsd/[FSD]-demo.md", FSD_BODY + "\n提及 [PRD]-demo:legacy。\n");
		successData(await dispatchIn(dir, ["reindex"]));
		successData(await dispatchIn(dir, ["specgraph", "sync"]));
		writeVersionMeta(dir, VERSION, { phase: "tdd-confirm" });
		writeVersionIndex(dir, VERSION, []);
		fs.writeFileSync(path.join(dir, "project-docs/.meta/config.yaml"), JSON.stringify(policy));
		return dir;
	}

	it("默认 warn 完整可见，图 passed 保持 true，与实际 confirm 的问题及定位相同", async () => {
		const dir = await makeGovernanceSkeleton();
		const diagnostic = successData(await readOnlyBoth(dir, diagnosticArgv));
		const confirmed = successData(await dispatchIn(dir, ["version", "confirm", VERSION]));
		expect(confirmed.passed).toBe(true);
		expect(confirmed.warnings).toEqual(expect.arrayContaining([
			{ ...missingTarget, enforcement: "warn" }, { ...residue, enforcement: "warn" },
		]));
		expect(confirmed.warnings).toHaveLength(2);
		expect(diagnostic).toEqual({
			version: VERSION, passed: true, violations: [], policy_violations: [],
			warnings: confirmed.warnings,
			target_file_missing: [{ ...missingTarget, enforcement: "warn" }],
			derives_residue: [{ ...residue, enforcement: "warn" }],
		});
	});

	for (const policy of ["target_file_existence", "derives_residue"] as const) {
		it(policy + " block：诊断 exit 0，保留其余 warning，实际 confirm 同码同定位拒绝", async () => {
			const dir = await makeGovernanceSkeleton({ [policy]: { enforcement: "block" } });
			const diagnostic = successData(await readOnlyBoth(dir, diagnosticArgv));
			const blocked = policy === "target_file_existence" ? missingTarget : residue;
			const warned = policy === "target_file_existence" ? residue : missingTarget;
			const confirmed = await readOnlyBoth(dir, ["version", "confirm", VERSION], 1);
			expect(confirmed).toMatchObject({ ok: false, code: "INVARIANT_VIOLATION" });
			if (confirmed.ok) throw new Error("block 策略必须拒绝 confirm");
			for (const detail of [blocked.code, blocked.chunkId, blocked.file]) {
				expect(confirmed.error).toContain(detail);
			}
			if ("targetFile" in blocked) expect(confirmed.error).toContain(blocked.targetFile);
			expect(diagnostic).toEqual({
				version: VERSION, passed: true, violations: [],
				policy_violations: [{ ...blocked, enforcement: "block" }],
				warnings: [{ ...warned, enforcement: "warn" }],
				target_file_missing: [{ ...missingTarget, enforcement: policy === "target_file_existence" ? "block" : "warn" }],
				derives_residue: [{ ...residue, enforcement: policy === "derives_residue" ? "block" : "warn" }],

			});
		});
	}

	it("confirm 后基线制品消失：诊断与实际 merge 对同一路径报告并阻断", async () => {
		const dir = await makeGovernanceSkeleton({ target_file_existence: { enforcement: "block" } });
		const artifact = path.join(dir, "src/demo.ts");
		fs.mkdirSync(path.dirname(artifact), { recursive: true });
		fs.writeFileSync(artifact, "export const demo = true;\n");
		expect(successData(await dispatchIn(dir, ["version", "confirm", VERSION])).passed).toBe(true);
		fs.unlinkSync(artifact);
		const diagnostic = successData(await readOnlyBoth(dir, diagnosticArgv));
		const merged = await readOnlyBoth(dir, ["version", "merge", VERSION], 1);
		expect(merged).toMatchObject({ ok: false, code: "INVARIANT_VIOLATION" });
		if (merged.ok) throw new Error("缺失基线制品必须阻断 merge");
		for (const detail of [missingTarget.code, missingTarget.chunkId, missingTarget.file, missingTarget.targetFile]) {
			expect(merged.error).toContain(detail);
		}
		expect(diagnostic.passed).toBe(true);
		expect(diagnostic.policy_violations).toEqual([{ ...missingTarget, enforcement: "block" }]);
		expect(diagnostic.target_file_missing).toEqual(diagnostic.policy_violations);
	});

	for (const [name, config] of [
		["损坏 YAML", "target_file_existence: [\n"],
		["非法强度", JSON.stringify({ target_file_existence: { enforcement: "ignore" } })],
	] as const) {
		it(name + "：诊断与实际 confirm 透传 CONFIG_UNREADABLE，双入口零写入", async () => {
			const dir = await makeGovernanceSkeleton();
			fs.writeFileSync(path.join(dir, "project-docs/.meta/config.yaml"), config);
			const confirmed = await readOnlyBoth(dir, ["version", "confirm", VERSION], 1);
			expect(confirmed).toMatchObject({ ok: false, code: "CONFIG_UNREADABLE" });
			const diagnostic = await readOnlyBoth(dir, diagnosticArgv, 1);
			expect(diagnostic).toEqual(confirmed);
		});
	}
});

describe("诊断有效版本", () => {
	const diagnosticArgv = ["specgraph", "validate-new-model"];

	/** 版本独有 TDD：默认诊断必须读到，merged 归档则不能污染 baseline。 */
	function addVersionTarget(
		dir: string, version: string, target: string, overrides: Record<string, unknown> = {},
	): void {
		writeVersionMeta(dir, version, { phase: "tdd-confirm", ...overrides });
		writeVersionIndex(dir, version, [{
			...idxEntry("[TDD]-current", "working"), file: "tdd/[TDD]-current", heading: "demo TDD",
		}]);
		const document = path.join(dir, "project-docs", "versions", version, "tdd/[TDD]-current.md");
		fs.mkdirSync(path.dirname(document), { recursive: true });
		fs.writeFileSync(document, tddDoc().replaceAll("[TDD]-demo", "[TDD]-current").replace("src/demo.ts", target));
		const uri = "spec:tdd:" + version + ":[TDD]-current";
		fs.writeFileSync(path.join(dir, "project-docs/.meta/specgraph-" + version + ".yaml"), JSON.stringify({
			version: 1, updated: "2026-01-01T00:00:00+00:00",
			specs: [{ uri, title: "demo TDD", type: "tdd", version, chunk_id: "[TDD]-current",
				file: "tdd/[TDD]-current", metadata: { source: "version" } }],
			edges: [{ src: "spec:fsd:baseline:[FSD]-demo:feature", dst: uri, rel: "details",
				weight: 1, metadata: { source: "new-model-cli" } }],
		}));
	}

	it("无参数选择唯一活动版本，发现新 TDD 目标，不被数值更大的 merged 版本替代", async () => {
		const dir = makeBaselineSkeleton();
		fs.mkdirSync(path.join(dir, "src"));
		fs.writeFileSync(path.join(dir, "src/demo.ts"), "export {};\n");
		addVersionTarget(dir, "v9.9", "src/stale.ts", { phase: "merged", merged_at: "2026-01-02T00:00:00+00:00" });
		addVersionTarget(dir, VERSION, "src/current.ts");
		const implicit = successData(await readOnlyBoth(dir, diagnosticArgv));
		const explicit = successData(await readOnlyBoth(dir, [...diagnosticArgv, "--version", VERSION]));
		expect(implicit).toEqual(explicit);
		const finding = {
			code: "TDD_TARGET_FILE_MISSING", chunkId: "[TDD]-current", file: "tdd/[TDD]-current",
			targetFile: "src/current.ts", enforcement: "warn", message: expect.any(String),
		};
		expect(implicit).toEqual({
			version: VERSION, passed: true, violations: [], policy_violations: [],
			warnings: [finding], target_file_missing: [finding], derives_residue: [],
		});
	});

	for (const explicit of [false, true]) {
		it((explicit ? "显式 merged 版本" : "没有活动版本") + "：只诊断 baseline 有效目标", async () => {
			const dir = makeBaselineSkeleton();
			addVersionTarget(dir, VERSION, "src/stale.ts", { phase: "merged", merged_at: "2026-01-02T00:00:00+00:00" });
			const data = successData(await readOnlyBoth(dir, [
				...diagnosticArgv, ...(explicit ? ["--version", VERSION] : []),
			]));
			const finding = {
				code: "TDD_TARGET_FILE_MISSING", chunkId: "[TDD]-demo", file: "tdd/[TDD]-demo",
				targetFile: "src/demo.ts", enforcement: "warn", message: expect.any(String),
			};
			expect(data).toEqual({
				version: "baseline", passed: true, violations: [], policy_violations: [],
				warnings: [finding], target_file_missing: [finding], derives_residue: [],
			});
		});
	}

	it("显式缺失版本：VERSION_NOT_FOUND，不回退 baseline", async () => {
		const dir = makeBaselineSkeleton();
		const result = await readOnlyBoth(dir, [...diagnosticArgv, "--version", "v9.9"], 1);
		expect(result).toMatchObject({ ok: false, code: "VERSION_NOT_FOUND", error: expect.stringContaining("v9.9") });
	});

	it("两个真实活动元数据：ACTIVE_VERSION_CONFLICT，明确列出冲突版本", async () => {
		const dir = makeBaselineSkeleton();
		writeVersionMeta(dir, VERSION);
		writeVersionMeta(dir, "v0.5");
		const result = await readOnlyBoth(dir, diagnosticArgv, 1);
		expect(result).toMatchObject({ ok: false, code: "ACTIVE_VERSION_CONFLICT" });
		if (result.ok) throw new Error("多活动版本不能静默选择");
		expect(result.error).toContain(VERSION);
		expect(result.error).toContain("v0.5");
	});

	for (const [name, contents, code] of [
		["坏 YAML", "phase: [\n", "YAML_PARSE_ERROR"],
		["非法元数据", JSON.stringify({ version: VERSION, created_at: "2026-01-01T00:00:00+00:00", phase: "unknown" }), "SCHEMA_VALIDATION_ERROR"],
	] as const) {
		for (const explicit of [false, true]) {
			it(name + (explicit ? " 显式版本" : " 自动选择") + "：原始稳定错误与路径透传", async () => {
				const dir = makeBaselineSkeleton();
				const meta = path.join(dir, "project-docs/.meta/versions", VERSION + ".yaml");
				fs.writeFileSync(meta, contents);
				const result = await readOnlyBoth(dir, [
					...diagnosticArgv, ...(explicit ? ["--version", VERSION] : []),
				], 1);
				expect(result).toMatchObject({ ok: false, code, error: expect.stringContaining(meta) });
			});
		}
	}
});

// ---------------------------------------------------------------------------
// :TEST 4 — --version 三场景
// ---------------------------------------------------------------------------

describe("--version", () => {
	it("有版本记录：显示数值序最大版本号（v0.10 > v0.9），只读零副作用", async () => {
		const dir = makeSkeleton();
		const versionsDir = path.join(dir, "project-docs", ".meta", "versions");
		for (const name of ["v0.1.yaml", "v0.9.yaml", "v0.10.yaml"]) {
			fs.writeFileSync(path.join(versionsDir, name), "");
		}
		const before = treeSnapshot(dir);

		const viaDispatch = await dispatchIn(dir, ["--version"]);
		expect(viaDispatch).toEqual({ ok: true, data: { version: "v0.10" } });
		const viaBin = await runBin(dir, ["--version"]);
		expect(viaBin.status).toBe(0);
		expect(parseSingleJson(viaBin.stdout)).toEqual(viaDispatch);

		expect(treeSnapshot(dir)).toEqual(before); // 只读
	});

	it("无版本记录：unversioned", async () => {
		const dir = makeSkeleton();
		const viaDispatch = await dispatchIn(dir, ["--version"]);
		expect(viaDispatch).toEqual({ ok: true, data: { version: "unversioned" } });
		const viaBin = await runBin(dir, ["--version"]);
		expect(viaBin.status).toBe(0);
		expect(parseSingleJson(viaBin.stdout)).toEqual(viaDispatch);
	});

	it("非项目根：unversioned 且目录保持为空", async () => {
		const dir = mkTmp(); // 无 project-docs
		const viaDispatch = await dispatchIn(dir, ["--version"]);
		expect(viaDispatch).toEqual({ ok: true, data: { version: "unversioned" } });
		const viaBin = await runBin(dir, ["--version"]);
		expect(viaBin.status).toBe(0);
		expect(parseSingleJson(viaBin.stdout)).toEqual(viaDispatch);
		expect(fs.readdirSync(dir)).toEqual([]); // 零副作用
	});
});

// ---------------------------------------------------------------------------
// :TEST 5 — 错误包装
// ---------------------------------------------------------------------------

describe("错误包装", () => {
	it("域抛带 code 错误原样透传（VERSION_NOT_FOUND），exit 1", async () => {
		const dir = makeSkeleton();
		const argv = ["version", "status", "v9.9"];
		const viaDispatch = await dispatchIn(dir, argv);
		expect(viaDispatch.ok).toBe(false);
		if (viaDispatch.ok === false) {
			expect(viaDispatch.code).toBe("VERSION_NOT_FOUND");
			expect(viaDispatch.error).toContain("v9.9");
		}
		const viaBin = await runBin(dir, argv);
		expect(viaBin.status).toBe(1);
		expect(parseSingleJson(viaBin.stdout)).toEqual(viaDispatch);
	});

	it("codegen 缺失父节点时透传 MISSING_ENDPOINT，exit 1", async () => {
		const dir = makeSkeleton();
		// 图中有 details 父节点但其文档缺失：正式交付校验返回带 code 的错误。
		writeBaselineGraph(dir, {
			version: 1,
			updated: new Date().toISOString(),
			specs: [
				{
					uri: "spec:fsd:baseline:[FSD]-ghost:split",
					title: "split",
					type: "fsd",
					version: "baseline",
					chunk_id: "[FSD]-ghost:split",
					file: "fsd/[FSD]-ghost",
					metadata: { source: "baseline" },
				},
				{
					uri: "spec:tdd:baseline:[TDD]-ghost",
					title: "ghost",
					type: "tdd",
					version: "baseline",
					chunk_id: "[TDD]-ghost",
					file: "tdd/[TDD]-ghost",
					metadata: { source: "baseline" },
				},
			],
			edges: [
				{
					src: "spec:fsd:baseline:[FSD]-ghost:split",
					dst: "spec:tdd:baseline:[TDD]-ghost",
					rel: "details",
					weight: 1.0,
					metadata: { source: "test-setup" },
				},
			],
		});
		// TDD 文档在场且带 target_file（内联文本用行数组 join，避免围栏自嵌套）。
		fs.writeFileSync(
			path.join(dir, "project-docs", "docs", "tdd", "[TDD]-ghost.md"),
			[
				"<!-- @id:[TDD]-ghost -->",
				"## ghost TDD",
				"",
				"```yaml",
				"target_file: src/ghost.ts",
				"```",
				"",
			].join("\n"),
		);
		// docs/fsd/ 刻意留空，父 chunk 内容缺失。

		const argv = ["codegen", "prepare", "[TDD]-ghost"];
		const viaDispatch = await dispatchIn(dir, argv);
		expect(viaDispatch.ok).toBe(false);
		if (viaDispatch.ok === false) {
			expect(viaDispatch.code).toBe("MISSING_ENDPOINT");
			expect(viaDispatch.error).toContain("[FSD]-ghost:split");
		}
		const viaBin = await runBin(dir, argv);
		expect(viaBin.status).toBe(1);
		expect(parseSingleJson(viaBin.stdout)).toEqual(viaDispatch);
	});

	it("真实 git 初始化失败保留 GIT_FAILED 原因、已发生效果与退出码", async () => {
		const home = mkTmp();
		const config = path.join(mkTmp(), "broken.gitconfig");
		fs.writeFileSync(config, "[broken\n");
		const previousEnvironment = { ...process.env }, environment = { ...cliBasicEnvironment(home), GIT_CONFIG_GLOBAL: config };
		for (const key of Object.keys(process.env)) if (!Object.hasOwn(environment, key)) delete process.env[key];
		Object.assign(process.env, environment);
		try {
			expect(os.homedir()).toBe(home);
			for (const entry of ["dispatch", "bin"] as const) {
				const dir = mkTmp(), argv = ["init", "--name", "demo"];
				const result = entry === "dispatch" ? await dispatchIn(dir, argv) : await (async () => {
					const child = await runBin(dir, argv);
					expect(child.status).toBe(1);
					return parseSingleJson(child.stdout);
				})();
				expect(result).toMatchObject({ ok: false, code: "GIT_FAILED", details: { effect: "partial", retryable: false } });
				if (result.ok || result.details === undefined) throw new Error("Actual failed init lost its effect and failure details");
				for (const detail of ["Documentation repository initialization failed", "bad config line 1", config]) expect(result.error).toContain(detail);
				expect(result.details.issues).toEqual([{
					code: "GIT_FAILED", message: result.error, file: path.join(dir, "project-docs"),
				}]);
				expect(fs.existsSync(path.join(dir, "project-docs/.git"))).toBe(false);
				expect(fs.existsSync(path.join(dir, "project-docs/.meta/profile.json"))).toBe(true);
			}
			expect(fs.readFileSync(config, "utf8")).toBe("[broken\n");
		} finally {
			for (const key of Object.keys(process.env)) if (!Object.hasOwn(previousEnvironment, key)) delete process.env[key];
			Object.assign(process.env, previousEnvironment);
		}
	});
});

// ---------------------------------------------------------------------------
// :TEST 6 — 参数形态（FSD 7 / FSD cli_dispatcher 6）
// ---------------------------------------------------------------------------

describe("参数形态", () => {
	const BODY = [
		"<!-- @id:[PRD]-demo -->",
		"## demo PRD",
		"",
		"### 功能描述",
		"正文来自 --content 与 --content-file 时必须逐字节一致。",
		"",
	].join("\n");

	it("--content 与 --content-file 语义等价：落盘字节一致", async () => {
		// 骨架 A：--content 内联正文
		const dirA = makeVersionSkeleton();
		const viaContent = await dispatchIn(dirA, [
			"prd",
			"create",
			"[PRD]-demo",
			"--content",
			BODY,
			"--skip-context",
		]);
		expect(viaContent.ok).toBe(true);
		expect(successData(viaContent)).not.toHaveProperty("next_action");

		// 骨架 B：--content-file 指向同字节文件
		const dirB = makeVersionSkeleton();
		const contentFile = path.join(dirB, "body.md");
		fs.writeFileSync(contentFile, BODY);
		const viaFile = await dispatchIn(dirB, [
			"prd",
			"create",
			"[PRD]-demo",
			"--content-file",
			contentFile,
			"--skip-context",
		]);
		expect(viaFile.ok).toBe(true);
		expect(successData(viaFile)).not.toHaveProperty("next_action");

		// 结果信封同形（skip-context 审计的时间戳是唯一非确定字段，比较前归一）
		expect(stripAuditTimestamp(viaFile)).toEqual(stripAuditTimestamp(viaContent));

		const rel = path.join("project-docs", "versions", VERSION, "prd", "[PRD]-demo.md");
		expect(readNorm(path.join(dirB, rel))).toBe(readNorm(path.join(dirA, rel)));

		// 双入口：--content-file 经 bin 调用与 dispatch 一致
		const viaBin = await runBin(dirB, [
			"prd",
			"create",
			"[PRD]-demo",
			"--content-file",
			contentFile,
			"--skip-context",
		]);
		expect(viaBin.status).toBe(0);
		expect(stripAuditTimestamp(parseSingleJson(viaBin.stdout))).toEqual(
			stripAuditTimestamp(viaFile),
		);
	});

	it("--content 与 --content-file 同现：USAGE_ERROR 且零落盘", async () => {
		const dir = makeVersionSkeleton();
		const contentFile = path.join(dir, "body.md");
		fs.writeFileSync(contentFile, BODY);
		const before = digestTree(dir);
		const argv = [
			"prd",
			"create",
			"[PRD]-demo",
			"--content",
			BODY,
			"--content-file",
			contentFile,
			"--skip-context",
		];
		const viaDispatch = await dispatchIn(dir, argv);
		expect(viaDispatch.ok).toBe(false);
		if (viaDispatch.ok === false) {
			expect(viaDispatch.code).toBe("USAGE_ERROR");
			expect(viaDispatch.error).toContain("互斥");
		}
		expect(digestTree(dir)).toEqual(before);

		const viaBin = await runBin(dir, argv);
		expect(viaBin.status).toBe(1);
		expect(parseSingleJson(viaBin.stdout)).toEqual(viaDispatch);
	});

	it("--content-file 指向不可读文件：USAGE_ERROR 且零落盘（不落成 INTERNAL_ERROR）", async () => {
		const dir = makeVersionSkeleton();
		const missing = path.join(dir, "no-such-body.md");
		const before = digestTree(dir);
		const argv = [
			"prd",
			"create",
			"[PRD]-demo",
			"--content-file",
			missing,
			"--skip-context",
		];
		const viaDispatch = await dispatchIn(dir, argv);
		expect(viaDispatch.ok).toBe(false);
		if (viaDispatch.ok === false) {
			// 文件读取失败属参数形态错误，不是内部异常
			expect(viaDispatch.code).toBe("USAGE_ERROR");
			expect(viaDispatch.error).toContain("--content-file");
		}
		expect(digestTree(dir)).toEqual(before);

		const viaBin = await runBin(dir, argv);
		expect(viaBin.status).toBe(1);
		expect(parseSingleJson(viaBin.stdout)).toEqual(viaDispatch);
	});

	it("--overrides 透传给 new_model 域：版本索引条目记录旧 id", async () => {
		const dir = makeVersionSkeleton();
		// 基线已有根 chunk [PRD]-old（改名源）
		writeDoc(dir, path.join("prd", "[PRD]-old.md"), prdDoc("[PRD]-old"));
		const newBody = [
			"<!-- @id:[PRD]-renamed -->",
			"## renamed PRD",
			"",
			"### 功能描述",
			"根 chunk 改名。",
			"",
		].join("\n");
		const argv = [
			"prd",
			"create",
			"[PRD]-renamed",
			"--content",
			newBody,
			"--skip-context",
			"--overrides",
			"[PRD]-old",
		];
		const viaDispatch = await dispatchIn(dir, argv);
		expect(viaDispatch.ok).toBe(true);
		expect(successData(viaDispatch)).not.toHaveProperty("next_action");

		const index = readVersionIndex(dir, VERSION);
		const entry = index.chunks.find((c) => c.id === "[PRD]-renamed");
		expect(entry).toBeDefined();
		expect(entry?.overrides).toBe("[PRD]-old");

		// 双入口：同一骨架二次写入由域自行判定（幂等/冲突），两入口结论必须一致。
		// 审计时间戳每次不同，比较前归一；其余字段（ok/code/data）必须逐字相同。
		const viaBin = await runBin(dir, argv);
		const viaBinParsed = parseSingleJson(viaBin.stdout);
		expect(viaBin.status).toBe(viaBinParsed.ok ? 0 : 1);
		expect(stripAuditTimestamp(viaBinParsed)).toEqual(
			stripAuditTimestamp(await dispatchIn(dir, argv)),
		);
		// override 只更新版本工作区记录，基线文件不动（改名由合并期语义承接）
		expect(
			fs.existsSync(path.join(dir, "project-docs", "docs", "prd", "[PRD]-old.md")),
		).toBe(true);
	});

	it("--overrides 冲突场景：create 原样透传成功，版本索引条目记录旧 id（拦截归 version confirm）", async () => {
		const dir = makeVersionSkeleton();
		writeDoc(dir, path.join("prd", "[PRD]-old.md"), prdDoc("[PRD]-old"));
		// 目标 id [PRD]-new 已作为基线 chunk 存在：改名冲突的判定时机在 version confirm
		// 门禁（与 Python 版同构），create 阶段原样透传并在版本索引条目留下旧 id。
		writeDoc(dir, path.join("prd", "[PRD]-new.md"), prdDoc("[PRD]-new"));
		const argv = [
			"prd",
			"create",
			"[PRD]-new",
			"--content",
			prdDoc("[PRD]-new"),
			"--skip-context",
			"--overrides",
			"[PRD]-old",
		];
		const viaDispatch = await dispatchIn(dir, argv);
		// create 不拦截冲突：原样写入工作区，冲突留给 version confirm 门禁。
		expect(viaDispatch.ok).toBe(true);
		expect(successData(viaDispatch)).not.toHaveProperty("next_action");

		const index = readVersionIndex(dir, VERSION);
		const entry = index.chunks.find((c) => c.id === "[PRD]-new");
		expect(entry).toBeDefined();
		expect(entry?.overrides).toBe("[PRD]-old");
		// 基线文件不动（改名由合并期语义承接）
		expect(
			fs.existsSync(path.join(dir, "project-docs", "docs", "prd", "[PRD]-old.md")),
		).toBe(true);

		// 双入口一致：审计时间戳每次不同，比较前归一。
		const viaBin = await runBin(dir, argv);
		const viaBinParsed = parseSingleJson(viaBin.stdout);
		expect(viaBin.status).toBe(0);
		expect(stripAuditTimestamp(viaBinParsed)).toEqual(
			stripAuditTimestamp(await dispatchIn(dir, argv)),
		);
	});

	it("未知参数报 USAGE_ERROR 并指明参数名（不静默忽略）", async () => {
		const dir = makeVersionSkeleton();
		const before = digestTree(dir);
		for (const argv of [
			["search", "x", "--nope"],
			["state", "--nope"],
			["init", "--nope"],
			["prd", "create", "[PRD]-demo", "--nope", "1"],
		]) {
			const viaDispatch = await dispatchIn(dir, argv);
			expect(viaDispatch.ok).toBe(false);
			if (viaDispatch.ok === false) {
				expect(viaDispatch.code).toBe("USAGE_ERROR");
				expect(viaDispatch.error).toContain("--nope");
			}
			const viaBin = await runBin(dir, argv);
			expect(viaBin.status).toBe(1);
			expect(parseSingleJson(viaBin.stdout)).toEqual(viaDispatch);
		}
		expect(digestTree(dir)).toEqual(before);
	});
});

// ---------------------------------------------------------------------------
// v0.11 — fsd decompose 的文件正文兼容
// ---------------------------------------------------------------------------

describe("fsd decompose --content-file", () => {
	const PARENT = "[FSD]-demo:decomposition";
	const CHILD = "[FSD]-child";
	const argv = ["fsd", "decompose", PARENT, CHILD, "--action", "add"];
	const body = [
		"<!-- @id:[FSD]-child -->", "## 中文子功能", "", "### 功能描述",
		"第一行：从父功能分解出的新子功能。", "第二行：文件与内联正文应保持一致。", "",
		"<!-- @id:[FSD]-child:feature -->", "### 子功能实现", "", "保留多行中文与空行。", "",
	].join("\n");

	/** 容器父文件不含 details 子 TDD；图经真实入口与正文同步。 */
	async function makeDecomposeSkeleton(): Promise<string> {
		const dir = makeSkeleton();
		writeDoc(dir, "prd/[PRD]-demo.md", prdDoc("[PRD]-demo"));
		writeDoc(dir, "fsd/[FSD]-demo.md", [
			"<!-- @id:[FSD]-demo -->", "## demo FSD", "", "### 功能描述", "演示功能。", "",
			"<!-- @id:" + PARENT + " -->", "### 待分解功能", "", "由新子 FSD 负责实现。", "",
		].join("\n"));
		const rows = [
			["[PRD]-demo", "prd", "prd/[PRD]-demo"],
			["[FSD]-demo", "fsd", "fsd/[FSD]-demo"],
			[PARENT, "fsd", "fsd/[FSD]-demo"],
		] as const;
		const specs = rows.map(([id, type, file]) => ({
			uri: "spec:" + type + ":baseline:" + id, title: id, type, version: "baseline",
			chunk_id: id, file, metadata: { source: "baseline" },
		}));
		writeBaselineGraph(dir, {
			version: 1, updated: "2026-01-01T00:00:00+00:00", specs,
			edges: [
				{ src: specs[0]!.uri, dst: specs[1]!.uri, rel: "derives", weight: 1, metadata: { source: "new-model-cli" } },
			],
		});
		successData(await dispatchIn(dir, ["reindex"]));
		successData(await dispatchIn(dir, ["specgraph", "sync"]));
		writeVersionMeta(dir, VERSION, { phase: "prd-confirm" });
		return dir;
	}

	it("两入口使用同意图 token 写入新 child：文件与内联正文等价且 decomposes 边正确", async () => {
		const documents: Buffer[] = [];
		for (const entry of ["dispatch", "bin"] as const) {
			for (const source of ["--content", "--content-file"] as const) {
				const dir = await makeDecomposeSkeleton();
				const contentFile = path.join(dir, "分解 正文.md");
				fs.writeFileSync(contentFile, body);
				const run = async (args: string[]): Promise<CoreResult> => {
					if (entry === "dispatch") return dispatchIn(dir, args);
					const result = await runBin(dir, args);
					expect(result.status, result.stderr || result.stdout).toBe(0);
					return parseSingleJson(result.stdout);
				};
				const before = digestTree(dir);
				const context = successData(await run(argv));
				expect(context.mode).toBe("discussion-context");
				expect(context.context_token).toEqual(expect.any(String));
				expect(digestTree(dir)).toEqual(before);
				const result = await run([
					...argv, source, source === "--content" ? body : contentFile,
					"--context-token", context.context_token as string,
				]);
				expect(successData(result)).not.toHaveProperty("next_action");
				const childFile = path.join(dir, "project-docs", "versions", VERSION, "fsd", CHILD + ".md");
				const bytes = fs.readFileSync(childFile);
				expect(bytes.toString("utf8").replace(/\r\n/g, "\n")).toContain(body.trim());
				documents.push(bytes);
				const graph = successData(await readOnlyBoth(dir, ["specgraph", "export", "--version", VERSION]));
				expect(graph.specs).toEqual(expect.arrayContaining([
					expect.objectContaining({ chunk_id: CHILD }),
				]));
				expect(graph.edges).toEqual(expect.arrayContaining([
					expect.objectContaining({
						src: expect.stringContaining(PARENT), dst: expect.stringContaining(CHILD), rel: "decomposes",
					}),
				]));
			}
		}
		for (const document of documents) expect(document).toEqual(documents[0]);
	}, 20_000);

	for (const [name, expectedError] of [
		["同现互斥", "互斥"], ["不可读文件", "--content-file"], ["未知参数", "--nope"],
	] as const) {
		it(name + "：双入口 USAGE_ERROR、exit 1，目录字节不变", async () => {
			const dir = await makeDecomposeSkeleton();
			const contentFile = path.join(dir, "分解 正文.md");
			fs.writeFileSync(contentFile, body);
			const context = successData(await dispatchIn(dir, argv));
			expect(context.mode).toBe("discussion-context");
			expect(context.context_token).toEqual(expect.any(String));
			const args = [
				...argv, "--context-token", context.context_token as string,
				"--content-file", name === "不可读文件" ? path.join(dir, "不存在.md") : contentFile,
				...(name === "同现互斥" ? ["--content", body] : []),
				...(name === "未知参数" ? ["--nope", "1"] : []),
			];
			const before = digestTree(dir);
			const viaDispatch = await dispatchIn(dir, args);
			expect(viaDispatch).toMatchObject({ ok: false, code: "USAGE_ERROR", error: expect.stringContaining(expectedError) });
			expect(digestTree(dir)).toEqual(before);
			const viaBin = await runBin(dir, args);
			expect(viaBin.status, viaBin.stderr || viaBin.stdout).toBe(1);
			expect(parseSingleJson(viaBin.stdout)).toEqual(viaDispatch);
			expect(digestTree(dir)).toEqual(before);
		});
	}
});

// ---------------------------------------------------------------------------
// :TEST 7 — state 三形态（FSD 6）
// ---------------------------------------------------------------------------

describe("state", () => {
	/** 含三态 chunk 的活动版本：PRD 1 working、FSD 1 staged、TDD 1 committed。 */
	function makeStateSkeleton(): string {
		const dir = makeVersionSkeleton("prd-confirm");
		writeVersionMeta(dir, VERSION, {
			phase: "prd-confirm",
			title: "demo 版本",
			prd_locked: true,
		});
		writeVersionIndex(dir, VERSION, [
			idxEntry("[PRD]-demo", "working", "add"),
			idxEntry("[FSD]-demo", "staged", "add"),
			idxEntry("[TDD]-demo", "committed", "modify"),
		]);
		return dir;
	}

	it("--format json：字段与 counts 结构化", async () => {
		const dir = makeStateSkeleton();
		const argv = ["state", "--format", "json"];
		const viaDispatch = await dispatchIn(dir, argv);
		expect(viaDispatch.ok).toBe(true);
		expect(successData(viaDispatch)).not.toHaveProperty("next_action");
		if (viaDispatch.ok === true) {
			const panel = viaDispatch.data as Record<string, unknown>;
			expect(panel.version).toBe(VERSION);
			expect(panel.title).toBe("demo 版本");
			expect(panel.phase).toBe("prd-confirm");
			expect(panel.prd_locked).toBe(true);
			expect(panel.impl_locked).toBe(false);
			expect(panel.merged).toBe(false);
			expect(panel.working).toEqual(["[PRD]-demo"]);
			expect(panel.staged).toEqual(["[FSD]-demo"]);
			expect(panel.committed).toEqual(["[TDD]-demo"]);
			expect(panel.by_action).toEqual({ add: 2, modify: 1 });
			expect(panel.prd_chunks).toEqual(["[PRD]-demo"]);
			expect(panel.fsd_chunks).toEqual(["[FSD]-demo"]);
			expect(panel.tdd_chunks).toEqual(["[TDD]-demo"]);
			expect(panel.counts).toEqual({
				working: 1,
				staged: 1,
				committed: 1,
				prd: 1,
				fsd: 1,
				tdd: 1,
			});
		}
		const viaBin = await runBin(dir, argv);
		expect(viaBin.status).toBe(0);
		expect(parseSingleJson(viaBin.stdout)).toEqual(viaDispatch);
	});

	it("默认 markdown：只含 phase 与当前版本 chunk 三态/ID（无历史/全图/边列表）", async () => {
		const dir = makeStateSkeleton();
		// 图与边在场：markdown 仍不得渲染任何关系/历史内容
		writeBaselineGraph(dir, {
			version: 1,
			updated: new Date().toISOString(),
			specs: [],
			edges: [
				{
					src: "spec:prd:baseline:[PRD]-demo",
					dst: "spec:fsd:baseline:[FSD]-demo",
					rel: "derives",
					weight: 1.0,
					metadata: { source: "test-setup" },
				},
			],
		});
		const viaDispatch = await dispatchIn(dir, ["state"]);
		expect(viaDispatch.ok).toBe(true);
		expect(successData(viaDispatch)).not.toHaveProperty("next_action");
		if (viaDispatch.ok === true) {
			const data = viaDispatch.data as SuccessData & { version: string; format: string; content: string };
			expect(data.version).toBe(VERSION);
			expect(data.format).toBe("markdown");
			const md = data.content;
			expect(md).toContain(`# AIT State — ${VERSION}`);
			expect(md).toContain("## 当前执行阶段");
			expect(md).toContain("prd-confirm");
			expect(md).toContain("## 当前版本 Chunk");
			for (const state of ["working", "staged", "committed"]) {
				expect(md).toContain(`| ${state} |`);
			}
			for (const layer of ["PRD", "FSD", "TDD"]) {
				expect(md).toContain(`### ${layer}`);
			}
			expect(md).toContain("[PRD]-demo");
			expect(md).toContain("[FSD]-demo");
			expect(md).toContain("[TDD]-demo");
			// 不含变更历史 / 关系全图 / 边列表
			expect(md).not.toContain("derives");
			expect(md).not.toContain("spec:prd:");
			expect(md).not.toContain("变更历史");
			expect(md).not.toContain("edge");
		}
		const viaBin = await runBin(dir, ["state"]);
		expect(viaBin.status).toBe(0);
		expect(parseSingleJson(viaBin.stdout)).toEqual(viaDispatch);
	});

	it("--save 写出 versions/<v>/state.md 且其它文件字节不变", async () => {
		const dir = makeStateSkeleton();
		const before = digestTree(dir);
		const stateFile = path.join(dir, "project-docs", "versions", VERSION, "state.md");
		expect(fs.existsSync(stateFile)).toBe(false);

		const viaDispatch = await dispatchIn(dir, ["state", "--save"]);
		expect(viaDispatch.ok).toBe(true);
		expect(successData(viaDispatch)).not.toHaveProperty("next_action");
		if (viaDispatch.ok === true) {
			const data = viaDispatch.data as SuccessData & { saved_to?: string };
			expect(data.saved_to).toBe(stateFile);
		}
		expect(fs.existsSync(stateFile)).toBe(true);
		const saved = readNorm(stateFile);
		expect(saved).toContain(`# AIT State — ${VERSION}`);
		expect(saved).toContain("prd-confirm");

		// 除 state.md 外一切字节不动
		const after = digestTree(dir);
		const allowed = path.relative(dir, stateFile).split(path.sep).join("/");
		for (const [rel, digest] of before) {
			expect(after.get(rel)).toBe(digest);
		}
		for (const rel of after.keys()) {
			if (rel !== allowed) {
				expect(before.has(rel)).toBe(true);
			}
		}
		expect(after.has(allowed)).toBe(true);
	});

	it("--format 非 markdown/json：USAGE_ERROR 零写入", async () => {
		const dir = makeStateSkeleton();
		const before = digestTree(dir);
		const viaDispatch = await dispatchIn(dir, ["state", "--format", "yaml"]);
		expect(viaDispatch.ok).toBe(false);
		if (viaDispatch.ok === false) {
			expect(viaDispatch.code).toBe("USAGE_ERROR");
		}
		expect(digestTree(dir)).toEqual(before);
	});

	it("无活动版本（未给 --version）：NO_VERSION", async () => {
		const dir = makeSkeleton(); // .meta/versions 为空
		const before = digestTree(dir);
		const viaDispatch = await dispatchIn(dir, ["state"]);
		expect(viaDispatch.ok).toBe(false);
		if (viaDispatch.ok === false) {
			expect(viaDispatch.code).toBe("NO_VERSION");
		}
		expect(digestTree(dir)).toEqual(before);

		const viaBin = await runBin(dir, ["state"]);
		expect(viaBin.status).toBe(1);
		expect(parseSingleJson(viaBin.stdout)).toEqual(viaDispatch);
	});
	it("显式指定已 merged 版本：json 保持只读且无 next_action", async () => {
		const dir = makeStateSkeleton();
		writeVersionMeta(dir, VERSION, { phase: "merged", merged_at: "2026-01-02T00:00:00+00:00" });
		const before = digestTree(dir);
		const argv = ["state", "--version", VERSION, "--format", "json"];
		const viaDispatch = await dispatchIn(dir, argv);
		expect(viaDispatch).toMatchObject({ ok: true, data: { version: VERSION, merged: true } });
		const viaBin = await runBin(dir, argv);
		expect(viaBin.status).toBe(0);
		expect(parseSingleJson(viaBin.stdout)).toEqual(viaDispatch);
		expect(digestTree(dir)).toEqual(before);
	});

});

// ---------------------------------------------------------------------------
// :TEST 8 — version backfill-tags（FSD 8）
// ---------------------------------------------------------------------------

describe("backfill-tags", () => {
	const MERGED = "v0.1";

	/** 已合入版本的元数据：锚点指向 refs/tags/ait/<v>，docs_commit 指向基线提交。 */
	function writeMergedVersion(dir: string, docsCommit: string): void {
		writeVersionMeta(dir, MERGED, {
			merged_at: "2026-01-02T00:00:00+00:00",
			phase: "merged",
			docs_commit: docsCommit,
			revert_anchor: { docs_ref: `refs/tags/ait/${MERGED}`, code_result: null },
		});
	}

	/** project-docs 独立 git 仓 + 一次基线提交，返回 HEAD。 */
	function initDocsRepo(dir: string): string {
		const repo = path.join(dir, "project-docs");
		gitAt(repo, ["init"]);
		gitAt(repo, ["add", "-A"]);
		gitAt(repo, [
			"-c",
			"user.name=ait",
			"-c",
			"user.email=ait@localhost",
			"commit",
			"--allow-empty",
			"-m",
			"baseline",
		]);
		return gitAt(repo, ["rev-parse", "HEAD"]).trim();
	}

	it("缺标签补齐（已合入版本）；再跑一次幂等 skipped=tag_present", async () => {
		const dir = makeSkeleton();
		const head = initDocsRepo(dir);
		writeMergedVersion(dir, head);
		// 模拟历史版本丢失标签
		expect(() =>
			gitAt(path.join(dir, "project-docs"), ["rev-parse", `refs/tags/ait/${MERGED}^{commit}`]),
		).toThrow();

		const argv = ["version", "backfill-tags"];
		const first = await dispatchIn(dir, argv);
		expect(first).toEqual({
			ok: true,
			data: { backfilled: [MERGED], skipped: [], git: "committed" },
		});
		// 标签确实指向 docs_commit
		expect(
			gitAt(path.join(dir, "project-docs"), [
				"rev-parse",
				`refs/tags/ait/${MERGED}^{commit}`,
			]).trim(),
		).toBe(head);

		const second = await dispatchIn(dir, argv);
		expect(second).toEqual({
			ok: true,
			data: {
				backfilled: [],
				skipped: [{ version: MERGED, reason: "tag_present" }],
				git: "committed",

			},
		});

		const viaBin = await runBin(dir, argv);
		expect(viaBin.status).toBe(0);
		expect(parseSingleJson(viaBin.stdout)).toEqual(second);
	});

	it("非 git 仓：git=unavailable，不报错且零写入", async () => {
		const dir = makeSkeleton();
		writeMergedVersion(dir, "deadbeef");
		const before = digestTree(dir);
		const argv = ["version", "backfill-tags"];
		const viaDispatch = await dispatchIn(dir, argv);
		expect(viaDispatch).toEqual({
			ok: true,
			data: { backfilled: [], skipped: [], git: "unavailable" },
		});
		expect(digestTree(dir)).toEqual(before);

		const viaBin = await runBin(dir, argv);
		expect(viaBin.status).toBe(0);
		expect(parseSingleJson(viaBin.stdout)).toEqual(viaDispatch);
	});

	it("零位置参数：多余版本号报 USAGE_ERROR", async () => {
		const dir = makeSkeleton();
		const viaDispatch = await dispatchIn(dir, ["version", "backfill-tags", MERGED]);
		expect(viaDispatch.ok).toBe(false);
		if (viaDispatch.ok === false) {
			expect(viaDispatch.code).toBe("USAGE_ERROR");
		}
	});
});

// ---------------------------------------------------------------------------
// :TEST 9 — search --regexp（FSD 8）
// ---------------------------------------------------------------------------

describe("search --regexp", () => {
	/** 基线两篇文档：一行含 "a.c"，一行含 "abc"（正则 a.c 才能命中后者）。 */
	function makeSearchSkeleton(): string {
		const dir = makeSkeleton();
		writeDoc(
			dir,
			path.join("prd", "[PRD]-literal.md"),
			["<!-- @id:[PRD]-literal -->", "## literal", "", "字面量 a.c 在此行。", ""].join("\n"),
		);
		writeDoc(
			dir,
			path.join("prd", "[PRD]-regexp.md"),
			["<!-- @id:[PRD]-regexp -->", "## regexp", "", "正则 abc 在此行。", ""].join("\n"),
		);
		return dir;
	}

	it("未给 --regexp 时按字面量：a.c 只命中字面量行", async () => {
		const dir = makeSearchSkeleton();
		const argv = ["search", "a.c"];
		const viaDispatch = await dispatchIn(dir, argv);
		expect(viaDispatch.ok).toBe(true);
		expect(successData(viaDispatch)).not.toHaveProperty("next_action");
		if (viaDispatch.ok === true) {
			const data = viaDispatch.data as SuccessData & { count: number; hits: Array<{ chunkId: string }> };
			expect(data.count).toBe(1);
			expect(data.hits.map((h) => h.chunkId)).toEqual(["[PRD]-literal"]);
		}
		const viaBin = await runBin(dir, argv);
		expect(viaBin.status).toBe(0);
		expect(parseSingleJson(viaBin.stdout)).toEqual(viaDispatch);
	});

	it("显式 --regexp：a.c 同时命中 abc（命中集与字面量不同）", async () => {
		const dir = makeSearchSkeleton();
		const literal = await dispatchIn(dir, ["search", "a.c"]);
		const argv = ["search", "a.c", "--regexp"];
		const viaDispatch = await dispatchIn(dir, argv);
		expect(viaDispatch.ok).toBe(true);
		expect(successData(viaDispatch)).not.toHaveProperty("next_action");
		if (viaDispatch.ok === true && literal.ok === true) {
			const regexpData = viaDispatch.data as SuccessData & {
				count: number;
				hits: Array<{ chunkId: string }>;
			};
			const literalData = literal.data as SuccessData & { count: number };
			expect(regexpData.count).toBe(2);
			expect(regexpData.hits.map((h) => h.chunkId).sort()).toEqual([
				"[PRD]-literal",
				"[PRD]-regexp",
			]);
			expect(regexpData.count).not.toBe(literalData.count);
		}
		const viaBin = await runBin(dir, argv);
		expect(viaBin.status).toBe(0);
		expect(parseSingleJson(viaBin.stdout)).toEqual(viaDispatch);
	});

	it("非法正则：USAGE_ERROR 零副作用", async () => {
		const dir = makeSearchSkeleton();
		const before = digestTree(dir);
		const argv = ["search", "[unclosed", "--regexp"];
		const viaDispatch = await dispatchIn(dir, argv);
		expect(viaDispatch.ok).toBe(false);
		if (viaDispatch.ok === false) {
			expect(viaDispatch.code).toBe("USAGE_ERROR");
			expect(viaDispatch.error).toContain("--regexp");
		}
		expect(digestTree(dir)).toEqual(before);

		const viaBin = await runBin(dir, argv);
		expect(viaBin.status).toBe(1);
		expect(parseSingleJson(viaBin.stdout)).toEqual(viaDispatch);
	});

	it("非项目根：非法正则仍在项目根解析前被拦为 USAGE_ERROR", async () => {
		const dir = mkTmp(); // 无 project-docs
		const viaDispatch = await dispatchIn(dir, ["search", "(", "--regexp"]);
		expect(viaDispatch.ok).toBe(false);
		if (viaDispatch.ok === false) {
			expect(viaDispatch.code).toBe("USAGE_ERROR");
		}
		expect(fs.readdirSync(dir)).toEqual([]);
	});
});

// ---------------------------------------------------------------------------
// :TEST 10 — init 参数（FSD 10）
// ---------------------------------------------------------------------------

// Fresh init and its wrapper/check/idempotence assertions are consolidated in
// the actual180-second compiled-CLI scenario below; no cold-init5s claim.

describe("quality_cli_tests", () => {
	it("validates complete public failure details without projecting away fields", () => {
		const issue = { code: "SOURCE_INVALID", message: "保留安全定位", chunk_id: "[PRD]-demo", file: "prd/demo.md" };
		const results: unknown[] = [
			{ ok: true, data: { passed: false, violations: [] } },
			{ ok: false, code: "USAGE_ERROR", error: "legacy failure" },
			{ ok: false, code: "TRANSPORT_RESULT_UNKNOWN", error: "worker stopped without a result" },
			...["none", "rolled_back", "partial"].map((effect) => ({
				ok: false, code: "EVOLUTION_REQUIRED", error: "完整公共失败",
				details: { effect, retryable: false, issues: [issue] },
			})),
			{ ok: false, code: "ACCEPTANCE_FAILED", error: "actual acceptance failure",
				details: { effect: "partial", retryable: true, issues: [] } },
		];
		for (const result of results) {
			const original = JSON.stringify(result);
			expect(() => expectEnvelope(result)).not.toThrow();
			expect(parseSingleJson(original)).toStrictEqual(result);
			expect(JSON.stringify(result)).toBe(original);
		}
	});

	it("rejects malformed public envelopes and unknown fields at every failure level", () => {
		const issue = { code: "SOURCE_INVALID", message: "safe diagnostic" };
		const details = { effect: "partial", retryable: false, issues: [issue] };
		const failure = { ok: false, code: "EVOLUTION_REQUIRED", error: "known failure", details };
		const malformed: unknown[] = [
			null, [], "failure", {}, { ...failure, ok: "false" },
			{ ok: true, data: {}, extra: true }, { ok: true, data: { next_action: "continue" } },
			{ ok: true, data: { next_call: "continue" } }, { ok: true, data: { required_next_call: "continue" } },
			{ ok: false, code: "USAGE_ERROR", error: "legacy", extra: true },
			{ ...failure, extra: true }, { ...failure, code: "" }, { ...failure, code: 1 }, { ...failure, error: 1 },
			{ ...failure, details: undefined }, { ...failure, details: null }, { ...failure, details: [] },
			{ ...failure, details: "invalid" }, { ...failure, details: { ...details, extra: true } },
			{ ...failure, details: { ...details, effect: "unknown" } },
			{ ...failure, details: { ...details, retryable: "false" } },
			...Object.keys(details).map((missing) => ({ ...failure, details: Object.fromEntries(Object.entries(details).filter(([key]) => key !== missing)) })),
			{ ...failure, details: { ...details, recovery_id: "retired" } },
			...[null, {}, "issues", [null], [[]], ["issue"], [{}], [{ code: "SOURCE_INVALID" }], [{ message: "missing code" }],
				[{ ...issue, code: "" }], [{ ...issue, code: 1 }], [{ ...issue, message: 1 }],
				[{ ...issue, chunk_id: 1 }], [{ ...issue, file: null }], [{ ...issue, chunk_id: undefined }], [{ ...issue, file: undefined }],
				[{ ...issue, chunk: "private-name" }], [{ ...issue, credential: "secret" }], [{ ...issue, cause: {} }],
			].map((issues) => ({ ...failure, details: { ...details, issues } })),
			{ ...failure, code: "TRANSPORT_RESULT_UNKNOWN" },
			{ ok: false, code: "TRANSPORT_RESULT_UNKNOWN", error: "unknown", details: undefined },
			Object.assign(Object.create({ inherited: true }) as object, failure),
			Object.defineProperty({ ...failure }, "hidden", { value: true }),
			{ ...failure, [Symbol("unknown")]: true },
		];
		for (const result of malformed) expect(() => expectEnvelope(result)).toThrow();
	});

	it("keeps cheap argument validation independent of compiled worker startup", async () => {
		const root = mkTmp(), before = digestTree(root), previous = process.cwd();
		process.chdir(root);
		try {
			const result = await dispatch(["version", "status", "--capabilities", "--capabilities"]);
			expect(result).toMatchObject({ ok: false, code: "USAGE_ERROR" });
		} finally { process.chdir(previous); }
		expect(digestTree(root)).toEqual(before);
	});
});

let cliModuleStartedAt: number | undefined;

describe("module_api_cli_cli_tests", () => {
	it("runs actual new-profile init, capabilities and Unicode requirement analysis through the compiled CLI", async () => {
		cliModuleStartedAt ??= performance.now();
		const root = mkTmp(), carriers = mkTmp(), home = mkTmp(), jsonFile = path.join(carriers, "需求输入.json");
		fs.writeFileSync(path.join(home, "gitconfig"), "[user]\n\tname = CLI init fixture\n\temail = cli-init@example.invalid\n[commit]\n\tgpgSign = false\n[tag]\n\tgpgSign = false\n");
		const previousEnvironment = { ...process.env }, environment = cliBasicEnvironment(home);
		for (const key of Object.keys(process.env)) if (!Object.hasOwn(environment, key)) delete process.env[key];
		Object.assign(process.env, environment);
		try {
		expect(os.homedir()).toBe(home);
		// Consolidated old init cases share only this one case's actual project.
		// The original180s budget includes creation and every check below; no
		// five-second cold-init performance claim or cross-case source is made.
		const init = await runBin(root, ["init", "--name", "cli_consumer", "--new-model"]);
		expect(init.status, init.stderr || init.stdout).toBe(0);
		const initialized = parseSingleJson(init.stdout);
		expect(initialized).toMatchObject({ ok: true, data: { project_model: "spec-evolution/1", specification_state: "empty", chunks: 0, specs: 0 } });
		expect(successData(initialized)).not.toHaveProperty("next_action");
		const isWindows = process.platform === "win32", platformWrapper = `project-docs/.ait/${isWindows ? "ait-cli.cmd" : "ait-cli"}`;
		const otherWrapper = `project-docs/.ait/${isWindows ? "ait-cli" : "ait-cli.cmd"}`, wrapper = path.join(root, platformWrapper);
		for (const relative of [platformWrapper, "project-docs/.meta/chunks-index.yaml", "project-docs/.meta/specgraph.yaml", "project-docs/.meta/profile.json", "project-docs/.git"]) {
			expect(fs.existsSync(path.join(root, relative)), relative).toBe(true);
		}
		for (const layer of ["prd", "fsd", "tdd"]) expect(fs.readdirSync(path.join(root, "project-docs/docs", layer))).toEqual([]);
		expect(fs.existsSync(path.join(root, "project-docs/docs/prd/[PRD]-cli_consumer.md"))).toBe(false);
		expect(fs.existsSync(path.join(root, "project-docs/docs/fsd/[FSD]-cli_consumer.md"))).toBe(false);
		expect(fs.existsSync(path.join(root, otherWrapper))).toBe(false);
		const docsGit = path.join(root, "project-docs/.git"), docsGitStat = fs.lstatSync(docsGit);
		expect(docsGitStat.isDirectory()).toBe(true); expect(docsGitStat.isSymbolicLink()).toBe(false);
		const actualGitRoot = execFileSync("git", ["--no-optional-locks", "rev-parse", "--show-toplevel"], { cwd: path.dirname(docsGit), env: process.env, encoding: "utf8", windowsHide: true, timeout: 20_000 }).trim();
		expect(path.resolve(actualGitRoot)).toBe(path.dirname(docsGit));
		const originalWrapper = fs.readFileSync(wrapper), originalMode = fs.statSync(wrapper).mode;
		const wrapperContract = (): void => {
			const content = readNorm(wrapper);
			if (isWindows) { expect(content.startsWith("@echo off")).toBe(true); expect(content).toContain("%*"); }
			else { expect(content.startsWith("#!/bin/sh")).toBe(true); expect(content).toContain('exec "'); }
			expect(content).toContain(NODE_EXE); expect(content).toContain(BIN_PATH);
			expect(fs.existsSync(path.join(root, otherWrapper))).toBe(false);
		};
		wrapperContract();
		const restoreWrapper = (): void => { fs.writeFileSync(wrapper, originalWrapper); fs.chmodSync(wrapper, originalMode); };
		fs.rmSync(wrapper);
		for (const refresh of [false, true]) {
			const before = digestTree(root), meta = metaDigest(root), argv = ["init", "--check", ...(refresh ? ["--refresh-wrapper"] : [])];
			const checked = await readOnlyBoth(root, argv, refresh ? 1 : 0);
			if (refresh) {
				expect(checked).toMatchObject({ ok: false, code: "USAGE_ERROR", error: expect.stringContaining("互斥") });
				expect(fs.existsSync(wrapper)).toBe(false); expect(digestTree(root)).toEqual(before); expect(metaDigest(root)).toEqual(meta);
				continue;
			}
			expect(checked).toMatchObject({ ok: true, data: { ok: false, project_model: "spec-evolution/1", specification_state: "empty" } });
			const data = successData(checked) as SuccessData & { missing: string[] };
			expect(data).not.toHaveProperty("next_action"); expect(data.missing).toContain(platformWrapper); expect(data.missing).not.toContain(otherWrapper);
			expect(data.missing.filter((entry) => entry.includes(".ait/"))).toEqual([platformWrapper]);
			expect(fs.existsSync(wrapper)).toBe(false); expect(digestTree(root)).toEqual(before); expect(metaDigest(root)).toEqual(meta);
		}
		restoreWrapper();
		for (const refresh of [false, true]) {
			const invalid = isWindows ? "@echo off\r\nexit /b 0\r\n" : "#!/bin/sh\nexit 0\n";
			fs.writeFileSync(wrapper, invalid); const before = digestTree(root), meta = metaDigest(root);
			const checked = await readOnlyBoth(root, ["init", "--check", ...(refresh ? ["--refresh-wrapper"] : [])], refresh ? 1 : 0);
			if (refresh) expect(checked).toMatchObject({ ok: false, code: "USAGE_ERROR", error: expect.stringContaining("互斥") });
			else expect(checked).toEqual({ ok: true, data: { ok: false, missing: [platformWrapper], project_model: "spec-evolution/1", specification_state: "empty" } });
			expect(fs.existsSync(wrapper)).toBe(true); expect(fs.readFileSync(wrapper, "utf8")).toBe(invalid);
			expect(digestTree(root)).toEqual(before); expect(metaDigest(root)).toEqual(meta); restoreWrapper();
		}
		fs.rmSync(wrapper); const beforeRefresh = digestTree(root), refreshMeta = metaDigest(root);
		const refreshed = await dispatchIn(root, ["init", "--refresh-wrapper"]);
		expect(refreshed.ok).toBe(true); expect(successData(refreshed)).not.toHaveProperty("next_action");
		const refreshedFiles = (successData(refreshed) as SuccessData & { createdFiles: string[] }).createdFiles.map((entry) => entry.split(path.sep).join("/"));
		expect(refreshedFiles).toEqual([platformWrapper]); wrapperContract();
		const afterRefresh = digestTree(root);
		for (const [relative, digest] of beforeRefresh) if (relative !== platformWrapper) expect(afterRefresh.get(relative)).toBe(digest);
		expect(metaDigest(root)).toEqual(refreshMeta);
		const idempotentBefore = digestTree(root), idempotentMeta = metaDigest(root);
		const plain = await dispatchIn(root, ["init", "--name", "cli_consumer"]);
		const withFlag = await dispatchIn(root, ["init", "--name", "cli_consumer", "--new-model"]);
		expect(withFlag).toEqual(plain); expect(plain).toMatchObject({ ok: true, data: { status: "existing", createdFiles: [] } });
		expect(digestTree(root)).toEqual(idempotentBefore); expect(metaDigest(root)).toEqual(idempotentMeta);
		const capability = await runBin(root, ["version", "status", "--capabilities"]);
		expect(capability.status).toBe(0);
		expect(parseSingleJson(capability.stdout)).toMatchObject({ ok: true, data: { capabilities: { spec_evolution: 1, structured_graph: 1, direct_test_artifacts: 1 } } });
		const created = await runBin(root, ["version", "create", "v1.0"]);
		expect(created.status, created.stderr || created.stdout).toBe(0);
		expect(parseSingleJson(created.stdout)).toMatchObject({ ok: true, data: { version: "v1.0", graph_schema: "ait-specgraph/2" } });
		const userRequest = "在现有需求上持续调整\n保留中文、多行与空格 雪 🧪";
		fs.writeFileSync(jsonFile, JSON.stringify({ protocol: "spec-evolution/1", kind: "analyze", userRequest }), "utf8");
		const before = digestTree(root), analyzed = await runBin(root, ["prd", "create", "[PRD]-cli_consumer", "--evolution-file", jsonFile]);
		expect(analyzed.status, analyzed.stderr || analyzed.stdout).toBe(0);
		expect(parseSingleJson(analyzed.stdout)).toMatchObject({ ok: true, data: { mode: "discussion-context", evolution: { original_request: userRequest } } });
		expect(digestTree(root)).toEqual(before);
		const rejected = await runBin(root, ["prd", "create", "[PRD]-cli_consumer", "--content", "legacy", "--skip-context"]);
		expect(rejected.status).toBe(1); expect(parseSingleJson(rejected.stdout)).toMatchObject({ ok: false, code: "EVOLUTION_REQUIRED" });
		expect(digestTree(root)).toEqual(before);
		} finally {
			for (const key of Object.keys(process.env)) if (!Object.hasOwn(previousEnvironment, key)) delete process.env[key];
			Object.assign(process.env, previousEnvironment);
		}
	}, 180_000);
});


const CLI_CURRENT_FLOW_PLANNER = String.raw`
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {randomUUID,createHash} from 'node:crypto';
const prd='[PRD]-product',root='[FSD]-product',leaf='[FSD]-product-engine';
const rootTest='[TDD]-product_root_tests',leafTest='[TDD]-product_leaf_tests',greet='[TDD]-product_greeting',obsolete='[TDD]-product_obsolete';
const provider=leaf+':obsolete',consumer=leaf+':greeting';
const fileOf=id=>(id.startsWith('[PRD]')?'prd/':id.startsWith('[FSD]')?'fsd/':'tdd/')+id+'.md';
const targets={[rootTest]:'tests/root_module.test.mjs',[leafTest]:'tests/leaf_module.test.mjs',[greet]:'src/greeting.mjs',[obsolete]:'src/obsolete.mjs'};
function graph(){return {nodes:{set:[],remove:[]},add:[],remove:[],artifacts:{set:[],remove:[]},tests:{set:[],remove:[]},interfaces:{set:[],remove:[]},uses:{set:[],remove:[]}};}
function node(id,file,layer,parent,role){return {id,file,layer,containing_chunk:parent,role};}
function spec(id,title,text,fsd=false){return '<!-- @id:'+id+' -->\n## '+title+'\n'+text+'\n'+(fsd?'### 对外接口\n':'');}
function testCriteria(id){
  const owner=id.replace(/:TEST$/,''),isRoot=owner===root||owner===rootTest,isLeaf=owner===leaf||owner===leafTest;
  if(owner===greet)return '1. WHEN greet("Ada") is called THEN assert the exact current greeting, its string result, and the final exclamation suffix.\n2. WHEN a number, "closed", or "unavailable" is supplied THEN assert USAGE_ERROR, PHASE_NOT_OPEN, or GREETING_UNAVAILABLE respectively; no success value is substituted.\n3. Run unit_greeting from the leaf test artifact and run unit_greeting_values separately to verify empty and whitespace-preserving Unicode names.';
  if(owner===obsolete)return '1. WHEN oldGreeting("Ada") is called in the initial product THEN assert "old Ada" and the unique oldGreeting export.\n2. WHEN invalid type, closed state, or unavailable input is supplied THEN assert the exact USAGE_ERROR, PHASE_NOT_OPEN, or GREETING_UNAVAILABLE code.\n3. The explicit retirement requires the real src/obsolete.mjs file to be absent; an empty file is not deletion.';
  if(isRoot||isLeaf)return '1. Execute '+(isRoot?'quality_root':'quality_leaf')+' in its own filtered Node test process; assert the shared assertion helpers accept matching exports/error codes and reject a missing/extra export, a missing throw, or a wrong code.\n2. Execute '+(isRoot?'module_root and module_root_independent':'module_leaf and module_leaf_independent')+' as separate required runs against the real greeting implementation; assert exact success and all three rejection boundaries.\n3. '+(round===1?'Execute the real oldGreeting compatibility checks; leaf unit_obsolete independently exercises its own one-file contract.':'Assert src/obsolete.mjs is actually absent after its explicit retirement, while greeting remains usable.')+'\n4. Each independent module process verifies the public contract and that its calls leave the actual source bytes unchanged.';
  throw Error('Unknown TEST contract '+id);
}
function tdd(id,title,target){const fence=String.fromCharCode(96).repeat(3),owner=id.replace(/:TEST$/,'');return spec(id,title,id.endsWith(':TEST')?testCriteria(id):'The only output is '+target+'. '+(owner===greet?'Export greet(name: string): string with exact '+(round===1?'Hello, ':'Welcome, ')+'name! output and USAGE_ERROR / PHASE_NOT_OPEN / GREETING_UNAVAILABLE rejection.':owner===obsolete?'Export oldGreeting(name: string): string; successful Ada returns old Ada; reject invalid type, closed and unavailable with USAGE_ERROR / PHASE_NOT_OPEN / GREETING_UNAVAILABLE.':'Generate real named quality, module and contract test cases, using the shared export/error assertion helpers and exact per-run collection filters. No business success is stubbed.')+'\n'+fence+'yaml\ntarget_file: '+target+'\n'+fence);}
function requirement(id,title){return spec(id,title,'**用户故事:** 作为调用者，我希望获得可验证的问候与持续改进，以便在迭代中保留需求身份。\n#### 验收标准\n1. WHEN 输入名称 Ada THEN 系统 SHALL 返回约定问候并保留可诊断拒绝边界。');}
function fsd(id,title,api=''){const text=id.endsWith(':TEST')?testCriteria(id):'This module owns its declared exports and exact success/rejection contract; tests run in independent module and unit processes.';return spec(id,title,text,true)+api+'\n';}
function fixtureInterface(api){
  assert.ok(api==='greet'||api==='oldGreeting');const old=api==='oldGreeting',module=old?'obsolete':'greeting',prefix=old?'old ':round===1?'Hello, ':'Welcome, ',suffix=old?'':'!',success=prefix+'Ada'+suffix;
  const rejected=(name,message,code)=>JSON.stringify({settled:'rejected',error:{name,message,code}});
  return [
    '#### '+api+'(name)',
    '| 项目 | 本接口契约 |','| --- | --- |',
    '| 入口与环境 | Node.js >=22 的同步 ES module 命名导出 '+api+'；制品为 src/'+module+'.mjs；测试从 tests/ 以 import { '+api+' } from "../src/'+module+'.mjs" 获取，项目根调用方用 "./src/'+module+'.mjs"。无第三方依赖、全局初始化、连接或释放步骤；先完成本版本 TDD、codegen 与真实 receipt，才消费该文件。 |',
    '| 签名 | export function '+api+'(name: string): string; 直接调用并同步返回，不是 Promise、工厂或结果信封。 |',
    '| 输入 | name 是必填 string，无默认值；省略/undefined、null、number、boolean、array 和 object 都以 typeof name !== "string" 拒绝。空串合法；字符串除 "closed" 和 "unavailable" 两个精确哨兵外均按原值保留，不 trim、不限制长度或字符，也不解析 ID、路径、URL 或凭证。 |',
    '| 类型 | 唯一参数为 JavaScript string，成功值为 string；失败同步抛出 Error 或 TypeError，稳定 code 为 Error 实例的 string 属性，另有标准 name/message。无回调、嵌套对象、联合返回或隐藏依赖类型。 |',
    '| 结果 | 成功精确等于 '+JSON.stringify(prefix)+' + name + '+JSON.stringify(suffix)+'；例如 '+api+'("Ada") 返回 '+JSON.stringify(success)+'，'+api+'("") 返回 '+JSON.stringify(prefix+suffix)+'。此返回只证明本次函数求值，不能证明 AIT 生成、receipt 或完整验收通过。 |',
    '| 非法输入 | typeof name !== "string" 时抛 TypeError，message="string required"，code="USAGE_ERROR"；先于任何字符串哨兵判断；例如 '+api+'(42)。 |',
    '| 状态边界 | name 精确等于 "closed" 时抛 Error，message="closed"，code="PHASE_NOT_OPEN"；这是此夹具的输入哨兵，不读取或改变 AIT phase 或任何持久状态。 |',
    '| 失败处理 | name 精确等于 "unavailable" 时抛 Error，message="unavailable"，code="GREETING_UNAVAILABLE"；调用方捕获后停止本次函数调用，不自动重试；相同参数重复仍抛同码，后续独立合法输入可正常求值。 |',
    '| 状态顺序 | 在声明制品实际存在后 import，再以所选字符串调用；每次求值独立且不改变状态。成功后可继续另一次调用；抛错不会产生成功值。AIT 的 PRD/FSD/TDD 确认、生成回执、真实验收和 merge 仍逐步由公共 API 完成，函数调用不能代替它们。 |',
    '| 副作用 | 函数不写文件、图或配置，不启动进程或 Git，不访问网络/远端，不修改入参或共享状态；成功和三个抛错分支均无外部效果。 |',
    '| 重复与并发 | 同参数同版本得到同返回或同错误；多个调用互不影响，没有 callback、进度事件、取消、超时或重入写入。同项目 AIT 写调用仍由宿主串行 await，不能把纯函数可并发推广为 AIT 多写安全。 |',
    '| 版本与载体 | '+(old?'旧能力仅在保留 obsolete TDD 的初始产品版本存在；明确退役并完成 deletion receipt 后 src/obsolete.mjs 必须实际缺失，不能再 import。':'初始 round=1 使用 "Hello, " 前缀；后续本夹具演进版本使用 "Welcome, "；最终 "!" 与参数规则不变。')+' 这是 Node 内存函数接口，无 CLI、文件结果、取消参数或自动兼容回退。 |',
    '| 完整走查 | 先 import 上述真实模块；try 调用 '+api+'("Ada") 并比较上表精确字符串；再分别调用 42、"closed"、"unavailable" 并在 catch 中检查 error.code；失败分支停止该次调用，后续独立合法参数可重新求值。以下每行是可直接构造的 input JSON 和期望 JSON。 |',
    '| 场景 | input JSON | expected JSON | 后续 |','| --- | --- | --- | --- |',
    '| success | "Ada" | '+JSON.stringify(success)+' | 比较精确字符串后继续独立调用。 |',
    '| invalid_input | 42 | '+rejected('TypeError','string required','USAGE_ERROR')+' | catch 后停止本次调用。 |',
    '| state_boundary | "closed" | '+rejected('Error','closed','PHASE_NOT_OPEN')+' | catch 后停止本次调用，不改变阶段。 |',
    '| failure_recovery | "unavailable" | '+rejected('Error','unavailable','GREETING_UNAVAILABLE')+' | catch 后停止本次调用，不自动重试。 |',
    '| compatibility | "Ada" | '+JSON.stringify(success)+' | 依据本版本制品契约比较，不静默改用另一版本。 |',
  ].join('\n')+'\n';
}
function reviewFixtureInterfaces(context){
  const rules=[
    ['D19.01','入口与环境',['Node.js >=22','import {','无第三方依赖','receipt']],
    ['D19.02','输入',['必填 string','无默认值','null','空串合法','"closed"']],
    ['D19.03','类型',['JavaScript string','Error 或 TypeError','name/message','无回调']],
    ['D19.04','结果',['成功精确等于','返回','不能证明 AIT']],
    ['D19.05','非法输入',['TypeError','message="string required"','code="USAGE_ERROR"']],
    ['D19.06','状态顺序',['每次求值独立','抛错不会产生成功值','公共 API']],
    ['D19.07','副作用',['不写文件','不启动进程','均无外部效果']],
    ['D19.08','失败处理',['"unavailable"','GREETING_UNAVAILABLE','不自动重试','相同参数重复']],
    ['D19.09','完整走查',['先 import','"Ada"','42','"closed"','"unavailable"','error.code']],
    ['D19.10','重复与并发',['互不影响','没有 callback','宿主串行 await']],
    ['D19.11','版本与载体',['Node 内存函数接口','无 CLI','自动兼容回退']],
    ['D19.12','完整走查',['input JSON','期望 JSON','失败分支停止']],
  ];
  // The provider's mutationId identifies this review record; it is not an execution identity.
  return {protocol:'interface-review/1',mutationId:nextId(),requestFingerprint:context.request_fingerprint,reviewer:{kind:'model',identity:'actual-docs-consumer'},items:context.targets.map(target=>{
    const candidates=context.sources.filter(source=>source.chunk_id===target.target_chunk&&source.content.includes('export function')).sort((a,b)=>a.content.length-b.content.length),source=candidates[0];assert.ok(source);
    assert.equal(createHash('sha256').update(source.content).digest('hex'),source.hash);const lines=source.content.split('\n'),api=/export function\s+([A-Za-z0-9_]+)/.exec(source.content)?.[1];assert.ok(api);
    const anchor=index=>({sourceId:source.source_id,startLine:index+1,endLine:index+1});
    const row=label=>lines.findIndex(line=>line.startsWith('| '+label+' |'));
    const scenarioRows=new Map();for(const kind of ['success','invalid_input','state_boundary','failure_recovery','compatibility']){const index=row(kind);if(index>=0){const parts=lines[index].split('|').map(value=>value.trim());try{scenarioRows.set(kind,{index,input:JSON.parse(parts[2]),expected:JSON.parse(parts[3]),continuation:parts[4]});}catch{ /* malformed public examples remain blocked */ }}}
    const expectedLines=fixtureInterface(api).split('\n');
    const checks=target.criteria.map(criterion=>{const rule=rules.find(item=>item[0]===criterion);assert.ok(rule);const labels=[rule[1],...(criterion==='D19.05'?['状态边界','失败处理']:[]),...(criterion==='D19.12'?target.required_scenario_kinds:[])],indexes=labels.map(row),index=indexes[0],text=index<0?'':lines[index],examples=criterion!=='D19.12'||target.required_scenario_kinds.every(kind=>scenarioRows.has(kind)),supported=indexes.every((value,i)=>value>=0&&lines[value]===expectedLines.find(line=>line.startsWith('| '+labels[i]+' |')))&&rule[2].every(value=>text.includes(value))&&examples;
      return {criterion,verdict:supported?'supported':'blocked',rationale:supported?'逐行核对本接口的'+rule[1]+'具体契约及适用分支；精确值与本夹具已声明的程序/TEST预期一致。':'当前接口缺少或不完整：'+rule[1]+'；禁止从实现、宿主记忆或别的 chunk 补为通过。',anchors:indexes.filter(value=>value>=0).map(anchor)};});
    const scenarios=target.required_scenario_kinds.flatMap((kind,index)=>{const found=scenarioRows.get(kind);return found===undefined?[]:[{id:kind+'_'+index,kind,api,inputJson:JSON.stringify(found.input),expectedResultJson:JSON.stringify(found.expected),continuation:found.continuation,basis:[anchor(found.index)]}];});
    return {targetChunk:target.target_chunk,sourceFingerprint:target.source_fingerprint,checks,scenarios};
  })};
}
function moduleBinding(which,units,previous){const isRoot=which===root,owner=isRoot?rootTest:leafTest;return {test_chunk:which+':TEST',kind:'module',test_tdd_roots:previous?.test_tdd_roots??[owner],subjects:isRoot?[root+':engine']:[leaf+':greeting',...(round===1?[leaf+':obsolete']:[])],child_tests:isRoot?[leaf+':TEST']:[],unit_targets:units,runs:previous?.runs??(isRoot?[{id:'module_root',test_tdd_root:owner,scenario_chunk:owner+':TEST'},{id:'module_root_independent',test_tdd_root:owner,scenario_chunk:owner+':TEST'}]:[{id:'module_leaf',test_tdd_root:owner,scenario_chunk:owner+':TEST'},{id:'module_leaf_independent',test_tdd_root:owner,scenario_chunk:owner+':TEST'}])};}
function unitBinding(owner,testRoot,...runs){return {test_chunk:owner+':TEST',kind:'unit',subjects:[owner],test_tdd_roots:[testRoot],child_tests:[],unit_targets:[],runs:runs.map(id=>({id,test_tdd_root:testRoot,scenario_chunk:null}))};}
let round=1;
const calls=[],delivered=[],decisionsSeen=[];
const nextId=()=>randomUUID().replaceAll('-','_');
function graphFacts(graph){
  assert.ok(Array.isArray(graph.specs)&&Array.isArray(graph.edges),'Read the actual public graph projection');
  const facts=new Map(),uris=new Map();for(const entry of graph.specs){assert.equal(entry.metadata.source,'spec-evolution/1');assert.ok(!facts.has(entry.chunk_id));assert.equal(typeof entry.metadata.role,'string');assert.ok(entry.metadata.containingChunk===null||typeof entry.metadata.containingChunk==='string');facts.set(entry.chunk_id,{id:entry.chunk_id,file:entry.file,layer:entry.type,containing_chunk:entry.metadata.containingChunk,role:entry.metadata.role});uris.set(entry.uri,entry.chunk_id);}
  const edges=graph.edges.map(edge=>{assert.ok(uris.has(edge.src)&&uris.has(edge.dst));return {src:uris.get(edge.src),dst:uris.get(edge.dst),rel:edge.rel};});
  const tests=graph.specs.filter(entry=>entry.metadata.test_coverage!==undefined).map(entry=>{const value=entry.metadata.test_coverage;const rootFor=file=>{const roots=[...facts.values()].filter(fact=>fact.file===file&&fact.role==='root');assert.equal(roots.length,1);return roots[0].id};return {test_chunk:value.test,kind:value.kind,test_tdd_roots:value.testTdds.map(rootFor),subjects:value.subjects,child_tests:value.childTests,unit_targets:value.unitTargets,runs:value.requiredRuns.map(run=>({id:run.id,test_tdd_root:rootFor(run.testTdd),scenario_chunk:run.scenario}))};});
  const artifacts=graph.specs.filter(entry=>entry.metadata.artifact_binding!==undefined).map(entry=>{const value=entry.metadata.artifact_binding;return {tdd_root:value.owner,target_file:value.target}});
  return {facts,edges,tests,artifacts};
}
function canonicalFact(value){if(Array.isArray(value))return '['+value.map(canonicalFact).join(',')+']';if(value!==null&&typeof value==='object')return '{'+Object.keys(value).sort().map(key=>JSON.stringify(key)+':'+canonicalFact(value[key])).join(',')+'}';return JSON.stringify(value);}
function canonicalCoverage(value){return canonicalFact({...value,test_tdd_roots:[...value.test_tdd_roots].sort(),subjects:[...value.subjects].sort(),child_tests:[...value.child_tests].sort(),unit_targets:[...value.unit_targets].sort(),runs:[...value.runs].sort((a,b)=>a.id.localeCompare(b.id))});}
function selectedTddInput(task,actualGraph){
  const actual=graphFacts(actualGraph),current=actual.facts.get(task.id),origins=(actualGraph.pending_origins??[]).filter(origin=>origin.root_id===task.id);
  assert.ok(origins.length<=1,'One requested TDD must have at most one explicit pending source');
  if(origins.length){const origin=origins[0];assert.equal(current,undefined,'Pending source cannot silently overlap a current TDD');assert.equal(origin.layer,'tdd');assert.equal(origin.artifact?.tdd_root,task.id);assert.equal(origin.artifact.target_file,targets[task.id]);
    const parents=(actualGraph.origin_edges??[]).filter(edge=>edge.origin_id===origin.id&&edge.rel==='details'&&edge.dst===origin.root_id);assert.equal(parents.length,1,'Original parent must come from the selected original edge');
    const deleting=round===2&&task.id===obsolete;if(!deleting)assert.ok(actual.facts.has(parents[0].src),'Retain/modify requires its genuine current parent');
    return {intent:{id:origin.root_id,file:origin.file,parent:parents[0].src},origin,deleting};
  }
  if(current!==undefined){assert.equal(current.layer,'tdd');assert.equal(current.role,'root');const parents=actual.edges.filter(edge=>edge.rel==='details'&&edge.dst===task.id);assert.equal(parents.length,1);return {intent:{id:task.id,file:current.file,parent:parents[0].src},origin:null,deleting:false};}
  assert.ok(round!==2||task.id!==obsolete,'A missing retired TDD must use its public pending origin');
  return {intent:{id:task.id,...(task.parent===undefined?{}:{parent:task.parent})},origin:null,deleting:false};
}
function currentFsdClosureTasks(inspection,actualGraph){
  assert.equal(inspection.evolution.protocol,'spec-evolution/1');const actual=graphFacts(actualGraph),files=new Map();
  for(const pending of inspection.evolution.pending.filter(item=>item.layer==='fsd')){
    const roots=[...actual.facts.values()].filter(fact=>fact.file===pending.file&&fact.layer==='fsd'&&fact.role==='root');
    assert.equal(roots.length,1,'Same-layer closure requires a genuine current complete module');assert.equal(roots[0].id,pending.root_id);
    assert.ok(pending.causes.length>0&&pending.causes.every(id=>{const fact=actual.facts.get(id);return fact?.file===pending.file&&fact.layer==='fsd'&&fact.role==='test';}),'This closure only reviews actual current FSD TEST obligations');
    const root=roots[0],decomposes=actual.edges.filter(edge=>edge.rel==='decomposes'&&edge.dst===root.id);
    let task;
    if(decomposes.length){assert.equal(decomposes.length,1);assert.equal(actual.facts.get(decomposes[0].src)?.layer,'fsd');task={id:root.id,file:root.file,parentSplit:decomposes[0].src,childRootId:root.id};}
    else{const parents=actual.edges.filter(edge=>edge.rel==='derives'&&edge.dst===root.id&&actual.facts.get(edge.src)?.layer==='prd'&&actual.facts.get(edge.src)?.role==='root');assert.equal(parents.length,1);task={id:root.id,file:root.file,parent:parents[0].src};}
    files.set(root.file,task);
  }
  return [...files.values()].sort((a,b)=>a.file.localeCompare(b.file));
}
function originalContextChunk(context,origin,id){
  const required=context.required_decisions.find(item=>item.id===id),original=origin.chunks.filter(chunk=>chunk.id===id);assert.ok(required);assert.equal(original.length,1);assert.equal(required.before_hash,original[0].range.sha256);
  const candidates=new Set();for(const source of context.sources.filter(item=>item.view==='before'&&item.file===origin.file&&item.continuation?.origin_id===origin.id)){const marker='<!-- @id:'+id+' -->\n',start=source.content.indexOf(marker);if(start<0)continue;const next=source.content.indexOf('\n<!-- @id:',start+marker.length),raw=source.content.slice(start,next<0?undefined:next+1);if(createHash('sha256').update(raw).digest('hex')===required.before_hash)candidates.add(raw);}
  assert.equal(candidates.size,1,'Every origin decision consumes its exact full original chunk bytes');return [...candidates][0];
}
function draft(context,actualGraph,selection){
  const c=context.evolution,f=c.scope.file,delta=graph(),wanted=[],removed=new Set(),actual=graphFacts(actualGraph),wantedFacts=new Map();
  const origin=selection?.origin??null;
  if(origin!==null){assert.equal(c.scope.layer,'tdd');assert.equal(c.scope.root_id,origin.root_id);assert.equal(f,origin.file);assert.ok(c.pending_origins?.some(item=>item.id===origin.id&&canonicalFact(item)===canonicalFact(origin)));
    assert.deepEqual([...c.required_decisions.map(item=>item.id)].sort(),origin.chunks.map(item=>item.id).sort());
    for(const item of c.required_decisions)originalContextChunk(c,origin,item.id);
    assert.ok(c.sources.some(source=>source.view==='before'&&source.file.startsWith('prd/')&&source.content.includes('<!-- @id:'+prd+' -->')),'Origin discussion includes its actual original PRD chain');
    assert.ok(c.sources.some(source=>source.view==='current'&&source.file.startsWith('prd/')&&source.content.includes('<!-- @id:'+prd+' -->')),'Origin discussion includes the complete current PRD request');
    assert.ok(c.before_relations.some(edge=>edge.rel==='details'&&edge.dst===origin.root_id&&edge.src===selection.intent.parent));
    if(selection.deleting){calls.push('tdd-origin-delete:'+origin.id);return {decisions:[],graph:delta,originId:origin.id,originResolution:{action:'delete'}};}
  }
  const put=(id,content,parent,role)=>{wanted.push({id,content});wantedFacts.set(id,node(id,f,c.scope.layer,parent,role));};
  // The discussion selects writable chunks; the graph describes all current identities.
  const required=new Map(c.required_decisions.map(item=>[item.id,item]));
  const existing=id=>actual.facts.has(id),existingEdges=actual.edges;
  const originalIds=new Set(origin?.chunks.map(chunk=>chunk.id)??[]);
  const addEdge=(src,dst,rel)=>{if(!existingEdges.some(edge=>edge.src===src&&edge.dst===dst&&edge.rel===rel))delta.add.push({src,dst,rel});};
  const removeEdge=(src,dst,rel)=>{if(existingEdges.some(edge=>edge.src===src&&edge.dst===dst&&edge.rel===rel))delta.remove.push({src,dst,rel});};
  if(c.scope.layer==='prd'){
    put(prd,spec(prd,'完整产品规划','明确一份PRD、持续演进、模块和逐文件测试目标。'),null,'root');
    put(prd+':greeting',requirement(prd+':greeting',round===1?'可验证问候':'保留原身份的问候改进'),prd,'responsibility');
    if(round===1)put(prd+':obsolete',requirement(prd+':obsolete','可退役旧能力'),prd,'responsibility');
    else{removed.add(prd+':obsolete');put(prd+':suffix',requirement(prd+':suffix','新增但复用原模块的能力'),prd,'responsibility');removeEdge(prd+':obsolete',root+':engine','derives');}
  }else if(c.scope.layer==='fsd'){
    const isRoot=f===fileOf(root),r=isRoot?root:leaf;
    put(r,fsd(r,isRoot?'根模块':'问候子模块'),null,'root');
    if(isRoot){put(root+':engine',fsd(root+':engine','问候边界',fixtureInterface('greet')),root,'responsibility');
      addEdge(prd,root,'derives');addEdge(prd+':greeting',root+':engine','derives');if(round===1)addEdge(prd+':obsolete',root+':engine','derives');else addEdge(prd+':suffix',root+':engine','derives');
    }else{put(leaf+':greeting',fsd(leaf+':greeting','可复用问候',fixtureInterface('greet')),leaf,'responsibility');
      if(round===1){
        put(provider,fsd(provider,'兼容问候提供方',fixtureInterface('oldGreeting')),leaf,'responsibility');
        addEdge(consumer,provider,'depends_on');
        if(!actual.facts.has(consumer))delta.uses.set.push({consumer_chunk:consumer,provider_chunk:provider,symbols:['oldGreeting'],boundary_consumer:consumer,boundary_provider:provider});
      }
      else{removed.add(leaf+':obsolete');removeEdge(leaf+':obsolete',obsolete,'details');}
      addEdge(root+':engine',leaf,'decomposes');}
    put(r+':TEST',fsd(r+':TEST','完整模块TEST'),r,'test');
    const previous=actual.tests.find(test=>test.test_chunk===r+':TEST');
    if(previous!==undefined){
      const subjects=[...wantedFacts.values()].filter(fact=>fact.file===f&&fact.layer==='fsd'&&fact.containing_chunk===r&&fact.role==='responsibility').map(fact=>fact.id);
      const edges=[...existingEdges.filter(edge=>!delta.remove.some(removed=>canonicalFact(removed)===canonicalFact(edge))),...delta.add];
      const children=new Set(edges.filter(edge=>edge.rel==='decomposes'&&subjects.includes(edge.src)).map(edge=>edge.dst));
      const directTdds=new Set(edges.filter(edge=>edge.rel==='details'&&subjects.includes(edge.src)&&actual.facts.get(edge.dst)?.layer==='tdd'&&actual.facts.get(edge.dst)?.role==='root').map(edge=>edge.dst));
      const childTests=[...actual.facts.values()].filter(fact=>fact.layer==='fsd'&&fact.role==='test'&&children.has(fact.containing_chunk)).map(fact=>fact.id);
      const unitTargets=actual.tests.filter(test=>test.kind==='unit'&&test.subjects.some(subject=>directTdds.has(subject))).map(test=>test.test_chunk);
      const updated={...previous,subjects,child_tests:childTests,unit_targets:unitTargets};
      if(canonicalCoverage(updated)!==canonicalCoverage(previous)){
        assert.ok(required.has(r+':TEST'),'Changing this module coverage requires its own explicit TEST decision');
        delta.tests.set.push(updated);
      }
    }
  }else{
    const owner=c.scope.root_id,retire=round===2&&owner===obsolete;
    const isNew=origin===null&&!existing(owner);
    if(retire){removed.add(obsolete);removed.add(obsolete+':TEST');delta.artifacts.remove.push(obsolete);delta.tests.remove.push(obsolete+':TEST');}
    else{put(owner,tdd(owner,'唯一制品设计',targets[owner]),null,'root');put(owner+':TEST',tdd(owner+':TEST','文件级单元TEST',targets[owner]),owner,'test');
      const parent=owner===rootTest?root+':TEST':owner===leafTest?leaf+':TEST':owner===greet?leaf+':greeting':leaf+':obsolete';
      addEdge(selection?.intent.parent??parent,owner,'details');
      if(origin!==null){assert.equal(origin.artifact.target_file,targets[owner]);delta.artifacts.set.push({tdd_root:owner,target_file:origin.artifact.target_file});const own=new Set(origin.chunks.map(chunk=>chunk.id));delta.tests.set.push(...c.before_bindings.tests.filter(test=>own.has(test.test_chunk)));}
      else if(isNew)delta.artifacts.set.push({tdd_root:owner,target_file:targets[owner]});
      else assert.ok(actual.artifacts.some(binding=>binding.tdd_root===owner&&binding.target_file===targets[owner]),'Current TDD retains its actual one-file binding');
      if(isNew&&(owner===rootTest||owner===leafTest)){
        delta.tests.set.push(unitBinding(owner,owner,owner===rootTest?'quality_root':'quality_leaf'));
        const module=owner===rootTest?root:leaf,previous=actual.tests.find(test=>test.test_chunk===module+':TEST');
        const units=(previous?.unit_targets??[]).filter(id=>round===1||id!==obsolete+':TEST');
        delta.tests.set.push(moduleBinding(module,units,previous));
      }else if(isNew){delta.tests.set.push(unitBinding(owner,leafTest,...(owner===greet?['unit_greeting','unit_greeting_values']:['unit_obsolete'])));
        const before=actual.tests.find(test=>test.test_chunk===leaf+':TEST');
        const units=[...new Set([...(before?.unit_targets??[]).filter(id=>round===1||id!==obsolete+':TEST'),owner+':TEST'])];delta.tests.set.push(moduleBinding(leaf,units,before));}
    }
    if(retire){const before=actual.tests.find(test=>test.test_chunk===leaf+':TEST');delta.tests.set.push(moduleBinding(leaf,(before?.unit_targets??[]).filter(id=>id!==obsolete+':TEST'),before));}
  }
  for(const id of removed)if(existing(id)){delta.nodes.remove.push(id);}
  const wantedMap=new Map(wanted.map(item=>[item.id,item]));
  const currentContent=(id,expected)=>{if(origin!==null)return originalContextChunk(c,origin,id);const candidates=new Set();for(const source of c.sources.filter(item=>item.view==='current'&&item.state==='active'&&item.file===f)){const marker='<!-- @id:'+id+' -->\n',start=source.content.indexOf(marker);if(start<0)continue;const next=source.content.indexOf('\n<!-- @id:',start+marker.length),raw=source.content.slice(start,next<0?undefined:next+1);if(createHash('sha256').update(raw).digest('hex')===expected)candidates.add(raw);}assert.equal(candidates.size,1,'Expected full exact current chunk bytes for '+id);return [...candidates][0];};
  const decisions=[...required.values()].flatMap(item=>{
    const value=wantedMap.get(item.id);
    if(value===undefined||currentContent(item.id,item.before_hash)===value.content)return [];
    return [{id:item.id,action:'modify',reason:'Update the accepted chunk only when its desired bytes change',before_hash:item.before_hash,content:value.content}];
  });
  let after=null;for(const item of wanted){
    if(!existing(item.id)&&!originalIds.has(item.id))decisions.push({id:item.id,action:'add',reason:'确属缺少的新规划块',content:item.content,placement:{file:f,after_chunk:after}});
    after=item.id;
  }
  for(const [id,fact] of wantedFacts){
    const previous=actual.facts.get(id),decision=decisions.find(item=>item.id===id);
    if(previous===undefined){
      if(originalIds.has(id))continue;
      assert.equal(decision?.action,'add');delta.nodes.set.push(fact);
    }else{
      assert.equal(previous.file,f,'Existing facts stay in the actual discussion file');
      assert.deepEqual(previous,fact,'The fixture keeps existing graph identities and containment');
    }
  }
  delta.artifacts.set=delta.artifacts.set.filter(binding=>!actual.artifacts.some(previous=>canonicalFact(previous)===canonicalFact(binding)));
  delta.tests.set=delta.tests.set.filter(binding=>!actual.tests.some(previous=>canonicalCoverage(previous)===canonicalCoverage(binding)));
  for(const fact of delta.nodes.set)assert.ok(decisions.some(decision=>decision.id===fact.id&&(decision.action==='add'||decision.action==='modify')));
  assert.deepEqual(delta.nodes.remove,[],'Current requests preserve all existing node identities');
  decisionsSeen.push(...decisions.map(item=>item.action));calls.push(c.scope.layer+':'+c.scope.file);
  return {decisions,graph:delta,...(origin===null?{}:{originId:origin.id,originResolution:{action:decisions.length===0?'retain':'modify'}})};
}
function artifactFor(delivery){
  if(delivery.target_file==='src/greeting.mjs')return (round===1?'import {oldGreeting} from "./obsolete.mjs";\n':'')+'export function greet(name){if(typeof name!=="string")throw Object.assign(new TypeError("string required"),{code:"USAGE_ERROR"});if(name==="closed")throw Object.assign(Error("closed"),{code:"PHASE_NOT_OPEN"});if(name==="unavailable")throw Object.assign(Error("unavailable"),{code:"GREETING_UNAVAILABLE"});return '+JSON.stringify(round===1?'Hello, ':'Welcome, ')+'+'+(round===1?'oldGreeting(name).slice(4)':'name')+'+"!";}\n';
  if(delivery.target_file==='src/obsolete.mjs')return 'export function oldGreeting(name){if(typeof name!=="string")throw Object.assign(new TypeError("string required"),{code:"USAGE_ERROR"});if(name==="closed")throw Object.assign(Error("closed"),{code:"PHASE_NOT_OPEN"});if(name==="unavailable")throw Object.assign(Error("unavailable"),{code:"GREETING_UNAVAILABLE"});return "old "+name;}\n';
  const isRoot=delivery.target_file.includes('root_module'),expected=round===1?'Hello, Ada!':'Welcome, Ada!',quality=isRoot?'quality_root':'quality_leaf';
  const lines=['import test from "node:test";','import assert from "node:assert/strict";','import fs from "node:fs";','import {fileURLToPath} from "node:url";','import * as api from "../src/greeting.mjs";',
    'const greetingFile=fileURLToPath(new URL("../src/greeting.mjs",import.meta.url)),legacyFile=fileURLToPath(new URL("../src/obsolete.mjs",import.meta.url));',
    'function expectCode(call,code){assert.throws(call,{code});}',
    'function expectExports(value,names){assert.deepEqual(Object.keys(value).sort(),[...names].sort());}',
    'function greetingContract(){expectExports(api,["greet"]);assert.equal(api.greet("Ada"),'+JSON.stringify(expected)+');assert.equal(typeof api.greet("Ada"),"string");assert.ok(api.greet("Ada").endsWith("!"));expectCode(()=>api.greet(42),"USAGE_ERROR");expectCode(()=>api.greet("closed"),"PHASE_NOT_OPEN");expectCode(()=>api.greet("unavailable"),"GREETING_UNAVAILABLE");}',
    round===1?'async function legacyContract(){assert.equal(fs.existsSync(legacyFile),true);const old=await import("../src/obsolete.mjs");expectExports(old,["oldGreeting"]);assert.equal(old.oldGreeting("Ada"),"old Ada");expectCode(()=>old.oldGreeting(42),"USAGE_ERROR");expectCode(()=>old.oldGreeting("closed"),"PHASE_NOT_OPEN");expectCode(()=>old.oldGreeting("unavailable"),"GREETING_UNAVAILABLE");}':'async function legacyContract(){assert.equal(fs.existsSync(legacyFile),false,"Retired artifact must actually be absent");}',
    'test('+JSON.stringify(quality)+',()=>{expectExports({greet(){}},["greet"]);assert.throws(()=>expectExports({},["greet"]),{code:"ERR_ASSERTION"});assert.throws(()=>expectExports({greet(){},extra(){}},["greet"]),{code:"ERR_ASSERTION"});expectCode(()=>{throw Object.assign(Error("known"),{code:"USAGE_ERROR"});},"USAGE_ERROR");assert.throws(()=>expectCode(()=>{},"USAGE_ERROR"),{code:"ERR_ASSERTION"});assert.throws(()=>expectCode(()=>{throw Object.assign(Error("wrong"),{code:"OTHER"});},"USAGE_ERROR"),{code:"ERR_ASSERTION"});});',
    'test('+JSON.stringify(isRoot?'module_root':'module_leaf')+',async()=>{greetingContract();await legacyContract();});'];
  const independent=isRoot?'module_root_independent':'module_leaf_independent';
  lines.push('test('+JSON.stringify(independent)+',async()=>{const before=fs.readFileSync(greetingFile);greetingContract();await legacyContract();assert.deepEqual(fs.readFileSync(greetingFile),before);});');
  if(!isRoot){
    const prefix=round===1?'Hello, ':'Welcome, ';
    lines.push('test("unit_greeting",()=>greetingContract());',
      'test("unit_greeting_values",()=>{assert.equal(api.greet(""),'+JSON.stringify(prefix+'!')+');assert.equal(api.greet(" 雪 🧪 "),'+JSON.stringify(prefix+' 雪 🧪 !')+');});');
    if(round===1)lines.push('test("unit_obsolete",async()=>legacyContract());');
  }
  return lines.join('\n')+'\n';
}
function runCommand(run){const owners={quality_root:rootTest,quality_leaf:leafTest,unit_greeting:leafTest,unit_greeting_values:leafTest,unit_obsolete:leafTest,module_root:rootTest,module_leaf:leafTest,module_leaf_independent:leafTest,module_root_independent:rootTest};assert.equal(run.test_tdd_root,owners[run.id],'Every required run selects its real test artifact');assert.ok(round===1||run.id!=='unit_obsolete','Retired unit has no current run');const target=targets[run.test_tdd_root];assert.ok(target);return '"'+process.execPath+'" --test --test-name-pattern="^'+run.id+'$" "'+target+'"';}
const host={
  async propose(context,selection){assert.ok(context.context_token);assert.ok(context.evolution);assert.equal(typeof host.readGraph,'function','All business reads require the actual CLI transport');const result=await host.readGraph(context.version);assert.equal(result.ok,true,JSON.stringify(result));return draft(context,result.data,selection);},
  async modules(){return [{id:root,parent:prd},{id:leaf,parentSplit:root+':engine',childRootId:leaf}];},
  async tdds(){const tasks=[{id:rootTest,parent:root+':TEST'},{id:leafTest,parent:leaf+':TEST'},{id:greet,parent:leaf+':greeting'},{id:obsolete,parent:leaf+':obsolete'}];return tasks;},
  async review(context){return reviewFixtureInterfaces(context);},
  async generate(delivery,text=delivery.content){assert.equal(Buffer.byteLength(delivery.content),delivery.bytes);assert.equal(createHash('sha256').update(delivery.content).digest('hex'),delivery.sha256);assert.ok(text.includes(delivery.tdd_root));assert.ok(text.includes('[PRD]-product'));fs.mkdirSync(path.dirname(delivery.target_file),{recursive:true});fs.writeFileSync(delivery.target_file,artifactFor(delivery));delivered.push({root:delivery.tdd_root,token:delivery.generation_token,target:delivery.target_file});},
  async removeTarget(delivery){assert.equal(delivery.artifact_action,'delete');assert.equal(delivery.target_file,'src/obsolete.mjs');assert.equal(createHash('sha256').update(fs.readFileSync(delivery.target_file)).digest('hex'),delivery.before_artifact_sha256);fs.unlinkSync(delivery.target_file);calls.push('deleted:'+delivery.target_file);}
};
`;

const CLI_CURRENT_FLOW_CONTROLLER = String.raw`
import {spawnSync} from 'node:child_process';
const configuration=JSON.parse(process.argv[2]);
assert.equal(typeof configuration.bin,'string');
const {createCoreApi}=await import('ait-core');
const nodeCore=createCoreApi();
assert.equal(typeof configuration.control,'string');
const control=fs.realpathSync(configuration.control);
assert.equal(control,path.resolve(configuration.control));
assert.ok(fs.lstatSync(control).isDirectory()&&!fs.lstatSync(control).isSymbolicLink());
const relativeControl=path.relative(process.cwd(),control);
assert.ok(path.isAbsolute(relativeControl)||relativeControl==='..'||relativeControl.startsWith('..'+path.sep));
let ordinal=0,carrier=0;
const rawCalls=[],bundleDirectories=[];
const save=value=>{const file=path.join(control,'carrier-'+String(++carrier).padStart(6,'0')+'.json');fs.writeFileSync(file,JSON.stringify(value),{flag:'wx',mode:0o600});return file;};
const unwrap=result=>{assert.equal(result.ok,true,JSON.stringify(result));return result.data;};
const noAdvice=data=>{for(const key of ['next_action','next_call','required_next_call'])assert.equal(Object.hasOwn(data,key),false);};
async function call(method,input){
  const number=String(++ordinal).padStart(6,'0');
  let argv=[];const optional=(flag,value)=>{if(value!==undefined)argv.push(flag,String(value));};
  if(method==='raw.cli')argv=input.argv;
  else if(method==='project.init')argv=['init','--name','product'];
  else if(method==='version.create')argv=['version','create',input.version];
  else if(method==='version.status')argv=['version','status',input.version];
  else if(method==='version.inspect')argv=['version','status',input.version,'--inspect'];
  else if(method==='version.confirm'||method==='version.merge')argv=['version',method.split('.')[1],input.version];
  else if(method==='version.revert'){argv=['version','revert',input.version];if(input.preview)argv.push('--preview');if(input.confirm)argv.push('--confirm');if(input.rollback)argv.push('--rollback-file',save(input.rollback));optional('--expected-fingerprint',input.expectedFingerprint);}
  else if(method==='governance.getPolicy')argv=['version','status','--capabilities'];
  else if(method==='graph.export'){argv=['specgraph','export'];optional('--version',input.version);if(input.includePendingOrigins===true)argv.push('--include-pending-origins');}
  else if(method==='fsd.decompose'){argv=['fsd','decompose',input.parentSplit,input.childRootId,'--evolution-file',save(input.evolution)];optional('--file',input.file);optional('--context-token',input.contextToken);}
  else if(/^(prd|fsd|tdd)\.create$/.test(method)){argv=[method.split('.')[0],'create',input.id,'--evolution-file',save(input.evolution)];optional('--parent',input.parent);optional('--file',input.file);optional('--context-token',input.contextToken);}
  else if(/^(prd|fsd|tdd)\.confirm$/.test(method)){argv=[method.split('.')[0],'confirm'];if(input?.reviewContext)argv.push('--review-context');if(input?.review)argv.push('--review-file',save(input.review));}
  else if(method==='delivery.prepare'){argv=['codegen','prepare',input.tddRootId,'--version',input.version];optional('--content-mode',input.contentMode);}
  else if(method==='generation.registerReceipt')argv=['codegen','receipt','--generation-token',input.generationToken];
  else if(method==='generation.verifyReceipts')argv=['codegen','verify','--version',input.version];
  else if(method==='acceptance.set')argv=['acceptance','set',input.command,...(input.plan===undefined?[]:['--plan-file',save(input.plan)])];
  else if(method==='acceptance.run'||method==='acceptance.show')argv=['acceptance',method.split('.')[1]];
  else if(method==='state.get')argv=['state','--format','json'];
  else throw Error('Basic CLI controller has no declared mapping: '+method);
  fs.writeFileSync(path.join(control,number+'-request.json'),JSON.stringify({project_root:process.cwd(),method,argv,input_present:input!==undefined,...(input===undefined?{}:{input})},null,2)+'\n',{flag:'wx',mode:0o600});
  const executed=spawnSync(process.execPath,[configuration.bin,...argv],{cwd:process.cwd(),env:process.env,encoding:'utf8',windowsHide:true,timeout:120000,maxBuffer:16*1024*1024,stdio:['ignore','pipe','pipe']});
  fs.writeFileSync(path.join(control,number+'-process.json'),JSON.stringify({status:executed.status,signal:executed.signal,error:executed.error===undefined?null:{name:executed.error.name,message:executed.error.message},stdout:executed.stdout,stderr:executed.stderr},null,2)+'\n',{flag:'wx',mode:0o600});
  assert.equal(executed.error,undefined,executed.stderr);assert.equal(executed.signal,null,executed.stderr);
  const rows=executed.stdout.split(/\r?\n/).filter(line=>line.trim().length>0);
  assert.equal(rows.length,1,executed.stdout+'\n'+executed.stderr);
  const result=JSON.parse(rows[0]);
  assert.equal(typeof result.ok,'boolean');assert.equal(executed.status,result.ok?0:1,executed.stderr);
  assert.deepEqual(Object.keys(result).sort(),result.ok?['data','ok']:Object.hasOwn(result,'details')?['code','details','error','ok']:['code','error','ok']);
  if(result.ok)noAdvice(result.data);
  fs.writeFileSync(path.join(control,number+'-result.json'),JSON.stringify(result,null,2)+'\n',{flag:'wx',mode:0o600});
  rawCalls.push({method,ok:result.ok,exit:executed.status});return result;
}
const run=async(method,input)=>unwrap(await call(method,input));
host.readGraph=version=>call('graph.export',{version,includePendingOrigins:true});
function tree(directory){
  const output={};if(!fs.existsSync(directory))return output;
  function walk(current){for(const entry of fs.readdirSync(current,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name))){
    assert.equal(entry.isSymbolicLink(),false);const full=path.join(current,entry.name);
    if(entry.isDirectory()){if(entry.name!=='.git')walk(full);}else output[path.relative(directory,full).replaceAll('\\','/')]=createHash('sha256').update(fs.readFileSync(full)).digest('hex');}}
  walk(directory);return output;
}
function restoreRanges(texts,refs){
  assert.ok(Array.isArray(texts)&&Array.isArray(refs)&&refs.length>0);
  const encoded=texts.map(text=>{assert.equal(typeof text,'string');return Buffer.from(text,'utf8');});
  return refs.map(({text_index,start_byte,end_byte})=>{
    assert.ok(Number.isSafeInteger(text_index)&&text_index>=0&&text_index<encoded.length);
    const text=encoded[text_index];
    assert.ok(Number.isSafeInteger(start_byte)&&Number.isSafeInteger(end_byte)&&start_byte>=0&&start_byte<=end_byte&&end_byte<=text.length);
    const boundary=offset=>offset===text.length||(text[offset]&0xc0)!==0x80;
    assert.ok(boundary(start_byte)&&boundary(end_byte),'Both range endpoints must be UTF-8 character boundaries');
    const bytes=text.subarray(start_byte,end_byte),decoded=bytes.toString('utf8');
    assert.deepEqual(Buffer.from(decoded,'utf8'),bytes);
    return decoded;
  }).join('');
}
function expandDiscussion(reference){
  const {mode,texts,background_refs,evolution,...identity}=reference;
  assert.equal(mode,'discussion-context-references');
  const restore=ref=>restoreRanges(texts,[ref]);
  const {sources,upstream_changes,...facts}=evolution;
  const restored=sources.map(({content_ref,...fields})=>{
    assert.equal(Object.hasOwn(fields,'content'),false);
    return {...fields,content:restore(content_ref)};
  });
  const upstream=upstream_changes===undefined?{}:{upstream_changes:upstream_changes.map(({before_ref,after_ref,...fields})=>{
    assert.equal(Object.hasOwn(fields,'before')||Object.hasOwn(fields,'after'),false);
    return {...fields,before:before_ref===null?null:restore(before_ref),after:after_ref===null?null:restore(after_ref)};
  })};
  return {...identity,mode:'discussion-context',background:restoreRanges(texts,background_refs),evolution:{...facts,sources:restored,...upstream}};
}
function requireGraphUris(value,version){
  for(const node of value.specs)assert.equal(node.uri,'spec:'+node.type+':'+version+':'+node.chunk_id);
  const unique=new Set(value.specs.map(node=>node.uri));
  assert.equal(unique.size,value.specs.length);
  for(const {src,dst} of value.edges)assert.ok(unique.has(src)&&unique.has(dst));
}
function git(directory,args){const result=spawnSync('git',['--no-optional-locks',...args],{cwd:directory,encoding:'utf8',windowsHide:true,env:process.env,stdio:['ignore','pipe','pipe']});assert.equal(result.error,undefined);assert.equal(result.status,0,result.stderr);return result.stdout.trim();}
const docs=()=>tree(path.resolve('project-docs'));
const heads=()=>[process.cwd(),path.resolve('project-docs')].map(directory=>git(directory,['rev-parse','HEAD']));
const request='建立完整可测试问候与旧能力；保留中文、空格和逐层真实验收。';
async function write(layer,task,userRequest){
  const decompose=task.parentSplit!==undefined,method=decompose?'fsd.decompose':layer+'.create';
  const intent={...(decompose?{parentSplit:task.parentSplit,childRootId:task.childRootId}:{id:task.id,...(task.parent===undefined?{}:{parent:task.parent})}),...(task.file===undefined?{}:{file:task.file})};
  const context=await run(method,{...intent,evolution:{protocol:'spec-evolution/1',kind:'analyze',...(layer==='prd'?{userRequest}: {})}});
  assert.equal(context.mode,'discussion-context');assert.equal(context.evolution.original_request,userRequest);
  assert.ok(context.evolution.sources.length>0||layer==='prd');
  const proposal=await host.propose(context);
  const result=await run(method,{...intent,contextToken:context.context_token,evolution:{protocol:'spec-evolution/1',kind:'apply',...(layer==='prd'?{userRequest}:{}),...proposal}});
  assert.equal(result.mode,'written');assert.equal(result.evolution.protocol,'spec-evolution/1');
  return result;
}
async function reviewCurrentTestPending(layer,version,userRequest){
  const initial=await run('version.inspect',{version});assert.ok(initial.evolution);
  const files=new Map(initial.evolution.pending.filter(item=>item.layer===layer).map(item=>[item.file,item]));
  const reviewed=[];
  for(const pending of files.values()){
    const latest=await run('version.inspect',{version});if(!latest.evolution.pending.some(item=>item.layer===layer&&item.file===pending.file))continue;
    const beforeGraph=await run('graph.export',{version,includePendingOrigins:true}),beforeFacts=graphFacts(beforeGraph);
    const rootFact=beforeFacts.facts.get(pending.root_id);assert.ok(rootFact&&rootFact.file===pending.file&&rootFact.role==='root'&&rootFact.layer===layer,'Pending sources require explicit genuine source selection');
    const intent={id:pending.root_id,file:pending.file},context=await run(layer+'.create',{...intent,evolution:{protocol:'spec-evolution/1',kind:'analyze'}});
    assert.equal(context.evolution.original_request,userRequest);
    const currentDocument=discussion=>{
      const documents=discussion.evolution.sources.filter(item=>item.view==='current'&&item.state==='active'&&item.file===pending.file&&item.projection==='document');
      assert.equal(documents.length,1,'The complete current TEST document remains readable');
      const {hash,content,covered_chunks}=documents[0];
      assert.equal(createHash('sha256').update(content).digest('hex'),hash);
      return {hash,content,covered_chunks};
    };
    const originalCurrent=currentDocument(context);
    if(pending.root_id===leafTest){
      const existingTest=leafTest+':TEST';
      assert.equal(beforeFacts.facts.get(existingTest)?.role,'test');
      assert.ok(originalCurrent.covered_chunks.some(chunk=>chunk.id===existingTest));
      assert.equal(context.evolution.required_decisions.some(item=>item.id===existingTest),false,'The existing TEST is outside this sparse decision set');
    }
    const proposal=await host.propose(context);assert.deepEqual(proposal.decisions,[],'Fresh TEST review omits unchanged decisions');
    assert.equal(canonicalFact(proposal.graph),canonicalFact(graph()),'Fresh TEST review cannot invent graph design');
    const applied=await run(layer+'.create',{...intent,contextToken:context.context_token,evolution:{protocol:'spec-evolution/1',kind:'apply',...proposal}});
    assert.equal(applied.mode,'written');assert.deepEqual(applied.evolution.decisions,[]);
    const afterGraph=await run('graph.export',{version,includePendingOrigins:true});assert.deepEqual(graphFacts(afterGraph),beforeFacts);
    const afterContext=await run(layer+'.create',{...intent,evolution:{protocol:'spec-evolution/1',kind:'analyze'}});
    assert.deepEqual(currentDocument(afterContext),originalCurrent);
    reviewed.push({id:pending.root_id,file:pending.file});
  }
  const final=await run('version.inspect',{version});assert.equal(final.evolution.pending.filter(item=>item.layer===layer).length,0);
  assert.equal((final.pending_origins??[]).filter(item=>item.layer===layer).length,0);
  return reviewed;
}
assert.equal((await run('project.init',{})).project_model,'spec-evolution/1');
const policy=await run('governance.getPolicy');assert.equal(policy.capabilities.spec_evolution,1);
const version='v0.1';
assert.equal((await run('version.create',{version})).graph_schema,'ait-specgraph/1');
assert.equal((await run('version.status',{version})).graph_schema,'ait-specgraph/1');
const prdResult=await write('prd',{id:prd},request);
assert.deepEqual(prdResult.evolution.decisions,[prd,prd+':greeting',prd+':obsolete'].map(id=>({id,action:'add'})));
await run('prd.confirm');
for(const task of await host.modules(prdResult))await write('fsd',task,request);
await reviewCurrentTestPending('fsd',version,request);
const review=await run('fsd.confirm',{reviewContext:true}),submission=await host.review(review);
assert.equal(submission.items.length,review.targets.length);assert.ok(submission.items.length>0);
assert.ok(submission.items.every(item=>item.checks.length===12&&item.checks.every(check=>check.verdict==='supported')&&item.scenarios.length===5));
await run('fsd.confirm',{review:submission});
const tasks=await host.tdds();assert.equal(new Set(tasks.map(task=>task.id)).size,tasks.length);
for(const task of tasks)await write('tdd',task,request);
const reviewed=await reviewCurrentTestPending('tdd',version,request);await run('tdd.confirm');
const uniqueRoots=[...new Set([...tasks.map(task=>task.id),...reviewed.map(task=>task.id)])];
assert.deepEqual([...uniqueRoots].sort(),[rootTest,leafTest,greet,obsolete].sort());
function checkedFileDelivery(delivery,id){
  assert.equal(Object.hasOwn(delivery,'content'),false);
  assert.equal(delivery.version,version);assert.equal(delivery.tdd_root,id);assert.equal(delivery.target_file,targets[id]);
  for(const field of ['owner_chunk_id','owner_file','owner_kind'])assert.equal(Object.hasOwn(delivery,field),false);
  assert.equal(delivery.source_file,path.resolve('project-docs','versions',version,fileOf(id)));assert.ok(delivery.generation_token);
  assert.ok(path.isAbsolute(delivery.bundle_path));
  bundleDirectories.push(path.dirname(delivery.bundle_path));
  const bytes=fs.readFileSync(delivery.bundle_path),text=bytes.toString('utf8');
  assert.equal(bytes.length,delivery.bytes);assert.equal(createHash('sha256').update(bytes).digest('hex'),delivery.sha256);
  assert.deepEqual(Buffer.from(text,'utf8'),bytes);
  return text;
}
const prepareArgv=['codegen','prepare',greet,'--version',version];
const preparedProject=tree(process.cwd()),preparedTemp=tree(configuration.bundleRoot);
for(const argv of [
  [...prepareArgv,'--content-mode','unknown'],
  [...prepareArgv,'--content-mode'],
  [...prepareArgv,'--content-mode','inline','--content-mode=references'],
  ['codegen','verify','--version',version,'--content-mode','references'],
]){
  const rejected=await call('raw.cli',{argv});
  assert.equal(rejected.ok,false);assert.equal(rejected.code,'USAGE_ERROR');
  assert.deepEqual(tree(process.cwd()),preparedProject);assert.deepEqual(tree(configuration.bundleRoot),preparedTemp);
}
let previousGenerationToken;
for(const id of uniqueRoots){
  const input={tddRootId:id,version};
  let delivery=await run('delivery.prepare',input),content=checkedFileDelivery(delivery,id),text=content;
  if(id===greet){
    assert.equal(checkedFileDelivery(await run('delivery.prepare',{...input,contentMode:'inline'}),id),text);
    const memory=unwrap(await nodeCore.delivery.prepare({...input,output:'memory',contentMode:'references'}));
    assert.equal(typeof memory.content,'string');assert.equal(Object.hasOwn(memory,'bundle_path'),false);
    assert.equal(memory.tdd_root,id);assert.equal(memory.target_file,targets[id]);
    assert.equal(memory.source_file,delivery.source_file);assert.equal(memory.version,version);
    assert.equal(Buffer.byteLength(memory.content,'utf8'),memory.bytes);
    assert.equal(createHash('sha256').update(memory.content,'utf8').digest('hex'),memory.sha256);
    delivery=await run('delivery.prepare',{...input,contentMode:'references'});
    content=checkedFileDelivery(delivery,id);
    assert.equal(content,memory.content);assert.equal(delivery.sha256,memory.sha256);assert.equal(delivery.bytes,memory.bytes);
    const reference=JSON.parse(content);
    assert.deepEqual(Object.keys(reference).sort(),['content_refs','mode','texts']);
    assert.equal(reference.mode,'generation-content-references');
    assert.equal(restoreRanges(reference.texts,reference.content_refs),text);
    assert.equal(fs.existsSync(targets[id]),false);
  }
  assert.ok(text.includes('<!-- @id:'+id+' -->'));assert.ok(text.includes('<!-- @id:'+prd+' -->'));
  assert.match(text,/问候/);
  await host.generate({...delivery,content},text);
  const receipt=await run('generation.registerReceipt',{generationToken:delivery.generation_token});
  if(id===greet)previousGenerationToken=delivery.generation_token;
  assert.equal(receipt.tdd_root,id);assert.equal(receipt.target_file,targets[id]);assert.equal(receipt.artifact_sha256,createHash('sha256').update(fs.readFileSync(delivery.target_file)).digest('hex'));
}
const verified=await run('generation.verifyReceipts',{version});assert.equal(verified.passed,true);assert.deepEqual(verified.findings,[]);
const legacyRollback={kind:'artifacts',tddRootIds:[rootTest]};
const beforeLegacyPreview=tree(process.cwd());
const legacyPreview=await run('version.revert',{version,preview:true,rollback:legacyRollback});
assert.deepEqual(legacyPreview.scope,legacyRollback);
assert.deepEqual(legacyPreview.paths.filter(file=>!file.startsWith('project-docs/.meta/')),[targets[rootTest]]);
assert.deepEqual(legacyPreview,unwrap(await nodeCore.version.revert({version,preview:true,rollback:legacyRollback})));
assert.deepEqual(tree(process.cwd()),beforeLegacyPreview);
const inspection=await run('version.inspect',{version});assert.deepEqual(inspection.evolution.pending,[]);
const required=inspection.acceptance.required_runs;
const expectedRuns=['quality_root','quality_leaf','unit_greeting','unit_greeting_values','unit_obsolete','module_root','module_root_independent','module_leaf','module_leaf_independent'].sort();
assert.deepEqual(required.map(item=>item.id).sort(),expectedRuns);
assert.deepEqual(required.filter(item=>item.test_chunk===root+':TEST').map(item=>item.id).sort(),['module_root','module_root_independent']);
const acceptanceBefore=tree(process.cwd());
const empty=await run('acceptance.show');
assert.equal(empty.command,null);assert.equal(empty.layered.plan,null);assert.equal(empty.layered.plan_fingerprint,null);
assert.equal(empty.layered.complete,false);assert.deepEqual(empty.layered.evidence,[]);
assert.deepEqual(empty.layered.required_runs,required);assert.deepEqual([...empty.layered.uncovered_runs].sort(),expectedRuns);
const noPlan=await call('acceptance.run');assert.equal(noPlan.ok,false);assert.equal(noPlan.code,'ACCEPTANCE_PLAN_REQUIRED');
const unconfirmed=await call('version.confirm',{version});assert.equal(unconfirmed.ok,false);assert.equal(unconfirmed.code,'ACCEPTANCE_PLAN_REQUIRED');
assert.deepEqual(tree(process.cwd()),acceptanceBefore);

const marker=path.join(control,'default-command-executed');
const markerScript=path.join(control,'must-not-execute.cjs');
fs.writeFileSync(markerScript,'require("node:fs").writeFileSync('+JSON.stringify(marker)+',"executed");');
const commandOnly='"'+process.execPath+'" "'+markerScript+'"';
const blankCommand=await call('acceptance.set',{command:'   '});
assert.equal(blankCommand.ok,false);assert.equal(blankCommand.code,'USAGE_ERROR');
assert.deepEqual(tree(process.cwd()),acceptanceBefore);
const configuredWithoutPlan=await run('acceptance.set',{command:commandOnly});
assert.deepEqual(configuredWithoutPlan,{...empty,command:commandOnly});
const configuredBefore=tree(process.cwd());
assert.deepEqual(await run('acceptance.show'),configuredWithoutPlan);
const stillNoPlan=await call('acceptance.run');assert.equal(stillNoPlan.ok,false);assert.equal(stillNoPlan.code,'ACCEPTANCE_PLAN_REQUIRED');
assert.equal(fs.existsSync(marker),false);assert.deepEqual(tree(process.cwd()),configuredBefore);

const runs=required.map(item=>({id:item.id,testChunkId:item.test_chunk,command:runCommand(item),after:item.id==='module_root'?['module_leaf']:[],timeoutMs:20000}));
const valid={command:'node --test',plan:{protocol:'spec-evolution/1',version,runs}};
const incomplete=await call('acceptance.set',{...valid,plan:{...valid.plan,runs:runs.filter(item=>item.id!=='module_root_independent')}});
assert.equal(incomplete.ok,false);assert.equal(incomplete.code,'ACCEPTANCE_PLAN_INVALID');
assert.deepEqual(tree(process.cwd()),configuredBefore);
const signalSupported=process.platform!=='win32';
const signalCheck=signalSupported?{checked:true,signal:'SIGTERM'}:{checked:false,reason:'The POSIX shell signal fixture requires /bin/sh. Windows uses cmd.exe.'};
const failing={command:valid.command,plan:{...valid.plan,runs:runs.map(item=>{
  if(item.id==='unit_greeting')return {...item,command:'"'+process.execPath+'" -e "process.exit(7)"'};
  if(signalSupported&&item.id==='quality_root')return {...item,command:'kill -TERM $$'};
  return item;
})}};
await run('acceptance.set',failing);
const businessFalse=await call('acceptance.run');
assert.equal(businessFalse.ok,true);assert.equal(rawCalls.at(-1).exit,0);
assert.equal(businessFalse.data.ran,true);assert.equal(businessFalse.data.passed,false);assert.equal(businessFalse.data.exitCode,7);
const failureEvidence=businessFalse.data.layered.evidence;
assert.deepEqual(failureEvidence.map(item=>item.run_id).sort(),expectedRuns);
assert.equal(businessFalse.data.layered.complete,false);
for(const item of failureEvidence)assert.equal(item.log_ref,null);
const failedUnit=failureEvidence.find(item=>item.run_id==='unit_greeting');
assert.equal(failedUnit.status,'failed');assert.equal(failedUnit.exit_code,7);assert.equal(failedUnit.signal,null);
assert.match(failedUnit.reason,/7/);assert.ok(failedUnit.started_at&&failedUnit.finished_at);
const blockedRoot=failureEvidence.find(item=>item.run_id==='module_root');
assert.equal(blockedRoot.status,'not_run');assert.equal(blockedRoot.exit_code,null);assert.equal(blockedRoot.signal,null);
assert.equal(blockedRoot.started_at,null);assert.equal(blockedRoot.finished_at,null);assert.match(blockedRoot.reason,/prerequisite/i);
if(signalSupported){
  const signaled=failureEvidence.find(item=>item.run_id==='quality_root');
  assert.equal(signaled.status,'failed');assert.equal(signaled.exit_code,null);assert.equal(signaled.signal,'SIGTERM');
  assert.match(signaled.reason,/SIGTERM/);assert.ok(signaled.started_at&&signaled.finished_at);
}
const failedConfirmation=await call('version.confirm',{version});
assert.equal(failedConfirmation.ok,false);assert.equal(failedConfirmation.code,'ACCEPTANCE_FAILED');
assert.equal((await run('version.inspect',{version})).confirmation.state,'missing');
const blockedMerge=await call('version.merge',{version});
assert.equal(blockedMerge.ok,false);assert.equal(blockedMerge.code,'CONFIRMATION_REQUIRED');

const configured=await run('acceptance.set',valid);
assert.equal(configured.command,valid.command);assert.deepEqual(configured.layered.plan,valid.plan);
const showBefore=tree(process.cwd());
assert.deepEqual(await run('acceptance.show'),configured);assert.deepEqual(tree(process.cwd()),showBefore);
function passedEvidence(outcome){
  assert.equal(outcome.ran,true);assert.equal(outcome.passed,true);assert.equal(outcome.exitCode,0);
  assert.equal(outcome.layered.complete,true);assert.deepEqual(outcome.layered.uncovered_runs,[]);
  const evidence=outcome.layered.evidence;
  assert.deepEqual(evidence.map(item=>item.run_id).sort(),expectedRuns);
  assert.equal(new Set(evidence.map(item=>item.evidence_id)).size,required.length);
  for(const item of evidence){
    assert.equal(item.test_chunk,required.find(run=>run.id===item.run_id).test_chunk);
    assert.equal(item.status,'passed');assert.equal(item.exit_code,0);assert.equal(item.signal,null);
    assert.equal(item.log_ref,null);assert.equal(item.reason,null);
    assert.match(item.source_fingerprint,/^[a-f0-9]{64}$/);assert.ok(item.started_at&&item.finished_at);
  }
  return evidence;
}
const accepted=passedEvidence(await run('acceptance.run'));
const confirmed=await run('version.confirm',{version});assert.equal(confirmed.passed,true);
const confirmedEvidence=passedEvidence(confirmed.acceptance);
const acceptedIds=new Set(accepted.map(item=>item.evidence_id));
assert.ok(confirmedEvidence.every(item=>!acceptedIds.has(item.evidence_id)),'Final confirmation must execute its own complete run set');
const merged=await run('version.merge',{version});assert.equal(merged.git,'committed');assert.equal(merged.version,version);
assert.equal(git(path.resolve('project-docs'),['rev-parse','refs/tags/'+version]),heads()[1]);
const historyBefore=tree(process.cwd());
const historical=await run('version.inspect',{version});assert.equal(historical.confirmation.state,'not_applicable');
assert.equal(historical.acceptance.complete,true);
assert.deepEqual([...historical.acceptance.evidence].sort((a,b)=>a.run_id.localeCompare(b.run_id)),[...confirmedEvidence].sort((a,b)=>a.run_id.localeCompare(b.run_id)));
assert.deepEqual(tree(process.cwd()),historyBefore);
const aHeads=heads(),aGraph=await run('graph.export',{version:'baseline'}),aDocs=tree(path.resolve('project-docs','docs')),aSources=tree(path.resolve('src')),aTests=tree(path.resolve('tests'));
const workingVersion='v0.2';
assert.equal(typeof previousGenerationToken,'string');
const previousReceipt={generationToken:previousGenerationToken};
async function rejectGeneration(method,input,code,nodeCall){
  const projectBefore=tree(process.cwd()),bundlesBefore=tree(configuration.bundleRoot);
  const bundleDirectoriesBefore=fs.readdirSync(configuration.bundleRoot).sort();
  const rejected=await call(method,input);
  assert.equal(rejected.ok,false);assert.equal(rejected.code,code);
  assert.equal(rejected.details.effect,'none');
  assert.deepEqual(rejected,await nodeCall(input));
  assert.deepEqual(tree(process.cwd()),projectBefore);
  assert.deepEqual(tree(configuration.bundleRoot),bundlesBefore);
  assert.deepEqual(fs.readdirSync(configuration.bundleRoot).sort(),bundleDirectoriesBefore);
}
await rejectGeneration('generation.registerReceipt',previousReceipt,'NO_ACTIVE_VERSION',input=>nodeCore.generation.registerReceipt(input));
assert.equal((await run('version.create',{version:workingVersion})).graph_schema,'ait-specgraph/1');
assert.equal((await run('version.status',{version:workingVersion})).graph_schema,'ait-specgraph/1');
await rejectGeneration('delivery.prepare',{tddRootId:greet,version},'PHASE_NOT_OPEN',input=>nodeCore.delivery.prepare({...input,output:'file'}));
await rejectGeneration('generation.registerReceipt',previousReceipt,'TDD_NOT_CONFIRMED',input=>nodeCore.generation.registerReceipt(input));
const inheritedReadBefore=tree(process.cwd());
const inherited=await run('graph.export',{version:workingVersion});
requireGraphUris(inherited,workingVersion);requireGraphUris(aGraph,'baseline');
assert.deepEqual(inherited,unwrap(await nodeCore.graph.export({version:workingVersion})));
assert.deepEqual(await run('graph.export',{}),aGraph);
const inheritedFacts=graphFacts(inherited);
assert.deepEqual(inheritedFacts,graphFacts(aGraph),'The empty working delta inherits the complete merged graph');
assert.ok(inheritedFacts.edges.some(({src,dst,rel})=>src===consumer&&dst===provider&&rel==='depends_on'));
assert.deepEqual(tree(process.cwd()),inheritedReadBefore);
const nextRequest='完整复核既有需求，再修改一个现行需求块，保留其原身份。雪 🧪';
const unchanged=await write('prd',{id:prd},nextRequest);
assert.deepEqual(unchanged.evolution.decisions,[]);assert.deepEqual(unchanged.evolution.staged_deletions,[]);
const intent={id:prd},protocol='spec-evolution/1';
const analyzePrd={protocol,kind:'analyze',userRequest:nextRequest};
const analyze=()=>run('prd.create',{...intent,evolution:analyzePrd});
const analyzeBefore=tree(process.cwd()),analyzeTemp=tree(configuration.bundleRoot);
const context=await analyze(),currentId=prd+':greeting',siblingId=prd+':obsolete';
assert.equal(context.mode,'discussion-context');assert.match(context.background,/问候/);
assert.ok(context.evolution.sources.some(({content})=>content.includes('<!-- @id:'+currentId+' -->')));
const referenced=await run('prd.create',{...intent,evolution:{...analyzePrd,contentMode:'references'}});
assert.deepEqual(expandDiscussion(referenced),context);
for(const rejected of [
  await call('prd.create',{...intent,evolution:{...analyzePrd,contentMode:'unknown'}}),
  await call('raw.cli',{argv:['prd','create',prd,'--evolution-file']}),
  await call('raw.cli',{argv:['prd','create',prd,'--evolution-file',save(analyzePrd),'--content-mode','references']}),
]){assert.equal(rejected.ok,false);assert.equal(rejected.code,'USAGE_ERROR');}
assert.deepEqual(tree(process.cwd()),analyzeBefore);assert.deepEqual(tree(configuration.bundleRoot),analyzeTemp);
const beforeHash=id=>{
  const fact=context.evolution.required_decisions.find(item=>item.id===id);
  assert.ok(fact,'The real discussion must return '+id);
  assert.match(fact.before_hash,/^[a-f0-9]{64}$/);return fact.before_hash;
};
const modify={id:currentId,action:'modify',reason:'只修改当前需求标题，保留其身份',before_hash:beforeHash(currentId),
  content:requirement(currentId,'进一步明确可验证问候')};
const apply=(decisions,changes=graph())=>call('prd.create',{...intent,contextToken:context.context_token,
  evolution:{protocol,kind:'apply',userRequest:nextRequest,decisions,graph:changes}});
const stateBefore=await run('state.get');
const graphBefore=graphFacts(await run('graph.export',{version:'v0.2'}));
assert.deepEqual(graphBefore,graphFacts(aGraph),'Empty apply preserves the complete current graph');
const beforeEdit=tree(process.cwd());
const forbiddenRemoval=graph();forbiddenRemoval.nodes.remove.push(siblingId);
for(const [decisions,changes] of [
  [[{id:currentId,action:'keep',reason:'显式保留',before_hash:beforeHash(currentId)}],graph()],
  [[{id:siblingId,action:'delete',reason:'显式删除',before_hash:beforeHash(siblingId)}],graph()],
  [[modify],forbiddenRemoval],
]){
  const rejected=await apply(decisions,changes);assert.equal(rejected.ok,false);assert.equal(rejected.code,'USAGE_ERROR');
  assert.deepEqual(tree(process.cwd()),beforeEdit);assert.deepEqual(await run('state.get'),stateBefore);
  assert.deepEqual(graphFacts(await run('graph.export',{version:'v0.2'})),graphBefore);
}
const updated=unwrap(await apply([modify]));
assert.equal(updated.mode,'written');assert.deepEqual(updated.evolution.decisions,[{id:currentId,action:'modify'}]);
assert.deepEqual(updated.evolution.staged_deletions,[]);
const revised=await analyze();
const revisedFact=id=>revised.evolution.required_decisions.find(item=>item.id===id);
assert.equal(revisedFact(siblingId).before_hash,beforeHash(siblingId));
assert.equal(revisedFact(currentId).before_hash,createHash('sha256').update(modify.content).digest('hex'));
assert.deepEqual(graphFacts(await run('graph.export',{version:'v0.2'})),graphBefore);
assert.deepEqual((await run('version.inspect',{version})).acceptance,historical.acceptance);

// A graph-only PRD decision uses two genuine endpoints and preserves the inherited baseline.
const graphDelta=graph();graphDelta.add.push({src:currentId,dst:root,rel:'derives'});
const graphWritten=await run('prd.create',{...intent,contextToken:revised.context_token,
  evolution:{protocol,kind:'apply',userRequest:nextRequest,decisions:[],graph:graphDelta}});
assert.deepEqual(graphWritten.evolution.decisions,[]);
const changedReadBefore=tree(process.cwd());
const changedGraph=await run('graph.export',{version:workingVersion});
requireGraphUris(changedGraph,workingVersion);
assert.deepEqual(changedGraph,unwrap(await nodeCore.graph.export({version:workingVersion})));
const changedFacts=graphFacts(changedGraph);
assert.deepEqual(changedFacts.facts,graphBefore.facts);
const sortedEdges=edges=>edges.map(canonicalFact).sort();
assert.deepEqual(sortedEdges(changedFacts.edges),sortedEdges([...graphBefore.edges,...graphDelta.add]));
assert.ok(changedGraph.edges.some(({src,dst,rel})=>src==='spec:prd:'+workingVersion+':'+currentId&&dst==='spec:fsd:'+workingVersion+':'+root&&rel==='derives'));
assert.deepEqual(await run('graph.export',{}),aGraph);
assert.deepEqual(tree(process.cwd()),changedReadBefore);

await run('prd.confirm');
const fsdAnalyze={protocol,kind:'analyze'};
const owningModule={id:root,parent:prd};
const rootDiscussion=await run('fsd.create',{...owningModule,evolution:fsdAnalyze});
function modification(discussion,id,content){
  const source=discussion.evolution.required_decisions.find(item=>item.id===id);
  assert.ok(source,'The discussion must bind the current chunk '+id);
  return {id,action:'modify',reason:'按确认的上游来源更新现行职责',before_hash:source.before_hash,content};
}
const engine=root+':engine';
await run('fsd.create',{...owningModule,contextToken:rootDiscussion.context_token,evolution:{protocol,kind:'apply',
  decisions:[modification(rootDiscussion,engine,fsd(engine,'已复核的问候边界',fixtureInterface('greet')))],graph:graph()}});
const childIntent={parentSplit:engine,childRootId:leaf};
const includeChunkIds=[consumer];
const childAnalyze={...fsdAnalyze,includeChunkIds};
const analyzeChild=()=>run('fsd.decompose',{...childIntent,evolution:childAnalyze});
const readinessBefore=tree(process.cwd());
const waiting=await analyzeChild();
const waitingRefs=await run('fsd.decompose',{...childIntent,evolution:{...childAnalyze,contentMode:'references'}});
assert.ok(waiting.evolution.upstream_changes.some(({before,after})=>before!==null&&after!==null&&before!==after));
assert.deepEqual(expandDiscussion(waitingRefs),waiting);
const target=(discussion,id)=>discussion.evolution.pending.flatMap(item=>item.targets??[]).find(entry=>entry.id===id);
assert.deepEqual(target(waiting,provider)?.blocked_by,[]);assert.equal(target(waiting,provider)?.state,'ready');
assert.deepEqual(target(waiting,consumer)?.blocked_by,[provider]);assert.equal(target(waiting,consumer)?.state,'blocked');
const proposeChild=(discussion,decisions)=>call('fsd.decompose',{...childIntent,contextToken:discussion.context_token,
  evolution:{protocol,kind:'apply',includeChunkIds,decisions,graph:graph()}});
const consumerHashes=new Set(waiting.evolution.sources.filter(item=>item.view==='current'&&item.state==='active')
  .flatMap(item=>item.covered_chunks.filter(chunk=>chunk.id===consumer).map(chunk=>chunk.hash)));
assert.equal(consumerHashes.size,1,'The explicit read returns the current consumer source even while its write is blocked');
const premature=await proposeChild(waiting,[{id:consumer,action:'modify',reason:'用当前来源尝试提交等待提供方的消费者',
  before_hash:[...consumerHashes][0],content:fsd(consumer,'已复核的消费者职责',fixtureInterface('greet'))}]);
assert.equal(premature.ok,false);assert.equal(premature.code,'SPEC_INVALID');
assert.equal(premature.details.effect,'none');
assert.ok(premature.details.issues.some(issue=>issue.chunk_id===consumer&&issue.code==='IMPACT_UNRESOLVED'&&issue.message.includes(provider)));
assert.deepEqual(tree(process.cwd()),readinessBefore);
const acceptedProvider=unwrap(await proposeChild(waiting,[]));
assert.deepEqual(acceptedProvider.evolution.decisions,[]);
const readyBefore=tree(process.cwd()),ready=await analyzeChild();
assert.equal(target(ready,provider),undefined);
assert.equal(target(ready,consumer)?.state,'ready');assert.deepEqual(target(ready,consumer)?.blocked_by,[]);
assert.deepEqual(tree(process.cwd()),readyBefore);
const acceptedConsumer=unwrap(await proposeChild(ready,[]));
assert.deepEqual(acceptedConsumer.evolution.decisions,[]);
const finalReadBefore=tree(process.cwd());
assert.equal(target(await analyzeChild(),consumer),undefined);
assert.deepEqual(graphFacts(await run('graph.export',{version:workingVersion})),changedFacts);
assert.deepEqual(await run('graph.export',{}),aGraph);
assert.deepEqual(tree(process.cwd()),finalReadBefore);
const docsBefore=docs(),preview=await run('version.revert',{version:'v0.2',preview:true});assert.equal(preview.scope.kind,'version');assert.deepEqual(docs(),docsBefore);
const reverted=await run('version.revert',{version:'v0.2',confirm:true,expectedFingerprint:preview.fingerprint});
assert.equal(reverted.mode,'unmerged');assert.equal(reverted.rollback.remote_changed,false);assert.ok(reverted.removed_versions.includes('v0.2'));
assert.deepEqual(heads(),aHeads);assert.deepEqual(await run('graph.export',{version:'baseline'}),aGraph);assert.deepEqual(tree(path.resolve('project-docs','docs')),aDocs);assert.deepEqual(tree(path.resolve('src')),aSources);assert.deepEqual(tree(path.resolve('tests')),aTests);
const absent=await call('version.inspect',{version:'v0.2'});assert.equal(absent.ok,false);assert.equal(absent.code,'VERSION_NOT_FOUND');
const inactive=await call('state.get');assert.equal(inactive.ok,false);assert.equal(inactive.code,'NO_VERSION');
const actualGreeting=await import(pathToFileURL(path.resolve('src/greeting.mjs')).href+'?basic_cli_restored');assert.equal(actualGreeting.greet('Ada'),'Hello, Ada!');
console.log(JSON.stringify({ok:true,data:{channel:'cli',profile:'spec-evolution/1',version,merged:true,requiredRuns:required.length,businessFalseExit:0,signalCheck,discardedVersion:'v0.2',returnedToA:true,finitePendingReview:true,effectiveGraphChecked:true,referenceCarriersChecked:true,siblingReadinessChecked:true,generated:uniqueRoots.map(id=>({tdd_root:id,target_file:targets[id]})),calls:rawCalls.length,bundleDirectories}}));
`;

// One independent current-profile CLI consumer. The embedded planner reuses
// reviewed technical fixture helpers; this file never imports another TEST.
function cliBasicEnvironment(home: string): NodeJS.ProcessEnv {
	const env = { ...process.env };
	for (const key of Object.keys(env)) if (/^GIT_/i.test(key)) delete env[key];
	delete env.AIT_CORPUS_DIRS;
	return { ...env, HOME: home, USERPROFILE: home, APPDATA: path.join(home, "appdata"), LOCALAPPDATA: path.join(home, "localappdata"), XDG_CONFIG_HOME: path.join(home, "xdg"),
		GIT_CONFIG_GLOBAL: path.join(home, "gitconfig"), GIT_CONFIG_SYSTEM: path.join(home, "gitconfig"), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_COUNT: "0",
		GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "", SSH_ASKPASS: "", GIT_AUTHOR_NAME: "CLI consumer", GIT_AUTHOR_EMAIL: "cli@example.invalid",
		GIT_COMMITTER_NAME: "CLI consumer", GIT_COMMITTER_EMAIL: "cli@example.invalid", npm_config_cache: path.join(home, "npm-cache"),
		npm_config_userconfig: path.join(home, "npmrc"), npm_config_globalconfig: path.join(home, "npm-globalrc") };
}

interface InstalledCliRoundPackage {
	roundId: string;
	version: string;
	buildFingerprint: string;
	tarball: string;
	packageRoot: string;
	pack: { filename: string; version: string; integrity: string; files: { path: string }[] };
}

function cliBuildArtifacts(directory: string, relative = ""): string[] {
	return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
		const name = path.posix.join(relative, entry.name);
		if (entry.isDirectory()) return cliBuildArtifacts(path.join(directory, entry.name), name);
		if (!entry.isFile() || !name.endsWith(".ts") || name.endsWith(".d.ts")) return [];
		return [".js", ".d.ts"].map((extension) => "dist/src/" + name.slice(0, -3) + extension);
	});
}

function installedCliRoundPackage(): InstalledCliRoundPackage {
	const roundId = process.env.AIT_ACCEPTANCE_ROUND_ID;
	const directory = process.env.AIT_ACCEPTANCE_PACKAGE_DIR;
	if ((roundId !== undefined || directory !== undefined) && (!roundId || !directory || !path.isAbsolute(directory))) {
		throw new Error("Provide both AIT_ACCEPTANCE_ROUND_ID and an absolute AIT_ACCEPTANCE_PACKAGE_DIR");
	}
	const repo = path.resolve(HERE, "..");
	const readyFile = path.join(directory ?? path.join(repo, "dist", ".ait-acceptance-package"), "package.json");
	if (!fs.existsSync(readyFile)) {
		throw new Error(`Build-backed quality-dependency_lock_tests must publish the acceptance package first: ${readyFile}`);
	}
	const prepared = JSON.parse(fs.readFileSync(readyFile, "utf8")) as InstalledCliRoundPackage;
	const manifest = JSON.parse(fs.readFileSync(path.join(repo, "package.json"), "utf8")) as { name: string; version: string };
	expect(prepared.roundId).toMatch(/\S/u);
	if (roundId !== undefined) expect(prepared.roundId).toBe(roundId);
	expect(prepared.version).toBe(manifest.version);
	expect(prepared.pack.version).toBe(manifest.version);
	expect(prepared.pack.filename).toBe(`${manifest.name}-${manifest.version}.tgz`);
	const fixture = fs.realpathSync(path.dirname(readyFile));
	for (const artifact of [prepared.tarball, prepared.packageRoot]) {
		expect(path.isAbsolute(artifact), artifact).toBe(true);
		const relative = path.relative(fixture, fs.realpathSync(artifact));
		expect(relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative), artifact).toBe(true);
	}
	expect(path.basename(prepared.tarball)).toBe(prepared.pack.filename);
	expect(path.basename(prepared.packageRoot)).toBe(manifest.name);
	expect(fs.lstatSync(prepared.tarball).isFile()).toBe(true);
	expect(fs.lstatSync(prepared.packageRoot).isDirectory()).toBe(true);
	const tarball = fs.readFileSync(prepared.tarball);
	expect(tarball.length).toBeGreaterThan(0);
	expect(prepared.pack.integrity).toBe(`sha512-${createHash("sha512").update(tarball).digest("base64")}`);

	const packaged = new Set(prepared.pack.files.map((file) => file.path));
	const artifacts = cliBuildArtifacts(path.join(repo, "src")).sort();
	for (const [root, label] of [[repo, "current build"], [prepared.packageRoot, "installed package"]] as const) {
		const fingerprint = createHash("sha256");
		for (const artifact of artifacts) {
			expect(packaged.has(artifact), artifact).toBe(true);
			const bytes = fs.readFileSync(path.join(root, artifact));
			fingerprint.update(JSON.stringify([artifact, bytes.length])).update(bytes);
		}
		expect(fingerprint.digest("hex"), label).toBe(prepared.buildFingerprint);
	}
	return prepared;
}

const CLI_MODULE_TIMEOUT_MS = 600_000;
const CLI_MODULE_CLEANUP_RESERVE_MS = 10_000;

interface CliBasicProcessResult {
	status: number | null;
	signal: NodeJS.Signals | null;
	stdout: string;
	stderr: string;
}

function cliBasicProcessOutput(stdout: string, stderr: string): string {
	return `\nstdout:\n${stdout}\nstderr:\n${stderr}`;
}

function cliBasicExitDiagnostic(operation: string, result: CliBasicProcessResult): string {
	const outcome = result.signal === null ? `exit code ${result.status}` : `signal ${result.signal}`;
	return `${operation}: ${outcome}.${cliBasicProcessOutput(result.stdout, result.stderr)}`;
}

async function runCliBasicProcess(
	operation: string,
	executable: string,
	args: readonly string[],
	cwd: string,
	env: NodeJS.ProcessEnv,
	deadline: number,
	limitMs = Infinity,
): Promise<CliBasicProcessResult> {
	const startedAt = performance.now();
	const timeoutMs = Math.min(Math.floor(deadline - startedAt), limitMs);
	if (timeoutMs <= 0) throw new Error(`${operation} timed out before launch: CLI module budget exhausted.`);
	const stepDeadline = startedAt + timeoutMs;

	return new Promise((resolve, reject) => {
		let stdout = "", stderr = "";
		const processError = (reason: string, cause?: unknown) =>
			new Error(`${operation} ${reason}.${cliBasicProcessOutput(stdout, stderr)}`, { cause });
		let child: ChildProcessByStdio<null, Readable, Readable>;
		try {
			child = spawn(executable, args, { cwd, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
		} catch (cause) {
			reject(processError(`failed to start: ${String(cause)}`, cause));
			return;
		}
		child.stdout.setEncoding("utf8");
		child.stderr.setEncoding("utf8");
		child.stdout.on("data", (value: string) => { stdout += value; });
		child.stderr.on("data", (value: string) => { stderr += value; });

		let timedOut = false;
		let childError: Error | undefined;
		const timeoutError = () => processError(`timed out after its ${timeoutMs} ms budget`, childError);
		const timer = setTimeout(() => {
			timedOut = true;
			child.kill("SIGKILL");
		}, Math.max(0, Math.floor(stepDeadline - performance.now())));
		child.once("error", (error) => { childError = error; });
		child.once("close", (status, signal) => {
			clearTimeout(timer);
			if (childError !== undefined && child.pid === undefined) {
				reject(processError(`failed to start: ${String(childError)}`, childError));
			} else if (timedOut) {
				reject(timeoutError());
			} else if (childError !== undefined) {
				reject(processError(`failed: ${String(childError)}`, childError));
			} else {
				resolve({ status, signal, stdout, stderr });
			}
		});
	});
}

describe("module_api_cli_cli_tests", () => {
	it("delivers ordinary, unit and module files by their /2 graph owners and previews just the unit file", async () => {
		const startedAt = cliModuleStartedAt ??= performance.now();
		const deadline = Math.min(startedAt + CLI_MODULE_TIMEOUT_MS, performance.now() + 90_000) - CLI_MODULE_CLEANUP_RESERVE_MS;
		ensureCompiledInputs();
		const project = fs.realpathSync(mkTmp()), home = mkTmp(), carriers = mkTmp(), bundleRoot = mkTmp();
		const env = { ...cliBasicEnvironment(home), TMPDIR: bundleRoot, TMP: bundleRoot, TEMP: bundleRoot };
		fs.writeFileSync(path.join(home, "gitconfig"), "[user]\n\tname = Direct CLI fixture\n\temail = cli-direct@example.invalid\n");
		let inputNumber = 0;
		const save = (value: object): string => {
			const file = path.join(carriers, "输入 " + ++inputNumber + ".json");
			fs.writeFileSync(file, JSON.stringify(value), "utf8");
			return file;
		};
		const cli = async (argv: string[], exit = 0): Promise<CoreResult> => {
			const operation = argv.slice(0, 2).join(" ");
			const result = await runCliBasicProcess(operation, NODE_EXE, [BIN_PATH, ...argv], project, env, deadline, 30_000);
			expect(result.signal, cliBasicExitDiagnostic(operation, result)).toBeNull();
			expect(result.status, cliBasicExitDiagnostic(operation, result)).toBe(exit);
			const parsed = parseSingleJson(result.stdout);
			expect(parsed.ok).toBe(exit === 0);
			if (argv[0] === "codegen") parseProgress(result.stderr);
			return parsed;
		};
		const run = async (argv: string[]): Promise<SuccessData> => successData(await cli(argv));
		const version = "v0.1", protocol = "spec-evolution/1";
		const prdRoot = "[PRD]-direct_cli", fsdRoot = "[FSD]-direct_cli", tddRoot = "[TDD]-direct_greeting";
		const responsibility = fsdRoot + ":greeting", moduleTest = fsdRoot + ":TEST", unitTest = tddRoot + ":TEST";
		const prdFile = "prd/" + prdRoot + ".md", fsdFile = "fsd/" + fsdRoot + ".md", tddFile = "tdd/" + tddRoot + ".md";
		const target = "src/direct_greeting.mjs", unitTarget = "tests/direct_unit.test.mjs", moduleTarget = "tests/direct_module.test.mjs";
		const request = "建立可独立验收的问候功能\n保留原输入及非 ASCII 字节 雪 🧪";
		const rejectPrepare = async (code: string, selectedVersion?: string): Promise<void> => {
			const before = digestTree(project);
			const selection = selectedVersion === undefined ? [] : ["--version", selectedVersion];
			const result = await cli(["codegen", "prepare", tddRoot, ...selection], 1);
			expect(result).toMatchObject({ ok: false, code, details: { effect: "none" } });
			const versionOption = selectedVersion === undefined ? {} : { version: selectedVersion };
			expect(result).toEqual(await apiIn(project, (core) => core.delivery.prepare({
				ownerChunkId: tddRoot, ...versionOption, output: "file",
			})));
			expect(digestTree(project)).toEqual(before);
			expect(fs.readdirSync(bundleRoot)).toEqual([]);
		};
		const spec = (id: string, title: string, body: string): string =>
			["<!-- @id:" + id + " -->", "## " + title, "", body, ""].join("\n");
		const graph = (): GraphChanges => ({ nodes: { set: [], remove: [] }, add: [], remove: [], artifacts: { set: [], remove: [] },
			tests: { set: [], remove: [] }, interfaces: { set: [], remove: [] }, uses: { set: [], remove: [] } });
		const node = (id: string, file: string, layer: "prd" | "fsd" | "tdd", containing_chunk: string | null,
			role: GraphChanges["nodes"]["set"][number]["role"]) => ({ id, file, layer, containing_chunk, role });
		const add = (id: string, file: string, after_chunk: string | null, content: string): Decision =>
			({ id, action: "add", reason: "首次建立本文件的业务规格与验收判据", placement: { file, after_chunk }, content });
		const apply = async (argv: string[], decisions: Decision[], changes: GraphChanges, userRequest?: string): Promise<void> => {
			const source = userRequest === undefined ? {} : { userRequest };
			const context = await run([...argv, "--evolution-file", save({ protocol, kind: "analyze", ...source })]);
			expect(context).toMatchObject({ mode: "discussion-context", version, context_token: expect.any(String),
				evolution: { original_request: request } });
			const result = await run([...argv, "--context-token", String(context.context_token), "--evolution-file",
				save({ protocol, kind: "apply", ...source, decisions, graph: changes })]);
			expect(result).toMatchObject({ mode: "written", evolution: { decisions: decisions.map(({ id, action }) => ({ id, action })) } });
		};

		expect(await run(["init", "--name", "direct_cli"])).toMatchObject({ project_model: protocol, specification_state: "empty" });
		expect(await run(["version", "status", "--capabilities"])).toMatchObject({ capabilities: { direct_test_artifacts: 1 } });
		await rejectPrepare("NO_ACTIVE_VERSION");
		expect(await run(["version", "create", version])).toMatchObject({ version, graph_schema: "ait-specgraph/2" });
		const prdGraph = graph();
		const requirement = prdRoot + ":greeting";
		prdGraph.nodes.set = [node(prdRoot, prdFile, "prd", null, "root"), node(requirement, prdFile, "prd", prdRoot, "responsibility")];
		await apply(["prd", "create", prdRoot], [
			add(prdRoot, prdFile, null, spec(prdRoot, "问候项目", "交付可被逐层验收的问候。")),
			add(requirement, prdFile, prdRoot, spec(requirement, "问候保留姓名", [
				"**用户故事:** 作为调用者，我希望问候保留原姓名，以便验证非 ASCII 输入。", "", "#### 验收标准",
				"1. WHEN 输入雪 THEN 系统 SHALL 返回你好，雪。",
			].join("\n"))),
		], prdGraph, request);
		await run(["prd", "confirm"]);

		const fsdGraph = graph();
		const moduleCoverage: GraphChanges["tests"]["set"][number] = { test_chunk: moduleTest, kind: "module",
			subjects: [responsibility], test_tdd_roots: [], child_tests: [], unit_targets: [],
			runs: [{ id: "direct_module", scenario_chunk: null }] };
		fsdGraph.nodes.set = [node(fsdRoot, fsdFile, "fsd", null, "root"), node(responsibility, fsdFile, "fsd", fsdRoot, "responsibility"),
			node(moduleTest, fsdFile, "fsd", fsdRoot, "test")];
		fsdGraph.add = [{ src: prdRoot, dst: fsdRoot, rel: "derives" }];
		fsdGraph.artifacts.set = [{ owner_chunk: moduleTest, target_file: moduleTarget }];
		fsdGraph.tests.set = [moduleCoverage];
		await apply(["fsd", "create", fsdRoot, "--parent", prdRoot], [
			add(fsdRoot, fsdFile, null, spec(fsdRoot, "问候模块", "模块组合问候并保留原名。\n\n### 对外接口")),
			add(responsibility, fsdFile, fsdRoot, spec(responsibility, "拼接姓名", "将中文问候前缀和原姓名拼接。\n\n### 对外接口")),
			add(moduleTest, fsdFile, responsibility, spec(moduleTest, "TEST 模块验收", "1. 单测通过后在独立进程读取真实制品，核对 Unicode 问候。\n\n### 对外接口")),
		], fsdGraph);
		expect(await run(["fsd", "confirm"])).toMatchObject({ phase: "fsd-confirm" });

		const tddGraph = graph();
		tddGraph.nodes.set = [node(tddRoot, tddFile, "tdd", null, "root"), node(unitTest, tddFile, "tdd", tddRoot, "test")];
		tddGraph.add = [{ src: responsibility, dst: tddRoot, rel: "details" }];
		tddGraph.artifacts.set = [{ owner_chunk: tddRoot, target_file: target }, { owner_chunk: unitTest, target_file: unitTarget }];
		tddGraph.tests.set = [{ test_chunk: unitTest, kind: "unit", subjects: [tddRoot], test_tdd_roots: [], child_tests: [], unit_targets: [],
			runs: [{ id: "direct_unit", scenario_chunk: null }] }, { ...moduleCoverage, unit_targets: [unitTest] }];
		await apply(["tdd", "create", tddRoot, "--parent", responsibility], [
			add(tddRoot, tddFile, null, spec(tddRoot, "普通制品设计", "导出 greet。以你好，开头并直接拼接字符串姓名。")),
			add(unitTest, tddFile, tddRoot, spec(unitTest, "TEST 文件单测", "1. 输入 Ada 时返回你好，Ada。")),
		], tddGraph);
		const appliedGraph = await run(["specgraph", "export", "--version", version]) as unknown as SpecGraph;
		const appliedModule = appliedGraph.specs.find(({ chunk_id }) => chunk_id === moduleTest);
		expect(appliedModule).toMatchObject({ file: fsdFile, metadata: {
			artifact_binding: { owner: moduleTest, target: moduleTarget },
			test_coverage: { test: moduleTest, subjects: [responsibility], unitTargets: [unitTest] },
		} });
		await rejectPrepare("TDD_NOT_CONFIRMED", version);
		expect(await run(["tdd", "confirm"])).toMatchObject({ phase: "tdd-confirm" });
		await rejectPrepare("PHASE_NOT_OPEN", "baseline");

		const beforeQueries = digestTree(project);
		const status = await run(["version", "status", version]);
		expect(status).toMatchObject({ version, phase: "tdd-confirm", graph_schema: "ait-specgraph/2" });
		expect(status).toEqual(apiData(await apiIn(project, (core) => core.version.status({ version }))));
		const nodeGraph = apiData(await apiIn(project, (core) => core.graph.export({ version })));
		const exported = await run(["specgraph", "export", "--version", version]) as unknown as typeof nodeGraph;
		expect(exported).toEqual(nodeGraph);
		const uri = (layer: string, id: string) => "spec:" + layer + ":" + version + ":" + id;
		expect(exported.edges.map(({ src, dst, rel }) => ({ src, dst, rel }))).toEqual(expect.arrayContaining([
			{ src: uri("prd", prdRoot), dst: uri("fsd", fsdRoot), rel: "derives" },
			{ src: uri("fsd", responsibility), dst: uri("tdd", tddRoot), rel: "details" },
		]));
		expect(exported.edges).toHaveLength(2);
		expect(digestTree(project)).toEqual(beforeQueries);
		const ownerCases = [
			{ id: tddRoot, kind: "tdd-root", layer: "tdd", role: "root", file: tddFile, parent: null, targetFile: target,
				program: 'export function greet(name) { return "你好，" + name; }\n' },
			{ id: unitTest, kind: "tdd-test", layer: "tdd", role: "test", file: tddFile, parent: tddRoot, targetFile: unitTarget,
				program: 'import assert from "node:assert/strict";\nimport test from "node:test";\nimport {greet} from "../src/direct_greeting.mjs";\ntest("direct_unit", () => assert.equal(greet("Ada"), "你好，Ada"));\n' },
			{ id: moduleTest, kind: "fsd-test", layer: "fsd", role: "test", file: fsdFile, parent: fsdRoot, targetFile: moduleTarget,
				program: 'import assert from "node:assert/strict";\nimport test from "node:test";\nimport {greet} from "../src/direct_greeting.mjs";\ntest("direct_module", () => assert.equal(greet("雪"), "你好，雪"));\n' },
		] as const;
		for (const owner of ownerCases) {
			const found = exported.specs.find(({ uri: actualUri }) => actualUri === uri(owner.layer, owner.id));
			expect(found).toMatchObject({ chunk_id: owner.id, file: owner.file, type: owner.layer,
				metadata: { role: owner.role, containingChunk: owner.parent } });
			expect(found?.metadata.artifact_binding).toEqual({ owner: owner.id, target: owner.targetFile });
			if (found === undefined) throw new Error("Graph export did not contain " + owner.id);
			const identity = { owner_chunk_id: found.chunk_id, owner_file: owner.file, owner_kind: owner.kind, target_file: owner.targetFile };
			const memory = apiData(await apiIn(project, (core) => core.delivery.prepare({ ownerChunkId: found.chunk_id, version })));
			const selection = owner.kind === "tdd-root" ? [] : ["--version", version];
			const pointer = await run(["codegen", "prepare", found.chunk_id, ...selection]) as unknown as DeliveryPointer;
			expect(pointer).toMatchObject({ ...identity, version, source_file: path.join(project, "project-docs", "versions", version, owner.file),
				bytes: memory.bytes, sha256: memory.sha256, generation_token: expect.any(String) });
			expect(memory).toMatchObject(identity);
			expect(pointer).not.toHaveProperty("content");
			if (owner.role === "root") expect(pointer.tdd_root).toBe(owner.id);
			else expect(pointer).not.toHaveProperty("tdd_root");
			const bundlePath = fs.realpathSync(pointer.bundle_path);
			expect(path.dirname(path.dirname(bundlePath))).toBe(fs.realpathSync(bundleRoot));
			expect(path.basename(path.dirname(bundlePath))).toMatch(/^ait-codegen-/);
			const bytes = fs.readFileSync(bundlePath);
			expect(bytes.length).toBe(pointer.bytes);
			expect(createHash("sha256").update(bytes).digest("hex")).toBe(pointer.sha256);
			expect(bytes).toEqual(Buffer.from(memory.content, "utf8"));
			expect(memory.content).toContain("<!-- @id:" + owner.id + " -->");
			if (owner.id === unitTest) expect(memory.content).toContain(ownerCases[0].program.trim());
			const artifact = path.join(project, owner.targetFile);
			expect(fs.existsSync(artifact)).toBe(false);
			fs.mkdirSync(path.dirname(artifact), { recursive: true });
			fs.writeFileSync(artifact, owner.program);
			const artifactHash = createHash("sha256").update(owner.program).digest("hex");
			const receiptArgv = ["codegen", "receipt", "--generation-token", pointer.generation_token];
			const receipt = await run(receiptArgv);
			expect(receipt).toMatchObject({ ...identity, version, bundle_sha256: pointer.sha256, artifact_sha256: artifactHash,
				generated_at: expect.any(String) });
			if (owner.role === "test") expect(receipt).not.toHaveProperty("tdd_root");
			if (owner.id === unitTest) {
				const afterReceipt = digestTree(project);
				const docsGit = path.join(project, "project-docs", ".git");
				const afterReceiptGit = digestTree(docsGit);
				expect(await run(receiptArgv)).toEqual(receipt);
				expect(await apiIn(project, (core) => core.generation.registerReceipt({ generationToken: pointer.generation_token })))
					.toEqual({ ok: true, data: receipt });
				expect(digestTree(project)).toEqual(afterReceipt);
				expect(digestTree(docsGit)).toEqual(afterReceiptGit);

				const second = await run(["codegen", "prepare", found.chunk_id, "--version", version]) as unknown as DeliveryPointer;
				expect(second).toMatchObject({ ...identity, version, generation_token: expect.any(String) });
				expect(second.generation_token).not.toBe(pointer.generation_token);
				const beforeStale = digestTree(project);
				expect(await cli(receiptArgv, 1)).toMatchObject({ ok: false, code: "GENERATION_TOKEN_STALE" });
				expect(digestTree(project)).toEqual(beforeStale);
				const sameBytes = fs.readFileSync(artifact);
				expect(sameBytes).toEqual(Buffer.from(owner.program, "utf8"));
				fs.writeFileSync(artifact, sameBytes);
				// Forward the opaque string from the CLI's JSON response directly to Node.
				const nodeReceipt = apiData(await apiIn(project,
					(core) => core.generation.registerReceipt({ generationToken: second.generation_token })));
				expect(nodeReceipt).toMatchObject({ ...identity, version, bundle_sha256: second.sha256, artifact_sha256: artifactHash });
				expect(nodeReceipt).not.toHaveProperty("tdd_root");
			}
			const generated = apiData(await apiIn(project, (core) => core.generation.status({ version, ownerChunkId: found.chunk_id })));
			expect(generated.items).toEqual([expect.objectContaining({ ...identity, delivery_present: true, receipt_present: true,
				artifact_state: "loaded", artifact_sha256: artifactHash, receipt_artifact_sha256: artifactHash, findings: [] })]);
		}
		const verify = ["codegen", "verify", "--version", version];
		const verified = await run(verify);
		expect(verified).toMatchObject({ passed: true, findings: [] });
		expect(verified).toEqual(apiData(await apiIn(project, (core) => core.generation.verifyReceipts({ version }))));
		const unitPath = path.join(project, unitTarget), originalUnit = fs.readFileSync(unitPath);
		fs.appendFileSync(unitPath, "// Changed after the receipt\n");
		try {
			const drifted = digestTree(project);
			const findings = await run(verify);
			expect(findings).toEqual(apiData(await apiIn(project, (core) => core.generation.verifyReceipts({ version }))));
			expect(findings.findings).toContainEqual(expect.objectContaining({ code: "GENERATION_ARTIFACT_CHANGED",
				owner_chunk_id: unitTest, owner_file: tddFile, owner_kind: "tdd-test", target_file: unitTarget }));
			expect(digestTree(project)).toEqual(drifted);
		} finally {
			fs.writeFileSync(unitPath, originalUnit);
		}
		const beforeReject = digestTree(project), bundleBeforeReject = digestTree(bundleRoot);
		for (const [ownerChunkId, code] of [[responsibility, "SPEC_INVALID"], ["[TDD]-absent", "MISSING_ENDPOINT"]] as const) {
			const rejected = await cli(["codegen", "prepare", ownerChunkId, "--version", version], 1);
			expect(rejected).toMatchObject({ ok: false, code });
			expect(rejected).toEqual(await apiIn(project, (core) => core.delivery.prepare({ ownerChunkId, version, output: "file" })));
		}
		const rollback: RollbackScope = { kind: "artifacts", ownerChunkIds: [unitTest] };
		const previewArgv = ["version", "revert", version, "--preview", "--rollback-file"];
		for (const invalid of [{ ...rollback, tddRootIds: [tddRoot] }, { kind: "artifacts", ownerChunkIds: [] },
			{ kind: "artifacts", tddRootIds: [unitTest] }]) {
			expect(await cli([...previewArgv, save(invalid)], 1)).toMatchObject({ ok: false, code: "USAGE_ERROR" });
		}
		const preview = await run([...previewArgv, save(rollback)]);
		expect(preview).toMatchObject({ version, preview: true, scope: rollback, issues: [], fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/) });
		expect((preview.paths as string[]).filter((file) => !file.startsWith("project-docs/.meta/"))).toEqual([unitTarget]);
		expect(preview).toEqual(apiData(await apiIn(project, (core) => core.version.revert({ version, rollback, preview: true }))));
		expect(digestTree(project)).toEqual(beforeReject);
		expect(digestTree(bundleRoot)).toEqual(bundleBeforeReject);
	}, 90_000);

	it("independently completes installed current-profile recursive design, nine actual runs, merge and unmerged discard through the CLI", async () => {
		// Start here when the installed case is selected by itself.
		const startedAt = cliModuleStartedAt ??= performance.now();
		const deadline = startedAt + CLI_MODULE_TIMEOUT_MS - CLI_MODULE_CLEANUP_RESERVE_MS;
		ensureCompiledInputs();
		const { pack, packageRoot, tarball } = installedCliRoundPackage();
		const home = mkTmp(), consumer = mkTmp(), project = mkTmp(), control = mkTmp(), bundleRoot = mkTmp();
		fs.writeFileSync(path.join(home, "gitconfig"), "[user]\n\tname = CLI consumer\n\temail = cli@example.invalid\n[commit]\n\tgpgSign = false\n[tag]\n\tgpgSign = false\n", "utf8");
		fs.writeFileSync(path.join(home, "npmrc"), "", "utf8"); fs.writeFileSync(path.join(home, "npm-globalrc"), "", "utf8");
		const env = { ...cliBasicEnvironment(home), TMPDIR: bundleRoot, TMP: bundleRoot, TEMP: bundleRoot };
		const cwdBefore = process.cwd(), environmentBefore = { ...process.env };
		try {
			expect(pack.files.map((file) => file.path)).toEqual(expect.arrayContaining(["package.json", "dist/src/bin.js", "dist/src/api/worker.js"]));
			// The controller resolves the public package entry from its private writable directory.
			fs.symlinkSync(path.dirname(packageRoot), path.join(consumer, "node_modules"), process.platform === "win32" ? "junction" : "dir");
			const manifestPath = path.join(packageRoot, "package.json"), manifestBytes = fs.readFileSync(manifestPath);
			const manifest = JSON.parse(manifestBytes.toString("utf8")) as { name: string; version: string; bin: { ait: string } };
			expect(manifest.name).toBe("ait-core"); expect(manifest.version).toBe(pack.version);
			const bin = path.resolve(packageRoot, manifest.bin.ait);
			expect(bin.startsWith(packageRoot + path.sep)).toBe(true); expect(fs.lstatSync(bin).isSymbolicLink()).toBe(false);
			expect(fs.readFileSync(bin)).toEqual(fs.readFileSync(BIN_PATH));
			const binBytes = fs.readFileSync(bin), workerPath = path.join(packageRoot, "dist", "src", "api", "worker.js"), workerBytes = fs.readFileSync(workerPath);
			for (const file of [tarball, manifestPath, bin, workerPath]) expect(fs.statSync(file).mode & 0o222, file).toBe(0);
			fs.writeFileSync(path.join(project, ".gitignore"), "project-docs/\n");
			for (const [operation, args] of [
				["git init", ["init", "--initial-branch=main", "--template="]],
				["git add", ["add", "--", ".gitignore"]],
				["git commit", ["-c", "commit.gpgSign=false", "commit", "-m", "isolated CLI fixture infrastructure"]],
			] as const) {
				const initialized = await runCliBasicProcess(operation, "git", args, project, env, deadline, 30_000);
				expect(initialized.status, cliBasicExitDiagnostic(operation, initialized)).toBe(0);
			}
			const initOperation = "installed CLI init for the historical graph fixture";
			const initialized = await runCliBasicProcess(initOperation, NODE_EXE, [bin, "init", "--name", "product"], project, env, deadline, 30_000);
			expect(initialized.status, cliBasicExitDiagnostic(initOperation, initialized)).toBe(0);
			expect(parseSingleJson(initialized.stdout)).toMatchObject({ ok: true, data: { project_model: "spec-evolution/1", specification_state: "empty" } });
			// Only the empty graph is a historical fixture. Init owns profile, index and repository setup.
			const docsRoot = path.join(project, "project-docs");
			const graphFile = path.join(docsRoot, ".meta", "specgraph.yaml");
			const currentGraph = fs.readFileSync(graphFile, "utf8");
			expect(JSON.parse(currentGraph)).toEqual({ schema: "ait-specgraph/2", nodes: [], edges: [], artifacts: [],
				testCoverage: [], interfaceExports: [], dependencyUses: [] });
			const originalSchema = '"schema":"ait-specgraph/2"';
			expect(currentGraph.split(originalSchema)).toHaveLength(2);
			fs.writeFileSync(graphFile, currentGraph.replace(originalSchema, '"schema":"ait-specgraph/1"'), "utf8");
			const commitOperation = "commit the historical empty /1 graph";
			const historicalCommit = await runCliBasicProcess(commitOperation, "git",
				["-c", "commit.gpgSign=false", "commit", "-m", "Historical empty Node graph", "--", ".meta/specgraph.yaml"],
				docsRoot, env, deadline, 30_000);
			expect(historicalCommit.status, cliBasicExitDiagnostic(commitOperation, historicalCommit)).toBe(0);
			const script = path.join(consumer, "current-cli-module.mjs");
			fs.writeFileSync(script, CLI_CURRENT_FLOW_PLANNER + "\n" + CLI_CURRENT_FLOW_CONTROLLER, "utf8");
			const configuration = { bin, control, bundleRoot };
			fs.writeFileSync(path.join(control, "run-configuration.json"), JSON.stringify({ ...configuration, project, home, packageRoot, tarball,
				tarballSha256: createHash("sha256").update(fs.readFileSync(tarball)).digest("hex"), scriptSha256: createHash("sha256").update(fs.readFileSync(script)).digest("hex") }, null, 2) + "\n");
			const controllerOperation = `installed CLI lifecycle controller (control=${control})`;
			const actual = await runCliBasicProcess(controllerOperation, NODE_EXE, [script, JSON.stringify(configuration)], project, env, deadline);
			fs.writeFileSync(path.join(control, "module-process.json"), JSON.stringify(actual, null, 2) + "\n");
			expect(actual.status, cliBasicExitDiagnostic(controllerOperation, actual)).toBe(0);
			const report = parseSingleJson(actual.stdout);
			expect(report).toMatchObject({ ok: true, data: { channel: "cli", profile: "spec-evolution/1", version: "v0.1", merged: true,
				requiredRuns: 9, businessFalseExit: 0, signalCheck: process.platform === "win32"
					? { checked: false, reason: expect.stringContaining("cmd.exe") } : { checked: true, signal: "SIGTERM" }, discardedVersion: "v0.2", returnedToA: true, finitePendingReview: true,
				effectiveGraphChecked: true, referenceCarriersChecked: true, siblingReadinessChecked: true } });
			const data = successData(report) as { bundleDirectories: string[]; generated: { tdd_root: string; target_file: string }[]; calls: number };
			expect(data.generated).toHaveLength(4); expect(data.calls).toBeGreaterThan(30);
			expect(fs.readFileSync(bin)).toEqual(binBytes); expect(fs.readFileSync(workerPath)).toEqual(workerBytes); expect(fs.readFileSync(manifestPath)).toEqual(manifestBytes);
			for (const directory of new Set(data.bundleDirectories)) {
				const resolved = fs.realpathSync(directory), stat = fs.lstatSync(directory);
				expect(stat.isDirectory()).toBe(true); expect(stat.isSymbolicLink()).toBe(false);
				expect(resolved).toBe(path.resolve(directory)); expect(path.dirname(resolved)).toBe(fs.realpathSync(bundleRoot)); expect(path.basename(resolved)).toMatch(/^ait-codegen-/);
				fs.rmSync(resolved, { recursive: true, force: true });
			}
		} finally {
			expect(process.cwd()).toBe(cwdBefore); expect(process.env).toEqual(environmentBefore);
		}
	}, CLI_MODULE_TIMEOUT_MS);
});

vi.mock("@inquirer/prompts", () => ({
  confirm: vi.fn(),
  input: vi.fn(),
  password: vi.fn(),
}));

const confirmMock = confirm as unknown as ReturnType<typeof vi.fn>;
const inputMock = input as unknown as ReturnType<typeof vi.fn>;
const passwordMock = password as unknown as ReturnType<typeof vi.fn>;

const stdinTtyDescriptor = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
const stderrTtyDescriptor = Object.getOwnPropertyDescriptor(process.stderr, "isTTY");
let stdoutWrite: MockInstance;

function setTty(stdin: boolean, stderr: boolean): void {
  Object.defineProperty(process.stdin, "isTTY", { configurable: true, value: stdin });
  Object.defineProperty(process.stderr, "isTTY", { configurable: true, value: stderr });
}

function restoreDescriptor(
  stream: object,
  descriptor: PropertyDescriptor | undefined,
): void {
  if (descriptor === undefined) {
    Reflect.deleteProperty(stream, "isTTY");
  } else {
    Object.defineProperty(stream, "isTTY", descriptor);
  }
}

function cancellation(name: "AbortPromptError" | "CancelPromptError" | "ExitPromptError"): Error {
  return Object.assign(new Error("cancelled"), { name });
}

const MODULE_TEMP_PREFIX = "ait-cli-auth-module-";
const MODULE_REMOTE = "https://cli-auth.example.invalid/team/repository.git";
const MODULE_USERNAME = "cli-auth-fixture-user";
const MODULE_SECRET = "cli-auth-fixture-password-do-not-use";
const MODULE_REPLACEMENT = "cli-auth-fixture-replacement-do-not-use";

interface CredentialModuleFixture {
  root: string;
  repository: string;
  config: string;
  store: string;
  childLog: string;
}

interface CredentialChildObservation {
  mode: string;
  terminalPrompt: string | null;
  askpass: string | null;
  sshAskpass: string | null;
  interactive: string;
  stdinTty: boolean;
}

function moduleGit(
  fixture: CredentialModuleFixture,
  args: string[],
  input?: string,
) {
  return spawnSync("git", args, {
    cwd: fixture.repository,
    env: { ...process.env },
    encoding: "utf8",
    input,
    stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    windowsHide: true,
    timeout: 5_000,
  });
}

function moduleGitOutput(
  fixture: CredentialModuleFixture,
  args: string[],
  input?: string,
): string {
  const result = moduleGit(fixture, args, input);
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  return result.stdout;
}

async function withCredentialModuleFixture(
  work: (fixture: CredentialModuleFixture) => Promise<void>,
): Promise<void> {
  const temporaryParent = fs.realpathSync(os.tmpdir());
  const root = fs.realpathSync(fs.mkdtempSync(path.join(temporaryParent, MODULE_TEMP_PREFIX)));
  const allocatedName = path.relative(temporaryParent, root);
  const ownsRoot = (): boolean => (
    allocatedName.length > 0 &&
    !allocatedName.startsWith("..") &&
    !path.isAbsolute(allocatedName) &&
    !allocatedName.includes(path.sep) &&
    path.basename(root).startsWith(MODULE_TEMP_PREFIX) &&
    path.resolve(temporaryParent, allocatedName) === root &&
    !fs.lstatSync(root).isSymbolicLink() &&
    fs.realpathSync(root) === root
  );
  const environmentKeys = new Set([
    ...Object.keys(process.env).filter((key) => /^GIT_/iu.test(key)),
    "HOME", "USERPROFILE", "XDG_CONFIG_HOME", "GIT_CONFIG_GLOBAL",
    "GIT_CONFIG_SYSTEM", "GIT_CONFIG_NOSYSTEM", "GIT_ALLOW_PROTOCOL",
    "GIT_TERMINAL_PROMPT", "GIT_ASKPASS", "SSH_ASKPASS",
  ]);
  const previousEnvironment = new Map(
    [...environmentKeys].map((key) => [key, process.env[key]]),
  );
  const fixture: CredentialModuleFixture = {
    root,
    repository: path.join(root, "repository"),
    config: path.join(root, "gitconfig"),
    store: path.join(root, ".git-credentials"),
    childLog: path.join(root, "child-observations.jsonl"),
  };

  try {
    if (!ownsRoot()) throw new Error("Credential fixture is outside its allocated temporary directory");
    fs.mkdirSync(fixture.repository);
    fs.mkdirSync(path.join(root, "xdg"));
    fs.writeFileSync(fixture.config, "", "utf8");
    const systemConfig = path.join(root, "system.gitconfig");
    fs.writeFileSync(systemConfig, "", "utf8");
    for (const key of environmentKeys) delete process.env[key];
    Object.assign(process.env, {
      HOME: root,
      USERPROFILE: root,
      XDG_CONFIG_HOME: path.join(root, "xdg"),
      GIT_CONFIG_GLOBAL: fixture.config,
      GIT_CONFIG_SYSTEM: systemConfig,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_ALLOW_PROTOCOL: "file",
      GIT_TERMINAL_PROMPT: "0",
      GIT_ASKPASS: "",
      SSH_ASKPASS: "",
    });

    moduleGitOutput(fixture, ["init", "--quiet", "--template="]);
    // This local business child uses Git's real helper without remote transport.
    // Its intentional rejection stderr is captured for the redaction assertion.
    fs.writeFileSync(path.join(fixture.repository, "ait-cli-auth-fixture.cjs"), [
      "const { spawnSync } = require('node:child_process');",
      "const { appendFileSync } = require('node:fs');",
      "const mode = process.argv[2];",
      "const options = { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, timeout: 5000, env: { ...process.env } };",
      "const interactive = spawnSync('git', ['config', '--get', 'credential.interactive'], options);",
      "appendFileSync(" + JSON.stringify(fixture.childLog) + ", JSON.stringify({ mode, terminalPrompt: process.env.GIT_TERMINAL_PROMPT ?? null, askpass: process.env.GIT_ASKPASS ?? null, sshAskpass: process.env.SSH_ASKPASS ?? null, interactive: interactive.stdout.trim(), stdinTty: process.stdin.isTTY === true }) + '\\n');",
      "const filled = spawnSync('git', ['credential', 'fill'], { ...options, input: " + JSON.stringify(`url=${MODULE_REMOTE}\nusername=${MODULE_USERNAME}\n\n`) + " });",
      "const values = new Map(filled.stdout.split(/\\r?\\n/).map(line => { const i = line.indexOf('='); return [line.slice(0, i), line.slice(i + 1)]; }));",
      "if (filled.error || filled.status !== 0 || !values.get('password')) { process.stderr.write('authentication failed\\n'); process.exit(1); }",
      "if (mode === 'reject') { process.stderr.write('authentication failed: ' + values.get('password') + '\\n'); process.exit(1); }",
      "process.stdout.write('local credential fixture accepted\\n');",
    ].join("\n"), "utf8");
    moduleGitOutput(fixture, ["config", "alias.cli-auth-fixture", "!node ./ait-cli-auth-fixture.cjs"]);
    await work(fixture);
  } finally {
    for (const [key, value] of previousEnvironment) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    if (!ownsRoot()) throw new Error("Refusing to remove an unverified credential fixture directory");
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function runCredentialModuleOperation(
  fixture: CredentialModuleFixture,
  requests: GitCredentialRequest[],
  mode: "accept" | "reject" = "accept",
): ReturnType<typeof executeGit> {
  return executeGit({
    cwd: fixture.repository,
    command: {
      args: ["cli-auth-fixture", mode],
      purpose: "write",
      remote: MODULE_REMOTE,
      timeoutMs: 5_000,
    },
    onCredential(request) {
      requests.push({ ...request });
      return requestGitCredential(request);
    },
  });
}

function moduleChildObservations(fixture: CredentialModuleFixture): CredentialChildObservation[] {
  if (!fs.existsSync(fixture.childLog)) return [];
  return fs.readFileSync(fixture.childLog, "utf8").trim().split("\n")
    .map((line) => JSON.parse(line) as CredentialChildObservation);
}

function expectNoninteractiveChildren(fixture: CredentialModuleFixture, modes: string[]): void {
  expect(moduleChildObservations(fixture)).toEqual(modes.map((mode) => ({
    mode,
    terminalPrompt: "0",
    askpass: "",
    sshAskpass: "",
    interactive: "false",
    stdinTty: false,
  })));
}

describe("module_api_cli_cli_authentication_tests", () => {
  beforeEach(() => {
    confirmMock.mockReset();
    inputMock.mockReset();
    passwordMock.mockReset();
    setTty(true, true);
    stdoutWrite = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  });

  afterEach(() => {
    try {
      expect(stdoutWrite).not.toHaveBeenCalled();
    } finally {
      stdoutWrite.mockRestore();
      restoreDescriptor(process.stdin, stdinTtyDescriptor);
      restoreDescriptor(process.stderr, stderrTtyDescriptor);
    }
  });

  it("prepares scoped standard storage only after CLI consent, then reuses it without another prompt", async () => {
    await withCredentialModuleFixture(async (fixture) => {
      const requests: GitCredentialRequest[] = [];
      const order: string[] = [];
      confirmMock.mockImplementation(async (config, context) => {
        order.push("consent");
        expect(config).toMatchObject({ default: false });
        expect(config.message).toContain(MODULE_REMOTE);
        expect(config.message).toMatch(/unencrypted.*~\/\.git-credentials.*only this repository/i);
        expect(context).toEqual({ input: process.stdin, output: process.stderr });
        expect(inputMock).not.toHaveBeenCalled();
        expect(passwordMock).not.toHaveBeenCalled();
        expect(fs.readFileSync(fixture.config, "utf8")).toBe("");
        expect(fs.existsSync(fixture.store)).toBe(false);
        return true;
      });
      inputMock.mockImplementation(async () => {
        order.push("username");
        expect(fs.readFileSync(fixture.config, "utf8")).toBe("");
        expect(fs.existsSync(fixture.store)).toBe(false);
        return MODULE_USERNAME;
      });
      passwordMock.mockImplementation(async (config, context) => {
        order.push("password");
        expect(config).toMatchObject({ mask: true });
        expect(context).toEqual({ input: process.stdin, output: process.stderr });
        return MODULE_SECRET;
      });

      const prepared = await runCredentialModuleOperation(fixture, requests);

      expect(prepared).toEqual({ ok: true, data: {
        exitCode: 0, signal: null, stdout: "local credential fixture accepted\n", stderr: "", failureKind: "none",
      } });
      expect(requests).toEqual([{
        url: MODULE_REMOTE, operation: "write", reason: "missing", attempt: 1, canStore: false,
      }]);
      expect(order).toEqual(["consent", "username", "password"]);
      expect(moduleGitOutput(fixture, ["config", "--global", "--get-urlmatch", "credential.helper", MODULE_REMOTE]).trim()).toBe("store");
      expect(moduleGitOutput(fixture, ["config", "--global", "--get-urlmatch", "credential.useHttpPath", MODULE_REMOTE]).trim()).toBe("true");
      expect(moduleGit(fixture, ["config", "--global", "--get", "credential.helper"]).status).toBe(1);
      expect(moduleGit(fixture, ["config", "--global", "--get-urlmatch", "credential.helper", "https://cli-auth.example.invalid/other.git"]).status).toBe(1);
      const filled = moduleGitOutput(fixture, ["credential", "fill"], `url=${MODULE_REMOTE}\nusername=${MODULE_USERNAME}\n\n`);
      expect(filled).toContain(`username=${MODULE_USERNAME}\n`);
      expect(filled).toContain(`password=${MODULE_SECRET}\n`);
      const configured = fs.readFileSync(fixture.config);
      const stored = fs.readFileSync(fixture.store);
      expect(configured.toString()).not.toContain(MODULE_SECRET);
      confirmMock.mockClear();
      inputMock.mockClear();
      passwordMock.mockClear();

      const reused = await runCredentialModuleOperation(fixture, requests);

      expect(reused).toEqual(prepared);
      expect(requests).toHaveLength(1);
      expect(confirmMock).not.toHaveBeenCalled();
      expect(inputMock).not.toHaveBeenCalled();
      expect(passwordMock).not.toHaveBeenCalled();
      expect(fs.readFileSync(fixture.config)).toEqual(configured);
      expect(fs.readFileSync(fixture.store)).toEqual(stored);
      expectNoninteractiveChildren(fixture, ["accept", "accept"]);
      expect(JSON.stringify({ prepared, reused, requests, children: moduleChildObservations(fixture) })).not.toContain(MODULE_SECRET);
      expect(stdoutWrite).not.toHaveBeenCalled();
    });
  }, 30_000);

  it.each([
    ["decline", "GIT_AUTH_CANCELLED", "Git remote authentication was cancelled"],
    ["cancel", "GIT_AUTH_CANCELLED", "Git remote authentication was cancelled"],
    ["non-TTY", "GIT_AUTH_REQUIRED", "Git credential callback failed"],
  ] as const)("keeps helper, secret store, and business child untouched after %s", async (mode, code, error) => {
    await withCredentialModuleFixture(async (fixture) => {
      const requests: GitCredentialRequest[] = [];
      const before = fs.readFileSync(fixture.config);
      if (mode === "decline") confirmMock.mockResolvedValue(false);
      if (mode === "cancel") confirmMock.mockRejectedValue(cancellation("AbortPromptError"));
      if (mode === "non-TTY") setTty(false, true);

      const result = await runCredentialModuleOperation(fixture, requests);

      expect(result).toEqual({ ok: false, code, error });
      expect(requests).toEqual([{
        url: MODULE_REMOTE, operation: "write", reason: "missing", attempt: 1, canStore: false,
      }]);
      expect(confirmMock).toHaveBeenCalledTimes(mode === "non-TTY" ? 0 : 1);
      expect(inputMock).not.toHaveBeenCalled();
      expect(passwordMock).not.toHaveBeenCalled();
      expect(fs.readFileSync(fixture.config)).toEqual(before);
      expect(fs.existsSync(fixture.store)).toBe(false);
      expect(fs.existsSync(path.join(fixture.root, "xdg", "git", "credentials"))).toBe(false);
      expectNoninteractiveChildren(fixture, []);
      expect(JSON.stringify({ result, requests })).not.toContain(MODULE_SECRET);
      expect(stdoutWrite).not.toHaveBeenCalled();
    });
  }, 30_000);

  it("reports actual child authentication rejection after one CLI update and redacts fixture secrets", async () => {
    await withCredentialModuleFixture(async (fixture) => {
      moduleGitOutput(fixture, ["config", "--global", `credential.${MODULE_REMOTE}.helper`, "store"]);
      moduleGitOutput(fixture, ["config", "--global", `credential.${MODULE_REMOTE}.useHttpPath`, "true"]);
      moduleGitOutput(fixture, ["credential", "approve"], `url=${MODULE_REMOTE}\nusername=${MODULE_USERNAME}\npassword=${MODULE_SECRET}\n\n`);
      const configured = fs.readFileSync(fixture.config);
      const requests: GitCredentialRequest[] = [];
      inputMock.mockResolvedValue(MODULE_USERNAME);
      passwordMock.mockResolvedValue(MODULE_REPLACEMENT);

      const result = await runCredentialModuleOperation(fixture, requests, "reject");

      expect(result).toEqual({ ok: false, code: "GIT_AUTH_REJECTED", error: "Git rejected the selected credential" });
      expect(requests).toEqual([{
        url: MODULE_REMOTE, operation: "write", reason: "rejected", username: MODULE_USERNAME, attempt: 1, canStore: true,
      }]);
      expect(confirmMock).not.toHaveBeenCalled();
      expect(inputMock).toHaveBeenCalledOnce();
      expect(inputMock.mock.calls[0]![0]).toMatchObject({ default: MODULE_USERNAME, prefill: "editable" });
      expect(passwordMock).toHaveBeenCalledOnce();
      expect(passwordMock.mock.calls[0]![0]).toMatchObject({ mask: true });
      expect(fs.readFileSync(fixture.config)).toEqual(configured);
      const filled = moduleGitOutput(fixture, ["credential", "fill"], `url=${MODULE_REMOTE}\nusername=${MODULE_USERNAME}\n\n`);
      expect(filled).toContain(`password=${MODULE_REPLACEMENT}\n`);
      expect(filled).not.toContain(MODULE_SECRET);
      expectNoninteractiveChildren(fixture, ["reject", "reject"]);
      const observable = JSON.stringify({ result, requests, children: moduleChildObservations(fixture) });
      expect(observable).not.toContain(MODULE_SECRET);
      expect(observable).not.toContain(MODULE_REPLACEMENT);
      expect(stdoutWrite).not.toHaveBeenCalled();
    });
  }, 30_000);
});
