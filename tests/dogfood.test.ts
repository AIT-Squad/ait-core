// [TDD]-dogfood_tests — 真实 tarball 安装、升级与 CLI / Node 各自独立闭环验收。
// 固定宿主生成器仅验证交付/制品/回执机制，不证明 LLM 的语义质量。
// 受管写入只经安装后的公开入口；测试只直接写临时 fixture 与制品。

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import type { CoreResult } from "../src/api/types.js";
import { initProject as initializeLegacyFixture } from "../src/init/init-manager.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(HERE, "..");
const BUILD_HINT =
	"构建产物缺失、为空或陈旧。请先执行 npm run build 再跑本测试。";
const TARGET_FILE = "src/core.cjs";
const LONG_TIMEOUT = 240_000;
const PUBLIC_FUNCTIONS = ["createCoreApi", "dispatch"];

let tmpDirs: string[] = [];
let dogfoodTestTimedOut = false;
function assertDogfoodFixtureActive(): void {
	if (dogfoodTestTimedOut) throw new Error("Prior dogfood timeout retained its original installation child and HOME; later actions cannot replace them");
}
beforeEach(() => { assertDogfoodFixtureActive(); });
const isolatedKeys = ["HOME", "USERPROFILE", "XDG_CONFIG_HOME", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_COUNT", "GIT_TERMINAL_PROMPT", "GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_COMMON_DIR", "GIT_NAMESPACE", "GIT_CONFIG", "GIT_CONFIG_PARAMETERS", "GIT_TEMPLATE_DIR", "GIT_AUTHOR_DATE", "GIT_COMMITTER_DATE", "GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL", "npm_config_cache"];
const originalEnvironment = new Map(isolatedKeys.map((key) => [key, process.env[key]]));
let privateHome: string | undefined;
function isolateEnvironment(): void {
	assertDogfoodFixtureActive();
	if (privateHome !== undefined) return;
	privateHome = fs.mkdtempSync(path.join(os.tmpdir(), "ait-dgh-")); tmpDirs.push(privateHome);
	fs.writeFileSync(path.join(privateHome, "gitconfig"), "[user]\n\tname = Dogfood Test\n\temail = dogfood@example.invalid\n[commit]\n\tgpgSign = false\n[tag]\n\tgpgSign = false\n", "utf8");
	for (const key of isolatedKeys) delete process.env[key];
	Object.assign(process.env, { HOME: privateHome, USERPROFILE: privateHome, XDG_CONFIG_HOME: path.join(privateHome, "xdg"),
		GIT_CONFIG_GLOBAL: path.join(privateHome, "gitconfig"), GIT_CONFIG_SYSTEM: path.join(privateHome, "gitconfig"), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_COUNT: "0", GIT_TERMINAL_PROMPT: "0",
		GIT_AUTHOR_NAME: "Dogfood Test", GIT_AUTHOR_EMAIL: "dogfood@example.invalid", GIT_COMMITTER_NAME: "Dogfood Test", GIT_COMMITTER_EMAIL: "dogfood@example.invalid", npm_config_cache: path.join(privateHome, "npm-cache") });
}

function mkTmp(): string {
	isolateEnvironment();
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ait-dogfood-含空格 测试-"));
	tmpDirs.push(dir);
	return dir;
}

afterEach((context) => {
	const timedOut = context.task.result?.errors?.some((error) => /timed out|timeout of/i.test(error.message)) ?? false;
	if (timedOut || context.task.result?.state === "fail") {
		const diagnostic = fs.mkdtempSync(path.join(os.tmpdir(), "ait-dogfood-retained-"));
		fs.writeFileSync(path.join(diagnostic, "retained-test-result.json"), JSON.stringify({
			test: context.task.name, timedOut, roots: [...tmpDirs], retained: true,
			errors: context.task.result?.errors?.map((error) => error.message) ?? [],
		}, null, 2) + "\n");
		console.error(JSON.stringify({ dogfoodTest: context.task.name, timedOut, diagnostic, retainedRoots: [...tmpDirs] }));
		if (timedOut) dogfoodTestTimedOut = true;
	}
	if (dogfoodTestTimedOut) return;
	for (const [key, value] of originalEnvironment) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
	for (const dir of tmpDirs.reverse()) {
		// 只删除本例新建的项目/安装目录及其 codegen 调用返回的独立临时目录。
		const resolved = path.resolve(dir);
		if (path.dirname(resolved) !== fs.realpathSync(os.tmpdir()) ||
			!/^ait-(dogfood|codegen|dgh)-/.test(path.basename(resolved))) {
			throw new Error(`拒绝清理未归本例所有的目录：${resolved}`);
		}
		if (context.task.result?.state === "fail") console.error(JSON.stringify({ dogfoodFixture: resolved, retained: true }));
		else fs.rmSync(resolved, { recursive: true, force: true, maxRetries: 3 });
	}
	tmpDirs = [];
	privateHome = undefined;
});

interface BinRun {
	status: number;
	stdout: string;
	stderr: string;
}

function runNode(
	exe: string,
	args: string[],
	cwd: string,
	timeoutMs = 60_000,
	options: { env?: NodeJS.ProcessEnv; windowsVerbatimArguments?: boolean } = {},
): Promise<BinRun> {
	assertDogfoodFixtureActive();
	return new Promise((resolve, reject) => {
		const child = spawn(exe, args, { cwd, windowsHide: true, ...options });
		let stdout = "";
		let stderr = "";
		child.stdout.setEncoding("utf8");
		child.stderr.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => { stdout += chunk; });
		child.stderr.on("data", (chunk: string) => { stderr += chunk; });
		let timedOut = false; let failure: Error | undefined;
		const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, timeoutMs);
		const onError = (error: Error): void => { failure = error; };
		child.once("error", onError);
		// close 在 stdout/stderr 排空后发生，避免只读到半段 JSON。
		child.once("close", (code) => {
			clearTimeout(timer); child.removeListener("error", onError);
			if (timedOut) reject(new Error(`子进程超时（${timeoutMs}ms）：${exe} ${args.join(" ")}\n${stderr}`));
			else if (failure !== undefined) reject(failure); else resolve({ status: code ?? -1, stdout, stderr });
		});
	});
}

async function runNpm(args: string[], cwd: string): Promise<BinRun> {
	// Windows 不直接 spawn npm.cmd：由 Node 执行同一 npm CLI，参数始终走 argv。
	const cli = process.env.npm_execpath ??
		path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
	if (fs.existsSync(cli) && /\.[cm]?js$/i.test(cli)) {
		return runNode(process.execPath, [cli, ...args], cwd, LONG_TIMEOUT);
	}
	if (process.platform === "win32") {
		throw new Error("无法定位 npm.cmd 对应的 npm-cli.js；请通过 npm test 运行安装验收。");
	}
	return runNode("npm", args, cwd, LONG_TIMEOUT);
}

interface PackageManifest {
	name: string;
	version: string;
	main: string;
	types: string;
	bin: { ait: string };
	scripts: { prepack: string; pretest: string };
	engines: { node: string };
}

interface PackResult {
	filename: string;
	version: string;
	files: { path: string }[];
}

interface Installation {
	consumer: string;
	packageRoot: string;
	bin: string;
	manifest: PackageManifest;
	pack: PackResult;
	tarball: string;
}

function assertBuild(project = PROJECT_ROOT): void {
	const sourceRoot = path.join(project, "src");
	expect(fs.existsSync(sourceRoot), BUILD_HINT).toBe(true);
	const sources: string[] = [];
	const collect = (directory: string): void => {
		for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
			const file = path.join(directory, entry.name);
			if (entry.isDirectory()) collect(file);
			else if (entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts")) sources.push(file);
		}
	};
	collect(sourceRoot);
	expect(sources.length, BUILD_HINT).toBeGreaterThan(0);
	for (const source of sources.sort()) {
		const modified = fs.statSync(source).mtimeMs;
		const relative = path.relative(sourceRoot, source).slice(0, -3);
		for (const extension of [".js", ".d.ts"]) {
			const artifact = path.join(project, "dist", "src", relative + extension);
			const diagnostic = `${BUILD_HINT}\n源码：${source}\n构建产物：${artifact}`;
			expect(fs.existsSync(artifact), diagnostic).toBe(true);
			const stat = fs.statSync(artifact);
			expect(stat.isFile(), diagnostic).toBe(true);
			expect(stat.size, diagnostic).toBeGreaterThan(0);
			expect(stat.mtimeMs, diagnostic).toBeGreaterThanOrEqual(modified);
		}
	}
}

async function packPackage(source: string, destination: string, builtCopy = false): Promise<PackResult> {
	// pretest 已构建全仓；测试中的 prepack 不能重写其它测试正在加载的共享 worker。
	// 升级 staging 仅复用此前通过校验的 tarball 分发文件，不含源码/tsconfig。
	if (!builtCopy) assertBuild(source);
	const args = ["pack", "--json", "--ignore-scripts", "--pack-destination", destination];
	const result = await runNpm(args, source);
	expect(result.status, `npm pack 失败：${result.stderr}\n${result.stdout}`).toBe(0);
	const packs = JSON.parse(result.stdout) as PackResult[];
	expect(packs).toHaveLength(1);
	const pack = packs[0]!;
	const files = pack.files.map((file) => file.path.replace(/\\/g, "/"));
	expect(files).toEqual(expect.arrayContaining([
		"package.json", "README.md", "dist/src/index.js", "dist/src/index.d.ts", "dist/src/bin.js",
		"dist/src/api/worker.js", "dist/src/api/types.d.ts", "docs/node-api.md", "docs/cli.md",
	]));
	for (const file of files) {
		expect(file, `不应进入 tarball：${file}`).toMatch(/^(?:dist\/src\/|package\.json$|README\.md$|docs\/(?:node-api|cli)\.md$)/);
		expect(file).not.toMatch(/(?:^|\/)(?:project-docs|tests|tmp|\.claude)(?:\/|$)|session.*\.txt$/i);
	}
	expect(fs.statSync(path.join(destination, pack.filename)).size).toBeGreaterThan(0);
	return pack;
}

async function installTarball(consumer: string, tarball: string, pack: PackResult): Promise<Installation> {
	expect(path.isAbsolute(tarball)).toBe(true);
	const result = await runNpm(["install", tarball, "--no-audit", "--no-fund"], consumer);
	expect(result.status,
		`真实 tarball 安装失败（含依赖下载等环境失败，不可 skip 或改用 link）：${result.stderr}\n${result.stdout}`,
	).toBe(0);
	const packageRoot = path.join(consumer, "node_modules", "ait-core");
	expect(fs.lstatSync(packageRoot).isSymbolicLink()).toBe(false);
	const manifest = JSON.parse(fs.readFileSync(path.join(packageRoot, "package.json"), "utf8")) as PackageManifest;
	expect(manifest.name).toBe("ait-core");
	expect(manifest.version).toBe(pack.version);
	expect(manifest.scripts.prepack).toBe("npm run build");
	expect(manifest.scripts.pretest).toBe("npm run build");
	expect(manifest.engines.node).toBe(">=22");
	for (const entry of [manifest.main, manifest.types, manifest.bin.ait, "README.md", "docs/node-api.md", "docs/cli.md"]) {
		const absolute = path.resolve(packageRoot, entry);
		expect(absolute.startsWith(packageRoot + path.sep)).toBe(true);
		expect(fs.statSync(absolute).isFile(), `安装包入口不存在：${entry}`).toBe(true);
		expect(fs.statSync(absolute).size).toBeGreaterThan(0);
	}
	const readme = fs.readFileSync(path.join(packageRoot, "README.md"), "utf8");
	for (const document of ["docs/node-api.md", "docs/cli.md"]) expect(readme).toContain(document);
	return { consumer, packageRoot, manifest, pack, tarball, bin: path.resolve(packageRoot, manifest.bin.ait) };
}

async function makeInstallation(): Promise<Installation> {
	const tarballDir = mkTmp();
	const pack = await packPackage(PROJECT_ROOT, tarballDir);
	const consumer = mkTmp();
	fs.writeFileSync(path.join(consumer, "package.json"), JSON.stringify({ private: true, type: "module" }));
	return installTarball(consumer, path.join(tarballDir, pack.filename), pack);
}

function runBin(installation: Installation, cwd: string, argv: string[]): Promise<BinRun> {
	expect(installation.bin.startsWith(installation.packageRoot + path.sep)).toBe(true);
	return runNode(process.execPath, [installation.bin, ...argv], cwd);
}

async function legacyProject(installation: Installation, project: string): Promise<void> {
	// Historical baseline is produced by the retained genuine legacy owner;
	// all subsequent compatibility behavior runs the actual installed package.
	initializeLegacyFixture(project, { name: "demo" });
	await runOk(installation, project, ["init", "--refresh-wrapper"], "bin");
}

function runWrapper(installation: Installation, cwd: string, argv: string[]): Promise<BinRun> {
	const wrapper = path.join(cwd, "project-docs", ".ait",
		process.platform === "win32" ? "ait-cli.cmd" : "ait-cli");
	expect(fs.statSync(wrapper).isFile(), `项目 wrapper 不存在：${wrapper}`).toBe(true);
	const content = fs.readFileSync(wrapper, "utf8");
	expect(content).toContain(installation.bin);
	expect(content).toContain(process.execPath);
	if (process.platform !== "win32") return runNode(wrapper, argv, cwd);

	// cmd 的命令文本只含固定环境变量名；正文/路径不插入 shell 字符串。
	// 延迟展开避免调用 shell 提前解释参数，wrapper 自身仍负责原样转发。
	const env = { ...process.env };
	const parameters = [wrapper, ...argv].map((arg, index) => {
		expect(arg, "Windows wrapper fixture 参数不得含双引号或 NUL；正文可用 --content-file")
			.not.toMatch(/["\0]/);
		const name = `AIT_DOGFOOD_ARG_${index}`;
		env[name] = arg.replace(/(\\+)$/, "$1$1");
		return `"!${name}!"`;
	});
	return runNode(process.env.ComSpec ?? "cmd.exe", [
		"/d", "/s", "/v:on", "/c", `"${parameters.join(" ")}"`,
	], cwd, 60_000, { env, windowsVerbatimArguments: true });
}

/** 只允许业务事实；字段值为 null 也不是已移除。 */
function assertNoAdvice(value: unknown): void {
	if (value === null || typeof value !== "object") return;
	for (const [key, child] of Object.entries(value)) {
		expect(["next_action", "next_call", "required_next_call"]).not.toContain(key);
		assertNoAdvice(child);
	}
}

/** 单 JSON、无流程建议；失败保留原有三个字段。 */
function parseSingleJson(run: BinRun): CoreResult {
	const diagnostic = `exit=${run.status}\nstdout:\n${run.stdout}\nstderr:\n${run.stderr}`;
	const lines = run.stdout.split(/\r?\n/).filter((line) => line.trim().length > 0);
	expect(lines, diagnostic).toHaveLength(1);
	let result: CoreResult;
	try {
		result = JSON.parse(lines[0]!) as CoreResult;
	} catch {
		throw new Error(`入口未输出合法 JSON：${diagnostic}`);
	}
	assertNoAdvice(result);
	if (result.ok) {
		expect(Object.keys(result).sort()).toEqual(["data", "ok"]);
		expect(result.data).not.toBeNull();
		expect(typeof result.data).toBe("object");
	} else {
		expect(Object.keys(result).sort()).toEqual(result.details === undefined ? ["code", "error", "ok"] : ["code", "details", "error", "ok"]);
		if (result.code === "TRANSPORT_RESULT_UNKNOWN") expect(result).not.toHaveProperty("details");
		if (result.details !== undefined) {
			expect(Object.keys(result.details).sort()).toEqual(["effect", "issues", "retryable"]);
			expect(["none", "rolled_back", "partial"]).toContain(result.details.effect);
			expect(typeof result.details.retryable).toBe("boolean");
			expect(Array.isArray(result.details.issues)).toBe(true);
		}
		expect(typeof result.error).toBe("string");
		expect(typeof result.code).toBe("string");
	}
	return result;
}

async function runOk(
	installation: Installation, cwd: string, argv: string[], entry: "wrapper" | "bin" = "wrapper",
): Promise<Record<string, unknown>> {
	const res = await (entry === "bin" ? runBin : runWrapper)(installation, cwd, argv);
	expect(res.status, `entry=${entry} argv=${JSON.stringify(argv)}\n${res.stdout}\n${res.stderr}`).toBe(0);
	const result = parseSingleJson(res);
	if (!result.ok) throw new Error(`命令失败：${res.stdout}`);
	return result.data;
}

async function runError(
	installation: Installation, cwd: string, argv: string[], code = "USAGE_ERROR",
	entry: "wrapper" | "bin" = "wrapper",
) {
	const res = await (entry === "bin" ? runBin : runWrapper)(installation, cwd, argv);
	expect(res.status, `entry=${entry} argv=${JSON.stringify(argv)}\n${res.stdout}\n${res.stderr}`).toBe(1);
	const result = parseSingleJson(res);
	if (result.ok) throw new Error(`应失败的命令成功：${res.stdout}`);
	expect(result.code).toBe(code);
	return result;
}

function stringField(data: Record<string, unknown>, key: string): string {
	expect(typeof data[key], key).toBe("string");
	return data[key] as string;
}

/** 相对路径 → 原始字节，用于零落盘与安装升级不修改项目历史的断言。 */
function treeSnapshot(dir: string): Map<string, string> {
	const out = new Map<string, string>();
	const walk = (cur: string): void => {
		for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
			const abs = path.join(cur, entry.name);
			if (entry.isDirectory()) walk(abs);
			else out.set(path.relative(dir, abs), fs.readFileSync(abs).toString("base64"));
		}
	};
	walk(dir);
	return out;
}

const IMPORT_PROBE = String.raw`
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import childProcess from "node:child_process";
import net from "node:net";
import http from "node:http";
import https from "node:https";
import { fileURLToPath } from "node:url";
import { syncBuiltinESMExports } from "node:module";
const modules = path.join(process.cwd(), "node_modules");
const cwd = process.cwd();
const restore = [];
function patch(object, name, replacement) {
  const original = object[name];
  if (typeof original !== "function") return;
  object[name] = replacement(original);
  restore.push(() => { object[name] = original; });
}
const forbidden = (name) => () => { throw new Error("import 时发生 IO：" + name); };
const reads = ["readFile", "readFileSync", "readdir", "readdirSync", "stat", "statSync", "lstat", "lstatSync", "access", "accessSync", "existsSync", "realpath", "realpathSync", "readlink", "readlinkSync", "open", "openSync"];
for (const object of [fs, fsp]) {
  for (const name of reads) patch(object, name, (original) => function (...args) {
    const input = args[0] instanceof URL ? fileURLToPath(args[0]) : String(args[0]);
    const target = path.resolve(input);
    // Node 自身加载包文件必然读磁盘；项目/其它路径访问不属于模块加载。
    if (!target.startsWith(modules + path.sep)) throw new Error("import 访问项目：" + name + " " + target);
    if (name.startsWith("open") && args[1] !== undefined && !["r", "rs"].includes(args[1])) throw new Error("import 写入文件");
    return original.apply(object, args);
  });
  for (const name of ["writeFile", "writeFileSync", "appendFile", "appendFileSync", "mkdir", "mkdirSync", "mkdtemp", "mkdtempSync", "rm", "rmSync", "unlink", "unlinkSync", "rename", "renameSync", "copyFile", "copyFileSync", "createWriteStream", "createReadStream", "watch"])
    patch(object, name, () => forbidden(name));
}
for (const name of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]) patch(childProcess, name, () => forbidden(name));
for (const [object, names] of [[net, ["connect", "createConnection"]], [http, ["request", "get"]], [https, ["request", "get"]]])
  for (const name of names) patch(object, name, () => forbidden(name));
patch(process.stdout, "write", () => forbidden("stdout"));
patch(process.stderr, "write", () => forbidden("stderr"));
syncBuiltinESMExports();
let api, core;
try { api = await import("ait-core"); core = api.createCoreApi(); }
finally { for (const undo of restore.reverse()) undo(); syncBuiltinESMExports(); }
const first = await api.dispatch(["--version"]);
const second = await api.dispatch(["--version"]);
const named = await core.project.documentVersion();
let privateImport;
try { await import("ait-core/dist/src/api/core.js"); } catch (error) { privateImport = error.code; }
console.log(JSON.stringify({ names: Object.keys(api).sort(), functions: Object.values(api).every((value) => typeof value === "function"), first, second, named, privateImport, alive: true, cwdUnchanged: process.cwd() === cwd }));
`;

// 在真实 consumer 中编译；具名方法的 DTO、交付重载和旧接口移除均从安装包声明验证。
const PUBLIC_TYPES = String.raw`
import { createCoreApi, dispatch } from "ait-core";
import type * as T from "ait-core";
// @ts-expect-error 旧包根函数已移除
import { getSessionContext, evaluateWriteGuard, issueGenerationToken, registerGenerationReceipt, verifyGenerationReceipts } from "ait-core";
// @ts-expect-error 内部项目路径不再公开
import type { ProjectRoot } from "ait-core";
// @ts-expect-error 操作建议类型已移除
import type { NextAction } from "ait-core";
// @ts-expect-error 旧交付输入不再公开
import type { GenerationDeliveryInput } from "ait-core";
// @ts-expect-error 旧守卫内部输入不再公开
import type { GuardInput } from "ait-core";
// @ts-expect-error 分发文件也不能绕过包根 exports
import { executeOperation } from "ait-core/dist/src/api/operations.js";
const events: T.CoreProgressEvent[] = [];
const options: T.CoreApiOptions = { onProgress: event => events.push(event) };
const core: T.CoreApi = createCoreApi(options);
const version: T.VersionInput = { version: "v0.1" };
const optionalVersion: T.OptionalVersionInput = {};
const init: T.InitInput = { name: "demo", check: false, refreshWrapper: false };
const revert: T.VersionRevertInput & {preview?:false} = { ...version, confirm: true };
const prd: T.PrdInput = { id: "[PRD]-demo", content: "text", contextToken: "token", action: "add", file: "[PRD]-demo" };
const document: T.DocumentInput = { id: "[TDD]-core", parent: "[FSD]-demo:core", content: "text", skipContext: true, overrides: "[TDD]-old" };
const decompose: T.DecomposeInput = { parentSplit: "[FSD]-demo:core", childRootId: "[FSD]-child", content: "text" };
const delivery: T.DeliveryPrepareInput = { tddRootId: "[TDD]-core", output: Math.random() > .5 ? "file" : "memory" };
const graph: T.GraphQueryInput = { target: "[TDD]-core", direction: "in", rels: ["derives", "decomposes", "details", "depends_on"], version: "baseline" };
const impact: T.GraphImpactInput = { target: "[TDD]-core" };
const search: T.SearchInput = { query: "core", scope: "all", regexp: false };
const summary: T.BaselineSummaryInput = { scope: "prd" };
const save: T.StateSaveInput = { ...version, format: "json" };
const acceptance: T.AcceptanceSetInput = { command: "node src/core.cjs" };
const push: T.PushInput = { dryRun: true };
const receipt: T.GenerationReceiptInput & {artifactAction?:never} = { generationToken: "token" };
const generation: T.GenerationStatusInput = { ...version, tddRootId: "[TDD]-core" };
const guard: T.GuardEvaluateInput = { toolName: "write", input: { path: "src/core.cjs" } };
const argv: Promise<T.CoreResult> = dispatch(["--version"]);
const presented: Promise<T.CliDispatchResult> = dispatch(["baseline-summary"], options);
const projectVersion: T.R<T.DocumentVersionResult> = core.project.documentVersion();
const initialized: T.R<T.InitResponse> = core.project.init(init);
const created: T.R<T.VersionCreateResult> = core.version.create(version);
const committed: T.R<T.VersionCommitResult> = core.version.commit(version);
const status: T.R<T.VersionStatus> = core.version.status(version);
const confirmed: T.R<T.VersionConfirmResult> = core.version.confirm(version);
const merged: T.R<T.VersionMergeResult> = core.version.merge(version);
const reverted: T.R<T.VersionRevertResult> = core.version.revert(revert);
const tags: T.R<T.BackfillTagsResult> = core.version.backfillTags();
const history: T.R<T.VersionListResult> = core.version.list();
const inspection: T.R<T.VersionInspection> = core.version.inspect(version);
const prdWritten: T.R<T.DocumentResult> = core.prd.create(prd);
const prdConfirmed: T.R<T.LayerConfirmResult> = core.prd.confirm();
const prdReverted: T.R<T.LayerRevertResult> = core.prd.revert();
const fsdWritten: T.R<T.DocumentResult> = core.fsd.create(document);
const fsdConfirmed: T.R<T.LayerConfirmResult> = core.fsd.confirm();
const fsdReverted: T.R<T.LayerRevertResult> = core.fsd.revert();
const decomposed: T.R<T.DecomposeResult> = core.fsd.decompose(decompose);
const tddWritten: T.R<T.DocumentResult> = core.tdd.create(document);
const tddConfirmed: T.R<T.LayerConfirmResult> = core.tdd.confirm();
const tddReverted: T.R<T.LayerRevertResult> = core.tdd.revert();
const memory: T.R<T.MemoryDelivery> = core.delivery.prepare({ tddRootId: "[TDD]-core" });
const explicitMemory: T.R<T.MemoryDelivery> = core.delivery.prepare({ tddRootId: "[TDD]-core", output: "memory" });
const file: T.R<T.DeliveryPointer> = core.delivery.prepare({ tddRootId: "[TDD]-core", output: "file" });
const either: T.R<T.MemoryDelivery | T.DeliveryPointer | T.DeletionMemory | T.DeletionPointer> = core.delivery.prepare(delivery);
const queried: T.R<T.DepsResult> = core.graph.query(graph);
const impacted: T.R<T.ImpactResult> = core.graph.impact(impact);
const synced: T.R<T.SpecGraph> = core.graph.sync();
const exported: T.R<T.SpecGraph> = core.graph.export(optionalVersion);
const validated: T.R<T.ValidationReport> = core.graph.validateNewModel();
const found: T.R<T.SearchResult> = core.search.query(search);
const summarized: T.R<T.BaselineSummary> = core.search.baselineSummary(summary);
const stats: T.R<T.BaselineStats> = core.search.baselineStats();
const panel: T.R<T.StatePanel> = core.state.get();
const markdown: T.R<T.MarkdownState> = core.state.render(optionalVersion);
const saved: T.R<T.StateSaveResult> = core.state.save(save);
const indexed: T.R<T.BaselineIndex> = core.index.rebuild();
const set: T.R<T.AcceptanceConfigResult> = core.acceptance.set(acceptance);
const shown: T.R<T.AcceptanceConfigResult> = core.acceptance.show();
const ran: T.R<T.AcceptanceResult> = core.acceptance.run();
const pushed: T.R<T.PushReport> = core.publish.push(push);
const session: T.R<T.SessionContext> = core.session.get();
const registered: T.R<T.GenerationReceipt> = core.generation.registerReceipt(receipt);
const verified: T.R<T.GenerationVerification> = core.generation.verifyReceipts(version);
const generationStatus: T.R<T.GenerationStatus> = core.generation.status(generation);
const policy: T.R<T.EffectiveGovernancePolicy> = core.governance.getPolicy();
const decision: T.ApiResult<T.GuardDecision> = core.guard.evaluate(guard);
void [core.project.init(), core.graph.export(), core.graph.validateNewModel(optionalVersion),
  core.search.baselineSummary(), core.state.get(optionalVersion), core.state.render(),
  core.state.save(), core.publish.push()];
type Groups = [T.ProjectApi, T.VersionApi, T.PrdApi, T.FsdApi, T.TddApi, T.DeliveryApi, T.GraphApi,
  T.SearchApi, T.StateApi, T.IndexApi, T.AcceptanceApi, T.PublishApi, T.SessionApi, T.GenerationApi, T.GovernanceApi, T.GuardApi];
type SupportingTypes = [T.CliPresentation, T.ProgressStage, T.ProgressStatus, T.Direction, T.LayerScope,
  T.SearchScope, T.StateFormat, T.GitAvailability, T.InitResult, T.ProjectCheckResult, T.VersionPhase,
  T.GovernanceFinding, T.DiscussionResult, T.DocumentWrittenResult, T.DecomposeWrittenResult,
  T.EdgeRef, T.SkipContextAudit, T.DeliveryMetadata, T.ViewEdge, T.Spec, T.StoredEdge, T.BaselineChunkEntry,
  T.Violation, T.SearchHit, T.BaselineSummaryItem, T.PushResult, T.LayerCounts, T.VersionSummary,
  T.GenerationItemStatus, T.BackfillSkip, T.BackfillSkipReason];
memory.then(result => { if (result.ok) {
  const content: string = result.data.content;
  const state: "loaded" | "absent" | "unreadable" = result.data.target_state;
  // @ts-expect-error 默认内存交付没有文件指针
  result.data.bundle_path;
  // @ts-expect-error 具名结果没有流程建议
  result.data.next_action;
  void [content, state];
} });
file.then(result => { if (result.ok) {
  const pointer: string = result.data.bundle_path;
  // @ts-expect-error 文件交付不展开正文
  result.data.content;
  void pointer;
} });
// @ts-expect-error guard 保持同步
const asyncGuard: T.R<T.GuardDecision> = core.guard.evaluate(guard);
// @ts-expect-error 不接受自定义项目目录
createCoreApi({ cwd: "/tmp/project" });
// @ts-expect-error 不支持取消
createCoreApi({ signal: new AbortController().signal });
// @ts-expect-error 方法输入也不支持取消
core.acceptance.run({ cancel: true });
// @ts-expect-error PRD 不接受 parent
core.prd.create({ id: "[PRD]-demo", parent: "parent" });
// @ts-expect-error decompose 不接受多余 id
core.fsd.decompose({ ...decompose, id: "extra" });
// @ts-expect-error 旧方向不保留别名
core.graph.query({ target: "id", direction: "from" });
// @ts-expect-error 非法关系不能成为公开类型
core.graph.query({ target: "id", rels: ["implements"] });
// @ts-expect-error all 仅属 CLI 输入
core.search.baselineSummary({ scope: "all" });
// @ts-expect-error format 仅属 CLI 展示
core.search.baselineSummary({ format: "yaml" });
// @ts-expect-error Node 令牌输入使用 camelCase
core.generation.registerReceipt({ generation_token: "token" });
// @ts-expect-error 不提供独立签发接口
core.generation.issueToken({});
// @ts-expect-error 不提供二次读取交付接口
core.delivery.read({});
// @ts-expect-error exactOptionalPropertyTypes 不接受显式 undefined
core.project.init({ name: undefined });
`;

async function assertPublicEntry(installation: Installation): Promise<void> {
	const probe = path.join(installation.consumer, "import-probe.mjs");
	fs.writeFileSync(probe, IMPORT_PROBE);
	const before = treeSnapshot(installation.consumer);
	const result = await runNode(process.execPath, [probe], installation.consumer);
	expect(result.status, result.stderr).toBe(0);
	expect(result.stderr).toBe("");
	const lines = result.stdout.trim().split(/\r?\n/);
	expect(lines).toHaveLength(1);
	const report = JSON.parse(lines[0]!) as Record<string, unknown>;
	expect(report.names).toEqual(PUBLIC_FUNCTIONS);
	expect(report.functions).toBe(true);
	expect(report.alive).toBe(true);
	expect(report.cwdUnchanged).toBe(true);
	expect(report.first).toEqual(report.second);
	expect(report.first).toEqual(report.named);
	expect(report.privateImport).toBe("ERR_PACKAGE_PATH_NOT_EXPORTED");
	assertNoAdvice(report);
	const bin = await runBin(installation, installation.consumer, ["--version"]);
	expect(bin.status).toBe(0);
	expect(parseSingleJson(bin)).toEqual(report.first);
	expect(treeSnapshot(installation.consumer)).toEqual(before);

	// 编译器仅充当开发工具；类型必须从 consumer 中安装的 .d.ts 解析。
	const types = path.join(installation.consumer, "public-types.mts");
	fs.writeFileSync(types, PUBLIC_TYPES);
	const checked = await runNode(process.execPath, [
		path.join(PROJECT_ROOT, "node_modules", "typescript", "bin", "tsc"),
		"--noEmit", "--strict", "--exactOptionalPropertyTypes", "--noUncheckedIndexedAccess",
		"--module", "NodeNext", "--moduleResolution", "NodeNext", "--target", "ES2022",
		"--skipLibCheck", "--listFiles", types,
	], installation.consumer);
	expect(checked.status, checked.stdout + checked.stderr).toBe(0);
	const listed = checked.stdout.replace(/\\/g, "/");
	expect(listed).toContain(path.resolve(installation.packageRoot, installation.manifest.types).replace(/\\/g, "/"));
	expect(listed).not.toContain(path.join(PROJECT_ROOT, "src").replace(/\\/g, "/") + "/");
}

function prdContent(offset: number): string {
	return [
		"<!-- @id:[PRD]-demo -->", "# demo PRD", "", `本次偏移量：${offset}。`, "",
		"<!-- @id:[PRD]-demo:req1 -->", "## req1", "",
		"**用户故事:** 作为用户，我希望通过可执行制品计算偏移量，以便验证安装后生成周期。", "",
		"### 验收标准", "",
		`1. WHEN 输入数值 2 THEN 系统 SHALL 返回 ${2 + offset}。`,
		`2. WHEN 输入数值 -2 THEN 系统 SHALL 返回 ${-2 + offset}。`, "",
	].join("\n");
}

function fsdContent(offset: number): string {
	return [
		"<!-- @id:[FSD]-demo -->", "# demo 功能分解", "", `本次偏移量：${offset}。`, "",
		"<!-- @id:[FSD]-demo:core -->", "## core", "",
		"```yaml", 'derives: ["[PRD]-demo:req1"]', "```", "",
		"提供 addOffset(value)，按本次需求计算数值偏移。", "",
		"<!-- @id:[FSD]-demo:TEST -->", "## TEST", "",
		"执行生成制品内的数值断言；成功退出 0，错误预期退出 1。", "",
	].join("\n");
}

function tddContent(offset: number): string {
	return [
		"<!-- @id:[TDD]-core -->", "# core TDD", "",
		"```yaml", `target_file: ${TARGET_FILE}`, "```", "",
		`实现 addOffset(value)，返回 value + ${offset}。`,
		"使用 CommonJS JavaScript，导出 addOffset；直接执行时校验 2、-2、0 三个输入。",
		"可选 argv[2] 覆盖第一个断言的预期值；断言失败退出 1，成功静默退出 0。", "",
	].join("\n");
}

async function writeDocument(
	installation: Installation, project: string, layer: string, id: string,
	content: string, parent?: string,
): Promise<void> {
	const argv = [layer, "create", id, ...(parent === undefined ? [] : ["--parent", parent])];
	const before = treeSnapshot(project);
	const background = await runOk(installation, project, argv);
	expect(background.mode).toBe("discussion-context");
	expect(treeSnapshot(project)).toEqual(before);
	const contentFile = path.join(mkTmp(), "content.md");
	fs.writeFileSync(contentFile, content);
	const written = await runOk(installation, project, [
		...argv, "--content-file", contentFile,
		"--context-token", stringField(background, "context_token"),
	]);
	expect(written.mode).toBe("written");
}

/** 固定 TDD 的测试宿主生成器：完整读/校验 bundle 后只写指向的制品。 */
function generateArtifact(project: string, pointer: Record<string, unknown>, offset: number): string {
	expect(Object.hasOwn(pointer, "content")).toBe(false);
	expect(Object.hasOwn(pointer, "target_state")).toBe(false);
	const bundlePath = stringField(pointer, "bundle_path");
	expect(path.isAbsolute(bundlePath)).toBe(true);
	expect(bundlePath.startsWith(project + path.sep)).toBe(false);
	const bundleDir = path.dirname(bundlePath);
	expect(path.dirname(bundleDir)).toBe(fs.realpathSync(os.tmpdir()));
	expect(path.basename(bundleDir)).toMatch(/^ait-codegen-/);
	tmpDirs.push(bundleDir);
	const bytes = fs.readFileSync(bundlePath);
	expect(bytes.length).toBe(pointer.bytes);
	expect(createHash("sha256").update(bytes).digest("hex")).toBe(pointer.sha256);
	const text = bytes.toString("utf8");
	expect(text).toContain(tddContent(offset).trim());
	expect(text).toContain("[FSD]-demo:core");
	expect(text).toContain("[PRD]-demo:req1");
	expect(pointer.target_file).toBe(TARGET_FILE);
	expect(pointer.tdd_root).toBe("[TDD]-core");
	const match = /实现 addOffset\(value\)，返回 value \+ (\d+)。/.exec(text);
	expect(match).not.toBeNull();
	const actualOffset = Number(match![1]);
	expect(actualOffset).toBe(offset);
	const target = path.resolve(project, stringField(pointer, "target_file"));
	expect(target.startsWith(project + path.sep)).toBe(true);
	fs.mkdirSync(path.dirname(target), { recursive: true });
	fs.writeFileSync(target, [
		'"use strict";', 'const assert = require("node:assert/strict");',
		`function addOffset(value) { return value + ${actualOffset}; }`,
		"module.exports = { addOffset };", "if (require.main === module) {",
		`  assert.equal(addOffset(2), Number(process.argv[2] ?? ${2 + actualOffset}));`,
		`  assert.equal(addOffset(-2), ${-2 + actualOffset});`,
		`  assert.equal(addOffset(0), ${actualOffset});`, "}", "",
	].join("\n"));
	return target;
}

async function registerReceipt(
	installation: Installation, project: string, pointer: Record<string, unknown>, entry: "node" | "cli",
) {
	let report: { receipt: Record<string, unknown>; verification: Record<string, unknown> };
	if (entry === "cli") {
		const args = ["codegen", "receipt", "--generation-token", stringField(pointer, "generation_token")];
		const receipt = await runOk(installation, project, args);
		expect(await runOk(installation, project, args)).toEqual(receipt);
		report = { receipt, verification: await runOk(installation, project, [
			"codegen", "verify", "--version", stringField(pointer, "version"),
		]) };
	} else {
		const script = path.join(installation.consumer, "receipt.mjs");
		fs.writeFileSync(script, `
import { createCoreApi } from "ait-core";
const [generationToken, version] = process.argv.slice(2);
const core = createCoreApi();
const receipt = await core.generation.registerReceipt({ generationToken });
const verification = await core.generation.verifyReceipts({ version });
console.log(JSON.stringify({ receipt, verification }));
`);
		const result = await runNode(process.execPath, [
			script, stringField(pointer, "generation_token"), stringField(pointer, "version"),
		], project);
		expect(result.status, result.stderr).toBe(0);
		expect(result.stderr).toBe("");
		const lines = result.stdout.trim().split(/\r?\n/);
		expect(lines).toHaveLength(1);
		const envelopes = JSON.parse(lines[0]!) as { receipt: CoreResult; verification: CoreResult };
		assertNoAdvice(envelopes);
		expect(envelopes.receipt.ok).toBe(true);
		expect(envelopes.verification.ok).toBe(true);
		if (!envelopes.receipt.ok || !envelopes.verification.ok) throw new Error(result.stdout);
		report = { receipt: envelopes.receipt.data, verification: envelopes.verification.data };
	}
	assertNoAdvice(report);
	expect(report.receipt.version).toBe(pointer.version);
	expect(report.receipt.tdd_root).toBe(pointer.tdd_root);
	expect(report.receipt.target_file).toBe(pointer.target_file);
	expect(report.receipt.bundle_sha256).toBe(pointer.sha256);
	expect(report.receipt.artifact_sha256).toBe(createHash("sha256")
		.update(fs.readFileSync(path.join(project, TARGET_FILE))).digest("hex"));
	expect(report.verification.passed).toBe(true);
	expect(report.verification.findings).toEqual([]);
}

async function assertMerged(installation: Installation, project: string, version: string, offset: number) {
	const status = await runOk(installation, project, ["version", "status", version]);
	expect(status.phase).toBe("merged");
	expect(status.working).toEqual([]);
	expect(status.staged).toEqual([]);
	const validated = await runOk(installation, project, ["specgraph", "validate-new-model"]);
	expect(validated.passed).toBe(true);
	expect(validated.violations).toEqual([]);
	const docs = path.join(project, "project-docs", "docs");
	const prd = fs.readFileSync(path.join(docs, "prd", "[PRD]-demo.md"), "utf8");
	const fsd = fs.readFileSync(path.join(docs, "fsd", "[FSD]-demo.md"), "utf8");
	expect(prd).toContain(`本次偏移量：${offset}。`);
	expect(prd).toContain(`系统 SHALL 返回 ${2 + offset}。`);
	expect(fsd).toContain(`本次偏移量：${offset}。`);
	expect(fsd).not.toContain("derives:");
	expect(fs.readFileSync(path.join(docs, "tdd", "[TDD]-core.md"), "utf8"))
		.toContain(tddContent(offset).trim());
	const graph = await runOk(installation, project, ["specgraph", "export"]);
	const specs = graph.specs as { uri: string; chunk_id: string; file: string }[];
	const edges = graph.edges as { src: string; dst: string; rel: string }[];
	expect(specs.map((spec) => spec.chunk_id).sort()).toEqual([
		"[FSD]-demo", "[FSD]-demo:TEST", "[FSD]-demo:core", "[PRD]-demo", "[PRD]-demo:req1", "[TDD]-core",
	]);
	const byUri = new Map(specs.map((spec) => [spec.uri, spec.chunk_id]));
	const links = edges.map((edge) => ({ src: byUri.get(edge.src), dst: byUri.get(edge.dst), rel: edge.rel }));
	for (const link of links) {
		expect(link.src).toBeDefined();
		expect(link.dst).toBeDefined();
	}
	expect(links).toEqual(expect.arrayContaining([
		{ src: "[PRD]-demo", dst: "[FSD]-demo", rel: "derives" },
		{ src: "[PRD]-demo:req1", dst: "[FSD]-demo:core", rel: "derives" },
		{ src: "[FSD]-demo:core", dst: "[TDD]-core", rel: "details" },
	]));
	const targets: string[] = [];
	for (const tdd of specs.filter((spec) => spec.chunk_id.startsWith("[TDD]-"))) {
		const file = tdd.file.endsWith(".md") ? tdd.file : tdd.file + ".md";
		const content = fs.readFileSync(path.join(docs, file), "utf8");
		const target = /^target_file: (.+)$/m.exec(content)?.[1];
		expect(target).toBeDefined();
		targets.push(target!);
		expect(fs.statSync(path.join(project, target!)).isFile()).toBe(true);
		expect(links.filter((link) => link.rel === "details" && link.dst === tdd.chunk_id)).toHaveLength(1);
	}
	expect(targets).toEqual([TARGET_FILE]);
	expect(new Set(targets).size).toBe(targets.length);
	const artifact = await runNode(process.execPath, [path.join(project, TARGET_FILE), String(2 + offset)], project);
	expect(artifact.status, artifact.stderr).toBe(0);
	expect((await runOk(installation, project, ["--version"])).version).toBe(version);
}

async function runFullCycle(
	installation: Installation, project: string, version: string, offset: number, receiptEntry: "node" | "cli" = "node",
) {
	await runOk(installation, project, ["version", "create", version]);
	await writeDocument(installation, project, "prd", "[PRD]-demo", prdContent(offset));
	await runOk(installation, project, ["prd", "confirm"]);
	await writeDocument(installation, project, "fsd", "[FSD]-demo", fsdContent(offset), "[PRD]-demo");
	await runOk(installation, project, ["fsd", "confirm"]);
	await writeDocument(installation, project, "tdd", "[TDD]-core", tddContent(offset), "[FSD]-demo:core");
	await runOk(installation, project, ["tdd", "confirm"]);
	// 未传 --version，必须选择当前活动版本，升级后的第二周期也不能回落基线。
	const pointer = await runOk(installation, project, ["codegen", "prepare", "[TDD]-core"]);
	expect(pointer.version).toBe(version);
	const target = generateArtifact(project, pointer, offset);
	const generated = await runNode(process.execPath, [target], project);
	expect(generated.status, generated.stderr).toBe(0);
	await registerReceipt(installation, project, pointer, receiptEntry);

	await runOk(installation, project, ["acceptance", "set", "node src/core.cjs 999"]);
	const failed = await runOk(installation, project, ["acceptance", "run"]);
	expect(failed).toMatchObject({ ran: true, passed: false, exitCode: 1 });
	await runError(installation, project, ["version", "confirm", version], "ACCEPTANCE_FAILED");
	await runOk(installation, project, ["acceptance", "set", "node src/core.cjs"]);
	expect(await runOk(installation, project, ["acceptance", "run"]))
		.toMatchObject({ ran: true, passed: true, exitCode: 0 });
	await runOk(installation, project, ["version", "confirm", version]);
	await runOk(installation, project, ["version", "merge", version]);
	await assertMerged(installation, project, version, offset);
}

// 此脚本只 import 包根 createCoreApi。全流程在同一 Node 宿主内消费 memory，
// 不调用 dispatch、argv 适配或 AIT 子进程，也不把交付正文经 stdout 传回测试。
const NODE_CYCLE = String.raw`
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { createCoreApi } from "ait-core";
const project = process.cwd();
const events = [];
const core = createCoreApi({ onProgress: event => {
  events.push(event);
  throw new Error("展示回调失败不应改变业务结果");
} });
function noAdvice(value) {
  if (value === null || typeof value !== "object") return;
  for (const [key, child] of Object.entries(value)) {
    assert.ok(!["next_action", "next_call", "required_next_call"].includes(key), key);
    noAdvice(child);
  }
}
function value(result) {
  noAdvice(result);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(Object.keys(result).sort(), ["data", "ok"]);
  return result.data;
}
function error(result, code) {
  noAdvice(result);
  assert.deepEqual(Object.keys(result).sort(), result.details===undefined?["code", "error", "ok"]:["code", "details", "error", "ok"]);
  if(result.code==='TRANSPORT_RESULT_UNKNOWN')assert.equal(Object.hasOwn(result,'details'),false);
  assert.equal(result.ok, false);
  assert.equal(result.code, code);
  assert.equal(typeof result.error, "string");
}
function snapshot(directory) {
  const files = {};
  const walk = current => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const target = path.join(current, entry.name);
      if (entry.isDirectory()) walk(target);
      else files[path.relative(directory, target)] = fs.readFileSync(target).toString("base64");
    }
  };
  walk(directory);
  return files;
}
// 工厂必须惰性且绑定创建时目录；后续调用不能偷偷 chdir。
assert.equal(fs.existsSync(path.join(project, "project-docs")), true);
const beforeInitialize = snapshot(project);
process.chdir(fixture.unbound);
value(await core.project.init({ name: "demo" }));
assert.deepEqual(snapshot(project), beforeInitialize);
assert.deepEqual(fs.readdirSync(fixture.unbound), []);
assert.equal(process.cwd(), fixture.unbound);
const version = fixture.version;
const initial = snapshot(project);
const session = value(await core.session.get());
assert.equal(session.project_root, project);
assert.equal(session.active_version, null);
const initializedSummary = value(await core.search.baselineSummary());
assert.equal(initializedSummary.scope, "all");
assert.deepEqual(initializedSummary.items.map(({ id, heading }) => ({ id, heading }))
  .sort((left, right) => left.id.localeCompare(right.id)), [
  { id: "[FSD]-demo", heading: "demo 功能分解根" },
  { id: "[PRD]-demo", heading: "demo 产品 PRD" },
]);
assert.equal(session.baseline_empty, false);
assert.doesNotMatch(session.text, /next_action|next_call|required_next_call|下一步|codegen prepare/);
error(await core.state.get(), "NO_VERSION");
error(await core.acceptance.run({ cancel: true }), "USAGE_ERROR");
error(await core.graph.query({ target: "x", direction: "from" }), "USAGE_ERROR");
error(await core.graph.query({ target: "x", direction: "to" }), "USAGE_ERROR");
assert.deepEqual(snapshot(project), initial);
assert.equal(value(await core.guard.evaluate({ toolName: "write", input: { path: "src/core.cjs" } })).decision, "allow");
value(await core.version.create({ version }));
const beforeGate = snapshot(project);
error(await core.fsd.create({ id: "[FSD]-demo", parent: "[PRD]-demo" }), "PRD_NOT_CONFIRMED");
error(await core.prd.create({ id: "[PRD]-demo", content: fixture.prd }), "CONTEXT_TOKEN_INVALID");
assert.deepEqual(snapshot(project), beforeGate);
for (const layer of ["prd", "fsd", "tdd"]) {
  const intent = layer === "prd" ? { id: "[PRD]-demo" }
    : layer === "fsd" ? { id: "[FSD]-demo", parent: "[PRD]-demo" }
    : { id: "[TDD]-core", parent: "[FSD]-demo:core" };
  const before = snapshot(project);
  const discussion = value(await core[layer].create(intent));
  assert.equal(discussion.mode, "discussion-context");
  assert.deepEqual(snapshot(project), before);
  const written = value(await core[layer].create({ ...intent, content: fixture[layer], contextToken: discussion.context_token }));
  assert.equal(written.mode, "written");
  if (layer === "tdd") error(await core.delivery.prepare({ tddRootId: intent.id }), "TDD_NOT_CONFIRMED");
  value(await core[layer].confirm());
}
const temporaryFile = path.join(fixture.transferTemp, "not-a-directory");
fs.writeFileSync(temporaryFile, "memory delivery must not use this path");
const oldEnvironment = Object.fromEntries(["TMP", "TEMP", "TMPDIR"].map(key => [key, process.env[key]]));
let delivery;
try {
  for (const key of Object.keys(oldEnvironment)) process.env[key] = temporaryFile;
  delivery = value(await core.delivery.prepare({ tddRootId: "[TDD]-core" }));
} finally {
  for (const [key, oldValue] of Object.entries(oldEnvironment)) {
    if (oldValue === undefined) delete process.env[key]; else process.env[key] = oldValue;
  }
}
assert.deepEqual(fs.readdirSync(fixture.transferTemp), ["not-a-directory"]);
assert.equal(fs.readFileSync(temporaryFile, "utf8"), "memory delivery must not use this path");
assert.equal(Object.hasOwn(delivery, "bundle_path"), false);
assert.equal(delivery.target_state, "absent");
assert.equal(delivery.version, version);
assert.equal(delivery.target_file, fixture.target);
assert.equal(delivery.tdd_root, "[TDD]-core");
assert.equal(delivery.bytes, Buffer.byteLength(delivery.content, "utf8"));
assert.equal(delivery.sha256, createHash("sha256").update(delivery.content, "utf8").digest("hex"));
for (const text of [fixture.tdd.trim(), "[FSD]-demo:core", "[PRD]-demo:req1"])
  assert.ok(delivery.content.includes(text), text);
assert.doesNotMatch(delivery.content, /next_action|next_call|required_next_call/);
const offset = Number(/实现 addOffset\(value\)，返回 value \+ (\d+)。/.exec(delivery.content)?.[1]);
assert.equal(offset, fixture.offset);
const target = path.resolve(project, delivery.target_file);
assert.ok(target.startsWith(project + path.sep));
fs.mkdirSync(path.dirname(target), { recursive: true });
fs.writeFileSync(target, [
  '"use strict";', 'const assert = require("node:assert/strict");',
  "function addOffset(value) { return value + " + offset + "; }",
  "module.exports = { addOffset };", "if (require.main === module) {",
  "assert.equal(addOffset(2), Number(process.argv[2] ?? " + (2 + offset) + "));",
  "assert.equal(addOffset(-2), " + (-2 + offset) + ");",
  "assert.equal(addOffset(0), " + offset + ");", "}", "",
].join("\n"));
const artifact = createRequire(import.meta.url)(target);
for (const input of [2, -2, 0]) assert.equal(artifact.addOffset(input), input + offset);
const receipt = value(await core.generation.registerReceipt({ generationToken: delivery.generation_token }));
assert.equal(receipt.bundle_sha256, delivery.sha256);
assert.equal(receipt.artifact_sha256, createHash("sha256").update(fs.readFileSync(target)).digest("hex"));
assert.deepEqual(value(await core.generation.registerReceipt({ generationToken: delivery.generation_token })), receipt);
const verification = value(await core.generation.verifyReceipts({ version }));
assert.equal(verification.passed, true);
assert.deepEqual(verification.findings, []);
value(await core.acceptance.set({ command: "node src/core.cjs 999" }));
assert.deepEqual(value(await core.acceptance.run()), { ran: true, passed: false, exitCode: 1 });
error(await core.version.confirm({ version }), "ACCEPTANCE_FAILED");
value(await core.acceptance.set({ command: "node src/core.cjs" }));
assert.deepEqual(value(await core.acceptance.run()), { ran: true, passed: true, exitCode: 0 });
assert.equal(value(await core.version.confirm({ version })).passed, true);
assert.equal(value(await core.version.inspect({ version })).confirmation.state, "valid");
value(await core.version.merge({ version }));
const mergedSnapshot = snapshot(project);
const status = value(await core.version.status({ version }));
assert.equal(status.phase, "merged");
assert.deepEqual(status.working, []);
assert.deepEqual(status.staged, []);
assert.equal(value(await core.version.inspect({ version })).confirmation.state, "not_applicable");
const history = value(await core.version.list()).versions;
assert.deepEqual(history.map(item => item.version), [version]);
assert.equal(history[0].merged, true);
assert.equal(value(await core.session.get()).active_version, null);
assert.equal(value(await core.session.get()).baseline_empty, false);
assert.equal(value(await core.state.get({ version })).merged, true);
assert.equal(value(await core.graph.validateNewModel()).passed, true);
const query = value(await core.graph.query({ target: "[FSD]-demo:core", direction: "out", rels: ["details"] }));
assert.equal(query.direction, "out");
assert.deepEqual(query.edges.map(({ src, dst, rel }) => ({ src, dst, rel })), [
  { src: "[FSD]-demo:core", dst: "[TDD]-core", rel: "details" },
]);
const summary = value(await core.search.baselineSummary());
assert.equal(summary.scope, "all");
assert.equal(summary.items.length, 6);
const prdSummary = value(await core.search.baselineSummary({ scope: "prd" }));
assert.deepEqual(prdSummary.items.map(item => item.id).sort(), ["[PRD]-demo", "[PRD]-demo:req1"]);
const fsdSummary = value(await core.search.baselineSummary({ scope: "fsd" }));
assert.equal(fsdSummary.scope, "fsd");
assert.deepEqual(fsdSummary.items.map(item => item.id).sort(), ["[FSD]-demo", "[FSD]-demo:TEST", "[FSD]-demo:core"]);
const stats = value(await core.search.baselineStats());
assert.deepEqual(stats.docs, { prd: 1, fsd: 1, tdd: 1 });
assert.equal(stats.chunks, 6);
assert.deepEqual(stats.versions, [version]);
assert.equal(Object.hasOwn(stats, "items"), false);
assert.equal(value(await core.project.documentVersion()).version, version);
assert.deepEqual(snapshot(project), mergedSnapshot);
assert.equal(process.cwd(), fixture.unbound);
assert.deepEqual(fs.readdirSync(fixture.unbound), []);
const deliveryEvents = events.filter(event => event.operation === "delivery.prepare");
assert.ok(deliveryEvents.some(event => event.stage === "assemble" && event.status === "completed"));
assert.ok(deliveryEvents.some(event => event.stage === "register_delivery" && event.status === "completed"));
assert.ok(deliveryEvents.every(event => event.stage !== "write_bundle"));
for (const event of events) {
  assert.equal(typeof event.operationId, "string");
  assert.ok(event.operationId.length > 0);
  assert.ok(["started", "completed", "failed"].includes(event.status));
}
console.log(JSON.stringify({ ok: true, data: { phase: status.phase, version, mode: "memory", target: delivery.target_file, summary, prdSummary, fsdSummary, stats, query } }));
`;

async function makeProjectWithVersion(installation: Installation): Promise<string> {
	const dir = mkTmp();
	await legacyProject(installation, dir);
	await runOk(installation, dir, ["version", "create", "v0.1"]);
	return dir;
}

async function prdTokenOf(installation: Installation, dir: string): Promise<string> {
	const bg = await runOk(installation, dir, ["prd", "create", "[PRD]-demo"]);
	expect(bg.mode).toBe("discussion-context");
	return stringField(bg, "context_token");
}

function prdWorkspaceFile(dir: string): string {
	return path.join(dir, "project-docs", "versions", "v0.1", "prd", "[PRD]-demo.md");
}

describe("legacy兼容：安装后的混合入口闭环（CLI + Node）", () => {
	it("缺 build 时明确失败并提示 npm run build", () => { assertBuild(); });

	it("真实 tarball 安装 → 项目 wrapper + Node 混合入口生成/回执/验收/合入 → 升级并刷新 wrapper → 下一混合入口闭环", async () => {
		const sourcePackage = fs.readFileSync(path.join(PROJECT_ROOT, "package.json"));
		const sourceLock = fs.readFileSync(path.join(PROJECT_ROOT, "package-lock.json"));
		const installed = await makeInstallation();
		await assertPublicEntry(installed);
		const project = mkTmp();
		await legacyProject(installed, project);
		await runFullCycle(installed, project, "v0.1", 1);
		const history = treeSnapshot(project);
		const wrapper = path.join(project, "project-docs", ".ait",
			process.platform === "win32" ? "ait-cli.cmd" : "ait-cli");
		const wrapperBeforeUpgrade = fs.readFileSync(wrapper);

		// 复制实际 tarball 已展开的分发文件，只在独立副本提高测试包版本。
		const staging = mkTmp();
		for (const file of installed.pack.files) {
			const destination = path.join(staging, file.path);
			fs.mkdirSync(path.dirname(destination), { recursive: true });
			fs.copyFileSync(path.join(installed.packageRoot, file.path), destination);
		}
		const manifestFile = path.join(staging, "package.json");
		const manifest = JSON.parse(fs.readFileSync(manifestFile, "utf8")) as PackageManifest;
		const [major, minor, patch] = manifest.version.split(".");
		manifest.version = `${major}.${minor}.${Number(patch) + 1}-dogfood`;
		fs.writeFileSync(manifestFile, JSON.stringify(manifest, null, 2) + "\n");
		const upgradedTarballs = mkTmp();
		const nextPack = await packPackage(staging, upgradedTarballs, true);
		const upgraded = await installTarball(installed.consumer, path.join(upgradedTarballs, nextPack.filename), nextPack);
		expect(upgraded.manifest.version).toBe(manifest.version);
		expect(upgraded.manifest.version).not.toBe(installed.manifest.version);
		expect(upgraded.tarball).not.toBe(installed.tarball);
		expect(upgraded.bin).toBe(installed.bin);
		await assertPublicEntry(upgraded);
		const refreshed = await runOk(upgraded, project, ["init", "--refresh-wrapper"], "bin");
		expect(refreshed.createdFiles).toEqual([]);
		expect(fs.readFileSync(wrapper)).toEqual(wrapperBeforeUpgrade);
		expect((await runOk(upgraded, project, ["--version"])).version).toBe("v0.1");
		expect(treeSnapshot(project)).toEqual(history);
		expect(fs.readFileSync(path.join(PROJECT_ROOT, "package.json"))).toEqual(sourcePackage);
		expect(fs.readFileSync(path.join(PROJECT_ROOT, "package-lock.json"))).toEqual(sourceLock);
		// 此相邻测试版本只验证安装替换机制，不冒充真实历史发布兼容性。
		await runFullCycle(upgraded, project, "v0.2", 2);
	}, 600_000);

	it("安装 bin 与项目 wrapper 的单 JSON/退出码和未知命令、未知参数零落盘回归", async () => {
		const installation = await makeInstallation();
		const empty = mkTmp();
		expect((await runOk(installation, empty, ["--version"], "bin")).version).toBe("unversioned");
		const unknown = await runError(installation, empty, ["frobnicate"], "USAGE_ERROR", "bin");
		expect(unknown.error.length).toBeGreaterThan(0);
		expect(fs.readdirSync(empty)).toEqual([]);
		const dir = await makeProjectWithVersion(installation);
		const before = treeSnapshot(dir);
		const error = await runError(installation, dir, ["prd", "create", "[PRD]-x", "--nope"]);
		expect(error.error).toContain("--nope");
		for (const flag of ["--nope", "--bogus-flag"]) {
			const result = await runError(installation, dir, ["version", "create", "v9.9", flag]);
			expect(result.error).toContain(flag);
		}
		expect(treeSnapshot(dir)).toEqual(before);
	}, LONG_TIMEOUT);
});

describe("legacy兼容：正式安装后的独立入口闭环", () => {
	it("CLI-only：项目 wrapper 完成生成、回执、核验、失败验收门禁与合入，无 Node bridge", async () => {
		const installation = await makeInstallation();
		const project = mkTmp();
		await legacyProject(installation, project);
		await runFullCycle(installation, project, "v0.1", 3, "cli");
		expect(fs.existsSync(path.join(installation.consumer, "receipt.mjs"))).toBe(false);
		const before = treeSnapshot(project);
		await runError(installation, project, ["codegen", "receipt"]);
		await runError(installation, project, ["codegen", "verify"]);
		await runError(installation, project, ["codegen", "receipt", "--generation-token", "invalid"], "GENERATION_TOKEN_INVALID");
		// verify 保留既有领域读取的 ENOENT；新版 generation.status 才统一 VERSION_NOT_FOUND。
		const missingVersion = "v9.9";
		const missing = await runError(installation, project, ["codegen", "verify", "--version", missingVersion], "ENOENT");
		expect(missing.error).toContain(missingVersion);
		expect(missing.error.replace(/\\/g, "/")).toContain(
			path.join(project, "project-docs", ".meta", "versions", `${missingVersion}.yaml`).replace(/\\/g, "/"),
		);
		expect(treeSnapshot(project)).toEqual(before);
		for (const direction of ["from", "to"]) {
			await runError(installation, project, ["deps", "[TDD]-core", "--direction", direction]);
			await runError(installation, project, ["specgraph", "query", "[TDD]-core", "--direction", direction]);
		}
		for (const flag of ["--deps", "--implements"]) {
			await runError(installation, project, ["specgraph", "query", "[TDD]-core", flag]);
		}
		expect(treeSnapshot(project)).toEqual(before);
	}, 600_000);

	it("Node-only：包根对象接口完成内存交付与合入；安装 CLI 图/摘要展示与 API 事实一致", async () => {
		const installation = await makeInstallation();
		const project = mkTmp();
		await legacyProject(installation, project);
		const script = path.join(installation.consumer, "node-cycle.mjs");
		const fixture = {
			version: "v0.1", target: TARGET_FILE, offset: 5,
			prd: prdContent(5), fsd: fsdContent(5), tdd: tddContent(5),
			unbound: mkTmp(), transferTemp: mkTmp(),
		};
		fs.writeFileSync(script, `const fixture = ${JSON.stringify(fixture)};\n${NODE_CYCLE}`);
		const run = await runNode(process.execPath, [script], project, LONG_TIMEOUT);
		expect(run.status, run.stdout + run.stderr).toBe(0);
		expect(run.stderr).toBe("");
		const result = parseSingleJson(run);
		if (!result.ok) throw new Error(run.stdout);
		expect(result.data).toMatchObject({ phase: "merged", version: "v0.1", mode: "memory", target: TARGET_FILE });
		// 独立 Node 闭环已结束；下面仅以只读 CLI 检查允许的展示投影。
		const before = treeSnapshot(project);
		const summary = result.data.summary as { scope: string; items: unknown[] };
		const prdSummary = result.data.prdSummary as { scope: string; items: unknown[] };
		const fsdSummary = result.data.fsdSummary as { scope: string; items: unknown[] };
		for (const args of [[], ["--scope", "all"], ["--format", "yaml"]]) {
			const yaml = await runWrapper(installation, project, ["baseline-summary", ...args]);
			expect(yaml.status, yaml.stderr).toBe(0);
			expect(parseYaml(yaml.stdout)).toEqual(summary.items);
		}
		const prdYaml = await runWrapper(installation, project, ["baseline-summary", "--scope", "prd"]);
		expect(prdYaml.status, prdYaml.stderr).toBe(0);
		expect(parseYaml(prdYaml.stdout)).toEqual(prdSummary.items);
		for (const [scope, items] of [["all", summary.items], ["prd", prdSummary.items]] as const) {
			const json = await runWrapper(installation, project, ["baseline-summary", "--scope", scope, "--format", "json"]);
			expect(json.status, json.stderr).toBe(0);
			expect(parseSingleJson(json)).toEqual({ ok: true, data: items });
		}
		expect(await runOk(installation, project, [
			"specgraph", "query", "[FSD]-demo:core", "--details", "--direction", "out", "--version", "baseline",
		])).toEqual(result.data.query);
		const fsdYaml = await runWrapper(installation, project, ["baseline-summary", "--scope", "fsd"]);
		expect(fsdYaml.status, fsdYaml.stderr).toBe(0);
		expect(parseYaml(fsdYaml.stdout)).toEqual(fsdSummary.items);
		expect(treeSnapshot(project)).toEqual(before);
	}, 600_000);
});

describe("legacy兼容：--content-file", () => {
	it("已安装原生 Node bin 的 --content-file/--content 参数契约：独立令牌、落盘字节相同", async () => {
		const installation = await makeInstallation();
		const dirA = await makeProjectWithVersion(installation);
		const dirB = await makeProjectWithVersion(installation);
		const tokenA = await prdTokenOf(installation, dirA);
		const tokenB = await prdTokenOf(installation, dirB);
		// Windows 的 Python/Node .cmd 都会截断多行 --content；本例仅验证安装 bin 的参数契约。
		// 两侧正文显式走原生 Node bin；wrapper 完整闭环继续用 --content-file，不据此宣称多行内联成功。
		const content = prdContent(1);
		await runOk(installation, dirA, [
			"prd", "create", "[PRD]-demo", "--content", content, "--context-token", tokenA,
		], "bin");
		const bodyFile = path.join(mkTmp(), "body.md");
		fs.writeFileSync(bodyFile, content, "utf8");
		await runOk(installation, dirB, [
			"prd", "create", "[PRD]-demo", "--content-file", bodyFile, "--context-token", tokenB,
		], "bin");
		const a = fs.readFileSync(prdWorkspaceFile(dirA));
		const b = fs.readFileSync(prdWorkspaceFile(dirB));
		expect(a.length).toBeGreaterThan(0);
		expect(a.equals(b)).toBe(true);
	}, LONG_TIMEOUT);

	it("与 --content 同现报 USAGE_ERROR 且零落盘", async () => {
		const installation = await makeInstallation();
		const dir = await makeProjectWithVersion(installation);
		const bodyFile = path.join(mkTmp(), "body.md");
		fs.writeFileSync(bodyFile, prdContent(1), "utf8");
		const before = treeSnapshot(dir);
		const err = await runError(installation, dir, [
			"prd", "create", "[PRD]-demo", "--content", "hello", "--content-file", bodyFile,
		]);
		expect(err.error).toContain("--content-file");
		expect(treeSnapshot(dir)).toEqual(before);
	}, LONG_TIMEOUT);

	it("文件不可读报 USAGE_ERROR 且零落盘", async () => {
		const installation = await makeInstallation();
		const dir = await makeProjectWithVersion(installation);
		const before = treeSnapshot(dir);
		const err = await runError(installation, dir, [
			"prd", "create", "[PRD]-demo", "--content-file", path.join(dir, "does-not-exist.md"),
		]);
		expect(err.error).toContain("--content-file");
		expect(treeSnapshot(dir)).toEqual(before);
	}, LONG_TIMEOUT);
});

// Self-contained public DTO planner reused as a technical fixture; no other test suite is imported or executed.
const INSTALLED_FLOW_PLANNER = String.raw`
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {randomUUID,createHash} from 'node:crypto';
const prd='[PRD]-product',root='[FSD]-product',leaf='[FSD]-product-engine';
const rootTest='[TDD]-product_root_tests',leafTest='[TDD]-product_leaf_tests',greet='[TDD]-product_greeting',obsolete='[TDD]-product_obsolete';
const fileOf=id=>(id.startsWith('[PRD]')?'prd/':id.startsWith('[FSD]')?'fsd/':'tdd/')+id+'.md';
const targets={[rootTest]:'tests/root_module.test.mjs',[leafTest]:'tests/leaf_module.test.mjs',[greet]:'src/greeting.mjs',[obsolete]:'src/obsolete.mjs'};
function graph(){return {nodes:{set:[],remove:[]},add:[],remove:[],artifacts:{set:[],remove:[]},tests:{set:[],remove:[]},interfaces:{set:[],remove:[]},uses:{set:[],remove:[]}};}
function node(id,file,layer,parent,role){return {id,file,layer,containing_chunk:parent,role};}
function spec(id,title,text,fsd=false){return '<!-- @id:'+id+' -->\n## '+title+'\n'+text+'\n'+(fsd?'### 对外接口\n':'');}
function testCriteria(id){
  const owner=id.replace(/:TEST$/,''),isRoot=owner===root||owner===rootTest,isLeaf=owner===leaf||owner===leafTest;
  if(owner===greet)return '1. WHEN greet("Ada") is called THEN assert the exact current greeting, its string result, and the final exclamation suffix.\n2. WHEN a number, an empty name, or a name longer than 64 characters is supplied THEN assert USAGE_ERROR, NAME_REQUIRED, or NAME_TOO_LONG respectively; a later valid name still succeeds.\n3. Run unit_greeting from the independent leaf test artifact against this one implementation file.';
  if(owner===obsolete)return '1. WHEN oldGreeting("Ada") is called in the initial product THEN assert "old Ada" and the unique oldGreeting export.\n2. WHEN invalid type, an empty name, or a name longer than 64 characters is supplied THEN assert USAGE_ERROR, NAME_REQUIRED, or NAME_TOO_LONG; a later valid name still succeeds.\n3. The explicit retirement requires the real src/obsolete.mjs file to be absent; an empty file is not deletion.';
  if(isRoot||isLeaf)return '1. Execute '+(isRoot?'quality_root':'quality_leaf')+' in its own filtered Node test process; assert the shared assertion helpers accept matching exports/error codes and reject a missing/extra export, a missing throw, or a wrong code.\n2. Execute '+(isRoot?'module_root and module_root_independent':'module_leaf and unit_greeting')+' as separate required runs against the real greeting implementation; assert exact success and all three rejection boundaries.\n3. '+(round===1?'Execute the real oldGreeting compatibility checks; leaf unit_obsolete independently exercises its own one-file contract.':'Assert src/obsolete.mjs is actually absent after its explicit retirement, while greeting remains usable.')+'\n4. A child module passing does not substitute for this module process; the root independent case repeats the public contract and verifies calls leave the real source bytes unchanged.';
  throw Error('Unknown TEST contract '+id);
}
function tdd(id,title,target){const fence=String.fromCharCode(96).repeat(3),owner=id.replace(/:TEST$/,'');return spec(id,title,id.endsWith(':TEST')?testCriteria(id):'The only output is '+target+'. '+(owner===greet?'Export greet(name: string): string with exact '+(round===1?'Hello, ':'Welcome, ')+'name! output. Require a nonblank name of at most 64 characters; reject invalid type, blank name, or excess length with USAGE_ERROR / NAME_REQUIRED / NAME_TOO_LONG.':owner===obsolete?'Export oldGreeting(name: string): string; successful Ada returns old Ada. Require a nonblank name of at most 64 characters; reject invalid type, blank name, or excess length with USAGE_ERROR / NAME_REQUIRED / NAME_TOO_LONG.':'Generate real named quality, module and contract test cases, using the shared export/error assertion helpers and exact per-run collection filters. No business success is stubbed.')+'\n'+fence+'yaml\ntarget_file: '+target+'\n'+fence);}
function requirement(id,title){return spec(id,title,'**用户故事:** 作为调用者，我希望获得可验证的问候与持续改进，以便在迭代中保留需求身份。\n#### 验收标准\n1. WHEN 输入名称 Ada THEN 系统 SHALL 返回约定问候并保留可诊断拒绝边界。');}
function fsd(id,title,api=''){const text=id.endsWith(':TEST')?testCriteria(id):'This module owns its declared exports and exact success/rejection contract; tests run in independent module and unit processes.';return spec(id,title,text,true)+api+'\n';}
function moduleBinding(which,units,previous){const isRoot=which===root,owner=isRoot?rootTest:leafTest;return {test_chunk:which+':TEST',kind:'module',test_tdd_roots:previous?.test_tdd_roots??[owner],subjects:isRoot?[root+':engine']:[leaf+':greeting',...(round===1?[leaf+':obsolete']:[])],child_tests:isRoot?[leaf+':TEST']:[],unit_targets:units,runs:previous?.runs??(isRoot?[{id:'module_root',test_tdd_root:owner,scenario_chunk:owner+':TEST'},{id:'module_root_independent',test_tdd_root:owner,scenario_chunk:owner+':TEST'}]:[{id:'module_leaf',test_tdd_root:owner,scenario_chunk:owner+':TEST'}])};}
function unitBinding(owner,testRoot,run){return {test_chunk:owner+':TEST',kind:'unit',subjects:[owner],test_tdd_roots:[testRoot],child_tests:[],unit_targets:[],runs:[{id:run,test_tdd_root:testRoot,scenario_chunk:null}]};}
let round=1,hostVersion=null;
const calls=[],delivered=[],decisionsSeen=[];
const nextReviewId=()=>randomUUID().replaceAll('-','_');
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
function draft(context,actualGraph){
  const c=context.evolution,f=c.scope.file,delta=graph(),wanted=[],removed=new Set(),actual=graphFacts(actualGraph),wantedFacts=new Map();
  const put=(id,content,parent,role)=>{wanted.push({id,content});wantedFacts.set(id,node(id,f,c.scope.layer,parent,role));};
  const has=id=>c.required_decisions.some(item=>item.id===id),existingEdges=actual.edges;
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
    if(isRoot){put(root+':engine',fsd(root+':engine','问候边界','export function greet(name: string): string;\nname必填非空白字符串，最多64字符，无默认；返回约定问候；类型错误USAGE_ERROR，空白名称NAME_REQUIRED，超长名称NAME_TOO_LONG；拒绝后可用有效名称另行调用。'),root,'responsibility');
      addEdge(prd,root,'derives');addEdge(prd+':greeting',root+':engine','derives');if(round===1)addEdge(prd+':obsolete',root+':engine','derives');else addEdge(prd+':suffix',root+':engine','derives');
    }else{put(leaf+':greeting',fsd(leaf+':greeting','可复用问候','export function greet(name: string): string;\nname必填非空白字符串，最多64字符，无默认；返回约定问候；类型错误USAGE_ERROR，空白名称NAME_REQUIRED，超长名称NAME_TOO_LONG；拒绝后可用有效名称另行调用。'),leaf,'responsibility');
      if(round===1)put(leaf+':obsolete',fsd(leaf+':obsolete','可退役问候','export function oldGreeting(name: string): string;\nname必填非空白字符串，最多64字符，无默认；返回旧问候；类型错误USAGE_ERROR，空白名称NAME_REQUIRED，超长名称NAME_TOO_LONG；拒绝后可用有效名称另行调用。'),leaf,'responsibility');
      else{removed.add(leaf+':obsolete');removeEdge(leaf+':obsolete',obsolete,'details');
        const previous=actual.tests.find(test=>test.test_chunk===leaf+':TEST');
        if(previous!==undefined)delta.tests.set.push(moduleBinding(leaf,previous.unit_targets.filter(id=>id!==obsolete+':TEST'),previous));}
      addEdge(root+':engine',leaf,'decomposes');}
    put(r+':TEST',fsd(r+':TEST','完整模块TEST'),r,'test');
  }else{
    const owner=c.scope.root_id,retire=round===2&&owner===obsolete;
    if(retire){removed.add(obsolete);removed.add(obsolete+':TEST');
      if(actual.artifacts.some(binding=>binding.tdd_root===obsolete))delta.artifacts.remove.push(obsolete);
      if(actual.tests.some(binding=>binding.test_chunk===obsolete+':TEST'))delta.tests.remove.push(obsolete+':TEST');
      for(const edge of actual.edges.filter(edge=>edge.src===obsolete||edge.src===obsolete+':TEST'||edge.dst===obsolete||edge.dst===obsolete+':TEST'))delta.remove.push(edge);}
    else{put(owner,tdd(owner,'唯一制品设计',targets[owner]),null,'root');put(owner+':TEST',tdd(owner+':TEST','文件级单元TEST',targets[owner]),owner,'test');
      const parent=owner===rootTest?root+':TEST':owner===leafTest?leaf+':TEST':owner===greet?leaf+':greeting':leaf+':obsolete';
      addEdge(parent,owner,'details');if(!has(owner))delta.artifacts.set.push({tdd_root:owner,target_file:targets[owner]});else assert.ok(c.bindings.artifacts.some(binding=>binding.tdd_root===owner&&binding.target_file===targets[owner]),'Current TDD retains its actual one-file binding');
      if(owner===rootTest||owner===leafTest){
        if(!has(owner)){delta.tests.set.push(unitBinding(owner,owner,owner===rootTest?'quality_root':'quality_leaf'));
          const units=(c.bindings.tests.find(test=>test.test_chunk===(owner===rootTest?root:leaf)+':TEST')?.unit_targets??[]).filter(id=>round===1||id!==obsolete+':TEST');
          delta.tests.set.push(moduleBinding(owner===rootTest?root:leaf,units,c.bindings.tests.find(test=>test.test_chunk===(owner===rootTest?root:leaf)+':TEST')));}
      }else if(!has(owner)){delta.tests.set.push(unitBinding(owner,leafTest,owner===greet?'unit_greeting':'unit_obsolete'));
        const before=c.bindings.tests.find(test=>test.test_chunk===leaf+':TEST');
        const units=[...new Set([...(before?.unit_targets??[]).filter(id=>round===1||id!==obsolete+':TEST'),owner+':TEST'])];delta.tests.set.push(moduleBinding(leaf,units,before));}
    }
  }
  for(const id of removed)if(has(id)&&actual.facts.has(id)){delta.nodes.remove.push(id);}
  const wantedMap=new Map(wanted.map(item=>[item.id,item]));
  const currentContent=id=>{const expected=c.required_decisions.find(item=>item.id===id).before_hash,candidates=new Set();for(const source of c.sources.filter(item=>item.view==='current'&&item.state==='active'&&item.file===f)){const marker='<!-- @id:'+id+' -->\n',start=source.content.indexOf(marker);if(start<0)continue;const next=source.content.indexOf('\n<!-- @id:',start+marker.length),raw=source.content.slice(start,next<0?undefined:next+1);if(createHash('sha256').update(raw).digest('hex')===expected)candidates.add(raw);}assert.equal(candidates.size,1,'Expected full exact current chunk bytes for '+id);return [...candidates][0];};
  const decisions=c.required_decisions.map(item=>{const value=wantedMap.get(item.id),changed=value&&currentContent(item.id)!==value.content;return removed.has(item.id)?{id:item.id,action:'delete',reason:'Explicit retirement from the complete current requirement and its real downstream design',before_hash:item.before_hash}:changed?{id:item.id,action:'modify',reason:'Update the complete accepted chunk contract when its actual desired bytes change',before_hash:item.before_hash,content:value.content}:{id:item.id,action:'keep',reason:'Review the actual current source and preserve its exact unchanged contract',before_hash:item.before_hash};});
  let after=null;for(const item of wanted){if(!has(item.id))decisions.push({id:item.id,action:'add',reason:'确属缺少的新规划块',content:item.content,placement:{file:f,after_chunk:after}});after=item.id;}
  for(const [id,fact]of wantedFacts){const previous=actual.facts.get(id),decision=decisions.find(item=>item.id===id);assert.ok(decision);if(previous===undefined){assert.equal(decision.action,'add');delta.nodes.set.push(fact);}else{assert.equal(previous.file,f,'Existing facts stay in the actual discussion file');if(canonicalFact(previous)!==canonicalFact(fact)){assert.ok(decision.action==='keep'||decision.action==='modify');if(decision.action==='keep')Object.assign(decision,{action:'modify',content:currentContent(id),reason:'Explicitly revise a genuinely changed authoritative node fact while preserving its exact original body'});delta.nodes.set.push(fact);}}}
  delta.artifacts.set=delta.artifacts.set.filter(binding=>!actual.artifacts.some(previous=>canonicalFact(previous)===canonicalFact(binding)));
  delta.tests.set=delta.tests.set.filter(binding=>!actual.tests.some(previous=>canonicalCoverage(previous)===canonicalCoverage(binding)));
  for(const fact of delta.nodes.set)assert.ok(decisions.some(decision=>decision.id===fact.id&&(decision.action==='add'||decision.action==='modify')));
  for(const id of delta.nodes.remove)assert.ok(decisions.some(decision=>decision.id===id&&decision.action==='delete'));
  if(c.scope.layer==='tdd'&&round===2&&c.scope.root_id===obsolete){
    assert.equal(decisions.length,c.required_decisions.length);assert.ok(decisions.length>0);
    assert.ok(decisions.every(decision=>decision.action==='delete'),'Retirement decides every original source chunk explicitly');
    assert.equal(delta.tests.set.length,0,'Original TDD deletion does not rewrite an already confirmed parent module');
    calls.push('origin-delete:'+c.scope.file);
  }
  if(decisions.length>0&&decisions.every(decision=>decision.action==='keep')&&canonicalFact(delta)===canonicalFact(graph()))
    calls.push('fresh-current-keep:'+c.scope.file);
  decisionsSeen.push(...decisions.map(item=>item.action));calls.push(c.scope.layer+':'+c.scope.file);
  return {decisions,graph:delta};
}
function artifactFor(delivery){
  if(delivery.target_file==='src/greeting.mjs')return 'export function greet(name){if(typeof name!=="string")throw Object.assign(new TypeError("string required"),{code:"USAGE_ERROR"});if(name.trim()==="")throw Object.assign(Error("name required"),{code:"NAME_REQUIRED"});if(name.length>64)throw Object.assign(Error("name too long"),{code:"NAME_TOO_LONG"});return '+JSON.stringify(round===1?'Hello, ':'Welcome, ')+'+name+"!";}\n';
  if(delivery.target_file==='src/obsolete.mjs')return 'export function oldGreeting(name){if(typeof name!=="string")throw Object.assign(new TypeError("string required"),{code:"USAGE_ERROR"});if(name.trim()==="")throw Object.assign(Error("name required"),{code:"NAME_REQUIRED"});if(name.length>64)throw Object.assign(Error("name too long"),{code:"NAME_TOO_LONG"});return "old "+name;}\n';
  const isRoot=delivery.target_file.includes('root_module'),expected=round===1?'Hello, Ada!':'Welcome, Ada!',quality=isRoot?'quality_root':'quality_leaf';
  const lines=['import test from "node:test";','import assert from "node:assert/strict";','import fs from "node:fs";','import {fileURLToPath} from "node:url";','import * as api from "../src/greeting.mjs";',
    'const greetingFile=fileURLToPath(new URL("../src/greeting.mjs",import.meta.url)),legacyFile=fileURLToPath(new URL("../src/obsolete.mjs",import.meta.url));',
    'function expectCode(call,code){assert.throws(call,{code});}',
    'function expectExports(value,names){assert.deepEqual(Object.keys(value).sort(),[...names].sort());}',
    'function greetingContract(){expectExports(api,["greet"]);assert.equal(api.greet("Ada"),'+JSON.stringify(expected)+');assert.equal(typeof api.greet("Ada"),"string");assert.ok(api.greet("Ada").endsWith("!"));expectCode(()=>api.greet(42),"USAGE_ERROR");expectCode(()=>api.greet(""),"NAME_REQUIRED");expectCode(()=>api.greet("x".repeat(65)),"NAME_TOO_LONG");assert.equal(api.greet("Ada"),'+JSON.stringify(expected)+');}',
    round===1?'async function legacyContract(){assert.equal(fs.existsSync(legacyFile),true);const old=await import("../src/obsolete.mjs");expectExports(old,["oldGreeting"]);assert.equal(old.oldGreeting("Ada"),"old Ada");expectCode(()=>old.oldGreeting(42),"USAGE_ERROR");expectCode(()=>old.oldGreeting(""),"NAME_REQUIRED");expectCode(()=>old.oldGreeting("x".repeat(65)),"NAME_TOO_LONG");assert.equal(old.oldGreeting("Ada"),"old Ada");}':'async function legacyContract(){assert.equal(fs.existsSync(legacyFile),false,"Retired artifact must actually be absent");}',
    'test('+JSON.stringify(quality)+',()=>{expectExports({greet(){}},["greet"]);assert.throws(()=>expectExports({},["greet"]),{code:"ERR_ASSERTION"});assert.throws(()=>expectExports({greet(){},extra(){}},["greet"]),{code:"ERR_ASSERTION"});expectCode(()=>{throw Object.assign(Error("known"),{code:"USAGE_ERROR"});},"USAGE_ERROR");assert.throws(()=>expectCode(()=>{},"USAGE_ERROR"),{code:"ERR_ASSERTION"});assert.throws(()=>expectCode(()=>{throw Object.assign(Error("wrong"),{code:"OTHER"});},"USAGE_ERROR"),{code:"ERR_ASSERTION"});});',
    'test('+JSON.stringify(isRoot?'module_root':'module_leaf')+',async()=>{greetingContract();await legacyContract();});'];
  if(isRoot)lines.push('test("module_root_independent",async()=>{const before=fs.readFileSync(greetingFile);greetingContract();await legacyContract();assert.equal(api.greet("Ada"),'+JSON.stringify(expected)+');assert.deepEqual(fs.readFileSync(greetingFile),before);});');
  else{lines.push('test("unit_greeting",()=>greetingContract());');if(round===1)lines.push('test("unit_obsolete",async()=>legacyContract());');}
  return lines.join('\n')+'\n';
}
function runCommand(run){const owners={quality_root:rootTest,quality_leaf:leafTest,unit_greeting:leafTest,unit_obsolete:leafTest,module_root:rootTest,module_leaf:leafTest,module_root_independent:rootTest};assert.equal(run.test_tdd_root,owners[run.id],'Every required run selects its real test artifact');assert.ok(round===1||run.id!=='unit_obsolete','Retired unit has no current run');const target=targets[run.test_tdd_root];assert.ok(target);return '"'+process.execPath+'" --test --test-name-pattern="^'+run.id+'$" "'+target+'"';}
const host={
  async propose(context){assert.ok(context.context_token);assert.ok(context.evolution);hostVersion=context.version;const result=host.readGraph===undefined?await createCoreApi().graph.export({version:context.version,includePendingOrigins:true}):await host.readGraph(context.version);assert.equal(result.ok,true,JSON.stringify(result));return draft(context,result.data);},
  async modules(){return [{id:root,parent:prd},{id:leaf,parentSplit:root+':engine',childRootId:leaf}];},
  async tdds(){
    assert.equal(typeof hostVersion,'string','Select origins from the same actual version just discussed');
    const result=host.readGraph===undefined?await createCoreApi().graph.export({version:hostVersion,includePendingOrigins:true}):await host.readGraph(hostVersion);
    assert.equal(result.ok,true,JSON.stringify(result));const actual=graphFacts(result.data);
    const tasks=[{id:rootTest,parent:root+':TEST'},{id:leafTest,parent:leaf+':TEST'},{id:greet,parent:leaf+':greeting'}];
    if(round===2){
      const origins=(result.data.pending_origins??[]).filter(origin=>origin.layer==='tdd'&&origin.root_id===obsolete&&origin.file===fileOf(obsolete));
      assert.equal(origins.length,1,'The removed responsibility retains one real complete original TDD');
      const origin=origins[0];assert.equal(origin.status,'pending-origin');assert.equal(origin.artifact?.tdd_root,obsolete);assert.equal(origin.artifact?.target_file,targets[obsolete]);
      assert.ok(!actual.facts.has(obsolete),'Pending-only source is not a current TDD');
      tasks.push({id:origin.root_id,file:origin.file,parent:leaf+':obsolete',originId:origin.id,originAction:'delete'});
    }else if(round===1)tasks.push({id:obsolete,parent:leaf+':obsolete'});
    return tasks; // The documented finite pending review handles fresh own-TEST obligations after these complete decisions.
  },
  async review(context){return {protocol:'interface-review/1',mutationId:nextReviewId(),requestFingerprint:context.request_fingerprint,reviewer:{kind:'model',identity:'actual-docs-consumer'},items:context.targets.map(target=>{const source=context.sources.find(item=>item.chunk_id===target.target_chunk);assert.ok(source);const api=/export function\s+([A-Za-z0-9_]+)/.exec(source.content)?.[1];assert.ok(api);const sourceLines=source.content.split('\n'),line=sourceLines.findIndex(value=>value.includes('export function'))+1;assert.ok(line>0);const anchor={sourceId:source.source_id,startLine:line,endLine:Math.min(line+1,sourceLines.length)};return {targetChunk:target.target_chunk,sourceFingerprint:target.source_fingerprint,checks:target.criteria.map(criterion=>({criterion,verdict:'supported',rationale:'实际接口定义必填字符串、长度边界、结果及稳定失败，宿主逐项核对消费。',anchors:[anchor]})),scenarios:target.required_scenario_kinds.map((kind,index)=>({id:kind+'_'+index,kind,api,inputJson:JSON.stringify(kind==='invalid_input'?42:'Ada'),expectedResultJson:JSON.stringify(kind==='invalid_input'?{settled:'rejected',error:{code:'USAGE_ERROR'}}:api==='oldGreeting'?'old Ada':round===1?'Hello, Ada!':'Welcome, Ada!'),continuation:'等待实际结果；参数错误后使用有效名称另行调用。',basis:[anchor]}))};})};},
  async generate(delivery){assert.equal(Buffer.byteLength(delivery.content),delivery.bytes);assert.equal(createHash('sha256').update(delivery.content).digest('hex'),delivery.sha256);assert.ok(delivery.content.includes(delivery.tdd_root));assert.ok(delivery.content.includes('[PRD]-product'));fs.mkdirSync(path.dirname(delivery.target_file),{recursive:true});fs.writeFileSync(delivery.target_file,artifactFor(delivery));delivered.push({root:delivery.tdd_root,token:delivery.generation_token,target:delivery.target_file});},
  async removeTarget(delivery){assert.equal(delivery.artifact_action,'delete');assert.equal(delivery.target_file,'src/obsolete.mjs');assert.equal(createHash('sha256').update(fs.readFileSync(delivery.target_file)).digest('hex'),delivery.before_artifact_sha256);fs.unlinkSync(delivery.target_file);calls.push('deleted:'+delivery.target_file);},
};
`;

const INSTALLED_FLOW_CONTROLLER = String.raw`
import {spawnSync} from 'node:child_process';
const configuration=JSON.parse(process.argv[2]),mode=configuration.mode;
round=configuration.round;
let createCoreApi,nodeClient=null;
if(mode==='node'){({createCoreApi}=await import('ait-core'));nodeClient=createCoreApi();}
let carrier=0;const rawCalls=[],bundleDirectories=[];
const save=value=>{const file=path.join(configuration.control,'carrier-'+(++carrier)+'.json');fs.writeFileSync(file,JSON.stringify(value));return file;};
async function call(method,input){
  if(mode==='node'){const [group,name]=method.split('.');const result=await nodeClient[group][name](input);rawCalls.push({method,ok:result.ok});return result;}
  let argv=[];const optional=(flag,value)=>{if(value!==undefined)argv.push(flag,String(value));};
  if(method==='project.init')argv=['init','--name','product'];
  else if(method==='project.documentVersion')argv=['--version'];
  else if(method==='version.create')argv=['version','create',input.version];
  else if(method==='version.inspect')argv=['version','status',input.version,'--inspect'];
  else if(method==='version.confirm'||method==='version.merge')argv=['version',method.split('.')[1],input.version];
  else if(method==='version.revert'){argv=['version','revert',input.version];if(input.preview)argv.push('--preview');if(input.confirm)argv.push('--confirm');optional('--expected-fingerprint',input.expectedFingerprint);if(input.rollback)argv.push('--rollback-file',save(input.rollback));}
  else if(method==='governance.getPolicy')argv=['version','status','--capabilities'];
  else if(method==='graph.export'){argv=['specgraph','export'];optional('--version',input.version);if(input.includePendingOrigins===true)argv.push('--include-pending-origins');}
  else if(method==='fsd.decompose'){argv=['fsd','decompose',input.parentSplit,input.childRootId,'--evolution-file',save(input.evolution)];optional('--file',input.file);optional('--context-token',input.contextToken);}
  else if(/^(prd|fsd|tdd)\.create$/.test(method)){argv=[method.split('.')[0],'create',input.id,'--evolution-file',save(input.evolution)];optional('--parent',input.parent);optional('--file',input.file);optional('--context-token',input.contextToken);}
  else if(/^(prd|fsd|tdd)\.confirm$/.test(method)){argv=[method.split('.')[0],'confirm'];if(input?.reviewContext)argv.push('--review-context');if(input?.review)argv.push('--review-file',save(input.review));}
  else if(method==='delivery.prepare'){argv=['codegen','prepare',input.tddRootId,'--version',input.version];optional('--artifact-action',input.artifactAction);}
  else if(method==='generation.registerReceipt'){argv=['codegen','receipt','--generation-token',input.generationToken];optional('--artifact-action',input.artifactAction);}
  else if(method==='generation.verifyReceipts')argv=['codegen','verify','--version',input.version];
  else if(method==='acceptance.set')argv=['acceptance','set',input.command,'--plan-file',save(input.plan)];
  else if(method==='acceptance.run')argv=['acceptance','run'];
  else throw Error('CLI-only controller has no declared mapping: '+method);
  const executed=spawnSync(process.execPath,[configuration.bin,...argv],{cwd:process.cwd(),env:process.env,encoding:'utf8',windowsHide:true});
  const rows=executed.stdout.split(/\r?\n/).filter(Boolean);assert.equal(rows.length,1,executed.stdout+'\n'+executed.stderr);const result=JSON.parse(rows[0]);assert.equal(executed.status,result.ok?0:1,executed.stderr);rawCalls.push({method,ok:result.ok,exit:executed.status});return result;
}
const good=result=>{assert.equal(result.ok,true,JSON.stringify(result));return result.data;};
const run=async(method,input)=>good(await call(method,input));
host.readGraph=version=>call('graph.export',{version,includePendingOrigins:true});
const retired=new Set();
async function write(layer,task,userRequest){
  const decompose=task.parentSplit!==undefined,method=decompose?'fsd.decompose':layer+'.create';
  const intent={...(decompose?{parentSplit:task.parentSplit,childRootId:task.childRootId}:{id:task.id,...(task.parent===undefined?{}:{parent:task.parent})}),...(task.file===undefined?{}:{file:task.file})};
  if(layer==='prd')assert.equal(task.originId,undefined,'PRD never selects a lower origin');
  const origin=task.originId===undefined?{}:{originId:task.originId};
  if(task.originId===undefined)assert.equal(task.originAction,undefined);else assert.ok(['retain','modify','delete'].includes(task.originAction));
  const context=await run(method,{...intent,evolution:{protocol:'spec-evolution/1',kind:'analyze',...(layer==='prd'?{userRequest}:{}),...origin}});
  assert.equal(context.mode,'discussion-context');assert.equal(context.evolution.original_request,userRequest);
  const proposal=await host.propose(context);
  for(const test of proposal.graph.tests.set)if(test.test_chunk===root+':TEST'&&!test.runs.some(item=>item.id==='module_root_independent'))test.runs.push({id:'module_root_independent',test_tdd_root:rootTest,scenario_chunk:rootTest+':TEST'});
  const result=await run(method,{...intent,contextToken:context.context_token,evolution:{protocol:'spec-evolution/1',kind:'apply',...(layer==='prd'?{userRequest}:{}),...origin,...(task.originId===undefined?{}:{originResolution:{action:task.originAction}}),...proposal}});
  for(const id of result.evolution.staged_deletions)if(id.startsWith('[TDD]-')&&!id.includes(':'))retired.add(id);return result;
}
async function reviewCurrentTestPending(layer,version,userRequest){
  const initial=await run('version.inspect',{version});assert.ok(initial.evolution,'Read actual evolution pending, not a fixed retry list');
  const files=new Map(initial.evolution.pending.filter(item=>item.layer===layer).map(item=>[item.file,item]));
  const reviewed=[];
  for(const pending of files.values()){
    const latest=await run('version.inspect',{version});if(!latest.evolution.pending.some(item=>item.layer===layer&&item.file===pending.file))continue;
    const beforeGraph=await run('graph.export',{version,includePendingOrigins:true}),beforeFacts=graphFacts(beforeGraph);
    const rootFact=beforeFacts.facts.get(pending.root_id);assert.ok(rootFact&&rootFact.file===pending.file&&rootFact.role==='root'&&rootFact.layer===layer,'Pending-only sources need their explicit origin task');
    const intent={id:pending.root_id,file:pending.file},context=await run(layer+'.create',{...intent,evolution:{protocol:'spec-evolution/1',kind:'analyze'}});
    assert.equal(context.evolution.original_request,userRequest);
    const proposal=await host.propose(context);assert.ok(proposal.decisions.length>0&&proposal.decisions.every(item=>item.action==='keep'),'Fresh TEST review preserves the accepted whole-file design');
    assert.equal(canonicalFact(proposal.graph),canonicalFact(graph()),'Fresh TEST review does not invent new graph design');
    const originalCurrent=context.evolution.sources.filter(item=>item.view==='current'&&item.state==='active'&&item.file===pending.file).map(item=>({id:item.id,hash:item.hash,content:item.content,projection:item.projection}));
    await run(layer+'.create',{...intent,contextToken:context.context_token,evolution:{protocol:'spec-evolution/1',kind:'apply',...proposal}});
    const afterGraph=await run('graph.export',{version,includePendingOrigins:true});assert.deepEqual(graphFacts(afterGraph),beforeFacts,'Keep-only review preserves complete semantic graph');
    const afterContext=await run(layer+'.create',{...intent,evolution:{protocol:'spec-evolution/1',kind:'analyze'}});
    assert.deepEqual(afterContext.evolution.sources.filter(item=>item.view==='current'&&item.state==='active'&&item.file===pending.file).map(item=>({id:item.id,hash:item.hash,content:item.content,projection:item.projection})),originalCurrent,'Keep-only review preserves complete current raw source');
    reviewed.push({id:pending.root_id,file:pending.file});
  }
  const final=await run('version.inspect',{version});assert.equal(final.evolution.pending.filter(item=>item.layer===layer).length,0,'A finite pass cannot hide new unresolved design work');
  assert.equal((final.pending_origins??[]).filter(item=>item.layer===layer).length,0,'All original sources in this layer must be explicitly decided');
  return reviewed;
}
host.acceptance=async(required,version)=>{assert.ok(required.required_runs.length>0);return {command:'node --test',plan:{protocol:'spec-evolution/1',version,runs:required.required_runs.map(item=>({id:item.id,testChunkId:item.test_chunk,command:runCommand(item),after:[],timeoutMs:20000}))}};};
if(configuration.revert){
  const before=await run('version.revert',{version:configuration.version,preview:true});assert.equal(before.scope.kind,'version');
  const restored=await run('version.revert',{version:configuration.version,confirm:true,expectedFingerprint:before.fingerprint});
  assert.equal(restored.rollback.remote_changed,false);assert.equal(fs.existsSync('src/obsolete.mjs'),true);
  const implementation=await import(pathToFileURL(path.resolve('src/greeting.mjs')).href+'?after_revert');assert.equal(implementation.greet('Ada'),'Hello, Ada!');
  console.log(JSON.stringify({ok:true,data:{mode,reverted:true,version:configuration.version,restored:restored.rollback.restored_files}}));
}else{
  const version=configuration.version,userRequest=configuration.userRequest;
  good(await call('project.init',{}));const policy=await run('governance.getPolicy');assert.equal(policy.capabilities.spec_evolution,1);
  await run('version.create',{version});const prdResult=await write('prd',{id:prd},userRequest);await run('prd.confirm');
  for(const task of await host.modules(prdResult))await write('fsd',task,userRequest);
  await reviewCurrentTestPending('fsd',version,userRequest);
  const context=await run('fsd.confirm',{reviewContext:true});await run('fsd.confirm',{review:await host.review(context)});
  const designTasks=await host.tdds();
  for(const task of designTasks)await write('tdd',task,userRequest);
  const reviewedTdds=await reviewCurrentTestPending('tdd',version,userRequest);await run('tdd.confirm');
  const previousTokens=[];
  const roots=[...new Set([...designTasks.map(task=>task.id),...reviewedTdds.map(task=>task.id)])].filter(id=>!retired.has(id));
  const generationGraph=await run('graph.export',{version,includePendingOrigins:true}),generationFacts=graphFacts(generationGraph);
  assert.deepEqual(generationFacts.artifacts.map(binding=>binding.tdd_root).sort(),[...roots].sort(),'Generation covers every current artifact owner');
  const generationBefore=mode==='node'?await run('generation.status',{version}):null;
  const verificationBefore=mode==='cli'?await run('generation.verifyReceipts',{version}):null;
  if(generationBefore!==null)assert.deepEqual(generationBefore.items.map(item=>item.tdd_root).sort(),[...roots].sort(),'Status covers the same complete current owner scope');
  for(const id of roots){
    const target=targets[id],bindings=generationFacts.artifacts.filter(binding=>binding.tdd_root===id||binding.target_file===target);
    assert.deepEqual(bindings,[{tdd_root:id,target_file:target}],'The actual current graph has exactly one owner for '+target);
    const owner=generationFacts.facts.get(id);assert.ok(owner&&owner.layer==='tdd'&&owner.role==='root');
    const expected=Buffer.from(artifactFor({target_file:target}),'utf8'),current=fs.existsSync(target)?fs.readFileSync(target):null;
    if(current!==null&&current.equals(expected)){
      assert.equal((generationGraph.pending_origins??[]).some(origin=>origin.artifact?.tdd_root===id||origin.artifact?.target_file===target),false,'An unresolved original owner cannot supply reuse');
      if(generationBefore!==null){
        const items=generationBefore.items.filter(item=>item.tdd_root===id||item.target_file===target);
        assert.equal(items.length,1,'An unchanged artifact needs one actual owner status: '+id);
        const item=items[0],sha256=createHash('sha256').update(current).digest('hex');
        assert.equal(item.tdd_root,id);assert.equal(item.target_file,target);assert.equal(item.artifact_state,'loaded');assert.equal(item.artifact_sha256,sha256);
        assert.deepEqual(item.findings,[],'An unchanged artifact needs current valid reuse or receipt evidence: '+id);
        assert.equal((generationBefore.pending_origin_targets??[]).some(origin=>origin.tdd_root===id||origin.target_file===target),false);
        assert.equal((generationBefore.retirements??[]).some(retirement=>retirement.tdd_root===id||retirement.target_file===target),false);
        if(item.receipt_present)assert.equal(item.receipt_artifact_sha256,sha256);
        else assert.equal(item.delivery_present,false,'A delivery without a receipt is not normal baseline reuse');
      }else{
        assert.deepEqual(verificationBefore.findings.filter(finding=>!finding.tdd_root||!finding.target_file||finding.tdd_root===id||finding.target_file===target),[],'CLI reuse requires no owner, target or unscoped finding: '+id);
      }
      calls.push('valid-artifact-reuse:'+version+':'+id);continue;
    }
    let delivery=await run('delivery.prepare',{tddRootId:id,version});
    assert.equal(delivery.tdd_root,id);assert.equal(delivery.target_file,target);
    if(mode==='cli'){assert.equal(Object.hasOwn(delivery,'content'),false);const bytes=fs.readFileSync(delivery.bundle_path);assert.equal(bytes.length,delivery.bytes);assert.equal(createHash('sha256').update(bytes).digest('hex'),delivery.sha256);bundleDirectories.push(path.dirname(delivery.bundle_path));delivery={...delivery,content:bytes.toString('utf8')};}
    if(id===rootTest){assert.ok(delivery.content.includes(requirement(prd+':greeting',round===1?'可验证问候':'保留原身份的问候改进').trim()));assert.ok(delivery.content.includes(requirement(prd+(round===1?':obsolete':':suffix'),round===1?'可退役旧能力':'新增但复用原模块的能力').trim()));}
    await host.generate(delivery);assert.deepEqual(fs.readFileSync(target),expected);const receipt=await run('generation.registerReceipt',{generationToken:delivery.generation_token});assert.equal(receipt.artifact_sha256,createHash('sha256').update(fs.readFileSync(delivery.target_file)).digest('hex'));previousTokens.push(delivery.generation_token);}
  if(round===3)assert.equal(previousTokens.length,0,'The unchanged iteration reuses real artifacts without new delivery or receipt tokens');
  for(const id of retired){let deletion=await run('delivery.prepare',{tddRootId:id,version,artifactAction:'delete'});if(mode==='cli'){const bytes=fs.readFileSync(deletion.bundle_path);assert.equal(createHash('sha256').update(bytes).digest('hex'),deletion.sha256);bundleDirectories.push(path.dirname(deletion.bundle_path));deletion={...deletion,content:bytes.toString('utf8')};}await host.removeTarget(deletion);const receipt=await run('generation.registerReceipt',{generationToken:deletion.generation_token,artifactAction:'delete'});assert.equal(receipt.artifact_state,'absent');}
  const verification=await run('generation.verifyReceipts',{version});assert.equal(verification.passed,true);assert.deepEqual(verification.findings,[]);
  const inspection=await run('version.inspect',{version});assert.ok(inspection.acceptance.required_runs.some(item=>item.id==='module_root'));assert.ok(inspection.acceptance.required_runs.some(item=>item.id==='module_root_independent'));
  const acceptance=await host.acceptance(inspection.acceptance,version);
  if(round===1){const failing={command:acceptance.command,plan:{...acceptance.plan,runs:acceptance.plan.runs.map((item,index)=>index===0?{...item,command:'"'+process.execPath+'" -e "process.exit(7)"'}:item)}};await run('acceptance.set',failing);const failed=await call('acceptance.run');assert.equal(failed.ok,true);assert.equal(failed.data.ran,true);assert.equal(failed.data.passed,false);assert.equal(failed.data.exitCode,7);const blocked=await call('version.confirm',{version});assert.equal(blocked.ok,false);assert.equal(blocked.code,'ACCEPTANCE_FAILED');}
  await run('acceptance.set',acceptance);const evidence=await run('acceptance.run');assert.equal(evidence.ran,true);assert.equal(evidence.passed,true);assert.equal(evidence.layered.complete,true);assert.deepEqual(evidence.layered.uncovered_runs,[]);
  const confirmed=await run('version.confirm',{version});assert.equal(confirmed.passed,true);const merged=await run('version.merge',{version});assert.equal(merged.version,version);assert.equal(merged.git,'committed');
  const historical=await run('version.inspect',{version});assert.equal(historical.confirmation.state,'not_applicable');
  console.log(JSON.stringify({ok:true,data:{mode,version,merged:true,requiredRuns:evidence.layered.required_runs.length,decisions:decisionsSeen,previousTokens,calls:rawCalls.length,profile:policy.capabilities.spec_evolution,bundleDirectories}}));
}
`;

async function installedCycle(installation: Installation, project: string, mode: "node" | "cli", version: string,
	round: number, control: string, revert = false): Promise<Record<string, unknown>> {
	const script = path.join(installation.consumer, "installed-current-flow.mjs");
	fs.writeFileSync(script, INSTALLED_FLOW_PLANNER + "\n" + INSTALLED_FLOW_CONTROLLER);
	const configuration = { mode, version, round, control, bin: installation.bin, revert,
		userRequest: round === 1 ? "建立完整可测试问候与旧能力" : round === 2 ? "修改原问候、删除旧能力并新增共享模块需求" : "继续复核既有需求、模块与测试并保持原稳定身份" };
	const result = await runNode(process.execPath, [script, JSON.stringify(configuration)], project, 600_000);
	expect(result.status, result.stdout + result.stderr).toBe(0);
	const report = goodInstalledResult(parseSingleJson(result));
	for (const directory of (report.bundleDirectories ?? []) as string[]) {
		const resolved = fs.realpathSync(directory);
		if (path.dirname(resolved) !== fs.realpathSync(os.tmpdir()) || !/^ait-codegen-/.test(path.basename(resolved))) throw new Error("Unexpected returned bundle directory");
		if (!tmpDirs.includes(resolved)) tmpDirs.push(resolved);
	}
	return report;
}
function goodInstalledResult(result: CoreResult): Record<string, unknown> {
	if (!result.ok) throw new Error(result.code + ": " + result.error); return result.data;
}

async function upgradeForCurrentFlow(installation: Installation): Promise<Installation> {
	const staging = mkTmp(), destination = mkTmp();
	for (const file of installation.pack.files) {
		const target = path.join(staging, file.path); fs.mkdirSync(path.dirname(target), { recursive: true });
		fs.copyFileSync(path.join(installation.packageRoot, file.path), target);
	}
	const manifestPath = path.join(staging, "package.json"), manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as PackageManifest;
	manifest.version = manifest.version.replace(/-(?:.+)$/, "") + "-current-flow-upgrade";
	fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
	const pack = await packPackage(staging, destination, true);
	const upgraded = await installTarball(installation.consumer, path.join(destination, pack.filename), pack);
	expect(upgraded.manifest.version).not.toBe(installation.manifest.version);
	return upgraded;
}

async function originalGitFacts(): Promise<unknown> {
	const head = await runNode("git", ["--no-optional-locks", "rev-parse", "HEAD"], PROJECT_ROOT);
	const status = await runNode("git", ["--no-optional-locks", "status", "--porcelain=v1", "-z", "--untracked-files=all"], PROJECT_ROOT);
	const index = await runNode("git", ["--no-optional-locks", "rev-parse", "--git-path", "index"], PROJECT_ROOT);
	const file = index.status === 0 ? path.resolve(PROJECT_ROOT, index.stdout.trim()) : null;
	return { head, status, index: file !== null && fs.existsSync(file) ? createHash("sha256").update(fs.readFileSync(file)).digest("hex") : "absent" };
}

describe("quality_dogfood_tests", () => {
	it("detects a missing clean build before any pack or install and confines temporary roots", () => {
		const root = mkTmp(); fs.mkdirSync(path.join(root, "src")); fs.writeFileSync(path.join(root, "src", "index.ts"), "export {};\n");
		expect(() => assertBuild(root)).toThrowError(/npm run build/);
		expect(fs.existsSync(path.join(root, "node_modules"))).toBe(false);
		expect(fs.existsSync(path.join(root, "project-docs"))).toBe(false);
	});
});

describe("module_root_dogfood_tests", () => {
	it.each(["node", "cli"] as const)("installed %s channel independently completes a/b/c, wrapper refresh, all root runs and true dual-repository return to a", async (mode) => {
		const installation = await makeInstallation(), project = mkTmp(), control = mkTmp();
		fs.writeFileSync(path.join(project, ".gitignore"), "project-docs/\n");
		for (const args of [["init", "--initial-branch=main", "--template="], ["add", "--", ".gitignore"], ["-c", "commit.gpgSign=false", "commit", "-m", "root fixture infrastructure"]]) {
			const git = await runNode("git", args, project); expect(git.status, git.stderr).toBe(0);
		}
		const beforeSource = [fs.readFileSync(path.join(PROJECT_ROOT, "package.json")), fs.readFileSync(path.join(PROJECT_ROOT, "package-lock.json"))];
		const beforeOriginalGit = await originalGitFacts();
		const first = await installedCycle(installation, project, mode, "v0.1", 1, control);
		expect(first).toMatchObject({ merged: true, mode, profile: 1 });
		const headsA = await Promise.all([project, path.join(project, "project-docs")].map(async (cwd) => { const git = await runNode("git", ["rev-parse", "HEAD"], cwd); expect(git.status).toBe(0); return git.stdout.trim(); }));
		const sourceA = fs.readFileSync(path.join(project, "src/greeting.mjs"));
		const second = await installedCycle(installation, project, mode, "v0.2", 2, control);
		expect(second.decisions).toEqual(expect.arrayContaining(["modify", "keep", "delete", "add"]));
		expect(fs.existsSync(path.join(project, "src/obsolete.mjs"))).toBe(false);
		const upgraded = await upgradeForCurrentFlow(installation);
		await runOk(upgraded, project, ["init", "--refresh-wrapper"], "bin");
		expect((await runOk(upgraded, project, ["--version"])).version).toBe("v0.2");
		await installedCycle(upgraded, project, mode, "v0.3", 3, control);
		const reverted = await installedCycle(upgraded, project, mode, "v0.1", 1, control, true);
		expect(reverted).toMatchObject({ reverted: true, version: "v0.1", mode });
		expect(fs.readFileSync(path.join(project, "src/greeting.mjs"))).toEqual(sourceA);
		for (const [index, cwd] of [project, path.join(project, "project-docs")].entries()) {
			const git = await runNode("git", ["rev-parse", "HEAD"], cwd); expect(git.status).toBe(0); expect(git.stdout.trim()).toBe(headsA[index]);
		}
		await installedCycle(upgraded, project, mode, "v0.4", 2, control);
		expect(fs.readFileSync(path.join(PROJECT_ROOT, "package.json"))).toEqual(beforeSource[0]);
		expect(fs.readFileSync(path.join(PROJECT_ROOT, "package-lock.json"))).toEqual(beforeSource[1]);
		expect(await originalGitFacts()).toEqual(beforeOriginalGit);
	}, 2_700_000);
});
