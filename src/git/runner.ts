import { createSyncFn } from "synckit";

import type { GitOptions, GitRequest, GitResult } from "./types.js";

type GitWorker = (request: GitRequest) => Promise<GitResult>;

let syncWorker: ((request: GitRequest) => GitResult) | undefined;

function workerUrl(): URL {
  return import.meta.url.endsWith(".ts")
    ? new URL("../../dist/src/git/worker.js", import.meta.url)
    : new URL("./worker.js", import.meta.url);
}

function getSyncWorker(): (request: GitRequest) => GitResult {
  syncWorker ??= createSyncFn<GitWorker>(workerUrl(), {
    execArgv: [],
    globalShims: [],
  });
  return syncWorker;
}

function requestOptions(options: GitOptions): GitOptions {
  return {
    ...options,
    env: {
      ...process.env,
      ...options.env,
    },
  };
}

export function runGitSync(
  cwd: string,
  args: readonly string[],
  options: GitOptions = {},
): GitResult {
  try {
    return getSyncWorker()({
      cwd,
      args: [...args],
      options: requestOptions(options),
    });
  } catch (error) {
    return {
      status: null, signal: null, stdout: "", stderr: "",
      error: { message: options.sensitive ? "Git command failed" : error instanceof Error ? error.message : String(error) },
    };
  }
}

export async function runGit(
  cwd: string,
  args: readonly string[],
  options: GitOptions = {},
): Promise<GitResult> {
  if (options.remote === undefined) {
    return runGitSync(cwd, args, options);
  }

  const { executeAuthenticatedGit } = await import("./credentials.js");
  return executeAuthenticatedGit(cwd, args, options);
}
