import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { fileURLToPath } from "node:url";
import * as OwnerState from "../src/state/state.js";
import { resolveProjectRoot } from "../src/foundation/root.js";
import { initializeProject } from "../src/init/init-manager.js";
import { bindSources } from "../src/evidence/registry.js";
import type { ArtifactReuseRecord, ArtifactReuseSource, GenerationEvidencePayload } from "../src/orchestration/generation-receipts.js";
import { queryProjectState, type State } from "../src/orchestration/session-context.js";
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

function expectGenerationHistoryPreserved(state: State, generation: NonNullable<State["generation"]>): void {
  const sourceVersion = "v0.9";
  const recordedAt = "2026-11-01T00:00:00.000Z";
  const sha256 = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
  const checkout = { commit: "a".repeat(40), blob: "b".repeat(40), executable: true };
  const moduleTest = {
    owner: "[FSD]-state_module:TEST", ownerFile: "fsd/[FSD]-state_module.md", target: "tests/state-module.acceptance.test.ts",
  };
  const tddRoot = "[TDD]-state_fixture";
  const tddFile = "tdd/[TDD]-state_fixture.md";
  const tddTest = { owner: tddRoot + ":TEST", ownerFile: tddFile, target: "tests/state-fixture.unit.test.ts" };
  const tddArtifact = { owner: tddRoot, ownerFile: tddFile, tdd: tddFile, target: "src/state-fixture.ts" };
  const legacy = { tdd: "tdd/[TDD]-state_legacy.md", target: "src/state-legacy.ts" };
  type Binding = Pick<ArtifactReuseSource, "owner" | "ownerFile" | "tdd" | "target">;
  function reuse(id: string, binding: Binding, sourceCheckout?: typeof checkout) {
    const designFingerprint = sha256("design " + binding.target);
    const artifactFingerprint = sha256("artifact " + binding.target);
    return {
      id, ...binding, version: NEW_VERSION, sourcePath: binding.target, baselineFingerprint: sha256("baseline"),
      originFingerprint: sha256("origin " + binding.target), beforeSha256: artifactFingerprint,
      artifactSha256: artifactFingerprint, designFingerprint, createdAt: recordedAt, active: true,
      source: { ...binding, version: sourceVersion, designFingerprint, artifactFingerprint,
        ...(sourceCheckout === undefined ? {} : { checkout: sourceCheckout }) },
    } satisfies ArtifactReuseRecord;
  }
  const moduleReuse = reuse("module-test", moduleTest, checkout);
  const reuses = [moduleReuse, reuse("tdd-root", tddArtifact), reuse("tdd-test", tddTest), reuse("legacy", legacy)];
  const reuseState = { ...state, generation: { ...generation, reuses } };
  const reused = stateData(OwnerState.renderState({ state: reuseState, format: "json" }), "State with reuse sources");
  if (reused.format !== "json") throw new Error("Missing reuse-source JSON");
  expect(reused.state.generation?.reuses).toStrictEqual(reuses);
  const markdown = stateData(OwnerState.renderState({ state: reuseState }), "State Markdown with generation files");
  if (markdown.format !== "markdown") throw new Error("Missing generation-file Markdown");
  for (const [role, owner, file, target] of [
    ["fsd-test", moduleTest.owner, moduleTest.ownerFile, moduleTest.target],
    ["tdd-root", tddArtifact.owner, tddArtifact.ownerFile, tddArtifact.target],
    ["tdd-test", tddTest.owner, tddTest.ownerFile, tddTest.target],
    ["legacy-tdd", "-", legacy.tdd, legacy.target],
  ]) {
    expect(markdown.content).toContain(`| ${role} | ${owner} | ${file} | ${target} | 复用 |`);
  }

  const manifest = stateData(bindSources({ policyVersion: "generation/1", sources: [{
    kind: "policy", id: "generation-policy", view: "current", projection: "record", version: null,
    state: "loaded", sha256: sha256("generation policy"),
  }] }), "manifest for historical generation records");
  function historicalRecord(id: string, value: GenerationEvidencePayload) {
    const payload = new TextEncoder().encode(JSON.stringify(value));
    return { id, kind: "generation" as const, schema: "generation/1", version: sourceVersion,
      recordedAt, payload, payloadHash: sha256(payload), manifest };
  }
  function retirement(binding: Binding, owner: string, specFile: string) {
    const target = binding.target;
    const beforeArtifactSha256 = sha256("removed " + target);
    const shared = { ...binding, version: { kind: "version" as const, id: sourceVersion },
      artifactAction: "delete" as const, beforeArtifactSha256, createdAt: recordedAt };
    const delivery = { ...shared, id: "delivery-" + owner, sourceRevision: sha256("source revision"),
      contextSha256: sha256("context"), beforeRestoreRef: "restore:" + target };
    const receipt = { ...shared, id: "receipt-" + owner, deliveryId: delivery.id, artifactState: "absent" as const };
    const artifacts = [{ path: target, sha256: beforeArtifactSha256 }];
    const deliveryRecord = historicalRecord(delivery.id, { protocol: "generation/1", type: "delivery", delivery,
      contextBytes: 7, tokenDigest: sha256("token"), restoreSha256: beforeArtifactSha256,
      expected: { artifacts, fingerprint: sha256(JSON.stringify({ artifacts })) } });
    const receiptRecord = historicalRecord(receipt.id, { protocol: "generation/1", type: "receipt", receipt, changedFiles: [target] });
    return { sliceId: "retiring-" + owner, owner, tdd: specFile, target, sourceVersion,
      delivery: { ...delivery, active: true }, receipt: { ...receipt, active: true }, deliveryRecord, receiptRecord };
  }
  const directRetirement = retirement(tddTest, tddTest.owner, tddFile);
  const legacyRetirement = retirement(legacy, "[TDD]-state_legacy", legacy.tdd);
  const inheritedRetirements = [directRetirement, legacyRetirement];
  const retiredState = { ...state, generation: { ...generation, inheritedRetirements } };
  const rendered = stateData(OwnerState.renderState({ state: retiredState, format: "json" }), "State with inherited retirements");
  if (rendered.format !== "json") throw new Error("Missing inherited-retirement JSON");
  const preserved = rendered.state.generation?.inheritedRetirements;
  expect(preserved).toStrictEqual(inheritedRetirements);
  for (const record of ["deliveryRecord", "receiptRecord"] as const) {
    expect(preserved?.[0]?.[record].payload).not.toBe(directRetirement[record].payload);
  }

  for (const source of [
    { ...moduleReuse.source, owner: tddTest.owner },
    { ...moduleReuse.source, checkout: { ...checkout, executable: "true" } },
    { ...moduleReuse.source, checkout: { ...checkout, unexpected: true } },
  ]) {
    const invalid = { ...state, generation: { ...generation, reuses: [{ ...moduleReuse, source }] } };
    expect(OwnerState.renderState({ state: invalid as unknown as State, format: "json" }))
      .toMatchObject({ ok: false, code: "USAGE_ERROR", details: { effect: "none" } });
  }
  for (const entry of [
    { ...directRetirement, owner: moduleTest.owner },
    { ...legacyRetirement, receiptRecord: { ...legacyRetirement.receiptRecord, id: legacyRetirement.delivery.id } },
    { ...legacyRetirement, deliveryRecord: { ...legacyRetirement.deliveryRecord, payload: new Uint8Array([1, 2, 3]) } },
  ]) {
    expect(OwnerState.renderState({ state: { ...state, generation: { ...generation, inheritedRetirements: [entry] } }, format: "json" }))
      .toMatchObject({ ok: false, code: "USAGE_ERROR", details: { effect: "none" } });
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
      if (actual.generation === null) throw new Error("Missing generation records for the new version");
      expectGenerationHistoryPreserved(actual, actual.generation);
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

  it("saves the legacy state for a valid version and rejects invalid version identities without writes", { timeout: 120_000 }, async () => {
    await nativeStateFixture(async ({ root, home }) => {
      const legacyRoot = resolveProjectRoot(root);
      const before = snapshot(root), homeBefore = snapshot(home);
      const panel = OwnerState.loadVersionState(legacyRoot, NEW_VERSION);
      expect(panel.version).toBe(NEW_VERSION);
      expect(snapshot(root)).toEqual(before);

      const target = path.join(root, STATE_OUTPUT);
      const expected = new Map(before);
      expected.set("project-docs/versions/", null);
      expected.set(`project-docs/versions/${NEW_VERSION}/`, null);
      expected.set(STATE_OUTPUT, Buffer.from(OwnerState.renderMarkdown(panel), "utf8"));
      expect(OwnerState.saveState(legacyRoot, NEW_VERSION)).toBe(target);
      expect(snapshot(root)).toEqual(expected);

      fs.unlinkSync(target);
      expect(OwnerState.saveState(legacyRoot, undefined, panel)).toBe(target);
      expect(snapshot(root)).toEqual(expected);

      fs.writeFileSync(target, "# Previous state output\n");
      const beforeRejection = snapshot(root);
      for (const invalidVersion of [`${NEW_VERSION}/nested`, `${NEW_VERSION}/../${NEW_VERSION}`, `${NEW_VERSION}.1`, "baseline"]) {
        expect(() => OwnerState.saveState(legacyRoot, invalidVersion)).toThrow(TypeError);
        expect(snapshot(root)).toEqual(beforeRejection);
        expect(() => OwnerState.saveState(legacyRoot, undefined, { ...panel, version: invalidVersion })).toThrow(TypeError);
        expect(snapshot(root)).toEqual(beforeRejection);
      }
      expect(() => OwnerState.saveState(legacyRoot, "v9.0", panel)).toThrow(TypeError);
      expect(snapshot(root)).toEqual(beforeRejection);
      expect(snapshot(home)).toEqual(homeBefore);
    });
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
