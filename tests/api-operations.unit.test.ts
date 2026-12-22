import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { parse as parseYaml } from "yaml";
import { createCoreApi, dispatch } from "../src/index.js";
import { executeOperation } from "../src/api/operations.js";
import { VersionMetaSchema } from "../src/doc-model/schemas.js";
import { refreshProjectWrapper } from "../src/init/init-manager.js";
import { copyOrdinaryProjectFiles, writeFile } from "./fixtures/lifecycle.js";
import type * as T from "../src/index.js";

const owned = new Set<string>(), version = "v1.0", prd = "[PRD]-consumer", file = "prd/[PRD]-consumer.md";
const request = "Maintain and evolve one coherent product requirement";
const fileRunner: NonNullable<T.AcceptanceSetInput["runner"]> = {
  protocol: "ait-test-runner/1", file: ["node", "--test", "{file}"], timeoutMs: 30_000,
};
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
  { kind: "test-started" } | { kind: "confirmation-read" } | { kind: "metadata-read"; file: string };

function publicWorkerProbe(root: string, testFiles: readonly string[], metadataFiles: readonly string[] = []) {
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
const metadata = new Set(${JSON.stringify(metadataFiles)});
const record = event => fs.appendFileSync(trace, JSON.stringify(event) + "\n");
const recordRead = file => {
  if (file instanceof URL) file = fileURLToPath(file);
  if (Buffer.isBuffer(file)) file = file.toString();
  if (typeof file !== "string") return;
  if (confirmation !== null && path.relative(confirmation, file) === "") record({ kind: "confirmation-read" });
  const relative = path.relative(docs, file).split(path.sep).join("/");
  if (metadata.has(relative)) record({ kind: "metadata-read", file: relative });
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
  return async <Result>(operation: "acceptance.set" | "version.confirm" | "version.merge" | "fsd.create", call: () => Promise<Result>) => {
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
// Persist the historical formats consumed by the public receipt route. Real
// prepares and registrations below create all of the delivery and receipt state.
function historicalReceiptProject(): string {
  const root = directory();
  const write = (file: string, content: string | object) => writeFile(root, file,
    typeof content === "string" ? content : JSON.stringify(content) + "\n");
  const prdRoot = "[PRD]-receipt", fsdRoot = "[FSD]-receipt", responsibility = fsdRoot + ":value";
  const owner = "[TDD]-receipt", specFile = "tdd/" + owner;
  const tdd = "<!-- @id:" + owner + " -->\n## Receipt artifact\n\n" +
    "\x60\x60\x60yaml\ntarget_file: src/receipt.txt\n\x60\x60\x60\n\nRecord the approved bytes.\n";
  const rows = [
    { id: prdRoot, layer: "prd", file: "prd/" + prdRoot },
    { id: fsdRoot, layer: "fsd", file: "fsd/" + fsdRoot },
    { id: responsibility, layer: "fsd", file: "fsd/" + fsdRoot },
    { id: owner, layer: "tdd", file: specFile },
  ];
  write("project-docs/docs/" + rows[0]!.file + ".md", "<!-- @id:" + prdRoot + " -->\n## Receipt requirements\nRecord approved bytes.\n");
  write("project-docs/docs/" + rows[1]!.file + ".md", "<!-- @id:" + fsdRoot + " -->\n## Receipt module\n\n" +
    "<!-- @id:" + responsibility + " -->\n### Value\nWrite the approved file.\n");
  write("project-docs/docs/" + specFile + ".md", tdd);
  write("project-docs/versions/" + version + "/" + specFile + ".md", tdd);
  const specs = rows.map(({ id, layer, file }) => ({ uri: "spec:" + layer + ":baseline:" + id,
    title: id, type: layer, version: "baseline", chunk_id: id, file }));
  write("project-docs/.meta/specgraph.yaml", { specs, edges: [
    { src: specs[0]!.uri, dst: specs[1]!.uri, rel: "derives" },
    { src: specs[2]!.uri, dst: specs[3]!.uri, rel: "details" },
  ] });
  const index = (id: string, file: string) => ({ id, file, heading: id, level: 2 });
  write("project-docs/.meta/chunks-index.yaml", { chunks: rows.map(({ id, file }) => index(id, file)) });
  write("project-docs/.meta/chunks-index-" + version + ".yaml", { version_name: version,
    chunks: [{ ...index(owner, specFile), action: "modify", state: "committed" }] });
  write("project-docs/.meta/versions/" + version + ".yaml", {
    version, created_at: "2026-01-01T00:00:00Z", phase: "tdd-confirm",
  });
  write("src/receipt.txt", "approved bytes\n");
  return root;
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

function modelSourceBytes(input: T.ModelInput, index: number): Buffer {
  expect(input.mode).toBe("model-input");
  expect(Number.isSafeInteger(index)).toBe(true);
  const source = input.sources[index];
  if (source === undefined) throw new Error("Model content reference has no source at index " + index);
  const text = Buffer.from(input.text, "utf8");
  const decoder = new TextDecoder("utf-8", { fatal: true });
  return Buffer.concat(source.ranges.map(([start, end]) => {
    expect(Number.isSafeInteger(start) && Number.isSafeInteger(end)).toBe(true);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThanOrEqual(start);
    expect(end).toBeLessThanOrEqual(text.length);
    const bytes = text.subarray(start, end);
    decoder.decode(bytes);
    return bytes;
  }));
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

function installGreetingBaseline(root: string, git: (directory: string, args: string[]) => string): void {
  copyOrdinaryProjectFiles(root, [
    "project-docs/.meta/chunks-index.yaml", "project-docs/.meta/specgraph.yaml",
    "project-docs/.meta/spec-retiring/baseline.json", "project-docs/.meta/versions/v0.1.yaml",
    "project-docs/.meta/chunks-index-v0.1.yaml", "project-docs/.meta/specgraph-v0.1.yaml",
    "project-docs/.meta/spec-retiring/v0.1.json",
    "project-docs/docs/prd/[PRD]-greeting.md", "project-docs/docs/fsd/[FSD]-greeting.md",
    "project-docs/docs/tdd/[TDD]-greeting.md", "project-docs/versions/v0.1/prd/[PRD]-greeting.md",
    "project-docs/versions/v0.1/fsd/[FSD]-greeting.md", "project-docs/versions/v0.1/tdd/[TDD]-greeting.md",
    "src/main.mjs", "tests/main.test.mjs", "tests/cli.test.mjs",
  ]);
  const docsRepo = path.join(root, "project-docs");
  git(docsRepo, ["add", "--all"]);
  git(docsRepo, ["commit", "-m", "record the ordinary fixture baseline"]);
  git(docsRepo, ["tag", "v0.1"]);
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
    ["version.merge", { version, confirmationToken: "unexpected-input" }],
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
    expect(await api.prd.create({ id: prd, contextToken: first.context_token, evolution: evolution([nextDecision]) }))
      .toMatchObject({ ...stale, error: expect.stringContaining("Context token no longer matches the current revision") });
    expect(bytes(root)).toEqual(currentBytes);
    expect(await submitCli(evolution([{ ...nextDecision, before_hash: badHash }]), second.context_token))
      .toMatchObject({ ...stale, error: "Chunk before hash does not match the current discussion source: " + requirement });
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
    const afterSave = bytes(root);
    expect(publicData(await api.state.get({ version }), "query the state after saving")).toEqual(state);
    expect(bytes(root)).toEqual(afterSave);
  }, 180_000);
  it("keeps init check read-only and reports an existing active version before migration", async () => {
    const root = await active(), client = publicClient(root);
    const wrapperFile = "project-docs/.ait/" + (process.platform === "win32" ? "ait-cli.cmd" : "ait-cli");
    const wrapper = path.join(root, wrapperFile);
    const original = fs.readFileSync(wrapper);
    const mode = fs.statSync(wrapper).mode & 0o777;
    const projectFacts = { project_model: "spec-evolution/1", specification_state: "empty" } as const;
    const check = async (expected: T.ProjectCheckResult) => {
      const before = bytes(root);
      expect(await client.project.init({ check: true })).toStrictEqual({ ok: true, data: { ...projectFacts, ...expected } });
      expect(bytes(root)).toEqual(before);
    };
    await check({ ok: true, missing: [] });
    fs.unlinkSync(wrapper);
    await check({ ok: false, missing: [wrapperFile], wrapper_issue: "missing" });

    fs.mkdirSync(wrapper);
    await check({ ok: false, missing: [], wrapper_issue: "not_executable" });
    expect(fs.lstatSync(wrapper).isDirectory()).toBe(true);
    fs.rmdirSync(wrapper);

    const alternateBin = path.join(directory(), "alternate-entry.cjs");
    fs.writeFileSync(alternateBin, 'throw new Error("The project check must not run the entrypoint");\n');
    const installed = await refreshProjectWrapper({ cwd: root, entrypoint: { nodePath: process.execPath, binPath: alternateBin } });
    expect(installed).toMatchObject({ ok: true, data: { wrapper } });
    await check({ ok: false, missing: [], wrapper_issue: "mismatch" });

    fs.writeFileSync(wrapper, original);
    fs.chmodSync(wrapper, mode);
    await check({ ok: true, missing: [] });
    const before = bytes(root);
    await expect(executeOperation(root, "version.create", { version: "v2.0", migration: { protocol: "spec-migration/1", baselineFingerprint: "0".repeat(64) } })).rejects.toMatchObject({ code: "ACTIVE_VERSION_EXISTS" });
    expect(bytes(root)).toEqual(before);
    expect(publicData(await client.governance.getPolicy(), "discover graph TEST execution").capabilities)
      .toMatchObject({ graph_test_execution: 1 });
    const registered = publicData(await client.acceptance.set({ runner: fileRunner }), "configure a runner on the empty first version");
    expect(registered).toMatchObject({ command: null, layered: { version, plan: null, plan_fingerprint: null,
      required_runs: [], evidence: [], complete: false } });
    const metaRoot = path.join(root, "project-docs", ".meta");
    expect(parseYaml(fs.readFileSync(path.join(metaRoot, "config.yaml"), "utf8"))).toMatchObject({ acceptance_runner: fileRunner });
    expect(fs.existsSync(path.join(metaRoot, "acceptance", version, "plan.local.json"))).toBe(false);
    expect(publicData(await client.acceptance.show(), "read the first-version runner status")).toEqual(registered);
  }, 120_000);
  it("reads an inherited graph without writes and registers current argv plans through Node and CLI", () => withDispatchRepositories(async ({ fixture: { root }, project, client, git }) => {
    installGreetingBaseline(root, git);
    expect(publicData(await client.version.create({ version }), "open a version with no graph differences"))
      .toMatchObject({ based_on: "v0.1", graph_schema: "ait-specgraph/2" });
    const before = bytes(root);
    const baseline = publicData(await client.graph.export(), "read default baseline");
    expect(baseline).toEqual(publicData(await client.graph.export({ version: "baseline" }), "read explicit baseline"));
    const selected = publicData(await client.graph.export({ version }), "read the inherited working graph");
    expect(exportedRelations(baseline)).toEqual(expect.arrayContaining([
      { src: "[PRD]-greeting", dst: "[FSD]-greeting", rel: "derives" },
      { src: "[FSD]-greeting:format", dst: "[TDD]-greeting", rel: "details" },
    ]));
    expect(exportedRelations(selected)).toEqual(exportedRelations(baseline));
    expect(selected.specs.map(({ chunk_id, file }) => [chunk_id, file]))
      .toEqual(baseline.specs.map(({ chunk_id, file }) => [chunk_id, file]));
    expect(selected).not.toHaveProperty("pending_origins");
    expect(selected).not.toHaveProperty("origin_edges");
    expect(publicData(await client.graph.export({ version, includePendingOrigins: true }), "read working source extensions"))
      .toEqual({ ...selected, pending_origins: [], origin_edges: [] });
    const declared = await client.graph.query({ version, target: "[FSD]-greeting:format", direction: "out", rels: ["details"], includePendingOrigins: true });
    expect(declared).toMatchObject({ ok: true, data: { found: true, direction: "out", edges: [
      { src: "[FSD]-greeting:format", dst: "[TDD]-greeting", rel: "details" },
    ], pending_origins: [], origin_edges: [] } });
    expect(bytes(root)).toEqual(before);

    const command = "node --test";
    const argv = ["node", "--test", "tests/main.test.mjs", '空 格 & | % ^ "quoted"', ""];
    const unit = { id: "greeting-unit", testChunkId: "[TDD]-greeting:TEST", argv };
    const module = { id: "greeting-cli", testChunkId: "[FSD]-greeting:TEST" };
    const plan: T.AcceptancePlan = { protocol: "spec-evolution/1", version: "current", runs: [unit, module] };
    const planFile = path.join(directory(), "portable acceptance plan.json");
    const setViaCli = async (args: string[]) => {
      const previous = process.cwd();
      process.chdir(root);
      try {
        return await dispatch(["acceptance", "set", ...args]);
      } finally {
        process.chdir(previous);
      }
    };
    const registerViaCli = (plan: T.AcceptancePlan) => {
      fs.writeFileSync(planFile, JSON.stringify(plan), "utf8");
      return setViaCli([command, "--plan-file", planFile]);
    };
    const invalidPlans = [
      { plan: { ...plan, version: "v0.1" }, code: "ACCEPTANCE_PLAN_INVALID" },
      { plan: { ...plan, runs: [{ ...unit, command }, module] }, code: "USAGE_ERROR" },
    ];
    for (const { plan: invalid, code } of invalidPlans) {
      const rejected = { ok: false, code, details: { effect: "none" } };
      expect(await client.acceptance.set({ command, plan: invalid })).toMatchObject(rejected);
      expect(bytes(root)).toEqual(before);
      expect(await registerViaCli(invalid)).toMatchObject(rejected);
      expect(bytes(root)).toEqual(before);
    }

    const expected = (args: string[]) => ({ command, layered: { version, plan: {
      protocol: "spec-evolution/1", version, runs: [
        { ...unit, argv: args, after: [], timeoutMs: 600_000 },
        { ...module, command, after: [unit.id], timeoutMs: 600_000 },
      ],
    } } });
    const registered = publicData(await client.acceptance.set({ command, plan }), "register the portable Node acceptance plan");
    expect(registered).toMatchObject(expected(argv));
    expect(registered.layered?.plan?.runs[0]).not.toHaveProperty("command");
    expect(publicData(await client.acceptance.show(), "read the plan registered through Node")).toEqual(registered);

    const cliArgv = [...argv, "different CLI argument ; > 雪"];
    const cliPlan = { ...plan, runs: [{ ...unit, argv: cliArgv }, module] };
    const cli = publicData(await registerViaCli(cliPlan), "register the portable CLI acceptance plan");
    expect(cli).toMatchObject(expected(cliArgv));
    const saved = publicData(await client.acceptance.show(), "read the plan registered through CLI");
    expect(saved).toEqual(cli);
    expect(saved.layered?.plan?.runs[0]).not.toHaveProperty("command");
    const legacyRuns = [unit, module].map(({ id, testChunkId }) => ({ id, test_chunk: testChunkId, scenario_chunk: null }));
    expect(saved.layered?.required_runs).toHaveLength(legacyRuns.length);
    expect(saved.layered?.required_runs).toEqual(expect.arrayContaining(legacyRuns));

    const beforeRunner = bytes(root);
    const runnerFile = path.join(path.dirname(planFile), "shared runner.json");
    fs.writeFileSync(runnerFile, JSON.stringify(fileRunner), "utf8");
    const rejected = { ok: false, code: "USAGE_ERROR", details: { effect: "none" } };
    for (const input of [{ runner: fileRunner, command }, { runner: fileRunner, plan },
      { runner: { ...fileRunner, unexpected: true } }]) {
      expect(await client.acceptance.set(input as unknown as T.AcceptanceSetInput)).toMatchObject(rejected);
    }
    const rejectedCli = { ok: false, code: "USAGE_ERROR" };
    expect(await setViaCli([command, "--runner-file", runnerFile])).toMatchObject(rejectedCli);
    expect(await setViaCli(["--plan-file", planFile, "--runner-file", runnerFile])).toMatchObject(rejectedCli);
    expect(bytes(root)).toEqual(beforeRunner);

    const adopted = publicData(await setViaCli(["--runner-file", runnerFile]),
      "adopt the shared runner on the inherited graph") as unknown as T.AcceptanceConfigResult;
    const graphRuns = [{ ...legacyRuns[0], file: "tests/main.test.mjs" }, { ...legacyRuns[1], file: "tests/cli.test.mjs" }];
    expect(adopted.layered?.required_runs).toHaveLength(graphRuns.length);
    expect(adopted.layered?.required_runs).toEqual(expect.arrayContaining(graphRuns));
    expect(adopted).toMatchObject({ layered: { version, plan: null, plan_fingerprint: null, complete: false } });
    expect([...(adopted.layered?.uncovered_runs ?? [])].sort()).toEqual([unit.id, module.id].sort());
    expect([...(adopted.layered?.uncovered_targets ?? [])].sort()).toEqual([unit.testChunkId, module.testChunkId].sort());
    const afterRunner = bytes(root);
    expect(publicData(await client.acceptance.show(), "read the inherited TEST definitions still missing execution")).toEqual(adopted);
    expect(await client.acceptance.run()).toMatchObject({ ok: false, code: "ACCEPTANCE_PLAN_REQUIRED", details: {
      effect: "none", issues: expect.arrayContaining(graphRuns.map(({ id, test_chunk, file }) => expect.objectContaining({
        code: "ACCEPTANCE_RUN_NOT_CONFIGURED", chunk_id: test_chunk,
        message: expect.stringContaining(`run ${id} (${file})`),
      }))),
    } });
    expect(await client.acceptance.set({ command, plan })).toMatchObject({ ok: false, code: "ACCEPTANCE_PLAN_INVALID", details: { effect: "none" } });
    expect(bytes(root)).toEqual(afterRunner);
  }), 60_000);

  it("shares one inherited read scope per discussion and apply and checks each new request against current sources", () =>
    withDispatchRepositories(async ({ fixture: { root }, project, client, git }) => {
      installGreetingBaseline(root, git);
      expect(publicData(await client.version.create({ version }), "open an inherited working version"))
        .toMatchObject({ based_on: "v0.1", graph_schema: "ait-specgraph/2" });
      const protocol = "spec-evolution/1";
      const prdId = "[PRD]-greeting", prdFile = "prd/" + prdId + ".md";
      const userRequest = "Clarify which name the greeting uses and preserve the existing default.";
      const prdDiscussion = publicDiscussion(publicData(await client.prd.create({ id: prdId,
        evolution: { protocol, kind: "analyze", userRequest },
      }), "discuss the inherited PRD"));
      const previousPrd = fs.readFileSync(path.join(project.docsRoot, prdFile), "utf8");
      const prdChunk = completePrd(prdDiscussion, prdFile, previousPrd, [prdId]).get(prdId)!;
      publicData(await client.prd.create({ id: prdId, contextToken: prdDiscussion.context_token,
        evolution: { protocol, kind: "apply", userRequest, graph: emptyGraph(), decisions: [{
          id: prdId, action: "modify", reason: "Clarify the product requirement",
          content: prdChunk.trimEnd() + "\n\nWhen supplied, the name is reproduced in the greeting.\n",
        }] },
      }), "update the inherited PRD through its discussion");
      publicData(await client.prd.confirm(), "confirm the new requirement source");

      const fsd = "[FSD]-greeting", fsdFile = "fsd/" + fsd + ".md";
      const intent = { id: fsd, parent: prdId, file: fsdFile };
      const ancestorMetadata = [".meta/chunks-index-v0.1.yaml", ".meta/specgraph-v0.1.yaml"];
      const probe = publicWorkerProbe(root, [], ancestorMetadata);
      const checkParentReads = (events: WorkerProbeEvent[]) => {
        expect(events.flatMap((event) => event.kind === "metadata-read" ? [event.file] : []).sort())
          .toEqual(ancestorMetadata);
      };
      const discuss = async () => {
        const before = bytes(root);
        const observed = await probe("fsd.create", () => client.fsd.create({ ...intent,
          evolution: { protocol, kind: "analyze" },
        }));
        checkParentReads(observed.events);
        expect(bytes(root)).toEqual(before);
        return publicDiscussion(publicData(observed.result, "discuss the inherited greeting design"));
      };
      const first = await discuss();
      expect(first.evolution.scope).toEqual({ root_id: fsd, file: fsdFile, layer: "fsd" });
      expect(first.evolution.upstream_changes).toContainEqual(expect.objectContaining({ source_id: prdId,
        before: expect.stringContaining("With no name"), after: expect.stringContaining("name is reproduced") }));
      const archivedFsd = path.join(root, "project-docs", "versions", "v0.1", fsdFile);
      const original = fs.readFileSync(archivedFsd, "utf8");
      const rootEnd = original.indexOf("<!-- @id:" + fsd + ":format -->");
      expect(rootEnd).toBeGreaterThan(0);
      const update = "The Node entrypoint prints the greeting without changing the supplied name.";
      const originalRoot = original.slice(0, rootEnd);
      const content = originalRoot.replace("The module formats a greeting and exposes it through the Node command-line entrypoint.", update);
      expect(content).not.toBe(originalRoot);
      const proposal = { protocol, kind: "apply", graph: emptyGraph(), decisions: [
        { id: fsd, action: "modify", reason: "Carry the clarified name requirement into the design", content },
      ] } satisfies T.EvolutionApply;
      const beforeApply = bytes(root);
      expect(await client.fsd.create({ ...intent, id: "[FSD]-other", file: "fsd/[FSD]-other.md",
        contextToken: first.context_token, evolution: proposal,
      })).toMatchObject({ ok: false, code: "CONTEXT_TOKEN_STALE", details: { effect: "none" } });
      expect(bytes(root)).toEqual(beforeApply);

      const applied = await probe("fsd.create", () => client.fsd.create({ ...intent, contextToken: first.context_token, evolution: proposal }));
      checkParentReads(applied.events);
      expect(publicWritten(publicData(applied.result, "apply the clarified greeting design")))
        .toMatchObject({ file: fsdFile, chunks: [fsd], evolution: { decisions: [{ id: fsd, action: "modify" }] } });
      const currentFsd = path.join(root, "project-docs", "versions", version, fsdFile);
      expect(fs.readFileSync(currentFsd, "utf8")).toBe(content + original.slice(rootEnd));
      expect(fs.readFileSync(archivedFsd, "utf8")).toBe(original);

      const second = await discuss();
      expect(second.context_token).not.toBe(first.context_token);
      expect(second.evolution.sources.some((source) => source.file === fsdFile && source.view === "current" &&
        source.content.includes(update))).toBe(true);
      const afterApply = bytes(root);
      expect(await client.fsd.create({ ...intent, contextToken: first.context_token,
        evolution: { ...proposal, decisions: [{ ...proposal.decisions[0]!, content: content.replace("prints", "emits") }] },
      })).toMatchObject({ ok: false, code: "CONTEXT_TOKEN_STALE", details: { effect: "none" } });
      expect(bytes(root)).toEqual(afterApply);
    }), 120_000);

  it("writes project-public FSD exports and preserves the omitted flag in both discussion views", async () => {
    const root = await active(), client = publicClient(root);
    await firstPrd(root);
    publicData(await client.prd.confirm(), "confirm the export fixture requirements");
    expect(publicData(await client.version.status({ version }), "read the export fixture format"))
      .toMatchObject({ graph_schema: "ait-specgraph/2" });

    const fsd = "[FSD]-consumer", responsibility = fsd + ":value", moduleTest = fsd + ":TEST";
    const fsdFile = "fsd/" + fsd + ".md", intent = { id: fsd, parent: prd, file: fsdFile };
    const discuss = async () => publicDiscussion(publicData(await client.fsd.create({ ...intent,
      evolution: { protocol: "spec-evolution/1", kind: "analyze" },
    }), "read the top-level FSD export discussion"));
    const first = await discuss();
    expect(first.evolution.interfaces).toEqual([]);
    expect(first.evolution.before_interfaces).toEqual([]);

    const localExport: T.InterfaceBinding = { boundary_chunk: responsibility, definition_chunk: responsibility,
      implementation_chunk: responsibility, symbol: "formatValue" };
    const projectExport: T.InterfaceBinding = { ...localExport, symbol: "readValue", project_public: true };
    const chunks = [
      { id: fsd, role: "root", text: "## Value module\n\nOwn the value lookup and formatting contracts.\n\n### 对外接口\n" },
      { id: responsibility, role: "responsibility", text: "## Value lookup\n\n### 对外接口\n\n" +
        "#### \x60readValue\x60\n\nexport declare function readValue(key: string): string;\n\nReturn the configured value for the key.\n\n" +
        "#### \x60formatValue\x60\n\nexport declare function formatValue(value: string): string;\n\nReturn the value with surrounding whitespace removed.\n" },
      { id: moduleTest, role: "test", text: "## TEST value lookup\n\nGiven that the key \"known\" is configured with the value \"sample\", when readValue(\"known\") is called, then it returns \"sample\".\n\n### 对外接口\n" },
    ] as const;
    const graph = emptyGraph();
    graph.add.push({ src: prd, dst: fsd, rel: "derives" });
    graph.nodes.set = chunks.map(({ id, role }) => ({ id, role, file: fsdFile, layer: "fsd",
      containing_chunk: role === "root" ? null : fsd }));
    graph.artifacts.set.push({ owner_chunk: moduleTest, target_file: "tests/consumer_value.module.mjs" });
    graph.tests.set.push({ test_chunk: moduleTest, kind: "module", subjects: [responsibility], test_tdd_roots: [],
      child_tests: [], unit_targets: [], runs: [{ id: "value_module", scenario_chunk: null }] });
    graph.interfaces.set.push(localExport, projectExport);
    const decisions = chunks.map(({ id, text }, index): T.Decision => ({ id, action: "add",
      reason: "Implement the value lookup responsibility and its module TEST", content: "<!-- @id:" + id + " -->\n" + text,
      placement: { file: fsdFile, after_chunk: chunks[index - 1]?.id ?? null } }));
    const apply = { ...intent, contextToken: first.context_token,
      evolution: { protocol: "spec-evolution/1", kind: "apply", decisions, graph } } satisfies T.DocumentInput;
    const before = bytes(root);
    for (const project_public of [false, "true", null]) {
      const invalidGraph = { ...graph, interfaces: { ...graph.interfaces, set: [localExport, { ...projectExport, project_public }] } };
      expect(await client.fsd.create({ ...apply, evolution: { ...apply.evolution, graph: invalidGraph } } as unknown as T.DocumentInput))
        .toMatchObject({ ok: false, code: "USAGE_ERROR", error: expect.stringContaining("project_public"), details: { effect: "none" } });
      expect(bytes(root)).toEqual(before);
    }

    const written = publicWritten(publicData(await client.fsd.create(apply), "register the real value exports through FSD apply"));
    expect(written.phase).toBe("fsd-creating");
    const persisted = bytes(root);
    const { evolution } = await discuss();
    for (const bindings of [evolution.interfaces, evolution.before_interfaces]) {
      expect(bindings.filter(({ boundary_chunk }) => boundary_chunk === responsibility))
        .toHaveLength(2);
      expect(bindings.find(({ symbol }) => symbol === projectExport.symbol)).toStrictEqual(projectExport);
      expect(bindings.find(({ symbol }) => symbol === localExport.symbol)).toStrictEqual(localExport);
    }
    expect(bytes(root)).toEqual(persisted);
  }, 120_000);

  it("delivers model discussion, interface review and generation through the public Node client", async () => {
    const root = await active(), client = publicClient(root);
    const userRequest = "核对雪🌨️的原始字节和完整接口材料。";
    const sharedClause = "Use 雪🌨️ as the exact value for the documented key.";
    const contract = "#### \x60readValue\x60\n\nexport declare function readValue(key: string): string;\n\n" +
      sharedClause + "\n\nReject an unknown key with RangeError.\n\n";
    const sha256 = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
    expect(publicData(await client.governance.getPolicy(), "discover model input support").capabilities)
      .toMatchObject({ model_input: 1, context_references: 1, chunk_readiness: 1 });
    await firstPrd(root, userRequest);
    const requirement = prd + ":manage";
    const prdAnalyze = { protocol: "spec-evolution/1", kind: "analyze", userRequest } as const;
    const prdInline = publicDiscussion(publicData(await client.prd.create({ id: prd,
      evolution: { ...prdAnalyze, contentMode: "inline" },
    }), "read explicit inline PRD"));
    const currentPrd = fs.readFileSync(path.join(root, "project-docs", "versions", version, file), "utf8");
    const original = completePrd(prdInline, file, currentPrd, [prd, requirement]).get(requirement)!;
    const requirementText = original + "\n### Expected interface behavior\n\n" + contract + "### Scope\n\nThe caller receives the documented value.\n";
    const prdModel = publicData(await client.prd.create({ id: prd,
      evolution: { ...prdAnalyze, contentMode: "model" },
    }), "read model PRD");
    expect(prdModel).toMatchObject({ mode: "discussion-context-model", context_token: prdInline.context_token });
    const prdSource = prdModel.evolution.sources.find(({ view, projection }) => view === "current" && projection === "document");
    if (prdSource === undefined) throw new Error("Missing the complete current PRD in the model discussion");
    expect(modelSourceBytes(prdModel.model_input, prdSource.content_ref)).toEqual(Buffer.from(currentPrd));
    publicWritten(publicData(await client.prd.create({ id: prd, contextToken: prdModel.context_token, evolution: {
      ...prdAnalyze, kind: "apply", graph: emptyGraph(), decisions: [{ id: requirement, action: "modify",
        reason: "Record the exact behavior the caller expects", content: requirementText }],
    } }), "write the requirement from the model discussion"));
    publicData(await client.prd.confirm(), "confirm the model fixture requirements");

    const fsd = "[FSD]-consumer", responsibility = fsd + ":value", moduleTest = fsd + ":TEST";
    const tdd = "[TDD]-consumer_value", unitTest = tdd + ":TEST";
    const fsdIntent = { id: fsd, parent: prd, file: "fsd/" + fsd + ".md" };
    const tddIntent = { id: tdd, parent: responsibility, file: "tdd/" + tdd + ".md" };
    const testedPath = "src/consumer_value.mjs", unitPath = "tests/consumer_value.unit.mjs";
    const analyze = { protocol: "spec-evolution/1", kind: "analyze" } as const;
    const model = { ...analyze, contentMode: "model" } as const;
    const readModelSource = (input: T.ModelInput, ref: number, facts: Partial<T.ModelInput["sources"][number]>) => {
      const bytes = modelSourceBytes(input, ref);
      expect(input.sources[ref]).toMatchObject(facts);
      return bytes;
    };
    const referenceBackground = ({ texts, background_refs }: T.ReferencedDiscussion) => Buffer.concat(
      background_refs.map(({ text_index, start_byte, end_byte }) => Buffer.from(texts[text_index]!, "utf8").subarray(start_byte, end_byte)),
    );
    const readTestExplanation = (input: T.ModelInput) => {
      const index = input.sources.findIndex(({ id }) => id === "Current TEST discussion");
      const content = readModelSource(input, index, { view: "current", roles: ["test"] }).toString("utf8");
      return { content, ranges: input.sources[index]!.ranges };
    };
    const assertDiscussion = (actual: T.ModelDiscussion, inline: T.EvolutionDiscussionResult) => {
      const { sources, upstream_changes, ...facts } = inline.evolution;
      const { background: _background, mode: _mode, evolution: _evolution, ...identity } = inline;
      expect(actual).toMatchObject({ ...identity, mode: "discussion-context-model", evolution: facts });
      expect(actual).not.toHaveProperty("background");
      const requestIndex = actual.model_input.sources.findIndex(({ id }) => id === "original-request");
      expect(readModelSource(actual.model_input, requestIndex, { view: "current", roles: ["user-request"] }))
        .toEqual(Buffer.from(userRequest));
      expect(actual.evolution.sources.map(({ content_ref, ...source }) => ({ ...source,
        content: readModelSource(actual.model_input, content_ref, { id: source.id, view: source.view, roles: source.roles }).toString("utf8"),
      }))).toEqual(sources);
      expect(actual.evolution.upstream_changes?.map(({ before_ref, after_ref, ...change }) => ({ ...change,
        before: before_ref === null ? null : readModelSource(actual.model_input, before_ref,
          { id: change.source_id, view: "before", roles: ["upstream-change"] }).toString("utf8"),
        after: after_ref === null ? null : readModelSource(actual.model_input, after_ref,
          { id: change.source_id, view: "current", roles: ["upstream-change"] }).toString("utf8"),
      }))).toEqual(upstream_changes);
    };
    const addDesign = async (layer: "fsd" | "tdd", intent: typeof fsdIntent, contextToken: string, graph: T.GraphChanges,
      chunks: { id: string; role: T.NodeInput["role"]; body: string }[]) => {
      const decisions = chunks.map(({ id, role, body }, index): T.Decision => {
        graph.nodes.set.push({ id, file: intent.file, layer, role, containing_chunk: role === "root" ? null : intent.id });
        return { id, action: "add", content: "<!-- @id:" + id + " -->\n" + body,
          reason: "Bind the documented responsibility and its independent test", placement: { file: intent.file, after_chunk: chunks[index - 1]?.id ?? null } };
      });
      return publicWritten(publicData(await client[layer].create({ ...intent, contextToken,
        evolution: { protocol: "spec-evolution/1", kind: "apply", graph, decisions },
      }), "apply " + intent.id));
    };
    const beforeDiscussion = bytes(root);
    const inline = publicDiscussion(publicData(await client.fsd.create({ ...fsdIntent,
      evolution: { ...analyze, contentMode: "inline" },
    }), "read explicit inline FSD"));
    const referenced = publicData(await client.fsd.create({ ...fsdIntent,
      evolution: { ...analyze, contentMode: "references" },
    }), "read explicit referenced FSD");
    expect(referenced.mode).toBe("discussion-context-references");
    expect(referenceBackground(referenced)).toEqual(Buffer.from(inline.background));
    expect(inline.evolution.required_test_targets).toEqual([]);
    const discussed = publicData(await client.fsd.create({ ...fsdIntent, evolution: model }), "read model FSD discussion");
    assertDiscussion(discussed, inline);
    expect(discussed.evolution.upstream_changes).toContainEqual(expect.objectContaining({ source_id: requirement, before_ref: null,
      after_ref: expect.any(Number) }));
    expect(discussed.model_input.text.split(sharedClause)).toHaveLength(2);
    expect(inline.evolution.sources.some(({ content }) => content.includes(sharedClause))).toBe(true);
    expect(inline.evolution.upstream_changes?.some(({ after }) => after?.includes(sharedClause))).toBe(true);
    const rejected = { ok: false, code: "USAGE_ERROR", details: { effect: "none" } };
    expect(await client.fsd.create({ ...fsdIntent, contextToken: discussed.context_token, evolution: {
      protocol: "spec-evolution/1", kind: "apply", contentMode: "model", decisions: [], graph: emptyGraph(),
    } } as unknown as T.DocumentInput)).toMatchObject(rejected);
    expect(bytes(root)).toEqual(beforeDiscussion);

    const moduleCoverage: T.TestBinding = { test_chunk: moduleTest, kind: "module", subjects: [responsibility],
      test_tdd_roots: [], child_tests: [], unit_targets: [], runs: [{ id: "value_module", scenario_chunk: null }] };
    const moduleGraph = emptyGraph();
    moduleGraph.add.push({ src: prd, dst: fsd, rel: "derives" });
    moduleGraph.artifacts.set.push({ owner_chunk: moduleTest, target_file: "tests/consumer_value.module.mjs" });
    moduleGraph.tests.set.push(moduleCoverage);
    moduleGraph.interfaces.set.push({ boundary_chunk: responsibility, definition_chunk: responsibility,
      implementation_chunk: responsibility, symbol: "readValue" });
    await addDesign("fsd", fsdIntent, discussed.context_token, moduleGraph, [
      { id: fsd, role: "root", body: "## Value module\n\nOwn the callable value lookup.\n\n### 对外接口\n" },
      { id: responsibility, role: "responsibility", body: "## Lookup\n\n### 对外接口\n\n" + contract +
        "### Implementation\n\nThe query has no side effects.\n" },
      { id: moduleTest, role: "test", body: "## TEST lookup\n\n1. Call the real lookup and verify its exact returned value.\n\n### 对外接口\n" },
    ]);
    const beforeReview = bytes(root);
    const reviewInline = publicData(await client.fsd.confirm({ reviewContext: true }), "read inline interface review");
    const review = publicData(await client.fsd.confirm({ reviewContext: true, contentMode: "model" }), "read model interface review");
    const reviewSources = review.sources.map(({ content_ref, ...source }) => {
      const bytes = readModelSource(review.model_input, content_ref, { id: source.source_id, view: "current", roles: ["review-source"] });
      expect(sha256(bytes)).toBe(source.hash);
      return { ...source, content: bytes.toString("utf8") };
    });
    expect(reviewSources).toEqual(reviewInline.sources);
    expect(review).toMatchObject({ version, protocol: reviewInline.protocol, rule_version: reviewInline.rule_version,
      request_fingerprint: reviewInline.request_fingerprint, targets: reviewInline.targets });
    expect(review.targets.map(({ target_chunk }) => target_chunk)).toEqual([responsibility]);
    expect(reviewSources.filter(({ content }) => content.includes(sharedClause)).length).toBeGreaterThanOrEqual(2);
    expect(review.model_input.text.split(sharedClause)).toHaveLength(2);
    const source = reviewSources.find(({ chunk_id, content }) => chunk_id === responsibility && content.includes(sharedClause))!;
    const line = source.content.split("\n").findIndex((text) => text.includes("function readValue")) + 1;
    const anchor = { sourceId: source.source_id, startLine: line, endLine: line };
    const submission: T.InterfaceReviewSubmission = { protocol: review.protocol, mutationId: "model-input-review",
      requestFingerprint: review.request_fingerprint, reviewer: { kind: "model", identity: "model-input-test" },
      items: review.targets.map((target) => ({ targetChunk: target.target_chunk, sourceFingerprint: target.source_fingerprint,
        checks: target.criteria.map((criterion) => ({ criterion, verdict: "supported",
          rationale: "The value lookup contract defines the key argument, exact Unicode result, and error for unknown keys.", anchors: [anchor] })),
        scenarios: target.required_scenario_kinds.map((kind) => ({ id: kind, kind, api: "readValue",
          inputJson: JSON.stringify({ key: kind === "invalid_input" ? "unknown" : "weather" }),
          expectedResultJson: JSON.stringify(kind === "invalid_input" ? { error: "RangeError" } : "雪🌨️"),
          continuation: "Use the value returned for the documented key or handle RangeError.", basis: [anchor] })),
      })) };
    expect(await client.fsd.confirm({ review: submission, contentMode: "model" } as unknown as T.FsdConfirmInput)).toMatchObject(rejected);
    expect(await client.fsd.confirm({ reviewContext: true, review: submission, contentMode: "model" } as unknown as T.FsdConfirmInput))
      .toMatchObject(rejected);
    expect(bytes(root)).toEqual(beforeReview);
    expect(publicData(await client.fsd.confirm({ review: submission }), "submit the review located in model source bytes"))
      .toMatchObject({ phase: "fsd-confirm", interface_review: { state: "valid", valid_targets: [responsibility] } });

    const tddContext = publicData(await client.tdd.create({ ...tddIntent, evolution: model }), "read the file-design model discussion");
    const fileGraph = emptyGraph();
    fileGraph.add.push({ src: responsibility, dst: tdd, rel: "details" });
    fileGraph.artifacts.set.push({ owner_chunk: tdd, target_file: testedPath }, { owner_chunk: unitTest, target_file: unitPath });
    fileGraph.tests.set.push({ test_chunk: unitTest, kind: "unit", subjects: [tdd], test_tdd_roots: [], child_tests: [], unit_targets: [],
      runs: [{ id: "value_unit", scenario_chunk: null }] }, { ...moduleCoverage, unit_targets: [unitTest] });
    await addDesign("tdd", tddIntent, tddContext.context_token, fileGraph, [
      { id: tdd, role: "root", body: "## Value lookup implementation\n\nReturn the configured value for weather.\n" },
      { id: unitTest, role: "test", body: "## TEST lookup file\n\n1. Check the exact bytes of the value returned by the implementation.\n" },
    ]);
    const tested = Buffer.from('export function readValue(key) {\r\n  if (key !== "weather") throw new RangeError(key);\r\n  return "雪🌨️";\r\n}\r\n');
    writeFile(root, testedPath, tested);
    const beforeAbsent = bytes(root);
    const absent = publicData(await client.tdd.create({ ...tddIntent, evolution: model }), "read the missing TEST in a model discussion");
    expect(absent.evolution.required_test_targets).toEqual([unitTest]);
    expect(absent.evolution.test_artifact).toEqual({ target: unitPath, state: "absent" });
    expect(absent.model_input.sources).toContainEqual(expect.objectContaining({ id: unitPath, view: "current",
      roles: ["current-test-artifact"], ranges: [] }));
    expect(readTestExplanation(absent.model_input).content).toContain("原件现状=缺失 (absent)");
    expect(bytes(root)).toEqual(beforeAbsent);

    const unit = 'import assert from "node:assert/strict";\nimport { readValue } from "../src/consumer_value.mjs";\n' +
      'assert.equal(readValue("weather"), "雪🌨️");\n';
    writeFile(root, unitPath, unit.replaceAll("\n", "\r\n"));
    const originalTest = fs.readFileSync(path.join(root, unitPath));
    const beforeLoaded = bytes(root);
    const testInline = publicDiscussion(publicData(await client.tdd.create({ ...tddIntent, evolution: analyze }),
      "read the current TEST inline"));
    const testReferenced = publicData(await client.tdd.create({ ...tddIntent, evolution: { ...analyze, contentMode: "references" } }),
      "read the current TEST as references");
    const testModel = publicData(await client.tdd.create({ ...tddIntent, evolution: model }), "read the current TEST as model input");
    for (const result of [testInline, testReferenced, testModel]) {
      expect(result.evolution.required_test_targets).toEqual([unitTest]);
      expect(result.context_token).toBe(testInline.context_token);
    }
    const explanation = readTestExplanation(testModel.model_input);
    expect(explanation.content).toContain(`原件现状=已读取 (loaded, bytes=${originalTest.length}, sha256=${sha256(originalTest)})`);
    expect(explanation.content).toContain(`上层模块 TEST（只读）${moduleTest}`);
    expect(testInline.background.endsWith(`\n\n${explanation.content}\n\n## 现行测试文件\n\n${unitPath}\n\n${originalTest.toString("utf8")}`))
      .toBe(true);
    expect(referenceBackground(testReferenced)).toEqual(Buffer.from(testInline.background));
    const loadedArtifact = testModel.evolution.test_artifact;
    if (loadedArtifact?.state !== "loaded") throw new Error("Expected the current TEST file");
    expect(loadedArtifact).toMatchObject({ target: unitPath, sha256: sha256(originalTest) });
    expect(readModelSource(testModel.model_input, loadedArtifact.content_ref, { id: unitPath, view: "current", roles: ["current-test-artifact"] }))
      .toEqual(originalTest);
    expect(explanation.ranges).toHaveLength(1);
    expect(explanation.ranges[0]![1]).toBeLessThan(testModel.model_input.sources[loadedArtifact.content_ref]!.ranges[0]![0]);
    expect(bytes(root)).toEqual(beforeLoaded);

    writeFile(root, unitPath, "");
    const beforeExisting = bytes(root);
    const existing = publicData(await client.tdd.create({ ...tddIntent, evolution: model }), "read the empty existing TEST in a model discussion");
    expect(existing.evolution.required_test_targets).toEqual([unitTest]);
    const artifact = existing.evolution.test_artifact;
    expect(artifact).toMatchObject({ target: unitPath, state: "loaded", sha256: sha256("") });
    if (artifact?.state !== "loaded") throw new Error("Expected the existing empty TEST file");
    expect(readModelSource(existing.model_input, artifact.content_ref, { id: unitPath, view: "current", roles: ["current-test-artifact"] }))
      .toEqual(Buffer.alloc(0));
    expect(existing.model_input.sources[artifact.content_ref]?.ranges).toHaveLength(1);
    expect(readTestExplanation(existing.model_input).content).toContain(`原件现状=空文件 (loaded, bytes=0, sha256=${sha256("")})`);
    expect(bytes(root)).toEqual(beforeExisting);
    publicData(await client.tdd.confirm(), "confirm the ordinary file and its TEST");

    const selection = { version, ownerChunkId: unitTest, contentMode: "model" } as const;
    const beforeInvalidPrepare = bytes(root);
    expect(await client.delivery.prepare({ ...selection, tddRootId: tdd } as unknown as T.DeliveryPrepareInput))
      .toMatchObject(rejected);
    expect(bytes(root)).toEqual(beforeInvalidPrepare);
    const memory = publicData(await client.delivery.prepare(selection), "prepare model data for the actual unit TEST");
    expect(memory).toMatchObject({ version, owner_kind: "tdd-test", owner_chunk_id: unitTest, owner_file: tddIntent.file,
      target_file: unitPath, target_state: "loaded", generation_token: expect.any(String) });
    expect(memory).not.toHaveProperty("tdd_root");
    expect(memory).not.toHaveProperty("content");
    const carrier = memory.model_input;
    const designBytes = fs.readFileSync(path.join(root, "project-docs", "versions", version, tddIntent.file));
    const design = carrier.sources.findIndex(({ view, id }) => view === "current" && id.includes(tddIntent.file) && id.includes("document"));
    expect(readModelSource(carrier, design, { view: "current", roles: expect.arrayContaining(["target", "test"]) })).toEqual(designBytes);
    const testedSource = carrier.sources.findIndex(({ id }) => id.endsWith(": " + testedPath));
    expect(readModelSource(carrier, testedSource, { view: "current", roles: ["test"] })).toEqual(tested);
    const targetSource = carrier.sources.findIndex(({ id }) => id.endsWith(": " + unitPath));
    expect(readModelSource(carrier, targetSource, { view: "current", roles: ["target"] })).toEqual(Buffer.alloc(0));
    expect(carrier.sources[targetSource]?.ranges).toHaveLength(1);
    expect(carrier.text.split(sharedClause)).toHaveLength(2);
    const delivery = publicData(await client.delivery.prepare({ ...selection, output: "file" }), "prepare the same model data as a file");
    try {
      const material = fs.readFileSync(delivery.bundle_path);
      expect(JSON.parse(material.toString("utf8"))).toEqual(carrier);
      expect(delivery.bytes).toBe(material.length);
      expect(delivery.sha256).toBe(sha256(material));
      expect(memory).toMatchObject({ bytes: delivery.bytes, sha256: delivery.sha256 });
      expect(delivery.generation_token).not.toBe(memory.generation_token);
      writeFile(root, unitPath, unit);
      const receipt = publicData(await client.generation.registerReceipt({ generationToken: delivery.generation_token }), "register the model delivery result");
      expect(receipt).toMatchObject({ version, owner_chunk_id: unitTest, target_file: unitPath,
        bundle_sha256: delivery.sha256, artifact_sha256: sha256(unit) });
    } finally {
      fs.unlinkSync(delivery.bundle_path);
      fs.rmdirSync(path.dirname(delivery.bundle_path));
    }
  }, 180_000);

  it("projects direct owner delivery, input correction, acceptance evidence and a single observed merge", () => withDispatchRepositories(async ({ fixture: { root }, project, client, git }) => {
    const fsd = "[FSD]-consumer", responsibility = fsd + ":value", moduleTest = fsd + ":TEST";
    const tdd = "[TDD]-consumer_value", unitTest = tdd + ":TEST";
    const fsdFile = "fsd/" + fsd + ".md", tddFile = "tdd/" + tdd + ".md";
    const valueTarget = "fixtures/consumer_value.txt", unitTarget = "tests/consumer_value.unit.mjs", moduleTarget = "tests/consumer_value.module.mjs";
    const value = "answer=雪\n";
    const fixtureOwner = "[TDD]-consumer_test_input", fixtureTest = fixtureOwner + ":TEST";
    const fixtureFile = "tdd/" + fixtureOwner + ".md", fixtureRun = "unit_value";
    const unitRun = "direct_unit", moduleRun = "direct_module";
    const unitExecution = { select: "file" as const, after: [], prepare: [], timeoutMs: 20_000 };
    const moduleExecution = { select: "file" as const, timeoutMs: 20_000 };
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
      test_tdd_roots: [], child_tests: [], unit_targets: [], runs: [{ id: moduleRun, scenario_chunk: null, execution: moduleExecution }] };
    const invalidCoverage = emptyGraph();
    invalidCoverage.tests.set.push({ ...moduleCoverage, test_tdd_roots: [tdd],
      runs: [{ id: moduleRun, scenario_chunk: null, test_tdd_root: tdd, execution: moduleExecution }],
    } as unknown as T.TestBinding);
    const beforeMixedCoverage = bytes(root);
    expect(await client.fsd.create({ id: fsd, parent: prd, file: fsdFile, contextToken: "unused",
      evolution: { protocol: "spec-evolution/1", kind: "apply", decisions: [], graph: invalidCoverage },
    })).toMatchObject({ ok: false, code: "USAGE_ERROR", details: { effect: "none" } });
    expect(bytes(root)).toEqual(beforeMixedCoverage);
    const moduleGraph = emptyGraph();
    moduleGraph.add.push({ src: prd, dst: fsd, rel: "derives" });
    moduleGraph.artifacts.set.push({ owner_chunk: moduleTest, target_file: moduleTarget });
    moduleGraph.tests.set.push(moduleCoverage);
    await write("fsd", fsd, prd, fsdFile, moduleGraph, [
      { id: fsd, role: "root", title: "File module", text: "Produce a deterministic Unicode file and verify it independently." },
      { id: responsibility, role: "responsibility", title: "Exact bytes", text: "Write answer=雪 followed by one LF. No callable interface is exported." },
      { id: moduleTest, role: "test", title: "TEST module", text: "1. WHEN the module test runs THEN read the delivered file and compare the full UTF-8 bytes." },
    ]);
    const beforeReview = bytes(root);
    const moduleDiscussion = publicDiscussion(publicData(await client.fsd.create({ id: fsd, parent: prd, file: fsdFile,
      evolution: { protocol: "spec-evolution/1", kind: "analyze" },
    }), "read the applied module TEST definition"));
    expect(moduleDiscussion.evolution.bindings.tests.find(({ test_chunk }) => test_chunk === moduleTest)).toEqual(moduleCoverage);
    expect(moduleDiscussion.evolution.required_test_targets).toEqual([moduleTest]);
    expect(moduleDiscussion.background).toContain(`### ${moduleTest}\n- 可改，模块=${fsd} (${fsdFile})`);
    expect(moduleDiscussion.background).toContain(`当前绑定路径=${moduleTarget}，原件现状=缺失 (absent)`);
    expect(moduleDiscussion.background).toContain(`当前覆盖对象=${JSON.stringify([responsibility])}`);
    expect(moduleDiscussion.background).toContain(`当前运行入口（select、prepare、after）=${JSON.stringify([
      { id: moduleRun, scenario_chunk: null, ...moduleExecution },
    ])}`);
    expect(moduleDiscussion.background).toContain("当前直接下级覆盖与验收前置（只读）childTests=[]，unitTargets=[]");
    const inspection = publicData(await client.version.inspect({ version }), "inspect without review material");
    expect(inspection).toMatchObject({ version, phase: "fsd-creating" });
    expect(inspection).not.toHaveProperty("review_context");
    expect(publicData(await client.version.inspect({ version, includeReviewContext: true }), "inspect with review material"))
      .toMatchObject({ version, phase: "fsd-creating", review_context: { targets: [] } });
    expect(bytes(root)).toEqual(beforeReview);
    expect(publicData(await client.fsd.confirm(), "confirm the file module and its TEST"))
      .toMatchObject({ phase: "fsd-confirm", interface_review: { state: "valid", required_targets: [], valid_targets: [] } });
    const fileGraph = emptyGraph();
    fileGraph.add.push({ src: responsibility, dst: tdd, rel: "details" });
    fileGraph.artifacts.set.push({ owner_chunk: tdd, target_file: valueTarget }, { owner_chunk: unitTest, target_file: unitTarget });
    fileGraph.tests.set.push({ test_chunk: unitTest, kind: "unit", subjects: [tdd], test_tdd_roots: [], child_tests: [], unit_targets: [],
      runs: [{ id: unitRun, scenario_chunk: null, execution: unitExecution }] }, { ...moduleCoverage, unit_targets: [unitTest] });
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
    ] as const;
    writeFile(root, inputFile, inputBytes);
    writeFile(root, testFile, testBytes);
    const intent = { id: fixtureOwner, parent: responsibility, file: fixtureFile };
    const analyze = { protocol: "spec-evolution/1", kind: "analyze" } as const;
    const beforeTestDiscussion = bytes(root);
    const discussion = publicDiscussion(publicData(await client.tdd.create({ ...intent, evolution: analyze }), "discuss the original input and TEST"));
    expect(discussion.evolution.scope).toEqual({ layer: "tdd", root_id: fixtureOwner, file: fixtureFile });
    expect(discussion.evolution.required_test_targets).toEqual([fixtureTest]);
    const parentCoverage = discussion.evolution.bindings.tests.find(({ test_chunk }) => test_chunk === moduleTest);
    expect(parentCoverage?.unit_targets.slice().sort()).toEqual([fixtureTest, unitTest].sort());
    expect(discussion.background).toContain(`### ${fixtureTest}\n- 可改，文件=${fixtureOwner} (${fixtureFile})，被测文件=${inputFile}`);
    expect(discussion.background).toContain(`上层模块 TEST（只读）${moduleTest}，所属=${fsd} (${fsdFile})，绑定路径=${moduleTarget}`);
    expect(discussion.background).toContain("替换已过时的断言，合并重复检查，保留独有场景与覆盖");
    expect(discussion.evolution.bindings.artifacts).toEqual(expect.arrayContaining([
      { owner_chunk: fixtureOwner, target_file: inputFile }, { owner_chunk: fixtureTest, target_file: testFile },
    ]));
    const other = publicDiscussion(publicData(await client.tdd.create({ id: tdd, parent: responsibility, file: tddFile, evolution: analyze }), "discuss the independent implementation"));
    expect(other.evolution.required_test_targets).toEqual([unitTest]);
    expect(other.evolution.bindings.tests.find(({ test_chunk }) => test_chunk === unitTest)?.runs)
      .toEqual([{ id: unitRun, scenario_chunk: null, execution: unitExecution }]);
    const priorRuns = other.evolution.before_bindings.tests.find(({ test_chunk }) => test_chunk === unitTest)?.runs;
    const priorEntry = priorRuns === undefined ? "未取得覆盖记录" : JSON.stringify(priorRuns.map(
      ({ id, scenario_chunk, execution }) => ({ id, scenario_chunk, ...execution }),
    ));
    expect(other.background).toContain(`前态运行入口（select、prepare、after）=${priorEntry}`);
    expect(other.background).toContain(`当前运行入口（select、prepare、after）=${JSON.stringify([
      { id: unitRun, scenario_chunk: null, ...unitExecution },
    ])}`);
    expect(other.background).toContain("当前直接下级覆盖与验收前置（只读）childTests=[]，unitTargets=[]");
    expect(recordedRuns()).toEqual([]);
    expect(bytes(root)).toEqual(beforeTestDiscussion);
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
    const correctedGraph = publicData(await client.graph.export({ version }), "inspect the corrected graph through the public API");
    const correctedSpecs = new Map(correctedGraph.specs.map((entry) => [entry.chunk_id, entry.metadata]));
    expect(correctedSpecs.has(fixtureOwner)).toBe(false);
    expect(correctedSpecs.has(fixtureTest)).toBe(false);
    expect(correctedSpecs.get(tdd)?.artifact_binding).toMatchObject({ owner: tdd, target: valueTarget });
    expect(correctedSpecs.get(moduleTest)?.test_coverage).toMatchObject({ unitTargets: [unitTest],
      requiredRuns: [{ id: moduleRun, scenario: null, execution: moduleExecution }] });
    expect(correctedSpecs.get(unitTest)?.test_coverage).toMatchObject({
      requiredRuns: [{ id: unitRun, scenario: null, execution: unitExecution }] });
    publicData(await client.tdd.confirm(), "confirm the corrected TDD graph");
    expect(fs.readFileSync(path.join(root, inputFile))).toEqual(inputBytes);
    expect(fs.readFileSync(path.join(root, testFile))).toEqual(testBytes);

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

    const physicalSpec = (file: string) => "project-docs/versions/" + version + "/" + file;
    const allowedSpecs = new Set([file, fsdFile, tddFile, fixtureFile].map(physicalSpec));
    expect(publicData(await client.generation.status({ version }), "initial generation status").items).toHaveLength(owners.length);
    for (const owner of owners) {
      const identity = { owner_chunk_id: owner.id, owner_file: owner.file, owner_kind: owner.kind, target_file: owner.target };
      const expected = { ...identity, version, target_state: "absent", source_file: path.join(root, physicalSpec(owner.file)) };
      let delivery: T.MemoryDelivery;
      if (owner.id === tdd) {
        const selection = { version, tddRootId: owner.id };
        const observed = await observeGeneration(root, () => executeOperation(root, "delivery.prepare", selection));
        const inline = observed.result as T.MemoryDelivery;
        expect(inline).toMatchObject(expected);
        expect(observed.writePaths).toContainEqual(expect.stringMatching(/^project-docs\/\.meta\/evidence\/[^/]+\/generation\/records\//));
        expect(observed.specReads).toContain(physicalSpec(tddFile));
        expect(observed.specReads.every((source) => allowedSpecs.has(source))).toBe(true);
        expect(observed.wholeSpecReads).not.toContain(physicalSpec(fsdFile));
        const referenced = publicData(await client.delivery.prepare({ ...selection, contentMode: "references" }), "prepare UTF-8 references");
        const token: T.TddRootGenerationToken = referenced.generation_token;
        expect(token).toEqual(expect.any(String));
        expect(token).not.toBe(inline.generation_token);
        const carrier = JSON.parse(referenced.content) as { mode: string; texts: string[]; content_refs: T.TextRef[] };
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
        expect(restored.toString("utf8")).toContain("<!-- @id:" + owner.id + " -->");
        const beforeStaleReceipt = bytes(root);
        expect(await client.generation.registerReceipt({ generationToken: inline.generation_token }))
          .toMatchObject({ ok: false, code: "GENERATION_TOKEN_STALE", details: { effect: "none" } });
        expect(bytes(root)).toEqual(beforeStaleReceipt);
        delivery = referenced;
      } else if (owner.id === moduleTest) {
        const observed = await observeGeneration(root, () => executeOperation(root, "delivery.prepare", { version, ownerChunkId: owner.id }));
        expect(observed.specReads).toContain(physicalSpec(fsdFile));
        expect(observed.specReads.every((source) => allowedSpecs.has(source))).toBe(true);
        expect(observed.wholeSpecReads).not.toContain(physicalSpec(fsdFile));
        expect(observed.specReads).not.toContain(physicalSpec(tddFile));
        expect(observed.specReads).not.toContain(physicalSpec(fixtureFile));
        delivery = observed.result as T.MemoryDelivery;
      } else {
        delivery = publicData(await client.delivery.prepare({ version, ownerChunkId: owner.id }), "prepare " + owner.id);
      }
      expect(delivery).toMatchObject(expected);
      if (owner.id !== tdd) expect(delivery.content).toContain("<!-- @id:" + owner.id + " -->");
      expect(delivery.bytes).toBe(Buffer.byteLength(delivery.content, "utf8"));
      expect(delivery.sha256).toBe(createHash("sha256").update(delivery.content).digest("hex"));
      if (owner.id === unitTest) {
        const beforeMissingOutput = bytes(root);
        expect(await client.generation.registerReceipt({ generationToken: delivery.generation_token }))
          .toMatchObject({ ok: false, code: "GENERATION_INVALID", details: { effect: "none" } });
        expect(bytes(root)).toEqual(beforeMissingOutput);
      }
      writeFile(root, owner.target, owner.content);
      const token: string = owner.id === unitTest ? JSON.parse(JSON.stringify(delivery.generation_token)) : delivery.generation_token;
      const receipt = publicData(await client.generation.registerReceipt({ generationToken: token }), "register " + owner.id);
      expect(receipt).toMatchObject({ ...identity, version, bundle_sha256: delivery.sha256,
        artifact_sha256: createHash("sha256").update(owner.content).digest("hex") });
      if (owner.kind === "tdd-root") {
        expect(delivery).toHaveProperty("tdd_root", owner.id);
        expect(receipt).toHaveProperty("tdd_root", owner.id);
        const receiptInput = { generationToken: token };
        const beforeRepeat = bytes(root);
        expect(publicData(await client.generation.registerReceipt(receiptInput), "repeat the current write receipt")).toEqual(receipt);
        expect(bytes(root)).toEqual(beforeRepeat);
        writeFile(root, owner.target, owner.content + "drift\n");
        try {
          const drifted = bytes(root);
          expect(await client.generation.registerReceipt(receiptInput)).toMatchObject({ ok: false, code: "GENERATION_INVALID",
            details: { effect: "none", issues: [expect.objectContaining({ code: "GENERATION_ARTIFACT_CHANGED", file: owner.target })] } });
          expect(bytes(root)).toEqual(drifted);
        } finally {
          writeFile(root, owner.target, owner.content);
        }
      } else {
        expect(delivery).not.toHaveProperty("tdd_root");
        expect(receipt).not.toHaveProperty("tdd_root");
      }
    }
    const beforeStatus = bytes(root);
    const status = publicData(await client.generation.status({ version }), "all direct generation statuses");
    expect(status.items).toHaveLength(owners.length);
    for (const owner of owners) {
      expect(status.items).toContainEqual(expect.objectContaining({ owner_chunk_id: owner.id, owner_file: owner.file,
        owner_kind: owner.kind, target_file: owner.target, receipt_present: true, artifact_state: "loaded" }));
    }
    const rootStatus = publicData(await client.generation.status({ version, tddRootId: tdd }), "status of the ordinary TDD");
    expect(rootStatus.items).toEqual(status.items.filter(({ owner_chunk_id }) => owner_chunk_id === tdd));
    expect(rootStatus.items[0]?.tdd_root).toBe(tdd);
    const unitStatus = publicData(await client.generation.status({ version, ownerChunkId: unitTest }), "status of the individual TEST");
    expect(unitStatus.items).toEqual(status.items.filter(({ owner_chunk_id }) => owner_chunk_id === unitTest));
    expect(unitStatus.items[0]).not.toHaveProperty("tdd_root");
    const moduleStatus = publicData(await client.generation.status({ version, ownerChunkId: moduleTest }), "status of the individual FSD TEST");
    expect(moduleStatus.items).toEqual(status.items.filter(({ owner_chunk_id }) => owner_chunk_id === moduleTest));
    expect(moduleStatus.items[0]).not.toHaveProperty("tdd_root");
    expect(bytes(root)).toEqual(beforeStatus);

    const rollback: T.RollbackScope = { kind: "artifacts", ownerChunkIds: [unitTest] };
    const preview = publicData(await client.version.revert({ version, rollback, preview: true }), "preview rollback of the unit TEST");
    expect(preview).toMatchObject({ version, preview: true, scope: rollback, issues: [], binding: null, repositories: [] });
    expect(preview.paths.filter((entry) => !entry.startsWith("project-docs/.meta/"))).toEqual([unitTarget]);
    expect(preview.fingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(bytes(root)).toEqual(beforeStatus);
    const executeRollback = (expectedFingerprint: string) => client.version.revert({ version, rollback, confirm: true, expectedFingerprint });
    const wrongFingerprint = (preview.fingerprint.startsWith("0") ? "1" : "0") + preview.fingerprint.slice(1);
    expect(await executeRollback(wrongFingerprint)).toMatchObject({ ok: false, code: "STALE_INPUT",
      error: "Revert target does not match expectedFingerprint", details: { effect: "none" } });
    expect(bytes(root)).toEqual(beforeStatus);

    const reverted = publicData(await executeRollback(preview.fingerprint), "restore only the unit TEST to its original state");
    expect(reverted).toMatchObject({ version, reverted: true, mode: "unmerged", removed_versions: [], rollback: {
      kind: "artifacts", restored_files: preview.paths, invalidated_tdds: [], invalidated_tests: [moduleTest, unitTest].sort(), remote_changed: false,
    } });
    const afterRollback = bytes(root);
    expect(afterRollback).not.toHaveProperty([unitTarget]);
    const outsideRollback = (snapshot: Record<string, string>) => Object.fromEntries(
      Object.entries(snapshot).filter(([entry]) => !preview.paths.includes(entry)));
    expect(outsideRollback(afterRollback)).toEqual(outsideRollback(beforeStatus));
    const rolledBack = publicData(await client.generation.status({ version }), "read the persisted rollback invalidation");
    expect(rolledBack.items).toEqual(status.items.map((item) => item.owner_chunk_id === unitTest
      ? expect.objectContaining({ owner_chunk_id: unitTest, target_file: unitTarget, delivery_present: false,
        receipt_present: false, artifact_state: "absent", artifact_sha256: null, receipt_artifact_sha256: null })
      : item));
    expect(bytes(root)).toEqual(afterRollback);

    const replacement = publicData(await client.delivery.prepare(unitSelection), "prepare the reverted unit TEST for the existing acceptance run");
    writeFile(root, unitTarget, owners[1].content);
    publicData(await client.generation.registerReceipt({ generationToken: replacement.generation_token }), "register the regenerated unit TEST");

    const deletion = publicData(await client.delivery.prepare({ version, ownerChunkId: fixtureTest, artifactAction: "delete" }), "deliver the confirmed original outer TEST for deletion");
    expect(deletion).toMatchObject({ version, owner_chunk_id: fixtureTest, owner_file: fixtureFile, owner_kind: "tdd-test",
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
      .toMatchObject({ version, owner_chunk_id: fixtureTest, target_file: testFile, artifact_action: "delete", artifact_state: "absent", before_artifact_sha256: deletion.before_artifact_sha256 });
    expect(fs.readFileSync(path.join(root, inputFile))).toEqual(inputBytes);
    expect(fs.existsSync(path.join(root, testFile))).toBe(false);

    const probe = publicWorkerProbe(root, [unitTarget, moduleTarget]);
    const commandFor = (target: string) => `"${process.execPath}" --test "${target}"`;
    const command = commandFor(unitTarget);
    const runs = [
      { id: unitRun, testChunkId: unitTest },
      { id: moduleRun, testChunkId: moduleTest, command: commandFor(moduleTarget), timeoutMs: 20_000 },
    ];
    const planFor = (moduleTimeoutMs = 20_000): T.AcceptancePlan => ({
      protocol: "spec-evolution/1", version, runs: [runs[0]!, { ...runs[1]!, timeoutMs: moduleTimeoutMs }],
    });
    const assertScope = (scope: T.AcceptanceStatus) => {
      const expected = runs.map(({ id, testChunkId }) => ({ id, test_chunk: testChunkId, scenario_chunk: null }));
      expect([...scope.required_targets].sort()).toEqual(expected.map(({ test_chunk }) => test_chunk).sort());
      expect([...scope.required_runs].sort((left, right) => left.id.localeCompare(right.id)))
        .toEqual(expected.sort((left, right) => left.id.localeCompare(right.id)));
    };
    const register = async (moduleTimeoutMs = 20_000): Promise<T.AcceptanceStatus> => {
      const executions = recordedRuns();
      const observed = await probe("acceptance.set", () => client.acceptance.set({ command, plan: planFor(moduleTimeoutMs) }));
      expect(observed.events).toEqual([{ kind: "worker-started" }]);
      const immediate = publicData(observed.result, "register the corrected acceptance plan");
      expect(immediate).toEqual(publicData(await client.acceptance.show(), "read the saved plan and current evidence"));
      expect(immediate.command).toBe(command);
      const layered = immediate.layered!;
      assertScope(layered);
      expect(layered.plan_fingerprint).toMatch(/^[a-f0-9]{64}$/);
      expect(layered.plan).toEqual({ protocol: "spec-evolution/1", version, runs: [
        { id: unitRun, testChunkId: unitTest, command, after: [], timeoutMs: 600_000 },
        { id: moduleRun, testChunkId: moduleTest, command: commandFor(moduleTarget),
          after: [unitRun], timeoutMs: moduleTimeoutMs },
      ] });
      expect(recordedRuns()).toEqual(executions);
      return layered;
    };
    const beforeRegistration = bytes(root);
    const unconfigured = await probe("version.confirm", () => client.version.confirm({ version }));
    expect(unconfigured.result).toMatchObject({ ok: false, code: "ACCEPTANCE_PLAN_REQUIRED", details: { effect: "none" } });
    expect(unconfigured.events.filter(({ kind }) => kind === "test-started")).toEqual([]);
    expect(bytes(root)).toEqual(beforeRegistration);
    expect(await client.acceptance.set({ command })).toMatchObject({ ok: false, code: "ACCEPTANCE_PLAN_REQUIRED", details: { effect: "none" } });
    expect(bytes(root)).toEqual(beforeRegistration);
    const wrongOwner = { ...runs[0]!, testChunkId: moduleTest };
    expect(await client.acceptance.set({ command, plan: { ...planFor(), runs: [wrongOwner, runs[1]!] } }))
      .toMatchObject({ ok: false, code: "ACCEPTANCE_PLAN_INVALID", details: { effect: "none" } });
    expect(bytes(root)).toEqual(beforeRegistration);
    expect(recordedRuns()).toEqual([]);
    const configured = await register();
    expect(configured).toMatchObject({ complete: false, evidence: [], uncovered_runs: expect.arrayContaining([unitRun, moduleRun]) });

    const policy = publicData(await client.governance.getPolicy(), "read the current receipt policy");
    const generation = { enforcement: policy.generation_receipts.enforcement, passed: true, findings: [] };
    const observed = await probe("version.confirm", () => client.version.confirm({ version }));
    const confirmed = publicData(observed.result, "confirm the real corrected TEST executions");
    const firstStart = observed.events.findIndex(({ kind }) => kind === "test-started");
    expect(firstStart).toBeGreaterThan(0);
    expect(observed.events.slice(0, firstStart)).toEqual([{ kind: "worker-started" }]);
    expect(observed.events.filter(({ kind }) => kind === "test-started")).toHaveLength(runs.length);
    expect(recordedRuns()).toEqual([unitRun, moduleRun]);
    expect(confirmed).toMatchObject({ version, passed: true, planned_operations: owners.length + [inputFile, testFile].length,
      generation_receipts: generation, acceptance: { ran: true, passed: true, exitCode: 0,
        layered: { complete: true, uncovered_runs: [], uncovered_targets: [], plan: configured.plan, plan_fingerprint: configured.plan_fingerprint } },
    });
    const layered = confirmed.acceptance.layered!;
    assertScope(layered);
    expect(layered.evidence.map(({ run_id, test_chunk }) => ({ run_id, test_chunk }))).toEqual(
      runs.map(({ id, testChunkId }) => ({ run_id: id, test_chunk: testChunkId })),
    );
    for (const evidence of layered.evidence) {
      expect(evidence).toMatchObject({ status: "passed", exit_code: 0, signal: null, reason: null, log_ref: null,
        evidence_id: expect.any(String), source_fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
        started_at: expect.any(String), finished_at: expect.any(String),
      });
    }
    const valid = publicData(await client.version.inspect({ version }), "read the saved confirmation");
    expect(valid.confirmation).toMatchObject({ state: "valid", planned_operations: confirmed.planned_operations,
      plan_fingerprint: confirmed.plan_fingerprint });
    expect(valid.acceptance?.evidence).toEqual(layered.evidence);
    expect(valid.acceptance?.required_runs).toEqual(layered.required_runs);
    expect(confirmed.code_result).toBe(valid.bindings.code_result);
    const confirmationPath = path.join(project.metaRoot, "spec-confirmations", version + ".json");
    const confirmationBytes = fs.readFileSync(confirmationPath);
    const record = JSON.parse(confirmationBytes.toString("utf8")) as { request: { artifactPaths: string[] },
      result: { fingerprint: string; binding: { hostCommit: string; docsAnchor: string } } };
    expect(record.request.artifactPaths).toEqual([...owners.map(({ target }) => target), inputFile, testFile].sort());
    expect(record.result).toMatchObject({ fingerprint: confirmed.plan_fingerprint,
      binding: { hostCommit: valid.bindings.code_result, docsAnchor: version } });

    const changedPlan = await register(30_000);
    expect(changedPlan.plan_fingerprint).not.toBe(configured.plan_fingerprint);
    expect(changedPlan).toMatchObject({ complete: false, uncovered_runs: [moduleRun] });
    const priorModule = layered.evidence.find(({ run_id }) => run_id === moduleRun)!;
    expect(changedPlan.evidence.find(({ evidence_id }) => evidence_id === priorModule.evidence_id))
      .toMatchObject({ status: "stale" });
    const stale = publicData(await client.version.inspect({ version }), "inspect the original confirmation after changing its plan");
    expect(stale.confirmation).toMatchObject({ state: "stale", current_fingerprint: null });
    expect(fs.readFileSync(confirmationPath)).toEqual(confirmationBytes);

    const restoredPlan = await register();
    expect(restoredPlan).toMatchObject({ plan_fingerprint: configured.plan_fingerprint, complete: true, evidence: layered.evidence });
    const activeConfirmation = publicData(await client.version.inspect({ version }), "read the original confirmation after restoring its plan");
    expect(activeConfirmation.confirmation).toEqual(valid.confirmation);
    expect(activeConfirmation.bindings).toEqual(valid.bindings);
    expect(fs.readFileSync(confirmationPath)).toEqual(confirmationBytes);

    const oldPlanPath = path.join(project.metaRoot, "acceptance", version, "plan.local.json");
    const oldPlanBytes = fs.readFileSync(oldPlanPath);
    const graphRuns = [
      { id: unitRun, test_chunk: unitTest, scenario_chunk: null, file: unitTarget, execution: unitExecution },
      { id: moduleRun, test_chunk: moduleTest, scenario_chunk: null, file: moduleTarget, execution: moduleExecution },
    ];
    const assertGraphScope = (scope: T.AcceptanceStatus | undefined): void => {
      expect(scope?.required_runs).toHaveLength(graphRuns.length);
      expect(scope?.required_runs).toEqual(expect.arrayContaining(graphRuns));
      expect([...(scope?.required_targets ?? [])].sort()).toEqual([unitTest, moduleTest].sort());
    };
    const executionsBeforeRunner = recordedRuns();
    const runnerSet = await probe("acceptance.set", () => client.acceptance.set({ runner: fileRunner }));
    expect(runnerSet.events).toEqual([{ kind: "worker-started" }]);
    const graphConfiguration = publicData(runnerSet.result, "configure the shared runner for the real TEST bindings");
    assertGraphScope(graphConfiguration.layered);
    const graphPlan = graphConfiguration.layered?.plan;
    expect(graphConfiguration.layered).toMatchObject({ version, complete: false,
      plan_fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/) });
    expect(graphConfiguration.layered?.plan_fingerprint).not.toBe(configured.plan_fingerprint);
    for (const prior of layered.evidence) {
      expect(graphConfiguration.layered?.evidence.find(({ evidence_id }) => evidence_id === prior.evidence_id))
        .toMatchObject({ status: "stale" });
    }
    expect(graphPlan).toEqual({ protocol: "spec-evolution/1", version, runs: [
      { id: unitRun, testChunkId: unitTest, argv: ["node", "--test", unitTarget], after: [], timeoutMs: unitExecution.timeoutMs },
      { id: moduleRun, testChunkId: moduleTest, argv: ["node", "--test", moduleTarget], after: [unitRun], timeoutMs: moduleExecution.timeoutMs },
    ] });
    expect(fs.readFileSync(oldPlanPath)).toEqual(oldPlanBytes);
    const readyForRunner = bytes(root);
    expect(publicData(await client.version.status({ version }), "read the current version's graph format"))
      .toMatchObject({ version, graph_schema: "ait-specgraph/2" });
    expect(publicData(await client.acceptance.show(), "read the graph-runner configuration")).toEqual(graphConfiguration);
    assertGraphScope(publicData(await client.version.inspect({ version }), "inspect the graph-runner TEST bindings").acceptance);
    expect(bytes(root)).toEqual(readyForRunner);
    expect(recordedRuns()).toEqual(executionsBeforeRunner);

    expect(await client.acceptance.run()).toMatchObject({ ok: false, code: "ACCEPTANCE_PLAN_INVALID", details: {
      effect: "none", issues: expect.arrayContaining(graphRuns.map(({ test_chunk, file }) => expect.objectContaining({
        code: "GENERATION_SPEC_CHANGED", chunk_id: test_chunk, file,
      }))),
    } });
    expect(bytes(root)).toEqual(readyForRunner);
    expect(recordedRuns()).toEqual(executionsBeforeRunner);

    // The shared runner changes the entrypoint evidence for each TEST owner.
    for (const { test_chunk, file } of graphRuns) {
      const target = fs.readFileSync(path.join(root, file));
      const delivery = publicData(await client.delivery.prepare({ version, ownerChunkId: test_chunk }), "prepare " + test_chunk + " for the configured runner");
      expect(delivery).toMatchObject({ version, owner_chunk_id: test_chunk, target_file: file, target_state: "loaded" });
      const receipt = publicData(await client.generation.registerReceipt({ generationToken: delivery.generation_token }), "sign off " + test_chunk + " under the configured runner");
      expect(receipt).toMatchObject({ version, owner_chunk_id: test_chunk, target_file: file, artifact_sha256: createHash("sha256").update(target).digest("hex") });
      expect(fs.readFileSync(path.join(root, file))).toEqual(target);
    }
    expect(publicData(await client.generation.verifyReceipts({ version }), "verify the TEST entrypoint receipts"))
      .toMatchObject({ passed: true, findings: [] });
    expect(recordedRuns()).toEqual(executionsBeforeRunner);
    expect(fs.readFileSync(oldPlanPath)).toEqual(oldPlanBytes);

    const independent = publicData(await client.acceptance.run(), "run the graph TESTs independently");
    expect(independent).toMatchObject({ ran: true, passed: true, exitCode: 0,
      layered: { complete: true, uncovered_runs: [], uncovered_targets: [], plan: graphPlan } });
    assertGraphScope(independent.layered);
    expect(recordedRuns()).toEqual([...executionsBeforeRunner, unitRun, moduleRun]);
    const graphObservation = await probe("version.confirm", () => client.version.confirm({ version }));
    const graphConfirmed = publicData(graphObservation.result, "confirm the actual graph-runner executions");
    const firstGraphStart = graphObservation.events.findIndex(({ kind }) => kind === "test-started");
    expect(firstGraphStart).toBeGreaterThan(0);
    expect(graphObservation.events.slice(0, firstGraphStart)).toEqual([{ kind: "worker-started" }]);
    expect(graphObservation.events.filter(({ kind }) => kind === "test-started")).toHaveLength(graphRuns.length);
    expect(recordedRuns()).toEqual([...executionsBeforeRunner, unitRun, moduleRun, unitRun, moduleRun]);
    expect(graphConfirmed).toMatchObject({ version, passed: true, generation_receipts: generation, acceptance: {
      ran: true, passed: true, exitCode: 0, layered: { complete: true, uncovered_runs: [], uncovered_targets: [], plan: graphPlan,
        plan_fingerprint: graphConfiguration.layered?.plan_fingerprint },
    } });
    const graphAcceptance = graphConfirmed.acceptance.layered!;
    assertGraphScope(graphAcceptance);
    const independentIds = new Set(independent.layered?.evidence.map(({ evidence_id }) => evidence_id));
    expect(graphAcceptance.evidence.every(({ evidence_id }) => !independentIds.has(evidence_id))).toBe(true);
    expect(graphAcceptance.evidence.map(({ run_id, test_chunk, status, exit_code }) => ({ run_id, test_chunk, status, exit_code })))
      .toEqual(graphRuns.map(({ id, test_chunk }) => ({ run_id: id, test_chunk, status: "passed", exit_code: 0 })));
    const validGraphConfirmation = publicData(await client.version.inspect({ version }), "inspect the confirmed graph-runner evidence");
    expect(validGraphConfirmation.confirmation).toMatchObject({ state: "valid", plan_fingerprint: graphConfirmed.plan_fingerprint });
    expect(validGraphConfirmation.acceptance?.evidence).toEqual(expect.arrayContaining(graphAcceptance.evidence));
    assertGraphScope(validGraphConfirmation.acceptance);
    expect(fs.readFileSync(oldPlanPath)).toEqual(oldPlanBytes);
    expect(graphConfirmed.warnings).toEqual([]);
    const graphConfirmationBytes = fs.readFileSync(confirmationPath);
    const retainedVersion = "v0.1";
    const retainedDirectory = "project-docs/.meta/evidence/" + retainedVersion;
    const retainedFile = retainedDirectory + "/local-evidence.txt";
    const retainedBytes = Buffer.from("Evidence without a recoverable version tag\n");
    writeFile(root, retainedFile, retainedBytes);
    const executionsAtMerge = recordedRuns();
    const observedMerge = await probe("version.merge", () => client.version.merge({ version }));
    const merged = publicData(observedMerge.result, "merge the direct TEST baseline");
    expect(observedMerge.events.filter(({ kind }) => kind === "confirmation-read")).toHaveLength(1);
    expect(observedMerge.events.filter(({ kind }) => kind === "test-started")).toEqual([]);
    expect(recordedRuns()).toEqual(executionsAtMerge);
    const docsRepo = path.dirname(project.docsRoot), docsCommit = git(docsRepo, ["rev-parse", "HEAD"]);
    expect(git(docsRepo, ["rev-parse", "refs/tags/" + version + "^{commit}"])).toBe(docsCommit);
    const meta = VersionMetaSchema.parse(parseYaml(git(docsRepo, ["show", docsCommit + ":.meta/versions/" + version + ".yaml"])));
    const codeCommit = validGraphConfirmation.bindings.code_result;
    expect(codeCommit).toMatch(/^[a-f0-9]{40}$/);
    expect(git(root, ["rev-parse", "HEAD"])).toBe(codeCommit);
    expect(meta).toMatchObject({ version, phase: "merged", code_result: codeCommit,
      revert_anchor: { docs_ref: version, code_result: codeCommit } });
    expect(merged).toMatchObject({ version, commit: docsCommit, git: "committed", tag_created: true,
      plan_fingerprint: meta.lifecycle?.mutationRevision, generation_receipts: generation });
    expect(merged.warnings).toEqual([...graphConfirmed.warnings, {
      code: "EVIDENCE_RETAINED", enforcement: "warn", file: retainedDirectory,
      message: expect.stringContaining(`Historical version tag is missing: refs/tags/${retainedVersion}`),
    }]);
    expect(fs.readFileSync(path.join(root, retainedFile))).toEqual(retainedBytes);
    expect(fs.readFileSync(confirmationPath)).toEqual(graphConfirmationBytes);
    const afterMerge = bytes(root);
    const historical = publicData(await client.version.inspect({ version }), "read merged confirmation history");
    expect(historical.phase).toBe("merged");
    assertGraphScope(historical.acceptance);
    expect(historical.acceptance).toMatchObject({ complete: true, uncovered_runs: [], uncovered_targets: [] });
    expect(historical.acceptance?.evidence).toEqual(expect.arrayContaining(graphAcceptance.evidence));
    expect(bytes(root)).toEqual(afterMerge);
  }), 600_000);

  it("projects legacy write receipts and rejects stale delivery tokens and drift without writes", async () => {
    const root = historicalReceiptProject();
    const client = publicClient(root);
    const owner = "[TDD]-receipt", target = "src/receipt.txt";
    const original = fs.readFileSync(path.join(root, target));
    const sha = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
    const select = { version, tddRootId: owner };
    const prepare = async () => {
      const delivery = publicData(await client.delivery.prepare(select), "prepare the historical TDD");
      expect(delivery).toMatchObject({ version, tdd_root: owner, target_file: target, target_state: "loaded",
        source_file: path.join(root, "project-docs", "versions", version, "tdd", owner + ".md") });
      expect(delivery.content).toContain("<!-- @id:" + owner + " -->");
      expect(delivery.bytes).toBe(Buffer.byteLength(delivery.content));
      expect(delivery.sha256).toBe(sha(delivery.content));
      return delivery;
    };
    const register = async (delivery: Awaited<ReturnType<typeof prepare>>) => {
      const receipt = publicData(await client.generation.registerReceipt({ generationToken: delivery.generation_token }),
        "register the real historical artifact bytes");
      expect(receipt).toEqual({ version, tdd_root: owner, target_file: target, bundle_sha256: delivery.sha256,
        artifact_sha256: sha(original), generated_at: expect.any(String) });
      const beforeRepeat = bytes(root);
      const previous = process.cwd();
      process.chdir(root);
      try {
        const repeat = await dispatch(["codegen", "receipt", "--generation-token", delivery.generation_token]);
        expect(publicData(repeat, "repeat the Node receipt through CLI")).toEqual(receipt);
      } finally {
        process.chdir(previous);
      }
      expect(bytes(root)).toEqual(beforeRepeat);
    };
    const first = await prepare();
    await register(first);
    const second = await prepare();
    expect(second.generation_token).not.toBe(first.generation_token);
    const beforeStale = bytes(root);
    expect(await client.generation.registerReceipt({ generationToken: first.generation_token }))
      .toMatchObject({ ok: false, code: "GENERATION_TOKEN_STALE" });
    expect(bytes(root)).toEqual(beforeStale);
    await register(second);

    const beforeDrift = bytes(root);
    expect(publicData(await client.generation.verifyReceipts({ version }), "verify the second receipt"))
      .toMatchObject({ passed: true, findings: [] });
    expect(bytes(root)).toEqual(beforeDrift);
    const changed = "bytes changed after receipt\n";
    writeFile(root, target, changed);
    const beforeRejectedReceipt = bytes(root);
    const status = publicData(await client.generation.status(select), "inspect the old TDD selector after drift");
    expect(status.items).toEqual([expect.objectContaining({ tdd_root: owner, target_file: target,
      receipt_present: true, artifact_state: "loaded", artifact_sha256: sha(changed), receipt_artifact_sha256: sha(original),
      findings: [expect.objectContaining({ code: "GENERATION_ARTIFACT_CHANGED" })] })]);
    for (const field of ["owner_chunk_id", "owner_file", "owner_kind"]) {
      expect(first).not.toHaveProperty(field);
      expect(status.items[0]).not.toHaveProperty(field);
    }
    expect(await client.generation.registerReceipt({ generationToken: second.generation_token }))
      .toMatchObject({ ok: false, code: "GENERATION_ARTIFACT_CHANGED" });
    expect(bytes(root)).toEqual(beforeRejectedReceipt);
  }, 60_000);

  it("projects an actual independent acceptance failure through the legacy public operation", async () => {
    const root = historicalReceiptProject();
    const client = publicClient(root);
    const program = "tests/reject-output.cjs";
    writeFile(root, program, 'require("node:fs").writeFileSync("test-effect.txt", "ran\\n");\nprocess.exitCode = 7;\n');
    const command = `"${process.execPath}" "${program}"`;
    expect(publicData(await client.acceptance.set({ command }), "register the single legacy command")).toEqual({ command });
    expect(await client.acceptance.run()).toEqual({ ok: true, data: { ran: true, passed: false, exitCode: 7 } });
    expect(fs.readFileSync(path.join(root, "test-effect.txt"), "utf8")).toBe("ran\n");
  }, 60_000);
});
