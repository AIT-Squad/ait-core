// [TDD]-keyword_search:TEST — full-text search, legacy scope, and production-reader quality.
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
import { summarizeSpecs } from "../src/search/baseline-summary.js";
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

});

describe("unit_keyword_search | 新快照检索与 legacy 当前版本事实", () => {
	it("legacy 多 chunk 命中，含 chunkId/file/heading/匹配行，按 (file, chunkId, 行号) 稳定排序", () => {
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

		const legacy = legacyRoot(fixture.project);
		const grouped: SearchHit[] = [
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
		];
		expect(searchChunks(legacy, "PoRtAl")).toEqual(grouped);
		expect(searchChunks(legacy, "PoRtAl", { scope: "all" })).toEqual(grouped);

		const chinese = "已启用";
		expect(searchSpecContent({ snapshot: fixture.snapshot, query: chinese })).toEqual({
			ok: true,
			data: { hits: expected.filter((hit) => hit.text.includes(chinese)) },
		});
		expect(searchChunks(legacy, chinese)).toEqual(
			grouped.filter((hit) => hit.chunkId === "[PRD]-search"),
		);
	});

	it("literal 与 regexp 语义独立，regexp 大小写不敏感且按真实文件行排序", async () => {
		const { snapshot } = await makeStrictSearchFixture();
		const query = "v\\d+\\.\\d+";
		expect(searchSpecContent({ snapshot, query })).toEqual({
			ok: true,
			data: { hits: [] },
		});
		expect(searchSpecContent({ snapshot, query, regexp: true }))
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

		const legacy = makeProject((projDocs) => {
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
		});
		expect(searchChunks(legacy, query)).toEqual([]);
		expect(searchChunks(legacy, query, { regexp: true })).toEqual([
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
	});

	it("现行与 legacy 检索保留裸 CR 分隔的真实空行和无换行尾行", () => {
		const mixedFile = "tdd/line-endings.md";
		const mixedId = "[TDD]-line_endings";
		const mixedHeader = "# 文件头\r\n\r\n";
		const mixedChunk =
			`<!-- @id:${mixedId} -->\r\n` +
			"<!-- @summary: 换行摘要 -->\n" +
			"## 混合换行\r\n" +
			"中文开头  \r中文裸 CR 后一行\r\r中文无换行尾行";
		const terminatedFile = "tdd/terminated.md";
		const terminatedId = "[TDD]-terminated";
		const terminatedChunk = `<!-- @id:${terminatedId} -->\n## 已终止正文\n中文末行\r\n \t\r\n`;
		const root = makeProject((projDocs) => {
			writeFile(path.join(projDocs, "docs", mixedFile), mixedHeader + mixedChunk);
			writeFile(path.join(projDocs, "docs", terminatedFile), terminatedChunk);
		});
		const mixed = modelDocument(mixedFile, BASELINE_VERSION, mixedHeader + mixedChunk, [
			{ id: mixedId, layer: "tdd", containingChunk: null, role: "root" },
		]);
		const terminated = modelDocument(terminatedFile, BASELINE_VERSION, terminatedChunk, [
			{ id: terminatedId, layer: "tdd", containingChunk: null, role: "root" },
		]);
		const snapshot = rehashSnapshot({
			profile: "spec-evolution/1",
			project: { cwd: root.cwd, docsRoot: root.docs, metaRoot: root.meta },
			version: BASELINE_VERSION,
			chunks: [...mixed.chunks, ...terminated.chunks],
			edges: [],
			documents: [mixed.document, terminated.document],
			artifacts: [],
			testCoverage: [],
			interfaceExports: [],
			dependencyUses: [],
			retiring: [],
		});
		const mixedSource = {
			file: mixedFile, chunk: mixedId, version: BASELINE_VERSION, sha256: sha256(mixedChunk),
		};
		const terminatedSource = {
			file: terminatedFile, chunk: terminatedId, version: BASELINE_VERSION, sha256: sha256(terminatedChunk),
		};
		const query = "^(?:\\s*$|中文)";

		expect(searchSpecContent({ snapshot, query, regexp: true })).toEqual({
			ok: true,
			data: { hits: [
				{ source: mixedSource, line: 6, text: "中文开头  " },
				{ source: mixedSource, line: 7, text: "中文裸 CR 后一行" },
				{ source: mixedSource, line: 8, text: "" },
				{ source: mixedSource, line: 9, text: "中文无换行尾行" },
				{ source: terminatedSource, line: 3, text: "中文末行" },
				{ source: terminatedSource, line: 4, text: " \t" },
			] },
		});
		expect(searchChunks(root, query, { regexp: true })).toEqual([
			{
				chunkId: mixedId,
				file: `docs/${mixedFile}`,
				heading: "混合换行",
				version: null,
				// legacy 偏移基于剥离摘要元注释后的正文。
				matches: [
					{ line: 5, text: "中文开头  " },
					{ line: 6, text: "中文裸 CR 后一行" },
					{ line: 7, text: "" },
					{ line: 8, text: "中文无换行尾行" },
				],
			},
			{
				chunkId: terminatedId,
				file: `docs/${terminatedFile}`,
				heading: "已终止正文",
				version: null,
				// legacy 解析正文裁去末尾的空白行。
				matches: [{ line: 3, text: "中文末行" }],
			},
		]);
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
		})).toStrictEqual({
			ok: false,
			code: "USAGE_ERROR",
			error: expect.any(String),
			details: {
				issues: [{
					code: "USAGE_ERROR",
					message: expect.any(String),
					severity: "block",
					field: "input.query",
				}],
				retryable: false,
				effect: "none",
			},
		});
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

	it("legacy baseline/default 只查 docs，all 兼容唯一无元数据工作区", () => {
		const root = makeProject((projDocs) => {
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
		});
		const baseline: SearchHit[] = [
			{
				chunkId: "[FSD]-alpha",
				file: "docs/fsd/a.md",
				heading: "Alpha heading",
				version: null,
				matches: [{ line: 3, text: "portal baseline." }],
			},
		];
		expect(searchChunks(root, "portal")).toEqual(baseline);
		expect(searchChunks(root, "portal", { scope: "baseline" })).toEqual(baseline);
		expect(searchChunks(root, "portal", { scope: "all" })).toEqual([
			...baseline,
			{
				chunkId: "[FSD]-alpha",
				file: "versions/v9.9/fsd/a.md",
				heading: "Alpha heading v2",
				version: "v9.9",
				matches: [{ line: 3, text: "portal version edit." }],
			},
		]);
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

	it("legacy 在定位来源前抛出带错误码的 SearchError", () => {
		const root = makeProject((projDocs) => {
			writeVersionMetadata(projDocs, "v3.0", { phase: "fsd-creating", mergedAt: null });
		});
		for (const { query, regexp, code } of [
			{ query: "", regexp: false, code: "SEARCH_EMPTY_QUERY" },
			{ query: "   ", regexp: false, code: "SEARCH_EMPTY_QUERY" },
			{ query: "\t\n ", regexp: true, code: "SEARCH_EMPTY_QUERY" },
			{ query: "(", regexp: true, code: "INVALID_REGEXP" },
		]) {
			let error: unknown;
			try {
				searchChunks(root, query, { scope: "all", regexp });
			} catch (thrown) {
				error = thrown;
			}
			expect(error).toBeInstanceOf(SearchError);
			expect(error).toHaveProperty("code", code);
		}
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

	it("legacy 元数据识别跨读取段的 CRLF 和无换行的已合入状态", () => {
		const readSize = 64 * 1024;
		const prefix = "version: v6.0\r# ";
		const mergedAt = "\rmerged_at: null";
		const padding = "x".repeat(readSize - 1 - Buffer.byteLength(prefix + mergedAt));
		const metadata = `${prefix}${padding}${mergedAt}\r\nphase: merged`;
		// CR 位于首段的末字节，LF 位于下一段首字节。
		expect(Buffer.from(metadata).subarray(readSize - 1, readSize + 1))
			.toEqual(Buffer.from("\r\n"));
		const root = makeProject((projDocs) => {
			writeFile(
				path.join(projDocs, "docs", "prd", "p.md"),
				"<!-- @id:[PRD]-portal -->\n## Baseline\nportal baseline\n",
			);
			writeFile(
				path.join(projDocs, "versions", "v6.0", "prd", "p.md"),
				"<!-- @id:[PRD]-portal -->\n## Merged\nportal merged workspace\n",
			);
			writeFile(path.join(projDocs, ".meta", "versions", "v6.0.yaml"), metadata);
		});
		const expected: SearchHit[] = [{
			chunkId: "[PRD]-portal",
			file: "docs/prd/p.md",
			heading: "Baseline",
			version: null,
			matches: [
				{ line: 1, text: "<!-- @id:[PRD]-portal -->" },
				{ line: 3, text: "portal baseline" },
			],
		}];
		expect(searchChunks(root, "portal", { scope: "baseline" })).toEqual(expected);
		expect(searchChunks(root, "portal", { scope: "all" })).toEqual(expected);
	});

	it("legacy 目录读取失败保留系统错误码和真实路径", () => {
		for (const { directory, scope } of [
			{ directory: ["docs", "fsd"], scope: "baseline" },
			{ directory: [".meta", "versions"], scope: "all" },
			{ directory: ["versions"], scope: "all" },
		] as const) {
			const root = makeProject(() => {});
			const blockedPath = path.join(root.root, ...directory);
			writeFile(blockedPath, "文件占用目录路径");
			expect(() => searchChunks(root, "portal", { scope })).toThrowError(
				expect.objectContaining({ code: "ENOTDIR", path: blockedPath }),
			);
		}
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
