// [TDD]-search_tests — search 域两个制品（keyword_search / baseline_summary）的集成验收。
// 覆盖 [FSD]-ait-core-search:TEST 的全文检索、摘要投影与独立统计契约。
// 约束：每个用例在 os.tmpdir() 下自建临时 project-docs 工作区（含 docs 与 versions/<v>/），
// afterEach 清理；用例间零共享状态；路径断言统一为 posix 相对路径。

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
import {
	searchSpecContent,
	searchChunks,
	SearchError,
	type SearchHit,
} from "../src/search/keyword-search.js";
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

function makeStrictSemanticSnapshot(project: Protocol.ProjectContext): Specs.Snapshot {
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
	const desired = makeStrictSemanticSnapshot(before.semantic.project);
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

function legacyRoot(project: Protocol.ProjectContext): ProjectRoot {
	return {
		cwd: project.cwd,
		root: path.dirname(project.docsRoot),
		docs: project.docsRoot,
		meta: project.metaRoot,
	};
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

function writeVersionMetadata(
	projDocs: string,
	version: string,
	options: { phase: string; mergedAt: string | null; tail?: string },
): void {
	writeFile(
		path.join(projDocs, ".meta", "versions", `${version}.yaml`),
		[
			`version: ${version}`,
			`merged_at: ${options.mergedAt === null ? "null" : JSON.stringify(options.mergedAt)}`,
			`phase: ${options.phase}`,
			options.tail ?? "",
		].join("\n"),
	);
}

describe("keyword_search 命中", () => {
	it("多 chunk 命中，含 chunkId/file/heading/匹配行，按 (file, chunkId, 行号) 稳定排序", () => {
		const root = makeProject((projDocs) => {
			// beta 物理位置在 alpha 之前，但排序应按 chunkId：alpha 先于 beta。
			writeFile(
				path.join(projDocs, "docs", "fsd", "a.md"),
				[
					"# FSD A",
					"<!-- @id:[FSD]-beta -->",
					"## Beta heading",
					"beta has a portal.",
					"<!-- @id:[FSD]-alpha -->",
					"## Alpha heading",
					"The PORTAL opens here.",
					"nothing here.",
					"portal closes too.",
				].join("\n"),
			);
			writeFile(
				path.join(projDocs, "docs", "prd", "p.md"),
				[
					"# PRD",
					"<!-- @id:[PRD]-alpha -->",
					"## PRD Alpha",
					"A portal requirement.",
				].join("\n"),
			);
		});

		const hits = searchChunks(root, "portal");

		const expected: SearchHit[] = [
			{
				chunkId: "[FSD]-alpha",
				file: "docs/fsd/a.md",
				heading: "Alpha heading",
				version: null,
				matches: [
					{ line: 7, text: "The PORTAL opens here." },
					{ line: 9, text: "portal closes too." },
				],
			},
			{
				chunkId: "[FSD]-beta",
				file: "docs/fsd/a.md",
				heading: "Beta heading",
				version: null,
				matches: [{ line: 4, text: "beta has a portal." }],
			},
			{
				chunkId: "[PRD]-alpha",
				file: "docs/prd/p.md",
				heading: "PRD Alpha",
				version: null,
				matches: [{ line: 4, text: "A portal requirement." }],
			},
		];
		expect(hits).toEqual(expected);
	});

	it("大小写不敏感：大小写变体 query 命中相同集合", () => {
		const root = makeProject((projDocs) => {
			writeFile(
				path.join(projDocs, "docs", "fsd", "a.md"),
				[
					"<!-- @id:[FSD]-alpha -->",
					"## Alpha heading",
					"The PORTAL opens here.",
				].join("\n"),
			);
		});

		const lower = searchChunks(root, "portal");
		const mixed = searchChunks(root, "PoRtAl");
		expect(mixed).toEqual(lower);
		expect(lower).toHaveLength(1);
		expect(lower[0]?.matches).toEqual([
			{ line: 3, text: "The PORTAL opens here." },
		]);
	});
});

describe("keyword_search scope", () => {
	const withVersionWorkspace = (projDocs: string): void => {
		writeFile(
			path.join(projDocs, "docs", "fsd", "a.md"),
			[
				"<!-- @id:[FSD]-alpha -->",
				"## Alpha heading",
				"portal baseline.",
			].join("\n"),
		);
		writeFile(
			path.join(projDocs, "versions", "v9.9", "fsd", "a.md"),
			[
				"<!-- @id:[FSD]-alpha -->",
				"## Alpha heading v2",
				"portal version edit.",
			].join("\n"),
		);
	};

	it("scope=baseline（含缺省）只查 docs/，不含版本命中", () => {
		const root = makeProject(withVersionWorkspace);

		const explicit = searchChunks(root, "portal", { scope: "baseline" });
		const implicit = searchChunks(root, "portal");
		expect(implicit).toEqual(explicit);
		expect(explicit).toEqual([
			{
				chunkId: "[FSD]-alpha",
				file: "docs/fsd/a.md",
				heading: "Alpha heading",
				version: null,
				matches: [{ line: 3, text: "portal baseline." }],
			},
		]);
	});

	it("scope=all 追加版本工作区命中并标注 version 来源", () => {
		const root = makeProject(withVersionWorkspace);

		const hits = searchChunks(root, "portal", { scope: "all" });
		expect(hits).toEqual([
			{
				chunkId: "[FSD]-alpha",
				file: "docs/fsd/a.md",
				heading: "Alpha heading",
				version: null,
				matches: [{ line: 3, text: "portal baseline." }],
			},
			{
				chunkId: "[FSD]-alpha",
				file: "versions/v9.9/fsd/a.md",
				heading: "Alpha heading v2",
				version: "v9.9",
				matches: [{ line: 3, text: "portal version edit." }],
			},
		]);
	});
});

describe("keyword_search 边界", () => {
	it("空/纯空白 query 结构化拒绝（SearchError, SEARCH_EMPTY_QUERY）", () => {
		const root = makeProject((projDocs) => {
			writeFile(
				path.join(projDocs, "docs", "fsd", "a.md"),
				["<!-- @id:[FSD]-alpha -->", "## Alpha heading", "portal."].join("\n"),
			);
		});

		for (const query of ["", "   ", "\t\n "]) {
			let err: unknown = null;
			try {
				searchChunks(root, query);
			} catch (e) {
				err = e;
			}
			expect(err).toBeInstanceOf(SearchError);
			expect((err as SearchError).code).toBe("SEARCH_EMPTY_QUERY");
		}
	});

	it("无命中返回空数组（不报错）", () => {
		const root = makeProject((projDocs) => {
			writeFile(
				path.join(projDocs, "docs", "fsd", "a.md"),
				["<!-- @id:[FSD]-alpha -->", "## Alpha heading", "portal."].join("\n"),
			);
		});

		expect(searchChunks(root, "no-such-keyword")).toEqual([]);
	});

	it("无活动版本时 scope=all 等同 baseline（不报错）", () => {
		const root = makeProject((projDocs) => {
			// 不创建 versions/ 目录。
			writeFile(
				path.join(projDocs, "docs", "fsd", "a.md"),
				["<!-- @id:[FSD]-alpha -->", "## Alpha heading", "portal."].join("\n"),
			);
		});

		const all = searchChunks(root, "portal", { scope: "all" });
		expect(all).toEqual(searchChunks(root, "portal", { scope: "baseline" }));
		expect(all.every((h) => h.version === null)).toBe(true);
	});
});

describe("keyword_search regexp", () => {
	/**
	 * 语料：同一文件内既含大小写变体的普通词，也含形如版本号的文本，
	 * 使"字面量无命中、正则有命中"与"大小写不敏感"两态可在同一 fixture 上对照。
	 */
	const withRegexpCorpus = (projDocs: string): void => {
		writeFile(
			path.join(projDocs, "docs", "fsd", "a.md"),
			[
				"<!-- @id:[FSD]-alpha -->",
				"## Alpha heading",
				"THE PORTAL opens here.",
				"portal closes too.",
				"version v9.9 shipped.",
				"UPGRADE V10.1 now.",
			].join("\n"),
		);
	};

	it("同一 query 下正则命中与字面量命中不同", () => {
		const root = makeProject(withRegexpCorpus);

		// 字面量：语料中不存在 "v\d+\.\d+" 这段字符序列，故无命中。
		expect(searchChunks(root, "v\\d+\\.\\d+")).toEqual([]);

		// 正则：同一 query 解释为模式后命中两行版本号文本。
		expect(searchChunks(root, "v\\d+\\.\\d+", { regexp: true })).toEqual([
			{
				chunkId: "[FSD]-alpha",
				file: "docs/fsd/a.md",
				heading: "Alpha heading",
				version: null,
				matches: [
					{ line: 5, text: "version v9.9 shipped." },
					{ line: 6, text: "UPGRADE V10.1 now." },
				],
			},
		]);

		// 反向对照：不含元字符的 query 两态一致，差异只来自正则解释。
		expect(searchChunks(root, "portal", { regexp: true })).toEqual(
			searchChunks(root, "portal"),
		);
	});

	it("regexp 模式仍大小写不敏感", () => {
		const root = makeProject(withRegexpCorpus);

		const upper = searchChunks(root, "PORTAL", { regexp: true });
		const lower = searchChunks(root, "portal", { regexp: true });
		expect(lower).toEqual(upper);
		expect(upper).toHaveLength(1);
		expect(upper[0]?.matches).toEqual([
			{ line: 3, text: "THE PORTAL opens here." },
			{ line: 4, text: "portal closes too." },
		]);

		// 模式内部大小写变体同样不敏感：小写模式命中全大写文本。
		const versionHits = searchChunks(root, "v\\d+\\.\\d+", { regexp: true });
		expect(versionHits[0]?.matches.map((m) => m.line)).toEqual([5, 6]);
	});

	it("非法正则抛 SearchError(INVALID_REGEXP)，不返回部分结果", () => {
		const root = makeProject(withRegexpCorpus);

		for (const query of ["(", "*portal", "[unclosed"]) {
			let err: unknown = null;
			try {
				searchChunks(root, query, { regexp: true });
			} catch (e) {
				err = e;
			}
			expect(err).toBeInstanceOf(SearchError);
			expect((err as SearchError).code).toBe("INVALID_REGEXP");
			// 未抛错时 err 保持 null，上面两条断言即失败，不会误判为通过。
			expect(err).not.toBeNull();
		}
	});

	it("空/纯空白 query 在 regexp 模式下仍优先报 SEARCH_EMPTY_QUERY", () => {
		const root = makeProject(withRegexpCorpus);

		for (const query of ["", "   ", "\t\n "]) {
			let err: unknown = null;
			try {
				searchChunks(root, query, { regexp: true });
			} catch (e) {
				err = e;
			}
			expect(err).toBeInstanceOf(SearchError);
			// 空白被视为空 query 而非非法正则。
			expect((err as SearchError).code).toBe("SEARCH_EMPTY_QUERY");
			expect(err).not.toBeNull();
		}
	});
});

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
		const root = makeProject(() => {
			// docs/ 各层目录与 .meta/versions 均缺失。
		});

		expect(baselineStats(root)).toEqual({
			docs: { prd: 0, fsd: 0, tdd: 0 },
			chunks: 0,
			edges: { derives: 0, decomposes: 0, details: 0, depends_on: 0 },
			versions: [],
		});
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

		expect(baselineStats(root)).toEqual({
			docs: { prd: 1, fsd: 2, tdd: 1 },
			chunks: 5,
			edges: { derives: 1, decomposes: 1, details: 1, depends_on: 1 },
			versions: ["v9.2", "v9.10"],
		});
	});
});

describe("quality_search_tests | 严格快照、只读边界与故障观察", () => {
	it("canonical codec 与 production reader 往返真实 UTF-8/CRLF 字节", async () => {
		const fixture = await makeStrictSearchFixture();
		const prdPath = path.join(fixture.project.docsRoot, "prd", "alpha.md");
		const tddPath = path.join(fixture.project.docsRoot, "tdd", "mixed.md");

		expect(SpecsSnapshotSchema.safeParse(fixture.snapshot).success).toBe(true);
		expect(fixture.snapshot).toMatchObject({
			profile: "spec-evolution/1",
			version: { kind: "baseline" },
		});
		expect(fs.readFileSync(prdPath)).toEqual(
			Buffer.from(STRICT_PRD_HEADER + STRICT_PRD_CHUNK, "utf8"),
		);
		expect(fs.readFileSync(tddPath)).toEqual(Buffer.from(STRICT_TDD_CHUNK, "utf8"));
		expect(fixture.snapshot.documents.find((document) => document.file === "prd/alpha.md"))
			.toMatchObject({
				content: STRICT_PRD_HEADER + STRICT_PRD_CHUNK,
				sha256: sha256(STRICT_PRD_HEADER + STRICT_PRD_CHUNK),
			});
		expect(fixture.snapshot.documents.find((document) => document.file === "tdd/mixed.md")?.content)
			.toBe(STRICT_TDD_CHUNK);
	});

	it("检索和摘要重复执行确定且不改任何 fixture 字节", async () => {
		const fixture = await makeStrictSearchFixture();
		const before = snapshotTree(fixture.project.cwd);
		const firstSearch = searchSpecContent({ snapshot: fixture.snapshot, query: "portal" });
		const firstSummary = summarizeSpecs({ snapshot: fixture.snapshot });
		const secondSearch = searchSpecContent({ snapshot: fixture.snapshot, query: "portal" });
		const secondSummary = summarizeSpecs({ snapshot: fixture.snapshot });

		expect(firstSearch.ok).toBe(true);
		expect(firstSummary.ok).toBe(true);
		expect(secondSearch).toEqual(firstSearch);
		expect(secondSummary).toEqual(firstSummary);
		expect(snapshotTree(fixture.project.cwd)).toEqual(before);
	});

	it("production reader 区分来源缺失与稳定损坏，不回退为空快照", async () => {
		const missing = await makeStrictSearchFixture();
		fs.rmSync(path.join(missing.project.docsRoot, "fsd", "zeta.md"));
		const missingResult = await readSpecSnapshot({
			project: missing.project,
			version: BASELINE_VERSION,
		});
		expect(missingResult).toMatchObject({ ok: false, code: "SOURCE_MISSING" });

		const corrupt = await makeStrictSearchFixture();
		fs.appendFileSync(
			path.join(corrupt.project.docsRoot, "prd", "alpha.md"),
			"稳定但未进入 canonical index 的损坏。\n",
			"utf8",
		);
		const corruptResult = await readSpecSnapshot({
			project: corrupt.project,
			version: BASELINE_VERSION,
		});
		expect(corruptResult).toMatchObject({ ok: false, code: "SOURCE_INVALID" });
	});

	it("hostile accessor/proxy 输入被拒绝且不执行调用方代码", () => {
		let accessorReads = 0;
		const searchAccessor = { query: "portal" } as Record<string, unknown>;
		Object.defineProperty(searchAccessor, "snapshot", {
			enumerable: true,
			get() {
				accessorReads += 1;
				throw new Error("snapshot getter must not execute");
			},
		});
		const summaryAccessor = {} as Record<string, unknown>;
		Object.defineProperty(summaryAccessor, "snapshot", {
			enumerable: true,
			get() {
				accessorReads += 1;
				throw new Error("summary getter must not execute");
			},
		});

		const accessorSearch = Reflect.apply(searchSpecContent, undefined, [searchAccessor]) as
			Protocol.Result<{ hits: unknown[] }>;
		const accessorSummary = Reflect.apply(summarizeSpecs, undefined, [summaryAccessor]) as
			Protocol.Result<unknown>;
		expect(accessorSearch).toMatchObject({ ok: false, code: "USAGE_ERROR" });
		expect(accessorSummary).toMatchObject({ ok: false, code: "USAGE_ERROR" });
		expect(accessorReads).toBe(0);

		let proxyTraps = 0;
		const hostileProxy = new Proxy({}, {
			getPrototypeOf() {
				proxyTraps += 1;
				throw new Error("proxy trap must not execute");
			},
			ownKeys() {
				proxyTraps += 1;
				throw new Error("proxy trap must not execute");
			},
		});
		const proxySearch = Reflect.apply(searchSpecContent, undefined, [hostileProxy]) as
			Protocol.Result<{ hits: unknown[] }>;
		const proxySummary = Reflect.apply(summarizeSpecs, undefined, [hostileProxy]) as
			Protocol.Result<unknown>;
		expect(proxySearch).toMatchObject({ ok: false, code: "USAGE_ERROR" });
		expect(proxySummary).toMatchObject({ ok: false, code: "USAGE_ERROR" });
		expect(proxyTraps).toBe(0);
	});
});

describe("unit_keyword_search | 新快照检索与 legacy 当前版本事实", () => {
	it("新接口逐行返回 flat {source,line,text}，legacy 接口保持 chunk 分组 matches", async () => {
		const fixture = await makeStrictSearchFixture();
		const result = searchSpecContent({ snapshot: fixture.snapshot, query: "PoRtAl" });
		const expected = [
			{
				source: {
					file: "fsd/zeta.md",
					chunk: "[FSD]-search",
					version: BASELINE_VERSION,
					sha256: sha256(STRICT_FSD_CHUNK),
				},
				line: 3,
				text: "portal engine 使用真实行号。",
			},
			{
				source: {
					file: "prd/alpha.md",
					chunk: "[PRD]-search",
					version: BASELINE_VERSION,
					sha256: sha256(STRICT_PRD_CHUNK),
				},
				line: 7,
				text: "Unicode 门户 PORTAL 已启用。",
			},
			{
				source: {
					file: "tdd/mixed.md",
					chunk: "[TDD]-search",
					version: BASELINE_VERSION,
					sha256: sha256(STRICT_TDD_CHUNK),
				},
				line: 3,
				text: "portal implementation 保留混合换行。",
			},
		];
		expect(result).toEqual({ ok: true, data: { hits: expected } });
		if (!result.ok) throw new Error(result.error);
		expect(Object.keys(result.data.hits[0] ?? {}).sort()).toEqual(["line", "source", "text"]);

		expect(searchChunks(legacyRoot(fixture.project), "portal")).toEqual([
			{
				chunkId: "[FSD]-search",
				file: "docs/fsd/zeta.md",
				heading: "检索功能设计",
				version: null,
				matches: [{ line: 3, text: "portal engine 使用真实行号。" }],
			},
			{
				chunkId: "[PRD]-search",
				file: "docs/prd/alpha.md",
				heading: "门户需求",
				version: null,
				// legacy parseFile strips the summary meta line; retain its grouped compatibility line.
				matches: [{ line: 6, text: "Unicode 门户 PORTAL 已启用。" }],
			},
			{
				chunkId: "[TDD]-search",
				file: "docs/tdd/mixed.md",
				heading: "检索实现",
				version: null,
				matches: [{ line: 3, text: "portal implementation 保留混合换行。" }],
			},
		]);
	});

	it("literal 与 regexp 语义独立，regexp 大小写不敏感且按真实文件行排序", async () => {
		const { snapshot } = await makeStrictSearchFixture();
		expect(searchSpecContent({ snapshot, query: "v\\d+\\.\\d+" })).toEqual({
			ok: true,
			data: { hits: [] },
		});
		expect(searchSpecContent({ snapshot, query: "v\\d+\\.\\d+", regexp: true }))
			.toEqual({
				ok: true,
				data: {
					hits: [
						{
							source: {
								file: "prd/alpha.md",
								chunk: "[PRD]-search",
								version: BASELINE_VERSION,
								sha256: sha256(STRICT_PRD_CHUNK),
							},
							line: 8,
							text: "版本 v12.34 已发布。",
						},
						{
							source: {
								file: "tdd/mixed.md",
								chunk: "[TDD]-search",
								version: BASELINE_VERSION,
								sha256: sha256(STRICT_TDD_CHUNK),
							},
							line: 4,
							text: "Release V9.8 is current.",
						},
					],
				},
			});
	});

	it("layers 省略为全量、空数组为空，选择层去重且不改变稳定排序", async () => {
		const { snapshot } = await makeStrictSearchFixture();
		const all = resultData(searchSpecContent({ snapshot, query: "portal" }), "all layers");
		const empty = resultData(
			searchSpecContent({ snapshot, query: "portal", layers: [] }),
			"empty layers",
		);
		const prd = resultData(
			searchSpecContent({ snapshot, query: "portal", layers: ["prd"] }),
			"prd layer",
		);
		const selected = resultData(
			searchSpecContent({ snapshot, query: "portal", layers: ["tdd", "prd", "prd"] }),
			"selected layers",
		);

		expect(all.hits.map((hit) => hit.source.file)).toEqual([
			"fsd/zeta.md",
			"prd/alpha.md",
			"tdd/mixed.md",
		]);
		expect(empty.hits).toEqual([]);
		expect(prd.hits.map((hit) => hit.source.file)).toEqual(["prd/alpha.md"]);
		expect(selected.hits.map((hit) => hit.source.file)).toEqual([
			"prd/alpha.md",
			"tdd/mixed.md",
		]);
	});

	it("空 query、非法 regexp 与未知 layer 都是无副作用 USAGE_ERROR", async () => {
		const fixture = await makeStrictSearchFixture();
		const before = snapshotTree(fixture.project.cwd);
		for (const query of ["", "  ", "\t\r\n"]) {
			expect(searchSpecContent({ snapshot: fixture.snapshot, query }))
				.toMatchObject({ ok: false, code: "USAGE_ERROR" });
		}
		expect(searchSpecContent({
			snapshot: fixture.snapshot,
			query: "(",
			regexp: true,
		})).toMatchObject({ ok: false, code: "USAGE_ERROR" });
		const badLayer = Reflect.apply(searchSpecContent, undefined, [{
			snapshot: fixture.snapshot,
			query: "portal",
			layers: ["prd", "unknown"],
		}]) as Protocol.Result<{ hits: unknown[] }>;
		expect(badLayer).toMatchObject({ ok: false, code: "USAGE_ERROR" });
		expect(snapshotTree(fixture.project.cwd)).toEqual(before);
	});

	it("零命中与 revision/内容不一致的坏快照严格分离", async () => {
		const { snapshot } = await makeStrictSearchFixture();
		expect(searchSpecContent({ snapshot, query: "definitely-not-present" })).toEqual({
			ok: true,
			data: { hits: [] },
		});
		const corrupt = structuredClone(snapshot);
		const first = corrupt.chunks[0];
		if (first === undefined) throw new Error("strict snapshot unexpectedly has no chunks");
		first.content += "corrupt-but-unhashed";
		expect(searchSpecContent({ snapshot: corrupt, query: "portal" }))
			.toMatchObject({ ok: false, code: "SOURCE_INVALID" });
	});

	it("只检索当前 chunks，不混入 migration source 或 retiring slices", async () => {
		const fixture = await makeStrictSearchFixture();
		const historical = withHistoricalSearchSlices(fixture.snapshot);

		expect(searchSpecContent({ snapshot: historical, query: "only-secret" })).toEqual({
			ok: true,
			data: { hits: [] },
		});
		const current = resultData(
			searchSpecContent({ snapshot: historical, query: "portal" }),
			"current-only search",
		);
		expect(current.hits).toHaveLength(3);
		expect(current.hits.every((hit) => !hit.source.chunk.includes("history"))).toBe(true);
	});

	it("legacy scope=all 使用唯一未合入事实，不选择编号更高的 merged 工作区", () => {
		const root = makeProject((projDocs) => {
			writeFile(
				path.join(projDocs, "docs", "prd", "portal.md"),
				"<!-- @id:[PRD]-portal -->\n## Baseline\nportal baseline\n",
			);
			writeFile(
				path.join(projDocs, "versions", "v9.2", "prd", "portal.md"),
				"<!-- @id:[PRD]-portal -->\n## Current\nportal current v9.2\n",
			);
			writeFile(
				path.join(projDocs, "versions", "v9.10", "prd", "portal.md"),
				"<!-- @id:[PRD]-portal -->\n## Merged\nportal merged v9.10\n",
			);
			writeVersionMetadata(projDocs, "v9.2", { phase: "tdd-creating", mergedAt: null });
			writeVersionMetadata(projDocs, "v9.10", {
				phase: "merged",
				mergedAt: "2026-11-01T00:00:00Z",
			});
		});

		const hits = searchChunks(root, "portal", { scope: "all" });
		expect(hits.map((hit) => hit.version)).toEqual([null, "v9.2"]);
		expect(hits.flatMap((hit) => hit.matches.map((match) => match.text)))
			.not.toContain("portal merged v9.10");
	});

	it("legacy 多活动版本与活动工作区缺失分别报 conflict/source missing", () => {
		const conflict = makeProject((projDocs) => {
			for (const version of ["v1.0", "v2.0"]) {
				writeFile(
					path.join(projDocs, "versions", version, "prd", "p.md"),
					`<!-- @id:[PRD]-portal -->\n## ${version}\nportal\n`,
				);
				writeVersionMetadata(projDocs, version, { phase: "prd-creating", mergedAt: null });
			}
		});
		expect(() => searchChunks(conflict, "portal", { scope: "all" })).toThrowError(
			expect.objectContaining({ code: "ACTIVE_VERSION_CONFLICT" }),
		);

		const missing = makeProject((projDocs) => {
			writeVersionMetadata(projDocs, "v3.0", { phase: "fsd-creating", mergedAt: null });
		});
		expect(() => searchChunks(missing, "portal", { scope: "all" })).toThrowError(
			expect.objectContaining({ code: "SOURCE_MISSING" }),
		);
	});

	it("legacy malformed metadata 明确 SOURCE_INVALID，不回退猜目录", () => {
		const root = makeProject((projDocs) => {
			writeFile(
				path.join(projDocs, "versions", "v4.0", "prd", "p.md"),
				"<!-- @id:[PRD]-portal -->\n## Current\nportal\n",
			);
			writeFile(
				path.join(projDocs, ".meta", "versions", "v4.0.yaml"),
				"version: v4.0\nversion: v4.0\nmerged_at: null\nphase: prd-creating\n",
			);
		});
		expect(() => searchChunks(root, "portal", { scope: "all" })).toThrowError(
			expect.objectContaining({ code: "SOURCE_INVALID" }),
		);
	});

	it("legacy 活动态字段在前时不加载无关巨量历史分析载荷", () => {
		const root = makeProject((projDocs) => {
			writeFile(
				path.join(projDocs, "versions", "v5.0", "prd", "p.md"),
				"<!-- @id:[PRD]-current -->\n## Current\nportal from v5.0\n",
			);
			writeVersionMetadata(projDocs, "v5.0", {
				phase: "tdd-creating",
				mergedAt: null,
				tail: `analysis_payload: ${"x".repeat(2 * 1024 * 1024)}`,
			});
		});
		const metadata = path.join(root.meta, "versions", "v5.0.yaml");
		expect(fs.statSync(metadata).size).toBeGreaterThan(2 * 1024 * 1024);
		expect(searchChunks(root, "portal", { scope: "all" })).toEqual([
			{
				chunkId: "[PRD]-current",
				file: "versions/v5.0/prd/p.md",
				heading: "Current",
				version: "v5.0",
				matches: [{ line: 3, text: "portal from v5.0" }],
			},
		]);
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

	it("非法 layer、未知字段和非数据字段输入均结构化拒绝", async () => {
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
		const accessorLayers = { snapshot } as Record<string, unknown>;
		let reads = 0;
		Object.defineProperty(accessorLayers, "layers", {
			enumerable: true,
			get() {
				reads += 1;
				return ["prd"];
			},
		});
		const accessor = Reflect.apply(summarizeSpecs, undefined, [accessorLayers]) as
			Protocol.Result<unknown>;

		expect(unknownLayer).toMatchObject({ ok: false, code: "USAGE_ERROR" });
		expect(unknownField).toMatchObject({ ok: false, code: "USAGE_ERROR" });
		expect(accessor).toMatchObject({ ok: false, code: "USAGE_ERROR" });
		expect(reads).toBe(0);
	});
});
