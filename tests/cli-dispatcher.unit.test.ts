// [TDD]-cli_dispatcher:TEST
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parse as parseYaml } from "yaml";
import { dispatch, runCli } from "../src/cli/dispatcher.js";
import { createCoreApi } from "../src/index.js";
import type { AcceptancePlan, ApiResult, CoreApi, CoreResult, Decision, DeliveryPointer, GraphChanges, ModelInput, RollbackScope, TextRef } from "../src/index.js";

const fixtureRoot = fs.realpathSync(os.tmpdir());
const tmpDirs: string[] = [];

function mkTmp(): string {
	const dir = fs.mkdtempSync(path.join(fixtureRoot, "ait-cli-"));
	tmpDirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of tmpDirs) {
		try {
			const resolved = fs.realpathSync(dir);
			if (resolved !== dir || path.dirname(resolved) !== fixtureRoot || !path.basename(resolved).startsWith("ait-cli-")) {
				throw new Error(`Unsafe CLI fixture cleanup: ${dir}`);
			}
			fs.rmSync(resolved, { recursive: true, force: true });
		} catch (err) {
			// 清理失败仅告警不 fail（Windows 文件锁容忍）。
			console.warn(`afterEach 清理失败（忽略）: ${dir}`, err);
		}
	}
	tmpDirs.length = 0;
});

function inProject<T>(cwd: string, work: () => T): T {
	const previous = process.cwd();
	process.chdir(cwd);
	try {
		return work();
	} finally {
		process.chdir(previous);
	}
}

async function dispatchIn(cwd: string, argv: string[]): ReturnType<typeof dispatch> {
	const previous = process.cwd();
	process.chdir(cwd);
	try {
		return await dispatch(argv);
	} finally {
		process.chdir(previous);
	}
}

function apiIn<T extends object>(cwd: string, work: (core: CoreApi) => Promise<ApiResult<T>>): Promise<ApiResult<T>> {
	return work(inProject(cwd, () => createCoreApi()));
}

function apiData<T extends object>(result: ApiResult<T>): T {
	if (!result.ok) throw new Error(result.code + ": " + result.error);
	return result.data;
}

async function runCliJson<T extends object>(project: string, argv: string[], exitCode: 0 | 1): Promise<ApiResult<T>> {
	const previous = process.cwd();
	const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
	try {
		process.chdir(project);
		expect(await runCli(argv), argv.slice(0, 2).join(" ")).toBe(exitCode);
		expect(stdout).toHaveBeenCalledOnce();
		return JSON.parse(String(stdout.mock.calls[0]?.[0])) as ApiResult<T>;
	} finally {
		stdout.mockRestore();
		process.chdir(previous);
	}
}

function callProjectWrapper(project: string, argv: string[], env = process.env) {
	const windows = process.platform === "win32";
	const wrapper = path.join("project-docs", ".ait", windows ? "ait-cli.cmd" : "ait-cli");
	const options = { cwd: project, env, windowsHide: true, encoding: "utf8" as const, timeout: 30_000 };
	if (!windows) return spawnSync(path.join(project, wrapper), argv, options);
	const command = [wrapper, ...argv].map((arg) => '"' + arg + '"').join(" ");
	return spawnSync(env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", '"' + command + '"'], {
		...options, windowsVerbatimArguments: true,
	});
}

function wrapperJson(result: ReturnType<typeof callProjectWrapper>, exitCode: 0 | 1): CoreResult {
	expect(result.error).toBeUndefined();
	expect(result.signal).toBeNull();
	expect(result.status).toBe(exitCode);
	expect(result.stdout).toMatch(/^[^\r\n]+\r?\n$/u);
	return JSON.parse(result.stdout) as CoreResult;
}

type SuccessData = Extract<CoreResult, { ok: true }>["data"];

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

function writeLegacyVersionIndex(project: string, version: string, status: "committed" | "merged"): void {
	fs.writeFileSync(path.join(project, "project-docs", ".meta", `chunks-index-${version}.yaml`), JSON.stringify({
		version_name: version, status,
		chunks: [{ id: "[TDD]-demo", file: "tdd/[TDD]-demo", heading: "demo TDD", level: 2, action: "modify", state: "committed" }],
	}));
}

function cliBasicEnvironment(home: string): NodeJS.ProcessEnv {
	const env = { ...process.env };
	for (const key of Object.keys(env)) if (/^GIT_/i.test(key)) delete env[key];
	delete env.AIT_CORPUS_DIRS;
	return { ...env, HOME: home, USERPROFILE: home, APPDATA: path.join(home, "appdata"), LOCALAPPDATA: path.join(home, "localappdata"), XDG_CONFIG_HOME: path.join(home, "xdg"),
		GIT_CONFIG_GLOBAL: path.join(home, "gitconfig"), GIT_CONFIG_SYSTEM: path.join(home, "gitconfig"), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_COUNT: "0",
		GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "", SSH_ASKPASS: "", GIT_AUTHOR_NAME: "CLI consumer", GIT_AUTHOR_EMAIL: "cli@example.invalid",
		GIT_COMMITTER_NAME: "CLI consumer", GIT_COMMITTER_EMAIL: "cli@example.invalid" };
}

const DIRECT_VERSION = "v0.1";
const DIRECT_PRD = "[PRD]-direct_cli";
const DIRECT_FSD = "[FSD]-direct_cli";
const DIRECT_FSD_FILE = "fsd/" + DIRECT_FSD + ".md";
const DIRECT_RESPONSIBILITY = DIRECT_FSD + ":greeting";
const DIRECT_MODULE = DIRECT_FSD + ":TEST";
const DIRECT_MODULE_FILE = "tests/direct_module.test.mjs";
const DIRECT_TDD = "[TDD]-direct_greeting";
const DIRECT_UNIT = DIRECT_TDD + ":TEST";
const DIRECT_TDD_FILE = "tdd/" + DIRECT_TDD + ".md";
const DIRECT_PROGRAM = "src/direct_greeting.mjs";
const DIRECT_TEST_FILE = "tests/direct_unit.test.mjs";
const DIRECT_DESIGN = "导出 greet。以你好，开头并直接拼接字符串姓名。";

async function expectLongTokensThroughWrapper(
	project: string,
	carriers: string,
	argv: string[],
	rejectViaNode: (token: string) => Promise<ApiResult<object>>,
): Promise<void> {
	const trace = path.join(carriers, "context-token-transport.jsonl");
	// Observe what reaches the real business worker without changing its input or result.
	const preload = Buffer.from([
		'import { appendFileSync } from "node:fs";',
		'import { createHash } from "node:crypto";',
		'import { syncBuiltinESMExports } from "node:module";',
		'import workerThreads from "node:worker_threads";',
		'if (workerThreads.isMainThread) {',
		'  workerThreads.Worker = class extends workerThreads.Worker {',
		'    constructor(filename, options) {',
		'      const { operation, input } = options.workerData;',
		'      if (operation === "prd.create" && typeof input?.contextToken === "string") {',
		'        const token = input.contextToken;',
		'        const sha256 = createHash("sha256").update(token).digest("hex");',
		'        appendFileSync(process.env.AIT_CLI_TOKEN_TRACE, JSON.stringify({ length: token.length, sha256 }) + "\\n");',
		'      }',
		'      super(filename, options);',
		'    }',
		'  };',
		'  syncBuiltinESMExports();',
		'}',
	].join("\n")).toString("base64");
	const env = { ...process.env, AIT_CLI_TOKEN_TRACE: trace, NODE_OPTIONS: "--import=data:text/javascript;base64," + preload };
	const before = digestTree(project);
	const expectedTrace: { length: number; sha256: string }[] = [];
	for (const length of [7_928, 17_828]) {
		const head = "begin-confidential-discussion-" + length + "-";
		const tail = "-end-confidential-discussion-" + length;
		const token = head.padEnd(length - tail.length, "0123456789") + tail;
		const tokenFile = path.join(carriers, "长 讨论令牌 " + length + ".txt");
		fs.writeFileSync(tokenFile, token + "\r\n", "utf8");
		expect(token.length).toBe(length);
		expectedTrace.push({ length, sha256: createHash("sha256").update(token).digest("hex") });
		const expected = await rejectViaNode(token);
		expect(expected).toMatchObject({ ok: false, code: "CONTEXT_TOKEN_INVALID", details: { effect: "none" } });
		const result = callProjectWrapper(project, [...argv, "--context-token-file", path.relative(project, tokenFile)], env);
		const markers = [head, token.slice(100, 164), tail];
		expect([result.stdout, result.stderr].some((output) => markers.some((marker) => output.includes(marker)))).toBe(false);
		expect(wrapperJson(result, 1)).toEqual(expected);
		expect(digestTree(project)).toEqual(before);
	}
	const observed = fs.readFileSync(trace, "utf8").trimEnd().split("\n").map((line) => JSON.parse(line));
	expect(observed).toEqual(expectedTrace);
}

async function prepareDirectDispatcherProject(core: CoreApi, project: string, carriers: string): Promise<void> {
	const protocol = "spec-evolution/1" as const;
	const userRequest = "建立可独立验收的问候功能\n保留原输入及非 ASCII 字节 雪 🧪";
	const graph = (): GraphChanges => ({ nodes: { set: [], remove: [] }, add: [], remove: [], artifacts: { set: [], remove: [] },
		tests: { set: [], remove: [] }, interfaces: { set: [], remove: [] }, uses: { set: [], remove: [] } });
	const analyze = { protocol, kind: "analyze" } as const;
	const model = { ...analyze, contentMode: "model" } as const;
	const saveInput = (name: string, evolution: object): string => {
		const file = path.join(carriers, name + ".json");
		fs.writeFileSync(file, JSON.stringify(evolution), "utf8");
		return file;
	};
	const add = (id: string, file: string, after_chunk: string | null, markdown: string): Decision =>
		({ id, action: "add", reason: "建立最小问候项目", placement: { file, after_chunk }, content: "<!-- @id:" + id + " -->\n" + markdown + "\n" });
	const apply = async (layer: "prd" | "fsd" | "tdd", decisions: Decision[], changes: GraphChanges, parent?: string) => {
		const id = decisions[0]!.id;
		const intent = { id, ...(parent === undefined ? {} : { parent }) };
		const beforeDiscussion = digestTree(project);
		const argv = [layer, "create", id];
		if (parent !== undefined) argv.push("--parent", parent);
		const nodeModel = apiData(layer === "prd"
			? await core.prd.create({ id, evolution: { ...model, userRequest } })
			: await core[layer].create({ ...intent, evolution: model }));
		const modelFile = saveInput(layer + " 模型讨论", layer === "prd" ? { ...model, userRequest } : model);
		const cliModel = apiData(await runCliJson(project, [...argv, "--evolution-file", modelFile], 0));
		expect(cliModel).toEqual(nodeModel);
		expect(nodeModel).toMatchObject({ id, layer, version: DIRECT_VERSION, mode: "discussion-context-model",
			model_input: { mode: "model-input", text: expect.stringContaining(userRequest) } });
		const discussion = apiData(layer === "prd"
			? await core.prd.create({ id, evolution: { ...analyze, userRequest } })
			: await core[layer].create({ ...intent, evolution: analyze }));
		if (discussion.mode !== "discussion-context") throw new Error("Missing " + layer + " fixture discussion");
		const evolution = { protocol, kind: "apply" as const, decisions, graph: changes };
		expect(nodeModel.context_token).toBe(discussion.context_token);
		if (!("mode" in cliModel) || cliModel.mode !== "discussion-context-model") {
			throw new Error("Expected a CLI model discussion response");
		}
		if (!("context_token" in cliModel) || typeof cliModel.context_token !== "string" || cliModel.context_token.length === 0) {
			throw new Error("Missing CLI discussion token");
		}
		const contextToken = cliModel.context_token;
		if (layer === "prd") {
			const defaultFile = saveInput("默认讨论", { ...analyze, userRequest });
			expect(apiData(await runCliJson(project, [...argv, "--evolution-file", defaultFile], 0))).toEqual(discussion);
			const unknownFile = saveInput("未知正文模式", { ...analyze, userRequest, contentMode: "unknown" });
			const invalidApply = saveInput("提交混用正文模式", { ...evolution, userRequest, contentMode: "model" });
			for (const args of [[...argv, "--evolution-file", unknownFile], [...argv, "--evolution-file"],
				[...argv, "--context-token", contextToken, "--evolution-file", invalidApply]]) {
				expect(await runCliJson(project, args, 1)).toMatchObject({ ok: false, code: "USAGE_ERROR", error: expect.any(String) });
			}
		}
		expect(digestTree(project)).toEqual(beforeDiscussion);
		const applyFile = saveInput(layer + " 提交", layer === "prd" ? { ...evolution, userRequest } : evolution);
		const submit = [...argv, "--evolution-file", path.relative(project, applyFile)];
		const tokenFile = path.join(carriers, layer + " 讨论令牌.txt");
		const byFile = [...submit, "--context-token-file", path.relative(project, tokenFile)];
		if (layer === "prd") {
			await expectLongTokensThroughWrapper(project, carriers, submit,
				(token) => core.prd.create({ id, contextToken: token, evolution: { ...evolution, userRequest } }));
			fs.writeFileSync(tokenFile, "\uFEFF" + contextToken + "\r\n", "utf8");
			const written = apiData(wrapperJson(callProjectWrapper(project, byFile), 0));
			expect(written).toMatchObject({ mode: "written", layer, id,
				chunks: expect.arrayContaining(decisions.map((decision) => decision.id)) });

			const afterWrite = digestTree(project);
			const expired = await core.prd.create({ id, contextToken, evolution: { ...evolution, userRequest } });
			expect(expired).toMatchObject({ ok: false, code: "CONTEXT_TOKEN_STALE", details: { effect: "none" } });
			expect(await runCliJson(project, byFile, 1)).toEqual(expired);
			expect(await runCliJson(project, [...submit, "--context-token", contextToken], 1)).toEqual(expired);
			expect(JSON.stringify(expired).includes(contextToken)).toBe(false);
			expect(digestTree(project)).toEqual(afterWrite);
		} else {
			if (layer === "fsd") {
				const altered = " " + contextToken + "\t";
				fs.writeFileSync(tokenFile, altered + "\n", "utf8");
				const invalid = await core.fsd.create({ ...intent, contextToken: altered, evolution });
				expect(invalid).toMatchObject({ ok: false, code: "CONTEXT_TOKEN_INVALID", details: { effect: "none" } });
				expect(await runCliJson(project, byFile, 1)).toEqual(invalid);
				expect(digestTree(project)).toEqual(beforeDiscussion);
			}
			fs.writeFileSync(tokenFile, contextToken + (layer === "fsd" ? "\n" : ""), "utf8");
			expect(await runCliJson(project, byFile, 0)).toMatchObject({ ok: true, data: { mode: "written", layer, id } });
		}
	};

	apiData(await core.project.init({ name: "direct_cli" }));
	apiData(await core.version.create({ version: DIRECT_VERSION }));
	const prdFile = "prd/" + DIRECT_PRD + ".md", requirement = DIRECT_PRD + ":greeting";
	const prd = graph();
	prd.nodes.set = [
		{ id: DIRECT_PRD, file: prdFile, layer: "prd", containing_chunk: null, role: "root" },
		{ id: requirement, file: prdFile, layer: "prd", containing_chunk: DIRECT_PRD, role: "responsibility" },
	];
	await apply("prd", [
		add(DIRECT_PRD, prdFile, null, "## 问候项目\n\n交付可被逐层验收的问候。"),
		add(requirement, prdFile, DIRECT_PRD, "## 问候保留姓名\n\n**用户故事:** 作为调用者，我希望问候保留原姓名，以便验证非 ASCII 输入。\n\n#### 验收标准\n1. WHEN 输入雪 THEN 系统 SHALL 返回你好，雪。"),
	], prd);
	apiData(await core.prd.confirm());

	const moduleCoverage: GraphChanges["tests"]["set"][number] = { test_chunk: DIRECT_MODULE, kind: "module",
		subjects: [DIRECT_RESPONSIBILITY], test_tdd_roots: [], child_tests: [], unit_targets: [],
		runs: [{ id: "direct_module", scenario_chunk: null }] };
	const fsd = graph();
	fsd.nodes.set = [
		{ id: DIRECT_FSD, file: DIRECT_FSD_FILE, layer: "fsd", containing_chunk: null, role: "root" },
		{ id: DIRECT_RESPONSIBILITY, file: DIRECT_FSD_FILE, layer: "fsd", containing_chunk: DIRECT_FSD, role: "responsibility" },
		{ id: DIRECT_MODULE, file: DIRECT_FSD_FILE, layer: "fsd", containing_chunk: DIRECT_FSD, role: "test" },
	];
	fsd.add = [{ src: DIRECT_PRD, dst: DIRECT_FSD, rel: "derives" }];
	fsd.artifacts.set = [{ owner_chunk: DIRECT_MODULE, target_file: DIRECT_MODULE_FILE }];
	fsd.tests.set = [moduleCoverage];
	await apply("fsd", [
		add(DIRECT_FSD, DIRECT_FSD_FILE, null, "## 问候模块\n\n模块组合问候并保留原名。\n\n### 对外接口"),
		add(DIRECT_RESPONSIBILITY, DIRECT_FSD_FILE, DIRECT_FSD, "## 拼接姓名\n\n将中文问候前缀和原姓名拼接。\n\n### 对外接口"),
		add(DIRECT_MODULE, DIRECT_FSD_FILE, DIRECT_RESPONSIBILITY, "## TEST 模块验收\n\n1. 单测通过后在独立进程读取真实制品，核对 Unicode 问候。\n\n### 对外接口"),
	], fsd, DIRECT_PRD);
	const beforeChildDiscussion = digestTree(project);
	const childRootId = DIRECT_FSD + "-greeting";
	const decompose = apiData(await core.fsd.decompose({ parentSplit: DIRECT_RESPONSIBILITY, childRootId, evolution: model }));
	const childAnalysis = saveInput("子模块讨论", model);
	const cliDecompose = apiData(await runCliJson(project,
		["fsd", "decompose", DIRECT_RESPONSIBILITY, childRootId, "--evolution-file", childAnalysis], 0));
	expect(cliDecompose).toEqual(decompose);
	expect(decompose).toMatchObject({ id: childRootId, parent: DIRECT_RESPONSIBILITY, mode: "discussion-context-model",
		model_input: { mode: "model-input", text: expect.stringContaining(userRequest) } });
	if (decompose.mode !== "discussion-context-model") throw new Error("Missing child discussion token");
	expect(digestTree(project)).toEqual(beforeChildDiscussion);
	// The empty proposal exercises apply without replacing the responsibility used by the TDD fixture.
	const childApply = saveInput("子模块 空差异", { protocol, kind: "apply", decisions: [], graph: graph() });
	const childTokenFile = path.join(carriers, "子模块 讨论令牌.txt");
	fs.writeFileSync(childTokenFile, decompose.context_token + "\r\n", "utf8");
	const childApplyArgs = ["fsd", "decompose", DIRECT_RESPONSIBILITY, childRootId, "--evolution-file", childApply];
	const childExpected = { ok: true, data: { mode: "written", src: DIRECT_RESPONSIBILITY, dst: childRootId,
		rel: "decomposes", evolution: { decisions: [] } } };
	expect(await runCliJson(project, [...childApplyArgs, "--context-token-file=" + path.relative(project, childTokenFile)], 0))
		.toMatchObject(childExpected);
	const currentChild = apiData(await core.fsd.decompose({ parentSplit: DIRECT_RESPONSIBILITY, childRootId, evolution: analyze }));
	if (currentChild.mode !== "discussion-context") throw new Error("Missing fresh child discussion token");
	expect(await runCliJson(project, [...childApplyArgs, "--context-token", currentChild.context_token], 0)).toMatchObject(childExpected);
	const beforeReview = digestTree(project);
	const reviewArgs = ["fsd", "confirm", "--review-context"];
	const originalReview = apiData(await core.fsd.confirm({ reviewContext: true }));
	const modelReview = apiData(await core.fsd.confirm({ reviewContext: true, contentMode: "model" }));
	const reviewFile = saveInput("接口审阅提交", {
		protocol: originalReview.protocol, mutationId: "cli-review-fixture", requestFingerprint: originalReview.request_fingerprint,
		reviewer: { kind: "human", identity: "CLI fixture" }, items: [],
	});
	expect(await runCliJson(project, ["fsd", "confirm", "--review-file", reviewFile, "--content-mode=model"], 1))
		.toMatchObject({ ok: false, code: "USAGE_ERROR", error: expect.stringContaining("--content-mode") });
	expect(apiData(await runCliJson(project, reviewArgs, 0))).toEqual(originalReview);
	expect(apiData(await runCliJson(project, [...reviewArgs, "--content-mode", "model"], 0))).toEqual(modelReview);
	expect(modelReview).toMatchObject({ version: DIRECT_VERSION, request_fingerprint: originalReview.request_fingerprint,
		targets: originalReview.targets, model_input: { mode: "model-input" } });
	expect(digestTree(project)).toEqual(beforeReview);
	apiData(await core.fsd.confirm());

	const tdd = graph();
	tdd.nodes.set = [
		{ id: DIRECT_TDD, file: DIRECT_TDD_FILE, layer: "tdd", containing_chunk: null, role: "root" },
		{ id: DIRECT_UNIT, file: DIRECT_TDD_FILE, layer: "tdd", containing_chunk: DIRECT_TDD, role: "test" },
	];
	tdd.add = [{ src: DIRECT_RESPONSIBILITY, dst: DIRECT_TDD, rel: "details" }];
	tdd.artifacts.set = [{ owner_chunk: DIRECT_TDD, target_file: DIRECT_PROGRAM }, { owner_chunk: DIRECT_UNIT, target_file: DIRECT_TEST_FILE }];
	tdd.tests.set = [{ test_chunk: DIRECT_UNIT, kind: "unit", subjects: [DIRECT_TDD], test_tdd_roots: [], child_tests: [], unit_targets: [],
		runs: [{ id: "direct_unit", scenario_chunk: null }] }, { ...moduleCoverage, unit_targets: [DIRECT_UNIT] }];
	await apply("tdd", [
		add(DIRECT_TDD, DIRECT_TDD_FILE, null, "## 普通制品设计\n\n" + DIRECT_DESIGN),
		add(DIRECT_UNIT, DIRECT_TDD_FILE, DIRECT_TDD, "## TEST 文件单测\n\n1. 输入 Ada 时返回你好，Ada。"),
	], tdd, DIRECT_RESPONSIBILITY);
	apiData(await core.tdd.confirm());
}

describe("unit_cli_dispatcher", () => {
	it.each([
		["version", "status"],
		["version", "status", "v1.0", "--capabilities"],
		["version", "status", "--capabilities", "--capabilities"],
		["version", "status", "v1.0", "--include-review-context"],
		["prd", "create", "[PRD]-demo", "--evolution-file", "input.json", "--content", "legacy"],
		["fsd", "confirm", "--review-context", "--review-file", "review.json"],
		["fsd", "confirm", "--review-context", "--content-mode=unknown"],
		["fsd", "confirm", "--review-context", "--content-mode"],
		["fsd", "confirm", "--review-context", "--content-mode=model", "--content-mode", "model"],
		["fsd", "confirm", "--content-mode=model"],
		["fsd", "confirm", "--review-context", "--review-file", "review.json", "--content-mode=model"],
		["codegen", "prepare", "[TDD]-demo", "--artifact-action", "invalid"],
		["version", "revert", "v1.0", "--rollback-kind", "invalid"],
		["acceptance", "set", "node test", "--unknown-option"],
	])("rejects conflicting or malformed extended CLI argv without effects: %j", async (...argv) => {
		const root = mkTmp(), before = digestTree(root);
		expect(await runCliJson(root, argv, 1)).toMatchObject({ ok: false, code: "USAGE_ERROR", error: expect.any(String) });
		expect(digestTree(root)).toEqual(before);
	});
	it("reads JSON carriers as fatal UTF8 and rejects malformed documents before API work", async () => {
		const root = mkTmp(), carriers = mkTmp(), malformed = path.join(carriers, "输入.json"), previous = process.cwd();
		fs.writeFileSync(malformed, Buffer.from([0xff, 0xfe]));
		const before = digestTree(root); process.chdir(root);
		try {
			for (const argv of [["prd", "create", "[PRD]-demo", "--evolution-file", malformed], ["fsd", "confirm", "--review-file", malformed],
				["acceptance", "set", "node test", "--plan-file", malformed], ["version", "create", "v1.0", "--migration-file", malformed]]) {
				expect(await dispatch(argv)).toMatchObject({ ok: false, code: "USAGE_ERROR" });
			}
		} finally { process.chdir(previous); }
		expect(digestTree(root)).toEqual(before);
	});

	it("rejects malformed token files and invalid flag combinations before any specification write", async () => {
		const project = makeSkeleton(), carriers = mkTmp();
		const applyFile = path.join(carriers, "决定 输入.json");
		const analyzeFile = path.join(carriers, "讨论 输入.json");
		fs.writeFileSync(applyFile, JSON.stringify({ protocol: "spec-evolution/1", kind: "apply" }), "utf8");
		fs.writeFileSync(analyzeFile, JSON.stringify({ protocol: "spec-evolution/1", kind: "analyze" }), "utf8");
		const tokenFile = path.join(carriers, "讨论 令牌.txt");
		const missing = path.join(carriers, "缺失 令牌.txt");
		const tokenFragment = "a-confidential-token-fragment";
		const before = digestTree(project);
		for (const command of [
			["prd", "create", DIRECT_PRD], ["fsd", "create", DIRECT_FSD], ["tdd", "create", DIRECT_TDD],
			["fsd", "decompose", DIRECT_RESPONSIBILITY, DIRECT_FSD + "-greeting"],
		]) {
			const apply = [...command, "--evolution-file", applyFile];
			const expectUsage = async (argv: string[], reason: string) => {
				const result = await runCliJson(project, argv, 1);
				expect(JSON.stringify(result).includes(tokenFragment)).toBe(false);
				expect(result).toEqual({ ok: false, code: "USAGE_ERROR", error: expect.stringContaining(reason) });
			};
			await expectUsage([...apply, "--context-token-file"], "缺参数值");
			await expectUsage([...apply, "--context-token-file="], "参数值为空");
			await expectUsage([...apply, "--context-token-file", missing, "--context-token-file=" + tokenFile], "重复 flag --context-token-file");
			await expectUsage([...apply, "--context-token-file", missing, "--context-token", tokenFragment], "互斥");
			await expectUsage([...command, "--context-token-file", missing], "仅用于 --evolution-file 的 apply");
			await expectUsage([...command, "--evolution-file", analyzeFile, "--context-token-file", missing], "仅用于 --evolution-file 的 apply");
			await expectUsage([...apply, "--context-token-file", missing], "不可读");
			fs.writeFileSync(tokenFile, Buffer.concat([Buffer.from(tokenFragment), Buffer.from([0xc3, 0x28])]));
			await expectUsage([...apply, "--context-token-file", tokenFile], "有效的 UTF-8");
			for (const text of ["", "\uFEFF", "\n", "\r\n", tokenFragment + "\r", tokenFragment + "\n\n",
				tokenFragment + "\r\n\r\n", tokenFragment + "\nother", tokenFragment + "\rother", "\uFEFF\uFEFF" + tokenFragment]) {
				fs.writeFileSync(tokenFile, text, "utf8");
				await expectUsage([...apply, "--context-token-file", tokenFile], "一行完整的讨论令牌");
			}
		}
		expect(digestTree(project)).toEqual(before);
	});

	it("rejects unusable runner files and conflicting argv before saving acceptance configuration", async () => {
		const project = makeSkeleton(), carriers = mkTmp();
		const runnerFile = path.join(carriers, "运行 配置.json");
		const malformed = path.join(carriers, "JSON 损坏.json");
		const notObject = path.join(carriers, "JSON 数组.json");
		const unreadable = path.join(carriers, "缺失 文件.json");
		const command = ["acceptance", "set"];
		const runner = { protocol: "ait-test-runner/1", file: ["node", "{file}"] };
		fs.writeFileSync(runnerFile, JSON.stringify(runner), "utf8");
		fs.writeFileSync(malformed, '{"protocol":', "utf8");
		fs.writeFileSync(notObject, "[]", "utf8");
		const invalidUtf8 = path.join(carriers, "编码 损坏.json");
		fs.writeFileSync(invalidUtf8, Buffer.concat([
			Buffer.from('{"protocol":"ait-test-runner/1","file":["node","'),
			Buffer.from([0xff]), Buffer.from('","{file}"]}'),
		]));
		const before = digestTree(project);
		for (const file of [unreadable, invalidUtf8, malformed, notObject]) {
			expect(await runCliJson(project, [...command, "--runner-file", file], 1)).toEqual({
				ok: false, code: "USAGE_ERROR", error: expect.stringContaining(file),
			});
		}
		const invalidOptions = [
			{ flags: [], error: "缺参数：command" },
			{ flags: ["--runner-file"], error: "--runner-file 缺参数值" },
			{ flags: ["--runner-file", runnerFile, "--runner-file=" + runnerFile], error: "重复 flag --runner-file" },
			{ flags: ["node --version", "--runner-file", runnerFile], error: "互斥" },
			{ flags: ["--runner-file", runnerFile, "--plan-file", unreadable], error: "互斥" },
		];
		for (const { flags, error } of invalidOptions) {
			expect(await runCliJson(project, [...command, ...flags], 1)).toEqual({
				ok: false, code: "USAGE_ERROR", error: expect.stringContaining(error),
			});
		}
		expect(digestTree(project)).toEqual(before);
	});

	it("keeps the original positional acceptance command on legacy projects", async () => {
		const project = makeBaselineSkeleton();
		const command = "node --version";
		const saved = await runCliJson(project, ["acceptance", "set", command], 0);
		expect(saved).toEqual({ ok: true, data: { command } });
		expect(await runCliJson(project, ["acceptance", "show"], 0)).toEqual(saved);
	});

	it("passes Unicode content-file and explicit empty content through the same public API contract", async () => {
		const content = ["<!-- @id:[PRD]-cli_body -->", "## 中文正文", "", "第一行：含空格 🧪", "第二行：保留中文 Ω", ""].join("\n");
		const carriers = mkTmp();
		const file = path.join(carriers, "输入 正文.md");
		fs.writeFileSync(file, content);
		const left = makeVersionSkeleton();
		const right = makeVersionSkeleton();
		const argv = ["prd", "create", "[PRD]-cli_body"];
		const viaCli = await dispatchIn(left, [...argv, "--content-file", file, "--skip-context"]);
		const viaNode = await apiIn(right, (core) => core.prd.create({ id: "[PRD]-cli_body", content, skipContext: true }));
		expect(viaCli).toMatchObject({ ok: true, data: { mode: "written" } });
		expect(viaNode).toMatchObject({ ok: true, data: { mode: "written" } });
		if (!viaCli.ok || !viaNode.ok || viaNode.data.mode !== "written") throw new Error("Expected actual specification writes");
		const { audit: cliAudit, ...cliData } = viaCli.data;
		const { audit: nodeAudit, ...nodeData } = viaNode.data;
		expect(cliData).toEqual(nodeData);
		expect(cliAudit).toEqual(expect.objectContaining({ skip_context: true }));
		expect(nodeAudit).toEqual(expect.objectContaining({ skip_context: true }));
		const written = path.join("project-docs", "versions", VERSION, "prd", "[PRD]-cli_body.md");
		const actual = fs.readFileSync(path.join(left, written));
		expect(actual).toEqual(fs.readFileSync(path.join(right, written)));
		expect(actual.toString()).toContain("第一行：含空格 🧪\n第二行：保留中文 Ω");

		const fresh = makeVersionSkeleton();
		const before = digestTree(fresh);
		const empty = await apiIn(fresh, (core) => core.prd.create({ id: "[PRD]-cli_body", content: "", skipContext: true }));
		expect(empty).toMatchObject({ ok: false, code: "ROOT_CHUNK_REQUIRED" });
		expect(await dispatchIn(fresh, [...argv, "--content=", "--skip-context"])).toEqual(empty);
		for (const bad of [["--content-file"], ["--unknown-flag"], ["--content", content, "--content-file", file]]) {
			expect(await dispatchIn(fresh, [...argv, ...bad])).toMatchObject({ ok: false, code: "USAGE_ERROR" });
		}
		expect(digestTree(fresh)).toEqual(before);
	});

	it("selects both summary formats, preserves scope, and rejects invalid presentation flags without effects", async () => {
		const project = makeBaselineSkeleton();
		const before = digestTree(project);
		const all = apiData(await apiIn(project, (core) => core.search.baselineSummary()));
		const prd = apiData(await apiIn(project, (core) => core.search.baselineSummary({ scope: "prd" })));
		const previous = process.cwd();
		const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
		try {
			process.chdir(project);
			for (const [flags, expected] of [[[], all.items], [["--scope", "prd", "--format", "yaml"], prd.items]] as const) {
				stdout.mockClear();
				expect(await runCli(["baseline-summary", ...flags])).toBe(0);
				expect(stdout).toHaveBeenCalledOnce();
				expect(parseYaml(String(stdout.mock.calls[0]?.[0]))).toEqual(expected);
			}
			stdout.mockClear();
			expect(await runCli(["baseline-summary", "--scope=prd", "--format=json"])).toBe(0);
			expect(stdout).toHaveBeenCalledOnce();
			expect(JSON.parse(String(stdout.mock.calls[0]?.[0]))).toEqual({ ok: true, data: prd.items });
		} finally {
			stdout.mockRestore();
			process.chdir(previous);
		}
		for (const flags of [["--format", "csv"], ["--scope", "unknown"], ["--format"]]) {
			expect(await dispatchIn(project, ["baseline-summary", ...flags])).toMatchObject({ ok: false, code: "USAGE_ERROR" });
		}
		expect(digestTree(project)).toEqual(before);
	});

	it("rejects generation without an active legacy version and rejects invalid content modes", async () => {
		const project = makeBaselineSkeleton();
		const id = "[TDD]-demo";
		const before = digestTree(project);
		const rejected = await dispatchIn(project, ["codegen", "prepare", id, "--content-mode=references"]);
		expect(rejected).toMatchObject({ ok: false, code: "NO_ACTIVE_VERSION", details: { effect: "none" } });
		expect(rejected).toEqual(await apiIn(project, (core) => core.delivery.prepare({
			ownerChunkId: id, output: "file", contentMode: "references",
		})));
		for (const flags of [["--content-mode", "unknown"], ["--content-mode"], ["--content-mode", "inline", "--content-mode=references"],
			["--content-mode", "model", "--content-mode=model"]]) {
			expect(await runCliJson(project, ["codegen", "prepare", id, ...flags], 1)).toMatchObject({ ok: false, code: "USAGE_ERROR" });
		}
		expect(digestTree(project)).toEqual(before);
	});

	it("uses the original TDD selector for the active legacy version and keeps merged generation read-only", async () => {
		const project = makeBaselineSkeleton();
		const bundleRoot = fs.realpathSync(mkTmp());
		const id = "[TDD]-demo";
		const prepare = ["codegen", "prepare", id, "--content-mode=references"];
		const source = path.join("versions", VERSION, "tdd", id + ".md");
		const sourceFile = path.join(project, "project-docs", source);
		writeVersionMeta(project, VERSION, { phase: "tdd-confirm" });
		writeLegacyVersionIndex(project, VERSION, "committed");
		writeDoc(project, path.join("..", source), tddDoc("以活动版本的规格生成演示制品。"));

		for (const name of ["TMPDIR", "TMP", "TEMP"]) vi.stubEnv(name, bundleRoot);
		try {
			const beforeSelection = digestTree(project);
			const owner = await apiIn(project, (core) => core.delivery.prepare({ ownerChunkId: id, output: "file" }));
			expect(owner).toMatchObject({ ok: false, code: "USAGE_ERROR", error: "ownerChunkId requires a Node specification graph",
				details: { effect: "none" } });
			expect(digestTree(project)).toEqual(beforeSelection);
			expect(fs.readdirSync(bundleRoot)).toEqual([]);

			const direct = apiData(await apiIn(project, (core) => core.delivery.prepare({ tddRootId: id, version: VERSION })));
			const result = apiData(await dispatchIn(project, prepare));
			expect(result).toMatchObject({ version: VERSION, tdd_root: id, target_file: "src/demo.ts",
				bytes: direct.bytes, sha256: direct.sha256, generation_token: expect.any(String) });
			expect(result).not.toHaveProperty("owner_chunk_id");
			const file = fs.realpathSync(String(result.bundle_path));
			expect(path.dirname(path.dirname(file))).toBe(bundleRoot);
			expect(path.basename(path.dirname(file))).toMatch(/^ait-codegen-/);
			const bytes = fs.readFileSync(file);
			expect(bytes.length).toBe(result.bytes);
			expect(createHash("sha256").update(bytes).digest("hex")).toBe(result.sha256);
			expect(fs.realpathSync(String(result.source_file))).toBe(fs.realpathSync(sourceFile));
			const markdown = bytes.toString("utf8");
			expect(markdown).toBe(direct.content);
			expect(markdown.startsWith(`# Codegen Task — ${id}\n\n`)).toBe(true);
			expect(markdown).toContain(`target_file: "src/demo.ts"\nversion: ${JSON.stringify(VERSION)}\ntdd_root: ${JSON.stringify(id)}\n`);
			const implementation = markdown.split("## 1. 实现规格\n")[1]?.split("\n## 2. 直接开发依据\n")[0];
			expect(implementation).toContain(fs.readFileSync(sourceFile, "utf8"));
			const target = markdown.split("## 7. 目标文件现状\n")[1];
			expect(target).toContain('id: "src/demo.ts"\n');
			expect(target).toContain(`source_file: ${JSON.stringify(path.join(fs.realpathSync(project), "src", "demo.ts"))}\n`);
			expect(target).toContain("target_state: absent\n");

			const generationToken = String(result.generation_token);
			const receipt = ["codegen", "receipt", "--generation-token", generationToken];
			const metaPath = path.join(project, "project-docs", ".meta", "versions", VERSION + ".yaml");
			const meta = parseYaml(fs.readFileSync(metaPath, "utf8")) as Record<string, unknown>;
			expect(meta.generation).toMatchObject({ deliveries: [{ token_digest: createHash("sha256").update(generationToken).digest("hex"), receipt: null }] });
			writeVersionMeta(project, VERSION, { ...meta, phase: "merged", merged_at: "2026-01-02T00:00:00+00:00" });
			writeLegacyVersionIndex(project, VERSION, "merged");

			const expectPrepareRejection = async (code: string, version?: string): Promise<void> => {
				const options = version === undefined ? {} : { version };
				const argv = version === undefined ? prepare : [...prepare, "--version", version];
				const actual = await dispatchIn(project, argv);
				expect(actual).toMatchObject({ ok: false, code, details: { effect: "none" } });
				expect(actual).toEqual(await apiIn(project, (core) => core.delivery.prepare({
					ownerChunkId: id, output: "file", contentMode: "references", ...options,
				})));
			};
			const expectReceiptRejection = async (code: string): Promise<void> => {
				const actual = await dispatchIn(project, receipt);
				expect(actual).toMatchObject({ ok: false, code, details: { effect: "none" } });
				expect(actual).toEqual(await apiIn(project, (core) => core.generation.registerReceipt({ generationToken })));
			};
			const bundles = digestTree(bundleRoot);
			const merged = digestTree(project);
			await expectPrepareRejection("NO_ACTIVE_VERSION", VERSION);
			await expectReceiptRejection("NO_ACTIVE_VERSION");
			expect(digestTree(project)).toEqual(merged);

			const current = "v0.5";
			writeVersionMeta(project, current, { phase: "fsd-confirm" });
			writeLegacyVersionIndex(project, current, "committed");
			writeDoc(project, path.join("..", "versions", current, "tdd", id + ".md"), tddDoc());
			const unconfirmed = digestTree(project);
			await expectPrepareRejection("PHASE_NOT_OPEN", "baseline");
			await expectPrepareRejection("PHASE_NOT_OPEN", VERSION);
			await expectPrepareRejection("TDD_NOT_CONFIRMED");
			await expectReceiptRejection("TDD_NOT_CONFIRMED");
			expect(digestTree(project)).toEqual(unconfirmed);

			writeVersionMeta(project, current, { phase: "tdd-confirm" });
			const confirmed = digestTree(project);
			await expectReceiptRejection("GENERATION_TOKEN_STALE");
			const history = await dispatchIn(project, ["version", "status", VERSION]);
			expect(history).toMatchObject({ ok: true, data: { version: VERSION, phase: "merged", committed: [id] } });
			expect(history).toEqual(await apiIn(project, (core) => core.version.status({ version: VERSION })));
			expect(digestTree(project)).toEqual(confirmed);
			expect(digestTree(bundleRoot)).toEqual(bundles);
		} finally {
			vi.unstubAllEnvs();
		}
	}, 90_000);

	it("delivers one direct TEST and passes the original CLI generation token to Node", async () => {
		const project = fs.realpathSync(mkTmp());
		const home = mkTmp();
		const carriers = mkTmp();
		const bundleRoot = mkTmp();
		fs.writeFileSync(path.join(home, "gitconfig"), "[user]\n\tname = CLI fixture\n\temail = cli@example.invalid\n");
		const previousEnvironment = { ...process.env };
		const environment = { ...cliBasicEnvironment(home), TMPDIR: bundleRoot, TMP: bundleRoot, TEMP: bundleRoot };
		const keys = new Set([...Object.keys(previousEnvironment), ...Object.keys(environment)]);
		for (const key of keys) {
			const value = (environment as NodeJS.ProcessEnv)[key];
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		try {
			const core = inProject(project, () => createCoreApi());
			await prepareDirectDispatcherProject(core, project, carriers);
			const run = async (argv: string[]): Promise<SuccessData> => apiData(await dispatchIn(project, argv));
			const version = DIRECT_VERSION;
			const beforeQueries = digestTree(project);
			expect(await run(["version", "status", "--capabilities"])).toMatchObject({ capabilities: { direct_test_artifacts: 1, model_input: 1 } });
			const status = await run(["version", "status", version]);
			expect(status).toMatchObject({ version, phase: "tdd-confirm", graph_schema: "ait-specgraph/2" });
			expect(status).toEqual(apiData(await core.version.status({ version })));
			const nodeGraph = apiData(await core.graph.export({ version }));
			const exported = await run(["specgraph", "export", "--version", version]) as unknown as typeof nodeGraph;
			expect(exported).toEqual(nodeGraph);
			const uri = (layer: string, id: string) => "spec:" + layer + ":" + version + ":" + id;
			expect(exported.specs.map(({ uri }) => uri)).toEqual(expect.arrayContaining([
				uri("prd", DIRECT_PRD), uri("fsd", DIRECT_FSD), uri("fsd", DIRECT_RESPONSIBILITY),
				uri("tdd", DIRECT_TDD), uri("tdd", DIRECT_UNIT),
			]));
			expect(exported.edges.map(({ src, dst, rel }) => ({ src, dst, rel }))).toEqual(expect.arrayContaining([
				{ src: uri("prd", DIRECT_PRD), dst: uri("fsd", DIRECT_FSD), rel: "derives" },
				{ src: uri("fsd", DIRECT_RESPONSIBILITY), dst: uri("tdd", DIRECT_TDD), rel: "details" },
			]));
			expect(exported.edges).toHaveLength(2);
			const extended = await run(["specgraph", "export", "--version", version, "--include-pending-origins"]);
			const { pending_origins, origin_edges, ...current } = extended;
			expect(current).toEqual(exported);
			expect(pending_origins).toEqual([]);
			expect(origin_edges).toEqual([]);
			expect(digestTree(project)).toEqual(beforeQueries);
			const tested = path.join(project, DIRECT_PROGRAM);
			const testedProgram = "export const marker = '雪 🧪';\n";
			fs.mkdirSync(path.dirname(tested), { recursive: true });
			fs.writeFileSync(tested, testedProgram);

			const identity = { owner_chunk_id: DIRECT_UNIT, owner_file: DIRECT_TDD_FILE, owner_kind: "tdd-test", target_file: DIRECT_TEST_FILE };
			const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
			const modelDelivery = apiData(await core.delivery.prepare({ ownerChunkId: DIRECT_UNIT, version, contentMode: "model" }));
			const modelPointer = apiData(await runCliJson<DeliveryPointer>(project,
				["codegen", "prepare", DIRECT_UNIT, "--version", version, "--content-mode", "model"], 0));
			const modelBytes = fs.readFileSync(modelPointer.bundle_path);
			expect(path.dirname(path.dirname(fs.realpathSync(modelPointer.bundle_path)))).toBe(bundleRoot);
			expect(modelPointer).toEqual({ ...identity, version, source_file: modelDelivery.source_file,
				bundle_path: expect.any(String), bytes: modelDelivery.bytes, sha256: modelDelivery.sha256, generation_token: expect.any(String) });
			expect(modelBytes.length).toBe(modelPointer.bytes);
			expect(createHash("sha256").update(modelBytes).digest("hex")).toBe(modelPointer.sha256);
			const modelContent = JSON.parse(utf8.decode(modelBytes)) as ModelInput;
			expect(modelContent).toEqual(modelDelivery.model_input);
			expect(modelContent).toMatchObject({ mode: "model-input", text: expect.stringContaining(DIRECT_DESIGN) });
			const testedSource = modelContent.sources.find(({ id }) => id === "Current tested artifact: " + DIRECT_PROGRAM);
			if (testedSource === undefined) throw new Error("Missing tested artifact source in model content");
			const modelTextBytes = Buffer.from(modelContent.text, "utf8");
			expect(testedSource.ranges.map(([start, end]) => utf8.decode(modelTextBytes.subarray(start, end))).join("")).toBe(testedProgram);

			const result = await runCliJson<DeliveryPointer>(project,
				["codegen", "prepare", DIRECT_UNIT, "--content-mode=references"], 0);
			const pointer = apiData(result);
			const bundle = fs.readFileSync(pointer.bundle_path);
			expect(path.dirname(path.dirname(fs.realpathSync(pointer.bundle_path)))).toBe(bundleRoot);
			expect(result).toEqual({ ok: true, data: {
				...identity, version, bundle_path: expect.any(String), source_file: expect.any(String),
				bytes: bundle.length, sha256: createHash("sha256").update(bundle).digest("hex"), generation_token: expect.any(String),
			} });
			const { mode, texts, content_refs } = JSON.parse(utf8.decode(bundle)) as {
				mode: string; texts: string[]; content_refs: TextRef[];
			};
			expect(mode).toBe("generation-content-references");
			expect(content_refs.length).toBeGreaterThan(0);
			const markdown = content_refs.map(({ text_index, start_byte, end_byte }) => {
				const text = texts[text_index];
				if (text === undefined) throw new Error("Missing bundle text " + text_index);
				const sourceBytes = Buffer.from(text, "utf8");
				expect([text_index, start_byte, end_byte].every(Number.isSafeInteger)).toBe(true);
				expect(start_byte).toBeGreaterThanOrEqual(0);
				expect(end_byte).toBeGreaterThanOrEqual(start_byte);
				expect(end_byte).toBeLessThanOrEqual(sourceBytes.length);
				return utf8.decode(sourceBytes.subarray(start_byte, end_byte));
			}).join("");
			expect(markdown.startsWith("# AIT source bundle\n\n")).toBe(true);
			expect(markdown).toContain("<!-- @id:" + DIRECT_UNIT + " -->");
			expect(markdown).toContain(DIRECT_DESIGN);
			expect(markdown).toContain(testedProgram);
			const targetSection = markdown.split("\n## Current target artifact\n\n")[1];
			if (targetSection === undefined) throw new Error("Missing bundle target artifact section");
			expect(JSON.parse(targetSection)).toEqual({ target_file: DIRECT_TEST_FILE, state: "absent", sha256: null, bytes: 0 });

			const artifact = path.join(project, DIRECT_TEST_FILE);
			const program = "// unit marker\n";
			fs.mkdirSync(path.dirname(artifact), { recursive: true });
			fs.writeFileSync(artifact, program);
			const receipt = apiData(await core.generation.registerReceipt({ generationToken: pointer.generation_token }));
			expect(receipt).toMatchObject({ ...identity, version, bundle_sha256: pointer.sha256,
				artifact_sha256: createHash("sha256").update(program).digest("hex") });
			expect(receipt).not.toHaveProperty("tdd_root");
			const beforeReadOnlyCalls = digestTree(project);
			const bundlesBeforeReadOnlyCalls = digestTree(bundleRoot);
			const bundleEntries = fs.readdirSync(bundleRoot);
			expect(bundleEntries).toHaveLength(2);
			expect(bundleEntries).toEqual(expect.arrayContaining([modelPointer, pointer].map(({ bundle_path }) => path.basename(path.dirname(bundle_path)))));
			expect(await run(["codegen", "receipt", "--generation-token", pointer.generation_token])).toEqual(receipt);
			const { findings } = await run(["codegen", "verify", "--version", version]);
			expect(findings).toEqual(expect.arrayContaining([
				expect.objectContaining({ owner_chunk_id: DIRECT_TDD, owner_file: DIRECT_TDD_FILE,
					owner_kind: "tdd-root", target_file: DIRECT_PROGRAM, code: "GENERATION_RECEIPT_MISSING" }),
				expect.objectContaining({ owner_chunk_id: DIRECT_MODULE, owner_file: DIRECT_FSD_FILE,
					owner_kind: "fsd-test", target_file: DIRECT_MODULE_FILE, code: "GENERATION_RECEIPT_MISSING" }),
			]));
			expect(findings).not.toContainEqual(expect.objectContaining({ owner_chunk_id: DIRECT_UNIT }));

			const wrongVersion = await dispatchIn(project, ["codegen", "prepare", DIRECT_UNIT, "--version", "baseline"]);
			expect(wrongVersion).toEqual({
				ok: false, code: "PHASE_NOT_OPEN", error: "Generation must target the unique active version",
				details: { effect: "none", retryable: false, issues: [{ code: "PHASE_NOT_OPEN",
					message: "Generation must target the unique active version" }] },
			});
			const invalidOwner = await dispatchIn(project, ["codegen", "prepare", DIRECT_RESPONSIBILITY, "--version", version]);
			const invalidOwnerError = "Artifact owner must be a TDD file root or a TEST belonging to one real file root.";
			expect(invalidOwner).toEqual({
				ok: false, code: "SPEC_INVALID", error: invalidOwnerError,
				details: { effect: "none", retryable: false, issues: [{ code: "SPEC_INVALID", message: invalidOwnerError,
					chunk_id: DIRECT_RESPONSIBILITY, file: DIRECT_FSD_FILE }] },
			});
			expect(invalidOwner).toEqual(await core.delivery.prepare({ ownerChunkId: DIRECT_RESPONSIBILITY, version, output: "file" }));
			const missingOwner = await dispatchIn(project, ["codegen", "prepare", "[TDD]-absent", "--version", version]);
			expect(missingOwner).toEqual({
				ok: false, code: "MISSING_ENDPOINT", error: "Requested file has no unique generation owner",
				details: { effect: "none", retryable: false, issues: [] },
			});
			const rollback: RollbackScope = { kind: "artifacts", ownerChunkIds: [DIRECT_UNIT] };
			const previewArgv = ["version", "revert", version, "--preview", "--rollback-file"];
			const saveScope = (name: string, value: object): string => {
				const file = path.join(carriers, name + ".json");
				fs.writeFileSync(file, JSON.stringify(value), "utf8");
				return file;
			};
			const both = saveScope("输入 互斥", { ...rollback, tddRootIds: [DIRECT_TDD] });
			expect(await dispatchIn(project, [...previewArgv, both])).toMatchObject({ ok: false, code: "USAGE_ERROR" });
			const preview = await run([...previewArgv, saveScope("输入 预览", rollback)]);
			expect(preview).toMatchObject({ version, preview: true, scope: rollback, issues: [] });
			expect(preview).toEqual(apiData(await core.version.revert({ version, rollback, preview: true })));
			expect(digestTree(project)).toEqual(beforeReadOnlyCalls);
			expect(digestTree(bundleRoot)).toEqual(bundlesBeforeReadOnlyCalls);
			expect(fs.readdirSync(bundleRoot)).toEqual(bundleEntries);

			fs.writeFileSync(path.join(project, DIRECT_MODULE_FILE), "// module fixture\n", "utf8");
			const command = "node --version";
			const plan: AcceptancePlan = {
				protocol: "spec-evolution/1", version,
				runs: [
					{ id: "direct_unit", testChunkId: DIRECT_UNIT },
					{ id: "direct_module", testChunkId: DIRECT_MODULE, after: ["direct_unit"] },
				],
			};
			const planFile = saveScope("验收 计划", plan);
			const savedPlan = await runCliJson(project, ["acceptance", "set", command, "--plan-file", planFile], 0);
			expect(savedPlan).toMatchObject({
				ok: true, data: { command, layered: {
					version, complete: false, evidence: [], plan: {
						protocol: plan.protocol, version, runs: [
							{ id: "direct_unit", testChunkId: DIRECT_UNIT, command, after: [] },
							{ id: "direct_module", testChunkId: DIRECT_MODULE, command, after: ["direct_unit"] },
						],
					},
				} },
			});
			expect(await runCliJson(project, ["acceptance", "show"], 0)).toEqual(await core.acceptance.show());

			const confirmArgs = ["version", "confirm", version];
			const beforeMissingReceipt = digestTree(project);
			const missingReceipt = await core.version.confirm({ version });
			expect(missingReceipt).toMatchObject({ ok: false, code: "GENERATION_INVALID", details: {
				effect: "none", issues: expect.arrayContaining([expect.objectContaining({
					code: "GENERATION_INVALID", chunk_id: DIRECT_MODULE, file: DIRECT_MODULE_FILE,
				})]),
			} });
			expect(await runCliJson(project, confirmArgs, 1)).toEqual(missingReceipt);
			expect(digestTree(project)).toEqual(beforeMissingReceipt);

			const runner = { protocol: "ait-test-runner/1", file: ["node", "验收 脚本 🧪.mjs", "{file}"], timeoutMs: 30_000 };
			const runnerFile = saveScope("项目 运行配置 🧪", runner);
			const savedRunner = await runCliJson(project, ["acceptance", "set", "--runner-file=" + runnerFile], 0);
			expect(savedRunner).toMatchObject({ ok: true, data: { layered: {
				version, complete: false, plan: null, evidence: [], required_runs: expect.arrayContaining([
					expect.objectContaining({ id: "direct_unit", test_chunk: DIRECT_UNIT, file: DIRECT_TEST_FILE }),
					expect.objectContaining({ id: "direct_module", test_chunk: DIRECT_MODULE, file: DIRECT_MODULE_FILE }),
				]),
			} } });
			const shared = path.join(project, "project-docs", ".meta", "config.yaml");
			expect(parseYaml(fs.readFileSync(shared, "utf8"))).toMatchObject({ acceptance_runner: runner });
			const beforeShowAndConfirm = digestTree(project);
			expect(await runCliJson(project, ["acceptance", "show"], 0)).toEqual(await core.acceptance.show());

			const missingExecution = await core.version.confirm({ version });
			expect(missingExecution).toMatchObject({ ok: false, code: "SPEC_INVALID", details: {
				effect: "none", issues: [
					{ code: "SPEC_PENDING", chunk_id: DIRECT_MODULE, file: DIRECT_FSD_FILE,
						message: expect.stringContaining("run direct_module has no graph execution entry") },
					{ code: "SPEC_PENDING", chunk_id: DIRECT_UNIT, file: DIRECT_TDD_FILE,
						message: expect.stringContaining("run direct_unit has no graph execution entry") },
				],
			} });
			const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
			try {
				expect(await runCliJson(project, confirmArgs, 1)).toEqual(missingExecution);
				const progress = stderr.mock.calls.map(([line]) => JSON.parse(String(line)));
				expect(progress).toContainEqual(expect.objectContaining({
					operationId: expect.any(String), operation: "version.confirm", stage: "validate", status: "started",
				}));
			} finally {
				stderr.mockRestore();
			}
			expect(digestTree(project)).toEqual(beforeShowAndConfirm);
		} finally {
			for (const key of keys) {
				const value = previousEnvironment[key];
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
		}
	}, 90_000);
});
