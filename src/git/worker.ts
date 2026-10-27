import { isMainThread } from 'node:worker_threads';
import { runAsWorker } from 'synckit';

import type { GitRequest, GitResult } from './types.js';

const REMOVED_GIT_ENV = new Set([
  'PAGER',
  'EDITOR',
  'VISUAL',
  'PREFIX',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_COMMON_DIR',
  'GIT_DIR',
  'GIT_INDEX_FILE',
  'GIT_NAMESPACE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_WORK_TREE',
  'GIT_CEILING_DIRECTORIES',
  'GIT_DISCOVERY_ACROSS_FILESYSTEM',
]);

const ALLOWED_GIT_ENV = new Set([
  'GIT_AUTHOR_DATE',
  'GIT_AUTHOR_EMAIL',
  'GIT_AUTHOR_NAME',
  'GIT_COMMITTER_DATE',
  'GIT_COMMITTER_EMAIL',
  'GIT_COMMITTER_NAME',
  'GIT_CONFIG_GLOBAL',
  'GIT_CONFIG_NOSYSTEM',
  'GIT_CONFIG_SYSTEM',
  'GIT_FLUSH',
  'GIT_OPTIONAL_LOCKS',
  'GIT_ALLOW_PROTOCOL',
  'GIT_SSH_VARIANT',
]);

function deleteEnvironmentKey(environment: NodeJS.ProcessEnv, name: string): void {
  const wanted = name.toUpperCase();
  for (const key of Object.keys(environment)) {
    if (key.toUpperCase() === wanted) {
      delete environment[key];
    }
  }
}

function createEnvironment(request: GitRequest): {
  environment: NodeJS.ProcessEnv;
  allowed: string[];
} {
  // The runner supplies a fresh full process.env snapshot on every request.
  // Never merge the worker's birth environment here: doing so would resurrect
  // deleted or changed Git configuration across calls handled by this worker.
  const environment: NodeJS.ProcessEnv = {
    ...request.options.env,
  };

  for (const key of Object.keys(environment)) {
    const upper = key.toUpperCase();
    if (
      REMOVED_GIT_ENV.has(upper) ||
      /^GIT_CONFIG_(?:COUNT|KEY_\d+|VALUE_\d+)$/.test(upper) ||
      (request.options.sensitive === true && (upper === 'DEBUG' || upper.startsWith('GIT_TRACE')))
    ) {
      delete environment[key];
    }
  }

  deleteEnvironmentKey(environment, 'GIT_TERMINAL_PROMPT');
  deleteEnvironmentKey(environment, 'GIT_ASKPASS');
  deleteEnvironmentKey(environment, 'SSH_ASKPASS');
  environment.GIT_TERMINAL_PROMPT = '0';
  environment.GIT_ASKPASS = '';
  environment.SSH_ASKPASS = '';

  const allowed = new Set(['GIT_TERMINAL_PROMPT', 'GIT_ASKPASS', 'SSH_ASKPASS']);
  for (const key of Object.keys(environment)) {
    const upper = key.toUpperCase();
    if (
      ALLOWED_GIT_ENV.has(upper) ||
      (request.options.sensitive !== true && upper.startsWith('GIT_TRACE'))
    ) {
      allowed.add(key);
    }
  }

  for (const key of Object.keys(environment)) {
    if (key.toUpperCase().startsWith('GIT_') && ![...allowed].some((name) => name.toUpperCase() === key.toUpperCase())) delete environment[key];
  }

  return { environment, allowed: [...allowed] };
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) {
    return undefined;
  }
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' || typeof code === 'number' ? String(code) : undefined;
}

function errorMessage(error: unknown, sensitive: boolean): string {
  if (sensitive) {
    return 'Git command failed';
  }
  return error instanceof Error ? error.message : String(error);
}

async function execute(request: GitRequest): Promise<GitResult> {
  let status: number | null = null;
  let stdout = '';
  let stderr = '';
  let executionError: Error | undefined;

  try {
    const { simpleGit } = await import('simple-git');
    const { environment, allowed } = createEnvironment(request);
    const config = [...(request.options.config ?? []), 'credential.interactive=false', 'core.askPass='];
    const unsafe = {
      allowUnsafeAskPass: true,
      allowUnsafeConfigPaths:
        environment.GIT_CONFIG_GLOBAL !== undefined || environment.GIT_CONFIG_SYSTEM !== undefined,
      allowUnsafeCredentialHelper: config.some((value) =>
        /^credential(?:\..+)?\.helper=/i.test(value),
      ),
      allowUnsafeHooksPath: config.some((value) => /^core\.hooksPath=/i.test(value)),
      allowUnsafeSshCommand: config.some((value) => /^core\.sshCommand=/i.test(value)),
      allowUnsafeProtocolOverride: environment.GIT_ALLOW_PROTOCOL !== undefined,
    };

    const git = simpleGit({
      allowEnvironment: allowed,
      baseDir: request.cwd,
      config,
      errors(error, result) {
        status = result.exitCode;
        stdout = Buffer.concat(result.stdOut).toString('utf8');
        stderr = Buffer.concat(result.stdErr).toString('utf8');
        if (error instanceof Error && (!Number.isInteger(result.exitCode) || result.exitCode < 0)) {
          executionError = error;
        }
        return undefined;
      },
      input: () => request.options.input ?? '',
      maxConcurrentProcesses: 1,
      ...(request.options.timeoutMs === undefined
        ? {}
        : { timeout: { block: request.options.timeoutMs } }),
      trimmed: false,
      unsafe,
    });
    git.env(environment);

    await git.raw(request.args);
    const code = errorCode(executionError);
    return {
      status,
      signal: null,
      stdout,
      stderr,
      ...(executionError === undefined
        ? {}
        : {
            error: {
              message: errorMessage(executionError, request.options.sensitive === true),
              ...(code === undefined ? {} : { code }),
            },
          }),
    };
  } catch (error) {
    const code = errorCode(error);
    return {
      status,
      signal: null,
      stdout,
      stderr,
      error: {
        message: errorMessage(error, request.options.sensitive === true),
        ...(code === undefined ? {} : { code }),
      },
    };
  }
}

if (!isMainThread) {
  delete process.env.DEBUG;
  runAsWorker(execute);
}
