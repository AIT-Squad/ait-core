import { afterEach, describe, expect, expectTypeOf, it } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parse, stringify } from "yaml";
import * as publicApi from "../src/index.js";
import type * as T from "../src/index.js";
import { encodeIndexedGraph } from "../src/doc-model/schemas.js";

// Every business call in this file enters through the public package surface.
// Raw fixture edits below are deliberate corruptions/historical data, never a
// substitute for the public PRD -> FSD -> TDD -> receipt -> merge workflow.
const { createCoreApi, dispatch } = publicApi;
const originalCwd = process.cwd();
const temporaryRoot = path.resolve(os.tmpdir());
const owned = new Set<string>();
function packageEntry(): string { return createRequire(import.meta.url).resolve("ait-core"); }
function packageUrl(): string { return pathToFileURL(packageEntry()).href; }
const VERSION = "v1.0";
const PRD = "[PRD]-public_api";
const FSD = "[FSD]-public_api";
const CHILD = "[FSD]-public_api-child";
const TDD = "[TDD]-public_api";
const TARGET = "src/generated.ts";
const digest = (value: string | Buffer): string => createHash("sha256").update(value).digest("hex");
const environmentKeys = ["HOME", "USERPROFILE", "XDG_CONFIG_HOME", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_COUNT", "GIT_TERMINAL_PROMPT", "GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_COMMON_DIR", "GIT_NAMESPACE", "GIT_CONFIG", "GIT_CONFIG_PARAMETERS", "GIT_AUTHOR_DATE", "GIT_COMMITTER_DATE", "GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL"];
const originalEnvironment = new Map(environmentKeys.map((key) => [key, process.env[key]]));
let fixtureHome: string | undefined;
function isolateEnvironment(): void {
  if (fixtureHome !== undefined) return;
  fixtureHome = fs.mkdtempSync(path.join(temporaryRoot, "ait-public-api-home-")); owned.add(fixtureHome);
  fs.writeFileSync(path.join(fixtureHome, "gitconfig"), "[user]\n\tname = API Test\n\temail = api@example.invalid\n[commit]\n\tgpgSign = false\n[tag]\n\tgpgSign = false\n", "utf8");
  for (const key of environmentKeys) delete process.env[key];
  Object.assign(process.env, { HOME: fixtureHome, USERPROFILE: fixtureHome, XDG_CONFIG_HOME: path.join(fixtureHome, "xdg"),
    GIT_CONFIG_GLOBAL: path.join(fixtureHome, "gitconfig"), GIT_CONFIG_SYSTEM: path.join(fixtureHome, "gitconfig"), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_COUNT: "0", GIT_TERMINAL_PROMPT: "0",
    GIT_AUTHOR_NAME: "API Test", GIT_AUTHOR_EMAIL: "api@example.invalid", GIT_COMMITTER_NAME: "API Test", GIT_COMMITTER_EMAIL: "api@example.invalid" });
}

function directory(): string {
  isolateEnvironment();
  const result = fs.mkdtempSync(path.join(temporaryRoot, "ait-public-api-"));
  owned.add(path.resolve(result));
  return result;
}

afterEach((context) => {
  process.chdir(originalCwd);
  for (const [key, value] of originalEnvironment) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  for (const root of owned) {
    const relative = path.relative(temporaryRoot, root);
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative)
        || !path.basename(root).startsWith("ait-public-api-")) {
      throw new Error(`Unsafe fixture cleanup: ${root}`);
    }
    if (context.task.result?.state === "fail") console.error(JSON.stringify({ publicApiFixture: root, retained: true }));
    else fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
  owned.clear();
  fixtureHome = undefined;
});

function noAdvice(value: unknown): void {
  if (value === null || typeof value !== "object") return;
  for (const [key, child] of Object.entries(value)) {
    expect(["next_action", "next_call", "required_next_call", "NextAction"]).not.toContain(key);
    noAdvice(child);
  }
}

function ok<Data extends object>(result: T.ApiResult<Data>): Data {
  noAdvice(result);
  expect(result.ok, JSON.stringify(result)).toBe(true);
  if (!result.ok) throw new Error(`${result.code}: ${result.error}`);
  return result.data;
}

function error(result: T.ApiResult<object>, code?: string): void {
  noAdvice(result);
  expect(result.ok, JSON.stringify(result)).toBe(false);
  if (result.ok) throw new Error("Expected an error envelope");
  expect(Object.keys(result).sort()).toEqual(result.details === undefined ? ["code", "error", "ok"] : ["code", "details", "error", "ok"]);
  if (result.code === "TRANSPORT_RESULT_UNKNOWN") expect(result).not.toHaveProperty("details");
  if (result.details !== undefined) {
    expect(Object.keys(result.details).sort()).toEqual(["effect", "issues", "retryable"]);
    expect(["none", "rolled_back", "partial"]).toContain(result.details.effect);
  }
  expect(result.error.length).toBeGreaterThan(0);
  expect(result.code.length).toBeGreaterThan(0);
  if (code !== undefined) expect(result.code).toBe(code);
}

function client(cwd: string, options?: T.CoreApiOptions): T.CoreApi {
  const previous = process.cwd();
  process.chdir(cwd);
  try { return createCoreApi(options); } finally { process.chdir(previous); }
}

function snapshot(cwd: string): Record<string, string> {
  const files: Record<string, string> = {};
  const visit = (folder: string): void => {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const absolute = path.join(folder, entry.name);
      const relative = path.relative(cwd, absolute).split(path.sep).join("/");
      if (entry.isDirectory()) { files[`${relative}/`] = "directory"; visit(absolute); }
      else files[relative] = `${fs.statSync(absolute).mtimeMs}:${digest(fs.readFileSync(absolute))}`;
    }
  };
  visit(cwd);
  return files;
}

function gitState(cwd: string): unknown[] {
  return [cwd, path.join(cwd, "project-docs")].map((root) => {
    const result = spawnSync("git", ["--no-optional-locks", "status", "--porcelain=v1", "--untracked-files=all"], {
      cwd: root, encoding: "utf8", windowsHide: true,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
    });
    if (result.error) throw result.error;
    return { status: result.status, stdout: result.stdout, stderr: result.stderr };
  });
}

async function unchanged(cwd: string, work: () => Promise<void>): Promise<void> {
  const git = gitState(cwd);
  const before = snapshot(cwd);
  await work();
  expect(snapshot(cwd)).toEqual(before);
  expect(gitState(cwd)).toEqual(git);
}

// The historical seed contains the original v1 index, graph and root documents.
function seedLegacyProject(cwd: string): void {
  const docs = path.join(cwd, "project-docs");
  for (const relative of ["docs/prd", "docs/fsd", "docs/tdd", ".meta/versions"]) {
    fs.mkdirSync(path.join(docs, relative), { recursive: true });
  }
  const roots = [
    { type: "fsd", id: "[FSD]-seed", title: "seed 功能分解根", body: "（根骨架：功能分解待补。）" },
    { type: "prd", id: "[PRD]-seed", title: "seed 产品 PRD", body: "（根骨架：产品需求待补。）" },
  ];
  const specs = roots.map(({ type, id, title, body }) => {
    const file = `${type}/${id}`;
    fs.writeFileSync(path.join(docs, "docs", `${file}.md`), `<!-- @id:${id} -->\n## ${title}\n\n${body}\n`);
    return { uri: `spec:${type}:baseline:${id}`, title, type, version: "baseline", chunk_id: id, file, metadata: { source: "baseline" } };
  });
  const chunks = specs.map(({ chunk_id: id, title: heading, file }) => ({ id, heading, file, level: 2, summary: null, metadata: {} }));
  const edges = [{ src: "spec:prd:baseline:[PRD]-seed", dst: "spec:fsd:baseline:[FSD]-seed", rel: "derives",
    weight: 1, metadata: { source: "new-model-cli" } }];
  const updated = "2026-01-01T00:00:00.000Z";
  fs.writeFileSync(path.join(docs, ".meta/chunks-index.yaml"), stringify({ version: 1, scope: "global", updated, chunks }));
  fs.writeFileSync(path.join(docs, ".meta/specgraph.yaml"), stringify({ version: 1, updated, specs, edges }));
}

interface Fixture { cwd: string; core: T.CoreApi }
async function fixture(options?: T.CoreApiOptions): Promise<Fixture> {
  const cwd = directory();
  seedLegacyProject(cwd);
  const core = client(cwd, options);
  expect(ok(await core.project.init({ name: "seed" }))).toMatchObject({
    status: "existing", project_model: "legacy-v019", specification_state: "populated", chunks: 2, specs: 2,
  });
  return { cwd, core };
}

const prdContent = [
  `<!-- @id:${PRD} -->`, "## 公共接口产品", "正文来源标记：雪 🧪 é。",
  `<!-- @id:${PRD}:generate -->`, "## 生成需求",
  "**用户故事:** 作为开发者，我希望通过公共接口生成制品，以便完成可核验交付。",
  "#### 验收标准", "1. WHEN 交付完成 THEN 系统 SHALL 返回完整规格和可核验回执。",
].join("\n");
const fsdContent = [
  `<!-- @id:${FSD} -->`, "## 公共接口功能", "功能根完整正文。",
  `<!-- @id:${FSD}:entry -->`, "## 文件交付", "```yaml",
  `derives: ["${PRD}:generate"]`, "depends_on: [dependency]", "```", "交付唯一文件。",
  `<!-- @id:${FSD}:dependency -->`, "## 依赖能力", "依赖完整契约：Unicode 雪 🧪 é。",
  `<!-- @id:${FSD}:branch -->`, "## 分解能力", "允许递归规格。",
  `<!-- @id:${FSD}:TEST -->`, "## 功能验收", "公共接口集成验收。",
].join("\n");
const childContent = [
  `<!-- @id:${CHILD} -->`, "## 子功能", "完整子树。",
  `<!-- @id:${CHILD}:leaf -->`, "## 子叶", "```yaml", "depends_on: [dependency]", "```", "子功能契约。",
  `<!-- @id:${CHILD}:dependency -->`, "## 子树依赖", "子树依赖契约。",
  `<!-- @id:${CHILD}:TEST -->`, "## 子树验收", "子树验收契约。",
].join("\n");
const tddContent = [
  `<!-- @id:${TDD} -->`, "## 文件级实现", "```yaml", `target_file: ${TARGET}`, "```",
  "实现 export const generated = '雪 🧪 é';，只写目标文件。", "完整规格结束标记。",
].join("\n");

async function writeDocument(core: T.CoreApi, layer: "prd" | "fsd" | "tdd", input: T.LegacyDocumentInput): Promise<void> {
  const { content, ...intent } = input;
  const discussion = ok(await (layer === "prd" ? core.prd.create(intent) : core[layer].create(intent)));
  expect(discussion.mode).toBe("discussion-context");
  if (discussion.mode !== "discussion-context") throw new Error("Expected discussion context");
  expect(discussion.background).toBeTypeOf("string");
  expect(discussion.context_token.length).toBeGreaterThan(0);
  const submitted = { ...intent, content: content ?? "", contextToken: discussion.context_token };
  expect(ok(await (layer === "prd" ? core.prd.create(submitted) : core[layer].create(submitted))).mode).toBe("written");
}

async function specification(core: T.CoreApi, recursive = false): Promise<void> {
  ok(await core.version.create({ version: VERSION }));
  await writeDocument(core, "prd", { id: PRD, content: prdContent });
  expect(ok(await core.prd.confirm()).phase).toBe("prd-confirm");
  await writeDocument(core, "fsd", { id: FSD, parent: PRD, content: fsdContent });
  if (recursive) {
    const intent = { parentSplit: `${FSD}:branch`, childRootId: CHILD };
    const context = ok(await core.fsd.decompose(intent));
    if (context.mode !== "discussion-context") throw new Error("Expected decomposition context");
    const result = ok(await core.fsd.decompose({ ...intent, content: childContent, contextToken: context.context_token }));
    expect(result.mode).toBe("written");
  }
  expect(ok(await core.fsd.confirm()).phase).toBe("fsd-confirm");
  await writeDocument(core, "tdd", { id: TDD, parent: recursive ? `${CHILD}:leaf` : `${FSD}:entry`, content: tddContent });
  expect(ok(await core.tdd.confirm()).phase).toBe("tdd-confirm");
}

function generate(cwd: string, content = "export const generated = '雪 🧪 é';\n"): string {
  const target = path.join(cwd, TARGET);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
  return digest(fs.readFileSync(target));
}

async function delivered(f: Fixture): Promise<T.MemoryDelivery> {
  const delivery = ok(await f.core.delivery.prepare({ tddRootId: TDD }));
  expect(delivery.bytes).toBe(Buffer.byteLength(delivery.content, "utf8"));
  expect(delivery.sha256).toBe(digest(delivery.content));
  expect(delivery).not.toHaveProperty("bundle_path");
  const hash = generate(f.cwd);
  expect(ok(await f.core.generation.registerReceipt({ generationToken: delivery.generation_token })).artifact_sha256).toBe(hash);
  return delivery;
}

async function cli(cwd: string, argv: string[]): Promise<T.CliDispatchResult> {
  const previous = process.cwd();
  process.chdir(cwd);
  try { return await dispatch(argv); } finally { process.chdir(previous); }
}

function command(cwd: string, args: string[], timeoutMs = 90_000, environment: NodeJS.ProcessEnv = process.env): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { cwd, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
      env: { ...environment, GIT_AUTHOR_NAME: "API Test", GIT_AUTHOR_EMAIL: "api@example.invalid",
        GIT_COMMITTER_NAME: "API Test", GIT_COMMITTER_EMAIL: "api@example.invalid" } });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let failure: Error | undefined;
    const timeout = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, timeoutMs);
    child.stdout.setEncoding("utf8"); child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.on("data", (chunk: string) => { stderr += chunk; });
    const onError = (error: Error): void => { failure = error; };
    child.once("error", onError);
    // close is also emitted after a spawn error and after both pipes drain.
    child.once("close", (status) => {
      clearTimeout(timeout); child.removeListener("error", onError);
      if (timedOut) reject(new Error(`Node fixture timed out after ${timeoutMs}ms\n${stderr}`));
      else if (failure !== undefined) reject(failure);
      else resolve({ status, stdout, stderr });
    });
  });
}

async function node(cwd: string, source: string, timeoutMs = 90_000, environment: NodeJS.ProcessEnv = process.env): Promise<unknown> {
  const script = path.join(cwd, `driver-${createHash("sha256").update(source).digest("hex").slice(0, 12)}.mjs`);
  fs.writeFileSync(script, [
    'import assert from "node:assert/strict";', 'import fs from "node:fs";', 'import path from "node:path";',
    'import { createHash } from "node:crypto";', `const entry = ${JSON.stringify(packageUrl())};`,
    source,
  ].join("\n"));
  const result = await command(cwd, [script], timeoutMs, environment);
  expect(result.status, `${result.stderr}\n${result.stdout}`).toBe(0);
  expect(result.stderr).toBe("");
  // Extra library/progress/subprocess output makes this parse fail.
  return JSON.parse(result.stdout) as unknown;
}

describe("legacy compatibility and stable public contracts", () => {
  it("exports only the two runtime entries and retains precise public types", () => {
    expect(Object.keys(publicApi).sort()).toEqual(["createCoreApi", "dispatch"]);
    const core = client(directory());
    expectTypeOf(core).toEqualTypeOf<T.CoreApi>();
    expectTypeOf(core.project.documentVersion).returns.toEqualTypeOf<T.R<T.DocumentVersionResult>>();
    expectTypeOf(core.project.init).returns.toEqualTypeOf<T.R<T.InitResponse>>();
    expectTypeOf(core.project.clone).returns.toEqualTypeOf<T.R<T.CloneResult>>();
    expectTypeOf(core.project.getRepositories).returns.toEqualTypeOf<T.R<T.RepositoriesResult>>();
    expectTypeOf(core.project.setRepositories).returns.toEqualTypeOf<T.R<T.RepositoriesResult>>();
    expectTypeOf(core.version.create).returns.toEqualTypeOf<T.R<T.VersionCreateResult>>();
    expectTypeOf(core.version.commit).returns.toEqualTypeOf<T.R<T.VersionCommitResult>>();
    expectTypeOf(core.version.status).returns.toEqualTypeOf<T.R<T.VersionStatus>>();
    expectTypeOf(core.version.confirm).returns.toEqualTypeOf<T.R<T.VersionConfirmResult>>();
    expectTypeOf(core.version.merge).returns.toEqualTypeOf<T.R<T.VersionMergeResult>>();
    const executeRevert: (input: T.VersionRevertInput & { preview?: false }) => T.R<T.VersionRevertResult> = core.version.revert;
    expectTypeOf(executeRevert).returns.toEqualTypeOf<T.R<T.VersionRevertResult>>();
    expectTypeOf(core.version.backfillTags).returns.toEqualTypeOf<T.R<T.BackfillTagsResult>>();
    expectTypeOf(core.version.list).returns.toEqualTypeOf<T.R<T.VersionListResult>>();
    const inspectVersion: (input: T.InspectVersionInput) => T.R<T.VersionInspection & T.EvolutionInspection> = core.version.inspect;
    expectTypeOf(inspectVersion).returns.toEqualTypeOf<T.R<T.VersionInspection & T.EvolutionInspection>>();
    for (const layer of [core.prd, core.fsd, core.tdd]) {
      expectTypeOf(layer.revert).returns.toEqualTypeOf<T.R<T.LayerRevertResult>>();
    }
    expectTypeOf(core.prd.confirm).returns.toEqualTypeOf<T.R<T.LayerConfirmResult>>();
    expectTypeOf(core.tdd.confirm).returns.toEqualTypeOf<T.R<T.LayerConfirmResult>>();
    const confirmFsd: (input?: { reviewContext?: false; review?: T.InterfaceReviewSubmission }) => T.R<T.LayerConfirmResult> = core.fsd.confirm;
    expectTypeOf(confirmFsd).returns.toEqualTypeOf<T.R<T.LayerConfirmResult>>();
    expectTypeOf<T.LayerConfirmResult["confirmed_batches"]>().toEqualTypeOf<string[] | undefined>();
    expectTypeOf<T.EvolutionContext["upstream_changes"]>().toEqualTypeOf<Array<{
      batch_id: string; source_id: string; source_revision: string; revision: string;
      target_ids: string[]; reasons: string[]; before: string | null; after: string | null;
    }> | undefined>();
    expectTypeOf(core.graph.query).returns.toEqualTypeOf<T.R<T.DepsResult>>();
    expectTypeOf(core.graph.impact).returns.toEqualTypeOf<T.R<T.ImpactResult>>();
    expectTypeOf(core.graph.sync).returns.toEqualTypeOf<T.R<T.SpecGraph>>();
    const exportCurrent: (input?: T.GraphExportInput & { includePendingOrigins?: false }) => T.R<T.SpecGraph> = core.graph.export;
    const exportSelected: (input: T.GraphExportInput) => T.R<T.GraphExportResult> = core.graph.export;
    expectTypeOf(exportCurrent).returns.toEqualTypeOf<T.R<T.SpecGraph>>();
    expectTypeOf(exportSelected).returns.toEqualTypeOf<T.R<T.GraphExportResult>>();
    expectTypeOf(core.graph.validateNewModel).returns.toEqualTypeOf<T.R<T.ValidationReport>>();
    expectTypeOf(core.search.query).returns.toEqualTypeOf<T.R<T.SearchResult>>();
    expectTypeOf(core.search.baselineSummary).returns.toEqualTypeOf<T.R<T.BaselineSummary>>();
    expectTypeOf(core.search.baselineStats).returns.toEqualTypeOf<T.R<T.BaselineStats>>();
    expectTypeOf(core.state.get).returns.toEqualTypeOf<T.R<T.StatePanel>>();
    expectTypeOf(core.state.render).returns.toEqualTypeOf<T.R<T.MarkdownState>>();
    expectTypeOf(core.state.save).returns.toEqualTypeOf<T.R<T.StateSaveResult>>();
    expectTypeOf(core.index.rebuild).returns.toEqualTypeOf<T.R<T.BaselineIndex>>();
    expectTypeOf(core.acceptance.set).returns.toEqualTypeOf<T.R<T.AcceptanceConfigResult>>();
    expectTypeOf(core.acceptance.show).returns.toEqualTypeOf<T.R<T.AcceptanceConfigResult>>();
    expectTypeOf(core.acceptance.run).returns.toEqualTypeOf<T.R<T.AcceptanceResult>>();
    expectTypeOf(core.publish.push).returns.toEqualTypeOf<T.R<T.PushReport>>();
    expectTypeOf(core.session.get).returns.toEqualTypeOf<T.R<T.SessionContext>>();
    const writeReceipt: (input: T.GenerationReceiptInput & { artifactAction?: never }) => T.R<T.GenerationReceipt> = core.generation.registerReceipt;
    expectTypeOf(writeReceipt).returns.toEqualTypeOf<T.R<T.GenerationReceipt>>();
    expectTypeOf(core.generation.verifyReceipts).returns.toEqualTypeOf<T.R<T.GenerationVerification>>();
    const generationStatus: (input: T.GenerationStatusInput) => T.R<T.GenerationStatus> = core.generation.status;
    expectTypeOf(generationStatus).returns.toEqualTypeOf<T.R<T.GenerationStatus>>();
    const generationStatusByRoot: (input: T.GenerationStatusInput & { tddRootId: string }) => T.R<T.TddRootGenerationStatus> = core.generation.status;
    expectTypeOf(generationStatusByRoot).returns.toEqualTypeOf<T.R<T.TddRootGenerationStatus>>();
    expectTypeOf(core.governance.getPolicy).returns.toEqualTypeOf<T.R<T.EffectiveGovernancePolicy>>();
    expectTypeOf(core.guard.evaluate).returns.toEqualTypeOf<T.ApiResult<T.GuardDecision>>();
    // Compile-only consumers also lock overload narrowing and forbidden inputs.
    const compileOnly = (): void => {
      const analysis = { protocol: "spec-evolution/1", kind: "analyze" } as const;
      const prdAnalysis = { ...analysis, userRequest: "Review the existing requirement" };
      const contentMode: "inline" | "references" = Math.random() > 0.5 ? "inline" : "references";
      const decomposition = { parentSplit: FSD + ":branch", childRootId: CHILD };
      expectTypeOf(core.prd.create({ id: PRD })).toEqualTypeOf<T.R<T.DocumentResult>>();
      expectTypeOf(core.prd.create({ id: PRD, evolution: { ...prdAnalysis, contentMode: "inline" } })).toEqualTypeOf<T.R<T.DocumentResult>>();
      expectTypeOf(core.prd.create({ id: PRD, evolution: { ...prdAnalysis, contentMode: "references" } })).toEqualTypeOf<T.R<T.ReferencedDiscussion>>();
      expectTypeOf(core.prd.create({ id: PRD, evolution: { ...prdAnalysis, contentMode } })).toEqualTypeOf<T.R<T.DocumentResult | T.ReferencedDiscussion>>();
      for (const [layer, id] of [[core.fsd, FSD], [core.tdd, TDD]] as const) {
        expectTypeOf(layer.create({ id, evolution: analysis })).toEqualTypeOf<T.R<T.DocumentResult>>();
        expectTypeOf(layer.create({ id, evolution: { ...analysis, contentMode: "inline" } })).toEqualTypeOf<T.R<T.DocumentResult>>();
        expectTypeOf(layer.create({ id, evolution: { ...analysis, contentMode: "references" } })).toEqualTypeOf<T.R<T.ReferencedDiscussion>>();
        expectTypeOf(layer.create({ id, evolution: { ...analysis, contentMode } })).toEqualTypeOf<T.R<T.DocumentResult | T.ReferencedDiscussion>>();
      }
      expectTypeOf(core.fsd.decompose(decomposition)).toEqualTypeOf<T.R<T.DecomposeResult>>();
      expectTypeOf(core.fsd.decompose({ ...decomposition, evolution: { ...analysis, contentMode: "inline" } })).toEqualTypeOf<T.R<T.DecomposeResult>>();
      expectTypeOf(core.fsd.decompose({ ...decomposition, evolution: { ...analysis, contentMode: "references" } })).toEqualTypeOf<T.R<T.ReferencedDiscussion>>();
      expectTypeOf(core.fsd.decompose({ ...decomposition, evolution: { ...analysis, contentMode } })).toEqualTypeOf<T.R<T.DecomposeResult | T.ReferencedDiscussion>>();
      // @ts-expect-error Only analysis selects the discussion representation.
      core.fsd.create({ id: FSD, contextToken: "opaque", evolution: { protocol: "spec-evolution/1", kind: "apply", decisions: [], graph: {} as T.GraphChanges, contentMode: "references" } });
      expectTypeOf(core.graph.export()).toEqualTypeOf<T.R<T.SpecGraph>>();
      expectTypeOf(core.graph.export({ version: VERSION, includePendingOrigins: false })).toEqualTypeOf<T.R<T.SpecGraph>>();
      expectTypeOf(core.graph.export({ version: VERSION, includePendingOrigins: true })).toEqualTypeOf<T.R<T.GraphExportResult>>();
      const dynamic: T.GraphExportInput = { includePendingOrigins: Math.random() > 0.5 };
      expectTypeOf(core.graph.export(dynamic)).toEqualTypeOf<T.R<T.GraphExportResult>>();
      const rootDelivery = core.delivery.prepare({ tddRootId: TDD });
      expectTypeOf(rootDelivery).toEqualTypeOf<T.R<T.TddRootDelivery<T.MemoryDelivery>>>();
      expectTypeOf(core.delivery.prepare({ tddRootId: TDD, output: "memory" })).toEqualTypeOf<T.R<T.TddRootDelivery<T.MemoryDelivery>>>();
      expectTypeOf(core.delivery.prepare({ tddRootId: TDD, output: "file" })).toEqualTypeOf<T.R<T.TddRootDelivery<T.DeliveryPointer>>>();
      expectTypeOf(core.delivery.prepare({ tddRootId: TDD, artifactAction: "delete" })).toEqualTypeOf<T.R<T.TddRootDelivery<T.DeletionMemory>>>();
      expectTypeOf(core.delivery.prepare({ tddRootId: TDD, artifactAction: "delete", output: "file" })).toEqualTypeOf<T.R<T.TddRootDelivery<T.DeletionPointer>>>();
      void rootDelivery.then((delivery) => {
        if (delivery.ok) {
          const receipt = core.generation.registerReceipt({ generationToken: delivery.data.generation_token });
          expectTypeOf(receipt).toEqualTypeOf<T.R<T.GenerationReceipt & { tdd_root: string }>>();
        }
      });
      for (const ownerChunkId of [TDD, `${FSD}:TEST`, `${TDD}:TEST`]) {
        expectTypeOf(core.delivery.prepare({ ownerChunkId })).toEqualTypeOf<T.R<T.MemoryDelivery>>();
        expectTypeOf(core.delivery.prepare({ ownerChunkId, output: "file" })).toEqualTypeOf<T.R<T.DeliveryPointer>>();
      }
      expectTypeOf(core.generation.status({ version: VERSION, tddRootId: TDD })).toEqualTypeOf<T.R<T.TddRootGenerationStatus>>();
      expectTypeOf(core.generation.status({ version: VERSION, ownerChunkId: `${FSD}:TEST` })).toEqualTypeOf<T.R<T.GenerationStatus>>();
      expectTypeOf<T.GenerationReceipt["tdd_root"]>().toEqualTypeOf<string | undefined>();
      expectTypeOf<T.GenerationVerification["findings"][number]["owner_kind"]>().toEqualTypeOf<"tdd-root" | "fsd-test" | "tdd-test" | undefined>();
      expectTypeOf(core.version.revert({ version: VERSION, preview: true, rollback: { kind: "artifacts", ownerChunkIds: [`${TDD}:TEST`] } })).toEqualTypeOf<T.R<T.RollbackPreview>>();
      // @ts-expect-error The prepare selectors are mutually exclusive.
      core.delivery.prepare({ tddRootId: TDD, ownerChunkId: `${TDD}:TEST` });
      // @ts-expect-error Status accepts at most one selector.
      core.generation.status({ version: VERSION, tddRootId: TDD, ownerChunkId: `${TDD}:TEST` });
      // @ts-expect-error An artifact rollback accepts exactly one list of selectors.
      core.version.revert({ version: VERSION, preview: true, rollback: { kind: "artifacts", tddRootIds: [TDD], ownerChunkIds: [`${TDD}:TEST`] } });
      expectTypeOf(core.version.inspect({ version: VERSION })).toEqualTypeOf<T.R<T.VersionInspection & T.EvolutionInspection>>();
      // @ts-expect-error Inspection has no recovery lookup overload.
      core.version.inspect({ version: VERSION, recoveryId: "retired" });
      // @ts-expect-error Final confirmation has no public mutation identity.
      core.version.confirm({ version: VERSION, mutationId: "retired" });
      // @ts-expect-error Layer rework does not select a checkpoint.
      core.tdd.revert({ checkpoint: "retired" });
      expectTypeOf(core.fsd.confirm({ reviewContext: true })).toEqualTypeOf<T.R<T.InterfaceReviewContext>>();
      expectTypeOf(core.generation.registerReceipt({ generationToken: "opaque", artifactAction: "delete" })).toEqualTypeOf<T.R<T.DeletionReceipt>>();
      // @ts-expect-error cwd is captured, never supplied as an option.
      createCoreApi({ cwd: "/another-project" });
      // @ts-expect-error Cancellation is not a public protocol.
      createCoreApi({ signal: new AbortController().signal });
      // @ts-expect-error Cancellation is not a method argument either.
      core.version.confirm({ version: VERSION, cancel: true });
      // @ts-expect-error Old directions have no compatibility alias.
      core.graph.query({ target: FSD, direction: "from" });
      // @ts-expect-error CLI presentation is not a summary API input.
      core.search.baselineSummary({ format: "yaml" });
      // @ts-expect-error PRD has no parent.
      core.prd.create({ id: PRD, parent: FSD });
      // @ts-expect-error Decomposition has exactly one child identity.
      core.fsd.decompose({ parentSplit: `${FSD}:branch`, childRootId: CHILD, id: CHILD });
      // @ts-expect-error Consumers cannot supply artifact hashes.
      core.generation.registerReceipt({ generationToken: "token", artifact_sha256: "fake" });
      // @ts-expect-error Internal token issuance is not public.
      core.generation.issueToken({});
      // @ts-expect-error Memory delivery does not require a second read API.
      core.delivery.read({});
      // @ts-expect-error Origin resolution belongs only to an apply with originId.
      core.fsd.create({ id: FSD, evolution: { protocol: "spec-evolution/1", kind: "analyze", originId: "po-source", originResolution: { action: "retain" } } });
      // @ts-expect-error Origin apply cannot omit its resolution.
      core.tdd.create({ id: TDD, contextToken: "opaque", evolution: { protocol: "spec-evolution/1", kind: "apply", originId: "po-source", decisions: [], graph: {} as T.GraphChanges } });
      // @ts-expect-error PRD cannot select a lower-layer origin.
      core.prd.create({ id: PRD, evolution: { protocol: "spec-evolution/1", kind: "analyze", userRequest: "original", originId: "po-source" } });
      // @ts-expect-error Graph-only flags cannot alter state input.
      core.state.get({ version: VERSION, includePendingOrigins: true });
    };
    expect(compileOnly).toBeTypeOf("function");
  });

  it("imports and constructs clients without filesystem or worker activity in an independent Node host", async () => {
    expect(await node(directory(), `
      const { default: threads } = await import("node:worker_threads");
      const { syncBuiltinESMExports } = await import("node:module");
      const calls = [];
      const saved = [];
      let loaderDepth = 0;
      for (const [object, keys] of [[fs, ["readFileSync", "writeFileSync", "existsSync", "statSync", "readdirSync", "mkdirSync", "openSync", "readFile", "writeFile", "stat", "readdir", "mkdir"]],
                                   [fs.promises, ["readFile", "writeFile", "stat", "readdir", "mkdir", "open"]]]) {
        for (const key of keys) {
          const original = object[key];
          saved.push([object, key, original]);
          object[key] = function (...args) {
            // Node must read module source to import it. Only that loader IO is
            // exempt; an API/module initializer's direct filesystem call fails.
            const caller = new Error().stack.split("\\n").slice(2)
              .find(line => !line.includes("node:fs:") && !line.includes("node:internal/fs/"));
            if (loaderDepth > 0 || caller?.includes("node:internal/modules/")) {
              loaderDepth++;
              try { return original.apply(this, args); } finally { loaderDepth--; }
            }
            calls.push(key); throw new Error("Unexpected import/client IO: " + key);
          };
        }
      }
      const OriginalWorker = threads.Worker;
      threads.Worker = class { constructor() { calls.push("Worker"); throw new Error("Unexpected worker startup"); } };
      syncBuiltinESMExports();
      try {
        const api = await import(entry);
        assert.deepEqual(Object.keys(api).sort(), ["createCoreApi", "dispatch"]);
        api.createCoreApi();
        api.createCoreApi({ onProgress() { throw new Error("must not be called"); } });
        assert.deepEqual(calls, []);
      } finally {
        for (const [object, key, value] of saved) object[key] = value;
        threads.Worker = OriginalWorker;
        syncBuiltinESMExports();
      }
      assert.equal(fs.existsSync("project-docs"), false);
      process.stdout.write(JSON.stringify({ calls }));
    `)).toEqual({ calls: [] });
  }, 30_000);

  it("binds cwd at construction, supports blank checks, and keeps the guard synchronous", async () => {
    const first = directory();
    const second = directory();
    const core = client(first);
    process.chdir(second);
    const before = snapshot(first);
    expect(ok(await core.project.documentVersion())).toEqual({ version: "unversioned" });
    error(await core.project.init({ check: true, refreshWrapper: true }), "USAGE_ERROR");
    expect(ok(await core.project.init({ check: true }))).toMatchObject({ ok: false });
    expect(snapshot(first)).toEqual(before);
    const guarded = core.guard.evaluate({ toolName: "write", input: { path: "project-docs/.meta/config.yaml" } });
    expect(guarded).not.toBeInstanceOf(Promise);
    expect(ok(guarded).decision).toBe("block");
    expect(ok(core.guard.evaluate({ toolName: "write", input: { path: "src/file.ts" } })).decision).toBe("allow");
    ok(await core.project.init({ name: "bound" }));
    expect(fs.existsSync(path.join(first, "project-docs"))).toBe(true);
    expect(fs.existsSync(path.join(second, "project-docs"))).toBe(false);
    expect(process.cwd()).toBe(second);
    expect(ok(await core.session.get())).toMatchObject({ project_root: first, active_version: null, phase: null });
    error(await core.state.get(), "NO_VERSION");
    expect(ok(await core.index.rebuild()).chunks.length).toBe(0);
    expect(ok(await core.graph.sync()).specs.length).toBe(0);
  }, 30_000);

  it("validates every grouped method at runtime and rejects cancellation before writes", async () => {
    const f = await fixture();
    await unchanged(f.cwd, async () => {
      for (const [groupName, group] of Object.entries(f.core)) {
        for (const [methodName, method] of Object.entries(group)) {
          expect(method, `${groupName}.${methodName}`).toBeTypeOf("function");
          const invoke = method as (input: unknown) => T.ApiResult<object> | T.R<object>;
          const result = invoke({ cancel: true });
          if (groupName !== "guard") expect(result).toBeInstanceOf(Promise);
          error(await result, "USAGE_ERROR");
        }
      }
      const invoke = f.core.graph.query as (input: unknown) => T.R<object>;
      for (const input of [null, [], "target", { target: FSD, direction: "from" }, { target: FSD, direction: "to" },
        { target: FSD, rels: ["implements"] }, { target: FSD, signal: null }, { target: FSD, abortSignal: null }]) {
        error(await invoke(input), "USAGE_ERROR");
      }
      error(await f.core.search.query({ query: "[", regexp: true }), "USAGE_ERROR");
      const exportGraph = f.core.graph.export as (input: unknown) => T.R<object>;
      for (const input of [{ includePendingOrigins: "true" }, { includePendingOrigins: null }, { includePendingOrigins: true, unknownFlag: true }]) {
        error(await exportGraph(input), "USAGE_ERROR");
      }
      const lower = f.core.fsd.create as (input: unknown) => T.R<object>;
      const original = "po-" + "a".repeat(64), changes = { nodes: { set: [], remove: [] }, add: [], remove: [], artifacts: { set: [], remove: [] },
        tests: { set: [], remove: [] }, interfaces: { set: [], remove: [] }, uses: { set: [], remove: [] } };
      const analyze = { protocol: "spec-evolution/1", kind: "analyze", originId: original };
      const apply = { protocol: "spec-evolution/1", kind: "apply", decisions: [], graph: changes };
      for (const evolution of [{ ...analyze, originResolution: { action: "retain" } }, { ...analyze, unsupported: true },
        { ...analyze, contentMode: "compact" }, { ...analyze, contentMode: null }, { ...apply, contentMode: "inline" },
        { ...apply, originId: original }, { ...apply, originResolution: { action: "delete" } },
        { ...apply, originId: original, originResolution: { action: "retain", unsupported: true } }]) {
        error(await lower({ id: FSD, ...(evolution.kind === "apply" ? { contextToken: "opaque" } : {}), evolution }), "USAGE_ERROR");
      }
      for (const [method, input] of [
        [f.core.version.inspect, { version: VERSION, recoveryId: "retired" }],
        [f.core.version.confirm, { version: VERSION, mutationId: "retired" }],
        [f.core.version.merge, { version: VERSION, mutationId: "retired" }],
        [f.core.tdd.revert, { checkpoint: "retired" }],
        [f.core.fsd.create, { id: FSD, contextToken: "opaque", evolution: { ...apply, mutationId: "retired" } }],
        [f.core.fsd.create, { id: FSD, evolution: { protocol: "spec-evolution/1", kind: "analyze", upstream_changes: [] } }],
        [f.core.fsd.confirm, { confirmed_batches: [] }],
        [f.core.delivery.prepare, { tddRootId: TDD, contentMode: "compact" }],
        [f.core.version.confirm, { version: VERSION, acceptance: { ran: true, passed: true, exitCode: 0 } }],
        [f.core.acceptance.set, { command: "never executed", plan: { protocol: "spec-evolution/1", version: VERSION, mutationId: "retired", runs: [] } }],
      ] as const) error(await (method as (input: unknown) => T.R<object>)(input), "USAGE_ERROR");
      const createPrd = f.core.prd.create as (input: unknown) => T.R<object>;
      error(await createPrd({ id: PRD, evolution: { ...analyze, userRequest: "PRD cannot select lower source" } }), "USAGE_ERROR");
      error(await cli(f.cwd, ["search", "[", "--regexp"]), "USAGE_ERROR");
      const create = createCoreApi as (input: unknown) => T.CoreApi;
      for (const input of [{ signal: null }, { cancel: true }, { cwd: f.cwd }, { onProgress: true }]) {
        expect(() => create(input)).toThrowError(expect.objectContaining({ code: "USAGE_ERROR" }));
      }
    });
  }, 60_000);

  it("completes a legacy-compatible Node-only workflow with full memory delivery, real generation, receipts and readable history", async () => {
    const cwd = directory();
    seedLegacyProject(cwd);
    const result = await node(cwd, `
      const { createCoreApi } = await import(entry);
      const core = createCoreApi();
      const noAdvice = (item) => {
        if (!item || typeof item !== "object") return;
        for (const [key, value] of Object.entries(item)) {
          assert.ok(!["next_action", "next_call", "required_next_call", "NextAction"].includes(key));
          noAdvice(value);
        }
      };
      const value = (result) => {
        noAdvice(result);
        assert.equal(result.ok, true, JSON.stringify(result));
        return result.data;
      };
      const text = ${JSON.stringify({ prd: prdContent, fsd: fsdContent, tdd: tddContent })};
      const ids = ${JSON.stringify({ prd: PRD, fsd: FSD, tdd: TDD })};
      const version = ${JSON.stringify(VERSION)};
      const baselineFiles = ["chunks-index.yaml", "specgraph.yaml"].map(file => path.join("project-docs", ".meta", file));
      const baseline = baselineFiles.map(file => fs.readFileSync(file));
      const before = value(await core.project.init({ check: true }));
      assert.equal(before.ok, false);
      assert.equal(before.project_model, "legacy-v019");
      const initialized = value(await core.project.init({ name: "seed" }));
      assert.equal(initialized.status, "existing");
      assert.equal(initialized.project_model, "legacy-v019");
      assert.equal(initialized.specification_state, "populated");
      assert.deepEqual(baselineFiles.map(file => fs.readFileSync(file)), baseline);
      assert.deepEqual(value(await core.project.init({ check: true })), {
        ok: true, missing: [], project_model: "legacy-v019", specification_state: "populated",
      });
      assert.deepEqual(value(await core.search.baselineSummary()).items.map(item => item.id), ["[FSD]-seed", "[PRD]-seed"]);
      value(await core.version.create({ version }));
      for (const layer of ["prd", "fsd", "tdd"]) {
        const intent = { id: ids[layer], ...(layer === "fsd" ? { parent: ids.prd } : layer === "tdd" ? { parent: ids.fsd + ":entry" } : {}) };
        const discussion = value(await core[layer].create(intent));
        assert.equal(discussion.mode, "discussion-context");
        assert.equal(value(await core[layer].create({ ...intent, content: text[layer], contextToken: discussion.context_token })).mode, "written");
        value(await core[layer].confirm());
      }
      const blockedTemporaryDirectory = path.resolve("temporary-directory-is-a-file");
      fs.writeFileSync(blockedTemporaryDirectory, "not a directory");
      const temporaryEnvironment = Object.fromEntries(["TMP", "TEMP", "TMPDIR"].map(key => [key, process.env[key]]));
      for (const key of ["TMP", "TEMP", "TMPDIR"]) process.env[key] = blockedTemporaryDirectory;
      const delivery = value(await core.delivery.prepare({ tddRootId: ids.tdd }));
      for (const [key, previous] of Object.entries(temporaryEnvironment)) {
        if (previous === undefined) delete process.env[key]; else process.env[key] = previous;
      }
      assert.equal(delivery.target_state, "absent");
      assert.equal(Object.hasOwn(delivery, "bundle_path"), false);
      assert.equal(delivery.bytes, Buffer.byteLength(delivery.content, "utf8"));
      assert.equal(delivery.sha256, createHash("sha256").update(delivery.content).digest("hex"));
      for (const fragment of ["完整规格结束标记。", "依赖完整契约：Unicode 雪 🧪 é。", "正文来源标记：雪 🧪 é。"])
        assert.ok(delivery.content.includes(fragment), fragment);
      assert.equal(delivery.target_file, ${JSON.stringify(TARGET)});
      // This is the host's stand-in generator, consuming the full returned text.
      const generateFromDelivery = (input) => {
        assert.ok(input.content.includes("export const generated"));
        const destination = path.resolve(input.target_file);
        fs.mkdirSync(path.dirname(destination), { recursive: true });
        fs.writeFileSync(destination, "export const generated = '雪 🧪 é';\\n");
      };
      generateFromDelivery(delivery);
      const receipt = value(await core.generation.registerReceipt({ generationToken: delivery.generation_token }));
      assert.equal(receipt.artifact_sha256, createHash("sha256").update(fs.readFileSync(delivery.target_file)).digest("hex"));
      assert.deepEqual(value(await core.generation.registerReceipt({ generationToken: delivery.generation_token })), receipt);
      assert.deepEqual(value(await core.generation.verifyReceipts({ version })).findings, []);
      const confirmed = value(await core.version.confirm({ version }));
      assert.equal(confirmed.passed, true);
      assert.equal(value(await core.version.inspect({ version })).confirmation.state, "valid");
      value(await core.version.merge({ version }));
      const inspection = value(await core.version.inspect({ version }));
      assert.equal(inspection.confirmation.state, "not_applicable");
      const history = value(await core.version.list()).versions;
      assert.deepEqual(history.map(item => item.version), [version]);
      assert.equal(history[0].merged, true);
      assert.equal(history[0].based_on, null);
      assert.equal(value(await core.session.get()).active_version, null);
      assert.equal(value(await core.state.get({ version })).merged, true);
      assert.ok(value(await core.search.baselineSummary({ scope: "tdd" })).items.some(item => item.id === ids.tdd));
      assert.ok(value(await core.search.query({ query: "完整规格结束标记" })).count > 0);
      process.stdout.write(JSON.stringify({ merged: history[0].merged, target: delivery.target_file, mode: "memory" }));
    `);
    expect(result).toEqual({ merged: true, target: TARGET, mode: "memory" });
  }, 90_000);

  it("keeps phase and context gates, and exposes layer reverts and explicit version reverts", async () => {
    const { cwd, core } = await fixture();
    error(await core.prd.create({ id: PRD }), "NO_ACTIVE_VERSION");
    ok(await core.version.create({ version: VERSION }));
    await unchanged(cwd, async () => {
      error(await core.fsd.create({ id: FSD, parent: PRD }), "PRD_NOT_CONFIRMED");
      error(await core.prd.create({ id: PRD, content: prdContent }), "CONTEXT_TOKEN_INVALID");
      error(await core.version.create({ version: "v2.0" }), "ACTIVE_VERSION_EXISTS");
    });
    await writeDocument(core, "prd", { id: PRD, content: prdContent });
    const committed = ok(await core.version.commit({ version: VERSION }));
    expect(committed.committed).toContain(PRD);
    ok(await core.prd.confirm());
    ok(await core.prd.revert());
    expect(ok(await core.version.status({ version: VERSION })).phase).toBe("prd-creating");
    ok(await core.prd.confirm());
    await writeDocument(core, "fsd", { id: FSD, parent: PRD, content: fsdContent });
    ok(await core.fsd.confirm());
    ok(await core.fsd.revert());
    expect(ok(await core.version.status({ version: VERSION })).phase).toBe("fsd-creating");
    ok(await core.fsd.confirm());
    await writeDocument(core, "tdd", { id: TDD, parent: `${FSD}:entry`, content: tddContent });
    await unchanged(cwd, async () => {
      error(await core.delivery.prepare({ tddRootId: TDD }), "TDD_NOT_CONFIRMED");
      error(await core.generation.status({ version: VERSION, tddRootId: TDD }), "TDD_NOT_CONFIRMED");
    });
    ok(await core.tdd.confirm());
    const delivery = ok(await core.delivery.prepare({ tddRootId: TDD }));
    ok(await core.tdd.revert());
    expect(ok(await core.state.get()).phase).toBe("tdd-creating");
    await unchanged(cwd, async () => {
      error(await core.generation.registerReceipt({ generationToken: delivery.generation_token }));
      error(await core.version.revert({ version: VERSION }));
    });
    expect(ok(await core.version.revert({ version: VERSION, confirm: true })).reverted).toBe(true);
    expect(ok(await core.version.list()).versions).toEqual([]);
  }, 60_000);

  it("matches four relation filters, directions and explicit/default graph versions across API and argv", async () => {
    const { cwd, core } = await fixture();
    await specification(core, true);
    const leaf = `${CHILD}:leaf`;
    const dependency = `${CHILD}:dependency`;
    const cases: Array<{ rel: T.EdgeRel; target: string; src: string; dst: string }> = [
      { rel: "derives", target: PRD, src: PRD, dst: FSD },
      { rel: "decomposes", target: `${FSD}:branch`, src: `${FSD}:branch`, dst: CHILD },
      { rel: "details", target: leaf, src: leaf, dst: TDD },
      { rel: "depends_on", target: leaf, src: leaf, dst: dependency },
    ];
    await unchanged(cwd, async () => {
      for (const row of cases) {
        for (const direction of ["in", "out", "both"] as const) {
          const result = ok(await core.graph.query({ target: row.target, direction, rels: [row.rel] }));
          expect(result.direction).toBe(direction);
          expect(result.edges.map(({ src, dst, rel }) => ({ src, dst, rel })))
            .toEqual(direction === "in" ? [] : [{ src: row.src, dst: row.dst, rel: row.rel }]);
          expect(ok(await cli(cwd, ["specgraph", "query", row.target, "--direction", direction, `--${row.rel.replaceAll("_", "-")}`]))).toEqual(result);
          const incoming = ok(await core.graph.query({ target: row.dst, direction: "in", rels: [row.rel] }));
          expect(incoming.edges.some((edge) => edge.src === row.src && edge.dst === row.dst)).toBe(true);
        }
      }
      for (const direction of ["in", "out", "both"] as const) {
        const result = ok(await core.graph.query({ target: leaf, direction, rels: ["details", "depends_on"] }));
        expect(ok(await cli(cwd, ["specgraph", "query", leaf, "--details", "--depends-on", "--direction", direction]))).toEqual(result);
        expect(result.edges.every((edge) => edge.rel === "details" || edge.rel === "depends_on")).toBe(true);
      }
      const unfiltered = ok(await core.graph.query({ target: leaf }));
      expect(unfiltered.direction).toBe("both");
      expect(ok(await cli(cwd, ["deps", leaf]))).toEqual(unfiltered);
      expect(ok(await cli(cwd, ["specgraph", "query", leaf]))).toEqual(unfiltered);
      expect(ok(await core.graph.query({ target: leaf, rels: [] })).edges).toEqual([]);
      const once = ok(await core.graph.query({ target: leaf, rels: ["details"] }));
      expect(ok(await core.graph.query({ target: leaf, rels: ["details", "details"] }))).toEqual(once);
      for (const version of [VERSION, "baseline"]) {
        const result = ok(await core.graph.query({ target: leaf, version, rels: ["details"], direction: "out" }));
        expect(ok(await cli(cwd, ["specgraph", "query", leaf, "--version", version, "--details", "--direction", "out"]))).toEqual(result);
        expect(result.edges).toHaveLength(version === "baseline" ? 0 : 1);
      }
      expect(ok(await core.graph.query({ target: "[FSD]-unknown" }))).toMatchObject({ found: false, edges: [] });
      error(await core.graph.query({ target: FSD, version: "v99.0" }), "VERSION_NOT_FOUND");
      error(await cli(cwd, ["specgraph", "query", FSD, "--version", "v99.0"]), "VERSION_NOT_FOUND");
      for (const option of ["--deps", "--implements", "--unknown", "--version"]) {
        error(await cli(cwd, ["specgraph", "query", FSD, option]), "USAGE_ERROR");
      }
      for (const direction of ["from", "to"]) error(await cli(cwd, ["deps", FSD, "--direction", direction]), "USAGE_ERROR");
      expect(ok(await core.graph.export()).specs.some((spec) => spec.chunk_id === TDD)).toBe(false);
      expect(ok(await core.graph.export({ version: VERSION })).specs.some((spec) => spec.chunk_id === TDD)).toBe(true);
      expect(ok(await core.graph.impact({ target: `${FSD}:dependency` })).found).toBe(true);
      expect(ok(await core.graph.validateNewModel()).version).toBe(VERSION);
    });
    // Preserve a historical relation that is deliberately outside EdgeRel.
    const graph = ok(await core.graph.export({ version: VERSION }));
    const src = graph.specs.find((spec) => spec.chunk_id === leaf)!.uri;
    const dst = graph.specs.find((spec) => spec.chunk_id === dependency)!.uri;
    graph.edges.push({ src, dst, rel: "related", weight: 1, metadata: { source: "manual" } });
    fs.writeFileSync(path.join(cwd, "project-docs/.meta", `specgraph-${VERSION}.yaml`), stringify(graph));
    await unchanged(cwd, async () => {
      expect(ok(await core.graph.query({ target: leaf })).edges.some((edge) => edge.rel === "related")).toBe(true);
      const all = ok(await core.graph.query({ target: leaf, rels: ["derives", "decomposes", "details", "depends_on"] }));
      expect(all.edges.some((edge) => edge.rel === "related")).toBe(false);
      expect(ok(await cli(cwd, ["specgraph", "query", leaf, "--derives", "--decomposes", "--details", "--depends-on"]))).toEqual(all);
    });
  }, 90_000);

  it("projects baseline summaries in index order, separates statistics, and preserves CLI presentation", async () => {
    const { cwd, core } = await fixture();
    const entries = [
      { id: "[PRD]-summary", file: "prd/[PRD]-summary", heading: "产品", summary: null },
      { id: "[PRD]-summary:feature", file: "prd/[PRD]-summary", heading: "需求", summary: "真实摘要" },
      { id: "[FSD]-summary", file: "fsd/[FSD]-summary", heading: "功能", summary: "功能摘要" },
      { id: "[TDD]-summary", file: "tdd/[TDD]-summary", heading: "实现", summary: null },
      { id: "legacy", file: "archive/legacy", heading: "旧条目", summary: null },
    ].map((entry) => ({ ...entry, level: 2, metadata: {} }));
    const indexFile = path.join(cwd, "project-docs/.meta/chunks-index.yaml");
    fs.writeFileSync(indexFile, stringify({ version: 1, scope: "global", updated: null, chunks: entries }));
    ok(await core.version.create({ version: VERSION }));
    await writeDocument(core, "prd", { id: PRD, content: prdContent });
    await unchanged(cwd, async () => {
      const expected = entries.map(({ id, heading, summary }) => ({ id, heading, summary }));
      expect(ok(await core.search.baselineSummary())).toEqual({ scope: "all", items: expected });
      for (const scope of ["prd", "fsd", "tdd"] as const) {
        const items = expected.filter((entry) => entry.id.startsWith(`[${scope.toUpperCase()}]-`));
        expect(ok(await core.search.baselineSummary({ scope }))).toEqual({ scope, items });
      }
      const argvResult = await cli(cwd, ["baseline-summary", "--scope", "prd", "--format", "json"]);
      expect(ok(argvResult)).toEqual(ok(await core.search.baselineSummary({ scope: "prd" })));
      const bin = path.join(path.dirname(packageEntry()), "bin.js");
      for (const argv of [[], ["--scope", "all"], ["--format", "yaml"], ["--format", "json"], ["--scope", "prd", "--format", "json"]]) {
        const result = await command(cwd, [bin, "baseline-summary", ...argv]);
        expect(result.status, result.stderr).toBe(0);
        const items = argv.includes("prd") ? expected.slice(0, 2) : expected;
        if (argv.includes("json")) expect(JSON.parse(result.stdout)).toEqual({ ok: true, data: items });
        else expect(parse(result.stdout)).toEqual(items);
      }
      const stats = ok(await core.search.baselineStats());
      expect(Object.keys(stats).sort()).toEqual(["chunks", "docs", "edges", "versions"]);
      expect(stats).not.toHaveProperty("items");
      expect(stats.versions).toContain(VERSION);
    });
    fs.writeFileSync(indexFile, stringify({ chunks: entries.filter((entry) => entry.id.startsWith("[FSD]")) }));
    expect(ok(await core.search.baselineSummary({ scope: "prd" })).items).toEqual([]);
    expect(ok(await core.session.get()).baseline_empty).toBe(false);
    fs.writeFileSync(indexFile, stringify({ chunks: [] }));
    expect(ok(await core.search.baselineSummary())).toEqual({ scope: "all", items: [] });
    expect(ok(await core.session.get()).baseline_empty).toBe(true);
    fs.writeFileSync(indexFile, "chunks: [invalid");
    await unchanged(cwd, async () => {
      error(await core.search.baselineSummary(), "INDEX_UNREADABLE");
      error(await core.session.get(), "INDEX_UNREADABLE");
      const result = await command(cwd, [path.join(path.dirname(packageEntry()), "bin.js"), "baseline-summary"]);
      expect(result.status).toBe(1);
      expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, code: "INDEX_UNREADABLE" });
    });
  }, 60_000);

  it("reports receipt existence separately from current artifacts, invalidates old deliveries, and never repairs on read", async () => {
    const f = await fixture();
    await specification(f.core);
    const input = { version: VERSION, tddRootId: TDD };
    await unchanged(f.cwd, async () => {
      expect(ok(await f.core.generation.status(input)).items).toMatchObject([{
        tdd_root: TDD, target_file: TARGET, delivery_present: false, receipt_present: false,
        artifact_state: "absent", artifact_sha256: null, receipt_artifact_sha256: null,
      }]);
      error(await f.core.generation.status({ ...input, tddRootId: "[TDD]-unknown" }), "TDD_NOT_FOUND");
      error(await f.core.generation.status({ version: "v99.0" }), "VERSION_NOT_FOUND");
    });
    const first = await delivered(f);
    const second = ok(await f.core.delivery.prepare({ tddRootId: TDD }));
    expect(second.target_state).toBe("loaded");
    await unchanged(f.cwd, async () => {
      error(await f.core.generation.registerReceipt({ generationToken: first.generation_token }), "GENERATION_TOKEN_STALE");
      expect(ok(await f.core.generation.status(input)).items[0]).toMatchObject({ delivery_present: true, receipt_present: false });
    });
    const receipt = ok(await f.core.generation.registerReceipt({ generationToken: second.generation_token }));
    const changedHash = generate(f.cwd, "export const generated = 'changed after receipt';\n");
    await unchanged(f.cwd, async () => {
      const status = ok(await f.core.generation.status(input));
      expect(status.enforcement).toBe("report");
      expect(status.items[0]).toMatchObject({ receipt_present: true, artifact_state: "loaded", artifact_sha256: changedHash,
        receipt_artifact_sha256: receipt.artifact_sha256 });
      expect(status.items[0]!.findings.map((finding) => finding.code)).toContain("GENERATION_ARTIFACT_CHANGED");
      expect(ok(await f.core.generation.verifyReceipts({ version: VERSION }))).toMatchObject({ passed: true, enforcement: "report" });
      error(await f.core.generation.registerReceipt({ generationToken: second.generation_token }), "GENERATION_ARTIFACT_CHANGED");
    });
    fs.unlinkSync(path.join(f.cwd, TARGET));
    await unchanged(f.cwd, async () => {
      expect(ok(await f.core.generation.status(input)).items[0]).toMatchObject({ receipt_present: true, artifact_state: "absent", artifact_sha256: null });
    });
    fs.mkdirSync(path.join(f.cwd, TARGET));
    await unchanged(f.cwd, async () => {
      expect(ok(await f.core.generation.status(input)).items[0]).toMatchObject({ receipt_present: true, artifact_state: "unreadable", artifact_sha256: null });
    });
    const localConfig = path.join(f.cwd, "project-docs/.meta/config.local.yaml");
    fs.writeFileSync(localConfig, stringify({ generation_receipts: { enforcement: "block" } }));
    await unchanged(f.cwd, async () => {
      const verification = ok(await f.core.generation.verifyReceipts({ version: VERSION }));
      expect(verification.passed).toBe(false);
      expect(verification.findings.length).toBeGreaterThan(0);
      error(await f.core.version.confirm({ version: VERSION }), "GENERATION_RECEIPTS_FAILED");
    });
  }, 60_000);

  it("isolates selected generation status from an unrelated corrupt TDD while full scans stay strict and readonly", async () => {
    const { cwd, core } = await fixture();
    const corruptTdd = "[TDD]-public_api-corrupt";
    const corruptTarget = "src/generated-corrupt.ts";
    const secondaryParent = `${FSD}:secondary`;
    const dualFsdContent = [
      fsdContent,
      `<!-- @id:${secondaryParent} -->`, "## 第二交付", "为隔离状态查询提供独立的真实 TDD 父级。",
    ].join("\n");
    const corruptTddContent = [
      `<!-- @id:${corruptTdd} -->`, "## 可损坏的文件级实现", "```yaml", `target_file: ${corruptTarget}`, "```",
      "实现第二个独立制品，用于验证指定 TDD 查询不会读取无关损坏来源。",
    ].join("\n");

    ok(await core.version.create({ version: VERSION }));
    await writeDocument(core, "prd", { id: PRD, content: prdContent });
    ok(await core.prd.confirm());
    await writeDocument(core, "fsd", { id: FSD, parent: PRD, content: dualFsdContent });
    ok(await core.fsd.confirm());
    await writeDocument(core, "tdd", { id: TDD, parent: `${FSD}:entry`, content: tddContent });
    await writeDocument(core, "tdd", { id: corruptTdd, parent: secondaryParent, content: corruptTddContent });
    ok(await core.tdd.confirm());

    const healthyDelivery = ok(await core.delivery.prepare({ tddRootId: TDD }));
    const corruptDelivery = ok(await core.delivery.prepare({ tddRootId: corruptTdd }));
    const writeArtifact = (target: string, content: string): string => {
      const absolute = path.join(cwd, target);
      fs.mkdirSync(path.dirname(absolute), { recursive: true });
      fs.writeFileSync(absolute, content);
      return digest(fs.readFileSync(absolute));
    };
    const healthyHash = writeArtifact(TARGET, "export const generated = 'healthy';\n");
    const corruptHash = writeArtifact(corruptTarget, "export const generatedCorrupt = 'initially healthy';\n");
    const healthyReceipt = ok(await core.generation.registerReceipt({ generationToken: healthyDelivery.generation_token }));
    const corruptReceipt = ok(await core.generation.registerReceipt({ generationToken: corruptDelivery.generation_token }));
    expect(healthyReceipt.artifact_sha256).toBe(healthyHash);
    expect(corruptReceipt.artifact_sha256).toBe(corruptHash);
    expect(ok(await core.generation.verifyReceipts({ version: VERSION })).findings).toEqual([]);

    fs.writeFileSync(path.join(cwd, "project-docs/.meta/config.local.yaml"),
      stringify({ generation_receipts: { enforcement: "block" } }));
    const tddFolder = path.join(cwd, "project-docs/versions", VERSION, "tdd");
    const corruptSource = fs.readdirSync(tddFolder).find((file) => file.includes(corruptTdd));
    expect(corruptSource).toBeDefined();
    fs.unlinkSync(path.join(tddFolder, corruptSource!));

    const statusKeys = ["enforcement", "items", "version"];
    const itemKeys = ["artifact_sha256", "artifact_state", "delivery_present", "findings", "receipt_artifact_sha256",
      "receipt_present", "target_file", "tdd_root"];
    await unchanged(cwd, async () => {
      const healthy = ok(await core.generation.status({ version: VERSION, tddRootId: TDD }));
      expect(Object.keys(healthy).sort()).toEqual(statusKeys);
      expect(healthy.items).toHaveLength(1);
      expect(Object.keys(healthy.items[0]!).sort()).toEqual(itemKeys);
      expect(healthy.items[0]).toEqual({
        tdd_root: TDD, target_file: TARGET, delivery_present: true, receipt_present: true,
        artifact_state: "loaded", artifact_sha256: healthyHash,
        receipt_artifact_sha256: healthyReceipt.artifact_sha256, findings: [],
      });
      expect(ok(await core.generation.status({ version: VERSION, tddRootId: TDD }))).toEqual(healthy);

      const corrupt = ok(await core.generation.status({ version: VERSION, tddRootId: corruptTdd }));
      expect(corrupt.items).toHaveLength(1);
      expect(corrupt.items[0]).toMatchObject({
        tdd_root: corruptTdd, target_file: corruptTarget, delivery_present: true, receipt_present: true,
        artifact_state: "loaded", artifact_sha256: corruptHash,
        receipt_artifact_sha256: corruptReceipt.artifact_sha256,
      });
      expect(corrupt.items[0]!.findings.map((finding) => finding.code)).toEqual(["GENERATION_SPEC_CHANGED"]);

      const full = ok(await core.generation.status({ version: VERSION }));
      expect(full.items).toHaveLength(2);
      expect(full.items.find((item) => item.tdd_root === TDD)).toEqual(healthy.items[0]);
      expect(full.items.find((item) => item.tdd_root === corruptTdd)?.findings.map((finding) => finding.code))
        .toEqual(["GENERATION_SPEC_CHANGED"]);
      expect(JSON.stringify({ healthy, corrupt, full })).not.toContain('"bundle"');

      const verification = ok(await core.generation.verifyReceipts({ version: VERSION }));
      expect(Object.keys(verification).sort()).toEqual(["enforcement", "findings", "passed"]);
      expect(verification).toMatchObject({ enforcement: "block", passed: false });
      expect(verification.findings.map((finding) => [finding.tdd_root, finding.code]))
        .toContainEqual([corruptTdd, "GENERATION_SPEC_CHANGED"]);
    });

    const changedHash = writeArtifact(TARGET, "export const generated = 'changed after receipt';\n");
    await unchanged(cwd, async () => {
      const first = ok(await core.generation.status({ version: VERSION, tddRootId: TDD }));
      const second = ok(await core.generation.status({ version: VERSION, tddRootId: TDD }));
      expect(second).toEqual(first);
      expect(first.items[0]).toMatchObject({
        artifact_state: "loaded", artifact_sha256: changedHash,
        receipt_artifact_sha256: healthyReceipt.artifact_sha256, receipt_present: true,
      });
      expect(first.items[0]!.findings.map((finding) => finding.code)).toEqual(["GENERATION_ARTIFACT_CHANGED"]);
      const verification = ok(await core.generation.verifyReceipts({ version: VERSION }));
      expect(verification.passed).toBe(false);
      expect(verification.findings.map((finding) => [finding.tdd_root, finding.code]))
        .toEqual(expect.arrayContaining([
          [TDD, "GENERATION_ARTIFACT_CHANGED"],
          [corruptTdd, "GENERATION_SPEC_CHANGED"],
        ]));
    });
  }, 90_000);

  it("uses identical memory/file contexts and retains the last delivery when file output fails", async () => {
    const f = await fixture();
    await specification(f.core);
    const bundleDirectory = directory();
    expect(await node(f.cwd, `
      const { createCoreApi } = await import(entry);
      const core = createCoreApi();
      const value = result => { assert.equal(result.ok, true, JSON.stringify(result)); return result.data; };
      const bundleDirectory = ${JSON.stringify(bundleDirectory)};
      for (const key of ["TMP", "TEMP", "TMPDIR"]) process.env[key] = bundleDirectory;
      const memory = value(await core.delivery.prepare({ tddRootId: ${JSON.stringify(TDD)} }));
      assert.deepEqual(fs.readdirSync(bundleDirectory), []);
      const pointer = value(await core.delivery.prepare({ tddRootId: ${JSON.stringify(TDD)}, output: "file" }));
      assert.equal(Object.hasOwn(pointer, "content"), false);
      assert.equal(fs.readFileSync(pointer.bundle_path, "utf8"), memory.content);
      for (const key of ["sha256", "bytes", "version", "target_file", "tdd_root", "source_file"]) assert.equal(pointer[key], memory[key]);
      fs.mkdirSync(path.dirname(pointer.target_file), { recursive: true });
      fs.writeFileSync(pointer.target_file, "export const generated = 'same bytes';\\n");
      const receipt = value(await core.generation.registerReceipt({ generationToken: pointer.generation_token }));
      const metadataFile = path.resolve("project-docs/.meta/versions/${VERSION}.yaml");
      const before = fs.readFileSync(metadataFile);
      const blocked = path.join(bundleDirectory, "unwritable-temporary-directory");
      fs.writeFileSync(blocked, "file prevents creation of a child directory");
      for (const key of ["TMP", "TEMP", "TMPDIR"]) process.env[key] = blocked;
      const failure = await core.delivery.prepare({ tddRootId: ${JSON.stringify(TDD)}, output: "file" });
      assert.equal(failure.ok, false); assert.ok(failure.code); assert.ok(failure.error);
      assert.deepEqual(fs.readFileSync(metadataFile), before);
      assert.deepEqual(value(await core.generation.registerReceipt({ generationToken: pointer.generation_token })), receipt);
      assert.equal((await core.generation.registerReceipt({ generationToken: memory.generation_token })).code, "GENERATION_TOKEN_STALE");
      assert.deepEqual(value(await core.generation.verifyReceipts({ version: ${JSON.stringify(VERSION)} })).findings, []);
      process.stdout.write(JSON.stringify({ equalBytes: true, preservedReceipt: true }));
    `)).toEqual({ equalBytes: true, preservedReceipt: true });
  }, 60_000);

  it("preserves specification read errors instead of inventing an absent generation target", async () => {
    const { cwd, core } = await fixture();
    await specification(core);
    const folder = path.join(cwd, "project-docs/versions", VERSION, "tdd");
    const source = fs.readdirSync(folder).find((file) => file.includes(TDD));
    expect(source).toBeDefined();
    fs.unlinkSync(path.join(folder, source!));
    await unchanged(cwd, async () => {
      const result = await core.generation.status({ version: VERSION, tddRootId: TDD });
      error(result);
      if (!result.ok) {
        expect(result.code).not.toBe("GENERATION_ARTIFACT_MISSING");
        expect(result.error).toContain(TDD);
      }
    });
  }, 30_000);

  it("computes missing, valid, stale and historical confirmation states from current facts", async () => {
    const f = await fixture();
    await specification(f.core);
    await delivered(f);
    await unchanged(f.cwd, async () => {
      expect(ok(await f.core.version.inspect({ version: VERSION })).confirmation).toEqual({
        state: "missing", plan_fingerprint: null, current_fingerprint: null, planned_operations: 0,
      });
    });
    ok(await f.core.version.confirm({ version: VERSION }));
    await unchanged(f.cwd, async () => {
      const inspection = ok(await f.core.version.inspect({ version: VERSION }));
      expect(inspection.confirmation.state).toBe("valid");
      expect(inspection.confirmation.current_fingerprint).toBe(inspection.confirmation.plan_fingerprint);
      expect(inspection.confirmation.planned_operations).toBeGreaterThan(0);
      expect(inspection.bindings.host_anchor_resolvable).toBe(null);
      expect(inspection.recovery).toEqual({ state: "none", phase: null, diagnostic: null });
      const panel = ok(await f.core.state.get());
      expect(panel.tdd_chunks).toContain(TDD);
      expect(ok(await f.core.state.render()).content).toContain(VERSION);
      const session = ok(await f.core.session.get());
      expect(session).toMatchObject({ active_version: VERSION, phase: "tdd-confirm" });
      expect(session.text).not.toMatch(/next_action|next_call|required_next_call|codegen prepare|generation\.registerReceipt|下一步/);
    });
    generate(f.cwd, "export const generated = 'changed after confirm';\n");
    await unchanged(f.cwd, async () => {
      const inspection = ok(await f.core.version.inspect({ version: VERSION }));
      expect(inspection.confirmation.state).toBe("stale");
      expect(inspection.confirmation.current_fingerprint).not.toBe(inspection.confirmation.plan_fingerprint);
      error(await f.core.version.merge({ version: VERSION }), "CONFIRMATION_STALE");
    });
    await delivered(f);
    ok(await f.core.version.confirm({ version: VERSION }));
    ok(await f.core.version.merge({ version: VERSION }));
    await unchanged(f.cwd, async () => {
      const inspection = ok(await f.core.version.inspect({ version: VERSION }));
      expect(inspection.confirmation).toEqual({ state: "not_applicable", plan_fingerprint: null, current_fingerprint: null, planned_operations: 0 });
      expect(inspection.bindings.docs_anchor_resolvable).toBe(null);
      // The merged document commit contains its version tag as the anchor;
      // its own commit ID is not written back into that commit's metadata.
      expect(inspection.bindings.docs_ref).toBe(VERSION);
      expect(inspection.bindings.docs_commit).toBe(null);
      expect(ok(await f.core.version.list()).versions[0]).toMatchObject({ version: VERSION, phase: "merged", merged: true });
    });
    const saved = ok(await f.core.state.save({ version: VERSION, format: "json" }));
    expect(saved).toHaveProperty("merged", true);
    const absolute = path.isAbsolute(saved.saved_to) ? saved.saved_to : path.join(f.cwd, saved.saved_to);
    expect(fs.readFileSync(absolute, "utf8")).toContain(VERSION);
    ok(await f.core.version.backfillTags());
    const push = ok(await f.core.publish.push({ dryRun: true }));
    expect(push.host.status).toBe("not_applicable");
    expect(push.docs.status).toBeTypeOf("string");
  }, 60_000);

  it("reports governance overrides, corrupt metadata and recovery records without silent fallback", async () => {
    const { cwd, core } = await fixture();
    const metaRoot = path.join(cwd, "project-docs/.meta");
    expect(ok(await core.governance.getPolicy())).toMatchObject({ generation_receipts: { enforcement: "report" },
      target_file_existence: { enforcement: "warn" }, derives_residue: { enforcement: "warn" } });
    fs.writeFileSync(path.join(metaRoot, "config.local.yaml"), stringify({
      generation_receipts: { enforcement: "block" }, target_file_existence: { enforcement: "block" },
      artifact_scopes: { "tests/": { parent_suffix: ":TEST", enforcement: "block",
        exempt_paths: ["tests/z.ts", "tests/a.ts", "tests/a.ts"], exempt_test_splits: ["[FSD]-z:TEST", "[FSD]-a:TEST", "[FSD]-a:TEST"] } },
      unrelated_machine_setting: "must not be exposed",
    }));
    await unchanged(cwd, async () => {
      const policy = ok(await core.governance.getPolicy());
      expect(Object.keys(policy).sort()).toEqual(["artifact_scopes", "capabilities", "derives_residue", "generation_receipts", "migration", "target_file_existence"]);
      expect(policy.capabilities).toMatchObject({ spec_evolution: 1, legacy_migration: 1, package_version: "0.4.3" });
      expect(policy.migration).toMatchObject({ source_profile: "legacy-v019", target_profile: "spec-evolution/1" });
      expect(policy.generation_receipts.enforcement).toBe("block");
      expect(policy.artifact_scopes[0]).toMatchObject({ prefix: "tests", exempt_paths: ["tests/a.ts", "tests/z.ts"],
        exempt_test_splits: ["[FSD]-a:TEST", "[FSD]-z:TEST"] });
    });
    fs.writeFileSync(path.join(metaRoot, "config.local.yaml"), "generation_receipts: [broken");
    await unchanged(cwd, async () => { error(await core.governance.getPolicy(), "CONFIG_UNREADABLE"); });
    fs.unlinkSync(path.join(metaRoot, "config.local.yaml"));
    ok(await core.version.create({ version: VERSION }));
    const metaFile = path.join(metaRoot, "versions", `${VERSION}.yaml`);
    const initial = parse(fs.readFileSync(metaFile, "utf8")) as Record<string, unknown>;
    const missingAnchor = "a".repeat(40);
    fs.writeFileSync(metaFile, stringify({ ...initial, docs_commit: missingAnchor, code_result: missingAnchor,
      recovery_journal: { docs_head: missingAnchor, host_head: null, docs_target: missingAnchor, host_target: null,
        later_versions: [], phase: "recovery_pending", diagnostic: "人工恢复所需事实" } }));
    await unchanged(cwd, async () => {
      const inspection = ok(await core.version.inspect({ version: VERSION }));
      expect(inspection.bindings).toMatchObject({ docs_commit: missingAnchor, code_result: missingAnchor,
        docs_anchor_resolvable: null, host_anchor_resolvable: null });
      expect(inspection.recovery).toEqual({ state: "recorded", phase: "recovery_pending", diagnostic: "人工恢复所需事实" });
      expect(ok(await core.generation.status({ version: VERSION })).items).toEqual([]);
    });
    fs.writeFileSync(path.join(metaRoot, "versions/v2.0.yaml"), stringify({ ...initial, version: "v2.0" }));
    await unchanged(cwd, async () => {
      error(await core.session.get(), "ACTIVE_VERSION_CONFLICT");
      error(await core.version.list(), "ACTIVE_VERSION_CONFLICT");
      error(await core.graph.query({ target: FSD }), "ACTIVE_VERSION_CONFLICT");
      error(await cli(cwd, ["specgraph", "query", FSD]), "ACTIVE_VERSION_CONFLICT");
      expect(ok(await core.graph.query({ target: FSD, version: "baseline" })).found).toBe(false);
    });
    fs.unlinkSync(path.join(metaRoot, "versions/v2.0.yaml"));
    fs.writeFileSync(metaFile, "phase: [corrupt");
    await unchanged(cwd, async () => {
      error(await core.session.get()); error(await core.version.list());
      error(await core.version.inspect({ version: VERSION }));
      error(await core.generation.status({ version: VERSION }));
    });
  }, 60_000);

  it("keeps real acceptance and embedded confirm nonblocking, orders actual progress, and isolates callback failures", async () => {
    const f = await fixture();
    await specification(f.core);
    await delivered(f);
    const result = await node(f.cwd, `
      const { createCoreApi } = await import(entry);
      const events = [];
      const core = createCoreApi({ onProgress(event) { events.push({ ...event, observed: Date.now() }); } });
      const value = result => { assert.equal(result.ok, true, JSON.stringify(result)); return result.data; };
      const script = path.resolve("delayed-acceptance.cjs");
      fs.writeFileSync(script, [
        "const fs = require('node:fs');",
        "fs.writeFileSync('acceptance-started', 'yes');",
        "fs.appendFileSync('acceptance-count', 'run\\\\n');",
        "console.log('acceptance stdout must not leak');",
        "console.error('acceptance stderr must not leak');",
        "setTimeout(() => { fs.writeFileSync('acceptance-completed', 'yes'); process.exit(process.env.TEST_FAIL_ACCEPTANCE === 'yes' ? 7 : 0); }, 650);",
      ].join("\\n"));
      value(await core.acceptance.set({ command: JSON.stringify(process.execPath) + " " + JSON.stringify(script) }));
      assert.equal(value(await core.acceptance.show()).command.includes("delayed-acceptance"), true);
      const check = async (operation, run, shouldFail = false) => {
        for (const file of ["acceptance-started", "acceptance-completed"]) fs.rmSync(file, { force: true });
        events.length = 0;
        let duringAcceptance = 0;
        const timer = setInterval(() => {
          if (fs.existsSync("acceptance-started") && !fs.existsSync("acceptance-completed")) duringAcceptance++;
        }, 15);
        let result;
        try { result = await run(); } finally { clearInterval(timer); }
        assert.ok(duringAcceptance >= 5, "Host timer must run while acceptance is actually executing: " + duringAcceptance);
        assert.ok(events.length > 0);
        const ids = new Set(events.map(event => event.operationId));
        assert.equal(ids.size, 1);
        for (const event of events) {
          assert.equal(event.operation, operation);
          assert.ok(event.operationId.length > 0);
          assert.deepEqual(Object.keys(event).sort(), ["observed", "operation", "operationId", "stage", "status"]);
        }
        const stageEvents = events.filter(event => event.stage === "acceptance");
        assert.deepEqual(stageEvents.map(event => event.status), ["started", shouldFail ? "failed" : "completed"]);
        assert.ok(stageEvents[1].observed - stageEvents[0].observed >= 500);
        assert.equal(fs.existsSync("acceptance-completed"), true);
        const open = new Map();
        for (const event of events) {
          const count = open.get(event.stage) || 0;
          if (event.status === "started") open.set(event.stage, count + 1);
          else { assert.ok(count > 0, "Completion must follow a start: " + event.stage); open.set(event.stage, count - 1); }
        }
        assert.ok([...open.values()].every(count => count === 0));
        return result;
      };
      assert.deepEqual(value(await check("acceptance.run", () => core.acceptance.run())), { ran: true, passed: true, exitCode: 0 });
      assert.equal(value(await check("version.confirm", () => core.version.confirm({ version: ${JSON.stringify(VERSION)} }))).passed, true);
      process.env.TEST_FAIL_ACCEPTANCE = "yes";
      assert.deepEqual(value(await check("acceptance.run", () => core.acceptance.run(), true)), { ran: true, passed: false, exitCode: 7 });
      const failedConfirm = await check("version.confirm", () => core.version.confirm({ version: ${JSON.stringify(VERSION)} }), true);
      assert.equal(failedConfirm.ok, false); assert.equal(failedConfirm.code, "ACCEPTANCE_FAILED");
      delete process.env.TEST_FAIL_ACCEPTANCE;
      const before = fs.readFileSync("acceptance-count", "utf8");
      const throwing = createCoreApi({ onProgress() { throw new Error("display callback failure"); } });
      assert.equal(value(await throwing.acceptance.run()).passed, true);
      assert.equal(fs.readFileSync("acceptance-count", "utf8").length - before.length, "run\\n".length);
      const rejecting = createCoreApi({ onProgress: async () => { throw new Error("async display callback failure"); } });
      assert.equal(value(await rejecting.acceptance.run()).passed, true);
      process.stdout.write(JSON.stringify({ independent: true, embedded: true, failure: true, callbacks: true }));
    `);
    expect(result).toEqual({ independent: true, embedded: true, failure: true, callbacks: true });
  }, 90_000);

  it("returns stable worker startup failures and releases the write queue", async () => {
    expect(await node(directory(), `
      const { default: threads } = await import("node:worker_threads");
      const { syncBuiltinESMExports } = await import("node:module");
      let attempts = 0;
      threads.Worker = class { constructor() {
        attempts++;
        if (attempts === 1) throw Object.assign(new Error("startup unavailable"), { code: "WORKER_START_TEST" });
        throw new Error("startup failed without a code");
      } };
      syncBuiltinESMExports();
      const { createCoreApi } = await import(entry);
      const core = createCoreApi();
      const first = await core.project.init({ name: "test" });
      const second = await core.project.init({ name: "test" });
      assert.deepEqual(first, { ok: false, code: "WORKER_START_TEST", error: "startup unavailable", details: {effect:'none',retryable:false,issues:[]} });
      assert.deepEqual(second, { ok: false, code: "INTERNAL_ERROR", error: "startup failed without a code", details: {effect:'none',retryable:false,issues:[]} });
      assert.equal(attempts, 2);
      assert.equal(fs.existsSync("project-docs"), false);
      process.stdout.write(JSON.stringify({ attempts }));
    `)).toEqual({ attempts: 2 });
  }, 30_000);

  it("transports a normal asynchronous credential callback and its progress without blocking the host", async () => {
    expect(await node(directory(), `
      const { default: threads } = await import("node:worker_threads");
      const { syncBuiltinESMExports } = await import("node:module");
      const { EventEmitter } = await import("node:events");
      const OriginalWorker = threads.Worker, calls = [], events = [];
      const request = { url: "https://example.invalid/specs.git", operation: "read", reason: "missing", username: "selected", attempt: 1, canStore: true };
      // This worker substitute checks the callback transport, not cloning.
      threads.Worker = class extends EventEmitter {
        constructor(url, options) {
          super(); this.operation = options.workerData; calls.push(this.operation);
          queueMicrotask(() => {
            this.progress("started");
            this.emit("message", { kind: "credential", requestId: "credential-1", request });
          });
        }
        progress(status) { this.emit("message", { kind: "progress", event: {
          operation: this.operation.operation, operationId: this.operation.operationId, stage: "git", status,
        } }); }
        postMessage(message) {
          assert.deepEqual(message, { kind: "credential-response", requestId: "credential-1", response: { username: "selected", password: "fixture-secret" } });
          this.progress("completed");
          this.emit("message", { kind: "result", result: { ok: true, data: { credentialDelivered: true } } });
        }
        terminate() { return Promise.resolve(0); }
      };
      syncBuiltinESMExports();
      let ticks = 0, callbacks = 0;
      const timer = setInterval(() => { ticks++; }, 5);
      try {
        const { createCoreApi } = await import(entry);
        const core = createCoreApi({ gitUsername: "selected", onProgress(event) { events.push(event); },
          async onCredential(actual) {
            callbacks++; assert.deepEqual(actual, request);
            await new Promise(resolve => setTimeout(resolve, 40));
            return { username: "selected", password: "fixture-secret" };
          } });
        assert.deepEqual(await core.project.clone({ docsUrl: request.url }), { ok: true, data: { credentialDelivered: true } });
        assert.equal(callbacks, 1); assert.ok(ticks > 0); assert.equal(calls.length, 1);
        assert.equal(calls[0].credentialEnabled, true); assert.equal(calls[0].gitUsername, "selected");
        assert.deepEqual(events.map(event => [event.operation, event.stage, event.status]), [
          ["project.clone", "git", "started"], ["project.clone", "git", "completed"],
        ]);
        assert.equal(events[0].operationId, events[1].operationId);
        assert.equal(JSON.stringify({ calls, events }).includes("fixture-secret"), false);
        process.stdout.write(JSON.stringify({ callbacks, progress: events.length, hostResponsive: ticks > 0 }));
      } finally { clearInterval(timer); threads.Worker = OriginalWorker; syncBuiltinESMExports(); }
    `)).toEqual({ callbacks: 1, progress: 2, hostResponsive: true });
  }, 30_000);
});

describe("quality_api_tests", () => {
  it("keeps isolated fixture identities and rejects unknown factory options before filesystem or worker effects", () => {
    const cwd = directory(), before = snapshot(cwd), core = client(cwd);
    expect(Object.values(core).reduce((count, group) => count + Object.keys(group).length, 0)).toBe(47);
    expect(() => Reflect.apply(createCoreApi, undefined, [{ cancel: true }])).toThrowError(expect.objectContaining({ code: "USAGE_ERROR" }));
    expect(() => Reflect.apply(createCoreApi, undefined, [{ root: cwd }])).toThrowError(expect.objectContaining({ code: "USAGE_ERROR" }));
    expect(snapshot(cwd)).toEqual(before);
    expect(path.resolve(process.env.HOME!)).toBe(fixtureHome);
    expect(fs.existsSync(path.join(cwd, "project-docs"))).toBe(false);
  });
});

describe("module_api_api_tests", () => {
  it("composes the real spec-evolution /1 contract, worker, complete decisions, TEST artifacts and layered final merge", async () => {
    const cwd = directory(), control = directory(), traceFile = path.join(control, "lifecycle-trace.jsonl");
    const environment = { ...process.env };
    let expectedWindowsShell: string | null = null;
    if (process.platform === "win32") {
      const entries = Object.entries(environment), systemRoot = entries.find(([key]) => key.toUpperCase() === "SYSTEMROOT")?.[1] ?? "C:\\Windows";
      expectedWindowsShell = entries.find(([key]) => key.toUpperCase() === "COMSPEC")?.[1] ?? path.win32.join(systemRoot, "System32", "cmd.exe");
      expect(path.win32.isAbsolute(expectedWindowsShell)).toBe(true); expect(fs.statSync(expectedWindowsShell).isFile()).toBe(true);
      for (const key of Object.keys(environment)) if (["COMSPEC", "SYSTEMROOT"].includes(key.toUpperCase())) delete environment[key];
      environment.COMSPEC = expectedWindowsShell; environment.SYSTEMROOT = systemRoot;
    }
    // Omitting graphSchema produces the canonical empty /1 envelope.
    const historicalGraph = encodeIndexedGraph({
      nodes: [], edges: [], artifacts: [], testCoverage: [], interfaceExports: [], dependencyUses: [],
    });
    if (!historicalGraph.ok) throw new Error(`${historicalGraph.code}: ${historicalGraph.error}`);
    const graphBytes = Buffer.from(historicalGraph.data).toString("base64");
    // Timing evidence stays outside the governed project and both output pipes.
    const actual = await node(cwd, `const traceFile=${JSON.stringify(traceFile)},expectedWindowsShell=${JSON.stringify(expectedWindowsShell)};\n` +
      `const historicalGraph = Buffer.from(${JSON.stringify(graphBytes)}, "base64");\n` + String.raw`
const {createCoreApi,dispatch}=await import(entry);
const {spawnSync}=await import('node:child_process');
const {fileURLToPath}=await import('node:url');
if(process.platform==='win32'){assert.deepEqual(Object.keys(process.env).filter(key=>key.toUpperCase()==='COMSPEC'),['COMSPEC']);assert.equal(process.env.COMSPEC,expectedWindowsShell);assert.deepEqual(Object.keys(process.env).filter(key=>key.toUpperCase()==='SYSTEMROOT'),['SYSTEMROOT']);}
const trace=record=>fs.appendFileSync(traceFile,JSON.stringify({at:new Date().toISOString(),...record})+'\n');
const raw=createCoreApi({onProgress:event=>trace({kind:'progress',...event})});
const core=Object.fromEntries(Object.entries(raw).map(([group,methods])=>[group,Object.fromEntries(Object.entries(methods).map(([method,call])=>[method,async(...args)=>{
  const started=performance.now(),operation=group+'.'+method;trace({kind:'call',operation,status:'started'});
  try{const result=await call(...args);trace({kind:'call',operation,status:result.ok?'completed':'failed',elapsedMs:performance.now()-started,...(result.ok?{}:{code:result.code})});return result;}
  catch(error){trace({kind:'call',operation,status:'thrown',elapsedMs:performance.now()-started,code:typeof error?.code==='string'?error.code:null});throw error;}
}]))]));
const value=result=>{assert.equal(result.ok,true,JSON.stringify(result));return result.data;};
const version='v1.0',request='完整公共接口初建，含文件级单元测试和整个模块的独立验收。';
const prd='[PRD]-new_api',fsd='[FSD]-new_api',tdd='[TDD]-new_api',tests='[TDD]-new_api_tests';
const requirement=prd+':generate',auditRequirement=prd+':audit';
const engine=fsd+':engine',auditor=fsd+':auditor',moduleTest=fsd+':TEST';
const inputAudit=tdd+':input_audit';
const target='src/new_api.mjs',testTarget='tests/new_api.test.mjs',fence=String.fromCharCode(96).repeat(3);
const file=id=>(id.startsWith('[PRD]')?'prd/':id.startsWith('[FSD]')?'fsd/':'tdd/')+id+'.md';
const graph=()=>({nodes:{set:[],remove:[]},add:[],remove:[],artifacts:{set:[],remove:[]},tests:{set:[],remove:[]},interfaces:{set:[],remove:[]},uses:{set:[],remove:[]}});
const chunk=(id,title,text,interfaceText)=>'<!-- @id:'+id+' -->\n## '+title+'\n'+text+'\n'+(interfaceText===undefined?'':'### 对外接口\n'+interfaceText+'\n');
const node=(id,layer,parent,role)=>({id,file:file(layer==='prd'?prd:layer==='fsd'?fsd:id.split(':')[0]),layer,containing_chunk:parent,role});
const moduleCoverage=units=>({
  test_chunk:moduleTest,kind:'module',subjects:[auditor,engine],test_tdd_roots:[tests],
  child_tests:[],unit_targets:units,runs:[{id:'module_new_api',test_tdd_root:tests,scenario_chunk:tests+':TEST'}],
});
const unitCoverage=(id,run)=>({test_chunk:id+':TEST',kind:'unit',subjects:[id],test_tdd_roots:[tests],child_tests:[],unit_targets:[],runs:[{id:run,test_tdd_root:tests,scenario_chunk:null}]});
const analyzeLower={protocol:'spec-evolution/1',kind:'analyze'};
const lowerInput=(id,parent)=>({id,parent,evolution:analyzeLower});
function cliProcess(args,expectedStatus=0){
  const temp=path.dirname(traceFile);
  const bin=fileURLToPath(new URL('./bin.js',entry));
  const result=spawnSync(process.execPath,[bin,...args],{encoding:'utf8',windowsHide:true,timeout:20_000,
    env:{...process.env,TMP:temp,TEMP:temp,TMPDIR:temp}});
  assert.ifError(result.error);
  assert.equal(result.status,expectedStatus,result.stdout+result.stderr);
  const lines=result.stdout.trimEnd().split(/\r?\n/u);
  assert.equal(lines.length,1,result.stdout);
  return JSON.parse(lines[0]);
}
function downstreamArgs(layer,id,parent,evolution,token){
  const source=path.join(path.dirname(traceFile),'downstream-evolution.json');
  fs.writeFileSync(source,JSON.stringify(evolution));
  return [layer,'create',id,'--parent',parent,'--evolution-file',source,
    ...(token===undefined?[]:['--context-token',token])];
}
function discussCli(layer,id,parent,evolution=analyzeLower){
  return dispatch(downstreamArgs(layer,id,parent,evolution));
}
function assertLayerConfirmation(result,version,layer,expectedChunks,batchCount){
  assert.equal(result.version,version);
  assert.equal(result.phase,layer+'-confirm');
  for(const id of expectedChunks)assert.ok(result.confirmed.includes(id),id);
  assert.equal(result.confirmed_batches.length,batchCount);
  assert.equal(new Set(result.confirmed_batches).size,batchCount);
  for(const batch of result.confirmed_batches)assert.ok(typeof batch==='string'&&batch.length>0);
}
function assertSource(context,sourceId,before,after,targetId){
  assert.equal(context.mode,'discussion-context');
  const rows=context.evolution.upstream_changes.filter(change=>change.source_id===sourceId);
  assert.equal(rows.length,1,JSON.stringify(context.evolution.upstream_changes));
  const [change]=rows;
  assert.deepEqual(Object.keys(change).sort(),['after','batch_id','before','reasons','revision','source_id','source_revision','target_ids']);
  assert.ok(typeof change.batch_id==='string'&&change.batch_id.length>0);
  assert.match(change.source_revision,/^[a-f0-9]{64}$/u);
  assert.match(change.revision,/^[a-f0-9]{64}$/u);
  assert.notEqual(change.source_revision,change.revision);
  assert.equal(change.before===null?null:change.before.trimEnd(),before===null?null:before.trimEnd());
  assert.equal(change.after.trimEnd(),after.trimEnd());
  assert.ok(Array.isArray(change.target_ids));
  if(targetId!==undefined)assert.ok(change.target_ids.includes(targetId),JSON.stringify(change));
  assert.equal(new Set(change.target_ids).size,change.target_ids.length);
  assert.ok(change.reasons.length>0&&change.reasons.every(reason=>typeof reason==='string'&&reason.length>0));
  assert.equal(new Set(change.reasons).size,change.reasons.length);
  return change;
}
function referenceReader(texts){
  assert.ok(Array.isArray(texts)&&texts.every(text=>typeof text==='string'));
  assert.equal(new Set(texts).size,texts.length);
  const buffers=texts.map(text=>Buffer.from(text,'utf8'));
  const decoder=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true});
  return ({text_index,start_byte,end_byte})=>{
    assert.ok([text_index,start_byte,end_byte].every(Number.isSafeInteger));
    const bytes=buffers[text_index];
    assert.ok(bytes!==undefined&&start_byte>=0&&end_byte>=start_byte&&end_byte<=bytes.length);
    return decoder.decode(bytes.subarray(start_byte,end_byte));
  };
}
function assertDiscussionReferences(inline,referenced){
  const {mode,texts,background_refs,evolution,...identity}=referenced;
  assert.equal(mode,'discussion-context-references');
  assert.equal(Object.hasOwn(referenced,'background'),false);
  const read=referenceReader(texts);
  const {sources,upstream_changes,...facts}=evolution;
  const changes=upstream_changes?.map(({before_ref,after_ref,...change})=>({...change,
    before:before_ref===null?null:read(before_ref),after:after_ref===null?null:read(after_ref),
  }));
  assert.deepEqual({...identity,mode:'discussion-context',background:background_refs.map(read).join(''),evolution:{...facts,
    sources:sources.map(({content_ref,...source})=>({...source,content:read(content_ref)})),
    ...(changes===undefined?{}:{upstream_changes:changes}),
  }},inline);
}
async function assertDiscussionParity(layer,id,parent){
  const context=value(await core[layer].create(lowerInput(id,parent)));
  const cliContext=value(await discussCli(layer,id,parent));
  assert.equal(context.id,id);
  assert.equal(context.parent,parent);
  assert.equal(context.evolution.scope.root_id,id);
  assert.equal(context.evolution.scope.file,file(id));
  assert.equal(typeof cliContext.context_token,'string');
  assert.deepEqual({...cliContext,context_token:context.context_token},context);
  return context;
}
async function apply(layer,id,parent,contents,changes){
  const intent={id,...(parent===undefined?{}:{parent})},analyze={protocol:'spec-evolution/1',kind:'analyze',...(layer==='prd'?{userRequest:request}:{})};
  const context=value(await core[layer].create({...intent,evolution:analyze}));assert.equal(context.mode,'discussion-context');assert.equal(context.evolution.original_request,request);
  const decisions=[];
  let after=null;
  for(const item of contents){decisions.push({id:item.id,action:'add',reason:'声明缺少的实际模块/需求或测试',content:item.content,placement:{file:file(id),after_chunk:after}});after=item.id;}
  const applied=value(await core[layer].create({...intent,contextToken:context.context_token,evolution:{protocol:'spec-evolution/1',kind:'apply',...(layer==='prd'?{userRequest:request}:{}),decisions,graph:changes}}));
  assert.equal(applied.mode,'written');
  assert.deepEqual(applied.evolution.decisions.map(item=>item.id).sort(),decisions.map(item=>item.id).sort());
  return applied;
}
async function assertReferenceParity(layer,id,parent,inline){
  const explicit=value(await core[layer].create({id,parent,evolution:{...analyzeLower,contentMode:'inline'}}));
  assert.deepEqual(explicit,inline);
  assert.deepEqual(value(cliProcess(downstreamArgs(layer,id,parent,analyzeLower))),inline);
  const evolution={...analyzeLower,contentMode:'references'};
  const referenced=value(await core[layer].create({id,parent,evolution}));
  assertDiscussionReferences(inline,referenced);
  const cliReferences=value(cliProcess(downstreamArgs(layer,id,parent,evolution)));
  assertDiscussionReferences(inline,cliReferences);
  return referenced;
}
const initialized=value(await core.project.init({name:'new_api'}));assert.equal(initialized.project_model,'spec-evolution/1');assert.equal(initialized.specification_state,'empty');assert.equal(initialized.chunks,0);
// Seed the historical empty /1 envelope before opening the fixture's first version.
fs.writeFileSync(path.join('project-docs', '.meta', 'specgraph.yaml'), historicalGraph);
const policy=value(await core.governance.getPolicy());
assert.equal(policy.capabilities.spec_evolution,1);
assert.equal(policy.capabilities.chunk_readiness,1);
assert.equal(policy.capabilities.context_references,1);
assert.deepEqual(value(cliProcess(['version','status','--capabilities'])).capabilities,policy.capabilities);
assert.equal(value(await core.version.create({version})).graph_schema,'ait-specgraph/1');
const auditRequest=chunk(auditRequirement,'追溯审核','**用户故事:** 作为开发者，我希望问候设计具有独立的追溯审核，以便发现无效输入。\n#### 验收标准\n1. WHEN 使用公开问候契约 THEN 系统 SHALL 检查输入。');
let changes=graph();changes.nodes.set=[node(prd,'prd',null,'root'),node(auditRequirement,'prd',prd,'responsibility'),node(requirement,'prd',prd,'responsibility')];
await apply('prd',prd,undefined,[
  {id:prd,content:chunk(prd,'公共产品规划','保持一份PRD、模块TEST与逐文件交付的完整边界。')},
  {id:auditRequirement,content:auditRequest},
  {id:requirement,content:chunk(requirement,'完整公共消费','**用户故事:** 作为开发者，我希望使用完整公共接口生成和验证文件，以便持续迭代。\n#### 验收标准\n1. WHEN 提交完整设计 THEN 系统 SHALL 提供可校验交付和真实逐项验收。')},
],changes);
assertLayerConfirmation(value(await core.prd.confirm()),version,'prd',[prd,auditRequirement,requirement],1);
const firstFsd=value(await core.fsd.create(lowerInput(fsd,prd)));
assertSource(firstFsd,auditRequirement,null,auditRequest);
const firstFsdReferences=value(await core.fsd.create({id:fsd,parent:prd,evolution:{...analyzeLower,contentMode:'references'}}));
assertDiscussionReferences(firstFsd,firstFsdReferences);
assert.equal(firstFsdReferences.evolution.upstream_changes.find(change=>change.source_id===auditRequirement).before_ref,null);
changes=graph();
changes.nodes.set=[node(fsd,'fsd',null,'root'),node(auditor,'fsd',fsd,'responsibility'),node(engine,'fsd',fsd,'responsibility'),node(moduleTest,'fsd',fsd,'test')];
changes.add=[{src:prd,dst:fsd,rel:'derives'},{src:requirement,dst:engine,rel:'derives'},
  {src:requirement,dst:auditor,rel:'derives'},{src:auditRequirement,dst:auditor,rel:'derives'},
  {src:auditor,dst:engine,rel:'depends_on'}];
changes.interfaces.set=[{boundary_chunk:engine,definition_chunk:engine,implementation_chunk:engine,symbol:'greet'}];
changes.uses.set=[{consumer_chunk:auditor,provider_chunk:engine,boundary_consumer:auditor,boundary_provider:engine,symbols:['greet']}];
const auditDesign=chunk(auditor,'问候追溯审核','依赖 greet 的公开接口审核字符串输入与错误约定。','');
const originalSignature='export function greet(name: string): string;';
const moduleTestContent=chunk(moduleTest,'模块独立TEST',[
  '#### 验收标准',
  '1. GIVEN 文件质量与单测均已实际通过 WHEN 运行模块验收并调用 greet("Ada") THEN 系统 SHALL 返回 "Hello, Ada!"。',
  '2. WHEN 模块验收调用 greet(42)、greet("closed") 或 greet("unavailable") THEN 系统 SHALL 分别以 USAGE_ERROR、PHASE_NOT_OPEN 或 SERVICE_UNAVAILABLE 拒绝调用。',
  '3. IF 文件单测失败 THEN 系统 SHALL 保持模块验收未运行，并记录其先决条件失败原因。',
].join('\n'),'');
await apply('fsd',fsd,prd,[
  {id:fsd,content:chunk(fsd,'可复用模块','提供问候和完整模块验收。','')},
  {id:auditor,content:auditDesign},
  {id:engine,content:chunk(engine,'问候接口','name必填字符串，无默认；返回字符串问候；非法输入USAGE_ERROR，关闭状态PHASE_NOT_OPEN，依赖不可用SERVICE_UNAVAILABLE。',originalSignature)},
  {id:moduleTest,content:moduleTestContent},
],changes);
function reviewSubmission(review,mutationId){return {protocol:'interface-review/1',mutationId,requestFingerprint:review.request_fingerprint,reviewer:{kind:'model',identity:'public-module-consumer'},items:review.targets.map(target=>{const source=review.sources.find(item=>item.chunk_id===target.target_chunk);assert.ok(source);const line=source.content.split('\n').findIndex(text=>text.includes('export function'))+1;assert.ok(line>0);const anchor={sourceId:source.source_id,startLine:line,endLine:line};return {targetChunk:target.target_chunk,sourceFingerprint:target.source_fingerprint,checks:target.criteria.map(criterion=>({criterion,verdict:'supported',rationale:'实际字符串输入、结果、拒绝、顺序与依赖失败处理界限逐项明确。',anchors:[anchor]})),scenarios:target.required_scenario_kinds.map((kind,index)=>({id:kind+'_'+index,kind,api:'greet',inputJson:JSON.stringify(kind==='invalid_input'?42:kind==='state_boundary'?'closed':kind==='failure_recovery'?'unavailable':'Ada'),expectedResultJson:JSON.stringify(kind==='success'||kind==='compatibility'?'Hello, Ada!':{settled:'rejected',error:{code:kind==='invalid_input'?'USAGE_ERROR':kind==='state_boundary'?'PHASE_NOT_OPEN':'SERVICE_UNAVAILABLE'}}),continuation:'读取结果；依赖失败时报告原因，条件满足后发起新调用。',basis:[anchor]}))};})};}
const review=value(await core.fsd.confirm({reviewContext:true}));
const fsdConfirmed=value(await core.fsd.confirm({review:reviewSubmission(review,'public-new-review')}));
assertLayerConfirmation(fsdConfirmed,version,'fsd',[fsd,auditor,engine,moduleTest],1);
assert.equal(fsdConfirmed.interface_review.state,'valid');
assert.equal(Object.hasOwn(review,'confirmed_batches'),false);
const initialTestContext=await assertDiscussionParity('tdd',tests,moduleTest);
const initialTestSource=assertSource(initialTestContext,moduleTest,null,moduleTestContent);
assert.ok(fsdConfirmed.confirmed_batches.includes(initialTestSource.batch_id));
changes=graph();changes.nodes.set=[node(tests,'tdd',null,'root'),node(tests+':TEST','tdd',tests,'test')];changes.add=[{src:fsd+':TEST',dst:tests,rel:'details'}];changes.artifacts.set=[{tdd_root:tests,target_file:testTarget}];changes.tests.set=[moduleCoverage([]),unitCoverage(tests,'quality_new_api')];
await apply('tdd',tests,fsd+':TEST',[{id:tests,content:chunk(tests,'独立测试制品',fence+'yaml\ntarget_file: '+testTarget+'\n'+fence+'\nNode标准testrunner实际断言模块成功、输入拒绝和依赖失败。')},{id:tests+':TEST',content:chunk(tests+':TEST','测试文件质量','1. 执行 node --test tests/new_api.test.mjs，必须收集并运行 actual module and unit cases 真实用例，不使用 only、skip 或 todo。\n2. 用例必须导入 src/new_api.mjs 的真实 greet，断言 greet("Ada") 等于 "Hello, Ada!"。\n3. 同一真实用例逐项断言 greet(42)、greet("closed")、greet("unavailable") 分别抛出 USAGE_ERROR、PHASE_NOT_OPEN、SERVICE_UNAVAILABLE。\n4. 所有断言成功时 Node 测试进程退出码为 0；任一断言失败时必须退出非 0，不能吞掉失败或直接伪报通过。')}],changes);
changes=graph();
changes.nodes.set=[node(tdd,'tdd',null,'root'),node(inputAudit,'tdd',tdd,'responsibility'),node(tdd+':TEST','tdd',tdd,'test')];
changes.add=[{src:engine,dst:tdd,rel:'details'},{src:auditor,dst:inputAudit,rel:'details'}];
changes.artifacts.set=[{tdd_root:tdd,target_file:target}];
changes.tests.set=[unitCoverage(tdd,'unit_new_api'),moduleCoverage([tdd+':TEST'])];
await apply('tdd',tdd,fsd+':engine',[{id:tdd,content:chunk(tdd,'单文件实现',fence+'yaml\ntarget_file: '+target+'\n'+fence+'\n导出greet；完整规格结束标记：雪 🧪 é。')},
  {id:inputAudit,content:chunk(inputAudit,'问候输入与错误审核','greet 在生成问候前验证输入类型。非字符串同步抛出 USAGE_ERROR，关闭状态和依赖不可用分别抛出 PHASE_NOT_OPEN 和 SERVICE_UNAVAILABLE。文件单元 TEST 使用实际 greet 核对三个错误码。')},
  {id:tdd+':TEST',content:chunk(tdd+':TEST','文件单元TEST','1. tests/new_api.test.mjs 调用真实 greet("Ada")，断言返回精确字符串 "Hello, Ada!"。\n2. 调用 greet(42)，断言同步抛出 code 为 USAGE_ERROR 的异常。\n3. 调用 greet("closed")，断言同步抛出 code 为 PHASE_NOT_OPEN 的异常。\n4. 调用 greet("unavailable")，断言同步抛出 code 为 SERVICE_UNAVAILABLE 的异常；四项均通过后独立 Node 测试进程才能退出 0。')}],changes);
await apply('tdd',tests,fsd+':TEST',[],graph());
assertLayerConfirmation(value(await dispatch(['tdd','confirm'])),version,'tdd',[tdd,inputAudit,tdd+':TEST',tests,tests+':TEST'],2);
const runTrace=path.join(path.dirname(traceFile),'actual-test-runs.txt');
const failAt=path.join(path.dirname(traceFile),'fail-run.txt');
const readRuns=()=>fs.existsSync(runTrace)?fs.readFileSync(runTrace,'utf8').trim().split('\n'):[];
const countRuns=()=>readRuns().length;
const records=[];for(const id of [tdd,tests]){const delivery=value(await core.delivery.prepare({tddRootId:id,version}));assert.equal(Buffer.byteLength(delivery.content),delivery.bytes);assert.equal(createHash('sha256').update(delivery.content).digest('hex'),delivery.sha256);assert.equal(Object.hasOwn(delivery,'bundle_path'),false);assert.ok(delivery.content.includes(prd));
  const bytes=id===tdd?'export function greet(name){if(typeof name!=="string")throw Object.assign(new TypeError("name"),{code:"USAGE_ERROR"});if(name==="closed")throw Object.assign(Error("closed"),{code:"PHASE_NOT_OPEN"});if(name==="unavailable")throw Object.assign(Error("pending"),{code:"SERVICE_UNAVAILABLE"});return "Hello, "+name+"!";}\n':[
    'import test from "node:test";import assert from "node:assert/strict";import fs from "node:fs";import {greet} from "../src/new_api.mjs";',
    'const trace='+JSON.stringify(runTrace)+',failAt='+JSON.stringify(failAt)+';',
    'test("actual module and unit cases",()=>{',
    '  const run=process.env.AIT_PUBLIC_API_TEST_RUN;assert.ok(run);',
    '  fs.appendFileSync(trace,run+"\\n");',
    '  assert.notEqual(run,fs.existsSync(failAt)?fs.readFileSync(failAt,"utf8"):null,"Requested TEST failure");',
    '  assert.equal(greet("Ada"),"Hello, Ada!");',
    '  assert.throws(()=>greet(42),{code:"USAGE_ERROR"});assert.throws(()=>greet("closed"),{code:"PHASE_NOT_OPEN"});assert.throws(()=>greet("unavailable"),{code:"SERVICE_UNAVAILABLE"});',
    '});',
  ].join('\n')+'\n';
  fs.mkdirSync(path.dirname(delivery.target_file),{recursive:true});fs.writeFileSync(delivery.target_file,bytes);const receipt=value(await core.generation.registerReceipt({generationToken:delivery.generation_token}));assert.equal(receipt.artifact_sha256,createHash('sha256').update(bytes).digest('hex'));records.push({root:id,receipt});}
assert.deepEqual(value(await core.generation.verifyReceipts({version})).findings,[]);
for (const {root,receipt} of records) {
  const legacyTarget = root === tdd ? target : testTarget;
  assert.equal(receipt.tdd_root,root);
  assert.equal(receipt.target_file,legacyTarget);
  const [status] = value(await core.generation.status({version,tddRootId:root})).items;
  assert.equal(status.tdd_root,root);
  assert.equal(status.target_file,legacyTarget);
  assert.equal(status.receipt_artifact_sha256,receipt.artifact_sha256);
  for (const result of [receipt,status]) {
    for (const field of ['owner_chunk_id','owner_file','owner_kind']) assert.equal(Object.hasOwn(result,field),false);
  }
}
const inspection=value(await core.version.inspect({version}));
const expectedRuns=new Map([['module_new_api',fsd+':TEST'],['quality_new_api',tests+':TEST'],['unit_new_api',tdd+':TEST']]);
assert.deepEqual(inspection.acceptance.required_runs.map(run=>[run.id,run.test_chunk]).sort(),[...expectedRuns]);
const runs=inspection.acceptance.required_runs.map(run=>{
  const invocation='"'+process.execPath+'" --test "'+testTarget+'"';
  const setting='AIT_PUBLIC_API_TEST_RUN='+run.id;
  const command=process.platform==='win32'?'set "'+setting+'"&& '+invocation:setting+' '+invocation;
  return {id:run.id,testChunkId:run.test_chunk,command,timeoutMs:20000,after:run.id==='unit_new_api'?['quality_new_api']:[]};
});
value(await core.acceptance.set({command:'node --test',plan:{protocol:'spec-evolution/1',version,runs}}));
if(process.platform==='win32'){const saved=JSON.parse(fs.readFileSync(path.join('project-docs','.meta','acceptance',version,'plan.local.json'),'utf8'));assert.equal(saved.plan.runs.length,runs.length);for(const run of saved.plan.runs){assert.equal(path.win32.isAbsolute(run.command.executable),true);assert.equal(run.command.executable.toLowerCase(),path.win32.normalize(expectedWindowsShell).toLowerCase());assert.deepEqual(run.command.args,['/d','/s','/c',runs.find(item=>item.id===run.id).command]);assert.equal(fs.statSync(run.command.executable).isFile(),true);}}
const requiredIds=[...expectedRuns.keys()];
const observedEvidenceIds=new Set();
function assertSuccessfulRunSet(result,before,expectedExecutions=requiredIds.length,retainedEvidenceIds=new Set()){ 
  assert.equal(result.ran,true,JSON.stringify(result));assert.equal(result.passed,true,JSON.stringify(result));assert.equal(result.exitCode,0);
  assert.equal(result.layered.complete,true,JSON.stringify(result));assert.deepEqual(result.layered.uncovered_runs,[]);
  assert.deepEqual(result.layered.evidence.map(item=>item.run_id).sort(),requiredIds);
  assert.equal(countRuns()-before,expectedExecutions);
  const byRun=new Map(result.layered.evidence.map(item=>[item.run_id,item]));assert.equal(byRun.size,requiredIds.length);
  assert.equal(new Set(result.layered.evidence.map(item=>item.evidence_id)).size,requiredIds.length);
  const previousIds=new Set(observedEvidenceIds);
  assert.deepEqual([...new Set([...byRun.values()].filter(item=>previousIds.has(item.evidence_id)).map(item=>item.evidence_id))].sort(),[...retainedEvidenceIds].sort());
  for(const evidence of byRun.values()){
    assert.equal(evidence.test_chunk,expectedRuns.get(evidence.run_id));
    assert.equal(evidence.status,'passed');assert.equal(evidence.exit_code,0);assert.equal(evidence.signal,null);assert.equal(evidence.reason,null);assert.equal(evidence.log_ref,null);
    assert.ok(evidence.started_at&&evidence.finished_at);
    if(!previousIds.has(evidence.evidence_id))assert.ok(!observedEvidenceIds.has(evidence.evidence_id));
    observedEvidenceIds.add(evidence.evidence_id);
  }
  return byRun;
}
const checked=value(await core.acceptance.run());assertSuccessfulRunSet(checked,0);
let before=countRuns();let confirmed=value(await core.version.confirm({version}));assert.equal(confirmed.passed,true);assertSuccessfulRunSet(confirmed.acceptance,before);
assert.equal(value(await core.version.inspect({version})).confirmation.state,'valid');
before=countRuns();confirmed=value(await dispatch(['version','confirm',version]));assertSuccessfulRunSet(confirmed.acceptance,before);
const repeated=value(await core.version.inspect({version}));assert.equal(repeated.confirmation.state,'valid');
before=countRuns();fs.writeFileSync(failAt,'unit_new_api');
const failed=await core.version.confirm({version});assert.equal(failed.ok,false,JSON.stringify(failed));assert.equal(failed.code,'ACCEPTANCE_FAILED');
assert.deepEqual(readRuns().slice(before),['quality_new_api','unit_new_api']);
const failedInspection=value(await core.version.inspect({version}));assert.notEqual(failedInspection.confirmation.state,'valid');
const failedRoundEvidence=failedInspection.acceptance.evidence.filter(item=>!observedEvidenceIds.has(item.evidence_id));
assert.deepEqual(failedRoundEvidence.map(item=>item.run_id).sort(),requiredIds);
assert.equal(new Set(failedRoundEvidence.map(item=>item.evidence_id)).size,requiredIds.length);
for(const evidence of failedRoundEvidence){
  assert.equal(evidence.test_chunk,expectedRuns.get(evidence.run_id));
  if(evidence.run_id==='module_new_api'){
    assert.equal(evidence.status,'not_run');assert.equal(evidence.started_at,null);assert.equal(evidence.finished_at,null);
    assert.equal(evidence.exit_code,null);assert.equal(evidence.signal,null);assert.equal(evidence.log_ref,null);assert.ok(evidence.reason);
  } else assert.ok(evidence.started_at&&evidence.finished_at);
  observedEvidenceIds.add(evidence.evidence_id);
}
const failures=failedInspection.acceptance.evidence.filter(item=>item.status==='failed');
assert.equal(failures.length,1);
const [failedEvidence]=failures;
assert.ok(failedRoundEvidence.some(item=>item.evidence_id===failedEvidence.evidence_id));
assert.equal(failedEvidence.exit_code,1);assert.equal(failedEvidence.log_ref,null);assert.ok(failedEvidence.reason);
assert.equal(failedEvidence.run_id,'unit_new_api');
assert.deepEqual([...failedInspection.acceptance.uncovered_runs].sort(),['module_new_api','unit_new_api']);
const passedEvidence=failedRoundEvidence.filter(item=>item.status==='passed');
assert.deepEqual(passedEvidence.map(item=>item.run_id),['quality_new_api']);
const blockedMerge=await core.version.merge({version});assert.equal(blockedMerge.ok,false);assert.ok(['CONFIRMATION_REQUIRED','CONFIRMATION_STALE'].includes(blockedMerge.code));
fs.unlinkSync(failAt);
before=countRuns();
const retried=value(await dispatch(['version','confirm',version]));
const retriedEvidence=assertSuccessfulRunSet(retried.acceptance,before,2,new Set(passedEvidence.map(item=>item.evidence_id)));
const executionOrder=['quality_new_api','unit_new_api','module_new_api'];
assert.deepEqual(retried.acceptance.layered.evidence.map(item=>item.run_id),executionOrder);
assert.deepEqual(readRuns().slice(before),['unit_new_api','module_new_api']);
for(const evidence of passedEvidence)assert.deepEqual(retriedEvidence.get(evidence.run_id),evidence);
const rerunEvidence=retriedEvidence.get(failedEvidence.run_id);
assert.notEqual(rerunEvidence.evidence_id,failedEvidence.evidence_id);
const blockedEvidence=failedRoundEvidence.find(item=>item.run_id==='module_new_api');
assert.notEqual(retriedEvidence.get('module_new_api').evidence_id,blockedEvidence.evidence_id);
assert.ok(rerunEvidence.started_at&&rerunEvidence.finished_at);
const retriedInspection=value(await core.version.inspect({version}));
assert.deepEqual(retriedInspection.acceptance.evidence.filter(item=>item.evidence_id===failedEvidence.evidence_id),[failedEvidence]);
const failedInspectionIds=new Set(failedInspection.acceptance.evidence.map(item=>item.evidence_id));
assert.deepEqual(retriedInspection.acceptance.evidence.filter(item=>!failedInspectionIds.has(item.evidence_id)).map(item=>item.run_id).sort(),['module_new_api','unit_new_api']);
assert.equal(retriedInspection.acceptance.complete,true);
assert.deepEqual(retriedInspection.acceptance.uncovered_runs,[]);
const merged=value(await core.version.merge({version}));assert.equal(merged.version,version);
const history=value(await core.version.list());assert.equal(history.versions.length,1);assert.equal(history.versions[0].merged,true);assert.equal(value(await core.session.get()).active_version,null);
assert.equal(value(await core.version.status({version})).graph_schema,'ait-specgraph/1');
const historical=value(await core.version.inspect({version})).acceptance;
assert.deepEqual(historical.evidence,retried.acceptance.layered.evidence);
assert.equal(historical.complete,true);assert.deepEqual(historical.uncovered_runs,[]);
assert.equal(countRuns()-before,2);
const home=process.cwd(),relocated=path.join(path.dirname(traceFile),'relocated-project');
fs.mkdirSync(relocated);
fs.cpSync('project-docs',path.join(relocated,'project-docs'),{recursive:true});
const originalRunCount=countRuns();
try{
  process.chdir(relocated);
  const remoteHistory=value(await createCoreApi().version.inspect({version})).acceptance;
  const remoteCli=value(await dispatch(['version','status',version,'--inspect'])).acceptance;
  assert.deepEqual(remoteHistory.evidence,historical.evidence);assert.deepEqual(remoteCli.evidence,historical.evidence);
  assert.deepEqual(remoteHistory.required_runs,historical.required_runs);assert.equal(remoteHistory.complete,true);assert.equal(remoteCli.complete,true);
}finally{process.chdir(home);}
assert.equal(countRuns(),originalRunCount);

// Continue from the real merged baseline with the same module, TEST and artifact identities.
const next='v1.1',nextRequest='调整既有公共需求并保留原模块，不新增一套平行需求。';
value(await core.version.create({version:next}));
const analyze={protocol:'spec-evolution/1',kind:'analyze',userRequest:nextRequest};
const discuss=()=>core.prd.create({id:prd,evolution:analyze});
const first=value(await discuss());
assert.ok(first.background.includes('完整公共消费'));
assert.ok(first.evolution.sources.some(source=>source.projection==='document'&&source.file===file(prd)));
const modify={id:requirement,action:'modify',reason:'修改已有需求',before_hash:first.evolution.required_decisions.find(item=>item.id===requirement).before_hash,
  content:chunk(requirement,'连续演进公共消费','**用户故事:** 作为开发者，我希望沿原模块处理修改，以便保持可追溯的持续演进。\n#### 验收标准\n1. WHEN 更新既有公共需求 THEN 系统 SHALL 保留对应的模块与可核验制品。')};
const applyPrd=(context,decisions,delta=graph())=>({id:prd,contextToken:context.context_token,
  evolution:{...analyze,kind:'apply',decisions,graph:delta}});
const evolutionFile=path.join(path.dirname(traceFile),'prd-evolution.json');
const applyCli=(input)=>{
  fs.writeFileSync(evolutionFile,JSON.stringify(input.evolution));
  return dispatch(['prd','create',input.id,'--context-token',input.contextToken,'--evolution-file',evolutionFile]);
};
const readWorkspace=()=>{
  const entries=[];
  const visit=(folder)=>{
    if(!fs.existsSync(folder))return;
    for(const entry of fs.readdirSync(folder,{withFileTypes:true}).sort((left,right)=>left.name.localeCompare(right.name))){
      const name=path.join(folder,entry.name);
      if(entry.isDirectory())visit(name);
      else entries.push([name,createHash('sha256').update(fs.readFileSync(name)).digest('hex')]);
    }
  };
  for(const root of ['project-docs/docs','project-docs/versions','project-docs/.meta'])visit(root);
  return entries;
};
const plainGraph=value(await core.graph.export({version:next}));
assert.equal(Object.hasOwn(plainGraph,'pending_origins'),false);assert.equal(Object.hasOwn(plainGraph,'origin_edges'),false);
assert.deepEqual(value(await core.graph.export({version:next,includePendingOrigins:false})),plainGraph);
const baselineGraph=value(await core.graph.export({version:next,includePendingOrigins:true}));
assert.deepEqual(baselineGraph.specs,plainGraph.specs);assert.deepEqual(baselineGraph.edges,plainGraph.edges);
assert.deepEqual(baselineGraph.pending_origins,[]);assert.deepEqual(baselineGraph.origin_edges,[]);
const completePrd=first.evolution.sources.find(source=>source.view==='current'&&source.projection==='document'&&source.file===file(prd));
assert.ok(completePrd);
const requirementStart=completePrd.content.indexOf('<!-- @id:'+requirement+' -->');
assert.ok(requirementStart>=0);
const unchangedContent=completePrd.content.slice(requirementStart);
assert.equal(createHash('sha256').update(unchangedContent).digest('hex'),modify.before_hash);
const beforeRejected=readWorkspace();
for(const send of [input=>core.prd.create(input),applyCli]){
  for(const action of ['keep','delete']){
    const retired={id:prd,action,reason:'退役的当前块动作',before_hash:first.evolution.required_decisions.find(item=>item.id===prd).before_hash};
    const refusal=await send(applyPrd(first,[modify,retired]));
    assert.equal(refusal.ok,false,JSON.stringify(refusal));assert.equal(refusal.code,'USAGE_ERROR');assert.deepEqual(readWorkspace(),beforeRejected);
  }
  const removals=graph();removals.nodes.remove=[fsd];
  const refusal=await send(applyPrd(first,[modify],removals));
  assert.equal(refusal.ok,false,JSON.stringify(refusal));assert.equal(refusal.code,'USAGE_ERROR');assert.deepEqual(readWorkspace(),beforeRejected);
  const sameText=await send(applyPrd(first,[{...modify,content:unchangedContent}]));
  assert.equal(sameText.ok,false,JSON.stringify(sameText));assert.equal(sameText.code,'SPEC_INVALID');assert.deepEqual(readWorkspace(),beforeRejected);
  const specsByUri=new Map(baselineGraph.specs.map(spec=>[spec.uri,spec]));
  const unlinkModule=graph();
  unlinkModule.remove=baselineGraph.edges.flatMap(({src,dst,rel})=>{
    const source=specsByUri.get(src),destination=specsByUri.get(dst);
    if(rel!=='derives'||source?.file!==file(prd)||destination?.file!==file(fsd)) return [];
    return [{src:source.chunk_id,dst:destination.chunk_id,rel}];
  });
  assert.deepEqual(unlinkModule.remove.map(({src,dst})=>[src,dst]).sort(),
    [[prd,fsd],[requirement,engine],[requirement,auditor],[auditRequirement,auditor]].sort());
  const unlinked=await send(applyPrd(first,[modify],unlinkModule));
  assert.equal(unlinked.ok,false,JSON.stringify(unlinked));assert.equal(unlinked.code,'SPEC_INVALID');assert.deepEqual(readWorkspace(),beforeRejected);
}
const modified=value(await core.prd.create(applyPrd(first,[modify])));
assert.deepEqual(modified.evolution.decisions,[{id:requirement,action:'modify'}]);assert.deepEqual(modified.chunks,[requirement]);
assert.deepEqual(value(await core.version.status({version:next})).by_action,{modify:1});
let current=value(await discuss());
const auditStart=completePrd.content.indexOf('<!-- @id:'+auditRequirement+' -->');
assert.ok(auditStart>=0&&auditStart<requirementStart);
const beforeAudit=completePrd.content.slice(auditStart,requirementStart);
const auditEdit={id:auditRequirement,action:'modify',reason:'提供独立的审核事实',
  before_hash:current.evolution.required_decisions.find(item=>item.id===auditRequirement).before_hash,
  content:auditRequest.replace('检查输入。','检查输入。\n保留审核凭证 雪 🧪 é。')};
const cliWritten=value(await applyCli(applyPrd(current,[auditEdit])));
assert.deepEqual(cliWritten.evolution.decisions,[{id:auditRequirement,action:'modify'}]);
assert.deepEqual(cliWritten.chunks,[auditRequirement]);
for(const send of [input=>core.prd.create(input),applyCli]){
  current=value(await discuss());
  const unchanged=value(await send(applyPrd(current,[])));
  assert.deepEqual(unchanged.evolution.decisions,[]);assert.deepEqual(unchanged.chunks,[]);assert.deepEqual(unchanged.evolution.staged_deletions,[]);
  assert.deepEqual(value(await core.version.status({version:next})).by_action,{modify:2});
}
const laterGraph=value(await core.graph.export({version:next,includePendingOrigins:true}));
assert.deepEqual(laterGraph.edges,baselineGraph.edges);assert.deepEqual(laterGraph.pending_origins,[]);assert.deepEqual(laterGraph.origin_edges,[]);
assert.equal(value(await core.graph.query({target:tdd,version:next,includePendingOrigins:true})).found,true);
async function assertPhaseRefusal(layer,id,parent){
  const before=readWorkspace();
  const result=await core[layer].create(lowerInput(id,parent));
  assert.equal(result.ok,false,JSON.stringify(result));
  assert.equal(result.code,'PHASE_NOT_OPEN');
  assert.equal(result.details.effect,'none');
  assert.equal(result.details.retryable,false);
  assert.deepEqual(readWorkspace(),before);
  assert.deepEqual(await discussCli(layer,id,parent),result);
  assert.deepEqual(readWorkspace(),before);
}
async function applyLower(layer,id,parent,context,decisions=[],delta=graph()){
  const evolution={protocol:'spec-evolution/1',kind:'apply',decisions,graph:delta};
  const result=value(await core[layer].create({id,parent,contextToken:context.context_token,evolution}));
  assert.equal(result.mode,'written');
  assert.deepEqual([...result.chunks].sort(),decisions.map(decision=>decision.id).sort());
  return result;
}
const fileTargets=(pending)=>pending.filter(scope=>scope.file===file(fsd)).flatMap(scope=>scope.targets??[])
  .sort((left,right)=>left.id.localeCompare(right.id));
const inspectTargets=async()=>fileTargets(value(await core.version.inspect({version:next})).evolution.pending);
const emptyApply={protocol:'spec-evolution/1',kind:'apply',decisions:[],graph:graph()};
const lowerApply=(context,evolution=emptyApply)=>core.fsd.create({id:fsd,parent:prd,contextToken:context.context_token,evolution});

await assertPhaseRefusal('fsd',fsd,prd);
const nextPrd=value(await dispatch(['prd','confirm']));
assertLayerConfirmation(nextPrd,next,'prd',[requirement,auditRequirement],2);
const fsdContext=value(await core.fsd.create(lowerInput(fsd,prd)));
assert.equal(fsdContext.evolution.original_request,nextRequest);
assert.ok(fsdContext.evolution.sources.some(source=>source.view==='current'&&source.file===file(prd)&&source.content.includes('连续演进公共消费')));
const prdSource=assertSource(fsdContext,requirement,unchangedContent,modify.content,engine);
const auditSource=assertSource(fsdContext,auditRequirement,beforeAudit,auditEdit.content,auditor);
for(const {batch_id} of [prdSource,auditSource]) assert.ok(nextPrd.confirmed_batches.includes(batch_id));
assert.notEqual(prdSource.batch_id,auditSource.batch_id);
assert.deepEqual([...prdSource.target_ids].sort(),[auditor,engine].sort());
assert.deepEqual(auditSource.target_ids,[auditor]);
const forged=await discussCli('fsd',fsd,prd,{...analyzeLower,upstream_changes:[prdSource]});
assert.equal(forged.ok,false,JSON.stringify(forged));assert.equal(forged.code,'USAGE_ERROR');

const beforeBlocked=readWorkspace();
const pending=await inspectTargets();
assert.deepEqual(fileTargets(fsdContext.evolution.pending),pending);
assert.deepEqual(fileTargets(value(cliProcess(['version','status',next,'--inspect'])).evolution.pending),pending);
const provider=pending.find(target=>target.id===engine),consumer=pending.find(target=>target.id===auditor);
assert.ok(provider&&consumer);
assert.equal(provider.state,'ready');
assert.deepEqual(provider.blocked_by,[]);
assert.deepEqual(provider.sources.map(({source_id,batch_id})=>[source_id,batch_id]),[[requirement,prdSource.batch_id]]);
assert.equal(consumer.state,'blocked');
assert.deepEqual(consumer.blocked_by,[engine]);
assert.deepEqual(consumer.sources.map(({source_id,batch_id})=>[source_id,batch_id]).sort(),
  [[requirement,prdSource.batch_id],[auditRequirement,auditSource.batch_id]].sort());
for(const source of [...provider.sources,...consumer.sources]) assert.match(source.confirmation_id,/^[a-f0-9]{64}$/u);
assert.ok(fsdContext.evolution.required_decisions.some(({id})=>id===engine));
assert.equal(fsdContext.evolution.required_decisions.some(({id})=>id===auditor),false);
const referenced=await assertReferenceParity('fsd',fsd,prd,fsdContext);
const auditAfter=referenced.evolution.upstream_changes.find(change=>change.source_id===auditRequirement).after_ref;
const auditText=referenceReader(referenced.texts)(auditAfter);
assert.ok(auditText.includes('\n保留审核凭证 雪 🧪 é。'));
assert.ok(Buffer.byteLength(auditText)>auditText.length);
assert.deepEqual(readWorkspace(),beforeBlocked);

const attempt={...emptyApply,decisions:[{id:auditor,action:'modify',reason:'先修改存在前置条件的审核',
  content:auditDesign.replace('错误约定','全部错误约定')}]};
const blocked=await lowerApply(fsdContext,attempt);
assert.equal(blocked.ok,false,JSON.stringify(blocked));
assert.equal(blocked.code,'SPEC_INVALID');
assert.ok(blocked.error.includes(auditor)&&blocked.error.includes(engine),blocked.error);
assert.equal(blocked.details.effect,'none');
assert.ok(blocked.details.issues.some(issue=>issue.chunk_id===auditor&&issue.file===file(fsd)));
assert.deepEqual(readWorkspace(),beforeBlocked);
assert.deepEqual(cliProcess(downstreamArgs('fsd',fsd,prd,attempt,referenced.context_token),1),blocked);
assert.deepEqual(readWorkspace(),beforeBlocked);

const accepted=await applyLower('fsd',fsd,prd,referenced);
assert.deepEqual(accepted.evolution.decisions,[]);
assert.deepEqual(accepted.evolution.staged_deletions,[]);
assert.deepEqual(await inspectTargets(),[{...consumer,state:'ready',blocked_by:[]}]);
const afterProvider=readWorkspace();
const stale=await lowerApply(fsdContext);
assert.equal(stale.ok,false,JSON.stringify(stale));
assert.equal(stale.code,'CONTEXT_TOKEN_STALE');
assert.equal(stale.details.effect,'none');
assert.deepEqual(readWorkspace(),afterProvider);
const remaining=value(await core.fsd.create(lowerInput(fsd,prd)));
assert.deepEqual(remaining.evolution.required_decisions.map(({id})=>id),[auditor]);
assert.deepEqual(remaining.evolution.upstream_changes.map(({source_id,target_ids})=>[source_id,target_ids]).sort(),
  [[requirement,[auditor]],[auditRequirement,[auditor]]].sort());
const acceptedConsumer=value(cliProcess(downstreamArgs('fsd',fsd,prd,emptyApply,remaining.context_token)));
assert.equal(acceptedConsumer.mode,'written');
assert.deepEqual(acceptedConsumer.chunks,[]);
assert.deepEqual(await inspectTargets(),[]);

value(await core.prd.revert());
current=value(await discuss());
const nextRequirement=modify.content.replace('可核验制品。','可核验制品，并公开具名的访客参数。');
const providerRequest={id:requirement,action:'modify',reason:'明确下一次契约变更范围',content:nextRequirement,
  before_hash:current.evolution.required_decisions.find(item=>item.id===requirement).before_hash};
value(await core.prd.create(applyPrd(current,[providerRequest])));
value(await core.prd.confirm());
const updatedFsd=await assertDiscussionParity('fsd',fsd,prd);
const fsdBefore=updatedFsd.evolution.sources.find(source=>source.view==='current'&&source.projection==='document'&&source.file===file(fsd));
assert.ok(fsdBefore);
const engineStart=fsdBefore.content.indexOf('<!-- @id:'+engine+' -->');
const testStart=fsdBefore.content.indexOf('<!-- @id:'+moduleTest+' -->');
assert.ok(engineStart>=0&&testStart>engineStart);
const beforeEngine=fsdBefore.content.slice(engineStart,testStart);
const updatedSignature='export function greet(guest: string): string;';
const engineContent=chunk(engine,'问候接口','guest必填字符串，无默认；返回字符串问候；非法输入USAGE_ERROR，关闭状态PHASE_NOT_OPEN，依赖不可用SERVICE_UNAVAILABLE。原模块的公开行为沿用。',updatedSignature);
const greetBindings=updatedFsd.evolution.interfaces.filter(({boundary_chunk,symbol})=>boundary_chunk===engine&&symbol==='greet');
assert.deepEqual(greetBindings,[{boundary_chunk:engine,definition_chunk:engine,implementation_chunk:engine,symbol:'greet'}]);
const providerGraph=graph();
providerGraph.interfaces.set=greetBindings;
await applyLower('fsd',fsd,prd,updatedFsd,[
  {id:engine,action:'modify',reason:'明确提供给审核方的访客参数',content:engineContent},
],providerGraph);
const updatedConsumer=await assertDiscussionParity('fsd',fsd,prd);
assert.deepEqual(updatedConsumer.evolution.required_decisions.map(({id})=>id),[auditor]);
assert.deepEqual(updatedConsumer.evolution.interfaces.filter(({boundary_chunk,symbol})=>boundary_chunk===engine&&symbol==='greet'),greetBindings);
assert.ok(updatedConsumer.evolution.sources.some(source=>source.view==='current'&&source.file===file(fsd)&&source.content.includes(updatedSignature)));
const updatedAudit=auditDesign.replace('审核字符串输入','审核 guest 字符串输入');
const acceptedAudit=await applyLower('fsd',fsd,prd,updatedConsumer,[{id:auditor,action:'modify',
  reason:'按已受理的供方契约调整追溯审核',content:updatedAudit}]);
assert.deepEqual(acceptedAudit.evolution.decisions,[{id:auditor,action:'modify'}]);
assert.deepEqual(await inspectTargets(),[]);
await assertPhaseRefusal('tdd',tdd,engine);
const nextReview=value(await dispatch(['fsd','confirm','--review-context']));
assert.equal(Object.hasOwn(nextReview,'confirmed_batches'),false);
const reviewPath=path.join(path.dirname(traceFile),'downstream-review.json');
fs.writeFileSync(reviewPath,JSON.stringify(reviewSubmission(nextReview,'public-next-review')));
const nextFsd=value(await dispatch(['fsd','confirm','--review-file',reviewPath]));
assertLayerConfirmation(nextFsd,next,'fsd',[fsd,auditor,engine,moduleTest],2);
assert.equal(nextFsd.interface_review.state,'valid');
const implContext=await assertDiscussionParity('tdd',tdd,engine);
const engineSource=assertSource(implContext,engine,beforeEngine,engineContent,tdd);
const auditDesignSource=assertSource(implContext,auditor,auditDesign,updatedAudit,inputAudit);
assert.deepEqual([engineSource.batch_id,auditDesignSource.batch_id].sort(),[...nextFsd.confirmed_batches].sort());
await applyLower('tdd',tdd,engine,implContext);
const testContext=await assertDiscussionParity('tdd',tests,moduleTest);
assert.equal(testContext.evolution.upstream_changes.some(change=>change.source_id===moduleTest),false);
assert.ok(testContext.background.includes(testTarget));
const originalTest=fs.readFileSync(testTarget);
assert.ok(testContext.background.includes(originalTest.toString('utf8')));
try{
  fs.writeFileSync(testTarget,'');
  const inlineEmpty=value(await core.tdd.create(lowerInput(tests,moduleTest)));
  assert.ok(inlineEmpty.background.endsWith(testTarget+'\n\n'));
  const emptyReferences=value(await core.tdd.create({id:tests,parent:moduleTest,evolution:{...analyzeLower,contentMode:'references'}}));
  assertDiscussionReferences(inlineEmpty,emptyReferences);
  const empty=emptyReferences.background_refs.at(-1);
  assert.equal(empty.start_byte,empty.end_byte);
  assert.equal(referenceReader(emptyReferences.texts)(empty),'');
}finally{fs.writeFileSync(testTarget,originalTest);}
await applyLower('tdd',tests,moduleTest,testContext);
assertLayerConfirmation(value(await core.tdd.confirm()),next,'tdd',[tdd,tests],0);
const originalTarget=fs.readFileSync(target);
const inherited=value(await core.delivery.prepare({tddRootId:tdd,version:next}));
assert.equal(inherited.version,next);assert.equal(inherited.tdd_root,tdd);assert.equal(inherited.target_file,target);
assert.equal(inherited.target_state,'loaded');assert.ok(inherited.content.includes(originalTarget.toString('utf8')));
const prepareArgs=['codegen','prepare',tdd,'--version',next];
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const assertBundle=(pointer,carrier)=>{
  assert.equal(Object.hasOwn(pointer,'content'),false);
  for(const key of ['version','tdd_root','target_file','source_file']) assert.equal(pointer[key],inherited[key]);
  const bytes=fs.readFileSync(pointer.bundle_path);
  assert.deepEqual(bytes,carrier);
  assert.equal(bytes.length,pointer.bytes);
  assert.equal(hash(bytes),pointer.sha256);
};
const inlineBytes=Buffer.from(inherited.content,'utf8');
assert.equal(hash(inlineBytes),inherited.sha256);
assertBundle(value(cliProcess(prepareArgs)),inlineBytes);
assertBundle(value(cliProcess([...prepareArgs,'--content-mode','inline'])),inlineBytes);
const referenceDelivery=value(await core.delivery.prepare({tddRootId:tdd,version:next,contentMode:'references'}));
assert.equal(typeof referenceDelivery.content,'string');
const referenceBytes=Buffer.from(referenceDelivery.content,'utf8');
const carrier=JSON.parse(referenceDelivery.content);
assert.equal(carrier.mode,'generation-content-references');
assert.equal(carrier.content_refs.map(referenceReader(carrier.texts)).join(''),inherited.content);
assert.equal(referenceDelivery.bytes,referenceBytes.length);
assert.equal(referenceDelivery.sha256,hash(referenceBytes));
assert.notEqual(referenceDelivery.sha256,inherited.sha256);
const cliReference=value(cliProcess([...prepareArgs,'--content-mode','references']));
assertBundle(cliReference,referenceBytes);
assert.equal(cliReference.sha256,referenceDelivery.sha256);
const beforeInvalidMode=readWorkspace();
for(const args of [[...prepareArgs,'--content-mode','compact'],[...prepareArgs,'--content-mode'],
  [...prepareArgs,'--content-mode','inline','--content-mode','references'],
  ['version','status',next,'--content-mode','references']]){
  const invalid=cliProcess(args,1);
  assert.equal(invalid.ok,false,JSON.stringify(invalid));
  assert.equal(invalid.code,'USAGE_ERROR');
}
assert.deepEqual(readWorkspace(),beforeInvalidMode);
assert.deepEqual(fs.readFileSync(target),originalTarget);
const legacyScope={kind:'artifacts',tddRootIds:[tdd]};
const artifactPreview=value(await core.version.revert({version:next,rollback:legacyScope,preview:true}));
assert.deepEqual(artifactPreview.scope,legacyScope);
assert.deepEqual(artifactPreview.paths.filter(file=>file===target||file===testTarget),[target]);
assert.deepEqual(readWorkspace(),beforeInvalidMode);
assert.deepEqual(fs.readFileSync(target),originalTarget);
const preview=value(await core.version.revert({version:next,preview:true}));assert.equal(preview.preview,true);assert.equal(preview.scope.kind,'version');
assert.equal(value(await core.version.revert({version:next,confirm:true})).reverted,true);assert.deepEqual(value(await core.version.list()).versions.map(item=>item.version),[version]);
process.stdout.write(JSON.stringify({profile:'spec-evolution/1',merged:true,artifacts:records.length,requiredRuns:checked.layered.required_runs.length}));
`, 480_000, environment);
    expect(actual).toEqual({ profile: "spec-evolution/1", merged: true, artifacts: 2, requiredRuns: 3 });
  }, 510_000);

  it("enforces active-version gates and independently executes the three /2 owner kinds through the public package and CLI", async () => {
    const cwd = directory();
    const carriers = directory();
    const graph = trackedApiGraph();
    const result = await node(cwd, `const carrierRoot = ${JSON.stringify(carriers)};\nconst emptyGraph = ${JSON.stringify(graph)};\n` + String.raw`
const { createCoreApi, dispatch } = await import(entry);
const { spawnSync } = await import('node:child_process');
const { fileURLToPath } = await import('node:url');
const bin = fileURLToPath(new URL('./bin.js', entry));
function cli(args, expectedStatus = 0) {
  const result = spawnSync(process.execPath, [bin, ...args], { encoding: 'utf8', windowsHide: true, timeout: 20_000 });
  assert.ifError(result.error);
  assert.equal(result.status, expectedStatus, result.stderr + result.stdout);
  const lines = result.stdout.trimEnd().split(/\r?\n/u);
  assert.equal(lines.length, 1, result.stdout);
  return JSON.parse(lines[0]);
}
const core = createCoreApi();
const value = result => { assert.equal(result.ok, true, JSON.stringify(result)); return result.data; };
const refused = (result, code) => {
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.code, code, JSON.stringify(result));
  assert.ok(result.error);
  assert.equal(Object.hasOwn(result, 'data'), false);
};
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const version = 'v1.0';
const prd = '[PRD]-owned_files', fsd = '[FSD]-owned_files', tdd = '[TDD]-owned_files';
const childName = 'implementation';
const requirement = prd + ':generation', implementation = fsd + ':' + childName, child = fsd + '-' + childName;
const leaf = child + ':greeting';
const moduleTest = fsd + ':TEST', childTest = child + ':TEST', unitTest = tdd + ':TEST';
const spec = (layer, id) => layer + '/' + id + '.md';
const fsdFile = spec('fsd', fsd), childFile = spec('fsd', child), tddFile = spec('tdd', tdd);
const specPath = file => path.join('project-docs', 'versions', version, file);
const target = 'src/owned_files.mjs';
const moduleTarget = 'tests/owned_files.module.test.mjs';
const childTarget = 'tests/owned_files.child.test.mjs';
const unitTarget = 'tests/owned_files.unit.test.mjs';
const moduleContract = 'export function moduleGreeting(): string;';
const childContract = 'export function childGreeting(): string;';
const internalClause = '生成包含雪字的固定问候。';
const snapshot = () => {
  const rows = [];
  const visit = folder => {
    for (const item of fs.readdirSync(folder, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const file = path.join(folder, item.name);
      rows.push([file, item.isDirectory() ? null : hash(fs.readFileSync(file))]);
      if (item.isDirectory()) visit(file);
    }
  };
  visit('.');
  return rows;
};
const moduleCoverage = { test_chunk: moduleTest, kind: 'module', subjects: [implementation],
  child_tests: [], unit_targets: [], test_tdd_roots: [], runs: [{ id: 'owned_module', scenario_chunk: null }] };
const childCoverage = { test_chunk: childTest, kind: 'module', subjects: [leaf],
  child_tests: [], unit_targets: [], test_tdd_roots: [], runs: [{ id: 'owned_child', scenario_chunk: null }] };
const unitCoverage = { test_chunk: unitTest, kind: 'unit', subjects: [tdd],
  child_tests: [], unit_targets: [], test_tdd_roots: [], runs: [{ id: 'owned_unit', scenario_chunk: null }] };
const binding = (owner_chunk, target_file) => ({ owner_chunk, target_file });
const selectOwner = id => id === tdd ? { tddRootId: id } : { ownerChunkId: id };
async function assertPreparationGate(code, requestedVersion) {
  const before = snapshot(), carrierEntries = fs.readdirSync(carrierRoot).sort();
  for (const id of [tdd, moduleTest, unitTest]) {
    const specification = requestedVersion === undefined ? {} : { version: requestedVersion };
    const argv = requestedVersion === undefined ? [] : ['--version', requestedVersion];
    const result = await core.delivery.prepare({ ...selectOwner(id), ...specification });
    refused(result, code);
    assert.deepEqual(cli(['codegen', 'prepare', id, ...argv], 1), result);
  }
  assert.deepEqual(snapshot(), before);
  assert.deepEqual(fs.readdirSync(carrierRoot).sort(), carrierEntries);
}
async function assertReceiptGate(generationToken, code) {
  const before = snapshot(), carrierEntries = fs.readdirSync(carrierRoot).sort();
  const result = await core.generation.registerReceipt({ generationToken });
  refused(result, code);
  assert.deepEqual(cli(['codegen', 'receipt', '--generation-token', generationToken], 1), result);
  assert.deepEqual(snapshot(), before);
  assert.deepEqual(fs.readdirSync(carrierRoot).sort(), carrierEntries);
}
async function apply(layer, id, parent, chunks, edges, artifacts = [], tests = []) {
  const file = spec(layer, id);
  const decomposing = id === child;
  const create = decomposing ? core.fsd.decompose : core[layer].create;
  const intent = decomposing ? { parentSplit: parent, childRootId: id } : parent === null ? { id } : { id, parent };
  const base = { protocol: 'spec-evolution/1', ...(layer === 'prd' ? { userRequest: '管理普通文件、模块验收和文件单测的独立交付。' } : {}) };
  const context = value(await create({ ...intent, evolution: { ...base, kind: 'analyze' } }));
  assert.equal(context.mode, 'discussion-context');
  const graph = structuredClone(emptyGraph);
  graph.nodes.set = chunks.map(([chunk, role]) => ({ id: chunk, file, layer, role, containing_chunk: chunk === id ? null : id }));
  graph.add = edges;
  graph.artifacts.set = artifacts;
  graph.tests.set = tests;
  const decisions = chunks.map(([chunk, , title, body, contract], index) => ({ id: chunk, action: 'add',
    reason: '建立该规格文件的实际责任与独立测试判据。', placement: { file, after_chunk: index === 0 ? null : chunks[index - 1][0] },
    content: '<!-- @id:' + chunk + ' -->\n## ' + title + '\n' + body + '\n' + (layer === 'fsd' ? '\n### 对外接口\n' + (contract ?? '') + '\n' : ''),
  }));
  const args = { ...intent, contextToken: context.context_token, evolution: { ...base, kind: 'apply', graph, decisions } };
  if (layer === 'tdd') {
    const before = snapshot();
    const duplicatePath = structuredClone(args);
    duplicatePath.evolution.graph.artifacts.set[1].target_file = target;
    const message = 'Artifact owner and target must be unique for ' + target + '.';
    assert.deepEqual(await core.tdd.create(duplicatePath), {
      ok: false, code: 'TARGET_NOT_UNIQUE', error: message,
      details: { effect: 'none', retryable: false, issues: [
        { code: 'TARGET_NOT_UNIQUE', message, chunk_id: unitTest, file: tddFile },
      ] },
    });
    assert.deepEqual(snapshot(), before);
  }
  const written = value(await create(args));
  assert.equal(written.mode, 'written');
  assert.deepEqual(written.evolution.decisions, decisions.map(({ id, action }) => ({ id, action })));
  if (decomposing) {
    assert.equal(written.file, file);
    assert.deepEqual({ src: written.src, dst: written.dst, rel: written.rel }, edges[0]);
    return;
  }
  assert.deepEqual(written.edges, edges);

  // The result includes graph changes as well as accepted Markdown decisions.
  const expectedChanged = new Set([
    ...decisions.map(({ id }) => id),
    ...edges.flatMap(({ src, dst }) => [src, dst]),
    ...artifacts.map(({ owner_chunk }) => owner_chunk),
    ...tests.flatMap(({ test_chunk, subjects, child_tests, unit_targets }) => [test_chunk, ...subjects, ...child_tests, ...unit_targets]),
  ]);
  assert.deepEqual([...written.chunks].sort(), [...expectedChanged].sort());
}
value(await core.project.init({ name: 'owned_files' }));
assert.equal(value(await core.governance.getPolicy()).capabilities.direct_test_artifacts, 1);
for (const key of ['TMP', 'TEMP', 'TMPDIR']) process.env[key] = carrierRoot;
assert.equal(value(await core.session.get()).active_version, null);
await assertPreparationGate('NO_ACTIVE_VERSION');
await assertReceiptGate('not-issued', 'NO_ACTIVE_VERSION');
assert.equal(value(await core.version.create({ version })).graph_schema, 'ait-specgraph/2');
assert.equal(value(await core.session.get()).active_version, version);
await apply('prd', prd, null, [
  [prd, 'root', '独立制品交付', '交付一份实现和两份独立测试。'],
  [requirement, 'responsibility', '核验三类交付', '**用户故事:** 作为开发者，我希望分别核验实现和测试，以便确定每份文件的属主。\n#### 验收标准\n1. WHEN 登记实际制品 THEN 系统 SHALL 返回所选文件的唯一属主。'],
], []);
assert.equal(value(await core.prd.confirm()).phase, 'prd-confirm');
const prdPath = specPath(spec('prd', prd));
const confirmedPrd = fs.readFileSync(prdPath);
await apply('fsd', fsd, prd, [
  [fsd, 'root', '问候模块', 'moduleGreeting 无参数，返回 Unicode 问候。传入参数时抛出 TypeError。', moduleContract],
  [implementation, 'responsibility', '问候协作', 'childGreeting 无参数，返回 Unicode 问候。传入参数时抛出 TypeError。', childContract],
  [moduleTest, 'test', '模块验收', [
    '#### 验收标准',
    '1. GIVEN 子模块验收已通过 WHEN 独立执行本模块验收 THEN moduleGreeting SHALL 返回包含 Unicode 字符 雪的问候。',
    '2. WHEN 调用 moduleGreeting 时传入参数 THEN 接口 SHALL 抛出 TypeError。',
  ].join('\n')],
], [{ src: prd, dst: fsd, rel: 'derives' }], [binding(moduleTest, moduleTarget)], [moduleCoverage]);
await apply('fsd', child, implementation, [
  [child, 'root', '问候子模块', '提供可独立验收的 Unicode 问候。'],
  [leaf, 'responsibility', '问候实现', internalClause],
  [childTest, 'test', '子模块验收', [
    '#### 验收标准',
    '1. GIVEN 文件单测已通过 WHEN 子模块独立验收 THEN childGreeting SHALL 返回由空白分隔的两个非空项。',
    '2. WHEN 调用 childGreeting 时传入参数 THEN 接口 SHALL 抛出 TypeError。',
  ].join('\n')],
], [{ src: implementation, dst: child, rel: 'decomposes' }], [binding(childTest, childTarget)], [
  childCoverage, { ...moduleCoverage, child_tests: [childTest] },
]);
// Acknowledge the parent's updated execution prerequisite in the same FSD layer.
const fsdIntent = { id: fsd, parent: prd };
const fsdContext = value(await core.fsd.create({ ...fsdIntent, evolution: { protocol: 'spec-evolution/1', kind: 'analyze' } }));
value(await core.fsd.create({ ...fsdIntent, contextToken: fsdContext.context_token,
  evolution: { protocol: 'spec-evolution/1', kind: 'apply', graph: emptyGraph, decisions: [] } }));
assert.deepEqual(fs.readFileSync(prdPath), confirmedPrd);
const review = value(await core.fsd.confirm({ reviewContext: true }));
assert.deepEqual(review.targets.map(item => item.target_chunk).sort(), [fsd, implementation].sort());
const reviewItems = review.targets.map(item => {
  const api = item.target_chunk === fsd ? 'moduleGreeting' : 'childGreeting';
  const signature = 'export function ' + api + '(';
  const source = review.sources.find(entry => entry.chunk_id === item.target_chunk && entry.content.includes(signature));
  assert.ok(source, item.target_chunk);
  const line = source.content.split('\n').findIndex(text => text.includes(signature)) + 1;
  assert.ok(line > 0, item.target_chunk);
  const anchor = { sourceId: source.source_id, startLine: line, endLine: line };
  return { targetChunk: item.target_chunk, sourceFingerprint: item.source_fingerprint,
    checks: item.criteria.map(criterion => ({ criterion, verdict: 'supported',
      rationale: api + ' 明确无参数、返回字符串，输入多余参数时抛出 TypeError。', anchors: [anchor] })),
    scenarios: item.required_scenario_kinds.map(kind => {
      const rejected = kind === 'invalid_input';
      return { id: kind, kind, api, inputJson: JSON.stringify(rejected ? [1] : []),
        expectedResultJson: JSON.stringify(rejected ? { error: 'TypeError' } : '雪 🧪'),
        continuation: rejected ? '移除参数后重试。' : '直接使用返回的问候字符串。', basis: [anchor] };
    }),
  };
});
assert.equal(value(await core.fsd.confirm({ review: { protocol: 'interface-review/1', mutationId: 'owned-files-fsd-review',
  requestFingerprint: review.request_fingerprint, reviewer: { kind: 'model', identity: 'public-module-consumer' },
  items: reviewItems } })).phase, 'fsd-confirm');
const confirmedFsd = fs.readFileSync(specPath(fsdFile));
await apply('tdd', tdd, leaf, [
  [tdd, 'root', '问候文件', '导出常量 greeting 和两个公开函数 moduleGreeting、childGreeting。两个函数无参数，返回 雪 🧪；传入参数时抛出 TypeError。'],
  [unitTest, 'test', '文件单测', [
    '#### 验收标准',
    '1. GIVEN 已生成的普通制品可导入 WHEN 运行独立文件单测 THEN greeting SHALL 精确等于 "雪 🧪"。',
    '2. WHEN greeting 不等于 "雪 🧪" THEN 文件单测 SHALL 以失败退出。',
  ].join('\n')],
], [{ src: leaf, dst: tdd, rel: 'details' }], [binding(tdd, target), binding(unitTest, unitTarget)],
  [unitCoverage, { ...childCoverage, unit_targets: [unitTest] }]);
assert.deepEqual(fs.readFileSync(specPath(fsdFile)), confirmedFsd);
assert.deepEqual(fs.readFileSync(prdPath), confirmedPrd);
assert.equal(value(await core.version.status({ version })).phase, 'tdd-creating');
await assertPreparationGate('TDD_NOT_CONFIRMED', version);
await assertReceiptGate('not-issued', 'TDD_NOT_CONFIRMED');
assert.equal(value(await core.tdd.confirm()).phase, 'tdd-confirm');
const versionStatus = value(await core.version.status({ version }));
assert.equal(versionStatus.phase, 'tdd-confirm');
assert.equal(versionStatus.graph_schema, 'ait-specgraph/2');
assert.deepEqual(value(await dispatch(['version', 'status', version])), versionStatus);
await assertPreparationGate('VERSION_NOT_FOUND', 'v99.0');
await assertPreparationGate('PHASE_NOT_OPEN', 'baseline');

const runTrace = path.join(carrierRoot, 'acceptance-runs.txt');
const failureControl = path.join(carrierRoot, 'fail-run.txt');
const observedRuns = () => fs.existsSync(runTrace) ? fs.readFileSync(runTrace, 'utf8').trimEnd().split('\n') : [];
const script = (id, api, assertion) => [
  'import test from "node:test";',
  'import assert from "node:assert/strict";',
  'import fs from "node:fs";',
  'import { ' + api + ' } from "../src/owned_files.mjs";',
  'test(' + JSON.stringify(id) + ', () => {',
  '  fs.appendFileSync(' + JSON.stringify(runTrace) + ', ' + JSON.stringify(id + '\n') + ');',
  '  ' + assertion,
  '  const control = ' + JSON.stringify(failureControl) + ';',
  '  if (fs.existsSync(control)) assert.notEqual(fs.readFileSync(control, "utf8"), ' + JSON.stringify(id) + ');',
  '});',
].join('\n') + '\n';
const moduleRun = 'owned_module', childRun = 'owned_child', unitRun = 'owned_unit';
const implementationCode = [
  'export const greeting = "雪 🧪";',
  'export function childGreeting(...args) {',
  '  if (args.length) throw new TypeError("childGreeting takes no arguments");',
  '  return greeting;',
  '}',
  'export function moduleGreeting(...args) {',
  '  if (args.length) throw new TypeError("moduleGreeting takes no arguments");',
  '  return childGreeting();',
  '}',
].join('\n') + '\n';
const cases = [
  [tdd, tddFile, 'tdd-root', target, implementationCode],
  [moduleTest, fsdFile, 'fsd-test', moduleTarget, script(moduleRun, 'moduleGreeting',
    'assert.match(moduleGreeting(), /雪/u); assert.throws(() => moduleGreeting(1), TypeError);')],
  [unitTest, tddFile, 'tdd-test', unitTarget, script(unitRun, 'greeting', 'assert.equal(greeting, "雪 🧪");')],
  [childTest, childFile, 'fsd-test', childTarget, script(childRun, 'childGreeting',
    'assert.equal(childGreeting().trim().split(/\\s+/u).length, 2); assert.throws(() => childGreeting(1), TypeError);')],
];
function assertOwner(result, [id, file, kind, artifact]) {
  assert.deepEqual([result.owner_chunk_id, result.owner_file, result.owner_kind, result.target_file], [id, file, kind, artifact]);
  if (kind === 'tdd-root') assert.equal(result.tdd_root, id);
  else assert.equal(Object.hasOwn(result, 'tdd_root'), false);
}
const unchanged = snapshot();
const mixed = { version, tddRootId: tdd, ownerChunkId: unitTest };
refused(await core.delivery.prepare(mixed), 'USAGE_ERROR');
refused(await core.delivery.prepare({ version }), 'USAGE_ERROR');
refused(await core.delivery.prepare({ version, tddRootId: unitTest }), 'USAGE_ERROR');
const invalidModuleOwner = await core.delivery.prepare({ version, ownerChunkId: fsd });
refused(invalidModuleOwner, 'SPEC_INVALID');
assert.deepEqual(cli(['codegen', 'prepare', fsd, '--version', version], 1), invalidModuleOwner);
refused(await core.generation.status(mixed), 'USAGE_ERROR');
refused(await core.version.revert({ version, preview: true,
  rollback: { kind: 'artifacts', tddRootIds: [tdd], ownerChunkIds: [unitTest] } }), 'USAGE_ERROR');
assert.deepEqual(snapshot(), unchanged);
const exported = value(await core.graph.export({ version }));
const chunkByUri = new Map(exported.specs.map(({ uri, chunk_id }) => [uri, chunk_id]));
assert.equal(chunkByUri.size, exported.specs.length);
const exportedRelations = exported.edges.map(({ src, dst, rel }) => {
  assert.ok(chunkByUri.has(src), src);
  assert.ok(chunkByUri.has(dst), dst);
  return [chunkByUri.get(src), chunkByUri.get(dst), rel];
});
assert.deepEqual(exportedRelations.sort(), [
  [prd, fsd, 'derives'], [implementation, child, 'decomposes'], [leaf, tdd, 'details'],
].sort());
for (const [id, file, kind, artifact] of cases) {
  const spec = exported.specs.find(({ chunk_id }) => chunk_id === id);
  const parent = kind === 'tdd-root' ? null : id.slice(0, -':TEST'.length);
  assert.equal(spec.file, file);
  assert.equal(spec.type, kind === 'fsd-test' ? 'fsd' : 'tdd');
  assert.equal(spec.metadata.role, parent === null ? 'root' : 'test');
  assert.equal(spec.metadata.containingChunk, parent);
  assert.deepEqual(spec.metadata.artifact_binding, { owner: id, target: artifact });
}
const initial = value(await core.generation.status({ version }));
assert.deepEqual(initial.items.map(item => item.owner_chunk_id).sort(), cases.map(([id]) => id).sort());
assert.deepEqual(snapshot(), unchanged);
const tokens = new Map();
for (const row of cases) {
  const [id, file, kind, artifact, body] = row;
  const selected = initial.items.find(item => item.owner_chunk_id === id);
  assertOwner(selected, row);
  const firstMemory = value(await core.delivery.prepare({ ownerChunkId: selected.owner_chunk_id }));
  const pointer = value(cli(['codegen', 'prepare', id, '--version', version]));
  const memory = kind === 'tdd-root' ? value(await core.delivery.prepare({ tddRootId: id })) : firstMemory;
  assertOwner(firstMemory, row);
  assert.equal(firstMemory.content, memory.content);
  assertOwner(memory, row);
  assert.equal(memory.version, version);
  assert.equal(memory.source_file, path.resolve('project-docs', 'versions', version, file));
  assert.equal(memory.target_state, 'absent');
  assert.equal(Object.hasOwn(memory, 'bundle_path'), false);
  assert.equal(memory.bytes, Buffer.byteLength(memory.content));
  assert.equal(memory.sha256, hash(memory.content));
  assert.ok(memory.content.includes('<!-- @id:' + id + ' -->'));
  assert.ok(memory.content.includes('target_file: ' + JSON.stringify(artifact)));
  if (kind === 'tdd-test') assert.ok(memory.content.includes(cases[0][4]));
  if (id === moduleTest) {
    for (const fragment of ['<!-- @id:' + fsd + ' -->', '独立执行本模块验收', moduleContract]) {
      assert.ok(memory.content.includes(fragment), fragment);
    }
    for (const internal of ['<!-- @id:' + implementation + ' -->', '<!-- @id:' + childTest + ' -->', childContract, internalClause]) {
      assert.equal(memory.content.includes(internal), false, internal);
    }
  } else if (id === childTest) {
    assert.ok(memory.content.includes('<!-- @id:' + child + ' -->'));
    assert.ok(memory.content.includes(childContract));
    assert.equal(memory.content.includes(internalClause), false);
    assert.equal(memory.content.includes(moduleContract), false);
  }

  assertOwner(pointer, row);
  for (const key of ['version', 'source_file', 'bytes', 'sha256']) assert.equal(pointer[key], memory[key]);
  assert.equal(Object.hasOwn(pointer, 'content'), false);
  assert.equal(Object.hasOwn(pointer, 'target_state'), false);
  const relativeBundle = path.relative(carrierRoot, pointer.bundle_path);
  assert.ok(relativeBundle && !relativeBundle.startsWith('..') && !path.isAbsolute(relativeBundle));
  assert.deepEqual(fs.readFileSync(pointer.bundle_path), Buffer.from(memory.content));

  fs.mkdirSync(path.dirname(artifact), { recursive: true });
  fs.writeFileSync(artifact, body);
  // The ordinary root's last delivery is from the original Node overload.
  const generationToken = (kind === 'tdd-root' ? memory : pointer).generation_token;
  assert.equal(typeof generationToken, 'string');
  const receipt = value(await core.generation.registerReceipt({ generationToken }));
  tokens.set(id, generationToken);
  assertOwner(receipt, row);
  assert.equal(receipt.version, version);
  assert.equal(receipt.bundle_sha256, pointer.sha256);
  assert.equal(receipt.artifact_sha256, hash(body));
  assert.ok(Number.isFinite(Date.parse(receipt.generated_at)));
  const beforeRepeat = snapshot();
  const returnedToken = JSON.parse(JSON.stringify(generationToken));
  assert.deepEqual(value(await core.generation.registerReceipt({ generationToken: returnedToken })), receipt);
  assert.deepEqual(value(cli(['codegen', 'receipt', '--generation-token', generationToken])), receipt);
  assert.deepEqual(snapshot(), beforeRepeat);
  const status = value(await core.generation.status({ version, ownerChunkId: id }));
  assert.equal(status.version, version);
  assert.equal(status.items.length, 1);
  assertOwner(status.items[0], row);
  assert.deepEqual(status.items[0].findings, []);
  assert.equal(status.items[0].artifact_state, 'loaded');
  assert.equal(status.items[0].artifact_sha256, hash(body));
  assert.equal(status.items[0].receipt_artifact_sha256, hash(body));
  assert.equal(status.items[0].delivery_present, true);
  assert.equal(status.items[0].receipt_present, true);
}
const good = value(await core.generation.verifyReceipts({ version }));
assert.equal(good.passed, true);
assert.deepEqual(good.findings, []);
assert.deepEqual(value(cli(['codegen', 'verify', '--version', version])), good);

const beforePreview = snapshot();
for (const [id, , , artifact] of cases) {
  const rollback = { kind: 'artifacts', ownerChunkIds: [id] };
  const preview = value(await core.version.revert({ version, rollback, preview: true }));
  assert.equal(preview.version, version);
  assert.equal(preview.preview, true);
  assert.deepEqual(preview.scope, rollback);
  assert.deepEqual(preview.paths.filter(file => !file.startsWith('project-docs/.meta/')), [artifact]);
  assert.deepEqual(preview.issues, []);
  assert.match(preview.fingerprint, /^[a-f0-9]{64}$/u);
  const request = path.join(carrierRoot, 'rollback.json');
  fs.writeFileSync(request, JSON.stringify(rollback));
  assert.deepEqual(value(cli(['version', 'revert', version, '--preview', '--rollback-file', request])), preview);
  const rejected = await core.version.revert({ version, rollback, confirm: true, expectedFingerprint: '0'.repeat(64) });
  refused(rejected, 'STALE_INPUT');
  assert.equal(rejected.details?.effect, 'none');
  assert.deepEqual(snapshot(), beforePreview);
}
const staleCases = cases.filter(([id]) => id === moduleTest || id === unitTest);
for (const [, , , artifact] of staleCases) fs.appendFileSync(artifact, '\n// changed after receipt\n');
const beforeVerification = snapshot();
const stale = value(await core.generation.verifyReceipts({ version }));
assert.equal(stale.enforcement, good.enforcement);
assert.equal(stale.passed, stale.enforcement === 'report');
const changedOwners = new Set(stale.findings.map(({ owner_chunk_id }) => owner_chunk_id));
assert.deepEqual([...changedOwners].sort(), [moduleTest, unitTest].sort());
for (const finding of stale.findings) {
  const row = cases.find(([id]) => id === finding.owner_chunk_id);
  assertOwner(finding, row);
  assert.equal(finding.code, 'GENERATION_ARTIFACT_CHANGED');
  assert.ok(finding.message);
}
assert.deepEqual(value(cli(['codegen', 'verify', '--version', version])), stale);
assert.deepEqual(snapshot(), beforeVerification);
for (const [, , , artifact, body] of staleCases) fs.writeFileSync(artifact, body);
assert.deepEqual(value(await core.generation.verifyReceipts({ version })), good);

const required = value(await core.version.inspect({ version })).acceptance.required_runs;
const runs = [
  [moduleRun, moduleTest, moduleTarget], [childRun, childTest, childTarget], [unitRun, unitTest, unitTarget],
];
assert.deepEqual(required.map(run => [run.id, run.test_chunk]).sort(), runs.map(([id, test]) => [id, test]).sort());
for (const run of required) assert.equal(Object.hasOwn(run, 'test_tdd_root'), false);
value(await core.acceptance.set({ command: 'node --test', plan: {
  protocol: 'spec-evolution/1', version,
  runs: runs.map(([id, testChunkId, file]) => ({ id, testChunkId, command: '"' + process.execPath + '" --test "' + file + '"', timeoutMs: 20_000 })),
} }));
const evidenceByRun = outcome => {
  assert.equal(outcome.ran, true);
  assert.equal(outcome.layered.version, version);
  assert.equal(outcome.layered.complete, outcome.passed);
  const evidence = new Map(outcome.layered.evidence.map(item => [item.run_id, item]));
  assert.deepEqual([...evidence.keys()].sort(), runs.map(([id]) => id).sort());
  for (const [id, test] of runs) assert.equal(evidence.get(id).test_chunk, test);
  return evidence;
};
function assertExecuted(evidence, status, exitCode) {
  assert.equal(evidence.status, status);
  assert.equal(evidence.exit_code, exitCode);
  assert.ok(evidence.started_at && evidence.finished_at);
}
fs.writeFileSync(failureControl, childRun);
const childFailure = value(await core.acceptance.run());
assert.equal(childFailure.passed, false);
assert.deepEqual(observedRuns(), [unitRun, childRun]);
const childEvidence = evidenceByRun(childFailure);
assertExecuted(childEvidence.get(unitRun), 'passed', 0);
assertExecuted(childEvidence.get(childRun), 'failed', 1);
const blocked = childEvidence.get(moduleRun);
assert.equal(blocked.status, 'not_run');
assert.deepEqual([blocked.started_at, blocked.finished_at, blocked.exit_code], [null, null, null]);
assert.ok(blocked.reason);
const blockedInspection = value(await core.version.inspect({ version }));
assert.equal(blockedInspection.acceptance.complete, false);
assert.ok(blockedInspection.acceptance.evidence.some(item => item.evidence_id === blocked.evidence_id && item.status === 'not_run'));

fs.writeFileSync(failureControl, moduleRun);
let runCount = observedRuns().length;
const moduleFailure = value(cli(['acceptance', 'run']));
assert.equal(moduleFailure.passed, false);
assert.deepEqual(observedRuns().slice(runCount), [childRun, moduleRun]);
const parentEvidence = evidenceByRun(moduleFailure);
assert.deepEqual(parentEvidence.get(unitRun), childEvidence.get(unitRun));
assertExecuted(parentEvidence.get(childRun), 'passed', 0);
const failed = parentEvidence.get(moduleRun);
assertExecuted(failed, 'failed', 1);
assert.notEqual(failed.evidence_id, blocked.evidence_id);
const inspectedFailure = value(cli(['version', 'status', version, '--inspect']));
assert.deepEqual(inspectedFailure, value(await core.version.inspect({ version })));
assert.ok(inspectedFailure.acceptance.evidence.some(item => item.evidence_id === failed.evidence_id && item.status === 'failed'));

fs.unlinkSync(failureControl);
runCount = observedRuns().length;
const confirmed = value(await core.version.confirm({ version }));
assert.equal(confirmed.version, version);
assert.equal(confirmed.passed, true);
assert.deepEqual(observedRuns().slice(runCount), [unitRun, childRun, moduleRun]);
for (const item of evidenceByRun(confirmed.acceptance).values()) assertExecuted(item, 'passed', 0);
runCount = observedRuns().length;
assert.equal(value(await core.version.merge({ version })).version, version);
assert.equal(value(await core.session.get()).active_version, null);
assert.deepEqual(observedRuns().slice(runCount), []);

const beforeHistory = snapshot();
const historical = value(await core.version.status({ version }));
assert.equal(historical.phase, 'merged');
assert.equal(historical.graph_schema, 'ait-specgraph/2');
assert.deepEqual(value(cli(['version', 'status', version])), historical);
const query = value(await core.graph.query({ target: leaf, version, direction: 'out', rels: ['details'] }));
assert.equal(query.found, true);
assert.ok(query.edges.some(({ src, dst, rel }) => src === leaf && dst === tdd && rel === 'details'));
assert.deepEqual(value(cli(['specgraph', 'query', leaf, '--version', version, '--direction', 'out', '--details'])), query);
const historicalGeneration = value(await core.generation.status({ version }));
for (const row of cases) {
  const [id, , , , body] = row;
  const status = historicalGeneration.items.find(item => item.owner_chunk_id === id);
  assertOwner(status, row);
  assert.equal(status.receipt_artifact_sha256, hash(body));
  assert.equal(status.artifact_sha256, hash(body));
  assert.deepEqual(status.findings, []);
}
assert.deepEqual(value(cli(['codegen', 'verify', '--version', version])), good);
assert.deepEqual(snapshot(), beforeHistory);
await assertPreparationGate('NO_ACTIVE_VERSION');
for (const token of tokens.values()) await assertReceiptGate(token, 'NO_ACTIVE_VERSION');

const next = 'v1.1';
assert.equal(value(await core.version.create({ version: next })).version, next);
assert.equal(value(await core.session.get()).active_version, next);
await assertPreparationGate('PHASE_NOT_OPEN', version);
for (const token of tokens.values()) await assertReceiptGate(token, 'TDD_NOT_CONFIRMED');
process.stdout.write(JSON.stringify({ generatedFiles: cases.length, changedFiles: changedOwners.size, independentRuns: runs.length, merged: true }));
`, 240_000);
    expect(result).toEqual({ generatedFiles: 4, changedFiles: 2, independentRuns: 3, merged: true });
  }, 260_000);
});

// Explicit historical negative input, not a manufactured successful lifecycle.
// No current-profile marker, new Plan, receipt or confirmed state is created.
function legacyDiagnosticFixture(phase?: string, working = false): string {
  const cwd = directory(), meta = path.join(cwd, "project-docs/.meta");
  for (const relative of ["project-docs/docs/prd", "project-docs/docs/fsd", "project-docs/docs/tdd", "project-docs/.meta/versions"]) {
    fs.mkdirSync(path.join(cwd, relative), { recursive: true });
  }
  fs.writeFileSync(path.join(meta, "chunks-index.yaml"), JSON.stringify({ version: 1, scope: "global", updated: null, chunks: [] }));
  fs.writeFileSync(path.join(meta, "specgraph.yaml"), JSON.stringify({ version: 1, updated: null, specs: [], edges: [] }));
  if (phase !== undefined) {
    fs.writeFileSync(path.join(meta, "versions", VERSION + ".yaml"), JSON.stringify({
      version: VERSION, created_at: "2026-01-01T00:00:00+00:00", merged_at: null, owner: "system", changes: [],
      dependencies: {}, snapshot: null, phase, title: null, prd_locked: phase === "prd-confirm", impl_locked: phase === "tdd-confirm",
      docs_commit: null, code_base: null, code_result: null, confirmed_plan: null, revert_anchor: null, recovery_journal: null, historical_anchor_repairs: [],
    }));
    const chunks = working ? [{ id: PRD, file: "prd/" + PRD, heading: "Historical root", level: 2, action: "add", state: "working",
      commit_id: null, overrides: null, amends: null, insert_after: null, base_hash: null, source_req: null, discussion_usage: null,
      summary: null, metadata: {} }] : [];
    fs.writeFileSync(path.join(meta, "chunks-index-" + VERSION + ".yaml"), JSON.stringify({ version: 1, scope: "version", version_name: VERSION,
      based_on_hash: null, status: "developing", chunks, commits: [], stats: {} }));
    if (working) {
      const file = path.join(cwd, "project-docs/versions", VERSION, "prd", PRD + ".md");
      fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, `<!-- @id:${PRD} -->\n## Historical root\nOriginal root contract.\n`);
    }
  }
  return cwd;
}

describe("quality_api_tests | historical specification actions", () => {
  it("reads add, modify and delete from a historical legacy index through Node and CLI", async () => {
    const cwd = legacyDiagnosticFixture("prd-confirm", true);
    const metadataPath = path.join(cwd, "project-docs/.meta/versions", VERSION + ".yaml");
    const indexPath = path.join(cwd, "project-docs/.meta", "chunks-index-" + VERSION + ".yaml");
    const metadata = JSON.parse(fs.readFileSync(metadataPath, "utf8"));
    const index = JSON.parse(fs.readFileSync(indexPath, "utf8"));
    const modified = PRD + ":revised", deleted = PRD + ":retired";
    const root = { ...index.chunks[0], state: "committed" };
    const historicalChunks = [root, { ...root, id: modified, heading: "Recorded revision", action: "modify" },
      { ...root, id: deleted, file: null, heading: null, level: null, action: "delete" }];
    fs.writeFileSync(metadataPath, JSON.stringify({ ...metadata, phase: "merged", merged_at: "2026-01-02T00:00:00+00:00" }));
    fs.writeFileSync(indexPath, JSON.stringify({ ...index, status: "merged", chunks: historicalChunks }));
    const historicalPrd = path.join(cwd, "project-docs/versions", VERSION, "prd", PRD + ".md");
    fs.appendFileSync(historicalPrd, "<!-- @id:" + modified + " -->\n## Recorded revision\nRevised requirement in the historical source.\n");
    const before = snapshot(cwd);
    const status = ok(await client(cwd).version.status({ version: VERSION }));
    expect(status).toEqual({ version: VERSION, phase: "merged", working: [], staged: [], committed: [PRD, modified, deleted],
      by_action: { add: 1, modify: 1, delete: 1 } });
    expect(ok(await cli(cwd, ["version", "status", VERSION]))).toEqual(status);
    expect(snapshot(cwd)).toEqual(before);
  });

  it("reads all four actual historical actions from the merged spec-evolution corpus through Node and CLI", async () => {
    // Query the original merged migration sources used for v0.41 status.
    const version = "v0.41";
    const cwd = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    const corpus = path.join(cwd, "project-docs");
    const sources = [
      ".meta/profile.json", ".meta/config.yaml", `.meta/versions/${version}.yaml`,
      `.meta/chunks-index-${version}.yaml`, `.meta/specgraph-${version}.yaml`, `.meta/spec-history/${version}.json`,
      `.meta/spec-migration/${version}.json`, `.meta/spec-retiring/${version}.json`, "docs/tdd/README.md", `versions/${version}`,
    ];
    const directories = [...new Set(sources.map((relative) => path.dirname(relative)))];
    const historicalImage = () => ({
      sources: sources.map((relative) => [relative, diagnosticNativeImage(path.join(corpus, relative))]),
      entries: directories.map((relative) => [relative, fs.readdirSync(path.join(corpus, relative)).sort()]),
    });
    const before = historicalImage();
    const status = ok(await client(cwd).version.status({ version }));
    expect(status).toMatchObject({ version, phase: "merged" });
    expect(status.by_action).toEqual({ add: 12, modify: 41, keep: 380, delete: 124 });
    expect(status.committed).toEqual(expect.arrayContaining(["[PRD]-ait_core", "[PRD]-ait-core", "[FSD]-ait_core", "[TDD]-governance_tests"]));
    expect(status.working).toContain("[FSD]-ait_core-context");
    expect(ok(await cli(cwd, ["version", "status", version]))).toEqual(status);
    expect(historicalImage()).toEqual(before);
  }, 90_000);
});

function diagnosticNativeImage(root: string): unknown[] {
  const result: unknown[] = [];
  const visit = (file: string): void => {
    const stat = fs.lstatSync(file, { bigint: true }); expect(stat.isSymbolicLink(), file).toBe(false);
    result.push([path.relative(root, file).replaceAll("\\", "/"), stat.isDirectory() ? "directory" : "file",
      stat.mode.toString(), stat.mtimeNs.toString(), stat.dev.toString(), stat.ino.toString(), stat.isFile() ? digest(fs.readFileSync(file)) : null]);
    if (stat.isDirectory()) for (const name of fs.readdirSync(file).sort()) visit(path.join(file, name));
    else expect(stat.isFile(), file).toBe(true);
  };
  visit(root); return result;
}

describe("quality_api_tests | legacy pure diagnostic boundaries", () => {
  it("preserves twelve real public preflight errors and zero-effect details through workers and dispatch", async () => {
    type Row = { name: string; cwd: string; code: string; message: string[]; argv: string[]; call(core: T.CoreApi): T.R<object> };
    const active = legacyDiagnosticFixture("tdd-confirm"), phase = legacyDiagnosticFixture("prd-confirm");
    const emptyCommit = legacyDiagnosticFixture("tdd-confirm"), brokenIndex = legacyDiagnosticFixture(), brokenConfig = legacyDiagnosticFixture();
    const indexFile = path.join(brokenIndex, "project-docs/.meta/chunks-index.yaml"), localFile = path.join(brokenConfig, "project-docs/.meta/config.local.yaml");
    fs.writeFileSync(indexFile, "chunks: [\n"); fs.writeFileSync(localFile, "acceptanceCommand: [\n");
    const rows: Row[] = [
      { name: "existing active version", cwd: active, code: "ACTIVE_VERSION_EXISTS", message: [VERSION, "v2.0"], argv: ["version", "create", "v2.0"], call: (core) => core.version.create({ version: "v2.0" }) },
      { name: "empty direct commit", cwd: emptyCommit, code: "COMMIT_EMPTY", message: [VERSION, "working,staged"], argv: ["version", "commit", VERSION], call: (core) => core.version.commit({ version: VERSION }) },
      ...(["prd", "fsd", "tdd"] as const).flatMap((layer): Row[] => (["confirm", "revert"] as const).map((method) => ({
        name: layer + " " + method, cwd: layer === "prd" && method === "revert" ? active : phase,
        code: layer.toUpperCase() + "_LAYER_NOT_OPEN", message: [method + " 前置失败", "当前相位", "期望"],
        argv: [layer, method], call: (core: T.CoreApi) => core[layer][method](),
      }))),
      { name: "rebuild corrupt previous index", cwd: brokenIndex, code: "INDEX_UNREADABLE", message: [indexFile], argv: ["reindex"], call: (core) => core.index.rebuild() },
      { name: "sync corrupt baseline index", cwd: brokenIndex, code: "INDEX_UNREADABLE", message: [indexFile], argv: ["specgraph", "sync"], call: (core) => core.graph.sync() },
      { name: "set corrupt local configuration", cwd: brokenConfig, code: "CONFIG_UNREADABLE", message: [localFile, "本地层"], argv: ["acceptance", "set", "not executed"], call: (core) => core.acceptance.set({ command: "not executed" }) },
      { name: "run corrupt local configuration", cwd: brokenConfig, code: "CONFIG_UNREADABLE", message: [localFile, "本地层"], argv: ["acceptance", "run"], call: (core) => core.acceptance.run() },
    ];
    expect(rows).toHaveLength(12);
    const roots = [...new Set(rows.map((row) => row.cwd))], before = roots.map((root) => diagnosticNativeImage(root)), homeBefore = diagnosticNativeImage(fixtureHome!);
    for (const row of rows) {
      const core = client(row.cwd), result = await row.call(core);
      error(result, row.code);
      expect(result, row.name).toMatchObject({ ok: false, details: { effect: "none", retryable: false, issues: [] } });
      if (result.ok) throw new Error(row.name + " accepted a deliberately invalid historical request");
      for (const value of row.message) expect(result.error, row.name).toContain(value);
      const dispatched = await cli(row.cwd, row.argv); error(dispatched, row.code); expect(dispatched, row.name).toEqual(result);
      expect(roots.map((root) => diagnosticNativeImage(root)), row.name).toEqual(before);
      expect(diagnosticNativeImage(fixtureHome!), row.name).toEqual(homeBefore);
    }
  }, 30_000);


});

function settledAcceptanceFixture(exitCode: number): { cwd: string; control: string; sentinel: string; nonce: string; metadata: string } {
  const cwd = legacyDiagnosticFixture("tdd-confirm"), control = directory(), script = path.join(control, "real-acceptance.cjs");
  const sentinel = path.join(control, "actual-child.jsonl"), nonce = digest(cwd + control + String(exitCode));
  for (const value of [process.execPath, script]) expect(value).not.toMatch(/["\r\n%]/u);
  fs.writeFileSync(script, [
    "const fs=require('node:fs');",
    `fs.appendFileSync(${JSON.stringify(sentinel)},JSON.stringify({nonce:${JSON.stringify(nonce)},pid:process.pid,cwd:process.cwd(),exitCode:${exitCode}})+'\\n');`,
    "process.stdout.write('captured acceptance output');process.stderr.write('captured acceptance error');",
    `process.exit(${exitCode});`,
  ].join("\n"));
  fs.writeFileSync(path.join(cwd, "project-docs/.meta/config.local.yaml"), JSON.stringify({ acceptanceCommand: `"${process.execPath}" "${script}"` }));
  const environment = { ...process.env, GIT_OPTIONAL_LOCKS: "0" };
  const discovered = spawnSync("git", ["--no-optional-locks", "rev-parse", "--show-toplevel"], { cwd, env: environment, encoding: "utf8", windowsHide: true, timeout: 5_000 });
  expect(discovered.error).toBeUndefined(); expect(discovered.status).toBe(128); expect(discovered.stdout).toBe("");
  expect(discovered.stderr).toMatch(/not a git repository/i); expect(fs.existsSync(path.join(cwd, ".git"))).toBe(false);
  return { cwd, control, sentinel, nonce, metadata: path.join(cwd, "project-docs/.meta/versions", VERSION + ".yaml") };
}

function actualAcceptanceChild(fixture: ReturnType<typeof settledAcceptanceFixture>, expectedExit: number, expectedCalls = 1): void {
  const rows = fs.readFileSync(fixture.sentinel, "utf8").split(/\r?\n/u).filter(Boolean).map((line) => JSON.parse(line));
  expect(rows).toHaveLength(expectedCalls);
  for (const row of rows) expect(row).toEqual({ nonce: fixture.nonce, pid: expect.any(Number), cwd: fixture.cwd, exitCode: expectedExit });
  expect(rows.every((row) => Number.isInteger(row.pid) && row.pid > 0)).toBe(true);
}

describe("quality_api_tests | settled legacy acceptance rejection", () => {
  it("executes real acceptance children that write before exit seven and preserves Node and CLI rejection without inventing effects", async () => {
    const homeBefore = diagnosticNativeImage(fixtureHome ?? (directory(), fixtureHome!));
    for (const entry of ["node", "bin"] as const) for (const exitCode of [7, 0]) {
      const f = settledAcceptanceFixture(exitCode), before = snapshot(f.cwd), controlBefore = snapshot(f.control), metaBefore = parse(fs.readFileSync(f.metadata, "utf8"));
      let result: T.CoreResult, cliStatus: number | undefined;
      if (entry === "node") result = await client(f.cwd).version.confirm({ version: VERSION });
      else {
        const bin = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../dist/src/bin.js");
        const processResult = await command(f.cwd, [bin, "version", "confirm", VERSION], 20_000);
        cliStatus = processResult.status ?? -1;
        const lines = processResult.stdout.split(/\r?\n/u).filter(Boolean); expect(lines).toHaveLength(1);
        expect(processResult.stdout).not.toContain("captured acceptance"); expect(processResult.stderr).not.toContain("captured acceptance");
        result = JSON.parse(lines[0]!) as T.CoreResult;
      }
      actualAcceptanceChild(f, exitCode);
      const controlAfter = snapshot(f.control); delete controlAfter["actual-child.jsonl"]; expect(controlAfter).toEqual(controlBefore);
      if (exitCode === 7) {
        error(result, "ACCEPTANCE_FAILED");
        expect(Object.keys(result).sort()).toEqual(["code", "error", "ok"]); expect(result).not.toHaveProperty("details");
        if (result.ok) throw new Error("Real exit7 must not confirm");
        expect(result.error).toContain("exit=7"); expect(snapshot(f.cwd)).toEqual(before);
        expect(parse(fs.readFileSync(f.metadata, "utf8"))).toEqual(metaBefore);
        if (entry === "bin") expect(cliStatus).toBe(1);
        // Independent acceptance.run retains its existing business-result
        // contract; this fifth real execution cannot substitute for confirm.
        if (entry === "node") {
          const run = await client(f.cwd).acceptance.run();
          expect(run).toMatchObject({ ok: true, data: { ran: true, passed: false, exitCode: 7 } });
          actualAcceptanceChild(f, 7, 2); expect(snapshot(f.cwd)).toEqual(before);
        }
      } else {
        expect(result).toMatchObject({ ok: true, data: { version: VERSION, passed: true, code_result: null, acceptance: { ran: true, passed: true, exitCode: 0 } } });
        const after = snapshot(f.cwd), relative = path.relative(f.cwd, f.metadata).replaceAll("\\", "/"); delete before[relative]; delete after[relative];
        expect(after).toEqual(before);
        const saved = parse(fs.readFileSync(f.metadata, "utf8"));
        expect(saved).toMatchObject({ version: VERSION, phase: "tdd-confirm", code_result: null,
          confirmed_plan: { operations: [], input_fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/u), conflict_policy: "use-version" } });
        expect(saved).not.toHaveProperty("recovery_journal");
        expect(metaBefore.confirmed_plan).toBeNull(); if (entry === "bin") expect(cliStatus).toBe(0);
      }
      expect(fs.existsSync(path.join(f.cwd, ".git"))).toBe(false);
    }
    expect(diagnosticNativeImage(fixtureHome!)).toEqual(homeBefore);
  }, 30_000);


});

const trackedApiId = "[TDD]-tracked_api", trackedApiParent = "[FSD]-tracked_api:implementation";
const trackedApiPath = "src/original.bin";
function trackedApiGraph(): T.GraphChanges {
  return { nodes: { set: [], remove: [] }, add: [], remove: [], artifacts: { set: [], remove: [] },
    tests: { set: [], remove: [] }, interfaces: { set: [], remove: [] }, uses: { set: [], remove: [] } };
}

// Transport fixtures describe complete public data; they do not establish a
// migrated project or replace the real lifecycle exercised above.
function migrationCarrier(bytes: Buffer, encoding: "utf8" | "base64" = "utf8"): T.MigrationArtifactSource {
  return { path: trackedApiPath, sha256: digest(bytes), byte_length: bytes.length, mode: 0o640, encoding,
    content: bytes.toString(encoding), host_commit: "1".repeat(40) };
}

describe("module_api_api_tests | public migration sources and worker transport", () => {
  it("retains precise source selection and complete public migration carrier types", () => {
    expectTypeOf<T.Decision["action"]>().toEqualTypeOf<"add" | "modify">();
    type CorrectionApply = Extract<T.EvolutionApply, { testInputCorrection: object }>;
    type OrdinaryApply = Exclude<T.EvolutionApply, CorrectionApply>;
    expectTypeOf<OrdinaryApply["decisions"]>().toEqualTypeOf<T.Decision[]>();
    expectTypeOf<CorrectionApply["decisions"]>().toEqualTypeOf<[]>();
    expectTypeOf<T.EvolutionApplied["decisions"][number]["action"]>().toEqualTypeOf<"add" | "modify">();
    expectTypeOf<T.EvolutionAnalyze["includeArtifactPaths"]>().toEqualTypeOf<string[] | undefined>();
    expectTypeOf<T.EvolutionApply["includeArtifactPaths"]>().toEqualTypeOf<string[] | undefined>();
    expectTypeOf<keyof T.MigrationRequest>().toEqualTypeOf<"protocol" | "baselineFingerprint">();
    expectTypeOf<Extract<keyof T.VersionCreateInput, "includeArtifactPaths">>().toEqualTypeOf<never>();
    expectTypeOf<keyof T.MigrationArtifactSource>().toEqualTypeOf<"path" | "sha256" | "byte_length" | "mode" | "encoding" | "content" | "host_commit">();
    expectTypeOf<T.EvolutionContext["original_request"]>().toEqualTypeOf<string>();
    expectTypeOf<T.InterfaceReviewSubmission["mutationId"]>().toEqualTypeOf<string>();
    expectTypeOf<T.CoreApiOptions["onCredential"]>().toEqualTypeOf<T.GitCredentialHandler | undefined>();
  });

  it("transports selectors and both complete carriers through existing worker and CLI JSON boundaries without fallback", async () => {
    const cwd = directory();
    const carriers = [migrationCarrier(Buffer.from("\uFEFF雪\r\n\0END")), migrationCarrier(Buffer.from([0xff, 0x00, 0x80]), "base64")];
    const actual = await node(cwd, `
      const { default: threads } = await import("node:worker_threads");
      const { syncBuiltinESMExports } = await import("node:module");
      const { EventEmitter } = await import("node:events");
      const originalWorker = threads.Worker, calls = [], carriers = ${JSON.stringify(carriers)};
      const known = {ok:false,code:"USAGE_ERROR",error:"Selected migration source is unavailable",details:{effect:"none",retryable:false,issues:[]}};
      let mode = "known", carrierIndex = 0;
      // This replacement proves transport/result handling only. Every domain
      // write returns a refusal; the DTO response is never an apply receipt.
      threads.Worker = class extends EventEmitter {
        constructor(url, options) { super(); calls.push(structuredClone(options.workerData)); queueMicrotask(() => {
          if(mode === "unknown") this.emit("exit",0);
          else if(mode === "carrier") this.emit("message",{kind:"result",result:{ok:true,data:{carrier:carriers[carrierIndex++]}}});
          else this.emit("message",{kind:"result",result:known});
        }); }
        terminate() { return Promise.resolve(0); }
      };
      syncBuiltinESMExports();
      try {
        const {createCoreApi,dispatch} = await import(entry), core = createCoreApi();
        assert.equal(Object.values(core).reduce((n,group)=>n+Object.keys(group).length,0),47);
        const evolution = {protocol:"spec-evolution/1",kind:"analyze",includeArtifactPaths:[${JSON.stringify(trackedApiPath)}]};
        const input = {id:${JSON.stringify(trackedApiId)},parent:${JSON.stringify(trackedApiParent)},evolution};
        assert.deepEqual(await core.tdd.create(input),known); assert.deepEqual(calls.at(-1).input,input);
        const file=path.resolve("evolution.json"); fs.writeFileSync(file,JSON.stringify(evolution));
        assert.deepEqual(await dispatch(["tdd","create",input.id,"--parent",input.parent,"--evolution-file",file]),known);
        assert.deepEqual(calls.at(-1).input,input);
        const apply={...evolution,kind:"apply",decisions:[],graph:${JSON.stringify(trackedApiGraph())}};
        const request={...input,evolution:apply,contextToken:"original-token"};
        assert.deepEqual(await core.tdd.create(request),known); assert.deepEqual(calls.at(-1).input,request);
        fs.writeFileSync(file,JSON.stringify(apply));
        assert.deepEqual(await dispatch(["tdd","create",input.id,"--parent",input.parent,"--context-token","original-token","--evolution-file",file]),known);
        assert.deepEqual(calls.at(-1).input,request);
        for(const selector of [undefined,[],["src/different.bin"]]){
          const changed={...apply}; if(selector===undefined)delete changed.includeArtifactPaths; else changed.includeArtifactPaths=selector;
          assert.deepEqual(await core.tdd.create({...request,evolution:changed}),known);
          assert.deepEqual(calls.at(-1).input.evolution,changed);
        }
        assert.equal(calls.length,7); // A refusal never retries or falls back.
        const bad=await dispatch(["tdd","create",input.id,"--include-artifact-paths",${JSON.stringify(trackedApiPath)}]);
        assert.equal(bad.ok,false); assert.equal(bad.code,"USAGE_ERROR"); assert.equal(calls.length,7);
        mode="carrier";
        for(const source of carriers){
          const result=await core.tdd.create(input); assert.equal(result.ok,true);
          const copy=JSON.parse(JSON.stringify(result.data.carrier)); assert.deepEqual(copy,source);
          const bytes=Buffer.from(copy.content,copy.encoding); assert.equal(bytes.length,copy.byte_length);
          assert.equal(createHash("sha256").update(bytes).digest("hex"),copy.sha256);
        }
        mode="unknown"; const unknown=await core.tdd.create(input);
        assert.equal(unknown.ok,false); assert.equal(unknown.code,"TRANSPORT_RESULT_UNKNOWN"); assert.equal(Object.hasOwn(unknown,"details"),false);
        assert.equal(calls.length,10); assert.equal(fs.existsSync("project-docs"),false);
        process.stdout.write(JSON.stringify({calls:calls.length,carriers:carrierIndex,refusalStopped:true,unknown:true}));
      } finally {threads.Worker=originalWorker;syncBuiltinESMExports();}
    `, 4_000);
    expect(actual).toEqual({ calls: 10, carriers: 2, refusalStopped: true, unknown: true });
  });

  it("uses the actual public worker to reject migration selection in a legacy project without writes", async () => {
    const f = await fixture(), before = snapshot(f.cwd);
    const result = await f.core.tdd.create({ id: trackedApiId, parent: trackedApiParent,
      evolution: { protocol: "spec-evolution/1", kind: "analyze", includeArtifactPaths: [trackedApiPath] } });
    error(result, "USAGE_ERROR");
    expect(result).toMatchObject({ details: { effect: "none", retryable: false, issues: [] } });
    expect(snapshot(f.cwd)).toEqual(before);
  }, 20_000);
});

