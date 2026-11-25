// [TDD]-dogfood_tests — 真实 tarball 安装、升级与 CLI / Node 各自独立闭环验收。
// 固定宿主生成器仅验证交付/制品/回执机制，不证明 LLM 的语义质量。
// 受管写入只经安装后的公开入口；测试只直接写临时 fixture 与制品。

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parse as parseYaml } from "yaml";
import type { CoreResult } from "../src/api/types.js";
import { initProject as initializeLegacyFixture } from "../src/init/init-manager.js";
import { encodeIndexedGraph } from "../src/doc-model/schemas.js";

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
function configureFixtureEnvironment(env: NodeJS.ProcessEnv): string {
	assertDogfoodFixtureActive();
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "ait-dgh-"));
	tmpDirs.push(home);
	const gitConfig = path.join(home, "gitconfig");
	fs.writeFileSync(gitConfig, "[user]\n\tname = Dogfood Test\n\temail = dogfood@example.invalid\n[commit]\n\tgpgSign = false\n[tag]\n\tgpgSign = false\n", "utf8");
	const isolatedNames = new Set(process.platform === "win32" ? isolatedKeys.map(key => key.toUpperCase()) : isolatedKeys);
	for (const key of Object.keys(env)) {
		if (isolatedNames.has(process.platform === "win32" ? key.toUpperCase() : key)) delete env[key];
	}
	Object.assign(env, { HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, "xdg"),
		GIT_CONFIG_GLOBAL: gitConfig, GIT_CONFIG_SYSTEM: gitConfig, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_COUNT: "0", GIT_TERMINAL_PROMPT: "0",
		GIT_AUTHOR_NAME: "Dogfood Test", GIT_AUTHOR_EMAIL: "dogfood@example.invalid", GIT_COMMITTER_NAME: "Dogfood Test", GIT_COMMITTER_EMAIL: "dogfood@example.invalid", npm_config_cache: path.join(home, "npm-cache") });
	return home;
}

function makeFixtureDirectory(): string {
	assertDogfoodFixtureActive();
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ait-dogfood-含空格 测试-"));
	tmpDirs.push(dir);
	return dir;
}

function mkTmp(): string {
	privateHome ??= configureFixtureEnvironment(process.env);
	return makeFixtureDirectory();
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

async function runNpm(args: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<BinRun> {
	// Windows 不直接 spawn npm.cmd：由 Node 执行同一 npm CLI，参数始终走 argv。
	const cli = env.npm_execpath ??
		path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
	if (fs.existsSync(cli) && /\.[cm]?js$/i.test(cli)) {
		return runNode(process.execPath, [cli, ...args], cwd, LONG_TIMEOUT, { env });
	}
	if (process.platform === "win32") {
		throw new Error("无法定位 npm.cmd 对应的 npm-cli.js；请通过 npm test 运行安装验收。");
	}
	return runNode("npm", args, cwd, LONG_TIMEOUT, { env });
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
	env: NodeJS.ProcessEnv;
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

async function packPackage(source: string, destination: string, builtCopy = false, env = process.env): Promise<PackResult> {
	// pretest 已构建全仓；测试中的 prepack 不能重写其它测试正在加载的共享 worker。
	// 升级 staging 仅复用此前通过校验的 tarball 分发文件，不含源码/tsconfig。
	if (!builtCopy) assertBuild(source);
	const args = ["pack", "--json", "--ignore-scripts", "--pack-destination", destination];
	const result = await runNpm(args, source, env);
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

async function installTarball(consumer: string, tarball: string, pack: PackResult, env = process.env): Promise<Installation> {
	expect(path.isAbsolute(tarball)).toBe(true);
	const result = await runNpm(["install", tarball, "--no-audit", "--no-fund"], consumer, env);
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
	return { env, consumer, packageRoot, manifest, pack, tarball, bin: path.resolve(packageRoot, manifest.bin.ait) };
}

async function makeInstallation(env?: NodeJS.ProcessEnv): Promise<Installation> {
	const temporaryDirectory = env === undefined ? mkTmp : makeFixtureDirectory;
	const tarballDir = temporaryDirectory();
	const pack = await packPackage(PROJECT_ROOT, tarballDir, false, env);
	const consumer = temporaryDirectory();
	fs.writeFileSync(path.join(consumer, "package.json"), JSON.stringify({ private: true, type: "module" }));
	return installTarball(consumer, path.join(tarballDir, pack.filename), pack, env);
}

function runBin(installation: Installation, cwd: string, argv: string[]): Promise<BinRun> {
	expect(installation.bin.startsWith(installation.packageRoot + path.sep)).toBe(true);
	return runNode(process.execPath, [installation.bin, ...argv], cwd, 60_000, { env: installation.env });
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
	if (process.platform !== "win32") return runNode(wrapper, argv, cwd, 60_000, { env: installation.env });

	// cmd 的命令文本只含固定环境变量名；正文/路径不插入 shell 字符串。
	// 延迟展开避免调用 shell 提前解释参数，wrapper 自身仍负责原样转发。
	const env = { ...installation.env };
	const parameters = [wrapper, ...argv].map((arg, index) => {
		expect(arg, "Windows wrapper fixture 参数不得含双引号或 NUL；正文可用 --content-file")
			.not.toMatch(/["\0]/);
		const name = `AIT_DOGFOOD_ARG_${index}`;
		env[name] = arg.replace(/(\\+)$/, "$1$1");
		return `"!${name}!"`;
	});
	return runNode(installation.env.ComSpec ?? "cmd.exe", [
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
const consumer=leaf+':greeting',provider=leaf+':obsolete',replacement=leaf+':compatibility',compatibility=obsolete+':compatibility';
const dependency=id=>({src:consumer,dst:id,rel:'depends_on'});
const dependencyUse=id=>({consumer_chunk:consumer,provider_chunk:id,boundary_consumer:consumer,boundary_provider:id,symbols:['oldGreeting']});
const decomposition={src:root+':engine',dst:leaf,rel:'decomposes'};
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
function graph(){return {nodes:{set:[],remove:[]},add:[],remove:[],artifacts:{set:[],remove:[]},tests:{set:[],remove:[]},interfaces:{set:[],remove:[]},uses:{set:[],remove:[]}};}
function node(id,file,layer,parent,role){return {id,file,layer,containing_chunk:parent,role};}
function spec(id,title,text,fsd=false){return '<!-- @id:'+id+' -->\n## '+title+'\n'+text+'\n'+(fsd?'### 对外接口\n':'');}
function testCriteria(id){
  const owner=id.replace(/:TEST$/,''),isRoot=owner===root||owner===rootTest,isLeaf=owner===leaf||owner===leafTest;
  if(owner===greet)return '1. WHEN greet("Ada") is called THEN assert the exact current greeting, its string result, and the final exclamation suffix.\n2. WHEN a number, an empty name, or a name longer than 64 characters is supplied THEN assert USAGE_ERROR, NAME_REQUIRED, or NAME_TOO_LONG respectively; a later valid name still succeeds.\n3. Run unit_greeting from the independent leaf test artifact against this one implementation file.';
  if(owner===obsolete)return '1. WHEN oldGreeting("Ada") is called THEN assert "old Ada" and the unique oldGreeting export.\n2. WHEN invalid type, an empty name, or a name longer than 64 characters is supplied THEN assert USAGE_ERROR, NAME_REQUIRED, or NAME_TOO_LONG; a later valid name still succeeds.\n3. Run unit_obsolete from the independent leaf test artifact.';
  if(isRoot||isLeaf)return '1. Execute '+(isRoot?'quality_root':'quality_leaf')+' in an independent Node test process; assert the shared assertion helpers accept matching exports/error codes and reject a missing/extra export, a missing throw, or a wrong code.\n2. Execute '+(isRoot?'module_root and module_root_independent':'module_leaf and unit_greeting')+' as separate required runs against the real greeting implementation; assert the exact current greeting and all three rejection boundaries.\n3. Execute the real oldGreeting compatibility checks; leaf unit_obsolete independently exercises its own one-file contract.\n4. A child module passing does not substitute for this module process; the root independent case repeats the public contract and verifies calls leave the real source bytes unchanged.';
  throw Error('Unknown TEST contract '+id);
}
function tdd(id,title,target){
  if(id.endsWith(':TEST'))return spec(id,title,testCriteria(id));
  const owner=id;
  const body=spec(id,title,'The only output is '+target+'. '+(owner===greet?'Export greet(name: string): string with exact '+(round===1?'Hello, ':'Welcome, ')+'name! output. Require a nonblank name of at most 64 characters; reject invalid type, blank name, or excess length with USAGE_ERROR / NAME_REQUIRED / NAME_TOO_LONG.':owner===obsolete?'Export oldGreeting(name: string): string; successful Ada returns old Ada. Require a nonblank name of at most 64 characters; reject invalid type, blank name, or excess length with USAGE_ERROR / NAME_REQUIRED / NAME_TOO_LONG.':'Generate real named quality, module and contract test cases, using the shared export/error assertion helpers and exact per-run collection filters. No business success is stubbed.'));
  // Compare the graph-owned target projection with the accepted chunk bytes.
  const fence=String.fromCharCode(96).repeat(3),heading=body.indexOf('\n')+1;
  return body.slice(0,heading)+'\n'+fence+'yaml\ntarget_file: '+JSON.stringify(target)+'\n'+fence+'\n\n'+body.slice(heading);
}
function requirement(id,title){return spec(id,title,'**用户故事:** 作为调用者，我希望获得可验证的问候与持续改进，以便在迭代中保留需求身份。\n#### 验收标准\n1. WHEN 输入名称 Ada THEN 系统 SHALL 返回约定问候并保留可诊断拒绝边界。');}
function prdChunks(profile){
  const contents=new Map([
    [prd,spec(prd,'完整产品规划','明确一份PRD、持续演进、模块和逐文件测试目标。')],
    [prd+':greeting',requirement(prd+':greeting',profile===1?'可验证问候':'保留原身份的问候改进')],
    [prd+':obsolete',requirement(prd+':obsolete','继续提供原有问候能力')],
  ]);
  if(profile!==1)contents.set(prd+':suffix',requirement(prd+':suffix','新增但复用原模块的能力'));
  return contents;
}
function fsd(id,title,api=''){const text=id.endsWith(':TEST')?testCriteria(id):'This module owns its declared exports and exact success/rejection contract; tests run in independent module and unit processes.';return spec(id,title,text,true)+api+'\n';}
function moduleBinding(which,units,previous){const isRoot=which===root,owner=isRoot?rootTest:leafTest;return {test_chunk:which+':TEST',kind:'module',test_tdd_roots:previous?.test_tdd_roots??[owner],subjects:isRoot?[root+':engine']:[consumer,provider,replacement],child_tests:isRoot?[leaf+':TEST']:[],unit_targets:units,runs:previous?.runs??(isRoot?[{id:'module_root',test_tdd_root:owner,scenario_chunk:owner+':TEST'},{id:'module_root_independent',test_tdd_root:owner,scenario_chunk:owner+':TEST'}]:[{id:'module_leaf',test_tdd_root:owner,scenario_chunk:owner+':TEST'}])};}
function unitBinding(owner,testRoot,run){return {test_chunk:owner+':TEST',kind:'unit',subjects:[owner],test_tdd_roots:[testRoot],child_tests:[],unit_targets:[],runs:[{id:run,test_tdd_root:testRoot,scenario_chunk:null}]};}
let round=1;
const reused=[],decisionsSeen=[];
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
  const c=context.evolution,f=c.scope.file,delta=graph(),wanted=[],actual=graphFacts(actualGraph),wantedFacts=new Map();
  const originalById=new Map(c.required_decisions.map(({id,before_hash})=>[id,before_hash]));
  const put=(id,content,parent,role)=>{wanted.push({id,content});wantedFacts.set(id,node(id,f,c.scope.layer,parent,role));};
  const exists=id=>actual.facts.has(id);
  const addEdge=(src,dst,rel)=>{if(!actual.edges.some(edge=>edge.src===src&&edge.dst===dst&&edge.rel===rel))delta.add.push({src,dst,rel});};
  if(c.scope.layer==='prd'){
    for(const [id,content] of prdChunks(round)){
      put(id,content,id===prd?null:prd,id===prd?'root':'responsibility');
    }
  }else if(c.scope.layer==='fsd'){
    const isRoot=f===fileOf(root),r=isRoot?root:leaf;
    put(r,fsd(r,isRoot?'根模块':'问候子模块'),null,'root');
    const greetingInterface='export function greet(name: string): string;\nname必填非空白字符串，最多64字符，无默认；返回约定问候；类型错误USAGE_ERROR，空白名称NAME_REQUIRED，超长名称NAME_TOO_LONG；拒绝后可用有效名称另行调用。';
    if(isRoot){
      put(root+':engine',fsd(root+':engine',round===1?'问候边界':'修订共享问候边界',greetingInterface),root,'responsibility');
      addEdge(prd,root,'derives');addEdge(prd+':greeting',root+':engine','derives');addEdge(prd+':obsolete',root+':engine','derives');
      if(round!==1)addEdge(prd+':suffix',root+':engine','derives');
    }else{
      const oldInterface='export function oldGreeting(name: string): string;\nname必填非空白字符串，最多64字符，无默认；返回旧问候；类型错误USAGE_ERROR，空白名称NAME_REQUIRED，超长名称NAME_TOO_LONG；拒绝后可用有效名称另行调用。';
      put(consumer,fsd(consumer,'可复用问候',greetingInterface),leaf,'responsibility');
      put(provider,fsd(provider,'原有问候',oldInterface),leaf,'responsibility');
      put(replacement,fsd(replacement,'兼容问候边界',oldInterface),leaf,'responsibility');
      addEdge(decomposition.src,decomposition.dst,decomposition.rel);
      if(!exists(consumer)){
        delta.add.push(dependency(provider));
        delta.uses.set.push(dependencyUse(provider));
        for(const boundary of [provider,replacement])delta.interfaces.set.push({boundary_chunk:boundary,definition_chunk:boundary,implementation_chunk:boundary,symbol:'oldGreeting'});
      }
    }
    put(r+':TEST',fsd(r+':TEST','完整模块TEST'),r,'test');
  }else{
    const owner=c.scope.root_id;
    const expectedBinding={tdd_root:owner,target_file:targets[owner]};
    assert.equal(typeof expectedBinding.target_file,'string','A planned TDD has one fixture artifact');
    const bindings=actual.artifacts.filter(binding=>binding.tdd_root===owner||binding.target_file===expectedBinding.target_file);
    assert.deepEqual(bindings,exists(owner)?[expectedBinding]:[],'The actual graph preserves the unique TDD binding');
    if(!exists(owner))delta.artifacts.set.push(expectedBinding);
    const binding=expectedBinding;
    put(owner,tdd(owner,'唯一制品设计',binding.target_file),null,'root');
    put(owner+':TEST',tdd(owner+':TEST','文件级单元TEST',binding.target_file),owner,'test');
    const parent=owner===rootTest?root+':TEST':owner===leafTest?leaf+':TEST':owner===greet?leaf+':greeting':leaf+':obsolete';
    addEdge(parent,owner,'details');
    if(owner===obsolete){
      put(compatibility,spec(compatibility,'兼容入口设计','在同一制品提供旧问候契约。'),owner,'responsibility');
      addEdge(replacement,compatibility,'details');
    }
    if(!exists(owner)){
      if(owner===rootTest||owner===leafTest){
        delta.tests.set.push(unitBinding(owner,owner,owner===rootTest?'quality_root':'quality_leaf'));
        delta.tests.set.push(moduleBinding(owner===rootTest?root:leaf,[]));
      }else{
        delta.tests.set.push(unitBinding(owner,leafTest,owner===greet?'unit_greeting':'unit_obsolete'));
        const before=c.bindings.tests.find(test=>test.test_chunk===leaf+':TEST');
        delta.tests.set.push(moduleBinding(leaf,[...new Set([...(before?.unit_targets??[]),owner+':TEST'])],before));
      }
    }
  }
  const decisions=[];
  let after=null;
  for(const {id,content} of wanted){
    const fact=wantedFacts.get(id),previous=actual.facts.get(id);
    if(!exists(id)){
      delta.nodes.set.push(fact);
      decisions.push({id,action:'add',reason:'确属缺少的新规划块',content,placement:{file:f,after_chunk:after}});
    }else{
      assert.deepEqual(previous,fact,'An existing identity and its containing file stay in place');
      if(originalById.has(id)&&currentContent(c,id)!==content){
        const before=c.scope.layer==='prd'&&configuration.version!=='v0.4'?{}:{before_hash:originalById.get(id)};
        decisions.push({id,action:'modify',reason:'更新确有变化的完整正文',content,...before});
      }
    }
    after=id;
  }
  delta.tests.set=delta.tests.set.filter(binding=>!actual.tests.some(previous=>canonicalCoverage(previous)===canonicalCoverage(binding)));
  return {decisions,graph:delta};
}
function currentContent(context,id){
  const expected=context.required_decisions.find(item=>item.id===id).before_hash,candidates=new Set();
  for(const source of context.sources.filter(item=>item.view==='current'&&item.state==='active'&&item.file===context.scope.file)){
    const marker='<!-- @id:'+id+' -->\n',start=source.content.indexOf(marker);
    if(start<0)continue;
    const next=source.content.indexOf('\n<!-- @id:',start+marker.length),raw=source.content.slice(start,next<0?undefined:next+1);
    if(createHash('sha256').update(raw).digest('hex')===expected)candidates.add(raw);
  }
  assert.equal(candidates.size,1,'Expected full exact current chunk bytes for '+id);
  return [...candidates][0];
}
function assertCurrentPrd(context,expected){
  assert.deepEqual(context.scope,{root_id:prd,file:fileOf(prd),layer:'prd'});
  const files=context.sources.filter(item=>item.view==='current'&&item.state==='active'&&item.file===fileOf(prd));
  if(expected.size===0){
    assert.deepEqual(files,[]);
    assert.deepEqual(context.required_decisions,[]);
    return;
  }
  const documents=files.filter(item=>item.projection==='document');
  assert.equal(documents.length,1,'Analyze exposes one complete current PRD');
  const [document]=documents;
  assert.equal(document.id,prd);
  assert.equal(document.content,[...expected.values()].join(''),'Analyze delivers exact PRD bytes in their current order');
  assert.equal(document.hash,createHash('sha256').update(document.content).digest('hex'));
  const identities=[...expected].map(([id,content])=>({id,hash:createHash('sha256').update(content).digest('hex')}));
  const ordered=entries=>[...entries].sort((a,b)=>a.id.localeCompare(b.id));
  assert.deepEqual(ordered(document.covered_chunks.map(({id,hash,file})=>{
    assert.equal(file,fileOf(prd));
    return {id,hash};
  })),ordered(identities));
  assert.deepEqual(ordered(context.required_decisions.map(({id,before_hash})=>({id,hash:before_hash}))),ordered(identities));
  return document.content;
}
function artifactFor(delivery){
  if(delivery.target_file==='src/greeting.mjs')return 'import { oldGreeting } from "./obsolete.mjs";\nexport function greet(name){oldGreeting(name);return '+JSON.stringify(round===1?'Hello, ':'Welcome, ')+'+name+"!";}\n';
  if(delivery.target_file==='src/obsolete.mjs')return 'export function oldGreeting(name){if(typeof name!=="string")throw Object.assign(new TypeError("string required"),{code:"USAGE_ERROR"});if(name.trim()==="")throw Object.assign(Error("name required"),{code:"NAME_REQUIRED"});if(name.length>64)throw Object.assign(Error("name too long"),{code:"NAME_TOO_LONG"});return "old "+name;}\n';
  const isRoot=delivery.target_file.includes('root_module'),expected=round===1?'Hello, Ada!':'Welcome, Ada!',quality=isRoot?'quality_root':'quality_leaf';
  const lines=['import nodeTest from "node:test";','import assert from "node:assert/strict";','import fs from "node:fs";','import {fileURLToPath} from "node:url";','import {createHash} from "node:crypto";','import * as api from "../src/greeting.mjs";',
    'const greetingFile=fileURLToPath(new URL("../src/greeting.mjs",import.meta.url)),legacyFile=fileURLToPath(new URL("../src/obsolete.mjs",import.meta.url));',
    'let registered=false;function test(id,verify){if(id!==process.argv[2])return;registered=true;nodeTest(id,async()=>{const log=process.env.AIT_DOGFOOD_RUN_LOG;assert.ok(log);const sha=file=>createHash("sha256").update(fs.readFileSync(file)).digest("hex");const record=state=>fs.appendFileSync(log,JSON.stringify({id,state,pid:process.pid,rssBytes:process.memoryUsage().rss,testSha256:sha(fileURLToPath(import.meta.url)),sourceSha256:sha(greetingFile),legacySha256:sha(legacyFile)})+String.fromCharCode(10));record("started");let result="failed";try{await verify();if(id==="module_root_independent"&&fs.existsSync(process.env.AIT_DOGFOOD_FAIL_ROOT))assert.fail("dogfood root failure");result="passed";}finally{record(result);}});}',
    'function expectCode(call,code){assert.throws(call,{code});}',
    'function expectExports(value,names){assert.deepEqual(Object.keys(value).sort(),[...names].sort());}',
    'function greetingContract(){expectExports(api,["greet"]);assert.equal(api.greet("Ada"),'+JSON.stringify(expected)+');assert.equal(typeof api.greet("Ada"),"string");assert.ok(api.greet("Ada").endsWith("!"));expectCode(()=>api.greet(42),"USAGE_ERROR");expectCode(()=>api.greet(""),"NAME_REQUIRED");expectCode(()=>api.greet("x".repeat(65)),"NAME_TOO_LONG");assert.equal(api.greet("Ada"),'+JSON.stringify(expected)+');}',
    'async function legacyContract(){assert.equal(fs.existsSync(legacyFile),true);const old=await import("../src/obsolete.mjs");expectExports(old,["oldGreeting"]);assert.equal(old.oldGreeting("Ada"),"old Ada");expectCode(()=>old.oldGreeting(42),"USAGE_ERROR");expectCode(()=>old.oldGreeting(""),"NAME_REQUIRED");expectCode(()=>old.oldGreeting("x".repeat(65)),"NAME_TOO_LONG");assert.equal(old.oldGreeting("Ada"),"old Ada");}',
    'test('+JSON.stringify(quality)+',()=>{expectExports({greet(){}},["greet"]);assert.throws(()=>expectExports({},["greet"]),{code:"ERR_ASSERTION"});assert.throws(()=>expectExports({greet(){},extra(){}},["greet"]),{code:"ERR_ASSERTION"});expectCode(()=>{throw Object.assign(Error("known"),{code:"USAGE_ERROR"});},"USAGE_ERROR");assert.throws(()=>expectCode(()=>{},"USAGE_ERROR"),{code:"ERR_ASSERTION"});assert.throws(()=>expectCode(()=>{throw Object.assign(Error("wrong"),{code:"OTHER"});},"USAGE_ERROR"),{code:"ERR_ASSERTION"});});',
    'test('+JSON.stringify(isRoot?'module_root':'module_leaf')+',async()=>{greetingContract();await legacyContract();});'];
  if(isRoot)lines.push('test("module_root_independent",async()=>{const before=fs.readFileSync(greetingFile);greetingContract();await legacyContract();assert.equal(api.greet("Ada"),'+JSON.stringify(expected)+');assert.deepEqual(fs.readFileSync(greetingFile),before);});');
  else{lines.push('test("unit_greeting",()=>greetingContract());','test("unit_obsolete",async()=>legacyContract());');}
  lines.push('assert.ok(registered,"Unknown required TEST run");');
  return lines.join('\n')+'\n';
}
function runCommand(run){const owners={quality_root:rootTest,quality_leaf:leafTest,unit_greeting:leafTest,unit_obsolete:leafTest,module_root:rootTest,module_leaf:leafTest,module_root_independent:rootTest};assert.equal(run.test_tdd_root,owners[run.id],'Every required run selects its real test artifact');const target=targets[run.test_tdd_root];assert.ok(target);return '"'+process.execPath+'" "'+target+'" "'+run.id+'"';}
const host={
  async propose(context){assert.ok(context.context_token);assert.ok(context.evolution);const result=host.readGraph===undefined?await createCoreApi().graph.export({version:context.version,includePendingOrigins:true}):await host.readGraph(context.version);assert.equal(result.ok,true,JSON.stringify(result));return draft(context,result.data);},
  async modules(){return [{id:root,parent:prd},{id:leaf,parentSplit:root+':engine',childRootId:leaf}];},
  async tdds(){return [{id:rootTest,parent:root+':TEST'},{id:leafTest,parent:leaf+':TEST'},{id:greet,parent:leaf+':greeting'},{id:obsolete,parent:leaf+':obsolete'}];},
  async review(context){return {protocol:'interface-review/1',mutationId:nextReviewId(),requestFingerprint:context.request_fingerprint,reviewer:{kind:'model',identity:'actual-docs-consumer'},items:context.targets.map(target=>{const source=context.sources.find(item=>item.chunk_id===target.target_chunk);assert.ok(source);const api=/export function\s+([A-Za-z0-9_]+)/.exec(source.content)?.[1];assert.ok(api);const sourceLines=source.content.split('\n'),line=sourceLines.findIndex(value=>value.includes('export function'))+1;assert.ok(line>0);const anchor={sourceId:source.source_id,startLine:line,endLine:Math.min(line+1,sourceLines.length)};return {targetChunk:target.target_chunk,sourceFingerprint:target.source_fingerprint,checks:target.criteria.map(criterion=>({criterion,verdict:'supported',rationale:'实际接口定义必填字符串、长度边界、结果及稳定失败，宿主逐项核对消费。',anchors:[anchor]})),scenarios:target.required_scenario_kinds.map((kind,index)=>({id:kind+'_'+index,kind,api,inputJson:JSON.stringify(kind==='invalid_input'?42:'Ada'),expectedResultJson:JSON.stringify(kind==='invalid_input'?{settled:'rejected',error:{code:'USAGE_ERROR'}}:api==='oldGreeting'?'old Ada':round===1?'Hello, Ada!':'Welcome, Ada!'),continuation:'等待实际结果；参数错误后使用有效名称另行调用。',basis:[anchor]}))};})};},
  async generate(delivery,body=delivery.content){assert.equal(Buffer.byteLength(delivery.content),delivery.bytes);assert.equal(hash(delivery.content),delivery.sha256);assert.ok(body.includes(delivery.tdd_root));assert.ok(body.includes('[PRD]-product'));fs.mkdirSync(path.dirname(delivery.target_file),{recursive:true});fs.writeFileSync(delivery.target_file,artifactFor(delivery));},
};
`;

const INSTALLED_FLOW_RUNTIME = String.raw`
import {spawnSync} from 'node:child_process';
const configuration=JSON.parse(process.argv[2]),mode=configuration.mode;
round=configuration.round;
let createCoreApi,nodeClient=null;
if(mode==='node'){({createCoreApi}=await import('ait-core'));nodeClient=createCoreApi();}
let carrier=0;const bundleDirectories=[];
const runLog=path.join(configuration.control,'run-events.jsonl'),failRoot=path.join(configuration.control,'fail-root');
process.env.AIT_DOGFOOD_RUN_LOG=runLog;
process.env.AIT_DOGFOOD_FAIL_ROOT=failRoot;
const save=value=>{const file=path.join(configuration.control,'carrier-'+(++carrier)+'.json');fs.writeFileSync(file,JSON.stringify(value));return file;};
async function call(method,input){
  if(mode==='node'){const [group,name]=method.split('.');return nodeClient[group][name](input);}
  let argv=[];const optional=(flag,value)=>{if(value!==undefined)argv.push(flag,String(value));};
  if(method==='project.init'){argv=['init'];if(input?.refreshWrapper)argv.push('--refresh-wrapper');else argv.push('--name','product');}
  else if(method==='project.documentVersion')argv=['--version'];
  else if(method==='project.setRepositories')argv=['repos','set','--host-url',input.hostUrl,'--docs-url',input.docsUrl,'--host-branch',input.hostBranch,'--docs-branch',input.docsBranch];
  else if(method==='project.clone')argv=['clone',input.docsUrl,'--branch',input.branch,'--docs-branch',input.docsBranch];
  else if(method==='version.create'){argv=['version','create',input.version];if(input.migration)argv.push('--migration-file',save(input.migration));}
  else if(method==='version.status')argv=['version','status',input.version];
  else if(method==='version.inspect')argv=['version','status',input.version,'--inspect'];
  else if(method==='version.confirm'||method==='version.merge')argv=['version',method.split('.')[1],input.version];
  else if(method==='version.revert'){argv=['version','revert',input.version];if(input.preview)argv.push('--preview');if(input.confirm)argv.push('--confirm');optional('--expected-fingerprint',input.expectedFingerprint);if(input.rollback)argv.push('--rollback-file',save(input.rollback));}
  else if(method==='governance.getPolicy')argv=['version','status','--capabilities'];
  else if(method==='graph.export'){argv=['specgraph','export'];optional('--version',input.version);if(input.includePendingOrigins===true)argv.push('--include-pending-origins');}
  else if(method==='fsd.decompose'){argv=['fsd','decompose',input.parentSplit,input.childRootId,'--evolution-file',save(input.evolution)];optional('--file',input.file);optional('--context-token',input.contextToken);}
  else if(/^(prd|fsd|tdd)\.create$/.test(method)){argv=[method.split('.')[0],'create',input.id,'--evolution-file',save(input.evolution)];optional('--parent',input.parent);optional('--file',input.file);optional('--context-token',input.contextToken);}
  else if(method==='fsd.revert')argv=['fsd','revert'];
  else if(/^(prd|fsd|tdd)\.confirm$/.test(method)){argv=[method.split('.')[0],'confirm'];if(input?.reviewContext)argv.push('--review-context');if(input?.review)argv.push('--review-file',save(input.review));}
  else if(method==='delivery.prepare'){argv=['codegen','prepare',input.ownerChunkId??input.tddRootId,'--version',input.version];optional('--artifact-action',input.artifactAction);optional('--content-mode',input.contentMode);}
  else if(method==='generation.registerReceipt'){argv=['codegen','receipt','--generation-token',input.generationToken];optional('--artifact-action',input.artifactAction);}
  else if(method==='generation.verifyReceipts')argv=['codegen','verify','--version',input.version];
  else if(method==='acceptance.set')argv=['acceptance','set',input.command,'--plan-file',save(input.plan)];
  else if(method==='acceptance.run')argv=['acceptance','run'];
  else throw Error('CLI-only controller has no declared mapping: '+method);
  const executed=spawnSync(process.execPath,[configuration.bin,...argv],{cwd:process.cwd(),env:process.env,encoding:'utf8',windowsHide:true});
  assert.ifError(executed.error);const rows=executed.stdout.split(/\r?\n/).filter(Boolean);assert.equal(rows.length,1,executed.stdout+'\n'+executed.stderr);const result=JSON.parse(rows[0]);assert.equal(executed.status,result.ok?0:1,executed.stderr);return result;
}
const good=result=>{assert.equal(result.ok,true,JSON.stringify(result));return result.data;};
const run=async(method,input)=>good(await call(method,input));
host.readGraph=version=>call('graph.export',{version,includePendingOrigins:true});
const observations={graphs:[],discussions:[],deliveries:[],attempts:[],storage:[]};
function collectFiles(directory){
  const files=new Map();
  function walk(current){
    if(!fs.existsSync(current))return;
    for(const entry of fs.readdirSync(current,{withFileTypes:true})){
      if(entry.name==='.git')continue;
      const file=path.join(current,entry.name);
      assert.equal(entry.isSymbolicLink(),false);
      if(entry.isDirectory())walk(file);
      else files.set(path.relative(directory,file).split(path.sep).join('/'),fs.readFileSync(file));
    }
  }
  walk(directory);return files;
}
const projectFiles=()=>collectFiles(process.cwd());
function graphIdentity(value){return value.specs.map(({chunk_id,uri,version})=>canonicalFact([chunk_id,uri,version])).sort();}
function graphMeaning(value){
  const ids=new Map(value.specs.map(({uri,chunk_id})=>[uri,chunk_id]));
  assert.equal(ids.size,value.specs.length);
  return {nodes:value.specs.map(({uri,version,...fact})=>canonicalFact(fact)).sort(),edges:value.edges.map(({src,dst,...fact})=>{
    assert.ok(ids.has(src)&&ids.has(dst));return canonicalFact({...fact,src:ids.get(src),dst:ids.get(dst)});
  }).sort()};
}
function assertEdge(value,expected,count=1){
  assert.equal(graphFacts(value).edges.filter(edge=>canonicalFact(edge)===canonicalFact(expected)).length,count,JSON.stringify(expected));
}
function assertPath(value,target){
  const facts=graphFacts(value);
  for(const role of [consumer,provider,replacement])assert.equal(facts.facts.get(role)?.containing_chunk,leaf);
  assertEdge(value,dependency(target));assertEdge(value,dependency(target===provider?replacement:provider),0);
  assertEdge(value,decomposition);assertEdge(value,{src:consumer,dst:greet,rel:'details'});
  assertEdge(value,{src:prd+':greeting',dst:root+':engine',rel:'derives'});
  assert.deepEqual(facts.artifacts.filter(item=>item.target_file==='src/greeting.mjs'),[{tdd_root:greet,target_file:'src/greeting.mjs'}]);
  const boundary=value.specs.find(item=>item.chunk_id===target);
  assert.deepEqual(boundary.metadata.interface_exports.map(({boundary,symbol})=>({boundary,symbol})),[{boundary:target,symbol:'oldGreeting'}]);
  assert.deepEqual(value.specs.find(item=>item.chunk_id===consumer).metadata.dependency_uses,
    [{consumer,provider:target,boundaryConsumer:consumer,boundaryProvider:target,symbols:['oldGreeting']}]);
}
async function readGraph(version,stage){
  const before=projectFiles(),start=performance.now(),value=await run('graph.export',{version});
  const wallMs=performance.now()-start;
  assert.deepEqual(projectFiles(),before,'Selected graph export preserves all fixture files');
  observations.graphs.push({version,stage,wallMs,jsonBytes:Buffer.byteLength(JSON.stringify(value)),edgeCount:value.edges.length,rssBytes:process.memoryUsage().rss});
  return value;
}
function recordStorage(version,stage){
  const files=[...collectFiles(path.resolve('project-docs'))].filter(([name])=>name.startsWith('versions/'+version+'/')||
    ['.meta/versions/'+version+'.yaml','.meta/specgraph-'+version+'.yaml','.meta/chunks-index-'+version+'.yaml','.meta/spec-history/'+version+'.json'].includes(name));
  observations.storage.push({version,stage,files:files.map(([relative,body])=>({relative,bytes:body.length})).sort((a,b)=>a.relative.localeCompare(b.relative))});
  return files;
}
function readTexts(texts){
  assert.ok(Array.isArray(texts)&&texts.every(text=>typeof text==='string'));
  assert.equal(new Set(texts).size,texts.length,'Reference carriers deduplicate exact UTF-8 texts');
  const buffers=texts.map(text=>Buffer.from(text,'utf8')),decoder=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true});
  return ({text_index,start_byte,end_byte})=>{
    assert.ok([text_index,start_byte,end_byte].every(value=>Number.isSafeInteger(value)&&value>=0));
    const bytes=buffers[text_index];assert.ok(bytes&&start_byte<=end_byte&&end_byte<=bytes.length);
    return decoder.decode(bytes.subarray(start_byte,end_byte));
  };
}
function rejectZero(result,code){
  assert.equal(result.ok,false,JSON.stringify(result));assert.equal(result.code,code,JSON.stringify(result));
  assert.equal(result.details?.effect,'none');
}
async function write(layer,task,userRequest,{replaceDependency=false}={}){
  const decompose=task.parentSplit!==undefined,method=decompose?'fsd.decompose':layer+'.create';
  const intent=decompose?{parentSplit:task.parentSplit,childRootId:task.childRootId}:{id:task.id,...(task.parent===undefined?{}:{parent:task.parent})};
  const request=layer==='prd'?{userRequest}:{};
  async function analyze(contentMode){
    const start=performance.now(),value=await run(method,{...intent,evolution:{protocol:'spec-evolution/1',kind:'analyze',...request,
      ...(contentMode===undefined?{}:{contentMode})}});
    if(replaceDependency)observations.discussions.push({contentMode:contentMode??'default',wallMs:performance.now()-start,
      jsonBytes:Buffer.byteLength(JSON.stringify(value)),sourceItems:value.evolution.sources.length,
      carriedTextBytes: (value.texts??value.evolution.sources.map(source=>source.content)).reduce((total,text)=>total+Buffer.byteLength(text),0),
      rssBytes:process.memoryUsage().rss});
    return value;
  }
  const context=await analyze();
  assert.equal(context.mode,'discussion-context');assert.equal(context.evolution.original_request,userRequest);
  assert.deepEqual(context.evolution.pending_origins??[],[],'Ordinary development cannot manufacture historical origins');
  const source=context.evolution;
  const expectedPrd=configuration.basedOn===null?new Map():prdChunks(configuration.basedOn==='v0.1'?1:2);
  const currentPrd=layer==='prd'?assertCurrentPrd(source,expectedPrd):undefined;
  const apply=(value,discussion=context)=>call(method,{...intent,contextToken:discussion.context_token,evolution:{protocol:'spec-evolution/1',kind:'apply',...request,...value}});
  if(replaceDependency){
    const before=projectFiles(),explicit=await analyze('inline'),referenced=await analyze('references');
    const inlineResult=({context_token,...result})=>result;
    assert.deepEqual(inlineResult(explicit),inlineResult(context));
    assert.equal(referenced.mode,'discussion-context-references');
    const text=readTexts(referenced.texts),{background,sources,upstream_changes}= {background:context.background,...context.evolution};
    assert.equal(referenced.background_refs.map(text).join(''),background);
    assert.deepEqual(referenced.evolution.sources.map(({content_ref,...facts})=>({...facts,content:text(content_ref)})),sources);
    assert.deepEqual(referenced.evolution.upstream_changes.map(({before_ref,after_ref,...facts})=>({...facts,
      before:before_ref===null?null:text(before_ref),after:after_ref===null?null:text(after_ref)})),upstream_changes);
    const targets=context.evolution.pending.filter(item=>item.file===fileOf(leaf)).flatMap(item=>item.targets??[]);
    const target=id=>targets.find(item=>item.id===id);
    assert.equal(target(provider)?.state,'ready');assert.equal(target(replacement)?.state,'ready');
    assert.equal(target(consumer)?.state,'blocked');assert.deepEqual(target(consumer)?.blocked_by,[provider]);
    assert.ok(context.evolution.required_decisions.some(item=>item.id===provider));
    assert.ok(!context.evolution.required_decisions.some(item=>item.id===consumer));
    const delta=graph();
    delta.remove.push(dependency(provider));delta.add.push(dependency(replacement));
    delta.uses.remove.push({consumer_chunk:consumer,provider_chunk:provider,symbol:'oldGreeting'});
    delta.uses.set.push(dependencyUse(replacement));
    const replacementChange={decisions:[],graph:delta};
    const premature=graph();
    premature.remove.push(dependency(provider));premature.uses.remove.push({consumer_chunk:consumer,provider_chunk:provider,symbol:'oldGreeting'});
    const blocked=await apply({decisions:[],graph:premature});
    rejectZero(blocked,'SPEC_INVALID');assert.ok(blocked.error.includes(provider),blocked.error);
    assert.deepEqual(projectFiles(),before,'Discussing a referenced body and rejecting the blocked consumer preserve fixture bytes');
    const reviewed=good(await apply({decisions:[],graph:graph()},referenced));
    assert.deepEqual(reviewed.evolution.decisions,[]);
    const reviewedFiles=projectFiles();
    const markdownEntries=files=>[...files].filter(([name])=>name.endsWith('.md'));
    assert.deepEqual(markdownEntries(reviewedFiles),markdownEntries(before));
    rejectZero(await apply(replacementChange),'CONTEXT_TOKEN_STALE');
    assert.deepEqual(projectFiles(),reviewedFiles,'A superseded discussion token has zero effect');
    const ready=await analyze();
    assert.deepEqual(ready.evolution.required_decisions.map(item=>item.id),[consumer]);
    const freshTargets=ready.evolution.pending.filter(item=>item.file===fileOf(leaf)).flatMap(item=>item.targets??[]);
    assert.deepEqual(freshTargets.map(({id,state,blocked_by})=>({id,state,blocked_by})),[{id:consumer,state:'ready',blocked_by:[]}]);
    const beforeSwap=await readGraph(context.version,'before-replacement');
    assertPath(beforeSwap,provider);
    const markdown=()=>markdownEntries(projectFiles());
    const acceptedBytes=markdown();
    const result=good(await apply(replacementChange,ready));
    assert.deepEqual(result.evolution.decisions,[]);assert.deepEqual(markdown(),acceptedBytes);
    assert.ok(result.evolution.pending.every(({causes})=>!causes.includes(provider)&&!causes.includes(replacement)),
      'A dependency change belongs to the consumer and does not reopen either provider');
    const afterSwap=await readGraph(context.version,'after-replacement');
    const expected=structuredClone(beforeSwap),uri=id=>expected.specs.find(entry=>entry.chunk_id===id).uri;
    expected.edges.find(edge=>edge.rel==='depends_on'&&edge.src===uri(consumer)&&edge.dst===uri(provider)).dst=uri(replacement);
    const use=expected.specs.find(entry=>entry.chunk_id===consumer).metadata.dependency_uses[0];
    use.provider=replacement;use.boundaryProvider=replacement;
    assert.deepEqual(graphIdentity(afterSwap),graphIdentity(expected));
    assert.deepEqual(graphMeaning(afterSwap),graphMeaning(expected));
    assertPath(afterSwap,replacement);
    return result;
  }
  const proposal=await host.propose(context);
  const actions=proposal.decisions.map(({id,action})=>({id,action}));
  if(layer==='prd'&&round===1){
    assert.deepEqual(actions,[...prdChunks(round).keys()].map(id=>({id,action:'add'})));
  }
  if(layer==='prd'&&round>1){
    assert.deepEqual(actions,round===2?[{id:prd+':greeting',action:'modify'},{id:prd+':suffix',action:'add'}]:[]);
    if(configuration.version==='v0.2'){
      const before=await run('version.inspect',{version:context.version}),beforeGraph=graphFacts(good(await host.readGraph(context.version)));
      const id=prd+':obsolete',outside=leaf+':obsolete';
      assert.equal(beforeGraph.facts.get(outside)?.layer,'fsd');
      const old={id,before_hash:source.required_decisions.find(item=>item.id===id).before_hash,reason:'Exercise a rejected ordinary change alongside real work'};
      const [modify,add]=proposal.decisions;
      assert.equal(Object.hasOwn(modify,'before_hash'),false,'A real ordinary modify uses the source already bound to the discussion');
      for(const [changes,code] of [
        [{...proposal,decisions:[...proposal.decisions,{...old,action:'keep'}]},'USAGE_ERROR'],
        [{...proposal,decisions:[...proposal.decisions,{...old,action:'delete'}]},'USAGE_ERROR'],
        [{...proposal,decisions:[...proposal.decisions,{...old,action:'modify',content:expectedPrd.get(id)}]},'SPEC_INVALID'],
        [{...proposal,decisions:[...proposal.decisions,{...modify,id:outside}]},'SPEC_INVALID'],
        [{...proposal,decisions:[{...modify,before_hash:'0'.repeat(64)},add]},'CONTEXT_TOKEN_STALE'],
        [{...proposal,graph:{...proposal.graph,nodes:{...proposal.graph.nodes,remove:[id]}}},'USAGE_ERROR'],
      ]){
        const denied=await apply(changes);assert.equal(denied.ok,false,JSON.stringify(denied));assert.equal(denied.code,code,JSON.stringify(denied));
      }
      const after=await run(method,{...intent,evolution:{protocol:'spec-evolution/1',kind:'analyze',...request}});
      assert.deepEqual(after.evolution,source,'Rejected mixed submissions leave the exact full current analysis unchanged');
      assert.deepEqual(await run('version.inspect',{version:context.version}),before);
      assert.deepEqual(graphFacts(good(await host.readGraph(context.version))),beforeGraph);
    }
  }
  const result=good(await apply(proposal));
  assert.equal(result.mode,'written');
  assert.deepEqual(result.evolution.decisions,actions);
  assert.deepEqual(result.evolution.staged_deletions,[]);
  if(layer==='prd'&&round===3){
    assert.equal(canonicalFact(proposal.graph),canonicalFact(graph()));
    const after=await run(method,{...intent,evolution:{protocol:'spec-evolution/1',kind:'analyze',...request}});
    assert.equal(assertCurrentPrd(after.evolution,expectedPrd),currentPrd,'Empty apply preserves the full current PRD bytes');
  }
  decisionsSeen.push(...actions.map(item=>item.action));
  return result;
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
    const proposal=await host.propose(context);assert.deepEqual(proposal.decisions,[],'Fresh TEST review accepts the current whole-file design with an empty delta');
    assert.equal(canonicalFact(proposal.graph),canonicalFact(graph()),'Fresh TEST review does not invent new graph design');
    const originalCurrent=context.evolution.sources.filter(item=>item.view==='current'&&item.state==='active'&&item.file===pending.file).map(item=>({id:item.id,hash:item.hash,content:item.content,projection:item.projection}));
    await run(layer+'.create',{...intent,contextToken:context.context_token,evolution:{protocol:'spec-evolution/1',kind:'apply',...proposal}});
    const afterGraph=await run('graph.export',{version,includePendingOrigins:true});assert.deepEqual(graphFacts(afterGraph),beforeFacts,'Empty-delta review preserves complete semantic graph');
    const afterContext=await run(layer+'.create',{...intent,evolution:{protocol:'spec-evolution/1',kind:'analyze'}});
    assert.deepEqual(afterContext.evolution.sources.filter(item=>item.view==='current'&&item.state==='active'&&item.file===pending.file).map(item=>({id:item.id,hash:item.hash,content:item.content,projection:item.projection})),originalCurrent,'Empty-delta review preserves complete current raw source');
    reviewed.push({id:pending.root_id,file:pending.file});
  }
  const final=await run('version.inspect',{version});assert.equal(final.evolution.pending.filter(item=>item.layer===layer).length,0,'A finite pass cannot hide new unresolved design work');
  assert.equal((final.pending_origins??[]).filter(item=>item.layer===layer).length,0,'All original sources in this layer must be explicitly decided');
  return reviewed;
}
host.acceptance=async(required,version)=>{assert.ok(required.required_runs.length>0);return {command:'node --test',plan:{protocol:'spec-evolution/1',version,runs:required.required_runs.map(item=>({id:item.id,testChunkId:item.test_chunk,command:runCommand(item),after:item.id==='module_root_independent'?required.required_runs.filter(run=>run.id!==item.id).map(run=>run.id):[],timeoutMs:20000}))}};};
function collectRuns(expectedRuns,plan,retained,failedId){
  const lines=fs.readFileSync(runLog,'utf8').split('\n');
  if(lines.at(-1)==='')lines.pop();
  const events=lines.map(line=>JSON.parse(line));
  assert.equal(events.length,expectedRuns.length*2,'Exactly the expected TEST commands must start and finish in this attempt');
  const expected=new Set(expectedRuns),configured=new Map(plan.runs.map(run=>[run.id,run]));
  const states=new Map();
  for(const event of events){
    const {id,state}=event;
    assert.ok(expected.has(id),'Unexpected TEST event for '+id);
    const previous=states.get(id);
    const target=targets[id.startsWith('quality_root')||id.startsWith('module_root')?rootTest:leafTest];
    assert.ok(Number.isSafeInteger(event.pid)&&event.pid>0&&Number.isSafeInteger(event.rssBytes)&&event.rssBytes>0);
    assert.deepEqual([event.testSha256,event.sourceSha256,event.legacySha256],
      [target,targets[greet],targets[obsolete]].map(file=>hash(fs.readFileSync(file))));
    if(state==='started'){
      assert.equal(previous,undefined,'Duplicate TEST start for '+id);
      const run=configured.get(id);
      assert.ok(run,'Missing configured TEST run for '+id);
      for(const prerequisite of run.after){
        const status=expected.has(prerequisite)?states.get(prerequisite):retained.get(prerequisite)?.status;
        assert.equal(status,'passed',prerequisite+' must pass before '+id+' starts');
      }
    }else{
      assert.equal(previous,'started','Expected one TEST terminal after the start for '+id);
      assert.equal(state,id===failedId?'failed':'passed');
    }
    states.set(id,state);
  }
  assert.deepEqual([...states.keys()].sort(),[...expectedRuns].sort());
  for(const id of expectedRuns)assert.equal(states.get(id),id===failedId?'failed':'passed','Missing TEST terminal for '+id);
  return events;
}
function assertEvidence(required,evidence,seen,retained,failedId){
  const entries=required.map(item=>{
    const record=evidence.filter(entry=>entry.run_id===item.id).at(-1);
    assert.ok(record,'Missing actual evidence for '+item.id);
    assert.equal(record.test_chunk,item.test_chunk);
    const previous=retained.get(item.id);
    if(previous!==undefined){
      assert.deepEqual(record,previous,'Same-round retry retains original successful execution for '+item.id);
      return record;
    }
    const failed=item.id===failedId;
    assert.equal(record.status,failed?'failed':'passed');
    assert.equal(record.exit_code,failed?1:0);
    assert.equal(record.signal,null);
    assert.equal(record.log_ref,null);
    assert.match(record.source_fingerprint,/^[a-f0-9]{64}$/);
    assert.ok(Number.isFinite(Date.parse(record.started_at))&&Date.parse(record.started_at)<=Date.parse(record.finished_at));
    if(failed)assert.ok(record.reason);
    assert.ok(record.evidence_id&&!seen.has(record.evidence_id),'Reused evidence '+record.evidence_id);
    seen.add(record.evidence_id);
    return record;
  });
  return entries;
}
const packageVersion=policy=>policy.capabilities.package_version;

async function bindFixtureRepositories(){
  const {hostUrl,docsUrl,hostBranch,docsBranch}=configuration.repositories;
  const {repositories}=await run('project.setRepositories',configuration.repositories);
  assert.deepEqual(repositories.host,{url:hostUrl,branch:hostBranch});
  assert.deepEqual(repositories.docs,{url:docsUrl,branch:docsBranch,path:'project-docs'});
  const docs=path.resolve('project-docs');
  fixtureGit(docs,['add','--','.meta/repositories.yaml']);
  fixtureGit(docs,['commit','-m','Bind isolated local clone repositories']);
}

function fixtureGit(cwd,args){
  const result=spawnSync('git',['--no-optional-locks',...args],{cwd,env:process.env,encoding:'utf8',windowsHide:true});
  assert.ifError(result.error);assert.equal(result.status,0,result.stderr);
  return result.stdout.trim();
}

async function seedGraphOne(){
  // Only the empty historical envelope comes from the fixture codec. All /1
  // design, artifacts, receipts, TEST evidence and tags come from the installed tool.
  const docs=path.resolve('project-docs'), file='.meta/specgraph.yaml';
  assert.ok(path.basename(process.cwd()).startsWith('ait-dogfood-'));
  const actual=JSON.parse(fs.readFileSync(path.join(docs,file),'utf8'));
  assert.deepEqual(actual,{schema:'ait-specgraph/2',nodes:[],edges:[],artifacts:[],testCoverage:[],interfaceExports:[],dependencyUses:[]});
  const initialized=await readGraph('baseline','initialized-direct-graph');
  assert.deepEqual([initialized.specs,initialized.edges],[[],[]]);
  const bytes=Buffer.from(configuration.historicalGraph,'base64');
  assert.deepEqual(JSON.parse(bytes.toString('utf8')),{...actual,schema:'ait-specgraph/1'});
  fs.writeFileSync(path.join(docs,file),bytes);
  assert.deepEqual(fs.readFileSync(path.join(docs,file)),bytes);
  fixtureGit(docs,['add','--',file]);
  fixtureGit(docs,['commit','-m','Empty historical Node graph fixture']);
}
`;

const INSTALLED_FLOW_CONTROLLER = String.raw`
if(configuration.revert){
  const parent=await readGraph(configuration.version,'before-revert');assertPath(parent,provider);
  const unchanged=projectFiles();
  const before=await run('version.revert',{version:configuration.version,preview:true});assert.equal(before.scope.kind,'version');
  assert.deepEqual(projectFiles(),unchanged);
  assert.equal(before.binding.docs_ref,configuration.version);assert.equal(before.binding.docs_commit,configuration.expectedHeads.docs);
  assert.equal(before.binding.code_commit,configuration.expectedHeads.host);
  assert.deepEqual(Object.fromEntries(before.repositories.map(repo=>[repo.name,repo.target_commit])),configuration.expectedHeads);
  const restored=await run('version.revert',{version:configuration.version,confirm:true,expectedFingerprint:before.fingerprint});
  assert.equal(restored.rollback.remote_changed,false);assert.equal(fs.existsSync('src/obsolete.mjs'),true);
  assert.deepEqual([...restored.removed_versions].sort(),['v0.2','v0.3']);
  const actual=await readGraph('baseline','after-revert');
  assert.deepEqual(graphMeaning(actual),graphMeaning(parent));assertPath(actual,provider);
  const implementation=await import(pathToFileURL(path.resolve('src/greeting.mjs')).href+'?after_revert');assert.equal(implementation.greet('Ada'),'Hello, Ada!');
  console.log(JSON.stringify({ok:true,data:{mode,reverted:true,version:configuration.version,restored:restored.rollback.restored_files,observations}}));
}else{
  const version=configuration.version,userRequest=configuration.userRequest;
  if(configuration.clone){
    const cloned=await run('project.clone',{docsUrl:configuration.clone.docsUrl,branch:'main',docsBranch:'main'});
    assert.equal(cloned.resumed,false);assert.equal(path.relative(process.cwd(),cloned.directory),'');
    assert.equal(path.relative(path.resolve('project-docs'),cloned.docs.path),'');
    assert.deepEqual({host:cloned.host.commit,docs:cloned.docs.commit},configuration.expectedHeads);
    assert.ok(fs.statSync(cloned.wrapper).isFile());
  }else {
    await run('project.init',{});
    if(configuration.basedOn===null)await seedGraphOne();
  }
  if(configuration.repositories)await bindFixtureRepositories();
  const policy=await run('governance.getPolicy');assert.equal(policy.capabilities.spec_evolution,1);
  assert.equal(packageVersion(policy),configuration.packageVersion);
  const base=configuration.basedOn;
  const parent=base===null?null:await readGraph(base,'parent-before-open');
  const opened=await run('version.create',{version});assert.equal(opened.based_on,base);
  assert.equal(opened.graph_schema,'ait-specgraph/1');
  if(parent!==null){
    const files=recordStorage(version,'opening');
    assert.ok(files.some(([name])=>name==='.meta/versions/'+version+'.yaml'));
    assert.ok(files.every(([name])=>!name.startsWith('versions/'+version+'/')||!name.endsWith('.md')||name.endsWith('/state.md')));
    assert.ok(files.every(([name])=>name!=='.meta/specgraph-'+version+'.yaml'&&name!=='.meta/chunks-index-'+version+'.yaml'));
    const inherited=await readGraph(version,'empty-delta');
    assert.deepEqual(graphMeaning(inherited),graphMeaning(parent));
    for(const item of inherited.specs){assert.equal(item.version,version);assert.equal(item.uri,'spec:'+item.type+':'+version+':'+item.chunk_id);}
    assertPath(inherited,base==='v0.1'?provider:replacement);
  }
  const prdResult=await write('prd',{id:prd},userRequest);await run('prd.confirm');
  for(const task of await host.modules(prdResult))await write('fsd',task,userRequest,{replaceDependency:round===2&&task.id===leaf});
  if(round===2){
    const observed=await readGraph(base,'parent-during-child');
    assert.deepEqual(graphIdentity(observed),graphIdentity(parent));assert.deepEqual(graphMeaning(observed),graphMeaning(parent));
  }
  await reviewCurrentTestPending('fsd',version,userRequest);
  const context=await run('fsd.confirm',{reviewContext:true});await run('fsd.confirm',{review:await host.review(context)});
  const designTasks=await host.tdds();
  for(const task of designTasks)await write('tdd',task,userRequest);
  await reviewCurrentTestPending('tdd',version,userRequest);await run('tdd.confirm');
  const generated=[],roots=designTasks.map(task=>task.id);
  const generationGraph=await run('graph.export',{version,includePendingOrigins:true}),generationFacts=graphFacts(generationGraph);
  assert.deepEqual(generationGraph.pending_origins??[],[]);
  assert.deepEqual(generationFacts.artifacts.map(binding=>binding.tdd_root).sort(),[...roots].sort(),'Generation covers every current artifact owner');
  const generationBefore=mode==='node'?await run('generation.status',{version}):null;
  const verificationBefore=mode==='cli'?await run('generation.verifyReceipts',{version}):null;
  if(generationBefore!==null)assert.deepEqual(generationBefore.items.map(item=>item.tdd_root).sort(),[...roots].sort());
  async function generate(id,expected){
    const target=targets[id];
    async function prepare(contentMode){
      const start=performance.now(),value=await run('delivery.prepare',{tddRootId:id,version,...(contentMode===undefined?{}:{contentMode})});
      const wallMs=performance.now()-start;
      assert.equal(value.tdd_root,id);assert.equal(value.target_file,target);assert.equal(value.version,version);
      let bytes,readMs=null;
      if(mode==='cli'){
        assert.equal(Object.hasOwn(value,'content'),false);
        bundleDirectories.push(path.dirname(value.bundle_path));
        const startRead=performance.now();bytes=fs.readFileSync(value.bundle_path);readMs=performance.now()-startRead;
      }else{
        assert.equal(typeof value.content,'string');assert.equal(Object.hasOwn(value,'bundle_path'),false);
        assert.equal(value.target_state,fs.existsSync(target)?'loaded':'absent');
        bytes=Buffer.from(value.content,'utf8');
      }
      assert.equal(bytes.length,value.bytes);assert.equal(hash(bytes),value.sha256);
      observations.deliveries.push({tddRoot:id,contentMode:contentMode??'default',bytes:bytes.length,wallMs,readMs,rssBytes:process.memoryUsage().rss});
      return {...value,content:bytes.toString('utf8')};
    }
    let delivery=await prepare();
    const body=delivery.content;
    if(round===2&&id===rootTest){
      const explicit=await prepare('inline');
      for(const key of ['version','tdd_root','target_file','source_file','sha256','bytes','content'])assert.equal(explicit[key],delivery[key],key);
      const referenced=await prepare('references'),carrier=JSON.parse(referenced.content);
      assert.equal(carrier.mode,'generation-content-references');
      assert.equal(carrier.content_refs.map(readTexts(carrier.texts)).join(''),delivery.content);
      assert.notEqual(referenced.sha256,delivery.sha256);
      for(const key of ['version','tdd_root','target_file','source_file'])assert.equal(referenced[key],delivery[key],key);
      delivery=referenced;
    }
    if(id===rootTest){
      for(const [requirementId,content] of prdChunks(round)){
        if(requirementId!==prd)assert.ok(body.includes(content.trim()),'Root delivery carries full requirement '+requirementId);
      }
    }
    await host.generate(delivery,body);assert.deepEqual(fs.readFileSync(target),expected);
    const receipt=await run('generation.registerReceipt',{generationToken:delivery.generation_token});
    assert.equal(receipt.artifact_sha256,createHash('sha256').update(fs.readFileSync(target)).digest('hex'));
    return delivery.generation_token;
  }
  for(const id of roots){
    const target=targets[id],bindings=generationFacts.artifacts.filter(binding=>binding.tdd_root===id||binding.target_file===target);
    assert.deepEqual(bindings,[{tdd_root:id,target_file:target}]);
    const owner=generationFacts.facts.get(id);assert.ok(owner&&owner.layer==='tdd'&&owner.role==='root');
    const expected=Buffer.from(artifactFor({target_file:target}),'utf8'),current=fs.existsSync(target)?fs.readFileSync(target):null;
    if(current===null||!current.equals(expected)){
      generated.push(id);await generate(id,expected);continue;
    }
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
      assert.deepEqual(verificationBefore.findings.filter(finding=>!finding.tdd_root||!finding.target_file||finding.tdd_root===id||finding.target_file===target),[]);
    }
    reused.push(id);
  }
  if(round===1){
    const target=targets[greet],neighbor=fs.readFileSync(targets[obsolete]);
    const rollback={kind:'artifacts',tddRootIds:[greet]};
    const preview=await run('version.revert',{version,rollback,preview:true});
    const after=await run('version.revert',{version,rollback,confirm:true,expectedFingerprint:preview.fingerprint});
    assert.equal(after.rollback.kind,'artifacts');assert.ok(after.rollback.restored_files.includes(target));
    assert.equal(fs.existsSync(target),false,'The explicitly selected new artifact returns to absence');
    assert.deepEqual(fs.readFileSync(targets[obsolete]),neighbor);
    assert.equal((await run('version.inspect',{version})).phase,'tdd-confirm','Artifact revert keeps confirmed design');
    await generate(greet,Buffer.from(artifactFor({target_file:target}),'utf8'));
  }
  const verification=await run('generation.verifyReceipts',{version});assert.equal(verification.passed,true);assert.deepEqual(verification.findings,[]);
  const inspection=await run('version.inspect',{version});
  const required=inspection.acceptance.required_runs;
  assert.deepEqual(required.map(item=>item.id).sort(),['module_leaf','module_root','module_root_independent','quality_leaf','quality_root','unit_greeting','unit_obsolete']);
  const acceptance=await host.acceptance(inspection.acceptance,version),seen=new Set();
  await run('acceptance.set',acceptance);
  async function checkAttempt(operation,{failedId,retained=new Map()}={}){
    fs.writeFileSync(runLog,'');
    const start=performance.now(),result=await call(operation,operation==='version.confirm'?{version}:undefined);
    const callWallMs=performance.now()-start;
    const runs=required.map(item=>item.id).filter(id=>!retained.has(id));
    const events=collectRuns(runs,acceptance.plan,retained,failedId);
    if(failedId!==undefined){
      assert.equal(result.ok,false,JSON.stringify(result));assert.equal(result.code,'ACCEPTANCE_FAILED');
      const observed=await run('version.inspect',{version});assert.notEqual(observed.confirmation.state,'valid');
      assert.equal(observed.acceptance.complete,false);
      assert.deepEqual(observed.acceptance.uncovered_runs,[failedId]);
      return assertEvidence(required,observed.acceptance.evidence,seen,retained,failedId);
    }
    const data=good(result),outcome=operation==='version.confirm'?data.acceptance:data;
    if(operation==='version.confirm')assert.equal(data.passed,true);
    assert.deepEqual({ran:outcome.ran,passed:outcome.passed,exitCode:outcome.exitCode,complete:outcome.layered.complete},
      {ran:true,passed:true,exitCode:0,complete:true});
    assert.deepEqual(outcome.layered.uncovered_runs,[]);
    assert.equal(outcome.layered.evidence.length,required.length);
    const evidence=assertEvidence(required,outcome.layered.evidence,seen,retained);
    if(retained.size===0)observations.attempts.push({operation,runIds:[...runs].sort(),ran:outcome.ran,passed:outcome.passed,exitCode:outcome.exitCode,callWallMs,
      firstStartToLastFinishMs:Math.max(...evidence.map(item=>Date.parse(item.finished_at)))-Math.min(...evidence.map(item=>Date.parse(item.started_at))),
      maxSampledTestRssBytes:Math.max(...events.map(event=>event.rssBytes))});
    return evidence;
  }
  if(round===1)await checkAttempt('acceptance.run');
  let finalEvidence=await checkAttempt('version.confirm');
  if(round===1){
    await checkAttempt('version.confirm');
    const failedId='module_root_independent';
    let failedAttempt;
    fs.writeFileSync(failRoot,'exercise a real root test failure');
    try{failedAttempt=await checkAttempt('version.confirm',{failedId});}
    finally{fs.unlinkSync(failRoot);}
    const failedEvidence=failedAttempt.find(record=>record.run_id===failedId);
    assert.ok(failedEvidence);
    const retained=new Map(failedAttempt.filter(record=>record.status==='passed').map(record=>[record.run_id,record]));
    assert.equal(retained.size,required.length-1);
    const previousEvents=fs.readFileSync(runLog);
    const blocked=await call('version.merge',{version});
    assert.equal(blocked.ok,false,JSON.stringify(blocked));assert.equal(blocked.code,'CONFIRMATION_REQUIRED');
    assert.deepEqual(fs.readFileSync(runLog),previousEvents);
    finalEvidence=await checkAttempt('version.confirm',{retained});
    const retried=await run('version.inspect',{version});
    assert.equal(retried.confirmation.state,'valid');
    assert.deepEqual(retried.acceptance.evidence.find(record=>record.evidence_id===failedEvidence.evidence_id),failedEvidence);
  }
  const finalEvents=fs.readFileSync(runLog);
  const merged=await run('version.merge',{version});assert.equal(merged.version,version);assert.equal(merged.git,'committed');assert.equal(merged.tag_created,true);
  assert.deepEqual(fs.readFileSync(runLog),finalEvents,'Merge consumes the final attempt without executing TEST');
  const historical=await run('version.inspect',{version});assert.equal(historical.confirmation.state,'not_applicable');
  assert.equal(historical.acceptance.complete,true);
  assert.equal(historical.acceptance.evidence.length,required.length);
  for(const record of finalEvidence)assert.deepEqual(historical.acceptance.evidence.find(item=>item.evidence_id===record.evidence_id),record);
  recordStorage(version,'merged');
  const accepted=await readGraph(version,'merged');assertPath(accepted,round===1?provider:replacement);
  if(parent!==null){
    const observed=await readGraph(base,'parent-after-merge');
    assert.deepEqual(graphIdentity(observed),graphIdentity(parent));assert.deepEqual(graphMeaning(observed),graphMeaning(parent));
  }
  console.log(JSON.stringify({ok:true,data:{mode,version,merged:true,cloned:!!configuration.clone,requiredRuns:required.length,
    decisions:decisionsSeen,generated,reused,basedOn:opened.based_on,profile:policy.capabilities.spec_evolution,
    packageVersion:packageVersion(policy),bundleDirectories,observations,internalReadBytes:null,peakTestProcessRssBytes:null}}));
}
`;

const INSTALLED_ROLE_FLOW = String.raw`
const rolePrd='[PRD]-roles', roleFsd='[FSD]-roles', roleTdd='[TDD]-roles_greet';
const roleRequirement=rolePrd+':greet', roleResponsibility=roleFsd+':greet';
const roleModule=roleFsd+':TEST', roleUnit=roleTdd+':TEST', oldTest='[TDD]-roles_tests';
const roleImplementation='src/roles_greet.mjs', roleModuleFile='tests/roles_module.test.mjs', roleUnitFile='tests/roles_unit.test.mjs';
const roleProtocol='spec-evolution/1', migrationProtocol='spec-migration/1';
const legacySchema='ait-specgraph/1', directSchema='ait-specgraph/2';
const scenario=configuration.roleScenario, version=configuration.version;
const legacy=scenario==='historical', conversion=scenario==='conversion';
const request='承接真实问候约束及其模块与单测。';
const prdRootBody=spec(rolePrd,'问候规划','角色验证项目的完整需求。');
const prdReqBody=(name,result)=>spec(roleRequirement,'问候约定',
  '**用户故事:** 作为访客，我希望收到包含原名的问候，以便确认服务可用。\n\n#### 验收标准\n1. WHEN 输入 '+name+' THEN 系统 SHALL 返回 '+result+'。');
const fsdRootMarker='Roles fixture module narrative.';
const fsdRootBody=spec(roleFsd,'问候模块',fsdRootMarker,true);
const fsdRoleBody=spec(roleResponsibility,'生成问候','组合固定前缀与顾客姓名。',true)+
  'export function greet(name: string): string;\n输入必填字符串。类型错误返回 USAGE_ERROR，成功返回带名称的问候。\n';
const fsdTestBody=spec(roleModule,'TEST 模块验收',
  '#### 验收标准\n1. WHEN 模块处理雪 THEN 模块验收 SHALL 断言 Hello, 雪!。\n2. WHEN 输入数字 THEN SHALL 断言 USAGE_ERROR，随后输入 Ada 仍成功。\n3. WHEN 输入空字符串 THEN SHALL 断言 Hello, !。',true);
const tddRootMarker='Roles fixture implementation narrative.';
const tddRootBody=spec(roleTdd,'问候实现',tddRootMarker+' 导出 greet，保留原名和固定前缀，非字符串抛出 USAGE_ERROR。');
const tddTestBody=spec(roleUnit,'TEST 文件单测','#### 验收标准\n1. WHEN greet 接收 Ada THEN 文件单测 SHALL 断言 Hello, Ada!。\n2. WHEN greet 接收数字 THEN SHALL 断言 USAGE_ERROR。');
const legacyTddBody=spec(oldTest,'旧测试文件','保留模块、制品单测和测试文件自己的运行边界。');
const legacyTestBody=spec(oldTest+':TEST','TEST 旧测试文件','#### 验收标准\n1. WHEN 选择旧测试文件的质量场景 THEN SHALL 实际断言空名称结果、非字符串拒绝及其后的成功调用。\n2. WHEN 模块或单测选择同一文件 THEN SHALL 分开验证 Unicode 问候与 Ada 问候。');
const roleOwners=[
  {id:roleTdd,kind:'tdd-root',file:fileOf(roleTdd),target:roleImplementation},
  ...(legacy?[{id:oldTest,kind:'tdd-root',file:fileOf(oldTest),target:roleModuleFile}]:[
    {id:roleModule,kind:'fsd-test',file:fileOf(roleFsd),target:roleModuleFile},
    {id:roleUnit,kind:'tdd-test',file:fileOf(roleTdd),target:roleUnitFile},
  ]),
];
const historicalRelation={src:roleRequirement,dst:roleResponsibility,rel:'derives'};
const historicalTestLink={src:roleModule,dst:oldTest,rel:'details'};
const roleEdges=[{src:rolePrd,dst:roleFsd,rel:'derives'},{src:roleResponsibility,dst:roleTdd,rel:'details'},
  ...(legacy?[historicalRelation,historicalTestLink]:[])];
const roleRunIds=['role_module','role_quality','role_unit'];
const migrationSources={
  prd:[rolePrd,roleRequirement],
  fsd:[roleFsd,roleResponsibility,roleModule],
  tdd:[roleTdd,roleUnit,oldTest,oldTest+':TEST'],
};

function roleChunks(delta,fileRoot,layer,entries){
  const file=fileOf(fileRoot);
  return entries.map(([id,body,role],index)=>{
    delta.nodes.set.push(node(id,file,layer,role==='root'?null:fileRoot,role));
    return {id,action:'add',reason:'建立本场景的完整契约',content:body,placement:{file,after_chunk:index===0?null:entries[index-1][0]}};
  });
}
function ownedFile(id,target){return legacy?{tdd_root:id,target_file:target}:{owner_chunk:id,target_file:target};}
function roleBinding(test,kind,subject,unitTargets,runs,useOldTest=legacy){
  return {test_chunk:test,kind,subjects:[subject],child_tests:[],unit_targets:unitTargets,test_tdd_roots:useOldTest?[oldTest]:[],
    runs:runs.map(id=>({id,scenario_chunk:useOldTest&&kind==='module'?oldTest+':TEST':null,...(useOldTest?{test_tdd_root:oldTest}:{})}))};
}
function moduleBindingForRoles(units){
  return roleBinding(roleModule,'module',roleResponsibility,units,legacy?['role_module']:['role_module','role_quality']);
}
async function roleAnalyze(method,intent,params={}){
  const before=projectFiles();
  const value=await run(method,{...intent,evolution:{protocol:roleProtocol,kind:'analyze',...params}});
  assert.equal(value.mode,'discussion-context');
  assert.equal(value.version,version);
  assert.equal(typeof value.context_token,'string');
  assert.deepEqual(projectFiles(),before,'Role discussions have no project writes');
  return value;
}
function roleApply(method,intent,discussion,proposal,params={}){
  return call(method,{...intent,contextToken:discussion.context_token,
    evolution:{protocol:roleProtocol,kind:'apply',...params,...proposal}});
}
function migrationChoices(discussion,layer,artifacts=[]){
  const original=discussion.evolution.migration;
  assert.equal(original.source_graph_schema,legacySchema);
  assert.equal(original.target_graph_schema,directSchema);
  assert.equal(original.baseline_fingerprint,migration.baselineFingerprint);
  assert.deepEqual(original.required_dispositions.map(({id})=>id).sort(),[...migrationSources[layer]].sort(),layer);
  const chunks=original.required_dispositions.map(({id,file,layer:sourceLayer,hash:before_hash})=>{
    const source=original.sources.find(row=>row.id===id);
    assert.ok(source,id);
    assert.deepEqual([source.file,source.layer,sourceLayer,source.hash,hash(source.content)],[file,layer,layer,before_hash,before_hash],id);
    return {source_id:id,before_hash,action:'replace',target_ids:id===oldTest||id===oldTest+':TEST'?[roleModule,roleUnit]:[id],
      reason:'从原版本承接完整规格与原测试判据'};
  });
  return {protocol:migrationProtocol,chunks,artifacts,auxiliary_files:[]};
}
function oldArtifactDisposition(discussion,target,owner,expectedBytes){
  const source=discussion.evolution.migration.artifacts.find(row=>row.path===target);
  assert.ok(source,'Old artifact must be in the frozen source catalog');
  assert.equal(source.sha256,hash(expectedBytes));
  assert.equal(source.old_tdd_root,target===roleModuleFile?oldTest:roleTdd);
  return {source_path:source.path,before_sha256:source.sha256,action:'regenerate',target_owner_chunk:owner,
    reason:'以相同项目路径与批准的新图属主交付实际更新的文件'};
}
function assertRoleGraph(value,expectedVersion){
  const facts=graphFactsDirect(value);
  assert.deepEqual(facts.edges.map(canonicalFact).sort(),roleEdges.map(canonicalFact).sort());
  for(const item of value.specs){
    assert.equal(item.version,expectedVersion);
    assert.equal(item.uri,'spec:'+item.type+':'+expectedVersion+':'+item.chunk_id);
  }
  assert.deepEqual(facts.owners,roleOwners.map(({id,target})=>canonicalFact([id,target])).sort());
  for(const {id,kind,file,target} of roleOwners){
    const info=facts.nodes.get(id);
    assert.equal(info.file,file);
    assert.equal(info.metadata.role,kind==='tdd-root'?'root':'test');
    assert.equal(info.metadata.containingChunk,kind==='tdd-root'?null:kind==='fsd-test'?roleFsd:roleTdd);
    assert.deepEqual(info.metadata.artifact_binding,legacy?{owner:id,target,tdd:file}:{owner:id,target});
    if(kind!=='tdd-root')assert.ok(facts.edges.every(edge=>edge.src!==id&&edge.dst!==id),'TEST has no business endpoints');
  }
  if(!legacy){
    assert.equal(facts.nodes.has(oldTest),false);
    assert.deepEqual(facts.nodes.get(roleModule).metadata.test_coverage.unitTargets,[roleUnit]);
    assert.deepEqual(facts.nodes.get(roleUnit).metadata.test_coverage.subjects,[roleTdd]);
  }
  return facts;
}
function graphFactsDirect(value){
  const nodes=new Map(value.specs.map(item=>[item.chunk_id,item]));
  const uris=new Map(value.specs.map(item=>[item.uri,item.chunk_id]));
  assert.equal(nodes.size,value.specs.length);assert.equal(uris.size,value.specs.length);
  return {nodes,edges:value.edges.map(({src,dst,rel})=>{
    assert.ok(uris.has(src)&&uris.has(dst),'Graph edge must use the version URI of each endpoint');
    return {src:uris.get(src),dst:uris.get(dst),rel};
  }),owners:value.specs.flatMap(item=>{
    const binding=item.metadata.artifact_binding;
    return binding===undefined?[]:[canonicalFact([binding.owner,binding.target])];
  }).sort()};
}
function roleProgram(target){
  if(target===roleImplementation)return (legacy?'// Original Node implementation\n':'// Direct graph implementation\n')+
    'export function greet(name) { if (typeof name !== "string") throw Object.assign(new TypeError("string required"), { code: "USAGE_ERROR" }); return "Hello, " + name + "!"; }\n';
  const runs=legacy?roleRunIds:target===roleModuleFile?['role_module','role_quality']:['role_unit'];
  const checks={
    role_module:'assert.equal(greet("雪"), "Hello, 雪!");',
    role_unit:'assert.equal(greet("Ada"), "Hello, Ada!");',
    role_quality:'assert.equal(greet(""), "Hello, !");',
  };
  const lines=[
    'import assert from "node:assert/strict";', 'import nodeTest from "node:test";', 'import fs from "node:fs";',
    'import { createHash } from "node:crypto";', 'import { greet } from "../src/roles_greet.mjs";',
    'const run = process.argv[2];', 'assert.ok('+JSON.stringify(runs)+'.includes(run), "Invalid declared run");',
    'const digest = file => createHash("sha256").update(fs.readFileSync(new URL(file, import.meta.url))).digest("hex");',
    'const log = state => fs.appendFileSync(process.env.AIT_DOGFOOD_RUN_LOG, JSON.stringify({run,state,pid:process.pid,test:digest(import.meta.url),implementation:digest("../src/roles_greet.mjs")}) + "\\n");',
    'nodeTest(run, () => {', '  log("started");',
    ...runs.map(id=>'  if (run === '+JSON.stringify(id)+') '+checks[id]),
    '  assert.throws(() => greet(42), { code: "USAGE_ERROR" });',
    '  assert.equal(greet("Ada"), "Hello, Ada!");', '  log("passed");', '});',
  ];
  return lines.join('\n')+'\n';
}
async function generateRole(owner,originalBytes){
  const {id,kind,file,target}=owner;
  const delivery=await run('delivery.prepare',{version,...(legacy?{tddRootId:id}:{ownerChunkId:id})});
  let bytes;
  if(mode==='cli'){
    assert.equal(Object.hasOwn(delivery,'content'),false);
    assert.equal(Object.hasOwn(delivery,'target_state'),false);
    assert.ok(path.isAbsolute(delivery.bundle_path));
    bundleDirectories.push(path.dirname(delivery.bundle_path));
    bytes=fs.readFileSync(delivery.bundle_path);
  }else{
    assert.equal(Object.hasOwn(delivery,'bundle_path'),false);
    bytes=Buffer.from(delivery.content,'utf8');
  }
  assert.equal(delivery.version,version);
  assert.equal(delivery.target_file,target);
  assert.ok(typeof delivery.generation_token==='string'&&delivery.generation_token.length>0);
  assert.equal(delivery.bytes,bytes.length);assert.equal(delivery.sha256,hash(bytes));
  const body=bytes.toString('utf8');
  assert.ok(body.includes('<!-- @id:'+id+' -->'),'Complete selected design must be in the real bundle');
  if(mode==='node')assert.equal(delivery.target_state,fs.existsSync(target)?'loaded':'absent');
  if(originalBytes!==undefined){
    const marker='\n### Exact current target content\n\n';
    const offset=body.lastIndexOf(marker);
    assert.ok(offset>=0,'Expected complete original target bytes in the installed delivery');
    assert.deepEqual(Buffer.from(body.slice(offset+marker.length),'utf8'),originalBytes);
  }
  const assertOwner=value=>{
    if(legacy||kind==='tdd-root')assert.equal(value.tdd_root,id);
    else assert.equal(Object.hasOwn(value,'tdd_root'),false);
    if(!legacy)assert.deepEqual([value.owner_chunk_id,value.owner_file,value.owner_kind],[id,file,kind]);
  };
  assertOwner(delivery);
  if(!legacy){
    assert.equal(body.split(fsdRootMarker).length-1,kind==='fsd-test'?1:0,'Module root body is present only as a tested root');
    assert.equal(body.split(tddRootMarker).length-1,kind==='fsd-test'?0:1,'TDD root body is included once in its owned file and unit deliveries');
    if(kind==='tdd-test')assert.ok(body.includes(roleProgram(roleImplementation).trim()),'Unit design has the actual immutable implementation input');
  }
  const before=projectFiles();
  fs.mkdirSync(path.dirname(target),{recursive:true});
  fs.writeFileSync(target,roleProgram(target));
  before.set(target,fs.readFileSync(target));
  assert.deepEqual(projectFiles(),before,'The generator modifies only the selected file');
  const generationToken=JSON.parse(JSON.stringify(delivery.generation_token));
  const receipt=await run('generation.registerReceipt',{generationToken});
  assertOwner(receipt);
  if(!legacy){
    const registered=projectFiles();
    assert.deepEqual(await run('generation.registerReceipt',{generationToken}),receipt);
    assert.deepEqual(projectFiles(),registered,'The same receipt token does not append another record');
  }
  assert.deepEqual([receipt.version,receipt.target_file,receipt.bundle_sha256,receipt.artifact_sha256],
    [version,target,delivery.sha256,hash(fs.readFileSync(target))]);
  return {id,kind,file,target,artifactSha256:receipt.artifact_sha256,deliveryBytes:bytes.length};
}
async function confirmRoleRuns(){
  const inspection=await run('version.inspect',{version});
  const ids=inspection.acceptance.required_runs.map(run=>run.id).sort();
  assert.deepEqual(ids,roleRunIds);
  const runOwner=(id)=>id==='role_unit'?roleUnit:id==='role_quality'&&legacy?oldTest+':TEST':roleModule;
  const runTarget=(id)=>id==='role_unit'&&!legacy?roleUnitFile:roleModuleFile;
  const runs=ids.map(id=>({id,testChunkId:runOwner(id),command:'"'+process.execPath+'" "'+runTarget(id)+'" '+id}));
  for(const row of inspection.acceptance.required_runs){
    assert.equal(row.test_chunk,runOwner(row.id));
    if(legacy)assert.equal(row.test_tdd_root,oldTest);
    else assert.equal(Object.hasOwn(row,'test_tdd_root'),false);
  }
  await run('acceptance.set',{command:'node --test',plan:{protocol:roleProtocol,version,runs}});
  fs.writeFileSync(runLog,'');
  const confirmed=await run('version.confirm',{version});
  assert.equal(confirmed.passed,true);
  const {ran,passed,exitCode,layered}=confirmed.acceptance;
  assert.deepEqual({ran,passed,exitCode}, {ran:true,passed:true,exitCode:0});
  assert.equal(layered.complete,true);
  const log=fs.readFileSync(runLog,'utf8');
  const events=log.trim().split('\n').map(line=>JSON.parse(line));
  assert.equal(events.length,ids.length*2);
  for(const id of ids){
    const evidence=layered.evidence.find(entry=>entry.run_id===id);
    assert.equal(evidence.test_chunk,runOwner(id));
    assert.deepEqual([evidence.status,evidence.exit_code,evidence.reason,evidence.log_ref],['passed',0,null,null]);
    assert.ok(evidence.evidence_id&&Date.parse(evidence.started_at)<=Date.parse(evidence.finished_at));
    const runEvents=events.filter(event=>event.run===id);
    assert.deepEqual(runEvents.map(event=>event.state),['started','passed']);
    assert.equal(runEvents[0].pid,runEvents[1].pid);
    for(const event of runEvents)assert.deepEqual([event.test,event.implementation],[runTarget(id),roleImplementation].map(file=>hash(fs.readFileSync(file))));
  }
  assert.equal(new Set(events.map(entry=>entry.pid)).size,ids.length,'Each test scenario uses its own process');
  const position=(id,state)=>events.findIndex(event=>event.run===id&&event.state===state);
  for(const id of legacy?['role_module']:['role_module','role_quality']){
    assert.ok(position('role_unit','passed')<position(id,'started'),id+' starts after its actual file unit prerequisite passes');
  }
  if(legacy)assert.ok(position('role_quality','passed')<position('role_module','started'));
  const hostCommit=fixtureGit(process.cwd(),['rev-parse','HEAD']);
  assert.equal(confirmed.code_result,hostCommit);
  const merged=await run('version.merge',{version});
  assert.deepEqual([merged.version,merged.git,merged.tag_created],[version,'committed',true]);
  assert.equal(fs.readFileSync(runLog,'utf8'),log,'Merge runs no additional TEST process');
  const history=await run('version.inspect',{version});
  assert.equal(history.acceptance.complete,true);
  const byRun=entries=>[...entries].sort((left,right)=>left.run_id.localeCompare(right.run_id));
  assert.deepEqual(byRun(history.acceptance.evidence),byRun(layered.evidence));
  assert.equal(history.bindings.code_result,hostCommit);
  assert.equal(fixtureGit(process.cwd(),['rev-parse','HEAD']),hostCommit);
  assert.equal(history.bindings.docs_ref,version);
  // The merged metadata stores the tag as its document anchor.
  assert.equal(history.bindings.docs_commit,null);
  const docs=path.resolve('project-docs');
  assert.equal(merged.commit,fixtureGit(docs,['rev-parse','refs/tags/'+version+'^{commit}']));
  assert.equal(merged.commit,fixtureGit(docs,['rev-parse','HEAD']));
  return {ran,passed,exitCode,runIds:ids,evidence:layered.evidence};
}

if(conversion){
  const cloned=await run('project.clone',{docsUrl:configuration.clone.docsUrl,branch:'main',docsBranch:'main'});
  assert.equal(cloned.resumed,false);
  assert.equal(path.relative(process.cwd(),cloned.directory),'');
  assert.equal(path.relative(path.resolve('project-docs'),cloned.docs.path),'');
  assert.equal(cloned.docs.url,configuration.clone.docsUrl);
  assert.ok(fs.statSync(cloned.wrapper).isFile());
  assert.deepEqual({host:cloned.host.commit,docs:cloned.docs.commit},configuration.expectedHeads);
}
const sourceSnapshot=conversion?{graph:await readGraph(configuration.basedOn,'historical-parent'),module:fs.readFileSync(roleModuleFile),implementation:fs.readFileSync(roleImplementation),
  acceptance:(await run('version.inspect',{version:configuration.basedOn})).acceptance}:null;
if(scenario==='fresh'||legacy){
  fs.writeFileSync('.gitignore','project-docs/\n');
  fixtureGit(process.cwd(),['init','--initial-branch=main','--template=']);
  fixtureGit(process.cwd(),['add','--','.gitignore']);
  fixtureGit(process.cwd(),['commit','-m','Independent role fixture host']);
  const init=await run('project.init',{});
  assert.equal(init.specification_state,'empty');
  const empty=await readGraph(undefined,'empty-baseline');
  assert.deepEqual([empty.specs,empty.edges],[[],[]]);
  if(legacy){
    await seedGraphOne();
    await bindFixtureRepositories();
  }
}
if(conversion){
  const old=await run('version.status',{version:configuration.basedOn});
  assert.equal(old.phase,'merged');assert.equal(old.graph_schema,legacySchema);
  const prior=graphFactsDirect(sourceSnapshot.graph);
  for(const edge of [historicalRelation,historicalTestLink])assert.ok(prior.edges.some(row=>canonicalFact(row)===canonicalFact(edge)));
  assert.equal(prior.nodes.get(oldTest).metadata.artifact_binding.target,roleModuleFile);
  for(const id of [roleModule,roleUnit])assert.deepEqual(prior.nodes.get(id).metadata.test_coverage.testTdds,[fileOf(oldTest)]);
  const parent=sourceSnapshot.graph;
  await run('project.init',{refreshWrapper:true});
  assert.deepEqual(graphMeaning(await readGraph(configuration.basedOn,'after-refresh')),graphMeaning(parent));
  assert.deepEqual(fs.readFileSync(roleModuleFile),sourceSnapshot.module);
}
const candidatePolicy=await run('governance.getPolicy');
assert.equal(packageVersion(candidatePolicy),configuration.packageVersion);
assert.equal(candidatePolicy.capabilities.direct_test_artifacts,1);
let migration;
if(conversion){
  const prior=candidatePolicy.migration;
  assert.deepEqual([prior.source_profile,prior.source_graph_schema,prior.target_graph_schema,prior.eligible,prior.blockers],
    [roleProtocol,legacySchema,directSchema,true,[]]);
  assert.match(prior.baseline_fingerprint,/^[a-f0-9]{64}$/);
  migration={protocol:migrationProtocol,baselineFingerprint:prior.baseline_fingerprint};
}else if(scenario==='fresh'||scenario==='iteration')assert.equal(candidatePolicy.migration,undefined);
const opened=await run('version.create',{version,...(migration===undefined?{}:{migration})});
assert.deepEqual([opened.based_on,opened.graph_schema],[configuration.basedOn,legacy?legacySchema:directSchema]);
if(conversion){
  assert.deepEqual([opened.migration.source_graph_schema,opened.migration.target_graph_schema,opened.migration.baseline_fingerprint],
    [legacySchema,directSchema,migration.baselineFingerprint]);
  const current=await readGraph(version,'conversion-before-design');
  assert.deepEqual([current.specs,current.edges],[[],[]]);
  assert.deepEqual(fs.readFileSync(roleModuleFile),sourceSnapshot.module);
  assert.deepEqual(fs.readFileSync(roleImplementation),sourceSnapshot.implementation);
}
const prdIntent={id:rolePrd}, fsdIntent={id:roleFsd,parent:rolePrd}, tddIntent={id:roleTdd,parent:roleResponsibility};
const originalRequirement=prdReqBody('Ada','Hello, Ada!'), nextRequirement=prdReqBody('雪','Hello, 雪!');
const prdParams={userRequest:scenario==='iteration'?'把现有问候验收样例改为雪，保留原需求身份。':request,
  ...(conversion?{includeChunkIds:migrationSources.prd}:{})};
const prdDiscussion=await roleAnalyze('prd.create',prdIntent,prdParams);
assert.equal(prdDiscussion.evolution.original_request,prdParams.userRequest);
const prdDelta=graph();
let prdDecisions;
if(scenario==='iteration'){
  const inherited=await readGraph(version,'iteration-inherited');
  assertRoleGraph(inherited,version);
  const documents=prdDiscussion.evolution.sources.filter(source=>source.projection==='document'&&source.file===fileOf(rolePrd)&&source.view==='current');
  assert.deepEqual(documents.map(({content})=>content),[prdRootBody+originalRequirement]);
  prdDecisions=[{id:roleRequirement,action:'modify',reason:'在原验收条款中改用 Unicode 姓名',content:nextRequirement}];
}else{
  prdDecisions=roleChunks(prdDelta,rolePrd,'prd',[[rolePrd,prdRootBody,'root'],[roleRequirement,originalRequirement,'responsibility']]);
}
const prdProposal={decisions:prdDecisions,graph:prdDelta};
if(conversion){
  const before=prdDiscussion.evolution.migration.sources.find(source=>source.id===roleRequirement);
  assert.equal(before.content,originalRequirement);
  assert.equal(before.hash,hash(originalRequirement));
  prdProposal.migration=migrationChoices(prdDiscussion,'prd');
}
const written=good(await roleApply('prd.create',prdIntent,prdDiscussion,prdProposal,prdParams));
const applied=written.evolution.decisions;
assert.deepEqual(applied,prdDecisions.map(({id,action})=>({id,action})));
const prdConfirmation=await run('prd.confirm');
assert.equal(prdConfirmation.phase,'prd-confirm');
if(conversion){
  const progress=(await run('version.inspect',{version})).evolution.migration;
  assert.deepEqual([...progress.pending_source_ids].sort(),[...migrationSources.fsd,...migrationSources.tdd].sort());
}
if(scenario==='iteration'){
  const next=await roleAnalyze('fsd.create',fsdIntent);
  const prdDocuments=next.evolution.sources.filter(source=>source.projection==='document'&&source.file===fileOf(rolePrd)&&source.view==='current');
  assert.deepEqual(prdDocuments.map(({content})=>content),[prdRootBody+nextRequirement]);
  assert.deepEqual(next.evolution.upstream_changes.map(({source_id,before,after})=>({source_id,before,after})),
    [{source_id:roleRequirement,before:originalRequirement,after:nextRequirement}]);
  assertRoleGraph(await readGraph(version,'iteration-after-prd'),version);
  console.log(JSON.stringify({ok:true,data:{scenario,version,basedOn:opened.based_on,graphSchema:opened.graph_schema,decisions:applied,bundleDirectories}}));
}else {
  const fsdParams=conversion?{includeChunkIds:migrationSources.fsd}:{};
  const fsdDiscussion=await roleAnalyze('fsd.create',fsdIntent,fsdParams);
  const fsdDelta=graph();
  fsdDelta.add.push(roleEdges[0]);
  if(legacy)fsdDelta.add.push(historicalRelation);
  else{
    fsdDelta.artifacts.set.push(ownedFile(roleModule,roleModuleFile));
    fsdDelta.tests.set.push(moduleBindingForRoles([]));
  }
  const fsdDecisions=roleChunks(fsdDelta,roleFsd,'fsd',[
    [roleFsd,fsdRootBody,'root'],[roleResponsibility,fsdRoleBody,'responsibility'],[roleModule,fsdTestBody,'test'],
  ]);
  const fsdProposal={decisions:fsdDecisions,graph:fsdDelta};
  if(conversion){
    const original=fsdDiscussion.evolution.migration;
    assert.ok(original.edges.some(edge=>canonicalFact(edge)===canonicalFact(historicalTestLink)));
    const oldTestSource=original.artifact_sources?.find(source=>source.path===roleModuleFile);
    if(oldTestSource!==undefined){
      const bytes=Buffer.from(oldTestSource.content,oldTestSource.encoding);
      assert.deepEqual(bytes,sourceSnapshot.module);
      assert.equal(oldTestSource.byte_length,bytes.length);
      assert.equal(oldTestSource.sha256,hash(bytes));
    }
    assert.match(sourceSnapshot.module.toString('utf8'),/greet\("雪"\).*Hello, 雪!/);
    assert.match(sourceSnapshot.module.toString('utf8'),/greet\("Ada"\).*Hello, Ada!/);
    fsdProposal.migration=migrationChoices(fsdDiscussion,'fsd');
  }
  if(scenario==='fresh'){
    const before=projectFiles();
    for(const illegal of [historicalRelation,{src:rolePrd,dst:roleModule,rel:'derives'}]){
      const bad=await roleApply('fsd.create',fsdIntent,fsdDiscussion,{...fsdProposal,graph:{...fsdDelta,add:[...fsdDelta.add,illegal]}});
      rejectZero(bad,'SPEC_INVALID');
      assert.ok(bad.details.issues.some(issue=>issue.chunk_id===illegal.dst),JSON.stringify(bad));
      assert.deepEqual(projectFiles(),before);
    }
  }
  const acceptedFsd=good(await roleApply('fsd.create',fsdIntent,fsdDiscussion,fsdProposal,fsdParams));
  assert.ok(acceptedFsd.edges.some(edge=>canonicalFact(edge)===canonicalFact(roleEdges[0])));
  const review=await run('fsd.confirm',{reviewContext:true});
  assert.equal((await run('fsd.confirm',{review:await host.review(review)})).phase,'fsd-confirm');
  if(conversion){
    const progress=(await run('version.inspect',{version})).evolution.migration;
    assert.deepEqual([...progress.pending_source_ids].sort(),[...migrationSources.tdd].sort());
  }
  if(legacy){
    const intent={id:oldTest,parent:roleModule};
    const discussion=await roleAnalyze('tdd.create',intent);
    const delta=graph();
    delta.add.push(historicalTestLink);
    delta.artifacts.set.push(ownedFile(oldTest,roleModuleFile));
    delta.tests.set.push(roleBinding(oldTest+':TEST','unit',oldTest,[],['role_quality']),moduleBindingForRoles([]));
    const decisions=roleChunks(delta,oldTest,'tdd',[[oldTest,legacyTddBody,'root'],[oldTest+':TEST',legacyTestBody,'test']]);
    good(await roleApply('tdd.create',intent,discussion,{decisions,graph:delta}));
  }
  const tddParams=conversion?{includeChunkIds:migrationSources.tdd}:{};
  const tddDiscussion=await roleAnalyze('tdd.create',tddIntent,tddParams);
  const tddDelta=graph();
  tddDelta.add.push(roleEdges[1]);
  tddDelta.artifacts.set.push(ownedFile(roleTdd,roleImplementation));
  if(!legacy)tddDelta.artifacts.set.push(ownedFile(roleUnit,roleUnitFile));
  tddDelta.tests.set.push(roleBinding(roleUnit,'unit',roleTdd,[],['role_unit']),moduleBindingForRoles([roleUnit]));
  const tddDecisions=roleChunks(tddDelta,roleTdd,'tdd',[[roleTdd,tddRootBody,'root'],[roleUnit,tddTestBody,'test']]);
  const tddProposal={decisions:tddDecisions,graph:tddDelta};
  if(conversion){
    tddProposal.migration=migrationChoices(tddDiscussion,'tdd',[
      oldArtifactDisposition(tddDiscussion,roleImplementation,roleTdd,sourceSnapshot.implementation),
      oldArtifactDisposition(tddDiscussion,roleModuleFile,roleModule,sourceSnapshot.module),
    ]);
  }
  if(scenario==='fresh'){
    const before=projectFiles();
    for(const [delta,code,owner] of [
      [{...tddDelta,add:[...tddDelta.add,{src:roleModule,dst:roleTdd,rel:'details'}]},'SPEC_INVALID',roleTdd],
      [{...tddDelta,add:[...tddDelta.add,{src:roleResponsibility,dst:roleUnit,rel:'details'}]},'SPEC_INVALID',roleUnit],
      [{...tddDelta,artifacts:{set:[ownedFile(roleTdd,roleImplementation),ownedFile(roleUnit,roleImplementation)],remove:[]}},'TARGET_NOT_UNIQUE',roleUnit],
    ]){
      const bad=await roleApply('tdd.create',tddIntent,tddDiscussion,{...tddProposal,graph:delta},tddParams);
      rejectZero(bad,code);
      assert.ok(bad.details.issues.some(issue=>issue.chunk_id===owner),JSON.stringify(bad));
      assert.deepEqual(projectFiles(),before);
    }
  }
  const acceptedTdd=good(await roleApply('tdd.create',tddIntent,tddDiscussion,tddProposal,tddParams));
  assert.ok(acceptedTdd.edges.some(edge=>canonicalFact(edge)===canonicalFact(roleEdges[1])));
  if(legacy||conversion){
    // Coverage born during TDD is now part of the established module design.
    assert.equal((await run('fsd.revert')).phase,'fsd-creating');
    const module=await roleAnalyze('fsd.create',fsdIntent);
    if(conversion){
      assert.ok(module.background.includes(sourceSnapshot.module.toString('utf8')),
        'The installed discussion carries the complete original test while the target still has its original bytes');
    }
    good(await roleApply('fsd.create',fsdIntent,module,{decisions:[],graph:graph()}));
    const reviewed=await run('fsd.confirm',{reviewContext:true});
    assert.equal((await run('fsd.confirm',{review:await host.review(reviewed)})).phase,'fsd-confirm');
    const designs=legacy?[{intent:{id:oldTest,parent:roleModule},params:{includeChunkIds:[roleTdd,roleUnit]}},{intent:tddIntent,params:{}}]
      :[{intent:tddIntent,params:{}}];
    for(const {intent,params} of designs){
      const discussion=await roleAnalyze('tdd.create',intent,params);
      good(await roleApply('tdd.create',intent,discussion,{decisions:[],graph:graph()},params));
    }
  }
  const afterDesign=await run('version.inspect',{version});
  if(conversion)assert.deepEqual(afterDesign.evolution.migration.pending_source_ids,[]);
  // Creating unit coverage can leave the TEST chunk itself awaiting a fresh discussion.
  for(const {root_id,file} of new Map(afterDesign.evolution.pending.filter(row=>row.layer==='tdd').map(row=>[row.file,row])).values()){
    const intent={id:root_id,file};
    const context=await roleAnalyze('tdd.create',intent);
    good(await roleApply('tdd.create',intent,context,{decisions:[],graph:graph()}));
  }
  assert.equal((await run('tdd.confirm')).phase,'tdd-confirm');
  assertRoleGraph(await readGraph(version,'design-confirmed'),version);
  const generated=[];
  const originalFiles=conversion?new Map([[roleImplementation,sourceSnapshot.implementation],[roleModuleFile,sourceSnapshot.module]]):new Map();
  for(const owner of roleOwners)generated.push(await generateRole(owner,originalFiles.get(owner.target)));
  const verification=await run('generation.verifyReceipts',{version});
  assert.deepEqual([verification.passed,verification.findings],[true,[]]);
  if(mode==='node'&&!legacy){
    const status=await run('generation.status',{version});
    assert.deepEqual(status.items.map(item=>item.owner_chunk_id).sort(),roleOwners.map(({id})=>id).sort());
    for(const item of status.items){
      const receipt=generated.find(({id})=>id===item.owner_chunk_id);
      assert.deepEqual([item.owner_file,item.owner_kind,item.target_file],[receipt.file,receipt.kind,receipt.target]);
      assert.deepEqual([item.artifact_state,item.delivery_present,item.receipt_present,item.artifact_sha256,item.receipt_artifact_sha256,item.findings],
        ['loaded',true,true,receipt.artifactSha256,receipt.artifactSha256,[]]);
    }
  }
  if(conversion){
    const progress=(await run('version.inspect',{version})).evolution.migration;
    assert.deepEqual([progress.pending_source_ids,progress.pending_artifacts,progress.pending_auxiliary_files],[[],[],[]]);
    for(const [target,owner] of [[roleImplementation,roleTdd],[roleModuleFile,roleModule]]){
      const state=progress.artifact_states.find(row=>row.source_path===target);
      assert.deepEqual([state.target_owner_chunk,state.status,state.current_sha256],[owner,'verified',hash(fs.readFileSync(target))]);
    }
  }
  const outcome=await confirmRoleRuns();
  assertRoleGraph(await readGraph(version,'merged'),version);
  if(conversion){
    assert.equal((await run('version.status',{version:configuration.basedOn})).graph_schema,legacySchema);
    const historical=await readGraph(configuration.basedOn,'historical-after-conversion');
    assert.deepEqual(graphIdentity(historical),graphIdentity(sourceSnapshot.graph));
    assert.deepEqual(graphMeaning(historical),graphMeaning(sourceSnapshot.graph));
    assert.deepEqual((await run('version.inspect',{version:configuration.basedOn})).acceptance,sourceSnapshot.acceptance);
  }
  assert.equal((await run('version.status',{version})).graph_schema,legacy?legacySchema:directSchema);
  console.log(JSON.stringify({ok:true,data:{scenario,version,basedOn:opened.based_on,graphSchema:opened.graph_schema,generated,outcome,bundleDirectories}}));
}
`;

type FixtureHeads = { host: string; docs: string };
interface CycleOptions {
	repositories?: { hostUrl: string; docsUrl: string; hostBranch: "main"; docsBranch: "main" };
	clone?: { docsUrl: string };
	expectedHeads?: FixtureHeads;
	revert?: boolean;
	roleScenario?: "fresh" | "historical" | "conversion" | "iteration";
}

async function installedCycle(installation: Installation, project: string, mode: "node" | "cli", version: string,
	round: number, control: string, basedOn: string | null, options: CycleOptions = {}): Promise<Record<string, unknown>> {
	const script = path.join(installation.consumer, "installed-current-flow.mjs");
	const controller = options.roleScenario === undefined ? INSTALLED_FLOW_CONTROLLER : INSTALLED_ROLE_FLOW;
	fs.writeFileSync(script, [INSTALLED_FLOW_PLANNER, INSTALLED_FLOW_RUNTIME, controller].join("\n"));
	const historical = encodeIndexedGraph({ nodes: [], edges: [], artifacts: [], testCoverage: [], interfaceExports: [], dependencyUses: [] });
	if (!historical.ok) throw new Error(historical.code + ": " + historical.error);
	const historicalGraph = Buffer.from(historical.data).toString("base64");
	const configuration = { mode, version, round, control, basedOn, bin: installation.bin, historicalGraph,
		packageVersion: installation.manifest.version, ...options,
		userRequest: round === 1 ? "建立完整可测试问候与旧能力" : round === 2 ? "修改原问候并新增共享模块需求，保留无关旧能力" : "继续复核既有需求、模块与测试并保持原稳定身份" };
	const result = await runNode(process.execPath, [script, JSON.stringify(configuration)], project, 600_000, { env: installation.env });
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
	const staging = makeFixtureDirectory(), destination = makeFixtureDirectory();
	for (const file of installation.pack.files) {
		const target = path.join(staging, file.path); fs.mkdirSync(path.dirname(target), { recursive: true });
		fs.copyFileSync(path.join(installation.packageRoot, file.path), target);
	}
	const manifestPath = path.join(staging, "package.json"), manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as PackageManifest;
	manifest.version = manifest.version.replace(/-(?:.+)$/, "") + "-current-flow-upgrade";
	fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
	const pack = await packPackage(staging, destination, true, installation.env);
	const consumer = makeFixtureDirectory();
	fs.writeFileSync(path.join(consumer, "package.json"), JSON.stringify({ private: true, type: "module" }));
	const upgraded = await installTarball(consumer, path.join(destination, pack.filename), pack, installation.env);
	expect(upgraded.manifest.version).not.toBe(installation.manifest.version);
	return upgraded;
}

async function originalGitFacts(env: NodeJS.ProcessEnv): Promise<unknown> {
	const head = await runNode("git", ["--no-optional-locks", "rev-parse", "HEAD"], PROJECT_ROOT, 60_000, { env });
	const status = await runNode("git", ["--no-optional-locks", "status", "--porcelain=v1", "-z", "--untracked-files=all"], PROJECT_ROOT, 60_000, { env });
	const index = await runNode("git", ["--no-optional-locks", "rev-parse", "--git-path", "index"], PROJECT_ROOT, 60_000, { env });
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
	async function runInstalledChannel(mode: "node" | "cli"): Promise<void> {
		const env = { ...process.env };
		configureFixtureEnvironment(env);
		const installation = await makeInstallation(env);
		const bootstrap = makeFixtureDirectory(), project = makeFixtureDirectory(), control = makeFixtureDirectory();
		const hostRemote = makeFixtureDirectory(), docsRemote = makeFixtureDirectory();
		const git = async (cwd: string, args: string[]): Promise<string> => {
			const result = await runNode("git", ["--no-optional-locks", ...args], cwd, 60_000, { env });
			expect(result.status, result.stderr).toBe(0);
			return result.stdout.trim();
		};
		const docs = (directory: string) => path.join(directory, "project-docs");
		const heads = async (directory: string): Promise<FixtureHeads> => {
			const host = await git(directory, ["rev-parse", "HEAD"]);
			const document = await git(docs(directory), ["rev-parse", "HEAD"]);
			return { host, docs: document };
		};
		for (const directory of [hostRemote, docsRemote]) await git(directory, ["init", "--bare", "--initial-branch=main", "--template="]);
		fs.writeFileSync(path.join(bootstrap, ".gitignore"), "project-docs/\n");
		for (const args of [["init", "--initial-branch=main", "--template="], ["add", "--", ".gitignore"], ["-c", "commit.gpgSign=false", "commit", "-m", "root fixture infrastructure"]]) {
			await git(bootstrap, args);
		}
		const beforeSource = [fs.readFileSync(path.join(PROJECT_ROOT, "package.json")), fs.readFileSync(path.join(PROJECT_ROOT, "package-lock.json"))];
		const beforeOriginalGit = await originalGitFacts(env);
		const repositories = { hostUrl: pathToFileURL(hostRemote).href, docsUrl: pathToFileURL(docsRemote).href,
			hostBranch: "main", docsBranch: "main" } as const;
		const first = await installedCycle(installation, bootstrap, mode, "v0.1", 1, control, null, { repositories });
		expect(first).toMatchObject({ merged: true, mode, profile: 1, cloned: false });
		const headsA = await heads(bootstrap);
		const docsA = treeSnapshot(path.join(docs(bootstrap), "docs"));
		const sourceA = fs.readFileSync(path.join(bootstrap, "src/greeting.mjs"));
		const compatibleArtifact = fs.readFileSync(path.join(bootstrap, "src/obsolete.mjs"));
		await git(bootstrap, ["push", "--", repositories.hostUrl, "refs/heads/main"]);
		await git(docs(bootstrap), ["push", "--", repositories.docsUrl, "refs/heads/main", "refs/tags/v0.1"]);
		const second = await installedCycle(installation, project, mode, "v0.2", 2, control, "v0.1", { clone: { docsUrl: repositories.docsUrl }, expectedHeads: headsA });
		expect(second).toMatchObject({ cloned: true, merged: true, basedOn: "v0.1" });
		expect(new Set(second.decisions as string[])).toEqual(new Set(["modify", "add"]));
		expect(second.reused).toEqual(["[TDD]-product_obsolete"]);
		expect(fs.readFileSync(path.join(project, "src/obsolete.mjs"))).toEqual(compatibleArtifact);
		const unchanged = await installedCycle(installation, project, mode, "v0.3", 3, control, "v0.2");
		expect(unchanged).toMatchObject({ decisions: [], generated: [], requiredRuns: 7 });
		expect(unchanged.reused).toEqual(["[TDD]-product_root_tests", "[TDD]-product_leaf_tests", "[TDD]-product_greeting", "[TDD]-product_obsolete"]);
		const upgraded = await upgradeForCurrentFlow(installation);
		await runOk(upgraded, project, ["init", "--refresh-wrapper"], "bin");
		expect(await runOk(upgraded, project, ["version", "status", "--capabilities"]))
			.toMatchObject({ capabilities: { package_version: upgraded.manifest.version } });
		expect((await runOk(upgraded, project, ["--version"])).version).toBe("v0.3");
		await runOk(installation, project, ["init", "--refresh-wrapper"], "bin");
		const reverted = await installedCycle(installation, project, mode, "v0.1", 1, control, null, { revert: true, expectedHeads: headsA });
		expect(reverted).toMatchObject({ reverted: true, version: "v0.1", mode });
		expect(fs.readFileSync(path.join(project, "src/greeting.mjs"))).toEqual(sourceA);
		expect(fs.readFileSync(path.join(project, "src/obsolete.mjs"))).toEqual(compatibleArtifact);
		expect(await heads(project)).toEqual(headsA);
		expect(treeSnapshot(path.join(docs(project), "docs"))).toEqual(docsA);
		expect(await git(hostRemote, ["rev-parse", "refs/heads/main"])).toBe(headsA.host);
		expect(await git(docsRemote, ["rev-parse", "refs/heads/main"])).toBe(headsA.docs);
		const resumed = await installedCycle(installation, project, mode, "v0.4", 2, control, "v0.1");
		expect(resumed).toMatchObject({ merged: true, basedOn: "v0.1", requiredRuns: 7 });
		expect(new Set(resumed.decisions as string[])).toEqual(new Set(["modify", "add"]));
		const runIds = ["module_leaf","module_root","module_root_independent","quality_leaf","quality_root","unit_greeting","unit_obsolete"];
		for (const [report, operations] of [
			[first, ["acceptance.run", "version.confirm", "version.confirm"]], [second, ["version.confirm"]],
			[unchanged, ["version.confirm"]], [resumed, ["version.confirm"]],
		] as const) {
			expect(report).toMatchObject({ packageVersion: installation.manifest.version, internalReadBytes: null, peakTestProcessRssBytes: null });
			const observations = report.observations as { attempts: { operation: string }[]; graphs: unknown[]; storage: unknown[] };
			expect(observations.attempts.map(({ operation }) => operation)).toEqual(operations);
			for (const attempt of observations.attempts) expect(attempt).toMatchObject({ ran: true, passed: true, exitCode: 0, runIds,
				callWallMs: expect.any(Number), firstStartToLastFinishMs: expect.any(Number), maxSampledTestRssBytes: expect.any(Number) });
			expect(observations.graphs).toContainEqual(expect.objectContaining({ stage: "merged", jsonBytes: expect.any(Number) }));
			expect(observations.storage).toContainEqual(expect.objectContaining({ stage: "merged", files: expect.any(Array) }));
		}
		for (const report of [second, resumed]) {
			const observations = report.observations as { graphs: unknown[]; discussions: { contentMode: string }[]; deliveries: { tddRoot: string; contentMode: string }[] };
			expect(observations.graphs).toEqual(expect.arrayContaining(["empty-delta", "before-replacement", "after-replacement", "parent-during-child", "parent-after-merge"]
				.map(stage => expect.objectContaining({ stage }))));
			expect(observations.discussions.map(({ contentMode }) => contentMode)).toEqual(["default", "inline", "references", "default"]);
			expect(observations.deliveries.filter(({ tddRoot }) => tddRoot === "[TDD]-product_root_tests").map(({ contentMode }) => contentMode))
				.toEqual(["default", "inline", "references"]);
		}
		console.info("Installed dogfood measurements", JSON.stringify({ mode, packageVersion: installation.manifest.version,
			tarballBytes: fs.statSync(installation.tarball).size, tarballSha256: createHash("sha256").update(fs.readFileSync(installation.tarball)).digest("hex"),
			node: process.version, internalReadBytes: null, peakTestProcessRssBytes: null,
			versions: [first, second, unchanged, reverted, resumed].map(({ version, observations }) => ({ version, observations })) }));

		const roleControl = makeFixtureDirectory(), fresh = makeFixtureDirectory();
		const oldProject = makeFixtureDirectory(), convertedProject = makeFixtureDirectory();
		const oldHostRemote = makeFixtureDirectory(), oldDocsRemote = makeFixtureDirectory();
		for (const directory of [oldHostRemote, oldDocsRemote]) await git(directory, ["init", "--bare", "--initial-branch=main", "--template="]);
		const oldRepositories = { hostUrl: pathToFileURL(oldHostRemote).href, docsUrl: pathToFileURL(oldDocsRemote).href,
			hostBranch: "main", docsBranch: "main" } as const;
		const freshResult = await installedCycle(installation, fresh, mode, "v1.0", 1, roleControl, null, { roleScenario: "fresh" });
		const oldResult = await installedCycle(installation, oldProject, mode, "v1.0", 1, roleControl, null, { roleScenario: "historical", repositories: oldRepositories });
		expect(oldResult).toMatchObject({ graphSchema: "ait-specgraph/1", outcome: { ran: true, passed: true, exitCode: 0 } });
		const oldHeads = await heads(oldProject);
		await git(oldProject, ["push", "--", oldRepositories.hostUrl, "refs/heads/main"]);
		await git(docs(oldProject), ["push", "--", oldRepositories.docsUrl, "refs/heads/main", "refs/tags/v1.0"]);
		const oldOriginal = treeSnapshot(path.join(docs(oldProject), "docs"));
		const converted = await installedCycle(installation, convertedProject, mode, "v1.1", 1, roleControl, "v1.0", {
			roleScenario: "conversion", clone: { docsUrl: oldRepositories.docsUrl }, expectedHeads: oldHeads,
		});
		const iteration = await installedCycle(installation, convertedProject, mode, "v1.2", 1, roleControl, "v1.1", { roleScenario: "iteration" });
		expect(iteration).toMatchObject({ graphSchema: "ait-specgraph/2", basedOn: "v1.1", decisions: [{ id: "[PRD]-roles:greet", action: "modify" }] });
		for (const result of [freshResult, converted]) {
			expect(result).toMatchObject({ graphSchema: "ait-specgraph/2", outcome: { ran: true, passed: true, exitCode: 0,
				runIds: ["role_module", "role_quality", "role_unit"] } });
			expect((result.generated as { kind: string }[]).map(({ kind }) => kind)).toEqual(["tdd-root", "fsd-test", "tdd-test"]);
		}
		expect([freshResult.basedOn, converted.basedOn]).toEqual([null, "v1.0"]);
		expect(await heads(oldProject)).toEqual(oldHeads);
		expect(treeSnapshot(path.join(docs(oldProject), "docs"))).toEqual(oldOriginal);
		console.info("Installed direct TEST graph results", JSON.stringify({ mode, freshResult, oldResult, converted, iteration }));
		expect(fs.readFileSync(path.join(PROJECT_ROOT, "package.json"))).toEqual(beforeSource[0]);
		expect(fs.readFileSync(path.join(PROJECT_ROOT, "package-lock.json"))).toEqual(beforeSource[1]);
		expect(await originalGitFacts(env)).toEqual(beforeOriginalGit);
	}

	it("installed Node and CLI channels independently complete a/b/c, wrapper refresh, all root runs and true dual-repository return to a", async () => {
		const channels = ["node", "cli"] as const;
		// Keep the fixture lifecycle open until both channels have finished.
		const results = await Promise.allSettled(channels.map(mode => runInstalledChannel(mode)));
		const failures = results.flatMap((result, index) => {
			if (result.status === "fulfilled") return [];
			const cause: unknown = result.reason;
			const diagnostic = cause instanceof Error ? cause.stack ?? cause.message : String(cause);
			return [new Error(`${channels[index]} channel failed:\n${diagnostic}`, { cause })];
		});
		if (failures.length > 0) throw new AggregateError(failures, failures.map(failure => failure.message).join("\n\n"));
	}, 2_700_000);
});
