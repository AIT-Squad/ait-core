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

  const { indexFile } = request.options;
  if (indexFile !== undefined) {
    environment.GIT_INDEX_FILE = indexFile;
    allowed.add('GIT_INDEX_FILE');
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

function serializedErrorCode(error: unknown): string | undefined {
  if (
    typeof error === 'object' &&
    error !== null &&
    'plugin' in error &&
    (error as { plugin?: unknown }).plugin === 'timeout'
  ) {
    // simple-git 4 reports its own timeout through GitPluginError.plugin.
    // The child exit code is null in this path, so preserve a stable,
    // serializable discriminator without confusing an ordinary exit 124.
    return 'ETIMEDOUT';
  }
  return errorCode(error);
}

function errorMessage(error: unknown, sensitive: boolean): string {
  if (sensitive) {
    return 'Git command failed';
  }
  return error instanceof Error ? error.message : String(error);
}

function configEntryValue(entry: string, wantedKey: string): string | undefined {
  const separator = entry.indexOf('=');
  if (separator < 0 || entry.slice(0, separator).toLowerCase() !== wantedKey.toLowerCase()) {
    return undefined;
  }
  return entry.slice(separator + 1);
}

function disablesHooks(entry: string): boolean {
  const value = configEntryValue(entry, 'core.hooksPath');
  if (value === undefined) return false;
  return process.platform === 'win32' ? value.toUpperCase() === 'NUL' : value === '/dev/null';
}

function forcesNonInteractiveSsh(entry: string): boolean {
  const value = configEntryValue(entry, 'core.sshCommand');
  return value !== undefined && (
    /(?:^|\s)-batch\s*$/i.test(value) ||
    /(?:^|\s)-oBatchMode=yes\s+-oStrictHostKeyChecking=yes\s*$/.test(value)
  );
}

function usesOnlyExactEmptyTemplate(request: GitRequest): boolean {
  const hasTemplateConfig = (entry: string): boolean =>
    entry.slice(0, entry.indexOf('=') < 0 ? entry.length : entry.indexOf('=')).toLowerCase().includes('template');
  const reject = (): never => { throw new Error('Only one exact empty --template= is permitted for git init or clone'); };
  const templateConfig = (request.options.config ?? []).some(hasTemplateConfig);
  let emptyTemplates = 0;
  for (let index = 1; index < request.args.length; index += 1) {
    const argument = request.args[index]!;
    if (argument === '--') break;
    if (argument === '--template=') {
      if (request.args[0] !== 'init' && request.args[0] !== 'clone') reject();
      emptyTemplates += 1;
      continue;
    }
    const option = argument.slice(0, argument.indexOf('=') < 0 ? argument.length : argument.indexOf('='));
    const name = option.replace(/^-+/, '').toLowerCase();
    if (argument.startsWith('--') && name.length > 0 && ('template'.startsWith(name) || name.includes('template'))) reject();
    if ((argument === '-c' || argument === '--config' || argument === '--config-env') &&
        request.args[index + 1] !== undefined && hasTemplateConfig(request.args[index + 1]!)) reject();
    if (argument.startsWith('-c') && argument.length > 2 && hasTemplateConfig(argument.slice(2))) reject();
    if ((argument.startsWith('--config=') || argument.startsWith('--config-env=')) &&
        hasTemplateConfig(argument.slice(argument.indexOf('=') + 1))) reject();
  }
  if (templateConfig || emptyTemplates > 1) reject();
  return emptyTemplates === 1;
}

async function execute(request: GitRequest): Promise<GitResult> {
  let status: number | null = null;
  let stdout = '';
  let stderr = '';
  let executionError: Error | undefined;

  try {
    const { simpleGit } = await import('simple-git');
    const { environment, allowed } = createEnvironment(request);
    const emptyTemplate = usesOnlyExactEmptyTemplate(request);
    const config = [...(request.options.config ?? []), 'credential.interactive=false', 'core.askPass=',
      ...(process.platform === 'win32' ? ['core.longpaths=true'] : [])];
    const credentialHelperConfigs = config.filter((value) =>
      /^credential(?:\..+)?\.helper=/i.test(value),
    );
    const hooksPathConfigs = config.filter((value) => /^core\.hooksPath=/i.test(value));
    const sshCommandConfigs = config.filter((value) => /^core\.sshCommand=/i.test(value));
    const unsafe = {
      allowUnsafeAskPass: true,
      allowUnsafeConfigPaths:
        environment.GIT_CONFIG_GLOBAL !== undefined || environment.GIT_CONFIG_SYSTEM !== undefined,
      allowUnsafeCredentialHelper:
        credentialHelperConfigs.length > 0 &&
        credentialHelperConfigs.every((value) => /^credential(?:\..+)?\.helper=$/i.test(value)),
      allowUnsafeHooksPath: hooksPathConfigs.length > 0 && hooksPathConfigs.every(disablesHooks),
      allowUnsafeSshCommand:
        sshCommandConfigs.length > 0 && sshCommandConfigs.every(forcesNonInteractiveSsh),
      allowUnsafeProtocolOverride: environment.GIT_ALLOW_PROTOCOL !== undefined,
      ...(emptyTemplate ? { allowUnsafeTemplateDir: true } : {}),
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
    const code = serializedErrorCode(executionError);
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
    const code = serializedErrorCode(error);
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
