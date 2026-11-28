// [TDD]-cli_bin:TEST
import { afterEach, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { CoreResult } from "../src/index.js";
import { CoreResultSchema } from "../src/doc-model/schemas.js";

const NODE_EXE = process.execPath;

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BIN_PATH = path.resolve(HERE, "../dist/src/bin.js");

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

interface BinRun {
	status: number;
	stdout: string;
	stderr: string;
}

/** close 发生在 stdout/stderr 排空后，避免截断最后一段 JSON。 */
function runNode(cwd: string, argv: string[]): Promise<BinRun> {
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

/** stdout 必须恰为单行 JSON（“成功输出信封后无第二段输出”由单段性覆盖）。 */
function parseSingleJson(stdout: string): CoreResult {
	const lines = stdout.split(/\r?\n/).filter((l) => l.trim().length > 0);
	expect(lines.length).toBe(1);
	const result: unknown = JSON.parse(lines[0] as string);
	expectEnvelope(result);
	return result;
}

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

describe("unit_cli_bin", () => {
	it("returns exactly one error JSON and exit1 for missing or unsupported commands", async () => {
		const root = mkTmp();
		for (const argv of [[], ["unsupported-command"], ["version", "status", "--capabilities", "--capabilities"]]) {
			const actual = await runBin(root, argv);
			expect(actual.status).toBe(1); expect(parseSingleJson(actual.stdout)).toMatchObject({ ok: false, code: "USAGE_ERROR" });
		}
	});
	it("returns exit0 and one JSON result when the dispatched command succeeds", async () => {
		const root = mkTmp();
		const result = await runBin(root, ["--version"]);
		expect(result.status).toBe(0);
		expect(parseSingleJson(result.stdout)).toEqual({ ok: true, data: { version: "unversioned" } });
		expect(fs.readdirSync(root)).toEqual([]);
	});

	it("passes a Unicode search argument containing spaces through the compiled process", async () => {
		const root = makeSkeleton();
		const query = "原文 空格 Ω 🧪";
		const text = "在这里保留 " + query + "。";
		fs.writeFileSync(path.join(root, "project-docs", "docs", "prd", "[PRD]-argv.md"),
			["<!-- @id:[PRD]-argv -->", "## 命令参数", text, ""].join("\n"), "utf8");
		const result = await runBin(root, ["search", query]);
		expect(result.status).toBe(0);
		expect(parseSingleJson(result.stdout)).toMatchObject({ ok: true, data: {
			query, count: 1, hits: [{ chunkId: "[PRD]-argv", matches: [{ line: 3, text }] }],
		} });
	});

	it("returns exit1 when the version domain rejects a valid command", async () => {
		const root = makeSkeleton();
		const result = await runBin(root, ["version", "status", "v9.9"]);
		expect(result.status).toBe(1);
		expect(parseSingleJson(result.stdout)).toMatchObject({ ok: false, code: "VERSION_NOT_FOUND",
			error: expect.stringContaining("v9.9") });
	});
});
