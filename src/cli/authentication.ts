import type {
  GitCredentialRequest,
  GitCredentialResponse,
} from "../git/types.js";

const INVALID_CREDENTIAL_INPUT = /[\0\r\n]/u;
const CANCELLED_PROMPT_NAMES = new Set([
  "AbortPromptError",
  "CancelPromptError",
  "ExitPromptError",
]);

function authenticationRequired(message: string): Error & { code: "GIT_AUTH_REQUIRED" } {
  return Object.assign(new Error(message), { code: "GIT_AUTH_REQUIRED" as const });
}

function validateCredentialField(value: string, label: string): true | string {
  if (value.trim().length === 0) return `${label} cannot be blank`;
  if (INVALID_CREDENTIAL_INPUT.test(value)) return `${label} cannot contain line breaks or NUL characters`;
  return true;
}

function isPromptCancellation(error: unknown): boolean {
  return error instanceof Error && CANCELLED_PROMPT_NAMES.has(error.name);
}

export async function requestGitCredential(
  request: GitCredentialRequest,
): Promise<GitCredentialResponse | null> {
  if (process.stdin.isTTY !== true || process.stderr.isTTY !== true) {
    throw authenticationRequired("Git authentication requires an interactive terminal");
  }

  try {
    const { confirm, input, password } = await import("@inquirer/prompts");
    const context = { input: process.stdin, output: process.stderr };
    let storage: "store" | undefined;

    if (!request.canStore) {
      const consented = await confirm({
        message: [
          `No Git credential helper is configured for ${request.url}.`,
          "Git credential-store saves credentials unencrypted in your user ~/.git-credentials file (or the existing XDG credential store).",
          "Enable it in user Git config for only this repository?",
        ].join(" "),
        default: false,
      }, context);

      if (!consented) return null;
      storage = "store";
    }

    const usernameConfig = {
      message: "Git username:",
      validate: (value: string): true | string => validateCredentialField(value, "Username"),
      ...(request.username === undefined
        ? {}
        : { default: request.username, prefill: "editable" as const }),
    };

    const username = await input(usernameConfig, context);
    const secret = await password({
      message: "Git password or token:",
      mask: true,
      validate: (value: string): true | string => validateCredentialField(value, "Password or token"),
    }, context);

    return storage === undefined
      ? { username, password: secret }
      : { username, password: secret, storage };
  } catch (error) {
    if (isPromptCancellation(error)) return null;
    throw error;
  }
}
