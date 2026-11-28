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
import {
  evaluateWriteGuard,
  type GuardDecision,
} from "../src/orchestration/guard-decisions.js";

const PROTECTED_REASON = "该路径只许经 AIT 命令写入；请通过 AIT create/revert/merge 等正式流程修改。";
const ALLOW = Object.freeze<GuardDecision>({ decision: "allow", reason: null });
const BLOCK = Object.freeze<GuardDecision>({ decision: "block", reason: PROTECTED_REASON });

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

const moduleCases = Object.freeze([
  { name: "public write path", toolName: "write", input: Object.freeze({ path: "project-docs/docs/不存在.md" }), expected: BLOCK },
  { name: "public edit alias", toolName: "edit", input: Object.freeze({ file_path: "project-docs/.meta/状态.yaml" }), expected: BLOCK },
  { name: "public Unicode version target", toolName: "write", input: Object.freeze({ target_file: "project-docs/versions/v0.21/空 格 Ω.md" }), expected: BLOCK },
  { name: "public quoted shell redirect", toolName: "shell", input: Object.freeze({ cmd: "echo x > 'project-docs/docs/空 格.md'" }), expected: BLOCK },
  { name: "public dynamic shell target", toolName: "shell", input: Object.freeze({ command: "echo x > $ROOT/project-docs/docs/file.md" }), expected: ALLOW },
  { name: "public write outside the protected directory", toolName: "write", input: Object.freeze({ path: "project-docs/docs-copy/file.md" }), expected: ALLOW },
  { name: "public unknown shape", toolName: "write", input: Object.freeze({ destination: "project-docs/docs/file.md" }), expected: ALLOW },
] as const);

describe("quality_guard_tests", () => {
  it("uses explicit in-memory fixtures with stable aliases and no cleanup scope", () => {
    expect(new Set(moduleCases.map(({ name }) => name)).size).toBe(moduleCases.length);
    expect(new Set(moduleCases.map(({ expected }) => expected.decision))).toEqual(new Set(["allow", "block"]));
    expect(moduleCases.some(({ toolName, input }) => toolName === "write" && Object.hasOwn(input, "path"))).toBe(true);
    expect(moduleCases.some(({ toolName, input }) => toolName === "edit" && Object.hasOwn(input, "file_path"))).toBe(true);
    expect(moduleCases.some(({ toolName, input }) => toolName === "write" && Object.hasOwn(input, "target_file"))).toBe(true);
    expect(moduleCases.some(({ toolName, input }) => toolName === "shell" && Object.hasOwn(input, "command"))).toBe(true);
    expect(moduleCases.some(({ toolName, input }) => toolName === "shell" && Object.hasOwn(input, "cmd"))).toBe(true);
    expect(Object.isFrozen(moduleCases)).toBe(true);
    expect(moduleCases.every(({ input }) => Object.isFrozen(input))).toBe(true);
    expectNoEffects(process.cwd(), process.exitCode);
  });
});

describe("module_api_guard_guard_tests", () => {
  it.each(moduleCases)("$name matches the internal pure decision without effects", ({ toolName, input, expected }) => {
    const cwd = process.cwd();
    const exitCode = process.exitCode;
    const internal = evaluateWriteGuard({ projectRoot: cwd, cwd, toolName, input });
    const actual = createCoreApi().guard.evaluate({ toolName, input });
    expect(internal).toEqual(expected);
    expect(actual).toEqual({ ok: true, data: expected });
    expectNoEffects(cwd, exitCode);
  });
});
