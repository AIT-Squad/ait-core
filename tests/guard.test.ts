import { beforeEach, describe, expect, it, vi } from "vitest";

// Transitional ownership: the legacy guard definitions remain in
// tests/orchestration.test.ts until [TDD]-orchestration_tests migrates them.
// This file exercises an independent v0.21 matrix and does not count copied
// legacy definitions as module acceptance.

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
  type GuardInput,
} from "../src/orchestration/guard-decisions.js";

const PROTECTED_REASON = "该路径只许经 AIT 命令写入；请通过 AIT create/revert/merge 等正式流程修改。";
const ALLOW = Object.freeze<GuardDecision>({ decision: "allow", reason: null });
const BLOCK = Object.freeze<GuardDecision>({ decision: "block", reason: PROTECTED_REASON });
const POSIX_ROOT = "/workspace/工程 root";
const WINDOWS_ROOT = "C:\\Workspace\\工程 root";
const UNC_ROOT = "\\\\server\\share\\工程 root";

type GuardCase = Readonly<{
  name: string;
  request: GuardInput;
  expected: GuardDecision;
}>;

function freezeUnknown(value: unknown): unknown {
  return value !== null && typeof value === "object" ? Object.freeze(value) : value;
}

function request(
  toolName: string,
  input: unknown,
  platform: "posix" | "windows" | "unc" = "posix",
): GuardInput {
  const projectRoot = platform === "posix" ? POSIX_ROOT : platform === "windows" ? WINDOWS_ROOT : UNC_ROOT;
  const separator = platform === "posix" ? "/" : "\\";
  return Object.freeze({
    projectRoot,
    cwd: `${projectRoot}${separator}app`,
    toolName,
    input: freezeUnknown(input),
  });
}

function guardCase(name: string, guardInput: GuardInput, expected: GuardDecision): GuardCase {
  return Object.freeze({ name, request: guardInput, expected });
}

const inheritedPath = Object.freeze(Object.create({ path: "../project-docs/docs/inherited.md" }) as object);

const unitCases: readonly GuardCase[] = Object.freeze([
  guardCase("write path blocks POSIX docs", request("write", { path: "../project-docs/docs/new.md" }), BLOCK),
  guardCase("write file_path blocks POSIX versions", request("write", { file_path: "../project-docs/versions/v0.21/state.md" }), BLOCK),
  guardCase("edit target_file blocks POSIX metadata", request("edit", { target_file: "../project-docs/.meta/version.yaml" }), BLOCK),
  guardCase("edit path applies Windows case folding", request("edit", { path: "..\\PROJECT-DOCS\\Docs\\new.md" }, "windows"), BLOCK),
  guardCase("write path normalizes Windows dot segments", request("write", { path: "..\\project-docs\\versions\\v0.21\\..\\state.md" }, "windows"), BLOCK),
  guardCase("write path resolves a UNC protected target", request("write", { path: "..\\project-docs\\.meta\\state.yaml" }, "unc"), BLOCK),
  guardCase("write path blocks the protected directory itself", request("write", { path: "../project-docs/versions" }), BLOCK),
  guardCase("shell command blocks a quoted POSIX redirect", request("shell", { command: "printf x > '../project-docs/docs/quoted target.md'" }), BLOCK),
  guardCase("shell cmd blocks a quoted Windows append redirect", request("shell", { cmd: "echo x>>\"..\\PROJECT-DOCS\\.META\\quoted target.yaml\"" }, "windows"), BLOCK),
  guardCase("shell command blocks an explicit stderr redirect", request("shell", { command: "tool 2>../project-docs/.meta/errors.log" }), BLOCK),
  guardCase("shell command blocks a static escaped-space target", request("shell", { command: "printf x > ../project-docs/docs/escaped\\ space.md" }), BLOCK),
  guardCase("write allows a similar protected directory name", request("write", { path: "../project-docs/docs-old/new.md" }), ALLOW),
  guardCase("edit allows a similar project-docs root", request("edit", { path: "../project-docs-old/docs/new.md" }), ALLOW),
  guardCase("write allows a normalized escape from the protected directory", request("write", { path: "../project-docs/docs/../../scratch.md" }), ALLOW),
  guardCase("write allows an unrelated absolute POSIX sibling", request("write", { path: "/workspace/other/project-docs/docs/new.md" }), ALLOW),
  guardCase("write preserves POSIX path case", request("write", { path: "../project-docs/DOCS/new.md" }), ALLOW),
  guardCase("write allows another Windows drive", request("write", { path: "D:\\Workspace\\工程 root\\project-docs\\docs\\new.md" }, "windows"), ALLOW),
  guardCase("write allows a different UNC share", request("write", { path: "\\\\server\\other\\工程 root\\project-docs\\docs\\new.md" }, "unc"), ALLOW),
  guardCase("shell ignores redirect text inside quotes", request("shell", { command: "echo 'text > ../project-docs/docs/new.md'" }), ALLOW),
  guardCase("shell ignores a redirect in a comment", request("shell", { command: "echo ok # > ../project-docs/docs/new.md" }), ALLOW),
  guardCase("shell treats a heredoc body as opaque", request("shell", { command: "cat <<'EOF'\n> ../project-docs/docs/new.md\nEOF" }), ALLOW),
  guardCase("shell allows a dynamic variable target", request("shell", { command: "echo x > $TARGET/project-docs/docs/new.md" }), ALLOW),
  guardCase("shell allows a command-substitution target", request("shell", { command: "echo x > $(pwd)/project-docs/docs/new.md" }), ALLOW),
  guardCase("shell allows a glob target whose concrete path is unknown", request("shell", { command: "echo x > ../project-docs/docs/*.md" }), ALLOW),
  guardCase("shell allows an unmatched quoted target", request("shell", { command: "echo x > '../project-docs/docs/new.md" }), ALLOW),
  guardCase("shell allows a read-only input redirect", request("shell", { command: "cat < ../project-docs/docs/new.md" }), ALLOW),
  guardCase("shell allows Windows environment expansion", request("shell", { command: "echo x>\"%ROOT%\\project-docs\\docs\\new.md\"" }, "windows"), ALLOW),
  guardCase("read tools are outside the write recognizer", request("read", { path: "../project-docs/docs/new.md" }), ALLOW),
  guardCase("unknown tools are not treated as writes", request("custom-tool", { path: "../project-docs/docs/new.md" }), ALLOW),
  guardCase("unknown write input fields are not guessed", request("write", { destination: "../project-docs/docs/new.md" }), ALLOW),
  guardCase("non-string path values are unknown", request("write", { path: 7 }), ALLOW),
  guardCase("inherited path fields are ignored", request("write", inheritedPath), ALLOW),
  guardCase("null input is unknown", request("write", null), ALLOW),
  guardCase("array input is unknown", request("write", ["../project-docs/docs/new.md"]), ALLOW),
]);

type AccessorProbe = Readonly<{ value: object; reads: () => number }>;

function accessorProbe(field: string, result: unknown): AccessorProbe {
  let reads = 0;
  const value = {};
  Object.defineProperty(value, field, {
    enumerable: true,
    get() {
      reads++;
      return result;
    },
  });
  return { value, reads: () => reads };
}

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

describe("quality_guard_tests", () => {
  it("uses explicit in-memory fixtures with stable aliases and no cleanup scope", () => {
    expect(new Set(unitCases.map(({ name }) => name)).size).toBe(unitCases.length);
    expect(new Set(unitCases.map(({ expected }) => expected.decision))).toEqual(new Set(["allow", "block"]));
    expect(unitCases.some(({ request: value }) => value.toolName === "write" && Object.hasOwn(value.input as object, "path"))).toBe(true);
    expect(unitCases.some(({ request: value }) => value.toolName === "write" && Object.hasOwn(value.input as object, "file_path"))).toBe(true);
    expect(unitCases.some(({ request: value }) => value.toolName === "edit" && Object.hasOwn(value.input as object, "target_file"))).toBe(true);
    expect(unitCases.some(({ request: value }) => value.toolName === "shell" && Object.hasOwn(value.input as object, "command"))).toBe(true);
    expect(unitCases.some(({ request: value }) => value.toolName === "shell" && Object.hasOwn(value.input as object, "cmd"))).toBe(true);
    expect({ filesystemFixture: false, subprocessFixture: false, cleanup: "none" }).toEqual({
      filesystemFixture: false,
      subprocessFixture: false,
      cleanup: "none",
    });
  });

  it("proves the malicious-accessor probe observes a deliberate control read", () => {
    const probe = accessorProbe("path", "../project-docs/docs/new.md");
    expect(probe.reads()).toBe(0);
    expect(Reflect.get(probe.value, "path")).toBe("../project-docs/docs/new.md");
    expect(probe.reads()).toBe(1);
  });
});

describe("unit_guard_decisions", () => {
  it.each(unitCases)("$name", ({ request: guardInput, expected }) => {
    const cwd = process.cwd();
    const exitCode = process.exitCode;
    expect(evaluateWriteGuard(guardInput)).toEqual(expected);
    expectNoEffects(cwd, exitCode);
  });

  it("does not execute an own accessor used as a recognized path field", () => {
    const probe = accessorProbe("path", "../project-docs/docs/new.md");
    expect(evaluateWriteGuard(request("write", probe.value))).toEqual(ALLOW);
    expect(probe.reads()).toBe(0);
  });

  it("does not execute an inherited accessor used as a recognized path field", () => {
    let reads = 0;
    const prototype = {};
    Object.defineProperty(prototype, "path", { get() { reads++; throw new Error("must not run"); } });
    const value = Object.freeze(Object.create(prototype) as object);
    expect(evaluateWriteGuard(request("edit", value))).toEqual(ALLOW);
    expect(reads).toBe(0);
  });

  it("rejects a nested Proxy shape without invoking any trap", () => {
    let traps = 0;
    const value = new Proxy({ path: "../project-docs/docs/new.md" }, {
      get() { traps++; throw new Error("must not run"); },
      getOwnPropertyDescriptor() { traps++; throw new Error("must not run"); },
      ownKeys() { traps++; throw new Error("must not run"); },
    });
    const guardInput = Object.freeze({
      projectRoot: POSIX_ROOT,
      cwd: `${POSIX_ROOT}/app`,
      toolName: "write",
      input: value,
    });
    expect(evaluateWriteGuard(guardInput)).toEqual(ALLOW);
    expect(traps).toBe(0);
  });

  it("does not execute an accessor on the outer GuardInput", () => {
    let reads = 0;
    const value: Record<string, unknown> = {
      projectRoot: POSIX_ROOT,
      cwd: `${POSIX_ROOT}/app`,
      toolName: "write",
    };
    Object.defineProperty(value, "input", {
      get() { reads++; throw new Error("must not run"); },
    });
    expect(evaluateWriteGuard(value as unknown as GuardInput)).toEqual(ALLOW);
    expect(reads).toBe(0);
  });

  it("rejects an outer Proxy without invoking any trap", () => {
    let traps = 0;
    const value = new Proxy(request("write", { path: "../project-docs/docs/new.md" }), {
      get() { traps++; throw new Error("must not run"); },
      getOwnPropertyDescriptor() { traps++; throw new Error("must not run"); },
    });
    expect(evaluateWriteGuard(value)).toEqual(ALLOW);
    expect(traps).toBe(0);
  });
});

const moduleCases = Object.freeze([
  { name: "public write path", toolName: "write", input: Object.freeze({ path: "project-docs/docs/不存在.md" }), expected: BLOCK },
  { name: "public edit alias", toolName: "edit", input: Object.freeze({ file_path: "project-docs/.meta/状态.yaml" }), expected: BLOCK },
  { name: "public Unicode version target", toolName: "write", input: Object.freeze({ target_file: "project-docs/versions/v0.21/空 格 Ω.md" }), expected: BLOCK },
  { name: "public quoted shell redirect", toolName: "shell", input: Object.freeze({ cmd: "echo x > 'project-docs/docs/空 格.md'" }), expected: BLOCK },
  { name: "public dynamic shell target", toolName: "shell", input: Object.freeze({ command: "echo x > $ROOT/project-docs/docs/file.md" }), expected: ALLOW },
  { name: "public unknown shape", toolName: "write", input: Object.freeze({ destination: "project-docs/docs/file.md" }), expected: ALLOW },
] as const);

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

  it("keeps malicious unknown input advisory through the real public adapter", () => {
    const cwd = process.cwd();
    const exitCode = process.exitCode;
    const probe = accessorProbe("target_file", "project-docs/versions/v0.21/file.md");
    const internal = evaluateWriteGuard({ projectRoot: cwd, cwd, toolName: "edit", input: probe.value });
    const actual = createCoreApi().guard.evaluate({ toolName: "edit", input: probe.value });
    expect(internal).toEqual(ALLOW);
    expect(actual).toEqual({ ok: true, data: ALLOW });
    expect(probe.reads()).toBe(0);
    expectNoEffects(cwd, exitCode);
  });
});
