import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const forbiddenEffects = vi.hoisted(() => ({
  fileWrites: [] as string[],
  processStarts: [] as string[],
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const deny = (name: string) => ((..._args: unknown[]) => {
    forbiddenEffects.fileWrites.push(name);
    throw new Error(`guard attempted forbidden filesystem effect: ${name}`);
  });
  const denyAsync = (name: string) => (async (..._args: unknown[]) => {
    forbiddenEffects.fileWrites.push(name);
    throw new Error(`guard attempted forbidden filesystem effect: ${name}`);
  });
  const overrides = {
    appendFileSync: deny("appendFileSync") as typeof actual.appendFileSync,
    copyFileSync: deny("copyFileSync") as typeof actual.copyFileSync,
    mkdirSync: deny("mkdirSync") as typeof actual.mkdirSync,
    mkdtempSync: deny("mkdtempSync") as typeof actual.mkdtempSync,
    renameSync: deny("renameSync") as typeof actual.renameSync,
    rmSync: deny("rmSync") as typeof actual.rmSync,
    unlinkSync: deny("unlinkSync") as typeof actual.unlinkSync,
    writeFileSync: deny("writeFileSync") as typeof actual.writeFileSync,
  };
  const promises = {
    ...actual.promises,
    appendFile: denyAsync("promises.appendFile") as typeof actual.promises.appendFile,
    copyFile: denyAsync("promises.copyFile") as typeof actual.promises.copyFile,
    mkdir: denyAsync("promises.mkdir") as typeof actual.promises.mkdir,
    mkdtemp: denyAsync("promises.mkdtemp") as typeof actual.promises.mkdtemp,
    rename: denyAsync("promises.rename") as typeof actual.promises.rename,
    rm: denyAsync("promises.rm") as typeof actual.promises.rm,
    unlink: denyAsync("promises.unlink") as typeof actual.promises.unlink,
    writeFile: denyAsync("promises.writeFile") as typeof actual.promises.writeFile,
  };
  return {
    ...actual,
    ...overrides,
    promises,
    default: { ...actual, ...overrides, promises },
  };
});

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const deny = (name: string) => ((..._args: unknown[]) => {
    forbiddenEffects.processStarts.push(name);
    throw new Error(`guard attempted forbidden process effect: ${name}`);
  });
  const overrides = {
    exec: deny("exec") as unknown as typeof actual.exec,
    execFile: deny("execFile") as unknown as typeof actual.execFile,
    execFileSync: deny("execFileSync") as typeof actual.execFileSync,
    execSync: deny("execSync") as typeof actual.execSync,
    fork: deny("fork") as typeof actual.fork,
    spawn: deny("spawn") as typeof actual.spawn,
    spawnSync: deny("spawnSync") as typeof actual.spawnSync,
  };
  return { ...actual, ...overrides, default: { ...actual, ...overrides } };
});

import { createCoreApi } from "../src/index.js";

const PROTECTED_REASON = "该路径只许经 AIT 命令写入；请通过 AIT create/revert/merge 等正式流程修改。";
const allow = { ok: true, data: { decision: "allow", reason: null } };
const block = { ok: true, data: { decision: "block", reason: PROTECTED_REASON } };

function expectNoEffects(cwd: string, exitCode: number | string | null | undefined): void {
  expect(forbiddenEffects.fileWrites).toEqual([]);
  expect(forbiddenEffects.processStarts).toEqual([]);
  expect(process.cwd()).toBe(cwd);
  expect(process.exitCode).toBe(exitCode);
}

beforeEach(() => {
  forbiddenEffects.fileWrites.length = 0;
  forbiddenEffects.processStarts.length = 0;
});

const boundProjectName = "guard-project";
const unmanagedWrite = Object.freeze({
  toolName: "write",
  input: Object.freeze({ path: "project-docs/docs-copy/file.md" }),
});
const protectedRedirect = Object.freeze({
  toolName: "shell",
  input: Object.freeze({ command: `echo x > '../${boundProjectName}/project-docs/docs/guard fixture.md'` }),
});

describe("quality_guard_tests", () => {
  it("uses frozen in-memory requests with own tool fields", () => {
    expect(Object.isFrozen(unmanagedWrite)).toBe(true);
    expect(Object.isFrozen(unmanagedWrite.input)).toBe(true);
    expect(Object.getOwnPropertyDescriptor(unmanagedWrite.input, "path")?.value).toEqual(expect.any(String));
    expect(Object.isFrozen(protectedRedirect)).toBe(true);
    expect(Object.isFrozen(protectedRedirect.input)).toBe(true);
    expect(Object.getOwnPropertyDescriptor(protectedRedirect.input, "command")?.value).toEqual(expect.any(String));
  });
});

describe("module_api_guard_guard_tests", () => {
  it("returns the allow envelope synchronously for an unmanaged write without effects", () => {
    const cwd = process.cwd();
    const exitCode = process.exitCode;
    expect(createCoreApi().guard.evaluate(unmanagedWrite)).toStrictEqual(allow);
    expectNoEffects(cwd, exitCode);
  });

  it("resolves a protected redirect against the cwd captured when the client was created", () => {
    const cwd = process.cwd();
    const exitCode = process.exitCode;
    const boundCwd = join(cwd, boundProjectName);
    const otherCwd = join(boundCwd, "subdirectory");
    const cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(boundCwd);
    try {
      const client = createCoreApi();
      cwdSpy.mockReturnValue(otherCwd);
      expect(client.guard.evaluate(protectedRedirect)).toStrictEqual(block);
      expect(createCoreApi().guard.evaluate(protectedRedirect)).toStrictEqual(allow);
    } finally {
      cwdSpy.mockRestore();
    }
    expectNoEffects(cwd, exitCode);
  });
});
