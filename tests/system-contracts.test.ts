// [FSD]-ait_core:TEST: installed contracts and Python-project takeover.
// The deterministic host generator verifies bytes and provenance, not LLM quality.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parse, stringify } from "yaml";
import type { CoreResult, GraphChanges } from "../src/api/types.js";
import { parseSpecDocument, readChunk } from "../src/doc-model/chunk-parser.js";
import { encodeIndexedGraph, hashSnapshot, SpecsValidationPolicySchema, type Specs } from "../src/doc-model/schemas.js";
import { resolveProjectRoot } from "../src/foundation/root.js";
import { validateSpec } from "../src/new-model/validator.js";
import { issueGenerationToken } from "../src/orchestration/generation-receipts.js";
import { writeOrdinaryProjectSeed } from "./fixtures/lifecycle.js";

type Data = Record<string, any>;
type Entry = "dispatch" | "bin" | "wrapper";
type Snapshot = Map<string, Buffer>;
interface Run { status: number; stdout: string; stderr: string }
interface Envelope { ok: boolean; data?: Data; code?: string; error?: string; presentation?: Data; details?: Data }
interface Delivery {
  bundle_path: string; sha256: string; bytes: number; version: string;
  target_file: string; tdd_root: string; source_file: string; generation_token: string;
}
interface Feature { cwd: string; version: string; prd: string; fsd: string; entry?: Entry }
interface GitState { head: string; status: string; refs: string; tracked: string[] }
interface HistoricalAnchor { version: string; docs: string; host: string | null }
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// A real project's configured acceptance can build and run its entire own suite.
const TIMEOUT = 3_600_000;
const Q06_TAKEOVER_TIMEOUT = 7_200_000;
const TARGET = "system-contract-output.cjs";
const TDD = "[TDD]-system-contract";
const CHILD_FSD = "[FSD]-system-contract";
const PUBLIC_FUNCTIONS = ["createCoreApi", "dispatch"];
const CORPORA = (process.env.AIT_CORPUS_DIRS ?? "").split(";").map((item) => item.trim()).filter(Boolean);
const REAL_CORPUS_INPUTS = process.env.AIT_REAL_CORPUS_INPUTS?.trim() || "";
const REAL_CORPUS_CONTINUATION = process.env.AIT_REAL_CORPUS_CONTINUATION?.trim() || "";
const SPEC_CANDIDATE_INPUTS = process.env.AIT_SPEC_CANDIDATE_INPUTS?.trim() || "";
let suiteDir: string;
let consumer: string;
let bin: string;
let apiRunner: string;
let fixture: string;
const deliveries = new Set<string>();
const sourceArtifacts: Map<string, Snapshot> = new Map();
const sourceDependencies: Map<string, Snapshot> = new Map();
const acceptanceProjects = new Set<string>();
const originalAcceptance = new Map<string, string | null>();
let suitePromise: Promise<void> | undefined;
let legacyFixturePromise: Promise<void> | undefined;
let hadFailure = false;
let retainContinuationSuite = false;
const environmentKeys = ["HOME", "USERPROFILE", "XDG_CONFIG_HOME", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_COUNT", "GIT_TERMINAL_PROMPT", "GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_COMMON_DIR", "GIT_NAMESPACE", "GIT_CONFIG", "GIT_CONFIG_PARAMETERS", "GIT_TEMPLATE_DIR", "GIT_AUTHOR_DATE", "GIT_COMMITTER_DATE", "npm_config_cache"];
const originalEnvironment = new Map(environmentKeys.map((key) => [key, process.env[key]]));
afterEach((context) => {
  if (context.task.result?.state === "fail") hadFailure = true;
});

function write(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, "utf8");
}
function requireCurrentProductionBuild(repo: string): string[] {
  const artifacts: string[] = [];
  const sourceRoot = path.join(repo, "src");
  const sources: string[] = [];
  function visit(directory: string): void {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) visit(file);
      else if (entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts")) sources.push(file);
    }
  }
  visit(sourceRoot);
  if (sources.length === 0) throw new Error("No TypeScript production sources found; run npm run build before the installed contract suite.");
  for (const source of sources) {
    const sourceStat = fs.statSync(source);
    const stem = path.relative(sourceRoot, source).slice(0, -3);
    for (const extension of [".js", ".d.ts"]) {
      const output = path.join(repo, "dist", "src", stem + extension);
      const built = fs.statSync(output, { throwIfNoEntry: false });
      const reason = built === undefined || !built.isFile() ? "missing"
        : built.size === 0 ? "empty"
          : built.mtimeMs < sourceStat.mtimeMs ? "older than its source" : null;
      if (reason !== null) {
        throw new Error(`Production build output is ${reason}: ${output} (source: ${source}). Run npm run build before the installed contract suite.`);
      }
      artifacts.push(path.relative(repo, output).split(path.sep).join("/"));
    }
  }
  return artifacts.sort();
}
interface RoundPackage {
  roundId: string;
  version: string;
  buildFingerprint: string;
  tarball: string;
  packageRoot: string;
  pack: { filename: string; version: string; integrity: string; files: { path: string }[] };
}

function installedRoundPackage(): RoundPackage {
  const round = process.env.AIT_ACCEPTANCE_ROUND_ID;
  const directory = process.env.AIT_ACCEPTANCE_PACKAGE_DIR;
  if ((round !== undefined || directory !== undefined) && (!round || !directory || !path.isAbsolute(directory))) {
    throw new Error("Provide both AIT_ACCEPTANCE_ROUND_ID and an absolute AIT_ACCEPTANCE_PACKAGE_DIR");
  }
  const readyFile = path.join(directory ?? path.join(REPO, "dist", ".ait-acceptance-package"), "package.json");
  if (!fs.existsSync(readyFile)) throw new Error(`Build-backed quality-dependency_lock_tests must publish the acceptance package first: ${readyFile}`);
  const prepared = JSON.parse(fs.readFileSync(readyFile, "utf8")) as RoundPackage;
  const wanted = JSON.parse(fs.readFileSync(path.join(REPO, "package.json"), "utf8"));
  const fingerprint = (root: string, artifacts: string[]): string => {
    const digest = createHash("sha256");
    for (const file of artifacts) {
      const bytes = fs.readFileSync(path.join(root, file));
      digest.update(JSON.stringify([file, bytes.length])).update(bytes);
    }
    return digest.digest("hex");
  };
  const artifacts = requireCurrentProductionBuild(REPO);
  expect(prepared.roundId).toMatch(/\S/u);
  if (round !== undefined) expect(prepared.roundId).toBe(round);
  const fixture = fs.realpathSync(path.dirname(readyFile));
  for (const artifact of [prepared.tarball, prepared.packageRoot]) {
    const relative = path.relative(fixture, unlinkedPath(artifact));
    expect(relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative), artifact).toBe(true);
  }
  expect(path.basename(prepared.tarball)).toBe(prepared.pack.filename);
  expect(path.basename(prepared.packageRoot)).toBe(wanted.name);
  const installed = JSON.parse(fs.readFileSync(path.join(prepared.packageRoot, "package.json"), "utf8"));
  expect(installed).toMatchObject({ name: wanted.name, version: wanted.version, dependencies: wanted.dependencies });
  expect(prepared.version).toBe(wanted.version);
  expect(prepared.pack.version).toBe(wanted.version);
  expect(prepared.pack.integrity).toBe(`sha512-${createHash("sha512").update(fs.readFileSync(prepared.tarball)).digest("base64")}`);
  expect(fingerprint(REPO, artifacts)).toBe(prepared.buildFingerprint);
  expect(fingerprint(prepared.packageRoot, artifacts)).toBe(prepared.buildFingerprint);
  return prepared;
}

function linkRoundPackage(directory: string, prepared: RoundPackage): void {
  const modules = path.dirname(prepared.packageRoot);
  fs.symlinkSync(modules, path.join(directory, "node_modules"), process.platform === "win32" ? "junction" : "dir");
}

function yaml(file: string): Data { return parse(fs.readFileSync(file, "utf8")) as Data; }
function hash(bytes: Buffer): string { return createHash("sha256").update(bytes).digest("hex"); }
function projectDocs(cwd: string): string { return path.join(cwd, "project-docs"); }
function metaFile(cwd: string, version: string): string {
  return path.join(projectDocs(cwd), ".meta", "versions", `${version}.yaml`);
}
function snapshot(directory: string, allowLinks = false): Snapshot {
  const files: Snapshot = new Map();
  function visit(current: string): void {
    if (!fs.existsSync(current)) return;
    for (const entry of fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const file = path.join(current, entry.name);
      if (entry.isSymbolicLink()) {
        if (!allowLinks) throw new Error(`Refusing a fixture link: ${file}`);
        files.set(path.relative(directory, file).replace(/\\/g, "/"), Buffer.from(fs.readlinkSync(file)));
        continue;
      }
      if (entry.isDirectory()) visit(file);
      else files.set(path.relative(directory, file).replace(/\\/g, "/"), fs.readFileSync(file));
    }
  }
  visit(directory);
  return files;
}
function managed(cwd: string): Snapshot {
  const result: Snapshot = new Map();
  for (const name of ["docs", ".meta", "versions"]) {
    for (const [file, bytes] of snapshot(path.join(projectDocs(cwd), name))) result.set(`${name}/${file}`, bytes);
  }
  return result;
}
function expectPreserved(before: Snapshot, after: Snapshot): void {
  for (const [file, bytes] of before) expect(after.get(file)?.equals(bytes), `Changed bytes: ${file}`).toBe(true);
}
function expectSame(before: Snapshot, after: Snapshot): void {
  expect([...after.keys()].sort()).toEqual([...before.keys()].sort());
  expectPreserved(before, after);
}
function baseline(cwd: string): Snapshot {
  return new Map([...managed(cwd)].filter(([file]) => file.startsWith("docs/") ||
    [".meta/chunks-index.yaml", ".meta/specgraph.yaml"].includes(file)));
}
function caseDir(): string { return fs.mkdtempSync(path.join(suiteDir, "case-")); }
function ordinaryProject(): string {
  const cwd = caseDir();
  writeOrdinaryProjectSeed(cwd);
  return cwd;
}
function owned(file: string): string {
  const resolved = path.resolve(file);
  const relative = path.relative(fs.realpathSync(suiteDir), resolved);
  if (relative === "" || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error(`Refusing an operation outside the test-owned copy: ${resolved}`);
  }
  return resolved;
}
function unlinkedPath(file: string): string {
  const resolved = path.resolve(file);
  let current = path.parse(resolved).root;
  for (const component of resolved.slice(current.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, component);
    if (fs.lstatSync(current).isSymbolicLink()) throw new Error(`Refusing a fixture link: ${current}`);
  }
  return resolved;
}
function regularTree(directory: string, dependencies = false): void {
  if (fs.lstatSync(directory).isSymbolicLink()) throw new Error(`Refusing a fixture link: ${directory}`);
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isSymbolicLink()) throw new Error(`Refusing a fixture link: ${file}`);
    if (entry.isDirectory()) {
      if (dependencies && [".git", "project-docs"].includes(entry.name)) {
        throw new Error(`Refusing an embedded workspace in acceptance dependencies: ${file}`);
      }
      regularTree(file, dependencies);
    }
    else if (!entry.isFile()) throw new Error(`Not a regular fixture file: ${file}`);
  }
}
function copyAcceptanceDependencies(source: string, cwd: string): void {
  const modules = path.join(source, "node_modules");
  const manifest = JSON.parse(fs.readFileSync(path.join(cwd, "package.json"), "utf8")) as Data;
  const required = Object.keys({ ...manifest.dependencies, ...manifest.devDependencies });
  if (!fs.existsSync(modules)) {
    if (required.length > 0) throw new Error(`Original acceptance dependencies are missing: ${required.join(", ")} in ${modules}`);
    return;
  }
  unlinkedPath(modules);
  regularTree(modules, true);
  for (const name of required) {
    const dependency = path.resolve(modules, name);
    const relative = path.relative(modules, dependency);
    if (relative === "" || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      throw new Error(`Acceptance dependency escapes node_modules: ${name}`);
    }
    if (!fs.existsSync(dependency)) throw new Error(`Original acceptance dependency is missing: ${name} at ${dependency}`);
    unlinkedPath(dependency);
  }
  const before = snapshot(modules);
  sourceDependencies.set(modules, before);
  const destination = path.join(owned(cwd), "node_modules");
  unlinkedPath(cwd);
  expect(fs.lstatSync(destination, { throwIfNoEntry: false }), "Acceptance dependencies must be an independent new copy").toBeUndefined();
  fs.cpSync(modules, destination, {
    recursive: true, dereference: false, force: false, errorOnExist: true,
    filter: (file) => {
      const stat = fs.lstatSync(file);
      if (stat.isSymbolicLink()) throw new Error(`Refusing a fixture link: ${file}`);
      if (stat.isDirectory() && [".git", "project-docs"].includes(path.basename(file))) {
        throw new Error(`Refusing an embedded workspace in acceptance dependencies: ${file}`);
      }
      return true;
    },
  });
  regularTree(destination, true);
  expectSame(before, snapshot(destination));
  expectSame(before, snapshot(modules));
  console.info(`[system-contracts] copied ${before.size} original dependency files with identical bytes into independent ${destination}; source=${modules}`);
}
function effectiveConfig(cwd: string): Data {
  const directory = path.join(projectDocs(cwd), ".meta");
  const local = path.join(directory, "config.local.yaml");
  return { ...yaml(path.join(directory, "config.yaml")), ...(fs.existsSync(local) ? yaml(local) : {}) };
}
function acceptanceCommand(cwd: string): string | null {
  for (const name of ["config.local.yaml", "config.yaml"]) {
    const file = path.join(projectDocs(cwd), ".meta", name);
    if (!fs.existsSync(file)) continue;
    const layer = yaml(file);
    for (const key of ["acceptance_command", "acceptanceCommand"]) {
      if (typeof layer[key] === "string" && layer[key].trim() !== "") return layer[key] as string;
    }
  }
  return null;
}
function cloneDocs(source: string): string {
  const cwd = caseDir();
  // Existing wrappers are copied as data, then refreshed before they can run.
  for (const name of ["docs", ".meta", "versions", ".ait"]) {
    const directory = path.join(source, name);
    snapshot(directory); // Reject links before copying or invoking any command.
    if (fs.existsSync(directory)) fs.cpSync(directory, path.join(projectDocs(cwd), name), { recursive: true });
  }
  for (const target of corpusTargets(source)) copyArtifact(path.dirname(source), cwd, target);
  return cwd;
}
function cloneFixture(): string { return cloneDocs(projectDocs(fixture)); }

function corpusTargets(sourceDocs: string): string[] {
  const index = yaml(path.join(sourceDocs, ".meta", "chunks-index.yaml"));
  const targets = new Set<string>();
  for (const entry of index.chunks as Data[]) {
    if (!String(entry.id).startsWith("[TDD]-")) continue;
    const file = path.join(sourceDocs, "docs", String(entry.file).replace(/\.md$/, "") + ".md");
    const declaration = /^\s*target_file:[^\r\n]*/m.exec(fs.readFileSync(file, "utf8"));
    expect(declaration, `Missing target_file in ${file}`).not.toBeNull();
    const value = parse(declaration![0]) as Data;
    expect(value.target_file).toBeTypeOf("string");
    targets.add(value.target_file as string);
  }
  return [...targets].sort();
}
function copyArtifact(source: string, destination: string, relative: string): boolean {
  const original = path.resolve(source, relative);
  const local = path.relative(source, original);
  expect(local !== ".." && !local.startsWith(`..${path.sep}`) && !path.isAbsolute(local), relative).toBe(true);
  if (!fs.existsSync(original)) return false; // Preserve real missing-file failures.
  let parent = original;
  while (parent !== source) {
    expect(fs.lstatSync(parent).isSymbolicLink(), `Refusing a fixture link: ${parent}`).toBe(false);
    parent = path.dirname(parent);
  }
  expect(fs.lstatSync(original).isFile(), `Fixture must be a regular file: ${original}`).toBe(true);
  const real = path.relative(fs.realpathSync(source), fs.realpathSync(original));
  expect(real !== ".." && !real.startsWith(`..${path.sep}`) && !path.isAbsolute(real), original).toBe(true);
  const copied = path.join(destination, local);
  fs.mkdirSync(path.dirname(copied), { recursive: true });
  fs.copyFileSync(original, copied);
  const originals = sourceArtifacts.get(source) ?? new Map<string, Buffer>();
  originals.set(local, fs.readFileSync(original));
  sourceArtifacts.set(source, originals);
  return true;
}
async function git(cwd: string, args: string[]): Promise<string> {
  if (["init", "add", "commit", "rm", "reset", "checkout", "restore", "clean", "tag"].includes(args.find((item) => !item.startsWith("--")) ?? "")) owned(cwd);
  const result = await run("git", ["-c", "core.fsmonitor=false", ...args], cwd);
  expect(result.status, `git ${args.join(" ")} in ${cwd}: ${result.stderr}`).toBe(0);
  return result.stdout;
}
async function tracking(cwd: string): Promise<string[]> {
  return (await git(cwd, ["ls-files", "-z", "--"])).split("\0").filter(Boolean).sort();
}
async function gitEvidence(cwd: string, label: string): Promise<GitState> {
  const head = (await git(cwd, ["rev-parse", "HEAD"])).trim();
  const status = await git(cwd, ["status", "--porcelain=v1", "--untracked-files=all"]);
  const eol = await run("git", ["config", "--get", "core.autocrlf"], cwd);
  expect([0, 1]).toContain(eol.status);
  console.info(`[system-contracts] ${label}: HEAD=${head}; clean=${status.trim() === ""}; core.autocrlf=${eol.stdout.trim() || "unset"}; status=${JSON.stringify(status)}`);
  return { head, status, refs: await git(cwd, ["show-ref", "--head"]), tracked: await tracking(cwd) };
}
async function seedGit(cwd: string, tracked: string[], copied: string[], host: boolean): Promise<void> {
  await git(cwd, ["init", "--quiet"]);
  // Avoid checkout newline conversion; historical assertions still compare exact bytes.
  await git(cwd, ["config", "core.autocrlf", "false"]);
  const index = new Set(tracked);
  const ignored = copied.filter((file) => !index.has(file))
    .map((file) => "/" + file.replace(/[\\*?\[\]#! ]/g, "\\$&"));
  ignored.push(...(host ? ["/project-docs/"] : ["/.ait/", "/.meta/config.local.yaml"]));
  write(path.join(cwd, ".git", "info", "exclude"), ignored.join("\n") + "\n");
  if (tracked.length > 0) {
    const list = path.join(caseDir(), "tracked-paths");
    fs.writeFileSync(list, tracked.join("\0") + "\0");
    await git(cwd, ["--literal-pathspecs", "add", "--force", `--pathspec-from-file=${list}`, "--pathspec-file-nul"]);
  }
  await git(cwd, ["commit", "--quiet", "--allow-empty", "-m", "Copy corpus worktree and original tracking scope"]);
  expect(await tracking(cwd)).toEqual(tracked);
  expect((await gitEvidence(cwd, "copied repository")).status).toBe("");
}
async function copyRepository(source: string, destination: string): Promise<void> {
  owned(destination);
  const original = path.join(source, ".git");
  expect(fs.existsSync(original), `Real history is required: ${original}`).toBe(true);
  expect(fs.lstatSync(original).isDirectory() && !fs.lstatSync(original).isSymbolicLink(),
    `Linked worktrees and external gitdirs cannot be copied safely: ${original}`).toBe(true);
  regularTree(original);
  for (const name of ["commondir", "objects/info/alternates", "objects/info/http-alternates"]) {
    const file = path.join(original, name);
    expect(!fs.existsSync(file) || fs.readFileSync(file, "utf8").trim() === "",
      `External Git storage must be isolated before takeover: ${file}`).toBe(true);
  }
  const config = await run("git", ["config", "--local", "--get-regexp", "^(core\\.worktree|include.*\\.path|extensions\\.worktreeconfig)$"], source);
  expect(config.status, `Unsafe Git worktree/include configuration in ${source}: ${config.stdout}${config.stderr}`).toBe(1);
  const sourceState = await gitEvidence(source, "original read-only repository");
  const objects = await git(source, ["cat-file", "--batch-all-objects", "--batch-check=%(objectname)"]);
  fs.cpSync(original, path.join(destination, ".git"), { recursive: true });
  // Disable copied hooks before any command runs in the copy. Do not change global Git configuration.
  const hooks = path.join(suiteDir, "disabled-hooks");
  fs.mkdirSync(hooks, { recursive: true });
  fs.appendFileSync(path.join(destination, ".git", "config"), `\n[core]\n\thooksPath = "${hooks.replace(/\\/g, "/")}"\n\tfsmonitor = false\n`);
  expect((await git(destination, ["config", "core.hooksPath"])).trim()).toBe(hooks.replace(/\\/g, "/"));
  const copiedState = await gitEvidence(destination, "copied original Git history");
  expect(copiedState.head).toBe(sourceState.head);
  expect(copiedState.refs).toBe(sourceState.refs);
  expect(copiedState.tracked).toEqual(sourceState.tracked);
  expect(await git(destination, ["cat-file", "--batch-all-objects", "--batch-check=%(objectname)"])).toBe(objects);
}
async function cloneTakeover(sourceDocs: string): Promise<string> {
  const cwd = cloneDocs(sourceDocs);
  const source = path.dirname(sourceDocs);
  const hostTracked = await tracking(source);
  const docsTracked = await tracking(sourceDocs);
  for (const [from, to, tracked] of [[source, cwd, hostTracked], [sourceDocs, projectDocs(cwd), docsTracked]] as const) {
    const worktreeArgs = ["ls-files", "--others", "--exclude-standard", "-z", "--"];
    const untracked = (await git(from, worktreeArgs)).split("\0").filter(Boolean).sort();
    const sourceIndex = path.join(from, ".git", "index"), copiedIndex = path.join(to, ".git", "index");
    const index = fs.existsSync(sourceIndex) ? fs.readFileSync(sourceIndex) : null;
    for (const file of tracked) expect(copyArtifact(from, to, file), `Tracked source missing: ${from}/${file}`).toBe(true);
    for (const file of untracked) {
      expect(file.endsWith("/") || file.split("/").some((component) => [".git", "node_modules"].includes(component.toLowerCase())),
        `Untracked source must be a regular fixture file outside Git and dependency storage: ${file}`).toBe(false);
      expect(copyArtifact(from, to, file), `Untracked source missing: ${from}/${file}`).toBe(true);
      expect(fs.readFileSync(path.join(to, file)).equals(fs.readFileSync(path.join(from, file))), `Changed copied bytes: ${file}`).toBe(true);
    }
    await copyRepository(from, to);
    expect(fs.existsSync(copiedIndex) ? fs.readFileSync(copiedIndex) : null).toEqual(index);
    expect(fs.existsSync(sourceIndex) ? fs.readFileSync(sourceIndex) : null).toEqual(index);
    expect((await git(to, worktreeArgs)).split("\0").filter(Boolean).sort()).toEqual(untracked);
  }
  acceptanceProjects.add(path.resolve(cwd));
  originalAcceptance.set(cwd, acceptanceCommand(cwd));
  return cwd;
}
function wrapperPath(cwd: string): string {
  return path.join(projectDocs(cwd), ".ait", process.platform === "win32" ? "ait-cli.cmd" : "ait-cli");
}
async function runWrapper(cwd: string, argv: string[]): Promise<Run> {
  const wrapper = wrapperPath(cwd);
  expect(fs.statSync(wrapper).isFile()).toBe(true);
  if (process.platform !== "win32") return run(wrapper, argv, cwd);
  // These tests use content files and an acceptance script, so no shell source is an argument.
  for (const value of [wrapper, ...argv]) expect(value).not.toMatch(/["\r\n%]/);
  const quoted = [wrapper, ...argv].map((value) => `"${value}"`).join(" ");
  return run(process.env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", `"${quoted}"`], cwd, TIMEOUT, true);
}
async function refreshInstalledWrapper(cwd: string): Promise<void> {
  const before = managed(cwd);
  const docs = owned(projectDocs(owned(cwd))), admin = path.join(docs, ".git");
  unlinkedPath(docs);
  const adminStat = fs.lstatSync(admin, { throwIfNoEntry: false });
  if (adminStat === undefined) {
    // cloneDocs copies historical data, not Git storage. Prepare only this
    // independent fixture; an existing or damaged admin is never repaired.
    const copiedBytes = snapshot(docs), copied = [...copiedBytes.keys()].sort();
    const rejectNestedGit = (directory: string): void => {
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        if (entry.name.toLowerCase() === ".git") throw new Error(`Refusing nested Git storage in a document fixture: ${path.join(directory, entry.name)}`);
        if (entry.isDirectory()) rejectNestedGit(path.join(directory, entry.name));
      }
    };
    rejectNestedGit(docs);
    const tracked = copied.filter((file) => !file.startsWith(".ait/") && file !== ".meta/config.local.yaml");
    await seedGit(docs, tracked, copied, false);
    expectSame(copiedBytes, new Map([...snapshot(docs)].filter(([file]) => !file.startsWith(".git/"))));
    expectSame(before, managed(cwd));
  } else {
    expect(adminStat.isDirectory() && !adminStat.isSymbolicLink(), "Existing fixture Git storage must be its own real directory").toBe(true);
  }
  expect(path.resolve((await git(docs, ["rev-parse", "--show-toplevel"])).trim())).toBe(docs);
  expect(path.resolve((await git(docs, ["rev-parse", "--absolute-git-dir"])).trim())).toBe(admin);
  await ok(cwd, ["init", "--refresh-wrapper"], "bin");
  expectSame(before, managed(cwd));
  const wrapper = fs.readFileSync(wrapperPath(cwd));
  expect(wrapper.toString("utf8")).toContain(process.execPath);
  expect(wrapper.toString("utf8")).toContain(bin);
  await ok(cwd, ["--version"], "wrapper");
  await rejectWithoutWrites(cwd, ["unknown-command"], "USAGE_ERROR", "wrapper");
  await ok(cwd, ["init", "--refresh-wrapper"], "wrapper");
  expect(fs.readFileSync(wrapperPath(cwd)).equals(wrapper)).toBe(true);
  expectSame(before, managed(cwd));
  console.info(`[system-contracts] actual project wrapper: ${wrapperPath(cwd)}; installed bin=${bin}; single JSON and nonzero error verified; receipt registration uses codegen receipt`);
}

function run(executable: string, args: string[], cwd: string, timeout = TIMEOUT, verbatim = false, input?: string): Promise<Run> {
  return new Promise((resolve, reject) => {
    const env: NodeJS.ProcessEnv = { ...process.env, GIT_OPTIONAL_LOCKS: "0",
      PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH ?? ""}`,
      GIT_AUTHOR_NAME: "AIT contract tests", GIT_AUTHOR_EMAIL: "ait-tests@example.invalid",
      GIT_COMMITTER_NAME: "AIT contract tests", GIT_COMMITTER_EMAIL: "ait-tests@example.invalid" };
    for (const name of Object.keys(env)) {
      if (/^GIT_(DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|CONFIG_PARAMETERS|CONFIG_(KEY|VALUE)_\d+)$/.test(name)) delete env[name];
    }
    // Only takeover children lose the corpus list. Their acceptance may invoke this
    // very suite, which must still run its built-in case without recursive takeover.
    if (acceptanceProjects.has(path.resolve(cwd))) {
      delete env.AIT_CORPUS_DIRS;
      delete env.AIT_REAL_CORPUS_INPUTS;
      delete env.AIT_REAL_CORPUS_CONTINUATION;
      delete env.AIT_SPEC_CANDIDATE_INPUTS;
      delete env.AIT_ACCEPTANCE_ROUND_ID;
      delete env.AIT_ACCEPTANCE_PACKAGE_DIR;
      const scripts = path.join(cwd, ".venv", process.platform === "win32" ? "Scripts" : "bin");
      if (fs.existsSync(scripts)) env.PATH = `${scripts}${path.delimiter}${env.PATH ?? ""}`;
    }
    const options = { cwd, windowsHide: true, windowsVerbatimArguments: verbatim, env };
    const child = input === undefined
      ? spawn(executable, args, { ...options, stdio: ["ignore", "pipe", "pipe"] })
      : spawn(executable, args, { ...options, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (text: string) => { stdout += text; });
    child.stderr.on("data", (text: string) => { stderr += text; });
    let timedOut = false; let failure: Error | undefined;
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, timeout);
    const onError = (error: Error): void => { failure = error; };
    child.once("error", onError);
    if (input !== undefined) {
      child.stdin!.once("error", onError);
      child.stdin!.end(input);
    }
    child.once("close", (status) => {
      clearTimeout(timer); child.removeListener("error", onError);
      if (timedOut) reject(new Error(`Timed out after ${timeout}ms: ${executable} ${args.join(" ")}\n${stderr}`));
      else if (failure !== undefined) reject(failure); else resolve({ status: status ?? -1, stdout, stderr });
    });
  });
}
function progressOnly(stderr: string): void {
  for (const line of stderr.trim().split(/\r?\n/).filter(Boolean)) {
    const event = JSON.parse(line) as Data;
    expect(Object.keys(event).sort()).toEqual(["operation", "operationId", "stage", "status"]);
    expect(event.operation).toBeTypeOf("string");
    expect(event.operationId).toBeTypeOf("string");
    expect(["read", "validate", "assemble", "write_bundle", "register_delivery", "acceptance", "git", "persist"]).toContain(event.stage);
    expect(["started", "completed", "failed"]).toContain(event.status);
    noAdvice(event);
  }
}
function oneJson(result: Run, allowProgress = false): Data {
  if (allowProgress) progressOnly(result.stderr);
  else expect(result.stderr, result.stdout).toBe("");
  const lines = result.stdout.trim().split(/\r?\n/);
  expect(lines, result.stdout).toHaveLength(1);
  return JSON.parse(lines[0]!) as Data;
}
function noAdvice(value: unknown): void {
  if (value === null || typeof value !== "object") return;
  for (const [key, child] of Object.entries(value)) {
    expect(["next_action", "next_call", "required_next_call"], `Unexpected orchestration field: ${key}`).not.toContain(key);
    noAdvice(child);
  }
}
function failureEnvelope(value: Envelope): void {
  expect(value.ok).toBe(false);
  expect(Object.keys(value).sort()).toEqual(value.details === undefined ? ["code", "error", "ok"] : ["code", "details", "error", "ok"]);
  expect(value.code).toBeTypeOf("string");
  expect(value.error).toBeTypeOf("string");
  if (value.code === "TRANSPORT_RESULT_UNKNOWN") expect(value).not.toHaveProperty("details");
  if (value.details !== undefined) {
    expect(Object.keys(value.details).sort()).toEqual(["effect", "issues", "retryable"]);
    expect(["none", "rolled_back", "partial"]).toContain(value.details.effect);
    expect(value.details.retryable).toBeTypeOf("boolean");
    expect(Array.isArray(value.details.issues)).toBe(true);
    for (const issue of value.details.issues as Data[]) {
      expect(issue.code).toBeTypeOf("string"); expect(issue.message).toBeTypeOf("string");
      expect(Object.keys(issue).every((key) => ["code", "message", "chunk_id", "file"].includes(key))).toBe(true);
      for (const key of ["chunk_id", "file"]) if (Object.hasOwn(issue, key)) expect(issue[key]).toBeTypeOf("string");
    }
  }
}
async function command(cwd: string, argv: string[], entry: Entry = "dispatch"): Promise<Envelope> {
  const result = entry === "wrapper" ? await runWrapper(cwd, argv) : entry === "bin"
    ? await run(process.execPath, [bin, ...argv], cwd)
    : await run(process.execPath, [apiRunner, "dispatch", JSON.stringify(argv)], cwd);
  const value = oneJson(result, entry !== "dispatch") as unknown as Envelope;
  if (entry === "dispatch") expect(result.stderr).toBe("");
  noAdvice(value);
  expect(result.status, `${argv.join(" ")}\n${result.stdout}`).toBe(value.ok ? 0 : 1);
  if (value.ok) {
    expect(Object.keys(value).sort()).toEqual(value.presentation === undefined ? ["data", "ok"] : ["data", "ok", "presentation"]);
  } else {
    failureEnvelope(value);
  }
  return value;
}
async function ok(cwd: string, argv: string[], entry: Entry = "dispatch"): Promise<Data> {
  const result = await command(cwd, argv, entry);
  expect(result.ok, `${argv.join(" ")}: ${JSON.stringify(result)}`).toBe(true);
  return result.data!;
}
async function coreCall(cwd: string, name: string, input: unknown = null): Promise<Data> {
  const result = await run(process.execPath, [apiRunner, name, JSON.stringify(input)], cwd);
  const value = oneJson(result);
  expect(result.stderr, result.stdout).toBe("");
  expect(result.status, result.stdout).toBe(value.ok ? 0 : 1);
  if (value.ok) expect(Object.keys(value).sort()).toEqual(["data", "ok"]);
  else failureEnvelope(value as unknown as Envelope);
  noAdvice(value);
  return value;
}
async function coreOk(cwd: string, name: string, input: unknown = null): Promise<Data> {
  const result = await coreCall(cwd, name, input);
  expect(result.ok, `${name}: ${JSON.stringify(result)}`).toBe(true);
  return result.data as Data;
}
async function rejectWithoutWrites(cwd: string, argv: string[], code: string, entry: Entry): Promise<void> {
  const before = managed(cwd);
  expect(await command(cwd, argv, entry)).toMatchObject({ ok: false, code });
  expectSame(before, managed(cwd));
}
async function create(cwd: string, argv: string[], content: string, entry: Entry = "dispatch"): Promise<Data> {
  const before = managed(cwd);
  const discussion = await ok(cwd, argv, entry);
  expect(discussion.mode).toBe("discussion-context");
  expect(discussion.context_token).toMatch(/^ctx-v1\./);
  expect(discussion.background).toBeTypeOf("string");
  noAdvice(discussion);
  expectSame(before, managed(cwd));
  // File input keeps multiline content out of cmd.exe argument parsing.
  const contentFile = path.join(caseDir(), "content.md");
  if (entry === "wrapper") write(contentFile, content);
  const written = await ok(cwd, [...argv, entry === "wrapper" ? "--content-file" : "--content",
    entry === "wrapper" ? contentFile : content, "--context-token", discussion.context_token], entry);
  expect(written.mode).toBe("written");
  noAdvice(written);
  return written;
}
function chunk(id: string, body: string): string { return `<!-- @id:${id} -->\n## ${id}\n\n${body}\n`; }
function requirement(id: string): string {
  return chunk(id, "**用户故事:** 作为接管者，我希望验证生成的制品。\n\n### 验收标准\n1. 制品输出 SYSTEM_CONTRACT_VALUE=42，并记录 TDD 来源。");
}
function fsdSplit(id: string, prd: string): string {
  return chunk(id, `提供值 42 的可执行制品。\n\n\`\`\`yaml\nderives:\n  - '${prd}'\n\`\`\``);
}
function tddContent(id = TDD, target = TARGET): string {
  return chunk(id, `\`\`\`yaml\ntarget_file: ${target}\n\`\`\`\n\nSYSTEM_CONTRACT_VALUE=42\n生成 CommonJS 模块，导出 value=42 与 source=${id}。`);
}
async function startFeature(cwd: string, entry?: Entry): Promise<Feature> {
  const graph = await ok(cwd, ["specgraph", "export"], entry);
  const nodes = new Map<string, Data>((graph.specs as Data[]).map((node) => [node.uri as string, node]));
  const roots = (graph.specs as Data[]).filter((node) => node.type === "prd" && !node.chunk_id.includes(":"));
  expect(roots.length, "Python fixture must contain a PRD root").toBeGreaterThan(0);
  const prd = roots[0]!;
  const links = (graph.edges as Data[]).filter((edge) => edge.rel === "derives" && edge.src === prd.uri);
  expect(links, "The existing PRD must retain exactly one FSD root").toHaveLength(1);
  const fsd = nodes.get(links[0]!.dst)!;
  expect(fsd.type).toBe("fsd");
  expect(fsd.chunk_id).not.toContain(":");
  const versions = fs.readdirSync(path.join(projectDocs(cwd), ".meta", "versions"));
  const major = Math.max(0, ...versions.map((name) => Number(/^v(\d+)\./.exec(name)?.[1] ?? 0))) + 1;
  const version = `v${major}.0`;
  const created = await ok(cwd, ["version", "create", version], entry ?? "bin");
  expect(created.version).toBe(version);
  noAdvice(created);
  const feature: Feature = { cwd, version, prd: prd.chunk_id as string, fsd: fsd.chunk_id as string,
    ...(entry === undefined ? {} : { entry }) };
  await create(cwd, ["prd", "create", `${feature.prd}:system_contract`], requirement(`${feature.prd}:system_contract`), entry);
  await ok(cwd, ["prd", "confirm"], entry ?? "bin");
  return feature;
}
async function writeFeature(feature: Feature): Promise<void> {
  const { cwd, prd, fsd, entry } = feature;
  await create(cwd, ["fsd", "create", `${fsd}:system_contract`], fsdSplit(`${fsd}:system_contract`, `${prd}:system_contract`), entry ?? "bin");
  await create(cwd, ["fsd", "decompose", `${fsd}:system_contract`, CHILD_FSD],
    chunk(CHILD_FSD, "独立制品功能分区。") + "\n" + fsdSplit(`${CHILD_FSD}:implementation`, `${prd}:system_contract`), entry);
  await ok(cwd, ["fsd", "confirm"], entry ?? "bin");
}
async function prepare(cwd: string, entry?: Entry): Promise<Feature> {
  const feature = await startFeature(cwd, entry);
  await writeFeature(feature);
  await create(cwd, ["tdd", "create", TDD, "--parent", `${CHILD_FSD}:implementation`], tddContent(), entry ?? "bin");
  await ok(cwd, ["tdd", "confirm"], entry);
  return feature;
}
async function deliver(feature: Feature, entry: Entry = feature.entry ?? "dispatch", id = TDD): Promise<Delivery> {
  const pointer = await ok(feature.cwd, ["codegen", "prepare", id], entry) as unknown as Delivery;
  expect(pointer.version).toBe(feature.version);
  expect(pointer.tdd_root).toBe(id);
  noAdvice(pointer);
  expect(pointer).not.toHaveProperty("content");
  expect(path.isAbsolute(pointer.bundle_path)).toBe(true);
  const relative = path.relative(feature.cwd, pointer.bundle_path);
  expect(relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)).toBe(true);
  deliveries.add(path.dirname(pointer.bundle_path));
  const bytes = fs.readFileSync(pointer.bundle_path);
  expect(bytes.length).toBe(pointer.bytes);
  expect(hash(bytes)).toBe(pointer.sha256);
  expect(bytes.toString("utf8")).toContain(tddContent(id, pointer.target_file).trim());
  expect(pointer.generation_token).toMatch(/^gen-v1\./);
  return pointer;
}
function generate(cwd: string, delivery: Delivery): void {
  const bytes = fs.readFileSync(delivery.bundle_path);
  expect(hash(bytes)).toBe(delivery.sha256);
  expect(bytes.length).toBe(delivery.bytes);
  const match = /SYSTEM_CONTRACT_VALUE=(\d+)/.exec(bytes.toString("utf8"));
  expect(match).not.toBeNull();
  // The host consumes the delivered requirement and writes an executable artifact.
  write(path.join(cwd, delivery.target_file), `module.exports = ${JSON.stringify({ value: Number(match![1]), source: delivery.tdd_root })};\n`);
}
async function receipt(cwd: string, delivery: Delivery, entry?: Entry): Promise<Data> {
  const value = entry === undefined
    ? await coreOk(cwd, "generation.registerReceipt", { generationToken: delivery.generation_token })
    : await ok(cwd, ["codegen", "receipt", "--generation-token", delivery.generation_token], entry);
  expect(value).toMatchObject({ version: delivery.version, tdd_root: delivery.tdd_root,
    target_file: delivery.target_file, bundle_sha256: delivery.sha256,
    artifact_sha256: hash(fs.readFileSync(path.join(cwd, delivery.target_file))) });
  expect(value.generated_at).toBeTypeOf("string");
  return value;
}
function policy(cwd: string, enforcement: "report" | "block"): void {
  const file = path.join(projectDocs(cwd), ".meta", "config.local.yaml");
  write(file, stringify({ ...(fs.existsSync(file) ? yaml(file) : {}), generation_receipts: { enforcement } }));
}
function expectAccepted(cwd: string, confirmed: Data): void {
  expect(confirmed).toMatchObject({ passed: true });
  expect(confirmed.acceptance).toEqual({ ran: true, passed: true, exitCode: 0 });
  const original = originalAcceptance.get(cwd);
  if (original != null) expect(acceptanceCommand(cwd)).toBe(original);
}
async function acceptance(cwd: string, entry?: Entry, options: { executeCommand?: boolean } = {}): Promise<void> {
  const script = `const a=require('node:assert/strict');const x=require(require('node:path').resolve('${TARGET}'));a.equal(x.value,42);a.equal(x.source,'${TDD}');`;
  if (acceptanceCommand(cwd) === null) {
    const harness = "system-contract-acceptance.cjs";
    if (entry === "wrapper") {
      expect(fs.existsSync(path.join(cwd, harness)), "Do not overwrite an existing project artifact").toBe(false);
      write(path.join(cwd, harness), script);
      if (fs.existsSync(path.join(cwd, ".git", "info"))) {
        fs.appendFileSync(path.join(owned(cwd), ".git", "info", "exclude"), `\n/${harness}\n`);
      }
    }
    await ok(cwd, ["acceptance", "set", entry === "wrapper" ? `node ${harness}` : `"${process.execPath}" -e "${script}"`], entry ?? "bin");
  }
  const original = originalAcceptance.get(cwd);
  if (original != null) expect(acceptanceCommand(cwd)).toBe(original);
  if (options.executeCommand !== false) {
    expect(await ok(cwd, ["acceptance", "run"], entry)).toMatchObject({ ran: true, passed: true, exitCode: 0 });
  }
  const probe = await run(process.execPath, ["-e", script], cwd);
  expect(probe.status, `Generated artifact probe failed: ${probe.stdout}${probe.stderr}`).toBe(0);
}
async function prepareAcceptance(cwd: string, source: string): Promise<void> {
  const configured = originalAcceptance.get(cwd);
  if (configured == null) return;
  const before = acceptanceCommand(cwd);
  if (fs.existsSync(path.join(cwd, "package.json"))) {
    const lockfile = path.join(cwd, "package-lock.json");
    const lock = fs.existsSync(lockfile) ? fs.readFileSync(lockfile) : null;
    copyAcceptanceDependencies(source, cwd);
    if (lock !== null) expect(fs.readFileSync(lockfile).equals(lock), "Dependency preparation must preserve the original lockfile bytes").toBe(true);
    else expect(fs.existsSync(lockfile)).toBe(false);
  } else if (fs.existsSync(path.join(cwd, "pyproject.toml")) && /(?:python|pytest|\.venv)/i.test(configured)) {
    const environment = path.join(owned(cwd), ".venv");
    const created = await run(process.platform === "win32" ? "python" : "python3", ["-m", "venv", environment], cwd);
    expect(created.status, created.stdout + created.stderr).toBe(0);
    const python = path.join(environment, process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
    const installed = await run(python, ["-m", "pip", "install", "-e", ".[dev]"], cwd);
    expect(installed.status, installed.stdout + installed.stderr).toBe(0);
  }
  expect(acceptanceCommand(cwd)).toBe(before);
  console.info(`[system-contracts] original acceptance retained: ${configured}; copied project=${cwd}; AIT_CORPUS_DIRS removed only from its child environment`);
}

function pythonFixture(cwd: string): void {
  write(path.join(cwd, "legacy.cjs"), "module.exports = { value: 42, source: '[TDD]-legacy' };\n");
  const stamp = "2025-01-01T00:00:00+00:00";
  const records = [
    { id: "[PRD]-legacy", file: "prd/[PRD]-legacy", content: chunk("[PRD]-legacy", "Python 管理的原有需求根。") },
    { id: "[PRD]-legacy:behavior", file: "prd/[PRD]-legacy", content: requirement("[PRD]-legacy:behavior") },
    { id: "[FSD]-legacy", file: "fsd/[FSD]-legacy", content: chunk("[FSD]-legacy", "Python 管理的唯一功能根。") },
    { id: "[FSD]-legacy:feature", file: "fsd/[FSD]-legacy", content: chunk("[FSD]-legacy:feature", "既有功能分区。") },
    { id: "[FSD]-legacy-feature", file: "fsd/[FSD]-legacy-feature", content: chunk("[FSD]-legacy-feature", "既有功能。") },
    { id: "[FSD]-legacy-feature:implementation", file: "fsd/[FSD]-legacy-feature", content: chunk("[FSD]-legacy-feature:implementation", "输出原有制品。") },
    { id: "[TDD]-legacy", file: "tdd/[TDD]-legacy", content: tddContent("[TDD]-legacy", "legacy.cjs") },
  ];
  const docs = projectDocs(cwd);
  for (const file of new Set(records.map((record) => record.file))) {
    const text = records.filter((record) => record.file === file).map((record) => record.content).join("\n");
    write(path.join(docs, "docs", `${file}.md`), text);
    write(path.join(docs, "versions", "v1.0", `${file}.md`), text);
  }
  const chunks = records.map((record) => ({ id: record.id, file: record.file, heading: record.id, level: 2, summary: null, metadata: {} }));
  const uri = (id: string, version = "baseline"): string => `spec:${id.slice(1, 4).toLowerCase()}:${version}:${id}`;
  const relations = [
    ["[PRD]-legacy", "[FSD]-legacy", "derives"],
    ["[PRD]-legacy:behavior", "[FSD]-legacy:feature", "derives"],
    ["[FSD]-legacy:feature", "[FSD]-legacy-feature", "decomposes"],
    ["[PRD]-legacy:behavior", "[FSD]-legacy-feature:implementation", "derives"],
    ["[FSD]-legacy-feature:implementation", "[TDD]-legacy", "details"],
  ];
  for (const version of ["baseline", "v1.0"]) {
    write(path.join(docs, ".meta", version === "baseline" ? "specgraph.yaml" : `specgraph-${version}.yaml`), stringify({
      version: 1, updated: stamp,
      specs: records.map((record) => ({ uri: uri(record.id, version), title: record.id,
        type: record.id.slice(1, 4).toLowerCase(), version, chunk_id: record.id, file: record.file, metadata: { source: version === "baseline" ? "baseline" : "version" } })).sort((a, b) => a.uri < b.uri ? -1 : a.uri > b.uri ? 1 : 0),
      edges: relations.map(([src, dst, rel]) => ({ src: uri(src!, version), dst: uri(dst!, version), rel, weight: 1.0, metadata: { source: "new-model-cli" } })),
    }));
  }
  write(path.join(docs, ".meta", "config.yaml"), "initialized: true\nid_prefix_separator: '-'\nversion_format: '{major}.{minor}'\n");
  write(path.join(docs, ".meta", "chunks-index.yaml"), stringify({ version: 1, scope: "global", updated: stamp, chunks }));
  write(path.join(docs, ".meta", "chunks-index-v1.0.yaml"), stringify({
    version: 1, scope: "version", version_name: "v1.0", based_on_hash: null, status: "merged",
    chunks: chunks.map((value) => ({ ...value, action: "add", state: "committed", commit_id: "c1" })),
    commits: [{ id: "c1", timestamp: stamp, message: "Python historical commit", chunks: records.map((record) => record.id), req_id: null }],
    stats: { total_chunks: records.length, by_action: { add: records.length }, by_state: { committed: records.length }, tasks_summary: {} },
  }));
  // Python-shaped history intentionally has none of Node's generation fields.
  write(path.join(docs, ".meta", "versions", "v1.0.yaml"), stringify({
    version: "v1.0", created_at: stamp, merged_at: stamp, owner: "system", phase: "merged",
    changes: records.map((_record, index) => `chg-${index + 1}`),
    dependencies: { based_on: null, conflicts_with: [], merge_after: [] },
  }));
  records.forEach((record, index) => write(path.join(docs, ".meta", "changes", `chg-${index + 1}.yaml`), stringify({
    id: `chg-${index + 1}`, version: "v1.0", type: "ADD", target: `${record.file}#${record.id}`,
    author: "system", date: stamp, message: "Python historical commit", base_content: null, new_content: record.content.trim(),
  })));
}

const TYPES_PROBE = String.raw`
import { createCoreApi, dispatch } from "ait-core";
import type * as T from "ait-core";
// @ts-expect-error Retired orchestration types are not public.
import type { NextAction } from "ait-core";
// @ts-expect-error Public clients do not require an internal project-root shape.
import type { ProjectRoot } from "ait-core";
// @ts-expect-error Callers cannot issue their own generation deliveries.
import type { GenerationDeliveryInput } from "ait-core";
type PublicContracts = [
  T.CoreApi, T.CoreApiOptions, T.CoreProgressEvent, T.ProgressStage, T.ProgressStatus,
  T.CliDispatchResult, T.CliPresentation, T.Direction, T.EdgeRel, T.LayerScope,
  T.SearchScope, T.StateFormat, T.GitAvailability, T.VersionPhase,
  T.InitInput, T.VersionInput, T.OptionalVersionInput, T.VersionRevertInput,
  T.DocumentInput, T.PrdInput, T.DecomposeInput, T.DeliveryPrepareInput,
  T.GraphQueryInput, T.GraphImpactInput, T.SearchInput, T.BaselineSummaryInput,
  T.StateSaveInput, T.AcceptanceSetInput, T.PushInput, T.GenerationReceiptInput,
  T.GenerationStatusInput, T.GuardEvaluateInput, T.DocumentVersionResult,
  T.InitResult, T.ProjectCheckResult, T.InitResponse, T.VersionCreateResult,
  T.VersionCommitResult, T.VersionStatus, T.VersionConfirmResult, T.VersionMergeResult,
  T.VersionRevertResult, T.BackfillTagsResult, T.DiscussionResult, T.DocumentWrittenResult,
  T.DocumentResult, T.DecomposeWrittenResult, T.DecomposeResult, T.LayerConfirmResult,
  T.LayerRevertResult, T.DeliveryMetadata, T.MemoryDelivery, T.DeliveryPointer,
  T.DepsResult, T.ViewEdge, T.ImpactResult, T.SpecGraph, T.BaselineIndex,
  T.ValidationReport, T.GovernanceFinding, T.EdgeRef, T.SearchHit, T.SearchResult,
  T.BaselineSummaryItem, T.BaselineSummary, T.BaselineStats, T.StatePanel,
  T.MarkdownState, T.StateSaveResult, T.AcceptanceConfigResult, T.AcceptanceResult,
  T.PushReport, T.PushResult, T.SessionContext, T.LayerCounts, T.VersionSummary,
  T.VersionListResult, T.VersionInspection, T.GenerationItemStatus, T.GenerationStatus,
  T.EffectiveGovernancePolicy, T.GuardDecision, T.GenerationReceipt, T.GenerationVerification,
  T.ProjectApi, T.VersionApi, T.PrdApi, T.FsdApi, T.TddApi, T.DeliveryApi, T.GraphApi,
  T.SearchApi, T.StateApi, T.IndexApi, T.AcceptanceApi, T.PublishApi, T.SessionApi,
  T.GenerationApi, T.GovernanceApi, T.GuardApi
];
const options: T.CoreApiOptions = { onProgress(event: T.CoreProgressEvent) { void event.operationId; } };
const core: T.CoreApi = createCoreApi(options);
const argvResult: Promise<T.CoreResult> = dispatch([]);
const cliResult: Promise<T.CliDispatchResult> = dispatch([], options);
const check = <U extends object>(result: T.R<U>): void => { void result; };
check<T.DocumentVersionResult>(core.project.documentVersion());
check<T.InitResponse>(core.project.init());
check<T.VersionCreateResult>(core.version.create({ version: "v2.0" }));
check<T.VersionCommitResult>(core.version.commit({ version: "v2.0" }));
check<T.VersionStatus>(core.version.status({ version: "v2.0" }));
check<T.VersionConfirmResult>(core.version.confirm({ version: "v2.0" }));
check<T.VersionMergeResult>(core.version.merge({ version: "v2.0" }));
check<T.VersionRevertResult>(core.version.revert({ version: "v2.0", confirm: true }));
check<T.BackfillTagsResult>(core.version.backfillTags());
check<T.VersionListResult>(core.version.list());
check<T.VersionInspection>(core.version.inspect({ version: "v2.0" }));
check<T.DocumentResult>(core.prd.create({ id: "[PRD]-demo", contextToken: "token" }));
check<T.LayerConfirmResult>(core.prd.confirm());
check<T.LayerRevertResult>(core.prd.revert());
check<T.DocumentResult>(core.fsd.create({ id: "[FSD]-demo", parent: "[PRD]-demo" }));
check<T.LayerConfirmResult>(core.fsd.confirm());
check<T.LayerRevertResult>(core.fsd.revert());
check<T.DecomposeResult>(core.fsd.decompose({ parentSplit: "[FSD]-demo:feature", childRootId: "[FSD]-demo-feature" }));
check<T.DocumentResult>(core.tdd.create({ id: "[TDD]-demo", parent: "[FSD]-demo:feature" }));
check<T.LayerConfirmResult>(core.tdd.confirm());
check<T.LayerRevertResult>(core.tdd.revert());
check<T.MemoryDelivery>(core.delivery.prepare({ tddRootId: "[TDD]-demo" }));
check<T.MemoryDelivery>(core.delivery.prepare({ tddRootId: "[TDD]-demo", output: "memory" }));
check<T.DeliveryPointer>(core.delivery.prepare({ tddRootId: "[TDD]-demo", output: "file" }));
declare const deliveryInput: T.DeliveryPrepareInput;
check<T.MemoryDelivery | T.DeliveryPointer | T.DeletionMemory | T.DeletionPointer>(core.delivery.prepare(deliveryInput));
check<T.DepsResult>(core.graph.query({ target: "[FSD]-demo", direction: "out", rels: ["details", "depends_on"], version: "baseline" }));
check<T.ImpactResult>(core.graph.impact({ target: "[FSD]-demo" }));
check<T.SpecGraph>(core.graph.sync());
check<T.SpecGraph>(core.graph.export());
check<T.ValidationReport>(core.graph.validateNewModel());
check<T.SearchResult>(core.search.query({ query: "demo", regexp: false, scope: "all" }));
check<T.BaselineSummary>(core.search.baselineSummary({ scope: "tdd" }));
check<T.BaselineStats>(core.search.baselineStats());
check<T.StatePanel>(core.state.get());
check<T.MarkdownState>(core.state.render());
check<T.StateSaveResult>(core.state.save({ format: "json" }));
check<T.BaselineIndex>(core.index.rebuild());
check<T.AcceptanceConfigResult>(core.acceptance.set({ command: "node acceptance.cjs" }));
check<T.AcceptanceConfigResult>(core.acceptance.show());
check<T.AcceptanceResult>(core.acceptance.run());
check<T.PushReport>(core.publish.push({ dryRun: true }));
check<T.SessionContext>(core.session.get());
check<T.GenerationReceipt>(core.generation.registerReceipt({ generationToken: "token" }));
check<T.GenerationVerification>(core.generation.verifyReceipts({ version: "v2.0" }));
check<T.GenerationStatus>(core.generation.status({ version: "v2.0", tddRootId: "[TDD]-demo" }));
check<T.EffectiveGovernancePolicy>(core.governance.getPolicy());
const guard: T.ApiResult<T.GuardDecision> = core.guard.evaluate({ toolName: "write", input: { path: "source.ts" } });
// @ts-expect-error Factory options do not expose cancellation.
createCoreApi({ signal: new AbortController().signal });
// @ts-expect-error A client is bound to its creation directory.
createCoreApi({ cwd: "." });
// @ts-expect-error I/O methods do not expose cancellation.
core.version.confirm({ version: "v2.0", cancel: true });
// @ts-expect-error Direction aliases have been removed.
core.graph.query({ target: "x", direction: "from" });
// @ts-expect-error CLI-only summary format is not a business input.
core.search.baselineSummary({ format: "json" });
// @ts-expect-error PRD input has no parent.
core.prd.create({ id: "[PRD]-demo", parent: "[PRD]-other" });
// @ts-expect-error Decompose identifies its child by childRootId.
core.fsd.decompose({ id: "x", parentSplit: "x", childRootId: "y" });
declare const memory: T.MemoryDelivery;
// @ts-expect-error Memory delivery has no intermediate file.
memory.bundle_path;
declare const pointer: T.DeliveryPointer;
// @ts-expect-error File delivery does not serialize content.
pointer.content;
declare const session: T.SessionContext;
// @ts-expect-error Session provides facts without next-action advice.
session.next_action;
declare const contracts: PublicContracts;
void [argvResult, cliResult, guard, contracts];
`;

const API_RUNNER = String.raw`
import * as api from "ait-core";
const [name, raw] = process.argv.slice(2);
const input = JSON.parse(raw);
const cwd = process.cwd();
try {
  let result;
  if (name === "dispatch") {
    result = await api.dispatch(input);
  } else {
    const core = api.createCoreApi();
    const [group, method] = name.split(".");
    if (typeof core[group]?.[method] !== "function") throw new Error("Unknown test operation: " + name);
    result = input === null ? await core[group][method]() : await core[group][method](input);
  }
  if (process.cwd() !== cwd) throw new Error("API changed cwd");
  process.exitCode = result.ok ? 0 : 1;
  console.log(JSON.stringify(result));
} catch (error) { console.log(JSON.stringify({ thrown: true, code: error.code, message: error.message })); process.exitCode = 2; }
`;

const IMPORT_PROBE = String.raw`
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import cp from "node:child_process";
import net from "node:net";
import http from "node:http";
import https from "node:https";
import { fileURLToPath } from "node:url";
import { syncBuiltinESMExports } from "node:module";
const resolvedModules = path.join(process.cwd(), "node_modules");
const modules = [resolvedModules, fs.realpathSync(resolvedModules)].map(root => root + path.sep);
const undo = [];
function patch(object, name, wrapper) {
  const original = object[name];
  if (typeof original !== "function") return;
  object[name] = wrapper(original);
  undo.push(() => { object[name] = original; });
}
const fail = (name) => () => { throw new Error("Import performed IO: " + name); };
for (const object of [fs, fsp]) {
  for (const name of ["readFile", "readFileSync", "readdir", "readdirSync", "stat", "statSync", "lstat", "lstatSync", "access", "accessSync", "existsSync", "realpath", "realpathSync", "readlink", "readlinkSync", "open", "openSync"]) {
    patch(object, name, (original) => function (...args) {
      const target = path.resolve(args[0] instanceof URL ? fileURLToPath(args[0]) : String(args[0]));
      if (!modules.some(root => target.startsWith(root))) throw new Error("Import accessed project: " + target);
      if (name.startsWith("open") && args[1] !== undefined && !["r", "rs"].includes(args[1])) throw new Error("Import opened a file for writing");
      return original.apply(object, args);
    });
  }
  for (const name of ["writeFile", "writeFileSync", "appendFile", "appendFileSync", "mkdir", "mkdirSync", "mkdtemp", "mkdtempSync", "rm", "rmSync", "unlink", "unlinkSync", "rename", "renameSync", "copyFile", "copyFileSync", "createReadStream", "createWriteStream", "watch"]) patch(object, name, () => fail(name));
}
for (const name of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]) patch(cp, name, () => fail(name));
for (const [object, names] of [[net, ["connect", "createConnection", "createServer"]], [http, ["request", "get"]], [https, ["request", "get"]]]) for (const name of names) patch(object, name, () => fail(name));
patch(globalThis, "fetch", () => fail("fetch"));
patch(process.stdout, "write", () => fail("stdout"));
patch(process.stderr, "write", () => fail("stderr"));
syncBuiltinESMExports();
let api, core;
try { api = await import("ait-core"); core = api.createCoreApi(); }
finally { for (const restore of undo.reverse()) restore(); syncBuiltinESMExports(); }
const first = await core.project.documentVersion();
const second = await core.project.documentVersion();
console.log(JSON.stringify({ exports: Object.keys(api).sort(), functions: Object.values(api).every((value) => typeof value === "function"), first, second, alive: true }));
`;

// This installed consumer imports only the object API. The test runner starts
// its host process, but every AIT operation below is a direct Node method call.
const NODE_ONLY_FLOW = String.raw`
import { createCoreApi } from "ait-core";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
const cwd = process.cwd();
const events = [];
let inAcceptance = false;
let acceptanceTicks = 0;
const core = createCoreApi({ onProgress(event) {
  events.push(event);
  if (event.stage === "acceptance") inAcceptance = event.status === "started";
  throw new Error("A display callback cannot alter the operation");
} });
function facts(value) {
  if (value === null || typeof value !== "object") return;
  for (const [key, child] of Object.entries(value)) {
    assert(!["next_action", "next_call", "required_next_call"].includes(key));
    facts(child);
  }
}
async function ok(promise) {
  const result = await promise;
  facts(result);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(Object.keys(result).sort(), ["data", "ok"]);
  return result.data;
}
const chunk = (id, body) => "<!-- @id:" + id + " -->\n## " + id + "\n\n" + body + "\n";
const fence = String.fromCharCode(96).repeat(3);
const yamlBlock = (body) => fence + "yaml\n" + body + "\n" + fence;
async function document(api, input, content) {
  const discussion = await ok(api.create(input));
  assert.equal(discussion.mode, "discussion-context");
  assert.match(discussion.context_token, /^ctx-v1\./);
  assert.equal((await ok(api.create({ ...input, content, contextToken: discussion.context_token }))).mode, "written");
}
// The same client continues to read its original project after the host moves.
process.chdir(path.dirname(cwd));
assert.equal((await ok(core.session.get())).project_root, cwd);
assert.equal(process.cwd(), path.dirname(cwd));
process.chdir(cwd);
assert.equal((await core.state.get()).code, "NO_VERSION");
const version = "v2.0", prd = "[PRD]-legacy:node_contract", fsd = "[FSD]-legacy:node_contract";
const childFsd = "[FSD]-node-contract", leaf = childFsd + ":implementation";
const tdd = "[TDD]-node-contract", target = "node-only-output.cjs";
await ok(core.version.create({ version }));
await document(core.prd, { id: prd }, chunk(prd,
  "**用户故事:** 作为接管者，我希望直接使用 Node API 生成制品。\n\n### 验收标准\n1. WHEN 执行制品 THEN 系统 SHALL 输出 42。"));
await ok(core.prd.confirm());
await document(core.fsd, { id: fsd }, chunk(fsd, "实现值 42。\n\n" + yamlBlock("derives:\n  - '" + prd + "'")));
const decomposition = { parentSplit: fsd, childRootId: childFsd };
const background = await ok(core.fsd.decompose(decomposition));
assert.equal(background.mode, "discussion-context");
assert.match(background.context_token, /^ctx-v1\./);
const childContent = chunk(childFsd, "Node 独立制品功能分区。") + "\n" +
  chunk(leaf, "实现值 42。\n\n" + yamlBlock("derives:\n  - '" + prd + "'"));
assert.equal((await ok(core.fsd.decompose({ ...decomposition, content: childContent, contextToken: background.context_token }))).mode, "written");
await ok(core.fsd.confirm());
const spec = chunk(tdd, yamlBlock("target_file: " + target) + "\n\nSYSTEM_CONTRACT_VALUE=42\n生成 CommonJS 模块，导出 value 与 source。");
await document(core.tdd, { id: tdd, parent: leaf }, spec);
await ok(core.tdd.confirm());
// A file occupying every temporary directory path makes an accidental bundle
// write fail. Metadata writes inside the copied project must still succeed.
const blockedTemp = path.join(cwd, "unusable-bundle-temp");
fs.writeFileSync(blockedTemp, "not a directory");
const oldTemp = new Map(["TMP", "TEMP", "TMPDIR"].map((key) => [key, process.env[key]]));
const deliveryStart = events.length;
let delivery;
try {
  for (const key of oldTemp.keys()) process.env[key] = blockedTemp;
  delivery = await ok(core.delivery.prepare({ tddRootId: tdd }));
} finally {
  for (const [key, value] of oldTemp) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  fs.unlinkSync(blockedTemp);
}
assert.equal(Object.hasOwn(delivery, "bundle_path"), false);
assert.equal(delivery.target_state, "absent");
assert.equal(delivery.version, version);
assert.equal(delivery.target_file, target);
assert(delivery.content.includes(spec.trim()));
const bytes = Buffer.from(delivery.content, "utf8");
assert.equal(bytes.length, delivery.bytes);
assert.equal(createHash("sha256").update(bytes).digest("hex"), delivery.sha256);
assert.equal(events.slice(deliveryStart).some((event) => event.stage === "write_bundle"), false);
// The deterministic host receives the complete in-memory context directly.
const match = /SYSTEM_CONTRACT_VALUE=(\d+)/.exec(delivery.content);
assert(match);
fs.writeFileSync(path.join(cwd, target), "module.exports = " + JSON.stringify({ value: Number(match[1]), source: tdd }) + ";\n");
const receipt = await ok(core.generation.registerReceipt({ generationToken: delivery.generation_token }));
assert.equal(receipt.bundle_sha256, delivery.sha256);
assert.equal(receipt.artifact_sha256, createHash("sha256").update(fs.readFileSync(path.join(cwd, target))).digest("hex"));
assert.deepEqual(await ok(core.generation.registerReceipt({ generationToken: delivery.generation_token })), receipt);
assert.deepEqual((await ok(core.generation.verifyReceipts({ version }))).findings, []);
const status = await ok(core.generation.status({ version, tddRootId: tdd }));
assert.equal(status.items[0].receipt_present, true);
assert.equal(status.items[0].artifact_state, "loaded");
assert.equal((await ok(core.version.inspect({ version }))).confirmation.state, "missing");
const acceptanceFile = "node-only-acceptance.cjs";
fs.writeFileSync(path.join(cwd, acceptanceFile),
  "const a=require('node:assert/strict');const value=require('./" + target + "');a.equal(value.value,42);a.equal(value.source,'" + tdd + "');setTimeout(()=>{},180);\n");
await ok(core.acceptance.set({ command: '"' + process.execPath + '" ' + acceptanceFile }));
const ticks = {};
for (const operation of ["acceptance.run", "version.confirm"]) {
  acceptanceTicks = 0;
  const start = events.length;
  const timer = setInterval(() => { if (inAcceptance) acceptanceTicks++; }, 5);
  let result;
  try { result = await ok(operation === "acceptance.run" ? core.acceptance.run() : core.version.confirm({ version })); }
  finally { clearInterval(timer); }
  assert.equal(result.passed, true);
  if (operation === "version.confirm") assert.equal(result.acceptance.passed, true);
  assert(acceptanceTicks > 0, operation + " blocked the host during actual acceptance");
  ticks[operation] = acceptanceTicks;
  const progress = events.slice(start);
  assert(progress.every((event) => event.operation === operation));
  assert.equal(new Set(progress.map((event) => event.operationId)).size, 1);
  const acceptance = progress.filter((event) => event.stage === "acceptance");
  assert.deepEqual(acceptance.map((event) => event.status), ["started", "completed"]);
}
assert.equal((await ok(core.version.inspect({ version }))).confirmation.state, "valid");
await ok(core.version.merge({ version }));
assert.equal((await ok(core.version.inspect({ version }))).confirmation.state, "not_applicable");
assert.equal((await ok(core.session.get())).active_version, null);
assert.equal((await ok(core.version.list())).versions.at(-1).merged, true);
assert.equal(process.cwd(), cwd);
console.log(JSON.stringify({ completed: true, version, target, memoryBytes: delivery.bytes, ticks }));
`;

async function initializeSuite(): Promise<void> {
  suiteDir = fs.mkdtempSync(path.join(os.tmpdir(), "ait-system-contracts-"));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ait-sch-")); deliveries.add(home);
  write(path.join(home, "gitconfig"), "[user]\n\tname = AIT contract tests\n\temail = ait-tests@example.invalid\n[commit]\n\tgpgSign = false\n[tag]\n\tgpgSign = false\n");
  for (const key of environmentKeys) delete process.env[key];
  Object.assign(process.env, { HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, "xdg"), GIT_CONFIG_GLOBAL: path.join(home, "gitconfig"),
    GIT_CONFIG_SYSTEM: path.join(home, "gitconfig"), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_COUNT: "0", GIT_TERMINAL_PROMPT: "0", npm_config_cache: path.join(home, "npm-cache") });
  consumer = path.join(suiteDir, "consumer");
  fs.mkdirSync(consumer);
  write(path.join(consumer, "package.json"), '{"private":true,"type":"module"}\n');
  const distribution = JSON.parse(fs.readFileSync(path.join(REPO, "package.json"), "utf8")) as Data;
  expect(distribution.scripts).toMatchObject({ prepack: "npm run build", pretest: "npm run build" });
  expect(distribution.version).toBeTypeOf("string");
  expect(distribution.version).toMatch(/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/);
  const prepared = installedRoundPackage();
  linkRoundPackage(consumer, prepared);
  const { tarball, packageRoot, pack } = prepared;
  expect(fs.lstatSync(packageRoot).isSymbolicLink()).toBe(false);
  const manifest = JSON.parse(fs.readFileSync(path.join(packageRoot, "package.json"), "utf8")) as Data;
  expect(manifest.name).toBe("ait-core");
  expect(manifest.version).toBe(distribution.version);
  expect(manifest.version).toBe(pack.version);
  const runtimeDependencies = {
    "@inquirer/prompts": "7.10.1",
    "simple-git": "4.0.2",
    "synckit": "0.12.3",
  };
  expect(manifest.dependencies).toMatchObject(runtimeDependencies);
  for (const [name, version] of Object.entries(runtimeDependencies)) {
    const dependencyManifest = path.join(consumer, "node_modules", ...name.split("/"), "package.json");
    expect(fs.statSync(dependencyManifest).isFile(), `Missing installed runtime dependency: ${name}`).toBe(true);
    expect(JSON.parse(fs.readFileSync(dependencyManifest, "utf8")).version, name).toBe(version);
  }
  for (const file of ["README.md", "docs/node-api.md", "docs/cli.md", "dist/src/api/worker.js", "dist/src/index.d.ts"]) {
    expect(fs.statSync(path.join(packageRoot, file)).isFile(), `Missing installed contract: ${file}`).toBe(true);
    expect(pack.files.some((item) => item.path === file), `Missing tarball entry: ${file}`).toBe(true);
  }
  bin = path.resolve(packageRoot, manifest.bin.ait as string);
  expect(fs.statSync(bin).isFile()).toBe(true);
  expect(fs.existsSync(path.join(consumer, "node_modules", ".bin", process.platform === "win32" ? "ait.cmd" : "ait"))).toBe(true);
  apiRunner = path.join(consumer, "public-api.mjs");
  write(apiRunner, API_RUNNER);
  console.info(`[system-contracts] installed ait-core ${manifest.version} from ${tarball}; round=${prepared.roundId}; build=${prepared.buildFingerprint}; sha256=${hash(fs.readFileSync(tarball))}`);
}
async function ensureSuite(): Promise<void> { suitePromise ??= initializeSuite(); return suitePromise; }

async function initializeLegacyFixture(): Promise<void> {
  fixture = path.join(suiteDir, "python-shape-source");
  pythonFixture(fixture);
  const fixtureDocs = [...managed(fixture).keys()].sort();
  await seedGit(projectDocs(fixture), fixtureDocs, fixtureDocs, false);
  await git(projectDocs(fixture), ["tag", "ait/v1.0"]);
  await seedGit(fixture, ["legacy.cjs"], ["legacy.cjs"], true);
  console.info("[system-contracts] built-in Python-shaped fixture enabled");
}
async function ensureLegacySuite(): Promise<void> {
  await ensureSuite();
  legacyFixturePromise ??= initializeLegacyFixture();
  return legacyFixturePromise;
}

afterAll(() => {
  for (const [key, value] of originalEnvironment) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  for (const directory of [...deliveries, ...(suiteDir === undefined ? [] : [suiteDir])]) {
    const resolved = path.resolve(directory);
    if (path.dirname(resolved) !== fs.realpathSync(os.tmpdir()) || !/^ait-(system-contracts|codegen|sch)-/.test(path.basename(resolved))) {
      throw new Error(`Refusing to remove a directory not owned by this suite: ${resolved}`);
    }
    if (hadFailure || retainContinuationSuite) console.error(JSON.stringify({ systemContractFixture: resolved, retained: true }));
    else fs.rmSync(resolved, { recursive: true, force: true, maxRetries: 3 });
  }
});
describe("legacy installed public contracts", () => {
  beforeAll(ensureLegacySuite, TIMEOUT);
  it("prepares only missing fixture docs Git before real installed wrapper refresh and preserves all historical bytes", async () => {
    const sourceBefore = managed(fixture), cwd = cloneFixture(), docs = projectDocs(cwd), admin = path.join(docs, ".git");
    expect(fs.lstatSync(admin, { throwIfNoEntry: false })).toBeUndefined();
    const local = path.join(docs, ".meta/config.local.yaml");
    if (!fs.existsSync(local)) write(local, "generation_receipts:\n  enforcement: report\n");
    const before = managed(cwd), expectedTracked = [...snapshot(docs).keys()].filter((file) => !file.startsWith(".ait/") && file !== ".meta/config.local.yaml").sort();
    await refreshInstalledWrapper(cwd);
    expectSame(before, managed(cwd)); expectSame(sourceBefore, managed(fixture));
    expect(await tracking(docs)).toEqual(expectedTracked);
    expect((await tracking(docs)).some((file) => file.startsWith(".ait/") || file === ".meta/config.local.yaml")).toBe(false);
    const originalGit = snapshot(admin), original = await gitEvidence(docs, "independent wrapper fixture before existing-Git refresh");
    await refreshInstalledWrapper(cwd);
    expectSame(originalGit, snapshot(admin)); expect(await gitEvidence(docs, "independent wrapper fixture after existing-Git refresh")).toEqual(original);
    expectSame(before, managed(cwd)); expectSame(sourceBefore, managed(fixture));

    const damaged = cloneFixture(), damagedDocs = projectDocs(damaged);
    fs.mkdirSync(path.join(damagedDocs, ".git"));
    const damagedBefore = snapshot(damagedDocs);
    await expect(refreshInstalledWrapper(damaged)).rejects.toThrow(/git rev-parse/);
    expectSame(damagedBefore, snapshot(damagedDocs)); expect(fs.readdirSync(path.join(damagedDocs, ".git"))).toEqual([]);
    expectSame(sourceBefore, managed(fixture));
  }, 120_000);
  it("exports only public functions, imports without IO, preserves the caller, and exposes usable types", async () => {
    const probe = path.join(consumer, "import-probe.mjs");
    write(probe, IMPORT_PROBE);
    const before = snapshot(consumer, true);
    const result = await run(process.execPath, [probe], consumer);
    expect(result.status, result.stderr).toBe(0);
    const data = oneJson(result);
    expect(data).toMatchObject({ exports: PUBLIC_FUNCTIONS, functions: true, alive: true });
    expect(data.first).toEqual(data.second);
    expect(result.stderr).toBe("");
    expect(data.first).toMatchObject({ ok: true, data: { version: "unversioned" } });
    noAdvice(data);
    expectSame(before, snapshot(consumer, true));
    const types = path.join(consumer, "public-types.mts");
    write(types, TYPES_PROBE);
    const checked = await run(process.execPath, [path.join(REPO, "node_modules", "typescript", "bin", "tsc"),
      "--noEmit", "--strict", "--exactOptionalPropertyTypes", "--noUncheckedIndexedAccess", "--target", "ES2022",
      "--module", "NodeNext", "--moduleResolution", "NodeNext", "--skipLibCheck", "--typeRoots", path.join(REPO, "node_modules", "@types"), types], consumer);
    expect(checked.status, checked.stdout + checked.stderr).toBe(0);
  }, TIMEOUT);

  it("returns stable legacy receipt error envelopes before writing", async () => {
    const cwd = cloneFixture();
    const before = managed(cwd);
    expect(await coreCall(cwd, "generation.registerReceipt", { generationToken: "invalid" })).toMatchObject({ ok: false, code: "GENERATION_TOKEN_INVALID" });
    expect(await coreCall(cwd, "generation.registerReceipt", { generationToken: `gen-v1.00000000-0000-0000-0000-000000000000.${"0".repeat(64)}` })).toMatchObject({ ok: false, code: "GENERATION_TOKEN_STALE" });
    expectSame(before, managed(cwd));
  }, TIMEOUT);

  it("validates each delivery's own pointer and token without orchestration advice", async () => {
    const feature = await prepare(cloneFixture());
    const first = await deliver(feature);
    generate(feature.cwd, first);
    await receipt(feature.cwd, first);
    const second = await deliver(feature, "bin");
    expect({ version: first.version, target: first.target_file, tdd: first.tdd_root, source: first.source_file })
      .toEqual({ version: second.version, target: second.target_file, tdd: second.tdd_root, source: second.source_file });
    expect(second.generation_token).not.toBe(first.generation_token);
    expect(second.bundle_path).not.toBe(first.bundle_path);
    const before = managed(feature.cwd);
    expect(await coreCall(feature.cwd, "generation.registerReceipt", { generationToken: first.generation_token })).toMatchObject({ ok: false, code: "GENERATION_TOKEN_STALE" });
    // Preserve the domain's malformed-delivery negative case without a public issue-token export.
    expect(() => issueGenerationToken(resolveProjectRoot(feature.cwd), { version: second.version, tdd_root: second.tdd_root,
      target_file: second.target_file, bundle_path: second.bundle_path, bundle_sha256: second.sha256, bytes: second.bytes + 1 }))
      .toThrowError(expect.objectContaining({ code: "GENERATION_TOKEN_INVALID" }));
    expectSame(before, managed(feature.cwd));
    generate(feature.cwd, second);
    const registered = await receipt(feature.cwd, second);
    expect(await receipt(feature.cwd, second)).toEqual(registered);
    expect(await coreOk(feature.cwd, "generation.verifyReceipts", { version: feature.version })).toMatchObject({ enforcement: "report", passed: true, findings: [] });
  }, TIMEOUT);

  it("completes the installed Node-only workflow with memory delivery and responsive acceptance workers", async () => {
    const cwd = cloneFixture();
    const history = new Map([...managed(cwd)].filter(([file]) => file.includes("v1.0") || file.startsWith(".meta/changes/")));
    const script = path.join(consumer, "node-only-flow.mjs");
    write(script, NODE_ONLY_FLOW);
    const result = await run(process.execPath, [script], cwd);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stderr).toBe("");
    expect(oneJson(result)).toMatchObject({ completed: true, version: "v2.0", target: "node-only-output.cjs" });
    expectPreserved(history, managed(cwd));
  }, TIMEOUT);

  it("completes the installed CLI-only workflow through file delivery, receipt, verification, and merge", async () => {
    const cwd = cloneFixture();
    const history = new Map([...managed(cwd)].filter(([file]) => file.includes("v1.0") || file.startsWith(".meta/changes/")));
    await refreshInstalledWrapper(cwd);
    const feature = await prepare(cwd, "wrapper");
    policy(cwd, "block");
    const delivery = await deliver(feature, "wrapper");
    generate(cwd, delivery);
    await receipt(cwd, delivery, "wrapper");
    expect(await ok(cwd, ["codegen", "verify", "--version", feature.version], "wrapper"))
      .toMatchObject({ enforcement: "block", passed: true, findings: [] });
    await acceptance(cwd, "wrapper");
    expectAccepted(cwd, await ok(cwd, ["version", "confirm", feature.version], "wrapper"));
    expect(await ok(cwd, ["version", "merge", feature.version], "wrapper"))
      .toMatchObject({ version: feature.version, merged_chunks: expect.arrayContaining([TDD]) });
    expectPreserved(history, managed(cwd));
  }, TIMEOUT);

  it("returns identical complete memory and file contexts and invalidates the previous carrier's token", async () => {
    const feature = await prepare(cloneFixture());
    const memory = await coreOk(feature.cwd, "delivery.prepare", { tddRootId: TDD });
    expect(memory).not.toHaveProperty("bundle_path");
    expect(memory.target_state).toBe("absent");
    expect(memory.content).toContain(tddContent().trim());
    const pointer = await deliver(feature, "bin");
    const bytes = fs.readFileSync(pointer.bundle_path);
    expect(Buffer.from(memory.content, "utf8").equals(bytes)).toBe(true);
    for (const field of ["sha256", "bytes", "version", "target_file", "tdd_root", "source_file"] as const) {
      expect(memory[field]).toEqual(pointer[field]);
    }
    const before = managed(feature.cwd);
    expect(await coreCall(feature.cwd, "generation.registerReceipt", { generationToken: memory.generation_token }))
      .toMatchObject({ ok: false, code: "GENERATION_TOKEN_STALE" });
    expectSame(before, managed(feature.cwd));
    generate(feature.cwd, pointer);
    await receipt(feature.cwd, pointer, "bin");
    expect(await coreOk(feature.cwd, "generation.verifyReceipts", { version: feature.version })).toMatchObject({ passed: true, findings: [] });
  }, TIMEOUT);

  it("shares graph direction, relationship, and version selection across installed entry points without writes", async () => {
    const feature = await prepare(cloneFixture());
    const { cwd, version } = feature;
    const graphFile = path.join(projectDocs(cwd), ".meta", "specgraph.yaml");
    const graph = yaml(graphFile);
    const target = "[FSD]-legacy:feature";
    const uri = (id: string): string => (graph.specs as Data[]).find((item) => item.chunk_id === id)!.uri as string;
    for (const [other, rel] of [["[TDD]-legacy", "details"], ["[FSD]-legacy-feature:implementation", "depends_on"], ["[PRD]-legacy", "historical_relation"]]) {
      graph.edges.push({ src: uri(target), dst: uri(other!), rel, weight: 1, metadata: {} });
    }
    write(graphFile, stringify(graph));
    const before = managed(cwd);
    const selections = [["derives"], ["decomposes"], ["details"], ["depends_on"], ["details", "depends_on"],
      ["derives", "decomposes", "details", "depends_on"]];
    for (const direction of ["in", "out", "both"]) {
      for (const rels of selections) {
        const input = { target, direction, rels, version: "baseline" };
        const expected = await coreOk(cwd, "graph.query", input);
        const actual = await ok(cwd, ["specgraph", "query", target, "--direction", direction,
          "--version", "baseline", ...rels.map((rel) => `--${rel.replace(/_/g, "-")}`)], "bin");
        expect(actual).toEqual(expected);
        expect(actual.direction).toBe(direction);
        expect((actual.edges as Data[]).every((edge) => rels.includes(edge.rel as string))).toBe(true);
        expect((actual.edges as Data[]).every((edge) => direction === "both" || edge[direction === "out" ? "src" : "dst"] === target)).toBe(true);
      }
    }
    const all = await coreOk(cwd, "graph.query", { target, version: "baseline" });
    expect(all.edges).toEqual(expect.arrayContaining([expect.objectContaining({ rel: "historical_relation" })]));
    expect(await ok(cwd, ["specgraph", "query", target, "--version", "baseline"], "bin")).toEqual(all);
    expect((await coreOk(cwd, "graph.query", { target, rels: [], version: "baseline" })).edges).toEqual([]);
    expect(await coreOk(cwd, "graph.query", { target, rels: ["details", "details"], version: "baseline" }))
      .toEqual(await coreOk(cwd, "graph.query", { target, rels: ["details"], version: "baseline" }));
    const activeTarget = `${CHILD_FSD}:implementation`;
    const active = await coreOk(cwd, "graph.query", { target: activeTarget });
    expect(active.found).toBe(true);
    expect(active.edges).toEqual(expect.arrayContaining([expect.objectContaining({ rel: "details", dst: TDD })]));
    expect(await ok(cwd, ["deps", activeTarget], "bin")).toEqual(active);
    expect(await ok(cwd, ["specgraph", "query", activeTarget, "--version", version], "bin"))
      .toEqual(await coreOk(cwd, "graph.query", { target: activeTarget, version }));
    expect(await coreOk(cwd, "graph.query", { target: activeTarget, version: "baseline" })).toMatchObject({ found: false, edges: [] });
    expect(await coreOk(cwd, "graph.query", { target: "missing" })).toMatchObject({ found: false, edges: [] });
    for (const direction of ["from", "to"]) {
      expect(await coreCall(cwd, "graph.query", { target, direction })).toMatchObject({ ok: false, code: "USAGE_ERROR" });
      for (const prefix of [["deps"], ["specgraph", "query"]]) {
        await rejectWithoutWrites(cwd, [...prefix, target, "--direction", direction], "USAGE_ERROR", "bin");
      }
    }
    for (const flag of ["--deps", "--implements", "--unknown"]) {
      await rejectWithoutWrites(cwd, ["specgraph", "query", target, flag], "USAGE_ERROR", "bin");
    }
    await rejectWithoutWrites(cwd, ["specgraph", "query", target, "--version"], "USAGE_ERROR", "bin");
    await rejectWithoutWrites(cwd, ["specgraph", "query", target, "--version", "v9999.0"], "VERSION_NOT_FOUND", "bin");
    expect(await coreCall(cwd, "graph.query", { target, rels: ["implements"] })).toMatchObject({ ok: false, code: "USAGE_ERROR" });
    expectSame(before, managed(cwd));
  }, TIMEOUT);

  it("projects baseline summary items to JSON/YAML while exposing statistics through their own API", async () => {
    const cwd = cloneFixture();
    const before = managed(cwd);
    const all = await coreOk(cwd, "search.baselineSummary");
    expect(all.scope).toBe("all");
    expect(all.items).toHaveLength(7);
    const stats = await coreOk(cwd, "search.baselineStats");
    expect(stats).toMatchObject({ docs: { prd: 1, fsd: 2, tdd: 1 }, chunks: 7, versions: ["v1.0"] });
    expect(stats).not.toHaveProperty("items");
    for (const argv of [["baseline-summary"], ["baseline-summary", "--scope", "all"], ["baseline-summary", "--format", "yaml"]]) {
      const result = await run(process.execPath, [bin, ...argv], cwd);
      expect(result.status, result.stdout + result.stderr).toBe(0);
      progressOnly(result.stderr);
      expect(parse(result.stdout)).toEqual(all.items);
    }
    for (const scope of ["prd", "fsd", "tdd"]) {
      const summary = await coreOk(cwd, "search.baselineSummary", { scope });
      expect(summary.scope).toBe(scope);
      expect((summary.items as Data[]).every((item) => String(item.id).startsWith(`[${scope.toUpperCase()}]-`))).toBe(true);
    }
    const prd = await coreOk(cwd, "search.baselineSummary", { scope: "prd" });
    expect(prd.items).toEqual([
      { id: "[PRD]-legacy", heading: "[PRD]-legacy", summary: null },
      { id: "[PRD]-legacy:behavior", heading: "[PRD]-legacy:behavior", summary: null },
    ]);
    expect((await command(cwd, ["baseline-summary", "--format", "json"], "bin")).data).toEqual(all.items);
    expect((await command(cwd, ["baseline-summary", "--scope", "prd", "--format", "json"], "bin")).data).toEqual(prd.items);
    const dispatched = await command(cwd, ["baseline-summary", "--scope", "prd", "--format", "json"]);
    expect(dispatched).toEqual({ ok: true, data: prd, presentation: { format: "json", projection: "baseline-items" } });
    expectSame(before, managed(cwd));
    for (const [operation, input] of [["search.baselineSummary", { format: "json" }], ["session.get", { cancel: true }],
      ["delivery.prepare", { tddRootId: TDD, signal: {} }], ["generation.registerReceipt", { generationToken: "invalid", artifact_sha256: "forged" }]] as const) {
      expect(await coreCall(cwd, operation, input)).toMatchObject({ ok: false, code: "USAGE_ERROR" });
      expectSame(before, managed(cwd));
    }
    const index = path.join(projectDocs(cwd), ".meta", "chunks-index.yaml");
    write(index, "chunks: [\n");
    const damaged = managed(cwd);
    expect(await coreCall(cwd, "search.baselineSummary")).toMatchObject({ ok: false, code: "INDEX_UNREADABLE" });
    await rejectWithoutWrites(cwd, ["baseline-summary"], "INDEX_UNREADABLE", "bin");
    expectSame(damaged, managed(cwd));
  }, TIMEOUT);
});

describe("legacy cross-domain write and version gates", () => {
  beforeAll(ensureLegacySuite, TIMEOUT);
  it.each(["dispatch", "bin"] as const)("%s rejects malformed FSD declarations and unknown endpoints before writing", async (entry) => {
    const feature = await startFeature(cloneFixture());
    const id = `${feature.fsd}:system_contract`;
    const argv = ["fsd", "create", id];
    for (const [body, code] of [["derives: [", "FSD_DECLARATION_INVALID"], ["derives:\n  - '[PRD]-missing:requirement'", "MISSING_ENDPOINT"]]) {
      const context = await ok(feature.cwd, argv, entry);
      await rejectWithoutWrites(feature.cwd, [...argv, "--context-token", context.context_token,
        "--content", chunk(id, `\`\`\`yaml\n${body}\n\`\`\``)], code!, entry);
    }
    const secondRoot = ["fsd", "create", "[FSD]-second-root", "--parent", feature.prd];
    const context = await ok(feature.cwd, secondRoot, entry);
    await rejectWithoutWrites(feature.cwd, [...secondRoot, "--context-token", context.context_token,
      "--content", chunk("[FSD]-second-root", "非法第二根。")], "PRD_FSD_LINK_NOT_UNIQUE", entry);
  }, TIMEOUT);

  it("does not fall back to baseline or publish a pointer when an active TDD source disappears", async () => {
    const cwd = cloneFixture();
    const feature = await startFeature(cwd);
    await writeFeature(feature);
    await create(cwd, ["tdd", "create", "[TDD]-legacy", "--parent", "[FSD]-legacy-feature:implementation", "--action", "modify"],
      tddContent("[TDD]-legacy", "legacy.cjs"));
    await ok(cwd, ["tdd", "confirm"]);
    const delivered = await deliver(feature, "dispatch", "[TDD]-legacy");
    const originalBundle = fs.readFileSync(delivered.bundle_path);
    const source = path.join(projectDocs(cwd), "versions", feature.version, "tdd", "[TDD]-legacy.md");
    expect(fs.existsSync(path.join(projectDocs(cwd), "docs", "tdd", "[TDD]-legacy.md"))).toBe(true);
    fs.unlinkSync(source); // Deliberate host bypass, confined to this copied fixture.
    const metadata = fs.readFileSync(metaFile(cwd, feature.version));
    for (const entry of ["dispatch", "bin"] as const) {
      await rejectWithoutWrites(cwd, ["codegen", "prepare", "[TDD]-legacy"], "CODEGEN_SOURCE_MISSING", entry);
      expect(fs.readFileSync(metaFile(cwd, feature.version)).equals(metadata)).toBe(true);
      expect(fs.readFileSync(delivered.bundle_path).equals(originalBundle)).toBe(true);
    }
  }, TIMEOUT);

  it("keeps core confirmation gates effective when the host ignores a write-guard block", async () => {
    const feature = await prepare(cloneFixture());
    const source = path.join(projectDocs(feature.cwd), "versions", feature.version, "tdd", `${TDD}.md`);
    const beforeGuard = managed(feature.cwd);
    expect(await coreOk(feature.cwd, "guard.evaluate", {
      toolName: "write", input: { path: source },
    })).toMatchObject({ decision: "block" });
    expectSame(beforeGuard, managed(feature.cwd));
    fs.appendFileSync(source, "\n<!-- @ref:[PRD]-legacy -->\n");
    for (const entry of ["dispatch", "bin"] as const) {
      await rejectWithoutWrites(feature.cwd, ["version", "confirm", feature.version], "MARKDOWN_CONTAINS_RELATION", entry);
    }
  }, TIMEOUT);

  it("reports missing receipts by default, blocks when configured, and fails closed on damaged policy", async () => {
    const feature = await prepare(cloneFixture());
    write(path.join(feature.cwd, TARGET), `module.exports = { value: 42, source: '${TDD}' };\n`);
    const reported = await coreOk(feature.cwd, "generation.verifyReceipts", { version: feature.version });
    expect(reported).toMatchObject({ enforcement: "report", passed: true });
    expect(reported.findings).toEqual([expect.objectContaining({ code: "GENERATION_RECEIPT_MISSING", tdd_root: TDD, target_file: TARGET })]);
    const confirmed = await ok(feature.cwd, ["version", "confirm", feature.version]);
    expect(confirmed.generation_receipts).toEqual(reported);
    policy(feature.cwd, "block");
    expect(await coreOk(feature.cwd, "generation.verifyReceipts", { version: feature.version })).toMatchObject({ enforcement: "block", passed: false });
    for (const entry of ["dispatch", "bin"] as const) {
      await rejectWithoutWrites(feature.cwd, ["version", "confirm", feature.version], "GENERATION_RECEIPTS_FAILED", entry);
    }
    write(path.join(projectDocs(feature.cwd), ".meta", "config.local.yaml"), "generation_receipts: [\n");
    const before = managed(feature.cwd);
    expect(await coreCall(feature.cwd, "generation.verifyReceipts", { version: feature.version })).toMatchObject({ ok: false, code: "CONFIG_UNREADABLE" });
    await rejectWithoutWrites(feature.cwd, ["version", "confirm", feature.version], "CONFIG_UNREADABLE", "bin");
    expectSame(before, managed(feature.cwd));
  }, TIMEOUT);

  it.each(["artifact", "receipt", "policy"] as const)("rejects a confirmed merge after %s changes without modifying managed bytes", async (mutation) => {
    const feature = await prepare(cloneFixture());
    policy(feature.cwd, "block");
    const delivery = await deliver(feature);
    generate(feature.cwd, delivery);
    await receipt(feature.cwd, delivery);
    await acceptance(feature.cwd);
    const confirmed = await ok(feature.cwd, ["version", "confirm", feature.version], "bin");
    expect(confirmed).toMatchObject({ passed: true, acceptance: { ran: true, passed: true }, generation_receipts: { passed: true, findings: [] } });
    if (mutation === "artifact") fs.appendFileSync(path.join(feature.cwd, TARGET), "module.exports.value = 99;\n");
    else if (mutation === "receipt") await receipt(feature.cwd, await deliver(feature, "bin"));
    else policy(feature.cwd, "report");
    for (const entry of ["dispatch", "bin"] as const) {
      await rejectWithoutWrites(feature.cwd, ["version", "merge", feature.version], "CONFIRMATION_STALE", entry);
    }
  }, TIMEOUT);
});


async function governanceResult(feature: Feature, code: string, enforcement: string, details: Data = {},
  options: { deferWarningConfirmation?: boolean } = {}): Promise<void> {
  const before = managed(feature.cwd);
  const blocked = enforcement === "block";
  for (const argv of [["specgraph", "validate-new-model"], ["specgraph", "validate-new-model", "--version", feature.version]]) {
    const diagnostic = await ok(feature.cwd, argv, "wrapper");
    expect(diagnostic).toMatchObject({ passed: true, violations: [] });
    const finding = expect.objectContaining({ code, ...details });
    expect(diagnostic[blocked ? "policy_violations" : "warnings"]).toEqual(expect.arrayContaining([finding]));
    expect(diagnostic[blocked ? "warnings" : "policy_violations"]).not.toEqual(expect.arrayContaining([finding]));
    if (code === "TDD_TARGET_FILE_MISSING") expect(diagnostic.target_file_missing).toEqual(expect.arrayContaining([finding]));
    if (code === "DERIVES_RESIDUE") expect(diagnostic.derives_residue).toEqual(expect.arrayContaining([finding]));
    expectSame(before, managed(feature.cwd));
  }
  if (!blocked && options.deferWarningConfirmation === true) {
    console.info(`[system-contracts] ${code}: ${enforcement}; warning verified with zero managed writes; original acceptance will run after target restoration`);
    return;
  }
  const result = await command(feature.cwd, ["version", "confirm", feature.version], "wrapper");
  if (blocked) {
    expect(result).toMatchObject({ ok: false, code: "INVARIANT_VIOLATION" });
    expect(result.error).toContain(code);
    expectSame(before, managed(feature.cwd));
  } else {
    expect(result).toMatchObject({ ok: true, data: { passed: true } });
    expectAccepted(feature.cwd, result.data!);
  }
  console.info(`[system-contracts] ${code}: ${enforcement}; ${blocked ? "confirmation blocked with zero managed writes" : "warning reported; confirmation allowed"}`);
}
async function missingTargetGovernance(feature: Feature, target: string, enforcement: string): Promise<string | null> {
  const { cwd } = feature;
  const artifact = path.join(cwd, target);
  const held = path.join(caseDir(), "held-artifact");
  const targetBytes = fs.readFileSync(artifact);
  const restoreBeforeConfirmation = enforcement !== "block" && originalAcceptance.get(cwd) != null;
  fs.renameSync(artifact, held);
  try {
    await governanceResult(feature, "TDD_TARGET_FILE_MISSING", enforcement, { targetFile: target },
      { deferWarningConfirmation: restoreBeforeConfirmation });
  }
  finally { fs.renameSync(held, artifact); }
  expect(fs.readFileSync(artifact).equals(targetBytes)).toBe(true);
  if (restoreBeforeConfirmation) {
    const restored = managed(cwd);
    const diagnostic = await ok(cwd, ["specgraph", "validate-new-model", "--version", feature.version], "wrapper");
    expect(diagnostic.target_file_missing).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "TDD_TARGET_FILE_MISSING", targetFile: target }),
    ]));
    expectSame(restored, managed(cwd));
    expect(acceptanceCommand(cwd)).toBe(originalAcceptance.get(cwd));
    console.info(`[system-contracts] ${target} restored byte-for-byte with zero diagnostic writes; original acceptance continuation will be checked at the next normal TDD version confirmation`);
    return target;
  }
  return null;
}
async function realPythonGovernance(feature: Feature, originalFsd: string): Promise<string | null> {
  const { cwd } = feature;
  expect(yaml(metaFile(cwd, feature.version)).phase).toBe("fsd-confirm");
  const shared = path.join(projectDocs(cwd), ".meta", "config.yaml");
  const local = path.join(projectDocs(cwd), ".meta", "config.local.yaml");
  const config = effectiveConfig(cwd);
  const existence = config.target_file_existence?.enforcement ?? "warn";
  const derives = config.derives_residue?.enforcement ?? "warn";
  const scopes = Object.entries((config.artifact_scopes ?? {}) as Data);
  // Use the actual declaration, retaining its case; normalized graph keys are not filesystem paths.
  const target = corpusTargets(projectDocs(cwd)).find((file) => file !== TARGET && fs.existsSync(path.join(cwd, file)))!;
  expect(target).toBeTypeOf("string");
  const restoredTarget = await missingTargetGovernance(feature, target, existence);

  if (scopes.length === 0) console.info("[system-contracts] no configured artifact_scopes; scope and scope-exemption faults are not applicable");
  for (const [prefix, scope] of scopes) {
    const enforcement = scope.enforcement ?? "warn";
    const unowned = path.posix.join(prefix, "__ait_system_contract_unowned__.cjs");
    expect(fs.existsSync(path.join(cwd, unowned))).toBe(false);
    write(path.join(cwd, unowned), "module.exports = 1;\n");
    await git(cwd, ["--literal-pathspecs", "add", "--force", "--", unowned]);
    try { await governanceResult(feature, "UNCOVERED_ARTIFACT", enforcement, { targetFile: unowned }); }
    finally {
      await git(cwd, ["--literal-pathspecs", "rm", "--cached", "--", unowned]);
      fs.unlinkSync(path.join(cwd, unowned));
    }
    const policyFile = fs.existsSync(local) && yaml(local).artifact_scopes !== undefined ? local : shared;
    const policyBytes = fs.readFileSync(policyFile);
    // Removing an existing exemption strengthens the copied policy; restore its exact original bytes.
    for (const [field, code] of [["exempt_paths", "UNCOVERED_ARTIFACT"], ["exempt_test_splits", "TEST_SPLIT_UNCOVERED"]] as const) {
      const values = (scope[field] ?? []) as string[];
      if (values.length === 0) console.info(`[system-contracts] ${prefix} has no ${field}; only that exemption fault is not applicable`);
      for (const value of values) {
        const tightened = yaml(policyFile);
        tightened.artifact_scopes[prefix][field] = values.filter((item) => item !== value);
        write(policyFile, stringify(tightened));
        try {
          await governanceResult(feature, code, enforcement,
            field === "exempt_paths" ? { targetFile: value } : { chunkId: value });
        } finally { fs.writeFileSync(policyFile, policyBytes); }
      }
    }
  }

  const graph = await ok(cwd, ["specgraph", "export"], "wrapper");
  const requirementId = (graph.specs as Data[]).find((node) => node.type === "prd" && node.chunk_id.includes(":") && node.chunk_id !== feature.prd + ":system_contract")!.chunk_id as string;
  const implementation = CHILD_FSD + ":implementation";
  const reworkFsd = async (content: string): Promise<void> => {
    await ok(cwd, ["fsd", "revert"], "wrapper");
    await create(cwd, ["fsd", "create", implementation, "--action", "modify"], content, "wrapper");
    await ok(cwd, ["fsd", "confirm"], "wrapper");
  };
  await reworkFsd(originalFsd + "\nUnmapped requirement reference: " + requirementId + "\n");
  try { await governanceResult(feature, "DERIVES_RESIDUE", derives, { chunkId: implementation }); }
  finally { await reworkFsd(originalFsd); }

  const declaredFsdFiles = new Set((yaml(path.join(projectDocs(cwd), ".meta", `chunks-index-${feature.version}.yaml`)).chunks as Data[])
    .filter((entry) => String(entry.id).startsWith("[FSD]-"))
    .map((entry) => String(entry.file).replace(/\.md$/, "")));
  const exemptIds = scopes.flatMap(([, scope]) => (scope.exempt_test_splits ?? []) as string[]);
  const exempt = (yaml(path.join(projectDocs(cwd), ".meta", "chunks-index.yaml")).chunks as Data[])
    .find((entry) => String(entry.id).startsWith("[FSD]-") && String(entry.id).endsWith(":TEST") &&
      exemptIds.includes(entry.id as string) && !declaredFsdFiles.has(String(entry.file).replace(/\.md$/, "")));
  if (exempt === undefined) {
    console.info("[system-contracts] no configured exempt baseline TEST outside declared FSD files; only the acceptance-node exemption fault is not applicable");
    return restoredTarget;
  }
  const exemptId = exempt.id as string;
  const exemptFile = path.join(projectDocs(cwd), "docs", String(exempt.file).replace(/\.md$/, "") + ".md");
  const exemptBytes = fs.readFileSync(exemptFile);
  const content = exemptBytes.toString("utf8");
  const marker = "<!-- @id:" + exemptId + " -->";
  const start = content.indexOf(marker);
  expect(start).toBeGreaterThanOrEqual(0);
  const next = content.indexOf("<!-- @id:", start + marker.length);
  const at = next < 0 ? content.length : next;
  write(exemptFile, content.slice(0, at) + "\nAcceptance-only reference: " + requirementId + "\n\n" + content.slice(at));
  try {
    const diagnostic = await ok(cwd, ["specgraph", "validate-new-model", "--version", feature.version], "wrapper");
    expect(diagnostic).toMatchObject({ policy_violations: [], warnings: [], target_file_missing: [], derives_residue: [] });
    expectAccepted(cwd, await ok(cwd, ["version", "confirm", feature.version], "wrapper"));
  } finally { fs.writeFileSync(exemptFile, exemptBytes); }
  console.info("[system-contracts] configured path/TEST exemptions verified and restored byte-for-byte");
  return restoredTarget;
}
function baselineHasNoVersionFields(cwd: string): void {
  const index = yaml(path.join(projectDocs(cwd), ".meta", "chunks-index.yaml"));
  expect(Object.keys(index).sort()).toEqual(["chunks", "scope", "updated", "version"]);
  for (const entry of index.chunks as Data[]) {
    expect(Object.keys(entry).sort()).toEqual(["file", "heading", "id", "level", "metadata", "summary"]);
  }
  const graph = yaml(path.join(projectDocs(cwd), ".meta", "specgraph.yaml"));
  for (const node of graph.specs as Data[]) {
    expect(node.version).toBe("baseline");
    expect(node.uri).toContain(":baseline:");
  }
}
async function secondIteration(first: Feature, history: Snapshot, real: boolean): Promise<void> {
  const { cwd, prd } = first;
  const stable = baseline(cwd);
  const check = (): void => { expectSame(stable, baseline(cwd)); expectPreserved(history, managed(cwd)); };
  const version = first.version.replace(/\.0$/, ".1");
  const feature: Feature = { ...first, version, entry: "wrapper" };
  await ok(cwd, ["version", "create", version], "wrapper"); check();
  await create(cwd, ["prd", "create", prd + ":system_contract", "--action", "modify"], requirement(prd + ":system_contract") + "\nSecond iteration.\n", "wrapper"); check();
  await ok(cwd, ["prd", "confirm"], "wrapper"); check();
  const fsdContent = fsdSplit(CHILD_FSD + ":implementation", prd + ":system_contract") + "\nSecond iteration.\n";
  await create(cwd, ["fsd", "create", CHILD_FSD + ":implementation", "--action", "modify"], fsdContent, "wrapper"); check();
  await ok(cwd, ["fsd", "confirm"], "wrapper"); check();
  const restoredTarget = await realPythonGovernance(feature, fsdContent); check();
  for (const note of ["Second iteration", "Reworked iteration"]) {
    await create(cwd, ["tdd", "create", TDD, "--parent", CHILD_FSD + ":implementation", "--action", "modify"], tddContent() + "\n" + note + ".\n", "wrapper"); check();
    await ok(cwd, ["tdd", "confirm"], "wrapper"); check();
    const pointer = await deliver(feature);
    generate(cwd, pointer);
    await receipt(cwd, pointer, "wrapper");
    await acceptance(cwd, "wrapper", { executeCommand: false });
    expectAccepted(cwd, await ok(cwd, ["version", "confirm", version], "wrapper")); check();
    if (note === "Second iteration" && restoredTarget !== null) {
      expect(fs.existsSync(path.join(cwd, restoredTarget))).toBe(true);
      console.info(`[system-contracts] ${restoredTarget}: next normal TDD version confirmation ran the unchanged original acceptance successfully after restoring the warned missing target`);
    }
    if (note === "Second iteration") {
      expect(await ok(cwd, ["tdd", "revert"], "wrapper")).toMatchObject({ reverted: [TDD], phase: "tdd-creating" }); check();
    }
  }
  expect(await ok(cwd, ["version", "revert", version, "--confirm"], "wrapper")).toMatchObject({ reverted: true, mode: "unmerged" }); check();
  expect(fs.existsSync(metaFile(cwd, version))).toBe(false);
  baselineHasNoVersionFields(cwd);
  for (const repo of [cwd, projectDocs(cwd)]) expect((await gitEvidence(repo, "after second iteration/rework/revert")).status).toBe("");
  console.info("[system-contracts] " + version + ": " + (real ? "real corpus" : "built-in fixture") + " baseline and merged history preserved byte-for-byte through opening, layer confirmation, version confirmation, TDD rework and cancellation");
}

async function historicalAnchors(cwd: string, merged: Data[]): Promise<HistoricalAnchor[]> {
  const ordered = [...merged].sort((left, right) => String(right.version).localeCompare(String(left.version), "en", { numeric: true }));
  const anchors: HistoricalAnchor[] = [];
  const hostRef = (meta: Data): string | null => (meta.revert_anchor?.code_result ?? meta.code_result ?? meta.code_base ?? null) as string | null;
  const candidates = [ordered, ordered.filter((meta) => hostRef(meta) === null)];
  for (const group of candidates) {
    for (const meta of group) {
      const reference = meta.revert_anchor?.docs_ref ?? `refs/tags/ait/${meta.version}`;
      const docs = await run("git", ["rev-parse", "--verify", `${reference}^{commit}`], projectDocs(cwd));
      if (docs.status !== 0) {
        console.info(`[system-contracts] ${meta.version}: historical rollback NOT VERIFIED; original docs anchor ${reference} is missing`);
        continue;
      }
      const host = hostRef(meta);
      if (host !== null) {
        const object = await run("git", ["cat-file", "-e", `${host}^{commit}`], cwd);
        expect(object.status, `Original host anchor is not available: ${meta.version} ${host}: ${object.stderr}`).toBe(0);
      }
      const anchored = await git(projectDocs(cwd), ["show", `${docs.stdout.trim()}:.meta/versions/${meta.version}.yaml`]);
      const anchoredMeta = parse(anchored) as Data;
      expect(anchoredMeta).toMatchObject({ version: meta.version });
      expect(anchoredMeta.merged_at != null || anchoredMeta.phase === "merged", `Original anchor is not merged: ${meta.version}`).toBe(true);
      if (!anchors.some((anchor) => anchor.version === meta.version)) anchors.push({ version: meta.version as string, docs: docs.stdout.trim(), host });
      break;
    }
  }
  expect(anchors.length, "No verifiable original merged-version anchor; refusing to fabricate rollback history").toBeGreaterThan(0);
  if (!anchors.some((anchor) => anchor.host === null)) {
    console.info("[system-contracts] this corpus has no verifiable host-unbound historical anchor; that case remains covered by the built-in Python-shaped fixture");
  }
  return anchors;
}
async function rollbackHistory(cwd: string, anchors: HistoricalAnchor[], history: Snapshot): Promise<void> {
  for (const anchor of anchors) {
    owned(cwd); owned(projectDocs(cwd));
    const hostBefore = await gitEvidence(cwd, "before original-history rollback host");
    const hostFiles: Snapshot = new Map();
    for (const file of hostBefore.tracked) {
      if (fs.existsSync(path.join(cwd, file))) hostFiles.set(file, fs.readFileSync(path.join(cwd, file)));
    }
    expect(await ok(cwd, ["version", "revert", anchor.version, "--confirm"], "wrapper")).toMatchObject({ reverted: true });
    const docs = await gitEvidence(projectDocs(cwd), `after rollback to original ${anchor.version} docs`);
    expect(docs.head).toBe(anchor.docs);
    expect(docs.status).toBe("");
    const host = await gitEvidence(cwd, `after rollback to original ${anchor.version} host`);
    if (anchor.host === null) {
      expect(host).toEqual(hostBefore);
      for (const [file, bytes] of hostFiles) expect(fs.readFileSync(path.join(cwd, file)).equals(bytes), `Host-unbound rollback changed ${file}`).toBe(true);
    } else {
      expect(host.head).toBe(anchor.host);
      expect(host.status).toBe("");
    }
    // A historical checkout may use core.autocrlf. Verify the original Git blobs
    // and clean checkout instead of treating legitimate CRLF conversion as a rewrite.
    const present = new Set(docs.tracked);
    const tree = new Map((await git(projectDocs(cwd), ["ls-tree", "-r", "-z", anchor.docs])).split("\0").filter(Boolean).map((entry) => {
      const match = /^\d+ \S+ ([a-f0-9]+)\t([\s\S]+)$/.exec(entry)!;
      return [match[2]!, match[1]!];
    }));
    const index = new Map((await git(projectDocs(cwd), ["ls-files", "--stage", "-z"])).split("\0").filter(Boolean).map((entry) => {
      const match = /^\d+ ([a-f0-9]+) 0\t([\s\S]+)$/.exec(entry)!;
      return [match[2]!, match[1]!];
    }));
    let checked = 0;
    let converted = 0;
    for (const [file, bytes] of history) {
      if (!present.has(file)) continue;
      expect(index.get(file), `Historical Git content changed: ${file}`).toBe(tree.get(file));
      if (!fs.readFileSync(path.join(projectDocs(cwd), file)).equals(bytes)) converted++;
      checked++;
    }
    expect(checked, "Rollback must verify actual original historical records").toBeGreaterThan(0);
    console.info(`[system-contracts] original ${anchor.version} restored: docs=${anchor.docs}; host=${anchor.host ?? "unbound, unchanged"}; ${checked} historical blobs verified; ${converted} checkout byte differences evaluated with Git filters and clean status`);
  }
}

async function takeover(sourceDocs: string, label: string, real = false): Promise<void> {
  const originalCwd = path.dirname(sourceDocs);
  const sourceBefore = managed(originalCwd);
  const sourceWrappers = snapshot(path.join(sourceDocs, ".ait"));
  const localFile = path.join(sourceDocs, ".meta", "config.local.yaml");
  const localConfig = fs.existsSync(localFile) ? yaml(localFile) : {};
  const pythonDirectory = typeof localConfig.skill_dir === "string" && fs.existsSync(localConfig.skill_dir) ? localConfig.skill_dir as string : null;
  const pythonBefore = pythonDirectory === null ? null : snapshot(pythonDirectory, true);
  const sourceGit = new Map<string, GitState>();
  for (const repository of [originalCwd, sourceDocs]) sourceGit.set(repository, await gitEvidence(repository, "source before takeover"));
  expect(sourceBefore.size, `Empty Python corpus: ${sourceDocs}`).toBeGreaterThan(0);
  try {
    const cwd = await cloneTakeover(sourceDocs);
    const copied = managed(cwd);
    expectSame(sourceBefore, copied);
    const metas = fs.readdirSync(path.join(projectDocs(cwd), ".meta", "versions")).filter((name) => name.endsWith(".yaml"))
      .map((name) => yaml(path.join(projectDocs(cwd), ".meta", "versions", name)));
    const merged = metas.filter((meta) => meta.merged_at != null || meta.phase === "merged");
    expect(merged.length, `${label}: merged Python history is required`).toBeGreaterThan(0);
    const historical = new Set<string>();
    for (const meta of merged) {
      historical.add(`.meta/versions/${meta.version}.yaml`);
      historical.add(`.meta/chunks-index-${meta.version}.yaml`);
      historical.add(`.meta/specgraph-${meta.version}.yaml`);
      for (const change of meta.changes ?? []) historical.add(`.meta/changes/${change}.yaml`);
    }
    const oldHistory = new Map([...copied].filter(([file]) => historical.has(file) || merged.some((meta) => file.startsWith(`versions/${meta.version}/`))));
    const originalBaseline = baseline(cwd);
    await refreshInstalledWrapper(cwd);
    const statusArgs = ["version", "status", merged.at(-1)!.version as string];
    expect(await command(cwd, statusArgs)).toEqual(await command(cwd, statusArgs, "wrapper"));
    expect(await command(cwd, ["specgraph", "export"])).toEqual(await command(cwd, ["specgraph", "export"], "wrapper"));
    const session = await coreOk(cwd, "session.get");
    expectSame(copied, managed(cwd));
    if (session.active_version !== null) {
      await ok(cwd, ["version", "revert", session.active_version as string, "--confirm"], "wrapper");
      console.info(`[system-contracts] cancelled copied active ${String(session.active_version)} through version revert; no claim of cross-implementation continuation of an active version`);
    }
    expectSame(originalBaseline, baseline(cwd));
    expectPreserved(oldHistory, managed(cwd));
    const anchors = await historicalAnchors(cwd, merged);
    await prepareAcceptance(cwd, originalCwd);
    expect(await ok(cwd, ["specgraph", "validate-new-model"], "wrapper"), `${label}: historical invariant violation`).toMatchObject({ passed: true, violations: [] });
    const feature = await prepare(cwd, "wrapper");
    policy(cwd, "block");
    const pointer = await deliver(feature);
    expect(fs.existsSync(path.join(cwd, TARGET))).toBe(false);
    generate(cwd, pointer);
    await receipt(cwd, pointer, "wrapper");
    await acceptance(cwd, "wrapper", { executeCommand: false });
    const confirmed = await ok(cwd, ["version", "confirm", feature.version], "wrapper");
    expectAccepted(cwd, confirmed);
    expect(confirmed).toMatchObject({ passed: true, generation_receipts: { enforcement: "block", passed: true, findings: [] } });
    expectSame(originalBaseline, baseline(cwd));
    const currentGraph = await coreOk(cwd, "graph.export", { version: feature.version });
    const declaredFiles = new Set<string>([`${feature.prd}:system_contract`, `${feature.fsd}:system_contract`, CHILD_FSD, TDD].map((id) => {
      const matches = (currentGraph.specs as Data[]).filter((node) => node.chunk_id === id);
      expect(matches, `Expected one current declared source for ${id}`).toHaveLength(1);
      return `docs/${String(matches[0]!.file).replace(/\.md$/, "")}.md`;
    }));
    const mergedResult = await ok(cwd, ["version", "merge", feature.version], "wrapper");
    expect(mergedResult.merged_chunks).toContain(TDD);
    expect(yaml(metaFile(cwd, feature.version))).toMatchObject({ phase: "merged" });
    expectPreserved(oldHistory, managed(cwd));
    const after = baseline(cwd);
    const changed = [...new Set([...originalBaseline.keys(), ...after.keys()])].filter((file) =>
      file.startsWith("docs/") && !originalBaseline.get(file)?.equals(after.get(file) ?? Buffer.alloc(0)));
    expect(new Set(changed)).toEqual(declaredFiles);
    for (const [file, bytes] of originalBaseline) {
      if (!file.startsWith("docs/")) continue;
      if (declaredFiles.has(file)) expect(after.get(file)!.toString("utf8")).toContain(bytes.toString("utf8").trim());
      else expect(after.get(file)?.equals(bytes), file).toBe(true);
    }
    expect(fs.readFileSync(path.join(cwd, TARGET), "utf8")).toContain('"value":42');
    await acceptance(cwd, "wrapper", { executeCommand: false });
    baselineHasNoVersionFields(cwd);
    const mergedMeta = yaml(metaFile(cwd, feature.version));
    expect(mergedMeta.code_result).toBe((await gitEvidence(cwd, "after first merge host")).head);
    expect((await gitEvidence(projectDocs(cwd), "after first merge docs")).status).toBe("");
    expect((await git(projectDocs(cwd), ["rev-parse", mergedMeta.revert_anchor.docs_ref as string])).trim()).toBe((await git(projectDocs(cwd), ["rev-parse", "HEAD"])).trim());
    const firstHistory = new Map([...managed(cwd)].filter(([file]) => historical.has(file) ||
      merged.some((meta) => file.startsWith(`versions/${meta.version}/`)) ||
      file.startsWith(`versions/${feature.version}/`) ||
      [`.meta/versions/${feature.version}.yaml`, `.meta/chunks-index-${feature.version}.yaml`, `.meta/specgraph-${feature.version}.yaml`,
        ...(mergedMeta.changes as string[]).map((change) => `.meta/changes/${change}.yaml`)].includes(file)));
    await secondIteration(feature, firstHistory, real);
    expect(await coreOk(cwd, "session.get")).toMatchObject({ active_version: null, phase: null, baseline_empty: false });
    await rollbackHistory(cwd, anchors, oldHistory);
    const configuredAcceptance = originalAcceptance.get(cwd);
    if (configuredAcceptance !== null) expect(acceptanceCommand(cwd)).toBe(configuredAcceptance);
    console.info(`[system-contracts] ${label}: CLI takeover with public API read parity completed; ${merged.length} historical versions preserved; ${feature.version} merged; artifact ${TARGET} executed; original historical anchors restored; this is not manual takeover or LLM-quality evidence`);
  } finally {
    expectSame(sourceBefore, managed(originalCwd));
    expectSame(sourceWrappers, snapshot(path.join(sourceDocs, ".ait")));
    if (pythonDirectory !== null) expectSame(pythonBefore!, snapshot(pythonDirectory, true));
    const modules = path.join(originalCwd, "node_modules");
    const dependencies = sourceDependencies.get(modules);
    if (dependencies !== undefined) {
      regularTree(modules, true);
      expectSame(dependencies, snapshot(modules));
    }
    for (const source of [originalCwd, sourceDocs]) {
      for (const [file, bytes] of sourceArtifacts.get(source) ?? []) {
        expect(fs.readFileSync(path.join(source, file)).equals(bytes), `Source artifact changed: ${source}/${file}`).toBe(true);
      }
      expect(await gitEvidence(source, "source after takeover")).toEqual(sourceGit.get(source));
    }
  }
}

describe("legacy Python-project takeover", () => {
  beforeAll(ensureLegacySuite, TIMEOUT);
  it("copies both original nonignored working trees without staging new files or copying ignored dependencies", async () => {
    const source = caseDir(), sourceDocs = projectDocs(source);
    pythonFixture(source);
    const hostIgnored = "node_modules/ignored-dependency/index.cjs", docsIgnored = "ignored-local-note.txt";
    write(path.join(source, hostIgnored), "module.exports = 'must not copy';\n");
    write(path.join(sourceDocs, docsIgnored), "must not copy\n");
    const docsTracked = [...managed(source).keys()].sort();
    await seedGit(sourceDocs, docsTracked, [...docsTracked, docsIgnored], false);
    await seedGit(source, ["legacy.cjs"], ["legacy.cjs", hostIgnored], true);
    const hostFile = "src/新 制品.cjs", docsFile = "docs/新 便签.md", trackedDoc = "docs/prd/[PRD]-legacy.md";
    write(path.join(source, hostFile), "module.exports = 43;\n");
    write(path.join(sourceDocs, docsFile), "Independent untracked document\n");
    fs.appendFileSync(path.join(source, "legacy.cjs"), "// host worktree change\n");
    fs.appendFileSync(path.join(sourceDocs, trackedDoc), "\nStaged document change.\n");
    await git(sourceDocs, ["--literal-pathspecs", "add", "--", trackedDoc]);
    fs.appendFileSync(path.join(sourceDocs, trackedDoc), "\nFurther unstaged document change.\n");
    const before = snapshot(source), sourceFacts = await Promise.all([source, sourceDocs].map((repo) => gitEvidence(repo, "copy-only source")));
    const cwd = await cloneTakeover(sourceDocs), docs = projectDocs(cwd);
    for (const [from, to, untracked, ignored, tracked] of [[source, cwd, hostFile, hostIgnored, "legacy.cjs"], [sourceDocs, docs, docsFile, docsIgnored, trackedDoc]] as const) {
      expect(fs.readFileSync(path.join(to, untracked))).toEqual(fs.readFileSync(path.join(from, untracked)));
      expect(fs.readFileSync(path.join(to, tracked))).toEqual(fs.readFileSync(path.join(from, tracked)));
      expect(fs.existsSync(path.join(to, ignored))).toBe(false);
      expect(await tracking(to)).not.toContain(untracked);
      expect(fs.readFileSync(path.join(to, ".git", "index"))).toEqual(fs.readFileSync(path.join(from, ".git", "index")));
    }
    expect(await Promise.all([cwd, docs].map((repo) => gitEvidence(repo, "copy-only destination")))).toEqual(sourceFacts);
    expectSame(before, snapshot(source));
  }, 120_000);
  it("retains original acceptance with independent dependency bytes and restores a warned missing target before running it", async () => {
    const source = caseDir();
    pythonFixture(source);
    const configured = "node original-acceptance.cjs";
    write(path.join(projectDocs(source), ".meta", "config.local.yaml"), stringify({ acceptance_command: configured }));
    write(path.join(source, "package.json"), JSON.stringify({ private: true, dependencies: { "original-acceptance-dependency": "1.0.0" } }));
    const lock = '{"lockfileVersion":3,"packages":{}}\n';
    write(path.join(source, "package-lock.json"), lock);
    const dependency = path.join("node_modules", "original-acceptance-dependency", "index.cjs");
    write(path.join(source, dependency), "module.exports = 42;\n");
    write(path.join(source, "original-acceptance.cjs"),
      "const fs=require('node:fs');const a=require('node:assert/strict');a.equal(require('./legacy.cjs').value,42);" +
      "a.equal(require('./node_modules/original-acceptance-dependency/index.cjs'),42);fs.writeFileSync('original-acceptance-ran','passed');\n");
    const before = snapshot(source);
    const cwd = cloneDocs(projectDocs(source));
    for (const file of ["package.json", "package-lock.json", "original-acceptance.cjs"]) copyArtifact(source, cwd, file);
    originalAcceptance.set(cwd, configured);
    acceptanceProjects.add(path.resolve(cwd));
    await prepareAcceptance(cwd, source);
    await refreshInstalledWrapper(cwd);
    const feature = await startFeature(cwd, "wrapper");
    await writeFeature(feature);
    expect(fs.existsSync(path.join(cwd, "original-acceptance-ran"))).toBe(false);
    expect(await missingTargetGovernance(feature, "legacy.cjs", "warn")).toBe("legacy.cjs");
    expect(fs.existsSync(path.join(cwd, "original-acceptance-ran"))).toBe(false);
    await create(cwd, ["tdd", "create", TDD, "--parent", CHILD_FSD + ":implementation"], tddContent(), "wrapper");
    await ok(cwd, ["tdd", "confirm"], "wrapper");
    const pointer = await deliver(feature);
    generate(cwd, pointer);
    await receipt(cwd, pointer, "wrapper");
    await acceptance(cwd, "wrapper", { executeCommand: false });
    expectAccepted(cwd, await ok(cwd, ["version", "confirm", feature.version], "wrapper"));
    expect(fs.readFileSync(path.join(cwd, "original-acceptance-ran"), "utf8")).toBe("passed");
    expect(acceptanceCommand(cwd)).toBe(configured);
    expect(fs.readFileSync(path.join(cwd, "package-lock.json"), "utf8")).toBe(lock);
    write(path.join(cwd, dependency), "module.exports = 0;\n");
    expect(await ok(cwd, ["acceptance", "run"], "wrapper")).toMatchObject({ ran: true, passed: false, exitCode: 1 });
    expectSame(before, snapshot(source));
  }, TIMEOUT);
  it("always continues a built-in Python-shaped merged project through actual generation and merge", async () => {
    await takeover(projectDocs(fixture), "built-in Python-shaped fixture (not evidence of real Python takeover)");
  }, TIMEOUT);
  if (CORPORA.length === 0) {
    it.skip("real Python takeover NOT EXECUTED: missing AIT_CORPUS_DIRS");
  } else {
    it.each(CORPORA)("continues the real Python corpus %s without rewriting its original or historical data", async (configured) => {
      const absolute = path.resolve(configured);
      const sourceDocs = path.basename(absolute) === ".meta" ? path.dirname(absolute)
        : fs.existsSync(path.join(absolute, "project-docs", ".meta")) ? path.join(absolute, "project-docs") : absolute;
      expect(path.basename(sourceDocs), "AIT_CORPUS_DIRS must identify project-docs, its .meta directory, or the project root").toBe("project-docs");
      expect(fs.statSync(path.join(sourceDocs, ".meta")).isDirectory()).toBe(true);
      await takeover(sourceDocs, `real Python corpus ${sourceDocs}`, true);
    }, TIMEOUT);
  }
});


// This self-contained public DTO planner is fixture data; no other test suite is imported or executed.

const SYSTEM_FLOW_PLANNER = String.raw`
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {randomUUID,createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
const prd='[PRD]-product',root='[FSD]-product',leaf='[FSD]-product-engine';
const rootTest='[TDD]-product_root_tests',leafTest='[TDD]-product_leaf_tests',greet='[TDD]-product_greeting',obsolete='[TDD]-product_obsolete';
const fileOf=id=>(id.startsWith('[PRD]')?'prd/':id.startsWith('[FSD]')?'fsd/':'tdd/')+id+'.md';
const targets={[rootTest]:'tests/root_module.test.mjs',[leafTest]:'tests/leaf_module.test.mjs',[greet]:'src/greeting.mjs',[obsolete]:'src/obsolete.mjs'};
const consumerRole=leaf+':greeting',originalProvider=leaf+':obsolete',replacementProvider=leaf+':compatibility';
const compatibilityDetail=obsolete+':compatibility';
const dependency=provider=>({src:consumerRole,dst:provider,rel:'depends_on'});
const dependencyUse=provider=>({consumer_chunk:consumerRole,provider_chunk:provider,boundary_consumer:consumerRole,boundary_provider:provider,symbols:['oldGreeting']});
function graph(){return {nodes:{set:[],remove:[]},add:[],remove:[],artifacts:{set:[],remove:[]},tests:{set:[],remove:[]},interfaces:{set:[],remove:[]},uses:{set:[],remove:[]}};}
function node(id,file,layer,parent,role){return {id,file,layer,containing_chunk:parent,role};}
// Immutable empty /1 fixture seed. Every version and populated graph is written through public AIT lifecycle methods.
function seedOriginalNodeGraph(){
  const file=path.resolve('project-docs/.meta/specgraph.yaml');
  assert.match(fs.readFileSync(file,'utf8'),/ait-specgraph\/2/);
  const versions=path.resolve('project-docs/.meta/versions');
  assert.ok(!fs.existsSync(versions)||fs.readdirSync(versions).length===0);
  fs.writeFileSync(file,Buffer.from(originalGraphBytes,'base64'));
  execFileSync('git',['-c','commit.gpgSign=false','commit','-m','Seed canonical historical Node graph','--','.meta/specgraph.yaml'],
    {cwd:path.resolve('project-docs'),stdio:'pipe',windowsHide:true});
}
function spec(id,title,text,fsd=false){return '<!-- @id:'+id+' -->\n## '+title+'\n'+text+'\n'+(fsd?'### 对外接口\n':'');}
function testCriteria(id){
  const owner=id.replace(/:TEST$/,''),isRoot=owner===root||owner===rootTest,isLeaf=owner===leaf||owner===leafTest;
  if(owner===greet)return '1. WHEN greet("Ada") is called THEN assert the exact current greeting, its string result, and the final exclamation suffix.\n2. WHEN a number, "closed", or "unavailable" is supplied THEN assert USAGE_ERROR, PHASE_NOT_OPEN, or GREETING_UNAVAILABLE respectively; no success value is substituted.\n3. Run unit_greeting from the independent leaf test artifact against this one implementation file.';
  if(owner===obsolete)return '1. WHEN oldGreeting("Ada") is called in the initial product THEN assert "old Ada" and the unique oldGreeting export.\n2. WHEN invalid type, closed state, or unavailable greeting is supplied THEN assert the exact USAGE_ERROR, PHASE_NOT_OPEN, or GREETING_UNAVAILABLE code.\n3. Later normal iterations retain the implementation and repeat the independent unit case.';
  if(isRoot||isLeaf)return '1. Execute '+(isRoot?'quality_root':'quality_leaf')+' in its own filtered Node test process; assert the shared assertion helpers accept matching exports/error codes and reject a missing/extra export, a missing throw, or a wrong code.\n2. Execute '+(isRoot?'module_root and module_root_independent':'module_leaf and unit_greeting')+' as separate required runs against the real greeting implementation; assert exact success and all three rejection boundaries.\n3. '+'Execute the real oldGreeting compatibility checks; leaf unit_obsolete independently exercises its one-file contract in every round.'+'\n4. A child module passing does not substitute for this module process; the root independent case repeats the public contract and verifies calls leave the real source bytes unchanged.';
  throw Error('Unknown TEST contract '+id);
}
function tdd(id,title,target){
  const owner=id.replace(/:TEST$/,'');
  if(id.endsWith(':TEST'))return spec(id,title,testCriteria(id));
  const design=owner===greet?'Export greet(name: string): string with exact '+(round===1?'Hello, ':'Welcome, ')+'name! output and USAGE_ERROR / PHASE_NOT_OPEN / GREETING_UNAVAILABLE rejection.':
    owner===obsolete?'Export oldGreeting(name: string): string; successful Ada returns old Ada; reject invalid type, closed and unavailable with USAGE_ERROR / PHASE_NOT_OPEN / GREETING_UNAVAILABLE.':
      'Generate real named quality, module and contract test cases using exact per-run collection filters.';
  const fence=String.fromCharCode(96).repeat(3);
  const body=spec(id,title,'The only output is '+target+'. '+design);
  const heading=body.indexOf('\n')+1;
  return body.slice(0,heading)+'\n'+fence+'yaml\ntarget_file: '+JSON.stringify(target)+'\n'+fence+'\n\n'+body.slice(heading);
}
function requirement(id,title){return spec(id,title,'**用户故事:** 作为调用者，我希望获得可验证的问候与持续改进，以便在迭代中保留需求身份。\n#### 验收标准\n1. WHEN 输入名称 Ada THEN 系统 SHALL 返回约定问候并保留可诊断拒绝边界。');}
function fsd(id,title,api=''){const text=id.endsWith(':TEST')?testCriteria(id):'This module owns its declared exports and exact success/rejection contract; tests run in independent module and unit processes.';return spec(id,title,text,true)+api+'\n';}
function fixtureInterface(api){
  assert.ok(api==='greet'||api==='oldGreeting');const old=api==='oldGreeting',module=old?'obsolete':'greeting',prefix=old?'old ':round===1?'Hello, ':'Welcome, ',suffix=old?'':'!',success=prefix+'Ada'+suffix;
  const rejected=(name,message,code)=>JSON.stringify({settled:'rejected',error:{name,message,code}});
  return [
    '#### '+api+'(name)',
    '| 项目 | 本接口契约 |','| --- | --- |',
    '| 入口与环境 | Node.js >=22 的同步 ES module 命名导出 '+api+'；制品为 src/'+module+'.mjs；测试从 tests/ 以 import { '+api+' } from "../src/'+module+'.mjs" 获取，项目根调用方用 "./src/'+module+'.mjs"。无第三方依赖、全局初始化、连接或释放步骤；先完成本版本 TDD、codegen 与真实 receipt，才消费该文件。 |',
    '| 签名 | export function '+api+'(name: string): string; 直接调用并同步返回，不是 Promise、工厂或结果信封。 |',
    '| 输入 | name 是必填 string，无默认值；省略/undefined、null、number、boolean、array 和 object 都以 typeof name !== "string" 拒绝。空串合法；字符串除 "closed" 和 "unavailable" 两个精确哨兵外均按原值保留，不 trim、不限制长度或字符，也不解析 ID、路径、URL 或凭证。 |',
    '| 类型 | 唯一参数为 JavaScript string，成功值为 string；失败同步抛出 Error 或 TypeError，稳定 code 为 Error 实例的 string 属性，另有标准 name/message。无回调、嵌套对象、联合返回或隐藏依赖类型。 |',
    '| 结果 | 成功精确等于 '+JSON.stringify(prefix)+' + name + '+JSON.stringify(suffix)+'；例如 '+api+'("Ada") 返回 '+JSON.stringify(success)+'，'+api+'("") 返回 '+JSON.stringify(prefix+suffix)+'。此返回只证明本次函数求值，不能证明 AIT 生成、receipt 或完整验收通过。 |',
    '| 非法输入 | typeof name !== "string" 时抛 TypeError，message="string required"，code="USAGE_ERROR"；先于任何字符串哨兵判断；例如 '+api+'(42)。 |',
    '| 状态边界 | name 精确等于 "closed" 时抛 Error，message="closed"，code="PHASE_NOT_OPEN"；这是此夹具的输入哨兵，不读取或改变 AIT phase 或任何持久状态。 |',
    '| 失败恢复 | name 精确等于 "unavailable" 时抛 Error，message="unavailable"，code="GREETING_UNAVAILABLE"；调用方捕获后停止本次函数调用，不自动重试或换身份；相同参数重复仍抛同码，没有隐藏任务可续办。该函数只接收 name；合法名称仍可通过后续独立调用求值。 |',
    '| 状态顺序 | 在声明制品实际存在后 import，再以所选字符串调用；每次求值独立且不改变状态。成功后可继续另一次调用；抛错不会产生成功值。AIT 的 PRD/FSD/TDD 确认、生成回执、真实验收和 merge 仍逐步由公共 API 完成，函数调用不能代替它们。 |',
    '| 副作用 | 函数不写文件、图或配置，不启动进程或 Git，不访问网络/远端，不修改入参或共享状态；成功和三个抛错分支均无外部效果，因此无需补偿或持久恢复记录。 |',
    '| 重复与并发 | 同参数同版本得到同返回或同错误；多个调用互不影响，没有 callback、进度事件、取消、超时或重入写入。同项目 AIT 写调用仍由宿主串行 await，不能把纯函数可并发推广为 AIT 多写安全。 |',
    '| 版本与载体 | '+(old?'原有能力在后继正常迭代中保持，继续从 src/obsolete.mjs 独立导入。':'初始 round=1 使用 "Hello, " 前缀；后续本夹具演进版本使用 "Welcome, "；最终 "!" 与参数规则不变。')+' 这是 Node 内存函数接口，无 CLI、文件结果、取消参数或自动兼容回退。 |',
    '| 完整走查 | 先 import 上述真实模块；try 调用 '+api+'("Ada") 并比较上表精确字符串；再分别调用 42、"closed"、"unavailable" 并在 catch 中检查 error.code；失败分支停止该次调用，后续独立合法参数可重新求值。以下每行是可直接构造的 input JSON 和期望 JSON。 |',
    '| 场景 | input JSON | expected JSON | 后续 |','| --- | --- | --- | --- |',
    '| success | "Ada" | '+JSON.stringify(success)+' | 比较精确字符串后继续独立调用。 |',
    '| invalid_input | 42 | '+rejected('TypeError','string required','USAGE_ERROR')+' | catch 后停止本次调用。 |',
    '| state_boundary | "closed" | '+rejected('Error','closed','PHASE_NOT_OPEN')+' | catch 后停止本次调用，不改变阶段。 |',
    '| failure_recovery | "unavailable" | '+rejected('Error','unavailable','GREETING_UNAVAILABLE')+' | catch 后停止本次调用，不自动重试。 |',
    '| compatibility | "Ada" | '+JSON.stringify(success)+' | 依据本版本制品契约比较，不静默改用另一版本。 |',
  ].join('\n')+'\n';
}
function reviewFixtureInterfaces(context){
  const rules=[
    ['D19.01','入口与环境',['Node.js >=22','import {','无第三方依赖','receipt']],
    ['D19.02','输入',['必填 string','无默认值','null','空串合法','"closed"']],
    ['D19.03','类型',['JavaScript string','Error 或 TypeError','name/message','无回调']],
    ['D19.04','结果',['成功精确等于','返回','不能证明 AIT']],
    ['D19.05','非法输入',['TypeError','message="string required"','code="USAGE_ERROR"']],
    ['D19.06','状态顺序',['每次求值独立','抛错不会产生成功值','公共 API']],
    ['D19.07','副作用',['不写文件','不启动进程','均无外部效果']],
    ['D19.08','失败恢复',['"unavailable"','GREETING_UNAVAILABLE','不自动重试或换身份','相同参数重复']],
    ['D19.09','完整走查',['先 import','"Ada"','42','"closed"','"unavailable"','error.code']],
    ['D19.10','重复与并发',['互不影响','没有 callback','宿主串行 await']],
    ['D19.11','版本与载体',['Node 内存函数接口','无 CLI','自动兼容回退']],
    ['D19.12','完整走查',['input JSON','期望 JSON','失败分支停止']],
  ];
  return {protocol:'interface-review/1',mutationId:nextId(),requestFingerprint:context.request_fingerprint,reviewer:{kind:'model',identity:'actual-docs-consumer'},items:context.targets.map(target=>{
    const candidates=context.sources.filter(source=>source.chunk_id===target.target_chunk&&source.content.includes('export function')).sort((a,b)=>a.content.length-b.content.length),source=candidates[0];assert.ok(source);
    assert.equal(createHash('sha256').update(source.content).digest('hex'),source.hash);const lines=source.content.split('\n'),api=/export function\s+([A-Za-z0-9_]+)/.exec(source.content)?.[1];assert.ok(api);
    const anchor=index=>({sourceId:source.source_id,startLine:index+1,endLine:index+1});
    const row=label=>lines.findIndex(line=>line.startsWith('| '+label+' |'));
    const scenarioRows=new Map();for(const kind of ['success','invalid_input','state_boundary','failure_recovery','compatibility']){const index=row(kind);if(index>=0){const parts=lines[index].split('|').map(value=>value.trim());try{scenarioRows.set(kind,{index,input:JSON.parse(parts[2]),expected:JSON.parse(parts[3]),continuation:parts[4]});}catch{ /* malformed public examples remain blocked */ }}}
    const expectedLines=fixtureInterface(api).split('\n');
    const checks=target.criteria.map(criterion=>{const rule=rules.find(item=>item[0]===criterion);assert.ok(rule);const labels=[rule[1],...(criterion==='D19.05'?['状态边界','失败恢复']:[]),...(criterion==='D19.12'?target.required_scenario_kinds:[])],indexes=labels.map(row),index=indexes[0],text=index<0?'':lines[index],examples=criterion!=='D19.12'||target.required_scenario_kinds.every(kind=>scenarioRows.has(kind)),supported=indexes.every((value,i)=>value>=0&&lines[value]===expectedLines.find(line=>line.startsWith('| '+labels[i]+' |')))&&rule[2].every(value=>text.includes(value))&&examples;
      return {criterion,verdict:supported?'supported':'blocked',rationale:supported?'逐行核对本接口的'+rule[1]+'具体契约及适用分支；精确值与本夹具已声明的程序/TEST预期一致。':'当前接口缺少或不完整：'+rule[1]+'；禁止从实现、宿主记忆或别的 chunk 补为通过。',anchors:indexes.filter(value=>value>=0).map(anchor)};});
    const scenarios=target.required_scenario_kinds.flatMap((kind,index)=>{const found=scenarioRows.get(kind);return found===undefined?[]:[{id:kind+'_'+index,kind,api,inputJson:JSON.stringify(found.input),expectedResultJson:JSON.stringify(found.expected),continuation:found.continuation,basis:[anchor(found.index)]}];});
    return {targetChunk:target.target_chunk,sourceFingerprint:target.source_fingerprint,checks,scenarios};
  })};
}
function moduleBinding(which,units,previous){const isRoot=which===root,owner=isRoot?rootTest:leafTest;return {test_chunk:which+':TEST',kind:'module',test_tdd_roots:previous?.test_tdd_roots??[owner],subjects:isRoot?[root+':engine']:[consumerRole,originalProvider,replacementProvider],child_tests:isRoot?[leaf+':TEST']:[],unit_targets:units,runs:previous?.runs??(isRoot?[{id:'module_root',test_tdd_root:owner,scenario_chunk:owner+':TEST'},{id:'module_root_independent',test_tdd_root:owner,scenario_chunk:owner+':TEST'}]:[{id:'module_leaf',test_tdd_root:owner,scenario_chunk:owner+':TEST'}])};}
function unitBinding(owner,testRoot,run){return {test_chunk:owner+':TEST',kind:'unit',subjects:[owner],test_tdd_roots:[testRoot],child_tests:[],unit_targets:[],runs:[{id:run,test_tdd_root:testRoot,scenario_chunk:null}]};}
let round=1;
const calls=[],delivered=[],decisionsSeen=[];
const nextId=()=>randomUUID().replaceAll('-','_');
function graphFacts(graph){
  assert.ok(Array.isArray(graph.specs)&&Array.isArray(graph.edges),'Read the actual public graph projection');
  const facts=new Map(),uris=new Map();for(const entry of graph.specs){assert.equal(entry.metadata.source,'spec-evolution/1');assert.ok(!facts.has(entry.chunk_id));assert.equal(typeof entry.metadata.role,'string');assert.ok(entry.metadata.containingChunk===null||typeof entry.metadata.containingChunk==='string');facts.set(entry.chunk_id,{id:entry.chunk_id,file:entry.file,layer:entry.type,containing_chunk:entry.metadata.containingChunk,role:entry.metadata.role});uris.set(entry.uri,entry.chunk_id);}
  const edges=graph.edges.map(edge=>{assert.ok(uris.has(edge.src)&&uris.has(edge.dst));return {src:uris.get(edge.src),dst:uris.get(edge.dst),rel:edge.rel};});
  const tests=graph.specs.filter(entry=>entry.metadata.test_coverage!==undefined).map(entry=>{const value=entry.metadata.test_coverage;const rootFor=file=>{const roots=[...facts.values()].filter(fact=>fact.file===file&&fact.role==='root');assert.equal(roots.length,1);return roots[0].id};return {test_chunk:value.test,kind:value.kind,test_tdd_roots:value.testTdds.map(rootFor),subjects:value.subjects,child_tests:value.childTests,unit_targets:value.unitTargets,runs:value.requiredRuns.map(run=>({id:run.id,test_tdd_root:rootFor(run.testTdd),scenario_chunk:run.scenario}))};});
  const artifacts=graph.specs.filter(entry=>entry.metadata.artifact_binding!==undefined).map(entry=>{const value=entry.metadata.artifact_binding;return {tdd_root:value.owner,target_file:value.target}});
  return {facts,edges,tests,artifacts};
}
function canonicalFact(value){if(Array.isArray(value))return '['+value.map(canonicalFact).join(',')+']';if(value!==null&&typeof value==='object')return '{'+Object.keys(value).sort().map(key=>JSON.stringify(key)+':'+canonicalFact(value[key])).join(',')+'}';return JSON.stringify(value);}
function canonicalCoverage(value){return canonicalFact({...value,test_tdd_roots:[...value.test_tdd_roots].sort(),subjects:[...value.subjects].sort(),child_tests:[...value.child_tests].sort(),unit_targets:[...value.unit_targets].sort(),runs:[...value.runs].sort((a,b)=>a.id.localeCompare(b.id))});}
function selectedTddInput(task,actualGraph){
  const actual=graphFacts(actualGraph),current=actual.facts.get(task.id);
  assert.deepEqual(actualGraph.pending_origins??[],[],'A normal iteration has no unresolved historical source');
  if(current===undefined)return {id:task.id,parent:task.parent};
  const parents=actual.edges.filter(edge=>edge.rel==='details'&&edge.dst===task.id);
  assert.equal(parents.length,1,'The existing TDD keeps its unique design parent');
  return {id:task.id,file:current.file,parent:parents[0].src};
}
function draft(context,actualGraph,intent){
  const c=context.evolution,f=c.scope.file,delta=graph(),wanted=[],actual=graphFacts(actualGraph),wantedFacts=new Map();
  const put=(id,content,parent,role)=>{wanted.push({id,content});wantedFacts.set(id,node(id,f,c.scope.layer,parent,role));};
  const exists=id=>actual.facts.has(id),existingEdges=actual.edges;
  const addEdge=(src,dst,rel)=>{if(!existingEdges.some(edge=>edge.src===src&&edge.dst===dst&&edge.rel===rel))delta.add.push({src,dst,rel});};
  if(c.scope.layer==='prd'){
    put(prd,spec(prd,'完整产品规划','明确一份PRD、持续演进、模块和逐文件测试目标。'),null,'root');
    put(prd+':greeting',requirement(prd+':greeting',round===1?'可验证问候':'保留原身份的问候改进'),prd,'responsibility');
    put(prd+':obsolete',requirement(prd+':obsolete','保留原有问候能力'),prd,'responsibility');
    if(round!==1){put(prd+':suffix',requirement(prd+':suffix','新增但复用原模块的能力'),prd,'responsibility');addEdge(prd+':suffix',root+':engine','derives');}
  }else if(c.scope.layer==='fsd'){
    const isRoot=f===fileOf(root),r=isRoot?root:leaf;
    put(r,fsd(r,isRoot?'根模块':'问候子模块'),null,'root');
    if(isRoot){put(root+':engine',fsd(root+':engine','问候边界',fixtureInterface('greet')),root,'responsibility');
      addEdge(prd,root,'derives');addEdge(prd+':greeting',root+':engine','derives');addEdge(prd+':obsolete',root+':engine','derives');
    }else{
      put(consumerRole,fsd(consumerRole,'可复用问候',fixtureInterface('greet')),leaf,'responsibility');
      put(originalProvider,fsd(originalProvider,'原有问候',fixtureInterface('oldGreeting')),leaf,'responsibility');
      put(replacementProvider,fsd(replacementProvider,'独立兼容入口',fixtureInterface('oldGreeting')),leaf,'responsibility');
      addEdge(root+':engine',leaf,'decomposes');
      if(!exists(consumerRole)){
        delta.add.push(dependency(originalProvider));
        for(const provider of [originalProvider,replacementProvider])delta.interfaces.set.push({boundary_chunk:provider,symbol:'oldGreeting',definition_chunk:provider,implementation_chunk:provider});
        delta.uses.set.push(dependencyUse(originalProvider));
      }
    }
    put(r+':TEST',fsd(r+':TEST','完整模块TEST'),r,'test');
    const previous=actual.tests.find(test=>test.test_chunk===r+':TEST');
    if(previous!==undefined){
      const subjects=[...wantedFacts.values()].filter(fact=>fact.file===f&&fact.layer==='fsd'&&fact.containing_chunk===r&&fact.role==='responsibility').map(fact=>fact.id);
      const edges=[...existingEdges.filter(edge=>!delta.remove.some(removed=>canonicalFact(removed)===canonicalFact(edge))),...delta.add];
      const children=new Set(edges.filter(edge=>edge.rel==='decomposes'&&subjects.includes(edge.src)).map(edge=>edge.dst));
      const directTdds=new Set(edges.filter(edge=>edge.rel==='details'&&subjects.includes(edge.src)&&actual.facts.get(edge.dst)?.layer==='tdd'&&actual.facts.get(edge.dst)?.role==='root').map(edge=>edge.dst));
      const childTests=[...actual.facts.values()].filter(fact=>fact.layer==='fsd'&&fact.role==='test'&&children.has(fact.containing_chunk)).map(fact=>fact.id);
      const unitTargets=actual.tests.filter(test=>test.kind==='unit'&&test.subjects.some(subject=>directTdds.has(subject))).map(test=>test.test_chunk);
      delta.tests.set.push({...previous,subjects,child_tests:childTests,unit_targets:unitTargets});
    }
  }else{
    const owner=c.scope.root_id,target=targets[owner];
    assert.ok(target,'A planned TDD must have an explicit unique artifact target');
    if(exists(owner)){
      const currentBindings=actual.artifacts.filter(binding=>binding.tdd_root===owner);
      assert.equal(currentBindings.length,1,'The existing TDD has one actual graph binding');
      assert.equal(currentBindings[0].target_file,target,'The existing TDD keeps its independently planned target');
    }
    put(owner,tdd(owner,'唯一制品设计',target),null,'root');
    put(owner+':TEST',tdd(owner+':TEST','文件级单元TEST',target),owner,'test');
    addEdge(intent.parent,owner,'details');
    if(owner===obsolete){
      put(compatibilityDetail,spec(compatibilityDetail,'兼容入口设计','将兼容边界的 oldGreeting 契约落到同一文件和唯一制品。'),owner,'responsibility');
      addEdge(replacementProvider,compatibilityDetail,'details');
    }
    if(!exists(owner)){
      delta.artifacts.set.push({tdd_root:owner,target_file:target});
      const isTest=owner===rootTest||owner===leafTest;
      const module=owner===rootTest?root:leaf;
      const previous=c.bindings.tests.find(test=>test.test_chunk===module+':TEST');
      const units=[...new Set([...(previous?.unit_targets??[]),...(isTest?[]:[owner+':TEST'])])];
      const run=isTest?(owner===rootTest?'quality_root':'quality_leaf'):(owner===greet?'unit_greeting':'unit_obsolete');
      delta.tests.set.push(unitBinding(owner,isTest?owner:leafTest,run),moduleBinding(module,units,previous));
    }
  }
  const wantedMap=new Map(wanted.map(item=>[item.id,item]));
  const currentContent=id=>{const expected=c.required_decisions.find(item=>item.id===id).before_hash,candidates=new Set();for(const source of c.sources.filter(item=>item.view==='current'&&item.state==='active'&&item.file===f)){const marker='<!-- @id:'+id+' -->\n',start=source.content.indexOf(marker);if(start<0)continue;const next=source.content.indexOf('\n<!-- @id:',start+marker.length),raw=source.content.slice(start,next<0?undefined:next+1);if(createHash('sha256').update(raw).digest('hex')===expected)candidates.add(raw);}assert.equal(candidates.size,1,'Expected full exact current chunk bytes for '+id);return [...candidates][0];};
  const decisions=[];
  for(const item of c.required_decisions){
    const before=currentContent(item.id),value=wantedMap.get(item.id);
    if(value!==undefined&&before!==value.content)decisions.push({id:item.id,action:'modify',reason:'Update the complete accepted chunk contract',before_hash:item.before_hash,content:value.content});
  }
  let after=null;
  for(const item of wanted){
    if(!exists(item.id))decisions.push({id:item.id,action:'add',reason:'确属缺少的新规划块',content:item.content,placement:{file:f,after_chunk:after}});
    after=item.id;
  }
  for(const [id,fact]of wantedFacts){
    const previous=actual.facts.get(id);
    if(previous===undefined){assert.ok(decisions.some(decision=>decision.id===id&&decision.action==='add'));delta.nodes.set.push(fact);}
    else assert.deepEqual(previous,fact,'Existing facts keep their authoritative identity, file and role');
  }
  delta.artifacts.set=delta.artifacts.set.filter(binding=>!actual.artifacts.some(previous=>canonicalFact(previous)===canonicalFact(binding)));
  delta.tests.set=delta.tests.set.filter(binding=>!actual.tests.some(previous=>canonicalCoverage(previous)===canonicalCoverage(binding)));
  if(c.scope.layer==='fsd')for(const binding of delta.tests.set)assert.ok(c.required_decisions.some(item=>item.id===binding.test_chunk),'Changing module coverage requires its explicit TEST scope');
  for(const fact of delta.nodes.set)assert.ok(decisions.some(decision=>decision.id===fact.id&&(decision.action==='add'||decision.action==='modify')));
  return {decisions,graph:delta};
}
function artifactFor(delivery){
  if(delivery.target_file==='src/greeting.mjs')return 'import { oldGreeting } from "./obsolete.mjs";\nexport function greet(name){oldGreeting(name);return '+JSON.stringify(round===1?'Hello, ':'Welcome, ')+'+name+"!";}\n';
  if(delivery.target_file==='src/obsolete.mjs')return 'export function oldGreeting(name){if(typeof name!=="string")throw Object.assign(new TypeError("string required"),{code:"USAGE_ERROR"});if(name==="closed")throw Object.assign(Error("closed"),{code:"PHASE_NOT_OPEN"});if(name==="unavailable")throw Object.assign(Error("unavailable"),{code:"GREETING_UNAVAILABLE"});return "old "+name;}\n';
  const isRoot=delivery.target_file.includes('root_module'),expected=round===1?'Hello, Ada!':'Welcome, Ada!',quality=isRoot?'quality_root':'quality_leaf';
  const lines=['import test from "node:test";','import assert from "node:assert/strict";','import fs from "node:fs";','import {fileURLToPath} from "node:url";','import {createHash,randomUUID} from "node:crypto";',
    'const invocation=randomUUID();','import * as api from "../src/greeting.mjs";',
    'function runCase(name,body){test(name,async()=>{const trace=process.env.AIT_SYSTEM_CONTRACT_TRACE;assert.ok(trace);const sha=file=>createHash("sha256").update(fs.readFileSync(file)).digest("hex");const mark=stage=>fs.appendFileSync(trace,JSON.stringify({run:name,stage,pid:process.pid,invocation,rssBytes:process.memoryUsage().rss,testSha256:sha(fileURLToPath(import.meta.url)),greetingSha256:sha(greetingFile),legacySha256:sha(legacyFile)})+String.fromCharCode(10));mark("start");try{await body();assert.notEqual(process.env.AIT_SYSTEM_CONTRACT_FAIL_RUN,name,"controlled failure in "+name);}finally{mark("finish");}});}',
    'const greetingFile=fileURLToPath(new URL("../src/greeting.mjs",import.meta.url)),legacyFile=fileURLToPath(new URL("../src/obsolete.mjs",import.meta.url));',
    'function expectCode(call,code){assert.throws(call,{code});}',
    'function expectExports(value,names){assert.deepEqual(Object.keys(value).sort(),[...names].sort());}',
    'function greetingContract(){expectExports(api,["greet"]);assert.equal(api.greet("Ada"),'+JSON.stringify(expected)+');assert.equal(typeof api.greet("Ada"),"string");assert.ok(api.greet("Ada").endsWith("!"));expectCode(()=>api.greet(42),"USAGE_ERROR");expectCode(()=>api.greet("closed"),"PHASE_NOT_OPEN");expectCode(()=>api.greet("unavailable"),"GREETING_UNAVAILABLE");}',
    'async function legacyContract(){assert.equal(fs.existsSync(legacyFile),true);const old=await import("../src/obsolete.mjs");expectExports(old,["oldGreeting"]);assert.equal(old.oldGreeting("Ada"),"old Ada");expectCode(()=>old.oldGreeting(42),"USAGE_ERROR");expectCode(()=>old.oldGreeting("closed"),"PHASE_NOT_OPEN");expectCode(()=>old.oldGreeting("unavailable"),"GREETING_UNAVAILABLE");}',
    'runCase('+JSON.stringify(quality)+',()=>{expectExports({greet(){}},["greet"]);assert.throws(()=>expectExports({},["greet"]),{code:"ERR_ASSERTION"});assert.throws(()=>expectExports({greet(){},extra(){}},["greet"]),{code:"ERR_ASSERTION"});expectCode(()=>{throw Object.assign(Error("known"),{code:"USAGE_ERROR"});},"USAGE_ERROR");assert.throws(()=>expectCode(()=>{},"USAGE_ERROR"),{code:"ERR_ASSERTION"});assert.throws(()=>expectCode(()=>{throw Object.assign(Error("wrong"),{code:"OTHER"});},"USAGE_ERROR"),{code:"ERR_ASSERTION"});});',
    'runCase('+JSON.stringify(isRoot?'module_root':'module_leaf')+',async()=>{greetingContract();await legacyContract();});'];
  if(isRoot)lines.push('runCase("module_root_independent",async()=>{const before=fs.readFileSync(greetingFile);greetingContract();await legacyContract();assert.equal(api.greet("Ada"),'+JSON.stringify(expected)+');assert.deepEqual(fs.readFileSync(greetingFile),before);});');
  else lines.push('runCase("unit_greeting",()=>greetingContract());','runCase("unit_obsolete",async()=>legacyContract());');
  return lines.join('\n')+'\n';
}
function runCommand(run){const owners={quality_root:rootTest,quality_leaf:leafTest,unit_greeting:leafTest,unit_obsolete:leafTest,module_root:rootTest,module_leaf:leafTest,module_root_independent:rootTest};assert.equal(run.test_tdd_root,owners[run.id],'Every required run selects its real test artifact');const target=targets[run.test_tdd_root];assert.ok(target);return '"'+process.execPath+'" --test --test-name-pattern="^'+run.id+'$" "'+target+'"';}
const host={
  async propose(context,intent){assert.ok(context.context_token);assert.ok(context.evolution);const result=host.readGraph===undefined?await createCoreApi().graph.export({version:context.version,includePendingOrigins:true}):await host.readGraph(context.version);assert.equal(result.ok,true,JSON.stringify(result));return draft(context,result.data,intent);},
  async modules(){return [{id:root,parent:prd},{id:leaf,parentSplit:root+':engine',childRootId:leaf}];},
  async tdds(){const tasks=[{id:rootTest,parent:root+':TEST'},{id:leafTest,parent:leaf+':TEST'},{id:greet,parent:leaf+':greeting'},{id:obsolete,parent:leaf+':obsolete'}];return [...tasks,{id:rootTest,parent:root+':TEST'},{id:leafTest,parent:leaf+':TEST'}];},
  async review(context){return reviewFixtureInterfaces(context);},
  async generate(delivery){assert.equal(Buffer.byteLength(delivery.content),delivery.bytes);assert.equal(createHash('sha256').update(delivery.content).digest('hex'),delivery.sha256);assert.ok(delivery.content.includes(delivery.tdd_root));assert.ok(delivery.content.includes('[PRD]-product'));fs.mkdirSync(path.dirname(delivery.target_file),{recursive:true});fs.writeFileSync(delivery.target_file,artifactFor(delivery));delivered.push({root:delivery.tdd_root,token:delivery.generation_token,target:delivery.target_file,version:delivery.version,bytes:delivery.bytes});},

};
`;


const SYSTEM_FLOW_CONTROLLER = String.raw`
import {createCoreApi} from 'ait-core';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
const api=createCoreApi(),reports=[];
const measurements={graphReads:[],discussions:[],testAttempts:[]};
const unwrap=result=>{assert.equal(result.ok,true,JSON.stringify(result));return result.data;};
function reject(result,code){
  assert.equal(result.ok,false,JSON.stringify(result));assert.equal(result.code,code);
  assert.deepEqual(Object.keys(result).sort(),result.details===undefined?['code','error','ok']:['code','details','error','ok']);
  if(code==='TRANSPORT_RESULT_UNKNOWN')assert.equal(Object.hasOwn(result,'details'),false);
}
const call=async(method,input)=>{
  const [group,name]=method.split('.');
  return api[group][name](input);
};
const ok=async(method,input)=>unwrap(await call(method,input));
host.readGraph=version=>call('graph.export',{version,includePendingOrigins:true});
function tree(directory){
  const output={};if(!fs.existsSync(directory))return output;
  function walk(current){for(const entry of fs.readdirSync(current,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name))){
    assert.equal(entry.isSymbolicLink(),false);const full=path.join(current,entry.name);
    if(entry.isDirectory()){if(entry.name!=='.git')walk(full);}else output[path.relative(directory,full).replaceAll('\\','/')]=createHash('sha256').update(fs.readFileSync(full)).digest('hex');}}
  walk(directory);return output;
}
const docs=()=>tree(path.resolve('project-docs'));
const decomposition={src:root+':engine',dst:leaf,rel:'decomposes'};
const additionalDerivation={src:prd+':obsolete',dst:root,rel:'derives'};
const specificationBytes=version=>({baseline:tree(path.resolve('project-docs','docs')),
  current:tree(path.resolve('project-docs','versions',version))});
function graphIdentities(value){
  return value.specs.map(({chunk_id,uri,version})=>canonicalFact({chunk_id,uri,version})).sort();
}
function graphSemantics(value){
  const ids=new Map(value.specs.map(({uri,chunk_id})=>[uri,chunk_id]));
  assert.equal(ids.size,value.specs.length,'Each graph node owns one unique URI');
  return {
    specs:value.specs.map(({uri,version,...meaning})=>canonicalFact(meaning)).sort(),
    edges:value.edges.map(({src,dst,...meaning})=>{
      assert.ok(ids.has(src)&&ids.has(dst),'The exported edge endpoints resolve inside the selected graph');
      return canonicalFact({...meaning,src:ids.get(src),dst:ids.get(dst)});
    }).sort(),
  };
}
function assertEdge(value,edge,count=1){
  assert.equal(graphFacts(value).edges.filter(item=>canonicalFact(item)===canonicalFact(edge)).length,count,canonicalFact(edge));
}
function assertDependency(value,provider){
  const other=provider===originalProvider?replacementProvider:originalProvider;
  assertEdge(value,dependency(provider));assertEdge(value,dependency(other),0);
  const metadata=id=>value.specs.find(entry=>entry.chunk_id===id)?.metadata;
  assert.deepEqual(metadata(consumerRole)?.dependency_uses,[{
    consumer:consumerRole,provider,boundaryConsumer:consumerRole,boundaryProvider:provider,symbols:['oldGreeting'],
  }]);
  for(const boundary of [originalProvider,replacementProvider]){
    const exports=metadata(boundary)?.interface_exports;
    assert.equal(exports?.length,1);
    const [{contractSha256,...binding}]=exports;
    assert.match(contractSha256,/^[0-9a-f]{64}$/);
    assert.deepEqual(binding,{boundary,symbol:'oldGreeting',definition:boundary,implementation:boundary});
  }
}
function assertArtifactTrace(value){
  const actual=graphFacts(value);
  assert.deepEqual(actual.artifacts.filter(binding=>binding.target_file==='src/greeting.mjs'),[{tdd_root:greet,target_file:'src/greeting.mjs'}]);
  assert.deepEqual(actual.facts.get(greet),node(greet,fileOf(greet),'tdd',null,'root'));
  assert.deepEqual(actual.facts.get(consumerRole),node(consumerRole,fileOf(leaf),'fsd',leaf,'responsibility'));
  assert.deepEqual(actual.facts.get(root+':engine'),node(root+':engine',fileOf(root),'fsd',root,'responsibility'));
  assert.deepEqual(actual.facts.get(prd+':greeting'),node(prd+':greeting',fileOf(prd),'prd',prd,'responsibility'));
  for(const edge of [{src:consumerRole,dst:greet,rel:'details'},decomposition,{src:prd+':greeting',dst:root+':engine',rel:'derives'}])assertEdge(value,edge);
  assert.deepEqual(actual.artifacts.filter(binding=>binding.target_file==='src/obsolete.mjs'),[{tdd_root:obsolete,target_file:'src/obsolete.mjs'}]);
  assert.deepEqual(actual.facts.get(compatibilityDetail),node(compatibilityDetail,fileOf(obsolete),'tdd',obsolete,'responsibility'));
  assertEdge(value,{src:originalProvider,dst:obsolete,rel:'details'});
  assertEdge(value,{src:replacementProvider,dst:compatibilityDetail,rel:'details'});
}
async function specifiedGraph(version,stage){
  const fixture=()=>tree(process.cwd()),before=fixture();
  let start=performance.now();
  const nodeGraph=await ok('graph.export',{version}),nodeMs=performance.now()-start;
  assert.deepEqual(fixture(),before,'Node graph export preserves fixture bytes and paths');
  let stdoutBytes;
  start=performance.now();
  const cliGraph=unwrap(installedCli(['specgraph','export','--version',version],process.cwd(),bytes=>{stdoutBytes=bytes;}));
  const cliMs=performance.now()-start;
  assert.deepEqual(fixture(),before,'CLI graph export preserves fixture bytes and paths');
  assert.deepEqual(graphIdentities(cliGraph),graphIdentities(nodeGraph));
  assert.deepEqual(graphSemantics(cliGraph),graphSemantics(nodeGraph));
  measurements.graphReads.push({version,stage,nodeMs,cliMs,cliStdoutBytes:stdoutBytes,
    nodeGraphJsonBytes:Buffer.byteLength(JSON.stringify(nodeGraph)),nodes:nodeGraph.specs.length,edges:nodeGraph.edges.length,
    reporterRssBytes:process.memoryUsage().rss});
  return nodeGraph;
}
async function assertParentGraph(version,expected,stage){
  const parent=await specifiedGraph(version,stage);
  assert.deepEqual(graphIdentities(parent),graphIdentities(expected));
  assert.deepEqual(graphSemantics(parent),graphSemantics(expected));
  return parent;
}
async function assertEmptyDelta(version,parent){
  const files=Object.keys(docs()),worktree=Object.keys(tree(path.resolve('project-docs','versions',version)));
  assert.ok(files.every(file=>!['specgraph-'+version+'.yaml','chunks-index-'+version+'.yaml'].includes(path.posix.basename(file))),
    'Opening an empty delta must not materialize a full graph or chunk index');
  assert.ok(worktree.every(file=>!file.endsWith('.md')||file==='state.md'),'Opening an empty delta must not copy specification Markdown');
  const child=await specifiedGraph(version,'empty-delta');
  assert.deepEqual(graphSemantics(child),graphSemantics(parent));
  for(const entry of child.specs){
    assert.equal(entry.version,version);
    assert.equal(entry.uri,'spec:'+entry.type+':'+version+':'+entry.chunk_id);
  }
  assertEdge(child,decomposition);
  assertDependency(child,version==='v0.3'?replacementProvider:originalProvider);
  assertArtifactTrace(child);
}
function git(directory,args){const result=spawnSync('git',['--no-optional-locks',...args],{cwd:directory,encoding:'utf8',windowsHide:true,env:process.env});assert.equal(result.status,0,result.stderr);return result.stdout.trim();}
const heads=()=>[process.cwd(),path.resolve('project-docs')].map(directory=>git(directory,['rev-parse','HEAD']));
async function write(layer,task,request,scope='normal',unchangedTargets){
  const decomposing=task.parentSplit!==undefined,method=decomposing?'fsd.decompose':layer+'.create';
  const version=(await ok('session.get')).active_version;
  const intent=layer==='tdd'?selectedTddInput(task,await ok('graph.export',{version,includePendingOrigins:true})):
    decomposing?{parentSplit:task.parentSplit,childRootId:task.childRootId}:{id:task.id,...(task.parent===undefined?{}:{parent:task.parent}),...(task.file===undefined?{}:{file:task.file})};
  const analysis={protocol:'spec-evolution/1',kind:'analyze',...(layer==='prd'?{userRequest:request}:{})};
  const analysisStart=performance.now();
  const context=await ok(method,{...intent,evolution:analysis});
  const analysisMs=performance.now()-analysisStart;
  assert.equal(context.mode,'discussion-context');assert.equal(context.evolution.original_request,request);
  if(scope==='provider-review'||scope==='replace-dependency')measurements.discussions.push({version,scope,analysisMs,
    sourceItems:context.evolution.sources.length,publicSourceContentBytes:context.evolution.sources.reduce((bytes,source)=>bytes+Buffer.byteLength(source.content),0),
    reporterRssBytes:process.memoryUsage().rss});
  let proposal=await host.propose(context,intent);
  const apply=proposal=>({ ...intent,contextToken:context.context_token,evolution:{...analysis,kind:'apply',...proposal} });
  if(scope==='sparse-first'){
    assert.deepEqual(proposal.decisions.map(item=>[item.id,item.action]),[[prd+':greeting','modify'],[prd+':suffix','add']]);
    proposal={decisions:[proposal.decisions[0]],graph:graph()};
    const before=docs(),original=await ok('graph.export',{version}),state=await ok('version.inspect',{version});
    const complete=context.evolution.sources.filter(source=>source.view==='current'&&source.state==='active'&&
      source.projection==='document'&&source.file===fileOf(prd));
    assert.equal(complete.length,1,'Ordinary iteration must receive the complete current PRD');
    const baseline=fs.readFileSync(path.resolve('project-docs','docs',fileOf(prd)));
    assert.deepEqual(Buffer.from(complete[0].content),baseline);
    assert.equal(complete[0].hash,createHash('sha256').update(baseline).digest('hex'));
    assert.deepEqual(complete[0].covered_chunks.map(chunk=>chunk.id).sort(),[prd,prd+':greeting',prd+':obsolete']);
    const shared=prd+':obsolete',source=context.evolution.required_decisions.find(item=>item.id===shared);assert.ok(source);
    for(const action of ['keep','delete']){
      const historyAction={id:shared,action,before_hash:source.before_hash,reason:'Explicit historical action in a current write'};
      reject(await call(method,apply({...proposal,decisions:[...proposal.decisions,historyAction]})),'USAGE_ERROR');
    }
    const forbidden=graph();forbidden.nodes.remove.push(shared);
    reject(await call(method,apply({...proposal,graph:forbidden})),'USAGE_ERROR');
    assert.deepEqual(docs(),before);assert.deepEqual(await ok('graph.export',{version}),original);assert.deepEqual(await ok('version.inspect',{version}),state);
    calls.push('shared-removal-rejected:'+version);
  }
  if(scope==='sparse-second'){
    assert.deepEqual(proposal.decisions.map(item=>[item.id,item.action]),[[prd+':suffix','add']]);
    const complete=context.evolution.sources.filter(source=>source.view==='current'&&source.projection==='document'&&
      source.file===fileOf(prd));
    assert.equal(complete.length,1,'The second discussion must include the complete revised PRD');
    assert.deepEqual(complete[0].covered_chunks.map(chunk=>chunk.id).sort(),[prd,prd+':greeting',prd+':obsolete']);
    assert.ok(complete[0].content.includes('保留原身份的问候改进')&&complete[0].content.includes('保留原有问候能力'));
  }
  if(scope==='edge-only'){
    assert.equal(layer,'prd');
    assert.equal(context.evolution.scope.file,fileOf(prd));
    assert.ok(context.evolution.required_decisions.some(({id})=>id===additionalDerivation.src));
    assert.deepEqual(proposal,{decisions:[],graph:graph()});
    proposal.graph.add.push(additionalDerivation);
  }
  if(scope==='provider-review'||scope==='replace-dependency'){
    const targets=context.evolution.pending.filter(item=>item.file===fileOf(leaf)).flatMap(item=>item.targets??[]);
    const pending=id=>targets.find(item=>item.id===id);
    const selected=context.evolution.required_decisions.map(item=>item.id);
    if(scope==='provider-review'){
      assert.deepEqual(selected.sort(),[leaf,originalProvider,replacementProvider].sort());
      assert.equal(pending(consumerRole)?.state,'blocked');
      assert.deepEqual(pending(consumerRole)?.blocked_by,[originalProvider]);
      assert.deepEqual(proposal.decisions,[]);
      assert.deepEqual(proposal.graph,graph());
    }else{
      assert.deepEqual(selected,[consumerRole]);
      assert.equal(pending(consumerRole)?.state,'ready');
      assert.deepEqual(pending(consumerRole)?.blocked_by,[]);
      const uses=context.evolution.dependency_uses.filter(use=>use.consumer_chunk===consumerRole);
      assert.deepEqual(uses,[dependencyUse(originalProvider)]);
      assert.ok(context.evolution.interfaces.some(binding=>binding.boundary_chunk===originalProvider&&
        binding.definition_chunk===originalProvider&&binding.implementation_chunk===originalProvider&&binding.symbol==='oldGreeting'));
      assert.deepEqual(proposal.decisions.map(({id,action})=>[id,action]),[[consumerRole,'modify']]);
      assert.deepEqual(proposal.graph,graph());
      proposal.graph.remove.push(dependency(originalProvider));
      proposal.graph.add.push(dependency(replacementProvider));
      proposal.graph.uses.remove.push({consumer_chunk:consumerRole,provider_chunk:originalProvider,symbol:'oldGreeting'});
      proposal.graph.uses.set.push(dependencyUse(replacementProvider));
    }
  }
  if(scope==='closure'){
    assert.deepEqual(proposal.decisions,[],'Complete unchanged analysis has no body decisions');
    assert.deepEqual(proposal.graph,graph(),'An unchanged analysis keeps the same graph');
    if(unchangedTargets!==undefined){
      const required=context.evolution.required_decisions.map(({id})=>id).sort();
      assert.deepEqual(required,unchangedTargets);
      for(const id of required){
        assert.ok(context.evolution.upstream_changes.some(change=>change.target_ids.includes(id)&&
          (change.before!==null||change.after!==null)),'Missing actual upstream material for '+id);
      }
    }
  }
  if(scope==='root-review'){
    assert.deepEqual(context.evolution.required_decisions.map(({id})=>id),[root]);
    const changes=context.evolution.upstream_changes;
    assert.deepEqual(changes.map(change=>[change.source_id,change.target_ids]),[[additionalDerivation.src,[root]]]);
    assert.ok(changes[0].before&&changes[0].after);
    assert.equal(changes[0].before,changes[0].after,'The confirmed source changed its derivation, not its text');
    assert.deepEqual(proposal,{decisions:[],graph:graph()});
  }
  const checksUnchangedBytes=['edge-only','provider-review','root-review'].includes(scope);
  const before=checksUnchangedBytes?specificationBytes(version):null;
  const beforeGraph=scope==='replace-dependency'?await specifiedGraph(version,'before-swap'):
    checksUnchangedBytes?await ok('graph.export',{version}):null;
  if(scope==='provider-review'){
    assertDependency(beforeGraph,originalProvider);
    const beforeAttempt=docs(),beforeStatus=await ok('version.inspect',{version});
    const premature=graph();
    premature.remove.push(dependency(originalProvider));
    premature.uses.remove.push({consumer_chunk:consumerRole,provider_chunk:originalProvider,symbol:'oldGreeting'});
    const rejected=await call(method,apply({decisions:[],graph:premature}));
    reject(rejected,'SPEC_INVALID');
    const message='Target '+consumerRole+' is waiting for provider '+originalProvider;
    assert.equal(rejected.error,message);
    assert.deepEqual(rejected.details,{effect:'none',retryable:false,issues:[{
      code:'IMPACT_UNRESOLVED',message,chunk_id:consumerRole,file:fileOf(leaf),
    }]});
    assert.deepEqual(docs(),beforeAttempt);
    assert.deepEqual(await ok('graph.export',{version}),beforeGraph);
    assert.deepEqual(await ok('version.inspect',{version}),beforeStatus);
  }
  const result=await ok(method,apply(proposal));
  const actions=items=>items.map(({id,action})=>id+':'+action).sort();
  assert.deepEqual(actions(result.evolution.decisions),actions(proposal.decisions));
  assert.deepEqual(result.evolution.staged_deletions,[]);
  if(checksUnchangedBytes)assert.deepEqual(specificationBytes(version),before,'The scoped write preserves specification bytes');
  if(scope==='edge-only'){
    assert.equal(result.phase,'prd-creating');
    const after=await ok('graph.export',{version});
    const expected=structuredClone(beforeGraph);
    const source=expected.specs.find(entry=>entry.chunk_id===additionalDerivation.src);
    const destination=expected.specs.find(entry=>entry.chunk_id===additionalDerivation.dst);
    assertEdge(beforeGraph,additionalDerivation,0);
    expected.edges.push({src:source.uri,dst:destination.uri,rel:additionalDerivation.rel,weight:1,metadata:{source:'spec-evolution/1'}});
    assert.deepEqual(graphIdentities(after),graphIdentities(expected));
    assert.deepEqual(graphSemantics(after),graphSemantics(expected));
    assertEdge(after,additionalDerivation);
    assertEdge(after,{...additionalDerivation,dst:root+':engine'});
    calls.push('edge-only:'+version);
  }
  if(scope==='root-review'||scope==='provider-review'){
    const after=await ok('graph.export',{version});
    assert.deepEqual(graphIdentities(after),graphIdentities(beforeGraph));
    assert.deepEqual(graphSemantics(after),graphSemantics(beforeGraph));
    if(scope==='provider-review')assertDependency(after,originalProvider);
  }
  if(scope==='replace-dependency'){
    assertDependency(beforeGraph,originalProvider);
    const expected=structuredClone(beforeGraph);
    const consumer=expected.specs.find(entry=>entry.chunk_id===consumerRole);
    const previous=expected.specs.find(entry=>entry.chunk_id===originalProvider);
    const next=expected.specs.find(entry=>entry.chunk_id===replacementProvider);
    assert.equal(consumer.metadata.containingChunk,leaf);
    assert.equal(previous.metadata.containingChunk,leaf);
    assert.equal(next.metadata.containingChunk,leaf);
    const replaced=expected.edges.find(edge=>edge.rel==='depends_on'&&edge.src===consumer.uri&&edge.dst===previous.uri);
    replaced.dst=next.uri;
    consumer.metadata.dependency_uses[0].provider=replacementProvider;
    consumer.metadata.dependency_uses[0].boundaryProvider=replacementProvider;
    const after=await specifiedGraph(version,'after-swap');
    assert.deepEqual(graphIdentities(after),graphIdentities(expected));
    assert.deepEqual(graphSemantics(after),graphSemantics(expected));
    assert.equal(after.edges.length,beforeGraph.edges.length);
    assertDependency(after,replacementProvider);assertArtifactTrace(after);
    calls.push('dependency-replaced:'+version);
  }
  decisionsSeen.push(...proposal.decisions.map(item=>item.action));
  return result;
}
async function closeCurrentTddTests(version,request){
  const inspection=await ok('version.inspect',{version}),beforeGraph=await ok('graph.export',{version,includePendingOrigins:true}),actual=graphFacts(beforeGraph),files=new Map();
  assert.equal(inspection.evolution.pending.filter(item=>item.layer==='fsd').length,0,'Current TDD TEST review cannot consume an unresolved FSD obligation');
  for(const pending of inspection.evolution.pending.filter(item=>item.layer==='tdd')){
    const roots=[...actual.facts.values()].filter(fact=>fact.file===pending.file&&fact.layer==='tdd'&&fact.role==='root');
    assert.equal(roots.length,1,'Finite TEST closure requires a unique actual current TDD file');assert.equal(roots[0].id,pending.root_id);
    assert.ok(Object.hasOwn(targets,roots[0].id),'The pending file belongs to this fixture');
    const causes=pending.causes;
    const ready=new Map((pending.targets??[]).map(target=>[target.id,target]));
    assert.ok(causes.length>0&&causes.every(id=>{
      const fact=actual.facts.get(id),target=ready.get(id);
      return fact?.file===pending.file&&fact.layer==='tdd'&&target?.state==='ready'&&target.sources.length>0;
    }),'Each unchanged TDD target needs a current owner and a real selected source');
    const task=files.get(pending.file)??{id:roots[0].id,file:pending.file,targets:new Set()};
    for(const id of causes)task.targets.add(id);
    files.set(pending.file,task);
  }
  const documents=()=>({baseline:tree(path.resolve('project-docs','docs')),prd:tree(path.resolve('project-docs','versions',version,'prd')),
    fsd:tree(path.resolve('project-docs','versions',version,'fsd')),tdd:tree(path.resolve('project-docs','versions',version,'tdd'))});
  const beforeDocuments=documents(),tasks=[...files.values()].sort((a,b)=>a.file.localeCompare(b.file));
  assert.ok(tasks.length<=[...actual.facts.values()].filter(fact=>fact.layer==='tdd'&&fact.role==='root').length);
  for(const task of tasks){
    await write('tdd',task,request,'closure',[...task.targets].sort());
    calls.push('tdd-test-closure:'+version+':'+task.id);
  }
  assert.deepEqual(documents(),beforeDocuments,'Finite TDD TEST closure preserves all specification document bytes');
  const afterGraph=await ok('graph.export',{version,includePendingOrigins:true});
  assert.equal(canonicalFact(afterGraph),canonicalFact(beforeGraph),'Finite TDD TEST closure preserves exact current graph facts');
  const after=await ok('version.inspect',{version});
  assert.equal(after.evolution.pending.filter(item=>item.layer==='tdd'||item.layer==='fsd').length,0,'One review of current TEST targets closes all actual same-layer obligations');
}
async function confirmDesignLayer(version,layer,expected,review){
  const confirmed=await ok(layer+'.confirm',review===undefined?undefined:{review});
  assert.equal(confirmed.version,version);
  assert.equal(confirmed.phase,layer+'-confirm');
  assert.deepEqual([...confirmed.confirmed].sort(),[...expected].sort(),'All effective '+layer.toUpperCase()+' chunks in '+version);
}
async function design(version,iteration,expectedBase,parentGraph){
  round=iteration;
  const request=iteration===1?'建立完整系统和问候能力':iteration===2?'修改现有问候并新增同模块需求':'完整复核现有产品与模块并继续交付';
  const opened=await ok('version.create',{version});assert.equal(opened.based_on,expectedBase);assert.equal(opened.graph_schema,'ait-specgraph/1');
  if(expectedBase!==null)await assertEmptyDelta(version,parentGraph);
  let result;
  if(iteration===2){
    await write('prd',{id:prd},request,'sparse-first');
    result=await write('prd',{id:prd},request,'sparse-second');
    await write('prd',{id:prd},request,'edge-only');
    const status=await ok('version.status',{version});assert.deepEqual(status.by_action,{modify:1,add:1});
  }else result=await write('prd',{id:prd},request,iteration===3?'closure':'normal');
  await confirmDesignLayer(version,'prd',[prd,prd+':greeting',prd+':obsolete',...(iteration===1?[]:[prd+':suffix'])]);
  const modules=await host.modules(result);
  for(const task of modules){
    if(iteration===2&&task.id===root){
      const applied=await write('fsd',task,request);
      assert.deepEqual(applied.evolution.decisions,[{id:root+':engine',action:'modify'}]);
      await write('fsd',task,request,'root-review');
    }else if(iteration===2&&task.id===leaf){
      await write('fsd',task,request,'provider-review');
      await write('fsd',task,request,'replace-dependency');
      await assertParentGraph(expectedBase,parentGraph,'parent-during-child');
    }else await write('fsd',task,request);
  }
  assert.deepEqual((await ok('version.inspect',{version})).evolution.pending.filter(item=>item.layer==='fsd'),[],
    'The individual FSD discussions close all selected design obligations');
  const review=await ok('fsd.confirm',{reviewContext:true}),submission=await host.review(review);assert.ok(submission.items.every(item=>item.checks.every(check=>check.verdict!=='blocked')&&item.scenarios.length>0),'The actual source must support every applicable criterion and scenario');await confirmDesignLayer(version,'fsd',[root,root+':engine',root+':TEST',leaf,consumerRole,originalProvider,replacementProvider,leaf+':TEST'],submission);
  const tasks=await host.tdds(),tddDecisions=[];
  for(const task of tasks){
    const applied=await write('tdd',task,request);
    tddDecisions.push(...applied.evolution.decisions.map(({id,action})=>[id,action]));
  }
  if(iteration>1)assert.deepEqual(tddDecisions,iteration===2?[[greet,'modify']]:[],
    'Inherited TDD bodies and their target projections produce no write decisions');
  await closeCurrentTddTests(version,request);
  if(iteration===1){
    const before=docs();
    reject(await call('delivery.prepare',{tddRootId:greet,version}),'TDD_NOT_CONFIRMED');
    assert.deepEqual(docs(),before,'Generation before TDD confirmation cannot publish a delivery');
  }
  await confirmDesignLayer(version,'tdd',[...Object.keys(targets).flatMap(owner=>[owner,owner+':TEST']),compatibilityDetail]);
  return [...new Set(tasks.map(task=>task.id))];
}
async function generate(version,roots,{missingReceipt=false,restore=false,corruptSource=false}={}){
  let pending=null;
  const generationBefore=await ok('generation.status',{version}),verificationBefore=await ok('generation.verifyReceipts',{version});
  const reusable=verificationBefore.passed===true&&verificationBefore.findings.length===0&&
    (generationBefore.pending_origin_targets??[]).length===0&&(generationBefore.retirements??[]).every(item=>item.status==='deleted'&&item.findings.length===0)&&
    roots.every(id=>generationBefore.items.filter(item=>item.tdd_root===id&&item.target_file===targets[id]&&item.artifact_state==='loaded'&&typeof item.artifact_sha256==='string'&&item.findings.length===0).length===1);
  if(round===3){
    assert.equal(reusable,true,'A complete unchanged iteration must expose real owner-verified normal baseline reuse');
    assert.equal(generationBefore.items.length,roots.length);assert.ok(generationBefore.items.every(item=>item.delivery_present===false&&item.receipt_present===false),'Normal baseline reuse must not be fabricated as a new delivery or receipt');
   assert.equal(missingReceipt,false);assert.equal(restore,false);assert.equal(corruptSource,false);
    calls.push('normal-baseline-reuse:'+version);return;
  }
  if(corruptSource){
    const source=path.resolve('project-docs','versions',version,fileOf(greet)),before=fs.readFileSync(source);
    const guard=unwrap(await call('guard.evaluate',{toolName:'write',input:{path:source}}));assert.equal(guard.decision,'block');
    fs.unlinkSync(source);const damaged=docs();
    try{reject(await call('delivery.prepare',{tddRootId:greet,version}),'SOURCE_MISSING');assert.deepEqual(docs(),damaged);}
    finally{fs.writeFileSync(source,before);}
  }
  for(const id of roots){
    const target=targets[id],expected=Buffer.from(artifactFor({target_file:target}),'utf8');
    const current=fs.existsSync(target)?fs.readFileSync(target):null;
    if(current!==null&&current.equals(expected)){
      const items=generationBefore.items.filter(item=>item.tdd_root===id&&item.target_file===target);
      assert.equal(items.length,1,'An unchanged artifact needs one actual owner status: '+id);
      const item=items[0],sha256=createHash('sha256').update(current).digest('hex');
      assert.equal(item.artifact_state,'loaded');assert.equal(item.artifact_sha256,sha256);
      assert.deepEqual(item.findings,[],'An unchanged artifact needs current valid reuse or receipt evidence: '+id);
      assert.equal((generationBefore.pending_origin_targets??[]).some(origin=>origin.tdd_root===id),false,'An unresolved original owner cannot supply reuse: '+id);
      assert.equal((generationBefore.retirements??[]).some(retirement=>retirement.tdd_root===id),false,'A retirement obligation cannot supply write reuse: '+id);
      if(item.receipt_present)assert.equal(item.receipt_artifact_sha256,sha256,'Reuse the actual current receipt only while its artifact hash matches: '+id);
      else assert.equal(item.delivery_present,false,'A delivery without a receipt is not normal baseline reuse: '+id);
      calls.push((item.receipt_present?'current-receipt-reuse:':'normal-baseline-reuse:')+version+':'+id);
      continue;
    }
    const delivery=await ok('delivery.prepare',{tddRootId:id,version});
    assert.equal(delivery.tdd_root,id);assert.equal(delivery.target_file,target);
    assert.equal(delivery.bytes,Buffer.byteLength(delivery.content));assert.equal(delivery.sha256,createHash('sha256').update(delivery.content).digest('hex'));
    assert.equal(Object.hasOwn(delivery,'bundle_path'),false);assert.ok(delivery.content.includes('[PRD]-product'));
    await host.generate(delivery);
    if(missingReceipt&&id===greet)pending=delivery;
    else{const receipt=await ok('generation.registerReceipt',{generationToken:delivery.generation_token});assert.equal(receipt.artifact_sha256,createHash('sha256').update(fs.readFileSync(delivery.target_file)).digest('hex'));}
  }
  if(pending!==null){
    const policy=await ok('governance.getPolicy');assert.ok(['report','block'].includes(policy.generation_receipts.enforcement));
    const state=await ok('generation.status',{version,tddRootId:greet});assert.equal(state.enforcement,policy.generation_receipts.enforcement);assert.equal(state.items[0].receipt_present,false);
    assert.ok(state.items[0].findings.some(item=>item.code==='GENERATION_RECEIPT_MISSING'));
    const before=docs();reject(await call('version.confirm',{version}),'GENERATION_INVALID');assert.deepEqual(docs(),before);
    await ok('generation.registerReceipt',{generationToken:pending.generation_token});
  }
  if(restore){
    const sourceTree=tree(path.resolve('project-docs','versions',version)),graphBefore=await ok('graph.export');
    const rollback={kind:'artifacts',tddRootIds:[greet]},beforePreview=docs(),preview=await ok('version.revert',{version,preview:true,rollback});
    assert.equal(preview.scope.kind,'artifacts');assert.ok(preview.paths.includes('src/greeting.mjs'));assert.deepEqual(docs(),beforePreview);
    const request={version,confirm:true,expectedFingerprint:preview.fingerprint,rollback};
    const result=await ok('version.revert',request);assert.equal(result.rollback.remote_changed,false);assert.equal(result.rollback.kind,'artifacts');assert.deepEqual(result.rollback.invalidated_tdds,[greet]);
    assert.deepEqual(tree(path.resolve('project-docs','versions',version)),sourceTree);assert.deepEqual(await ok('graph.export'),graphBefore);
    const previous=await import(pathToFileURL(path.resolve('src/greeting.mjs')).href+'?artifact-restored');assert.equal(previous.greet('Ada'),'Hello, Ada!');
    const receiptState=await ok('generation.status',{version,tddRootId:greet});assert.equal(receiptState.items[0].receipt_present,false);
    const redelivery=await ok('delivery.prepare',{tddRootId:greet,version});await host.generate(redelivery);await ok('generation.registerReceipt',{generationToken:redelivery.generation_token});
  }
  const verified=await ok('generation.verifyReceipts',{version});assert.equal(verified.passed,true);assert.deepEqual(verified.findings,[]);
}
function trace(){
  const file=process.env.AIT_SYSTEM_CONTRACT_TRACE;
  const content=fs.existsSync(file)?fs.readFileSync(file,'utf8').trim():'';
  return content===''?[]:content.split('\n').map(line=>JSON.parse(line));
}
function installedCli(args,cwd=process.cwd(),observeStdout){
  const executed=spawnSync(process.execPath,[process.argv[2],...args],{cwd,encoding:'utf8',windowsHide:true,env:process.env});
  assert.ifError(executed.error);
  if(observeStdout)observeStdout(Buffer.byteLength(executed.stdout));
  const envelope=JSON.parse(executed.stdout);
  assert.equal(executed.status,envelope.ok?0:1,executed.stderr);
  return envelope;
}
function checkInvocation(required,evidence,events,seen,failed,retained){
  const blocked=failed?['module_root','module_root_independent']:[];
  assert.equal(evidence.length,required.length);
  assert.deepEqual(evidence.map(item=>item.run_id).sort(),required.map(item=>item.id).sort());
  assert.equal(new Set(evidence.map(item=>item.plan_id)).size,1);
  for(const run of required){
    const item=evidence.find(candidate=>candidate.run_id===run.id),actual=events.filter(event=>event.run===run.id);
    assert.equal(item.test_chunk,run.test_chunk);
    const previous=retained.find(candidate=>candidate.run_id===run.id);
    if(previous!==undefined){
      assert.equal(previous.status,'passed');
      assert.deepEqual(item,previous,'Retry must preserve the original execution identity, times and result for '+run.id);
      assert.deepEqual(actual,[],'Retry must not restart already passed '+run.id);
      continue;
    }
    assert.ok(item.evidence_id&&!seen.has(item.evidence_id));seen.add(item.evidence_id);
    assert.match(item.source_fingerprint,/^[a-f0-9]{64}$/);
    assert.equal(item.log_ref,null);assert.equal(item.signal,null);
    if(blocked.includes(run.id)){
      assert.equal(item.status,'not_run');assert.match(item.reason,/prerequisite/i);
      assert.deepEqual([item.started_at,item.finished_at,item.exit_code,actual],[null,null,null,[]]);
      continue;
    }
    assert.equal(item.status,run.id===failed?'failed':'passed');
    assert.equal(item.exit_code,run.id===failed?1:0);
    if(run.id===failed)assert.ok(item.reason);
    assert.ok(Number.isFinite(Date.parse(item.started_at))&&Date.parse(item.finished_at)>=Date.parse(item.started_at));
    assert.deepEqual(actual.map(event=>event.stage),['start','finish']);
    assert.equal(actual[0].pid,actual[1].pid);assert.equal(actual[0].invocation,actual[1].invocation);
    const rawHash=file=>createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    for(const event of actual)assert.deepEqual([event.testSha256,event.greetingSha256,event.legacySha256],
      [rawHash(targets[run.test_tdd_root]),rawHash(targets[greet]),rawHash(targets[obsolete])]);
  }
  const started=events.filter(event=>event.stage==='start');
  const retainedIds=retained.map(item=>item.run_id);
  assert.deepEqual(started.map(event=>event.run).sort(),required.map(item=>item.id)
    .filter(id=>!blocked.includes(id)&&!retainedIds.includes(id)).sort());
  assert.equal(new Set(started.map(event=>event.invocation)).size,started.length,'Every started run has its own actual process');
  if(!failed)for(const id of ['module_root','module_root_independent']){
    const leafFinished=events.findIndex(item=>item.run==='module_leaf'&&item.stage==='finish');
    const rootStarted=events.findIndex(item=>item.run===id&&item.stage==='start');
    assert.ok(leafFinished>=0&&leafFinished<rootStarted,'Parent '+id+' must follow the passing leaf process');
  }
  return started.map(event=>event.run).sort();
}
async function finish(version,{standalone=false,repeat=false,cli=false}={}){
  const inspect=()=>ok('version.inspect',{version});
  const required=(await inspect()).acceptance.required_runs;
  assert.deepEqual(required.map(item=>item.id).sort(),['module_leaf','module_root','module_root_independent','quality_leaf','quality_root','unit_greeting','unit_obsolete']);
  const empty=trace().length;
  if(standalone)reject(await call('acceptance.run'),'ACCEPTANCE_PLAN_REQUIRED');
  reject(await call('version.confirm',{version}),'ACCEPTANCE_PLAN_REQUIRED');
  assert.equal(trace().length,empty);
  const runs=required.map(item=>({id:item.id,testChunkId:item.test_chunk,command:runCommand(item),timeoutMs:20000,after:[]}));
  const configuration={command:'node --test',plan:{protocol:'spec-evolution/1',version,runs}};
  reject(await call('acceptance.set',{...configuration,plan:{...configuration.plan,runs:runs.filter(run=>run.id!=='module_root')}}),'ACCEPTANCE_PLAN_INVALID');
  assert.equal(trace().length,empty);
  await ok('acceptance.set',configuration);assert.equal(trace().length,empty);
  const seen=new Set(),attempts=[];
  let roundFingerprints=null;
  const execute=async(kind,{failed=null,retained=[]}={})=>{
    const before=trace().length;
    if(failed!==null)process.env.AIT_SYSTEM_CONTRACT_FAIL_RUN=failed;
    try{
      const start=performance.now();
      const response=cli?installedCli(kind==='run'?['acceptance','run']:['version','confirm',version]):
        await call(kind==='run'?'acceptance.run':'version.confirm',kind==='run'?undefined:{version});
      const callWallMs=performance.now()-start;
      let evidence;
      if(failed!==null){
        reject(response,'ACCEPTANCE_FAILED');
        assert.ok(response.details.issues.some(item=>item.code==='ACCEPTANCE_NOT_RUN'));
        const failedState=await inspect();
        assert.notEqual(failedState.confirmation.state,'valid');
        assert.equal(failedState.acceptance.complete,false);
        evidence=failedState.acceptance.evidence.filter(item=>!seen.has(item.evidence_id));
      }else{
        const data=unwrap(response),accepted=kind==='run'?data:data.acceptance;
        assert.equal(accepted.ran,true);assert.equal(accepted.passed,true);assert.equal(accepted.exitCode,0);
        assert.equal(accepted.layered.complete,true);assert.deepEqual(accepted.layered.uncovered_runs,[]);
        evidence=accepted.layered.evidence;
      }
      const events=trace().slice(before);
      const started=checkInvocation(required,evidence,events,seen,failed,retained);
      if(failed===null&&retained.length===0){
        assert.equal(started.length,required.length);
        const intervals=evidence.map(item=>{
          const first=Date.parse(item.started_at),last=Date.parse(item.finished_at);
          assert.ok(Number.isFinite(first)&&Number.isFinite(last)&&last>=first,item.run_id);
          return [first,last];
        });
        const rss=events.map(event=>event.rssBytes);
        assert.ok(rss.length===required.length*2&&rss.every(bytes=>Number.isSafeInteger(bytes)&&bytes>0));
        measurements.testAttempts.push({version,interface:cli?'cli':'node',kind,ran:true,passed:true,exitCode:0,runIds:started,callWallMs,
          firstTestStartToLastFinishMs:Math.max(...intervals.map(([,last])=>last))-Math.min(...intervals.map(([first])=>first)),
          maxSampledTestRssBytes:Math.max(...rss)});
      }
      const fingerprints=Object.fromEntries(evidence.map(item=>[item.run_id,item.source_fingerprint]));
      if(roundFingerprints!==null)assert.deepEqual(fingerprints,roundFingerprints,'Identical source material stays bound across executions');
      roundFingerprints=fingerprints;
      attempts.push({kind,passed:failed===null,ids:evidence.map(item=>item.evidence_id),started});
      return evidence;
    }finally{delete process.env.AIT_SYSTEM_CONTRACT_FAIL_RUN;}
  };
  if(standalone)await execute('run');
  await execute('confirm');
  if(repeat){
    await execute('confirm');
    const failed='module_leaf';
    await execute('confirm',{failed});
    const before=trace().length;
    reject(await call('version.merge',{version}),'CONFIRMATION_REQUIRED');
    assert.equal(trace().length,before,'A rejected merge must not launch TEST');

    // A new receipt binds different managed code while the preceding confirmation is incomplete.
    const delivery=await ok('delivery.prepare',{tddRootId:greet,version});
    assert.equal(delivery.target_file,targets[greet]);
    assert.equal(delivery.version,version);
    assert.equal(delivery.bytes,Buffer.byteLength(delivery.content));
    delivered.push({root:greet,token:delivery.generation_token,target:delivery.target_file,version,bytes:delivery.bytes});
    const oldArtifactHash=createHash('sha256').update(fs.readFileSync(delivery.target_file)).digest('hex');
    fs.appendFileSync(delivery.target_file,'\n// Keep the public greeting unchanged while exercising new execution sources.\n');
    const newArtifactHash=createHash('sha256').update(fs.readFileSync(delivery.target_file)).digest('hex');
    assert.notEqual(newArtifactHash,oldArtifactHash);
    const receipt=await ok('generation.registerReceipt',{generationToken:delivery.generation_token});
    assert.equal(receipt.artifact_sha256,newArtifactHash);
    const verified=await ok('generation.verifyReceipts',{version});
    assert.equal(verified.passed,true);assert.deepEqual(verified.findings,[]);
    const oldFingerprints=roundFingerprints;
    await ok('acceptance.set',configuration);
    assert.equal(trace().length,before,'Generation and acceptance configuration must not launch TEST');
    roundFingerprints=null;
    const incomplete=await execute('confirm',{failed});
    assert.notEqual(roundFingerprints.unit_greeting,oldFingerprints.unit_greeting);
    const retained=incomplete.filter(item=>item.status==='passed');
    assert.deepEqual(retained.map(item=>item.run_id).sort(),['quality_leaf','quality_root','unit_greeting','unit_obsolete']);
    await execute('confirm',{retained});
  }
  const before=trace().length;
  const merged=cli?unwrap(installedCli(['version','merge',version])):await ok('version.merge',{version});
  const mergeStarts=trace().length-before;
  assert.equal(merged.git,'committed');assert.equal(mergeStarts,0,'Merge consumes the current successful attempt without launching TEST');
  const docsRoot=path.resolve('project-docs');
  assert.equal(git(docsRoot,['rev-parse','refs/tags/'+version]),heads()[1]);
  assert.equal((await ok('session.get')).active_version,null);
  assert.deepEqual(git(docsRoot,['ls-tree','-r','--name-only','HEAD']).split('\n').filter(file=>/\.log(?:$|\/)|current-system-contract\.trace/.test(file)),[]);
  const historical=unwrap(installedCli(['version','status',version,'--inspect']));
  assert.deepEqual(historical.acceptance,(await inspect()).acceptance);
  const accepted=attempts.at(-1);
  assert.ok(accepted.ids.every(id=>historical.acceptance.evidence.some(item=>item.evidence_id===id&&item.log_ref===null)));
  reports.push({version,requiredRuns:required.length,merged:true,mergeStarts,
    attempts:attempts.map(item=>({kind:item.kind,passed:item.passed,count:item.ids.length,started:item.started})),cli});
  return historical.acceptance;
}
async function reworkTdd(version,roots){
  const before=tree(path.resolve('project-docs','versions',version)),graphBefore=await ok('graph.export');
  const result=await ok('tdd.revert');assert.equal(result.phase,'tdd-creating');
  assert.equal(result.rollback.kind,'layer');assert.equal(result.rollback.layer,'tdd');assert.equal(result.rollback.remote_changed,false);
  assert.deepEqual(result.rollback.restored_files,[]);
  assert.deepEqual([...result.rollback.invalidated_tdds].sort(),[...roots].sort());
  assert.deepEqual(tree(path.resolve('project-docs','versions',version)),before);
  assert.deepEqual(await ok('graph.export'),graphBefore);
  const request=(await ok('version.inspect',{version})).evolution.original_request;
  for(const task of await host.tdds())await write('tdd',task,request);
  await closeCurrentTddTests(version,request);
  await confirmDesignLayer(version,'tdd',[...roots.flatMap(owner=>[owner,owner+':TEST']),compatibilityDetail]);
  calls.push('active-layer-rework:'+version);
}
process.env.AIT_SYSTEM_CONTRACT_TRACE=path.join(path.dirname(fileURLToPath(import.meta.url)),'current-system-contract.trace');
fs.writeFileSync(process.env.AIT_SYSTEM_CONTRACT_TRACE,'');
assert.equal((await ok('project.init',{name:'product'})).project_model,'spec-evolution/1');
seedOriginalNodeGraph();
assert.equal((await ok('governance.getPolicy')).capabilities.spec_evolution,1);
let roots=await design('v0.9',1,null);await generate('v0.9',roots,{missingReceipt:true,corruptSource:true});await reworkTdd('v0.9',roots);await generate('v0.9',roots);await finish('v0.9',{standalone:true,repeat:true});
const a=heads(),aArtifacts=tree(path.resolve('src')),aBaseline=await ok('graph.export'),aDocs=tree(path.resolve('project-docs','docs'));
const aGraph=await specifiedGraph('v0.9','merged-parent');
assert.deepEqual(graphSemantics(aBaseline),graphSemantics(aGraph));assertDependency(aGraph,originalProvider);assertArtifactTrace(aGraph);
roots=await design('v0.2',2,'v0.9',aGraph);await generate('v0.2',roots,{restore:true});await finish('v0.2',{standalone:true,cli:true});assert.equal(fs.existsSync('src/obsolete.mjs'),true);
await assertParentGraph('v0.9',aGraph,'parent-after-child-merge');
const bGraph=await specifiedGraph('v0.2','merged-child'),bDocs=tree(path.resolve('project-docs','docs'));
assertDependency(bGraph,replacementProvider);assertArtifactTrace(bGraph);
roots=await design('v0.3',3,'v0.2',bGraph);await generate('v0.3',roots);await finish('v0.3');
assert.deepEqual(tree(path.resolve('project-docs','docs')),bDocs);
assert.deepEqual(graphSemantics(await ok('graph.export')),graphSemantics(bGraph));
const beforePreview=docs(),preview=await ok('version.revert',{version:'v0.9',preview:true});assert.deepEqual(docs(),beforePreview);assert.equal(preview.scope.kind,'version');assert.equal(preview.binding.docs_ref,'v0.9');
const restored=await ok('version.revert',{version:'v0.9',confirm:true,expectedFingerprint:preview.fingerprint});
assert.deepEqual(restored.removed_versions.toSorted(),['v0.2','v0.3']);
const historyAfterRevert=await ok('version.list');
assert.deepEqual(historyAfterRevert.versions.map(item=>item.version),['v0.9']);
assert.equal(restored.rollback.remote_changed,false);assert.deepEqual(heads(),a);assert.deepEqual(tree(path.resolve('src')),aArtifacts);assert.deepEqual(await ok('graph.export'),aBaseline);assert.deepEqual(tree(path.resolve('project-docs','docs')),aDocs);
roots=await design('v0.4',2,'v0.9',aGraph);await generate('v0.4',roots);const historical=await finish('v0.4');
await assertParentGraph('v0.9',aGraph,'parent-after-reopened-merge');
const reopened=await specifiedGraph('v0.4','merged-reopened-child');
assertDependency(reopened,replacementProvider);assertArtifactTrace(reopened);
fs.unlinkSync(process.env.AIT_SYSTEM_CONTRACT_TRACE);
const copy=fs.mkdtempSync(path.join(path.dirname(fileURLToPath(import.meta.url)),'system-history-'));
fs.cpSync(process.cwd(),copy,{recursive:true});
assert.deepEqual(unwrap(installedCli(['version','status','v0.4','--inspect'],copy)).acceptance,historical);
assert.equal(fs.existsSync(process.env.AIT_SYSTEM_CONTRACT_TRACE),false,'Historical reads do not execute tests');
const performanceReport={...measurements,
  deliveryBundles:delivered.map(({version,root,bytes})=>({version,tddRoot:root,bytes})),
  reusedVersions:calls.filter(call=>/^normal-baseline-reuse:v[0-9]+[.][0-9]+$/.test(call)).map(call=>call.split(':')[1]),internalReadBytes:null,peakTestProcessRssBytes:null};
console.log(JSON.stringify({ok:true,data:{profile:'spec-evolution/1',reports,returnedToA:true,reopenedLayer:true,restoredArtifacts:true,missingReceiptBlocked:true,missingSourceBlocked:true,
  historyWithoutLogs:true,edgeOnly:calls.includes('edge-only:v0.2'),sharedRemovalRejected:calls.includes('shared-removal-rejected:v0.2'),
  replaced:['v0.2','v0.4'].filter(version=>calls.includes('dependency-replaced:'+version)),decisions:[...new Set(decisionsSeen)].sort(),performance:performanceReport}}));
`;


const SYSTEM_DAG_CONTROLLER = String.raw`
import {createCoreApi} from 'ait-core';
const api=createCoreApi(),value=result=>{assert.equal(result.ok,true,JSON.stringify(result));return result.data;};
const request='公共流程构造有界菱形来源；关系图有多条路径也只传输唯一来源。',version='v0.1';
value(await api.project.init({name:'product'}));
seedOriginalNodeGraph();
assert.equal(value(await api.version.create({version})).graph_schema,'ait-specgraph/1');
async function apply(layer,id,parent,proposal){
  const intent={id,...(parent===undefined?{}:{parent})},evolution={protocol:'spec-evolution/1',kind:'analyze',...(layer==='prd'?{userRequest:request}:{})};
  const context=value(await api[layer].create({...intent,evolution}));const changes=await proposal(context);
  return value(await api[layer].create({...intent,contextToken:context.context_token,evolution:{...evolution,kind:'apply',...changes}}));
}
await apply('prd',prd,undefined,context=>host.propose(context));value(await api.prd.confirm());
const ids=Array.from({length:47},(_,index)=>root+':shared_'+String(index).padStart(2,'0'));
await apply('fsd',root,prd,async context=>{
  const result=await host.propose(context);let after=root+':TEST';
  for(const id of ids){result.decisions.push({id,action:'add',reason:'声明共享模块的实际内部责任',placement:{file:fileOf(root),after_chunk:after},content:fsd(id,'有界共享责任','export function greet(name: string): string;\nname必填字符串；返回字符串，失败USAGE_ERROR，无缺省值。')});result.graph.nodes.set.push(node(id,fileOf(root),'fsd',root,'responsibility'));result.graph.add.push({src:prd+':greeting',dst:id,rel:'derives'});after=id;}
  let previous=[ids[0]];for(let layer=0;layer<23;layer++){const current=[ids[1+layer*2],ids[2+layer*2]];for(const consumer of current)for(const provider of previous)result.graph.add.push({src:consumer,dst:provider,rel:'depends_on'});previous=current;}
  return result;
});
const context=value(await api.fsd.create({id:root,parent:prd,evolution:{protocol:'spec-evolution/1',kind:'analyze',includeChunkIds:ids}}));
const selected=context.evolution.sources.filter(item=>item.view==='current'&&item.state==='active');
const supplied=new Set(selected.flatMap(item=>[item.id,...item.covered_chunks.map(chunk=>chunk.id)]));
assert.deepEqual(ids.filter(id=>supplied.has(id)),ids,'All diamond chunks arrive as actual current sources');
const edges=context.evolution.relations.filter(item=>item.rel==='depends_on');assert.equal(edges.length,90);assert.equal(new Set(edges.map(item=>item.src+'|'+item.dst)).size,90);
const sources=context.evolution.sources,keys=sources.map(item=>[item.id,item.file,item.view,item.state,item.hash,item.projection].join('|'));
assert.equal(new Set(keys).size,keys.length);
for(const item of sources){assert.equal(new Set(item.origins).size,item.origins.length);assert.equal(Object.hasOwn(item,'paths'),false);assert.equal(Object.hasOwn(item,'via'),false);}
const impact=value(await api.graph.impact({target:ids[0]}));assert.equal(impact.found,true);assert.equal(new Set(impact.impacted).size,impact.impacted.length);assert.equal(impact.count,46);assert.deepEqual([...impact.impacted].sort(),ids.slice(1).sort());
console.log(JSON.stringify({ok:true,data:{diamondChunks:47,edges:90,sourceBytes:Buffer.byteLength(JSON.stringify(context)),impacted:impact.count}}));
`;

const SPEC_BODY_READ_PROBE = String.raw`
const fs = require('node:fs');
const path = require('node:path');
const {syncBuiltinESMExports} = require('node:module');
const {fileURLToPath} = require('node:url');
const threads = require('node:worker_threads');
const docs = path.resolve('project-docs');
const activeTrace = () => process.env.AIT_SYSTEM_SPEC_READS;
const observe = event => fs.appendFileSync(activeTrace(),
  JSON.stringify({pid: process.pid, threadId: threads.threadId, ...event}) + '\n');
if (threads.isMainThread) {
  // Public operations use a fresh Worker with its own startup flags and fs exports.
  const Worker = threads.Worker;
  threads.Worker = class extends Worker {
    constructor(filename, options) {
      const tracing = Boolean(activeTrace());
      super(filename, tracing ? {...options,
        execArgv: [...(options?.execArgv ?? process.execArgv), '--require', __filename],
      } : options);
      if (tracing) observe({kind: 'worker-dispatched', worker: this.threadId});
    }
  };
} else if (activeTrace()) observe({kind: 'worker-started'});
const scopedPath = file => {
  if (!activeTrace()) return null;
  if (file instanceof URL) file = fileURLToPath(file);
  if (typeof file !== 'string') return null;
  const relative = path.relative(docs, file).split(path.sep).join('/');
  return /^(?:docs|versions\/v[^/]+)\/(?:prd|fsd|tdd)\/[^/]+\.md$/u.test(relative) ? relative : null;
};
const record = (file, start, length) => {
  if (file !== null && length > 0) observe({kind: 'read', file, start, end: start + length});
};
const readFileSync = fs.readFileSync;
fs.readFileSync = function (file, ...options) {
  const relative = scopedPath(file);
  const value = readFileSync.call(this, file, ...options);
  record(relative, 0, Buffer.byteLength(value));
  return value;
};
const readFile = fs.promises.readFile;
fs.promises.readFile = async function (file, ...options) {
  const relative = scopedPath(file);
  const value = await readFile.call(this, file, ...options);
  record(relative, 0, Buffer.byteLength(value));
  return value;
};
const open = fs.promises.open;
fs.promises.open = async function (file, ...options) {
  const relative = scopedPath(file);
  const handle = await open.call(this, file, ...options);
  if (relative === null) return handle;
  const read = handle.read;
  let offset = 0;
  handle.read = async function (buffer, ...args) {
    const position = args[2] ?? args[0]?.position ?? buffer?.position;
    const start = typeof position === 'number' ? position : offset;
    const result = await read.call(this, buffer, ...args);
    record(relative, start, result.bytesRead);
    if (typeof position !== 'number') offset += result.bytesRead;
    return result;
  };
  return handle;
};
syncBuiltinESMExports();
`;

const DIRECT_SYSTEM_CONTROLLER = String.raw`
import {createCoreApi} from 'ait-core';
import {spawnSync} from 'node:child_process';
const [cli, traceFile, mode, specReadProbe] = process.argv.slice(2);
const core = createCoreApi();
const rootCase = root + ':TEST', moduleCase = leaf + ':TEST', unitCase = greet + ':TEST';
const requirementId = prd + ':greeting', parentRole = root + ':engine';
const rootMarker = 'ROOT_TESTED_OR_NAVIGATION_雪';
const moduleMarker = 'LEAF_TESTED_ROOT_雪';
const tddMarker = 'TDD_TESTED_ROOT_雪';
const designMarker = 'TDD_IMPLEMENTATION_DETAIL_雪';
const unitTestMarker = 'TDD_UNIT_TEST_CRITERIA_雪';
const leafTestMarker = 'LEAF_TEST_CRITERIA_雪';
const rootTestMarker = 'ROOT_TEST_CRITERIA_雪';
const rootContractMarker = 'ROOT_PUBLIC_CONTRACT_雪';
const leafContractMarker = 'LEAF_PUBLIC_CONTRACT_雪';
const leafTestProgramMarker = 'LEAF_TEST_PROGRAM_雪';
const parentNarrative = 'RESPONSIBILITY_FOR_' + parentRole;
const leafNarrative = 'RESPONSIBILITY_FOR_' + consumerRole;
const convertedNarrative = 'CONVERSION_FSD_BODY_CHANGE_雪';
const unchangedRequirement = prd + ':boundary_errors';
const unchangedRequirementMarker = 'PRD_UNCHANGED_BOUNDARY_ERRORS_雪';
const childEditMarker = 'LEAF_TEST_ONLY_REVISION_雪';
const greetingSignature = 'export function greet(name: string): string';
const gateChecks = [], sourceReadChecks = [], dependencyChecks = [];
const acceptanceSelections = [], documentMerges = [];
const rootTarget = 'tests/root_module.test.mjs', moduleTarget = 'tests/leaf_module.test.mjs';
const codeTarget = 'src/greeting.mjs', unitTarget = 'tests/greeting.unit.test.mjs';
const expectedEdges = [
  {src: prd, dst: root, rel: 'derives'},
  {src: parentRole, dst: leaf, rel: 'decomposes'},
  {src: consumerRole, dst: greet, rel: 'details'},
];
const directOwners = [
  {id: greet, file: fileOf(greet), kind: 'tdd-root', target: codeTarget},
  {id: unitCase, file: fileOf(greet), kind: 'tdd-test', target: unitTarget},
  {id: moduleCase, file: fileOf(leaf), kind: 'fsd-test', target: moduleTarget},
  {id: rootCase, file: fileOf(root), kind: 'fsd-test', target: rootTarget},
];
const oldOwners = [
  {id: greet, target: codeTarget}, {id: rootTest, target: rootTarget}, {id: leafTest, target: moduleTarget},
];
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const read = file => fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
const sorted = values => values.map(canonicalFact).sort();
const unwrap = result => {
  assert.equal(result.ok, true, JSON.stringify(result));
  return result.data;
};
const call = (method, input) => {
  const [group, name] = method.split('.');
  return input === undefined ? core[group][name]() : core[group][name](input);
};
const ok = async (method, input) => unwrap(await call(method, input));
function installedCli(args) {
  const result = spawnSync(process.execPath, ['--require', specReadProbe, cli, ...args], {encoding: 'utf8', windowsHide: true});
  assert.ifError(result.error);
  const envelope = JSON.parse(result.stdout);
  assert.equal(result.status, envelope.ok ? 0 : 1, result.stderr + result.stdout);
  return envelope;
}
function gitFacts(cwd, args) {
  const actual = spawnSync('git', ['--no-optional-locks', ...args], {cwd, encoding: 'utf8', windowsHide: true});
  assert.ifError(actual.error);
  assert.equal(actual.status, 0, actual.stderr);
  return actual.stdout.trim();
}
const docsRoot = path.resolve('project-docs');
const heads = () => ({host: gitFacts(process.cwd(), ['rev-parse', 'HEAD']), docs: gitFacts(docsRoot, ['rev-parse', 'HEAD'])});
function files(directory) {
  if (!fs.existsSync(directory)) return [];
  return fs.readdirSync(directory, {withFileTypes: true}).flatMap(entry => {
    if (entry.name === '.git') return [];
    const file = path.join(directory, entry.name);
    assert.equal(entry.isSymbolicLink(), false, file);
    return entry.isDirectory() ? files(file) : [[file, sha(fs.readFileSync(file))]];
  }).sort(([a], [b]) => a.localeCompare(b));
}
const baselineFiles = () => [files(path.join(docsRoot, 'docs')), read(path.join(docsRoot, '.meta/specgraph.yaml')),
  read(path.join(docsRoot, '.meta/chunks-index.yaml'))];
const observedFiles = () => [files(docsRoot), files('src'), files('tests')];
const specTrace = traceFile + '.spec-reads';
function fileDeliveries() {
  return fs.readdirSync(path.dirname(traceFile)).filter(name => name.startsWith('ait-codegen-')).sort();
}
async function observeSpecReads(action) {
  fs.writeFileSync(specTrace, '');
  process.env.AIT_SYSTEM_SPEC_READS = specTrace;
  try {
    const result = await action();
    const observed = fs.readFileSync(specTrace, 'utf8').trim();
    const events = observed ? observed.split('\n').map(line => JSON.parse(line)) : [];
    const dispatched = events.filter(event => event.kind === 'worker-dispatched').map(event => event.pid + ':' + event.worker).sort();
    const started = events.filter(event => event.kind === 'worker-started').map(event => event.pid + ':' + event.threadId).sort();
    assert.deepEqual(started, dispatched, 'Every observed Worker starts with the specification read probe');
    const reads = events.filter(event => event.kind === 'read');
    assert.ok(reads.every(({pid, threadId}) => threadId === 0 || started.includes(pid + ':' + threadId)));
    const firstTestIndex = events.findIndex(event => event.kind === 'test-started');
    const firstTest = firstTestIndex === -1 ? null : events[firstTestIndex];
    const readsBeforeFirstTest = firstTest === null ? reads : events.slice(0, firstTestIndex).filter(event => event.kind === 'read');
    return {result, reads, workers: started.length, firstTest, readsBeforeFirstTest};
  } finally {
    delete process.env.AIT_SYSTEM_SPEC_READS;
  }
}
function readsByFile(reads) {
  const sources = new Map();
  for (const {file, start, end} of reads) {
    if (!sources.has(file)) sources.set(file, {bytes: fs.readFileSync(path.join(docsRoot, file)), ranges: []});
    const source = sources.get(file);
    assert.ok(Number.isSafeInteger(start) && Number.isSafeInteger(end) && 0 <= start && start < end && end <= source.bytes.length,
      JSON.stringify({file, start, end, size: source.bytes.length}));
    source.ranges.push({start, end});
  }
  for (const {ranges} of sources.values()) ranges.sort((left, right) => left.start - right.start);
  return sources;
}
function coversBytes(ranges, start, end) {
  let cursor = start;
  for (const range of ranges) {
    if (range.start > cursor) break;
    cursor = Math.max(cursor, range.end);
    if (cursor >= end) return true;
  }
  return false;
}
async function rejectGeneration(stage, id, version, code, receipt) {
  const before = [observedFiles(), fileDeliveries()];
  const args = ['codegen', 'prepare', id, ...(version === undefined ? [] : ['--version', version])];
  const request = {ownerChunkId: id, ...(version === undefined ? {} : {version})};
  const launches = [
    ['Node prepare', code, () => call('delivery.prepare', request)],
    ['CLI prepare', code, () => installedCli(args)],
  ];
  if (receipt !== undefined) launches.push(
    ['Node receipt', receipt.code, () => call('generation.registerReceipt', {generationToken: receipt.token})],
    ['CLI receipt', receipt.code, () => installedCli(['codegen', 'receipt', '--generation-token', receipt.token])],
  );
  for (const [entry, expected, launch] of launches) {
    const {result, reads, workers} = await observeSpecReads(launch);
    fail(result, expected);
    assert.deepEqual(reads, [], stage + ' ' + entry + ' reads no specification body');
    assert.deepEqual([observedFiles(), fileDeliveries()], before, stage + ' ' + entry + ' has no project or carrier writes');
    gateChecks.push({stage, entry, code: result.code, workers, specificationReads: reads.length});
  }
}
function fail(result, code) {
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.code, code, JSON.stringify(result));
}
function save(file, content) {
  fs.mkdirSync(path.dirname(file), {recursive: true});
  fs.writeFileSync(file, content);
}
function expectGraph(actual, direct) {
  const ids = new Map(actual.specs.map(({uri, chunk_id}) => [uri, chunk_id]));
  const edges = actual.edges.map(({src, dst, rel}) => ({src: ids.get(src), dst: ids.get(dst), rel}));
  const expected = direct ? expectedEdges : [
    ...expectedEdges, {src: requirementId, dst: parentRole, rel: 'derives'},
    {src: rootCase, dst: rootTest, rel: 'details'}, {src: moduleCase, dst: leafTest, rel: 'details'},
  ];
  assert.deepEqual(sorted(edges), sorted(expected));
  const owners = direct ? directOwners : oldOwners;
  const actualOwners = actual.specs.flatMap(entry => {
    const binding = entry.metadata.artifact_binding;
    if (binding === undefined) return [];
    assert.equal(binding.owner, entry.chunk_id);
    if (direct) assert.equal(Object.hasOwn(binding, 'tdd'), false);
    else assert.equal(binding.tdd, fileOf(binding.owner));
    return [[binding.owner, binding.target]];
  });
  assert.deepEqual(sorted(actualOwners), sorted(owners.map(({id, target}) => [id, target])));
  if (direct) for (const {id, file, kind} of owners) {
    const entry = actual.specs.find(row => row.chunk_id === id);
    assert.equal(entry.file, file);
    assert.equal(entry.metadata.role, kind === 'tdd-root' ? 'root' : 'test');
    assert.equal(entry.metadata.containingChunk, kind === 'tdd-root' ? null : id.replace(/:TEST$/u, ''));
  }
}
const planKey = 'spec-evolution/1';
const migrationProtocol = 'spec-migration/1';
let userRequest;
function coverage(test, subjects, runId, {kind = 'module', oldOwner, children = [], units = []} = {}) {
  const legacyModule = kind === 'module' && oldOwner !== undefined;
  return {test_chunk: test, kind, subjects, child_tests: children, unit_targets: units,
    test_tdd_roots: oldOwner === undefined ? [] : [oldOwner],
    runs: [{id: runId, scenario_chunk: legacyModule ? oldOwner + ':TEST' : null,
      ...(oldOwner === undefined ? {} : {test_tdd_root: oldOwner})}]};
}
const rootCoverage = (direct, children = [moduleCase]) => coverage(rootCase, [parentRole], 'module_root', {children, oldOwner: direct ? undefined : rootTest});
const moduleCoverage = (direct, units) => coverage(moduleCase, [consumerRole], 'module_leaf', {units, oldOwner: direct ? undefined : leafTest});
const unitCoverage = direct => coverage(unitCase, [greet], 'unit_greeting', {kind: 'unit', oldOwner: direct ? undefined : leafTest});
const owner = (id, target) => ({owner_chunk: id, target_file: target});
const legacyOwner = (id, target) => ({tdd_root: id, target_file: target});
function targetChunk(id, role, text) { return {id, role, text}; }
function requirementBody() {
  const title = round === 1 ? '问候业务需求' : '问候业务需求沿用原身份';
  return spec(requirementId, title, '**用户故事:** 作为调用者，我希望得到约定问候，以便识别问候服务。\n#### 验收标准\n1. WHEN 输入 Ada THEN 系统 SHALL 返回 '+ (round === 1 ? 'Hello, Ada!' : 'Welcome, Ada!'));
}
function greetingCriteria(scope) {
  return ['#### 验收标准',
    '1. WHEN ' + scope + '以 Ada 调用实际 greet THEN 返回本版约定的完整问候。',
    '2. WHEN 传入数值、closed 或 unavailable THEN 分别抛出 USAGE_ERROR、PHASE_NOT_OPEN 和 GREETING_UNAVAILABLE。',
  ].join('\n');
}
function fsdRows(isRoot, direct, conversion) {
  const id = isRoot ? root : leaf;
  const role = isRoot ? parentRole : consumerRole;
  const contract = fixtureInterface('greet');
  const rootBody = isRoot ? rootMarker + (conversion ? '\n' + convertedNarrative : '') : moduleMarker;
  const rootInterface = isRoot && direct ? rootContractMarker + '\n' + contract : '';
  const responsibilityInterface = isRoot ? leafContractMarker + '\n' + contract : contract;
  return [targetChunk(id, 'root', spec(id, '模块设计范围', rootBody, true) + rootInterface),
    targetChunk(role, 'responsibility', spec(role, '执行实际问候契约', isRoot ? parentNarrative : leafNarrative, true) + responsibilityInterface),
    targetChunk(id + ':TEST', 'test', spec(id + ':TEST', '模块独立验收',
      (isRoot ? rootTestMarker : leafTestMarker) + '\n' + greetingCriteria(isRoot ? '根模块' : '叶模块'), true))];
}
function implementationRows() {
  return [targetChunk(greet, 'root', spec(greet, '问候普通文件', tddMarker)),
    targetChunk(greet + ':design', 'responsibility', spec(greet + ':design', '文件内实现', designMarker + ' ' + (round === 1 ? 'Hello' : 'Welcome'))),
    targetChunk(unitCase, 'test', spec(unitCase, '文件级单元 TEST', unitTestMarker + '\n' + greetingCriteria('文件单测')))];
}
const oldChunkDestinations = new Map([
  [rootTest, [rootCase]], [rootTest + ':TEST', [rootCase]],
  [leafTest, [moduleCase, unitCase]], [leafTest + ':TEST', [moduleCase, unitCase]],
]);
const conversionArtifactOwners = new Map([[rootTarget, rootCase], [moduleTarget, moduleCase], [codeTarget, greet], [unitTarget, unitCase]]);
const originalUnitSource = '// Existing independently tracked unit test, pending managed adoption. 雪\n';
let historical, mergedChildEvidenceId;
async function discuss(method, intent, rows, changes, {edit = [], conversion = false, extra = [], originals = [], includeArtifactPaths, verify} = {}) {
  const layer = method.split('.')[0];
  const targetFile = intent.file ?? fileOf(intent.id ?? intent.childRootId);
  const oldChunks = conversion ? historical.graph.specs.filter(entry =>
    entry.type === layer && (entry.file === targetFile || extra.includes(entry.chunk_id))) : [];
  const includeChunkIds = [...new Set([...oldChunks.map(({chunk_id}) => chunk_id), ...extra])].sort();
  const common = {protocol: planKey, ...(layer === 'prd' ? {userRequest} : {}),
    ...(includeChunkIds.length === 0 ? {} : {includeChunkIds}),
    ...(includeArtifactPaths === undefined ? {} : {includeArtifactPaths})};
  const context = await ok(method, {...intent, evolution: {...common, kind: 'analyze'}});
  assert.equal(context.mode, 'discussion-context');
  assert.equal(context.evolution.original_request, userRequest);
  const {scope, required_decisions: required, migration} = context.evolution;
  verify?.(context);
  const decisions = [];
  let after = null;
  for (const {id, role, text} of rows) {
    if (edit.includes(id)) {
      const source = required.find(item => item.id === id);
      assert.ok(source, 'No current discussed hash for ' + id);
      decisions.push({id, action: 'modify', before_hash: source.before_hash, content: text, reason: '按本轮真实需求更新完整契约'});
    } else if (edit.length === 0) {
      changes.nodes.set.push(node(id, scope.file, layer, role === 'root' ? null : scope.root_id, role));
      decisions.push({id, action: 'add', content: text, placement: {file: scope.file, after_chunk: after}, reason: '建立此夹具的实际文档内容与归属'});
    }
    after = id;
  }
  const evolution = {...common, kind: 'apply', graph: changes, decisions};
  if (conversion) {
    assert.equal(migration.source_graph_schema, 'ait-specgraph/1');
    assert.equal(migration.target_graph_schema, 'ait-specgraph/2');
    assert.equal(scope.file, targetFile);
    const selected = migration.required_dispositions;
    assert.deepEqual(selected.map(item => item.id).sort(), oldChunks.map(item => item.chunk_id).sort());
    const chunks = oldChunks.map(({chunk_id, file}) => {
      const before = migration.sources.find(item => item.id === chunk_id && item.file === file);
      assert.ok(before, 'Missing immutable chunk ' + chunk_id);
      assert.equal(sha(before.content), before.hash);
      assert.ok(historical.documents.get(file).includes(before.content));
      assert.deepEqual(selected.find(item => item.id === chunk_id), {id: chunk_id, file, layer, hash: before.hash});
      return {source_id: chunk_id, before_hash: before.hash, action: 'replace',
        target_ids: oldChunkDestinations.get(chunk_id) ?? [chunk_id], reason: '按原文及原测试覆盖迁移到明确的新图标识'};
    });
    const artifacts = originals.map(originalTarget => {
      const original = migration.artifacts.find(item => item.path === originalTarget);
      assert.ok(original, 'Expected original file in the immutable source inventory: ' + originalTarget);
      assert.equal(original.old_tdd_root, oldOwners.find(item => item.target === originalTarget)?.id ?? null);
      const bytes = historical.artifacts.get(originalTarget);
      assert.deepEqual(fs.readFileSync(originalTarget), bytes);
      assert.equal(sha(bytes), original.sha256);
      if (includeArtifactPaths?.includes(originalTarget)) {
        const carrier = migration.artifact_sources?.find(item => item.path === originalTarget);
        assert.ok(carrier, 'Explicitly selected original must supply exact bytes');
        assert.deepEqual(Buffer.from(carrier.content, carrier.encoding), bytes);
        assert.equal(carrier.byte_length, bytes.length);
        assert.equal(carrier.sha256, original.sha256);
        assert.equal(carrier.host_commit, historical.hostCommit);
      }
      return {source_path: originalTarget, before_sha256: original.sha256, action: 'regenerate',
        target_owner_chunk: conversionArtifactOwners.get(originalTarget), reason: '沿用原路径与断言，当前 TEST 或普通 TDD 根独立生成'};
    });
    evolution.migration = {protocol: migrationProtocol, chunks, artifacts, auxiliary_files: []};
  }
  const input = {...intent, contextToken: context.context_token, evolution};
  if (conversion && originals.includes(moduleTarget)) {
    const before = observedFiles(), refs = heads();
    const wrong = structuredClone(input);
    wrong.evolution.migration.artifacts[0].target_tdd_root = leafTest;
    fail(await call(method, wrong), 'USAGE_ERROR');
    assert.deepEqual(observedFiles(), before);
    assert.deepEqual(heads(), refs);
  }
  if (conversion && includeArtifactPaths !== undefined) {
    const before = observedFiles(), refs = heads();
    const omitted = structuredClone(input);
    delete omitted.evolution.includeArtifactPaths;
    fail(await call(method, omitted), 'CONTEXT_TOKEN_STALE');
    assert.deepEqual(observedFiles(), before);
    assert.deepEqual(heads(), refs);
    const wrong = structuredClone(input);
    wrong.evolution.migration.artifacts = wrong.evolution.migration.artifacts.filter(item => item.source_path !== unitTarget);
    wrong.evolution.migration.artifacts.find(item => item.source_path === codeTarget).target_owner_chunk = unitCase;
    fail(await call(method, wrong), 'MUTATION_CONFLICT');
    assert.deepEqual(observedFiles(), before);
    assert.deepEqual(heads(), refs);
  }
  const applied = await ok(method, input);
  assert.equal(applied.mode, 'written');
  assert.deepEqual(sorted(applied.evolution.decisions), sorted(decisions.map(({id, action}) => ({id, action}))));
  if (method === 'fsd.decompose') {
    assert.deepEqual([applied.src, applied.dst, applied.rel], [intent.parentSplit, intent.childRootId, 'decomposes']);
  } else {
    const changed = [...decisions.map(({id}) => id), ...changes.add.flatMap(({src, dst}) => [src, dst]),
      ...changes.artifacts.set.map(binding => binding.owner_chunk ?? binding.tdd_root)];
    assert.ok(changed.every(id => applied.chunks.includes(id)), JSON.stringify(applied));
  }
}
async function confirmFsd({direct, unchangedInterfaces = false}) {
  const review = await ok('fsd.confirm', {reviewContext: true});
  const submission = reviewFixtureInterfaces(review);
  const reviewed = submission.items.map(({targetChunk}) => targetChunk).sort();
  const expected = [parentRole, consumerRole, ...(direct ? [root] : [])].sort();
  if (unchangedInterfaces) assert.ok(reviewed.every(target => expected.includes(target)));
  else assert.deepEqual(reviewed, expected);
  assert.ok(submission.items.every(item => item.checks.every(check => check.verdict === 'supported')));
  assert.equal((await ok('fsd.confirm', {review: submission})).phase, 'fsd-confirm');
}
async function design(version, {direct, iteration = false, conversion = false}) {
  round = iteration ? 2 : 1;
  userRequest = iteration ? '继续使用既有分层模块，修改 Ada 的问候前缀。' : '实现有明确定义的问候和分层验收。';
  const prdRows = [targetChunk(prd, 'root', spec(prd, '完整需求根', 'PRD_FULL_ROOT_雪')),
    targetChunk(requirementId, 'responsibility', requirementBody())];
  if (mode === 'fresh') prdRows.push(targetChunk(unchangedRequirement, 'responsibility', spec(unchangedRequirement, '调用拒绝边界',
    unchangedRequirementMarker + '\n**用户故事:** 作为调用者，我希望区分非法输入和不可用状态。\n\n#### 验收标准\n' +
    '1. WHEN 名称不是字符串 THEN 系统 SHALL 报 USAGE_ERROR。\n2. WHEN 名称为 unavailable THEN 系统 SHALL 报 GREETING_UNAVAILABLE。')));
  await discuss('prd.create', {id: prd}, prdRows, graph(), {conversion, edit: iteration ? [requirementId] : []});
  assert.equal((await ok('prd.confirm')).phase, 'prd-confirm');
  for (const isRoot of [true, false]) {
    const id = isRoot ? root : leaf, changes = graph();
    const intent = isRoot ? {id, parent: prd} : {parentSplit: parentRole, childRootId: leaf};
    const method = isRoot ? 'fsd.create' : 'fsd.decompose';
    if (!iteration) {
      changes.add.push(expectedEdges[isRoot ? 0 : 1]);
      if (!direct && isRoot) changes.add.push({src: requirementId, dst: parentRole, rel: 'derives'});
      if (direct) {
        changes.artifacts.set.push(owner(isRoot ? rootCase : moduleCase, isRoot ? rootTarget : moduleTarget));
        if (isRoot) changes.tests.set.push(rootCoverage(true, []));
        else changes.tests.set.push(moduleCoverage(true, []), rootCoverage(true));
      }
    }
    await discuss(method, intent, fsdRows(isRoot, direct, conversion), changes, {
      edit: iteration ? (isRoot ? [root, parentRole] : [consumerRole]) : [], conversion,
      extra: iteration && isRoot ? [root] : [],
      originals: conversion ? [isRoot ? rootTarget : moduleTarget] : [],
      verify: context => {
        if (!direct) return;
        const currentSources = context.evolution.sources.filter(item => item.view === 'current');
        const prdSources = currentSources.filter(item => item.file === fileOf(prd));
        if (isRoot) {
          const documents = prdSources.filter(item => item.projection === 'document');
          assert.equal(documents.length, 1);
          assert.ok(documents[0].content.includes('PRD_FULL_ROOT_雪'));
          assert.ok(documents[0].content.includes(requirementBody().trim()));
          if (mode === 'fresh') {
            assert.ok(documents[0].content.includes(unchangedRequirementMarker));
            assert.deepEqual(documents[0].covered_chunks.map(item => item.id).sort(), [prd, requirementId, unchangedRequirement].sort());
          }
        } else {
          if (iteration) {
            assert.deepEqual(prdSources.filter(item => item.roles.includes('requirement')).map(item => item.id), [requirementId]);
            assert.ok(prdSources.every(item => !item.content.includes(unchangedRequirementMarker)));
          }
          assert.ok(!currentSources.some(item => item.content.includes(rootMarker)));
          assert.ok(currentSources.some(item => item.id === parentRole && item.content.includes('RESPONSIBILITY_FOR_' + parentRole)));
        }
      },
    });
  }
  if (direct) {
    await discuss('fsd.create', {id: root, parent: prd}, [], graph(), {
      verify: ({evolution}) => {
        const current = evolution.sources.filter(item => item.view === 'current');
        assert.ok(current.some(item => item.file === fileOf(root) && item.content.includes(rootTestMarker) && item.content.includes(greetingSignature)));
        assert.ok(current.every(item => !item.content.includes(leafTestMarker)), 'Parent discussion excludes the child TEST criteria');
      },
    });
  }
  await confirmFsd({direct});
  if (!direct) for (const [id, parent, target, runId] of [
    [rootTest, rootCase, rootTarget, 'quality_root'], [leafTest, moduleCase, moduleTarget, 'quality_leaf'],
  ]) {
    const changes = graph();
    changes.add.push({src: parent, dst: id, rel: 'details'});
    changes.artifacts.set.push(legacyOwner(id, target));
    changes.tests.set.push(coverage(id + ':TEST', [id], runId, {kind: 'unit', oldOwner: id}));
    changes.tests.set.push(id === rootTest ? rootCoverage(false) : moduleCoverage(false, []));
    await discuss('tdd.create', {id, parent}, [
      targetChunk(id, 'root', spec(id, '旧版模块测试文件', '旧测试 TDD 设计与独立运行。')),
      targetChunk(id + ':TEST', 'test', spec(id + ':TEST', '旧版测试制品自检', greetingCriteria('旧版测试自检'))),
    ], changes);
  }
  const changes = graph();
  if (!iteration) {
    changes.add.push(expectedEdges[2]);
    changes.artifacts.set.push(direct ? owner(greet, codeTarget) : legacyOwner(greet, codeTarget));
    if (direct) changes.artifacts.set.push(owner(unitCase, unitTarget));
    changes.tests.set.push(unitCoverage(direct), moduleCoverage(direct, [unitCase]));
  }
  const includeArtifactPaths = conversion ? [unitTarget] : undefined;
  await discuss('tdd.create', {id: greet, parent: consumerRole}, implementationRows(), changes, {
    edit: iteration ? [greet + ':design'] : [], conversion,
    extra: conversion ? [...oldChunkDestinations.keys()] : [],
    originals: conversion ? [codeTarget, unitTarget] : [],
    includeArtifactPaths,
  });
  if (conversion) {
    // Unit coverage changes the leaf TEST's confirmed FSD sources. Revisit
    // both actual module documents before closing the conversion's TDD layer.
    assert.equal((await ok('fsd.revert')).phase, 'fsd-creating');
    await discuss('fsd.create', {id: root, parent: prd}, [], graph(), {extra: [moduleCase]});
    await discuss('fsd.decompose', {parentSplit: parentRole, childRootId: leaf}, [], graph(), {extra: [unitCase]});
    await confirmFsd({direct});
    await discuss('tdd.create', {id: greet, parent: consumerRole}, [], graph(), {includeArtifactPaths});
  }
  const beforeConfirm = await ok('version.inspect', {version});
  const testDesigns = new Map([[greet, consumerRole], [rootTest, rootCase], [leafTest, moduleCase]]);
  for (const pending of beforeConfirm.evolution.pending.filter(item => item.layer === 'tdd')) {
    const parent = testDesigns.get(pending.root_id);
    assert.ok(parent && (pending.root_id === greet || !direct), JSON.stringify(pending));
    await discuss('tdd.create', {id: pending.root_id, parent}, [], graph(), {includeArtifactPaths});
  }
  if (direct && mode === 'fresh') {
    const receipt = {token: 'valid-shape-required-only-after-stage-check', code: 'TDD_NOT_CONFIRMED'};
    await rejectGeneration('before TDD confirmation', unitCase, version, 'TDD_NOT_CONFIRMED', receipt);
  }
  assert.equal((await ok('tdd.confirm')).phase, 'tdd-confirm');
  const before = observedFiles();
  const actual = await ok('graph.export', {version});
  assert.deepEqual(unwrap(installedCli(['specgraph', 'export', '--version', version])), actual);
  assert.deepEqual(observedFiles(), before);
  expectGraph(actual, direct);
}
function expectOwner(result, identity, direct) {
  assert.equal(result.target_file, identity.target);
  assert.equal(result.tdd_root, !direct || identity.kind === 'tdd-root' ? identity.id : undefined);
  const fields = [result.owner_chunk_id, result.owner_file, result.owner_kind];
  assert.deepEqual(fields, direct ? [identity.id, identity.file, identity.kind] : [undefined, undefined, undefined]);
}
function expectTextOnce(content, text, identity) {
  assert.equal(content.split(text).length - 1, 1, identity + ' receives the expected source bytes once: ' + text);
}
function expandReferences(content) {
  const body = JSON.parse(content);
  assert.equal(body.mode, 'generation-content-references');
  const text = body.texts.map(item => Buffer.from(item));
  return Buffer.concat(body.content_refs.map(({text_index, start_byte, end_byte}) => {
    const bytes = text[text_index];
    assert.ok(bytes && start_byte >= 0 && start_byte <= end_byte && end_byte <= bytes.length);
    const part = bytes.subarray(start_byte, end_byte);
    assert.deepEqual(Buffer.from(part.toString('utf8')), part);
    return part;
  })).toString('utf8');
}
function generationSources(content) {
  const sections = /\n## Source ([^\n]+)\n([^\n]+)\n\n([\s\S]*?)\n\n<!-- end-source:\1 -->\n/gu;
  return [...content.matchAll(sections)].map(([, , header, text]) => {
    const metadata = JSON.parse(header);
    assert.equal(Buffer.byteLength(text), metadata.textBytes);
    assert.equal(sha(text), metadata.textSha256);
    return {...metadata, text};
  });
}
function artifactBlock(kind, field, target, content) {
  const metadata = {[field]: target, state: content === null ? 'absent' : 'loaded',
    sha256: content === null ? null : sha(content), bytes: content === null ? 0 : Buffer.byteLength(content)};
  return '\n\n## Current ' + kind + ' artifact\n\n' + JSON.stringify(metadata, null, 2) + '\n' +
    (content === null ? '' : '\n### Exact current ' + kind + ' content\n\n' + content);
}
function expectContext(content, identity, version, existing, implementation) {
  const {kind, id} = identity;
  const sections = generationSources(content);
  const currentSources = sections.filter(item => item.view === 'current');
  const current = currentSources.map(item => item.text).join('\n');
  assert.ok(current.includes('<!-- @id:' + id + ' -->'));
  const currentIds = new Set(currentSources.flatMap(item => [item.source.chunk, ...item.coveredChunks.map(chunk => chunk.chunk)]));
  for (const oldId of oldChunkDestinations.keys()) assert.ok(!currentIds.has(oldId));
  if (kind === 'tdd-root' || kind === 'tdd-test') {
    const designs = currentSources.filter(item => item.source.file === fileOf(greet) && item.projection === 'document');
    assert.equal(designs.length, 1);
    assert.deepEqual(designs[0].coveredChunks.map(chunk => chunk.chunk).sort(), [greet, greet + ':design', unitCase].sort());
    for (const marker of [tddMarker, designMarker, unitTestMarker, parentNarrative, leafNarrative]) expectTextOnce(current, marker, id);
    for (const marker of [rootMarker, moduleMarker, rootTestMarker, leafTestMarker]) assert.ok(!current.includes(marker), id + ' excludes ' + marker);
  }
  if (kind === 'fsd-test') {
    const isRoot = id === rootCase;
    const testedRoot = isRoot ? root : leaf;
    const ownSources = currentSources.filter(item => item.source.file === fileOf(testedRoot));
    assert.deepEqual(ownSources.map(item => [item.source.chunk, item.projection]).sort(), [[testedRoot, 'content'], [id, 'content']].sort());
    expectTextOnce(current, isRoot ? rootMarker : moduleMarker, id);
    expectTextOnce(current, isRoot ? rootTestMarker : leafTestMarker, id);
    const boundary = currentSources.filter(item => item.source.chunk === (isRoot ? root : parentRole));
    assert.equal(boundary.length, 1);
    assert.deepEqual([boundary[0].source.file, boundary[0].projection], [fileOf(root), isRoot ? 'content' : 'public-interface']);
    const contract = (isRoot ? rootContractMarker : leafContractMarker) + '\n' + fixtureInterface('greet').trim();
    const deliveredContract = boundary[0].text.trimEnd();
    assert.ok(isRoot ? deliveredContract.endsWith(contract) : deliveredContract === contract,
      id + ' receives the published signature, type, results and error contract');
    assert.ok(!sections.some(item => item.source.file === fileOf(greet)));
    for (const marker of [parentNarrative, leafNarrative, tddMarker, designMarker, unitTestMarker]) assert.ok(!current.includes(marker), id + ' excludes ' + marker);
    if (isRoot) {
      assert.ok(!sections.some(item => item.source.file === fileOf(leaf) || item.text.includes(leafTestMarker)));
      assert.ok(!content.includes(leafTestProgramMarker), 'Parent TEST delivery excludes the existing child test program');
      if (mergedChildEvidenceId !== undefined) assert.ok(!content.includes(mergedChildEvidenceId),
        'Parent TEST delivery excludes the child test execution record');
    } else {
      assert.ok(!current.includes(rootMarker), 'Leaf TEST excludes the ancestor root used only for navigation');
      assert.ok(!current.includes(rootTestMarker), 'Leaf TEST excludes parent TEST criteria');
    }
  }
  const target = artifactBlock('target', 'target_file', identity.target, existing);
  assert.ok(content.endsWith(target), 'Delivery includes the exact target state and bytes');
  if (id === unitCase) {
    assert.ok(content.endsWith(artifactBlock('tested', 'tested_file', codeTarget, implementation) + target),
      'Unit TEST delivery independently carries the current implementation and unit target');
  } else {
    assert.ok(!content.includes('\n## Current tested artifact\n'), 'Only the unit TEST owns a tested artifact input');
  }
  if (version === 'v0.2' && mode === 'fresh') {
    const prdSources = sections.filter(item => item.source.file === fileOf(prd));
    assert.deepEqual(prdSources.map(item => [item.source.chunk, item.view]).sort(), [[requirementId, 'before'], [requirementId, 'current']]);
    assert.ok(prdSources.find(item => item.view === 'current').text.includes('问候业务需求沿用原身份'));
    assert.ok(prdSources.find(item => item.view === 'before').text.includes('## 问候业务需求\n'));
    assert.ok(!sections.some(item => item.text.includes('PRD_FULL_ROOT_雪') || item.text.includes(unchangedRequirementMarker)));
  }
}
const expectedGreeting = () => (round === 1 ? 'Hello, Ada!' : 'Welcome, Ada!');
function outputFor(identity, version, direct) {
  if (identity.id === greet) {
    return 'export function greet(name) {\n' +
      '  if(typeof name !== "string") throw Object.assign(new TypeError("string required"), {code:"USAGE_ERROR"});\n' +
      '  if(name === "closed") throw Object.assign(new Error("closed"), {code:"PHASE_NOT_OPEN"});\n' +
      '  if(name === "unavailable") throw Object.assign(new Error("unavailable"), {code:"GREETING_UNAVAILABLE"});\n' +
      '  return ' + JSON.stringify(round === 1 ? 'Hello, ' : 'Welcome, ') + ' + name + "!";\n}\n// ' + version + '\n';
  }
  const runIds = identity.target === rootTarget ? (direct ? ['module_root'] : ['module_root', 'quality_root']) :
    identity.target === unitTarget ? ['unit_greeting'] : direct ? ['module_leaf'] : ['module_leaf', 'quality_leaf', 'unit_greeting'];
  return [
    'import assert from "node:assert/strict";', 'import test from "node:test";', 'import fs from "node:fs";',
    'import {randomUUID, createHash} from "node:crypto";', 'import {greet} from "../src/greeting.mjs";',
    'function execute(id) {',
    '  test(id, () => {',
    '    const invocation = randomUUID();',
    '    const sha = file => createHash("sha256").update(fs.readFileSync(file)).digest("hex");',
    '    const mark = stage => fs.appendFileSync(process.env.AIT_DIRECT_SYSTEM_TRACE,',
    '      JSON.stringify({id, stage, invocation, testSha256: sha(new URL(import.meta.url)),',
    '        artifactSha256: sha(new URL("../src/greeting.mjs", import.meta.url))}) + ' + JSON.stringify('\n') + ');',
    ...(direct ? [
      '    const specTrace = process.env.AIT_SYSTEM_SPEC_READS;',
      '    if (specTrace) fs.appendFileSync(specTrace, JSON.stringify({kind:"test-started",id,at:Date.now()}) + String.fromCharCode(10));',
    ] : []),
    '    mark("start");',
    '    const expected = process.env.AIT_DIRECT_FAIL_RUN === id ? "other expected greeting" : ' + JSON.stringify(expectedGreeting()) + ';',
    '    assert.equal(greet("Ada"), expected);',
    '    assert.throws(() => greet(42), {code:"USAGE_ERROR"});',
    '    assert.throws(() => greet("closed"), {code:"PHASE_NOT_OPEN"});',
    '    assert.throws(() => greet("unavailable"), {code:"GREETING_UNAVAILABLE"});',
    ...(identity.target === rootTarget ? [
      '    assert.equal(greet("雪"), ' + JSON.stringify(round === 1 ? 'Hello, 雪!' : 'Welcome, 雪!') + ');',
      '    assert.equal(greet("Ada"), expected);',
    ] : []),
    '    mark("finish");', '  });', '}',
    ...runIds.map(id => 'execute(' + JSON.stringify(id) + ');'),
    '// ' + version + (identity.target === moduleTarget ? ' ' + leafTestProgramMarker : ''), '',
  ].join('\n');
}
function checkGenerationReads(version, {id}, entry, {reads, workers}) {
  const label = version + ' ' + entry + ' ' + id;
  assert.ok(workers > 0 && reads.some(read => read.threadId > 0), label + ' observes specification bytes read in an installed worker');
  const sources = readsByFile(reads);
  const records = file => [...sources].filter(([source]) => source.endsWith('/' + file)).map(([, item]) => item);
  const marked = (file, marker) => {
    const expected = Buffer.from(marker);
    return records(file).flatMap(({bytes, ranges}) => {
      const start = bytes.indexOf(expected);
      if (start === -1) return [];
      assert.equal(bytes.indexOf(expected, start + expected.length), -1, 'Fixture marker must identify one range');
      return [{ranges, start, end: start + expected.length}];
    });
  };
  const required = (file, marker) => assert.ok(marked(file, marker).some(({ranges, start, end}) => coversBytes(ranges, start, end)),
    label + ' reads the complete marker ' + marker + ' in ' + file);
  const excluded = (file, marker) => assert.ok(marked(file, marker).every(({ranges, start, end}) =>
    ranges.every(range => range.end <= start || range.start >= end)), label + ' reads zero bytes of ' + marker + ' in ' + file);
  const allowedFiles = [fileOf(prd), fileOf(root)];
  if (id === rootCase) {
    for (const marker of [rootMarker, rootTestMarker, rootContractMarker]) required(fileOf(root), marker);
    for (const marker of [parentNarrative, leafContractMarker]) excluded(fileOf(root), marker);
  } else {
    allowedFiles.push(fileOf(leaf));
    for (const marker of [rootMarker, rootTestMarker, rootContractMarker]) excluded(fileOf(root), marker);
    if (id === moduleCase) {
      for (const marker of [moduleMarker, leafTestMarker]) required(fileOf(leaf), marker);
      // The selected parent chunk is the physical source of the separately verified public-interface projection.
      required(fileOf(root), leafContractMarker);
      excluded(fileOf(leaf), leafNarrative);
    } else {
      allowedFiles.push(fileOf(greet));
      assert.ok(records(fileOf(greet)).some(({bytes, ranges}) => coversBytes(ranges, 0, bytes.length)), label + ' reads the entire selected TDD');
      required(fileOf(root), parentNarrative);
      required(fileOf(leaf), leafNarrative);
      for (const marker of [moduleMarker, leafTestMarker]) excluded(fileOf(leaf), marker);
    }
  }
  assert.ok([...sources.keys()].every(source => allowedFiles.some(file => source.endsWith('/' + file))),
    label + ' reads no unrelated specification document: ' + JSON.stringify([...sources.keys()]));
  if (version === 'v0.2' && mode === 'fresh') {
    required(fileOf(prd), '问候业务需求沿用原身份');
    excluded(fileOf(prd), unchangedRequirementMarker);
    excluded(fileOf(prd), 'PRD_FULL_ROOT_雪');
  }
  sourceReadChecks.push({version, owner: id, entry, workers, ranges: reads});
}
let recentToken;
async function generate(version, direct) {
  const owners = direct ? directOwners : oldOwners;
  const seen = [];
  const status = await ok('generation.status', {version});
  const actual = await ok('graph.export', {version});
  for (const identity of owners) {
    const entry = actual.specs.find(item => item.chunk_id === identity.id);
    assert.deepEqual([entry?.metadata.artifact_binding?.owner, entry?.metadata.artifact_binding?.target], [identity.id, identity.target]);
  }
  if (direct) assert.deepEqual(status.items.map(item => item.owner_chunk_id).sort(), owners.map(item => item.id).sort());
  else assert.deepEqual(status.items.map(item => item.tdd_root).sort(), owners.map(item => item.id).sort());
  for (const identity of owners) {
    const {id, target} = identity, selector = direct ? {ownerChunkId: id} : {tddRootId: id};
    const existing = read(target), implementation = read(codeTarget);
    const before = directOwners.map(item => read(item.target));
    const request = {version, ...selector};
    const carriers = fileDeliveries();
    const inMemory = await observeSpecReads(() => ok('delivery.prepare', request));
    const memory = inMemory.result;
    assert.deepEqual(fileDeliveries(), carriers, 'Node delivers the bundle in memory');
    if (direct) checkGenerationReads(version, identity, 'Node', inMemory);
    expectOwner(memory, identity, direct);
    assert.equal(memory.bytes, Buffer.byteLength(memory.content));
    assert.equal(memory.sha256, sha(memory.content));
    assert.equal(memory.target_state, existing === null ? 'absent' : 'loaded');
    assert.equal(Object.hasOwn(memory, 'bundle_path'), false);
    if (direct) expectContext(memory.content, identity, version, existing, implementation);
    const args = ['codegen', 'prepare', id, '--version', version];
    if (direct) args.push('--content-mode', 'references');
    const onDisk = await observeSpecReads(() => unwrap(installedCli(args)));
    const pointer = onDisk.result;
    if (direct) checkGenerationReads(version, identity, 'CLI', onDisk);
    expectOwner(pointer, identity, direct);
    assert.equal(pointer.version, version);
    assert.equal(pointer.source_file, memory.source_file);
    const relative = path.relative(path.dirname(traceFile), pointer.bundle_path);
    assert.ok(relative && !path.isAbsolute(relative) && !relative.startsWith('..'));
    const bytes = fs.readFileSync(pointer.bundle_path);
    assert.equal(bytes.length, pointer.bytes);
    assert.equal(sha(bytes), pointer.sha256);
    assert.equal(direct ? expandReferences(bytes.toString('utf8')) : bytes.toString('utf8'), memory.content);
    assert.equal(Object.hasOwn(pointer, 'content'), false);
    assert.notEqual(pointer.generation_token, memory.generation_token);
    assert.deepEqual(directOwners.map(item => read(item.target)), before);
    const output = outputFor(identity, version, direct);
    save(target, output);
    const receipt = unwrap(installedCli(['codegen', 'receipt', '--generation-token', pointer.generation_token]));
    recentToken = pointer.generation_token;
    expectOwner(receipt, identity, direct);
    assert.equal(receipt.bundle_sha256, pointer.sha256);
    assert.equal(receipt.artifact_sha256, sha(output));
    assert.deepEqual(await ok('generation.registerReceipt', {generationToken: pointer.generation_token}), receipt);
    const selected = (await ok('generation.status', {version, ...selector})).items;
    assert.equal(selected.length, 1);
    expectOwner(selected[0], identity, direct);
    assert.equal(selected[0].receipt_present, true);
    assert.equal(selected[0].receipt_artifact_sha256, sha(output));
    for (const [index, other] of directOwners.entries()) if (other.target !== target) assert.equal(read(other.target), before[index]);
    seen.push({owner: id, target, sha256: receipt.artifact_sha256});
  }
  const verification = await ok('generation.verifyReceipts', {version});
  assert.equal(verification.passed, true);
  assert.deepEqual(verification.findings, []);
  assert.deepEqual(unwrap(installedCli(['codegen', 'verify', '--version', version])), verification);
  if (direct) {
    const before = observedFiles();
    fail(await call('delivery.prepare', {version, ownerChunkId: root}), 'SPEC_INVALID');
    fail(await call('delivery.prepare', {version, tddRootId: greet, ownerChunkId: unitCase}), 'USAGE_ERROR');
    assert.deepEqual(observedFiles(), before);
    if (mode === 'fresh') {
      const beforeDrift = fs.readFileSync(unitTarget);
      fs.appendFileSync(unitTarget, '// changed after its receipt\n');
      try {
        const drift = await ok('generation.verifyReceipts', {version});
        assert.ok(drift.findings.some(item => item.owner_chunk_id === unitCase && item.target_file === unitTarget));
        assert.ok(drift.findings.every(item => item.owner_chunk_id === unitCase));
      } finally {
        save(unitTarget, beforeDrift);
      }
      assert.deepEqual(await ok('generation.verifyReceipts', {version}), verification);
    }
  }
  return seen;
}
function trace() {
  const content = read(traceFile)?.trim();
  return content ? content.split('\n').map(line => JSON.parse(line)) : [];
}
function assertInspectedEvidence(inspected, expected) {
  const ids = new Set(expected.map(row => row.evidence_id));
  assert.equal(ids.size, expected.length);
  assert.deepEqual(sorted(inspected.filter(row => ids.has(row.evidence_id))), sorted(expected));
}
async function checkIndependentModules(version) {
  // Change the selected subprocess's expected value. The product and TEST bytes stay identical.
  const standaloneEvidence = new Map();
  for (const failure of ['module_leaf', 'module_root']) {
    const start = trace().length;
    let outcome;
    process.env.AIT_DIRECT_FAIL_RUN = failure;
    try {
      outcome = failure === 'module_leaf' ? await ok('acceptance.run') : unwrap(installedCli(['acceptance', 'run']));
    } finally {
      delete process.env.AIT_DIRECT_FAIL_RUN;
    }
    assert.deepEqual([outcome.ran, outcome.passed, outcome.exitCode, outcome.layered.complete], [true, false, 1, false]);
    const {evidence} = outcome.layered;
    assert.deepEqual(evidence.map(row => row.run_id).sort(), ['module_leaf', 'module_root', 'unit_greeting']);
    const inspected = await ok('version.inspect', {version});
    assert.equal(inspected.acceptance.complete, false);
    assertInspectedEvidence(inspected.acceptance.evidence, evidence);
    for (const row of evidence) standaloneEvidence.set(row.evidence_id, row);
    const leafEvidence = evidence.find(row => row.run_id === 'module_leaf');
    const rootEvidence = evidence.find(row => row.run_id === 'module_root');
    const started = trace().slice(start);
    const parentEvents = started.filter(event => event.id === 'module_root');
    if (failure === 'module_leaf') {
      assert.deepEqual([leafEvidence.status, leafEvidence.exit_code], ['failed', 1]);
      assert.deepEqual([rootEvidence.status, rootEvidence.exit_code], ['not_run', null]);
      assert.match(rootEvidence.reason, /prerequisite/i);
      assert.deepEqual(parentEvents, []);
    } else {
      assert.deepEqual([leafEvidence.status, leafEvidence.exit_code], ['passed', 0]);
      assert.deepEqual([rootEvidence.status, rootEvidence.exit_code], ['failed', 1]);
      assert.deepEqual(parentEvents.map(event => event.stage), ['start']);
      assert.ok(Date.parse(leafEvidence.finished_at) <= Date.parse(rootEvidence.started_at));
      assert.notEqual(rootEvidence.evidence_id, leafEvidence.evidence_id);
    }
    dependencyChecks.push({failure, leaf: leafEvidence.status, parent: rootEvidence.status, parentExitCode: rootEvidence.exit_code,
      parentStarted: parentEvents.length, parentReason: rootEvidence.reason});
  }
  return [...standaloneEvidence.values()];
}
async function observeConfirmation(version, graphSchema, entry, stage, launch) {
  const requestedAt = Date.now();
  const observation = await observeSpecReads(launch);
  assert.ok(observation.workers > 0, version + ' ' + stage + ' observes the installed worker');
  const {firstTest, readsBeforeFirstTest} = observation;
  assert.ok(firstTest, version + ' ' + stage + ' starts a real TEST');
  assert.deepEqual(readsBeforeFirstTest, [], version + ' ' + stage + ' reads no specification body before TEST starts');
  return {result: observation.result, firstTest, record: {version, graphSchema, entry, stage,
    reads: readsBeforeFirstTest.length, startupWaitMs: firstTest.at - requestedAt}};
}
function recordConfirmation(measurement, events, evidence) {
  const activeRuns = events.filter(event => event.stage === 'start').map(event => event.id);
  assert.ok(activeRuns.includes(measurement.firstTest.id));
  const terminalTimes = activeRuns.map(id => Date.parse(evidence.find(row => row.run_id === id).finished_at));
  assert.ok(terminalTimes.every(Number.isFinite));
  const testExecutionMs = Math.max(...terminalTimes) - measurement.firstTest.at;
  assert.ok(measurement.record.startupWaitMs >= 0 && testExecutionMs >= 0);
  acceptanceSelections.push({...measurement.record, started: activeRuns.sort(), testExecutionMs,
    results: Object.fromEntries(evidence.map(row => [row.run_id, row.status]))});
}
async function observeDocumentMerge(version, graphSchema, entry, launch) {
  const previous = heads().docs;
  const outside = 'outside-approved-document-merge.note';
  const outsideFile = path.join(docsRoot, outside);
  const staged = 'unrelated staged content';
  const dirty = 'unrelated worktree content';
  fs.writeFileSync(outsideFile, staged, {flag: 'wx'});
  gitFacts(docsRoot, ['add', '--', outside]);
  const indexEntry = gitFacts(docsRoot, ['ls-files', '--stage', '--', outside]);
  assert.notEqual(indexEntry, '');
  fs.writeFileSync(outsideFile, dirty);
  const gitTrace = specTrace + '.git';
  fs.writeFileSync(gitTrace, '');
  const previousTrace = process.env.GIT_TRACE2_EVENT;
  process.env.GIT_TRACE2_EVENT = gitTrace.replaceAll('\\', '/');
  let merged, docsMergeMs;
  try {
    const start = performance.now();
    merged = await launch();
    docsMergeMs = performance.now() - start;
  } finally {
    if (previousTrace === undefined) delete process.env.GIT_TRACE2_EVENT;
    else process.env.GIT_TRACE2_EVENT = previousTrace;
  }
  const commands = fs.readFileSync(gitTrace, 'utf8').trim().split(/\r?\n/u).filter(Boolean).map(line => JSON.parse(line))
    .filter(event => event.event === 'cmd_name').map(event => event.name);
  assert.ok(commands.length > 0, 'Observe Git processes from the actual document merge');
  const individualTreeCommands = commands.filter(name => name === 'hash-object' || name === 'mktree');
  assert.deepEqual(individualTreeCommands, [], 'Document merge starts no per-file object or per-directory tree commands');
  const committedPaths = gitFacts(docsRoot, ['diff-tree', '--no-commit-id', '--no-renames', '--name-only', '-r', '-z', previous, merged.commit])
    .split('\0').filter(Boolean);
  const approved = [fileOf(prd), fileOf(root), fileOf(leaf), fileOf(greet)].map(file => 'docs/' + file).sort();
  assert.deepEqual(committedPaths.filter(file => file.startsWith('docs/')).sort(), approved);
  assert.ok(committedPaths.includes('.meta/versions/' + version + '.yaml'));
  assert.ok(committedPaths.includes('.meta/spec-confirmations/' + version + '.json'));
  assert.ok(!committedPaths.includes(outside));
  assert.equal(gitFacts(docsRoot, ['ls-files', '--stage', '--', outside]), indexEntry);
  assert.equal(gitFacts(docsRoot, ['show', ':' + outside]), staged);
  assert.equal(fs.readFileSync(outsideFile, 'utf8'), dirty);
  const tagCommit = gitFacts(docsRoot, ['rev-parse', 'refs/tags/' + version + '^{commit}']);
  assert.equal(tagCommit, merged.commit);
  documentMerges.push({version, graphSchema, entry, approved, tagCommit, docsMergeMs,
    gitCommands: commands.length, individualTreeCommands: individualTreeCommands.length});
  gitFacts(docsRoot, ['update-index', '--force-remove', '--', outside]);
  fs.unlinkSync(outsideFile);
  return merged;
}
async function finish(version, direct, useCli = false) {
  const expected = [
    {id: 'unit_greeting', test: unitCase, file: direct ? unitTarget : moduleTarget, oldOwner: leafTest},
    {id: 'module_leaf', test: moduleCase, file: moduleTarget, oldOwner: leafTest, scenario: direct ? null : leafTest + ':TEST'},
    {id: 'module_root', test: rootCase, file: rootTarget, oldOwner: rootTest, scenario: direct ? null : rootTest + ':TEST'},
  ];
  if (!direct) expected.push(
    {id: 'quality_leaf', test: leafTest + ':TEST', file: moduleTarget, oldOwner: leafTest},
    {id: 'quality_root', test: rootTest + ':TEST', file: rootTarget, oldOwner: rootTest},
  );
  const required = (await ok('acceptance.show')).layered.required_runs;
  const expectedRequired = expected.map(({id, test, oldOwner, scenario = null}) => ({
    id, test_chunk: test, scenario_chunk: scenario, ...(!direct ? {test_tdd_root: oldOwner} : {}),
  }));
  assert.deepEqual(sorted(required), sorted(expectedRequired));
  const runs = expected.map(({id, test, file}) => ({id, testChunkId: test,
    command: '"' + process.execPath + '" --test --test-name-pattern="^' + id + '$" "' + file + '"'}));
  const plan = {protocol: planKey, version, runs};
  const configuration = {command: 'node --test', plan};
  const measured = direct && mode === 'fresh' && (version === 'v0.9' || version === 'v0.2');
  const entry = useCli ? 'cli' : 'node';
  let graphSchema;
  if (measured) {
    const status = useCli ? unwrap(installedCli(['version', 'status', version])) : await ok('version.status', {version});
    graphSchema = status.graph_schema;
    assert.equal(graphSchema, 'ait-specgraph/2');
    const start = trace().length;
    const planFile = traceFile + '.plan.json';
    if (useCli) save(planFile, JSON.stringify(plan));
    const registration = await observeSpecReads(() => useCli
      ? unwrap(installedCli(['acceptance', 'set', configuration.command, '--plan-file', planFile]))
      : ok('acceptance.set', configuration));
    assert.ok(registration.workers > 0, 'Observe the installed worker that registers the plan');
    assert.equal(registration.firstTest, null);
    assert.deepEqual(registration.reads, [], version + ' plan registration reads no specification body');
    assert.equal(trace().length, start, 'Plan registration does not start TEST');
    acceptanceSelections.push({version, graphSchema, entry, stage: 'registration', reads: registration.reads.length, started: []});
  } else {
    await ok('acceptance.set', configuration);
  }
  const exerciseGates = measured && version === 'v0.9';
  let standaloneEvidence = [];
  if (exerciseGates) {
    const beforeMerge = [observedFiles(), heads(), trace()];
    const waiting = await ok('version.inspect', {version});
    assert.equal(waiting.confirmation.state, 'missing');
    fail(await call('version.merge', {version}), 'CONFIRMATION_REQUIRED');
    fail(installedCli(['version', 'merge', version]), 'CONFIRMATION_REQUIRED');
    assert.deepEqual([observedFiles(), heads(), trace()], beforeMerge);
    standaloneEvidence = await checkIndependentModules(version);
  }
  const confirm = () => useCli ? installedCli(['version', 'confirm', version]) : call('version.confirm', {version});
  let retainedUnit;
  if (exerciseGates) {
    const before = trace().length;
    process.env.AIT_DIRECT_FAIL_RUN = 'module_leaf';
    let firstAttempt;
    try {
      firstAttempt = await observeConfirmation(version, graphSchema, entry, 'first-confirm', confirm);
    } finally {
      delete process.env.AIT_DIRECT_FAIL_RUN;
    }
    fail(firstAttempt.result, 'ACCEPTANCE_FAILED');
    const inspected = await ok('version.inspect', {version});
    assert.notEqual(inspected.confirmation.state, 'valid');
    assert.equal(inspected.acceptance.complete, false);
    const standaloneIds = new Set(standaloneEvidence.map(item => item.evidence_id));
    const evidence = inspected.acceptance.evidence.filter(item => !standaloneIds.has(item.evidence_id));
    const byRun = new Map(evidence.map(item => [item.run_id, item]));
    assert.equal(evidence.length, 3);
    assert.deepEqual([...byRun.keys()].sort(), ['module_leaf', 'module_root', 'unit_greeting']);
    const unit = byRun.get('unit_greeting'), leaf = byRun.get('module_leaf'), parent = byRun.get('module_root');
    assert.deepEqual([unit.status, unit.exit_code, leaf.status, leaf.exit_code, parent.status, parent.exit_code],
      ['passed', 0, 'failed', 1, 'not_run', null]);
    assert.match(parent.reason, /prerequisite/i);
    assert.deepEqual([parent.started_at, parent.finished_at], [null, null]);
    const events = trace().slice(before);
    assert.deepEqual(events.map(({id, stage}) => [id, stage]), [
      ['unit_greeting', 'start'], ['unit_greeting', 'finish'], ['module_leaf', 'start'],
    ]);
    recordConfirmation(firstAttempt, events, evidence);
    retainedUnit = {evidence: unit, events: events.filter(event => event.id === 'unit_greeting')};
  }
  const before = trace().length, beforeConfirm = heads();
  const hostTargets = [...new Set([codeTarget, ...expected.map(({file}) => file)])];
  const hasHostChanges = gitFacts(process.cwd(), ['status', '--porcelain=v1', '--untracked-files=all', '--', ...hostTargets]) !== '';
  const measurement = measured ? await observeConfirmation(version, graphSchema, entry,
    retainedUnit === undefined ? 'first-confirm' : 'retry-confirm', confirm) : null;
  const confirmed = unwrap(measurement === null ? await confirm() : measurement.result);
  const {acceptance} = confirmed;
  const afterConfirm = heads();
  assert.equal(confirmed.code_result, afterConfirm.host);
  assert.equal(afterConfirm.docs, beforeConfirm.docs);
  assert.equal(afterConfirm.host !== beforeConfirm.host, hasHostChanges);
  if (hasHostChanges) assert.equal(gitFacts(process.cwd(), ['rev-parse', afterConfirm.host + '^']), beforeConfirm.host);
  assert.deepEqual([confirmed.passed, acceptance.ran, acceptance.passed, acceptance.exitCode, acceptance.layered.complete], [true, true, true, 0, true]);
  assert.deepEqual(acceptance.layered.uncovered_runs, []);
  const actualTargets = (direct ? directOwners : oldOwners).map(item => item.target);
  assert.equal(confirmed.planned_operations, actualTargets.length);
  assert.ok(actualTargets.every(target => fs.statSync(target).isFile()));
  if (exerciseGates) {
    const inspectArgs = ['version', 'status', version, '--inspect'];
    const valid = await ok('version.inspect', {version});
    assert.deepEqual(unwrap(installedCli(inspectArgs)).confirmation, valid.confirmation);
    assert.deepEqual([valid.confirmation.state, valid.confirmation.plan_fingerprint, valid.confirmation.planned_operations],
      ['valid', confirmed.plan_fingerprint, actualTargets.length]);
    assert.equal(valid.acceptance.complete, true);
    assertInspectedEvidence(valid.acceptance.evidence, [...standaloneEvidence, ...acceptance.layered.evidence]);
    const original = fs.readFileSync(rootTarget);
    try {
      // Model a genuine write between confirmation and merge in the isolated fixture.
      fs.appendFileSync(rootTarget, '\n// Parent acceptance artifact drift after saved confirmation.\n');
      const stale = await ok('version.inspect', {version});
      assert.equal(stale.confirmation.state, 'stale');
      assert.deepEqual(unwrap(installedCli(inspectArgs)).confirmation, stale.confirmation);
      const beforeMerge = [observedFiles(), heads(), trace()];
      fail(await call('version.merge', {version}), 'CONFIRMATION_STALE');
      fail(installedCli(['version', 'merge', version]), 'CONFIRMATION_STALE');
      assert.deepEqual([observedFiles(), heads(), trace()], beforeMerge);
    } finally {
      fs.writeFileSync(rootTarget, original);
    }
    assert.equal((await ok('version.inspect', {version})).confirmation.state, 'valid');
  }
  const attemptEvents = trace().slice(before);
  if (retainedUnit !== undefined) {
    assert.deepEqual(attemptEvents.filter(event => event.stage === 'start').map(event => event.id).sort(), ['module_leaf', 'module_root']);
    assert.deepEqual(acceptance.layered.evidence.find(row => row.run_id === 'unit_greeting'), retainedUnit.evidence,
      'The same round retains the original successful unit execution and its start and end times');
  }
  if (measurement !== null) recordConfirmation(measurement, attemptEvents, acceptance.layered.evidence);
  const events = [...(retainedUnit?.events ?? []), ...attemptEvents];
  const starts = events.filter(event => event.stage === 'start');
  assert.equal(starts.length, expected.length);
  assert.equal(new Set(starts.map(event => event.invocation)).size, expected.length);
  for (const {id, test, file} of expected) {
    const run = events.filter(event => event.id === id);
    assert.deepEqual(run.map(event => event.stage), ['start', 'finish']);
    assert.equal(run[0].invocation, run[1].invocation);
    assert.ok(run.every(event => event.testSha256 === sha(fs.readFileSync(file)) && event.artifactSha256 === sha(fs.readFileSync(codeTarget))));
    const evidence = acceptance.layered.evidence.filter(item => item.run_id === id);
    assert.equal(evidence.length, 1);
    assert.deepEqual([evidence[0].test_chunk, evidence[0].status, evidence[0].exit_code, evidence[0].log_ref], [test, 'passed', 0, null]);
    assert.ok(Number.isFinite(Date.parse(evidence[0].started_at)));
    assert.ok(Date.parse(evidence[0].finished_at) >= Date.parse(evidence[0].started_at));
  }
  const prerequisites = [['unit_greeting', 'module_leaf'], ['module_leaf', 'module_root']];
  if (!direct) prerequisites.push(['quality_leaf', 'unit_greeting'], ['quality_root', 'module_root']);
  for (const [beforeId, afterId] of prerequisites) {
    assert.ok(events.findIndex(item => item.id === beforeId && item.stage === 'finish') <
      events.findIndex(item => item.id === afterId && item.stage === 'start'));
  }
  const beforeMerge = trace().length;
  const merge = () => useCli ? unwrap(installedCli(['version', 'merge', version])) : ok('version.merge', {version});
  const merged = measured ? await observeDocumentMerge(version, graphSchema, entry, merge) : await merge();
  assert.equal(merged.git, 'committed');
  assert.equal(merged.tag_created, true);
  assert.equal(trace().length, beforeMerge);
  const refs = heads(), history = await ok('version.inspect', {version});
  assert.equal(merged.commit, refs.docs);
  assert.equal(refs.host, afterConfirm.host);
  assert.equal(gitFacts(docsRoot, ['rev-parse', 'refs/tags/' + version + '^{commit}']), refs.docs);
  assert.deepEqual([history.bindings.docs_ref, history.bindings.docs_commit, history.bindings.code_result], [version, null, refs.host]);
  assert.deepEqual(unwrap(installedCli(['version', 'status', version, '--inspect'])).acceptance, history.acceptance);
  assert.deepEqual(sorted(history.acceptance.evidence), sorted(acceptance.layered.evidence));
  return {version, runs: expected.map(item => item.id), heads: refs};
}
function originalFiles(graph) {
  return new Map(graph.specs.map(item => [item.file, fs.readFileSync(path.join(docsRoot, 'docs', item.file), 'utf8')]));
}
async function assertFormat(version, expected) {
  const actual = await ok('version.status', {version});
  assert.equal(actual.graph_schema, expected);
  assert.deepEqual(unwrap(installedCli(['version', 'status', version])), actual);
}
for (const key of ['TMP', 'TEMP', 'TMPDIR']) process.env[key] = path.dirname(traceFile);
process.env.AIT_DIRECT_SYSTEM_TRACE = traceFile;
const initialized = await ok('project.init', {name: 'direct_system'});
assert.equal(initialized.project_model, planKey);
assert.equal(initialized.specification_state, 'empty');
assert.deepEqual((await ok('graph.export')).specs, []);
const currentPolicy = await ok('governance.getPolicy');
assert.equal(currentPolicy.capabilities.direct_test_artifacts, 1);
assert.deepEqual(unwrap(installedCli(['version', 'status', '--capabilities'])), currentPolicy);
assert.equal(currentPolicy.migration, undefined);
const fresh = mode === 'fresh', first = 'v0.9', second = 'v0.2';
if (!fresh) {
  seedOriginalNodeGraph();
  const config = await ok('project.setRepositories', {hostUrl: process.cwd(), docsUrl: docsRoot});
  assert.equal(config.repositories.docs.path, 'project-docs');
  assert.deepEqual(unwrap(installedCli(['repos', 'show'])), config);
  gitFacts(docsRoot, ['add', '--', '.meta/repositories.yaml']);
  gitFacts(docsRoot, ['commit', '-m', 'Set isolated conversion repository identities']);
  save(unitTarget, originalUnitSource);
  gitFacts(process.cwd(), ['add', '--', unitTarget]);
  gitFacts(process.cwd(), ['commit', '-m', 'Track the optional original unit test']);
}
const firstFormat = fresh ? 'ait-specgraph/2' : 'ait-specgraph/1';
if (fresh) await rejectGeneration('before opening', greet, undefined, 'NO_ACTIVE_VERSION',
  {token: 'valid-shape-required-only-after-stage-check', code: 'NO_ACTIVE_VERSION'});
const created = await ok('version.create', {version: first});
assert.equal(created.based_on, null);
assert.equal(created.graph_schema, firstFormat);
await assertFormat(first, firstFormat);
await design(first, {direct: fresh});
const firstReceipts = await generate(first, fresh);
const firstUnit = read(unitTarget);
const firstReport = await finish(first, fresh);
if (fresh) await rejectGeneration('after merge', rootCase, undefined, 'NO_ACTIVE_VERSION', {token: recentToken, code: 'NO_ACTIVE_VERSION'});
const firstGraph = await ok('graph.export', {version: first}), firstBaseline = baselineFiles();
const firstState = await ok('generation.status', {version: first});
const firstAcceptance = (await ok('version.inspect', {version: first})).acceptance;
if (fresh) {
  mergedChildEvidenceId = firstAcceptance.evidence.find(item => item.run_id === 'module_leaf')?.evidence_id;
  assert.match(mergedChildEvidenceId, /\S/u);
  const opened = unwrap(installedCli(['version', 'create', second]));
  assert.deepEqual([opened.based_on, opened.graph_schema], [first, 'ait-specgraph/2']);
} else {
  historical = {graph: firstGraph, documents: originalFiles(firstGraph), hostCommit: firstReport.heads.host,
    artifacts: new Map([...oldOwners.map(({target}) => target), unitTarget].map(target => {
      const original = spawnSync('git', ['--no-optional-locks', 'show', firstReport.heads.host + ':' + target], {windowsHide: true});
      assert.ifError(original.error);
      assert.equal(original.status, 0, original.stderr.toString());
      assert.deepEqual(original.stdout, fs.readFileSync(target));
      return [target, original.stdout];
    }))};
  const ordinary = await ok('version.create', {version: 'v0.1'});
  assert.deepEqual([ordinary.based_on, ordinary.graph_schema, ordinary.migration], [first, 'ait-specgraph/1', undefined]);
  await assertFormat('v0.1', 'ait-specgraph/1');
  expectGraph(await ok('graph.export', {version: 'v0.1'}), false);
  await ok('version.revert', {version: 'v0.1', confirm: true});
  const preflight = (await ok('governance.getPolicy')).migration;
  assert.deepEqual([preflight.source_profile, preflight.source_graph_schema, preflight.target_graph_schema, preflight.eligible, preflight.blockers],
    [planKey, 'ait-specgraph/1', 'ait-specgraph/2', true, []]);
  const state = observedFiles(), refs = heads();
  fail(await call('version.create', {version: second, migration: {protocol: migrationProtocol, baselineFingerprint: '0'.repeat(64)}}), 'MIGRATION_STALE');
  assert.deepEqual(observedFiles(), state);
  assert.deepEqual(heads(), refs);
  const request = path.join(path.dirname(traceFile), 'migration.json');
  save(request, JSON.stringify({protocol: migrationProtocol, baselineFingerprint: preflight.baseline_fingerprint}));
  const opened = unwrap(installedCli(['version', 'create', second, '--migration-file', request]));
  assert.deepEqual([opened.based_on, opened.graph_schema, opened.migration.baseline_fingerprint], [first, 'ait-specgraph/2', preflight.baseline_fingerprint]);
}
await assertFormat(first, firstFormat);
await assertFormat(second, 'ait-specgraph/2');
if (fresh) {
  await rejectGeneration('explicit baseline', rootCase, 'baseline', 'PHASE_NOT_OPEN');
  await rejectGeneration('explicit merged version', rootCase, first, 'PHASE_NOT_OPEN');
  assert.deepEqual(unwrap(installedCli(['specgraph', 'export', '--version', 'baseline'])), await ok('graph.export', {version: 'baseline'}));
  assert.deepEqual(await ok('generation.status', {version: first}), firstState);
}
assert.deepEqual(baselineFiles(), firstBaseline);
assert.deepEqual(await ok('graph.export', {version: first}), firstGraph);
await design(second, {direct: true, iteration: fresh, conversion: !fresh});
assert.deepEqual(baselineFiles(), firstBaseline);
if (!fresh) {
  const deltaDirectory = path.join(docsRoot, 'versions', second);
  assert.equal(fs.existsSync(path.join(deltaDirectory, fileOf(prd))), false, 'Unchanged PRD keeps its historical source file');
  assert.ok(read(path.join(deltaDirectory, fileOf(root))).includes(convertedNarrative));
  assert.deepEqual(originalFiles(firstGraph).get(fileOf(prd)), historical.documents.get(fileOf(prd)));
}
assert.deepEqual(heads(), firstReport.heads);
if (!fresh) {
  const migrated = (await ok('version.inspect', {version: second})).evolution.migration;
  assert.deepEqual(migrated.pending_source_ids, []);
  assert.deepEqual(sorted(migrated.artifact_states.map(item => [item.source_path, item.target_owner_chunk])), sorted([...conversionArtifactOwners]));
  assert.deepEqual(migrated.pending_artifacts.slice().sort(), [...conversionArtifactOwners.keys()].sort());
  for (const item of migrated.artifact_states) {
    const originalSha = sha(historical.artifacts.get(item.source_path));
    assert.deepEqual([item.action, item.status, item.evidence_id, item.before_sha256, item.current_sha256],
      ['regenerate', 'pending', null, originalSha, originalSha]);
  }
}
const secondReceipts = await generate(second, true);
if (!fresh) {
  const migration = (await ok('version.inspect', {version: second})).evolution.migration;
  assert.deepEqual([migration.pending_source_ids, migration.pending_artifacts, migration.pending_auxiliary_files], [[], [], []]);
  assert.equal(migration.artifact_states.length, conversionArtifactOwners.size);
  for (const item of migration.artifact_states) {
    assert.equal(item.target_owner_chunk, conversionArtifactOwners.get(item.source_path));
    assert.deepEqual([item.action, item.status], ['regenerate', 'verified']);
    assert.match(item.evidence_id, /\S/u);
    assert.equal(item.before_sha256, sha(historical.artifacts.get(item.source_path)));
    assert.equal(item.current_sha256, sha(fs.readFileSync(item.source_path)));
  }
}
if (fresh) {
  const before = observedFiles(), beforeGraph = await ok('graph.export', {version: second});
  const unit = directOwners.find(item => item.id === unitCase);
  const untouched = directOwners.filter(item => item.id !== unitCase).map(item => [item.target, read(item.target)]);
  const rollback = {kind: 'artifacts', ownerChunkIds: [unitCase]};
  const preview = await ok('version.revert', {version: second, rollback, preview: true});
  assert.deepEqual(preview.paths.filter(file => directOwners.some(item => item.target === file)), [unitTarget]);
  assert.deepEqual(observedFiles(), before);
  const approval = {version: second, rollback, confirm: true, expectedFingerprint: preview.fingerprint};
  const restored = await ok('version.revert', approval);
  assert.equal(restored.rollback.remote_changed, false);
  assert.equal(read(unitTarget), firstUnit);
  for (const [target, bytes] of untouched) assert.equal(read(target), bytes);
  assert.deepEqual(await ok('graph.export', {version: second}), beforeGraph);
  assert.equal((await ok('version.status', {version: second})).phase, 'tdd-confirm');
  const selector = {version: second, ownerChunkId: unitCase};
  const unitItems = (await ok('generation.status', selector)).items;
  assert.equal(unitItems.length, 1);
  expectOwner(unitItems[0], unit, true);
  assert.deepEqual([unitItems[0].delivery_present, unitItems[0].receipt_present, unitItems[0].receipt_artifact_sha256], [false, false, null]);
  const implementation = directOwners.find(item => item.id === greet);
  const implementationItems = (await ok('generation.status', {version: second, ownerChunkId: greet})).items;
  assert.equal(implementationItems.length, 1);
  expectOwner(implementationItems[0], implementation, true);
  assert.equal(implementationItems[0].receipt_artifact_sha256, sha(fs.readFileSync(codeTarget)));
  const observed = await observeSpecReads(() => ok('delivery.prepare', selector));
  checkGenerationReads(second, unit, 'Node', observed);
  const delivery = observed.result;
  expectOwner(delivery, unit, true);
  expectContext(delivery.content, unit, second, firstUnit, read(codeTarget));
  const bytes = outputFor(unit, second, true);
  save(unitTarget, bytes);
  const receipt = await ok('generation.registerReceipt', {generationToken: delivery.generation_token});
  expectOwner(receipt, unit, true);
  assert.equal(receipt.artifact_sha256, sha(bytes));
  assert.deepEqual((await ok('generation.verifyReceipts', {version: second})).findings, []);
}
let parentScope;
if (fresh) {
  for (const contractOwner of [root, parentRole]) {
    const changedBoundary = await ok('graph.impact', {target: contractOwner});
    assert.equal(changedBoundary.found, true);
    assert.ok(changedBoundary.impacted.includes(rootCase));
  }
  const changedChildTest = await ok('graph.impact', {target: moduleCase});
  assert.equal(changedChildTest.found, true);
  assert.ok(!changedChildTest.impacted.includes(rootCase));
  parentScope = {contractOwner: rootCase, childTestOwner: moduleCase};
}
const secondReport = await finish(second, true, true);
if (!fresh) {
  assert.equal(read(path.join(docsRoot, 'docs', fileOf(prd))), historical.documents.get(fileOf(prd)));
  assert.ok(read(path.join(docsRoot, 'docs', fileOf(root))).includes(convertedNarrative));
}
expectGraph(await ok('graph.export'), true);
assert.deepEqual(await ok('graph.export', {version: first}), firstGraph);
assert.deepEqual((await ok('version.inspect', {version: first})).acceptance, firstAcceptance);
assert.deepEqual(firstState.items.map(item => [item.owner_chunk_id ?? item.tdd_root, item.receipt_artifact_sha256]),
  (await ok('generation.status', {version: first})).items.map(item => [item.owner_chunk_id ?? item.tdd_root, item.receipt_artifact_sha256]));
async function reviseChildTest() {
  const version = 'v0.3';
  const secondBaseline = baselineFiles();
  const originalParent = fs.readFileSync(rootTarget);
  const originalLeaf = fs.readFileSync(moduleTarget);
  assert.equal((await ok('version.create', {version})).based_on, second);
  userRequest = '只给子模块补充失败后的 Unicode 问候测试。';
  await discuss('prd.create', {id: prd}, [], graph());
  assert.equal((await ok('prd.confirm')).phase, 'prd-confirm');
  const parentIntent = {id: root, parent: prd, evolution: {protocol: planKey, kind: 'analyze'}};
  const parentDesign = async () => {
    const context = (await ok('fsd.create', parentIntent)).evolution;
    const current = context.sources.filter(item => item.view === 'current');
    assert.ok(current.every(item => !item.content.includes(leafTestMarker)));
    const own = current.filter(item => item.file === fileOf(root));
    assert.ok(own.some(item => item.content.includes(rootTestMarker)));
    return own.map(({id, projection, hash, content}) => ({id, projection, hash, content}));
  };
  const parentBefore = await parentDesign();
  const leafCriteria = spec(moduleCase, '模块独立验收', leafTestMarker + '\n' + greetingCriteria('叶模块') + '\n' +
    '3. WHEN unavailable 调用失败后用雪调用 THEN SHALL 返回 Welcome, 雪!。 ' + childEditMarker, true);
  await discuss('fsd.decompose', {parentSplit: parentRole, childRootId: leaf},
    [targetChunk(moduleCase, 'test', leafCriteria)], graph(), {edit: [moduleCase], extra: [moduleCase]});
  assert.deepEqual(sorted(await parentDesign()), sorted(parentBefore));
  const childOnly = await ok('version.inspect', {version});
  assert.ok(childOnly.evolution.pending.every(item => item.root_id !== root && !item.causes.includes(rootCase)));
  await confirmFsd({direct: true, unchangedInterfaces: true});
  await discuss('tdd.create', {id: greet, parent: consumerRole}, [], graph());
  assert.equal((await ok('tdd.confirm')).phase, 'tdd-confirm');
  assert.deepEqual(baselineFiles(), secondBaseline);
  const parent = (await ok('generation.status', {version, ownerChunkId: rootCase})).items;
  assert.equal(parent.length, 1);
  assert.deepEqual([parent[0].artifact_sha256, parent[0].delivery_present, parent[0].receipt_present, parent[0].findings],
    [sha(originalParent), false, false, []], 'The parent keeps verified reuse after only child criteria change');
  const module = directOwners.find(item => item.id === moduleCase);
  const observed = await observeSpecReads(() => ok('delivery.prepare', {version, ownerChunkId: moduleCase}));
  checkGenerationReads(version, module, 'Node', observed);
  const delivery = observed.result;
  expectOwner(delivery, module, true);
  expectContext(delivery.content, module, version, originalLeaf.toString('utf8'), read(codeTarget));
  const sources = generationSources(delivery.content);
  assert.ok(sources.every(item => item.source.file !== fileOf(prd)), "An empty PRD delta supplies no PRD text");
  assert.deepEqual(sources.filter(item => item.text.includes(childEditMarker)).map(item =>
    [item.source.chunk, item.source.version, item.view]), [[moduleCase, {kind: 'version', id: version}, 'current']]);
  const revisedLeaf = originalLeaf.toString('utf8').replace('    mark("finish");',
    '    assert.equal(greet("雪"), "Welcome, 雪!");\n    mark("finish");');
  assert.notEqual(sha(revisedLeaf), sha(originalLeaf));
  save(moduleTarget, revisedLeaf);
  const receipt = await ok('generation.registerReceipt', {generationToken: delivery.generation_token});
  assert.deepEqual([receipt.owner_chunk_id, receipt.target_file, receipt.artifact_sha256], [moduleCase, moduleTarget, sha(revisedLeaf)]);
  assert.deepEqual(fs.readFileSync(rootTarget), originalParent);
  assert.deepEqual((await ok('generation.verifyReceipts', {version})).findings, []);
  const completed = await finish(version, true);
  assert.deepEqual(fs.readFileSync(rootTarget), originalParent);
  return {version: completed.version, reusedParent: rootCase, regeneratedChild: moduleCase, runs: completed.runs};
}
const childRevision = fresh ? await reviseChildTest() : undefined;
console.log(JSON.stringify({ok: true, data: {mode, reports: [firstReport, secondReport], receipts: [firstReceipts, secondReceipts],
  gateChecks, sourceReadChecks, dependencyChecks, acceptanceSelections, documentMerges, parentScope, childRevision}}));
`;
function installedSystemScript(controller: string): string {
  const graph = inputData(encodeIndexedGraph({ nodes: [], edges: [], artifacts: [], testCoverage: [],
    interfaceExports: [], dependencyUses: [] }), "canonical empty historical Node graph");
  return "const originalGraphBytes = " + JSON.stringify(Buffer.from(graph).toString("base64")) + ";\n" +
    SYSTEM_FLOW_PLANNER + "\n" + controller;
}

function currentSourceBytes(): Snapshot {
  const result: Snapshot = new Map();
  for (const directory of ["src", "tests", "docs"]) for (const [file, bytes] of snapshot(path.join(REPO, directory))) result.set(`${directory}/${file}`, bytes);
  for (const name of ["package.json", "package-lock.json", "README.md"]) result.set(name, fs.readFileSync(path.join(REPO, name)));
  return result;
}
async function currentSourceGit(): Promise<unknown> {
  const facts = await Promise.all([
    run("git", ["--no-optional-locks", "rev-parse", "HEAD"], REPO),
    run("git", ["--no-optional-locks", "status", "--porcelain=v1", "-z", "--untracked-files=all"], REPO),
    run("git", ["--no-optional-locks", "rev-parse", "--git-path", "index"], REPO),
  ]);
  for (const item of facts) expect(item.status, item.stderr).toBe(0);
  const index = path.resolve(REPO, facts[2]!.stdout.trim());
  return { head: facts[0]!.stdout, status: facts[1]!.stdout, index: fs.existsSync(index) ? hash(fs.readFileSync(index)) : null };
}

describe("quality_system_contract_tests", () => {
  it("rejects missing build bytes in an owned OS fixture before installing or touching any managed project", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "ait-system-contracts-quality-")); deliveries.add(directory);
    write(path.join(directory, "src", "index.ts"), "export {};\n");
    const before = snapshot(directory);
    expect(() => requireCurrentProductionBuild(directory)).toThrowError(/Production build output is missing/);
    expectSame(before, snapshot(directory));
    expect(fs.existsSync(path.join(directory, "node_modules"))).toBe(false);
    expect(fs.existsSync(path.join(directory, "project-docs"))).toBe(false);
    expect(path.dirname(fs.realpathSync(directory))).toBe(fs.realpathSync(os.tmpdir()));
  });
  it("keeps an unknown transport result distinct from a known rolled-back or partial failure", () => {
    failureEnvelope({ ok: false, code: "TRANSPORT_RESULT_UNKNOWN", error: "No trustworthy final result" });
    for (const effect of ["none", "rolled_back", "partial"]) failureEnvelope({ ok: false, code: "INJECTED_FAILURE", error: "Known business failure",
      details: { effect, retryable: effect === "partial", issues: [{ code: "ORIGINAL_FAILURE", message: "Retain exact business issue", chunk_id: "[TDD]-sample" }] } });
  });
});

describe("module_root_installed_ownership", () => {
  beforeAll(ensureSuite, TIMEOUT);
  it.each(["fresh", "conversion"] as const)("uses the installed package through direct TEST ownership after %s", async (mode) => {
    const before = currentSourceBytes(), sourceGit = await currentSourceGit(), cwd = caseDir();
    write(path.join(cwd, ".gitignore"), "project-docs/\n");
    await seedGit(cwd, [".gitignore"], [".gitignore"], true);
    const script = path.join(consumer, `direct-system-${mode}.mjs`);
    const trace = path.join(caseDir(), "direct-test.trace");
    const readProbe = path.join(path.dirname(trace), "spec-body-read-probe.cjs");
    write(script, installedSystemScript(DIRECT_SYSTEM_CONTROLLER));
    write(readProbe, SPEC_BODY_READ_PROBE);
    try {
      const actual = await run(process.execPath, ['--require', readProbe, script, bin, trace, mode, readProbe], cwd);
      expect(actual.status, actual.stdout + actual.stderr).toBe(0);
      const report = oneJson(actual);
      const runs = ["unit_greeting", "module_leaf", "module_root"];
      expect(report).toMatchObject({ ok: true, data: { mode, reports: [
        { version: "v0.9", runs: mode === "fresh" ? runs : [...runs, "quality_leaf", "quality_root"] },
        { version: "v0.2", runs },
      ] } });
      expect(report.data.receipts.map((entries: Data[]) => entries.length)).toEqual([mode === "fresh" ? 4 : 3, 4]);
      expect(report.data.sourceReadChecks).toHaveLength(mode === "fresh" ? 18 : 8);
      if (mode === "fresh") {
        const observations = report.data.acceptanceSelections as Data[];
        expect(observations.map(({version, graphSchema, entry, stage, reads, started}) => [version, graphSchema, entry, stage, reads, started])).toEqual([
          ["v0.9", "ait-specgraph/2", "node", "registration", 0, []],
          ["v0.9", "ait-specgraph/2", "node", "first-confirm", 0, ["module_leaf", "unit_greeting"]],
          ["v0.9", "ait-specgraph/2", "node", "retry-confirm", 0, ["module_leaf", "module_root"]],
          ["v0.2", "ait-specgraph/2", "cli", "registration", 0, []],
          ["v0.2", "ait-specgraph/2", "cli", "first-confirm", 0, ["module_leaf", "module_root", "unit_greeting"]],
        ]);
        expect(observations[1]!.results).toEqual({module_leaf: "failed", module_root: "not_run", unit_greeting: "passed"});
        for (const item of observations.filter(({stage}) => stage !== "registration")) {
          expect(item.startupWaitMs).toBeGreaterThanOrEqual(0);
          expect(item.testExecutionMs).toBeGreaterThanOrEqual(0);
        }
        const merges = report.data.documentMerges as Data[];
        expect(merges.map(({version, graphSchema, entry, individualTreeCommands}) => [version, graphSchema, entry, individualTreeCommands])).toEqual([
          ["v0.9", "ait-specgraph/2", "node", 0], ["v0.2", "ait-specgraph/2", "cli", 0],
        ]);
        for (const item of merges) {
          expect(item.tagCommit).toMatch(/^[0-9a-f]{40,64}$/);
          expect(item.docsMergeMs).toBeGreaterThanOrEqual(0);
          expect(item.gitCommands).toBeGreaterThan(0);
        }
        expect(report.data.gateChecks).toHaveLength(20);
        expect(report.data.childRevision).toEqual({ version: "v0.3", reusedParent: "[FSD]-product:TEST",
          regeneratedChild: "[FSD]-product-engine:TEST", runs });
        expect(report.data.dependencyChecks).toMatchObject([
          { failure: "module_leaf", leaf: "failed", parent: "not_run", parentStarted: 0, parentExitCode: null },
          { failure: "module_root", leaf: "passed", parent: "failed", parentStarted: 1, parentExitCode: 1 },
        ]);
      } else {
        expect(report.data.acceptanceSelections).toEqual([]);
        expect(report.data.documentMerges).toEqual([]);
      }
      expect((await gitEvidence(cwd, "direct TEST host")).status).toBe("");
      expect((await gitEvidence(projectDocs(cwd), "direct TEST documents")).status).toBe("");
      console.info(`[system-contracts] installed ${mode}: ${JSON.stringify(report.data)}`);
    } finally {
      expectSame(before, currentSourceBytes());
      expect(await currentSourceGit()).toEqual(sourceGit);
    }
  }, TIMEOUT);
});

describe("module_root_system_contract_tests", () => {
  beforeAll(ensureSuite, TIMEOUT);
  it("matches installed bin and dispatch reads on the ordinary greeting project", async () => {
    const cwd = ordinaryProject();
    const before = snapshot(cwd);
    const queries = [
      { argv: ["--version"], data: { version: "v0.1" } },
      { argv: ["version", "status", "v0.1"], data: { version: "v0.1", phase: "merged" } },
      { argv: ["specgraph", "query", "[PRD]-greeting"], data: { found: true, target: "[PRD]-greeting", direction: "both",
        edges: [{ src: "[PRD]-greeting", dst: "[FSD]-greeting", rel: "derives" }] } },
      { argv: ["specgraph", "validate-new-model"], data: { version: "baseline", passed: true, violations: [] } },
    ];
    for (const { argv, data } of queries) {
      const installed = await command(cwd, argv, "bin");
      expect(installed).toMatchObject({ ok: true, data });
      expect(await command(cwd, argv)).toEqual(installed);
    }
    expect(await coreOk(cwd, "session.get")).toMatchObject({ project_root: cwd, active_version: null, phase: null, baseline_empty: false });
    for (const entry of ["dispatch", "bin"] as const) await rejectWithoutWrites(cwd, ["unknown-command"], "USAGE_ERROR", entry);
    expectSame(before, snapshot(cwd));
  }, TIMEOUT);

  it("runs every installed TEST on initial, iterative and repeated confirmations, including failure, recovery and history", async () => {
    const before = currentSourceBytes(), sourceGit = await currentSourceGit(), cwd = caseDir();
    write(path.join(cwd, ".gitignore"), "project-docs/\n");
    await git(cwd, ["init", "--initial-branch=main", "--template="]);
    await git(cwd, ["add", "--", ".gitignore"]);
    await git(cwd, ["-c", "commit.gpgSign=false", "commit", "-m", "isolated system fixture infrastructure"]);
    const script = path.join(consumer, "current-system-contract.mjs");
    write(script, installedSystemScript(SYSTEM_FLOW_CONTROLLER));
    try {
      const actual = await run(process.execPath, [script, bin], cwd);
      expect(actual.status, actual.stdout + actual.stderr).toBe(0);
      const report = oneJson(actual);
      expect(report).toMatchObject({ ok: true, data: { profile: "spec-evolution/1", returnedToA: true, reopenedLayer: true, restoredArtifacts: true, missingReceiptBlocked: true, missingSourceBlocked: true,
        historyWithoutLogs: true, edgeOnly: true, sharedRemovalRejected: true, decisions: ["add", "modify"] } });
      expect(report.data.reports.map((item: Data) => item.version)).toEqual(["v0.9", "v0.2", "v0.3", "v0.4"]);
      expect(report.data.reports.map((item: Data) => item.cli)).toEqual([false, true, false, false]);
      const allRuns = ["module_leaf", "module_root", "module_root_independent", "quality_leaf", "quality_root", "unit_greeting", "unit_obsolete"];
      const standalone = { kind: "run", passed: true, count: 7, started: allRuns };
      const full = { kind: "confirm", passed: true, count: 7, started: allRuns };
      const failed = { kind: "confirm", passed: false, count: 7,
        started: ["module_leaf", "quality_leaf", "quality_root", "unit_greeting", "unit_obsolete"] };
      const retry = { kind: "confirm", passed: true, count: 7, started: ["module_leaf", "module_root", "module_root_independent"] };
      const expectedAttempts = [[standalone, full, full, failed, failed, retry], [standalone, full], [full], [full]];
      for (const [index, reportItem] of (report.data.reports as Data[]).entries()) {
        expect(reportItem).toMatchObject({ merged: true, requiredRuns: 7, mergeStarts: 0 });
        expect(reportItem.attempts).toEqual(expectedAttempts[index]);
      }
      expect(report.data.replaced).toEqual(["v0.2", "v0.4"]);
      const observations = report.data.performance;
      const emptyDeltaReads = (observations.graphReads as Data[]).filter(item => item.stage === "empty-delta");
      expect(emptyDeltaReads.map(item => item.version)).toEqual(["v0.2", "v0.3", "v0.4"]);
      for (const item of observations.graphReads as Data[]) {
        expect(item.nodeMs).toBeGreaterThanOrEqual(0);
        expect(item.cliMs).toBeGreaterThanOrEqual(0);
        expect(item.nodeGraphJsonBytes).toBeGreaterThan(0);
        expect(item.cliStdoutBytes).toBeGreaterThan(0);
        expect(item.reporterRssBytes).toBeGreaterThan(0);
      }
      expect((observations.discussions as Data[]).map(item => [item.version, item.scope])).toEqual([
        ["v0.2", "provider-review"], ["v0.2", "replace-dependency"], ["v0.4", "provider-review"], ["v0.4", "replace-dependency"],
      ]);
      for (const item of observations.discussions as Data[]) {
        expect(item.analysisMs).toBeGreaterThanOrEqual(0);
        expect(item.sourceItems).toBeGreaterThan(0);
        expect(item.publicSourceContentBytes).toBeGreaterThan(0);
      }
      expect((observations.testAttempts as Data[]).map(item => [item.version, item.kind])).toEqual([
        ["v0.9", "run"], ["v0.9", "confirm"], ["v0.9", "confirm"], ["v0.2", "run"], ["v0.2", "confirm"], ["v0.3", "confirm"], ["v0.4", "confirm"],
      ]);
      for (const item of observations.testAttempts as Data[]) {
        expect(item).toMatchObject({ ran: true, passed: true, exitCode: 0, runIds: allRuns });
        expect(item.callWallMs).toBeGreaterThan(0);
        expect(item.firstTestStartToLastFinishMs).toBeGreaterThan(0);
        expect(item.maxSampledTestRssBytes).toBeGreaterThan(0);
      }
      expect([...new Set((observations.deliveryBundles as Data[]).map(item => item.version))]).toEqual(["v0.9", "v0.2", "v0.4"]);
      for (const item of observations.deliveryBundles as Data[]) expect(item.bytes).toBeGreaterThan(0);
      expect(observations).toMatchObject({ reusedVersions: ["v0.3"], internalReadBytes: null, peakTestProcessRssBytes: null });
      console.info("Installed multiversion system measurements", JSON.stringify(observations));
      const metadata = yaml(metaFile(cwd, "v0.4"));
      expect(metadata.revert_anchor.docs_ref).toBe("v0.4");
      expect(metadata.revert_anchor.code_result).toBe(metadata.code_result);
      expect(metadata.code_result).toMatch(/^[0-9a-f]{40,64}$/);
    } finally { expectSame(before, currentSourceBytes()); expect(await currentSourceGit()).toEqual(sourceGit); }
  }, TIMEOUT);

  it("preserves complete deduplicated public discussion and impact on an acyclic 47-chunk diamond", async () => {
    const before = currentSourceBytes(), sourceGit = await currentSourceGit(), cwd = caseDir();
    const script = path.join(consumer, "system-context.mjs"); write(script, installedSystemScript(SYSTEM_DAG_CONTROLLER));
    try {
      const actual = await run(process.execPath, [script], cwd);
      expect(actual.status, actual.stdout + actual.stderr).toBe(0);
      const report = oneJson(actual); expect(report).toMatchObject({ ok: true, data: { diamondChunks: 47, edges: 90 } });
      expect(report.data.impacted).toBe(46);
    } finally { expectSame(before, currentSourceBytes()); expect(await currentSourceGit()).toEqual(sourceGit); }
  }, TIMEOUT);
});

// Reviewed corpus decisions are immutable data. This runner only resolves exact
// public source identities and executes those decisions; it never plans keep,
// modify, retirement, ownership or replacement contracts from filenames.
interface CorpusFileRef { file: string; sha256: string; bytes: number }
interface ReviewedRealCorpus {
  id: "ait-core" | "python-ait";
  source: {
    projectRoot: string; docsRoot: string; docsCommit: string; codeCommit: string;
    version: string; expectedChunkCount: number; expectedVersionCount?: number; inventory: CorpusFileRef;
  };
  reviewed: {
    decisionManifest: CorpusFileRef; targetDocuments: CorpusFileRef[];
    graphAndBindings: CorpusFileRef; interfaceReviews: CorpusFileRef;
    artifactDecisions: CorpusFileRef; generationOutputs: CorpusFileRef;
    acceptanceRuns: CorpusFileRef; iteration: CorpusFileRef; recovery: CorpusFileRef; candidate?: CorpusFileRef;
  };
  environment: {
    dependencies: CorpusFileRef;
    requiredExecutables: { name: string; absolutePath: string; sha256: string }[];
    originalAcceptanceCommand: string | null;
  };
  expected: {
    migrationVersion: string; iterationVersion: string; targetProfile: "spec-evolution/1";
    targetPrdFiles: number; targetFsdFiles: number; targetTddFiles: number;
    requiredOldSourceCount: number; reusedArtifacts: string[]; regeneratedArtifacts: string[];
    retiredArtifacts: string[]; optionalProtectedArtifacts: string[];
    requiredRunIds: string[]; preservedHistory: CorpusFileRef;
  };
}
interface ReviewedRealCorpusManifest {
  schema: "ait-real-corpus-system-fixture/1"; corpora: ReviewedRealCorpus[];
}
function realCorpusObject(value: unknown, field: string): Data {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error(`${field}: expected a JSON object`);
  return value as Data;
}
function realCorpusRef(base: string, raw: unknown, field: string): { ref: CorpusFileRef; absolute: string; bytes: Buffer } {
  const value = realCorpusObject(raw, field);
  if (Object.keys(value).sort().join(",") !== "bytes,file,sha256" || typeof value.file !== "string" ||
      value.file === "" || path.isAbsolute(value.file) || value.file.includes("\\") ||
      value.file.split("/").some((part: string) => part === "" || part === "." || part === "..") ||
      typeof value.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(value.sha256) ||
      !Number.isSafeInteger(value.bytes) || value.bytes < 0) throw new Error(`${field}: invalid immutable file reference`);
  const absolute = path.resolve(base, value.file), relative = path.relative(base, absolute);
  if (relative === "" || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new Error(`${field}: reference escapes the input directory`);
  let cursor = base;
  for (const part of relative.split(path.sep)) {
    cursor = path.join(cursor, part);
    if (fs.lstatSync(cursor).isSymbolicLink()) throw new Error(`${field}: linked input is forbidden: ${cursor}`);
  }
  if (!fs.statSync(absolute).isFile()) throw new Error(`${field}: input must be a regular file`);
  const bytes = fs.readFileSync(absolute);
  if (bytes.length !== value.bytes || hash(bytes) !== value.sha256) throw new Error(`${field}: input bytes/hash differ: ${value.file}`);
  return { ref: value as CorpusFileRef, absolute, bytes };
}
function inputRecord(value: unknown, keys: string[], field: string): Data {
  const record = realCorpusObject(value, field);
  if (Object.keys(record).sort().join(",") !== [...keys].sort().join(",")) throw new Error(`${field}: unknown or missing fields`);
  return record;
}
function inputString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim() === "") throw new Error(`${field}: expected a nonempty string`);
  return value;
}
function inputCount(value: unknown, field: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) throw new Error(`${field}: expected a nonnegative safe integer`);
  return value as number;
}
function inputStrings(value: unknown, field: string): string[] {
  if (!Array.isArray(value)) throw new Error(`${field}: expected an array`);
  return value.map((item, index) => inputString(item, `${field}[${index}]`));
}
function inputData<T>(result: { ok: true; data: T } | { ok: false; code: string; error: string }, field: string): T {
  if (!result.ok) throw new Error(`${field}: ${JSON.stringify(result)}`);
  return result.data;
}
function requireCorpusRoles(corpora: unknown[], selected?: ReviewedRealCorpus["id"]): Data[] {
  const entries = corpora.map((item, index) => realCorpusObject(item, `corpora[${index}]`));
  const ids = entries.map(item => item.id);
  for (const id of ids) {
    if (id !== "ait-core" && id !== "python-ait") throw new Error("Unknown reviewed real corpus role: " + String(id));
  }
  if (new Set(ids).size !== ids.length) throw new Error("Real corpus inputs contain duplicate roles");
  if (selected !== undefined) {
    if (!ids.includes(selected)) throw new Error("Missing the selected reviewed real corpus role: " + selected);
    return entries.filter(item => item.id === selected);
  }
  if (ids.length !== 2) throw new Error("Joint real corpus inputs require exactly one ait-core and one python-ait role");
  return entries;
}
function requireSourceCount(corpus: Pick<ReviewedRealCorpus, "id"> & {
  source: Pick<ReviewedRealCorpus["source"], "expectedChunkCount">;
  expected: Pick<ReviewedRealCorpus["expected"], "requiredOldSourceCount">;
}, inventory: Data, actual?: number): void {
  const expected = inputCount(corpus.source.expectedChunkCount, `${corpus.id}.source.expectedChunkCount`);
  const recorded = [inventory.counts?.chunks, inventory.expectedChunks].filter((value) => value !== undefined);
  if (expected === 0 || corpus.expected.requiredOldSourceCount !== expected || recorded.length === 0 ||
      recorded.some((value) => inputCount(value, `${corpus.id}.inventory.chunks`) !== expected) ||
      (actual !== undefined && actual !== expected)) {
    throw new Error(`${corpus.id}: reviewed source count differs from inventory or actual source chunks`);
  }
}
function readRealCorpusInputs(file: string, selected?: ReviewedRealCorpus["id"]): { manifest: ReviewedRealCorpusManifest; base: string } {
  const absolute = path.resolve(file);
  if (fs.lstatSync(absolute).isSymbolicLink()) throw new Error("AIT_REAL_CORPUS_INPUTS must be an unlinked regular JSON file");
  const base = fs.realpathSync(path.dirname(absolute));
  const value = realCorpusObject(JSON.parse(fs.readFileSync(absolute, "utf8")), "manifest");
  if (Object.keys(value).sort().join(",") !== "corpora,schema") throw new Error("Real corpus manifest has unknown or missing fields");
  if (value.schema !== "ait-real-corpus-system-fixture/1" || !Array.isArray(value.corpora)) {
    throw new Error("Real corpus inputs require an ait-real-corpus-system-fixture/1 manifest with a corpora list");
  }
  const corpora = requireCorpusRoles(value.corpora, selected);
  const sourceRoots = new Set<string>();
  for (const corpus of corpora) {
    if (Object.keys(corpus).sort().join(",") !== "environment,expected,id,reviewed,source") throw new Error(`${corpus.id}: unexpected corpus fields`);
    for (const part of ["source", "reviewed", "environment", "expected"]) realCorpusObject(corpus[part], `${corpus.id}.${part}`);
    inputRecord(corpus.source, ["projectRoot", "docsRoot", "docsCommit", "codeCommit", "version", "expectedChunkCount", "inventory",
      ...(corpus.source.expectedVersionCount === undefined ? [] : ["expectedVersionCount"])], `${corpus.id}.source`);
    inputRecord(corpus.reviewed, ["decisionManifest", "targetDocuments", "graphAndBindings", "interfaceReviews", "artifactDecisions",
      "generationOutputs", "acceptanceRuns", "iteration", "recovery",
      ...(corpus.reviewed.candidate === undefined ? [] : ["candidate"])], `${corpus.id}.reviewed`);
    for (const name of ["projectRoot", "docsRoot"]) {
      const root = inputString(corpus.source[name], `${corpus.id}.source.${name}`);
      if (!path.isAbsolute(root)) throw new Error(`${corpus.id}: source roots must be absolute`);
      const identity = process.platform === "win32" ? path.resolve(root).toLowerCase() : path.resolve(root);
      if (sourceRoots.has(identity)) throw new Error(`${corpus.id}: each corpus requires an independent source`);
      sourceRoots.add(identity);
    }
    if (path.resolve(corpus.source.docsRoot) !== projectDocs(path.resolve(corpus.source.projectRoot)) ||
        typeof corpus.source.version !== "string" || !/^v\d+\.\d+$/.test(corpus.source.version)) {
      throw new Error(`${corpus.id}: source version and project-docs identity are required`);
    }
    if (![corpus.source.docsCommit, corpus.source.codeCommit].every((oid: unknown) => typeof oid === "string" && /^[0-9a-f]{40,64}$/.test(oid))) {
      throw new Error(`${corpus.id}: source pins must be full Git object IDs`);
    }
    if (corpus.expected.targetProfile !== "spec-evolution/1") throw new Error(`${corpus.id}: unexpected target profile`);
    const inventory = JSON.parse(realCorpusRef(base, corpus.source.inventory, `${corpus.id}.source.inventory`).bytes.toString("utf8"));
    requireSourceCount(corpus as ReviewedRealCorpus, realCorpusObject(inventory, `${corpus.id}.inventory`));
    for (const [label, ref] of [["source.inventory", corpus.source.inventory], ["environment.dependencies", corpus.environment.dependencies],
      ["expected.preservedHistory", corpus.expected.preservedHistory], ...Object.entries(corpus.reviewed).filter(([key]) => key !== "targetDocuments")] as [string, unknown][]) {
      realCorpusRef(base, ref, `${corpus.id}.${label}`);
    }
    if (!Array.isArray(corpus.reviewed.targetDocuments) || corpus.reviewed.targetDocuments.length === 0) throw new Error(`${corpus.id}: complete reviewed target documents are required`);
    for (const [ordinal, ref] of corpus.reviewed.targetDocuments.entries()) realCorpusRef(base, ref, `${corpus.id}.targetDocuments[${ordinal}]`);
    if (!Array.isArray(corpus.environment.requiredExecutables) || corpus.environment.requiredExecutables.length === 0) throw new Error(`${corpus.id}: required executables are missing`);
    if (new Set(corpus.environment.requiredExecutables.map((item: Data) => item.name)).size !== corpus.environment.requiredExecutables.length) throw new Error(`${corpus.id}: duplicate executable names`);
    const node = corpus.environment.requiredExecutables.find((item: Data) => item.name === "node");
    if (node?.absolutePath !== process.execPath || node.sha256 !== hash(fs.readFileSync(process.execPath))) throw new Error(`${corpus.id}: the actual installed Node process must be pinned`);
    for (const executable of corpus.environment.requiredExecutables) {
      if (typeof executable.name !== "string" || !path.isAbsolute(executable.absolutePath) || !/^[0-9a-f]{64}$/.test(executable.sha256) ||
          fs.lstatSync(executable.absolutePath).isSymbolicLink() || hash(fs.readFileSync(executable.absolutePath)) !== executable.sha256) {
        throw new Error(`${corpus.id}: executable identity differs: ${executable.name}`);
      }
    }
  }
  return { manifest: { schema: value.schema, corpora: corpora as ReviewedRealCorpus[] }, base };
}

interface RealCorpusContinuation {
  manifest: Data;
  corpus: ReviewedRealCorpus;
  inputBase: string;
  previousResult: Data;
  history: Data;
  recheck: { fsd: Data[]; tdd: Data[] };
  beforeInventory: Record<string, string>;
}
// These read-only input rules are not connected to a continuation execution controller.
// Quality cases exercise the same rules without installing or launching a corpus.
function continuationTaskIdentity(task: Data): { file: string; root: string } {
  const intent = task.intent, file = intent?.file, root = intent?.childRootId ?? intent?.id;
  if (typeof file !== "string" || !file || file.includes("\\") || file.startsWith("/") ||
      file.split("/").some((part: string) => !part || part === "." || part === ".." || part.includes(":")) ||
      typeof root !== "string" || !root || !Array.isArray(task.decisions) || task.decisions.length === 0) {
    throw new Error("Continuation task requires its explicit complete file, root and decisions");
  }
  return { file, root };
}
function selectContinuationTasks(tasks: Data[], pending: Data[], layer: string, includeChanged = false,
  openingFile: string | null = null): Data[] {
  const byFile = new Map<string, { task: Data; root: string }>();
  for (const task of tasks) {
    const identity = continuationTaskIdentity(task);
    if (byFile.has(identity.file)) throw new Error(`Duplicate reviewed continuation task: ${identity.file}`);
    byFile.set(identity.file, { task, root: identity.root });
  }
  const selected = new Set<string>();
  for (const item of pending.filter((item) => item.layer === layer)) {
    const found = byFile.get(item.file);
    if (found === undefined || found.root !== item.root_id) {
      throw new Error(`Actual pending object has no reviewed task: ${layer}:${item.file}:${item.root_id}`);
    }
    selected.add(item.file);
  }
  if (includeChanged) for (const [file, { task }] of byFile) {
    if (task.decisions.some((decision: Data) => decision.action !== "keep")) selected.add(file);
  }
  if (openingFile !== null) {
    if (!byFile.has(openingFile)) throw new Error(`Layer opening root has no reviewed task: ${openingFile}`);
    selected.add(openingFile);
  }
  return tasks.filter((task) => selected.has(task.intent.file));
}
function requireAcceptedContinuationHistory(previous: Data, history: Data, round: Data, batches: number): void {
  const accepted = previous.actualAcceptance, progress = previous.progress;
  if (accepted?.ran !== true || accepted.passed !== false || !Number.isInteger(accepted.exitCode) || accepted.exitCode === 0 ||
      progress?.acceptedBatches !== batches || progress.plannedBatches !== batches || progress.tddConfirmed !== false ||
      progress.phase !== "tdd-creating" || typeof previous.refusal?.code !== "string" || !previous.refusal.code ||
      typeof previous.refusal.error !== "string" || !previous.refusal.error || previous.refusal.pendingCount !== 313 ||
      previous.refusal.pendingByLayer?.fsd !== 152 || previous.refusal.pendingByLayer?.tdd !== 161) {
    throw new Error("Continuation requires actual accepted construction and its failed unfinished TDD gate; prior failure is not a pass");
  }
  const actual = history.history?.batches;
  if (history.schema !== "ait-spec-history/1" || history.history?.protocol !== "spec-evolution/1" || !Array.isArray(actual) || actual.length !== batches) {
    throw new Error("Continuation requires the complete accepted history, not only a reported batch count");
  }
  const expected: { layer: string; task: Data }[] = [];
  for (const layer of ["prd", "fsd", "tdd"]) {
    const tasks = round.layers?.[layer];
    if (!Array.isArray(tasks) || tasks.length === 0) throw new Error(`Missing reviewed original ${layer} tasks`);
    for (const task of tasks) expected.push({ layer, task });
  }
  if (expected.length !== batches) throw new Error("Original reviewed task count differs from accepted history");
  for (const [index, item] of expected.entries()) {
    const batch = actual[index], decisions = batch?.changes?.decisions;
    const wanted = item.task.decisions.map((decision: Data) => ({ id: decision.id, action: decision.action }));
    if (batch?.validation?.stage !== item.layer || !Array.isArray(decisions) ||
        JSON.stringify(decisions.map((decision: Data) => ({ id: decision.id, action: decision.action }))) !== JSON.stringify(wanted)) {
      throw new Error(`Accepted history differs from reviewed layer/id/action at batch ${index + 1}`);
    }
  }
}
function continuationInventory(root: string): Record<string, string> {
  const files: Record<string, string> = {};
  function visit(directory: string): void {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (directory === root && ["node_modules", "dist"].includes(entry.name)) continue;
      const full = path.join(directory, entry.name), relative = path.relative(root, full).replace(/\\/g, "/");
      if (entry.isSymbolicLink()) throw new Error(`Continuation fixture contains a link: ${relative}`);
      if (entry.isDirectory()) visit(full);
      else if (entry.isFile()) files[relative] = createHash("sha256").update(fs.readFileSync(full)).digest("hex");
      else throw new Error(`Continuation fixture contains a non-file: ${relative}`);
    }
  }
  visit(root);
  return files;
}
function readContinuationInputs(file: string): RealCorpusContinuation | null {
  if (file.trim() === "") return null;
  const absolute = unlinkedPath(path.resolve(file));
  if (!fs.statSync(absolute).isFile()) throw new Error("AIT_REAL_CORPUS_CONTINUATION must identify a regular JSON file");
  const base = fs.realpathSync(path.dirname(absolute));
  const manifest = inputRecord(JSON.parse(fs.readFileSync(absolute, "utf8")),
    ["schema", "sourceInputs", "fixtureRoot", "previousResult", "beforeInventory", "history", "version", "phase", "recheck", "timeoutMs"], "continuation");
  if (manifest.schema !== "ait-real-corpus-continuation/1" || manifest.version !== "v10.0" ||
      manifest.phase !== "tdd-creating" || manifest.timeoutMs !== 43_200_000) throw new Error("Invalid reviewed continuation schema, version, phase or timeout");
  const sourceInputs = realCorpusRef(base, manifest.sourceInputs, "continuation.sourceInputs");
  const { manifest: sources, base: inputBase } = readRealCorpusInputs(sourceInputs.absolute);
  const corpus = sources.corpora.find((item) => item.id === "ait-core")!;
  const fixtureRoot = inputString(manifest.fixtureRoot, "continuation.fixtureRoot");
  if (!path.isAbsolute(fixtureRoot)) throw new Error("Continuation fixtureRoot must be absolute");
  const root = unlinkedPath(path.resolve(fixtureRoot)), temporary = path.relative(fs.realpathSync(os.tmpdir()), root);
  const overlaps = (left: string, right: string): boolean => {
    const relative = path.relative(left, right);
    return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
  };
  if (!temporary || temporary === ".." || temporary.startsWith(`..${path.sep}`) || path.isAbsolute(temporary) ||
      [REPO, ...sources.corpora.flatMap((item) => [item.source.projectRoot, item.source.docsRoot])].some((original) => overlaps(root, path.resolve(original)) || overlaps(path.resolve(original), root))) {
    throw new Error("Continuation must use the existing independent temporary fixture, outside every original project");
  }
  for (const directory of [root, path.join(root, ".git"), projectDocs(root), path.join(projectDocs(root), ".git")]) {
    if (!fs.statSync(unlinkedPath(directory)).isDirectory()) throw new Error(`Missing retained fixture directory: ${directory}`);
  }
  const previousResult = realCorpusObject(JSON.parse(realCorpusRef(base, manifest.previousResult, "continuation.previousResult").bytes.toString("utf8")), "continuation.previousResult");
  if (previousResult.stage !== "F2" || previousResult.status !== "failed-tdd-confirm-pending-impact" ||
      path.resolve(previousResult.fixture) !== root || previousResult.sourceVersion !== corpus.source.version ||
      previousResult.progress?.tddFiles !== corpus.expected.targetTddFiles || previousResult.progress?.fsdFiles !== corpus.expected.targetFsdFiles ||
      corpus.expected.migrationVersion !== manifest.version) throw new Error("Previous result does not bind the retained fixture and pinned historical corpus");
  const historyRef = inputRecord(manifest.history, ["file", "sha256", "bytes", "batches"], "continuation.history");
  if (historyRef.batches !== 339) throw new Error("Continuation must retain all 339 accepted original batches");
  const history = JSON.parse(realCorpusRef(root, { file: historyRef.file, sha256: historyRef.sha256, bytes: historyRef.bytes }, "continuation.history").bytes.toString("utf8")) as Data;
  const original = JSON.parse(realCorpusRef(inputBase, corpus.reviewed.decisionManifest, "continuation.originalTasks").bytes.toString("utf8")) as Data;
  if (!Array.isArray(original.rounds) || original.rounds.length !== 1 || original.rounds[0].version !== manifest.version) throw new Error("Missing original reviewed migration round");
  requireAcceptedContinuationHistory(previousResult, history, original.rounds[0], historyRef.batches);
  const beforeInventory = realCorpusObject(JSON.parse(realCorpusRef(base, manifest.beforeInventory, "continuation.beforeInventory").bytes.toString("utf8")), "continuation.beforeInventory") as Record<string, string>;
  for (const [relative, sha256] of Object.entries(beforeInventory)) {
    inputRelativePath(relative, "continuation inventory path");
    if (!/^[a-f0-9]{64}$/.test(sha256)) throw new Error(`Invalid continuation inventory SHA: ${relative}`);
  }
  const actualInventory = continuationInventory(root);
  if (Object.keys(beforeInventory).length === 0 || Object.keys(actualInventory).length !== Object.keys(beforeInventory).length ||
      Object.entries(actualInventory).some(([relative, sha256]) => beforeInventory[relative] !== sha256)) throw new Error("Retained fixture differs from beforeInventory");
  const recheck = inputRecord(JSON.parse(realCorpusRef(base, manifest.recheck, "continuation.recheck").bytes.toString("utf8")), ["fsd", "tdd"], "continuation.recheck");
  for (const [layer, count] of [["fsd", 26], ["tdd", 60]] as const) {
    if (!Array.isArray(recheck[layer]) || recheck[layer].length !== count) throw new Error(`Missing reviewed ${layer} recheck files`);
    selectContinuationTasks(recheck[layer], [], layer);
    for (const task of recheck[layer] as Data[]) {
      const identity = continuationTaskIdentity(task), graph = task.graph;
      const method = task.method as string;
      const expectedIntentKeys = method === "fsd.decompose" ? ["childRootId", "file", "parentSplit"] : ["file", "id", "parent"];
      if (Object.keys(task.intent ?? {}).sort().join(",") !== expectedIntentKeys.join(",") ||
          Object.keys(task).sort().join(",") !== ["decisions", "graph", "intent", "method", ...(task.includeArtifactPaths === undefined ? [] : ["includeArtifactPaths"])].sort().join(",")) {
        throw new Error(`Recheck task intent/method shape is not the reviewed original: ${identity.file}`);
      }
      if (![`${layer}.create`, ...(layer === "fsd" ? ["fsd.decompose"] : [])].includes(task.method) ||
          task.originSelector || task.migration || task.migrationRef || task.graphRef ||
          task.decisions.some((decision: Data) => decision.action !== "keep") ||
          (layer === "tdd" && identity.root === "[TDD]-typescript_config" && JSON.stringify(task.includeArtifactPaths) !== JSON.stringify(["tsconfig.json"])) ||
          (layer === "tdd" && identity.root === "[TDD]-vitest_config" && JSON.stringify(task.includeArtifactPaths) !== JSON.stringify(["vitest.config.ts"])) ||
          (layer === "tdd" && !["[TDD]-typescript_config", "[TDD]-vitest_config"].includes(identity.root) && task.includeArtifactPaths !== undefined) ||
          task.decisions.some((decision: Data) => Object.keys(decision).sort().join(",") !== "action,beforeHash,id,reason,sourceSelector" ||
            Object.keys(decision.sourceSelector ?? {}).sort().join(",") !== "chunkHash,file,hash,id,projection,state,view") ||
          !graph || Object.keys(graph).sort().join(",") !== "add,artifacts,interfaces,nodes,remove,tests,uses" ||
          !Array.isArray(graph.add) || graph.add.length !== 0 || !Array.isArray(graph.remove) || graph.remove.length !== 0 ||
          ["nodes", "artifacts", "tests", "interfaces", "uses"].some((key) => !graph[key] ||
            Object.keys(graph[key]).sort().join(",") !== "remove,set" || !Array.isArray(graph[key].set) || graph[key].set.length !== 0 ||
            !Array.isArray(graph[key].remove) || graph[key].remove.length !== 0)) throw new Error(`Recheck must contain explicit full keeps and an empty graph: ${identity.file}`);
      const documentFile = path.join(projectDocs(root), "versions", manifest.version, identity.file), bytes = fs.readFileSync(documentFile);
      const parsed = inputData(parseSpecDocument({ file: identity.file, version: { kind: "version", id: manifest.version }, content: bytes.toString("utf8") }), identity.file);
      if (parsed.chunks.length !== task.decisions.length || new Set(task.decisions.map((decision: Data) => decision.id)).size !== task.decisions.length) throw new Error(`Incomplete reviewed keep document: ${identity.file}`);
      for (const decision of task.decisions as Data[]) {
        const source = decision.sourceSelector, actual = parsed.document.chunks.find((item) => item.id === decision.id);
        if (actual === undefined || actual.sha256 !== decision.beforeHash || source?.chunkHash !== decision.beforeHash ||
            source?.id !== identity.root || source?.file !== identity.file || source?.view !== "current" || source?.state !== "active" ||
            source?.projection !== "document" || source?.hash !== hash(bytes)) throw new Error(`Reviewed keep does not match the complete actual source: ${decision.id}`);
      }
    }
  }
  return { manifest, corpus, inputBase, previousResult, history, recheck: recheck as RealCorpusContinuation["recheck"], beforeInventory };
}

describe("quality_system_contract_tests | v030_continuation_inputs", () => {
  function task(root: string, layer: string, action = "keep"): Data {
    return { intent: { id: root, file: `${layer}/${root}.md` }, decisions: [{ id: root, action }] };
  }
  function acceptedInput(): { previous: Data; history: Data; round: Data } {
    const round: Data = { layers: { prd: [task("[PRD]-retained", "prd", "modify")],
      fsd: [task("[FSD]-retained", "fsd", "keep")], tdd: [task("[TDD]-retained", "tdd", "add")] } };
    return { previous: { actualAcceptance: { ran: true, passed: false, exitCode: 1 },
      progress: { acceptedBatches: 3, plannedBatches: 3, tddConfirmed: false, phase: "tdd-creating" },
      refusal: { code: "SPEC_INVALID", error: "Actual layer obligations remain", pendingCount: 313, pendingByLayer: { fsd: 152, tdd: 161 } } },
    history: { schema: "ait-spec-history/1", history: { protocol: "spec-evolution/1", batches: ["prd", "fsd", "tdd"].flatMap((layer) =>
      round.layers[layer].map((item: Data) => ({ validation: { stage: layer }, changes: { decisions: structuredClone(item.decisions) } }))) } }, round };
  }
  it("accepts complete matching construction evidence while retaining its actual failed gate", () => {
    const input = acceptedInput(), before = structuredClone(input);
    expect(() => requireAcceptedContinuationHistory(input.previous, input.history, input.round, 3)).not.toThrow();
    expect(input).toEqual(before);
    expect(input.previous.actualAcceptance).toEqual({ ran: true, passed: false, exitCode: 1 });
  });
  it("rejects fabricated prior success, missing accepted history and changed batch identities or actions", () => {
    for (const mutate of [
      (input: ReturnType<typeof acceptedInput>) => { input.previous.actualAcceptance.passed = true; input.previous.actualAcceptance.exitCode = 0; },
      (input: ReturnType<typeof acceptedInput>) => { input.previous.progress.acceptedBatches = 2; },
      (input: ReturnType<typeof acceptedInput>) => { input.history.history.batches.pop(); },
      (input: ReturnType<typeof acceptedInput>) => { input.history.history.batches[1].validation.stage = "tdd"; },
      (input: ReturnType<typeof acceptedInput>) => { input.history.history.batches[1].changes.decisions[0].id = "[FSD]-other"; },
      (input: ReturnType<typeof acceptedInput>) => { input.history.history.batches[1].changes.decisions[0].action = "modify"; },
    ]) {
      const input = acceptedInput(); mutate(input);
      expect(() => requireAcceptedContinuationHistory(input.previous, input.history, input.round, 3)).toThrowError(/Continuation requires|Accepted history differs/);
    }
  });
  it("selects only actual pending files, reviewed content changes and an explicitly needed layer root", () => {
    const root = task("[FSD]-root", "fsd"), changed = task("[FSD]-changed", "fsd", "modify"),
      pending = task("[FSD]-pending", "fsd"), untouched = task("[FSD]-untouched", "fsd"), tasks = [root, changed, pending, untouched];
    const obligations = [{ layer: "fsd", file: pending.intent.file, root_id: pending.intent.id },
      { layer: "tdd", file: "tdd/[TDD]-separate.md", root_id: "[TDD]-separate" }];
    expect(selectContinuationTasks(tasks, obligations, "fsd")).toEqual([pending]);
    expect(selectContinuationTasks(tasks, obligations, "fsd", true)).toEqual([changed, pending]);
    expect(selectContinuationTasks(tasks, obligations, "fsd", true, root.intent.file)).toEqual([root, changed, pending]);
    expect(selectContinuationTasks(tasks, [], "fsd")).toEqual([]);
    expect(tasks).toEqual([root, changed, pending, untouched]);
  });
  it("refuses pending files or roots absent from the explicit task manifest and duplicate file tasks", () => {
    const reviewed = task("[TDD]-reviewed", "tdd"), pending = { layer: "tdd", file: reviewed.intent.file, root_id: reviewed.intent.id };
    expect(() => selectContinuationTasks([], [pending], "tdd")).toThrowError(/no reviewed task/);
    expect(() => selectContinuationTasks([reviewed], [{ ...pending, root_id: "[TDD]-other" }], "tdd")).toThrowError(/no reviewed task/);
    expect(() => selectContinuationTasks([reviewed], [], "tdd", true, "tdd/[TDD]-other.md")).toThrowError(/no reviewed task/);
    expect(() => selectContinuationTasks([reviewed, structuredClone(reviewed)], [], "tdd")).toThrowError(/Duplicate reviewed/);
  });
  it("uses exact immutable input bytes and rejects missing files or wrong hashes without writing a project", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "ait-system-contracts-continuation-inputs-")); deliveries.add(directory);
    const file = "previous.json", bytes = Buffer.from(JSON.stringify(acceptedInput().previous), "utf8");
    fs.writeFileSync(path.join(directory, file), bytes);
    const reference = { file, sha256: hash(bytes), bytes: bytes.length }, before = snapshot(directory);
    expect(realCorpusRef(directory, reference, "continuation.previousResult").bytes).toEqual(bytes);
    expect(() => realCorpusRef(directory, { ...reference, file: "missing.json" }, "continuation.previousResult")).toThrowError(/ENOENT/);
    expect(() => realCorpusRef(directory, { ...reference, sha256: "0".repeat(64) }, "continuation.previousResult")).toThrowError(/input bytes\/hash differ/);
    expect(() => realCorpusRef(directory, { ...reference, bytes: bytes.length + 1 }, "continuation.previousResult")).toThrowError(/input bytes\/hash differ/);
    expectSame(before, snapshot(directory));
    expect(fs.existsSync(projectDocs(directory))).toBe(false);
    expect(fs.existsSync(path.join(directory, "node_modules"))).toBe(false);
  });
  it("leaves the ordinary input path inactive when continuation input is absent", () => {
    expect(readContinuationInputs("")).toBeNull();
    expect(readContinuationInputs("   ")).toBeNull();
    expect(REAL_CORPUS_CONTINUATION).toBeTypeOf("string");
  });
  if (REAL_CORPUS_CONTINUATION === "") {
    it.skip("external continuation input NOT EXECUTED: missing AIT_REAL_CORPUS_CONTINUATION; built-in contracts still run", () => {});
  } else {
    it("validates the supplied continuation manifest, retained history, inventory and reviewed keep inputs without launching the corpus", () => {
      const input = readContinuationInputs(REAL_CORPUS_CONTINUATION);
      expect(input).not.toBeNull();
      expect(input!.manifest.schema).toBe("ait-real-corpus-continuation/1");
      expect(input!.previousResult.actualAcceptance).toMatchObject({ ran: true, passed: false, exitCode: 1 });
      expect(input!.history.history.batches).toHaveLength(339);
      expect(input!.recheck.fsd).toHaveLength(26);
      expect(input!.recheck.tdd).toHaveLength(60);
    });
  }
});

const REAL_CORPUS_CONTROLLER = String.raw`
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {createCoreApi} from 'ait-core';
import {spawnSync} from 'node:child_process';
assert.equal(process.argv.length,3,'Real corpus launch accepts one complete configuration file');
const configuration=JSON.parse(fs.readFileSync(process.argv[2],'utf8')),corpus=configuration.corpus,base=configuration.inputBase;
const current=configuration.current===true;
const sourceAuxiliary=new Map(configuration.auxiliary??[]);
const keptAuxiliary=new Map(current&&corpus.id==='ait-core'?sourceAuxiliary:[]);
delete process.env.AIT_CORPUS_DIRS;delete process.env.AIT_REAL_CORPUS_INPUTS;
for(const [key,value] of Object.entries(configuration.environment??{})){assert.ok(['PYTHONPATH','VIRTUAL_ENV','NODE_PATH'].includes(key));assert.equal(typeof value,'string');const resolved=path.resolve(value),relative=path.relative(process.cwd(),resolved);assert.ok(relative&&!relative.startsWith('..')&&!path.isAbsolute(relative),'Fixture environment cannot reference the original project');process.env[key]=resolved;}
const digest=bytes=>createHash('sha256').update(bytes).digest('hex'),canonical=value=>Array.isArray(value)?'['+value.map(canonical).join(',')+']':value!==null&&typeof value==='object'?'{'+Object.keys(value).sort().map(k=>JSON.stringify(k)+':'+canonical(value[k])).join(',')+'}':JSON.stringify(value);
function ref(input){assert.ok(input&&typeof input.file==='string'&&!path.isAbsolute(input.file)&&!input.file.split('/').some(x=>!x||x==='.'||x==='..'));const file=path.resolve(base,input.file),rel=path.relative(base,file);assert.ok(rel&&!rel.startsWith('..')&&!path.isAbsolute(rel));let at=base;for(const part of rel.split(path.sep)){at=path.join(at,part);assert.equal(fs.lstatSync(at).isSymbolicLink(),false);}const bytes=fs.readFileSync(file);assert.equal(bytes.length,input.bytes);assert.equal(digest(bytes),input.sha256);return bytes;}
const data=input=>JSON.parse(ref(input).toString('utf8'));
// The historical fixture filename remains readable; only its active revert targets are consumed.
const decisions=data(corpus.reviewed.decisionManifest),reviewData=data(corpus.reviewed.interfaceReviews),artifactData=data(corpus.reviewed.artifactDecisions),outputs=data(corpus.reviewed.generationOutputs),acceptanceData=data(corpus.reviewed.acceptanceRuns),iteration=data(corpus.reviewed.iteration),reverts=data(corpus.reviewed.recovery),expectedGraph=data(corpus.reviewed.graphAndBindings);
const nextId=()=>randomUUID().replaceAll('-','_');let ordinal=0;
const api=createCoreApi();
async function call(method,input){const [group,member]=method.split('.');assert.equal(typeof api[group]?.[member],'function',method);ordinal++;return api[group][member](input);}
async function ok(method,input){const result=await call(method,input);assert.equal(result.ok,true,JSON.stringify(result));return result.data;}
function tree(directory){const output={};if(!fs.existsSync(directory))return output;function walk(at){for(const entry of fs.readdirSync(at,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name))){assert.equal(entry.isSymbolicLink(),false);if(entry.name==='.git')continue;const file=path.join(at,entry.name);if(entry.isDirectory())walk(file);else output[path.relative(directory,file).replaceAll('\\','/')]=digest(fs.readFileSync(file));}}walk(directory);return output;}
const managed=()=>tree(path.resolve('project-docs'));
function sourceFrom(context,selector){assert.ok(selector&&typeof selector.id==='string'&&typeof selector.hash==='string');const list=context.evolution.sources.filter(item=>['id','file','view','state','hash','projection'].every(key=>selector[key]===undefined||item[key]===selector[key]));assert.equal(list.length,1,'Reviewed source selector must match exactly one complete real context item: '+JSON.stringify(selector));const item=list[0];assert.ok(['document','content'].includes(item.projection),'A writable source decision requires its complete source, not only a projected interface');assert.equal(digest(Buffer.from(item.content)),item.hash);if(selector.contentRef)assert.equal(item.content,ref(selector.contentRef).toString('utf8'));return item;}
function reviewedDecision(context,item){
 const {id,action,reason}=item,decision={id,action,reason};
 assert.ok(typeof reason==='string'&&reason.trim());
 assert.ok(['add','modify','keep','delete'].includes(action));
 if(action==='add'||action==='modify'){
   decision.content=item.contentRef?ref(item.contentRef).toString('utf8'):item.content;
   assert.equal(typeof decision.content,'string');
   if(action==='add')assert.ok(item.placement);
   if(item.placement)decision.placement=item.placement;
 }
 if(action==='add')return {decision};
 const source=sourceFrom(context,item.sourceSelector);
 const reviewedHash=item.beforeHash??item.sourceSelector.chunkHash;
 assert.match(reviewedHash??'',/^[a-f0-9]{64}$/,'Reviewed exact chunk before hash is required');
 if(source.projection==='content'){
   assert.equal(source.id,id);assert.equal(source.hash,reviewedHash);
 }else{
   const covered=source.covered_chunks.filter(chunk=>chunk.id===id&&chunk.file===source.file&&chunk.hash===reviewedHash);
   assert.equal(covered.length,1,'Complete selected document must contain the reviewed source chunk and hash');
 }
 decision.before_hash=reviewedHash;
 return {decision,source};
}
function resolveOrigin(actualGraph,selector){const found=(actualGraph.pending_origins??[]).filter(origin=>['root_id','file','layer','source_revision','document_sha256'].every(key=>selector[key]===undefined||origin[key]===selector[key]));assert.equal(found.length,1,'Explicit reviewed origin must match uniquely');return found[0];}
async function applyTask(layer,task,request){
 const method=task.method??layer+'.create';assert.ok([layer+'.create',...(layer==='fsd'?['fsd.decompose']:[])].includes(method));const intent=structuredClone(task.intent);let origin;
 if(task.originSelector){origin=resolveOrigin(await ok('graph.export',{includePendingOrigins:true}),task.originSelector);}
 const selection={...(task.includeChunkIds?{includeChunkIds:task.includeChunkIds}:{}),...(task.includeArtifactPaths?{includeArtifactPaths:task.includeArtifactPaths}:{}),...(origin?{originId:origin.id}:{})};
 const analyze={protocol:'spec-evolution/1',kind:'analyze',...selection,...(layer==='prd'?{userRequest:request}:{})};
 const context=await ok(method,{...intent,evolution:analyze});assert.equal(context.mode,'discussion-context');assert.equal(context.evolution.scope.layer,layer);assert.equal(context.evolution.original_request,request);
 if(context.evolution.migration){assert.equal(context.evolution.migration.sources.length,corpus.expected.requiredOldSourceCount);assert.equal(new Set(context.evolution.migration.sources.map(source=>source.id)).size,corpus.expected.requiredOldSourceCount);}
 assert.ok(Array.isArray(task.decisions),'Every task needs its reviewed decision list, which may be an empty diff');
 const mapped=task.decisions.map(item=>reviewedDecision(context,item));
 const graph=task.graphRef?data(task.graphRef):task.graph;assert.ok(graph&&graph.nodes&&graph.artifacts&&graph.tests&&graph.interfaces&&graph.uses);
 const migration=task.migrationRef?data(task.migrationRef):task.migration;
 if(current&&context.evolution.migration){
   const selected=context.evolution.migration.required_dispositions;
   assert.ok(migration&&Array.isArray(migration.chunks),'Every migration scope needs its reviewed historical dispositions');
   assert.deepEqual(migration.chunks.map(item=>item.source_id).sort(),selected.map(item=>item.id).sort());
   for(const item of migration.chunks){
    const source=context.evolution.migration.sources.find(row=>row.id===item.source_id);
    assert.ok(source);assert.equal(digest(Buffer.from(source.content)),item.before_hash);assert.equal(source.hash,item.before_hash);
   }
 }
 const required=new Map(context.evolution.required_decisions.map(item=>[item.id,item.before_hash]));
 const reviewedRequired=new Set(),decisions=[];
 for(const {decision,source} of mapped){
   const {id,action,before_hash}=decision;
   if(action==='add'){decisions.push(decision);continue;}
   if(current&&(action==='keep'||action==='delete'))throw Error(
     'Current tasks use add/modify or an empty diff; put approved historical retain/retire exclusively in the migration disposition: '+id);
   if(source.view==='before'){
     const selectedOrigin=origin&&source.continuation?.origin_id===origin.id;
     if(selectedOrigin){
       assert.equal(required.get(id),before_hash,'Reviewed origin chunk must match its exact required source');
       assert.ok(['retain','modify','delete'].includes(task.originResolution?.action));
       reviewedRequired.add(id);
       if(action==='keep'||action==='delete'){
         assert.ok(action==='keep'?task.originResolution.action!=='delete':task.originResolution.action!=='retain');
         continue;
       }
       assert.equal(task.originResolution.action,'modify');
       assert.ok(context.evolution.sources.some(current=>current.view==='current'&&current.file===context.evolution.scope.file&&
         (current.projection==='content'&&current.id===id&&current.hash===before_hash||
           current.projection==='document'&&current.covered_chunks.some(chunk=>chunk.id===id&&chunk.hash===before_hash))),
         'An origin modification must also match the exact current writable chunk');
       decisions.push(decision);
       continue;
     }
     const disposition=migration?.chunks?.find(item=>item.source_id===id&&item.before_hash===before_hash);
     assert.ok(disposition,'A historical source needs its exact reviewed migration disposition: '+id);
     assert.ok(context.evolution.migration?.sources.some(item=>item.id===id&&item.hash===before_hash));
     if(action==='delete'){
       assert.ok(['retire','replace'].includes(disposition.action)&&!disposition.target_ids.includes(id),
         'The historical disposition must explicitly retire or replace '+id);
       continue;
     }
     if(action==='keep'){
       assert.equal(disposition.action,'retain','Historical retain belongs to the migration disposition');
       continue;
     }
     assert.ok(disposition.action==='replace'&&disposition.target_ids.includes(id),
       'A historical in-place modification needs a reviewed same-ID replacement');
   }else{
     assert.equal(source.view,'current');assert.equal(source.state,'active');
     assert.equal(source.file,context.evolution.scope.file);
     assert.notEqual(action,'delete','An ordinary current task cannot delete '+id);
   }
   assert.equal(required.get(id),before_hash,'Reviewed input must match the current writable source: '+id);
   assert.equal(reviewedRequired.has(id),false,'A writable source must be reviewed once: '+id);
   reviewedRequired.add(id);
   if(action==='modify')decisions.push(decision);
 }
 if(!current||origin)assert.deepEqual([...reviewedRequired].sort(),[...required.keys()].sort(),'All required historical or selected-origin sources must be reviewed');
 const apply={...intent,contextToken:context.context_token,evolution:{protocol:'spec-evolution/1',kind:'apply',...selection,
   ...(layer==='prd'?{userRequest:request}:{}),decisions,graph,...(migration?{migration}:{}),...(origin?{originResolution:task.originResolution}:{})}};
 let result;
 if(task.negativeOmitRequired&&current&&context.evolution.migration){
  // A historical-only source has no active chunk that could satisfy the layer gate on its own.
  const currentIds=new Set(decisions.map(({id})=>id));
  const omitted=migration.chunks.find(({source_id,action,target_ids})=>
   action==='replace'&&!currentIds.has(source_id)&&target_ids.length>0&&target_ids.every(id=>currentIds.has(id)));
  assert.ok(omitted,'A reviewed original source must map to a different active identity');
  const submitted=migration.chunks.filter(({source_id})=>source_id!==omitted.source_id);
  await ok(method,{...apply,evolution:{...apply.evolution,migration:{...migration,chunks:submitted}}});

  const version=context.version;
  const partial=await ok('version.inspect',{version});
  const pending=partial.evolution.migration.pending_source_ids;
  assert.ok(pending.includes(omitted.source_id),omitted.source_id);
  assert.ok(submitted.every(({source_id})=>!pending.includes(source_id)));
  const documentsBefore=specificationDocuments();
  const graphBefore=normalizeGraph(await ok('graph.export',{version}));
  assert.ok(!graphBefore.nodes.some(({id})=>id===omitted.source_id));
  const beforeConfirm=managed();
  const rejected=await call(layer+'.confirm');
  assert.equal(rejected.ok,false,JSON.stringify(rejected));
  assert.equal(rejected.code,'SPEC_INVALID');
  assert.equal(rejected.details.effect,'none');
  assert.ok(rejected.details.issues.some(issue=>issue.code==='REQUIRED_INVALID'&&issue.chunk_id===omitted.source_id),JSON.stringify(rejected));
  assert.deepEqual(managed(),beforeConfirm,'Incomplete layer confirmation must preserve managed state');

  const includeChunkIds=[omitted.source_id];
  const retry=await ok(method,{...intent,evolution:{...analyze,includeChunkIds}});
  assert.equal(retry.mode,'discussion-context');
  const original=retry.evolution.migration.sources.find(({id})=>id===omitted.source_id);
  assert.ok(original,omitted.source_id);
  assert.equal(original.hash,omitted.before_hash);
  assert.equal(digest(Buffer.from(original.content)),omitted.before_hash);
  assert.deepEqual(retry.evolution.migration.required_dispositions.map(({id})=>id),includeChunkIds);
  result=await ok(method,{...apply,contextToken:retry.context_token,evolution:{...apply.evolution,includeChunkIds,decisions:[],
   graph:{nodes:{set:[],remove:[]},add:[],remove:[],artifacts:{set:[],remove:[]},tests:{set:[],remove:[]},interfaces:{set:[],remove:[]},uses:{set:[],remove:[]}},
   migration:{protocol:migration.protocol,chunks:[omitted],artifacts:[],auxiliary_files:[]}}});
  assert.deepEqual(result.evolution.decisions,[]);
  assert.deepEqual(result.evolution.staged_deletions,[]);
  const completed=await ok('version.inspect',{version});
  assert.deepEqual(completed.evolution.migration.pending_source_ids,pending.filter(id=>id!==omitted.source_id));
  assert.deepEqual(completed.evolution.migration.pending_auxiliary_files,partial.evolution.migration.pending_auxiliary_files);
  assert.deepEqual(specificationDocuments(),documentsBefore);
  assert.deepEqual(normalizeGraph(await ok('graph.export',{version})),graphBefore);
 }else if(task.negativeOmitRequired){
   const before=managed(),bad=structuredClone(apply);
   const source=context.evolution.migration?.required_dispositions.find(item=>
     bad.evolution.migration?.chunks?.some(disposition=>disposition.source_id===item.id));
   if(source!==undefined){
     bad.evolution.migration.chunks=bad.evolution.migration.chunks.filter(disposition=>disposition.source_id!==source.id);
     const result=await call(method,bad);assert.equal(result.ok,false);assert.equal(result.code,'MIGRATION_INCOMPLETE');
   }else{
     const archived=mapped.find(({decision})=>decision.action==='keep'||decision.action==='delete');assert.ok(archived);
     bad.evolution.decisions.push(archived.decision);
     const result=await call(method,bad);assert.equal(result.ok,false);assert.equal(result.code,'USAGE_ERROR');
   }
   assert.deepEqual(managed(),before);
 }
 result??=await ok(method,apply);assert.ok(result.evolution);
 if(current&&corpus.id==='python-ait'){
  const prefix='project-docs/docs/';
  for(const {path:projectPath,before_sha256,action} of migration?.auxiliary_files??[]){
   assert.ok(projectPath.startsWith(prefix),projectPath);
   const file=projectPath.slice(prefix.length);
   assert.equal(sourceAuxiliary.get(file),before_sha256,projectPath);
   if(action==='keep')keptAuxiliary.set(file,before_sha256);
   else keptAuxiliary.delete(file);
  }
 }
 return result;
}
function reviewAnchor(context,anchor){const found=context.sources.filter(source=>source.chunk_id===anchor.chunk_id&&source.file===anchor.file&&source.hash===anchor.hash);assert.equal(found.length,1,'Review anchor must identify actual full delivered interface source');const source=found[0];assert.equal(digest(Buffer.from(source.content)),source.hash);const lines=source.content.split(/\r?\n/);assert.ok(Number.isInteger(anchor.startLine)&&Number.isInteger(anchor.endLine)&&anchor.startLine>0&&anchor.endLine>=anchor.startLine&&anchor.endLine<=lines.length);if(anchor.quote!==undefined)assert.equal(lines.slice(anchor.startLine-1,anchor.endLine).join('\n'),anchor.quote);return {sourceId:source.source_id,startLine:anchor.startLine,endLine:anchor.endLine};}
async function confirmFsd(round){const context=await ok('fsd.confirm',{reviewContext:true}),review=reviewData.rounds.find(x=>x.version===round.version);assert.ok(review&&review.reviewer&&Array.isArray(review.items));assert.deepEqual(review.items.map(x=>x.targetChunk).sort(),context.targets.map(x=>x.target_chunk).sort());const items=review.items.map(item=>{const target=context.targets.find(x=>x.target_chunk===item.targetChunk);assert.ok(target);assert.deepEqual(item.checks.map(x=>x.criterion).sort(),[...target.criteria].sort());return {targetChunk:item.targetChunk,sourceFingerprint:target.source_fingerprint,checks:item.checks.map(check=>({...check,anchors:check.anchors.map(a=>reviewAnchor(context,a))})),scenarios:item.scenarios.map(scenario=>({...scenario,basis:scenario.basis.map(a=>reviewAnchor(context,a))}))};});return ok('fsd.confirm',{review:{protocol:'interface-review/1',mutationId:nextId(),requestFingerprint:context.request_fingerprint,reviewer:review.reviewer,items}});}
const versionStartArtifacts=new Map();
async function design(round,migration,basedOn){
 const graph=await ok('graph.export'),plan=artifactData.rounds.find(item=>item.version===round.version);
 assert.ok(plan&&Array.isArray(plan.items),'Reviewed artifact targets must be available before the version opens');
 const paths=new Set([...graph.specs.flatMap(item=>item.metadata.artifact_binding?[item.metadata.artifact_binding.target]:[]),...plan.items.map(item=>item.path)]);
 versionStartArtifacts.set(round.version,new Map([...paths].map(target=>[target,fileState(target)])));
 const opened=await ok('version.create',{version:round.version,...(migration?{migration:{protocol:'spec-migration/1',baselineFingerprint:migration.baseline_fingerprint}}:{})});
 if(current){
  assert.deepEqual([opened.based_on,opened.graph_schema],[basedOn,'ait-specgraph/2']);
  if(migration){
   assert.equal(opened.migration.target_graph_schema,'ait-specgraph/2');
   assert.equal(opened.migration.baseline_fingerprint,migration.baseline_fingerprint);
  }else assert.equal(opened.migration,undefined,'The current direct TEST graph continues through ordinary development');
 }
 for(const layer of ['prd','fsd','tdd']){const tasks=round.layers[layer];assert.ok(Array.isArray(tasks)&&tasks.length>0,'Complete top-down tasks required for '+layer);for(const task of tasks)await applyTask(layer,task,round.userRequest);if(layer==='fsd')await confirmFsd(round);else await ok(layer+'.confirm');const current=await ok('version.inspect',{version:round.version});assert.equal(current.evolution.pending.filter(x=>x.layer===layer).length,0,'Reviewed tasks must close the real layer obligations');if(migration&&layer==='tdd')assert.deepEqual(current.evolution.migration.pending_source_ids,[],'All original source chunks need approved dispositions');}
}
function safeTarget(relative){assert.ok(typeof relative==='string'&&relative&&!path.isAbsolute(relative)&&!relative.includes('\\')&&!relative.split('/').some(x=>!x||x==='.'||x==='..'));const target=path.resolve(relative),rel=path.relative(process.cwd(),target);assert.ok(rel&&!rel.startsWith('..')&&!path.isAbsolute(rel));assert.ok(!['project-docs','.git'].includes(rel.split(path.sep)[0]));return target;}
function fileState(relative){const target=safeTarget(relative),stat=fs.lstatSync(target,{throwIfNoEntry:false});if(stat===undefined)return null;assert.ok(stat.isFile()&&!stat.isSymbolicLink(),'Artifact must be a regular fixture file: '+relative);return {bytes:fs.readFileSync(target),mode:stat.mode&0o777};}
function expectFileState(relative,expected,label){const actual=fileState(relative);if(expected===null)assert.equal(actual,null,label+': '+relative);else{assert.ok(actual,label+': '+relative);assert.deepEqual(actual.bytes,expected.bytes,label+': '+relative);assert.equal(actual.mode,expected.mode,label+': '+relative);}}
async function generate(round,{restoredPaths,beforeLayerRework}={}){
 const plan=artifactData.rounds.find(x=>x.version===round.version);
 assert.ok(plan&&Array.isArray(plan.items));
 assert.equal(new Set(plan.items.map(item=>item.path)).size,plan.items.length,'One artifact disposition per actual path');
 if(round.version===corpus.expected.migrationVersion){
  for(const [action,expected] of [['reuse',corpus.expected.reusedArtifacts],['generate',corpus.expected.regeneratedArtifacts],['delete',corpus.expected.retiredArtifacts]]){
   assert.deepEqual(plan.items.filter(item=>item.action===action).map(item=>item.path).sort(),[...expected].sort());
  }
 }
 let generated=0;
 const status=current?await ok('generation.status',{version:round.version}):null;
 const staged=status?.retirements??[];
 let scopedPaths=restoredPaths;
 if(beforeLayerRework!==undefined){
  // A TDD re-confirmation can invalidate receipts even when the reviewed artifact bytes remain valid.
  const byTarget=new Map(status.items.map(item=>[item.target_file,item]));
  scopedPaths=new Set();
  for(const previous of beforeLayerRework.items.filter(item=>item.receipt_present)){
   const now=byTarget.get(previous.target_file);
   assert.ok(now&&now.owner_chunk_id===previous.owner_chunk_id,'Layer re-confirmation retains the reviewed binding: '+previous.target_file);
   if(!now.receipt_present)scopedPaths.add(previous.target_file);
  }
 }
 const selected=scopedPaths===undefined?plan.items:plan.items.filter(item=>scopedPaths.has(item.path));
 if(scopedPaths!==undefined){
  assert.deepEqual(selected.map(({path})=>path).sort(),[...scopedPaths].sort(),'Generation must match the scoped targets');
  assert.ok(selected.every(({action})=>action==='generate'),'Every scoped target needs a reviewed generated output');
 }
 for(const item of selected){
  const target=safeTarget(item.path);
  const owner=current?item.ownerChunkId:item.tddRoot;
  assert.equal(typeof owner,'string','A reviewed artifact needs its precise owner: '+item.path);
  if(current&&item.action!=='delete'){
   const bound=status.items.filter(entry=>entry.owner_chunk_id===owner&&entry.target_file===item.path);
   assert.equal(bound.length,1,'Reviewed artifact owner must match the current public binding: '+item.path);
   if(item.action==='reuse')assert.equal(bound[0].artifact_sha256,item.beforeSha256);
  }
  if(item.action==='reuse'){
   assert.ok(fs.statSync(target).isFile());assert.equal(digest(fs.readFileSync(target)),item.beforeSha256);continue;
  }
  assert.ok(['generate','delete'].includes(item.action));
  if(current&&item.action==='delete')assert.ok(staged.some(entry=>entry.target_file===item.path&&(entry.owner_chunk_id??entry.tdd_root)===owner),
    'A deletion must come from an actual explicit historical retirement: '+item.path);
  const request=current?{ownerChunkId:owner}:{tddRootId:owner};
  const delivery=await ok('delivery.prepare',{version:round.version,...request,...(item.action==='delete'?{artifactAction:'delete'}:{})});
  assert.equal(path.resolve(delivery.target_file),target);
  assert.equal(delivery.owner_chunk_id??delivery.tdd_root,owner);
  let expectedSha=null;
  if(item.action==='delete'){
   assert.equal(delivery.artifact_action,'delete');assert.equal(digest(fs.readFileSync(target)),item.beforeSha256);fs.unlinkSync(target);
  }else{
   assert.equal(Buffer.byteLength(delivery.content),delivery.bytes);assert.equal(digest(Buffer.from(delivery.content)),delivery.sha256);
   assert.ok(delivery.content.includes(owner));
   const output=outputs.items.find(x=>x.version===round.version&&(current?x.ownerChunkId:x.tddRoot)===owner&&x.path===item.path);
   assert.ok(output,'No generated output may be synthesized by the runner');
   const bytes=ref(output.content);
   if(beforeLayerRework===undefined){
    fs.mkdirSync(path.dirname(target),{recursive:true});fs.writeFileSync(target,bytes);
   }else assert.deepEqual(fs.readFileSync(target),bytes,'Re-confirmation must preserve the reviewed generated bytes: '+item.path);
   expectedSha=output.content.sha256;assert.equal(digest(fs.readFileSync(target)),expectedSha);
   generated++;
  }
  const receipt=await ok('generation.registerReceipt',{generationToken:delivery.generation_token,...(item.action==='delete'?{artifactAction:'delete'}:{})});
  assert.equal(receipt.owner_chunk_id??receipt.tdd_root,owner);
  if (expectedSha!==null)assert.equal(receipt.artifact_sha256,expectedSha);
 }
 if(current&&selected.some(item=>item.action==='generate'))assert.ok(generated>0);
 const result=await ok('generation.verifyReceipts',{version:round.version});assert.equal(result.passed,true);assert.deepEqual(result.findings,[]);
 return generated;
}
function executable(name){if(name==='node')return process.execPath;const found=corpus.environment.requiredExecutables.find(x=>x.name===name);assert.ok(found,'Missing configured executable '+name);return found.absolutePath;}
const rootRuns={
 'quality-dogfood_tests':{owner:'[TDD]-dogfood_tests:TEST',file:'tests/dogfood.test.ts',filter:'^quality_dogfood_tests\\b'},
 'module-root-dogfood_tests':{owner:'[FSD]-ait_core:TEST',file:'tests/dogfood.test.ts',filter:'^module_root_dogfood_tests\\b'},
 'quality-system_contract_tests':{owner:'[TDD]-system_contract_tests:TEST',file:'tests/system-contracts.test.ts',filter:'^quality_system_contract_tests\\b'},
 'module-root-system_contract_tests':{owner:'[FSD]-ait_core:TEST',file:'tests/system-contracts.test.ts',filter:'^module_root_system_contract_tests\\b'},
};
function command(run){
 assert.ok(Array.isArray(run.argv)&&run.argv.length>0);const argv=run.argv.map((value,index)=>index===0?executable(value):value.replaceAll('<private-corpus-host>',process.cwd()));
 assert.ok(argv.every(value=>typeof value==='string'&&!/[\r\n"%$]/.test(value)&&!value.includes(String.fromCharCode(96))));
 assert.ok(!argv.some(value=>/real-corpus-controller|AIT_CORPUS_DIRS|AIT_REAL_CORPUS_INPUTS|module_root_(?:real_corpus_migration|python_takeover|core_takeover)/.test(value)),'A corpus controller cannot recurse into itself');
 assert.ok(run.collection!==undefined&&Array.isArray(run.collection)&&run.collection.length>0,'A reviewed real collection filter is required');
 if(current&&corpus.id==='ait-core'&&argv.some(value=>/system-contracts\.test/.test(value))){
  const filter=argv[argv.indexOf('-t')+1];
  assert.ok(typeof filter==='string'&&filter.startsWith('^')&&/^(?:\^(?:quality_dogfood_tests|quality_system_contract_tests|module_root_dogfood_tests|module_root_system_contract_tests|module_root_installed_ownership))\\b$/.test(filter),
   'The nested core suite must select an explicit nonrecursive TEST group');
 }
 if(!current&&argv.some(value=>/system-contracts\.test|dogfood\.test/.test(value))){
  const selected=rootRuns[run.id];assert.ok(corpus.id==='ait-core'&&selected,'Only the reviewed core TEST identities may run their own root group');
  assert.equal(run.testChunkId,selected.owner);
  if(run.id==='quality-system_contract_tests'){
   const npmCli=executable('npmCli');assert.equal(path.basename(npmCli),'npm-cli.js');
   assert.equal(path.resolve(argv[1]),path.resolve(npmCli),'The build owner must use the actual pinned npm CLI');
   assert.deepEqual(argv.slice(2),['test','--','--maxWorkers=1','--minWorkers=1',selected.file,'-t',selected.filter]);
   const packageBytes=fs.readFileSync(path.resolve('package.json')),manifest=JSON.parse(packageBytes.toString('utf8'));
   assert.deepEqual({build:manifest.scripts.build,pretest:manifest.scripts.pretest,test:manifest.scripts.test},{build:'tsc -p tsconfig.json',pretest:'npm run build',test:'vitest run'});
  }else assert.deepEqual(argv,[process.execPath,'node_modules/vitest/vitest.mjs','run',selected.file,'-t',selected.filter]);
  assert.deepEqual(run.collection,[selected.file,selected.filter]);
  assert.ok(!Object.hasOwn(process.env,'AIT_CORPUS_DIRS')&&!Object.hasOwn(process.env,'AIT_REAL_CORPUS_INPUTS'),'Module descendants must not inherit corpus inputs');
 }
 assert.ok(run.collection.every(value=>argv.some(arg=>arg.includes(value))),'Run must include its reviewed collection');return argv.map(value=>'"'+value+'"').join(' ');
}
const execution = [];
const configuredLocalPlans=new Map();
async function finish(round){
 const inspection=await ok('version.inspect',{version:round.version}),required=inspection.acceptance.required_runs;
 const configured=acceptanceData.rounds.find(x=>x.version===round.version);
 assert.ok(configured&&Array.isArray(configured.runs));
 if(!current&&corpus.id==='ait-core'){
  const build=configured.runs.filter(run=>run.id==='quality-system_contract_tests');assert.equal(build.length,1);assert.deepEqual(build[0].after??[],[]);
  for(const run of configured.runs)if(run.id!=='quality-system_contract_tests')assert.ok((run.after??[]).includes('quality-system_contract_tests'));
 }
 assert.deepEqual(configured.runs.map(x=>x.id).sort(),required.map(x=>x.id).sort());
 if(round.version===corpus.expected.migrationVersion)assert.deepEqual(required.map(x=>x.id).sort(),[...corpus.expected.requiredRunIds].sort());
 const runs=configured.runs.map(run=>{
  const actual=required.find(x=>x.id===run.id);assert.equal(actual.test_chunk,run.testChunkId);
  assert.ok(Number.isSafeInteger(run.timeoutMs)&&run.timeoutMs>0);
  return {id:run.id,testChunkId:run.testChunkId,command:command(run),after:run.after??[],timeoutMs:run.timeoutMs};
 });
 assert.ok(runs.length>0);
 await ok('acceptance.set',{command:configured.label,plan:{protocol:'spec-evolution/1',version:round.version,runs}});
 configuredLocalPlans.set('.meta/acceptance/'+round.version+'/plan.local.json',round.version);
 if(!current){
  const accepted=await ok('acceptance.run');assert.equal(accepted.ran,true);assert.equal(accepted.passed,true);
  assert.equal(accepted.layered.complete,true);assert.deepEqual(accepted.layered.uncovered_runs,[]);
 }
 const begin=performance.now(),confirmed=await ok('version.confirm',{version:round.version});
 const {ran,passed,exitCode,layered}=confirmed.acceptance;
 assert.deepEqual([confirmed.passed,ran,passed,exitCode,layered.complete],[true,true,true,0,true]);
 assert.deepEqual(layered.uncovered_runs,[]);
 assert.deepEqual(layered.evidence.map(row=>row.run_id).sort(),required.map(row=>row.id).sort());
 const evidence=new Map(layered.evidence.map(row=>[row.run_id,row]));
 for(const row of required){
  const result=evidence.get(row.id);
  assert.equal(result.test_chunk,row.test_chunk);
  assert.deepEqual([result.status,result.exit_code],['passed',0]);
  assert.ok(result.evidence_id&&Number.isFinite(Date.parse(result.started_at))&&Date.parse(result.finished_at)>=Date.parse(result.started_at));
 }
 const merged=await ok('version.merge',{version:round.version});
 assert.equal(merged.git,'committed');
 if(current){
  assert.equal(merged.tag_created,true);
  const record=await ok('version.inspect',{version:round.version});
  assert.equal(record.phase,'merged');assert.deepEqual(record.acceptance.evidence,layered.evidence);
  assert.equal(observedGit(process.cwd(),['rev-parse','HEAD']),record.bindings.code_result);
  const docs=path.resolve('project-docs');
  assert.equal(observedGit(docs,['rev-parse',record.bindings.docs_ref+'^{commit}']),merged.commit);
  assert.equal(observedGit(docs,['rev-parse','HEAD']),merged.commit);
 }
 execution.push({version:round.version,ran,passed,exitCode,runs:runs.map(({id})=>id),confirmationAndMergeMs:performance.now()-begin});
 return merged;
}
const sortRecords=items=>[...items].sort((a,b)=>canonical(a).localeCompare(canonical(b)));
function normalizedCoverage(record){return {...record,subjects:[...record.subjects].sort(),testTdds:[...record.testTdds].sort(),childTests:[...record.childTests].sort(),unitTargets:[...record.unitTargets].sort(),requiredRuns:sortRecords(record.requiredRuns)};}
function normalizeGraph(graph){assert.ok(Array.isArray(graph.specs)&&Array.isArray(graph.edges));const ids=new Map(graph.specs.map(item=>[item.uri,item.chunk_id]));return {nodes:graph.specs.map(item=>({id:item.chunk_id,file:item.file,layer:item.type,containing_chunk:item.metadata.containingChunk,role:item.metadata.role})).sort((a,b)=>a.id.localeCompare(b.id)),edges:sortRecords(graph.edges.map(item=>({src:ids.get(item.src),dst:ids.get(item.dst),rel:item.rel}))),artifactBindings:sortRecords(graph.specs.flatMap(item=>item.metadata.artifact_binding?[item.metadata.artifact_binding]:[])),testCoverage:sortRecords(graph.specs.flatMap(item=>item.metadata.test_coverage?[normalizedCoverage(item.metadata.test_coverage)]:[])),interfaceExports:sortRecords(graph.specs.flatMap(item=>(item.metadata.interface_exports??[]).map(({contractSha256,...record})=>record))),dependencyUses:sortRecords(graph.specs.flatMap(item=>(item.metadata.dependency_uses??[]).map(record=>({...record,symbols:[...record.symbols].sort()}))))};}
function observedGit(directory,args){const result=spawnSync('git',['--no-optional-locks','-c','core.fsmonitor=false',...args],{cwd:directory,encoding:'utf8',windowsHide:true,timeout:3600000,env:process.env});assert.equal(result.error,undefined);assert.equal(result.status,0,result.stderr);return result.stdout.trim();}
const mergedSnapshots=new Map();
async function captureMergedVersion(version){const actualGraph=normalizeGraph(await ok('graph.export'));mergedSnapshots.set(version,{heads:{host:observedGit(process.cwd(),['rev-parse','HEAD']),docs:observedGit(path.resolve('project-docs'),['rev-parse','HEAD'])},graph:actualGraph,docs:tree(path.resolve('project-docs','docs'))});}
function versionRestoreStatus(){
 const args=['status','--porcelain=v1','-z','--untracked-files=all'];
 assert.equal(observedGit(process.cwd(),args),'','The host tracked state and worktree must be clean');
 const docs=fs.realpathSync(path.resolve('project-docs'));
 const entries=observedGit(docs,args).split('\0');
 assert.equal(entries.pop(),'','The docs status must contain complete NUL-delimited records');
 const plans=new Map();
 for(const entry of entries){
  assert.ok(entry.startsWith('?? '),'The docs index and tracked worktree must be clean: '+entry);
  const relative=entry.slice(3),version=configuredLocalPlans.get(relative);
  assert.ok(version&&!plans.has(relative),'Unexpected untracked docs entry: '+relative);
  let file=docs;
  for(const component of relative.split('/')){
   file=path.join(file,component);
   assert.equal(fs.lstatSync(file).isSymbolicLink(),false,'Local acceptance plan must have an unlinked path: '+relative);
  }
  const stat=fs.lstatSync(file),real=fs.realpathSync(file);
  assert.ok(stat.isFile(),'Local acceptance plan must be a regular file: '+relative);
  assert.equal(path.relative(docs,real).split(path.sep).join('/'),relative,'Local acceptance plan must resolve to its registered path');
  const bytes=fs.readFileSync(real);
  assert.equal(JSON.parse(bytes.toString('utf8')).version,version,'Local acceptance plan must belong to the reviewed round');
  plans.set(relative,{real,bytes,mode:stat.mode&0o777});
 }
 return plans;
}
async function verifyVersionRestore(preview,version,statusBefore){
 const saved=mergedSnapshots.get(version);
 assert.ok(saved,'Version restore requires this process actual saved merged target');
 assert.ok(preview.binding&&Array.isArray(preview.repositories)&&preview.repositories.length===2);
 const names=new Set();
 for(const repository of preview.repositories){
  assert.ok(['host','docs'].includes(repository.name));
  assert.equal(names.has(repository.name),false);
  names.add(repository.name);
  const directory=repository.name==='host'?process.cwd():path.resolve('project-docs');
  const actual=path.resolve(repository.directory),wanted=path.resolve(directory);
  assert.equal(process.platform==='win32'?actual.toLowerCase():actual,process.platform==='win32'?wanted.toLowerCase():wanted);
  assert.equal(repository.target_commit,saved.heads[repository.name]);
  assert.equal(observedGit(directory,['rev-parse','HEAD']),repository.target_commit);
 }
 assert.equal(preview.binding.docs_commit,saved.heads.docs);
 assert.equal(preview.binding.code_commit,saved.heads.host);
 assert.deepEqual(versionRestoreStatus(),statusBefore,'Version restore preserves the same untracked reviewed acceptance plans, paths, bytes and modes');
 assert.deepEqual(tree(path.resolve('project-docs','docs')),saved.docs,'Every restored specification document must match its actual merged raw SHA');
 assert.deepEqual(normalizeGraph(await ok('graph.export')),saved.graph,'Restored nodes, relationships and all bindings must match the saved actual merged version');
}
function assertReviewedBaseline(graph){for(const key of ['nodes','edges','artifactBindings','testCoverage','interfaceExports','dependencyUses'])assert.ok(Array.isArray(expectedGraph[key]),'Reviewed expected graph must include '+key);assert.deepEqual(graph.nodes,[...expectedGraph.nodes].sort((a,b)=>a.id.localeCompare(b.id)));assert.deepEqual(graph.edges,sortRecords(expectedGraph.edges));assert.deepEqual(graph.artifactBindings,sortRecords(expectedGraph.artifactBindings));assert.deepEqual(graph.testCoverage,sortRecords(expectedGraph.testCoverage.map(normalizedCoverage)));assert.deepEqual(graph.interfaceExports,sortRecords(expectedGraph.interfaceExports.map(({contractSha256,...record})=>record)));assert.deepEqual(graph.dependencyUses,sortRecords(expectedGraph.dependencyUses.map(record=>({...record,symbols:[...record.symbols].sort()}))));const byRoot=new Map(graph.nodes.filter(n=>n.role==='root').map(n=>[n.id,n]));const counts={prd:0,fsd:0,tdd:0};for(const reference of corpus.reviewed.targetDocuments){const bytes=ref(reference),match=/^<!--\s*@id:([^\s>]+)\s*-->\s*$/m.exec(bytes.toString('utf8'));assert.ok(match,'Target document has a real root marker');const node=byRoot.get(match[1]);assert.ok(node,'Reviewed document root must be in expected graph');assert.equal(digest(fs.readFileSync(path.resolve('project-docs','docs',node.file))),reference.sha256);counts[node.layer]++;}assert.deepEqual(counts,{prd:corpus.expected.targetPrdFiles,fsd:corpus.expected.targetFsdFiles,tdd:corpus.expected.targetTddFiles});}
function specificationDocuments(){return {baseline:tree(path.resolve('project-docs','docs')),versions:tree(path.resolve('project-docs','versions'))};}
function checkAuxiliary(){
 for(const [file,sha256] of keptAuxiliary)assert.equal(digest(fs.readFileSync(path.join('project-docs','docs',file))),sha256,file);
}
function activeGenerationResults(version,excludedTargets){
 const ledger=path.join('project-docs','.meta','evidence',version,'generation');
 const index=JSON.parse(fs.readFileSync(path.join(ledger,'index.json'),'utf8'));
 const records=new Map(index.records.map(({id,sha256})=>[id,sha256]));
 return sortRecords(index.activeIds.flatMap(id=>{
  const bytes=fs.readFileSync(path.join(ledger,'records',digest(Buffer.from(id))+'.json'));
  const sha256=digest(bytes);
  assert.equal(sha256,records.get(id),'Active generation record matches the saved digest: '+id);
  const {record}=JSON.parse(bytes);
  assert.equal(record.id,id);
  const payload=Buffer.from(record.payloadBase64,'base64');
  assert.equal(digest(payload),record.payloadHash);
  const {type,receipt,reuse}=JSON.parse(payload);
  const result=type==='receipt'?receipt:type==='reuse'?reuse:null;
  return result===null||excludedTargets.has(result.target)?[]:[{id,sha256}];
 }));
}
async function restoreStep(step,version){
 const before=managed(),documentsBefore=specificationDocuments(),graphBefore=await ok('graph.export',step.kind==='version'?undefined:{version});
 const bindings=graphBefore.specs.flatMap(item=>item.metadata.artifact_binding?[item.metadata.artifact_binding]:[]);
 const artifactsBefore=new Map(bindings.map(binding=>[binding.target,fileState(binding.target)]));
 if(step.kind==='layer'){
  assert.ok(['prd','fsd','tdd'].includes(step.layer));
  const beforeLayerRework=current&&corpus.id==='ait-core'&&version===corpus.expected.iterationVersion&&step.layer==='tdd'&&step.reconfirm
   ? await ok('generation.status',{version}) : undefined;
  const result=await ok(step.layer+'.revert');
  assert.equal(result.phase,step.layer+'-creating');assert.equal(result.rollback.kind,'layer');assert.equal(result.rollback.layer,step.layer);
  assert.equal(result.rollback.remote_changed,false);assert.deepEqual(result.rollback.restored_files,[]);
  assert.ok(Array.isArray(result.reverted)&&Array.isArray(result.rollback.invalidated_tdds)&&Array.isArray(result.rollback.invalidated_tests));
  assert.deepEqual(specificationDocuments(),documentsBefore,'Active layer rework preserves all current and baseline document bytes');
  assert.deepEqual(normalizeGraph(await ok('graph.export',{version})),normalizeGraph(graphBefore),'Layer rework retains the current authoritative graph');
  for(const [target,state]of artifactsBefore)expectFileState(target,state,'Layer rework leaves artifacts unchanged');
  // Reauthoring, when explicitly reviewed, uses the current full public context.
  for(const task of step.reapplyTasks??[])await applyTask(step.layer,task,step.userRequest);
  if(step.reconfirm){if(step.layer==='fsd')await confirmFsd({version});else await ok(step.layer+'.confirm');}
  if(beforeLayerRework!==undefined)await generate({version},{beforeLayerRework});
  return;
 }
 assert.ok(['artifacts','version'].includes(step.kind));
 const owners=current?step.ownerChunkIds:step.tddRootIds;
 const rollback=step.kind==='artifacts'?{kind:'artifacts',...(current?{ownerChunkIds:owners}:{tddRootIds:owners})}:undefined;
 const selected=rollback===undefined?[]:owners.map(id=>{const found=bindings.filter(binding=>binding.owner===id);assert.equal(found.length,1,'Artifact revert requires its actual unique current TDD binding: '+id);return found[0];});
 const targetVersion=step.version??version,preview=await ok('version.revert',{version:targetVersion,preview:true,...(rollback?{rollback}:{})});
 assert.deepEqual(managed(),before,'Revert preview must not write managed data');assert.equal(preview.scope.kind,step.kind);
 for(const binding of selected)assert.ok(preview.paths.includes(binding.target),'Preview must identify the selected actual artifact');
 const restoredPaths=new Set(selected.map(binding=>binding.target));
 const generationBeforeRestore=current&&step.regenerate?await ok('generation.status',{version:targetVersion}):null;
 const restoreReadme=current&&corpus.id==='ait-core'&&targetVersion===corpus.expected.iterationVersion&&restoredPaths.size===1&&restoredPaths.has('README.md')&&step.regenerate;
 const savedResults=restoreReadme?activeGenerationResults(targetVersion,restoredPaths):null;
 const versionStatusBefore=step.kind==='version'?versionRestoreStatus():null;
 const result=await ok('version.revert',{version:targetVersion,confirm:true,expectedFingerprint:preview.fingerprint,...(rollback?{rollback}:{})});
 assert.equal(result.rollback.kind,step.kind);assert.equal(result.rollback.remote_changed,false);
 if(step.kind==='version')await verifyVersionRestore(preview,targetVersion,versionStatusBefore);
 else{
  const start=versionStartArtifacts.get(targetVersion);assert.ok(start,'Artifact revert needs the actual captured version start: '+targetVersion);
  const invalidated=current?[...result.rollback.invalidated_tdds,...result.rollback.invalidated_tests]:result.rollback.invalidated_tdds;
  assert.ok(owners.every(owner=>invalidated.includes(owner)));
  assert.deepEqual(specificationDocuments(),documentsBefore,'Artifact revert retains current specifications');
  assert.deepEqual(normalizeGraph(await ok('graph.export',{version:targetVersion})),normalizeGraph(graphBefore),'Artifact revert retains current relationships and bindings');
  for(const binding of selected){assert.ok(start.has(binding.target),'No original version-start state for reviewed artifact '+binding.target);expectFileState(binding.target,start.get(binding.target),'Artifact revert restores its version-start bytes and mode');}
  for(const [target,state]of artifactsBefore)if(!restoredPaths.has(target))expectFileState(target,state,'Artifact revert leaves other targets unchanged');
 }
 if(step.regenerate){
  assert.equal(step.kind,'artifacts');
  assert.equal(step.regenerate.version,targetVersion);
  const untouched=({items})=>items.filter(item=>!restoredPaths.has(item.target_file));
  if(current){
   const beforeGeneration=await ok('generation.status',{version:targetVersion});
   const invalidated=beforeGeneration.items.filter(item=>restoredPaths.has(item.target_file));
   assert.equal(invalidated.length,restoredPaths.size);assert.ok(invalidated.every(item=>!item.receipt_present));
   const temporaryFindings=new Map();
   if(restoreReadme){
    const [binding]=selected;
    const graph=normalizeGraph(graphBefore);
    const root=expectedGraph.nodes.find(node=>node.id===binding.owner&&node.layer==='tdd'&&node.role==='root');
    assert.ok(root,'The reviewed README requires its actual TDD root');
    assert.deepEqual(graph.nodes.find(node=>node.id===root.id),root);
    assert.ok(expectedGraph.artifactBindings.some(item=>item.owner===root.id&&item.target===binding.target));
    const target='tests/package-readme.unit.test.ts';
    const reviewed=expectedGraph.artifactBindings.find(item=>item.target===target);
    assert.ok(reviewed,'The README unit TEST requires its reviewed binding');
    const test=expectedGraph.nodes.find(node=>node.id===reviewed.owner&&node.layer==='tdd'&&node.role==='test'&&node.file===root.file&&node.containing_chunk===root.id);
    assert.ok(test,'The README unit TEST must be directly contained in its TDD root');
    assert.deepEqual(graph.nodes.find(node=>node.id===test.id),test);
    for(const coverage of [expectedGraph.testCoverage,graph.testCoverage]){
     assert.ok(coverage.some(item=>item.test===test.id&&item.kind==='unit'&&item.subjects.includes(root.id)));
    }
    assert.deepEqual(bindings.filter(item=>item.owner===test.id),[reviewed]);
    const previous=untouched(generationBeforeRestore).find(item=>item.owner_chunk_id===test.id&&item.target_file===target);
    assert.equal(previous?.receipt_present,true,'The README unit TEST retains a saved receipt');
    const original=artifactsBefore.get(binding.target),restored=fileState(binding.target);
    assert.ok(original&&restored&&!original.bytes.equals(restored.bytes),'The README rollback must change its reviewed working bytes');
    const source=canonical(['artifact',binding.target,'current','raw',{id:targetVersion,kind:'version'}]);
    const finding={code:'GENERATION_SPEC_CHANGED',message:'Generation sources changed: '+source};
    assert.ok(!previous.findings.some(item=>canonical(item)===canonical(finding)),'README was current before its rollback');
    temporaryFindings.set(target,{owner:test.id,finding});
   }
   const rewound=untouched(beforeGeneration).map(item=>{
    const expected=temporaryFindings.get(item.target_file);
    if(expected===undefined)return item;
    assert.equal(item.owner_chunk_id,expected.owner);
    // The active delivery and receipt can each report the same stale source.
    const findings=item.findings.filter(finding=>canonical(finding)!==canonical(expected.finding));
    assert.ok(findings.length<item.findings.length,'The direct unit TEST must report the restored source as stale: '+item.target_file);
    temporaryFindings.delete(item.target_file);
    return {...item,findings};
   });
   assert.equal(temporaryFindings.size,0,'The direct unit TEST remains visible during rollback');
   assert.deepEqual(rewound,untouched(generationBeforeRestore),'Rollback preserves the unrelated status and saved receipt fields');
   if(savedResults!==null)assert.deepEqual(activeGenerationResults(targetVersion,restoredPaths),savedResults,'Rollback preserves the other active generation records');
  }
  await generate(step.regenerate,{restoredPaths});
  if(current){
   const afterGeneration=await ok('generation.status',{version:targetVersion});
   assert.deepEqual(untouched(afterGeneration),untouched(generationBeforeRestore),'Regeneration restores the other complete generation status');
   if(savedResults!==null)assert.deepEqual(activeGenerationResults(targetVersion,restoredPaths),savedResults,'Regeneration preserves the other active generation records');
  }
  for(const [target,state]of artifactsBefore)if(!restoredPaths.has(target))expectFileState(target,state,'Regeneration leaves other targets unchanged');
 }
}
const session=await ok('session.get'),policy=await ok('governance.getPolicy');
assert.equal(session.active_version,null);
const needsMigration=!current||corpus.id==='python-ait';
const migration=needsMigration?policy.migration:undefined;
if(needsMigration){
 assert.equal(policy.capabilities.legacy_migration,1);
 assert.equal(migration?.eligible,true,'Pinned corpus must explicitly require eligible legacy migration: '+JSON.stringify(migration?.blockers));
 assert.equal(migration.target_profile,'spec-evolution/1');assert.match(migration.baseline_fingerprint,/^[a-f0-9]{64}$/);
}else{
 assert.equal(policy.migration,undefined);
 assert.equal((await ok('version.status',{version:corpus.source.version})).graph_schema,'ait-specgraph/2');
}
assert.ok(Array.isArray(decisions.rounds)&&decisions.rounds.length===1);
const first=decisions.rounds[0];
assert.equal(first.version,corpus.expected.migrationVersion);
if(needsMigration)assert.ok(Object.values(first.layers).some(tasks=>tasks.some(task=>task.negativeOmitRequired===true)),
 'Reviewed missing-old-source decision refusal must execute');
await design(first,migration,corpus.source.version);
assert.ok(first.negativeBeforeGeneration&&typeof first.negativeBeforeGeneration.code==='string','Reviewed missing-receipt rejection is required');
{
 const before=managed(),result=await call('version.confirm',{version:first.version});
 assert.equal(result.ok,false);assert.equal(result.code,first.negativeBeforeGeneration.code);assert.deepEqual(managed(),before);
}
const initialGenerated=await generate(first);
if(current)assert.ok(initialGenerated>0,'Real takeover must generate a reviewed artifact');
for(const step of reverts.beforeMigrationMerge??[])await restoreStep(step,first.version);
const firstMerge=await finish(first);
checkAuxiliary();
assertReviewedBaseline(normalizeGraph(await ok('graph.export')));
await captureMergedVersion(first.version);
assert.ok(Array.isArray(iteration.rounds)&&iteration.rounds.length===1);
const next=iteration.rounds[0];
assert.equal(next.version,corpus.expected.iterationVersion);
const rework=(reverts.beforeMigrationMerge??[]).concat(reverts.beforeIterationMerge??[]);
assert.ok(rework.some(step=>step.kind==='layer'),'Reviewed active layer rework is required');
assert.ok(rework.some(step=>step.kind==='artifacts'),'Reviewed artifact restore is required');
assert.ok((reverts.afterIterationMerge??[]).some(step=>step.kind==='version'&&(!current||step.version===first.version)),
 'Complete dual-repository restore to the first completed takeover version is required');
await design(next,null,first.version);
const iterationGenerated=await generate(next);
if(current)assert.ok(iterationGenerated>0,'The second development iteration must generate actual reviewed output');
for(const step of reverts.beforeIterationMerge??[])await restoreStep(step,next.version);
const nextMerge=await finish(next);
checkAuxiliary();
await captureMergedVersion(next.version);
for(const step of reverts.afterIterationMerge??[])await restoreStep(step,next.version);
checkAuxiliary();
const final=await ok('session.get');
assert.equal(final.active_version,null);
console.log(JSON.stringify({ok:true,data:{corpus:corpus.id,profile:'spec-evolution/1',migrated:needsMigration,iterated:true,
 apiCalls:ordinal,migration:firstMerge,iteration:nextMerge,initialGenerated,iterationGenerated,execution}}));
`;

async function realCorpusReadOnlyState(root: string, timeout: number): Promise<Data> {
  const argv = ["--no-optional-locks", "-c", "core.fsmonitor=false"];
  const records: Data = {};
  for (const [name, args] of [["head", ["rev-parse", "HEAD"]], ["refs", ["show-ref", "--head"]],
    ["status", ["status", "--porcelain=v1", "-z", "--untracked-files=all"]], ["index", ["rev-parse", "--git-path", "index"]],
    ["tracked", ["ls-files", "-z"]]] as const) {
    const result = await run("git", [...argv, ...args], root, timeout);
    expect(result.status, `${root}: ${result.stderr}`).toBe(0); records[name] = result.stdout;
  }
  const index = path.resolve(root, records.index.trim()); records.index = fs.existsSync(index) ? hash(fs.readFileSync(index)) : null;
  records.bytes = Object.fromEntries(records.tracked.split("\0").filter(Boolean).map((file: string) => {
    const resolved = path.resolve(root, file), relative = path.relative(root, resolved);
    if (!relative || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new Error(`Unsafe tracked path: ${root}/${file}`);
    const stat = fs.statSync(resolved, { throwIfNoEntry: false });
    if (stat !== undefined) unlinkedPath(resolved);
    return [file, stat === undefined ? null : stat.isFile() ? hash(fs.readFileSync(resolved)) : "directory"];
  }));
  return records;
}
function inputRelativePath(value: unknown, field: string): string {
  const file = inputString(value, field);
  if (path.isAbsolute(file) || file.includes("\\") || file.split("/").some((part) => !part || part === "." || part === "..")) {
    throw new Error(`${field}: invalid relative path`);
  }
  return file;
}
function requireMergedSourceVersion(host: string, version: string): void {
  const metadata = yaml(metaFile(host, version));
  if (metadata.version !== version || !(metadata.phase === "merged" || metadata.merged_at != null)) {
    throw new Error(`Source version ${version} does not identify actual merged metadata`);
  }
}
function verifyCopiedCorpusSource(corpus: ReviewedRealCorpus, inventory: Data, host: string): Snapshot {
  requireMergedSourceVersion(host, corpus.source.version);
  expect(inventory.D ?? inventory.docsCommit).toBe(corpus.source.docsCommit);
  expect(inventory.C ?? inventory.codeCommit).toBe(corpus.source.codeCommit);
  requireSourceCount(corpus, inventory);
  if (!Array.isArray(inventory.documents) || inventory.documents.length === 0) throw new Error(`${corpus.id}: complete source documents are required`);
  const documents = snapshot(path.join(projectDocs(host), "docs"));
  const index = yaml(path.join(projectDocs(host), ".meta", "chunks-index.yaml"));
  expect(Array.isArray(index.chunks)).toBe(true);
  const indexedFiles = new Set((index.chunks as Data[]).map(({ file }) =>
    inputRelativePath(file, "source index file").replace(/\.md$/, "") + ".md"));
  const auxiliary = new Map<string, Buffer>();
  const files = inventory.documents.map((document: Data) => inputRelativePath(document.file, `${corpus.id}.source.document`));
  expect(new Set(files).size, "Duplicate reviewed source document").toBe(files.length);
  expect([...documents.keys()].sort(), "Inventory must cover the complete actual source document set").toEqual([...files].sort());
  if (inventory.counts?.documents !== undefined) expect(inventory.counts.documents).toBe(documents.size);
  const sources = new Set<string>();
  const chunks = new Map<string, string>();
  for (const document of inventory.documents as Data[]) {
    const bytes = documents.get(document.file)!;
    expect(bytes.length, document.file).toBe(document.bytes); expect(hash(bytes), document.file).toBe(document.sha256);
    if (!document.file.endsWith(".md")) {
      expect(indexedFiles.has(document.file), document.file).toBe(false);
      expect(document.chunkIds ?? [], document.file).toEqual([]);
      auxiliary.set(document.file, bytes);
      continue;
    }
    const parsed = inputData(parseSpecDocument({ file: document.file, version: { kind: "version", id: corpus.source.version }, content: bytes.toString("utf8") }), `${corpus.id}:${document.file}`);
    expect(parsed.document.sha256, "Parsed source must preserve the actual document bytes").toBe(document.sha256);
    if (document.chunkIds !== undefined) expect(parsed.chunks.map((item) => item.id).sort()).toEqual([...document.chunkIds].sort());
    if (indexedFiles.has(document.file)) {
      expect(parsed.chunks.length, document.file).toBeGreaterThan(0);
      sources.add(document.file);
    } else {
      expect(parsed.chunks, document.file).toEqual([]);
      auxiliary.set(document.file, bytes);
    }
    for (const item of parsed.chunks) {
      if (chunks.has(item.id)) throw new Error(`${corpus.id}: duplicate actual source chunk ${item.id}`);
      chunks.set(item.id, document.file);
    }
  }
  requireSourceCount(corpus, inventory, chunks.size);
  for (const [name, expected] of [["chunks-index.yaml", inventory.chunkIndexSha256], ["specgraph.yaml", inventory.graphSha256]] as const) {
    expect(expected).toMatch(/^[0-9a-f]{64}$/);
    expect(hash(fs.readFileSync(path.join(projectDocs(host), ".meta", name)))).toBe(expected);
  }
  expect([...sources].sort(), "The complete indexed specification set is in the source inventory").toEqual([...indexedFiles].sort());
  requireSourceCount(corpus, inventory, index.chunks.length);
  expect(new Set(index.chunks.map((item: Data) => item.id)).size).toBe(chunks.size);
  for (const item of index.chunks as Data[]) {
    expect(chunks.get(item.id), `Actual indexed source ${item.id}`).toBe(inputRelativePath(item.file, "source index file").replace(/\.md$/, "") + ".md");
  }
  const graph = yaml(path.join(projectDocs(host), ".meta", "specgraph.yaml"));
  const graphIds = graph.schema === "ait-specgraph/2" ? (graph.nodes as Data[]).map((item) => item.id)
    : (graph.specs as Data[]).map((item) => item.chunk_id);
  expect(graphIds.sort(), "Raw source graph and actual source chunks must agree").toEqual([...chunks.keys()].sort());
  console.info(`[system-contracts] source ${corpus.id}: version=${corpus.source.version}; docs=${corpus.source.docsCommit}; code=${corpus.source.codeCommit}; documents=${documents.size}; chunks=${chunks.size}; full document/index/graph bytes verified`);
  return auxiliary;
}
function expectPinnedDirectGraph(host: string, pinned: Data, graph: Data, inspectedRuns: Data[]): void {
  const nodes = graph.specs as Data[], edges = graph.edges as Data[];
  const idsByUri = new Map(nodes.map(({ uri, chunk_id }) => [uri, chunk_id]));
  expect(idsByUri.size).toBe(nodes.length);
  const sorted = (items: Data[], ...keys: string[]): Data[] => {
    const key = (item: Data): string => JSON.stringify(keys.map((field) => item[field]));
    return [...items].sort((left, right) => key(left).localeCompare(key(right)));
  };
  expect(sorted(nodes.map(({ chunk_id, file, type, metadata }) => ({
    id: chunk_id, file, layer: type, containingChunk: metadata.containingChunk, role: metadata.role,
  })), "id")).toEqual(sorted(pinned.nodes, "id"));
  const edgeIds = (items: Data[]): string[] => items.map(({ src, dst, rel }) => JSON.stringify([src, dst, rel])).sort();
  expect(edgeIds(edges.map(({ src, dst, rel }) => ({ src: idsByUri.get(src), dst: idsByUri.get(dst), rel }))))
    .toEqual(edgeIds(pinned.edges));
  const artifacts = nodes.flatMap(({ chunk_id, type, metadata }) => {
    const binding = metadata.artifact_binding;
    if (binding === undefined) return [];
    expect(binding.owner).toBe(chunk_id);
    expect(binding).not.toHaveProperty("tdd");
    expect(metadata.role === "test" || (type === "tdd" && metadata.role === "root"), chunk_id).toBe(true);
    const file = inputRelativePath(binding.target, chunk_id);
    expect(fs.statSync(path.join(host, file)).isFile(), file).toBe(true);
    return [binding];
  });
  expect(artifacts.length).toBeGreaterThan(0);
  expect(new Set(artifacts.map(({ target }) => target)).size).toBe(artifacts.length);
  expect(sorted(artifacts, "owner")).toEqual(sorted(pinned.artifacts, "owner"));
  const coverage = nodes.flatMap(({ chunk_id, metadata }) => {
    const test = metadata.test_coverage;
    if (test === undefined) return [];
    expect(test.test).toBe(chunk_id);
    expect(metadata.role).toBe("test");
    expect(metadata.artifact_binding.owner).toBe(chunk_id);
    expect(test.testTdds).toEqual([]);
    for (const run of test.requiredRuns) expect(run).not.toHaveProperty("testTdd");
    return [test];
  });
  expect(coverage.length).toBeGreaterThan(0);
  expect(sorted(coverage, "test")).toEqual(sorted(pinned.testCoverage, "test"));
  const interfaces = nodes.flatMap(({ metadata }) => metadata.interface_exports ?? []);
  expect(sorted(interfaces, "boundary", "symbol")).toEqual(sorted(pinned.interfaceExports, "boundary", "symbol"));
  const uses = nodes.flatMap(({ metadata }) => metadata.dependency_uses ?? []);
  expect(sorted(uses, "consumer", "provider", "boundaryConsumer", "boundaryProvider", "symbols"))
    .toEqual(sorted(pinned.dependencyUses, "consumer", "provider", "boundaryConsumer", "boundaryProvider", "symbols"));
  const runs = coverage.flatMap(({ test, requiredRuns }) => (requiredRuns as Data[]).map(({ id, scenario }) => ({
    id, test_chunk: test, scenario_chunk: scenario,
  })));
  expect(runs.length).toBeGreaterThan(0);
  expect(new Set(runs.map(({ id }) => id)).size).toBe(runs.length);
  expect(sorted(inspectedRuns, "id")).toEqual(sorted(runs, "id"));
}

async function restorePinnedArtifactBytes(corpus: ReviewedRealCorpus, inventory: Data, inputBase: string,
  host: string, checked: (executable: string, args: string[], cwd: string) => Promise<string>): Promise<Map<string, string>> {
  const rows: unknown = inventory.artifactWorkingBytes ?? [];
  if (!Array.isArray(rows)) throw new Error("The reviewed artifact working bytes must be a list");
  const restored = new Map<string, string>();
  if (rows.length === 0) return restored;

  const docs = projectDocs(host), version = corpus.source.version;
  const ledger = path.join(docs, ".meta", "evidence", version, "generation");
  const index = JSON.parse(fs.readFileSync(unlinkedPath(path.join(ledger, "index.json")), "utf8")) as Data;
  expect(index).toMatchObject({ schema: "ait-evidence-index/1", kind: "generation", version });
  const active = new Set(index.activeIds);
  const recordHashes = new Map<string, string>(index.records.map(({ id, sha256 }: Data) => [id, sha256]));
  expect(active.size).toBe(index.activeIds.length);
  expect(recordHashes.size).toBe(index.records.length);
  const graphFile = unlinkedPath(path.join(docs, ".meta", "specgraph.yaml"));
  expect(hash(fs.readFileSync(graphFile))).toBe(inventory.graphSha256);
  const graph = yaml(graphFile);
  expect(graph.schema).toBe("ait-specgraph/2");
  const bindings = new Map<string, string>(graph.artifacts.map(({ target, owner }: Data) => [target, owner]));
  const ownerFiles = new Map<string, string>(graph.nodes.map(({ id, file }: Data) => [id, file]));
  expect(bindings.size).toBe(graph.artifacts.length);
  expect(ownerFiles.size).toBe(graph.nodes.length);
  const tree = (await checked("git", ["ls-tree", "-r", "-z", corpus.source.codeCommit], host)).split("\0").filter(Boolean);
  const blobs = new Map(tree.flatMap(entry => {
    const parsed = /^100(?:644|755) blob ([a-f0-9]{40}|[a-f0-9]{64})\t(.+)$/u.exec(entry);
    return parsed === null ? [] : [[parsed[2]!, parsed[1]!] as const];
  }));
  const identities = new Set<string>(), recordIds = new Set<string>();
  const writes: { target: string; bytes: Buffer }[] = [];
  for (const raw of rows) {
    const row = realCorpusObject(raw, "artifactWorkingBytes entry");
    const file = inputRelativePath(row.path, "artifactWorkingBytes.path");
    expect(file, "Literal path for a private Git attribute").toMatch(/^[a-zA-Z0-9_./-]+$/u);
    const identity = file.toLowerCase();
    expect(identity.split("/").some(part => part === ".git") || identity.split("/")[0] === "project-docs").toBe(false);
    expect(identities.has(identity), file).toBe(false); identities.add(identity);
    const id = inputString(row.receiptId, file + ".receiptId");
    expect(active.has(id), file).toBe(true);
    expect(recordIds.has(id), id).toBe(false); recordIds.add(id);
    const envelope = fs.readFileSync(unlinkedPath(path.join(ledger, "records", hash(Buffer.from(id)) + ".json")));
    expect(hash(envelope), id).toBe(recordHashes.get(id));
    const saved = JSON.parse(envelope.toString("utf8")) as Data;
    expect(saved.schema).toBe("ait-evidence-record/1");
    expect(saved.record).toMatchObject({ id, kind: "generation", schema: "generation/1", version });
    const payload = Buffer.from(saved.record.payloadBase64, "base64");
    expect(hash(payload), id).toBe(saved.record.payloadHash);
    const record = JSON.parse(payload.toString("utf8")) as Data;
    expect(record.protocol).toBe("generation/1");
    expect(["receipt", "reuse"]).toContain(record.type);
    const proof = record.type === "receipt" ? record.receipt : record.reuse;
    if (record.type === "receipt") {
      expect(proof.artifactAction).toBe("write");
      expect(proof.version).toEqual({ kind: "version", id: version });
    } else {
      expect(proof.version).toBe(version);
    }
    const owner = bindings.get(file);
    expect(owner, file).toBeTypeOf("string");
    const ownerFile = ownerFiles.get(owner!);
    expect(ownerFile, file).toBeTypeOf("string");
    const { bytes, ref } = realCorpusRef(inputBase, row.content, file + ".content");
    expect(proof).toMatchObject({ id, owner, ownerFile, target: file, artifactSha256: ref.sha256 });
    const target = unlinkedPath(owned(path.join(host, file)));
    expect(fs.statSync(target).isFile(), file).toBe(true);
    const checkout = fs.readFileSync(target);
    expect(hash(checkout), file).toBe(row.checkoutSha256);
    expect(hash(checkout), file).not.toBe(ref.sha256);
    const decoded = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    const normalized = Buffer.from(decoded.replaceAll("\r\n", "\n"));
    const oid = blobs.get(file);
    if (oid === undefined) throw new Error(`Expected a regular file in the pinned host tree: ${file}`);
    const blob = await checked("git", ["cat-file", "blob", oid], host);
    expect(normalized.equals(Buffer.from(blob)), file + " matches the pinned blob after line-ending normalization").toBe(true);
    expect(normalized.equals(checkout), file).toBe(true);
    restored.set(file, ref.sha256);
    writes.push({ target, bytes });
  }
  // Only these paths are normalized by Git in this private copy. Both rounds reuse their raw bytes.
  const attributes = owned(path.join(unlinkedPath(path.join(host, ".git")), "info", "attributes"));
  fs.mkdirSync(path.dirname(attributes), { recursive: true });
  fs.writeFileSync(attributes, [...restored.keys()].map(file => "/" + file + " text eol=lf\n").join(""), { flag: "wx" });
  for (const { target, bytes } of writes) fs.writeFileSync(target, bytes);
  // Refresh the index for the restored paths so Git rechecks their normalized content.
  await checked("git", ["--literal-pathspecs", "add", "--renormalize", "--", ...restored.keys()], host);
  expect(await checked("git", ["diff", "--cached", "--name-only", "-z"], host),
    "The restored working bytes must preserve the pinned index content").toBe("");
  expect(await checked("git", ["status", "--porcelain=v1", "-z", "--untracked-files=all"], host),
    "The reviewed original working bytes must preserve a clean host checkout").toBe("");
  return restored;
}

async function restorePinnedHistoricalDocumentBytes(corpus: ReviewedRealCorpus, inventory: Data, inputBase: string,
  host: string, checked: (executable: string, args: string[], cwd: string, input?: string) => Promise<string>): Promise<Map<string, string>> {
  const rows: unknown = inventory.historicalDocumentWorkingBytes ?? [];
  if (!Array.isArray(rows)) throw new Error("The reviewed historical document working bytes must be a list");
  const restored = new Map<string, string>();
  if (rows.length === 0) return restored;

  const docs = owned(projectDocs(host));
  const tree = (await checked("git", ["ls-tree", "-r", "-z", corpus.source.docsCommit], docs)).split("\0").filter(Boolean);
  const blobs = new Map(tree.flatMap(entry => {
    const parsed = /^100(?:644|755) blob ([a-f0-9]{40}|[a-f0-9]{64})\t(.+)$/u.exec(entry);
    return parsed === null ? [] : [[parsed[2]!, parsed[1]!] as const];
  }));
  async function pinnedBlob(file: string): Promise<Buffer> {
    const oid = blobs.get(file);
    if (oid === undefined) throw new Error("Expected a regular file in the pinned docs tree: " + file);
    return Buffer.from(await checked("git", ["cat-file", "blob", oid], docs));
  }

  const indexes = new Map<string, Data[]>();
  const identities = new Set<string>();
  const writes: { target: string; bytes: Buffer }[] = [];
  for (const raw of rows) {
    const row = realCorpusObject(raw, "historicalDocumentWorkingBytes entry");
    const version = inputString(row.version, "Historical document version");
    expect(version).toMatch(/^v(0|[1-9]\d*)\.(0|[1-9]\d*)$/u);
    expect(version).not.toBe(corpus.source.version);
    const file = inputRelativePath(row.file, "Historical specification document");
    expect(file, "Literal path in a historical specification layer").toMatch(/^(?:fsd|prd|tdd)\/[a-zA-Z0-9_./\[\]-]+\.md$/u);
    const relative = "versions/" + version + "/" + file;
    const identity = relative.toLowerCase();
    expect(identities.has(identity), relative).toBe(false);
    identities.add(identity);

    let documents = indexes.get(version);
    if (documents === undefined) {
      requireMergedSourceVersion(host, version);
      const indexFile = ".meta/chunks-index-" + version + ".yaml";
      const indexBytes = fs.readFileSync(unlinkedPath(path.join(docs, indexFile)));
      expect(indexBytes.equals(await pinnedBlob(indexFile)), indexFile).toBe(true);
      const index = parse(indexBytes.toString("utf8")) as Data;
      expect(index.schema, indexFile).toBe("ait-spec-index/1");
      if (!Array.isArray(index.documents)) throw new Error("Missing frozen document index: " + indexFile);
      documents = index.documents as Data[];
      indexes.set(version, documents);
    }
    const matching = documents.filter(document => document.file === file);
    expect(matching, relative).toHaveLength(1);
    const { bytes, ref } = realCorpusRef(inputBase, row.content, relative + ".content");
    expect(ref.sha256, relative).toBe(matching[0]!.sha256);

    const target = unlinkedPath(owned(path.join(docs, relative)));
    expect(fs.statSync(target).isFile(), relative).toBe(true);
    const checkout = fs.readFileSync(target);
    expect(hash(checkout), relative).toBe(row.checkoutSha256);
    expect(hash(checkout), relative).not.toBe(ref.sha256);
    const decoded = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    const normalized = Buffer.from(decoded.replaceAll("\r\n", "\n"));
    expect(normalized.equals(await pinnedBlob(relative)), relative + " matches the pinned blob after line-ending normalization").toBe(true);
    expect(normalized.equals(checkout), relative).toBe(true);
    restored.set(relative, ref.sha256);
    writes.push({ target, bytes });
  }

  const files = [...restored.keys()];
  const attributes = owned(path.join(unlinkedPath(path.join(docs, ".git")), "info", "attributes"));
  fs.mkdirSync(path.dirname(attributes), { recursive: true });
  const marker = "ait-q06-historical-raw";
  // Git unquotes the pattern before matching it, so preserve the glob escapes inside the quoted path.
  const rules = files.map(file => JSON.stringify("/" + file.replace(/[\[\]]/gu, "\\$&")) + " text eol=lf " + marker + "\n");
  fs.writeFileSync(attributes, rules.join(""), { flag: "wx" });
  const paths = tree.map(entry => entry.slice(entry.indexOf("\t") + 1));
  const values = (await checked("git", ["check-attr", "--stdin", "-z", "text", "eol", marker], docs, paths.join("\0") + "\0")).split("\0");
  expect(values.pop()).toBe("");
  const matched: string[] = [];
  for (let i = 0; i < values.length; i += 3) {
    const [file, attribute, value] = values.slice(i, i + 3);
    if (attribute === marker && value === "set") {
      expect(values.slice(i - 6, i), file).toEqual([file, "text", "set", file, "eol", "lf"]);
      matched.push(file!);
    }
  }
  expect(matched.sort(), "Only reviewed historical documents receive the private normalization rules").toEqual([...files].sort());

  for (const { target, bytes } of writes) fs.writeFileSync(target, bytes);
  await checked("git", ["--literal-pathspecs", "add", "--renormalize", "--", ...files], docs);
  expect(await checked("git", ["diff", "--cached", "--name-only", "-z"], docs),
    "The restored historical documents must preserve the pinned index content").toBe("");
  expect(await checked("git", ["status", "--porcelain=v1", "-z", "--untracked-files=all"], docs),
    "The reviewed historical document bytes must preserve a clean docs checkout").toBe("");
  return restored;
}

async function executeReviewedRealCorpus(corpus: ReviewedRealCorpus, inputBase: string,
  recordExit?: (result: Run) => void, controllerTimeout = TIMEOUT): Promise<void> {
  const originals = [path.resolve(corpus.source.projectRoot), path.resolve(corpus.source.docsRoot)];
  for (const directory of originals) unlinkedPath(directory);
  const current = recordExit !== undefined;
  const originalState = await Promise.all(originals.map((source) => realCorpusReadOnlyState(source, TIMEOUT)));
  if (current) {
    const seen = new Set<string>();
    for (const [index, pin] of [corpus.source.codeCommit, corpus.source.docsCommit].entries()) {
      const root = originals[index]!;
      const realRoot = fs.realpathSync(root);
      const head = originalState[index]!.head.trim();
      expect(head, `Select the actual merged baseline checkout for ${corpus.id}: ${root}`).toBe(pin);
      expect(seen.has(realRoot)).toBe(false);
      seen.add(realRoot);
    }
  }
  const host = caseDir(), control = fs.mkdtempSync(path.join(suiteDir, "real-corpus-control-"));
  const sourceBefore = currentSourceBytes(), sourceGit = await currentSourceGit();
  let privateExcludeState: { file: string; bytes: Buffer } | undefined;
  const workBranch = `ait-q06-${path.basename(control)}`;
  async function checked(executable: string, args: string[], cwd: string, input?: string): Promise<string> {
    const result = await run(executable, args, cwd, TIMEOUT, false, input);
    expect(result.status, result.stdout + result.stderr).toBe(0); return result.stdout;
  }
  try {
    const hooks = path.join(control, "empty-hooks"); fs.mkdirSync(hooks);
    for (const [source, destination, commit] of [[originals[0]!, host, corpus.source.codeCommit],
      [originals[1]!, projectDocs(host), corpus.source.docsCommit]] as const) {
      expect(fs.lstatSync(path.join(source, ".git")).isDirectory(), "A private Git history copy requires a real source .git directory").toBe(true);
      for (const name of ["objects/info/alternates", "objects/info/http-alternates", "commondir"]) {
        const file = path.join(source, ".git", name);
        expect(!fs.existsSync(file) || fs.readFileSync(file, "utf8").trim() === "", `External source Git storage: ${file}`).toBe(true);
      }
      if (!fs.existsSync(destination)) fs.mkdirSync(destination, { recursive: true });
      await checked("git", ["clone", "--no-local", "--no-hardlinks", "--no-checkout", "--template=", "--config", `core.hooksPath=${hooks.replace(/\\/g, "/")}`,
        "--config", "core.fsmonitor=false", "--config", "core.autocrlf=false", source, destination], suiteDir);
      expect((await checked("git", ["config", "--get", "core.autocrlf"], destination)).trim()).toBe("false");
      // Advance only a private branch and preserve each imported historical ref.
      if (current) {
        await checked("git", ["checkout", "-b", workBranch, commit], destination);
        await checked("git", ["fetch", "--no-tags", "--", source, "+refs/heads/*:refs/heads/*"], destination);
        expect((await checked("git", ["symbolic-ref", "HEAD"], destination)).trim()).toBe(`refs/heads/${workBranch}`);
      } else {
        await checked("git", ["checkout", "--detach", commit], destination);
      }
      expect((await checked("git", ["rev-parse", "HEAD"], destination)).trim()).toBe(commit);
      expect(fs.existsSync(path.join(destination, ".git", "objects", "info", "alternates"))).toBe(false);
    }
    const inventory = JSON.parse(realCorpusRef(inputBase, corpus.source.inventory, `${corpus.id}.inventory`).bytes.toString("utf8")) as Data;
    const originalArtifacts = current && corpus.id === "ait-core"
      ? await restorePinnedArtifactBytes(corpus, inventory, inputBase, host, checked) : new Map<string, string>();
    const originalHistoricalDocuments = current && corpus.id === "ait-core"
      ? await restorePinnedHistoricalDocumentBytes(corpus, inventory, inputBase, host, checked) : new Map<string, string>();
    const auxiliary = verifyCopiedCorpusSource(corpus, inventory, host);
    const governance = path.join(projectDocs(host), ".meta", "config.yaml");
    const originalGovernance = fs.readFileSync(governance);
    const sourceLocal = path.join(originals[1]!, ".meta", "config.local.yaml");
    const copiedLocal = path.join(projectDocs(host), ".meta", "config.local.yaml");
    const localBytes = current && fs.existsSync(sourceLocal) ? fs.readFileSync(unlinkedPath(sourceLocal)) : null;
    if (localBytes !== null && !fs.existsSync(copiedLocal)) fs.writeFileSync(copiedLocal, localBytes);
    const beforeSettings = current ? effectiveConfig(host) : {};
    if (current) {
      const versions = fs.readdirSync(path.join(projectDocs(host), ".meta", "versions"))
        .filter((file) => /^v\d+\.\d+\.yaml$/.test(file));
      expect(versions).toHaveLength(corpus.source.expectedVersionCount!);
      const graph = yaml(path.join(projectDocs(host), ".meta", "specgraph.yaml"));
      if (corpus.id === "ait-core") expect(graph.schema, "Select the complete current-format core baseline").toBe("ait-specgraph/2");
      else expect(graph.schema, "Select the original Python-managed baseline").not.toBe("ait-specgraph/2");
      const anchored = await coreOk(host, "version.inspect", { version: corpus.source.version });
      expect(anchored.phase).toBe("merged");
      expect(anchored.bindings.code_result ?? anchored.bindings.code_base).toBe(corpus.source.codeCommit);
      expect(anchored.bindings.docs_ref).toBeTypeOf("string");
      expect((await checked("git", ["rev-parse", "--verify", `${anchored.bindings.docs_ref}^{commit}`], projectDocs(host))).trim()).toBe(corpus.source.docsCommit);
      const source = await coreOk(host, "graph.export", { version: corpus.source.version });
      expect(await ok(host, ["specgraph", "export", "--version", corpus.source.version], "bin")).toEqual(source);
      if (corpus.id === "ait-core") {
        expect(await coreOk(host, "graph.validateNewModel", { version: corpus.source.version }))
          .toMatchObject({ version: corpus.source.version, passed: true, violations: [], policy_violations: [] });
        expectPinnedDirectGraph(host, graph, source, anchored.acceptance.required_runs);
      }
    }
    if (corpus.id === "python-ait" && inventory.sourcePreparation !== undefined) {
      for (const field of ["originalD", "originalC"]) expect(inventory[field], `Python ${field}`).toMatch(/^[0-9a-f]{40,64}$/);
      const preparation = realCorpusObject(inventory.sourcePreparation, "Python source preparation");
      expect(preparation.version).toMatch(/^v\d+\.\d+$/);
      requireMergedSourceVersion(host, preparation.version);
      const preparationReview = JSON.parse(realCorpusRef(inputBase, preparation.review, "Python actual prepared source review").bytes.toString("utf8")) as Data;
      expect(preparationReview).toMatchObject({ original: inventory.originalD, prepared: corpus.source.docsCommit, code: corpus.source.codeCommit,
        expectedSourceChunks: corpus.source.expectedChunkCount, documentCount: inventory.documents.length, unchanged: inventory.documents.length, changed: [] });
      expect(Array.isArray(preparationReview.documents)).toBe(true);
      expect(preparationReview.documents.map((item: Data) => item.file).sort()).toEqual(inventory.documents.map((item: Data) => item.file).sort());
      await checked("git", ["cat-file", "-e", `${inventory.originalC}^{commit}`], host);
      await checked("git", ["cat-file", "-e", `${inventory.originalD}^{commit}`], projectDocs(host));
      for (const document of inventory.documents as Data[]) {
        const reviews = preparationReview.documents.filter((item: Data) => item.file === document.file);
        expect(reviews).toHaveLength(1);
        expect(reviews[0]).toMatchObject({ beforeSha256: document.sha256, afterSha256: document.sha256, sameBytes: true });
      }
      const completed = realCorpusObject(preparationReview.preparation ?? preparationReview.completion, "Python actual preparation completion");
      expect(completed.after).toEqual({ host: corpus.source.codeCommit, docs: corpus.source.docsCommit });
      expect(completed.merged).toMatchObject({ version: preparation.version, git: "committed" });
      expect(completed.acceptance).toMatchObject({ ran: true, passed: true, exitCode: 0 });
      expect(completed.migration).toMatchObject({ eligible: true, blockers: [] });
      expect(Array.isArray(completed.templates) && completed.templates.length > 0).toBe(true);
      const templateRoot = inputString(inventory.host ?? corpus.source.projectRoot, "Python recorded template project");
      expect(path.isAbsolute(templateRoot)).toBe(true);
      const templates = new Set<string>();
      for (const template of completed.templates as Data[]) {
        const target = inputString(template.target, "Python prepared template target");
        const relative = inputRelativePath((path.isAbsolute(target) ? path.relative(templateRoot, target) : target).replace(/\\/g, "/"), "Python prepared template");
        expect(templates.has(relative), "Duplicate prepared template").toBe(false); templates.add(relative);
        expect(template.sha256).toMatch(/^[a-f0-9]{64}$/);
        expect(hash(fs.readFileSync(path.join(host, relative)))).toBe(template.sha256);
        expect((await checked("git", ["--literal-pathspecs", "ls-files", "--", relative], host)).trim()).toBe(relative);
      }
    }
    const protectedArtifacts = new Map<string, Buffer | null>();
    for (const file of corpus.expected.optionalProtectedArtifacts) {
      expect(file !== "" && !path.isAbsolute(file) && !file.includes("\\") && !file.split("/").some((part) => part === ".." || part === "." || part === "")).toBe(true);
      const absolute = path.resolve(host, file); protectedArtifacts.set(file, fs.existsSync(absolute) ? fs.readFileSync(absolute) : null);
    }
    const dependencies = JSON.parse(realCorpusRef(inputBase, corpus.environment.dependencies, `${corpus.id}.dependencies`).bytes.toString("utf8")) as Data;
    if (dependencies.privateGitExcludes !== undefined) {
      const exclusions: unknown = dependencies.privateGitExcludes;
      expect(Array.isArray(exclusions), "Private fixture exclusions must be explicit immutable input").toBe(true);
      const directories = exclusions as unknown[];
      expect(new Set(directories).size, "Duplicate private fixture exclusions").toBe(directories.length);
      expect(directories.length).toBeGreaterThan(0);
      const copiedDirectories = new Set((dependencies.copies ?? []).map((item: Data) => item.to));
      for (const directory of directories) {
        expect(["node_modules/", "dist/"], "Only dependency copies and actual compiler outputs may be locally excluded").toContain(directory);
        if (directory === "node_modules/") expect(copiedDirectories.has("node_modules"), "Dependency exclusion must match the declared copy").toBe(true);
      }
      const statusBefore = await checked("git", ["status", "--porcelain=v1", "-z", "--untracked-files=all"], host);
      expect(statusBefore, "The pinned source must be clean before fixture environment setup").toBe("");
      const tracked = (await checked("git", ["ls-files", "-z"], host)).split("\0").filter(Boolean);
      for (const directory of directories as string[]) {
        const root = directory.slice(0, -1).toLowerCase();
        expect(tracked.filter((file) => file.toLowerCase() === root || file.toLowerCase().startsWith(`${root}/`)), "Local fixture exclusions cannot hide any tracked source").toEqual([]);
        expect(fs.existsSync(path.join(host, root)), "Fixture environment paths must be absent before local exclusion setup").toBe(false);
      }
      const file = path.join(host, ".git", "info", "exclude");
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const before = fs.existsSync(file) ? fs.readFileSync(unlinkedPath(file)) : Buffer.alloc(0);
      const bytes = Buffer.concat([before, Buffer.from(`${before.length === 0 || before.at(-1) === 10 ? "" : "\n"}${directories.map((directory) => `/${directory}`).join("\n")}\n`)]);
      fs.writeFileSync(file, bytes); privateExcludeState = { file, bytes };
      for (const directory of directories as string[]) {
        const probe = `${directory}.ait-private-fixture-probe`;
        const actual = await checked("git", ["check-ignore", "-v", "--no-index", "--", probe], host);
        expect(actual.startsWith(".git/info/exclude:") && actual.includes(`:/${directory}\t${probe}`), "The private rule must be the actual matching exclusion").toBe(true);
      }
    }
    for (const item of dependencies.copies ?? []) {
      const from = path.resolve(item.from), to = path.resolve(host, item.to), rel = path.relative(host, to);
      expect(rel !== "" && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)).toBe(true);
      regularTree(from, true); const before = snapshot(from); expect(hash(Buffer.from(JSON.stringify([...before].map(([file, bytes]) => [file, hash(bytes)]))))).toBe(item.inventorySha256);
      fs.cpSync(from, to, { recursive: true, dereference: false, errorOnExist: true, force: false }); expectSame(before, snapshot(to));
    }
    const environmentStatus = await checked("git", ["status", "--porcelain=v1", "-z", "--untracked-files=all"], host);
    expect(environmentStatus, "Independent dependency setup must preserve a clean source worktree").toBe("");
    if (dependencies.repositories !== undefined) {
      const association = await run(process.execPath, [apiRunner, "project.setRepositories", JSON.stringify(dependencies.repositories)], host);
      expect(association.status, association.stdout + association.stderr).toBe(0);
      const associated = oneJson(association, true); expect(associated.ok).toBe(true);
      const repositoryFile = path.resolve(associated.data.path), relative = path.relative(projectDocs(host), repositoryFile).replace(/\\/g, "/");
      expect(relative).toBe(".meta/repositories.yaml");
      await checked("git", ["--literal-pathspecs", "add", "--", relative], projectDocs(host));
      await checked("git", ["-c", "commit.gpgSign=false", "commit", "-m", "Associate independent corpus repositories"], projectDocs(host));
    }
    expect(acceptanceCommand(host)).toBe(corpus.environment.originalAcceptanceCommand);
    // The complete runner is always in the independent installed consumer.
    const script = path.join(consumer, `real-corpus-controller-${corpus.id}.mjs`);
    write(script, REAL_CORPUS_CONTROLLER);
    acceptanceProjects.add(path.resolve(host));
    const environment: Record<string, string> = {};
    for (const [key, value] of Object.entries(dependencies.environment ?? {}) as [string, unknown][]) {
      expect(["PYTHONPATH", "VIRTUAL_ENV", "NODE_PATH"]).toContain(key); expect(value).toBeTypeOf("string");
      environment[key] = String(value).replaceAll("<private-corpus-host>", host);
    }
    const configurationFile = path.join(control, "config.json");
    const auxiliaryHashes = current ? [...auxiliary].map(([file, bytes]) => [file, hash(bytes)]) : [];
    write(configurationFile, JSON.stringify({ corpus, inputBase, environment, current, auxiliary: auxiliaryHashes }) + "\n");
    const actual = await run(process.execPath, [script, configurationFile], host, controllerTimeout);
    recordExit?.(actual);
    expect(actual.status, actual.stdout + actual.stderr).toBe(0);
    const report = oneJson(actual);
    expect(report).toMatchObject({ ok: true, data: { corpus: corpus.id, profile: "spec-evolution/1", iterated: true } });
    expect(report.data.migrated).toBe(!current || corpus.id === "python-ait");
    if (current) {
      if (corpus.id === "ait-core") {
        expectPreserved(auxiliary, snapshot(path.join(projectDocs(host), "docs")));
        for (const [file, sha256] of originalArtifacts) expect(hash(fs.readFileSync(path.join(host, file))), file).toBe(sha256);
        for (const [file, sha256] of originalHistoricalDocuments) {
          expect(hash(fs.readFileSync(unlinkedPath(path.join(projectDocs(host), file)))), file).toBe(sha256);
        }
      }
      expect(fs.readFileSync(governance), "Preserve the source shared governance settings").toEqual(originalGovernance);
      if (localBytes !== null) {
        expect(fs.readFileSync(sourceLocal)).toEqual(localBytes);
        expect(fs.readFileSync(copiedLocal)).toEqual(localBytes);
      }
      const afterSettings = effectiveConfig(host);
      for (const field of ["generation_receipts", "target_file_existence", "derives_residue", "artifact_scopes"]) {
        expect(afterSettings[field], `Preserve original governance field ${field}`).toEqual(beforeSettings[field]);
      }
    }
    for (const [file, before] of protectedArtifacts) {
      const absolute = path.resolve(host, file);
      if (before === null) expect(fs.existsSync(absolute), `Protected absent path became adopted: ${file}`).toBe(false);
      else expect(fs.readFileSync(absolute).equals(before), `Protected optional artifact changed: ${file}`).toBe(true);
    }
    const history = JSON.parse(realCorpusRef(inputBase, corpus.expected.preservedHistory, `${corpus.id}.history`).bytes.toString("utf8")) as Data;
    for (const [name, root, commit, source] of [["host", host, corpus.source.codeCommit, originals[0]!],
      ["docs", projectDocs(host), corpus.source.docsCommit, originals[1]!]] as const) {
      const record = realCorpusObject(history[name], `${corpus.id}.history.${name}`);
      expect(Array.isArray(record.commits) && record.commits.length > 0, "Full pinned history assertions are required").toBe(true);
      if (current) {
        const reviewed = new Set(record.commits as string[]);
        const reachable = (await checked("git", ["rev-list", commit], root)).trim().split(/\r?\n/u);
        expect(reachable.filter((oid) => !reviewed.has(oid)), `${corpus.id}: unreviewed ${name} ancestry`).toEqual([]);
        const tags = (await checked("git", ["for-each-ref", "--format=%(refname)%00%(objectname)", "refs/tags"], source))
          .trim().split(/\r?\n/u).filter(Boolean);
        for (const row of tags) {
          const [reference, oid] = row.split("\0");
          expect(record.refs?.[reference!], `${corpus.id}: reviewed ${name} tag ${reference}`).toBe(oid);
        }
      }
      for (const commit of record.commits) {
        expect(commit).toMatch(/^[0-9a-f]{40,64}$/);
        await checked("git", ["cat-file", "-e", `${commit}^{commit}`], root);
      }
      for (const [reference, oid] of Object.entries(record.refs ?? {})) {
        expect(reference).toMatch(/^refs\/(?:tags|heads)\//); expect(oid).toMatch(/^[0-9a-f]{40,64}$/);
        expect((await checked("git", ["rev-parse", reference], root)).trim()).toBe(oid);
      }
    }
    console.info(`[system-contracts] real migration ${corpus.id}; ${JSON.stringify(report.data)}`);
  } finally {
    if (privateExcludeState !== undefined) expect(fs.readFileSync(privateExcludeState.file).equals(privateExcludeState.bytes), "Private fixture exclusion configuration must remain stable throughout the flow").toBe(true);
    for (const [index, root] of originals.entries()) expect(await realCorpusReadOnlyState(root, TIMEOUT)).toEqual(originalState[index]);
    expectSame(sourceBefore, currentSourceBytes()); expect(await currentSourceGit()).toEqual(sourceGit);
  }
}

describe("module_root_real_corpus_migration", () => {
  if (REAL_CORPUS_INPUTS === "" && CORPORA.length === 0) {
    it.skip("requires pinned reviewed core and Python data; absence is not E5 real-corpus acceptance", () => {});
  } else {
    beforeAll(ensureSuite, TIMEOUT);
    it("requires immutable reviewed input when real corpora are configured", () => {
      expect(REAL_CORPUS_INPUTS, "Set AIT_REAL_CORPUS_INPUTS to the reviewed INPUTS.json; real corpora cannot silently skip").not.toBe("");
      readRealCorpusInputs(REAL_CORPUS_INPUTS);
    });
    for (const id of ["ait-core", "python-ait"] as const) {
      it(`migrates, iterates and restores the installed actual ${id} without touching its original`, async () => {
        const { manifest, base } = readRealCorpusInputs(REAL_CORPUS_INPUTS);
        const corpus = manifest.corpora.find((item) => item.id === id)!;
        await executeReviewedRealCorpus(corpus, base);
      }, TIMEOUT);
    }
  }
});


// These selectors are for reviewed corpus runs. Routine root acceptance uses the small installed projects.
for (const [selector, id] of [["module_root_python_takeover", "python-ait"], ["module_root_core_takeover", "ait-core"]] as const) {
  describe(selector, () => {
    it("takes over the complete reviewed dual-repository history with actual generation, confirmation and restore", async () => {
      const start = performance.now();
      let passed = false;
      let exitCode: number | null = null, reason: string | null = null;
      try {
        if (REAL_CORPUS_INPUTS === "") throw new Error("Set AIT_REAL_CORPUS_INPUTS to the current reviewed INPUTS.json");
        const { manifest, base } = readRealCorpusInputs(REAL_CORPUS_INPUTS, id);
        const corpus = manifest.corpora.find((item) => item.id === id)!;
        const count = inputCount(corpus.source.expectedVersionCount, id + ".source.expectedVersionCount");
        if (count < (id === "python-ait" ? 100 : 1)) throw new Error("The reviewed source must pin the complete expected version count");
        if (id === "python-ait") {
          if (corpus.reviewed.candidate === undefined) throw new Error("Missing the reviewed direct-ownership migration target for " + id);
          const candidate = realCorpusRef(base, corpus.reviewed.candidate, id + ".reviewed.candidate");
          checkCandidateInputs(candidate.absolute, true, corpus);
        }
        await ensureSuite();
        await executeReviewedRealCorpus(corpus, base, (result) => { exitCode = result.status; }, Q06_TAKEOVER_TIMEOUT);
        passed = true;
      } catch (error) {
        reason = error instanceof Error ? error.message : String(error);
        throw error;
      } finally {
        console.info(JSON.stringify({ selector, corpus: id, durationMs: performance.now() - start, ran: exitCode !== null,
          passed, exitCode, reason }));
      }
    }, Q06_TAKEOVER_TIMEOUT);
  });
}

// F4 consumes the retained F3 result directly. Selecting this group must never
// initialize the installed-package or complete real-corpus replay fixtures.
const F4_INPUT = process.env.AIT_F4_INPUT?.trim() || "";
const F4_CASES = [
  "PRD reopen and discard",
  "FSD reopen and discard",
  "TDD artifact restore, reopen and discard",
  "restore v10.0 dual repositories",
] as const;
interface F4Fixture {
  input: Data;
  inputFile: string;
  directory: string;
  fixtureRoot: string;
  script: string;
  sourceInventory: Record<string, string>;
  sourceRepositories: Data[];
}
let f4Fixture: F4Fixture | undefined;
let f4FixturePromise: Promise<F4Fixture> | undefined;
let f4Preparation: { input: Data; directory: string; fixtureRoot: string } | undefined;

function saveF4Report(input: Data, directory: string, report: Data): void {
  const text = JSON.stringify(report, null, 2) + "\n";
  write(path.join(directory, "RESULT.json"), text);
  write(path.join(input.output, "RESULT.json"), text);
}
async function prepareF4Fixture(): Promise<F4Fixture> {
  const inputFile = path.resolve(F4_INPUT);
  const input = inputRecord(JSON.parse(fs.readFileSync(inputFile, "utf8")),
    ["schema", "runtime", "source", "review", "files", "artifact", "rounds", "userRequest", "output"], "F4");
  expect(input.schema).toBe("ait-f4-acceptance/1");
  expect(["v0.39", "v0.40"]).toContain(input.runtime.version);
  const runtime = inputRecord(input.runtime, ["root", "version", "files",
    ...(input.runtime.version === "v0.39" ? ["codeCommit"] : ["baseCodeCommit", "sourceHashes"])], "F4.runtime");
  const runtimeIdentity: Data = { version: runtime.version, root: runtime.root };
  if (runtime.version === "v0.39") {
    expect(runtime.codeCommit).toMatch(/^[a-f0-9]{40,64}$/);
    runtimeIdentity.codeCommit = runtime.codeCommit;
  } else {
    expect(runtime.baseCodeCommit).toMatch(/^[a-f0-9]{40,64}$/);
    const sourceHashes = inputRecord(runtime.sourceHashes,
      ["src/versioning/recovery.ts", "src/init/repository-history.ts"], "F4.runtime.sourceHashes");
    for (const [file, sha256] of Object.entries(sourceHashes)) {
      expect(sha256).toMatch(/^[a-f0-9]{64}$/);
      expect(runtime.files[file], "Repair source must also be pinned in the runtime file manifest: " + file).toBe(sha256);
      expect(hash(fs.readFileSync(path.join(runtime.root, file))), "Pinned F4 repair source differs: " + file).toBe(sha256);
    }
    runtimeIdentity.baseCodeCommit = runtime.baseCodeCommit;
    runtimeIdentity.sourceHashes = { ...sourceHashes };
  }
  expect(input.source).toMatchObject({ currentVersion: "v10.1", targetVersion: "v10.0" });
  expect(input.rounds).toEqual([{ version: "v10.2", layer: "prd" }, { version: "v10.3", layer: "fsd" }, { version: "v10.4", layer: "tdd" }]);
  expect(input.files.map((item: Data) => item.layer)).toEqual(["prd", "fsd", "tdd"]);
  expect(input.artifact).toMatchObject({ owner: "[TDD]-config_store", target: "src/foundation/config.ts", tdd: "tdd/[TDD]-config_store.md" });
  for (const file of [input.runtime.root, input.source.root, input.output]) expect(path.isAbsolute(file)).toBe(true);
  const source = path.resolve(input.source.root), output = path.resolve(input.output);
  for (const [left, right] of [[source, output], [output, source]] as const) {
    const relative = path.relative(left, right);
    expect(relative !== "" && (relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)),
      "F4 output and source must be independent directories").toBe(true);
  }
  for (const [file, sha256] of Object.entries(input.runtime.files)) {
    inputRelativePath(file, "F4 runtime file");
    expect(sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(hash(fs.readFileSync(path.join(input.runtime.root, file))), "Pinned F4 runtime differs: " + file).toBe(sha256);
  }
  expect(Object.keys(input.runtime.files)).toContain("dist/src/index.js");
  for (const name of ["context", "submission"]) {
    const reference = input.review[name], bytes = fs.readFileSync(reference.file);
    expect(bytes.length).toBe(reference.bytes);
    expect(hash(bytes)).toBe(reference.sha256);
  }
  for (const selected of input.files as Data[]) {
    const file = inputRelativePath(selected.file, "F4 selected specification");
    const bytes = fs.readFileSync(path.join(projectDocs(source), "docs", file));
    expect(hash(bytes), file).toBe(selected.sha256);
    const parsed = inputData(parseSpecDocument({ file, version: { kind: "baseline" }, content: bytes.toString("utf8") }), file);
    expect(selected.chunks.map((item: Data) => ({ id: item.id, before_hash: item.before_hash })).sort((a: Data, b: Data) => a.id.localeCompare(b.id)))
      .toEqual(parsed.chunks.map((item) => ({ id: item.id, before_hash: item.source.sha256 })).sort((a, b) => a.id.localeCompare(b.id)));
    for (const item of selected.chunks) expect(inputString(item.reason, "F4 keep reason")).not.toBe("");
  }
  expect(hash(fs.readFileSync(path.join(source, input.artifact.target)))).toBe(input.artifact.sha256);
  requireMergedSourceVersion(source, input.source.currentVersion);
  requireMergedSourceVersion(source, input.source.targetVersion);
  const sourceRepositories: Data[] = [];
  for (const root of [source, projectDocs(source)]) {
    expect(fs.lstatSync(path.join(root, ".git")).isDirectory()).toBe(true);
    for (const name of ["commondir", "objects/info/alternates", "objects/info/http-alternates"]) {
      const file = path.join(root, ".git", name);
      expect(!fs.existsSync(file) || fs.readFileSync(file, "utf8").trim() === "", "F4 requires independent Git history: " + file).toBe(true);
    }
    sourceRepositories.push(await realCorpusReadOnlyState(root, TIMEOUT));
  }
  expect(sourceRepositories[0]!.head.trim()).toBe(input.source.hostCommit);
  expect(sourceRepositories[1]!.head.trim()).toBe(input.source.docsCommit);
  expect(sourceRepositories[0]!.status, "Retained F3 host must be clean").toBe("");
  const sourceInventory = continuationInventory(source);
  fs.mkdirSync(output, { recursive: true });
  const directory = fs.mkdtempSync(path.join(output, "f4-"));
  const fixtureRoot = path.join(directory, "host"), script = path.join(directory, "f4-controller.mjs");
  f4Preparation = { input, directory, fixtureRoot };
  saveF4Report(input, directory, { complete: false, cases: [], sourcePreserved: false, fixtureRoot,
    runtime: runtimeIdentity, restored: null });
  fs.cpSync(source, fixtureRoot, { recursive: true, dereference: false, force: false, errorOnExist: true,
    filter: (file) => !["node_modules", "dist"].includes(path.relative(source, file).split(path.sep)[0] ?? "") });
  expect(continuationInventory(fixtureRoot)).toEqual(sourceInventory);
  const hooks = path.join(directory, "empty-hooks"); fs.mkdirSync(hooks);
  const checkedGit = async (root: string, args: string[]): Promise<string> => {
    expect([fixtureRoot, projectDocs(fixtureRoot)]).toContain(root);
    const result = await run("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c",
      "core.hooksPath=" + hooks.replace(/\\/g, "/"), "-c", "commit.gpgSign=false", ...args], root);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    return result.stdout;
  };
  const tags: string[] = [];
  for (const root of [fixtureRoot, projectDocs(fixtureRoot)]) {
    tags.push(await checkedGit(root, ["for-each-ref", "--format=%(refname)%00%(objectname)", "refs/tags"]));
    await checkedGit(root, ["config", "--local", "core.hooksPath", hooks.replace(/\\/g, "/")]);
    await checkedGit(root, ["config", "--local", "core.fsmonitor", "false"]);
    await checkedGit(root, ["config", "--local", "core.autocrlf", "false"]);
    await checkedGit(root, ["config", "--local", "user.name", "AIT F4 tests"]);
    await checkedGit(root, ["config", "--local", "user.email", "ait-f4@example.invalid"]);
    await checkedGit(root, ["config", "--local", "commit.gpgSign", "false"]);
  }
  const privateDocs = projectDocs(fixtureRoot);
  expect(await checkedGit(privateDocs, ["status", "--porcelain=v1", "-z", "--untracked-files=all"])).toBe(sourceRepositories[1]!.status);
  if (sourceRepositories[1]!.status !== "") {
    // These are the retained, authorized storage-cleanup changes and old logs.
    // Commit only their private copy; original historical tags still name their
    // original commits and do not acquire the cleanup changes.
    await checkedGit(privateDocs, ["add", "--all"]);
    await checkedGit(privateDocs, ["commit", "-m", "Prepare retained F3 storage cleanup for independent F4 TEST"]);
  }
  for (const [index, root] of [fixtureRoot, privateDocs].entries()) {
    expect(await checkedGit(root, ["status", "--porcelain=v1", "--untracked-files=all"])).toBe("");
    expect(await checkedGit(root, ["for-each-ref", "--format=%(refname)%00%(objectname)", "refs/tags"])).toBe(tags[index]);
  }
  expect((await checkedGit(privateDocs, ["rev-parse", "--verify", "v10.1^{commit}"])).trim()).toBe(input.source.docsCommit);
  const report: Data = { complete: false, cases: [], sourcePreserved: false, fixtureRoot,
    runtime: runtimeIdentity, restored: null };
  saveF4Report(input, directory, report);
  write(script, F4_CONTROLLER);
  f4Fixture = { input, inputFile, directory, fixtureRoot, script, sourceInventory, sourceRepositories };
  console.info("[system-contracts] independent F4 retained F3 copy: " + fixtureRoot + "; pinned runtime=" + input.runtime.version);
  return f4Fixture;
}

const F4_CONTROLLER = String.raw`
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
import {pathToFileURL} from 'node:url';
import {spawnSync} from 'node:child_process';
const [inputFile,host,name]=process.argv.slice(2);
const input=JSON.parse(fs.readFileSync(inputFile,'utf8')),directory=path.dirname(host),docs=path.join(host,'project-docs');
assert.equal(path.resolve(process.cwd()),path.resolve(host));
assert.equal(path.dirname(directory),path.resolve(input.output));
const reportFile=path.join(directory,'RESULT.json'),progressFile=path.join(input.output,'progress.jsonl');
const report=JSON.parse(fs.readFileSync(reportFile,'utf8'));
const runtimeEntry=path.resolve(input.runtime.root,'dist/src/index.js');
const {createCoreApi}=await import(pathToFileURL(runtimeEntry).href);
const {parse}=createRequire(runtimeEntry)('yaml');
const api=createCoreApi(),digest=bytes=>createHash('sha256').update(bytes).digest('hex');
let operation='case setup';
function save(){const text=JSON.stringify(report,null,2)+'\n';fs.writeFileSync(reportFile,text);fs.writeFileSync(path.join(input.output,'RESULT.json'),text);}
function log(event){const text=JSON.stringify({time:new Date().toISOString(),case:name,fixtureRoot:host,...event})+'\n';fs.appendFileSync(progressFile,text);fs.appendFileSync(path.join(directory,'progress.jsonl'),text);}
async function ok(method,argument){
  operation=method;log({operation:method,status:'started',version:argument?.version??null});
  const [group,member]=method.split('.');
  const result=argument===undefined?await api[group][member]():await api[group][member](argument);
  if(result.ok!==true){report.failure={case:name,method,code:result.code,error:result.error,...(result.details===undefined?{}:{details:result.details})};save();log({operation:method,status:'failed',result});throw Error(method+': '+JSON.stringify(result));}
  log({operation:method,status:'completed',phase:result.data.phase??null});return result.data;
}
function tree(root,exclude=[]){
  const result={};if(!fs.existsSync(root))return result;
  function visit(at){for(const entry of fs.readdirSync(at,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name))){
    if(at===root&&exclude.includes(entry.name))continue;
    const full=path.join(at,entry.name);assert.equal(entry.isSymbolicLink(),false,full);
    if(entry.isDirectory())visit(full);else{assert.equal(entry.isFile(),true,full);result[path.relative(root,full).replaceAll('\\','/')]=digest(fs.readFileSync(full));}
  }}visit(root);return result;
}
function specs(){return {baseline:tree(path.join(docs,'docs')),versions:tree(path.join(docs,'versions'))};}
function baseline(){const result=tree(path.join(docs,'docs'));for(const file of ['chunks-index.yaml','specgraph.yaml'])result['.meta/'+file]=digest(fs.readFileSync(path.join(docs,'.meta',file)));return result;}
function artifacts(graph){const result={};for(const item of graph.specs){const binding=item.metadata.artifact_binding;if(binding){assert.equal(Object.hasOwn(result,binding.target),false,'Unique actual artifact path');result[binding.target]=digest(fs.readFileSync(path.join(host,binding.target)));}}return result;}
function canonical(value){return Array.isArray(value)?'['+value.map(canonical).join(',')+']':value!==null&&typeof value==='object'?'{'+Object.keys(value).sort().map(key=>JSON.stringify(key)+':'+canonical(value[key])).join(',')+'}':JSON.stringify(value);}
const sort=items=>[...items].sort((a,b)=>canonical(a).localeCompare(canonical(b)));
function normalizedGraph(graph){
  const ids=new Map(graph.specs.map(item=>[item.uri,item.chunk_id]));
  return {nodes:sort(graph.specs.map(item=>({id:item.chunk_id,file:item.file,layer:item.type,role:item.metadata.role,containing_chunk:item.metadata.containingChunk}))),
    edges:sort(graph.edges.map(item=>({src:ids.get(item.src),dst:ids.get(item.dst),rel:item.rel}))),
    artifacts:sort(graph.specs.flatMap(item=>item.metadata.artifact_binding?[item.metadata.artifact_binding]:[])),
    tests:sort(graph.specs.flatMap(item=>item.metadata.test_coverage?[item.metadata.test_coverage]:[])),
    interfaces:sort(graph.specs.flatMap(item=>item.metadata.interface_exports??[])),
    uses:sort(graph.specs.flatMap(item=>item.metadata.dependency_uses??[])),
    pending_origins:graph.pending_origins??[],origin_edges:graph.origin_edges??[]};
}
function git(root,args,binary=false){
  assert.ok(root===host||root===docs);
  const result=spawnSync('git',['--no-optional-locks','-c','core.fsmonitor=false',...args],{cwd:root,encoding:binary?null:'utf8',windowsHide:true,maxBuffer:128*1024*1024,env:process.env});
  assert.equal(result.error,undefined);assert.equal(result.status,0,String(result.stderr));return binary?result.stdout:result.stdout;
}
function verifyTrackedTree(root,commit){
  assert.equal(git(root,['rev-parse','HEAD']).trim(),commit);
  assert.equal(git(root,['status','--porcelain=v1','--untracked-files=all']),'');
  const entries=git(root,['ls-tree','-r','-z',commit]).split('\0').filter(Boolean).map(line=>{const match=/^(\d+) blob ([a-f0-9]+)\t([\s\S]+)$/.exec(line);assert.ok(match,'Every selected tracked entry must be a real blob');return {mode:match[1],oid:match[2],file:match[3]};});
  assert.deepEqual(git(root,['ls-files','-z']).split('\0').filter(Boolean).sort(),entries.map(item=>item.file).sort());
  assert.ok(entries.length>0);
  for(const entry of entries){
    const file=path.resolve(root,entry.file),relative=path.relative(root,file);assert.ok(relative&&relative!=='..'&&!relative.startsWith('..'+path.sep)&&!path.isAbsolute(relative));
    const bytes=fs.readFileSync(file),actual=createHash(entry.oid.length===40?'sha1':'sha256').update(Buffer.from('blob '+bytes.length+'\0')).update(bytes).digest('hex');
    assert.equal(actual,entry.oid,'Restored tracked bytes must equal the original target Git blob: '+entry.file);
  }return entries.length;
}
const emptyGraph=()=>({nodes:{set:[],remove:[]},add:[],remove:[],artifacts:{set:[],remove:[]},tests:{set:[],remove:[]},interfaces:{set:[],remove:[]},uses:{set:[],remove:[]}});
async function keep(layer){
  const selected=input.files.find(item=>item.layer===layer);assert.ok(selected);
  const intent={id:selected.root,file:selected.file,...(selected.parent===undefined?{}:{parent:selected.parent})};
  const evolution={protocol:'spec-evolution/1',kind:'analyze',...(layer==='prd'?{userRequest:input.userRequest}:{})};
  const discussion=await ok(layer+'.create',{...intent,evolution});
  assert.equal(discussion.mode,'discussion-context');assert.ok(discussion.context_token);assert.equal(discussion.evolution.scope.file,selected.file);
  assert.equal(discussion.evolution.original_request,input.userRequest);
  const required=discussion.evolution.required_decisions.map(item=>({id:item.id,before_hash:item.before_hash}));
  const declared=selected.chunks.map(item=>({id:item.id,before_hash:item.before_hash}));
  assert.equal(new Set(required.map(item=>item.id)).size,required.length);
  assert.deepEqual(sort(required),sort(declared),'Required decisions must exactly equal the predetermined keep list; unknown pending is not auto-kept');
  const sources=discussion.evolution.sources.filter(item=>item.file===selected.file&&item.view==='current'&&item.state==='active'&&item.projection==='document'&&item.hash===selected.sha256);
  assert.equal(sources.length,1,'Keep requires the complete actual selected document');
  assert.equal(digest(Buffer.from(sources[0].content)),selected.sha256);
  assert.equal(sources[0].content,fs.readFileSync(path.join(docs,'docs',selected.file),'utf8'));
  for(const decision of declared)assert.equal(sources[0].covered_chunks.filter(item=>item.id===decision.id&&item.hash===decision.before_hash&&item.file===selected.file).length,1);
  // The retained F3 records attest to the exact unchanged inputs. Current writes submit an empty diff.
  const written=await ok(layer+'.create',{...intent,contextToken:discussion.context_token,
    evolution:{...evolution,kind:'apply',decisions:[],graph:emptyGraph()}});
  assert.equal(written.mode,'written');assert.deepEqual(written.evolution.decisions,[]);
}
async function confirmFsd(){
  const previous=JSON.parse(fs.readFileSync(input.review.context.file,'utf8')).data;
  const original=JSON.parse(fs.readFileSync(input.review.submission.file,'utf8')).review;
  const context=await ok('fsd.confirm',{reviewContext:true});
  assert.equal(previous.request_fingerprint,original.requestFingerprint);
  assert.deepEqual(original.items.map(item=>item.targetChunk).sort(),context.targets.map(item=>item.target_chunk).sort());
  const oldSources=new Map(previous.sources.map(source=>[source.source_id,source]));
  const sourceKey=source=>canonical({chunk_id:source.chunk_id,file:source.file,hash:source.hash,content:source.content});
  const newSources=new Map();
  for(const source of context.sources){assert.equal(digest(Buffer.from(source.content)),source.hash);const key=sourceKey(source);assert.equal(newSources.has(key),false);newSources.set(key,source);}
  function anchor(value){
    const before=oldSources.get(value.sourceId);assert.ok(before,'Original F3 anchor must exist');
    assert.equal(digest(Buffer.from(before.content)),before.hash);
    const after=newSources.get(sourceKey(before));assert.ok(after,'Exact F3 source identity, hash and complete content must still exist');
    const oldLines=before.content.split(/\r?\n/),newLines=after.content.split(/\r?\n/);
    assert.ok(Number.isInteger(value.startLine)&&Number.isInteger(value.endLine)&&value.startLine>0&&value.endLine>=value.startLine&&value.endLine<=oldLines.length);
    const quote=oldLines.slice(value.startLine-1,value.endLine).join('\n');assert.ok(quote.trim());
    assert.equal(newLines.slice(value.startLine-1,value.endLine).join('\n'),quote);
    return {...value,sourceId:after.source_id};
  }
  const items=original.items.map(item=>{
    const target=context.targets.find(target=>target.target_chunk===item.targetChunk),oldTarget=previous.targets.find(target=>target.target_chunk===item.targetChunk);assert.ok(target&&oldTarget);
    assert.equal(item.sourceFingerprint,oldTarget.source_fingerprint);
    assert.deepEqual([...oldTarget.criteria].sort(),[...target.criteria].sort());
    assert.deepEqual([...oldTarget.required_scenario_kinds].sort(),[...target.required_scenario_kinds].sort());
    assert.deepEqual(item.checks.map(check=>check.criterion).sort(),[...target.criteria].sort());
    assert.ok(item.checks.every(check=>check.verdict==='supported'||check.verdict==='not_applicable'));
    return {...item,sourceFingerprint:target.source_fingerprint,checks:item.checks.map(check=>({...check,anchors:check.anchors.map(anchor)})),scenarios:item.scenarios.map(scenario=>({...scenario,basis:scenario.basis.map(anchor)}))};
  });
  const confirmed=await ok('fsd.confirm',{review:{...original,mutationId:randomUUID().replaceAll('-','_'),requestFingerprint:context.request_fingerprint,items}});
  assert.equal(confirmed.phase,'fsd-confirm');assert.equal(confirmed.interface_review.state,'valid');
}
async function inspect(version){return ok('version.inspect',{version});}
async function rework(layer,version,beforeGraph,changedArtifact=null){
  const beforeSpecs=specs(),beforeArtifacts=artifacts(beforeGraph),before=await inspect(version);
  if(layer==='fsd')assert.equal(before.interface_review.state,'valid');
  if(layer==='tdd')assert.equal((await ok('generation.status',{version,tddRootId:input.artifact.owner})).items[0].receipt_present,true);
  const result=await ok(layer+'.revert');
  assert.equal(result.phase,layer+'-creating');assert.deepEqual({kind:result.rollback.kind,layer:result.rollback.layer,remote_changed:result.rollback.remote_changed,restored_files:result.rollback.restored_files},{kind:'layer',layer,remote_changed:false,restored_files:[]});
  assert.equal((await ok('version.status',{version})).phase,layer+'-creating');
  assert.deepEqual(specs(),beforeSpecs,'Layer rework preserves every current and baseline document byte');
  assert.deepEqual(await ok('graph.export'),beforeGraph,'Layer rework preserves the effective graph');
  assert.deepEqual(artifacts(beforeGraph),beforeArtifacts,'Layer rework preserves the actual artifact bytes');
  const reverted=new Set(result.reverted);
  assert.equal(reverted.size,result.reverted.length);
  assert.ok(beforeGraph.specs.filter(item=>item.type===layer).every(item=>reverted.has(item.chunk_id)),'The confirmed layer itself is actually reopened');
  assert.ok([...reverted].every(id=>beforeGraph.specs.some(item=>item.chunk_id===id)),'Reopen scope contains only actual current chunks');
  assert.deepEqual([...result.rollback.invalidated_tdds].sort(),beforeGraph.specs.filter(item=>reverted.has(item.chunk_id)&&item.type==='tdd'&&item.metadata.role==='root').map(item=>item.chunk_id).sort());
  assert.deepEqual([...result.rollback.invalidated_tests].sort(),beforeGraph.specs.filter(item=>reverted.has(item.chunk_id)&&item.metadata.role==='test').map(item=>item.chunk_id).sort());
  assert.ok(result.rollback.invalidated_tdds.includes(input.artifact.owner),'The selected existing configuration artifact is in the real affected scope');
  assert.ok(result.rollback.invalidated_tests.includes(input.artifact.owner+':TEST'));
  const after=await inspect(version);assert.equal(after.phase,layer+'-creating');assert.notEqual(after.confirmation.state,'valid');
  assert.equal(after.acceptance.complete,false);assert.ok(after.acceptance.evidence.every(item=>item.status!=='passed'));
  if(layer!=='tdd')assert.notEqual(after.interface_review.state,'valid');
  if(layer==='tdd'){
    const state=await ok('generation.status',{version,tddRootId:input.artifact.owner});
    assert.equal(state.items.length,1);assert.equal(state.items[0].receipt_present,false);
    assert.equal(state.items[0].artifact_sha256,changedArtifact);
    const verification=await ok('generation.verifyReceipts',{version});
    assert.equal(verification.enforcement,state.enforcement);assert.ok(['report','block'].includes(verification.enforcement));
    assert.ok(verification.findings.length>0);assert.ok(verification.findings.some(item=>item.tdd_root===input.artifact.owner));
    assert.equal(verification.passed,verification.findings.length===0||verification.enforcement==='report');
  }
}
async function previewRevert(version,rollback){
  const before=tree(host,['node_modules','dist']);
  const preview=await ok('version.revert',{version,preview:true,...(rollback===undefined?{}:{rollback})});
  assert.equal(preview.preview,true);assert.match(preview.fingerprint,/^[a-f0-9]{64}$/);
  assert.deepEqual(preview.issues,[]);assert.deepEqual(tree(host,['node_modules','dist']),before,'Revert preview writes no private worktree, metadata or Git file');
  return preview;
}
async function executeRevert(version,preview,rollback){
  const result=await ok('version.revert',{version,confirm:true,expectedFingerprint:preview.fingerprint,...(rollback===undefined?{}:{rollback})});
  assert.equal(result.reverted,true);assert.equal(result.rollback.remote_changed,false);return result;
}
async function changeArtifact(version,suffix){
  const target=path.join(host,input.artifact.target),before=fs.readFileSync(target);
  assert.equal(digest(before),input.artifact.sha256);
  const delivery=await ok('delivery.prepare',{version,tddRootId:input.artifact.owner});
  assert.equal(delivery.target_state,'loaded');assert.equal(path.resolve(delivery.target_file),target);
  assert.equal(delivery.tdd_root,input.artifact.owner);assert.equal(delivery.version,version);
  assert.equal(Buffer.byteLength(delivery.content),delivery.bytes);assert.equal(digest(Buffer.from(delivery.content)),delivery.sha256);
  assert.ok(delivery.content.includes(input.artifact.owner));assert.equal(Object.hasOwn(delivery,'bundle_path'),false);
  const bytes=Buffer.concat([before,Buffer.from('\n// AIT F4 reversible artifact TEST '+suffix+'\n')]);
  fs.writeFileSync(target,bytes);
  const receipt=await ok('generation.registerReceipt',{generationToken:delivery.generation_token});
  assert.equal(receipt.artifact_sha256,digest(bytes));assert.equal(receipt.bundle_sha256,delivery.sha256);
  assert.equal((await ok('generation.status',{version,tddRootId:input.artifact.owner})).items[0].receipt_present,true);
  const verification=await ok('generation.verifyReceipts',{version});assert.equal(verification.passed,true);assert.deepEqual(verification.findings,[]);
  return digest(bytes);
}
async function temporary(layer){
  const round=input.rounds.find(round=>round.layer===layer);assert.ok(round);
  const version=round.version,beforeManaged=tree(docs,['.git']),beforeBaseline=baseline(),beforeHost=tree(host,['.git','project-docs']);
  const baselineGraph=await ok('graph.export'),beforeArtifacts=artifacts(baselineGraph);
  assert.equal((await ok('session.get')).active_version,null);
  await ok('version.create',{version});await keep('prd');assert.equal((await ok('prd.confirm')).phase,'prd-confirm');
  if(layer!=='prd'){await keep('fsd');await confirmFsd();}
  if(layer==='tdd'){
    await keep('tdd');assert.equal((await ok('tdd.confirm')).phase,'tdd-confirm');
    const status=await ok('generation.status',{version});
    assert.equal(status.items.length,baselineGraph.specs.filter(item=>item.metadata.artifact_binding!==undefined).length);
    assert.ok(status.items.every(item=>item.artifact_state==='loaded'&&item.findings.length===0&&!item.delivery_present&&!item.receipt_present),'Unchanged artifacts use genuine normal confirmation reuse');
    const verification=await ok('generation.verifyReceipts',{version});assert.equal(verification.passed,true);assert.deepEqual(verification.findings,[]);
    const graph=await ok('graph.export'),beforeSpecs=specs(),originalBytes=fs.readFileSync(path.join(host,input.artifact.target));
    const changed=await changeArtifact(version,'first');
    const changedHost={...beforeHost,[input.artifact.target]:changed};assert.deepEqual(tree(host,['.git','project-docs']),changedHost);
    const rollback={kind:'artifacts',tddRootIds:[input.artifact.owner]},preview=await previewRevert(version,rollback);
    assert.equal(preview.scope.kind,'artifacts');assert.ok(preview.paths.includes(input.artifact.target));
    const restored=await executeRevert(version,preview,rollback);
    assert.equal(restored.rollback.kind,'artifacts');assert.deepEqual(restored.rollback.invalidated_tdds,[input.artifact.owner]);
    assert.ok(restored.rollback.invalidated_tests.includes(input.artifact.owner+':TEST'));
    assert.deepEqual(fs.readFileSync(path.join(host,input.artifact.target)),originalBytes);
    assert.deepEqual(tree(host,['.git','project-docs']),beforeHost,'Unselected host files stay exact');
    assert.deepEqual(specs(),beforeSpecs);assert.deepEqual(await ok('graph.export'),graph);
    assert.equal((await ok('generation.status',{version,tddRootId:input.artifact.owner})).items[0].receipt_present,false);
    assert.equal((await inspect(version)).acceptance.complete,false);
    const second=await changeArtifact(version,'second');
    await rework(layer,version,await ok('graph.export'),second);
  }else await rework(layer,version,await ok('graph.export'));
  const preview=await previewRevert(version);assert.equal(preview.scope.kind,'version');
  const discarded=await executeRevert(version,preview);
  assert.equal(discarded.mode,'unmerged');assert.equal(discarded.rollback.kind,'version');
  assert.equal((await ok('session.get')).active_version,null);
  assert.equal(fs.existsSync(path.join(docs,'.meta','versions',version+'.yaml')),false);
  assert.ok(!(await ok('version.list')).versions.some(item=>item.version===version));
  assert.deepEqual(baseline(),beforeBaseline);assert.deepEqual(await ok('graph.export'),baselineGraph);
  assert.deepEqual(artifacts(baselineGraph),beforeArtifacts);assert.deepEqual(tree(host,['.git','project-docs']),beforeHost);
  assert.deepEqual(tree(docs,['.git']),beforeManaged,'Discard preserves the prepared baseline and all original histories, and removes this round');
  for(const root of [host,docs])assert.equal(git(root,['status','--porcelain=v1','--untracked-files=all']),'');
}
async function restoreTarget(){
  assert.equal((await ok('session.get')).active_version,null);
  const version=input.source.targetVersion,metadata=parse(fs.readFileSync(path.join(docs,'.meta','versions',version+'.yaml'),'utf8'));
  const target={version,docsCommit:git(docs,['rev-parse','--verify',metadata.revert_anchor.docs_ref+'^{commit}']).trim(),hostCommit:metadata.revert_anchor.code_result};
  const targetGraph=normalizedGraph(await ok('graph.export',{version})),currentGraph=normalizedGraph(await ok('graph.export'));
  const tags=[git(host,['for-each-ref','--format=%(refname)%00%(objectname)','refs/tags']),git(docs,['for-each-ref','--format=%(refname)%00%(objectname)','refs/tags'])];
  const preview=await previewRevert(version);
  assert.equal(preview.scope.kind,'version');assert.deepEqual(preview.binding,{docs_commit:target.docsCommit,code_commit:target.hostCommit,docs_ref:version});
  assert.equal(preview.repositories.length,2);
  for(const repository of preview.repositories){
    assert.ok(['host','docs'].includes(repository.name));
    assert.equal(path.resolve(repository.directory),repository.name==='host'?host:docs);
    assert.equal(repository.current_commit,git(repository.name==='host'?host:docs,['rev-parse','HEAD']).trim());
    assert.equal(repository.target_commit,repository.name==='host'?target.hostCommit:target.docsCommit);
  }
  const result=await executeRevert(version,preview);assert.equal(result.mode,'merged');assert.equal(result.rollback.kind,'version');
  assert.equal(result.docs_anchor,target.docsCommit);assert.equal(result.host_anchor,target.hostCommit);
  const tracked={host:verifyTrackedTree(host,target.hostCommit),docs:verifyTrackedTree(docs,target.docsCommit)};
  assert.deepEqual(normalizedGraph(await ok('graph.export')),targetGraph);
  assert.deepEqual(normalizedGraph(await ok('graph.export',{version})),targetGraph);
  const validation=await ok('graph.validateNewModel');assert.equal(validation.passed,true);assert.deepEqual(validation.violations,[]);assert.deepEqual(validation.policy_violations,[]);
  assert.equal((await ok('session.get')).active_version,null);
  for(const [index,root]of [host,docs].entries())assert.equal(git(root,['for-each-ref','--format=%(refname)%00%(objectname)','refs/tags']),tags[index],'Historical tags remain original references');
  for(const [root,commit]of [[host,input.source.hostCommit],[docs,input.source.docsCommit],[host,target.hostCommit],[docs,target.docsCommit]])git(root,['cat-file','-e',commit+'^{commit}']);
  assert.equal((await inspect(version)).phase,'merged');
  report.restored={...target,trackedFiles:tracked};
  log({operation:'target verification',status:'completed',restored:target,currentGraphNodes:currentGraph.nodes.length,targetGraphNodes:targetGraph.nodes.length});
}
try{
  log({operation:'case',status:'started'});
  if(name==='PRD reopen and discard')await temporary('prd');
  else if(name==='FSD reopen and discard')await temporary('fsd');
  else if(name==='TDD artifact restore, reopen and discard')await temporary('tdd');
  else{assert.equal(name,'restore v10.0 dual repositories');await restoreTarget();}
  assert.ok(!report.cases.some(item=>item.name===name));
  report.cases.push({name,passed:true});save();log({operation:'case',status:'passed'});
  console.log(JSON.stringify({name,passed:true}));
}catch(error){
  report.complete=false;report.failure??={case:name,method:operation,error:error instanceof Error?error.message:String(error)};
  save();log({operation,status:'failed',error:error instanceof Error?error.message:String(error)});
  console.error(error instanceof Error?error.stack:String(error));process.exitCode=1;
}
`;

describe("module_root_f4_retained_corpus", () => {
  if (F4_INPUT === "") {
    it.skip("F4 retained corpus NOT EXECUTED: missing AIT_F4_INPUT; absence is not F4 acceptance", () => {});
    return;
  }
  for (const name of F4_CASES) {
    it(name, async () => {
      f4FixturePromise ??= prepareF4Fixture();
      let fixture: F4Fixture;
      try { fixture = await f4FixturePromise; }
      catch (error) {
        if (f4Preparation !== undefined) {
          const { input, directory, fixtureRoot } = f4Preparation;
          const report = JSON.parse(fs.readFileSync(path.join(directory, "RESULT.json"), "utf8")) as Data;
          report.complete = false;
          report.failure ??= { case: name, method: "F4 fixture preparation", error: error instanceof Error ? error.message : String(error) };
          saveF4Report(input, directory, report);
          console.error("[system-contracts] retained failed F4 preparation: " + fixtureRoot);
        }
        throw error;
      }
      let result: Run;
      try { result = await run(process.execPath, [fixture.script, fixture.inputFile, fixture.fixtureRoot, name], fixture.fixtureRoot); }
      catch (error) {
        const report = JSON.parse(fs.readFileSync(path.join(fixture.directory, "RESULT.json"), "utf8")) as Data;
        report.complete = false;
        report.failure ??= { case: name, method: "F4 child process", error: error instanceof Error ? error.message : String(error) };
        saveF4Report(fixture.input, fixture.directory, report);
        throw error;
      }
      if (result.status !== 0) {
        const report = JSON.parse(fs.readFileSync(path.join(fixture.directory, "RESULT.json"), "utf8")) as Data;
        report.complete = false;
        report.failure ??= { case: name, method: "F4 child process", exitCode: result.status, error: result.stderr || result.stdout };
        saveF4Report(fixture.input, fixture.directory, report);
      }
      expect(result.status, result.stdout + result.stderr + "\nRetained F4 evidence: " + fixture.directory).toBe(0);
      expect(result.stderr).toBe("");
      expect(oneJson(result)).toEqual({ name, passed: true });
    }, TIMEOUT);
  }
  afterAll(async () => {
    if (f4Fixture === undefined) return;
    const fixture = f4Fixture, report = JSON.parse(fs.readFileSync(path.join(fixture.directory, "RESULT.json"), "utf8")) as Data;
    try {
      expect(continuationInventory(fixture.input.source.root), "Original retained F3 files and Git storage changed").toEqual(fixture.sourceInventory);
      for (const [index, root] of [fixture.input.source.root, projectDocs(fixture.input.source.root)].entries()) {
        expect(await realCorpusReadOnlyState(root, TIMEOUT)).toEqual(fixture.sourceRepositories[index]);
      }
      report.sourcePreserved = true;
      report.complete = report.failure === undefined && report.cases.length === F4_CASES.length &&
        F4_CASES.every((name) => report.cases.some((item: Data) => item.name === name && item.passed === true)) &&
        report.restored?.version === fixture.input.source.targetVersion;
    } catch (error) {
      report.complete = false; report.sourcePreserved = false;
      report.failure ??= { method: "F4 source preservation", error: error instanceof Error ? error.message : String(error) };
      throw error;
    } finally {
      saveF4Report(fixture.input, fixture.directory, report);
      console.info("[system-contracts] F4 actual cases=" + report.cases.length + "/4; complete=" + report.complete +
        "; original F3 preserved=" + report.sourcePreserved + "; evidence=" + fixture.directory);
    }
  }, TIMEOUT);
});

interface CandidateCounts { documents: number; chunks: number; artifacts: number; testCoverage: number; requiredRuns: number }
interface CandidateInput {
  snapshot: Specs.Snapshot;
  policy: Specs.ValidationPolicy;
  counts: CandidateCounts;
}
function inputChoice<T extends string>(value: unknown, choices: readonly T[], field: string): T {
  if (typeof value !== "string" || !choices.includes(value as T)) throw new Error(`${field}: invalid choice`);
  return value as T;
}
function nullableInputString(value: unknown, field: string): string | null {
  return value === null ? null : inputString(value, field);
}
// This reviewed input schema predates direct ownership. Keep the historical field meanings explicit.
function readCandidateGraph(raw: unknown, direct = false): GraphChanges {
  const graph = inputRecord(raw, ["nodes", "add", "remove", "artifacts", "tests", "interfaces", "uses"], "candidate.graph");
  const sets = (name: string): unknown[] => {
    const section = inputRecord(graph[name], ["set", "remove"], `candidate.graph.${name}`);
    if (!Array.isArray(section.set) || !Array.isArray(section.remove) || section.remove.length !== 0) {
      throw new Error(`candidate.graph.${name}: a complete candidate requires set and empty remove arrays`);
    }
    return section.set;
  };
  if (!Array.isArray(graph.add) || !Array.isArray(graph.remove) || graph.remove.length !== 0) {
    throw new Error("candidate.graph: complete current edges require add and an empty remove array");
  }
  return {
    nodes: { set: sets("nodes").map((rawNode, index) => {
      const field = `candidate.graph.nodes.set[${index}]`, node = inputRecord(rawNode, ["id", "file", "layer", "containing_chunk", "role"], field);
      return { id: inputString(node.id, `${field}.id`), file: inputRelativePath(node.file, `${field}.file`),
        layer: inputChoice(node.layer, ["prd", "fsd", "tdd"] as const, `${field}.layer`),
        containing_chunk: nullableInputString(node.containing_chunk, `${field}.containing_chunk`),
        role: inputChoice(node.role, ["root", "responsibility", "test"] as const, `${field}.role`) };
    }), remove: [] },
    add: graph.add.map((rawEdge: unknown, index: number) => {
      const field = `candidate.graph.add[${index}]`, edge = inputRecord(rawEdge, ["src", "dst", "rel"], field);
      return { src: inputString(edge.src, `${field}.src`), dst: inputString(edge.dst, `${field}.dst`),
        rel: inputChoice(edge.rel, ["derives", "decomposes", "details", "depends_on"] as const, `${field}.rel`) };
    }),
    remove: [],
    artifacts: { set: sets("artifacts").map((rawArtifact, index) => {
      const field = `candidate.graph.artifacts.set[${index}]`, key = direct ? "owner_chunk" : "tdd_root";
      const artifact = inputRecord(rawArtifact, [key, "target_file"], field);
      const owner = inputString(artifact[key], `${field}.${key}`), target = inputRelativePath(artifact.target_file, `${field}.target_file`);
      return direct ? { owner_chunk: owner, target_file: target } : { tdd_root: owner, target_file: target };
    }), remove: [] },
    tests: { set: sets("tests").map((rawTest, index) => {
      const field = `candidate.graph.tests.set[${index}]`, test = inputRecord(rawTest,
        ["test_chunk", "kind", "test_tdd_roots", "subjects", "child_tests", "unit_targets", "runs"], field);
      if (!Array.isArray(test.runs)) throw new Error(`${field}.runs: expected an array`);
      const base = { test_chunk: inputString(test.test_chunk, `${field}.test_chunk`), kind: inputChoice(test.kind, ["unit", "module"] as const, `${field}.kind`),
        subjects: inputStrings(test.subjects, `${field}.subjects`),
        child_tests: inputStrings(test.child_tests, `${field}.child_tests`), unit_targets: inputStrings(test.unit_targets, `${field}.unit_targets`) };
      const readRun = (rawRun: unknown, ordinal: number) => {
        const label = `${field}.runs[${ordinal}]`;
        const run = inputRecord(rawRun, ["id", "scenario_chunk", ...(direct ? [] : ["test_tdd_root"])], label);
        return { id: inputString(run.id, `${label}.id`), scenario_chunk: nullableInputString(run.scenario_chunk, `${label}.scenario_chunk`), owner: run.test_tdd_root };
      };
      const roots = inputStrings(test.test_tdd_roots, `${field}.test_tdd_roots`);
      const runs: ReturnType<typeof readRun>[] = test.runs.map(readRun);
      if (direct) {
        expect(roots, `${field}: TEST directly owns its own target`).toEqual([]);
        return { ...base, test_tdd_roots: [] as [], runs: runs.map(({ id, scenario_chunk }) => ({ id, scenario_chunk })) };
      }
      return { ...base, test_tdd_roots: roots, runs: runs.map(({ id, scenario_chunk, owner }) => ({
        id, scenario_chunk, test_tdd_root: inputString(owner, `${field}.run.test_tdd_root`) })) };
    }), remove: [] },
    interfaces: { set: sets("interfaces").map((rawInterface, index) => {
      const field = `candidate.graph.interfaces.set[${index}]`, item = inputRecord(rawInterface,
        ["boundary_chunk", "symbol", "definition_chunk", "implementation_chunk"], field);
      return { boundary_chunk: inputString(item.boundary_chunk, `${field}.boundary_chunk`), symbol: inputString(item.symbol, `${field}.symbol`),
        definition_chunk: inputString(item.definition_chunk, `${field}.definition_chunk`), implementation_chunk: inputString(item.implementation_chunk, `${field}.implementation_chunk`) };
    }), remove: [] },
    uses: { set: sets("uses").map((rawUse, index) => {
      const field = `candidate.graph.uses.set[${index}]`, use = inputRecord(rawUse,
        ["consumer_chunk", "provider_chunk", "symbols", "boundary_consumer", "boundary_provider"], field);
      return { consumer_chunk: inputString(use.consumer_chunk, `${field}.consumer_chunk`), provider_chunk: inputString(use.provider_chunk, `${field}.provider_chunk`),
        symbols: inputStrings(use.symbols, `${field}.symbols`), boundary_consumer: inputString(use.boundary_consumer, `${field}.boundary_consumer`),
        boundary_provider: inputString(use.boundary_provider, `${field}.boundary_provider`) };
    }), remove: [] },
  };
}
function readCandidateInputs(file: string, direct = false): CandidateInput {
  const absolute = path.resolve(file), stat = fs.lstatSync(absolute);
  if (stat.isSymbolicLink() || !stat.isFile()) throw new Error("AIT_SPEC_CANDIDATE_INPUTS must identify an unlinked regular JSON file");
  const base = fs.realpathSync(path.dirname(absolute));
  const manifest = inputRecord(JSON.parse(fs.readFileSync(absolute, "utf8")),
    ["schema", "project", "version", "documents", "graph", "policy", "expected"], "candidate");
  if (manifest.schema !== "ait-spec-candidate-inputs/1") throw new Error("candidate.schema: expected ait-spec-candidate-inputs/1");
  const rawProject = inputRecord(manifest.project, ["cwd", "docsRoot", "metaRoot"], "candidate.project");
  for (const key of ["cwd", "docsRoot", "metaRoot"]) {
    if (!path.isAbsolute(inputString(rawProject[key], `candidate.project.${key}`))) throw new Error(`candidate.project.${key}: expected an absolute path`);
  }
  const project = rawProject as Specs.Snapshot["project"];
  const rawVersion = realCorpusObject(manifest.version, "candidate.version");
  const kind = inputChoice(rawVersion.kind, ["baseline", "version"] as const, "candidate.version.kind");
  inputRecord(rawVersion, kind === "baseline" ? ["kind"] : ["kind", "id"], "candidate.version");
  if (kind === "version" && !/^v\d+\.\d+$/.test(inputString(rawVersion.id, "candidate.version.id"))) throw new Error("candidate.version.id: invalid version");
  const version: Specs.Snapshot["version"] = kind === "baseline" ? { kind } : { kind, id: rawVersion.id };
  const parsedPolicy = SpecsValidationPolicySchema.safeParse(manifest.policy);
  if (!parsedPolicy.success) throw new Error(`candidate.policy: ${parsedPolicy.error.message}`);
  const policy = parsedPolicy.data;
  if (policy.profile !== "spec-evolution/1" || policy.strictCore !== true) throw new Error("candidate.policy: final candidates require strict spec-evolution/1 policy");
  const graphBytes = JSON.parse(realCorpusRef(base, manifest.graph, "candidate.graph").bytes.toString("utf8"));
  const graph = readCandidateGraph(graphBytes, direct);
  const facts = new Map(graph.nodes.set.map((node) => [node.id, node]));
  if (facts.size !== graph.nodes.set.length) throw new Error("candidate.graph.nodes: duplicate node identities");
  if (!Array.isArray(manifest.documents) || manifest.documents.length === 0) throw new Error("candidate.documents: complete documents are required");
  const documents: Specs.DocumentSnapshot[] = [], chunks: Specs.Chunk[] = [], files = new Set<string>(), ids = new Set<string>();
  for (const [index, rawDocument] of manifest.documents.entries()) {
    const field = `candidate.documents[${index}]`, entry = inputRecord(rawDocument, ["file", "content"], field);
    const documentFile = inputRelativePath(entry.file, `${field}.file`);
    if (files.has(documentFile)) throw new Error(`${field}: duplicate document ${documentFile}`);
    files.add(documentFile);
    const content = realCorpusRef(base, entry.content, `${field}.content`);
    const parsed = inputData(parseSpecDocument({ file: documentFile, version, content: content.bytes.toString("utf8") }), field);
    if (parsed.document.sha256 !== content.ref.sha256) throw new Error(`${field}: document is not exact UTF-8 source bytes`);
    documents.push(parsed.document);
    for (const item of parsed.chunks) {
      const fact = facts.get(item.id);
      if (fact === undefined || fact.file !== documentFile) throw new Error(`${field}: missing explicit node reference for ${item.id}`);
      if (ids.has(item.id)) throw new Error(`${field}: duplicate chunk ${item.id}`);
      ids.add(item.id);
      chunks.push({ ...item, file: documentFile, layer: fact.layer, role: fact.role, containingChunk: fact.containing_chunk });
    }
  }
  if (ids.size !== facts.size) throw new Error("candidate.graph.nodes: explicit nodes differ from the complete parsed source chunks");
  const fileForTdd = (id: string): string => {
    const node = facts.get(id);
    if (node === undefined || node.layer !== "tdd" || node.role !== "root" || node.containing_chunk !== null) {
      throw new Error(`candidate.graph: missing explicit TDD root reference ${id}`);
    }
    return node.file;
  };
  const body: Omit<Specs.Snapshot, "revision"> = {
    profile: "spec-evolution/1", ...(direct ? { graphSchema: "ait-specgraph/2" } : {}), project, version, documents, chunks, edges: graph.add,
    artifacts: graph.artifacts.set.map((item) => item.owner_chunk !== undefined
      ? { owner: item.owner_chunk, target: item.target_file }
      : { tdd: fileForTdd(item.tdd_root), owner: item.tdd_root, target: item.target_file }),
    testCoverage: graph.tests.set.map((item) => ({ test: item.test_chunk, kind: item.kind, subjects: item.subjects,
      testTdds: item.test_tdd_roots.map(fileForTdd), childTests: item.child_tests, unitTargets: item.unit_targets,
      requiredRuns: item.runs.map((run) => ({ id: run.id, scenario: run.scenario_chunk,
        ...(run.test_tdd_root === undefined ? {} : { testTdd: fileForTdd(run.test_tdd_root) }) })) })),
    interfaceExports: [], dependencyUses: graph.uses.set.map((item) => ({ consumer: item.consumer_chunk, provider: item.provider_chunk,
      symbols: item.symbols, boundaryConsumer: item.boundary_consumer, boundaryProvider: item.boundary_provider })), retiring: [],
  };
  let snapshot: Specs.Snapshot = { ...body, revision: inputData(hashSnapshot(body), "candidate source snapshot hash") };
  body.interfaceExports = graph.interfaces.set.map((item) => {
    const projected = inputData(readChunk({ snapshot, chunk: item.boundary_chunk, projection: "public-interface" }), `candidate interface ${item.boundary_chunk}`);
    if (projected.state !== "present" || projected.content.trim() === "") throw new Error(`candidate interface ${item.boundary_chunk}: nonempty real public-interface projection is required`);
    return { boundary: item.boundary_chunk, symbol: item.symbol, definition: item.definition_chunk, implementation: item.implementation_chunk,
      contractSha256: hash(Buffer.from(projected.content, "utf8")) };
  });
  snapshot = { ...body, revision: inputData(hashSnapshot(body), "candidate complete snapshot hash") };
  const counts: CandidateCounts = { documents: documents.length, chunks: chunks.length, artifacts: body.artifacts.length,
    testCoverage: body.testCoverage.length, requiredRuns: body.testCoverage.reduce((total, item) => total + item.requiredRuns.length, 0) };
  const expected = inputRecord(manifest.expected, Object.keys(counts), "candidate.expected");
  for (const key of Object.keys(counts) as (keyof CandidateCounts)[]) {
    const count = inputCount(expected[key], `candidate.expected.${key}`);
    if (count !== counts[key]) throw new Error(`candidate.expected.${key}: expected ${count}, actual ${counts[key]}`);
  }
  return { snapshot, policy, counts };
}
function checkCandidateInputs(file: string, direct = false, corpus?: ReviewedRealCorpus): void {
  const { snapshot, policy, counts } = readCandidateInputs(file, direct);
  if (corpus !== undefined) {
    expect(snapshot.version).toEqual({ kind: "version", id: corpus.expected.migrationVersion });
    const byLayer = (layer: string): number => snapshot.documents.filter(({ file }) => file.startsWith(`${layer}/`)).length;
    expect([byLayer("prd"), byLayer("fsd"), byLayer("tdd")]).toEqual([corpus.expected.targetPrdFiles, corpus.expected.targetFsdFiles, corpus.expected.targetTddFiles]);
    expect(snapshot.documents.map(({ sha256 }) => sha256).sort()).toEqual(corpus.reviewed.targetDocuments.map(({ sha256 }) => sha256).sort());
    expect(snapshot.testCoverage.flatMap(({ requiredRuns }) => requiredRuns.map(({ id }) => id)).sort())
      .toEqual([...corpus.expected.requiredRunIds].sort());
  }
  const report = inputData(validateSpec({ snapshot, validation: { stage: "final", pendingAllowed: false,
    required: snapshot.chunks.map((item) => item.id), policy } }), "candidate final structural validation");
  if (!report.passed || report.issues.length !== 0) throw new Error(`Candidate structure failed: ${JSON.stringify(report)}`);
  console.info(`[system-contracts] reviewed candidate structure: ${JSON.stringify({ ...counts, revision: snapshot.revision, passed: report.passed })}; structural validation only; semantic review, artifact execution and F2/F3/F4 are separate evidence`);
}

function candidateInputFixture(): { directory: string; file: string; manifest: Data; graph: GraphChanges; save: () => void } {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "ait-system-contracts-candidate-")); deliveries.add(directory);
  const file = path.join(directory, "INPUTS.json"), documentFile = "prd/[PRD]-candidate.md";
  const content = chunk("[PRD]-candidate", "完整原始候选正文 Ω。\n");
  const reference = (file: string, bytes: Buffer): CorpusFileRef => { fs.mkdirSync(path.dirname(path.join(directory, file)), { recursive: true });
    fs.writeFileSync(path.join(directory, file), bytes); return { file, bytes: bytes.length, sha256: hash(bytes) }; };
  const graph: GraphChanges = { nodes: { set: [{ id: "[PRD]-candidate", file: documentFile, layer: "prd", role: "root", containing_chunk: null }], remove: [] },
    add: [], remove: [], artifacts: { set: [], remove: [] }, tests: { set: [], remove: [] }, interfaces: { set: [], remove: [] }, uses: { set: [], remove: [] } };
  const manifest: Data = { schema: "ait-spec-candidate-inputs/1", project: { cwd: directory, docsRoot: projectDocs(directory), metaRoot: path.join(projectDocs(directory), ".meta") },
    version: { kind: "version", id: "v9.0" }, documents: [{ file: documentFile, content: reference("candidate.md", Buffer.from(content, "utf8")) }],
    graph: null, policy: { profile: "spec-evolution/1", configuredPolicy: { generationReceipts: "report", targetFileExistence: "warn", derivesResidue: "warn", artifactScopes: [] },
      strictCore: true, fingerprint: "0".repeat(64) }, expected: { documents: 1, chunks: 1, artifacts: 0, testCoverage: 0, requiredRuns: 0 } };
  const save = (): void => { manifest.graph = reference("graph.json", Buffer.from(JSON.stringify(graph), "utf8")); write(file, JSON.stringify(manifest)); };
  save();
  return { directory, file, manifest, graph, save };
}
describe("quality_system_contract_tests | reviewed candidate inputs", () => {
  it("reads exact candidate source through the product parser without installing or writing a project", () => {
    const fixture = candidateInputFixture(), before = snapshot(fixture.directory);
    const candidate = readCandidateInputs(fixture.file);
    expect(candidate.counts).toEqual(fixture.manifest.expected);
    expect(candidate.snapshot.documents[0]!.content).toBe(fs.readFileSync(path.join(fixture.directory, "candidate.md"), "utf8"));
    expect(candidate.snapshot.chunks[0]).toMatchObject({ role: "root", containingChunk: null, layer: "prd", file: "prd/[PRD]-candidate.md" });
    expectSame(before, snapshot(fixture.directory));
    expect(fs.existsSync(projectDocs(fixture.directory))).toBe(false);
    expect(fs.existsSync(path.join(fixture.directory, "node_modules"))).toBe(false);
  });
  it("rejects missing immutable references, wrong hashes and paths outside the candidate directory", () => {
    const fixture = candidateInputFixture(), original = fixture.manifest.graph;
    fixture.manifest.graph = { ...original, file: "missing.json" }; write(fixture.file, JSON.stringify(fixture.manifest));
    expect(() => readCandidateInputs(fixture.file)).toThrowError(/ENOENT/);
    fixture.manifest.graph = { ...original, sha256: "0".repeat(64) }; write(fixture.file, JSON.stringify(fixture.manifest));
    expect(() => readCandidateInputs(fixture.file)).toThrowError(/input bytes\/hash differ/);
    fixture.manifest.graph = { ...original, file: "../graph.json" }; write(fixture.file, JSON.stringify(fixture.manifest));
    expect(() => readCandidateInputs(fixture.file)).toThrowError(/invalid immutable file reference/);
  });
  it("rejects missing explicit node and artifact-owner references instead of inferring them from names", () => {
    const fixture = candidateInputFixture();
    fixture.graph.nodes.set[0]!.id = "[PRD]-other"; fixture.save();
    expect(() => readCandidateInputs(fixture.file)).toThrowError(/missing explicit node reference/);
    fixture.graph.nodes.set[0]!.id = "[PRD]-candidate";
    fixture.graph.artifacts.set.push({ tdd_root: "[TDD]-missing", target_file: "src/missing.ts" }); fixture.save();
    expect(() => readCandidateInputs(fixture.file)).toThrowError(/missing explicit TDD root reference/);
  });
  it("loads either reviewed corpus alone or the existing joint manifest without launching an installed fixture", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "ait-system-contracts-roles-"));
    deliveries.add(directory);
    const file = path.join(directory, "INPUTS.json");
    const input = (name: string, value: Data): CorpusFileRef => {
      const bytes = Buffer.from(JSON.stringify(value));
      fs.writeFileSync(path.join(directory, name), bytes);
      return { file: name, bytes: bytes.length, sha256: hash(bytes) };
    };
    const node = { name: "node", absolutePath: process.execPath, sha256: hash(fs.readFileSync(process.execPath)) };
    const makeCorpus = (id: ReviewedRealCorpus["id"]): Data => {
      const projectRoot = path.join(directory, id);
      const inventory = input(id + "-inventory.json", { counts: { chunks: 1 } });
      const ref = input(id + "-reviewed.json", {});
      return { id, source: { projectRoot, docsRoot: projectDocs(projectRoot), version: "v1.0", docsCommit: "1".repeat(40),
        codeCommit: "2".repeat(40), expectedChunkCount: 1, inventory },
        reviewed: { decisionManifest: ref, targetDocuments: [ref], graphAndBindings: ref, interfaceReviews: ref,
          artifactDecisions: ref, generationOutputs: ref, acceptanceRuns: ref, iteration: ref, recovery: ref },
        environment: { dependencies: ref, requiredExecutables: [node], originalAcceptanceCommand: null },
        expected: { targetProfile: "spec-evolution/1", requiredOldSourceCount: 1, preservedHistory: ref } };
    };
    const core = makeCorpus("ait-core"), python = makeCorpus("python-ait");
    const save = (...corpora: Data[]): void => write(file, JSON.stringify({ schema: "ait-real-corpus-system-fixture/1", corpora }));
    const readRoles = (selected?: ReviewedRealCorpus["id"]): string[] =>
      readRealCorpusInputs(file, selected).manifest.corpora.map(corpus => corpus.id);

    save(core);
    expect(readRoles("ait-core")).toEqual(["ait-core"]);
    expect(() => readRoles("python-ait")).toThrowError(/Missing the selected reviewed real corpus role: python-ait/);
    expect(() => readRoles()).toThrowError(/Joint real corpus inputs require exactly one ait-core and one python-ait/);
    save(python);
    expect(readRoles("python-ait")).toEqual(["python-ait"]);
    expect(() => readRoles("ait-core")).toThrowError(/Missing the selected reviewed real corpus role: ait-core/);
    save(core, python);
    expect(readRoles()).toEqual(["ait-core", "python-ait"]);

    const badPython = { ...python, reviewed: { ...python.reviewed, recovery: { ...python.reviewed.recovery, sha256: "0".repeat(64) } } };
    save(core, badPython);
    expect(readRoles("ait-core")).toEqual(["ait-core"]);
    expect(() => readRoles("python-ait")).toThrowError(/python-ait\.recovery: input bytes\/hash differ/);
    save(core, core);
    expect(() => readRoles("ait-core")).toThrowError(/duplicate roles/);
    expect(() => readRoles()).toThrowError(/duplicate roles/);
    save(core, { id: "other" });
    expect(() => readRoles("ait-core")).toThrowError(/Unknown reviewed real corpus role: other/);
  });
  it("rejects source counts that disagree with the reviewed inventory or actual chunks", () => {
    const corpus = { id: "ait-core" as const, source: { expectedChunkCount: 3 }, expected: { requiredOldSourceCount: 3 } };
    expect(() => requireSourceCount(corpus, { counts: { chunks: 3 }, expectedChunks: 3 }, 3)).not.toThrow();
    expect(() => requireSourceCount(corpus, { counts: { chunks: 2 } }, 3)).toThrowError(/reviewed source count/);
    expect(() => requireSourceCount(corpus, { counts: { chunks: 3 } }, 2)).toThrowError(/reviewed source count/);
    expect(() => requireSourceCount({ ...corpus, expected: { requiredOldSourceCount: 2 } }, { counts: { chunks: 3 } }, 3)).toThrowError(/reviewed source count/);
  });
  it("rejects each reviewed candidate count when it differs from the actual parsed snapshot", () => {
    const fixture = candidateInputFixture();
    for (const key of ["documents", "chunks", "artifacts", "testCoverage", "requiredRuns"]) {
      fixture.manifest.expected[key]++; fixture.save();
      expect(() => readCandidateInputs(fixture.file)).toThrowError(new RegExp(`candidate.expected.${key}: expected .* actual`));
      fixture.manifest.expected[key]--;
    }
  });
  if (SPEC_CANDIDATE_INPUTS !== "") {
    it("validates every supplied candidate node and exact count with the real final specification validator", () => {
      checkCandidateInputs(SPEC_CANDIDATE_INPUTS);
    });
  }
});

// Installed dogfood cases keep their own fixture, environment and lifecycle.
{
const HERE = path.dirname(fileURLToPath(import.meta.url));

const PROJECT_ROOT = path.resolve(HERE, "..");

const BUILD_HINT =
	"构建产物缺失、为空或陈旧。请先执行 npm run build 再跑本测试。";

const LONG_TIMEOUT = 240_000;

let tmpDirs: string[] = [];

let dogfoodTestTimedOut = false;

function assertDogfoodFixtureActive(): void {
	if (dogfoodTestTimedOut) throw new Error("Prior dogfood timeout retained its original installation child and HOME; later actions cannot replace them");
}



const isolatedKeys = ["HOME", "USERPROFILE", "XDG_CONFIG_HOME", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_COUNT", "GIT_TERMINAL_PROMPT", "GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_COMMON_DIR", "GIT_NAMESPACE", "GIT_CONFIG", "GIT_CONFIG_PARAMETERS", "GIT_TEMPLATE_DIR", "GIT_AUTHOR_DATE", "GIT_COMMITTER_DATE", "GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL", "npm_config_cache"];

const originalEnvironment = new Map(isolatedKeys.map((key) => [key, process.env[key]]));

let privateHome: string | undefined;

function configureFixtureEnvironment(env: NodeJS.ProcessEnv): string {
	assertDogfoodFixtureActive();
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "ait-dgh-"));
	tmpDirs.push(home);
	const gitConfig = path.join(home, "gitconfig");
	fs.writeFileSync(gitConfig, "[user]\n\tname = Dogfood Test\n\temail = dogfood@example.invalid\n[commit]\n\tgpgSign = false\n[tag]\n\tgpgSign = false\n", "utf8");
	const isolatedNames = new Set(process.platform === "win32" ? isolatedKeys.map(key => key.toUpperCase()) : isolatedKeys);
	for (const key of Object.keys(env)) {
		if (isolatedNames.has(process.platform === "win32" ? key.toUpperCase() : key)) delete env[key];
	}
	Object.assign(env, { HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, "xdg"),
		GIT_CONFIG_GLOBAL: gitConfig, GIT_CONFIG_SYSTEM: gitConfig, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_COUNT: "0", GIT_TERMINAL_PROMPT: "0",
		GIT_AUTHOR_NAME: "Dogfood Test", GIT_AUTHOR_EMAIL: "dogfood@example.invalid", GIT_COMMITTER_NAME: "Dogfood Test", GIT_COMMITTER_EMAIL: "dogfood@example.invalid", npm_config_cache: path.join(home, "npm-cache") });
	return home;
}

function makeFixtureDirectory(): string {
	assertDogfoodFixtureActive();
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ait-dogfood-含空格 测试-"));
	tmpDirs.push(dir);
	return dir;
}

function mkTmp(): string {
	privateHome ??= configureFixtureEnvironment(process.env);
	return makeFixtureDirectory();
}



interface BinRun {
	status: number;
	stdout: string;
	stderr: string;
}

function runNode(
	exe: string,
	args: string[],
	cwd: string,
	timeoutMs = 60_000,
	options: { env?: NodeJS.ProcessEnv; windowsVerbatimArguments?: boolean } = {},
): Promise<BinRun> {
	assertDogfoodFixtureActive();
	return new Promise((resolve, reject) => {
		const child = spawn(exe, args, { cwd, windowsHide: true, ...options });
		let stdout = "";
		let stderr = "";
		child.stdout.setEncoding("utf8");
		child.stderr.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => { stdout += chunk; });
		child.stderr.on("data", (chunk: string) => { stderr += chunk; });
		let timedOut = false; let failure: Error | undefined;
		const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, timeoutMs);
		const onError = (error: Error): void => { failure = error; };
		child.once("error", onError);
		// close 在 stdout/stderr 排空后发生，避免只读到半段 JSON。
		child.once("close", (code) => {
			clearTimeout(timer); child.removeListener("error", onError);
			if (timedOut) reject(new Error(`子进程超时（${timeoutMs}ms）：${exe} ${args.join(" ")}\n${stderr}`));
			else if (failure !== undefined) reject(failure); else resolve({ status: code ?? -1, stdout, stderr });
		});
	});
}

async function runNpm(args: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<BinRun> {
	// Windows 不直接 spawn npm.cmd：由 Node 执行同一 npm CLI，参数始终走 argv。
	const cli = env.npm_execpath ??
		path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
	if (fs.existsSync(cli) && /\.[cm]?js$/i.test(cli)) {
		return runNode(process.execPath, [cli, ...args], cwd, LONG_TIMEOUT, { env });
	}
	if (process.platform === "win32") {
		throw new Error("无法定位 npm.cmd 对应的 npm-cli.js；请通过 npm test 运行安装验收。");
	}
	return runNode("npm", args, cwd, LONG_TIMEOUT, { env });
}

interface PackageManifest {
	name: string;
	version: string;
	main: string;
	types: string;
	bin: { ait: string };
	scripts: { prepack: string; pretest: string };
	engines: { node: string };
}

interface PackResult {
	filename: string;
	version: string;
	files: { path: string }[];
}

interface Installation {
	env: NodeJS.ProcessEnv;
	consumer: string;
	packageRoot: string;
	bin: string;
	manifest: PackageManifest;
	pack: PackResult;
	tarball: string;
}

function assertBuild(project = PROJECT_ROOT): void {
	const sourceRoot = path.join(project, "src");
	expect(fs.existsSync(sourceRoot), BUILD_HINT).toBe(true);
	const sources: string[] = [];
	const collect = (directory: string): void => {
		for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
			const file = path.join(directory, entry.name);
			if (entry.isDirectory()) collect(file);
			else if (entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts")) sources.push(file);
		}
	};
	collect(sourceRoot);
	expect(sources.length, BUILD_HINT).toBeGreaterThan(0);
	for (const source of sources.sort()) {
		const modified = fs.statSync(source).mtimeMs;
		const relative = path.relative(sourceRoot, source).slice(0, -3);
		for (const extension of [".js", ".d.ts"]) {
			const artifact = path.join(project, "dist", "src", relative + extension);
			const diagnostic = `${BUILD_HINT}\n源码：${source}\n构建产物：${artifact}`;
			expect(fs.existsSync(artifact), diagnostic).toBe(true);
			const stat = fs.statSync(artifact);
			expect(stat.isFile(), diagnostic).toBe(true);
			expect(stat.size, diagnostic).toBeGreaterThan(0);
			expect(stat.mtimeMs, diagnostic).toBeGreaterThanOrEqual(modified);
		}
	}
}

async function packPackage(source: string, destination: string, builtCopy = false, env = process.env): Promise<PackResult> {
	// pretest 已构建全仓；测试中的 prepack 不能重写其它测试正在加载的共享 worker。
	// 升级 staging 仅复用此前通过校验的 tarball 分发文件，不含源码/tsconfig。
	if (!builtCopy) assertBuild(source);
	const args = ["pack", "--json", "--ignore-scripts", "--pack-destination", destination];
	const result = await runNpm(args, source, env);
	expect(result.status, `npm pack 失败：${result.stderr}\n${result.stdout}`).toBe(0);
	const packs = JSON.parse(result.stdout) as PackResult[];
	expect(packs).toHaveLength(1);
	const pack = packs[0]!;
	const files = pack.files.map((file) => file.path.replace(/\\/g, "/"));
	expect(files).toEqual(expect.arrayContaining([
		"package.json", "README.md", "dist/src/index.js", "dist/src/index.d.ts", "dist/src/bin.js",
		"dist/src/api/worker.js", "dist/src/api/types.d.ts", "docs/node-api.md", "docs/cli.md",
	]));
	for (const file of files) {
		expect(file, `不应进入 tarball：${file}`).toMatch(/^(?:dist\/src\/|package\.json$|README\.md$|docs\/(?:node-api|cli)\.md$)/);
		expect(file).not.toMatch(/(?:^|\/)(?:project-docs|tests|tmp|\.claude)(?:\/|$)|session.*\.txt$/i);
	}
	expect(fs.statSync(path.join(destination, pack.filename)).size).toBeGreaterThan(0);
	return pack;
}

async function installTarball(consumer: string, tarball: string, pack: PackResult, env = process.env): Promise<Installation> {
	expect(path.isAbsolute(tarball)).toBe(true);
	const result = await runNpm(["install", tarball, "--no-audit", "--no-fund"], consumer, env);
	expect(result.status,
		`真实 tarball 安装失败（含依赖下载等环境失败，不可 skip 或改用 link）：${result.stderr}\n${result.stdout}`,
	).toBe(0);
	const packageRoot = path.join(consumer, "node_modules", "ait-core");
	expect(fs.lstatSync(packageRoot).isSymbolicLink()).toBe(false);
	const manifest = JSON.parse(fs.readFileSync(path.join(packageRoot, "package.json"), "utf8")) as PackageManifest;
	expect(manifest.name).toBe("ait-core");
	expect(manifest.version).toBe(pack.version);
	expect(manifest.scripts.prepack).toBe("npm run build");
	expect(manifest.scripts.pretest).toBe("npm run build");
	expect(manifest.engines.node).toBe(">=22");
	for (const entry of [manifest.main, manifest.types, manifest.bin.ait, "README.md", "docs/node-api.md", "docs/cli.md"]) {
		const absolute = path.resolve(packageRoot, entry);
		expect(absolute.startsWith(packageRoot + path.sep)).toBe(true);
		expect(fs.statSync(absolute).isFile(), `安装包入口不存在：${entry}`).toBe(true);
		expect(fs.statSync(absolute).size).toBeGreaterThan(0);
	}
	const readme = fs.readFileSync(path.join(packageRoot, "README.md"), "utf8");
	for (const document of ["docs/node-api.md", "docs/cli.md"]) expect(readme).toContain(document);
	return { env, consumer, packageRoot, manifest, pack, tarball, bin: path.resolve(packageRoot, manifest.bin.ait) };
}

function makeInstallation(prepared: RoundPackage, env: NodeJS.ProcessEnv): Installation {
	const consumer = makeFixtureDirectory();
	fs.writeFileSync(path.join(consumer, "package.json"), JSON.stringify({ private: true, type: "module" }));
	linkRoundPackage(consumer, prepared);
	const { packageRoot, pack, tarball } = prepared;
	const manifest = JSON.parse(fs.readFileSync(path.join(packageRoot, "package.json"), "utf8")) as PackageManifest;
	expect(manifest.scripts).toMatchObject({ prepack: "npm run build", pretest: "npm run build" });
	expect(manifest.engines.node).toBe(">=22");
	return { env, consumer, packageRoot, manifest, pack, tarball, bin: path.resolve(packageRoot, manifest.bin.ait) };
}

function runBin(installation: Installation, cwd: string, argv: string[]): Promise<BinRun> {
	expect(installation.bin.startsWith(installation.packageRoot + path.sep)).toBe(true);
	return runNode(process.execPath, [installation.bin, ...argv], cwd, 60_000, { env: installation.env });
}

function runWrapper(installation: Installation, cwd: string, argv: string[]): Promise<BinRun> {
	const wrapper = path.join(cwd, "project-docs", ".ait",
		process.platform === "win32" ? "ait-cli.cmd" : "ait-cli");
	expect(fs.statSync(wrapper).isFile(), `项目 wrapper 不存在：${wrapper}`).toBe(true);
	const content = fs.readFileSync(wrapper, "utf8");
	expect(content).toContain(installation.bin);
	expect(content).toContain(process.execPath);
	if (process.platform !== "win32") return runNode(wrapper, argv, cwd, 60_000, { env: installation.env });

	// cmd 的命令文本只含固定环境变量名；正文/路径不插入 shell 字符串。
	// 延迟展开避免调用 shell 提前解释参数，wrapper 自身仍负责原样转发。
	const env = { ...installation.env };
	const parameters = [wrapper, ...argv].map((arg, index) => {
		expect(arg, "Windows wrapper fixture 参数不得含双引号或 NUL；正文可用 --content-file")
			.not.toMatch(/["\0]/);
		const name = `AIT_DOGFOOD_ARG_${index}`;
		env[name] = arg.replace(/(\\+)$/, "$1$1");
		return `"!${name}!"`;
	});
	return runNode(installation.env.ComSpec ?? "cmd.exe", [
		"/d", "/s", "/v:on", "/c", `"${parameters.join(" ")}"`,
	], cwd, 60_000, { env, windowsVerbatimArguments: true });
}

function assertNoAdvice(value: unknown): void {
	if (value === null || typeof value !== "object") return;
	for (const [key, child] of Object.entries(value)) {
		expect(["next_action", "next_call", "required_next_call"]).not.toContain(key);
		assertNoAdvice(child);
	}
}

function parseSingleJson(run: BinRun): CoreResult {
	const diagnostic = `exit=${run.status}\nstdout:\n${run.stdout}\nstderr:\n${run.stderr}`;
	const lines = run.stdout.split(/\r?\n/).filter((line) => line.trim().length > 0);
	expect(lines, diagnostic).toHaveLength(1);
	let result: CoreResult;
	try {
		result = JSON.parse(lines[0]!) as CoreResult;
	} catch {
		throw new Error(`入口未输出合法 JSON：${diagnostic}`);
	}
	assertNoAdvice(result);
	if (result.ok) {
		expect(Object.keys(result).sort()).toEqual(["data", "ok"]);
		expect(result.data).not.toBeNull();
		expect(typeof result.data).toBe("object");
	} else {
		expect(Object.keys(result).sort()).toEqual(result.details === undefined ? ["code", "error", "ok"] : ["code", "details", "error", "ok"]);
		if (result.code === "TRANSPORT_RESULT_UNKNOWN") expect(result).not.toHaveProperty("details");
		if (result.details !== undefined) {
			expect(Object.keys(result.details).sort()).toEqual(["effect", "issues", "retryable"]);
			expect(["none", "rolled_back", "partial"]).toContain(result.details.effect);
			expect(typeof result.details.retryable).toBe("boolean");
			expect(Array.isArray(result.details.issues)).toBe(true);
		}
		expect(typeof result.error).toBe("string");
		expect(typeof result.code).toBe("string");
	}
	return result;
}

async function runOk(
	installation: Installation, cwd: string, argv: string[], entry: "wrapper" | "bin" = "wrapper",
): Promise<Record<string, unknown>> {
	const res = await (entry === "bin" ? runBin : runWrapper)(installation, cwd, argv);
	expect(res.status, `entry=${entry} argv=${JSON.stringify(argv)}\n${res.stdout}\n${res.stderr}`).toBe(0);
	const result = parseSingleJson(res);
	if (!result.ok) throw new Error(`命令失败：${res.stdout}`);
	return result.data;
}

function treeSnapshot(dir: string): Map<string, string> {
	const out = new Map<string, string>();
	const walk = (cur: string): void => {
		for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
			const abs = path.join(cur, entry.name);
			if (entry.isDirectory()) walk(abs);
			else out.set(path.relative(dir, abs), fs.readFileSync(abs).toString("base64"));
		}
	};
	walk(dir);
	return out;
}

const INSTALLED_FLOW_PLANNER = String.raw`
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {randomUUID,createHash} from 'node:crypto';
const prd='[PRD]-product',root='[FSD]-product',leaf='[FSD]-product-engine';
const rootTest='[TDD]-product_root_tests',leafTest='[TDD]-product_leaf_tests',greet='[TDD]-product_greeting',obsolete='[TDD]-product_obsolete';
const fileOf=id=>(id.startsWith('[PRD]')?'prd/':id.startsWith('[FSD]')?'fsd/':'tdd/')+id+'.md';
const targets={[rootTest]:'tests/root_module.test.mjs',[leafTest]:'tests/leaf_module.test.mjs',[greet]:'src/greeting.mjs',[obsolete]:'src/obsolete.mjs'};
const consumer=leaf+':greeting',provider=leaf+':obsolete',replacement=leaf+':compatibility',compatibility=obsolete+':compatibility';
const dependency=id=>({src:consumer,dst:id,rel:'depends_on'});
const dependencyUse=id=>({consumer_chunk:consumer,provider_chunk:id,boundary_consumer:consumer,boundary_provider:id,symbols:['oldGreeting']});
const decomposition={src:root+':engine',dst:leaf,rel:'decomposes'};
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
function graph(){return {nodes:{set:[],remove:[]},add:[],remove:[],artifacts:{set:[],remove:[]},tests:{set:[],remove:[]},interfaces:{set:[],remove:[]},uses:{set:[],remove:[]}};}
function node(id,file,layer,parent,role){return {id,file,layer,containing_chunk:parent,role};}
function spec(id,title,text,fsd=false){return '<!-- @id:'+id+' -->\n## '+title+'\n'+text+'\n'+(fsd?'### 对外接口\n':'');}
function testCriteria(id){
  const owner=id.replace(/:TEST$/,''),isRoot=owner===root||owner===rootTest,isLeaf=owner===leaf||owner===leafTest;
  if(owner===greet)return '1. WHEN greet("Ada") is called THEN assert the exact current greeting, its string result, and the final exclamation suffix.\n2. WHEN a number, an empty name, or a name longer than 64 characters is supplied THEN assert USAGE_ERROR, NAME_REQUIRED, or NAME_TOO_LONG respectively; a later valid name still succeeds.\n3. Run unit_greeting from the independent leaf test artifact against this one implementation file.';
  if(owner===obsolete)return '1. WHEN oldGreeting("Ada") is called THEN assert "old Ada" and the unique oldGreeting export.\n2. WHEN invalid type, an empty name, or a name longer than 64 characters is supplied THEN assert USAGE_ERROR, NAME_REQUIRED, or NAME_TOO_LONG; a later valid name still succeeds.\n3. Run unit_obsolete from the independent leaf test artifact.';
  if(isRoot||isLeaf)return '1. Execute '+(isRoot?'quality_root':'quality_leaf')+' in an independent Node test process; assert the shared assertion helpers accept matching exports/error codes and reject a missing/extra export, a missing throw, or a wrong code.\n2. Execute '+(isRoot?'module_root and module_root_independent':'module_leaf and unit_greeting')+' as separate required runs against the real greeting implementation; assert the exact current greeting and all three rejection boundaries.\n3. Execute the real oldGreeting compatibility checks; leaf unit_obsolete independently exercises its own one-file contract.\n4. A child module passing does not substitute for this module process; the root independent case repeats the public contract and verifies calls leave the real source bytes unchanged.';
  throw Error('Unknown TEST contract '+id);
}
function tdd(id,title,target){
  if(id.endsWith(':TEST'))return spec(id,title,testCriteria(id));
  const owner=id;
  const body=spec(id,title,'The only output is '+target+'. '+(owner===greet?'Export greet(name: string): string with exact '+(round===1?'Hello, ':'Welcome, ')+'name! output. Require a nonblank name of at most 64 characters; reject invalid type, blank name, or excess length with USAGE_ERROR / NAME_REQUIRED / NAME_TOO_LONG.':owner===obsolete?'Export oldGreeting(name: string): string; successful Ada returns old Ada. Require a nonblank name of at most 64 characters; reject invalid type, blank name, or excess length with USAGE_ERROR / NAME_REQUIRED / NAME_TOO_LONG.':'Generate real named quality, module and contract test cases, using the shared export/error assertion helpers and exact per-run collection filters. No business success is stubbed.'));
  // Compare the graph-owned target projection with the accepted chunk bytes.
  const fence=String.fromCharCode(96).repeat(3),heading=body.indexOf('\n')+1;
  return body.slice(0,heading)+'\n'+fence+'yaml\ntarget_file: '+JSON.stringify(target)+'\n'+fence+'\n\n'+body.slice(heading);
}
function requirement(id,title){return spec(id,title,'**用户故事:** 作为调用者，我希望获得可验证的问候与持续改进，以便在迭代中保留需求身份。\n#### 验收标准\n1. WHEN 输入名称 Ada THEN 系统 SHALL 返回约定问候并保留可诊断拒绝边界。');}
function prdChunks(profile){
  const contents=new Map([
    [prd,spec(prd,'完整产品规划','明确一份PRD、持续演进、模块和逐文件测试目标。')],
    [prd+':greeting',requirement(prd+':greeting',profile===1?'可验证问候':'保留原身份的问候改进')],
    [prd+':obsolete',requirement(prd+':obsolete','继续提供原有问候能力')],
  ]);
  if(profile!==1)contents.set(prd+':suffix',requirement(prd+':suffix','新增但复用原模块的能力'));
  return contents;
}
function fsd(id,title,api=''){const text=id.endsWith(':TEST')?testCriteria(id):'This module owns its declared exports and exact success/rejection contract; tests run in independent module and unit processes.';return spec(id,title,text,true)+api+'\n';}
function moduleBinding(which,units,previous){const isRoot=which===root,owner=isRoot?rootTest:leafTest;return {test_chunk:which+':TEST',kind:'module',test_tdd_roots:previous?.test_tdd_roots??[owner],subjects:isRoot?[root+':engine']:[consumer,provider,replacement],child_tests:isRoot?[leaf+':TEST']:[],unit_targets:units,runs:previous?.runs??(isRoot?[{id:'module_root',test_tdd_root:owner,scenario_chunk:owner+':TEST'},{id:'module_root_independent',test_tdd_root:owner,scenario_chunk:owner+':TEST'}]:[{id:'module_leaf',test_tdd_root:owner,scenario_chunk:owner+':TEST'}])};}
function unitBinding(owner,testRoot,run){return {test_chunk:owner+':TEST',kind:'unit',subjects:[owner],test_tdd_roots:[testRoot],child_tests:[],unit_targets:[],runs:[{id:run,test_tdd_root:testRoot,scenario_chunk:null}]};}
let round=1;
const reused=[],decisionsSeen=[];
const nextReviewId=()=>randomUUID().replaceAll('-','_');
function graphFacts(graph){
  assert.ok(Array.isArray(graph.specs)&&Array.isArray(graph.edges),'Read the actual public graph projection');
  const facts=new Map(),uris=new Map();for(const entry of graph.specs){assert.equal(entry.metadata.source,'spec-evolution/1');assert.ok(!facts.has(entry.chunk_id));assert.equal(typeof entry.metadata.role,'string');assert.ok(entry.metadata.containingChunk===null||typeof entry.metadata.containingChunk==='string');facts.set(entry.chunk_id,{id:entry.chunk_id,file:entry.file,layer:entry.type,containing_chunk:entry.metadata.containingChunk,role:entry.metadata.role});uris.set(entry.uri,entry.chunk_id);}
  const edges=graph.edges.map(edge=>{assert.ok(uris.has(edge.src)&&uris.has(edge.dst));return {src:uris.get(edge.src),dst:uris.get(edge.dst),rel:edge.rel};});
  const tests=graph.specs.filter(entry=>entry.metadata.test_coverage!==undefined).map(entry=>{const value=entry.metadata.test_coverage;const rootFor=file=>{const roots=[...facts.values()].filter(fact=>fact.file===file&&fact.role==='root');assert.equal(roots.length,1);return roots[0].id};return {test_chunk:value.test,kind:value.kind,test_tdd_roots:value.testTdds.map(rootFor),subjects:value.subjects,child_tests:value.childTests,unit_targets:value.unitTargets,runs:value.requiredRuns.map(run=>({id:run.id,test_tdd_root:rootFor(run.testTdd),scenario_chunk:run.scenario}))};});
  const artifacts=graph.specs.filter(entry=>entry.metadata.artifact_binding!==undefined).map(entry=>{const value=entry.metadata.artifact_binding;return {tdd_root:value.owner,target_file:value.target}});
  return {facts,edges,tests,artifacts};
}
function canonicalFact(value){if(Array.isArray(value))return '['+value.map(canonicalFact).join(',')+']';if(value!==null&&typeof value==='object')return '{'+Object.keys(value).sort().map(key=>JSON.stringify(key)+':'+canonicalFact(value[key])).join(',')+'}';return JSON.stringify(value);}
function canonicalCoverage(value){return canonicalFact({...value,test_tdd_roots:[...value.test_tdd_roots].sort(),subjects:[...value.subjects].sort(),child_tests:[...value.child_tests].sort(),unit_targets:[...value.unit_targets].sort(),runs:[...value.runs].sort((a,b)=>a.id.localeCompare(b.id))});}
function draft(context,actualGraph){
  const c=context.evolution,f=c.scope.file,delta=graph(),wanted=[],actual=graphFacts(actualGraph),wantedFacts=new Map();
  const originalById=new Map(c.required_decisions.map(({id,before_hash})=>[id,before_hash]));
  const put=(id,content,parent,role)=>{wanted.push({id,content});wantedFacts.set(id,node(id,f,c.scope.layer,parent,role));};
  const exists=id=>actual.facts.has(id);
  const addEdge=(src,dst,rel)=>{if(!actual.edges.some(edge=>edge.src===src&&edge.dst===dst&&edge.rel===rel))delta.add.push({src,dst,rel});};
  if(c.scope.layer==='prd'){
    for(const [id,content] of prdChunks(round)){
      put(id,content,id===prd?null:prd,id===prd?'root':'responsibility');
    }
  }else if(c.scope.layer==='fsd'){
    const isRoot=f===fileOf(root),r=isRoot?root:leaf;
    put(r,fsd(r,isRoot?'根模块':'问候子模块'),null,'root');
    const greetingInterface='export function greet(name: string): string;\nname必填非空白字符串，最多64字符，无默认；返回约定问候；类型错误USAGE_ERROR，空白名称NAME_REQUIRED，超长名称NAME_TOO_LONG；拒绝后可用有效名称另行调用。';
    if(isRoot){
      put(root+':engine',fsd(root+':engine',round===1?'问候边界':'修订共享问候边界',greetingInterface),root,'responsibility');
      addEdge(prd,root,'derives');addEdge(prd+':greeting',root+':engine','derives');addEdge(prd+':obsolete',root+':engine','derives');
      if(round!==1)addEdge(prd+':suffix',root+':engine','derives');
    }else{
      const oldInterface='export function oldGreeting(name: string): string;\nname必填非空白字符串，最多64字符，无默认；返回旧问候；类型错误USAGE_ERROR，空白名称NAME_REQUIRED，超长名称NAME_TOO_LONG；拒绝后可用有效名称另行调用。';
      put(consumer,fsd(consumer,'可复用问候',greetingInterface),leaf,'responsibility');
      put(provider,fsd(provider,'原有问候',oldInterface),leaf,'responsibility');
      put(replacement,fsd(replacement,'兼容问候边界',oldInterface),leaf,'responsibility');
      addEdge(decomposition.src,decomposition.dst,decomposition.rel);
      if(!exists(consumer)){
        delta.add.push(dependency(provider));
        delta.uses.set.push(dependencyUse(provider));
        for(const boundary of [provider,replacement])delta.interfaces.set.push({boundary_chunk:boundary,definition_chunk:boundary,implementation_chunk:boundary,symbol:'oldGreeting'});
      }
    }
    put(r+':TEST',fsd(r+':TEST','完整模块TEST'),r,'test');
  }else{
    const owner=c.scope.root_id;
    const expectedBinding={tdd_root:owner,target_file:targets[owner]};
    assert.equal(typeof expectedBinding.target_file,'string','A planned TDD has one fixture artifact');
    const bindings=actual.artifacts.filter(binding=>binding.tdd_root===owner||binding.target_file===expectedBinding.target_file);
    assert.deepEqual(bindings,exists(owner)?[expectedBinding]:[],'The actual graph preserves the unique TDD binding');
    if(!exists(owner))delta.artifacts.set.push(expectedBinding);
    const binding=expectedBinding;
    put(owner,tdd(owner,'唯一制品设计',binding.target_file),null,'root');
    put(owner+':TEST',tdd(owner+':TEST','文件级单元TEST',binding.target_file),owner,'test');
    const parent=owner===rootTest?root+':TEST':owner===leafTest?leaf+':TEST':owner===greet?leaf+':greeting':leaf+':obsolete';
    addEdge(parent,owner,'details');
    if(owner===obsolete){
      put(compatibility,spec(compatibility,'兼容入口设计','在同一制品提供旧问候契约。'),owner,'responsibility');
      addEdge(replacement,compatibility,'details');
    }
    if(!exists(owner)){
      if(owner===rootTest||owner===leafTest){
        delta.tests.set.push(unitBinding(owner,owner,owner===rootTest?'quality_root':'quality_leaf'));
        delta.tests.set.push(moduleBinding(owner===rootTest?root:leaf,[]));
      }else{
        delta.tests.set.push(unitBinding(owner,leafTest,owner===greet?'unit_greeting':'unit_obsolete'));
        const before=c.bindings.tests.find(test=>test.test_chunk===leaf+':TEST');
        delta.tests.set.push(moduleBinding(leaf,[...new Set([...(before?.unit_targets??[]),owner+':TEST'])],before));
      }
    }
  }
  const decisions=[];
  let after=null;
  for(const {id,content} of wanted){
    const fact=wantedFacts.get(id),previous=actual.facts.get(id);
    if(!exists(id)){
      delta.nodes.set.push(fact);
      decisions.push({id,action:'add',reason:'确属缺少的新规划块',content,placement:{file:f,after_chunk:after}});
    }else{
      assert.deepEqual(previous,fact,'An existing identity and its containing file stay in place');
      if(originalById.has(id)&&currentContent(c,id)!==content){
        const before=c.scope.layer==='prd'&&configuration.version!=='v0.4'?{}:{before_hash:originalById.get(id)};
        decisions.push({id,action:'modify',reason:'更新确有变化的完整正文',content,...before});
      }
    }
    after=id;
  }
  delta.tests.set=delta.tests.set.filter(binding=>!actual.tests.some(previous=>canonicalCoverage(previous)===canonicalCoverage(binding)));
  return {decisions,graph:delta};
}
function currentContent(context,id){
  const expected=context.required_decisions.find(item=>item.id===id).before_hash,candidates=new Set();
  for(const source of context.sources.filter(item=>item.view==='current'&&item.state==='active'&&item.file===context.scope.file)){
    const marker='<!-- @id:'+id+' -->\n',start=source.content.indexOf(marker);
    if(start<0)continue;
    const next=source.content.indexOf('\n<!-- @id:',start+marker.length),raw=source.content.slice(start,next<0?undefined:next+1);
    if(createHash('sha256').update(raw).digest('hex')===expected)candidates.add(raw);
  }
  assert.equal(candidates.size,1,'Expected full exact current chunk bytes for '+id);
  return [...candidates][0];
}
function assertCurrentPrd(context,expected){
  assert.deepEqual(context.scope,{root_id:prd,file:fileOf(prd),layer:'prd'});
  const files=context.sources.filter(item=>item.view==='current'&&item.state==='active'&&item.file===fileOf(prd));
  if(expected.size===0){
    assert.deepEqual(files,[]);
    assert.deepEqual(context.required_decisions,[]);
    return;
  }
  const documents=files.filter(item=>item.projection==='document');
  assert.equal(documents.length,1,'Analyze exposes one complete current PRD');
  const [document]=documents;
  assert.equal(document.id,prd);
  assert.equal(document.content,[...expected.values()].join(''),'Analyze delivers exact PRD bytes in their current order');
  assert.equal(document.hash,createHash('sha256').update(document.content).digest('hex'));
  const identities=[...expected].map(([id,content])=>({id,hash:createHash('sha256').update(content).digest('hex')}));
  const ordered=entries=>[...entries].sort((a,b)=>a.id.localeCompare(b.id));
  assert.deepEqual(ordered(document.covered_chunks.map(({id,hash,file})=>{
    assert.equal(file,fileOf(prd));
    return {id,hash};
  })),ordered(identities));
  assert.deepEqual(ordered(context.required_decisions.map(({id,before_hash})=>({id,hash:before_hash}))),ordered(identities));
  return document.content;
}
function artifactFor(delivery){
  if(delivery.target_file==='src/greeting.mjs')return 'import { oldGreeting } from "./obsolete.mjs";\nexport function greet(name){oldGreeting(name);return '+JSON.stringify(round===1?'Hello, ':'Welcome, ')+'+name+"!";}\n';
  if(delivery.target_file==='src/obsolete.mjs')return 'export function oldGreeting(name){if(typeof name!=="string")throw Object.assign(new TypeError("string required"),{code:"USAGE_ERROR"});if(name.trim()==="")throw Object.assign(Error("name required"),{code:"NAME_REQUIRED"});if(name.length>64)throw Object.assign(Error("name too long"),{code:"NAME_TOO_LONG"});return "old "+name;}\n';
  const isRoot=delivery.target_file.includes('root_module'),expected=round===1?'Hello, Ada!':'Welcome, Ada!',quality=isRoot?'quality_root':'quality_leaf';
  const lines=['import nodeTest from "node:test";','import assert from "node:assert/strict";','import fs from "node:fs";','import {fileURLToPath} from "node:url";','import {createHash} from "node:crypto";','import * as api from "../src/greeting.mjs";',
    'const greetingFile=fileURLToPath(new URL("../src/greeting.mjs",import.meta.url)),legacyFile=fileURLToPath(new URL("../src/obsolete.mjs",import.meta.url));',
    'let registered=false;function test(id,verify){if(id!==process.argv[2])return;registered=true;nodeTest(id,async()=>{const log=process.env.AIT_DOGFOOD_RUN_LOG;assert.ok(log);const sha=file=>createHash("sha256").update(fs.readFileSync(file)).digest("hex");const record=state=>fs.appendFileSync(log,JSON.stringify({id,state,pid:process.pid,rssBytes:process.memoryUsage().rss,testSha256:sha(fileURLToPath(import.meta.url)),sourceSha256:sha(greetingFile),legacySha256:sha(legacyFile)})+String.fromCharCode(10));record("started");let result="failed";try{await verify();if(id==="module_root_independent"&&fs.existsSync(process.env.AIT_DOGFOOD_FAIL_ROOT))assert.fail("dogfood root failure");result="passed";}finally{record(result);}});}',
    'function expectCode(call,code){assert.throws(call,{code});}',
    'function expectExports(value,names){assert.deepEqual(Object.keys(value).sort(),[...names].sort());}',
    'function greetingContract(){expectExports(api,["greet"]);assert.equal(api.greet("Ada"),'+JSON.stringify(expected)+');assert.equal(typeof api.greet("Ada"),"string");assert.ok(api.greet("Ada").endsWith("!"));expectCode(()=>api.greet(42),"USAGE_ERROR");expectCode(()=>api.greet(""),"NAME_REQUIRED");expectCode(()=>api.greet("x".repeat(65)),"NAME_TOO_LONG");assert.equal(api.greet("Ada"),'+JSON.stringify(expected)+');}',
    'async function legacyContract(){assert.equal(fs.existsSync(legacyFile),true);const old=await import("../src/obsolete.mjs");expectExports(old,["oldGreeting"]);assert.equal(old.oldGreeting("Ada"),"old Ada");expectCode(()=>old.oldGreeting(42),"USAGE_ERROR");expectCode(()=>old.oldGreeting(""),"NAME_REQUIRED");expectCode(()=>old.oldGreeting("x".repeat(65)),"NAME_TOO_LONG");assert.equal(old.oldGreeting("Ada"),"old Ada");}',
    'test('+JSON.stringify(quality)+',()=>{expectExports({greet(){}},["greet"]);assert.throws(()=>expectExports({},["greet"]),{code:"ERR_ASSERTION"});assert.throws(()=>expectExports({greet(){},extra(){}},["greet"]),{code:"ERR_ASSERTION"});expectCode(()=>{throw Object.assign(Error("known"),{code:"USAGE_ERROR"});},"USAGE_ERROR");assert.throws(()=>expectCode(()=>{},"USAGE_ERROR"),{code:"ERR_ASSERTION"});assert.throws(()=>expectCode(()=>{throw Object.assign(Error("wrong"),{code:"OTHER"});},"USAGE_ERROR"),{code:"ERR_ASSERTION"});});',
    'test('+JSON.stringify(isRoot?'module_root':'module_leaf')+',async()=>{greetingContract();await legacyContract();});'];
  if(isRoot)lines.push('test("module_root_independent",async()=>{const before=fs.readFileSync(greetingFile);greetingContract();await legacyContract();assert.equal(api.greet("Ada"),'+JSON.stringify(expected)+');assert.deepEqual(fs.readFileSync(greetingFile),before);});');
  else{lines.push('test("unit_greeting",()=>greetingContract());','test("unit_obsolete",async()=>legacyContract());');}
  lines.push('assert.ok(registered,"Unknown required TEST run");');
  return lines.join('\n')+'\n';
}
function runCommand(run){const owners={quality_root:rootTest,quality_leaf:leafTest,unit_greeting:leafTest,unit_obsolete:leafTest,module_root:rootTest,module_leaf:leafTest,module_root_independent:rootTest};assert.equal(run.test_tdd_root,owners[run.id],'Every required run selects its real test artifact');const target=targets[run.test_tdd_root];assert.ok(target);return '"'+process.execPath+'" "'+target+'" "'+run.id+'"';}
const host={
  async propose(context){assert.ok(context.context_token);assert.ok(context.evolution);const result=host.readGraph===undefined?await createCoreApi().graph.export({version:context.version,includePendingOrigins:true}):await host.readGraph(context.version);assert.equal(result.ok,true,JSON.stringify(result));return draft(context,result.data);},
  async modules(){return [{id:root,parent:prd},{id:leaf,parentSplit:root+':engine',childRootId:leaf}];},
  async tdds(){return [{id:rootTest,parent:root+':TEST'},{id:leafTest,parent:leaf+':TEST'},{id:greet,parent:leaf+':greeting'},{id:obsolete,parent:leaf+':obsolete'}];},
  async review(context){return {protocol:'interface-review/1',mutationId:nextReviewId(),requestFingerprint:context.request_fingerprint,reviewer:{kind:'model',identity:'actual-docs-consumer'},items:context.targets.map(target=>{const source=context.sources.find(item=>item.chunk_id===target.target_chunk);assert.ok(source);const api=/export function\s+([A-Za-z0-9_]+)/.exec(source.content)?.[1];assert.ok(api);const sourceLines=source.content.split('\n'),line=sourceLines.findIndex(value=>value.includes('export function'))+1;assert.ok(line>0);const anchor={sourceId:source.source_id,startLine:line,endLine:Math.min(line+1,sourceLines.length)};return {targetChunk:target.target_chunk,sourceFingerprint:target.source_fingerprint,checks:target.criteria.map(criterion=>({criterion,verdict:'supported',rationale:'实际接口定义必填字符串、长度边界、结果及稳定失败，宿主逐项核对消费。',anchors:[anchor]})),scenarios:target.required_scenario_kinds.map((kind,index)=>({id:kind+'_'+index,kind,api,inputJson:JSON.stringify(kind==='invalid_input'?42:'Ada'),expectedResultJson:JSON.stringify(kind==='invalid_input'?{settled:'rejected',error:{code:'USAGE_ERROR'}}:api==='oldGreeting'?'old Ada':round===1?'Hello, Ada!':'Welcome, Ada!'),continuation:'等待实际结果；参数错误后使用有效名称另行调用。',basis:[anchor]}))};})};},
  async generate(delivery,body=delivery.content){assert.equal(Buffer.byteLength(delivery.content),delivery.bytes);assert.equal(hash(delivery.content),delivery.sha256);assert.ok(body.includes(delivery.tdd_root));assert.ok(body.includes('[PRD]-product'));fs.mkdirSync(path.dirname(delivery.target_file),{recursive:true});fs.writeFileSync(delivery.target_file,artifactFor(delivery));},
};
`;

const INSTALLED_FLOW_RUNTIME = String.raw`
import {spawnSync} from 'node:child_process';
const configuration=JSON.parse(process.argv[2]),mode=configuration.mode;
round=configuration.round;
let createCoreApi,nodeClient=null;
if(mode==='node'){({createCoreApi}=await import('ait-core'));nodeClient=createCoreApi();}
let carrier=0;const bundleDirectories=[];
const runLog=path.join(configuration.control,'run-events.jsonl'),failRoot=path.join(configuration.control,'fail-root');
process.env.AIT_DOGFOOD_RUN_LOG=runLog;
process.env.AIT_DOGFOOD_FAIL_ROOT=failRoot;
const save=value=>{const file=path.join(configuration.control,'carrier-'+(++carrier)+'.json');fs.writeFileSync(file,JSON.stringify(value));return file;};
async function call(method,input){
  if(mode==='node'){const [group,name]=method.split('.');return nodeClient[group][name](input);}
  let argv=[];const optional=(flag,value)=>{if(value!==undefined)argv.push(flag,String(value));};
  if(method==='project.init'){argv=['init'];if(input?.refreshWrapper)argv.push('--refresh-wrapper');else argv.push('--name','product');}
  else if(method==='project.documentVersion')argv=['--version'];
  else if(method==='project.setRepositories')argv=['repos','set','--host-url',input.hostUrl,'--docs-url',input.docsUrl,'--host-branch',input.hostBranch,'--docs-branch',input.docsBranch];
  else if(method==='project.clone')argv=['clone',input.docsUrl,'--branch',input.branch,'--docs-branch',input.docsBranch];
  else if(method==='version.create'){argv=['version','create',input.version];if(input.migration)argv.push('--migration-file',save(input.migration));}
  else if(method==='version.status')argv=['version','status',input.version];
  else if(method==='version.inspect')argv=['version','status',input.version,'--inspect'];
  else if(method==='version.confirm'||method==='version.merge')argv=['version',method.split('.')[1],input.version];
  else if(method==='version.revert'){argv=['version','revert',input.version];if(input.preview)argv.push('--preview');if(input.confirm)argv.push('--confirm');optional('--expected-fingerprint',input.expectedFingerprint);if(input.rollback)argv.push('--rollback-file',save(input.rollback));}
  else if(method==='governance.getPolicy')argv=['version','status','--capabilities'];
  else if(method==='graph.export'){argv=['specgraph','export'];optional('--version',input.version);if(input.includePendingOrigins===true)argv.push('--include-pending-origins');}
  else if(method==='fsd.decompose'){argv=['fsd','decompose',input.parentSplit,input.childRootId,'--evolution-file',save(input.evolution)];optional('--file',input.file);optional('--context-token',input.contextToken);}
  else if(/^(prd|fsd|tdd)\.create$/.test(method)){argv=[method.split('.')[0],'create',input.id,'--evolution-file',save(input.evolution)];optional('--parent',input.parent);optional('--file',input.file);optional('--context-token',input.contextToken);}
  else if(method==='fsd.revert')argv=['fsd','revert'];
  else if(/^(prd|fsd|tdd)\.confirm$/.test(method)){argv=[method.split('.')[0],'confirm'];if(input?.reviewContext)argv.push('--review-context');if(input?.review)argv.push('--review-file',save(input.review));}
  else if(method==='delivery.prepare'){argv=['codegen','prepare',input.ownerChunkId??input.tddRootId,'--version',input.version];optional('--artifact-action',input.artifactAction);optional('--content-mode',input.contentMode);}
  else if(method==='generation.registerReceipt'){argv=['codegen','receipt','--generation-token',input.generationToken];optional('--artifact-action',input.artifactAction);}
  else if(method==='generation.verifyReceipts')argv=['codegen','verify','--version',input.version];
  else if(method==='acceptance.set')argv=['acceptance','set',input.command,'--plan-file',save(input.plan)];
  else if(method==='acceptance.run')argv=['acceptance','run'];
  else throw Error('CLI-only controller has no declared mapping: '+method);
  const executed=spawnSync(process.execPath,[configuration.bin,...argv],{cwd:process.cwd(),env:process.env,encoding:'utf8',windowsHide:true});
  assert.ifError(executed.error);const rows=executed.stdout.split(/\r?\n/).filter(Boolean);assert.equal(rows.length,1,executed.stdout+'\n'+executed.stderr);const result=JSON.parse(rows[0]);assert.equal(executed.status,result.ok?0:1,executed.stderr);return result;
}
const good=result=>{assert.equal(result.ok,true,JSON.stringify(result));return result.data;};
const run=async(method,input)=>good(await call(method,input));
host.readGraph=version=>call('graph.export',{version,includePendingOrigins:true});
const observations={graphs:[],discussions:[],deliveries:[],attempts:[],storage:[]};
function collectFiles(directory){
  const files=new Map();
  function walk(current){
    if(!fs.existsSync(current))return;
    for(const entry of fs.readdirSync(current,{withFileTypes:true})){
      if(entry.name==='.git')continue;
      const file=path.join(current,entry.name);
      assert.equal(entry.isSymbolicLink(),false);
      if(entry.isDirectory())walk(file);
      else files.set(path.relative(directory,file).split(path.sep).join('/'),fs.readFileSync(file));
    }
  }
  walk(directory);return files;
}
const projectFiles=()=>collectFiles(process.cwd());
function graphIdentity(value){return value.specs.map(({chunk_id,uri,version})=>canonicalFact([chunk_id,uri,version])).sort();}
function graphMeaning(value){
  const ids=new Map(value.specs.map(({uri,chunk_id})=>[uri,chunk_id]));
  assert.equal(ids.size,value.specs.length);
  return {nodes:value.specs.map(({uri,version,...fact})=>canonicalFact(fact)).sort(),edges:value.edges.map(({src,dst,...fact})=>{
    assert.ok(ids.has(src)&&ids.has(dst));return canonicalFact({...fact,src:ids.get(src),dst:ids.get(dst)});
  }).sort()};
}
function assertEdge(value,expected,count=1){
  assert.equal(graphFacts(value).edges.filter(edge=>canonicalFact(edge)===canonicalFact(expected)).length,count,JSON.stringify(expected));
}
function assertPath(value,target){
  const facts=graphFacts(value);
  for(const role of [consumer,provider,replacement])assert.equal(facts.facts.get(role)?.containing_chunk,leaf);
  assertEdge(value,dependency(target));assertEdge(value,dependency(target===provider?replacement:provider),0);
  assertEdge(value,decomposition);assertEdge(value,{src:consumer,dst:greet,rel:'details'});
  assertEdge(value,{src:prd+':greeting',dst:root+':engine',rel:'derives'});
  assert.deepEqual(facts.artifacts.filter(item=>item.target_file==='src/greeting.mjs'),[{tdd_root:greet,target_file:'src/greeting.mjs'}]);
  const boundary=value.specs.find(item=>item.chunk_id===target);
  assert.deepEqual(boundary.metadata.interface_exports.map(({boundary,symbol})=>({boundary,symbol})),[{boundary:target,symbol:'oldGreeting'}]);
  assert.deepEqual(value.specs.find(item=>item.chunk_id===consumer).metadata.dependency_uses,
    [{consumer,provider:target,boundaryConsumer:consumer,boundaryProvider:target,symbols:['oldGreeting']}]);
}
async function readGraph(version,stage){
  const before=projectFiles(),start=performance.now(),value=await run('graph.export',{version});
  const wallMs=performance.now()-start;
  assert.deepEqual(projectFiles(),before,'Selected graph export preserves all fixture files');
  observations.graphs.push({version,stage,wallMs,jsonBytes:Buffer.byteLength(JSON.stringify(value)),edgeCount:value.edges.length,rssBytes:process.memoryUsage().rss});
  return value;
}
function recordStorage(version,stage){
  const files=[...collectFiles(path.resolve('project-docs'))].filter(([name])=>name.startsWith('versions/'+version+'/')||
    ['.meta/versions/'+version+'.yaml','.meta/specgraph-'+version+'.yaml','.meta/chunks-index-'+version+'.yaml','.meta/spec-history/'+version+'.json'].includes(name));
  observations.storage.push({version,stage,files:files.map(([relative,body])=>({relative,bytes:body.length})).sort((a,b)=>a.relative.localeCompare(b.relative))});
  return files;
}
function readTexts(texts){
  assert.ok(Array.isArray(texts)&&texts.every(text=>typeof text==='string'));
  assert.equal(new Set(texts).size,texts.length,'Reference carriers deduplicate exact UTF-8 texts');
  const buffers=texts.map(text=>Buffer.from(text,'utf8')),decoder=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true});
  return ({text_index,start_byte,end_byte})=>{
    assert.ok([text_index,start_byte,end_byte].every(value=>Number.isSafeInteger(value)&&value>=0));
    const bytes=buffers[text_index];assert.ok(bytes&&start_byte<=end_byte&&end_byte<=bytes.length);
    return decoder.decode(bytes.subarray(start_byte,end_byte));
  };
}
function rejectZero(result,code){
  assert.equal(result.ok,false,JSON.stringify(result));assert.equal(result.code,code,JSON.stringify(result));
  assert.equal(result.details?.effect,'none');
}
async function write(layer,task,userRequest,{replaceDependency=false}={}){
  const decompose=task.parentSplit!==undefined,method=decompose?'fsd.decompose':layer+'.create';
  const intent=decompose?{parentSplit:task.parentSplit,childRootId:task.childRootId}:{id:task.id,...(task.parent===undefined?{}:{parent:task.parent})};
  const request=layer==='prd'?{userRequest}:{};
  async function analyze(contentMode){
    const start=performance.now(),value=await run(method,{...intent,evolution:{protocol:'spec-evolution/1',kind:'analyze',...request,
      ...(contentMode===undefined?{}:{contentMode})}});
    if(replaceDependency)observations.discussions.push({contentMode:contentMode??'default',wallMs:performance.now()-start,
      jsonBytes:Buffer.byteLength(JSON.stringify(value)),sourceItems:value.evolution.sources.length,
      carriedTextBytes: (value.texts??value.evolution.sources.map(source=>source.content)).reduce((total,text)=>total+Buffer.byteLength(text),0),
      rssBytes:process.memoryUsage().rss});
    return value;
  }
  const context=await analyze();
  assert.equal(context.mode,'discussion-context');assert.equal(context.evolution.original_request,userRequest);
  assert.deepEqual(context.evolution.pending_origins??[],[],'Ordinary development cannot manufacture historical origins');
  const source=context.evolution;
  const expectedPrd=configuration.basedOn===null?new Map():prdChunks(configuration.basedOn==='v0.1'?1:2);
  const currentPrd=layer==='prd'?assertCurrentPrd(source,expectedPrd):undefined;
  const apply=(value,discussion=context)=>call(method,{...intent,contextToken:discussion.context_token,evolution:{protocol:'spec-evolution/1',kind:'apply',...request,...value}});
  if(replaceDependency){
    const before=projectFiles(),explicit=await analyze('inline'),referenced=await analyze('references');
    const inlineResult=({context_token,...result})=>result;
    assert.deepEqual(inlineResult(explicit),inlineResult(context));
    assert.equal(referenced.mode,'discussion-context-references');
    const text=readTexts(referenced.texts),{background,sources,upstream_changes}= {background:context.background,...context.evolution};
    assert.equal(referenced.background_refs.map(text).join(''),background);
    assert.deepEqual(referenced.evolution.sources.map(({content_ref,...facts})=>({...facts,content:text(content_ref)})),sources);
    assert.deepEqual(referenced.evolution.upstream_changes.map(({before_ref,after_ref,...facts})=>({...facts,
      before:before_ref===null?null:text(before_ref),after:after_ref===null?null:text(after_ref)})),upstream_changes);
    const targets=context.evolution.pending.filter(item=>item.file===fileOf(leaf)).flatMap(item=>item.targets??[]);
    const target=id=>targets.find(item=>item.id===id);
    assert.equal(target(provider)?.state,'ready');assert.equal(target(replacement)?.state,'ready');
    assert.equal(target(consumer)?.state,'blocked');assert.deepEqual(target(consumer)?.blocked_by,[provider]);
    assert.ok(context.evolution.required_decisions.some(item=>item.id===provider));
    assert.ok(!context.evolution.required_decisions.some(item=>item.id===consumer));
    const delta=graph();
    delta.remove.push(dependency(provider));delta.add.push(dependency(replacement));
    delta.uses.remove.push({consumer_chunk:consumer,provider_chunk:provider,symbol:'oldGreeting'});
    delta.uses.set.push(dependencyUse(replacement));
    const replacementChange={decisions:[],graph:delta};
    const premature=graph();
    premature.remove.push(dependency(provider));premature.uses.remove.push({consumer_chunk:consumer,provider_chunk:provider,symbol:'oldGreeting'});
    const blocked=await apply({decisions:[],graph:premature});
    rejectZero(blocked,'SPEC_INVALID');assert.ok(blocked.error.includes(provider),blocked.error);
    assert.deepEqual(projectFiles(),before,'Discussing a referenced body and rejecting the blocked consumer preserve fixture bytes');
    const reviewed=good(await apply({decisions:[],graph:graph()},referenced));
    assert.deepEqual(reviewed.evolution.decisions,[]);
    const reviewedFiles=projectFiles();
    const markdownEntries=files=>[...files].filter(([name])=>name.endsWith('.md'));
    assert.deepEqual(markdownEntries(reviewedFiles),markdownEntries(before));
    rejectZero(await apply(replacementChange),'CONTEXT_TOKEN_STALE');
    assert.deepEqual(projectFiles(),reviewedFiles,'A superseded discussion token has zero effect');
    const ready=await analyze();
    assert.deepEqual(ready.evolution.required_decisions.map(item=>item.id),[consumer]);
    const freshTargets=ready.evolution.pending.filter(item=>item.file===fileOf(leaf)).flatMap(item=>item.targets??[]);
    assert.deepEqual(freshTargets.map(({id,state,blocked_by})=>({id,state,blocked_by})),[{id:consumer,state:'ready',blocked_by:[]}]);
    const beforeSwap=await readGraph(context.version,'before-replacement');
    assertPath(beforeSwap,provider);
    const markdown=()=>markdownEntries(projectFiles());
    const acceptedBytes=markdown();
    const result=good(await apply(replacementChange,ready));
    assert.deepEqual(result.evolution.decisions,[]);assert.deepEqual(markdown(),acceptedBytes);
    assert.ok(result.evolution.pending.every(({causes})=>!causes.includes(provider)&&!causes.includes(replacement)),
      'A dependency change belongs to the consumer and does not reopen either provider');
    const afterSwap=await readGraph(context.version,'after-replacement');
    const expected=structuredClone(beforeSwap),uri=id=>expected.specs.find(entry=>entry.chunk_id===id).uri;
    expected.edges.find(edge=>edge.rel==='depends_on'&&edge.src===uri(consumer)&&edge.dst===uri(provider)).dst=uri(replacement);
    const use=expected.specs.find(entry=>entry.chunk_id===consumer).metadata.dependency_uses[0];
    use.provider=replacement;use.boundaryProvider=replacement;
    assert.deepEqual(graphIdentity(afterSwap),graphIdentity(expected));
    assert.deepEqual(graphMeaning(afterSwap),graphMeaning(expected));
    assertPath(afterSwap,replacement);
    return result;
  }
  const proposal=await host.propose(context);
  const actions=proposal.decisions.map(({id,action})=>({id,action}));
  if(layer==='prd'&&round===1){
    assert.deepEqual(actions,[...prdChunks(round).keys()].map(id=>({id,action:'add'})));
  }
  if(layer==='prd'&&round>1){
    assert.deepEqual(actions,round===2?[{id:prd+':greeting',action:'modify'},{id:prd+':suffix',action:'add'}]:[]);
    if(configuration.version==='v0.2'){
      const before=await run('version.inspect',{version:context.version}),beforeGraph=graphFacts(good(await host.readGraph(context.version)));
      const id=prd+':obsolete',outside=leaf+':obsolete';
      assert.equal(beforeGraph.facts.get(outside)?.layer,'fsd');
      const old={id,before_hash:source.required_decisions.find(item=>item.id===id).before_hash,reason:'Exercise a rejected ordinary change alongside real work'};
      const [modify,add]=proposal.decisions;
      assert.equal(Object.hasOwn(modify,'before_hash'),false,'A real ordinary modify uses the source already bound to the discussion');
      for(const [changes,code] of [
        [{...proposal,decisions:[...proposal.decisions,{...old,action:'keep'}]},'USAGE_ERROR'],
        [{...proposal,decisions:[...proposal.decisions,{...old,action:'delete'}]},'USAGE_ERROR'],
        [{...proposal,decisions:[...proposal.decisions,{...old,action:'modify',content:expectedPrd.get(id)}]},'SPEC_INVALID'],
        [{...proposal,decisions:[...proposal.decisions,{...modify,id:outside}]},'SPEC_INVALID'],
        [{...proposal,decisions:[{...modify,before_hash:'0'.repeat(64)},add]},'CONTEXT_TOKEN_STALE'],
        [{...proposal,graph:{...proposal.graph,nodes:{...proposal.graph.nodes,remove:[id]}}},'USAGE_ERROR'],
      ]){
        const denied=await apply(changes);assert.equal(denied.ok,false,JSON.stringify(denied));assert.equal(denied.code,code,JSON.stringify(denied));
      }
      const after=await run(method,{...intent,evolution:{protocol:'spec-evolution/1',kind:'analyze',...request}});
      assert.deepEqual(after.evolution,source,'Rejected mixed submissions leave the exact full current analysis unchanged');
      assert.deepEqual(await run('version.inspect',{version:context.version}),before);
      assert.deepEqual(graphFacts(good(await host.readGraph(context.version))),beforeGraph);
    }
  }
  const result=good(await apply(proposal));
  assert.equal(result.mode,'written');
  assert.deepEqual(result.evolution.decisions,actions);
  assert.deepEqual(result.evolution.staged_deletions,[]);
  if(layer==='prd'&&round===3){
    assert.equal(canonicalFact(proposal.graph),canonicalFact(graph()));
    const after=await run(method,{...intent,evolution:{protocol:'spec-evolution/1',kind:'analyze',...request}});
    assert.equal(assertCurrentPrd(after.evolution,expectedPrd),currentPrd,'Empty apply preserves the full current PRD bytes');
  }
  decisionsSeen.push(...actions.map(item=>item.action));
  return result;
}
async function reviewCurrentTestPending(layer,version,userRequest){
  const initial=await run('version.inspect',{version});assert.ok(initial.evolution,'Read actual evolution pending, not a fixed retry list');
  const files=new Map(initial.evolution.pending.filter(item=>item.layer===layer).map(item=>[item.file,item]));
  const reviewed=[];
  for(const pending of files.values()){
    const latest=await run('version.inspect',{version});if(!latest.evolution.pending.some(item=>item.layer===layer&&item.file===pending.file))continue;
    const beforeGraph=await run('graph.export',{version,includePendingOrigins:true}),beforeFacts=graphFacts(beforeGraph);
    const rootFact=beforeFacts.facts.get(pending.root_id);assert.ok(rootFact&&rootFact.file===pending.file&&rootFact.role==='root'&&rootFact.layer===layer,'Pending-only sources need their explicit origin task');
    const intent={id:pending.root_id,file:pending.file},context=await run(layer+'.create',{...intent,evolution:{protocol:'spec-evolution/1',kind:'analyze'}});
    assert.equal(context.evolution.original_request,userRequest);
    const proposal=await host.propose(context);assert.deepEqual(proposal.decisions,[],'Fresh TEST review accepts the current whole-file design with an empty delta');
    assert.equal(canonicalFact(proposal.graph),canonicalFact(graph()),'Fresh TEST review does not invent new graph design');
    const originalCurrent=context.evolution.sources.filter(item=>item.view==='current'&&item.state==='active'&&item.file===pending.file).map(item=>({id:item.id,hash:item.hash,content:item.content,projection:item.projection}));
    await run(layer+'.create',{...intent,contextToken:context.context_token,evolution:{protocol:'spec-evolution/1',kind:'apply',...proposal}});
    const afterGraph=await run('graph.export',{version,includePendingOrigins:true});assert.deepEqual(graphFacts(afterGraph),beforeFacts,'Empty-delta review preserves complete semantic graph');
    const afterContext=await run(layer+'.create',{...intent,evolution:{protocol:'spec-evolution/1',kind:'analyze'}});
    assert.deepEqual(afterContext.evolution.sources.filter(item=>item.view==='current'&&item.state==='active'&&item.file===pending.file).map(item=>({id:item.id,hash:item.hash,content:item.content,projection:item.projection})),originalCurrent,'Empty-delta review preserves complete current raw source');
    reviewed.push({id:pending.root_id,file:pending.file});
  }
  const final=await run('version.inspect',{version});assert.equal(final.evolution.pending.filter(item=>item.layer===layer).length,0,'A finite pass cannot hide new unresolved design work');
  assert.equal((final.pending_origins??[]).filter(item=>item.layer===layer).length,0,'All original sources in this layer must be explicitly decided');
  return reviewed;
}
host.acceptance=async(required,version)=>{assert.ok(required.required_runs.length>0);return {command:'node --test',plan:{protocol:'spec-evolution/1',version,runs:required.required_runs.map(item=>({id:item.id,testChunkId:item.test_chunk,command:runCommand(item),after:item.id==='module_root_independent'?required.required_runs.filter(run=>run.id!==item.id).map(run=>run.id):[],timeoutMs:20000}))}};};
function collectRuns(expectedRuns,plan,retained,failedId){
  const lines=fs.readFileSync(runLog,'utf8').split('\n');
  if(lines.at(-1)==='')lines.pop();
  const events=lines.map(line=>JSON.parse(line));
  assert.equal(events.length,expectedRuns.length*2,'Exactly the expected TEST commands must start and finish in this attempt');
  const expected=new Set(expectedRuns),configured=new Map(plan.runs.map(run=>[run.id,run]));
  const states=new Map();
  for(const event of events){
    const {id,state}=event;
    assert.ok(expected.has(id),'Unexpected TEST event for '+id);
    const previous=states.get(id);
    const target=targets[id.startsWith('quality_root')||id.startsWith('module_root')?rootTest:leafTest];
    assert.ok(Number.isSafeInteger(event.pid)&&event.pid>0&&Number.isSafeInteger(event.rssBytes)&&event.rssBytes>0);
    assert.deepEqual([event.testSha256,event.sourceSha256,event.legacySha256],
      [target,targets[greet],targets[obsolete]].map(file=>hash(fs.readFileSync(file))));
    if(state==='started'){
      assert.equal(previous,undefined,'Duplicate TEST start for '+id);
      const run=configured.get(id);
      assert.ok(run,'Missing configured TEST run for '+id);
      for(const prerequisite of run.after){
        const status=expected.has(prerequisite)?states.get(prerequisite):retained.get(prerequisite)?.status;
        assert.equal(status,'passed',prerequisite+' must pass before '+id+' starts');
      }
    }else{
      assert.equal(previous,'started','Expected one TEST terminal after the start for '+id);
      assert.equal(state,id===failedId?'failed':'passed');
    }
    states.set(id,state);
  }
  assert.deepEqual([...states.keys()].sort(),[...expectedRuns].sort());
  for(const id of expectedRuns)assert.equal(states.get(id),id===failedId?'failed':'passed','Missing TEST terminal for '+id);
  return events;
}
function assertEvidence(required,evidence,seen,retained,failedId){
  const entries=required.map(item=>{
    const record=evidence.filter(entry=>entry.run_id===item.id).at(-1);
    assert.ok(record,'Missing actual evidence for '+item.id);
    assert.equal(record.test_chunk,item.test_chunk);
    const previous=retained.get(item.id);
    if(previous!==undefined){
      assert.deepEqual(record,previous,'Same-round retry retains original successful execution for '+item.id);
      return record;
    }
    const failed=item.id===failedId;
    assert.equal(record.status,failed?'failed':'passed');
    assert.equal(record.exit_code,failed?1:0);
    assert.equal(record.signal,null);
    assert.equal(record.log_ref,null);
    assert.match(record.source_fingerprint,/^[a-f0-9]{64}$/);
    assert.ok(Number.isFinite(Date.parse(record.started_at))&&Date.parse(record.started_at)<=Date.parse(record.finished_at));
    if(failed)assert.ok(record.reason);
    assert.ok(record.evidence_id&&!seen.has(record.evidence_id),'Reused evidence '+record.evidence_id);
    seen.add(record.evidence_id);
    return record;
  });
  return entries;
}
const packageVersion=policy=>policy.capabilities.package_version;

async function bindFixtureRepositories(){
  const {hostUrl,docsUrl,hostBranch,docsBranch}=configuration.repositories;
  const {repositories}=await run('project.setRepositories',configuration.repositories);
  assert.deepEqual(repositories.host,{url:hostUrl,branch:hostBranch});
  assert.deepEqual(repositories.docs,{url:docsUrl,branch:docsBranch,path:'project-docs'});
  const docs=path.resolve('project-docs');
  fixtureGit(docs,['add','--','.meta/repositories.yaml']);
  fixtureGit(docs,['commit','-m','Bind isolated local clone repositories']);
}

function fixtureGit(cwd,args){
  const result=spawnSync('git',['--no-optional-locks',...args],{cwd,env:process.env,encoding:'utf8',windowsHide:true});
  assert.ifError(result.error);assert.equal(result.status,0,result.stderr);
  return result.stdout.trim();
}

async function seedGraphOne(){
  // Only the empty historical envelope comes from the fixture codec. All /1
  // design, artifacts, receipts, TEST evidence and tags come from the installed tool.
  const docs=path.resolve('project-docs'), file='.meta/specgraph.yaml';
  assert.ok(path.basename(process.cwd()).startsWith('ait-dogfood-'));
  const actual=JSON.parse(fs.readFileSync(path.join(docs,file),'utf8'));
  assert.deepEqual(actual,{schema:'ait-specgraph/2',nodes:[],edges:[],artifacts:[],testCoverage:[],interfaceExports:[],dependencyUses:[]});
  const initialized=await readGraph('baseline','initialized-direct-graph');
  assert.deepEqual([initialized.specs,initialized.edges],[[],[]]);
  const bytes=Buffer.from(configuration.historicalGraph,'base64');
  assert.deepEqual(JSON.parse(bytes.toString('utf8')),{...actual,schema:'ait-specgraph/1'});
  fs.writeFileSync(path.join(docs,file),bytes);
  assert.deepEqual(fs.readFileSync(path.join(docs,file)),bytes);
  fixtureGit(docs,['add','--',file]);
  fixtureGit(docs,['commit','-m','Empty historical Node graph fixture']);
}
`;

const INSTALLED_FLOW_CONTROLLER = String.raw`
if(configuration.revert){
  const parent=await readGraph(configuration.version,'before-revert');assertPath(parent,provider);
  const unchanged=projectFiles();
  const before=await run('version.revert',{version:configuration.version,preview:true});assert.equal(before.scope.kind,'version');
  assert.deepEqual(projectFiles(),unchanged);
  assert.equal(before.binding.docs_ref,configuration.version);assert.equal(before.binding.docs_commit,configuration.expectedHeads.docs);
  assert.equal(before.binding.code_commit,configuration.expectedHeads.host);
  assert.deepEqual(Object.fromEntries(before.repositories.map(repo=>[repo.name,repo.target_commit])),configuration.expectedHeads);
  const restored=await run('version.revert',{version:configuration.version,confirm:true,expectedFingerprint:before.fingerprint});
  assert.equal(restored.rollback.remote_changed,false);assert.equal(fs.existsSync('src/obsolete.mjs'),true);
  assert.deepEqual([...restored.removed_versions].sort(),['v0.2','v0.3']);
  const actual=await readGraph('baseline','after-revert');
  assert.deepEqual(graphMeaning(actual),graphMeaning(parent));assertPath(actual,provider);
  const implementation=await import(pathToFileURL(path.resolve('src/greeting.mjs')).href+'?after_revert');assert.equal(implementation.greet('Ada'),'Hello, Ada!');
  console.log(JSON.stringify({ok:true,data:{mode,reverted:true,version:configuration.version,restored:restored.rollback.restored_files,observations}}));
}else{
  const version=configuration.version,userRequest=configuration.userRequest;
  if(configuration.clone){
    const cloned=await run('project.clone',{docsUrl:configuration.clone.docsUrl,branch:'main',docsBranch:'main'});
    assert.equal(cloned.resumed,false);assert.equal(path.relative(process.cwd(),cloned.directory),'');
    assert.equal(path.relative(path.resolve('project-docs'),cloned.docs.path),'');
    assert.deepEqual({host:cloned.host.commit,docs:cloned.docs.commit},configuration.expectedHeads);
    assert.ok(fs.statSync(cloned.wrapper).isFile());
  }else {
    await run('project.init',{});
    if(configuration.basedOn===null)await seedGraphOne();
  }
  if(configuration.repositories)await bindFixtureRepositories();
  const policy=await run('governance.getPolicy');assert.equal(policy.capabilities.spec_evolution,1);
  assert.equal(packageVersion(policy),configuration.packageVersion);
  const base=configuration.basedOn;
  const parent=base===null?null:await readGraph(base,'parent-before-open');
  const opened=await run('version.create',{version});assert.equal(opened.based_on,base);
  assert.equal(opened.graph_schema,'ait-specgraph/1');
  if(parent!==null){
    const files=recordStorage(version,'opening');
    assert.ok(files.some(([name])=>name==='.meta/versions/'+version+'.yaml'));
    assert.ok(files.every(([name])=>!name.startsWith('versions/'+version+'/')||!name.endsWith('.md')||name.endsWith('/state.md')));
    assert.ok(files.every(([name])=>name!=='.meta/specgraph-'+version+'.yaml'&&name!=='.meta/chunks-index-'+version+'.yaml'));
    const inherited=await readGraph(version,'empty-delta');
    assert.deepEqual(graphMeaning(inherited),graphMeaning(parent));
    for(const item of inherited.specs){assert.equal(item.version,version);assert.equal(item.uri,'spec:'+item.type+':'+version+':'+item.chunk_id);}
    assertPath(inherited,base==='v0.1'?provider:replacement);
  }
  const prdResult=await write('prd',{id:prd},userRequest);await run('prd.confirm');
  for(const task of await host.modules(prdResult))await write('fsd',task,userRequest,{replaceDependency:round===2&&task.id===leaf});
  if(round===2){
    const observed=await readGraph(base,'parent-during-child');
    assert.deepEqual(graphIdentity(observed),graphIdentity(parent));assert.deepEqual(graphMeaning(observed),graphMeaning(parent));
  }
  await reviewCurrentTestPending('fsd',version,userRequest);
  const context=await run('fsd.confirm',{reviewContext:true});await run('fsd.confirm',{review:await host.review(context)});
  const designTasks=await host.tdds();
  for(const task of designTasks)await write('tdd',task,userRequest);
  await reviewCurrentTestPending('tdd',version,userRequest);await run('tdd.confirm');
  const generated=[],roots=designTasks.map(task=>task.id);
  const generationGraph=await run('graph.export',{version,includePendingOrigins:true}),generationFacts=graphFacts(generationGraph);
  assert.deepEqual(generationGraph.pending_origins??[],[]);
  assert.deepEqual(generationFacts.artifacts.map(binding=>binding.tdd_root).sort(),[...roots].sort(),'Generation covers every current artifact owner');
  const generationBefore=mode==='node'?await run('generation.status',{version}):null;
  const verificationBefore=mode==='cli'?await run('generation.verifyReceipts',{version}):null;
  if(generationBefore!==null)assert.deepEqual(generationBefore.items.map(item=>item.tdd_root).sort(),[...roots].sort());
  async function generate(id,expected){
    const target=targets[id];
    async function prepare(contentMode){
      const start=performance.now(),value=await run('delivery.prepare',{tddRootId:id,version,...(contentMode===undefined?{}:{contentMode})});
      const wallMs=performance.now()-start;
      assert.equal(value.tdd_root,id);assert.equal(value.target_file,target);assert.equal(value.version,version);
      let bytes,readMs=null;
      if(mode==='cli'){
        assert.equal(Object.hasOwn(value,'content'),false);
        bundleDirectories.push(path.dirname(value.bundle_path));
        const startRead=performance.now();bytes=fs.readFileSync(value.bundle_path);readMs=performance.now()-startRead;
      }else{
        assert.equal(typeof value.content,'string');assert.equal(Object.hasOwn(value,'bundle_path'),false);
        assert.equal(value.target_state,fs.existsSync(target)?'loaded':'absent');
        bytes=Buffer.from(value.content,'utf8');
      }
      assert.equal(bytes.length,value.bytes);assert.equal(hash(bytes),value.sha256);
      observations.deliveries.push({tddRoot:id,contentMode:contentMode??'default',bytes:bytes.length,wallMs,readMs,rssBytes:process.memoryUsage().rss});
      return {...value,content:bytes.toString('utf8')};
    }
    let delivery=await prepare();
    const body=delivery.content;
    if(round===2&&id===rootTest){
      const explicit=await prepare('inline');
      for(const key of ['version','tdd_root','target_file','source_file','sha256','bytes','content'])assert.equal(explicit[key],delivery[key],key);
      const referenced=await prepare('references'),carrier=JSON.parse(referenced.content);
      assert.equal(carrier.mode,'generation-content-references');
      assert.equal(carrier.content_refs.map(readTexts(carrier.texts)).join(''),delivery.content);
      assert.notEqual(referenced.sha256,delivery.sha256);
      for(const key of ['version','tdd_root','target_file','source_file'])assert.equal(referenced[key],delivery[key],key);
      delivery=referenced;
    }
    if(id===rootTest){
      for(const [requirementId,content] of prdChunks(round)){
        if(requirementId!==prd)assert.ok(body.includes(content.trim()),'Root delivery carries full requirement '+requirementId);
      }
    }
    await host.generate(delivery,body);assert.deepEqual(fs.readFileSync(target),expected);
    const receipt=await run('generation.registerReceipt',{generationToken:delivery.generation_token});
    assert.equal(receipt.artifact_sha256,createHash('sha256').update(fs.readFileSync(target)).digest('hex'));
    return delivery.generation_token;
  }
  for(const id of roots){
    const target=targets[id],bindings=generationFacts.artifacts.filter(binding=>binding.tdd_root===id||binding.target_file===target);
    assert.deepEqual(bindings,[{tdd_root:id,target_file:target}]);
    const owner=generationFacts.facts.get(id);assert.ok(owner&&owner.layer==='tdd'&&owner.role==='root');
    const expected=Buffer.from(artifactFor({target_file:target}),'utf8'),current=fs.existsSync(target)?fs.readFileSync(target):null;
    if(current===null||!current.equals(expected)){
      generated.push(id);await generate(id,expected);continue;
    }
    if(generationBefore!==null){
      const items=generationBefore.items.filter(item=>item.tdd_root===id||item.target_file===target);
      assert.equal(items.length,1,'An unchanged artifact needs one actual owner status: '+id);
      const item=items[0],sha256=createHash('sha256').update(current).digest('hex');
      assert.equal(item.tdd_root,id);assert.equal(item.target_file,target);assert.equal(item.artifact_state,'loaded');assert.equal(item.artifact_sha256,sha256);
      assert.deepEqual(item.findings,[],'An unchanged artifact needs current valid reuse or receipt evidence: '+id);
      assert.equal((generationBefore.pending_origin_targets??[]).some(origin=>origin.tdd_root===id||origin.target_file===target),false);
      assert.equal((generationBefore.retirements??[]).some(retirement=>retirement.tdd_root===id||retirement.target_file===target),false);
      if(item.receipt_present)assert.equal(item.receipt_artifact_sha256,sha256);
      else assert.equal(item.delivery_present,false,'A delivery without a receipt is not normal baseline reuse');
    }else{
      assert.deepEqual(verificationBefore.findings.filter(finding=>!finding.tdd_root||!finding.target_file||finding.tdd_root===id||finding.target_file===target),[]);
    }
    reused.push(id);
  }
  if(round===1){
    const target=targets[greet],neighbor=fs.readFileSync(targets[obsolete]);
    const rollback={kind:'artifacts',tddRootIds:[greet]};
    const preview=await run('version.revert',{version,rollback,preview:true});
    const after=await run('version.revert',{version,rollback,confirm:true,expectedFingerprint:preview.fingerprint});
    assert.equal(after.rollback.kind,'artifacts');assert.ok(after.rollback.restored_files.includes(target));
    assert.equal(fs.existsSync(target),false,'The explicitly selected new artifact returns to absence');
    assert.deepEqual(fs.readFileSync(targets[obsolete]),neighbor);
    assert.equal((await run('version.inspect',{version})).phase,'tdd-confirm','Artifact revert keeps confirmed design');
    await generate(greet,Buffer.from(artifactFor({target_file:target}),'utf8'));
  }
  const verification=await run('generation.verifyReceipts',{version});assert.equal(verification.passed,true);assert.deepEqual(verification.findings,[]);
  const inspection=await run('version.inspect',{version});
  const required=inspection.acceptance.required_runs;
  assert.deepEqual(required.map(item=>item.id).sort(),['module_leaf','module_root','module_root_independent','quality_leaf','quality_root','unit_greeting','unit_obsolete']);
  const acceptance=await host.acceptance(inspection.acceptance,version),seen=new Set();
  await run('acceptance.set',acceptance);
  async function checkAttempt(operation,{failedId,retained=new Map()}={}){
    fs.writeFileSync(runLog,'');
    const start=performance.now(),result=await call(operation,operation==='version.confirm'?{version}:undefined);
    const callWallMs=performance.now()-start;
    const runs=required.map(item=>item.id).filter(id=>!retained.has(id));
    const events=collectRuns(runs,acceptance.plan,retained,failedId);
    if(failedId!==undefined){
      assert.equal(result.ok,false,JSON.stringify(result));assert.equal(result.code,'ACCEPTANCE_FAILED');
      const observed=await run('version.inspect',{version});assert.notEqual(observed.confirmation.state,'valid');
      assert.equal(observed.acceptance.complete,false);
      assert.deepEqual(observed.acceptance.uncovered_runs,[failedId]);
      return assertEvidence(required,observed.acceptance.evidence,seen,retained,failedId);
    }
    const data=good(result),outcome=operation==='version.confirm'?data.acceptance:data;
    if(operation==='version.confirm')assert.equal(data.passed,true);
    assert.deepEqual({ran:outcome.ran,passed:outcome.passed,exitCode:outcome.exitCode,complete:outcome.layered.complete},
      {ran:true,passed:true,exitCode:0,complete:true});
    assert.deepEqual(outcome.layered.uncovered_runs,[]);
    assert.equal(outcome.layered.evidence.length,required.length);
    const evidence=assertEvidence(required,outcome.layered.evidence,seen,retained);
    if(retained.size===0)observations.attempts.push({operation,runIds:[...runs].sort(),ran:outcome.ran,passed:outcome.passed,exitCode:outcome.exitCode,callWallMs,
      firstStartToLastFinishMs:Math.max(...evidence.map(item=>Date.parse(item.finished_at)))-Math.min(...evidence.map(item=>Date.parse(item.started_at))),
      maxSampledTestRssBytes:Math.max(...events.map(event=>event.rssBytes))});
    return evidence;
  }
  if(round===1)await checkAttempt('acceptance.run');
  let finalEvidence=await checkAttempt('version.confirm');
  if(round===1){
    await checkAttempt('version.confirm');
    const failedId='module_root_independent';
    let failedAttempt;
    fs.writeFileSync(failRoot,'exercise a real root test failure');
    try{failedAttempt=await checkAttempt('version.confirm',{failedId});}
    finally{fs.unlinkSync(failRoot);}
    const failedEvidence=failedAttempt.find(record=>record.run_id===failedId);
    assert.ok(failedEvidence);
    const retained=new Map(failedAttempt.filter(record=>record.status==='passed').map(record=>[record.run_id,record]));
    assert.equal(retained.size,required.length-1);
    const previousEvents=fs.readFileSync(runLog);
    const blocked=await call('version.merge',{version});
    assert.equal(blocked.ok,false,JSON.stringify(blocked));assert.equal(blocked.code,'CONFIRMATION_REQUIRED');
    assert.deepEqual(fs.readFileSync(runLog),previousEvents);
    finalEvidence=await checkAttempt('version.confirm',{retained});
    const retried=await run('version.inspect',{version});
    assert.equal(retried.confirmation.state,'valid');
    assert.deepEqual(retried.acceptance.evidence.find(record=>record.evidence_id===failedEvidence.evidence_id),failedEvidence);
  }
  const finalEvents=fs.readFileSync(runLog);
  const merged=await run('version.merge',{version});assert.equal(merged.version,version);assert.equal(merged.git,'committed');assert.equal(merged.tag_created,true);
  assert.deepEqual(fs.readFileSync(runLog),finalEvents,'Merge consumes the final attempt without executing TEST');
  const historical=await run('version.inspect',{version});assert.equal(historical.confirmation.state,'not_applicable');
  assert.equal(historical.acceptance.complete,true);
  assert.equal(historical.acceptance.evidence.length,required.length);
  for(const record of finalEvidence)assert.deepEqual(historical.acceptance.evidence.find(item=>item.evidence_id===record.evidence_id),record);
  recordStorage(version,'merged');
  const accepted=await readGraph(version,'merged');assertPath(accepted,round===1?provider:replacement);
  if(parent!==null){
    const observed=await readGraph(base,'parent-after-merge');
    assert.deepEqual(graphIdentity(observed),graphIdentity(parent));assert.deepEqual(graphMeaning(observed),graphMeaning(parent));
  }
  console.log(JSON.stringify({ok:true,data:{mode,version,merged:true,cloned:!!configuration.clone,requiredRuns:required.length,
    decisions:decisionsSeen,generated,reused,basedOn:opened.based_on,profile:policy.capabilities.spec_evolution,
    packageVersion:packageVersion(policy),bundleDirectories,observations,internalReadBytes:null,peakTestProcessRssBytes:null}}));
}
`;

const INSTALLED_ROLE_FLOW = String.raw`
const rolePrd='[PRD]-roles', roleFsd='[FSD]-roles', roleTdd='[TDD]-roles_greet';
const roleRequirement=rolePrd+':greet', roleResponsibility=roleFsd+':greet';
const roleModule=roleFsd+':TEST', roleUnit=roleTdd+':TEST', oldTest='[TDD]-roles_tests';
const roleImplementation='src/roles_greet.mjs', roleModuleFile='tests/roles_module.test.mjs', roleUnitFile='tests/roles_unit.test.mjs';
const roleProtocol='spec-evolution/1', migrationProtocol='spec-migration/1';
const legacySchema='ait-specgraph/1', directSchema='ait-specgraph/2';
const scenario=configuration.roleScenario, version=configuration.version;
const legacy=scenario==='historical', conversion=scenario==='conversion';
const request='承接真实问候约束及其模块与单测。';
const prdRootBody=spec(rolePrd,'问候规划','角色验证项目的完整需求。');
const prdReqBody=(name,result)=>spec(roleRequirement,'问候约定',
  '**用户故事:** 作为访客，我希望收到包含原名的问候，以便确认服务可用。\n\n#### 验收标准\n1. WHEN 输入 '+name+' THEN 系统 SHALL 返回 '+result+'。');
const fsdRootMarker='Roles fixture module narrative.';
const fsdRootBody=spec(roleFsd,'问候模块',fsdRootMarker,true);
const fsdRoleBody=spec(roleResponsibility,'生成问候','组合固定前缀与顾客姓名。',true)+
  'export function greet(name: string): string;\n输入必填字符串。类型错误返回 USAGE_ERROR，成功返回带名称的问候。\n';
const fsdTestBody=spec(roleModule,'TEST 模块验收',
  '#### 验收标准\n1. WHEN 模块处理雪 THEN 模块验收 SHALL 断言 Hello, 雪!。\n2. WHEN 输入数字 THEN SHALL 断言 USAGE_ERROR，随后输入 Ada 仍成功。\n3. WHEN 输入空字符串 THEN SHALL 断言 Hello, !。',true);
const tddRootMarker='Roles fixture implementation narrative.';
const tddRootBody=spec(roleTdd,'问候实现',tddRootMarker+' 导出 greet，保留原名和固定前缀，非字符串抛出 USAGE_ERROR。');
const tddTestBody=spec(roleUnit,'TEST 文件单测','#### 验收标准\n1. WHEN greet 接收 Ada THEN 文件单测 SHALL 断言 Hello, Ada!。\n2. WHEN greet 接收数字 THEN SHALL 断言 USAGE_ERROR。');
const legacyTddBody=spec(oldTest,'旧测试文件','保留模块、制品单测和测试文件自己的运行边界。');
const legacyTestBody=spec(oldTest+':TEST','TEST 旧测试文件','#### 验收标准\n1. WHEN 选择旧测试文件的质量场景 THEN SHALL 实际断言空名称结果、非字符串拒绝及其后的成功调用。\n2. WHEN 模块或单测选择同一文件 THEN SHALL 分开验证 Unicode 问候与 Ada 问候。');
const roleOwners=[
  {id:roleTdd,kind:'tdd-root',file:fileOf(roleTdd),target:roleImplementation},
  ...(legacy?[{id:oldTest,kind:'tdd-root',file:fileOf(oldTest),target:roleModuleFile}]:[
    {id:roleModule,kind:'fsd-test',file:fileOf(roleFsd),target:roleModuleFile},
    {id:roleUnit,kind:'tdd-test',file:fileOf(roleTdd),target:roleUnitFile},
  ]),
];
const historicalRelation={src:roleRequirement,dst:roleResponsibility,rel:'derives'};
const historicalTestLink={src:roleModule,dst:oldTest,rel:'details'};
const roleEdges=[{src:rolePrd,dst:roleFsd,rel:'derives'},{src:roleResponsibility,dst:roleTdd,rel:'details'},
  ...(legacy?[historicalRelation,historicalTestLink]:[])];
const roleRunIds=['role_module','role_quality','role_unit'];
const migrationSources={
  prd:[rolePrd,roleRequirement],
  fsd:[roleFsd,roleResponsibility,roleModule],
  tdd:[roleTdd,roleUnit,oldTest,oldTest+':TEST'],
};

function roleChunks(delta,fileRoot,layer,entries){
  const file=fileOf(fileRoot);
  return entries.map(([id,body,role],index)=>{
    delta.nodes.set.push(node(id,file,layer,role==='root'?null:fileRoot,role));
    return {id,action:'add',reason:'建立本场景的完整契约',content:body,placement:{file,after_chunk:index===0?null:entries[index-1][0]}};
  });
}
function ownedFile(id,target){return legacy?{tdd_root:id,target_file:target}:{owner_chunk:id,target_file:target};}
function roleBinding(test,kind,subject,unitTargets,runs,useOldTest=legacy){
  return {test_chunk:test,kind,subjects:[subject],child_tests:[],unit_targets:unitTargets,test_tdd_roots:useOldTest?[oldTest]:[],
    runs:runs.map(id=>({id,scenario_chunk:useOldTest&&kind==='module'?oldTest+':TEST':null,...(useOldTest?{test_tdd_root:oldTest}:{})}))};
}
function moduleBindingForRoles(units){
  return roleBinding(roleModule,'module',roleResponsibility,units,legacy?['role_module']:['role_module','role_quality']);
}
async function roleAnalyze(method,intent,params={}){
  const before=projectFiles();
  const value=await run(method,{...intent,evolution:{protocol:roleProtocol,kind:'analyze',...params}});
  assert.equal(value.mode,'discussion-context');
  assert.equal(value.version,version);
  assert.equal(typeof value.context_token,'string');
  assert.deepEqual(projectFiles(),before,'Role discussions have no project writes');
  return value;
}
function roleApply(method,intent,discussion,proposal,params={}){
  return call(method,{...intent,contextToken:discussion.context_token,
    evolution:{protocol:roleProtocol,kind:'apply',...params,...proposal}});
}
function migrationChoices(discussion,layer,artifacts=[]){
  const original=discussion.evolution.migration;
  assert.equal(original.source_graph_schema,legacySchema);
  assert.equal(original.target_graph_schema,directSchema);
  assert.equal(original.baseline_fingerprint,migration.baselineFingerprint);
  assert.deepEqual(original.required_dispositions.map(({id})=>id).sort(),[...migrationSources[layer]].sort(),layer);
  const chunks=original.required_dispositions.map(({id,file,layer:sourceLayer,hash:before_hash})=>{
    const source=original.sources.find(row=>row.id===id);
    assert.ok(source,id);
    assert.deepEqual([source.file,source.layer,sourceLayer,source.hash,hash(source.content)],[file,layer,layer,before_hash,before_hash],id);
    return {source_id:id,before_hash,action:'replace',target_ids:id===oldTest||id===oldTest+':TEST'?[roleModule,roleUnit]:[id],
      reason:'从原版本承接完整规格与原测试判据'};
  });
  return {protocol:migrationProtocol,chunks,artifacts,auxiliary_files:[]};
}
function oldArtifactDisposition(discussion,target,owner,expectedBytes){
  const source=discussion.evolution.migration.artifacts.find(row=>row.path===target);
  assert.ok(source,'Old artifact must be in the frozen source catalog');
  assert.equal(source.sha256,hash(expectedBytes));
  assert.equal(source.old_tdd_root,target===roleModuleFile?oldTest:roleTdd);
  return {source_path:source.path,before_sha256:source.sha256,action:'regenerate',target_owner_chunk:owner,
    reason:'以相同项目路径与批准的新图属主交付实际更新的文件'};
}
function assertRoleGraph(value,expectedVersion){
  const facts=graphFactsDirect(value);
  assert.deepEqual(facts.edges.map(canonicalFact).sort(),roleEdges.map(canonicalFact).sort());
  for(const item of value.specs){
    assert.equal(item.version,expectedVersion);
    assert.equal(item.uri,'spec:'+item.type+':'+expectedVersion+':'+item.chunk_id);
  }
  assert.deepEqual(facts.owners,roleOwners.map(({id,target})=>canonicalFact([id,target])).sort());
  for(const {id,kind,file,target} of roleOwners){
    const info=facts.nodes.get(id);
    assert.equal(info.file,file);
    assert.equal(info.metadata.role,kind==='tdd-root'?'root':'test');
    assert.equal(info.metadata.containingChunk,kind==='tdd-root'?null:kind==='fsd-test'?roleFsd:roleTdd);
    assert.deepEqual(info.metadata.artifact_binding,legacy?{owner:id,target,tdd:file}:{owner:id,target});
    if(kind!=='tdd-root')assert.ok(facts.edges.every(edge=>edge.src!==id&&edge.dst!==id),'TEST has no business endpoints');
  }
  if(!legacy){
    assert.equal(facts.nodes.has(oldTest),false);
    assert.deepEqual(facts.nodes.get(roleModule).metadata.test_coverage.unitTargets,[roleUnit]);
    assert.deepEqual(facts.nodes.get(roleUnit).metadata.test_coverage.subjects,[roleTdd]);
  }
  return facts;
}
function graphFactsDirect(value){
  const nodes=new Map(value.specs.map(item=>[item.chunk_id,item]));
  const uris=new Map(value.specs.map(item=>[item.uri,item.chunk_id]));
  assert.equal(nodes.size,value.specs.length);assert.equal(uris.size,value.specs.length);
  return {nodes,edges:value.edges.map(({src,dst,rel})=>{
    assert.ok(uris.has(src)&&uris.has(dst),'Graph edge must use the version URI of each endpoint');
    return {src:uris.get(src),dst:uris.get(dst),rel};
  }),owners:value.specs.flatMap(item=>{
    const binding=item.metadata.artifact_binding;
    return binding===undefined?[]:[canonicalFact([binding.owner,binding.target])];
  }).sort()};
}
function roleProgram(target){
  if(target===roleImplementation)return (legacy?'// Original Node implementation\n':'// Direct graph implementation\n')+
    'export function greet(name) { if (typeof name !== "string") throw Object.assign(new TypeError("string required"), { code: "USAGE_ERROR" }); return "Hello, " + name + "!"; }\n';
  const runs=legacy?roleRunIds:target===roleModuleFile?['role_module','role_quality']:['role_unit'];
  const checks={
    role_module:'assert.equal(greet("雪"), "Hello, 雪!");',
    role_unit:'assert.equal(greet("Ada"), "Hello, Ada!");',
    role_quality:'assert.equal(greet(""), "Hello, !");',
  };
  const lines=[
    'import assert from "node:assert/strict";', 'import nodeTest from "node:test";', 'import fs from "node:fs";',
    'import { createHash } from "node:crypto";', 'import { greet } from "../src/roles_greet.mjs";',
    'const run = process.argv[2];', 'assert.ok('+JSON.stringify(runs)+'.includes(run), "Invalid declared run");',
    'const digest = file => createHash("sha256").update(fs.readFileSync(new URL(file, import.meta.url))).digest("hex");',
    'const log = state => fs.appendFileSync(process.env.AIT_DOGFOOD_RUN_LOG, JSON.stringify({run,state,pid:process.pid,test:digest(import.meta.url),implementation:digest("../src/roles_greet.mjs")}) + "\\n");',
    'nodeTest(run, () => {', '  log("started");',
    ...runs.map(id=>'  if (run === '+JSON.stringify(id)+') '+checks[id]),
    '  assert.throws(() => greet(42), { code: "USAGE_ERROR" });',
    '  assert.equal(greet("Ada"), "Hello, Ada!");', '  log("passed");', '});',
  ];
  return lines.join('\n')+'\n';
}
async function generateRole(owner,originalBytes){
  const {id,kind,file,target}=owner;
  const delivery=await run('delivery.prepare',{version,...(legacy?{tddRootId:id}:{ownerChunkId:id})});
  let bytes;
  if(mode==='cli'){
    assert.equal(Object.hasOwn(delivery,'content'),false);
    assert.equal(Object.hasOwn(delivery,'target_state'),false);
    assert.ok(path.isAbsolute(delivery.bundle_path));
    bundleDirectories.push(path.dirname(delivery.bundle_path));
    bytes=fs.readFileSync(delivery.bundle_path);
  }else{
    assert.equal(Object.hasOwn(delivery,'bundle_path'),false);
    bytes=Buffer.from(delivery.content,'utf8');
  }
  assert.equal(delivery.version,version);
  assert.equal(delivery.target_file,target);
  assert.ok(typeof delivery.generation_token==='string'&&delivery.generation_token.length>0);
  assert.equal(delivery.bytes,bytes.length);assert.equal(delivery.sha256,hash(bytes));
  const body=bytes.toString('utf8');
  assert.ok(body.includes('<!-- @id:'+id+' -->'),'Complete selected design must be in the real bundle');
  if(mode==='node')assert.equal(delivery.target_state,fs.existsSync(target)?'loaded':'absent');
  if(originalBytes!==undefined){
    const marker='\n### Exact current target content\n\n';
    const offset=body.lastIndexOf(marker);
    assert.ok(offset>=0,'Expected complete original target bytes in the installed delivery');
    assert.deepEqual(Buffer.from(body.slice(offset+marker.length),'utf8'),originalBytes);
  }
  const assertOwner=value=>{
    if(legacy||kind==='tdd-root')assert.equal(value.tdd_root,id);
    else assert.equal(Object.hasOwn(value,'tdd_root'),false);
    if(!legacy)assert.deepEqual([value.owner_chunk_id,value.owner_file,value.owner_kind],[id,file,kind]);
  };
  assertOwner(delivery);
  if(!legacy){
    assert.equal(body.split(fsdRootMarker).length-1,kind==='fsd-test'?1:0,'Module root body is present only as a tested root');
    assert.equal(body.split(tddRootMarker).length-1,kind==='fsd-test'?0:1,'TDD root body is included once in its owned file and unit deliveries');
    if(kind==='tdd-test')assert.ok(body.includes(roleProgram(roleImplementation).trim()),'Unit design has the actual immutable implementation input');
  }
  const before=projectFiles();
  fs.mkdirSync(path.dirname(target),{recursive:true});
  fs.writeFileSync(target,roleProgram(target));
  before.set(target,fs.readFileSync(target));
  assert.deepEqual(projectFiles(),before,'The generator modifies only the selected file');
  const generationToken=JSON.parse(JSON.stringify(delivery.generation_token));
  const receipt=await run('generation.registerReceipt',{generationToken});
  assertOwner(receipt);
  if(!legacy){
    const registered=projectFiles();
    assert.deepEqual(await run('generation.registerReceipt',{generationToken}),receipt);
    assert.deepEqual(projectFiles(),registered,'The same receipt token does not append another record');
  }
  assert.deepEqual([receipt.version,receipt.target_file,receipt.bundle_sha256,receipt.artifact_sha256],
    [version,target,delivery.sha256,hash(fs.readFileSync(target))]);
  return {id,kind,file,target,artifactSha256:receipt.artifact_sha256,deliveryBytes:bytes.length};
}
async function confirmRoleRuns(){
  const inspection=await run('version.inspect',{version});
  const ids=inspection.acceptance.required_runs.map(run=>run.id).sort();
  assert.deepEqual(ids,roleRunIds);
  const runOwner=(id)=>id==='role_unit'?roleUnit:id==='role_quality'&&legacy?oldTest+':TEST':roleModule;
  const runTarget=(id)=>id==='role_unit'&&!legacy?roleUnitFile:roleModuleFile;
  const runs=ids.map(id=>({id,testChunkId:runOwner(id),command:'"'+process.execPath+'" "'+runTarget(id)+'" '+id}));
  for(const row of inspection.acceptance.required_runs){
    assert.equal(row.test_chunk,runOwner(row.id));
    if(legacy)assert.equal(row.test_tdd_root,oldTest);
    else assert.equal(Object.hasOwn(row,'test_tdd_root'),false);
  }
  await run('acceptance.set',{command:'node --test',plan:{protocol:roleProtocol,version,runs}});
  fs.writeFileSync(runLog,'');
  const confirmed=await run('version.confirm',{version});
  assert.equal(confirmed.passed,true);
  const {ran,passed,exitCode,layered}=confirmed.acceptance;
  assert.deepEqual({ran,passed,exitCode}, {ran:true,passed:true,exitCode:0});
  assert.equal(layered.complete,true);
  const log=fs.readFileSync(runLog,'utf8');
  const events=log.trim().split('\n').map(line=>JSON.parse(line));
  assert.equal(events.length,ids.length*2);
  for(const id of ids){
    const evidence=layered.evidence.find(entry=>entry.run_id===id);
    assert.equal(evidence.test_chunk,runOwner(id));
    assert.deepEqual([evidence.status,evidence.exit_code,evidence.reason,evidence.log_ref],['passed',0,null,null]);
    assert.ok(evidence.evidence_id&&Date.parse(evidence.started_at)<=Date.parse(evidence.finished_at));
    const runEvents=events.filter(event=>event.run===id);
    assert.deepEqual(runEvents.map(event=>event.state),['started','passed']);
    assert.equal(runEvents[0].pid,runEvents[1].pid);
    for(const event of runEvents)assert.deepEqual([event.test,event.implementation],[runTarget(id),roleImplementation].map(file=>hash(fs.readFileSync(file))));
  }
  assert.equal(new Set(events.map(entry=>entry.pid)).size,ids.length,'Each test scenario uses its own process');
  const position=(id,state)=>events.findIndex(event=>event.run===id&&event.state===state);
  for(const id of legacy?['role_module']:['role_module','role_quality']){
    assert.ok(position('role_unit','passed')<position(id,'started'),id+' starts after its actual file unit prerequisite passes');
  }
  if(legacy)assert.ok(position('role_quality','passed')<position('role_module','started'));
  const hostCommit=fixtureGit(process.cwd(),['rev-parse','HEAD']);
  assert.equal(confirmed.code_result,hostCommit);
  const merged=await run('version.merge',{version});
  assert.deepEqual([merged.version,merged.git,merged.tag_created],[version,'committed',true]);
  assert.equal(fs.readFileSync(runLog,'utf8'),log,'Merge runs no additional TEST process');
  const history=await run('version.inspect',{version});
  assert.equal(history.acceptance.complete,true);
  const byRun=entries=>[...entries].sort((left,right)=>left.run_id.localeCompare(right.run_id));
  assert.deepEqual(byRun(history.acceptance.evidence),byRun(layered.evidence));
  assert.equal(history.bindings.code_result,hostCommit);
  assert.equal(fixtureGit(process.cwd(),['rev-parse','HEAD']),hostCommit);
  assert.equal(history.bindings.docs_ref,version);
  // The merged metadata stores the tag as its document anchor.
  assert.equal(history.bindings.docs_commit,null);
  const docs=path.resolve('project-docs');
  assert.equal(merged.commit,fixtureGit(docs,['rev-parse','refs/tags/'+version+'^{commit}']));
  assert.equal(merged.commit,fixtureGit(docs,['rev-parse','HEAD']));
  return {ran,passed,exitCode,runIds:ids,evidence:layered.evidence};
}

if(conversion){
  const cloned=await run('project.clone',{docsUrl:configuration.clone.docsUrl,branch:'main',docsBranch:'main'});
  assert.equal(cloned.resumed,false);
  assert.equal(path.relative(process.cwd(),cloned.directory),'');
  assert.equal(path.relative(path.resolve('project-docs'),cloned.docs.path),'');
  assert.equal(cloned.docs.url,configuration.clone.docsUrl);
  assert.ok(fs.statSync(cloned.wrapper).isFile());
  assert.deepEqual({host:cloned.host.commit,docs:cloned.docs.commit},configuration.expectedHeads);
}
const sourceSnapshot=conversion?{graph:await readGraph(configuration.basedOn,'historical-parent'),module:fs.readFileSync(roleModuleFile),implementation:fs.readFileSync(roleImplementation),
  acceptance:(await run('version.inspect',{version:configuration.basedOn})).acceptance}:null;
if(scenario==='fresh'||legacy){
  fs.writeFileSync('.gitignore','project-docs/\n');
  fixtureGit(process.cwd(),['init','--initial-branch=main','--template=']);
  fixtureGit(process.cwd(),['add','--','.gitignore']);
  fixtureGit(process.cwd(),['commit','-m','Independent role fixture host']);
  const init=await run('project.init',{});
  assert.equal(init.specification_state,'empty');
  const empty=await readGraph(undefined,'empty-baseline');
  assert.deepEqual([empty.specs,empty.edges],[[],[]]);
  if(legacy){
    await seedGraphOne();
    await bindFixtureRepositories();
  }
}
if(conversion){
  const old=await run('version.status',{version:configuration.basedOn});
  assert.equal(old.phase,'merged');assert.equal(old.graph_schema,legacySchema);
  const prior=graphFactsDirect(sourceSnapshot.graph);
  for(const edge of [historicalRelation,historicalTestLink])assert.ok(prior.edges.some(row=>canonicalFact(row)===canonicalFact(edge)));
  assert.equal(prior.nodes.get(oldTest).metadata.artifact_binding.target,roleModuleFile);
  for(const id of [roleModule,roleUnit])assert.deepEqual(prior.nodes.get(id).metadata.test_coverage.testTdds,[fileOf(oldTest)]);
  const parent=sourceSnapshot.graph;
  await run('project.init',{refreshWrapper:true});
  assert.deepEqual(graphMeaning(await readGraph(configuration.basedOn,'after-refresh')),graphMeaning(parent));
  assert.deepEqual(fs.readFileSync(roleModuleFile),sourceSnapshot.module);
}
const candidatePolicy=await run('governance.getPolicy');
assert.equal(packageVersion(candidatePolicy),configuration.packageVersion);
assert.equal(candidatePolicy.capabilities.direct_test_artifacts,1);
let migration;
if(conversion){
  const prior=candidatePolicy.migration;
  assert.deepEqual([prior.source_profile,prior.source_graph_schema,prior.target_graph_schema,prior.eligible,prior.blockers],
    [roleProtocol,legacySchema,directSchema,true,[]]);
  assert.match(prior.baseline_fingerprint,/^[a-f0-9]{64}$/);
  migration={protocol:migrationProtocol,baselineFingerprint:prior.baseline_fingerprint};
}else if(scenario==='fresh'||scenario==='iteration')assert.equal(candidatePolicy.migration,undefined);
const opened=await run('version.create',{version,...(migration===undefined?{}:{migration})});
assert.deepEqual([opened.based_on,opened.graph_schema],[configuration.basedOn,legacy?legacySchema:directSchema]);
if(conversion){
  assert.deepEqual([opened.migration.source_graph_schema,opened.migration.target_graph_schema,opened.migration.baseline_fingerprint],
    [legacySchema,directSchema,migration.baselineFingerprint]);
  const current=await readGraph(version,'conversion-before-design');
  assert.deepEqual([current.specs,current.edges],[[],[]]);
  assert.deepEqual(fs.readFileSync(roleModuleFile),sourceSnapshot.module);
  assert.deepEqual(fs.readFileSync(roleImplementation),sourceSnapshot.implementation);
}
const prdIntent={id:rolePrd}, fsdIntent={id:roleFsd,parent:rolePrd}, tddIntent={id:roleTdd,parent:roleResponsibility};
const originalRequirement=prdReqBody('Ada','Hello, Ada!'), nextRequirement=prdReqBody('雪','Hello, 雪!');
const prdParams={userRequest:scenario==='iteration'?'把现有问候验收样例改为雪，保留原需求身份。':request,
  ...(conversion?{includeChunkIds:migrationSources.prd}:{})};
const prdDiscussion=await roleAnalyze('prd.create',prdIntent,prdParams);
assert.equal(prdDiscussion.evolution.original_request,prdParams.userRequest);
const prdDelta=graph();
let prdDecisions;
if(scenario==='iteration'){
  const inherited=await readGraph(version,'iteration-inherited');
  assertRoleGraph(inherited,version);
  const documents=prdDiscussion.evolution.sources.filter(source=>source.projection==='document'&&source.file===fileOf(rolePrd)&&source.view==='current');
  assert.deepEqual(documents.map(({content})=>content),[prdRootBody+originalRequirement]);
  prdDecisions=[{id:roleRequirement,action:'modify',reason:'在原验收条款中改用 Unicode 姓名',content:nextRequirement}];
}else{
  prdDecisions=roleChunks(prdDelta,rolePrd,'prd',[[rolePrd,prdRootBody,'root'],[roleRequirement,originalRequirement,'responsibility']]);
}
const prdProposal={decisions:prdDecisions,graph:prdDelta};
if(conversion){
  const before=prdDiscussion.evolution.migration.sources.find(source=>source.id===roleRequirement);
  assert.equal(before.content,originalRequirement);
  assert.equal(before.hash,hash(originalRequirement));
  prdProposal.migration=migrationChoices(prdDiscussion,'prd');
}
const written=good(await roleApply('prd.create',prdIntent,prdDiscussion,prdProposal,prdParams));
const applied=written.evolution.decisions;
assert.deepEqual(applied,prdDecisions.map(({id,action})=>({id,action})));
const prdConfirmation=await run('prd.confirm');
assert.equal(prdConfirmation.phase,'prd-confirm');
if(conversion){
  const progress=(await run('version.inspect',{version})).evolution.migration;
  assert.deepEqual([...progress.pending_source_ids].sort(),[...migrationSources.fsd,...migrationSources.tdd].sort());
}
if(scenario==='iteration'){
  const next=await roleAnalyze('fsd.create',fsdIntent);
  const prdDocuments=next.evolution.sources.filter(source=>source.projection==='document'&&source.file===fileOf(rolePrd)&&source.view==='current');
  assert.deepEqual(prdDocuments.map(({content})=>content),[prdRootBody+nextRequirement]);
  assert.deepEqual(next.evolution.upstream_changes.map(({source_id,before,after})=>({source_id,before,after})),
    [{source_id:roleRequirement,before:originalRequirement,after:nextRequirement}]);
  assertRoleGraph(await readGraph(version,'iteration-after-prd'),version);
  console.log(JSON.stringify({ok:true,data:{scenario,version,basedOn:opened.based_on,graphSchema:opened.graph_schema,decisions:applied,bundleDirectories}}));
}else {
  const fsdParams=conversion?{includeChunkIds:migrationSources.fsd}:{};
  const fsdDiscussion=await roleAnalyze('fsd.create',fsdIntent,fsdParams);
  const fsdDelta=graph();
  fsdDelta.add.push(roleEdges[0]);
  if(legacy)fsdDelta.add.push(historicalRelation);
  else{
    fsdDelta.artifacts.set.push(ownedFile(roleModule,roleModuleFile));
    fsdDelta.tests.set.push(moduleBindingForRoles([]));
  }
  const fsdDecisions=roleChunks(fsdDelta,roleFsd,'fsd',[
    [roleFsd,fsdRootBody,'root'],[roleResponsibility,fsdRoleBody,'responsibility'],[roleModule,fsdTestBody,'test'],
  ]);
  const fsdProposal={decisions:fsdDecisions,graph:fsdDelta};
  if(conversion){
    const original=fsdDiscussion.evolution.migration;
    assert.ok(original.edges.some(edge=>canonicalFact(edge)===canonicalFact(historicalTestLink)));
    const oldTestSource=original.artifact_sources?.find(source=>source.path===roleModuleFile);
    if(oldTestSource!==undefined){
      const bytes=Buffer.from(oldTestSource.content,oldTestSource.encoding);
      assert.deepEqual(bytes,sourceSnapshot.module);
      assert.equal(oldTestSource.byte_length,bytes.length);
      assert.equal(oldTestSource.sha256,hash(bytes));
    }
    assert.match(sourceSnapshot.module.toString('utf8'),/greet\("雪"\).*Hello, 雪!/);
    assert.match(sourceSnapshot.module.toString('utf8'),/greet\("Ada"\).*Hello, Ada!/);
    fsdProposal.migration=migrationChoices(fsdDiscussion,'fsd');
  }
  if(scenario==='fresh'){
    const before=projectFiles();
    for(const illegal of [historicalRelation,{src:rolePrd,dst:roleModule,rel:'derives'}]){
      const bad=await roleApply('fsd.create',fsdIntent,fsdDiscussion,{...fsdProposal,graph:{...fsdDelta,add:[...fsdDelta.add,illegal]}});
      rejectZero(bad,'SPEC_INVALID');
      assert.ok(bad.details.issues.some(issue=>issue.chunk_id===illegal.dst),JSON.stringify(bad));
      assert.deepEqual(projectFiles(),before);
    }
  }
  const acceptedFsd=good(await roleApply('fsd.create',fsdIntent,fsdDiscussion,fsdProposal,fsdParams));
  assert.ok(acceptedFsd.edges.some(edge=>canonicalFact(edge)===canonicalFact(roleEdges[0])));
  const review=await run('fsd.confirm',{reviewContext:true});
  assert.equal((await run('fsd.confirm',{review:await host.review(review)})).phase,'fsd-confirm');
  if(conversion){
    const progress=(await run('version.inspect',{version})).evolution.migration;
    assert.deepEqual([...progress.pending_source_ids].sort(),[...migrationSources.tdd].sort());
  }
  if(legacy){
    const intent={id:oldTest,parent:roleModule};
    const discussion=await roleAnalyze('tdd.create',intent);
    const delta=graph();
    delta.add.push(historicalTestLink);
    delta.artifacts.set.push(ownedFile(oldTest,roleModuleFile));
    delta.tests.set.push(roleBinding(oldTest+':TEST','unit',oldTest,[],['role_quality']),moduleBindingForRoles([]));
    const decisions=roleChunks(delta,oldTest,'tdd',[[oldTest,legacyTddBody,'root'],[oldTest+':TEST',legacyTestBody,'test']]);
    good(await roleApply('tdd.create',intent,discussion,{decisions,graph:delta}));
  }
  const tddParams=conversion?{includeChunkIds:migrationSources.tdd}:{};
  const tddDiscussion=await roleAnalyze('tdd.create',tddIntent,tddParams);
  const tddDelta=graph();
  tddDelta.add.push(roleEdges[1]);
  tddDelta.artifacts.set.push(ownedFile(roleTdd,roleImplementation));
  if(!legacy)tddDelta.artifacts.set.push(ownedFile(roleUnit,roleUnitFile));
  tddDelta.tests.set.push(roleBinding(roleUnit,'unit',roleTdd,[],['role_unit']),moduleBindingForRoles([roleUnit]));
  const tddDecisions=roleChunks(tddDelta,roleTdd,'tdd',[[roleTdd,tddRootBody,'root'],[roleUnit,tddTestBody,'test']]);
  const tddProposal={decisions:tddDecisions,graph:tddDelta};
  if(conversion){
    tddProposal.migration=migrationChoices(tddDiscussion,'tdd',[
      oldArtifactDisposition(tddDiscussion,roleImplementation,roleTdd,sourceSnapshot.implementation),
      oldArtifactDisposition(tddDiscussion,roleModuleFile,roleModule,sourceSnapshot.module),
    ]);
  }
  if(scenario==='fresh'){
    const before=projectFiles();
    for(const [delta,code,owner] of [
      [{...tddDelta,add:[...tddDelta.add,{src:roleModule,dst:roleTdd,rel:'details'}]},'SPEC_INVALID',roleTdd],
      [{...tddDelta,add:[...tddDelta.add,{src:roleResponsibility,dst:roleUnit,rel:'details'}]},'SPEC_INVALID',roleUnit],
      [{...tddDelta,artifacts:{set:[ownedFile(roleTdd,roleImplementation),ownedFile(roleUnit,roleImplementation)],remove:[]}},'TARGET_NOT_UNIQUE',roleUnit],
    ]){
      const bad=await roleApply('tdd.create',tddIntent,tddDiscussion,{...tddProposal,graph:delta},tddParams);
      rejectZero(bad,code);
      assert.ok(bad.details.issues.some(issue=>issue.chunk_id===owner),JSON.stringify(bad));
      assert.deepEqual(projectFiles(),before);
    }
  }
  const acceptedTdd=good(await roleApply('tdd.create',tddIntent,tddDiscussion,tddProposal,tddParams));
  assert.ok(acceptedTdd.edges.some(edge=>canonicalFact(edge)===canonicalFact(roleEdges[1])));
  if(legacy||conversion){
    // Coverage born during TDD is now part of the established module design.
    assert.equal((await run('fsd.revert')).phase,'fsd-creating');
    const module=await roleAnalyze('fsd.create',fsdIntent);
    if(conversion){
      assert.ok(module.background.includes(sourceSnapshot.module.toString('utf8')),
        'The installed discussion carries the complete original test while the target still has its original bytes');
    }
    good(await roleApply('fsd.create',fsdIntent,module,{decisions:[],graph:graph()}));
    const reviewed=await run('fsd.confirm',{reviewContext:true});
    assert.equal((await run('fsd.confirm',{review:await host.review(reviewed)})).phase,'fsd-confirm');
    const designs=legacy?[{intent:{id:oldTest,parent:roleModule},params:{includeChunkIds:[roleTdd,roleUnit]}},{intent:tddIntent,params:{}}]
      :[{intent:tddIntent,params:{}}];
    for(const {intent,params} of designs){
      const discussion=await roleAnalyze('tdd.create',intent,params);
      good(await roleApply('tdd.create',intent,discussion,{decisions:[],graph:graph()},params));
    }
  }
  const afterDesign=await run('version.inspect',{version});
  if(conversion)assert.deepEqual(afterDesign.evolution.migration.pending_source_ids,[]);
  // Creating unit coverage can leave the TEST chunk itself awaiting a fresh discussion.
  for(const {root_id,file} of new Map(afterDesign.evolution.pending.filter(row=>row.layer==='tdd').map(row=>[row.file,row])).values()){
    const intent={id:root_id,file};
    const context=await roleAnalyze('tdd.create',intent);
    good(await roleApply('tdd.create',intent,context,{decisions:[],graph:graph()}));
  }
  assert.equal((await run('tdd.confirm')).phase,'tdd-confirm');
  assertRoleGraph(await readGraph(version,'design-confirmed'),version);
  const generated=[];
  const originalFiles=conversion?new Map([[roleImplementation,sourceSnapshot.implementation],[roleModuleFile,sourceSnapshot.module]]):new Map();
  for(const owner of roleOwners)generated.push(await generateRole(owner,originalFiles.get(owner.target)));
  const verification=await run('generation.verifyReceipts',{version});
  assert.deepEqual([verification.passed,verification.findings],[true,[]]);
  if(mode==='node'&&!legacy){
    const status=await run('generation.status',{version});
    assert.deepEqual(status.items.map(item=>item.owner_chunk_id).sort(),roleOwners.map(({id})=>id).sort());
    for(const item of status.items){
      const receipt=generated.find(({id})=>id===item.owner_chunk_id);
      assert.deepEqual([item.owner_file,item.owner_kind,item.target_file],[receipt.file,receipt.kind,receipt.target]);
      assert.deepEqual([item.artifact_state,item.delivery_present,item.receipt_present,item.artifact_sha256,item.receipt_artifact_sha256,item.findings],
        ['loaded',true,true,receipt.artifactSha256,receipt.artifactSha256,[]]);
    }
  }
  if(conversion){
    const progress=(await run('version.inspect',{version})).evolution.migration;
    assert.deepEqual([progress.pending_source_ids,progress.pending_artifacts,progress.pending_auxiliary_files],[[],[],[]]);
    for(const [target,owner] of [[roleImplementation,roleTdd],[roleModuleFile,roleModule]]){
      const state=progress.artifact_states.find(row=>row.source_path===target);
      assert.deepEqual([state.target_owner_chunk,state.status,state.current_sha256],[owner,'verified',hash(fs.readFileSync(target))]);
    }
  }
  const outcome=await confirmRoleRuns();
  assertRoleGraph(await readGraph(version,'merged'),version);
  if(conversion){
    assert.equal((await run('version.status',{version:configuration.basedOn})).graph_schema,legacySchema);
    const historical=await readGraph(configuration.basedOn,'historical-after-conversion');
    assert.deepEqual(graphIdentity(historical),graphIdentity(sourceSnapshot.graph));
    assert.deepEqual(graphMeaning(historical),graphMeaning(sourceSnapshot.graph));
    assert.deepEqual((await run('version.inspect',{version:configuration.basedOn})).acceptance,sourceSnapshot.acceptance);
  }
  assert.equal((await run('version.status',{version})).graph_schema,legacy?legacySchema:directSchema);
  console.log(JSON.stringify({ok:true,data:{scenario,version,basedOn:opened.based_on,graphSchema:opened.graph_schema,generated,outcome,bundleDirectories}}));
}
`;

type FixtureHeads = { host: string; docs: string };

interface CycleOptions {
	repositories?: { hostUrl: string; docsUrl: string; hostBranch: "main"; docsBranch: "main" };
	clone?: { docsUrl: string };
	expectedHeads?: FixtureHeads;
	revert?: boolean;
	roleScenario?: "fresh" | "historical" | "conversion" | "iteration";
}

async function installedCycle(installation: Installation, project: string, mode: "node" | "cli", version: string,
	round: number, control: string, basedOn: string | null, options: CycleOptions = {}): Promise<Record<string, unknown>> {
	const script = path.join(installation.consumer, "installed-current-flow.mjs");
	const controller = options.roleScenario === undefined ? INSTALLED_FLOW_CONTROLLER : INSTALLED_ROLE_FLOW;
	fs.writeFileSync(script, [INSTALLED_FLOW_PLANNER, INSTALLED_FLOW_RUNTIME, controller].join("\n"));
	const historical = encodeIndexedGraph({ nodes: [], edges: [], artifacts: [], testCoverage: [], interfaceExports: [], dependencyUses: [] });
	if (!historical.ok) throw new Error(historical.code + ": " + historical.error);
	const historicalGraph = Buffer.from(historical.data).toString("base64");
	const configuration = { mode, version, round, control, basedOn, bin: installation.bin, historicalGraph,
		packageVersion: installation.manifest.version, ...options,
		userRequest: round === 1 ? "建立完整可测试问候与旧能力" : round === 2 ? "修改原问候并新增共享模块需求，保留无关旧能力" : "继续复核既有需求、模块与测试并保持原稳定身份" };
	const result = await runNode(process.execPath, [script, JSON.stringify(configuration)], project, 600_000, { env: installation.env });
	expect(result.status, result.stdout + result.stderr).toBe(0);
	const report = goodInstalledResult(parseSingleJson(result));
	for (const directory of (report.bundleDirectories ?? []) as string[]) {
		const resolved = fs.realpathSync(directory);
		if (path.dirname(resolved) !== fs.realpathSync(os.tmpdir()) || !/^ait-codegen-/.test(path.basename(resolved))) throw new Error("Unexpected returned bundle directory");
		if (!tmpDirs.includes(resolved)) tmpDirs.push(resolved);
	}
	return report;
}

function goodInstalledResult(result: CoreResult): Record<string, unknown> {
	if (!result.ok) throw new Error(result.code + ": " + result.error); return result.data;
}

async function upgradeForCurrentFlow(installation: Installation): Promise<Installation> {
	const staging = makeFixtureDirectory(), destination = makeFixtureDirectory();
	const manifestPath = path.join(staging, "package.json");
	for (const file of installation.pack.files) {
		const target = path.join(staging, file.path);
		// Windows copies the shared package's read-only attribute; create the private manifest below.
		if (target === manifestPath) continue;
		fs.mkdirSync(path.dirname(target), { recursive: true });
		fs.copyFileSync(path.join(installation.packageRoot, file.path), target);
	}
	const sourceManifest = path.join(installation.packageRoot, "package.json");
	const manifest = JSON.parse(fs.readFileSync(sourceManifest, "utf8")) as PackageManifest;
	manifest.version = manifest.version.replace(/-(?:.+)$/, "") + "-current-flow-upgrade";
	fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n", { flag: "wx" });
	const pack = await packPackage(staging, destination, true, installation.env);
	const consumer = makeFixtureDirectory();
	fs.writeFileSync(path.join(consumer, "package.json"), JSON.stringify({ private: true, type: "module" }));
	const upgraded = await installTarball(consumer, path.join(destination, pack.filename), pack, installation.env);
	expect(upgraded.manifest.version).not.toBe(installation.manifest.version);
	return upgraded;
}

async function originalGitFacts(env: NodeJS.ProcessEnv): Promise<unknown> {
	const head = await runNode("git", ["--no-optional-locks", "rev-parse", "HEAD"], PROJECT_ROOT, 60_000, { env });
	const status = await runNode("git", ["--no-optional-locks", "status", "--porcelain=v1", "-z", "--untracked-files=all"], PROJECT_ROOT, 60_000, { env });
	const index = await runNode("git", ["--no-optional-locks", "rev-parse", "--git-path", "index"], PROJECT_ROOT, 60_000, { env });
	const file = index.status === 0 ? path.resolve(PROJECT_ROOT, index.stdout.trim()) : null;
	return { head, status, index: file !== null && fs.existsSync(file) ? createHash("sha256").update(fs.readFileSync(file)).digest("hex") : "absent" };
}

function registerDogfoodFixtureHooks(): void {
	beforeEach(() => { assertDogfoodFixtureActive(); });
	afterEach((context) => {
		const timedOut = context.task.result?.errors?.some((error) => /timed out|timeout of/i.test(error.message)) ?? false;
		if (timedOut || context.task.result?.state === "fail") {
			const diagnostic = fs.mkdtempSync(path.join(os.tmpdir(), "ait-dogfood-retained-"));
			fs.writeFileSync(path.join(diagnostic, "retained-test-result.json"), JSON.stringify({
				test: context.task.name, timedOut, roots: [...tmpDirs], retained: true,
				errors: context.task.result?.errors?.map((error) => error.message) ?? [],
			}, null, 2) + "\n");
			console.error(JSON.stringify({ dogfoodTest: context.task.name, timedOut, diagnostic, retainedRoots: [...tmpDirs] }));
			if (timedOut) dogfoodTestTimedOut = true;
		}
		if (dogfoodTestTimedOut) return;
		for (const [key, value] of originalEnvironment) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
		for (const dir of tmpDirs.reverse()) {
			// 只删除本例新建的项目/安装目录及其 codegen 调用返回的独立临时目录。
			const resolved = path.resolve(dir);
			if (path.dirname(resolved) !== fs.realpathSync(os.tmpdir()) ||
				!/^ait-(dogfood|codegen|dgh)-/.test(path.basename(resolved))) {
				throw new Error(`拒绝清理未归本例所有的目录：${resolved}`);
			}
			if (context.task.result?.state === "fail") console.error(JSON.stringify({ dogfoodFixture: resolved, retained: true }));
			else fs.rmSync(resolved, { recursive: true, force: true, maxRetries: 3 });
		}
		tmpDirs = [];
		privateHome = undefined;
	});
}

describe("quality_dogfood_tests", () => {
	registerDogfoodFixtureHooks();
	it("detects a missing clean build before any pack or install and confines temporary roots", () => {
		const root = mkTmp(); fs.mkdirSync(path.join(root, "src")); fs.writeFileSync(path.join(root, "src", "index.ts"), "export {};\n");
		expect(() => assertBuild(root)).toThrowError(/npm run build/);
		expect(fs.existsSync(path.join(root, "node_modules"))).toBe(false);
		expect(fs.existsSync(path.join(root, "project-docs"))).toBe(false);
	});
});

	async function runInstalledChannel(mode: "node" | "cli", prepared: RoundPackage, ownership: boolean): Promise<void> {
		const env = { ...process.env };
		configureFixtureEnvironment(env);
		const installation = makeInstallation(prepared, env);
		const git = async (cwd: string, args: string[]): Promise<string> => {
			const result = await runNode("git", ["--no-optional-locks", ...args], cwd, 60_000, { env });
			expect(result.status, result.stderr).toBe(0);
			return result.stdout.trim();
		};
		const docs = (directory: string) => path.join(directory, "project-docs");
		const heads = async (directory: string): Promise<FixtureHeads> => {
			const host = await git(directory, ["rev-parse", "HEAD"]);
			const document = await git(docs(directory), ["rev-parse", "HEAD"]);
			return { host, docs: document };
		};
		const beforeSource = [fs.readFileSync(path.join(PROJECT_ROOT, "package.json")), fs.readFileSync(path.join(PROJECT_ROOT, "package-lock.json"))];
		const beforeOriginalGit = await originalGitFacts(env);
		if (!ownership) {
			const bootstrap = makeFixtureDirectory(), project = makeFixtureDirectory(), control = makeFixtureDirectory();
			const hostRemote = makeFixtureDirectory(), docsRemote = makeFixtureDirectory();
			for (const directory of [hostRemote, docsRemote]) await git(directory, ["init", "--bare", "--initial-branch=main", "--template="]);
			fs.writeFileSync(path.join(bootstrap, ".gitignore"), "project-docs/\n");
			for (const args of [["init", "--initial-branch=main", "--template="], ["add", "--", ".gitignore"], ["-c", "commit.gpgSign=false", "commit", "-m", "root fixture infrastructure"]]) {
				await git(bootstrap, args);
			}
			const repositories = { hostUrl: pathToFileURL(hostRemote).href, docsUrl: pathToFileURL(docsRemote).href,
				hostBranch: "main", docsBranch: "main" } as const;
			const first = await installedCycle(installation, bootstrap, mode, "v0.1", 1, control, null, { repositories });
			expect(first).toMatchObject({ merged: true, mode, profile: 1, cloned: false });
			const headsA = await heads(bootstrap);
			const docsA = treeSnapshot(path.join(docs(bootstrap), "docs"));
			const sourceA = fs.readFileSync(path.join(bootstrap, "src/greeting.mjs"));
			const compatibleArtifact = fs.readFileSync(path.join(bootstrap, "src/obsolete.mjs"));
			await git(bootstrap, ["push", "--", repositories.hostUrl, "refs/heads/main"]);
			await git(docs(bootstrap), ["push", "--", repositories.docsUrl, "refs/heads/main", "refs/tags/v0.1"]);
			const second = await installedCycle(installation, project, mode, "v0.2", 2, control, "v0.1", { clone: { docsUrl: repositories.docsUrl }, expectedHeads: headsA });
			expect(second).toMatchObject({ cloned: true, merged: true, basedOn: "v0.1" });
			expect(new Set(second.decisions as string[])).toEqual(new Set(["modify", "add"]));
			expect(second.reused).toEqual(["[TDD]-product_obsolete"]);
			expect(fs.readFileSync(path.join(project, "src/obsolete.mjs"))).toEqual(compatibleArtifact);
			const unchanged = await installedCycle(installation, project, mode, "v0.3", 3, control, "v0.2");
			expect(unchanged).toMatchObject({ decisions: [], generated: [], requiredRuns: 7 });
			expect(unchanged.reused).toEqual(["[TDD]-product_root_tests", "[TDD]-product_leaf_tests", "[TDD]-product_greeting", "[TDD]-product_obsolete"]);
			const upgraded = await upgradeForCurrentFlow(installation);
			await runOk(upgraded, project, ["init", "--refresh-wrapper"], "bin");
			expect(await runOk(upgraded, project, ["version", "status", "--capabilities"]))
				.toMatchObject({ capabilities: { package_version: upgraded.manifest.version } });
			expect((await runOk(upgraded, project, ["--version"])).version).toBe("v0.3");
			await runOk(installation, project, ["init", "--refresh-wrapper"], "bin");
			const reverted = await installedCycle(installation, project, mode, "v0.1", 1, control, null, { revert: true, expectedHeads: headsA });
			expect(reverted).toMatchObject({ reverted: true, version: "v0.1", mode });
			expect(fs.readFileSync(path.join(project, "src/greeting.mjs"))).toEqual(sourceA);
			expect(fs.readFileSync(path.join(project, "src/obsolete.mjs"))).toEqual(compatibleArtifact);
			expect(await heads(project)).toEqual(headsA);
			expect(treeSnapshot(path.join(docs(project), "docs"))).toEqual(docsA);
			expect(await git(hostRemote, ["rev-parse", "refs/heads/main"])).toBe(headsA.host);
			expect(await git(docsRemote, ["rev-parse", "refs/heads/main"])).toBe(headsA.docs);
			const resumed = await installedCycle(installation, project, mode, "v0.4", 2, control, "v0.1");
			expect(resumed).toMatchObject({ merged: true, basedOn: "v0.1", requiredRuns: 7 });
			expect(new Set(resumed.decisions as string[])).toEqual(new Set(["modify", "add"]));
			const runIds = ["module_leaf","module_root","module_root_independent","quality_leaf","quality_root","unit_greeting","unit_obsolete"];
			for (const [report, operations] of [
				[first, ["acceptance.run", "version.confirm", "version.confirm"]], [second, ["version.confirm"]],
				[unchanged, ["version.confirm"]], [resumed, ["version.confirm"]],
			] as const) {
				expect(report).toMatchObject({ packageVersion: installation.manifest.version, internalReadBytes: null, peakTestProcessRssBytes: null });
				const observations = report.observations as { attempts: { operation: string }[]; graphs: unknown[]; storage: unknown[] };
				expect(observations.attempts.map(({ operation }) => operation)).toEqual(operations);
				for (const attempt of observations.attempts) expect(attempt).toMatchObject({ ran: true, passed: true, exitCode: 0, runIds,
					callWallMs: expect.any(Number), firstStartToLastFinishMs: expect.any(Number), maxSampledTestRssBytes: expect.any(Number) });
				expect(observations.graphs).toContainEqual(expect.objectContaining({ stage: "merged", jsonBytes: expect.any(Number) }));
				expect(observations.storage).toContainEqual(expect.objectContaining({ stage: "merged", files: expect.any(Array) }));
			}
			for (const report of [second, resumed]) {
				const observations = report.observations as { graphs: unknown[]; discussions: { contentMode: string }[]; deliveries: { tddRoot: string; contentMode: string }[] };
				expect(observations.graphs).toEqual(expect.arrayContaining(["empty-delta", "before-replacement", "after-replacement", "parent-during-child", "parent-after-merge"]
					.map(stage => expect.objectContaining({ stage }))));
				expect(observations.discussions.map(({ contentMode }) => contentMode)).toEqual(["default", "inline", "references", "default"]);
				expect(observations.deliveries.filter(({ tddRoot }) => tddRoot === "[TDD]-product_root_tests").map(({ contentMode }) => contentMode))
					.toEqual(["default", "inline", "references"]);
			}
			console.info("Installed dogfood measurements", JSON.stringify({ mode, packageVersion: installation.manifest.version,
				tarballBytes: fs.statSync(installation.tarball).size, tarballSha256: createHash("sha256").update(fs.readFileSync(installation.tarball)).digest("hex"),
				node: process.version, internalReadBytes: null, peakTestProcessRssBytes: null,
				versions: [first, second, unchanged, reverted, resumed].map(({ version, observations }) => ({ version, observations })) }));

		} else {
			const roleControl = makeFixtureDirectory(), fresh = makeFixtureDirectory();
			const oldProject = makeFixtureDirectory(), convertedProject = makeFixtureDirectory();
			const oldHostRemote = makeFixtureDirectory(), oldDocsRemote = makeFixtureDirectory();
			for (const directory of [oldHostRemote, oldDocsRemote]) await git(directory, ["init", "--bare", "--initial-branch=main", "--template="]);
			const oldRepositories = { hostUrl: pathToFileURL(oldHostRemote).href, docsUrl: pathToFileURL(oldDocsRemote).href,
				hostBranch: "main", docsBranch: "main" } as const;
			const freshResult = await installedCycle(installation, fresh, mode, "v1.0", 1, roleControl, null, { roleScenario: "fresh" });
			const oldResult = await installedCycle(installation, oldProject, mode, "v1.0", 1, roleControl, null, { roleScenario: "historical", repositories: oldRepositories });
			expect(oldResult).toMatchObject({ graphSchema: "ait-specgraph/1", outcome: { ran: true, passed: true, exitCode: 0 } });
			const oldHeads = await heads(oldProject);
			await git(oldProject, ["push", "--", oldRepositories.hostUrl, "refs/heads/main"]);
			await git(docs(oldProject), ["push", "--", oldRepositories.docsUrl, "refs/heads/main", "refs/tags/v1.0"]);
			const oldOriginal = treeSnapshot(path.join(docs(oldProject), "docs"));
			const converted = await installedCycle(installation, convertedProject, mode, "v1.1", 1, roleControl, "v1.0", {
				roleScenario: "conversion", clone: { docsUrl: oldRepositories.docsUrl }, expectedHeads: oldHeads,
			});
			const iteration = await installedCycle(installation, convertedProject, mode, "v1.2", 1, roleControl, "v1.1", { roleScenario: "iteration" });
			expect(iteration).toMatchObject({ graphSchema: "ait-specgraph/2", basedOn: "v1.1", decisions: [{ id: "[PRD]-roles:greet", action: "modify" }] });
			for (const result of [freshResult, converted]) {
				expect(result).toMatchObject({ graphSchema: "ait-specgraph/2", outcome: { ran: true, passed: true, exitCode: 0,
					runIds: ["role_module", "role_quality", "role_unit"] } });
				expect((result.generated as { kind: string }[]).map(({ kind }) => kind)).toEqual(["tdd-root", "fsd-test", "tdd-test"]);
			}
			expect([freshResult.basedOn, converted.basedOn]).toEqual([null, "v1.0"]);
			expect(await heads(oldProject)).toEqual(oldHeads);
			expect(treeSnapshot(path.join(docs(oldProject), "docs"))).toEqual(oldOriginal);
			console.info("Installed direct TEST graph results", JSON.stringify({ mode, freshResult, oldResult, converted, iteration }));
		}
		expect(fs.readFileSync(path.join(PROJECT_ROOT, "package.json"))).toEqual(beforeSource[0]);
		expect(fs.readFileSync(path.join(PROJECT_ROOT, "package-lock.json"))).toEqual(beforeSource[1]);
		expect(await originalGitFacts(env)).toEqual(beforeOriginalGit);
	}

	async function runInstalledChannels(ownership: boolean): Promise<void> {
		const prepared = installedRoundPackage();
		const channels = ["node", "cli"] as const;
		const start = performance.now();
		const results = await Promise.allSettled(channels.map(mode => runInstalledChannel(mode, prepared, ownership)));
		const failures = results.flatMap((result, index) => {
			if (result.status === "fulfilled") return [];
			const cause: unknown = result.reason;
			const diagnostic = cause instanceof Error ? cause.stack ?? cause.message : String(cause);
			return [new Error(`${channels[index]} channel failed:\n${diagnostic}`, { cause })];
		});
		console.info(JSON.stringify({
			selector: ownership ? "module_root_installed_ownership" : "module_root_dogfood_tests",
			durationMs: performance.now() - start, results: results.map((result, index) => ({ channel: channels[index], result: result.status })),
		}));
		if (failures.length > 0) throw new AggregateError(failures, failures.map(failure => failure.message).join("\n\n"));
	}

	describe("module_root_dogfood_tests", () => {
		registerDogfoodFixtureHooks();
		it("installed Node and CLI channels independently complete a/b/c, wrapper refresh, all root runs and true dual-repository return to a",
			() => runInstalledChannels(false), 2_700_000);
	});

	describe("module_root_installed_ownership", () => {
		registerDogfoodFixtureHooks();
		it("installed Node and CLI channels independently exercise fresh, historical and converted TEST ownership",
			() => runInstalledChannels(true), 2_700_000);
	});
}
