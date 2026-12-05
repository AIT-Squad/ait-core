import { execFile, execFileSync, spawnSync } from "node:child_process";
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
