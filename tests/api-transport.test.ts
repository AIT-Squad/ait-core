import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import type * as T from "../src/index.js";

const require = createRequire(import.meta.url), owned = new Set<string>();
function compiledEntry(): string { return require.resolve("ait-core"); }
const originalCwd = process.cwd();
const retainedTransportFixtures = new Set<string>();
let transportTestTimedOut = false;
beforeEach(() => {
  if (transportTestTimedOut) throw new Error("Prior transport timeout retained a live original worker/host fixture; later tests are blocked");
});
const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
function directory(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ait-api-transport-")); owned.add(root); return root;
}
afterEach((context) => {
  const timedOut = context.task.result?.errors?.some((error) => /timed out|timeout of/i.test(error.message)) ?? false;
  if (timedOut || context.task.result?.state === "fail") {
    if (timedOut) transportTestTimedOut = true;
    const diagnostic = directory();
    for (const root of owned) retainedTransportFixtures.add(root);
    fs.writeFileSync(path.join(diagnostic, "retained-test-result.json"), JSON.stringify({ test: context.task.name,
      timedOut, roots: [...owned], errors: context.task.result?.errors?.map((error) => error.message) ?? [], retained: true }, null, 2) + "\n");
    console.error(JSON.stringify({ transportTest: context.task.name, timedOut, diagnostic, retainedRoots: [...owned] }));
  }
  // A runner timeout is not an actual Worker/child exit. Preserve the exact
  // cwd/timers/module mocks and files until this isolated test process ends.
  if (transportTestTimedOut) return;
  process.chdir(originalCwd); vi.useRealTimers(); vi.doUnmock("node:worker_threads"); vi.resetModules();
  for (const root of owned) {
    if (retainedTransportFixtures.has(root)) continue;
    if (path.dirname(root) !== path.resolve(os.tmpdir()) || !path.basename(root).startsWith("ait-api-transport-")) throw new Error("Unsafe transport fixture cleanup");
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
  owned.clear();
});

class ControlledWorker extends EventEmitter {
  static instances: ControlledWorker[] = [];
  readonly stdout = { resume() {} };
  readonly stderr = { resume() {} };

  constructor() {
    super();
    ControlledWorker.instances.push(this);
  }

  terminate(): Promise<number> {
    queueMicrotask(() => this.emit("exit", 0));
    return Promise.resolve(0);
  }
}

async function controlled(): Promise<T.CoreApi> {
  ControlledWorker.instances = [];
  vi.resetModules();
  vi.doMock("node:worker_threads", () => ({ Worker: ControlledWorker }));
  const { createCoreApi } = await import("../src/api/core.js");
  return createCoreApi();
}

function latest(): ControlledWorker {
  const worker = ControlledWorker.instances.at(-1);
  if (worker === undefined) throw new Error("Worker did not start");
  return worker;
}

describe("quality_api_transport_tests", () => {
  it.each([0, 1])("reports an exit without a domain result as unknown (exitCode=%i)", async (exitCode) => {
    const api = await controlled();
    const result = api.version.list(); await tick(); latest().emit("exit", exitCode);
    expect(await result).toEqual({ ok: false, code: "TRANSPORT_RESULT_UNKNOWN", error: expect.stringContaining(`exitCode=${exitCode}`) });
    expect(await result).not.toHaveProperty("details");
  });
});

function transportData<Data extends object>(result: T.ApiResult<Data>, label: string): Data {
  if (!result.ok) throw new Error(label + ": " + JSON.stringify(result));
  return result.data;
}

const transportPrd = "[PRD]-transport_fixture";
const transportFsd = "[FSD]-transport_fixture";
const transportTdd = "[TDD]-transport_value";
const transportResponsibility = transportFsd + ":value";
const transportModuleTest = transportFsd + ":TEST";
const transportUnitTest = transportTdd + ":TEST";
const originalTestTdd = "[TDD]-transport_tests";
const valueTarget = "fixtures/transport-value.txt";
const moduleTarget = "tests/transport-value.module.cjs";
const unitTarget = "tests/transport-value.unit.cjs";
const transportRequest = "交付固定内容，并验证 Unicode 原字节和各自的测试属主。";
const valueBytes = "结果：雪 🧪\n";

const transportGraph = (): T.GraphChanges => ({
  nodes: { set: [], remove: [] }, add: [], remove: [], artifacts: { set: [], remove: [] },
  tests: { set: [], remove: [] }, interfaces: { set: [], remove: [] }, uses: { set: [], remove: [] },
});

const transportSpecFile = (layer: T.DocLayer, root: string): string => layer + "/" + root + ".md";

type TransportChunk = { id: string; role: T.NodeInput["role"]; body: string };

async function writeTransportDesign(
  client: T.CoreApi, layer: T.DocLayer, id: string, graph: T.GraphChanges,
  chunks: TransportChunk[], parent?: string,
): Promise<void> {
  const file = transportSpecFile(layer, id);
  const intent = { id, file, ...(parent === undefined ? {} : { parent }) };
  const analysis = { protocol: "spec-evolution/1", kind: "analyze" } as const;
  const reviewed = layer === "prd"
    ? await client.prd.create({ id, file, evolution: { ...analysis, userRequest: transportRequest } })
    : await client[layer].create({ ...intent, evolution: analysis });
  const discussion = transportData(reviewed, "discuss " + file);
  if (discussion.mode !== "discussion-context" || discussion.evolution === undefined) {
    throw new Error("Missing governed discussion for " + file);
  }
  graph.nodes.set.push(...chunks.map(({ id: chunk, role }) => ({
    id: chunk, file, layer, containing_chunk: role === "root" ? null : id, role,
  })));
  const decisions: T.Decision[] = chunks.map(({ id: chunk, body }, index) => ({
    id: chunk, action: "add", reason: transportRequest,
    content: "<!-- @id:" + chunk + " -->\n" + body + "\n" + (layer === "fsd" ? "\n### 对外接口\n" : ""),
    placement: { file, after_chunk: chunks[index - 1]?.id ?? null },
  }));
  const evolution = { protocol: "spec-evolution/1", kind: "apply", decisions, graph } as const;
  const contextToken = discussion.context_token;
  const wrote = layer === "prd"
    ? await client.prd.create({ id, file, contextToken, evolution: { ...evolution, userRequest: transportRequest } })
    : await client[layer].create({ ...intent, contextToken, evolution });
  const applied = transportData(wrote, "apply " + file);
  expect(applied).toMatchObject({ mode: "written", evolution: { decisions: decisions.map(({ id, action }) => ({ id, action })) } });
}

async function confirmTransportDesign(client: T.CoreApi, version: string, historical: boolean): Promise<void> {
  const graphSchema = historical ? "ait-specgraph/1" : "ait-specgraph/2";
  expect(transportData(await client.version.create({ version }), "open " + graphSchema)).toMatchObject({ version, graph_schema: graphSchema });
  const requirement = transportPrd + ":value";
  await writeTransportDesign(client, "prd", transportPrd, transportGraph(), [
    { id: transportPrd, role: "root", body: "## 传输示例\n交付固定字节并分别核对实际 TEST。" },
    { id: requirement, role: "responsibility", body: "## 固定字节\n**用户故事:** 作为调用者，我希望读取固定的 Unicode 文本。\n\n#### 验收标准\n1. WHEN 读取制品 THEN 系统 SHALL 返回结果：雪及一枚试管。" },
  ]);
  transportData(await client.prd.confirm(), "confirm the transport requirements");

  const testBinding = (test: string, kind: "unit" | "module", subject: string, id: string, unit_targets: string[]): T.TestBinding => {
    const common = { test_chunk: test, kind, subjects: [subject], child_tests: [], unit_targets };
    const scenario_chunk = kind === "module" ? (historical ? originalTestTdd + ":TEST" : test) : null;
    if (historical) return { ...common, test_tdd_roots: [originalTestTdd], runs: [{ id, test_tdd_root: originalTestTdd, scenario_chunk }] };
    return { ...common, test_tdd_roots: [], runs: [{ id, scenario_chunk }] };
  };
  const moduleCoverage = (units: string[]) => testBinding(transportModuleTest, "module", transportResponsibility, "transport_module", units);
  const fsd = transportGraph();
  fsd.add.push({ src: transportPrd, dst: transportFsd, rel: "derives" });
  if (historical) fsd.add.push({ src: requirement, dst: transportResponsibility, rel: "derives" });
  else {
    fsd.artifacts.set.push({ owner_chunk: transportModuleTest, target_file: moduleTarget });
    fsd.tests.set.push(moduleCoverage([]));
  }
  await writeTransportDesign(client, "fsd", transportFsd, fsd, [
    { id: transportFsd, role: "root", body: "## 传输模块\n提供无外部接口的文件交付。" },
    { id: transportResponsibility, role: "responsibility", body: "## 字节载体\n保留实际 UTF-8 字节和单个换行。" },
    { id: transportModuleTest, role: "test", body: "## TEST 模块验收\n1. WHEN 独立运行模块测试 THEN 测试 SHALL 核对文件原字节。" },
  ], transportPrd);
  transportData(await client.fsd.confirm(), "confirm the transport module");

  if (historical) {
    const oldTests = transportGraph();
    oldTests.add.push({ src: transportModuleTest, dst: originalTestTdd, rel: "details" });
    oldTests.artifacts.set.push({ tdd_root: originalTestTdd, target_file: moduleTarget });
    oldTests.tests.set.push(testBinding(originalTestTdd + ":TEST", "unit", originalTestTdd, "transport_test_quality", []), moduleCoverage([]));
    await writeTransportDesign(client, "tdd", originalTestTdd, oldTests, [
      { id: originalTestTdd, role: "root", body: "## 原有测试 TDD\n以独立运行身份读取真实文件。" },
      { id: originalTestTdd + ":TEST", role: "test", body: "## TEST 原有测试质量\n1. WHEN 测试读取制品 THEN 测试 SHALL 比较完整字节。" },
    ], transportModuleTest);
  }

  const tdd = transportGraph();
  tdd.add.push({ src: transportResponsibility, dst: transportTdd, rel: "details" });
  if (historical) tdd.artifacts.set.push({ tdd_root: transportTdd, target_file: valueTarget });
  else tdd.artifacts.set.push({ owner_chunk: transportTdd, target_file: valueTarget }, { owner_chunk: transportUnitTest, target_file: unitTarget });
  tdd.tests.set.push(testBinding(transportUnitTest, "unit", transportTdd, "transport_unit", []), moduleCoverage([transportUnitTest]));
  await writeTransportDesign(client, "tdd", transportTdd, tdd, [
    { id: transportTdd, role: "root", body: "## 交付 Unicode 文本\n写入明确的 Unicode 内容和一个换行。" },
    { id: transportUnitTest, role: "test", body: "## TEST 文件单测\n1. WHEN 文件得到交付 THEN 测试 SHALL 验证完整 UTF-8 字节。" },
  ], transportResponsibility);
  if (historical) await writeTransportDesign(client, "tdd", originalTestTdd, transportGraph(), [], transportModuleTest);
  expect(transportData(await client.tdd.confirm(), "confirm " + graphSchema + " file design")).toMatchObject({ phase: "tdd-confirm" });
}

describe("module_api_transport_api_transport_tests", () => {
  it("keeps a real independent Node host responsive and clients bound to their captured cwd", async () => {
    const cwd = directory(), other = directory(), script = path.join(directory(), "host.mjs");
    fs.writeFileSync(script, `import {createCoreApi} from ${JSON.stringify(pathToFileURL(compiledEntry()).href)};import fs from 'node:fs';import path from 'node:path';
let ticks=0;const timer=setInterval(()=>ticks++,5);const events=[];const first=createCoreApi({onProgress:event=>{events.push(event);throw Error('display only');}}),second=createCoreApi();process.chdir(${JSON.stringify(other)});
let results;try{results=await Promise.all([first.project.init({name:'transport'}),second.project.init({name:'transport'})]);}finally{clearInterval(timer);}console.log(JSON.stringify({results,ticks,events,bound:fs.existsSync(path.join(${JSON.stringify(cwd)},'project-docs')),other:fs.readdirSync(${JSON.stringify(other)})}));`);
    const child = spawn(process.execPath, [script], { cwd, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = ""; child.stdout.setEncoding("utf8"); child.stderr.setEncoding("utf8");
    child.stdout.on("data", (text: string) => { stdout += text; }); child.stderr.on("data", (text: string) => { stderr += text; });
    // One observed init took 47.8s; both clients serialize real init writes.
    // Bound this module host independently without raising cheap unit budgets.
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, 180_000);
    let exit: number | null;
    try {
      exit = await new Promise<number | null>((resolve, reject) => {
        let failure: Error | undefined;
        const onError = (error: Error): void => { failure = error; };
        child.once("error", onError);
        // close follows spawn errors and waits for stdout/stderr to drain.
        child.once("close", (code) => {
          child.removeListener("error", onError);
          if (failure === undefined) resolve(code); else reject(failure);
        });
      });
    } finally { clearTimeout(timer); }
    expect(timedOut, stderr || stdout).toBe(false);
    expect(exit, stderr).toBe(0);
    const data: { results: T.ApiResult<T.InitResponse>[]; ticks: number; events: T.CoreProgressEvent[]; bound: boolean; other: string[] } = JSON.parse(stdout);
    expect(data.results).toHaveLength(2); expect(data.results.every((result) => result.ok === true)).toBe(true);
    expect(data.ticks).toBeGreaterThan(0); expect(data.bound).toBe(true); expect(data.other).toEqual([]);
    expect(data.events.length).toBeGreaterThan(0); expect(new Set(data.events.map((event) => event.operationId)).size).toBe(1);
  }, 210_000);

  it("round trips legacy TDD and direct TEST owners through one bound public client", async () => {
    const root = fs.realpathSync(directory()), home = fs.realpathSync(directory());
    const bundleRoot = path.join(home, "bundles");
    fs.mkdirSync(bundleRoot);
    const gitConfig = path.join(home, "gitconfig");
    fs.writeFileSync(gitConfig, "[user]\n\tname = Transport fixture\n\temail = transport@example.invalid\n[commit]\n\tgpgSign = false\n");
    const isolated: NodeJS.ProcessEnv = {
      HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, "xdg"), TMP: bundleRoot, TEMP: bundleRoot, TMPDIR: bundleRoot,
      GIT_CONFIG_GLOBAL: gitConfig, GIT_CONFIG_SYSTEM: gitConfig, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_COUNT: "0",
      GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "", SSH_ASKPASS: "",
    };
    const keys = new Set([...Object.keys(isolated), ...Object.keys(process.env).filter((key) => /^GIT_/i.test(key))]);
    const savedEnvironment = new Map([...keys].map((key) => [key, process.env[key]]));
    for (const key of keys) delete process.env[key];
    Object.assign(process.env, isolated);
    try {
      const { createCoreApi } = await import(pathToFileURL(compiledEntry()).href) as typeof T;
      process.chdir(root);
      let client: T.CoreApi;
      try { client = createCoreApi(); } finally { process.chdir(originalCwd); }
      transportData(await client.project.init({ name: "transport_fixture" }), "initialize the bound project");
      const baselineGraph = path.join(root, "project-docs", ".meta", "specgraph.yaml");
      const nativeGraph = fs.readFileSync(baselineGraph);
      const nativeSchema = '"schema":"ait-specgraph/2"';
      expect(JSON.parse(nativeGraph.toString("utf8"))).toEqual({
        schema: "ait-specgraph/2", nodes: [], edges: [], artifacts: [], testCoverage: [], interfaceExports: [], dependencyUses: [],
      });
      expect(nativeGraph.toString("utf8").split(nativeSchema)).toHaveLength(2);
      // Seed a historical empty graph, then perform both versions through the public lifecycle.
      const historicalGraph = Buffer.from(nativeGraph.toString("utf8").replace(nativeSchema, '"schema":"ait-specgraph/1"'));
      fs.writeFileSync(baselineGraph, historicalGraph);
      const historical = "v1.0";
      await confirmTransportDesign(client, historical, true);
      const ordinary = transportData(await client.delivery.prepare({ version: historical, tddRootId: transportTdd }), "deliver original TDD");
      expect(ordinary).toMatchObject({ version: historical, tdd_root: transportTdd, target_file: valueTarget,
        source_file: path.join(root, "project-docs", "versions", historical, transportSpecFile("tdd", transportTdd)), target_state: "absent" });
      for (const key of ["owner_chunk_id", "owner_file", "owner_kind"]) expect(ordinary).not.toHaveProperty(key);
      expect(ordinary.content).toContain("<!-- @id:" + transportTdd + " -->");
      expect(ordinary.generation_token).toEqual(expect.any(String));
      expect(ordinary.generation_token.length).toBeGreaterThan(0);
      const valuePath = path.join(root, valueTarget);
      fs.mkdirSync(path.dirname(valuePath), { recursive: true });
      fs.writeFileSync(valuePath, valueBytes);
      const originalReceipt = transportData(await client.generation.registerReceipt({ generationToken: ordinary.generation_token }), "round trip the original TDD token");
      expect(originalReceipt).toMatchObject({ version: historical, tdd_root: transportTdd, target_file: valueTarget,
        bundle_sha256: ordinary.sha256, artifact_sha256: createHash("sha256").update(valueBytes).digest("hex") });
      expect(originalReceipt).not.toHaveProperty("owner_chunk_id");
      expect(transportData(await client.version.revert({ version: historical, confirm: true }), "discard the historical fixture")).toMatchObject({
        version: historical, mode: "unmerged", reverted: true,
      });
      expect(fs.existsSync(valuePath)).toBe(false);
      expect(fs.readFileSync(baselineGraph)).toEqual(historicalGraph);
      // Restore the original empty project fixture before opening the native direct-TEST version.
      fs.writeFileSync(baselineGraph, nativeGraph);
      const current = "v1.1";
      await confirmTransportDesign(client, current, false);
      fs.mkdirSync(path.dirname(valuePath), { recursive: true });
      fs.writeFileSync(valuePath, valueBytes);
      const owners = [
        { id: transportModuleTest, file: transportSpecFile("fsd", transportFsd), kind: "fsd-test", target: moduleTarget, output: "file" },
        { id: transportUnitTest, file: transportSpecFile("tdd", transportTdd), kind: "tdd-test", target: unitTarget, output: "memory" },
      ] as const;
      const tokens = new Set<string>([ordinary.generation_token]);
      for (const owner of owners) {
        const delivered = transportData(await client.delivery.prepare({ version: current, ownerChunkId: owner.id, output: owner.output }), "deliver " + owner.id);
        const identity = { owner_chunk_id: owner.id, owner_file: owner.file, owner_kind: owner.kind, target_file: owner.target };
        expect(delivered).toMatchObject({ ...identity, version: current,
          source_file: path.join(root, "project-docs", "versions", current, owner.file) });
        expect(delivered).not.toHaveProperty("tdd_root");
        let content: Buffer;
        if ("bundle_path" in delivered) {
          const bundle = fs.realpathSync(delivered.bundle_path);
          expect(path.dirname(path.dirname(bundle))).toBe(bundleRoot);
          content = fs.readFileSync(bundle);
        } else {
          content = Buffer.from(delivered.content, "utf8");
        }
        expect(content.length).toBe(delivered.bytes);
        expect(createHash("sha256").update(content).digest("hex")).toBe(delivered.sha256);
        expect(content.toString("utf8")).toContain("<!-- @id:" + owner.id + " -->");
        const token: unknown = JSON.parse(JSON.stringify(delivered.generation_token));
        if (typeof token !== "string" || token.length === 0) throw new Error("Missing generation token for " + owner.id);
        expect(tokens.has(token)).toBe(false);
        tokens.add(token);
        const target = path.join(root, owner.target);
        expect(fs.existsSync(target)).toBe(false);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        const testSource = "require('node:assert/strict').equal(require('node:fs').readFileSync(require('node:path').join(__dirname, '../" + valueTarget + "'), 'utf8'), " + JSON.stringify(valueBytes) + ");\n";
        fs.writeFileSync(target, testSource);
        const receipt = transportData(await client.generation.registerReceipt({ generationToken: token }), "round trip " + owner.id + " token");
        expect(receipt).toMatchObject({ ...identity, version: current, bundle_sha256: delivered.sha256,
          artifact_sha256: createHash("sha256").update(testSource).digest("hex") });
        expect(receipt).not.toHaveProperty("tdd_root");
      }
      expect(tokens.size).toBe(3);
    } finally {
      for (const [key, value] of savedEnvironment) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  }, 350_000);
});
