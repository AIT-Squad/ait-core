import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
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
