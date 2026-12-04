import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { parse as parseYaml } from "yaml";
import { createCoreApi, dispatch } from "../src/index.js";
import { executeOperation } from "../src/api/operations.js";
import { encodeIndexedGraph, VersionMetaSchema } from "../src/doc-model/schemas.js";
import type * as T from "../src/index.js";

const owned = new Set<string>(), version = "v1.0", prd = "[PRD]-consumer", file = "prd/[PRD]-consumer.md";
const request = "Maintain and evolve one coherent product requirement";
const failureRequest = "Explain what happens when the requested output is unavailable.\nKeep the existing behavior for a successful request.";
const retainedDispatchFixtures = new Set<string>();
let dispatchTestTimedOut = false;
beforeEach(() => {
  if (dispatchTestTimedOut) throw new Error("Prior dispatch timeout preserved an in-flight original fixture; no later test may replace it");
});
function directory(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ait-api-dispatch-")); owned.add(root); return root;
}
afterEach((context) => {
  const timedOut = context.task.result?.errors?.some((error) => /timed out|timeout of/i.test(error.message)) ?? false;
  if (timedOut || context.task.result?.state === "fail") {
    if (timedOut) dispatchTestTimedOut = true;
    const diagnostic = directory();
    for (const root of owned) retainedDispatchFixtures.add(root);
    fs.writeFileSync(path.join(diagnostic, "retained-test-result.json"), JSON.stringify({
      test: context.task.name, timedOut, roots: [...owned],
      errors: context.task.result?.errors?.map((error) => error.message) ?? [], retained: true,
    }, null, 2) + "\n");
    console.error(JSON.stringify({ dispatchTest: context.task.name, timedOut, diagnostic, retainedRoots: [...owned] }));
  }
  if (dispatchTestTimedOut) return;
  for (const root of owned) {
    if (retainedDispatchFixtures.has(root)) continue;
    if (path.dirname(root) !== path.resolve(os.tmpdir()) || !["ait-api-dispatch-", "ait-adh-"].some((prefix) => path.basename(root).startsWith(prefix))) throw new Error("Unsafe dispatch fixture cleanup");
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
  owned.clear();
});
function bytes(root: string): Record<string, string> {
  const result: Record<string, string> = {};
  const visit = (directory: string): void => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) throw new Error("Unexpected link in dispatch fixture");
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) visit(absolute);
      else if (entry.isFile()) result[path.relative(root, absolute).replaceAll("\\", "/")] = createHash("sha256").update(fs.readFileSync(absolute)).digest("hex");
    }
  };
  visit(root); return result;
}
async function observeGeneration<Result>(root: string, call: () => Promise<Result>) {
  const nativeFs = createRequire(import.meta.url)("node:fs") as typeof fs;
  const syncRead = vi.spyOn(nativeFs, "readFileSync");
  const asyncRead = vi.spyOn(nativeFs.promises, "readFile");
  const syncOpen = vi.spyOn(nativeFs, "openSync");
  const asyncOpen = vi.spyOn(nativeFs.promises, "open");
  const asyncMkdir = vi.spyOn(nativeFs.promises, "mkdir");
  const tempDirectory = vi.spyOn(nativeFs, "mkdtempSync");
  syncBuiltinESMExports();
  try {
    const result = await call();
    const opened = [...syncOpen.mock.calls, ...asyncOpen.mock.calls];
    const relative = (file: string) => path.relative(root, file).replaceAll("\\", "/");
    const specPath = (file: unknown) => {
      if (typeof file !== "string") return [];
      const source = relative(file);
      return /^project-docs\/(?:(?:docs|versions\/[^/]+)\/(?:prd|fsd|tdd)|\.meta\/spec-lifecycle\/[^/]+\/documents)\/[^/]+\.md$/.test(source)
        ? [source] : [];
    };
    const wholeSpecReads = [...syncRead.mock.calls, ...asyncRead.mock.calls].flatMap(([file]) => specPath(file));
    const specReads = [...wholeSpecReads, ...opened.flatMap(([file, flags]) => flags === "r" ? specPath(file) : [])];
    const writePaths = opened.flatMap(([file, flags]) => {
      if (typeof file !== "string" || flags !== "wx") return [];
      return /^project-docs\//.test(relative(file)) || /\/ait-codegen-[^/]+\//.test(file.replaceAll("\\", "/")) ? [relative(file)] : [];
    });
    const bundleDirectories = [...tempDirectory.mock.calls, ...asyncMkdir.mock.calls]
      .flatMap(([directory]) => typeof directory === "string" && path.basename(directory).startsWith("ait-codegen-") ? [directory] : []);
    return { result, specReads, wholeSpecReads, writePaths, bundleDirectories };
  } finally {
    tempDirectory.mockRestore();
    asyncMkdir.mockRestore();
    asyncOpen.mockRestore();
    syncOpen.mockRestore();
    asyncRead.mockRestore();
    syncRead.mockRestore();
    syncBuiltinESMExports();
  }
}

// Node and CLI dispatch through a separate worker. Trace the same domain
// operation in this thread so these spies observe its actual filesystem calls.
async function rejectGeneration(root: string, code: string, operation: "delivery.prepare" | "generation.registerReceipt",
  input: T.DeliveryPrepareInput | T.GenerationReceiptInput, call: () => Promise<T.ApiResult<object>>): Promise<void> {
  const before = bytes(root);
  const result = await call();
  expect(result).toMatchObject({ ok: false, code });
  expect(result).not.toHaveProperty("data");

  const observed = await observeGeneration(root, () =>
    expect(executeOperation(root, operation, input)).rejects.toMatchObject({ code }));
  expect(observed.specReads).toEqual([]);
  expect(observed.writePaths).toEqual([]);
  expect(observed.bundleDirectories).toEqual([]);
  expect(bytes(root)).toEqual(before);
}

type WorkerProbeEvent = { kind: "worker-started" } | { kind: "spec-read"; file: string } |
  { kind: "test-started" } | { kind: "confirmation-read" };

function publicWorkerProbe(root: string, testFiles: readonly string[]) {
  const diagnostics = directory();
  const preload = path.join(diagnostics, "public-worker-probe.cjs");
  const trace = path.join(diagnostics, "public-worker-trace.jsonl");
  // The public API executes in a fresh worker, so the observations belong to that call.
  fs.writeFileSync(preload, String.raw`
const fs = require("node:fs");
const path = require("node:path");
const children = require("node:child_process");
const { spawn } = children;
const { syncBuiltinESMExports } = require("node:module");
const { fileURLToPath } = require("node:url");
const { workerData } = require("node:worker_threads");
const docs = path.join(workerData.cwd, "project-docs");
const confirmation = workerData.operation === "version.merge"
  ? path.join(docs, ".meta", "spec-confirmations", workerData.input.version + ".json")
  : null;
const trace = ${JSON.stringify(trace)};
const targets = ${JSON.stringify(testFiles)};
const record = event => fs.appendFileSync(trace, JSON.stringify(event) + "\n");
const recordRead = file => {
  if (file instanceof URL) file = fileURLToPath(file);
  if (Buffer.isBuffer(file)) file = file.toString();
  if (typeof file !== "string") return;
  if (confirmation !== null && path.relative(confirmation, file) === "") record({ kind: "confirmation-read" });
  const relative = path.relative(docs, file).split(path.sep).join("/");
  if (!relative.startsWith("../") && !path.isAbsolute(relative) &&
      /^(?:(?:docs|versions\/[^/]+)\/(?:prd|fsd|tdd)|\.meta\/spec-lifecycle\/[^/]+\/documents)\/.+\.md$/i.test(relative)) {
    record({ kind: "spec-read", file: relative });
  }
};
const observeRead = (owner, method, reads = () => true) => {
  const original = owner[method];
  owner[method] = function (file, ...args) {
    if (reads(args[0])) recordRead(file);
    return original.call(this, file, ...args);
  };
};
const reads = flags => typeof flags === "number" ? (flags & fs.constants.O_WRONLY) === 0 :
  flags === undefined || /^[r]|\+/.test(flags);
observeRead(fs, "readFileSync");
observeRead(fs, "readFile");
observeRead(fs.promises, "readFile");
observeRead(fs, "openSync", reads);
observeRead(fs.promises, "open", reads);
children.spawn = function (command, args, ...options) {
  const child = spawn.call(this, command, args, ...options);
  const testCommand = Array.isArray(args) && args.some(arg => arg === "--test" || arg.includes(" --test "));
  if (testCommand && args.some(arg => targets.some(target => arg.includes(target)))) {
    child.once("spawn", () => record({ kind: "test-started" }));
  }
  return child;
};
syncBuiltinESMExports();
record({ kind: "worker-started" });
`);
  const threads = createRequire(import.meta.url)("node:worker_threads") as { Worker: typeof import("node:worker_threads").Worker };
  return async <Result>(operation: "acceptance.set" | "version.confirm" | "version.merge", call: () => Promise<Result>) => {
    const Worker = threads.Worker;
    fs.writeFileSync(trace, "");
    threads.Worker = class extends Worker {
      constructor(filename: string | URL, options?: import("node:worker_threads").WorkerOptions) {
        const data = options?.workerData;
        const selected = data?.operation === operation && typeof data.cwd === "string" && path.relative(root, data.cwd) === "";
        super(filename, selected ? { ...options, execArgv: [...(options?.execArgv ?? []), "--require", preload] } : options);
      }
    };
    syncBuiltinESMExports();
    try {
      const result = await call();
      const events = fs.readFileSync(trace, "utf8").trim().split("\n").filter(Boolean)
        .map((line) => JSON.parse(line) as WorkerProbeEvent);
      expect(events.filter(({ kind }) => kind === "worker-started")).toHaveLength(1);
      return { result, events };
    } finally {
      threads.Worker = Worker;
      syncBuiltinESMExports();
    }
  };
}

const emptyGraph = (): T.GraphChanges => ({ nodes: { set: [], remove: [] }, add: [], remove: [], artifacts: { set: [], remove: [] },
  tests: { set: [], remove: [] }, interfaces: { set: [], remove: [] }, uses: { set: [], remove: [] } });
function seedHistoricalGraph(root: string): void {
  // Omitting graphSchema encodes the canonical historical /1 envelope.
  const graph = encodeIndexedGraph({ nodes: [], edges: [], artifacts: [], testCoverage: [], interfaceExports: [], dependencyUses: [] });
  if (!graph.ok) throw new Error("Could not encode the historical dispatch graph: " + graph.error);
  fs.writeFileSync(path.join(root, "project-docs", ".meta", "specgraph.yaml"), graph.data);
}

async function initialized(): Promise<string> {
  const root = directory();
  const result = await executeOperation(root, "project.init", { name: "consumer" });
  expect(result).toMatchObject({ project_model: "spec-evolution/1", specification_state: "empty" });
  return root;
}
async function active(): Promise<string> {
  const root = await initialized();
  await executeOperation(root, "version.create", { version }); return root;
}

async function firstPrd(root: string, userRequest = request): Promise<void> {
  const api = publicClient(root);
  const context = publicDiscussion(publicData(await api.prd.create({ id: prd,
    evolution: { protocol: "spec-evolution/1", kind: "analyze", userRequest },
  }), "first PRD discussion"));
  const graph = emptyGraph();
  graph.nodes.set = [{ id: prd, file, layer: "prd", containing_chunk: null, role: "root" },
    { id: prd + ":manage", file, layer: "prd", containing_chunk: prd, role: "responsibility" }];
  const decisions: T.Decision[] = [
    { id: prd, action: "add", reason: "Establish product scope", placement: { file, after_chunk: null },
      content: "<!-- @id:" + prd + " -->\n## Product requirements\nManage coherent, traceable project requirements.\n" },
    { id: prd + ":manage", action: "add", reason: "State the user-visible requirement", placement: { file, after_chunk: prd },
      content: "<!-- @id:" + prd + ":manage -->\n### Requirement management\n**用户故事:** 作为开发者，我希望维护完整需求，以便持续演进。\n\n#### 验收标准\n1. WHEN 用户提出修改 THEN 系统 SHALL 保留既有需求身份并提供变更分析。\n" },
  ];
  const written = publicWritten(publicData(await api.prd.create({ id: prd, contextToken: context.context_token,
    evolution: { protocol: "spec-evolution/1", kind: "apply", userRequest, decisions, graph },
  }), "first PRD apply"));
  expect(written.evolution.decisions).toEqual([{ id: prd, action: "add" }, { id: prd + ":manage", action: "add" }]);
}

/** Each client is bound through the actual public constructor, with no domain result mock. */
function publicClient(root: string): T.CoreApi {
  const previous = process.cwd(); process.chdir(root);
  try { return createCoreApi(); } finally { process.chdir(previous); }
}
function publicData<Value extends object>(result: T.ApiResult<Value>, label: string): Value {
  if (!result.ok) throw new Error(label + ": " + JSON.stringify(result));
  return result.data;
}
function publicDiscussion(result: T.DocumentResult, label?: string): T.EvolutionDiscussionResult {
  if (result.mode !== "discussion-context" || result.evolution === undefined) {
    throw new Error(label === undefined ? "Expected the complete public evolution discussion" : `${label}: expected the complete public evolution discussion`);
  }
  return result as T.EvolutionDiscussionResult;
}
function completePrd(discussion: T.EvolutionDiscussionResult, prdFile: string, expected: string, ids: string[]) {
  const documents = discussion.evolution.sources.filter((source) =>
    source.view === "current" && source.file === prdFile && source.projection === "document");
  expect(documents).toHaveLength(1);
  const document = documents[0]!;
  const hash = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
  expect(document.content).toBe(expected);
  expect(document.hash).toBe(hash(expected));
  const starts = ids.map((id) => expected.indexOf(`<!-- @id:${id} -->`));
  const chunks = new Map(ids.map((id, index) => {
    const start = starts[index]!, end = starts[index + 1] ?? expected.length;
    expect(start, `Missing or out-of-order fixture chunk ${id}`).toBeGreaterThanOrEqual(0);
    expect(end, `Empty or out-of-order fixture chunk ${id}`).toBeGreaterThan(start);
    return [id, expected.slice(start, end)] as const;
  }));
  expect(document.covered_chunks.map(({ id, file, hash }) => ({ id, file, hash }))).toEqual(
    expect.arrayContaining([...chunks].map(([id, content]) => ({ id, file: prdFile, hash: hash(content) }))),
  );
  expect(document.covered_chunks).toHaveLength(ids.length);
  expect(discussion.evolution.required_decisions).toEqual(
    expect.arrayContaining([...chunks].map(([id, content]) => ({ id, before_hash: hash(content) }))),
  );
  expect(discussion.evolution.required_decisions).toHaveLength(ids.length);
  return chunks;
}

function exportedRelations(graph: Pick<T.GraphExportResult, "specs" | "edges">) {
  const ids = new Map(graph.specs.map(({ uri, chunk_id }) => [uri, chunk_id]));
  expect(ids.size).toBe(graph.specs.length);
  return graph.edges.map(({ src, dst, rel }) => {
    const source = ids.get(src), target = ids.get(dst);
    if (source === undefined || target === undefined) throw new Error("Exported edge has an unknown URI endpoint");
    return { src: source, dst: target, rel };
  });
}

function publicWritten(result: T.DocumentResult): T.EvolutionWrittenResult {
  if (result.mode !== "written" || result.evolution === undefined) throw new Error("Expected the complete public written evolution result");
  return result as T.EvolutionWrittenResult;
}

function repositoryFixture(): { root: string; home: string; environment: NodeJS.ProcessEnv } {
  const base = directory();
  const root = path.join(base, "project");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ait-adh-"));
  owned.add(home);
  fs.mkdirSync(root);
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, "xdg"),
    GIT_CONFIG_GLOBAL: path.join(home, "gitconfig"), GIT_CONFIG_SYSTEM: path.join(home, "gitconfig"), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_COUNT: "0",
    GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "", SSH_ASKPASS: "", GIT_AUTHOR_NAME: "dispatch_state", GIT_AUTHOR_EMAIL: "dispatch@example.invalid",
    GIT_COMMITTER_NAME: "dispatch_state", GIT_COMMITTER_EMAIL: "dispatch@example.invalid" };
  for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_COMMON_DIR", "GIT_NAMESPACE", "GIT_CONFIG", "GIT_CONFIG_PARAMETERS", "GIT_TEMPLATE_DIR"]) delete env[key];
  fs.writeFileSync(path.join(base, "fixture-resources.json"), JSON.stringify({ root, home }, null, 2) + "\n");
  return { root, home, environment: env };
}

async function withDispatchRepositories(
  exercise: (sandbox: {
    fixture: ReturnType<typeof repositoryFixture>;
    project: { cwd: string; docsRoot: string; metaRoot: string };
    client: T.CoreApi;
    git: (directory: string, args: string[]) => string;
  }) => Promise<void>,
  format: "historical" | "direct" = "historical",
): Promise<void> {
  const { spawnSync } = await import("node:child_process");
  const fixture = repositoryFixture(), project = {
    cwd: fixture.root, docsRoot: path.join(fixture.root, "project-docs/docs"), metaRoot: path.join(fixture.root, "project-docs/.meta"),
  };
  const environmentKeys = [...new Set([...Object.keys(process.env), ...Object.keys(fixture.environment), "TMP", "TEMP", "TMPDIR"])];
  const previousEnvironment = new Map(environmentKeys.map((key) => [key, process.env[key]]));
  for (const key of environmentKeys) { const value = fixture.environment[key]; if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  const mutableOs = createRequire(import.meta.url)("node:os") as typeof os;
  const homeSpy = vi.spyOn(mutableOs, "homedir").mockReturnValue(fixture.home); syncBuiltinESMExports();
  const client = publicClient(fixture.root);
  const git = (directory: string, args: string[]): string => {
    const result = spawnSync("git", ["--no-optional-locks", ...args], { cwd: directory, env: process.env, windowsHide: true, encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0); return result.stdout.trim();
  };
  try {
    // Establish this fresh fixture's own identity before either repository or
    // version source exists. Author environment alone is not Git user config.
    const gitConfig = path.join(fixture.home, "gitconfig");
    expect(fixture.environment.GIT_CONFIG_GLOBAL).toBe(gitConfig);
    expect(fixture.environment.GIT_CONFIG_SYSTEM).toBe(gitConfig);
    for (const [key, value] of [["user.name", "dispatch_scope"], ["user.email", "scope@example.invalid"],
      ["commit.gpgsign", "false"], ["tag.gpgsign", "false"]]) git(fixture.root, ["config", "--file", gitConfig, key!, value!]);
    git(fixture.root, ["init", "-b", "main"]); git(fixture.root, ["config", "user.name", "dispatch_scope"]);
    git(fixture.root, ["config", "user.email", "scope@example.invalid"]); git(fixture.root, ["commit", "--allow-empty", "-m", "scope fixture baseline"]);
    publicData(await client.project.init({ name: "dispatch_scope" }), "initialize isolated dispatch project");
    if (format === "historical") {
      seedHistoricalGraph(fixture.root);
      expect(publicData(await client.version.create({ version }), "open isolated dispatch version").graph_schema).toBe("ait-specgraph/1");
    }
    for (const repository of [fixture.root, path.dirname(project.docsRoot)]) {
      expect(path.resolve(git(repository, ["rev-parse", "--show-toplevel"]))).toBe(path.resolve(repository));
      expect(path.resolve(git(repository, ["rev-parse", "--absolute-git-dir"]))).toBe(path.join(repository, ".git"));
      expect(git(repository, ["config", "--get", "user.name"])).toBe("dispatch_scope");
      expect(git(repository, ["config", "--get", "user.email"])).toBe("scope@example.invalid");
      expect(git(repository, ["config", "--get", "commit.gpgsign"])).toBe("false");
      expect(git(repository, ["config", "--get", "tag.gpgsign"])).toBe("false");
      expect(git(repository, ["remote"])).toBe("");
      expect(git(repository, ["tag", "--list", version])).toBe("");
      expect(git(repository, ["diff", "--cached", "--name-only"])).toBe("");
    }
    await exercise({ fixture, project, client, git });
  } finally {
    homeSpy.mockRestore(); syncBuiltinESMExports();
    for (const [key, value] of previousEnvironment) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  }
}

// Preserve the original real iteration: three design layers, two artifacts,
// three independent TEST processes, final confirmation and merge.
async function verifyRealNormalLifecycle(): Promise<void> {
  await withDispatchRepositories(async ({ fixture, project, client, git }) => {
    const h = (value: Uint8Array | string): string => createHash("sha256").update(value).digest("hex");
    const call = async (operation: string, input?: object): Promise<Record<string, unknown>> => {
      const [group, name] = operation.split(".") as [keyof T.CoreApi, string];
      const members = client[group] as unknown as Record<string, (value?: object) => Promise<T.ApiResult<Record<string, unknown>>>>;
      return publicData(await members[name]!(input), operation);
    };
    const p = "[PRD]-scope", f = "[FSD]-scope", value = "[TDD]-scope_value", tests = "[TDD]-scope_tests";
    const files: Record<string, string> = { [p]: "prd/" + p + ".md", [f]: "fsd/" + f + ".md", [value]: "tdd/" + value + ".md", [tests]: "tdd/" + tests + ".md" };
    const spec = (id: string, title: string, body: string, fsd = false): string => `<!-- @id:${id} -->\n## ${title}\n${body}\n${fsd ? "### 对外接口\n" : ""}`;
    const reason = "Review this real one-module file contract and preserve complete traceability";
    const write = async (layer: "prd" | "fsd" | "tdd", id: string, parent: string | undefined,
      wanted: Array<{ id: string; content: string; role: "root" | "responsibility" | "test" }>, delta: T.GraphChanges): Promise<void> => {
      const identity = { id, file: files[id]!, ...(parent === undefined ? {} : { parent }) };
      const context = await call(layer + ".create", { ...identity, evolution: { protocol: "spec-evolution/1", kind: "analyze", ...(layer === "prd" ? { userRequest: "Deliver one exact file value with independent unit, module and test-quality acceptance" } : {}) } }) as unknown as T.EvolutionDiscussionResult;
      expect(context.mode).toBe("discussion-context"); expect(context.evolution.pending_origins ?? []).toEqual([]);
      const currentDocument = context.evolution.sources.find((source) =>
        source.view === "current" && source.file === identity.file && source.projection === "document");
      const existingIds = new Set(currentDocument?.covered_chunks.map(({ id }) => id));
      const decisions: T.Decision[] = [];
      let after: string | null = null;
      for (const chunk of wanted) {
        if (!existingIds.has(chunk.id)) {
          decisions.push({ id: chunk.id, action: "add", content: chunk.content, reason, placement: { file: files[id]!, after_chunk: after } });
          delta.nodes.set.push({ id: chunk.id, file: files[id]!, layer, containing_chunk: chunk.role === "root" ? null : id, role: chunk.role });
        }
        after = chunk.id;
      }
      await call(layer + ".create", { ...identity, contextToken: context.context_token, evolution: { protocol: "spec-evolution/1", kind: "apply", decisions, graph: delta,
        ...(layer === "prd" ? { userRequest: context.evolution.original_request } : {}) } });
    };
    await write("prd", p, undefined, [
      { id: p, role: "root", content: spec(p, "Exact file product", "Produce one deterministic value file and verify its complete module behavior.") },
      { id: p + ":value", role: "responsibility", content: spec(p + ":value", "Exact value", "**用户故事:** 作为调用者，我希望获得固定内容的制品文件，以便独立核验完整交付。\n#### 验收标准\n1. WHEN 读取生成文件 THEN 系统 SHALL 返回精确 answer=42 加换行。\n2. WHEN 验证模块 THEN 系统 SHALL 独立执行单元、模块和测试质量判据。") },
      { id: p + ":review", role: "responsibility", content: spec(p + ":review", "Independent review", "**用户故事:** 作为审阅者，我希望核验交付，以便独立确认文件的实际内容。\n#### 验收标准\n1. WHEN 核验制品 THEN 系统 SHALL 提供可比较的文件内容。") },
    ], emptyGraph()); await call("prd.confirm");
    const fd = emptyGraph(); fd.add.push({ src: p, dst: f, rel: "derives" }, { src: p + ":value", dst: f + ":value", rel: "derives" },
      { src: p + ":review", dst: f + ":value", rel: "derives" });
    await write("fsd", f, p, [
      { id: f, role: "root", content: spec(f, "Value module", "Own one deterministic text artifact. No runtime function, service or external API is exported.", true) },
      { id: f + ":value", role: "responsibility", content: spec(f + ":value", "Value file", "Produce fixtures/value.txt with the exact UTF-8 bytes answer=42 followed by LF. No executable API or dependency is exported.", true) },
      { id: f + ":TEST", role: "test", content: spec(f + ":TEST", "Whole value module acceptance", "### 验收标准\n1. WHEN module_scope runs in its own filtered Node test process THEN assert the real artifact is exactly the ten UTF-8 bytes answer=42 followed by LF.\n2. WHEN the module reads the artifact THEN assert its raw bytes remain unchanged and no hidden output is accepted.\n3. The module process must actually pass independently; the unit_value result does not replace module_scope.", true) },
    ], fd);
    const review = await call("fsd.confirm", { reviewContext: true }) as unknown as T.InterfaceReviewContext;
    expect(review.targets).toEqual([]);
    const beforeInspection = bytes(fixture.root);
    const plainInspection = publicData(await client.version.inspect({ version }), "inspect the explicit version");
    expect(plainInspection).toMatchObject({ version, phase: "fsd-creating" });
    expect(plainInspection).not.toHaveProperty("review_context");
    expect(publicData(await client.version.inspect({ version, includeReviewContext: true }), "inspect with interface review context"))
      .toMatchObject({ version, phase: "fsd-creating", review_context: { targets: [] } });
    expect(bytes(fixture.root)).toEqual(beforeInspection);
    const confirmedFsd = await call("fsd.confirm");
    expect(confirmedFsd).toMatchObject({ phase: "fsd-confirm", interface_review: { state: "valid", required_targets: [], valid_targets: [] } });
    const tddChunks = (id: string, body: string, criteria: string): Array<{ id: string; role: "root" | "test"; content: string }> => [
      { id, role: "root", content: spec(id, "Unique artifact contract", body) }, { id: id + ":TEST", role: "test", content: spec(id + ":TEST", "Independent file unit criteria", criteria) },
    ];
    const td = emptyGraph(); td.add.push({ src: f + ":TEST", dst: tests, rel: "details" }); td.artifacts.set.push({ tdd_root: tests, target_file: "tests/scope_value.test.mjs" });
    td.tests.set.push({ test_chunk: tests + ":TEST", kind: "unit", test_tdd_roots: [tests], subjects: [tests], child_tests: [], unit_targets: [], runs: [{ id: "quality_scope", test_tdd_root: tests, scenario_chunk: null }] },
      { test_chunk: f + ":TEST", kind: "module", test_tdd_roots: [tests], subjects: [f + ":value"], child_tests: [], unit_targets: [], runs: [{ id: "module_scope", test_tdd_root: tests, scenario_chunk: tests + ":TEST" }] });
    await write("tdd", tests, f + ":TEST", tddChunks(tests,
      "Generate one Node test artifact at tests/scope_value.test.mjs. Import node:test, node:assert/strict and node:fs. Independently named unit_value and module_scope read ../fixtures/value.txt and require exact answer=42 plus LF. module_scope checks raw bytes remain unchanged after reading. quality_scope independently verifies the assertion accepts the correct value and rejects a different value; all three names are anchored process filters.",
      "### 验收标准\n1. WHEN quality_scope executes THEN assert the actual comparison helper accepts answer=42 plus LF.\n2. WHEN the same helper receives answer=41 plus LF THEN assert it throws rather than reporting success.\n3. quality_scope must actually pass in its own filtered Node test process independently from unit_value and module_scope."), td);
    const vd = emptyGraph(); vd.add.push({ src: f + ":value", dst: value, rel: "details" }); vd.artifacts.set.push({ tdd_root: value, target_file: "fixtures/value.txt" });
    vd.tests.set.push({ test_chunk: value + ":TEST", kind: "unit", test_tdd_roots: [tests], subjects: [value], child_tests: [], unit_targets: [], runs: [{ id: "unit_value", test_tdd_root: tests, scenario_chunk: null }] },
      { test_chunk: f + ":TEST", kind: "module", test_tdd_roots: [tests], subjects: [f + ":value"], child_tests: [], unit_targets: [value + ":TEST"], runs: [{ id: "module_scope", test_tdd_root: tests, scenario_chunk: tests + ":TEST" }] });
    const valueChunks = tddChunks(value, "The only output is fixtures/value.txt with exactly ten UTF-8 ASCII bytes answer=42 followed by one LF. No code, API, BOM, extra text or other file is produced.", "### 验收标准\n1. WHEN unit_value reads the actual unique artifact THEN assert its exact bytes equal answer=42 plus LF and its length is ten.\n2. WHEN the artifact is empty, changed or absent THEN the real read or exact comparison must fail.\n3. unit_value must actually pass in its own filtered Node test process; module and quality outcomes cannot substitute for it.");
    await write("tdd", value, f + ":value", valueChunks, vd);
    const beforePendingReads = bytes(fixture.root);
    const graph = publicData(await client.graph.export({ version }), "export the current TEST coverage and design owners");
    expect(exportedRelations(graph)).toEqual(expect.arrayContaining([
      { src: f + ":TEST", dst: tests, rel: "details" }, { src: f + ":value", dst: value, rel: "details" },
    ]));
    expect(graph.specs.find(({ chunk_id }) => chunk_id === f + ":TEST")?.metadata.test_coverage).toMatchObject({
      kind: "module", subjects: [f + ":value"], testTdds: [files[tests]], unitTargets: [value + ":TEST"],
    });
    const testBinding = { tdd: files[tests], owner: tests, target: "tests/scope_value.test.mjs" };
    expect(graph.specs.find(({ chunk_id }) => chunk_id === tests)?.metadata.artifact_binding).toEqual(testBinding);
    const closure = publicData(await client.version.inspect({ version }), "inspect covered TDD sources");
    expect(closure.evolution).toBeDefined();
    const pending = closure.evolution!.pending.filter(({ layer }) => layer === "tdd");
    expect(pending.length).toBeGreaterThan(0);
    const sourceBatch = pending[0]?.targets?.[0]?.sources[0]?.batch_id;
    expect(sourceBatch).toMatch(/^chg-[a-f0-9]{64}$/);
    const expectedSources = valueChunks.map(({ id }) => ({ source_id: id, batch_id: sourceBatch, confirmation_id: null }));
    for (const item of pending) {
      expect(item).toMatchObject({ root_id: tests, file: files[tests], causes: [tests],
        targets: [{ id: tests, state: "ready", blocked_by: [] }] });
      expect(item.targets![0]!.sources).toHaveLength(expectedSources.length);
      expect(item.targets![0]!.sources).toEqual(expect.arrayContaining(expectedSources));
    }
    const testIntent = { id: tests, parent: f + ":TEST", file: files[tests]! };
    const testDiscussion = publicDiscussion(publicData(await client.tdd.create({ ...testIntent,
      evolution: { protocol: "spec-evolution/1", kind: "analyze" },
    }), "discuss the covered TDD changes for the test design"));
    const changes = testDiscussion.evolution.upstream_changes;
    expect(changes?.map(({ source_id }) => source_id).sort()).toEqual(valueChunks.map(({ id }) => id).sort());
    for (const { id, content } of valueChunks) {
      expect(changes?.find(({ source_id }) => source_id === id)).toMatchObject({
        batch_id: sourceBatch, before: null, after: expect.stringContaining(content.slice(content.indexOf("\n") + 1).trimEnd()),
        target_ids: [tests],
      });
    }
    expect(bytes(fixture.root)).toEqual(beforePendingReads);
    const removeTestOwner = emptyGraph();
    removeTestOwner.artifacts.remove.push(tests);
    const ownerError = `Current artifact ${testBinding.target} must retain its TDD owner.`;
    expect(await client.tdd.create({ ...testIntent, contextToken: testDiscussion.context_token,
      evolution: { protocol: "spec-evolution/1", kind: "apply", decisions: [], graph: removeTestOwner },
    })).toMatchObject({ ok: false, code: "MUTATION_CONFLICT", error: ownerError, details: { effect: "none",
      issues: [{ code: "MUTATION_CONFLICT", message: ownerError, chunk_id: tests, file: testIntent.file }],
    } });
    const afterOwnerRejection = publicData(await client.graph.export({ version }), "verify the rejected removal preserved the test artifact binding");
    expect(afterOwnerRejection.specs.find(({ chunk_id }) => chunk_id === tests)?.metadata.artifact_binding).toEqual(testBinding);
    expect(bytes(fixture.root)).toEqual(beforePendingReads);
    const consumed = publicWritten(publicData(await client.tdd.create({ ...testIntent, contextToken: testDiscussion.context_token,
      evolution: { protocol: "spec-evolution/1", kind: "apply", decisions: [], graph: emptyGraph() },
    }), "accept the covered sources for the existing test design"));
    expect(consumed.chunks).toEqual([]);
    const reviewed = publicData(await client.version.inspect({ version }), "inspect the test design after source acceptance");
    expect(reviewed.evolution?.pending.filter(({ layer }) => layer === "tdd")).toEqual([]);
    const tddIntent = { id: value, parent: f + ":value", file: files[value]! };
    const tddDiscussion = publicDiscussion(publicData(await client.tdd.create({ ...tddIntent,
      evolution: { protocol: "spec-evolution/1", kind: "analyze" },
    }), "discuss the implementation TDD with no pending sources"));
    const beforeRemoval = bytes(fixture.root), removeOwner = emptyGraph();
    removeOwner.artifacts.remove.push(value);
    const scopeError = `Target ${value} was not selected for this discussion`;
    expect(await client.tdd.create({ ...tddIntent, contextToken: tddDiscussion.context_token,
      evolution: { protocol: "spec-evolution/1", kind: "apply", decisions: [], graph: removeOwner },
    })).toMatchObject({ ok: false, code: "SPEC_INVALID", error: scopeError, details: { effect: "none",
      issues: [{ code: "SPEC_INVALID", message: scopeError, chunk_id: value, file: tddIntent.file }],
    } });
    expect(bytes(fixture.root)).toEqual(beforeRemoval);
    await call("tdd.confirm");
    const query = await call("graph.query", { version, target: f + ":value" }) as unknown as T.DepsResult;
    expect(query).toMatchObject({ found: true, target: f + ":value", direction: "both" });
    expect(query.edges).toEqual(expect.arrayContaining([
      expect.objectContaining({ src: p + ":value", dst: f + ":value", rel: "derives" }),
      expect.objectContaining({ src: f + ":value", dst: value, rel: "details" }),
    ]));
    expect(await call("graph.query", { version, target: f + ":value", rels: [] })).toMatchObject({ found: true, edges: [] });
    const inbound = await call("graph.query", { version, target: f + ":value", direction: "in", rels: ["derives"] }) as unknown as T.DepsResult;
    expect(inbound).toMatchObject({ direction: "in", edges: expect.arrayContaining([
      expect.objectContaining({ src: p + ":value", dst: f + ":value", rel: "derives" }),
      expect.objectContaining({ src: p + ":review", dst: f + ":value", rel: "derives" }),
    ]) });
    expect(inbound.edges).toHaveLength(2);
    expect(await call("graph.query", { version, target: f + ":value", direction: "out", rels: ["details"], includePendingOrigins: true })).toMatchObject({ direction: "out", edges: [expect.objectContaining({ dst: value, rel: "details" })], pending_origins: [], origin_edges: [] });
    const failureMarker = path.join(fixture.home, "fail-module-scope");
    let legacyToken: string | undefined;
    const outputs: Record<string, string> = { [value]: "answer=42\n", [tests]: [
      "import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';",
      "const target=new URL('../fixtures/value.txt',import.meta.url),expected='answer=42\\n';",
      "const check=x=>assert.equal(x,expected);",
      "test('unit_value',()=>check(fs.readFileSync(target,'utf8')));",
      "test('module_scope',()=>{const before=fs.readFileSync(target);check(before.toString('utf8'));assert.deepEqual(fs.readFileSync(target),before);assert.equal(before.length,10);assert.equal(fs.existsSync(" + JSON.stringify(failureMarker) + "),false,'intentional module failure');});",
      "test('quality_scope',()=>{check(expected);assert.throws(()=>check('answer=41\\n'));});",
    ].join("\n") + "\n" };
    for (const id of [value, tests]) {
      const delivery = await call("delivery.prepare", { version, tddRootId: id }) as unknown as T.MemoryDelivery;
      expect(delivery.tdd_root).toBe(id); expect(delivery.content).toContain(p); expect(delivery.content).toContain(id);
      expect(delivery).not.toHaveProperty("owner_chunk_id");
      expect(delivery).not.toHaveProperty("owner_kind");
      expect(delivery.bytes).toBe(Buffer.byteLength(delivery.content)); expect(delivery.sha256).toBe(h(delivery.content));
      const target = path.join(fixture.root, delivery.target_file); fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, outputs[id]!);
      const receipt = await call("generation.registerReceipt", { generationToken: delivery.generation_token });
      expect(receipt).toMatchObject({ tdd_root: id, version, target_file: delivery.target_file,
        bundle_sha256: delivery.sha256, artifact_sha256: h(fs.readFileSync(target)), generated_at: expect.any(String) });
      if (id === value) {
        legacyToken = delivery.generation_token;
        const beforeRepeat = bytes(fixture.root);
        const previousDirectory = process.cwd();
        process.chdir(fixture.root);
        try {
          const repeated = await dispatch(["codegen", "receipt", "--generation-token", delivery.generation_token]);
          expect(publicData(repeated, "CLI resubmission of the registered Node receipt")).toEqual(receipt);
        } finally {
          process.chdir(previousDirectory);
        }
        expect(bytes(fixture.root)).toEqual(beforeRepeat);
      }
    }
    const planRuns = [
      { id: "unit_value", testChunkId: value + ":TEST" }, { id: "module_scope", testChunkId: f + ":TEST" }, { id: "quality_scope", testChunkId: tests + ":TEST" },
    ].map((run, index) => ({ ...run, command: `"${process.execPath}" --test --test-name-pattern="^${run.id}$" "tests/scope_value.test.mjs"`, ...(index === 0 ? {} : { timeoutMs: 20_000, after: [] }) }));
    const beforePrematureMerge = bytes(fixture.root);
    expect(await client.version.merge({ version })).toMatchObject({ ok: false, code: "CONFIRMATION_REQUIRED", details: { effect: "none" } });
    expect(await client.version.merge({ version, confirmationToken: "unexpected-input" } as T.VersionMutationInput))
      .toMatchObject({ ok: false, code: "USAGE_ERROR", details: { effect: "none" } });
    expect(bytes(fixture.root)).toEqual(beforePrematureMerge);
    const receipts = publicData(await client.generation.status({ version }), "read the two generated historical-format artifacts");
    expect(receipts.items).toHaveLength(2);
    expect(receipts.items.map(({ tdd_root }) => tdd_root).sort()).toEqual([value, tests].sort());
    for (const item of receipts.items) expect(item).toMatchObject({ receipt_present: true, artifact_state: "loaded" });
    const policy = publicData(await client.governance.getPolicy(), "read the effective receipt policy");
    await call("acceptance.set", { command: "node --test", plan: { protocol: "spec-evolution/1", version, runs: planRuns } });
    const accepted = await call("acceptance.run") as unknown as T.AcceptanceResult;
    expect(accepted).toMatchObject({ ran: true, passed: true, exitCode: 0, layered: { complete: true, uncovered_runs: [] } });
    for (const run of planRuns) expect(accepted.layered!.evidence.filter((item) => item.run_id === run.id)).toHaveLength(1);


    const configured = await call("acceptance.show") as unknown as T.AcceptanceConfigResult;
    expect(configured.layered?.plan?.runs.map((run) => run.id)).toEqual(planRuns.map((run) => run.id));
    expect(configured.layered?.plan?.runs[0]).toMatchObject({ command: planRuns[0]!.command, after: [], timeoutMs: 600000 });
    const assertPassedRuns = (result: T.AcceptanceResult): T.TestEvidence[] => {
      expect(result).toMatchObject({ ran: true, passed: true, exitCode: 0, layered: { complete: true, uncovered_runs: [], uncovered_targets: [] } });
      const expectedRuns = planRuns.map((run) => run.id).sort();
      const evidence = result.layered!.evidence;
      expect(evidence.map((item) => item.run_id).sort()).toEqual(expectedRuns);
      for (const item of evidence) {
        expect(item).toMatchObject({ status: "passed", exit_code: 0, signal: null, reason: null,
          source_fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/), started_at: expect.any(String), finished_at: expect.any(String), log_ref: null });
        expect(item).not.toHaveProperty("attempt");
      }
      return evidence;
    };
    const standaloneEvidence = assertPassedRuns(accepted);
    const previous = publicData(await client.version.confirm({ version }), "public first final confirmation");
    const previousEvidence = assertPassedRuns(previous.acceptance);
    const standaloneIds = new Set(standaloneEvidence.map((item) => item.evidence_id));
    for (const item of previousEvidence) expect(standaloneIds.has(item.evidence_id)).toBe(false);

    // The test process observes this fixture input outside the project. The
    // configured plan, specifications and governed test artifact stay identical.
    fs.writeFileSync(failureMarker, "fail module once\n", "utf8");
    try {
      expect(await client.version.confirm({ version })).toMatchObject({ ok: false, code: "ACCEPTANCE_FAILED" });
      const failed = publicData(await client.version.inspect({ version }), "failed re-confirmation inspection");
      expect(failed.confirmation.state).toBe("missing");
      expect(failed.acceptance).toMatchObject({ complete: false, evidence: expect.arrayContaining([
        expect.objectContaining({ run_id: "module_scope", status: "failed", exit_code: 1, signal: null, log_ref: null }),
      ]) });
      expect(await client.version.merge({ version })).toMatchObject({ ok: false, code: "CONFIRMATION_REQUIRED" });
    } finally {
      fs.rmSync(failureMarker, { force: true });
    }
    const confirmed = publicData(await client.version.confirm({ version }), "public confirmation retry");
    expect(confirmed).toMatchObject({ version, passed: true, code_result: expect.any(String),
      planned_operations: receipts.items.length,
      generation_receipts: { enforcement: policy.generation_receipts.enforcement, passed: true, findings: [] } });
    const confirmationEvidence = assertPassedRuns(confirmed.acceptance);
    const earlierIds = new Set([...standaloneEvidence, ...previousEvidence].map((item) => item.evidence_id));
    for (const item of confirmationEvidence) expect(earlierIds.has(item.evidence_id)).toBe(false);
    const inspection = publicData(await client.version.inspect({ version }), "confirmed version inspection");
    expect(inspection.confirmation).toMatchObject({ state: "valid", planned_operations: confirmed.planned_operations,
      plan_fingerprint: confirmed.plan_fingerprint });
    expect(inspection.evolution).toMatchObject({ protocol: "spec-evolution/1", original_request: "Deliver one exact file value with independent unit, module and test-quality acceptance", pending: [] });
    expect(inspection.acceptance?.evidence).toEqual(expect.arrayContaining(confirmationEvidence));
    const confirmedTarget = path.join(fixture.root, "fixtures/value.txt");
    fs.writeFileSync(confirmedTarget, "answer=stale\n");
    try {
      const beforeStaleMerge = bytes(fixture.root);
      expect(await client.version.merge({ version })).toMatchObject({ ok: false, code: "CONFIRMATION_STALE", details: { effect: "none" } });
      expect(bytes(fixture.root)).toEqual(beforeStaleMerge);
    } finally {
      fs.writeFileSync(confirmedTarget, outputs[value]!);
    }
    const observedMerge = await publicWorkerProbe(fixture.root, ["tests/scope_value.test.mjs"])(
      "version.merge", () => client.version.merge({ version }));
    const merged = publicData(observedMerge.result, "merge through the public version operation");
    expect(observedMerge.events.filter(({ kind }) => kind === "confirmation-read")).toHaveLength(1);
    expect(observedMerge.events.filter(({ kind }) => kind === "test-started")).toEqual([]);
    const docsRepo = path.dirname(project.docsRoot);
    const docsCommit = git(docsRepo, ["rev-parse", "HEAD"]);
    const tagCommit = git(docsRepo, ["rev-parse", "refs/tags/" + version + "^{commit}"]);
    expect(tagCommit).toBe(docsCommit);
    const mergedMeta = VersionMetaSchema.parse(parseYaml(git(docsRepo, ["show", docsCommit + ":.meta/versions/" + version + ".yaml"])));
    expect(mergedMeta).toMatchObject({ version, phase: "merged", code_result: confirmed.code_result,
      revert_anchor: { docs_ref: version, code_result: confirmed.code_result },
      lifecycle: { mutationRevision: expect.stringMatching(/^[a-f0-9]{64}$/) } });
    expect(merged).toMatchObject({ version, commit: docsCommit, git: "committed", tag_created: true,
      plan_fingerprint: mergedMeta.lifecycle?.mutationRevision, generation_receipts: confirmed.generation_receipts,
      warnings: confirmed.warnings });
    expect(git(fixture.root, ["rev-parse", "HEAD"])).toBe(confirmed.code_result);
    expect(fs.readFileSync(path.join(fixture.root, "fixtures/value.txt"), "utf8")).toBe("answer=42\n");
    const beforeHistoricalRead = bytes(fixture.root);
    const historical = publicData(await client.version.inspect({ version }), "merged version historical inspection");
    expect(historical.phase).toBe("merged");
    expect(historical.acceptance?.evidence).toEqual(expect.arrayContaining(confirmationEvidence));
    const historicalGraph = publicData(await client.graph.export({ version }), "read the merged historical graph");
    const baselineGraph = publicData(await client.graph.export(), "read the current baseline graph");
    expect(historicalGraph.specs.length).toBeGreaterThan(0);
    expect([...merged.merged_chunks].sort()).toEqual(historicalGraph.specs.map(({ chunk_id }) => chunk_id).sort());
    expect(exportedRelations(historicalGraph)).toEqual(exportedRelations(baselineGraph));
    expect(bytes(fixture.root)).toEqual(beforeHistoricalRead);
    if (legacyToken === undefined) throw new Error("Missing the real previous-version generation token");
    const previousToken = legacyToken;
    const previousReceipt = { generationToken: previousToken };
    await rejectGeneration(fixture.root, "NO_ACTIVE_VERSION", "generation.registerReceipt", previousReceipt,
      () => client.generation.registerReceipt(previousReceipt));

    const next = "v1.1";
    expect(publicData(await client.version.create({ version: next }), "open from the merged baseline")).toMatchObject({ based_on: version });
    const beforeInheritedRead = bytes(fixture.root);
    expect(publicData(await client.graph.export(), "read the baseline with an empty active delta")).toEqual(baselineGraph);
    const inheritedGraph = publicData(await client.graph.export({ version: next }), "read the inherited working graph");
    expect(exportedRelations(inheritedGraph)).toEqual(exportedRelations(baselineGraph));
    expect(publicData(await client.graph.export({ version: next, includePendingOrigins: true }), "read inherited origins"))
      .toEqual({ ...inheritedGraph, pending_origins: [], origin_edges: [] });
    expect(bytes(fixture.root)).toEqual(beforeInheritedRead);
    await write("prd", p, undefined, [], emptyGraph());
    await call("prd.confirm");
    await write("fsd", f, p, [], emptyGraph());
    await call("fsd.confirm");
    await write("tdd", value, f + ":value", [], emptyGraph());
    await write("tdd", tests, f + ":TEST", [], emptyGraph());
    expect(await call("tdd.confirm")).toMatchObject({ version: next, phase: "tdd-confirm" });
    const wrongVersion = { version, tddRootId: value };
    await rejectGeneration(fixture.root, "PHASE_NOT_OPEN", "delivery.prepare", wrongVersion,
      () => client.delivery.prepare(wrongVersion));
    await rejectGeneration(fixture.root, "GENERATION_TOKEN_STALE", "generation.registerReceipt", previousReceipt,
      () => client.generation.registerReceipt(previousReceipt));
    const parentDirectory = path.join(fixture.root, "project-docs", "versions");
    const inheritedSources = [path.join(project.docsRoot, files[value]!), path.join(parentDirectory, version, files[value]!)];
    expect(fs.existsSync(path.join(parentDirectory, next, files[value]!))).toBe(false);
    const inherited = publicData(await client.delivery.prepare({ version: next, tddRootId: value }), "deliver the approved inherited artifact");
    expect(inherited).toMatchObject({ version: next, tdd_root: value, target_file: "fixtures/value.txt", target_state: "loaded" });
    expect(inheritedSources).toContain(inherited.source_file);
    expect(inherited.content).toContain(fs.readFileSync(inherited.source_file, "utf8"));
    expect(inherited.content).toContain(fs.readFileSync(confirmedTarget, "utf8"));
    expect(inherited.content).toContain("<!-- @id:" + value + " -->");
    const inheritedReceipt = publicData(await client.generation.registerReceipt({ generationToken: inherited.generation_token }),
      "register the inherited artifact in the new active version");
    expect(inheritedReceipt).toMatchObject({ version: next, tdd_root: value, target_file: inherited.target_file, bundle_sha256: inherited.sha256,
      artifact_sha256: h(outputs[value]!) });
  });
}

const validationMethods = [
  "project.documentVersion", "project.init", "project.clone", "project.getRepositories", "project.setRepositories",
  "version.create", "version.commit", "version.status", "version.confirm", "version.merge", "version.revert", "version.backfillTags", "version.list", "version.inspect",
  "prd.create", "prd.confirm", "prd.revert", "fsd.create", "fsd.confirm", "fsd.revert", "fsd.decompose", "tdd.create", "tdd.confirm", "tdd.revert",
  "delivery.prepare", "graph.query", "graph.impact", "graph.sync", "graph.export", "graph.validateNewModel", "search.query", "search.baselineSummary", "search.baselineStats",
  "state.get", "state.render", "state.save", "index.rebuild", "acceptance.set", "acceptance.show", "acceptance.run", "publish.push", "session.get",
  "generation.registerReceipt", "generation.verifyReceipts", "generation.status", "governance.getPolicy", "guard.evaluate",
] as const;

describe("unit_api_operations", () => {
  it.each(validationMethods)("rejects unknown fields before project probing for %s", async (method) => {
    const root = directory(), before = bytes(root);
    await expect(executeOperation(root, method, { unapproved_field: true })).rejects.toMatchObject({ code: "USAGE_ERROR" });
    expect(bytes(root)).toEqual(before);
  });

  it.each([
    ["prd.create", { id: prd, content: "legacy", evolution: { protocol: "spec-evolution/1", kind: "analyze", userRequest: request } }],
    ["prd.create", { id: prd, evolution: { protocol: "spec-evolution/1", kind: "apply", userRequest: request, mutationId: "mutation-123", decisions: [], graph: emptyGraph() } }],
    ["fsd.create", { id: "[FSD]-consumer", evolution: { protocol: "spec-evolution/1", kind: "analyze", userRequest: "replacement" } }],
    ["version.inspect", { version: null }],
    ["version.confirm", { version, mutationId: "removed" }],
    ["version.merge", { version, recovery: "resume" }],
    ["state.save", { version, checkpoint: "removed" }],
    ["prd.revert", { mutationId: "removed" }],
    ["acceptance.set", { command: "node --test", plan: { protocol: "spec-evolution/1", version, mutationId: "removed", runs: [{ id: "unit", testChunkId: "[TDD]-consumer:TEST" }] } }],
    ["version.inspect", { version, recoveryId: "mu-original", includeReviewContext: true }],
    ["version.revert", { version, rollback: { kind: "version", tddRootIds: ["[TDD]-consumer"] } }],
    ["fsd.confirm", { reviewContext: true, review: {} }],
    ["fsd.create", { id: "[FSD]-consumer", contextToken: "discussion-token", evolution: { protocol: "spec-evolution/1", kind: "apply", originId: "po-" + "1".repeat(64), decisions: [], graph: emptyGraph() } }],
    ["version.create", { version, migration: { protocol: "spec-migration/1", baselineFingerprint: null } }],
    ["generation.registerReceipt", { generationToken: "opaque", artifactAction: "invalid" }],
    ["prd.create", { id: prd, evolution: { protocol: "spec-evolution/1", kind: "analyze", userRequest: request, contentMode: "auto" } }],
    ["prd.create", { id: prd, contextToken: "discussion-token", evolution: {
      protocol: "spec-evolution/1", kind: "apply", userRequest: request, decisions: [], graph: emptyGraph(), contentMode: "references",
    } }],
    ["delivery.prepare", { tddRootId: "[TDD]-consumer", contentMode: null }],
    ["delivery.prepare", { version, tddRootId: "[TDD]-consumer", ownerChunkId: "[TDD]-consumer:TEST" }],
    ["generation.status", { version, tddRootId: "[TDD]-consumer", ownerChunkId: "[TDD]-consumer:TEST" }],
    ["version.revert", { version, rollback: { kind: "artifacts", tddRootIds: ["[TDD]-consumer"], ownerChunkIds: ["[TDD]-consumer:TEST"] } }],
    ["graph.export", { version, includePendingOrigins: "true" }],
  ] as const)("rejects invalid union branches without writes: %s", async (operation, input) => {
    const root = directory(), before = bytes(root);
    await expect(executeOperation(root, operation, input)).rejects.toMatchObject({ code: "USAGE_ERROR" });
    expect(bytes(root)).toEqual(before);
  });

  it.each([
    ["project.clone", {}], ["version.create", {}], ["version.status", { version: null }],
    ["prd.create", {}], ["fsd.decompose", { parentSplit: "[FSD]-consumer:part" }],
    ["delivery.prepare", {}], ["graph.query", {}], ["graph.impact", {}],
    ["search.query", {}], ["acceptance.set", {}], ["generation.registerReceipt", {}],
    ["generation.verifyReceipts", {}], ["generation.status", {}], ["guard.evaluate", { toolName: "read" }],
  ] as const)("requires the declared fields before project access: %s", async (operation, input) => {
    const root = directory(), before = bytes(root);
    await expect(executeOperation(root, operation, input)).rejects.toMatchObject({ code: "USAGE_ERROR" });
    expect(bytes(root)).toEqual(before);
  });

  it("prevents old content/skipContext from bypassing controlled evolution on new projects", async () => {
    const root = await active(), before = bytes(root);
    await expect(executeOperation(root, "prd.create", { id: prd, content: "legacy", skipContext: true })).rejects.toMatchObject({ code: "EVOLUTION_REQUIRED" });
    expect(bytes(root)).toEqual(before);
  }, 120_000);
  it("applies sparse PRD decisions through Node and CLI and rejects stale or deleting requests atomically", async () => {
    const root = directory(), api = publicClient(root), requirement = prd + ":manage";
    publicData(await api.project.init({ name: "consumer" }), "sparse PRD project init");
    publicData(await api.version.create({ version }), "sparse PRD version create");
    await firstPrd(root, failureRequest);
    const analysis = { protocol: "spec-evolution/1", kind: "analyze", userRequest: failureRequest } as const;
    const discuss = async () => publicDiscussion(publicData(await api.prd.create({ id: prd, evolution: analysis }), "sparse PRD discussion"));
    const evolution = (decisions: T.Decision[], graph = emptyGraph()) => ({
      protocol: "spec-evolution/1" as const, kind: "apply" as const, userRequest: failureRequest, decisions, graph,
    });
    const proposalFile = path.join(directory(), "evolution.json");
    const submitCli = async (proposal: T.EvolutionInput, token?: string) => {
      fs.writeFileSync(proposalFile, JSON.stringify(proposal), "utf8");
      const previous = process.cwd();
      process.chdir(root);
      try {
        return await dispatch(["prd", "create", prd, "--evolution-file", proposalFile,
          ...(token === undefined ? [] : ["--context-token", token])]);
      } finally {
        process.chdir(previous);
      }
    };
    const originalText = fs.readFileSync(path.join(root, "project-docs", "versions", version, file), "utf8");
    const before = bytes(root), first = await discuss();
    const initialChunks = completePrd(first, file, originalText, [prd, requirement]);
    const cli = publicDiscussion(publicData(await submitCli(analysis), "CLI sparse PRD discussion") as unknown as T.DocumentResult);
    expect(cli.evolution).toEqual(first.evolution);
    expect(cli.evolution.original_request).toBe(failureRequest);
    expect(cli.evolution.scope).toEqual({ root_id: prd, file, layer: "prd" });
    expect(bytes(root)).toEqual(before);

    const selected = [...initialChunks].find(([, content]) => content.includes("### Requirement management"));
    expect(selected?.[0]).toBe(requirement);
    if (selected === undefined) throw new Error("The complete PRD is missing the requirement selected for the failure case");
    const failureCase = "2. WHEN 无法提供请求结果 THEN 系统 SHALL 说明失败原因。\n";
    const editedText = selected[1] + failureCase;
    const decision: T.Decision = { id: selected[0], action: "modify", content: editedText, reason: "Add the failure case to the existing requirement" };
    const badHash = "0".repeat(64);
    const stale = { ok: false, code: "CONTEXT_TOKEN_STALE", details: { effect: "none" } };
    expect(await api.prd.create({ id: prd, contextToken: "invalid-normal-discussion-token", evolution: evolution([decision]) }))
      .toMatchObject({ ok: false, code: "CONTEXT_TOKEN_INVALID", details: { effect: "none" } });
    expect(bytes(root)).toEqual(before);
    expect(await api.prd.create({ id: prd, contextToken: first.context_token, evolution: evolution([{ ...decision, before_hash: badHash }]) })).toMatchObject(stale);
    expect(bytes(root)).toEqual(before);
    const invalidSpec = { ok: false, code: "SPEC_INVALID", details: { effect: "none" } };
    const missing = prd + ":missing";
    expect(await api.prd.create({ id: prd, contextToken: first.context_token, evolution: evolution([{ ...decision, id: missing }]) }))
      .toMatchObject(invalidSpec);
    expect(bytes(root)).toEqual(before);
    expect(await api.prd.create({ id: "[PRD]-different", evolution: analysis })).toMatchObject(invalidSpec);
    expect(bytes(root)).toEqual(before);
    for (const action of ["keep", "delete"] as const) {
      const invalid = { ...evolution([]), decisions: [
        { id: requirement, action, before_hash: createHash("sha256").update(selected[1]).digest("hex"), reason: "Historical decision supplied as a current write" },
      ] };
      const rejected = { ok: false, code: "USAGE_ERROR", details: { effect: "none" } };
      expect(await api.prd.create({ id: prd, contextToken: first.context_token, evolution: invalid } as unknown as T.PrdInput)).toMatchObject(rejected);
      expect(bytes(root)).toEqual(before);
      expect(await submitCli(invalid as unknown as T.EvolutionInput, cli.context_token)).toMatchObject(rejected);
      expect(bytes(root)).toEqual(before);
    }
    const implicitRemoval = emptyGraph();
    implicitRemoval.nodes.remove.push(requirement);
    const mixedProposal = evolution([decision], implicitRemoval);
    const rejected = { ok: false, code: "USAGE_ERROR", details: { effect: "none" } };
    expect(await api.prd.create({ id: prd, contextToken: first.context_token, evolution: mixedProposal })).toMatchObject(rejected);
    expect(bytes(root)).toEqual(before);
    expect(await submitCli(mixedProposal, cli.context_token)).toMatchObject(rejected);
    expect(bytes(root)).toEqual(before);
    const undecided = emptyGraph(), newId = prd + ":undecided";
    undecided.nodes.set.push({ id: newId, file, layer: "prd", containing_chunk: prd, role: "responsibility" });
    expect(await api.prd.create({ id: prd, contextToken: first.context_token, evolution: evolution([], undecided) }))
      .toMatchObject({ ok: false, code: "SPEC_INVALID", details: { effect: "none", issues: [expect.objectContaining({ chunk_id: newId })] } });
    expect(bytes(root)).toEqual(before);

    const changed = publicWritten(publicData(await api.prd.create({ id: prd, contextToken: first.context_token, evolution: evolution([decision]) }), "Node sparse PRD apply"));
    const written = { mode: "written", file, chunks: [requirement], evolution: { decisions: [{ id: requirement, action: "modify" }], staged_deletions: [] } };
    expect(changed).toMatchObject(written);
    const second = await discuss();
    const secondText = originalText.replace(selected[1], editedText);
    completePrd(second, file, secondText, [prd, requirement]);
    expect(second.context_token).not.toBe(first.context_token);
    const finalText = editedText.replace("说明失败原因", "说明失败原因并保留可重试信息");
    const nextDecision: T.Decision = { ...decision, content: finalText, before_hash: createHash("sha256").update(editedText).digest("hex") };
    const currentBytes = bytes(root);
    expect(await api.prd.create({ id: prd, contextToken: first.context_token, evolution: evolution([nextDecision]) })).toMatchObject(stale);
    expect(bytes(root)).toEqual(currentBytes);
    expect(await submitCli(evolution([{ ...nextDecision, before_hash: badHash }]), second.context_token)).toMatchObject(stale);
    expect(bytes(root)).toEqual(currentBytes);
    expect(await submitCli(evolution([nextDecision]), second.context_token)).toMatchObject({ ok: true, data: written });

    const after = await discuss();
    const modifiedText = originalText.replace(selected[1], finalText);
    completePrd(after, file, modifiedText, [prd, requirement]);
    expect(after.evolution).toMatchObject({ relations: first.evolution.relations, bindings: first.evolution.bindings });
    const afterBytes = bytes(root);
    expect(await api.prd.create({ id: prd, contextToken: after.context_token, evolution: evolution([{ ...decision, content: finalText }]) }))
      .toMatchObject({ ok: false, code: "SPEC_INVALID", details: { effect: "none" } });
    expect(bytes(root)).toEqual(afterBytes);
    const unchanged = { mode: "written", file, chunks: [], evolution: { decisions: [], staged_deletions: [], pending: after.evolution.pending } };
    expect(await api.prd.create({ id: prd, contextToken: after.context_token, evolution: evolution([]) })).toMatchObject({ ok: true, data: unchanged });
    expect(await submitCli(evolution([]), (await discuss()).context_token)).toMatchObject({ ok: true, data: unchanged });
    const final = await discuss();
    completePrd(final, file, modifiedText, [prd, requirement]);
    expect(final.evolution).toMatchObject({ relations: after.evolution.relations, bindings: after.evolution.bindings, pending: after.evolution.pending });

    const newRequirement = prd + ":audit";
    const newText = `<!-- @id:${newRequirement} -->\n### Unavailable output audit\n` +
      "**用户故事:** 作为审计人员，我希望查看已记录的失败事件，以便核实发生了什么。\n\n" +
      "#### 验收标准\n1. WHEN 检查失败记录 THEN 系统 SHALL 显示故障时间和原因。\n";
    const newGraph = emptyGraph();
    newGraph.nodes.set.push({ id: newRequirement, layer: "prd", file, containing_chunk: prd, role: "responsibility" });
    const add = { id: newRequirement, action: "add" as const, reason: "Give audit users an independent requirement",
      content: newText, placement: { file, after_chunk: requirement } };
    expect(await submitCli(evolution([add], newGraph), final.context_token)).toMatchObject({ ok: true, data: { mode: "written", file,
      chunks: [newRequirement], evolution: { decisions: [{ id: newRequirement, action: "add" }], staged_deletions: [] } } });
    completePrd(await discuss(), file, modifiedText + newText, [prd, requirement, newRequirement]);

    const state = publicData(await api.state.get({ version }), "read the updated PRD state as JSON");
    expect(state.prd_chunks).toContain(newRequirement);
    const markdown = publicData(await api.state.render({ version }), "render the updated PRD state as Markdown");
    const savedPath = path.join(root, "project-docs", "versions", version, "state.md");
    const saved = publicData(await api.state.save({ version, format: "json" }), "save the state and return its JSON panel");
    expect(saved).toEqual({ ...state, saved_to: savedPath });
    expect(fs.readFileSync(savedPath, "utf8")).toBe(markdown.content);
  }, 180_000);
  it("keeps init check read-only and reports an existing active version before migration", async () => {
    const root = await active(), before = bytes(root);
    await executeOperation(root, "project.init", { check: true });
    expect(bytes(root)).toEqual(before);
    await expect(executeOperation(root, "version.create", { version: "v2.0", migration: { protocol: "spec-migration/1", baselineFingerprint: "0".repeat(64) } })).rejects.toMatchObject({ code: "ACTIVE_VERSION_EXISTS" });
    expect(bytes(root)).toEqual(before);
  }, 120_000);
  it("gates public generation and dispatches each direct artifact owner from its approved source", () => withDispatchRepositories(async ({ fixture: { root }, client }) => {
    const fsd = "[FSD]-consumer", responsibility = fsd + ":value", moduleTest = fsd + ":TEST";
    const tdd = "[TDD]-consumer_value", unitTest = tdd + ":TEST";
    const fsdFile = "fsd/" + fsd + ".md", tddFile = "tdd/" + tdd + ".md";
    const valueTarget = "fixtures/consumer_value.txt", unitTarget = "tests/consumer_value.unit.mjs", moduleTarget = "tests/consumer_value.module.mjs";
    const value = "answer=雪\n";
    const fixtureOwner = "[TDD]-consumer_test_input", fixtureTest = fixtureOwner + ":TEST";
    const fixtureFile = "tdd/" + fixtureOwner + ".md", fixtureRun = "unit_value";
    const inputFile = "fixtures/consumer_test_input.txt", testFile = "tests/consumer_test_input.unit.mjs";
    const rejectPrepare = (code: string, input: T.DeliveryPrepareInput) =>
      rejectGeneration(root, code, "delivery.prepare", input, () => client.delivery.prepare(input));
    const unissuedReceipt = { generationToken: "not-issued" };
    const rejectReceipt = (code: string) => rejectGeneration(root, code, "generation.registerReceipt", unissuedReceipt,
      () => client.generation.registerReceipt(unissuedReceipt));
    const unitSelection = { version, ownerChunkId: unitTest };
    await rejectPrepare("NO_ACTIVE_VERSION", unitSelection);
    await rejectReceipt("NO_ACTIVE_VERSION");
    expect(publicData(await client.governance.getPolicy(), "verified graph and references capabilities").capabilities)
      .toMatchObject({ direct_test_artifacts: 1, context_references: 1 });
    publicData(await client.version.create({ version }), "open a native direct-TEST version");
    await firstPrd(root);
    publicData(await client.prd.confirm(), "confirm the product requirement");

    const write = async (layer: "fsd" | "tdd", id: string, parent: string, destination: string, graph: T.GraphChanges,
      chunks: Array<{ id: string; role: T.NodeInput["role"]; title: string; text: string }>): Promise<void> => {
      const intent = { id, parent, file: destination };
      const analysis = publicDiscussion(publicData(await client[layer].create({ ...intent,
        evolution: { protocol: "spec-evolution/1", kind: "analyze" },
      }), "analyze " + id));
      const decisions = chunks.map((chunk, index): T.Decision => {
        graph.nodes.set.push({ id: chunk.id, file: destination, layer, containing_chunk: chunk.role === "root" ? null : id, role: chunk.role });
        const content = "<!-- @id:" + chunk.id + " -->\n## " + chunk.title + "\n" + chunk.text + "\n" + (layer === "fsd" ? "### 对外接口\n" : "");
        return { id: chunk.id, action: "add", reason: "Bind each deliverable to its confirmed specification", content,
          placement: { file: destination, after_chunk: chunks[index - 1]?.id ?? null } };
      });
      publicWritten(publicData(await client[layer].create({ ...intent, contextToken: analysis.context_token,
        evolution: { protocol: "spec-evolution/1", kind: "apply", decisions, graph },
      }), "write " + id));
    };
    const moduleCoverage: T.TestBinding = { test_chunk: moduleTest, kind: "module", subjects: [responsibility],
      test_tdd_roots: [], child_tests: [], unit_targets: [], runs: [{ id: "direct_module", scenario_chunk: null }] };
    const moduleGraph = emptyGraph();
    moduleGraph.add.push({ src: prd, dst: fsd, rel: "derives" });
    moduleGraph.artifacts.set.push({ owner_chunk: moduleTest, target_file: moduleTarget });
    moduleGraph.tests.set.push(moduleCoverage);
    await write("fsd", fsd, prd, fsdFile, moduleGraph, [
      { id: fsd, role: "root", title: "File module", text: "Produce a deterministic Unicode file and verify it independently." },
      { id: responsibility, role: "responsibility", title: "Exact bytes", text: "Write answer=雪 followed by one LF. No callable interface is exported." },
      { id: moduleTest, role: "test", title: "TEST module", text: "1. WHEN the module test runs THEN read the delivered file and compare the full UTF-8 bytes." },
    ]);
    publicData(await client.fsd.confirm(), "confirm the file module and its TEST");
    const fileGraph = emptyGraph();
    fileGraph.add.push({ src: responsibility, dst: tdd, rel: "details" });
    fileGraph.artifacts.set.push({ owner_chunk: tdd, target_file: valueTarget }, { owner_chunk: unitTest, target_file: unitTarget });
    fileGraph.tests.set.push({ test_chunk: unitTest, kind: "unit", subjects: [tdd], test_tdd_roots: [], child_tests: [], unit_targets: [],
      runs: [{ id: "direct_unit", scenario_chunk: null }] }, { ...moduleCoverage, unit_targets: [unitTest] });
    await write("tdd", tdd, responsibility, tddFile, fileGraph, [
      { id: tdd, role: "root", title: "Unicode file", text: "Write answer=雪 and exactly one LF in UTF-8." },
      { id: unitTest, role: "test", title: "TEST file bytes", text: "1. WHEN the file is present THEN its bytes SHALL equal answer=雪 and one LF." },
    ]);
    const fixtureGraph = emptyGraph();
    fixtureGraph.add.push({ src: responsibility, dst: fixtureOwner, rel: "details" });
    fixtureGraph.artifacts.set.push({ owner_chunk: fixtureOwner, target_file: inputFile }, { owner_chunk: fixtureTest, target_file: testFile });
    fixtureGraph.tests.set.push({ test_chunk: fixtureTest, kind: "unit", subjects: [fixtureOwner], test_tdd_roots: [], child_tests: [], unit_targets: [],
      runs: [{ id: fixtureRun, scenario_chunk: null }] }, { ...moduleCoverage, unit_targets: [unitTest, fixtureTest] });
    await write("tdd", fixtureOwner, responsibility, fixtureFile, fixtureGraph, [
      { id: fixtureOwner, role: "root", title: "Unicode test input", text: "Supply the exact Unicode value and LF used by the outer test." },
      { id: fixtureTest, role: "test", title: "Outer fixture TEST", text: "1. WHEN the outer test runs THEN compare the full bytes of the registered test input." },
    ]);
    await rejectPrepare("TDD_NOT_CONFIRMED", unitSelection);
    await rejectReceipt("TDD_NOT_CONFIRMED");
    publicData(await client.tdd.confirm(), "confirm the implementation and its TEST");
    const baselineSelection = { ...unitSelection, version: "baseline" };
    await rejectPrepare("PHASE_NOT_OPEN", baselineSelection);
    await rejectGeneration(root, "PHASE_NOT_OPEN", "delivery.prepare", { ...baselineSelection, output: "file" }, async () => {
      const previousDirectory = process.cwd();
      process.chdir(root);
      try {
        return await dispatch(["codegen", "prepare", unitTest, "--version", "baseline"]);
      } finally {
        process.chdir(previousDirectory);
      }
    });
    await rejectPrepare("USAGE_ERROR", { version, tddRootId: unitTest });
    await rejectPrepare("SPEC_INVALID", { version, ownerChunkId: responsibility });
    await rejectPrepare("MISSING_ENDPOINT", { version, ownerChunkId: tdd + ":absent" });

    const eventsFile = path.join(directory(), "test-executions.log");
    const recordedRuns = () => fs.existsSync(eventsFile) ? fs.readFileSync(eventsFile, "utf8").trim().split("\n") : [];
    const testArtifact = (run: string) => [
      'import assert from "node:assert/strict";',
      'import fs from "node:fs";',
      'import test from "node:test";',
      `test(${JSON.stringify(run)}, () => {`,
      `  assert.deepEqual(fs.readFileSync(${JSON.stringify(valueTarget)}), Buffer.from(${JSON.stringify(value)}));`,
      `  fs.appendFileSync(${JSON.stringify(eventsFile)}, ${JSON.stringify(run + "\n")});`,
      '});',
      '',
    ].join("\n");
    const inputBytes = Buffer.from(value, "utf8");
    const testBytes = Buffer.from(testArtifact(fixtureRun).replace(JSON.stringify(valueTarget), JSON.stringify(inputFile)), "utf8");
    const owners = [
      { id: tdd, file: tddFile, kind: "tdd-root", target: valueTarget, content: value },
      { id: unitTest, file: tddFile, kind: "tdd-test", target: unitTarget, content: testArtifact("direct_unit") },
      { id: moduleTest, file: fsdFile, kind: "fsd-test", target: moduleTarget, content: testArtifact("direct_module") },
      { id: fixtureOwner, file: fixtureFile, kind: "tdd-root", target: inputFile, content: inputBytes.toString("utf8") },
      { id: fixtureTest, file: fixtureFile, kind: "tdd-test", target: testFile, content: testBytes.toString("utf8") },
    ] as const;
    const physicalSpec = (file: string) => "project-docs/versions/" + version + "/" + file;
    const allowedSpecs = new Set([file, fsdFile, tddFile, fixtureFile].map(physicalSpec));
    expect(publicData(await client.generation.status({ version }), "initial generation status").items).toHaveLength(owners.length);
    for (const owner of owners) {
      const identity = { owner_chunk_id: owner.id, owner_file: owner.file, owner_kind: owner.kind, target_file: owner.target };
      const selection = owner.kind === "tdd-root" ? { version, tddRootId: owner.id } : { version, ownerChunkId: owner.id };
      const observed = await observeGeneration(root, () => executeOperation(root, "delivery.prepare", selection));
      const inline = observed.result as T.MemoryDelivery;
      expect(observed.writePaths).toContainEqual(expect.stringMatching(/^project-docs\/\.meta\/evidence\/[^/]+\/generation\/records\//));
      expect(observed.specReads).toContain(physicalSpec(owner.file));
      expect(observed.specReads.every((source) => allowedSpecs.has(source))).toBe(true);
      expect(observed.wholeSpecReads).not.toContain(physicalSpec(fsdFile));
      if (owner.kind === "fsd-test") {
        expect(observed.specReads).not.toContain(physicalSpec(tddFile));
        expect(observed.specReads).not.toContain(physicalSpec(fixtureFile));
      }
      const expected = { ...identity, version, target_state: "absent", source_file: path.join(root, physicalSpec(owner.file)) };
      expect(inline).toMatchObject(expected);
      expect(inline.content).toContain("<!-- @id:" + owner.id + " -->");
      let delivery = inline;
      if (owner.kind === "tdd-root") {
        const referenced = publicData(await client.delivery.prepare({ version, tddRootId: owner.id, contentMode: "references" }), "prepare UTF-8 references");
        const token: T.TddRootGenerationToken = referenced.generation_token;
        expect(token).toEqual(expect.any(String));
        delivery = referenced;
        expect(delivery).toMatchObject(expected);
        expect(delivery.tdd_root).toBe(owner.id);
        const carrier = JSON.parse(delivery.content) as { mode: string; texts: string[]; content_refs: T.TextRef[] };
        expect(carrier.mode).toBe("generation-content-references");
        const restored = Buffer.concat(carrier.content_refs.map(({ text_index, start_byte, end_byte }) => {
          const text = carrier.texts[text_index];
          if (text === undefined) throw new Error("Generation reference points outside the text table");
          const buffer = Buffer.from(text, "utf8");
          expect(start_byte).toBeGreaterThanOrEqual(0);
          expect(end_byte).toBeGreaterThanOrEqual(start_byte);
          expect(end_byte).toBeLessThanOrEqual(buffer.length);
          return buffer.subarray(start_byte, end_byte);
        }));
        expect(restored).toEqual(Buffer.from(inline.content, "utf8"));
      } else {
        expect(delivery).not.toHaveProperty("tdd_root");
      }
      expect(delivery.bytes).toBe(Buffer.byteLength(delivery.content, "utf8"));
      expect(delivery.sha256).toBe(createHash("sha256").update(delivery.content).digest("hex"));
      const absolute = path.join(root, owner.target);
      if (owner.kind === "tdd-test") {
        const beforeMissingOutput = bytes(root);
        expect(await client.generation.registerReceipt({ generationToken: delivery.generation_token }))
          .toMatchObject({ ok: false, code: "GENERATION_INVALID" });
        expect(bytes(root)).toEqual(beforeMissingOutput);
      }
      fs.mkdirSync(path.dirname(absolute), { recursive: true });
      fs.writeFileSync(absolute, owner.content);
      const token: unknown = JSON.parse(JSON.stringify(delivery.generation_token));
      if (typeof token !== "string") throw new Error("The serialized generation token is not a string");
      const receipt = publicData(await client.generation.registerReceipt({ generationToken: token }), "register " + owner.id + " from its JSON token");
      expect(receipt).toMatchObject({ ...identity, version, bundle_sha256: delivery.sha256,
        artifact_sha256: createHash("sha256").update(owner.content).digest("hex") });
      if (owner.kind === "tdd-root") expect(receipt).toHaveProperty("tdd_root", owner.id);
      else expect(receipt).not.toHaveProperty("tdd_root");
    }
    const beforeStatus = bytes(root);
    const status = publicData(await client.generation.status({ version }), "all direct generation statuses");
    expect(status.items).toHaveLength(owners.length);
    for (const owner of owners) {
      const selected = publicData(await client.generation.status({ version, ownerChunkId: owner.id }), "generation status for " + owner.id);
      expect(selected.items).toEqual([expect.objectContaining({ owner_chunk_id: owner.id, owner_file: owner.file,
        owner_kind: owner.kind, target_file: owner.target, receipt_present: true, artifact_state: "loaded" })]);
      expect(status.items).toContainEqual(selected.items[0]);
    }
    expect(bytes(root)).toEqual(beforeStatus);

    const probe = publicWorkerProbe(root, [unitTarget, moduleTarget, testFile]);
    const unitRun = "direct_unit", moduleRun = "direct_module";
    const commandFor = (target: string) => `"${process.execPath}" --test "${target}"`;
    const command = commandFor(unitTarget);
    const runs = [
      { id: unitRun, testChunkId: unitTest },
      { id: moduleRun, testChunkId: moduleTest, command: commandFor(moduleTarget), timeoutMs: 20_000 },
    ];
    const fixturePlanRun = { id: fixtureRun, testChunkId: fixtureTest, command: commandFor(testFile), after: [unitRun] };
    const selectedRuns = (selectedVersion: string, moduleTimeoutMs: number) => [
      runs[0]!, ...(selectedVersion === version ? [fixturePlanRun] : []), { ...runs[1]!, timeoutMs: moduleTimeoutMs },
    ];
    const planFor = (selectedVersion: string, moduleTimeoutMs = 20_000): T.AcceptancePlan => ({
      protocol: "spec-evolution/1", version: selectedVersion, runs: selectedRuns(selectedVersion, moduleTimeoutMs),
    });
    const assertScope = (scope: T.AcceptanceStatus, selectedVersion: string) => {
      const expected = selectedRuns(selectedVersion, 20_000).map(({ id, testChunkId }) => ({ id, test_chunk: testChunkId, scenario_chunk: null }));
      expect([...scope.required_targets].sort()).toEqual(expected.map(({ test_chunk }) => test_chunk).sort());
      expect([...scope.required_runs].sort((left, right) => left.id.localeCompare(right.id))).toEqual(expected.sort((left, right) => left.id.localeCompare(right.id)));
    };
    const register = async (selectedVersion: string, moduleTimeoutMs = 20_000): Promise<T.AcceptanceStatus> => {
      const executions = recordedRuns();
      const observed = await probe("acceptance.set", () => client.acceptance.set({ command, plan: planFor(selectedVersion, moduleTimeoutMs) }));
      expect(observed.events).toEqual([{ kind: "worker-started" }]);
      const immediate = publicData(observed.result, "register acceptance plan for " + selectedVersion);
      expect(immediate).toEqual(publicData(await client.acceptance.show(), "read the saved plan and current evidence"));
      expect(immediate.command).toBe(command);
      const layered = immediate.layered!;
      assertScope(layered, selectedVersion);
      expect(layered.plan_fingerprint).toMatch(/^[a-f0-9]{64}$/);
      expect(layered.plan).toEqual({ protocol: "spec-evolution/1", version: selectedVersion, runs: [
        { id: unitRun, testChunkId: unitTest, command, after: [], timeoutMs: 600_000 },
        ...(selectedVersion === version ? [{ ...fixturePlanRun, timeoutMs: 600_000 }] : []),
        { id: moduleRun, testChunkId: moduleTest, command: commandFor(moduleTarget),
          after: selectedVersion === version ? [unitRun, fixtureRun].sort() : [unitRun], timeoutMs: moduleTimeoutMs },
      ] });
      expect(recordedRuns()).toEqual(executions);
      return layered;
    };
    const policy = publicData(await client.governance.getPolicy(), "read the current receipt policy");
    const confirm = async (selectedVersion: string, configured: T.AcceptanceStatus) => {
      const executions = recordedRuns();
      const observed = await probe("version.confirm", () => client.version.confirm({ version: selectedVersion }));
      const confirmed = publicData(observed.result, "confirm real TEST executions for " + selectedVersion);
      const firstStart = observed.events.findIndex(({ kind }) => kind === "test-started");
      expect(firstStart).toBeGreaterThan(0);
      expect(observed.events.slice(0, firstStart)).toEqual([{ kind: "worker-started" }]);
      const expectedRuns = selectedRuns(selectedVersion, 20_000);
      expect(observed.events.filter(({ kind }) => kind === "test-started")).toHaveLength(expectedRuns.length);
      expect(recordedRuns()).toEqual([...executions, ...expectedRuns.map(({ id }) => id)]);
      expect(confirmed).toMatchObject({ version: selectedVersion, passed: true, planned_operations: owners.length,
        generation_receipts: { enforcement: policy.generation_receipts.enforcement, passed: true, findings: [] },
        acceptance: { ran: true, passed: true, exitCode: 0,
          layered: { complete: true, uncovered_runs: [], uncovered_targets: [], plan: configured.plan, plan_fingerprint: configured.plan_fingerprint } },
      });
      const layered = confirmed.acceptance.layered!;
      assertScope(layered, selectedVersion);
      expect(layered.evidence.map(({ run_id, test_chunk }) => ({ run_id, test_chunk }))).toEqual(
        expectedRuns.map(({ id, testChunkId }) => ({ run_id: id, test_chunk: testChunkId })),
      );
      for (const evidence of layered.evidence) {
        expect(evidence).toMatchObject({ status: "passed", exit_code: 0, signal: null, reason: null, log_ref: null,
          evidence_id: expect.any(String), source_fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
          started_at: expect.any(String), finished_at: expect.any(String),
        });
      }
      const inspected = publicData(await client.version.inspect({ version: selectedVersion }), "read the saved final confirmation");
      expect(inspected.confirmation).toMatchObject({ state: "valid", planned_operations: confirmed.planned_operations,
        plan_fingerprint: confirmed.plan_fingerprint });
      expect(inspected.acceptance?.evidence).toEqual(layered.evidence);
      return layered;
    };

    const beforeRegistration = bytes(root);
    expect(await client.version.confirm({ version })).toMatchObject({ ok: false, code: "ACCEPTANCE_PLAN_REQUIRED", details: { effect: "none" } });
    expect(await client.acceptance.set({ command })).toMatchObject({ ok: false, code: "ACCEPTANCE_PLAN_REQUIRED", details: { effect: "none" } });
    const wrongOwner = { ...runs[0]!, testChunkId: moduleTest };
    expect(await client.acceptance.set({ command, plan: { ...planFor(version), runs: [wrongOwner, fixturePlanRun, runs[1]!] } }))
      .toMatchObject({ ok: false, code: "ACCEPTANCE_PLAN_INVALID", details: { effect: "none" } });
    expect(bytes(root)).toEqual(beforeRegistration);
    expect(recordedRuns()).toEqual([]);
    const initialPlan = await register(version);
    expect(initialPlan).toMatchObject({ complete: false, evidence: [], uncovered_runs: expect.arrayContaining([unitRun, fixtureRun, moduleRun]) });
    const initial = await confirm(version, initialPlan);
    const executionsAtMerge = recordedRuns();
    const observedMerge = await probe("version.merge", () => client.version.merge({ version }));
    expect(publicData(observedMerge.result, "merge the direct TEST baseline")).toMatchObject({ version, tag_created: true });
    expect(observedMerge.events.filter(({ kind }) => kind === "confirmation-read")).toHaveLength(1);
    expect(observedMerge.events.filter(({ kind }) => kind === "test-started")).toEqual([]);
    expect(recordedRuns()).toEqual(executionsAtMerge);
    const afterMerge = bytes(root);
    const previousDirectory = process.cwd();
    process.chdir(root);
    try {
      expect(await dispatch(["version", "merge", version])).toMatchObject({
        ok: false, code: "PHASE_NOT_OPEN", details: { effect: "none" },
      });
    } finally {
      process.chdir(previousDirectory);
    }
    expect(bytes(root)).toEqual(afterMerge);

    const next = "v1.1";
    expect(publicData(await client.version.create({ version: next }), "open the next direct TEST version"))
      .toMatchObject({ based_on: version, graph_schema: "ait-specgraph/2" });
    const nextPrd = publicDiscussion(publicData(await client.prd.create({ id: prd,
      evolution: { protocol: "spec-evolution/1", kind: "analyze", userRequest: request },
    }), "discuss the inherited PRD"));
    publicWritten(publicData(await client.prd.create({ id: prd, contextToken: nextPrd.context_token,
      evolution: { protocol: "spec-evolution/1", kind: "apply", userRequest: request, decisions: [], graph: emptyGraph() },
    }), "accept the inherited PRD"));
    publicData(await client.prd.confirm(), "confirm the inherited PRD");
    await write("fsd", fsd, prd, fsdFile, emptyGraph(), []);
    publicData(await client.fsd.confirm(), "confirm the inherited module design");
    await write("tdd", tdd, responsibility, tddFile, emptyGraph(), []);
    const intent = { id: fixtureOwner, parent: responsibility, file: fixtureFile };
    const analyze = { protocol: "spec-evolution/1", kind: "analyze" } as const;
    const discussion = publicDiscussion(publicData(await client.tdd.create({ ...intent, evolution: analyze }), "discuss the original input and TEST"));
    expect(discussion.evolution.scope).toEqual({ layer: "tdd", root_id: fixtureOwner, file: fixtureFile });
    expect(discussion.evolution.bindings.artifacts).toEqual(expect.arrayContaining([
      { owner_chunk: fixtureOwner, target_file: inputFile }, { owner_chunk: fixtureTest, target_file: testFile },
    ]));
    const other = publicDiscussion(publicData(await client.tdd.create({ id: tdd, parent: responsibility, file: tddFile, evolution: analyze }), "discuss the independent implementation"));
    const evolution = {
      protocol: "spec-evolution/1", kind: "apply", decisions: [],
      graph: { nodes: { set: [], remove: [] }, add: [], remove: [], artifacts: { set: [], remove: [] },
        tests: { set: [], remove: [] }, interfaces: { set: [], remove: [] }, uses: { set: [], remove: [] } },
      testInputCorrection: { inputFile, testFile, reason: "Keep the input as test data and withdraw the outer TEST." },
    } satisfies T.EvolutionApply;
    const submit = { ...intent, contextToken: discussion.context_token, evolution };
    const beforeCorrection = bytes(root);
    type TddCreateInput = Parameters<T.CoreApi["tdd"]["create"]>[0];
    const rejectCorrection = async (input: object, code: string) => {
      expect(await client.tdd.create(input as TddCreateInput)).toMatchObject({ ok: false, code, details: { effect: "none" } });
      expect(bytes(root)).toEqual(beforeCorrection);
    };
    await rejectCorrection({ ...intent, evolution }, "USAGE_ERROR");
    await rejectCorrection({ ...submit, contextToken: other.context_token }, "CONTEXT_TOKEN_STALE");
    await rejectCorrection({ ...submit, evolution: { ...evolution, decisions: [{ id: fixtureOwner, action: "modify",
      reason: "Attempt an ordinary change in the same submission", content: "<!-- @id:" + fixtureOwner + " -->\n## Changed input\n" }] } }, "USAGE_ERROR");
    const mixed = emptyGraph();
    mixed.nodes.remove.push(fixtureTest);
    await rejectCorrection({ ...submit, evolution: { ...evolution, graph: mixed } }, "USAGE_ERROR");
    await rejectCorrection({ ...submit, evolution: { ...evolution, testInputCorrection: { ...evolution.testInputCorrection, inputFile: valueTarget } } }, "MUTATION_CONFLICT");
    await rejectCorrection({ ...submit, evolution: { ...evolution, testInputCorrection: { ...evolution.testInputCorrection, testFile: unitTarget } } }, "MUTATION_CONFLICT");

    const corrected = publicWritten(publicData(await client.tdd.create(submit), "correct the registered test input through TDD apply"));
    expect(corrected).toMatchObject({ file: fixtureFile, evolution: { decisions: [], staged_deletions: [fixtureTest] } });
    const correctedGraph = publicData(await client.graph.export({ version: next }), "inspect the corrected graph through the public API");
    const correctedSpecs = new Map(correctedGraph.specs.map((entry) => [entry.chunk_id, entry.metadata]));
    expect(correctedSpecs.has(fixtureOwner)).toBe(false);
    expect(correctedSpecs.has(fixtureTest)).toBe(false);
    expect(correctedSpecs.get(tdd)?.artifact_binding).toMatchObject({ owner: tdd, target: valueTarget });
    expect(correctedSpecs.get(moduleTest)?.test_coverage).toMatchObject({ unitTargets: [unitTest] });
    publicData(await client.tdd.confirm(), "confirm the corrected TDD graph");
    expect(fs.readFileSync(path.join(root, inputFile))).toEqual(inputBytes);
    expect(fs.readFileSync(path.join(root, testFile))).toEqual(testBytes);
    const deletion = publicData(await client.delivery.prepare({ version: next, ownerChunkId: fixtureTest, artifactAction: "delete" }), "deliver the confirmed original outer TEST for deletion");
    expect(deletion).toMatchObject({ version: next, owner_chunk_id: fixtureTest, owner_file: fixtureFile, owner_kind: "tdd-test",
      target_file: testFile, artifact_action: "delete", target_state: "loaded", before_artifact_sha256: createHash("sha256").update(testBytes).digest("hex") });
    expect(deletion).not.toHaveProperty("tdd_root");
    expect(fs.existsSync(deletion.source_file)).toBe(true);
    expect(deletion.content).toContain("<!-- @id:" + fixtureTest + " -->");
    const beforeReceipt = bytes(root);
    expect(await client.generation.registerReceipt({ generationToken: deletion.generation_token, artifactAction: "delete" }))
      .toMatchObject({ ok: false, code: "GENERATION_INVALID", details: { effect: "none" } });
    expect(bytes(root)).toEqual(beforeReceipt);
    fs.unlinkSync(path.join(root, testFile));
    expect(publicData(await client.generation.registerReceipt({ generationToken: deletion.generation_token, artifactAction: "delete" }), "register the deleted TEST"))
      .toMatchObject({ version: next, owner_chunk_id: fixtureTest, target_file: testFile, artifact_action: "delete", artifact_state: "absent", before_artifact_sha256: deletion.before_artifact_sha256 });
    expect(fs.readFileSync(path.join(root, inputFile))).toEqual(inputBytes);
    expect(fs.existsSync(path.join(root, testFile))).toBe(false);
    const nextPlan = await register(next);
    expect(nextPlan.complete).toBe(false);
    const current = await confirm(next, nextPlan);
    const previousIds = new Set(initial.evidence.map(({ evidence_id }) => evidence_id));
    expect(current.evidence.every(({ evidence_id }) => !previousIds.has(evidence_id))).toBe(true);
    const saved = await register(next);
    expect(saved.complete).toBe(true);
    expect(saved.evidence).toEqual(current.evidence);
    const changed = await register(next, 30_000);
    expect(changed.plan_fingerprint).not.toBe(saved.plan_fingerprint);
    expect(changed).toMatchObject({ complete: false, uncovered_runs: expect.arrayContaining([moduleRun]) });
    const priorModule = current.evidence.find(({ run_id }) => run_id === moduleRun)!;
    expect(changed.evidence.find(({ evidence_id }) => evidence_id === priorModule.evidence_id)).toMatchObject({ status: "stale" });

  }, "direct"), 600_000);

  it("completes the real public design generation acceptance confirmation and merge flow", async () => {
    await verifyRealNormalLifecycle();
  }, 600_000);
});
