// [TDD]-baseline_summary:TEST

import { afterEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { parseSpecDocument } from "../src/doc-model/chunk-parser.js";
import {
	hashSnapshot,
	materializeSpecStorage,
	SpecsSnapshotSchema,
	type Specs,
} from "../src/doc-model/schemas.js";
import type * as Foundation from "../src/foundation/types.js";
import type { ProjectRoot } from "../src/foundation/root.js";
import type * as Protocol from "../src/protocol/types.js";

import { IndexError } from "../src/indexing/index-manager.js";
import {
	baselineStats,
	baselineSummary,
	summarizeSpecs,
} from "../src/search/baseline-summary.js";
import { emptySpecState } from "../src/specgraph/graph-model.js";
import {
	readMutationSnapshot,
	readSpecSnapshot,
} from "../src/specgraph/snapshot.js";

let tmpDirs: string[] = [];

function mkTmp(): string {
	// 临时目录创建失败时用例自然 fail 并带 OS 错误（不重试）。
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ait-search-"));
	tmpDirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of tmpDirs) {
		try {
			fs.rmSync(dir, { recursive: true, force: true });
		} catch (err) {
			// 清理失败仅告警不 fail（Windows 文件锁容忍）。
			console.warn(`afterEach 清理失败（忽略）: ${dir}`, err);
		}
	}
	tmpDirs = [];
});

/** 写文件（自动建父目录）。 */
function writeFile(abs: string, content: string): void {
	fs.mkdirSync(path.dirname(abs), { recursive: true });
	fs.writeFileSync(abs, content, "utf-8");
}

/**
 * 在临时目录搭建 project-docs 骨架（docs/ 与 .meta/），setup 回调填充具体内容，
 * 返回手工构造的 ProjectRoot（不经过 resolveProjectRoot 的骨架校验）。
 */
function makeProject(setup: (projDocs: string) => void): ProjectRoot {
	const cwd = mkTmp();
	const projDocs = path.join(cwd, "project-docs");
	fs.mkdirSync(path.join(projDocs, "docs"), { recursive: true });
	fs.mkdirSync(path.join(projDocs, ".meta"), { recursive: true });
	setup(projDocs);
	return {
		cwd,
		root: projDocs,
		docs: path.join(projDocs, "docs"),
		meta: path.join(projDocs, ".meta"),
	};
}

/** 按给定顺序写入真实索引；省略 summary 用于覆盖历史索引的缺省值。 */
function writeBaselineIndex(
	projDocs: string,
	chunks: Array<{ id: string; file: string; heading: string; summary?: string | null }>,
): void {
	writeFile(
		path.join(projDocs, ".meta", "chunks-index.yaml"),
		JSON.stringify({
			version: 1,
			scope: "global",
			updated: "2026-10-24T00:00:00Z",
			chunks: chunks.map((entry) => ({ level: 2, metadata: {}, ...entry })),
		}),
	);
}

/** 同时记录目录、文件字节与修改时间，防止摘要读取隐式重建或改写。 */
function snapshotTree(root: string): Record<string, { content: string | null; mtimeMs: number }> {
	const entries: Record<string, { content: string | null; mtimeMs: number }> = {};
	function visit(dir: string): void {
		for (const name of fs.readdirSync(dir).sort()) {
			const abs = path.join(dir, name);
			const stat = fs.statSync(abs);
			entries[path.relative(root, abs).replace(/\\/g, "/")] = {
				content: stat.isDirectory() ? null : fs.readFileSync(abs).toString("base64"),
				mtimeMs: stat.mtimeMs,
			};
			if (stat.isDirectory()) visit(abs);
		}
	}
	visit(root);
	return entries;
}

function resultData<T>(result: Protocol.Result<T>, label: string): T {
	if (!result.ok) {
		const issues = result.details?.issues.map((issue) => issue.message).join(" | ") ?? "";
		throw new Error(
			`${label}: ${result.code}: ${result.error}${issues.length === 0 ? "" : ` | ${issues}`}`,
		);
	}
	return result.data;
}

function sha256(value: string | Uint8Array): Protocol.Sha256 {
	return createHash("sha256")
		.update(typeof value === "string" ? Buffer.from(value, "utf8") : Buffer.from(value))
		.digest("hex");
}

function makeProtocolProject(): Protocol.ProjectContext {
	const cwd = mkTmp();
	const docsRoot = path.join(cwd, "project-docs", "docs");
	const metaRoot = path.join(cwd, "project-docs", ".meta");
	fs.mkdirSync(docsRoot, { recursive: true });
	fs.mkdirSync(metaRoot, { recursive: true });
	return { cwd, docsRoot, metaRoot };
}

/** Apply only a production-generated finite write set inside its verified temporary scope. */
function applyGeneratedWriteSet(writeSet: Foundation.WriteSet): void {
	const scopeRoot = path.resolve(writeSet.scope.root);
	for (const change of writeSet.changes) {
		const absolute = path.resolve(scopeRoot, ...change.path.split("/"));
		const relative = path.relative(scopeRoot, absolute);
		if (relative === "" || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
			throw new Error(`generated fixture write escaped its temporary scope: ${change.path}`);
		}
		const exists = fs.existsSync(absolute);
		if (change.before.state === "absent") {
			if (exists) throw new Error(`expected generated fixture path to be absent: ${change.path}`);
		} else {
			if (!exists || !fs.statSync(absolute).isFile()) {
				throw new Error(`expected generated fixture file to exist: ${change.path}`);
			}
			const actual = sha256(fs.readFileSync(absolute));
			if (actual !== change.before.sha256) {
				throw new Error(`generated fixture before-hash changed: ${change.path}`);
			}
		}
		if (change.action === "delete") {
			if (exists) fs.rmSync(absolute);
			continue;
		}
		fs.mkdirSync(path.dirname(absolute), { recursive: true });
		fs.writeFileSync(absolute, Buffer.from(change.bytes));
	}
}

interface ModelChunkFact {
	id: Protocol.ChunkId;
	layer: Protocol.Layer;
	containingChunk: Protocol.ChunkId | null;
	role: Specs.Chunk["role"];
	summary?: string | null;
}

function modelDocument(
	file: Protocol.SpecFile,
	version: Protocol.VersionRef,
	content: string,
	facts: readonly ModelChunkFact[],
): { document: Specs.DocumentSnapshot; chunks: Specs.Chunk[] } {
	const parsed = resultData(parseSpecDocument({ file, version, content }), `parse ${file}`);
	if (
		parsed.chunks.length !== facts.length ||
		parsed.chunks.some((chunk, index) => chunk.id !== facts[index]?.id)
	) {
		throw new Error(`parsed chunk identities do not match graph facts for ${file}`);
	}
	return {
		document: parsed.document,
		chunks: parsed.chunks.map((chunk, index) => {
			const fact = facts[index];
			if (fact === undefined) throw new Error(`missing graph fact for ${chunk.id}`);
			return {
				...chunk,
				file,
				layer: fact.layer,
				containingChunk: fact.containingChunk,
				role: fact.role,
				summary: Object.hasOwn(fact, "summary") ? (fact.summary ?? null) : chunk.summary,
			};
		}),
	};
}

function rehashSnapshot(
	snapshot: Omit<Specs.Snapshot, "revision">,
): Specs.Snapshot {
	const revision = resultData(hashSnapshot(snapshot), "hash strict search snapshot");
	return SpecsSnapshotSchema.parse({ ...snapshot, revision });
}

const BASELINE_VERSION: Protocol.VersionRef = { kind: "baseline" };
const STRICT_PRD_HEADER = "# PRD file header\r\n保留 UTF-8 与 CRLF 原字节。\r\n\r\n";
const STRICT_PRD_CHUNK = [
	"<!-- @id:[PRD]-search -->",
	"<!-- @summary: 完整门户摘要 -->",
	"## 门户需求",
	"Unicode 门户 PORTAL 已启用。",
	"版本 v12.34 已发布。",
	"",
].join("\r\n");
const STRICT_FSD_CHUNK = [
	"<!-- @id:[FSD]-search -->",
	"## 检索功能设计",
	"portal engine 使用真实行号。",
	"",
].join("\n");
const STRICT_TDD_CHUNK = [
	"<!-- @id:[TDD]-search -->\r",
	"## 检索实现",
	"portal implementation 保留混合换行。\r",
	"Release V9.8 is current.",
	"",
].join("\n");

function makeStrictSemanticSnapshot(
	project: Protocol.ProjectContext,
	graphSchema: Specs.Snapshot["graphSchema"],
): Specs.Snapshot {
	const tdd = modelDocument(
		"tdd/mixed.md",
		BASELINE_VERSION,
		STRICT_TDD_CHUNK,
		[{
			id: "[TDD]-search",
			layer: "tdd",
			containingChunk: null,
			role: "root",
		}],
	);
	const prd = modelDocument(
		"prd/alpha.md",
		BASELINE_VERSION,
		STRICT_PRD_HEADER + STRICT_PRD_CHUNK,
		[{
			id: "[PRD]-search",
			layer: "prd",
			containingChunk: null,
			role: "root",
		}],
	);
	const fsd = modelDocument(
		"fsd/zeta.md",
		BASELINE_VERSION,
		STRICT_FSD_CHUNK,
		[{
			id: "[FSD]-search",
			layer: "fsd",
			containingChunk: null,
			role: "root",
		}],
	);
	return rehashSnapshot({
		...(graphSchema === undefined ? {} : { graphSchema }),
		profile: "spec-evolution/1",
		project,
		version: BASELINE_VERSION,
		// Deliberately non-sorted input proves query ordering is a result contract.
		chunks: [...tdd.chunks, ...prd.chunks, ...fsd.chunks],
		edges: [],
		documents: [tdd.document, prd.document, fsd.document],
		artifacts: [],
		testCoverage: [],
		interfaceExports: [],
		dependencyUses: [],
		retiring: [],
	});
}

function withExplicitEmptyTddSummary(snapshot: Specs.Snapshot): Specs.Snapshot {
	const { revision: _revision, ...current } = snapshot;
	return rehashSnapshot({
		...current,
		chunks: current.chunks.map((chunk) =>
			chunk.id === "[TDD]-search" ? { ...chunk, summary: "" } : chunk),
	});
}

interface StrictSearchFixture {
	project: Protocol.ProjectContext;
	snapshot: Specs.Snapshot;
}

async function makeStrictSearchFixture(): Promise<StrictSearchFixture> {
	const requestedProject = makeProtocolProject();
	const empty = resultData(
		emptySpecState({ project: requestedProject }),
		"generate empty strict search state",
	);
	applyGeneratedWriteSet(empty.writes);
	const before = resultData(
		await readMutationSnapshot({ project: requestedProject, version: BASELINE_VERSION }),
		"read empty strict search state",
	);
	const desired = makeStrictSemanticSnapshot(before.semantic.project, before.semantic.graphSchema);
	const materialized = resultData(
		materializeSpecStorage({
			before,
			after: desired,
			history: null,
			profileState: before.profileState,
		}),
		"encode strict search state",
	);
	applyGeneratedWriteSet(materialized.writes);
	const snapshot = resultData(
		await readSpecSnapshot({
			project: requestedProject,
			version: BASELINE_VERSION,
			expectedSemanticRevision: desired.revision,
		}),
		"read strict search state",
	);
	return { project: requestedProject, snapshot };
}

function withHistoricalSearchSlices(snapshot: Specs.Snapshot): Specs.Snapshot {
	const migration = modelDocument(
		"prd/migration-history.md",
		BASELINE_VERSION,
		"<!-- @id:[PRD]-migration_history -->\n## Migration history\nmigration-only-secret\n",
		[{
			id: "[PRD]-migration_history",
			layer: "prd",
			containingChunk: null,
			role: "root",
		}],
	);
	const retiring = modelDocument(
		"tdd/retiring-history.md",
		BASELINE_VERSION,
		"<!-- @id:[TDD]-retiring_history -->\n## Retiring history\nretiring-only-secret\n",
		[{
			id: "[TDD]-retiring_history",
			layer: "tdd",
			containingChunk: null,
			role: "root",
		}],
	);
	const migrationChunk = migration.chunks[0];
	const retiringChunk = retiring.chunks[0];
	if (migrationChunk === undefined || retiringChunk === undefined) {
		throw new Error("historical search fixture did not parse its chunks");
	}
	const { revision: _revision, ...current } = snapshot;
	return rehashSnapshot({
		...current,
		migration: {
			protocol: "spec-migration/1",
			baselineFingerprint: sha256("legacy baseline corpus"),
			sourceChunks: migration.chunks,
			sourceEdges: [],
			sourceDocuments: [migration.document],
			sourceTestCoverage: [],
			sourceInterfaceExports: [],
			sourceDependencyUses: [],
			artifacts: [],
			auxiliaryFiles: [],
			dispositions: {
				protocol: "spec-migration/1",
				chunks: [{
					source_id: migrationChunk.id,
					before_hash: migrationChunk.source.sha256,
					action: "retire",
					target_ids: [],
					reason: "historical-only search fixture",
				}],
				artifacts: [],
				auxiliary_files: [],
			},
			observation: {
				revision: sha256("migration observation"),
				hostCommit: "host-commit",
				docsCommit: "docs-commit",
				specRevision: sha256("migration specification"),
				configRevision: sha256("migration configuration"),
			},
			expectedArtifacts: [],
			authorizedEffects: [],
			artifactStates: [],
		},
		retiring: [{
			id: "retiring-search-history",
			sourceRevision: snapshot.revision,
			roots: [retiringChunk.id],
			chunks: retiring.chunks,
			documents: [retiring.document],
			edges: [],
			artifacts: [],
			testCoverage: [],
			interfaceExports: [],
			dependencyUses: [],
			reason: "retiring-only search fixture",
			obligations: [],
		}],
	});
}

describe("baseline_summary", () => {
	const withSummaryIndex = (projDocs: string): void => {
		writeBaselineIndex(projDocs, [
			{
				id: "[FSD]-zeta",
				file: ".\\PRD\\nested\\..\\overview",
				heading: "以文件层级归入 PRD",
				summary: "  索引中的摘要\n保留换行与空格  ",
			},
			{
				id: "[PRD]-portal:entry",
				file: "archive/portal",
				heading: "入口需求",
				summary: null,
			},
			{
				id: "[PRD]-portal",
				file: "archive/portal",
				heading: "门户需求根",
			},
			{
				id: "legacy-prd",
				file: "prd/legacy",
				heading: "旧 ID 的 PRD",
				summary: "保留旧条目",
			},
			{
				id: "[PRD]-moved",
				file: "fsd/./moved",
				heading: "以文件层级归入 FSD",
				summary: "文件层级优先于 ID",
			},
			{
				id: "[FSD]-fallback",
				file: "archive/feature",
				heading: "FSD 前缀回退",
				summary: "功能摘要",
			},
			{
				id: "[TDD]-fallback",
				file: "archive/design",
				heading: "TDD 前缀回退",
				summary: "",
			},
			{
				id: "[FSD]-moved",
				file: "tdd\\moved",
				heading: "以文件层级归入 TDD",
				summary: "技术摘要",
			},
			{
				id: "prd-legacy_unknown",
				file: "archive/legacy",
				heading: "无法归层的历史条目",
				summary: "全量保留",
			},
		]);
	};

	it("缺省和空参数返回全量 scope/items，保留索引顺序、真实摘要及空值", () => {
		const root = makeProject(withSummaryIndex);
		const before = snapshotTree(root.root);
		const expected = {
			scope: "all",
			items: [
				{ id: "[FSD]-zeta", heading: "以文件层级归入 PRD", summary: "  索引中的摘要\n保留换行与空格  " },
				{ id: "[PRD]-portal:entry", heading: "入口需求", summary: null },
				{ id: "[PRD]-portal", heading: "门户需求根", summary: null },
				{ id: "legacy-prd", heading: "旧 ID 的 PRD", summary: "保留旧条目" },
				{ id: "[PRD]-moved", heading: "以文件层级归入 FSD", summary: "文件层级优先于 ID" },
				{ id: "[FSD]-fallback", heading: "FSD 前缀回退", summary: "功能摘要" },
				{ id: "[TDD]-fallback", heading: "TDD 前缀回退", summary: "" },
				{ id: "[FSD]-moved", heading: "以文件层级归入 TDD", summary: "技术摘要" },
				{ id: "prd-legacy_unknown", heading: "无法归层的历史条目", summary: "全量保留" },
			],
		};

		expect(baselineSummary(root)).toEqual(expected);
		expect(baselineSummary(root, {})).toEqual(expected);
		expect(snapshotTree(root.root)).toEqual(before);
	});

	it.each([
		["prd", ["[FSD]-zeta", "[PRD]-portal:entry", "[PRD]-portal", "legacy-prd"]],
		["fsd", ["[PRD]-moved", "[FSD]-fallback"]],
		["tdd", ["[TDD]-fallback", "[FSD]-moved"]],
	] as const)("scope=%s 按规范化文件层级优先、ID 前缀回退筛选并保留顺序", (scope, ids) => {
		const root = makeProject(withSummaryIndex);
		const before = snapshotTree(root.root);
		const result = baselineSummary(root, { scope });

		expect(result.scope).toBe(scope);
		expect(result.items.map((item) => item.id)).toEqual(ids);
		if (scope === "prd") {
			expect(result.items.slice(1, 3)).toEqual([
				{ id: "[PRD]-portal:entry", heading: "入口需求", summary: null },
				{ id: "[PRD]-portal", heading: "门户需求根", summary: null },
			]);
		}
		expect(snapshotTree(root.root)).toEqual(before);
	});

	it.each(["missing", "empty"] as const)("%s 基线索引返回空摘要，读取不创建或重建索引", (state) => {
		const root = makeProject((projDocs) => {
			// 磁盘存在文档也不能取代空/缺失索引的事实。
			writeFile(path.join(projDocs, "docs", "prd", "unindexed.md"),
				"<!-- @id:[PRD]-unindexed -->\n## 尚未建索引\n正文不是摘要。\n");
			if (state === "empty") writeBaselineIndex(projDocs, []);
		});
		const before = snapshotTree(root.root);

		expect(baselineSummary(root)).toEqual({ scope: "all", items: [] });
		for (const scope of ["prd", "fsd", "tdd"] as const) {
			expect(baselineSummary(root, { scope })).toEqual({ scope, items: [] });
		}
		expect(snapshotTree(root.root)).toEqual(before);
	});

	it("指定层无条目返回空数组，不影响其他层的摘要", () => {
		const root = makeProject((projDocs) => {
			writeBaselineIndex(projDocs, [
				{ id: "[FSD]-only", file: "fsd/only", heading: "仅功能设计", summary: null },
			]);
		});

		expect(baselineSummary(root, { scope: "prd" })).toEqual({ scope: "prd", items: [] });
		expect(baselineSummary(root, { scope: "tdd" })).toEqual({ scope: "tdd", items: [] });
		expect(baselineSummary(root)).toEqual({
			scope: "all",
			items: [{ id: "[FSD]-only", heading: "仅功能设计", summary: null }],
		});
	});

	it("只投影基线索引，不扫描正文、不混入活动版本或改写任何文件", () => {
		const root = makeProject((projDocs) => {
			writeBaselineIndex(projDocs, [
				{ id: "[PRD]-portal", file: "prd/portal", heading: "索引标题", summary: "基线摘要" },
			]);
			writeFile(path.join(projDocs, "docs", "prd", "portal.md"), [
				"<!-- @id:[PRD]-portal -->", "## 磁盘标题", "<!-- @summary:正文摘要 -->",
				"<!-- @id:[PRD]-unindexed -->", "## 不在索引中", "不得自动重建。",
			].join("\n"));
			writeFile(path.join(projDocs, "versions", "v9.9", "prd", "portal.md"), [
				"<!-- @id:[PRD]-portal -->", "## 版本标题", "<!-- @summary:版本摘要 -->",
				"<!-- @id:[PRD]-version_only -->", "## 版本新增", "仅存在版本中。",
			].join("\n"));
			writeFile(path.join(projDocs, ".meta", "versions", "v9.9.yaml"),
				"version: v9.9\ncreated_at: '2026-10-24T00:00:00Z'\nphase: prd-creating\n");
			writeFile(path.join(projDocs, ".meta", "chunks-index-v9.9.yaml"), JSON.stringify({
				version: 1,
				version_name: "v9.9",
				chunks: [
					{ id: "[PRD]-portal", file: "prd/portal", heading: "版本标题", level: 2, summary: "版本摘要", action: "modify", state: "working" },
					{ id: "[PRD]-version_only", file: "prd/portal", heading: "版本新增", level: 2, summary: "仅版本摘要", action: "add", state: "working" },
				],
			}));
		});
		const before = snapshotTree(root.root);
		const items = [{ id: "[PRD]-portal", heading: "索引标题", summary: "基线摘要" }];

		expect(baselineSummary(root)).toEqual({ scope: "all", items });
		expect(baselineSummary(root, { scope: "prd" })).toEqual({ scope: "prd", items });
		expect(snapshotTree(root.root)).toEqual(before);
	});

	it.each([
		["非法 YAML", "chunks: [unclosed\n"],
		["字段类型损坏", JSON.stringify({ chunks: [
			{ id: "[PRD]-valid", file: "prd/valid", heading: "可读条目", level: 2, summary: "不可返回部分结果" },
			{ id: "[FSD]-broken", file: "fsd/broken", heading: 123, level: 2 },
		] })],
	])("%s 透传 INDEX_UNREADABLE，scope 过滤不能隐藏损坏", (_label, content) => {
		const root = makeProject((projDocs) => {
			writeFile(path.join(projDocs, ".meta", "chunks-index.yaml"), content);
		});
		const before = snapshotTree(root.root);
		for (const scope of [undefined, "prd", "fsd", "tdd"] as const) {
			let err: unknown;
			try {
				baselineSummary(root, scope === undefined ? undefined : { scope });
			} catch (caught) {
				err = caught;
			}
			expect(err).toBeInstanceOf(IndexError);
			expect(err).toMatchObject({ code: "INDEX_UNREADABLE" });
			expect((err as Error).message).toContain(path.join(root.meta, "chunks-index.yaml"));
		}
		expect(snapshotTree(root.root)).toEqual(before);
	});

	it.each(["all", "baseline", "PRD", "", null, 123])("非法 scope=%s 返回 USAGE_ERROR，零写入", (scope) => {
		const root = makeProject(withSummaryIndex);
		const before = snapshotTree(root.root);
		// 模拟 JavaScript 调用者绕过静态类型，检查领域运行时输入约束。
		expect(() => Reflect.apply(baselineSummary, undefined, [root, { scope }])).toThrowError(
			expect.objectContaining({ code: "USAGE_ERROR" }),
		);
		expect(snapshotTree(root.root)).toEqual(before);
	});
});

describe("baseline_stats", () => {
	it("空基线返回全零结构（合法，不报错）", () => {
		const root = makeProject(() => {});
		const expected = {
			docs: { prd: 0, fsd: 0, tdd: 0 },
			chunks: 0,
			edges: { derives: 0, decomposes: 0, details: 0, depends_on: 0 },
			versions: [],
		};
		const missingTree = snapshotTree(root.root);
		expect(baselineStats(root)).toEqual(expected);
		expect(snapshotTree(root.root)).toEqual(missingTree);

		for (const layer of ["prd", "fsd", "tdd"]) {
			fs.mkdirSync(path.join(root.docs, layer));
		}
		const emptyTree = snapshotTree(root.root);
		expect(baselineStats(root)).toEqual(expected);
		expect(snapshotTree(root.root)).toEqual(emptyTree);
	});

	it("缺失的基线层计为零，继续统计其他层且不读取活动版本正文", () => {
		const root = makeProject((projDocs) => {
			writeFile(path.join(projDocs, "docs", "prd", "portal.md"),
				"<!-- @id:[PRD]-portal -->\n## 基线需求\n");
			writeFile(path.join(projDocs, "docs", "tdd", "portal.md"),
				"<!-- @id:[TDD]-portal -->\n## 基线实现\n");
			writeFile(path.join(projDocs, "versions", "v9.9", "fsd", "portal.md"),
				"<!-- @id:[FSD]-portal -->\n## 工作版本设计\n");
			writeFile(path.join(projDocs, ".meta", "versions", "v9.9.yaml"),
				"version: v9.9\ncreated_at: '2026-10-24T00:00:00Z'\nphase: prd-creating\n");
		});
		expect(fs.existsSync(path.join(root.docs, "fsd"))).toBe(false);
		const before = snapshotTree(root.root);
		const expected = {
			docs: { prd: 1, fsd: 0, tdd: 1 },
			chunks: 2,
			edges: { derives: 0, decomposes: 0, details: 0, depends_on: 0 },
			versions: ["v9.9"],
		};

		expect(baselineStats(root)).toEqual(expected);
		expect(baselineStats(root)).toEqual(expected);
		expect(snapshotTree(root.root)).toEqual(before);
	});

	it("基线层路径为普通文件时保留目录读取错误及真实路径", () => {
		const root = makeProject((projDocs) => {
			writeFile(path.join(projDocs, "docs", "fsd"), "层路径上的原始文件\n");
		});
		const blockedPath = path.join(root.docs, "fsd");
		const before = snapshotTree(root.root);

		expect(() => baselineStats(root)).toThrowError(
			expect.objectContaining({ code: "ENOTDIR", path: blockedPath }),
		);
		expect(snapshotTree(root.root)).toEqual(before);
	});

	it("基线正文损坏时统计保留文件与行号，索引摘要独立可读", () => {
		const root = makeProject((projDocs) => {
			writeFile(path.join(projDocs, "docs", "prd", "broken.md"), [
				"<!-- @id:[PRD]-broken -->",
				"## 首个需求",
				"正文。",
				"<!-- @id:[PRD]-broken -->",
				"## 重复的需求",
				"",
			].join("\n"));
			writeBaselineIndex(projDocs, [
				{ id: "[PRD]-broken", file: "prd/broken", heading: "索引标题", summary: "历史摘要" },
			]);
		});
		const before = snapshotTree(root.root);

		expect(() => baselineStats(root)).toThrowError(expect.objectContaining({
			code: "CHUNK_PARSE_ERROR",
			file: "prd/broken.md",
			line: 4,
			message: expect.stringContaining("prd/broken.md:4: 重复 chunk id: [PRD]-broken"),
		}));
		expect(baselineSummary(root)).toEqual({
			scope: "all",
			items: [{ id: "[PRD]-broken", heading: "索引标题", summary: "历史摘要" }],
		});
		expect(snapshotTree(root.root)).toEqual(before);
	});

	it("非空基线 docs/chunks/edges/versions 计数正确，版本按数值序", () => {
		const root = makeProject((projDocs) => {
			writeFile(
				path.join(projDocs, "docs", "prd", "p.md"),
				["<!-- @id:[PRD]-alpha -->", "## PRD Alpha", "body."].join("\n"),
			);
			writeFile(
				path.join(projDocs, "docs", "fsd", "a.md"),
				[
					"<!-- @id:[FSD]-alpha -->",
					"## FSD Alpha",
					"body.",
					"<!-- @id:[FSD]-beta -->",
					"## FSD Beta",
					"body.",
				].join("\n"),
			);
			writeFile(
				path.join(projDocs, "docs", "fsd", "b.md"),
				["<!-- @id:[FSD]-gamma -->", "## FSD Gamma", "body."].join("\n"),
			);
			writeFile(
				path.join(projDocs, "docs", "tdd", "t.md"),
				["<!-- @id:[TDD]-delta -->", "## TDD Delta", "body."].join("\n"),
			);
			// 基线图：specs 为节点数组（与 Python 当前形态一致）、四种 rel 各一条边。
			// 节点 uri = spec:<type>:<version>:<chunk_id>，file 为去扩展名的 docs 相对路径。
			const nodes: [string, string, string][] = [
				["[PRD]-alpha", "prd", "prd/p"],
				["[FSD]-alpha", "fsd", "fsd/a"],
				["[FSD]-beta", "fsd", "fsd/a"],
				["[FSD]-gamma", "fsd", "fsd/b"],
				["[TDD]-delta", "tdd", "tdd/t"],
			];
			const edges: [string, string, string][] = [
				["spec:prd:baseline:[PRD]-alpha", "spec:fsd:baseline:[FSD]-alpha", "derives"],
				["spec:fsd:baseline:[FSD]-alpha", "spec:fsd:baseline:[FSD]-beta", "decomposes"],
				["spec:fsd:baseline:[FSD]-beta", "spec:tdd:baseline:[TDD]-delta", "details"],
				["spec:fsd:baseline:[FSD]-alpha", "spec:fsd:baseline:[FSD]-gamma", "depends_on"],
			];
			writeFile(
				path.join(projDocs, ".meta", "specgraph.yaml"),
				[
					"version: 1",
					`updated: "${new Date().toISOString()}"`,
					"specs:",
					...nodes.flatMap(([chunkId, type, file]) => [
						`- uri: "spec:${type}:baseline:${chunkId}"`,
						`  title: "${chunkId} 标题"`,
						`  type: ${type}`,
						"  version: baseline",
						`  chunk_id: "${chunkId}"`,
						`  file: ${file}`,
						"  metadata:",
						"    source: baseline",
					]),
					"edges:",
					...edges.flatMap(([src, dst, rel]) => [
						`- src: "${src}"`,
						`  dst: "${dst}"`,
						`  rel: ${rel}`,
						"  weight: 1.0",
						"  metadata:",
						"    source: baseline",
					]),
				].join("\n"),
			);
			// 字典序 v9.10 < v9.2，数值序应 v9.2 在前。
			// 版本元数据按 Python 当前形态：version/created_at 必填，其余取缺省。
			for (const v of ["v9.10", "v9.2"]) {
				writeFile(
					path.join(projDocs, ".meta", "versions", `${v}.yaml`),
					[
						`version: ${v}`,
						`created_at: "${new Date().toISOString()}"`,
						"owner: system",
						"changes: []",
						"snapshot: null",
						"phase: empty",
						"title: null",
						"prd_locked: false",
						"impl_locked: false",
					].join("\n"),
				);
			}
		});

		const before = snapshotTree(root.root);

		expect(baselineStats(root)).toEqual({
			docs: { prd: 1, fsd: 2, tdd: 1 },
			chunks: 5,
			edges: { derives: 1, decomposes: 1, details: 1, depends_on: 1 },
			versions: ["v9.2", "v9.10"],
		});
		expect(snapshotTree(root.root)).toEqual(before);
	});
});

describe("unit_baseline_summary | 当前快照摘要与 legacy 独立统计边界", () => {
	it("返回 revision/items/counts，严格保留 full/null/empty 摘要并按 ID 稳定排序", async () => {
		const fixture = await makeStrictSearchFixture();
		const snapshot = withExplicitEmptyTddSummary(fixture.snapshot);
		expect(summarizeSpecs({ snapshot })).toEqual({
			ok: true,
			data: {
				revision: snapshot.revision,
				items: [
					{ id: "[FSD]-search", title: "检索功能设计", summary: null },
					{ id: "[PRD]-search", title: "门户需求", summary: "完整门户摘要" },
					{ id: "[TDD]-search", title: "检索实现", summary: "" },
				],
				counts: { prd: 1, fsd: 1, tdd: 1 },
			},
		});
	});

	it("layers 省略为全量、空数组为空，选择层只计入实际 items", async () => {
		const fixture = await makeStrictSearchFixture();
		const snapshot = withExplicitEmptyTddSummary(fixture.snapshot);
		expect(summarizeSpecs({ snapshot, layers: [] })).toEqual({
			ok: true,
			data: {
				revision: snapshot.revision,
				items: [],
				counts: { prd: 0, fsd: 0, tdd: 0 },
			},
		});
		expect(summarizeSpecs({ snapshot, layers: ["tdd", "prd", "prd"] })).toEqual({
			ok: true,
			data: {
				revision: snapshot.revision,
				items: [
					{ id: "[PRD]-search", title: "门户需求", summary: "完整门户摘要" },
					{ id: "[TDD]-search", title: "检索实现", summary: "" },
				],
				counts: { prd: 1, fsd: 0, tdd: 1 },
			},
		});
	});

	it("摘要只投影当前 chunks，不混入 migration source 或 retiring slices", async () => {
		const fixture = await makeStrictSearchFixture();
		const historical = withHistoricalSearchSlices(
			withExplicitEmptyTddSummary(fixture.snapshot),
		);
		const summary = resultData(summarizeSpecs({ snapshot: historical }), "current summary");

		expect(summary.revision).toBe(historical.revision);
		expect(summary.items.map((item) => item.id)).toEqual([
			"[FSD]-search",
			"[PRD]-search",
			"[TDD]-search",
		]);
		expect(summary.counts).toEqual({ prd: 1, fsd: 1, tdd: 1 });
	});

	it("显式空快照与 revision 损坏严格分离", async () => {
		const project = makeProtocolProject();
		const empty = resultData(emptySpecState({ project }), "empty summary state").snapshot;
		expect(summarizeSpecs({ snapshot: empty })).toEqual({
			ok: true,
			data: {
				revision: empty.revision,
				items: [],
				counts: { prd: 0, fsd: 0, tdd: 0 },
			},
		});

		const corrupt = structuredClone(empty);
		corrupt.revision = "f".repeat(64);
		expect(summarizeSpecs({ snapshot: corrupt }))
			.toMatchObject({ ok: false, code: "SOURCE_INVALID" });
	});

	it("非法 layer、未知可枚举字段和错误类型输入均结构化拒绝", async () => {
		const { snapshot } = await makeStrictSearchFixture();
		const unknownLayer = Reflect.apply(summarizeSpecs, undefined, [{
			snapshot,
			layers: ["prd", "unknown"],
		}]) as Protocol.Result<unknown>;
		const unknownField = Reflect.apply(summarizeSpecs, undefined, [{
			snapshot,
			layers: ["prd"],
			extra: true,
		}]) as Protocol.Result<unknown>;
		const invalidType = Reflect.apply(summarizeSpecs, undefined, [{
			snapshot,
			layers: "prd",
		}]) as Protocol.Result<unknown>;

		expect(unknownLayer).toMatchObject({ ok: false, code: "USAGE_ERROR" });
		expect(unknownField).toMatchObject({ ok: false, code: "USAGE_ERROR" });
		expect(invalidType).toMatchObject({ ok: false, code: "USAGE_ERROR" });
	});
});
