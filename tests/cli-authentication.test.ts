/** [TDD]-cli_authentication_tests — isolated terminal credential prompting. */
import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";

vi.mock("@inquirer/prompts", () => ({
  confirm: vi.fn(),
  input: vi.fn(),
  password: vi.fn(),
}));

import { confirm, input, password } from "@inquirer/prompts";
import { requestGitCredential } from "../src/cli/authentication.js";
import { executeGit } from "../src/git/runner.js";
import type { GitCredentialRequest } from "../src/git/types.js";

const confirmMock = confirm as unknown as ReturnType<typeof vi.fn>;
const inputMock = input as unknown as ReturnType<typeof vi.fn>;
const passwordMock = password as unknown as ReturnType<typeof vi.fn>;

const stdinTtyDescriptor = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
const stderrTtyDescriptor = Object.getOwnPropertyDescriptor(process.stderr, "isTTY");
let stdoutWrite: MockInstance;

function setTty(stdin: boolean, stderr: boolean): void {
  Object.defineProperty(process.stdin, "isTTY", { configurable: true, value: stdin });
  Object.defineProperty(process.stderr, "isTTY", { configurable: true, value: stderr });
}

function restoreDescriptor(
  stream: object,
  descriptor: PropertyDescriptor | undefined,
): void {
  if (descriptor === undefined) {
    Reflect.deleteProperty(stream, "isTTY");
  } else {
    Object.defineProperty(stream, "isTTY", descriptor);
  }
}

function credentialRequest(overrides: Partial<GitCredentialRequest> = {}): GitCredentialRequest {
  return {
    url: "https://git.example.test/team/repository.git",
    operation: "read",
    reason: "missing",
    attempt: 1,
    canStore: false,
    ...overrides,
  };
}

function cancellation(name: "AbortPromptError" | "CancelPromptError" | "ExitPromptError"): Error {
  return Object.assign(new Error("cancelled"), { name });
}

beforeEach(() => {
  vi.clearAllMocks();
  setTty(true, true);
  stdoutWrite = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
});

afterEach(() => {
  expect(stdoutWrite).not.toHaveBeenCalled();
  stdoutWrite.mockRestore();
  restoreDescriptor(process.stdin, stdinTtyDescriptor);
  restoreDescriptor(process.stderr, stderrTtyDescriptor);
});

describe("unit_cli_authentication", () => {
  it("asks for informed plaintext-store consent before username and hidden password", async () => {
    const order: string[] = [];
    confirmMock.mockImplementation(async () => {
      order.push("confirm");
      return true;
    });
    inputMock.mockImplementation(async () => {
      order.push("username");
      return "selected-user";
    });
    passwordMock.mockImplementation(async () => {
      order.push("password");
      return "selected-secret";
    });

    await expect(requestGitCredential(credentialRequest({ username: "suggested-user" })))
      .resolves.toEqual({
        username: "selected-user",
        password: "selected-secret",
        storage: "store",
      });

    expect(order).toEqual(["confirm", "username", "password"]);
    const [confirmConfig, confirmContext] = confirmMock.mock.calls[0]!;
    expect(confirmConfig.default).toBe(false);
    expect(confirmConfig.message).toContain("https://git.example.test/team/repository.git");
    expect(confirmConfig.message).toMatch(/unencrypted/i);
    expect(confirmConfig.message).toContain("~/.git-credentials");
    expect(confirmConfig.message).toMatch(/XDG/i);
    expect(confirmConfig.message).toMatch(/only this repository/i);
    expect(confirmConfig.message).toMatch(/user Git config/i);
    expect(confirmContext).toEqual({ input: process.stdin, output: process.stderr });

    const [usernameConfig, usernameContext] = inputMock.mock.calls[0]!;
    expect(usernameConfig).toMatchObject({
      message: "Git username:",
      default: "suggested-user",
      prefill: "editable",
    });
    expect(usernameContext).toEqual({ input: process.stdin, output: process.stderr });

    const [passwordConfig, passwordContext] = passwordMock.mock.calls[0]!;
    expect(passwordConfig).toMatchObject({ message: "Git password or token:", mask: true });
    expect(passwordContext).toEqual({ input: process.stdin, output: process.stderr });
  });

  it("returns null after declining storage without requesting secrets", async () => {
    confirmMock.mockResolvedValue(false);

    await expect(requestGitCredential(credentialRequest())).resolves.toBeNull();

    expect(confirmMock).toHaveBeenCalledOnce();
    expect(inputMock).not.toHaveBeenCalled();
    expect(passwordMock).not.toHaveBeenCalled();
  });

  it.each([
    ["confirm", "AbortPromptError", 0, 0],
    ["username", "CancelPromptError", 1, 0],
    ["password", "ExitPromptError", 1, 1],
  ] as const)("treats cancellation at %s as a null response", async (
    stage,
    errorName,
    expectedInputCalls,
    expectedPasswordCalls,
  ) => {
    confirmMock.mockResolvedValue(true);
    inputMock.mockResolvedValue("selected-user");
    passwordMock.mockResolvedValue("selected-secret");
    const error = cancellation(errorName);
    if (stage === "confirm") confirmMock.mockRejectedValue(error);
    if (stage === "username") inputMock.mockRejectedValue(error);
    if (stage === "password") passwordMock.mockRejectedValue(error);

    await expect(requestGitCredential(credentialRequest())).resolves.toBeNull();

    expect(inputMock).toHaveBeenCalledTimes(expectedInputCalls);
    expect(passwordMock).toHaveBeenCalledTimes(expectedPasswordCalls);
  });

  it("skips storage consent when a helper exists and preserves the old response shape", async () => {
    const order: string[] = [];
    inputMock.mockImplementation(async () => {
      order.push("username");
      return "existing-user";
    });
    passwordMock.mockImplementation(async () => {
      order.push("password");
      return "existing-secret";
    });

    await expect(requestGitCredential(credentialRequest({ canStore: true }))).resolves.toEqual({
      username: "existing-user",
      password: "existing-secret",
    });

    expect(confirmMock).not.toHaveBeenCalled();
    expect(order).toEqual(["username", "password"]);
  });

  it.each([
    [false, true],
    [true, false],
  ])("rejects without loading prompts when stdin TTY=%s and stderr TTY=%s", async (
    stdinTty,
    stderrTty,
  ) => {
    setTty(stdinTty, stderrTty);

    await expect(requestGitCredential(credentialRequest())).rejects.toMatchObject({
      code: "GIT_AUTH_REQUIRED",
      message: "Git authentication requires an interactive terminal",
    });

    expect(confirmMock).not.toHaveBeenCalled();
    expect(inputMock).not.toHaveBeenCalled();
    expect(passwordMock).not.toHaveBeenCalled();
  });

  it("provides validators that reject blank and injected credential fields", async () => {
    confirmMock.mockResolvedValue(true);
    inputMock.mockResolvedValue("valid-user");
    passwordMock.mockResolvedValue("valid-secret");

    await requestGitCredential(credentialRequest());

    const usernameValidate = inputMock.mock.calls[0]![0].validate!;
    const passwordValidate = passwordMock.mock.calls[0]![0].validate!;
    expect(await usernameValidate("valid-user")).toBe(true);
    expect(await usernameValidate("   ")).toMatch(/blank/i);
    expect(await usernameValidate("bad\nuser")).toMatch(/line breaks|NUL/i);
    expect(await usernameValidate("bad\0user")).toMatch(/line breaks|NUL/i);
    expect(await passwordValidate("valid-secret")).toBe(true);
    expect(await passwordValidate("")).toMatch(/blank/i);
    expect(await passwordValidate("bad\rsecret")).toMatch(/line breaks|NUL/i);
  });

  it("rethrows failures that are not prompt cancellation", async () => {
    const failure = new Error("prompt renderer failed");
    confirmMock.mockRejectedValue(failure);

    await expect(requestGitCredential(credentialRequest())).rejects.toBe(failure);
    expect(inputMock).not.toHaveBeenCalled();
    expect(passwordMock).not.toHaveBeenCalled();
  });
});

describe("quality_cli_authentication_tests", () => {
  it("observes default refusal and proves that the prompt fixture does not request or print secrets", async () => {
    confirmMock.mockResolvedValue(false);
    const result = await requestGitCredential(credentialRequest({ canStore: false }));
    expect(result).toBeNull();
    expect(confirmMock).toHaveBeenCalledOnce();
    expect(confirmMock.mock.calls[0]![0]).toMatchObject({ default: false });
    expect(inputMock).not.toHaveBeenCalled();
    expect(passwordMock).not.toHaveBeenCalled();
    expect(stdoutWrite).not.toHaveBeenCalled();
    expect(Object.getOwnPropertyDescriptor(process.stdin, "isTTY")?.configurable).toBe(true);
    expect(Object.getOwnPropertyDescriptor(process.stderr, "isTTY")?.configurable).toBe(true);
  });
});

const MODULE_TEMP_PREFIX = "ait-cli-auth-module-";
const MODULE_REMOTE = "https://cli-auth.example.invalid/team/repository.git";
const MODULE_USERNAME = "cli-auth-fixture-user";
const MODULE_SECRET = "cli-auth-fixture-password-do-not-use";
const MODULE_REPLACEMENT = "cli-auth-fixture-replacement-do-not-use";

interface CredentialModuleFixture {
  root: string;
  repository: string;
  config: string;
  store: string;
  childLog: string;
}

interface CredentialChildObservation {
  mode: string;
  terminalPrompt: string | null;
  askpass: string | null;
  sshAskpass: string | null;
  interactive: string;
  stdinTty: boolean;
}

function moduleGit(
  fixture: CredentialModuleFixture,
  args: string[],
  input?: string,
) {
  return spawnSync("git", args, {
    cwd: fixture.repository,
    env: { ...process.env },
    encoding: "utf8",
    input,
    stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    windowsHide: true,
    timeout: 5_000,
  });
}

function moduleGitOutput(
  fixture: CredentialModuleFixture,
  args: string[],
  input?: string,
): string {
  const result = moduleGit(fixture, args, input);
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  return result.stdout;
}

async function withCredentialModuleFixture(
  work: (fixture: CredentialModuleFixture) => Promise<void>,
): Promise<void> {
  const temporaryParent = realpathSync(tmpdir());
  const root = realpathSync(mkdtempSync(join(temporaryParent, MODULE_TEMP_PREFIX)));
  const allocatedName = relative(temporaryParent, root);
  const ownsRoot = (): boolean => (
    allocatedName.length > 0 &&
    !allocatedName.startsWith("..") &&
    !isAbsolute(allocatedName) &&
    !allocatedName.includes(sep) &&
    basename(root).startsWith(MODULE_TEMP_PREFIX) &&
    resolve(temporaryParent, allocatedName) === root &&
    !lstatSync(root).isSymbolicLink() &&
    realpathSync(root) === root
  );
  const environmentKeys = new Set([
    ...Object.keys(process.env).filter((key) => /^GIT_/iu.test(key)),
    "HOME", "USERPROFILE", "XDG_CONFIG_HOME", "GIT_CONFIG_GLOBAL",
    "GIT_CONFIG_SYSTEM", "GIT_CONFIG_NOSYSTEM", "GIT_ALLOW_PROTOCOL",
    "GIT_TERMINAL_PROMPT", "GIT_ASKPASS", "SSH_ASKPASS",
  ]);
  const previousEnvironment = new Map(
    [...environmentKeys].map((key) => [key, process.env[key]]),
  );
  const fixture: CredentialModuleFixture = {
    root,
    repository: join(root, "repository"),
    config: join(root, "gitconfig"),
    store: join(root, ".git-credentials"),
    childLog: join(root, "child-observations.jsonl"),
  };

  try {
    if (!ownsRoot()) throw new Error("Credential fixture is outside its allocated temporary directory");
    mkdirSync(fixture.repository);
    mkdirSync(join(root, "xdg"));
    writeFileSync(fixture.config, "", "utf8");
    const systemConfig = join(root, "system.gitconfig");
    writeFileSync(systemConfig, "", "utf8");
    for (const key of environmentKeys) delete process.env[key];
    Object.assign(process.env, {
      HOME: root,
      USERPROFILE: root,
      XDG_CONFIG_HOME: join(root, "xdg"),
      GIT_CONFIG_GLOBAL: fixture.config,
      GIT_CONFIG_SYSTEM: systemConfig,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_ALLOW_PROTOCOL: "file",
      GIT_TERMINAL_PROMPT: "0",
      GIT_ASKPASS: "",
      SSH_ASKPASS: "",
    });

    moduleGitOutput(fixture, ["init", "--quiet", "--template="]);
    // This local business child uses Git's real helper without remote transport.
    // Its intentional rejection stderr is captured for the redaction assertion.
    writeFileSync(join(fixture.repository, "ait-cli-auth-fixture.cjs"), [
      "const { spawnSync } = require('node:child_process');",
      "const { appendFileSync } = require('node:fs');",
      "const mode = process.argv[2];",
      "const options = { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, timeout: 5000, env: { ...process.env } };",
      "const interactive = spawnSync('git', ['config', '--get', 'credential.interactive'], options);",
      "appendFileSync(" + JSON.stringify(fixture.childLog) + ", JSON.stringify({ mode, terminalPrompt: process.env.GIT_TERMINAL_PROMPT ?? null, askpass: process.env.GIT_ASKPASS ?? null, sshAskpass: process.env.SSH_ASKPASS ?? null, interactive: interactive.stdout.trim(), stdinTty: process.stdin.isTTY === true }) + '\\n');",
      "const filled = spawnSync('git', ['credential', 'fill'], { ...options, input: " + JSON.stringify(`url=${MODULE_REMOTE}\nusername=${MODULE_USERNAME}\n\n`) + " });",
      "const values = new Map(filled.stdout.split(/\\r?\\n/).map(line => { const i = line.indexOf('='); return [line.slice(0, i), line.slice(i + 1)]; }));",
      "if (filled.error || filled.status !== 0 || !values.get('password')) { process.stderr.write('authentication failed\\n'); process.exit(1); }",
      "if (mode === 'reject') { process.stderr.write('authentication failed: ' + values.get('password') + '\\n'); process.exit(1); }",
      "process.stdout.write('local credential fixture accepted\\n');",
    ].join("\n"), "utf8");
    moduleGitOutput(fixture, ["config", "alias.cli-auth-fixture", "!node ./ait-cli-auth-fixture.cjs"]);
    await work(fixture);
  } finally {
    for (const [key, value] of previousEnvironment) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    if (!ownsRoot()) throw new Error("Refusing to remove an unverified credential fixture directory");
    rmSync(root, { recursive: true, force: true });
  }
}

function runCredentialModuleOperation(
  fixture: CredentialModuleFixture,
  requests: GitCredentialRequest[],
  mode: "accept" | "reject" = "accept",
): ReturnType<typeof executeGit> {
  return executeGit({
    cwd: fixture.repository,
    command: {
      args: ["cli-auth-fixture", mode],
      purpose: "write",
      remote: MODULE_REMOTE,
      timeoutMs: 5_000,
    },
    onCredential(request) {
      requests.push({ ...request });
      return requestGitCredential(request);
    },
  });
}

function moduleChildObservations(fixture: CredentialModuleFixture): CredentialChildObservation[] {
  if (!existsSync(fixture.childLog)) return [];
  return readFileSync(fixture.childLog, "utf8").trim().split("\n")
    .map((line) => JSON.parse(line) as CredentialChildObservation);
}

function expectNoninteractiveChildren(fixture: CredentialModuleFixture, modes: string[]): void {
  expect(moduleChildObservations(fixture)).toEqual(modes.map((mode) => ({
    mode,
    terminalPrompt: "0",
    askpass: "",
    sshAskpass: "",
    interactive: "false",
    stdinTty: false,
  })));
}

describe("module_api_cli_cli_authentication_tests", () => {
  beforeEach(() => {
    confirmMock.mockReset();
    inputMock.mockReset();
    passwordMock.mockReset();
  });

  it("prepares scoped standard storage only after CLI consent, then reuses it without another prompt", async () => {
    await withCredentialModuleFixture(async (fixture) => {
      const requests: GitCredentialRequest[] = [];
      const order: string[] = [];
      confirmMock.mockImplementation(async (config, context) => {
        order.push("consent");
        expect(config).toMatchObject({ default: false });
        expect(config.message).toContain(MODULE_REMOTE);
        expect(config.message).toMatch(/unencrypted.*~\/\.git-credentials.*only this repository/i);
        expect(context).toEqual({ input: process.stdin, output: process.stderr });
        expect(inputMock).not.toHaveBeenCalled();
        expect(passwordMock).not.toHaveBeenCalled();
        expect(readFileSync(fixture.config, "utf8")).toBe("");
        expect(existsSync(fixture.store)).toBe(false);
        return true;
      });
      inputMock.mockImplementation(async () => {
        order.push("username");
        expect(readFileSync(fixture.config, "utf8")).toBe("");
        expect(existsSync(fixture.store)).toBe(false);
        return MODULE_USERNAME;
      });
      passwordMock.mockImplementation(async (config, context) => {
        order.push("password");
        expect(config).toMatchObject({ mask: true });
        expect(context).toEqual({ input: process.stdin, output: process.stderr });
        return MODULE_SECRET;
      });

      const prepared = await runCredentialModuleOperation(fixture, requests);

      expect(prepared).toEqual({ ok: true, data: {
        exitCode: 0, signal: null, stdout: "local credential fixture accepted\n", stderr: "", failureKind: "none",
      } });
      expect(requests).toEqual([{
        url: MODULE_REMOTE, operation: "write", reason: "missing", attempt: 1, canStore: false,
      }]);
      expect(order).toEqual(["consent", "username", "password"]);
      expect(moduleGitOutput(fixture, ["config", "--global", "--get-urlmatch", "credential.helper", MODULE_REMOTE]).trim()).toBe("store");
      expect(moduleGitOutput(fixture, ["config", "--global", "--get-urlmatch", "credential.useHttpPath", MODULE_REMOTE]).trim()).toBe("true");
      expect(moduleGit(fixture, ["config", "--global", "--get", "credential.helper"]).status).toBe(1);
      expect(moduleGit(fixture, ["config", "--global", "--get-urlmatch", "credential.helper", "https://cli-auth.example.invalid/other.git"]).status).toBe(1);
      const filled = moduleGitOutput(fixture, ["credential", "fill"], `url=${MODULE_REMOTE}\nusername=${MODULE_USERNAME}\n\n`);
      expect(filled).toContain(`username=${MODULE_USERNAME}\n`);
      expect(filled).toContain(`password=${MODULE_SECRET}\n`);
      const configured = readFileSync(fixture.config);
      const stored = readFileSync(fixture.store);
      expect(configured.toString()).not.toContain(MODULE_SECRET);
      confirmMock.mockClear();
      inputMock.mockClear();
      passwordMock.mockClear();

      const reused = await runCredentialModuleOperation(fixture, requests);

      expect(reused).toEqual(prepared);
      expect(requests).toHaveLength(1);
      expect(confirmMock).not.toHaveBeenCalled();
      expect(inputMock).not.toHaveBeenCalled();
      expect(passwordMock).not.toHaveBeenCalled();
      expect(readFileSync(fixture.config)).toEqual(configured);
      expect(readFileSync(fixture.store)).toEqual(stored);
      expectNoninteractiveChildren(fixture, ["accept", "accept"]);
      expect(JSON.stringify({ prepared, reused, requests, children: moduleChildObservations(fixture) })).not.toContain(MODULE_SECRET);
      expect(stdoutWrite).not.toHaveBeenCalled();
    });
  }, 30_000);

  it.each([
    ["decline", "GIT_AUTH_CANCELLED", "Git remote authentication was cancelled"],
    ["cancel", "GIT_AUTH_CANCELLED", "Git remote authentication was cancelled"],
    ["non-TTY", "GIT_AUTH_REQUIRED", "Git credential callback failed"],
  ] as const)("keeps helper, secret store, and business child untouched after %s", async (mode, code, error) => {
    await withCredentialModuleFixture(async (fixture) => {
      const requests: GitCredentialRequest[] = [];
      const before = readFileSync(fixture.config);
      if (mode === "decline") confirmMock.mockResolvedValue(false);
      if (mode === "cancel") confirmMock.mockRejectedValue(cancellation("AbortPromptError"));
      if (mode === "non-TTY") setTty(false, true);

      const result = await runCredentialModuleOperation(fixture, requests);

      expect(result).toEqual({ ok: false, code, error });
      expect(requests).toEqual([{
        url: MODULE_REMOTE, operation: "write", reason: "missing", attempt: 1, canStore: false,
      }]);
      expect(confirmMock).toHaveBeenCalledTimes(mode === "non-TTY" ? 0 : 1);
      expect(inputMock).not.toHaveBeenCalled();
      expect(passwordMock).not.toHaveBeenCalled();
      expect(readFileSync(fixture.config)).toEqual(before);
      expect(existsSync(fixture.store)).toBe(false);
      expect(existsSync(join(fixture.root, "xdg", "git", "credentials"))).toBe(false);
      expectNoninteractiveChildren(fixture, []);
      expect(JSON.stringify({ result, requests })).not.toContain(MODULE_SECRET);
      expect(stdoutWrite).not.toHaveBeenCalled();
    });
  }, 30_000);

  it("reports actual child authentication rejection after one CLI update and redacts fixture secrets", async () => {
    await withCredentialModuleFixture(async (fixture) => {
      moduleGitOutput(fixture, ["config", "--global", `credential.${MODULE_REMOTE}.helper`, "store"]);
      moduleGitOutput(fixture, ["config", "--global", `credential.${MODULE_REMOTE}.useHttpPath`, "true"]);
      moduleGitOutput(fixture, ["credential", "approve"], `url=${MODULE_REMOTE}\nusername=${MODULE_USERNAME}\npassword=${MODULE_SECRET}\n\n`);
      const configured = readFileSync(fixture.config);
      const requests: GitCredentialRequest[] = [];
      inputMock.mockResolvedValue(MODULE_USERNAME);
      passwordMock.mockResolvedValue(MODULE_REPLACEMENT);

      const result = await runCredentialModuleOperation(fixture, requests, "reject");

      expect(result).toEqual({ ok: false, code: "GIT_AUTH_REJECTED", error: "Git rejected the selected credential" });
      expect(requests).toEqual([{
        url: MODULE_REMOTE, operation: "write", reason: "rejected", username: MODULE_USERNAME, attempt: 1, canStore: true,
      }]);
      expect(confirmMock).not.toHaveBeenCalled();
      expect(inputMock).toHaveBeenCalledOnce();
      expect(inputMock.mock.calls[0]![0]).toMatchObject({ default: MODULE_USERNAME, prefill: "editable" });
      expect(passwordMock).toHaveBeenCalledOnce();
      expect(passwordMock.mock.calls[0]![0]).toMatchObject({ mask: true });
      expect(readFileSync(fixture.config)).toEqual(configured);
      const filled = moduleGitOutput(fixture, ["credential", "fill"], `url=${MODULE_REMOTE}\nusername=${MODULE_USERNAME}\n\n`);
      expect(filled).toContain(`password=${MODULE_REPLACEMENT}\n`);
      expect(filled).not.toContain(MODULE_SECRET);
      expectNoninteractiveChildren(fixture, ["reject", "reject"]);
      const observable = JSON.stringify({ result, requests, children: moduleChildObservations(fixture) });
      expect(observable).not.toContain(MODULE_SECRET);
      expect(observable).not.toContain(MODULE_REPLACEMENT);
      expect(stdoutWrite).not.toHaveBeenCalled();
    });
  }, 30_000);
});
