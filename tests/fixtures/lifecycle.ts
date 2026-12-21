import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { Specs } from "../../src/doc-model/schemas.js";
import type * as Acceptance from "../../src/evidence/acceptance.js";
import type * as Protocol from "../../src/protocol/types.js";

const REPOSITORY_ENVIRONMENT = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_COMMON_DIR",
  "GIT_NAMESPACE",
  "GIT_CONFIG_PARAMETERS",
] as const;

export interface LifecycleWorkspace {
  base: string;
  home: string;
  project: Protocol.ProjectContext;
  ledgerRoot: string;
  env: NodeJS.ProcessEnv;
  cleanup(): void;
}

export function isolatedGitEnvironment(
  home: string,
  identity = { name: "acceptance-fixture", email: "acceptance@localhost" },
): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of REPOSITORY_ENVIRONMENT) delete env[key];
  return {
    ...env,
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: path.join(home, "xdg"),
    GIT_CONFIG_GLOBAL: path.join(home, "gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_COUNT: "0",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: "",
    SSH_ASKPASS: "",
    GIT_AUTHOR_NAME: identity.name,
    GIT_AUTHOR_EMAIL: identity.email,
    GIT_COMMITTER_NAME: identity.name,
    GIT_COMMITTER_EMAIL: identity.email,
  };
}

export function git(cwd: string, args: readonly string[], environment: NodeJS.ProcessEnv = process.env): string {
  const result = spawnSync("git", args, {
    cwd,
    env: { ...environment, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" },
    encoding: "utf8",
    windowsHide: true,
  });
  if (result.error || result.status !== 0) {
    throw new Error(`Fixture git ${args.join(" ")}: ${result.stderr || result.error || result.signal}`);
  }
  return result.stdout.trim();
}

export function gitBuffer(
  cwd: string,
  args: readonly string[],
  input?: string,
  environment: NodeJS.ProcessEnv = process.env,
): Buffer {
  return execFileSync("git", ["--literal-pathspecs", ...args], {
    cwd,
    env: { ...environment, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" },
    input,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
}

export function publicationGit(cwd: string, args: readonly string[], input?: string, env?: NodeJS.ProcessEnv): string {
  return gitBuffer(cwd, args, input, env).toString("utf8").replace(/\r?\n$/u, "");
}

export function configureRepository(cwd: string, env?: NodeJS.ProcessEnv): void {
  const config = [
    ["user.name", "publication tests"],
    ["user.email", "publication@example.invalid"],
    ["commit.gpgsign", "false"],
    ["tag.gpgsign", "false"],
    ["core.autocrlf", "false"],
    ["core.hooksPath", path.join(cwd, ".git", "no-hooks")],
  ];
  for (const entry of config) publicationGit(cwd, ["config", ...entry], undefined, env);
}

export function initializeRepository(cwd: string, env?: NodeJS.ProcessEnv): void {
  fs.mkdirSync(cwd, { recursive: true });
  publicationGit(cwd, ["init", "--quiet", "--initial-branch=main"], undefined, env);
  configureRepository(cwd, env);
}

export function commitAll(cwd: string, message: string, env?: NodeJS.ProcessEnv): string {
  publicationGit(cwd, ["add", "--all"], undefined, env);
  publicationGit(cwd, ["commit", "--quiet", "-m", message], undefined, env);
  return publicationGit(cwd, ["rev-parse", "HEAD"], undefined, env);
}

interface LifecycleWorkspaceOptions {
  prefix?: string;
  initializeGit?: boolean;
}

export function createLifecycleWorkspace(options: LifecycleWorkspaceOptions = {}): LifecycleWorkspace {
  const prefix = options.prefix ?? "ait-acceptance-test-";
  if (!prefix || prefix === "." || prefix === ".." || /[/\\:\0]/u.test(prefix)) {
    throw new Error(`Invalid lifecycle workspace prefix ${JSON.stringify(prefix)}`);
  }
  const base = fs.mkdtempSync(path.join(tmpdir(), prefix));
  const home = path.join(base, "home");
  const cwd = path.join(base, "project 空格 space");
  const docsRoot = path.join(cwd, "project-docs", "docs");
  const metaRoot = path.join(cwd, "project-docs", ".meta");
  const ledgerRoot = path.join(metaRoot, "evidence");
  const env = isolatedGitEnvironment(home);
  const cleanup = () => fs.rmSync(base, { recursive: true, force: true });
  try {
    fs.mkdirSync(home);
    fs.mkdirSync(ledgerRoot, { recursive: true });
    if (options.initializeGit !== false) initializeRepository(cwd, env);
    return { base, home, project: { cwd, docsRoot, metaRoot }, ledgerRoot, env, cleanup };
  } catch (error) {
    console.error(JSON.stringify({ lifecycleFixture: base, home, cwd, retained: true }));
    throw error;
  }
}

export async function withLifecycleWorkspace<T>(
  work: (workspace: LifecycleWorkspace) => Promise<T>,
  options?: LifecycleWorkspaceOptions & { retain?: () => boolean },
): Promise<T> {
  const workspace = createLifecycleWorkspace(options);
  let result: T;
  try {
    result = await work(workspace);
  } catch (error) {
    console.error(JSON.stringify({ lifecycleFixture: workspace.base, home: workspace.home, cwd: workspace.project.cwd, retained: true }));
    throw error;
  }
  if (!options?.retain?.()) workspace.cleanup();
  return result;
}

export function emptyGraph(): Specs.GraphDelta {
  return {
    nodes: { set: [], remove: [] },
    add: [],
    remove: [],
    artifactBindings: { set: [], removeOwners: [] },
    testCoverage: { set: [], removeTests: [] },
    interfaceExports: { set: [], remove: [] },
    dependencyUses: { set: [], remove: [] },
  };
}

export { emptyGraph as graph };

export function node(id: string, file: string, layer: Protocol.Layer, containingChunk: string | null, role: Specs.NodeFact["role"]): Specs.NodeFact {
  return { id, file, layer, containingChunk, role };
}

export function directModuleCoverage(
  module: { test: string; responsibility: string; runs: readonly string[] },
  childTests: string[] = [],
  unitTargets: string[] = [],
): Specs.TestCoverage {
  return {
    test: module.test,
    kind: "module",
    subjects: [module.responsibility],
    testTdds: [],
    childTests: [...childTests],
    unitTargets: [...unitTargets],
    requiredRuns: module.runs.map((id) => ({ id, scenario: module.responsibility })),
  };
}

export function managedRunnerCommand(
  cwd: string,
  targetFile: string,
  runId: string,
  behavior: {
    mode?: string;
    timeoutMs?: number;
    reporter?: "joined" | "split";
    env?: Readonly<Record<string, string>>;
  } = {},
): Acceptance.Command {
  const reporterArgs = behavior.reporter === "joined" ? ["--reporter=json"] : behavior.reporter === "split" ? ["--reporter", "json"] : [];
  return {
    executable: process.execPath,
    args: [path.join(cwd, targetFile), runId, JSON.stringify(behavior), ...reporterArgs],
    cwd,
    timeoutMs: behavior.timeoutMs ?? (behavior.mode === "wait" ? 150 : 10_000),
    ...(behavior.env === undefined ? {} : { env: { ...behavior.env } }),
  };
}

export function directTestProgram(scenarios: Record<string, string>): string {
  return [
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    "const assert = require('node:assert/strict');",
    "const { randomUUID } = require('node:crypto');",
    "const runId = process.argv[2];",
    "const checks = {",
    ...Object.entries(scenarios).map(([id, body]) => JSON.stringify(id) + ": async () => { " + body + " },"),
    "};",
    "assert.ok(Object.hasOwn(checks, runId), 'this file owns the requested run');",
    "const cwd = process.cwd();",
    "const testFile = path.relative(cwd, __filename).split(path.sep).join('/');",
    "const event = { runId, testFile, pid: process.pid, nonce: randomUUID(), cwd, marker: null, startedAt: Date.now() };",
    "fs.appendFileSync(path.join(cwd, 'run-events.jsonl'), JSON.stringify(event) + '\\n');",
    "process.once('exit', () => {",
    "  const finish = { runId, nonce: event.nonce, finishedAt: Date.now() };",
    "  fs.appendFileSync(path.join(cwd, 'run-finishes.jsonl'), JSON.stringify(finish) + '\\n');",
    "});",
    "(async () => {",
    "  if (fs.existsSync(path.join(cwd, 'skip-' + runId))) {",
    "    process.stdout.write('TAP version 13\\nok 1 - direct check # SKIP fixture condition\\n1..1\\n');",
    "    return;",
    "  }",
    "  await checks[runId]();",
    "  if (fs.existsSync(path.join(cwd, 'fail-' + runId))) {",
    "    process.stderr.write('controlled direct module failure\\n');",
    "    process.exitCode = 23;",
    "  }",
    "})().catch((error) => { console.error(error); process.exitCode = 1; });",
    "",
  ].join("\n");
}

export function sessionTestProgram(
  scenarios: Record<string, string>,
  groups: Record<string, string> = {},
): string {
  const entries = Object.entries(scenarios).map(([id, body]) => {
    const group = Object.hasOwn(groups, id) ? groups[id] : null;
    return [
      "  [" + JSON.stringify(id) + ", { group: " + JSON.stringify(group) + ",",
      "    check: async ({ require, runId, cwd, fs, assert, path, event, signal }) => {",
      body,
      "    },",
      "  }],",
    ].join("\n");
  });
  return [
    "const scenarios = new Map([",
    ...entries,
    "]);",
    String.raw`
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { createInterface } = require('node:readline');
const cwd = process.cwd();
const testFile = path.relative(cwd, __filename).split(path.sep).join('/');

function listGroups() {
  const groups = new Map();
  const fileCases = [];
  for (const [id, { group }] of scenarios) {
    if (group === null) {
      fileCases.push(id);
    } else {
      if (!groups.has(group)) groups.set(group, []);
      groups.get(group).push(id);
    }
  }
  if (fileCases.length > 0) {
    let fileGroup = 'file';
    while (groups.has(fileGroup)) fileGroup += ':';
    groups.set(fileGroup, fileCases);
  }
  return { groups: Array.from(groups, ([id, cases]) => ({ id, cases })) };
}

function matchesSelection(scenario, select) {
  if (scenario === undefined) return false;
  if (scenario.group === null) return select === 'file';
  return select !== null && typeof select === 'object' &&
    Object.keys(select).length === 1 && select.group === scenario.group;
}

function trace(file, entry) {
  fs.appendFileSync(path.join(cwd, file), JSON.stringify(entry) + '\n');
}

async function runScenario(runId, scenario, signal, started = () => {}) {
  const nonce = randomUUID();
  const event = { runId, testFile, pid: process.pid, nonce, cwd, marker: null, startedAt: Date.now() };
  trace('run-events.jsonl', event);
  started();
  let count = 0;
  try {
    if (fs.existsSync(path.join(cwd, 'skip-' + runId))) {
      return { status: 'skipped', exitCode: 0, signal: null, count, reason: 'fixture condition' };
    }
    count = 1;
    await scenario.check({ require, runId, cwd, fs, assert, path, event, signal });
    if (fs.existsSync(path.join(cwd, 'fail-' + runId))) {
      return { status: 'failed', exitCode: 23, signal: null, count, reason: 'controlled direct module failure' };
    }
    return { status: 'passed', exitCode: 0, signal: null, count, reason: null };
  } catch (error) {
    console.error(error);
    const reason = error instanceof Error ? error.message || error.name : String(error);
    return { status: 'failed', exitCode: 1, signal: null, count, reason };
  } finally {
    trace('run-finishes.jsonl', { runId, nonce, finishedAt: Date.now() });
  }
}

function reportError(error) {
  console.error(error);
  process.exitCode = 1;
}

function runSession() {
  const writeProtocol = process.stdout.write.bind(process.stdout);
  process.stdout.write = process.stderr.write.bind(process.stderr);
  const emit = (message) => writeProtocol(JSON.stringify(message) + '\n');
  const runs = new Map();
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  input.on('line', (line) => {
    try {
      const { type, id, file, select } = JSON.parse(line);
      if (type === 'cancel') {
        runs.get(id)?.abort(new Error('fixture run cancelled'));
        return;
      }
      const scenario = scenarios.get(id);
      assert.ok(type === 'run' && file === testFile && matchesSelection(scenario, select),
        'this file owns the requested run and selection');
      assert.ok(!runs.has(id), 'a run can be dispatched only once per session: ' + id);
      const controller = new AbortController();
      const { signal } = controller;
      runs.set(id, controller);
      const started = () => emit({ type: 'started', id, select });
      runScenario(id, scenario, signal, started).then((result) => {
        runs.set(id, null);
        // Cancellation wins even when the scenario handles the abort and returns normally.
        if (signal.aborted) {
          result = { status: 'failed', exitCode: null, signal: null, count: result.count, reason: signal.reason.message };
        }
        emit({ type: 'result', id, select, ...result });
      }).catch(reportError);
    } catch (error) {
      reportError(error);
    }
  });
  input.on('error', reportError);
}

const [, , mode, group] = process.argv;
if (mode === '--list-groups') {
  process.stdout.write(JSON.stringify(listGroups()) + '\n');
} else if (mode === '--session') {
  runSession();
} else {
  const scenario = scenarios.get(mode);
  const select = group === undefined ? 'file' : { group };
  assert.ok(matchesSelection(scenario, select), 'this file owns the requested run and selection');
  runScenario(mode, scenario, new AbortController().signal).then((result) => {
    if (result.status === 'skipped') {
      process.stdout.write('TAP version 13\nok 1 - direct check # SKIP fixture condition\n1..1\n');
    }
    if (result.exitCode === 23) process.stderr.write(result.reason + '\n');
    process.exitCode = result.exitCode;
  }).catch(reportError);
}
`,
  ].join("\n");
}

export function readTrace<T>(file: string): T[] {
  return fs.readFileSync(file, "utf8").trimEnd().split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line) as T);
}

export function writeFile(cwd: string, relative: string, value: string | Uint8Array): void {
  const target = path.join(cwd, ...relative.split("/"));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, value);
}

export function ordinaryProjectRoot(): string {
  return fileURLToPath(new URL("./ordinary-project", import.meta.url));
}

function isWithin(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
}

function resolveCopyTarget(file: string): string {
  let ancestor = file;
  while (!fs.lstatSync(ancestor, { throwIfNoEntry: false })) {
    const parent = path.dirname(ancestor);
    if (parent === ancestor) throw new Error("Cannot locate an existing ancestor of " + file);
    ancestor = parent;
  }
  return path.resolve(fs.realpathSync(ancestor), path.relative(ancestor, file));
}

export function copyOrdinaryProjectFiles(destination: string, members: readonly string[]): void {
  const sourceRoot = fs.realpathSync(ordinaryProjectRoot());
  const manifest = JSON.parse(fs.readFileSync(path.join(sourceRoot, "seed.json"), "utf8")) as { files?: unknown } | null;
  const files = manifest?.files;
  if (!files || typeof files !== "object") throw new Error("Invalid ordinary project file list");
  const listedMembers = new Set<unknown>(Array.isArray(files) ? files : Object.keys(files));
  const destinationRoot = resolveCopyTarget(path.resolve(destination));
  if (isWithin(sourceRoot, destinationRoot) || isWithin(destinationRoot, sourceRoot)) {
    throw new Error("Ordinary project copies require an independent destination: " + destination);
  }

  const copies = Array.from(new Set(members), (member) => {
    const parts = member.split("/");
    if (!listedMembers.has(member) || parts.some((part) => part === "" || part === "." || part === ".." || /[\\:\0]/u.test(part))) {
      throw new Error("Invalid ordinary project member " + JSON.stringify(member));
    }
    const source = fs.realpathSync(path.join(sourceRoot, ...parts));
    const target = resolveCopyTarget(path.join(destinationRoot, ...parts));
    if (!isWithin(sourceRoot, source) || !isWithin(destinationRoot, target)) {
      throw new Error("Ordinary project member leaves its directory: " + JSON.stringify(member));
    }
    return { source, target };
  });

  for (const { source, target } of copies) {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(source, target);
  }
}

interface LockedNpmPackage {
  name?: string;
  version?: string;
  resolved?: string;
  integrity?: string;
  inBundle?: boolean;
  bin?: Record<string, string>;
  engines?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, { optional?: boolean }>;
}

type PackageLock = Record<string, LockedNpmPackage>;

function npmCliPath(): string {
  const nodeDirectory = path.dirname(process.execPath);
  const candidates = [
    process.env.npm_execpath,
    path.join(nodeDirectory, "node_modules/npm/bin/npm-cli.js"),
    path.resolve(nodeDirectory, "../lib/node_modules/npm/bin/npm-cli.js"),
  ];
  for (const candidate of candidates) {
    if (candidate && path.basename(candidate) === "npm-cli.js" && fs.existsSync(candidate)) return candidate;
  }
  // System packages may put npm beside node on PATH and link to a separate CLI directory.
  for (const directory of (process.env.PATH ?? "").split(path.delimiter).filter(Boolean)) {
    const launcher = path.join(directory, process.platform === "win32" ? "npm.cmd" : "npm");
    if (!fs.existsSync(launcher)) continue;
    const candidate = fs.realpathSync(launcher);
    if (path.basename(candidate) === "npm-cli.js") return candidate;
    const adjacent = path.join(path.dirname(candidate), "node_modules/npm/bin/npm-cli.js");
    if (fs.existsSync(adjacent)) return adjacent;
  }
  throw new Error("Offline npm preparation requires the npm CLI from the local Node installation");
}

function selectLockedPackages(
  packages: PackageLock,
  root: LockedNpmPackage,
  includeDev: boolean,
  checkPlatform: (entry: LockedNpmPackage) => void,
  lockPath: string,
): Map<string, LockedNpmPackage> {
  const selected = new Map<string, LockedNpmPackage>();
  const queue: Array<[string, LockedNpmPackage]> = [["", root]];
  for (const [location, entry] of queue) {
    const requirements = new Map<string, boolean>();
    for (const name of Object.keys(entry.peerDependencies ?? {})) {
      // An optional peer alone does not cause npm to install a package.
      if (!entry.peerDependenciesMeta?.[name]?.optional) requirements.set(name, false);
    }
    if (includeDev && !location) {
      for (const name of Object.keys(entry.devDependencies ?? {})) requirements.set(name, false);
    }
    for (const name of Object.keys(entry.dependencies ?? {})) requirements.set(name, false);
    for (const name of Object.keys(entry.optionalDependencies ?? {})) requirements.set(name, true);
    for (const [name, optional] of requirements) {
      let parent = location;
      let key = parent ? `${parent}/node_modules/${name}` : `node_modules/${name}`;
      while (parent && !Object.hasOwn(packages, key)) {
        const separator = parent.lastIndexOf("/node_modules/");
        parent = separator < 0 ? "" : parent.slice(0, separator);
        key = parent ? `${parent}/node_modules/${name}` : `node_modules/${name}`;
      }
      const dependency = Object.hasOwn(packages, key) ? packages[key] : undefined;
      if (!dependency) {
        if (optional) continue;
        throw new Error(`Missing locked npm dependency ${name} required by ${location || "the root"} in ${lockPath}`);
      }
      if (selected.has(key)) continue;
      try {
        checkPlatform(dependency);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EBADPLATFORM") continue;
        throw error;
      }
      selected.set(key, dependency);
      queue.push([key, dependency]);
    }
  }
  return selected;
}

export async function prepareOfflineNpmInstall(input: {
  projectRoot: string;
  cacheDir: string;
  sourceCache?: string;
  consumer?: { directory: string; tarball: string };
}): Promise<void> {
  const projectRoot = path.resolve(input.projectRoot);
  const lockPath = path.join(projectRoot, "package-lock.json");
  const lock = JSON.parse(await fs.promises.readFile(lockPath, "utf8")) as { packages?: PackageLock } | null;
  const packages = lock?.packages;
  const root = packages?.[""];
  if (!packages || !root) throw new Error(`Missing indexed npm package entries or root in ${lockPath}`);

  const cli = npmCliPath();
  const fromNpm = createRequire(cli);
  const { checkPlatform } = fromNpm("npm-install-checks") as { checkPlatform(entry: LockedNpmPackage): void };
  const cache = fromNpm("cacache") as {
    get: { byDigest(cacheDir: string, integrity: string, options: { memoize: false }): Promise<Buffer> };
    put(cacheDir: string, key: string, data: Buffer, options: { integrity: string; algorithms: string[] }): Promise<unknown>;
  };
  const sri = fromNpm("ssri") as { parse(integrity: string): { pickAlgorithm(): string } | null };
  // Read npm's effective configuration from the runner's real environment before the caller runs npm with an isolated HOME.
  let sourceCache = input.sourceCache;
  if (sourceCache === undefined) {
    const { stdout } = await promisify(execFile)(process.execPath, [
      cli, "config", "get", "cache", "--offline", "--no-update-notifier", "--logs-max=0",
    ], { cwd: projectRoot, encoding: "utf8", windowsHide: true });
    sourceCache = stdout.trim();
    if (!sourceCache) throw new Error(`npm reported no cache directory for ${projectRoot}`);
  }
  const source = resolveCopyTarget(path.resolve(sourceCache));
  const destination = resolveCopyTarget(path.resolve(input.cacheDir));
  if (isWithin(source, destination) || isWithin(destination, source)) {
    throw new Error(`Offline npm cache ${destination} must be independent of source cache ${source}`);
  }
  const sourceContent = path.join(source, "_cacache");
  const destinationContent = path.join(destination, "_cacache");

  let consumerEntry: LockedNpmPackage | undefined;
  let consumerLockPath: string | undefined;
  if (input.consumer) {
    const directory = path.resolve(input.consumer.directory);
    consumerLockPath = path.join(directory, "package-lock.json");
    if (resolveCopyTarget(consumerLockPath) === resolveCopyTarget(lockPath)) {
      throw new Error(`Offline npm consumer lock must be independent of ${lockPath}`);
    }
    const tarball = path.resolve(input.consumer.tarball);
    const pacote = fromNpm("pacote") as {
      manifest(spec: string, options: { cache: string; offline: true }): Promise<LockedNpmPackage & { _integrity?: string }>;
    };
    try {
      const { _integrity, ...manifest } = await pacote.manifest(tarball, { cache: destinationContent, offline: true });
      if (!manifest.name || !manifest.version || !_integrity) throw new Error("missing name, version or integrity");
      if ((root.name && manifest.name !== root.name) || (root.version && manifest.version !== root.version)) {
        throw new Error(`package identity ${manifest.name}@${manifest.version} does not match the source lock`);
      }
      const relative = path.relative(directory, tarball).split(path.sep).join("/");
      consumerEntry = {
        name: manifest.name,
        version: manifest.version,
        resolved: `file:${relative}`,
        integrity: _integrity,
        ...(manifest.bin && { bin: manifest.bin }),
        ...(manifest.engines && { engines: manifest.engines }),
        ...(manifest.dependencies && { dependencies: manifest.dependencies }),
        ...(manifest.optionalDependencies && { optionalDependencies: manifest.optionalDependencies }),
        ...(manifest.peerDependencies && { peerDependencies: manifest.peerDependencies }),
        ...(manifest.peerDependenciesMeta && { peerDependenciesMeta: manifest.peerDependenciesMeta }),
      };
    } catch (error) {
      throw new Error(`Cannot prepare npm consumer tarball ${tarball}: ${(error as Error).message}`, { cause: error });
    }
  }

  const selected = selectLockedPackages(packages, consumerEntry ?? root, !consumerEntry, checkPlatform, lockPath);
  const copied = new Set<string>();
  for (const [key, entry] of selected) {
    if (entry.inBundle) continue;
    const label = `${key}${entry.version ? `@${entry.version}` : ""} in ${lockPath}`;
    const integrity = entry.integrity;
    const digest = integrity ? sri.parse(integrity) : null;
    if (!digest || !integrity) throw new Error(`Invalid or missing npm integrity for ${label}`);
    if (copied.has(integrity)) continue;
    let bytes: Buffer;
    try {
      bytes = await cache.get.byDigest(sourceContent, integrity, { memoize: false });
    } catch (error) {
      const cause = error as NodeJS.ErrnoException;
      const reason = cause.code === "ENOENT" ? "missing" : cause.code === "EINTEGRITY" ? "corrupt integrity" : "unreadable";
      throw new Error(`Locked npm tarball for ${label} is ${reason} in ${sourceContent}: ${cause.message}`, { cause });
    }
    await cache.put(destinationContent, integrity, bytes, { integrity, algorithms: [digest.pickAlgorithm()] });
    copied.add(integrity);
  }

  if (consumerEntry?.name && consumerEntry.resolved && consumerLockPath) {
    const consumerPackages = Object.fromEntries(selected);
    consumerPackages[""] = { dependencies: { [consumerEntry.name]: consumerEntry.resolved } };
    consumerPackages[`node_modules/${consumerEntry.name}`] = consumerEntry;
    await fs.promises.mkdir(path.dirname(consumerLockPath), { recursive: true });
    await fs.promises.writeFile(consumerLockPath, `${JSON.stringify({ lockfileVersion: 3, requires: true, packages: consumerPackages }, null, 2)}\n`, { flag: "wx" });
  }
}

interface PackagePack {
  filename: string;
  version: string;
  integrity: string;
  files: { path: string }[];
}

interface RoundPackage {
  roundId: string;
  version: string;
  buildFingerprint: string;
  tarball: string;
  packageRoot: string;
  pack: PackagePack;
}

interface RoundPackageManifest {
  name: string;
  version: string;
  dependencies?: Record<string, string>;
  main?: string;
  types?: string;
  exports?: Record<string, { types?: string; import?: string }>;
  bin?: Record<string, string>;
}

const PACKAGE_BUILD_NAME = /^build-[a-zA-Z0-9]{6}$/u;
const PACKAGE_IMPORT = "dist/src/index.js";
const PACKAGE_TYPES = "dist/src/index.d.ts";
const PACKAGE_BIN = "dist/src/bin.js";
const PACKAGE_RUNTIME_FILES = [PACKAGE_IMPORT, PACKAGE_TYPES, PACKAGE_BIN, "dist/src/api/worker.js"];
const PACKAGE_REFERENCE_FILES = ["package.json", "README.md", "docs/node-api.md", "docs/cli.md"];

function buildArtifacts(projectRoot: string, relative = ""): string[] {
  const sources = path.join(projectRoot, "src", relative);
  return fs.readdirSync(sources, { withFileTypes: true }).flatMap((entry) => {
    const name = path.join(relative, entry.name);
    if (entry.isDirectory()) return buildArtifacts(projectRoot, name);
    if (!entry.isFile() || !name.endsWith(".ts") || name.endsWith(".d.ts")) return [];
    const sourceTime = fs.statSync(path.join(sources, entry.name)).mtimeMs;
    return [".js", ".d.ts"].map((extension) => {
      const artifact = path.join("dist", "src", name.slice(0, -3) + extension);
      const file = path.join(projectRoot, artifact);
      const stat = fs.statSync(file, { throwIfNoEntry: false });
      assert(stat?.isFile() && stat.size > 0 && stat.mtimeMs >= sourceTime, `Missing or stale build output: ${file}`);
      return artifact.split(path.sep).join("/");
    });
  });
}

function buildFingerprint(projectRoot: string, artifacts: readonly string[]): string {
  const hash = createHash("sha256");
  for (const artifact of artifacts) {
    const contents = fs.readFileSync(path.join(projectRoot, artifact));
    hash.update(JSON.stringify([artifact, contents.length])).update(contents);
  }
  return hash.digest("hex");
}

function verifyPackIdentity(pack: PackagePack, manifest: RoundPackageManifest): void {
  assert.equal(pack.filename, `${manifest.name}-${manifest.version}.tgz`, "Unexpected package tarball filename");
  assert.equal(pack.version, manifest.version, "Unexpected packed package version");
}

function visitPackageTree(file: string, visit: (file: string, stat: fs.Stats) => void): void {
  const stat = fs.lstatSync(file);
  if (stat.isSymbolicLink()) return;
  visit(file, stat);
  if (stat.isDirectory()) {
    for (const child of fs.readdirSync(file)) visitPackageTree(path.join(file, child), visit);
  }
}

function verifyRoundPackage(
  record: RoundPackage,
  input: {
    projectRoot: string;
    directory: string;
    roundId: string;
    fingerprint: string;
    artifacts: readonly string[];
    manifest: RoundPackageManifest;
  },
): void {
  const { projectRoot, directory, roundId, fingerprint, artifacts, manifest } = input;
  assert.equal(record.roundId, roundId, "Package marker belongs to a different acceptance round");
  assert.equal(record.version, manifest.version, "Unexpected package marker version");
  assert.equal(record.buildFingerprint, fingerprint, "Package marker does not match the current build fingerprint");
  verifyPackIdentity(record.pack, manifest);

  const fixture = fs.realpathSync(directory);
  for (const file of [record.tarball, record.packageRoot]) {
    assert(path.isAbsolute(file), `Package marker path must be absolute: ${file}`);
    const real = fs.realpathSync(file);
    assert(real !== fixture && isWithin(fixture, real), `Package marker path leaves ${fixture}: ${file}`);
  }
  assert.equal(path.basename(record.tarball), record.pack.filename, "Package marker tarball and pack filenames differ");
  const modules = path.join(path.dirname(record.tarball), "install", "node_modules");
  assert.equal(path.relative(path.join(modules, manifest.name), record.packageRoot), "", "Package marker installation must belong to the tarball build");
  assert(fs.lstatSync(record.packageRoot).isDirectory(), `Expected a package directory: ${record.packageRoot}`);
  const tarballStat = fs.lstatSync(record.tarball);
  assert(tarballStat.isFile() && tarballStat.size > 0 && (tarballStat.mode & 0o222) === 0, `Expected a read-only package tarball: ${record.tarball}`);
  const digest = createHash("sha512").update(fs.readFileSync(record.tarball)).digest("base64");
  assert.equal(record.pack.integrity, `sha512-${digest}`, `Package tarball integrity changed: ${record.tarball}`);

  visitPackageTree(modules, (file, stat) => {
    assert((stat.mode & 0o222) === 0, `Package installation must be read-only: ${file}`);
  });
  const required = new Set([...artifacts, ...PACKAGE_REFERENCE_FILES]);
  const packed = new Set(record.pack.files.map((file) => file.path));
  assert.equal(packed.size, record.pack.files.length, "Package listing contains duplicate files");
  for (const artifact of required) assert(packed.has(artifact), `Missing packed file: ${artifact}`);
  for (const artifact of packed) {
    const parts = artifact.split("/");
    assert(parts.every((part) => part !== "" && part !== "." && part !== ".." && !/[:\\\0]/u.test(part)), `Invalid packed path: ${artifact}`);
    const installedFile = path.join(record.packageRoot, ...parts);
    const stat = fs.lstatSync(installedFile);
    assert(stat.isFile() && (!required.has(artifact) || stat.size > 0), `Invalid installed package file: ${installedFile}`);
    const sourceBytes = fs.readFileSync(path.join(projectRoot, ...parts));
    assert(fs.readFileSync(installedFile).equals(sourceBytes), `Installed package bytes differ from ${artifact}: ${installedFile}`);
  }

  const installed = JSON.parse(fs.readFileSync(path.join(record.packageRoot, "package.json"), "utf8")) as RoundPackageManifest;
  assert.equal(installed.name, manifest.name, "Unexpected installed package name");
  assert.equal(installed.version, manifest.version, "Unexpected installed package version");
  assert.deepEqual(installed.dependencies, manifest.dependencies, "Installed runtime dependencies differ from the manifest");
  assert.equal(installed.main, `./${PACKAGE_IMPORT}`, "Unexpected package main entry");
  assert.equal(installed.types, `./${PACKAGE_TYPES}`, "Unexpected package declarations entry");
  assert.equal(installed.exports?.["."]?.import, `./${PACKAGE_IMPORT}`, "Unexpected public import entry");
  assert.equal(installed.exports?.["."]?.types, `./${PACKAGE_TYPES}`, "Unexpected public declarations entry");
  assert.equal(installed.bin?.ait, `./${PACKAGE_BIN}`, "Unexpected ait bin entry");
}

function removePackageBuild(directory: string, name: string): void {
  assert(PACKAGE_BUILD_NAME.test(name), `Unexpected package fixture name: ${name}`);
  const build = path.join(directory, name);
  assert(fs.lstatSync(build).isDirectory() && path.dirname(fs.realpathSync(build)) === fs.realpathSync(directory), `Package fixture must be a direct directory under ${directory}`);
  visitPackageTree(build, (file, stat) => fs.chmodSync(file, stat.mode | 0o200));
  fs.rmSync(build, { recursive: true, force: true, maxRetries: 3 });
}

async function prepareRoundPackage(projectRoot: string): Promise<void> {
  const requestedRound = process.env.AIT_ACCEPTANCE_ROUND_ID;
  const requestedDirectory = process.env.AIT_ACCEPTANCE_PACKAGE_DIR;
  const explicit = requestedRound !== undefined || requestedDirectory !== undefined;
  if (explicit && (!requestedRound || !requestedDirectory || !path.isAbsolute(requestedDirectory))) {
    throw new Error("The acceptance package requires a round ID and an absolute package directory");
  }
  const directory = path.resolve(requestedDirectory ?? path.join(projectRoot, "dist", ".ait-acceptance-package"));
  const roundId = requestedRound ?? `round-${randomUUID()}`;
  const manifest = JSON.parse(fs.readFileSync(path.join(projectRoot, "package.json"), "utf8")) as RoundPackageManifest;
  const artifacts = buildArtifacts(projectRoot).sort();
  for (const artifact of PACKAGE_RUNTIME_FILES) assert(artifacts.includes(artifact), `Missing runtime build output: ${artifact}`);
  const fingerprint = buildFingerprint(projectRoot, artifacts);
  const verification = { projectRoot, directory, roundId, fingerprint, artifacts, manifest };
  const readyFile = path.join(directory, "package.json");
  const directoryStat = fs.lstatSync(directory, { throwIfNoEntry: false });
  assert(!directoryStat || directoryStat.isDirectory(), `Package fixture root is not a directory: ${directory}`);
  const readyStat = fs.lstatSync(readyFile, { throwIfNoEntry: false });
  if (explicit && readyStat) {
    assert(readyStat.isFile() && (readyStat.mode & 0o222) === 0, `Expected a read-only package marker: ${readyFile}`);
    const existing = JSON.parse(fs.readFileSync(readyFile, "utf8")) as RoundPackage;
    verifyRoundPackage(existing, verification);
    return;
  }

  const npm = npmCliPath();
  fs.mkdirSync(directory, { recursive: true });
  const tempRoot = fs.realpathSync(tmpdir());
  const home = fs.mkdtempSync(path.join(tempRoot, "ait-package-build-"));
  const cacheDir = path.join(home, "cache");
  const env = isolatedGitEnvironment(home);
  const npmSettings = new Set(["npm_config_cache", "npm_config_userconfig", "npm_config_globalconfig", "npm_config_prefix"]);
  for (const name of Object.keys(env)) {
    if (npmSettings.has(name.toLowerCase())) delete env[name];
  }
  Object.assign(env, {
    npm_config_cache: cacheDir,
    npm_config_userconfig: path.join(home, "user.npmrc"),
    npm_config_globalconfig: path.join(home, "global.npmrc"),
    GIT_CONFIG_SYSTEM: path.join(home, "gitconfig"),
  });
  const runNpm = promisify(execFile);
  const offlineFlags = ["--offline", "--no-audit", "--no-fund", "--no-update-notifier"];
  let contents: string | undefined;
  let published = false;
  try {
    contents = fs.mkdtempSync(path.join(directory, "build-"));
    const installation = path.join(contents, "install");
    fs.mkdirSync(installation);
    fs.writeFileSync(path.join(installation, "package.json"), '{"private":true,"type":"module"}\n');
    const { stdout } = await runNpm(
      process.execPath, [npm, ...offlineFlags, "pack", "--ignore-scripts", "--json", "--pack-destination", contents],
      { cwd: projectRoot, env, encoding: "utf8", windowsHide: true },
    );
    const packs = JSON.parse(stdout) as PackagePack[];
    const pack = packs[0];
    assert(packs.length === 1 && pack, `Expected one packed npm package from ${projectRoot}`);
    verifyPackIdentity(pack, manifest);
    const tarball = path.join(contents, pack.filename);
    await prepareOfflineNpmInstall({ projectRoot, cacheDir, consumer: { directory: installation, tarball } });
    await runNpm(process.execPath, [npm, ...offlineFlags, "install", tarball], {
      cwd: installation, env, encoding: "utf8", windowsHide: true,
    });

    const modules = path.join(installation, "node_modules");
    const packageRoot = path.join(modules, manifest.name);
    visitPackageTree(modules, (file, stat) => fs.chmodSync(file, stat.mode & ~0o222));
    fs.chmodSync(tarball, fs.lstatSync(tarball).mode & ~0o222);
    const record: RoundPackage = { roundId, version: manifest.version, buildFingerprint: fingerprint, tarball, packageRoot, pack };
    verifyRoundPackage(record, verification);

    const ready = path.join(contents, "package.json");
    // The default marker must stay replaceable on Windows.
    fs.writeFileSync(ready, JSON.stringify(record) + "\n", { mode: explicit ? 0o444 : 0o644 });
    fs.renameSync(ready, readyFile);
    published = true;
    if (!explicit) {
      const current = path.basename(contents);
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        if (entry.name !== current && entry.isDirectory() && PACKAGE_BUILD_NAME.test(entry.name)) {
          removePackageBuild(directory, entry.name);
        }
      }
    }
  } finally {
    try {
      if (!published && contents !== undefined) removePackageBuild(directory, path.basename(contents));
    } finally {
      if (path.dirname(fs.realpathSync(home)) === tempRoot && path.basename(home).startsWith("ait-package-build-")) {
        fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 });
      }
    }
  }
}

const entry = process.argv[1];
if (process.argv[2] === "prepare-round-package" && entry && path.extname(entry) === ".js" &&
    path.relative(fileURLToPath(import.meta.url), entry) === "") {
  prepareRoundPackage(process.cwd()).catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
}
