import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { fileURLToPath } from "node:url";
import * as OwnerState from "../src/state/state.js";
import { initializeProject } from "../src/init/init-manager.js";
import { queryProjectState } from "../src/orchestration/session-context.js";
import { openVersion } from "../src/versioning/version-manager.js";
import type * as Protocol from "../src/protocol/types.js";

const temporaryRoots = new Set<string>();
const retainedNativeState = new Set<string>();
let stateTestTimedOut = false;
let nativeStateInProgress = false;

// 只清理由本用例登记且仍位于系统临时目录下的真实根目录。
beforeEach(() => {
  if (stateTestTimedOut || nativeStateInProgress)
    throw new Error("Prior State test timed out; its original fixture and environment remain preserved");
});
afterEach((context) => {
  const result = context.task.result;
  const timedOut = result?.errors?.some((error) => /timed out|timeout of/i.test(error.message)) ?? false;
  if (result?.state === "fail" || timedOut) {
    if (timedOut) stateTestTimedOut = true;
    for (const owned of temporaryRoots) retainedNativeState.add(owned);
    console.error(JSON.stringify({ stateTest: context.task.name, timedOut,
      errors: result?.errors?.map((error) => error.message) ?? [], retainedStateFixtures: [...retainedNativeState] }));
  }
  if (stateTestTimedOut) return;
  const temp = fs.realpathSync(os.tmpdir());
  for (const owned of temporaryRoots) {
    if (retainedNativeState.has(owned)) continue;
    const resolved = fs.realpathSync(owned);
    if (resolved !== owned || path.dirname(resolved) !== temp || !path.basename(resolved).startsWith("ait-state-")) {
      throw new Error(`Refusing to remove an unowned temporary root: ${owned}`);
    }
    fs.rmSync(resolved, { recursive: true, force: true });
  }
  temporaryRoots.clear();
});

function snapshot(root: string): Map<string, Buffer | null> {
  const result = new Map<string, Buffer | null>();
  function visit(directory: string): void {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const absolute = path.join(directory, entry.name);
      const relative = path.relative(root, absolute).split(path.sep).join("/");
      if (entry.isDirectory()) {
        result.set(`${relative}/`, null);
        visit(absolute);
      } else {
        result.set(relative, fs.readFileSync(absolute));
      }
    }
  }
  visit(root);
  return result;
}

const NEW_VERSION = "v1.0";
const STATE_OUTPUT = "project-docs/versions/" + NEW_VERSION + "/state.md";

function stateData<T>(result: Protocol.Result<T>, label: string): T {
  if (!result.ok) throw new Error(label + ": " + result.code + ": " + result.error);
  return result.data;
}
async function readOnlyAsync<T>(root: string, operation: () => Promise<T>): Promise<T> {
  const before = snapshot(root);
  try { return await operation(); }
  finally { expect(snapshot(root)).toEqual(before); }
}

async function nativeStateFixture<T>(work: (input: { root: string; home: string; project: Protocol.ProjectContext }) => Promise<T>, active = true): Promise<T> {
  if (stateTestTimedOut || nativeStateInProgress)
    throw new Error("Prior State fixture is still active; its original environment cannot be replaced");
  const temp = fs.realpathSync(os.tmpdir());
  const root = fs.mkdtempSync(path.join(temp, "ait-state-new-")), home = fs.mkdtempSync(path.join(temp, "ait-state-home-"));
  temporaryRoots.add(root); temporaryRoots.add(home);
  const overrides: NodeJS.ProcessEnv = { HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, "xdg"),
    GIT_CONFIG_GLOBAL: path.join(home, "gitconfig"), GIT_CONFIG_SYSTEM: path.join(home, "gitconfig"), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_COUNT: "0",
    GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "", SSH_ASKPASS: "", GIT_AUTHOR_NAME: "state", GIT_AUTHOR_EMAIL: "state@example.invalid",
    GIT_COMMITTER_NAME: "state", GIT_COMMITTER_EMAIL: "state@example.invalid" };
  const cleared = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_COMMON_DIR", "GIT_CONFIG_PARAMETERS"];
  const previous = new Map([...Object.keys(overrides), ...cleared].map((key) => [key, process.env[key]]));
  const mutableOs = createRequire(import.meta.url)("node:os") as typeof os;
  const homeSpy = vi.spyOn(mutableOs, "homedir").mockReturnValue(home); syncBuiltinESMExports();
  Object.assign(process.env, overrides); for (const key of cleared) delete process.env[key];
  nativeStateInProgress = true;
  try {
    const initialized = stateData(await initializeProject({ cwd: root, name: "state_fixture", entrypoint: { nodePath: process.execPath,
      binPath: fileURLToPath(new URL("../dist/src/bin.js", import.meta.url)) } }), "actual native state initialization");
    if (active) stateData(await openVersion({ project: initialized.context, version: NEW_VERSION }), "actual state version");
    return await work({ root, home, project: initialized.context });
  } catch (error) { retainedNativeState.add(root); retainedNativeState.add(home); console.error(JSON.stringify({ retainedStateFixtures: [root, home] })); throw error; }
  finally {
    if (stateTestTimedOut) {
      retainedNativeState.add(root); retainedNativeState.add(home);
      console.error(JSON.stringify({ stateFixtureSettledAfterTimeout: true, root, home,
        retainedStateFixtures: [...retainedNativeState] }));
    } else {
      homeSpy.mockRestore(); syncBuiltinESMExports(); for (const [key, value] of previous) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
      nativeStateInProgress = false;
    }
  }
}

describe("unit_state_api", () => {
  it("renders the complete actual State deterministically without filesystem reads or shared containers", { timeout: 120_000 }, async () => {
    await nativeStateFixture(async ({ root, project }) => {
      const actual = stateData(await readOnlyAsync(root, () => queryProjectState({ project })), "actual State for pure renderer");
      expect(actual.version).toMatchObject({ version: NEW_VERSION, phase: "empty", chunkStates: [] });
      expect(actual.layers).toEqual([
        { layer: "prd", working: [], staged: [], committed: [] },
        { layer: "fsd", working: [], staged: [], committed: [] },
        { layer: "tdd", working: [], staged: [], committed: [] },
      ]);
      expect(actual.generation).not.toBeNull(); expect(actual.acceptance).not.toBeNull();
      const before = snapshot(root), mutableFs = createRequire(import.meta.url)("node:fs") as typeof fs;
      const descriptor = Object.getOwnPropertyDescriptor(mutableFs, "readFileSync")!;
      let fileReads = 0;
      Object.defineProperty(mutableFs, "readFileSync", { ...descriptor, value: () => {
        fileReads++; throw new Error("Pure renderer performed a file read");
      } });
      syncBuiltinESMExports();
      let rendered: Protocol.Result<OwnerState.Rendered>;
      try {
        rendered = OwnerState.renderState({ state: actual, format: "json" });
        expect(OwnerState.renderState({ state: actual, format: "json" })).toEqual(rendered);
        const markdown = stateData(OwnerState.renderState({ state: actual }), "pure actual markdown");
        expect(markdown.format).toBe("markdown");
        if (markdown.format !== "markdown") throw new Error("Missing Markdown content");
        expect(markdown.content).toContain("- Phase: `empty`");
        expect(markdown.content.match(/^\| (?:working|staged|committed) \| 0 \| - \|$/gm)).toHaveLength(9);
      } finally {
        Object.defineProperty(mutableFs, "readFileSync", descriptor); syncBuiltinESMExports();
      }
      expect(fileReads).toBe(0);
      const result = stateData(rendered!, "actual complete JSON rendering");
      if (result.format !== "json") throw new Error("Missing complete JSON State");
      expect(result.state).toEqual(actual);
      expect(result.state).not.toBe(actual);
      expect(result.state.layers).not.toBe(actual.layers);
      expect(result.state.version).not.toBe(actual.version);
      expect(result.state.generation).not.toBe(actual.generation);
      expect(result.state.acceptance).not.toBe(actual.acceptance);
      expect(snapshot(root)).toEqual(before);
    });
  });

  it("reports an uninitialized project without creating state or repairing sources", async () => {
    const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "ait-state-uninitialized-"));
    temporaryRoots.add(root);
    const project: Protocol.ProjectContext = {
      cwd: root, docsRoot: path.join(root, "project-docs", "docs"), metaRoot: path.join(root, "project-docs", ".meta"),
    };
    expect(await readOnlyAsync(root, () => queryProjectState({ project })))
      .toMatchObject({ ok: false, code: "SOURCE_INVALID" });
    expect(fs.readdirSync(root)).toEqual([]);
  });

  it("returns the real no-active State and refuses saving it without new output", { timeout: 120_000 }, async () => {
    await nativeStateFixture(async ({ root, home, project }) => {
      const actual = stateData(await readOnlyAsync(root, () => queryProjectState({ project })), "actual no-active State");
      expect(actual).toMatchObject({ version: null, layers: [], generation: null, acceptance: null });
      expect(OwnerState.renderState({ state: actual, format: "json" }))
        .toEqual({ ok: true, data: { format: "json", state: actual } });
      const before = snapshot(root), homeBefore = snapshot(home);
      expect(await OwnerState.saveStateView({ project, state: actual, output: STATE_OUTPUT }))
        .toMatchObject({ ok: false, code: "NO_ACTIVE_VERSION", details: { effect: "none" } });
      expect(snapshot(root)).toEqual(before); expect(snapshot(home)).toEqual(homeBefore);
    }, false);
  });

  it("rejects output outside the selected fixed state.md without changing source bytes", { timeout: 120_000 }, async () => {
    await nativeStateFixture(async ({ root, home, project }) => {
      const actual = stateData(await readOnlyAsync(root, () => queryProjectState({ project })), "actual source for output boundary");
      const before = snapshot(root), homeBefore = snapshot(home);
      for (const output of ["project-docs/docs/prd/owned.md", "project-docs/.meta/specgraph.yaml", "project-docs/versions/v9.0/state.md", "../escape.md"]) {
        expect(await OwnerState.saveStateView({ project, state: actual, output }))
          .toMatchObject({ ok: false, code: "INVALID_PATH", details: { effect: "none" } });
      }
      expect(snapshot(root)).toEqual(before); expect(snapshot(home)).toEqual(homeBefore);
    });
  });
});
