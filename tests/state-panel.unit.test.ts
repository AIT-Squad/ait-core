import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import * as OwnerState from "../src/state/state.js";
import * as CompatibilityState from "../src/cli/state.js";
import type { State as QueriedState } from "../src/orchestration/session-context.js";

const temporaryRoots = new Set<string>();
const retainedNativeState = new Set<string>();
let stateTestTimedOut = false;

// 只清理由本用例登记且仍位于系统临时目录下的真实根目录。
beforeEach(() => {
  if (stateTestTimedOut)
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

describe("unit_state_panel", () => {
  it("keeps compatibility exports identical and rejects invalid ordinary State input", () => {
    expect(CompatibilityState.renderState).toBe(OwnerState.renderState);
    expect(CompatibilityState.saveStateView).toBe(OwnerState.saveStateView);
    const state: QueriedState = {
      project: {
        cwd: path.resolve("state-panel-fixture"),
        ready: false,
        initialized: false,
        context: null,
        repositories: null,
        issues: [],
        projectModel: null,
        specificationState: "uninitialized",
      },
      version: null,
      layers: [],
      generation: null,
      acceptance: null,
    };
    expect(OwnerState.renderState({ state }))
      .toMatchObject({ ok: true, data: { format: "markdown", content: expect.any(String) } });

    const inputWithExtra = { state, extra: true };
    expect(OwnerState.renderState(inputWithExtra))
      .toMatchObject({ ok: false, code: "USAGE_ERROR" });

    expect(OwnerState.renderState({} as { state: QueriedState }))
      .toMatchObject({ ok: false, code: "USAGE_ERROR" });
    expect(OwnerState.renderState({ state: {} as QueriedState }))
      .toMatchObject({ ok: false, code: "USAGE_ERROR" });
  });

  it("imports the actual compatibility facade in a fresh Node host without project IO, subprocesses or state creation", { timeout: 30_000 }, () => {
    const temp = fs.realpathSync(os.tmpdir());
    const root = fs.mkdtempSync(path.join(temp, "ait-state-panel-")), home = fs.mkdtempSync(path.join(temp, "ait-state-panel-home-"));
    temporaryRoots.add(root); temporaryRoots.add(home);
    const before = snapshot(root), homeBefore = snapshot(home);
    let verified = false;
    try {
      const probe = spawnSync(process.execPath, ["--input-type=module", "--eval", `
        import assert from 'node:assert/strict';
        import fs from 'node:fs';
        import path from 'node:path';
        import cp from 'node:child_process';
        import { fileURLToPath } from 'node:url';
        import { syncBuiltinESMExports } from 'node:module';
        const [ownerUrl, panelUrl, project, home] = process.argv.slice(1), attempts = [];
        const check = (value, method) => {
          if (typeof value !== 'string' && !Buffer.isBuffer(value) && !(value instanceof URL)) return;
          const absolute = path.resolve(value instanceof URL ? fileURLToPath(value) : String(value));
          if ([project, home].some(root => { const relative = path.relative(root, absolute);
            return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep)); })) {
            attempts.push({ method, absolute }); throw new Error('Unexpected state import business IO: ' + method);
          }
        };
        for (const name of ['access', 'open', 'readFile', 'stat', 'lstat', 'readdir', 'realpath', 'mkdir', 'writeFile', 'unlink', 'rename', 'copyFile']) {
          for (const [object, key] of [[fs, name + 'Sync'], [fs.promises, name]]) {
            const original = object[key]; if (typeof original !== 'function') continue;
            object[key] = function (...args) { check(args[0], key);
              if (name === 'rename' || name === 'copyFile') check(args[1], key);
              return Reflect.apply(original, this, args); };
          }
        }
        let processes = 0;
        for (const name of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) {
          cp[name] = () => { processes++; throw new Error('Unexpected state import subprocess'); };
        }
        syncBuiltinESMExports();
        const owner = await import(ownerUrl), panel = await import(panelUrl);
        const exports = ['StateError', 'loadVersionState', 'renderMarkdown', 'renderState', 'saveState', 'saveStateView'].sort();
        assert.deepEqual(Object.keys(panel).sort(), exports);
        for (const key of exports) { assert.equal(typeof panel[key], 'function'); assert.equal(panel[key], owner[key]); }
        assert.deepEqual(attempts, []); assert.equal(processes, 0);
        process.stdout.write(JSON.stringify({ exports, businessIO: attempts.length, processes }));
      `, new URL("../dist/src/state/state.js", import.meta.url).href,
      new URL("../dist/src/cli/state.js", import.meta.url).href, root, home], {
        cwd: root, encoding: "utf8", windowsHide: true, timeout: 15_000, stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, "xdg") },
      });
      expect(probe.error).toBeUndefined(); expect(probe.status, probe.stderr).toBe(0); expect(probe.stderr).toBe("");
      expect(JSON.parse(probe.stdout)).toEqual({ exports: Object.keys(CompatibilityState).sort(), businessIO: 0, processes: 0 });
      expect(snapshot(root)).toEqual(before); expect(snapshot(home)).toEqual(homeBefore);
      verified = true;
    } finally {
      if (!verified) { retainedNativeState.add(root); retainedNativeState.add(home); }
    }
  });
});
