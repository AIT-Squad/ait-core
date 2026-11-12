/** [TDD]-cli_authentication_tests — isolated terminal credential prompting. */
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";

vi.mock("@inquirer/prompts", () => ({
  confirm: vi.fn(),
  input: vi.fn(),
  password: vi.fn(),
}));

import { confirm, input, password } from "@inquirer/prompts";
import { requestGitCredential } from "../src/cli/authentication.js";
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
