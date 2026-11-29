// [TDD]-cli_dispatcher:TEST
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parse as parseYaml } from "yaml";
import { dispatch, runCli } from "../src/cli/dispatcher.js";
import { createCoreApi } from "../src/index.js";
import type { ApiResult, CoreApi, CoreResult, Decision, DeliveryPointer, GraphChanges, RollbackScope, SpecGraph, TextRef } from "../src/index.js";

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
		GIT_COMMITTER_NAME: "CLI consumer", GIT_COMMITTER_EMAIL: "cli@example.invalid", npm_config_cache: path.join(home, "npm-cache"),
		npm_config_userconfig: path.join(home, "npmrc"), npm_config_globalconfig: path.join(home, "npm-globalrc") };
}

describe("unit_cli_dispatcher", () => {
	it.each([
		["version", "status"],
		["version", "status", "v1.0", "--capabilities"],
		["version", "status", "--capabilities", "--capabilities"],
		["version", "status", "v1.0", "--include-review-context"],
		["prd", "create", "[PRD]-demo", "--evolution-file", "input.json", "--content", "legacy"],
		["fsd", "confirm", "--review-context", "--review-file", "review.json"],
		["codegen", "prepare", "[TDD]-demo", "--artifact-action", "invalid"],
		["version", "revert", "v1.0", "--rollback-kind", "invalid"],
		["acceptance", "set", "node test", "--unknown-option"],
	])("rejects conflicting or malformed extended CLI argv without effects: %j", async (...argv) => {
		const root = mkTmp(), before = digestTree(root), previous = process.cwd();
		process.chdir(root);
		try { expect(await dispatch(argv)).toMatchObject({ ok: false, code: "USAGE_ERROR" }); }
		finally { process.chdir(previous); }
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
		for (const flags of [["--content-mode", "unknown"], ["--content-mode"], ["--content-mode", "inline", "--content-mode=references"]]) {
			expect(await dispatchIn(project, ["codegen", "prepare", id, ...flags])).toMatchObject({ ok: false, code: "USAGE_ERROR" });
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

	it("resolves all three real owners and passes a CLI generation token unchanged to Node", async () => {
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
			let inputNumber = 0;
			const save = (value: object): string => {
				const file = path.join(carriers, "输入 " + ++inputNumber + ".json");
				fs.writeFileSync(file, JSON.stringify(value), "utf8");
				return file;
			};
			const run = async (argv: string[]): Promise<SuccessData> => apiData(await dispatchIn(project, argv));
			const version = "v0.1", protocol = "spec-evolution/1";
			const prdRoot = "[PRD]-direct_cli", fsdRoot = "[FSD]-direct_cli", tddRoot = "[TDD]-direct_greeting";
			const responsibility = fsdRoot + ":greeting", moduleTest = fsdRoot + ":TEST", unitTest = tddRoot + ":TEST";
			const prdFile = "prd/" + prdRoot + ".md", fsdFile = "fsd/" + fsdRoot + ".md", tddFile = "tdd/" + tddRoot + ".md";
			const target = "src/direct_greeting.mjs", unitTarget = "tests/direct_unit.test.mjs", moduleTarget = "tests/direct_module.test.mjs";
			const request = "建立可独立验收的问候功能\n保留原输入及非 ASCII 字节 雪 🧪";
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
			expect(await run(["tdd", "confirm"])).toMatchObject({ phase: "tdd-confirm" });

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
			const extended = await run(["specgraph", "export", "--version", version, "--include-pending-origins"]);
			const { pending_origins, origin_edges, ...current } = extended;
			expect(current).toEqual(exported);
			expect(pending_origins).toEqual([]);
			expect(origin_edges).toEqual([]);
			const owners = [
				{ id: tddRoot, kind: "tdd-root", file: tddFile, targetFile: target, program: "export const marker = 'code';\n" },
				{ id: unitTest, kind: "tdd-test", file: tddFile, targetFile: unitTarget, program: "// unit marker\n" },
				{ id: moduleTest, kind: "fsd-test", file: fsdFile, targetFile: moduleTarget, program: "// module marker\n" },
			] as const;
			for (const owner of owners) {
				const identity = { owner_chunk_id: owner.id, owner_file: owner.file, owner_kind: owner.kind, target_file: owner.targetFile };
				const references = owner.kind === "tdd-root";
				const memory = apiData(await apiIn(project, (core) => core.delivery.prepare({ ownerChunkId: owner.id, version,
					...(references ? { contentMode: "references" as const } : {}) })));
				const previous = process.cwd();
				const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
				let pointer: DeliveryPointer;
				try {
					process.chdir(project);
					const args = ["codegen", "prepare", owner.id];
					if (references) args.push("--content-mode=references", "--version", version);
					expect(await runCli(args)).toBe(0);
					expect(stdout).toHaveBeenCalledOnce();
					const result = JSON.parse(String(stdout.mock.calls[0]?.[0])) as ApiResult<DeliveryPointer>;
					pointer = apiData(result);
				} finally {
					stdout.mockRestore();
					process.chdir(previous);
				}
				expect(pointer).toMatchObject({ ...identity, version, bytes: memory.bytes, sha256: memory.sha256, generation_token: expect.any(String) });
				if (owner.kind === "tdd-root") expect(pointer.tdd_root).toBe(owner.id);
				else expect(pointer).not.toHaveProperty("tdd_root");
				const bundle = fs.readFileSync(pointer.bundle_path);
				expect(bundle).toEqual(Buffer.from(memory.content, "utf8"));
				expect(bundle.length).toBe(pointer.bytes);
				expect(createHash("sha256").update(bundle).digest("hex")).toBe(pointer.sha256);
				if (references) {
					const { mode, texts, content_refs } = JSON.parse(bundle.toString("utf8")) as {
						mode: string; texts: string[]; content_refs: TextRef[];
					};
					expect(mode).toBe("generation-content-references");
					expect(content_refs.length).toBeGreaterThan(0);
					const markdown = Buffer.concat(content_refs.map(({ text_index, start_byte, end_byte }) => {
						const text = texts[text_index];
						if (text === undefined) throw new Error(`Missing bundle text ${text_index}`);
						const sourceBytes = Buffer.from(text, "utf8");
						expect(start_byte).toBeGreaterThanOrEqual(0);
						expect(end_byte).toBeGreaterThanOrEqual(start_byte);
						expect(end_byte).toBeLessThanOrEqual(sourceBytes.length);
						return sourceBytes.subarray(start_byte, end_byte);
					})).toString("utf8");
					expect(markdown.startsWith("# AIT source bundle\n\n")).toBe(true);
					expect(markdown).toContain(`"chunk":${JSON.stringify(owner.id)},"file":${JSON.stringify(owner.file)}`);
					expect(markdown).toContain("导出 greet。以你好，开头并直接拼接字符串姓名。");
					const target = markdown.split("\n## Current target artifact\n\n")[1];
					if (target === undefined) throw new Error("Missing bundle target artifact section");
					expect(JSON.parse(target)).toEqual({ target_file: owner.targetFile, state: "absent", sha256: null, bytes: 0 });
				}
				const artifact = path.join(project, owner.targetFile);
				fs.mkdirSync(path.dirname(artifact), { recursive: true });
				fs.writeFileSync(artifact, owner.program);
				const receipt = apiData(await apiIn(project, (core) => core.generation.registerReceipt({ generationToken: pointer.generation_token })));
				expect(receipt).toMatchObject({ ...identity, version, bundle_sha256: pointer.sha256,
					artifact_sha256: createHash("sha256").update(owner.program).digest("hex") });
				expect(await run(["codegen", "receipt", "--generation-token", pointer.generation_token])).toEqual(receipt);
			}
			const verify = await run(["codegen", "verify", "--version", version]);
			expect(verify).toMatchObject({ passed: true, findings: [] });
			const beforeReject = digestTree(project);
			const bundlesBeforeReject = digestTree(bundleRoot);
			for (const [ownerChunkId, selected, code] of [
				[tddRoot, "baseline", "PHASE_NOT_OPEN"],
				[responsibility, version, "SPEC_INVALID"],
				["[TDD]-absent", version, "MISSING_ENDPOINT"],
			] as const) {
				const rejected = await dispatchIn(project, ["codegen", "prepare", ownerChunkId, "--version", selected]);
				expect(rejected).toMatchObject({ ok: false, code });
				expect(rejected).toEqual(await apiIn(project, (core) => core.delivery.prepare({ ownerChunkId, version: selected, output: "file" })));
			}
			const rollback: RollbackScope = { kind: "artifacts", ownerChunkIds: [unitTest] };
			const previewArgv = ["version", "revert", version, "--preview", "--rollback-file"];
			const both = save({ ...rollback, tddRootIds: [tddRoot] });
			expect(await dispatchIn(project, [...previewArgv, both])).toMatchObject({ ok: false, code: "USAGE_ERROR" });
			const preview = await run([...previewArgv, save(rollback)]);
			expect(preview).toMatchObject({ version, preview: true, scope: rollback, issues: [] });
			expect(preview).toEqual(apiData(await apiIn(project, (core) => core.version.revert({ version, rollback, preview: true }))));
			expect(digestTree(project)).toEqual(beforeReject);
			expect(digestTree(bundleRoot)).toEqual(bundlesBeforeReject);
		} finally {
			for (const key of keys) {
				const value = previousEnvironment[key];
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
		}
	}, 90_000);
});
