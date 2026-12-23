import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseSpecDocument } from "../src/doc-model/chunk-parser.js";
import { encodeIndexedGraph, encodeIndexedIndex, encodeRetiringRecord, type Graph, type Index } from "../src/doc-model/schemas.js";
import * as Evidence from "../src/evidence/registry.js";
import { bindSources } from "../src/evidence/source-manifest.js";
import { commitWriteSet } from "../src/foundation/io.js";
import * as GitRunner from "../src/git/runner.js";
import * as Project from "../src/init/repository-history.js";
import type * as Protocol from "../src/protocol/types.js";
import { readSpecSnapshot } from "../src/specgraph/snapshot.js";

const HOST_PATH = "src/app.txt";
const STAGED_PATH = "unrelated/staged.txt";
const WORKTREE_PATH = "unrelated/worktree.txt";
const DOCS_SPEC_PATH = "docs/spec.md";
const HISTORICAL_VERSION = "v0.21";
const METADATA_PATH = ".meta/versions/" + HISTORICAL_VERSION + ".yaml";
const PROJECT_DOCS_SPEC_PATH = `project-docs/${DOCS_SPEC_PATH}`;
const PROJECT_METADATA_PATH = `project-docs/${METADATA_PATH}`;

interface HostFixture {
  root: string;
  project: Protocol.ProjectContext;
  hostA: string;
}

interface PublicationFixture extends HostFixture {
  docsRepository: string;
  docsA: string;
}

type DocumentStart = "ordinary" | "bound-history" | "unbound-history";

interface InitialRepository {
  readonly commit: string;
  readonly entries: readonly {
    readonly relative: string;
    readonly mode: number;
    readonly bytes?: Buffer;
  }[];
}

let hostStart: InitialRepository | undefined;
const documentStarts = new Map<DocumentStart, InitialRepository>();

const temporaryRoots = new Set<string>();
const environmentBefore = new Map<string, string | undefined>();
const retainedFixtures = new Set<string>();
let historyTimedOut = false;


function data<T>(result: Protocol.Result<T>, label: string): T {
  if (!result.ok) {
    throw new Error(`${label}: ${result.code}: ${result.error}`);
  }
  return result.data;
}

function rememberEnvironment(key: string): void {
  if (!environmentBefore.has(key)) environmentBefore.set(key, process.env[key]);
}

function setEnvironment(key: string, value: string): void {
  rememberEnvironment(key);
  process.env[key] = value;
}

function clearEnvironment(key: string): void {
  rememberEnvironment(key);
  delete process.env[key];
}

function temporaryRoot(prefix: string): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temporaryRoots.add(directory);
  return directory;
}

function isolateProcess(home: string): void {
  fs.mkdirSync(home, { recursive: true });
  const globalConfig = path.join(home, "publication-global.gitconfig");
  fs.writeFileSync(globalConfig, "", "utf8");
  setEnvironment("HOME", home);
  setEnvironment("USERPROFILE", home);
  setEnvironment("GIT_CONFIG_GLOBAL", globalConfig);
  setEnvironment("GIT_CONFIG_NOSYSTEM", "1");
  setEnvironment("XDG_CONFIG_HOME", path.join(home, "xdg"));
  setEnvironment("GIT_CONFIG_COUNT", "0");
  clearEnvironment("GIT_CONFIG_PARAMETERS");
  setEnvironment("GIT_TERMINAL_PROMPT", "0");
  setEnvironment("GIT_ASKPASS", "");
  setEnvironment("SSH_ASKPASS", "");
  for (const key of [
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_COMMON_DIR",
    "GIT_NAMESPACE",
  ]) clearEnvironment(key);
  expect(path.resolve(os.homedir())).toBe(path.resolve(home));
}

function gitBuffer(cwd: string, args: readonly string[], input?: string): Buffer {
  const command = args[0] === "check-ignore" ? args : ["--literal-pathspecs", ...args];
  return execFileSync("git", command, {
    cwd,
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" },
    input,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
}

function git(cwd: string, args: readonly string[], input?: string): string {
  return gitBuffer(cwd, args, input).toString("utf8").replace(/\r?\n$/u, "");
}

function configureRepository(cwd: string): void {
  git(cwd, ["config", "user.name", "publication tests"]);
  git(cwd, ["config", "user.email", "publication@example.invalid"]);
  git(cwd, ["config", "commit.gpgsign", "false"]);
  git(cwd, ["config", "tag.gpgsign", "false"]);
  git(cwd, ["config", "core.autocrlf", "false"]);
  git(cwd, ["config", "core.hooksPath", ".git/no-hooks"]);
}

function initializeRepository(cwd: string): void {
  fs.mkdirSync(cwd, { recursive: true });
  git(cwd, ["init", "--quiet", "--initial-branch=main", "--template="]);
  configureRepository(cwd);
  writeFile(cwd, ".git/info/exclude", "");
}

function writeFile(cwd: string, relative: string, value: string | Uint8Array): void {
  const target = path.join(cwd, ...relative.split("/"));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, value);
}

function commitAll(cwd: string, message: string): string {
  git(cwd, ["add", "--all"]);
  git(cwd, ["commit", "--quiet", "-m", message]);
  return git(cwd, ["rev-parse", "HEAD"]);
}

function versionMetadata(
  version: string,
  codeCommit: string | null,
  docsRef = version,
): string {
  return [
    `version: ${version}`,
    "created_at: 2026-11-12T00:00:00Z",
    "phase: merged",
    `code_result: ${codeCommit === null ? "null" : codeCommit}`,
    "revert_anchor:",
    `  docs_ref: ${docsRef}`,
    `  code_result: ${codeCommit === null ? "null" : codeCommit}`,
    "",
  ].join("\n");
}

// Fixed original storage for the historical reader exercised by the restore test.

function writeHistoricalPublicationGraph(docsRepository: string): void {
  const prd = "[PRD]-historical_publication", fsd = "[FSD]-historical_publication", tdd = "[TDD]-historical_publication_tests";
  const requirement = prd + ":release", responsibility = fsd + ":release", moduleTest = fsd + ":TEST";
  const testFile = "tdd/" + tdd + ".md";
  const documents = {
    ["prd/" + prd + ".md"]: [
      { id: prd, body: "## Historical requirements\nPreserve a release with its original repository binding.\n" },
      { id: requirement, body: "## Release history\nRead the original merged release.\n" },
    ],
    ["fsd/" + fsd + ".md"]: [
      { id: fsd, body: "## Historical publication module\nPreserve the original requirement links.\n" },
      { id: responsibility, body: "## Release responsibility\nRead the committed specification.\n" },
      { id: moduleTest, body: "## Historical module TEST\nUse the separately detailed test design.\n" },
    ],
    [testFile]: [
      { id: tdd, body: "## Historical test design\n~~~yaml\ntarget_file: tests/historical-publication.test.mjs\n~~~\n" },
      { id: tdd + ":TEST", body: "## Historical test criteria\nRead the original bytes.\n" },
    ],
  } as const;
  const nodes = Object.entries(documents).flatMap(([file, members]) => members.map(({ id }, index): Graph["nodes"][number] => ({
    id, file, layer: file === testFile ? "tdd" : file.startsWith("prd/") ? "prd" : "fsd",
    containingChunk: index === 0 ? null : members[0]!.id,
    role: index === 0 ? "root" : id.endsWith(":TEST") ? "test" : "responsibility",
  })));
  const graph: Graph = { nodes, edges: [
    { src: prd, dst: fsd, rel: "derives" }, { src: requirement, dst: responsibility, rel: "derives" },
    { src: moduleTest, dst: tdd, rel: "details" },
  ], artifacts: [{ owner: tdd, tdd: testFile, target: "tests/historical-publication.test.mjs" }], testCoverage: [
    { test: moduleTest, kind: "module", subjects: [responsibility], testTdds: [testFile], childTests: [], unitTargets: [],
      requiredRuns: [{ id: "historical_publication", testTdd: testFile, scenario: tdd + ":TEST" }] },
    { test: tdd + ":TEST", kind: "unit", subjects: [tdd], testTdds: [testFile], childTests: [], unitTargets: [],
      requiredRuns: [{ id: "historical_publication_quality", testTdd: testFile, scenario: null }] },
  ], interfaceExports: [], dependencyUses: [] };
  const version = { kind: "version", id: HISTORICAL_VERSION } as const;
  const index: Index = { documents: [], chunks: [] };
  for (const [file, members] of Object.entries(documents)) {
    const content = members.map(({ id, body }) => "<!-- @id:" + id + " -->\n" + body).join("\n");
    const parsed = data(parseSpecDocument({ file, version, content }), "parse the original historical specification");
    index.documents.push({ file, sha256: parsed.document.sha256 });
    for (const range of parsed.document.chunks) {
      const { id, title, summary, startLine } = parsed.chunks.find((chunk) => chunk.id === range.id)!;
      index.chunks.push({ id, file, title, summary, startLine, range });
    }
    writeFile(docsRepository, "docs/" + file, content);
    writeFile(docsRepository, "versions/" + HISTORICAL_VERSION + "/" + file, content);
  }
  const graphBytes = data(encodeIndexedGraph(graph), "encode the original /1 graph");
  const indexBytes = data(encodeIndexedIndex(index), "encode the original full-text index");
  const retiringBytes = data(encodeRetiringRecord({ schema: "ait-spec-retiring/1", slices: [] }), "encode the historical empty retirements");
  writeFile(docsRepository, ".meta/profile.json", '{"basedOnVersion":null,"profile":"spec-evolution/1","schema":"ait-project-profile/1"}\n');
  writeFile(docsRepository, ".meta/specgraph.yaml", graphBytes);
  writeFile(docsRepository, ".meta/specgraph-" + HISTORICAL_VERSION + ".yaml", graphBytes);
  writeFile(docsRepository, ".meta/chunks-index.yaml", indexBytes);
  writeFile(docsRepository, ".meta/chunks-index-" + HISTORICAL_VERSION + ".yaml", indexBytes);
  writeFile(docsRepository, ".meta/spec-retiring/baseline.json", retiringBytes);
  writeFile(docsRepository, ".meta/spec-retiring/" + HISTORICAL_VERSION + ".json", retiringBytes);
}

// Capture only the small, freshly committed fixture before a case can modify it.
function captureInitialRepository(cwd: string, commit: string, worktreeDirectories: readonly string[]): InitialRepository {
  const entries: InitialRepository["entries"][number][] = [];
  const capture = (relative: string): void => {
    const absolute = path.join(cwd, relative);
    const stat = fs.lstatSync(absolute);
    const mode = stat.mode & 0o777;
    if (stat.isDirectory()) {
      entries.push({ relative, mode });
      for (const name of fs.readdirSync(absolute)) capture(path.join(relative, name));
    } else if (stat.isFile()) {
      entries.push({ relative, mode, bytes: fs.readFileSync(absolute) });
    } else {
      throw new Error(`Unexpected initial repository entry: ${absolute}`);
    }
  };
  for (const relative of [".git", ...worktreeDirectories]) capture(relative);
  return { commit, entries };
}

function copyInitialRepository(cwd: string, initial: InitialRepository): void {
  fs.mkdirSync(cwd, { recursive: true });
  // Fresh files get local stat data while preserving the captured Git index and object bytes.
  for (const { relative, mode, bytes } of initial.entries) {
    const absolute = path.join(cwd, relative);
    if (bytes === undefined) fs.mkdirSync(absolute, { mode });
    else fs.writeFileSync(absolute, bytes, { mode, flag: "wx" });
  }
}

function createHostFixture(): HostFixture {
  const root = temporaryRoot("ait-repository-history-project-");
  const home = temporaryRoot("ait-repository-history-home-");
  isolateProcess(home);
  if (hostStart === undefined) {
    initializeRepository(root);
    writeFile(root, ".git/info/exclude", "/project-docs/\n");
    writeFile(root, HOST_PATH, "host-a\n");
    writeFile(root, STAGED_PATH, "staged-a\n");
    writeFile(root, WORKTREE_PATH, "worktree-a\n");
    hostStart = captureInitialRepository(root, commitAll(root, "host a"), ["src", "unrelated"]);
  } else {
    copyInitialRepository(root, hostStart);
  }
  const docsRepository = path.join(root, "project-docs");
  return {
    root,
    project: { cwd: root, docsRoot: path.join(docsRepository, "docs"), metaRoot: path.join(docsRepository, ".meta") },
    hostA: hostStart.commit,
  };
}

function createFixture(shape: DocumentStart = "ordinary"): PublicationFixture {
  const host = createHostFixture();
  const docsRepository = path.dirname(host.project.docsRoot);
  const initial = documentStarts.get(shape);
  if (initial !== undefined) {
    copyInitialRepository(docsRepository, initial);
    return { ...host, docsRepository, docsA: initial.commit };
  }

  initializeRepository(docsRepository);
  writeFile(docsRepository, DOCS_SPEC_PATH, "docs-a\n");
  writeFile(docsRepository, STAGED_PATH, "docs-staged-a\n");
  writeFile(docsRepository, WORKTREE_PATH, "docs-worktree-a\n");
  const worktreeDirectories = ["docs", "unrelated", ".meta"];
  if (shape === "ordinary") {
    fs.mkdirSync(host.project.metaRoot, { recursive: true });
  } else {
    writeHistoricalPublicationGraph(docsRepository);
    writeFile(docsRepository, METADATA_PATH, versionMetadata(HISTORICAL_VERSION, shape === "bound-history" ? host.hostA : null));
    worktreeDirectories.push("versions");
  }
  const docsA = commitAll(docsRepository, "docs a");
  if (shape !== "ordinary") git(docsRepository, ["tag", HISTORICAL_VERSION, docsA]);
  documentStarts.set(shape, captureInitialRepository(docsRepository, docsA, worktreeDirectories));
  return { ...host, docsRepository, docsA };
}

function advanceToC(fixture: PublicationFixture): { hostC: string; docsC: string } {
  writeFile(fixture.root, HOST_PATH, "host-b\n");
  commitAll(fixture.root, "host b");
  writeFile(fixture.docsRepository, DOCS_SPEC_PATH, "docs-b\n");
  commitAll(fixture.docsRepository, "docs b");
  writeFile(fixture.root, HOST_PATH, "host-c\n");
  const hostC = commitAll(fixture.root, "host c");
  writeFile(fixture.docsRepository, DOCS_SPEC_PATH, "docs-c\n");
  const docsC = commitAll(fixture.docsRepository, "docs c");
  return { hostC, docsC };
}

beforeEach(() => {
  if (historyTimedOut) throw new Error("Prior repository history test timed out; its original fixture and environment remain preserved");
});
afterEach((context) => {
  const result = context.task.result;
  const timedOut = result?.errors?.some((error) => /timed out|timeout of/i.test(error.message)) ?? false;
  if (result?.state === "fail" || timedOut) {
    if (timedOut) historyTimedOut = true;
    for (const directory of temporaryRoots) retainedFixtures.add(directory);
    console.error(JSON.stringify({ repositoryHistoryTest: context.task.name, timedOut,
      errors: result?.errors?.map((error) => error.message) ?? [], retainedFixtures: [...retainedFixtures] }));
  }
  if (historyTimedOut) return;
  for (const [key, value] of environmentBefore) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  environmentBefore.clear();
  for (const directory of [...temporaryRoots].sort((left, right) => right.length - left.length)) {
    if (retainedFixtures.has(directory)) continue;
    const resolved = path.resolve(directory);
    const relative = path.relative(path.resolve(os.tmpdir()), resolved);
    if (
      !relative || relative.startsWith("..") ||
      path.isAbsolute(relative) ||
      path.dirname(resolved) !== path.resolve(os.tmpdir()) ||
      !path.basename(resolved).startsWith("ait-repository-history-")
    ) {
      throw new Error(`refusing to remove non-repository-history fixture: ${resolved}`);
    }
    fs.rmSync(resolved, { recursive: true, force: true });
    temporaryRoots.delete(directory);
  }
});

function restoreInput(fixture: PublicationFixture): Project.RestoreRepositoriesInput {
  return {
    project: fixture.project,
    target: { version: HISTORICAL_VERSION, docsCommit: fixture.docsA, hostCommit: fixture.hostA, docsAnchor: HISTORICAL_VERSION },
    scope: "both",
    paths: [HOST_PATH, PROJECT_DOCS_SPEC_PATH, PROJECT_METADATA_PATH],
  };
}

function preserveUserChanges(directory: string, label: string): () => void {
  const staged = Buffer.from(label + " staged\n");
  const worktree = Buffer.from(label + " worktree\n");
  const untracked = Buffer.from([0x75, 0x73, 0x65, 0x72, 0x00, 0xff]);
  writeFile(directory, STAGED_PATH, staged);
  git(directory, ["add", "--", STAGED_PATH]);
  writeFile(directory, STAGED_PATH, label + " staged worktree\n");
  writeFile(directory, WORKTREE_PATH, worktree);
  writeFile(directory, "unrelated/untracked.bin", untracked);
  const stagedBlob = gitBuffer(directory, ["show", `:${STAGED_PATH}`]);
  return () => {
    expect(gitBuffer(directory, ["show", `:${STAGED_PATH}`])).toEqual(stagedBlob);
    expect(fs.readFileSync(path.join(directory, STAGED_PATH))).toEqual(Buffer.from(label + " staged worktree\n"));
    expect(fs.readFileSync(path.join(directory, WORKTREE_PATH))).toEqual(worktree);
    expect(fs.readFileSync(path.join(directory, "unrelated/untracked.bin"))).toEqual(untracked);
    expect(git(directory, ["diff", "--cached", "--name-only"])).toBe(STAGED_PATH);
  };
}


function readRepositoryState(cwd: string, paths: readonly string[]) {
  return {
    head: fs.readFileSync(path.join(cwd, ".git", "HEAD")),
    refs: gitBuffer(cwd, ["show-ref", "--head"]),
    index: fs.readFileSync(path.join(cwd, ".git", "index")),
    worktree: paths.map((relative) => fs.readFileSync(path.join(cwd, relative))),
  };
}

function expectIndependentStaging(result: Protocol.Result<unknown>, relative: string): void {
  const code = "REVERT_PRECHECK_FAILED";
  const error = `Selected path has independent staged content: ${relative}`;
  expect(result).toEqual({
    ok: false, code, error, details: {
      effect: "none", retryable: false,
      issues: [{ code, message: error, severity: "block", file: relative }],
    },
  });
}

async function observeGit<T>(operation: () => Promise<T>) {
  const trace = path.join(temporaryRoot("ait-repository-history-trace-"), "git-events.jsonl");
  const previous = process.env.GIT_TRACE2_EVENT;
  setEnvironment("GIT_TRACE2_EVENT", trace.replaceAll("\\", "/"));
  const result = await operation().finally(() => {
    if (previous === undefined) clearEnvironment("GIT_TRACE2_EVENT");
    else setEnvironment("GIT_TRACE2_EVENT", previous);
  });
  const events = fs.readFileSync(trace, "utf8").trimEnd().split(/\r?\n/u).map((line) => JSON.parse(line) as {
    event: string;
    sid: string;
    name?: string;
    argv?: string[];
  });
  const commands = events.filter(({ event }) => event === "cmd_name");
  return { result, events, commands };
}

async function commitObservedTree<T>(operation: () => Protocol.AsyncResult<T>, label: string): Promise<T> {
  const { result, events, commands } = await observeGit(operation);
  const committed = data(result, label);
  const adds = commands.filter(({ name }) => name === "add");
  expect(adds).toHaveLength(1);
  expect(events.find(({ event, sid }) => event === "start" && sid === adds[0]!.sid)?.argv)
    .toEqual(expect.arrayContaining(["add", "-A", "--force", "--pathspec-from-file=-", "--pathspec-file-nul"]));
  expect(commands.filter(({ name }) => name === "write-tree")).toHaveLength(1);
  expect(commands.filter(({ name }) => name === "hash-object" || name === "mktree")).toEqual([]);
  return committed;
}

function prepareApprovedBatch(cwd: string, prefix: string, directoryCount: number, label: string) {
  const modified = `${prefix}/edited note.eol`;
  const deleted = `${prefix}/retired.txt`;
  const ignored = `${prefix}/approved.ignore`;
  const absent = `${prefix}/never-created.txt`;
  const added = Array.from({ length: directoryCount }, (_, index) => `${prefix}/folder ${index}/雪 [new note].txt`);
  writeFile(cwd, ".gitattributes", "*.eol text eol=lf\n");
  writeFile(cwd, ".gitignore", `/${ignored}\n`);
  writeFile(cwd, modified, "original\n");
  writeFile(cwd, deleted, "retired\n");
  const honorsFileMode = git(cwd, ["config", "--bool", "core.filemode"]) === "true";
  if (honorsFileMode) fs.chmodSync(path.join(cwd, modified), 0o644);
  const parent = commitAll(cwd, `${label} baseline`);

  const modifiedWorktree = Buffer.from("filtered change\r\n");
  writeFile(cwd, modified, modifiedWorktree);
  if (honorsFileMode) fs.chmodSync(path.join(cwd, modified), 0o755);
  fs.unlinkSync(path.join(cwd, deleted));
  writeFile(cwd, ignored, "approved ignored content\n");
  expect(git(cwd, ["check-ignore", "--", ignored])).toBe(ignored);
  for (const relative of added) writeFile(cwd, relative, `${relative}\n`);
  const checkUserChanges = preserveUserChanges(cwd, label);
  const outsideIndex = gitBuffer(cwd, ["ls-files", "--stage", "-z", "--", STAGED_PATH]);
  const outsideHead = gitBuffer(cwd, ["show", `${parent}:${STAGED_PATH}`]);
  const changes = new Map<string, string>([
    [modified, "M"], [deleted, "D"], [ignored, "A"], ...added.map((relative): [string, string] => [relative, "A"]),
  ]);
  const verify = (commit: string): void => {
    expect(git(cwd, ["rev-parse", `${commit}^1`])).toBe(parent);
    expect(gitBuffer(cwd, ["show", `${commit}:${modified}`])).toEqual(Buffer.from("filtered change\n"));
    expect(gitBuffer(cwd, ["show", `:${modified}`])).toEqual(Buffer.from("filtered change\n"));
    expect(fs.readFileSync(path.join(cwd, modified))).toEqual(modifiedWorktree);
    expect(git(cwd, ["ls-tree", commit, "--", modified])).toMatch(honorsFileMode ? /^100755 blob /u : /^100644 blob /u);
    expect(gitBuffer(cwd, ["show", `:${ignored}`])).toEqual(Buffer.from("approved ignored content\n"));
    expect(gitBuffer(cwd, ["show", `${commit}:${ignored}`])).toEqual(Buffer.from("approved ignored content\n"));
    for (const relative of [added[0]!, added.at(-1)!]) {
      expect(gitBuffer(cwd, ["show", `${commit}:${relative}`])).toEqual(Buffer.from(`${relative}\n`));
    }
    expect(git(cwd, ["ls-files", "--", deleted, absent])).toBe("");
    expect(gitBuffer(cwd, ["ls-files", "--stage", "-z", "--", STAGED_PATH])).toEqual(outsideIndex);
    expect(gitBuffer(cwd, ["show", `${commit}:${STAGED_PATH}`])).toEqual(outsideHead);
    checkUserChanges();
  };
  return { paths: [modified, deleted, ignored, absent, ...added], changes, verify };
}

function expectCommittedPaths(cwd: string, commit: string, expectedChanges: ReadonlyMap<string, string>): void {
  const changed = git(cwd, ["diff-tree", "--no-commit-id", "--name-status", "--no-renames", "-r", "-z", commit])
    .split("\0").slice(0, -1);
  expect(changed).toHaveLength(expectedChanges.size * 2);
  const changes = new Map<string, string>();
  for (let index = 0; index < changed.length; index += 2) changes.set(changed[index + 1]!, changed[index]!);
  expect(changes).toEqual(expectedChanges);
}

const EVIDENCE_MERGED_AT = "2026-11-12T00:00:00Z";

async function seedHistoricalEvidence(fixture: PublicationFixture, version: string, options: {
  recordCount?: number;
  invalidate?: false;
  withEmptyGeneration?: true;
  metadata?: string;
  tag?: boolean;
} = {}) {
  const { docsRepository: docs, project, hostA } = fixture;
  const scope = { project, version, kind: "review" } as const;
  const existing = data(await Evidence.readRecords(scope), "read the empty review ledger");
  const manifest = data(bindSources({ policyVersion: "history-fixture/1", sources: [] }), "bind review evidence sources");
  const append = Array.from({ length: options.recordCount ?? 1 }, (_, index): Evidence.Record => {
    const id = "review_" + String(index).padStart(3, "0");
    const payload = Buffer.from("Review evidence for " + version + " / " + id + "\n");
    return { id, version, kind: "review", schema: "review/1", recordedAt: EVIDENCE_MERGED_AT, payload,
      payloadHash: createHash("sha256").update(payload).digest("hex"), manifest };
  });
  const writeSet = data(Evidence.proposeTransition({ project, existing, append,
    invalidations: options.invalidate === false ? [] : [{
      id: "invalidate_000", version, kind: "review", recordIds: [append[0]!.id], reason: "superseded review",
    }],
  }), "prepare the original review ledger");
  data(await commitWriteSet({ writeSet }), "write original historical evidence");
  const directory = ".meta/evidence/" + version;
  const reference = directory + ".ref.json";
  const metadataPath = ".meta/versions/" + version + ".yaml";
  const metadata = options.metadata ?? versionMetadata(version, hostA) + "merged_at: " + EVIDENCE_MERGED_AT + "\n";
  writeFile(docs, metadataPath, metadata);
  const files = writeSet.changes.map(({ path: relative }) => relative.slice("project-docs/".length));
  const emptyDirectories: string[] = [];
  if (options.invalidate === false) emptyDirectories.push(directory + "/review/invalidations");
  if (options.withEmptyGeneration) {
    const generation = directory + "/generation";
    const index = generation + "/index.json";
    writeFile(docs, index, JSON.stringify({ schema: "ait-evidence-index/1", version, kind: "generation",
      records: [], invalidations: [], activeIds: [] }) + "\n");
    files.push(index);
    emptyDirectories.push(generation + "/records", generation + "/invalidations");
  }
  expect(files.every((relative) => relative.startsWith(directory + "/"))).toBe(true);
  const commit = commitAll(docs, "merge evidence for " + version);
  if (options.tag !== false) git(docs, ["tag", version, commit]);
  for (const relative of emptyDirectories) fs.mkdirSync(path.join(docs, relative));
  return { version, directory, reference, metadataPath, metadata, commit, files, emptyDirectories,
    indexPath: directory + "/review/index.json",
    recordPath: files.find((relative) => relative.includes("/records/"))! };
}

function historyCheckpoint(fixture: PublicationFixture, version: string): Project.CommitSpecificationCheckpointInput {
  const metadataPath = ".meta/versions/" + version + ".yaml";
  writeFile(fixture.docsRepository, metadataPath, versionMetadata(version, fixture.hostA) + "merged_at: " + EVIDENCE_MERGED_AT + "\n");
  return { project: fixture.project, version, docsPaths: [metadataPath], metadataPath,
    binding: { hostCommit: fixture.hostA }, message: "checkpoint with historical evidence for " + version };
}

describe("unit_repository_history", () => {
  it("proves baseline checkout against the bound Git blob and actual working-tree line endings", { timeout: 180_000 }, () => {
    const { root, project } = createHostFixture();
    const target = "src/雪 [release note].txt";
    const file = path.join(root, target);
    const originalText = "\ufefffirst line  \n雪 second line\n";
    const lf = Buffer.from(originalText);
    const crlf = Buffer.from(originalText.replaceAll("\n", "\r\n"));
    writeFile(root, ".gitattributes", "*.txt text\n");
    git(root, ["config", "core.eol", "lf"]);
    writeFile(root, target, lf);
    const commit = commitAll(root, "bind the original artifact");
    const blob = git(root, ["rev-parse", commit + ":" + target]);
    expect(gitBuffer(root, ["cat-file", "blob", blob])).toEqual(lf);
    const readCheckout = () => Project.readBaselineArtifactCheckout({
      project, commit, target, bytes: fs.readFileSync(file), mode: fs.lstatSync(file).mode & 0o777,
    });
    const exactMatch = { matches: true, blob, executable: false };
    const differentBytes = { ...exactMatch, matches: false };
    expect(data(readCheckout(), "original LF artifact")).toEqual(exactMatch);

    writeFile(root, target, "later artifact\n");
    const later = commitAll(root, "advance host HEAD beyond the bound artifact");
    expect(git(root, ["rev-parse", later + ":" + target])).not.toBe(blob);
    const checkUserChanges = preserveUserChanges(root, "checkout verification");
    git(root, ["config", "core.eol", "crlf"]);
    git(root, ["restore", "--source=" + commit, "--worktree", "--", target]);
    expect(fs.readFileSync(file)).toEqual(crlf);
    const indexFile = path.join(root, ".git", "index");
    const originalIndex = fs.readFileSync(indexFile);
    expect(data(readCheckout(), "Git materialized CRLF artifact from the original commit")).toEqual(exactMatch);

    const materialized = crlf.toString("utf8");
    for (const edited of [
      materialized.replace("second", "edited"),
      materialized.replace("line  ", "line "),
      materialized.slice(0, -2),
      materialized.slice(1),
      materialized.replace("\r\n", "\n"),
    ]) {
      writeFile(root, target, edited);
      expect(data(readCheckout(), "changed checkout bytes")).toEqual(differentBytes);
    }
    writeFile(root, target, crlf);
    git(root, ["config", "core.eol", "lf"]);
    expect(data(readCheckout(), "CRLF contrary to effective Git policy")).toEqual(differentBytes);
    expect(fs.readFileSync(indexFile)).toEqual(originalIndex);
    expect(git(root, ["rev-parse", "HEAD"])).toBe(later);
    checkUserChanges();

    const input = { project, commit, target, bytes: lf, mode: 0o644 };
    expect(Project.readBaselineArtifactCheckout({ ...input, commit: later.slice(0, 12) })).toMatchObject({
      ok: false, code: "USAGE_ERROR", details: { effect: "none" },
    });
    for (const outsidePath of ["../outside.txt", "src/../" + HOST_PATH, PROJECT_DOCS_SPEC_PATH, ".git/index"]) {
      expect(Project.readBaselineArtifactCheckout({ ...input, target: outsidePath })).toMatchObject({
        ok: false, code: "INVALID_PATH", details: { effect: "none" },
      });
    }
  });

  it("proves baseline checkout modes and keeps binary and protected artifact bytes exact", { timeout: 180_000 }, () => {
    const { root, project } = createHostFixture();
    const executable = "src/run.sh";
    const binary = "src/raw.bin";
    const protectedText = "src/retain.txt";
    const filtered = "src/filtered.txt";
    const linked = "src/link.txt";
    const text = Buffer.from("payload\n");
    const binaryLf = Buffer.from([0, 0xff, 0x0a, 0x41, 0x0a]);
    writeFile(root, ".gitattributes", "*.txt text eol=crlf\nretain.txt -text\nfiltered.txt filter=custom\n*.bin -text\n");
    for (const target of [executable, protectedText, filtered, linked]) writeFile(root, target, text);
    writeFile(root, binary, binaryLf);
    git(root, ["add", "--all"]);
    git(root, ["update-index", "--chmod=+x", "--", executable]);
    const linkBlob = git(root, ["rev-parse", ":" + linked]);
    git(root, ["update-index", "--cacheinfo", "120000," + linkBlob + "," + linked]);
    git(root, ["commit", "--quiet", "-m", "bind modes and byte-protected artifacts"]);
    const commit = git(root, ["rev-parse", "HEAD"]);
    const blob = (target: string) => git(root, ["rev-parse", commit + ":" + target]);
    const observe = (target: string, mode = fs.lstatSync(path.join(root, target)).mode & 0o777) =>
      data(Project.readBaselineArtifactCheckout({ project, commit, target, mode, bytes: fs.readFileSync(path.join(root, target)) }), target);

    git(root, ["config", "core.filemode", "false"]);
    expect(observe(executable, 0o644)).toEqual({ matches: true, blob: blob(executable), executable: true });
    expect(observe(protectedText, 0o755)).toEqual({ matches: true, blob: blob(protectedText), executable: false });
    git(root, ["update-index", "--chmod=-x", "--", executable]);
    expect(observe(executable, 0o644)).toEqual({ matches: false, blob: blob(executable), executable: true });
    git(root, ["update-index", "--chmod=+x", "--", executable]);
    git(root, ["config", "core.filemode", "true"]);
    expect(observe(executable, 0o644)).toEqual({ matches: false, blob: blob(executable), executable: true });
    expect(observe(executable, 0o755)).toEqual({ matches: true, blob: blob(executable), executable: true });
    expect(observe(protectedText, 0o755)).toEqual({ matches: false, blob: blob(protectedText), executable: false });
    git(root, ["config", "core.filemode", "false"]);

    expect(observe(binary)).toEqual({ matches: true, blob: blob(binary), executable: false });
    writeFile(root, binary, Buffer.from([0, 0xff, 0x0d, 0x0a, 0x41, 0x0d, 0x0a]));
    expect(observe(binary)).toEqual({ matches: false, blob: blob(binary), executable: false });
    writeFile(root, protectedText, "payload\r\n");
    expect(observe(protectedText)).toEqual({ matches: false, blob: blob(protectedText), executable: false });
    writeFile(root, filtered, "payload\r\n");
    expect(observe(filtered)).toEqual({ matches: false, blob: blob(filtered), executable: false });
    expect(observe(linked)).toEqual({ matches: false, blob: null, executable: null });
  });

  it("commits only selected host files, preserves user work and staging, and returns an actual clean no-op", { timeout: 180_000 }, async () => {
    const fixture = createHostFixture();
    const managed = Buffer.from("host-b-雪\n");
    writeFile(fixture.root, HOST_PATH, managed);
    const checkUserChanges = preserveUserChanges(fixture.root, "host");
    const headBefore = git(fixture.root, ["rev-parse", "HEAD"]);
    const rejected = await Project.bindArtifactCommit({
      project: fixture.project, paths: [PROJECT_DOCS_SPEC_PATH], message: "reject document artifact scope",
    });
    expect(rejected).toMatchObject({ ok: false, code: "INVALID_PATH", details: { effect: "none" } });
    expect(git(fixture.root, ["rev-parse", "HEAD"])).toBe(headBefore);
    const input = { project: fixture.project, paths: [HOST_PATH], message: "bind finite artifact" };
    const independent = Buffer.from("independent staged artifact\n");
    writeFile(fixture.root, HOST_PATH, independent);
    git(fixture.root, ["add", "--", HOST_PATH]);
    writeFile(fixture.root, HOST_PATH, managed);
    const readHost = () => readRepositoryState(fixture.root, [HOST_PATH, STAGED_PATH, WORKTREE_PATH]);
    const before = readHost();
    expect(gitBuffer(fixture.root, ["show", `HEAD:${HOST_PATH}`])).toEqual(Buffer.from("host-a\n"));
    expect(gitBuffer(fixture.root, ["show", `:${HOST_PATH}`])).toEqual(independent);
    expectIndependentStaging(await Project.bindArtifactCommit(input), HOST_PATH);
    expect(readHost()).toEqual(before);

    git(fixture.root, ["add", "--", HOST_PATH]);
    const matchingIndex = fs.readFileSync(path.join(fixture.root, ".git", "index"));
    const committed = data(await Project.bindArtifactCommit(input), "bind artifact commit");
    expect(fs.readFileSync(path.join(fixture.root, ".git", "index"))).toEqual(matchingIndex);
    expect(committed).toMatchObject({ created: true, files: [HOST_PATH] });
    expect(committed.commit).toBe(git(fixture.root, ["rev-parse", "HEAD"]));
    expect(git(fixture.root, ["diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD"])).toBe(HOST_PATH);
    expect(gitBuffer(fixture.root, ["show", `HEAD:${HOST_PATH}`])).toEqual(managed);
    checkUserChanges();
    const clean = data(await Project.bindArtifactCommit({
      project: fixture.project, paths: [HOST_PATH], message: "clean finite artifact",
    }), "bind unchanged artifact");
    expect(clean).toEqual({ commit: committed.commit, files: [], created: false });
    expect(await Project.bindArtifactCommit({ ...input, paths: [] })).toEqual({ ok: true, data: clean });
    expect(git(fixture.root, ["rev-parse", "HEAD"])).toBe(committed.commit);
    checkUserChanges();
  });

  it("commits D with the metadata short tag and preserves unrelated document work and staging", { timeout: 180_000 }, async () => {
    const fixture = createFixture();
    git(fixture.docsRepository, ["tag", "v9.9", fixture.docsA]);
    const metadata = Buffer.from(versionMetadata("v0.21", fixture.hostA));
    writeFile(fixture.docsRepository, METADATA_PATH, metadata);
    writeFile(fixture.docsRepository, DOCS_SPEC_PATH, "docs-v0.21\n");
    const checkUserChanges = preserveUserChanges(fixture.docsRepository, "docs");
    const input: Project.CommitSpecificationCheckpointInput = {
      project: fixture.project,
      docsPaths: [METADATA_PATH, DOCS_SPEC_PATH],
      binding: { hostCommit: fixture.hostA },
      message: "commit specification v0.21",
      version: "v0.21",
      metadataPath: METADATA_PATH,
    };
    const invalidInput = { ...input, tagName: "v9.9" };
    expect(await Project.commitSpecificationCheckpoint(invalidInput)).toMatchObject({
      ok: false, code: "USAGE_ERROR", details: { effect: "none" },
    });
    expect(git(fixture.docsRepository, ["rev-parse", "HEAD"])).toBe(fixture.docsA);
    checkUserChanges();
    git(fixture.docsRepository, ["tag", HISTORICAL_VERSION, fixture.docsA]);
    expect(await Project.commitSpecificationCheckpoint(input)).toMatchObject({
      ok: false, code: "REVERT_PRECHECK_FAILED", details: { effect: "none" },
    });
    expect(git(fixture.docsRepository, ["rev-parse", "HEAD"])).toBe(fixture.docsA);
    checkUserChanges();
    git(fixture.docsRepository, ["tag", "-d", HISTORICAL_VERSION]);

    const docs = fixture.docsRepository;
    const independent = Buffer.from("independent staged specification\n");
    const approved = Buffer.from("docs-v0.21\n");
    writeFile(docs, DOCS_SPEC_PATH, independent);
    git(docs, ["add", "--", DOCS_SPEC_PATH]);
    writeFile(docs, DOCS_SPEC_PATH, approved);
    const readBoth = () => [readRepositoryState(fixture.root, [HOST_PATH, STAGED_PATH, WORKTREE_PATH]),
      readRepositoryState(docs, [DOCS_SPEC_PATH, METADATA_PATH, STAGED_PATH, WORKTREE_PATH])];
    const before = readBoth();
    expect(gitBuffer(docs, ["show", `HEAD:${DOCS_SPEC_PATH}`])).toEqual(Buffer.from("docs-a\n"));
    expect(gitBuffer(docs, ["show", `:${DOCS_SPEC_PATH}`])).toEqual(independent);
    expectIndependentStaging(await Project.commitSpecificationCheckpoint(input), DOCS_SPEC_PATH);
    expect(readBoth()).toEqual(before);

    git(docs, ["add", "--", DOCS_SPEC_PATH]);
    const binding = data(await Project.commitSpecificationCheckpoint(input), "commit finite specification scope");
    expect(gitBuffer(docs, ["show", `${binding.docsCommit}:${DOCS_SPEC_PATH}`])).toEqual(approved);
    expect(gitBuffer(docs, ["show", `:${DOCS_SPEC_PATH}`])).toEqual(approved);
    expect(fs.readFileSync(path.join(docs, DOCS_SPEC_PATH))).toEqual(approved);
    expect(binding).toEqual({ version: "v0.21", docsCommit: git(fixture.docsRepository, ["rev-parse", "HEAD"]),
      hostCommit: fixture.hostA, docsAnchor: "v0.21" });
    expect(git(fixture.docsRepository, ["rev-parse", "refs/tags/v0.21^{commit}"])).toBe(binding.docsCommit);
    expect(git(fixture.docsRepository, ["rev-parse", "refs/tags/v9.9^{commit}"])).toBe(fixture.docsA);
    expect(gitBuffer(fixture.docsRepository, ["show", `${binding.docsCommit}:${METADATA_PATH}`])).toEqual(metadata);
    expect(git(fixture.docsRepository, ["diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD"]).split("\n").sort())
      .toEqual([METADATA_PATH, DOCS_SPEC_PATH].sort());
    checkUserChanges();
  });

  it.each([2, 48])("builds one tree per repository for approved changes across %i directories", { timeout: 180_000 }, async (directoryCount) => {
    const { docsRepository: docs, hostA, project, root } = createFixture();
    const documents = prepareApprovedBatch(docs, "docs/batch", directoryCount, "docs batch");
    const metadata = Buffer.from(versionMetadata(HISTORICAL_VERSION, hostA));
    writeFile(docs, METADATA_PATH, metadata);
    const binding = await commitObservedTree(() => Project.commitSpecificationCheckpoint({
      project, docsPaths: [METADATA_PATH, ...documents.paths], binding: { hostCommit: hostA },
      message: "commit approved document batch", version: HISTORICAL_VERSION, metadataPath: METADATA_PATH,
    }), "commit the approved document batch");
    const { docsCommit } = binding;
    expect(binding).toEqual({ version: HISTORICAL_VERSION, docsCommit: git(docs, ["rev-parse", "HEAD"]),
      hostCommit: hostA, docsAnchor: HISTORICAL_VERSION });
    expect(git(docs, ["rev-parse", `refs/tags/${HISTORICAL_VERSION}^{commit}`])).toBe(docsCommit);
    expect(git(root, ["rev-parse", "HEAD"])).toBe(hostA);
    expectCommittedPaths(docs, docsCommit, new Map<string, string>([[METADATA_PATH, "A"], ...documents.changes]));
    expect(gitBuffer(docs, ["show", `${docsCommit}:${METADATA_PATH}`])).toEqual(metadata);
    documents.verify(docsCommit);

    const host = prepareApprovedBatch(root, "src/batch", directoryCount, "host batch");
    const committed = await commitObservedTree(() => Project.bindArtifactCommit({
      project, paths: host.paths, message: "commit approved host batch",
    }), "commit the approved host batch");
    const hostCommit = git(root, ["rev-parse", "HEAD"]);
    expect(committed).toEqual({ commit: hostCommit, files: [...host.changes.keys()].sort(), created: true });
    expectCommittedPaths(root, hostCommit, host.changes);
    host.verify(hostCommit);
    expect(git(docs, ["rev-parse", "HEAD"])).toBe(docsCommit);
    expect(git(docs, ["rev-parse", `refs/tags/${HISTORICAL_VERSION}^{commit}`])).toBe(docsCommit);
  });

  it("rejects a local document path conflict before writing to either repository", { timeout: 180_000 }, async () => {
    const { root, docsRepository: docs, hostA, project } = createFixture();
    writeFile(docs, METADATA_PATH, versionMetadata(HISTORICAL_VERSION, hostA));
    preserveUserChanges(root, "host document conflict");
    preserveUserChanges(docs, "docs document conflict");
    const blockingFile = "docs/approved/unselected file";
    const approved = blockingFile + "/approved.txt";
    writeFile(docs, blockingFile, "user owns this path\n");

    const readRefs = () => [root, docs].map((cwd) => ({
      head: fs.readFileSync(path.join(cwd, ".git", "HEAD")),
      refs: gitBuffer(cwd, ["show-ref", "--head"]),
    }));
    const readIndexes = () => [root, docs].map((cwd) => fs.readFileSync(path.join(cwd, ".git", "index")));
    const readWorktree = () => {
      const files = new Map<string, Buffer>();
      const visit = (directory: string): void => {
        for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
          if (entry.name === ".git") continue;
          const absolute = path.join(directory, entry.name);
          if (entry.isDirectory()) visit(absolute);
          else if (entry.isFile()) files.set(path.relative(root, absolute), fs.readFileSync(absolute));
        }
      };
      visit(root);
      return files;
    };
    const refsBefore = readRefs();
    const indexesBefore = readIndexes();
    const worktreeBefore = readWorktree();

    const { result, commands } = await observeGit(() => Project.commitSpecificationCheckpoint({
      project, docsPaths: [METADATA_PATH, approved], binding: { hostCommit: hostA },
      message: "reject overlapping approved path", version: HISTORICAL_VERSION, metadataPath: METADATA_PATH,
    }));
    const error = `Selected path conflicts with an unselected user path: ${approved}`;
    expect(result).toEqual({
      ok: false, code: "REVERT_PRECHECK_FAILED", error, details: {
        effect: "none", retryable: false,
        issues: [{ code: "REVERT_PRECHECK_FAILED", message: error, severity: "block", file: approved }],
      },
    });
    const writes = new Set(["read-tree", "add", "write-tree", "hash-object", "mktree", "commit-tree",
      "update-index", "update-ref", "checkout-index", "tag"]);
    expect(commands).toContainEqual(expect.objectContaining({ name: "show-ref" }));
    expect(commands.filter(({ name }) => name !== undefined && writes.has(name))).toEqual([]);
    expect(readRefs()).toEqual(refsBefore);
    expect(readIndexes()).toEqual(indexesBefore);
    expect(readWorktree()).toEqual(worktreeBefore);
  });

  it("rejects an empty approval and tags the existing commit when approved documents are unchanged", { timeout: 180_000 }, async () => {
    const { docsRepository: docs, hostA, project } = createFixture();
    const metadata = Buffer.from(versionMetadata(HISTORICAL_VERSION, hostA));
    writeFile(docs, METADATA_PATH, metadata);
    const head = commitAll(docs, "already committed version metadata");
    const checkUserChanges = preserveUserChanges(docs, "docs no change");
    const indexPath = path.join(docs, ".git", "index");
    const originalIndex = fs.readFileSync(indexPath);
    const input: Project.CommitSpecificationCheckpointInput = {
      project, docsPaths: [], binding: { hostCommit: hostA }, message: "unchanged document tree",
      version: HISTORICAL_VERSION, metadataPath: METADATA_PATH,
    };
    expect(await Project.commitSpecificationCheckpoint(input)).toMatchObject({
      ok: false, code: "INVALID_PATH", details: { effect: "none" },
    });
    expect(git(docs, ["rev-parse", "HEAD"])).toBe(head);
    expect(git(docs, ["tag", "--list", HISTORICAL_VERSION])).toBe("");
    expect(fs.readFileSync(indexPath)).toEqual(originalIndex);
    checkUserChanges();

    const binding = data(await Project.commitSpecificationCheckpoint({
      ...input, docsPaths: [METADATA_PATH, DOCS_SPEC_PATH],
    }), "bind the unchanged document tree");
    expect(binding).toEqual({ version: HISTORICAL_VERSION, docsCommit: head, hostCommit: hostA,
      docsAnchor: HISTORICAL_VERSION });
    expect(git(docs, ["rev-parse", "HEAD"])).toBe(head);
    expect(git(docs, ["rev-parse", `refs/tags/${HISTORICAL_VERSION}^{commit}`])).toBe(head);
    expect(gitBuffer(docs, ["show", `:${METADATA_PATH}`])).toEqual(metadata);
    checkUserChanges();
  });

  it("rejects a candidate whose clean-filtered metadata differs from the approved binding", { timeout: 180_000 }, async () => {
    const { docsRepository: docs, docsA, hostA, project } = createFixture();
    const metadata = versionMetadata(HISTORICAL_VERSION, hostA);
    writeFile(docs, METADATA_PATH, metadata);
    writeFile(docs, ".git/info/attributes", `${METADATA_PATH} filter=change-version-metadata\n`);
    const node = process.execPath.replaceAll("\\", "/").replaceAll("'", "'\\''");
    git(docs, ["config", "filter.change-version-metadata.required", "true"]);
    const checkUserChanges = preserveUserChanges(docs, "docs invalid candidate");
    const indexPath = path.join(docs, ".git", "index");
    const originalIndex = fs.readFileSync(indexPath);
    const alteredCandidates = [
      versionMetadata(HISTORICAL_VERSION, "f".repeat(hostA.length)),
      versionMetadata(HISTORICAL_VERSION, hostA, "v9.9"),
    ];

    for (const candidate of alteredCandidates) {
      const encoded = Buffer.from(candidate).toString("base64");
      const filter = `require('node:fs').readFileSync(0);process.stdout.write(Buffer.from('${encoded}', 'base64'))`;
      git(docs, ["config", "filter.change-version-metadata.clean", `'${node}' -e "${filter}"`]);
      expect(await Project.commitSpecificationCheckpoint({
        project, docsPaths: [METADATA_PATH], binding: { hostCommit: hostA }, message: "reject altered candidate",
        version: HISTORICAL_VERSION, metadataPath: METADATA_PATH,
      })).toMatchObject({ ok: false, code: "SOURCE_INVALID", details: {
        effect: "none", issues: [expect.objectContaining({ file: METADATA_PATH })],
      } });
      expect(git(docs, ["rev-parse", "HEAD"])).toBe(docsA);
      expect(git(docs, ["tag", "--list", HISTORICAL_VERSION, "v9.9"])).toBe("");
      expect(fs.readFileSync(indexPath)).toEqual(originalIndex);
      expect(fs.readFileSync(path.join(docs, METADATA_PATH), "utf8")).toBe(metadata);
      checkUserChanges();
    }
  });

  it("rolls back the document index when the branch and tag transaction fails", { timeout: 180_000 }, async () => {
    const { docsRepository: docs, docsA, hostA, project } = createFixture();
    const metadata = versionMetadata(HISTORICAL_VERSION, hostA);
    writeFile(docs, METADATA_PATH, metadata);
    writeFile(docs, DOCS_SPEC_PATH, "approved docs change\n");
    const checkUserChanges = preserveUserChanges(docs, "docs locked tag");
    const gitDirectory = git(docs, ["rev-parse", "--absolute-git-dir"]);
    const indexPath = path.join(gitDirectory, "index");
    const originalIndex = fs.readFileSync(indexPath);
    const lock = path.join(gitDirectory, "refs", "tags", `${HISTORICAL_VERSION}.lock`);
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    fs.writeFileSync(lock, "foreign tag lock", "utf8");

    const result = await Project.commitSpecificationCheckpoint({
      project, docsPaths: [METADATA_PATH, DOCS_SPEC_PATH], binding: { hostCommit: hostA }, message: "reject locked tag",
      version: HISTORICAL_VERSION, metadataPath: METADATA_PATH,
    });
    expect(result).toMatchObject({ ok: false, code: "GIT_FAILED", details: { effect: "rolled-back" } });
    if (result.ok) throw new Error("Locked document tag unexpectedly created");
    expect(result.error).toMatch(/lock|update-ref/i);
    expect(git(docs, ["rev-parse", "refs/heads/main"])).toBe(docsA);
    expect(git(docs, ["tag", "--list", HISTORICAL_VERSION])).toBe("");
    expect(fs.readFileSync(lock, "utf8")).toBe("foreign tag lock");
    expect(fs.readFileSync(indexPath)).toEqual(originalIndex);
    expect(fs.readFileSync(path.join(docs, METADATA_PATH), "utf8")).toBe(metadata);
    expect(fs.readFileSync(path.join(docs, DOCS_SPEC_PATH), "utf8")).toBe("approved docs change\n");
    checkUserChanges();
  });

  it("moves named historical evidence into verifiable references using batched Git reads", { timeout: 180_000 }, async () => {
    const fixture = createFixture();
    const docs = fixture.docsRepository;
    const moved = await seedHistoricalEvidence(fixture, "v0.31", { recordCount: 24, withEmptyGeneration: true });
    const unselected = await seedHistoricalEvidence(fixture, "v0.32");
    const ledgerScope = { project: fixture.project, version: moved.version, kind: "review" } as const;
    const originalLedger = data(await Evidence.readRecords(ledgerScope), "read the live original review ledger");
    expect(originalLedger.invalidations).toHaveLength(1);
    const originalTree = git(docs, ["rev-parse", moved.commit + ":" + moved.directory]);
    const checkUserChanges = preserveUserChanges(docs, "history move");

    const defaultInput = historyCheckpoint(fixture, "v0.33");
    const defaultCommit = data(await Project.commitSpecificationCheckpoint(defaultInput), "commit with the default history selection");
    expect(defaultCommit.retainedEvidence).toBeUndefined();
    expectCommittedPaths(docs, defaultCommit.docsCommit, new Map([[defaultInput.metadataPath, "A"]]));
    expect(git(docs, ["rev-parse", "HEAD:" + moved.directory])).toBe(originalTree);
    expect(fs.readFileSync(path.join(docs, moved.indexPath))).toEqual(gitBuffer(docs, ["show", moved.commit + ":" + moved.indexPath]));
    expect(fs.existsSync(path.join(docs, moved.reference))).toBe(false);
    for (const relative of moved.emptyDirectories) expect(fs.readdirSync(path.join(docs, relative))).toEqual([]);

    const input = historyCheckpoint(fixture, "v0.34");
    const { result, events, commands } = await observeGit(() => Project.commitSpecificationCheckpoint({
      ...input, historicalEvidence: [moved.version],
    }));
    const binding = data(result, "move the named old review ledger");
    expect(binding).toEqual({ version: input.version, docsCommit: git(docs, ["rev-parse", "HEAD"]),
      hostCommit: fixture.hostA, docsAnchor: input.version });
    expect(git(docs, ["rev-parse", "refs/heads/main", "refs/tags/" + input.version]))
      .toBe([binding.docsCommit, binding.docsCommit].join("\n"));
    expect(git(docs, ["rev-parse", "refs/tags/" + moved.version])).toBe(moved.commit);
    expect(git(docs, ["cat-file", "-t", moved.commit])).toBe("commit");
    expect(git(docs, ["cat-file", "-t", originalTree])).toBe("tree");
    expect(git(docs, ["rev-parse", moved.commit + ":" + moved.directory])).toBe(originalTree);
    expect(gitBuffer(docs, ["show", binding.docsCommit + ":" + moved.metadataPath])).toEqual(Buffer.from(moved.metadata));
    expect(fs.readFileSync(path.join(docs, moved.metadataPath), "utf8")).toBe(moved.metadata);

    const reference = Buffer.from(JSON.stringify({ schema: "ait-evidence-ref/1", version: moved.version,
      commit: moved.commit, tree: originalTree }) + "\n");
    expect(fs.existsSync(path.join(docs, moved.directory))).toBe(false);
    expect(fs.readFileSync(path.join(docs, moved.reference))).toEqual(reference);
    expect(gitBuffer(docs, ["show", binding.docsCommit + ":" + moved.reference])).toEqual(reference);
    expect(gitBuffer(docs, ["show", ":" + moved.reference])).toEqual(reference);
    expectCommittedPaths(docs, binding.docsCommit, new Map([
      [input.metadataPath, "A"], [moved.reference, "A"], ...moved.files.map((relative): [string, string] => [relative, "D"]),
    ]));
    expect(fs.existsSync(path.join(docs, unselected.reference))).toBe(false);
    expect(fs.readFileSync(path.join(docs, unselected.indexPath)))
      .toEqual(gitBuffer(docs, ["show", unselected.commit + ":" + unselected.indexPath]));
    const history = data(await Evidence.readRecords(ledgerScope), "read the original review ledger through its reference");
    expect(history.records).toEqual(originalLedger.records);
    expect(history.invalidations).toEqual(originalLedger.invalidations);
    expect(history.activeIds).toEqual(originalLedger.activeIds);
    expect(fs.existsSync(path.join(docs, moved.directory))).toBe(false);
    checkUserChanges();

    const objectReads = events.filter(({ event, argv }) => event === "start" && argv?.includes("cat-file"));
    expect(objectReads.some(({ argv }) => argv?.includes("--batch"))).toBe(true);
    const readCommands = new Set(["cat-file", "ls-tree", "ls-files", "show"]);
    expect(commands.filter(({ name }) => name !== undefined && readCommands.has(name)).length).toBeLessThan(moved.files.length);
    expect(commands.filter(({ name }) => name === "add")).toHaveLength(1);
    expect(commands.filter(({ name }) => name === "write-tree")).toHaveLength(1);
    expect(commands.filter(({ name }) => name === "hash-object" || name === "mktree")).toEqual([]);
    const refUpdates = events.filter(({ event, argv }) => event === "start" && argv?.includes("update-ref"));
    expect(refUpdates).toHaveLength(1);
    expect(refUpdates[0]?.argv).toContain("--stdin");
  });

  it("retains unverifiable historical versions while moving equivalent evidence from the same request", { timeout: 180_000 }, async () => {
    const fixture = createFixture();
    const docs = fixture.docsRepository;
    const dirty = await seedHistoricalEvidence(fixture, "v0.31");
    const staged = await seedHistoricalEvidence(fixture, "v0.32");
    const ignored = await seedHistoricalEvidence(fixture, "v0.33", { invalidate: false });
    const linked = await seedHistoricalEvidence(fixture, "v0.34");
    const missingTag = await seedHistoricalEvidence(fixture, "v0.35", { tag: false });
    const wrongVersion = await seedHistoricalEvidence(fixture, "v0.36", {
      metadata: versionMetadata("v0.39", fixture.hostA) + "merged_at: " + EVIDENCE_MERGED_AT + "\n",
    });
    const incomplete = await seedHistoricalEvidence(fixture, "v0.37", {
      metadata: versionMetadata("v0.37", fixture.hostA) + "merged_at: null\n",
    });
    const missingObject = await seedHistoricalEvidence(fixture, "v0.38");
    const movable = await seedHistoricalEvidence(fixture, "v0.39", { invalidate: false });
    expect(fs.readdirSync(path.join(docs, movable.directory, "review", "invalidations"))).toEqual([]);
    const input = historyCheckpoint(fixture, "v0.40");
    preserveUserChanges(docs, "history retention");

    const originalDirty = fs.readFileSync(path.join(docs, dirty.indexPath));
    writeFile(docs, dirty.indexPath, Buffer.concat([originalDirty, Buffer.from("\n")]));
    const originalStaged = fs.readFileSync(path.join(docs, staged.recordPath));
    writeFile(docs, staged.recordPath, "independently staged review bytes\n");
    git(docs, ["add", "--", staged.recordPath]);
    writeFile(docs, staged.recordPath, originalStaged);

    const extra = ignored.directory + "/review/invalidations/local.ignore";
    fs.appendFileSync(path.join(docs, ".git", "info", "exclude"), "/" + extra + "\n", "utf8");
    writeFile(docs, extra, "ignored user bytes\n");
    expect(git(docs, ["check-ignore", "--", extra])).toBe(extra);
    const linkedRecords = path.dirname(path.join(docs, linked.recordPath));
    const linkTarget = path.join(fixture.root, "linked-review-records");
    fs.renameSync(linkedRecords, linkTarget);
    fs.symlinkSync(linkTarget, linkedRecords, process.platform === "win32" ? "junction" : "dir");
    const linkBefore = fs.readlinkSync(linkedRecords);
    git(docs, ["tag", "-a", "-f", "-m", "fixture tag whose object is unavailable", missingObject.version, missingObject.commit]);
    const oid = git(docs, ["rev-parse", "refs/tags/" + missingObject.version]);
    const objectPath = path.join(docs, ".git", "objects", oid.slice(0, 2), oid.slice(2));
    fs.unlinkSync(objectPath);

    const retained = [dirty, staged, ignored, linked, missingTag, wrongVersion, incomplete, missingObject];
    const paths = [extra, ...retained.flatMap((old) => [...old.files, old.metadataPath])];
    const readFiles = () => paths.map((relative) => fs.readFileSync(path.join(docs, relative)));
    const readIndex = () => gitBuffer(docs, ["ls-files", "--stage", "-z", "--", ...retained.map((old) => old.directory)]);
    const worktreeBefore = readFiles();
    const indexBefore = readIndex();
    const binding = data(await Project.commitSpecificationCheckpoint({
      ...input, historicalEvidence: [...retained.map((old) => old.version), movable.version],
    }), "move only the independently verified old review ledger");
    expect(binding.retainedEvidence?.map(({ version }) => version).sort()).toEqual(retained.map(({ version }) => version));
    const reasons = new Map(binding.retainedEvidence?.map(({ version, reason }) => [version, reason]));
    expect(reasons.get(dirty.version)).toMatch(/bytes|blob/i);
    expect(reasons.get(staged.version)).toMatch(/stag|index/i);
    expect(reasons.get(ignored.version)).toContain(extra);
    expect(reasons.get(linked.version)).toMatch(/link|records/i);
    expect(reasons.get(missingTag.version)).toMatch(/tag|refs\/tags/i);
    expect(reasons.get(wrongVersion.version)).toMatch(/metadata|selected merged version/i);
    expect(reasons.get(incomplete.version)).toMatch(/metadata|merge state/i);
    expect(reasons.get(missingObject.version)).toMatch(/tag|unreadable|object/i);

    expect(readFiles()).toEqual(worktreeBefore);
    expect(readIndex()).toEqual(indexBefore);
    expect(fs.readlinkSync(linkedRecords)).toBe(linkBefore);
    expect(fs.existsSync(objectPath)).toBe(false);
    for (const old of retained) expect(fs.existsSync(path.join(docs, old.reference))).toBe(false);
    expect(fs.existsSync(path.join(docs, movable.directory))).toBe(false);
    expect(fs.existsSync(path.join(docs, movable.reference))).toBe(true);
    expectCommittedPaths(docs, binding.docsCommit, new Map([
      [input.metadataPath, "A"], [movable.reference, "A"], ...movable.files.map((relative): [string, string] => [relative, "D"]),
    ]));
    expect(git(docs, ["diff", "--cached", "--name-only"]).split("\n").sort()).toEqual([STAGED_PATH, staged.recordPath].sort());
    expect(gitBuffer(docs, ["show", ":" + STAGED_PATH])).toEqual(Buffer.from("history retention staged\n"));
    expect(fs.readFileSync(path.join(docs, STAGED_PATH), "utf8")).toBe("history retention staged worktree\n");
    expect(fs.readFileSync(path.join(docs, WORKTREE_PATH), "utf8")).toBe("history retention worktree\n");
    expect(fs.readFileSync(path.join(docs, "unrelated/untracked.bin"))).toEqual(Buffer.from([0x75, 0x73, 0x65, 0x72, 0x00, 0xff]));
  });

  it.each(["commit-tree", "update-ref"] as const)("restores moved historical evidence when Git %s fails", { timeout: 180_000 }, async (command) => {
    const fixture = createFixture();
    const docs = fixture.docsRepository;
    const moved = await seedHistoricalEvidence(fixture, "v0.31", { withEmptyGeneration: true });
    const input = historyCheckpoint(fixture, "v0.32");
    const checkUserChanges = preserveUserChanges(docs, "history rollback");
    const readDocs = () => readRepositoryState(docs, [moved.metadataPath, ...moved.files, input.metadataPath, STAGED_PATH, WORKTREE_PATH]);
    const original = readDocs();
    const evidenceRoot = path.join(docs, ".meta", "evidence");
    const originalNames = fs.readdirSync(evidenceRoot).sort();
    const originalModes = moved.files.map((relative) => fs.lstatSync(path.join(docs, relative)).mode);
    const emptyDirectories = moved.emptyDirectories.map((relative) => path.join(docs, relative));
    const originalDirectoryModes = emptyDirectories.map((directory) => fs.lstatSync(directory).mode);
    const lockedTag = path.join(docs, ".git", "refs", "tags", input.version + ".lock");
    const authorDate = process.env.GIT_AUTHOR_DATE;
    if (command === "commit-tree") setEnvironment("GIT_AUTHOR_DATE", "invalid history fixture date");
    else fs.writeFileSync(lockedTag, "foreign history tag lock", "utf8");

    const runGitSync = GitRunner.runGitSync;
    let remainingDirectoriesAtFailure: string[] | undefined;
    const calls = vi.spyOn(GitRunner, "runGitSync").mockImplementation((cwd, args, options) => {
      if (cwd === docs && args.includes(command) && remainingDirectoriesAtFailure === undefined) {
        remainingDirectoriesAtFailure = emptyDirectories.filter((directory) => fs.existsSync(directory));
      }
      return runGitSync(cwd, args, options);
    });
    try {
      const result = await Project.commitSpecificationCheckpoint({ ...input, historicalEvidence: [moved.version] });
      expect(result).toMatchObject({ ok: false, code: "GIT_FAILED", details: { effect: "rolled-back" } });
      if (result.ok) throw new Error("Git unexpectedly committed despite the fixture failure");
      expect(result.error).toContain("git " + command + " failed");
      expect(calls.mock.calls.some(([cwd, args]) => cwd === docs && args.includes(command))).toBe(true);
      expect(remainingDirectoriesAtFailure).toEqual([]);
      const temporaryIndexes = new Set(calls.mock.calls.flatMap(([, , options]) =>
        options?.indexFile === undefined ? [] : [options.indexFile]));
      expect(temporaryIndexes.size).toBe(1);
      for (const index of temporaryIndexes) expect(fs.existsSync(path.dirname(index))).toBe(false);
    } finally {
      calls.mockRestore();
      if (command === "commit-tree") {
        if (authorDate === undefined) clearEnvironment("GIT_AUTHOR_DATE");
        else setEnvironment("GIT_AUTHOR_DATE", authorDate);
      }
    }
    expect(readDocs()).toEqual(original);
    expect(moved.files.map((relative) => fs.lstatSync(path.join(docs, relative)).mode)).toEqual(originalModes);
    expect(emptyDirectories.map((directory) => fs.lstatSync(directory).mode)).toEqual(originalDirectoryModes);
    for (const directory of emptyDirectories) expect(fs.readdirSync(directory)).toEqual([]);
    expect(fs.readdirSync(evidenceRoot).sort()).toEqual(originalNames);
    expect(fs.existsSync(path.join(docs, moved.reference))).toBe(false);
    expect(git(docs, ["tag", "--list", input.version])).toBe("");
    if (command === "update-ref") expect(fs.readFileSync(lockedTag, "utf8")).toBe("foreign history tag lock");
    checkUserChanges();
  });

  it("explicitly restores D and C while retaining readable version metadata and unrelated user state", { timeout: 180_000 }, async () => {
    const fixture = createFixture("bound-history");
    advanceToC(fixture);
    const checkHost = preserveUserChanges(fixture.root, "host restore");
    const checkDocs = preserveUserChanges(fixture.docsRepository, "docs restore");
    const input = restoreInput(fixture);
    const { root, docsRepository: docs } = fixture;
    const readBoth = () => [readRepositoryState(root, [HOST_PATH, STAGED_PATH, WORKTREE_PATH]),
      readRepositoryState(docs, [DOCS_SPEC_PATH, METADATA_PATH, STAGED_PATH, WORKTREE_PATH])];
    const participants = [
      { cwd: root, relative: HOST_PATH, target: fixture.hostA },
      { cwd: docs, relative: DOCS_SPEC_PATH, target: fixture.docsA },
    ];
    for (const { cwd, relative } of participants) {
      writeFile(cwd, relative, "independent staged restore input\n");
      git(cwd, ["add", "--", relative]);
      writeFile(cwd, relative, "independent worktree restore input\n");
      const before = readBoth();
      const { result, commands } = await observeGit(() => Project.restoreRepositories(input));
      expectIndependentStaging(result, relative);
      expect(commands.filter(({ name }) => name === "update-index" || name === "checkout-index" || name === "update-ref"))
        .toEqual([]);
      expect(readBoth()).toEqual(before);
      git(cwd, ["restore", "--staged", "--", relative]);
    }
    for (const { cwd, relative, target } of participants) {
      git(cwd, ["restore", `--source=${target}`, "--staged", "--", relative]);
      expect(gitBuffer(cwd, ["show", `:${relative}`])).toEqual(gitBuffer(cwd, ["show", `${target}:${relative}`]));
    }
    const result = data(await Project.restoreRepositories(input), "restore both repositories");
    expect(result).toEqual({ restored: ["docs", "host"], binding: input.target, files: [...input.paths].sort() });
    expect(git(fixture.docsRepository, ["rev-parse", "HEAD"])).toBe(fixture.docsA);
    expect(git(fixture.root, ["rev-parse", "HEAD"])).toBe(fixture.hostA);
    expect(fs.readFileSync(path.join(fixture.root, HOST_PATH), "utf8")).toBe("host-a\n");
    expect(fs.readFileSync(path.join(fixture.docsRepository, DOCS_SPEC_PATH), "utf8")).toBe("docs-a\n");
    expect(fs.readFileSync(path.join(fixture.docsRepository, METADATA_PATH), "utf8")).toBe(versionMetadata("v0.21", fixture.hostA));
    expect(git(fixture.docsRepository, ["rev-parse", "refs/tags/" + HISTORICAL_VERSION + "^{commit}"])).toBe(fixture.docsA);
    const historical = data(await readSpecSnapshot({ project: fixture.project, version: { kind: "version", id: HISTORICAL_VERSION } }),
      "read the restored original /1 version");
    expect(historical.graphSchema).toBeUndefined();
    expect(historical.edges).toEqual(expect.arrayContaining([
      { src: "[PRD]-historical_publication:release", dst: "[FSD]-historical_publication:release", rel: "derives" },
      { src: "[FSD]-historical_publication:TEST", dst: "[TDD]-historical_publication_tests", rel: "details" },
    ]));
    const originalTestFile = "tdd/[TDD]-historical_publication_tests.md";
    expect(historical.artifacts).toEqual([{ owner: "[TDD]-historical_publication_tests", tdd: originalTestFile,
      target: "tests/historical-publication.test.mjs" }]);
    expect(historical.testCoverage.find(({ kind }) => kind === "module")).toMatchObject({
      test: "[FSD]-historical_publication:TEST", testTdds: [originalTestFile],
      requiredRuns: [{ id: "historical_publication", testTdd: originalTestFile, scenario: "[TDD]-historical_publication_tests:TEST" }],
    });
    expect(historical.documents).toHaveLength(3);
    for (const record of [".meta/profile.json", ".meta/specgraph-" + HISTORICAL_VERSION + ".yaml",
      ".meta/chunks-index-" + HISTORICAL_VERSION + ".yaml"]) {
      expect(fs.readFileSync(path.join(fixture.docsRepository, record)))
        .toEqual(gitBuffer(fixture.docsRepository, ["show", fixture.docsA + ":" + record]));
    }
    for (const { content, file } of historical.documents) {
      const original = gitBuffer(fixture.docsRepository, ["show", fixture.docsA + ":versions/" + HISTORICAL_VERSION + "/" + file]);
      expect(Buffer.from(content, "utf8")).toEqual(original);
    }
    checkHost();
    checkDocs();
  });

  it("checks many independent paths without comparing every selected and unselected pair", { timeout: 180_000 }, async () => {
    const { project, root } = createHostFixture();
    const selected = Array.from({ length: 48 }, (_, index) => "src/collision-path-" + index);
    const outside = selected.flatMap((relative) => [relative + "-outside.txt", relative + "-directory/note.txt"]);
    for (const relative of outside) writeFile(root, relative, relative);
    writeFile(root, HOST_PATH, "approved host change\n");

    const mutablePath = createRequire(import.meta.url)("node:path") as typeof path;
    const resolves = vi.spyOn(mutablePath, "resolve");
    const comparisons = vi.spyOn(mutablePath, "relative");
    syncBuiltinESMExports();
    try {
      const result = data(await Project.bindArtifactCommit({
        project, paths: [HOST_PATH, ...selected], message: "commit without crossing a path boundary",
      }), "commit with many unrelated paths");
      expect(result).toMatchObject({ created: true, files: [HOST_PATH] });
      const pathOperations = [...resolves.mock.calls, ...comparisons.mock.calls]
        .filter((args) => args.some((argument) => argument.includes("collision-path-"))).length;
      expect(pathOperations).toBeGreaterThanOrEqual(selected.length + outside.length);
      expect(pathOperations).toBeLessThan(12 * (selected.length + outside.length));
    } finally {
      comparisons.mockRestore();
      resolves.mockRestore();
      syncBuiltinESMExports();
    }
    expect(git(root, ["diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD"])).toBe(HOST_PATH);
    for (const relative of outside) expect(fs.readFileSync(path.join(root, relative), "utf8")).toBe(relative);
  });

  it("rejects unselected ancestor and descendant paths using platform path identity", { timeout: 180_000 }, async () => {
    const { project, root, hostA } = createHostFixture();
    const outsideDirectory = process.platform === "win32" ? "User-Scope" : "user-scope";
    const conflicts = [
      { selected: "user-scope/parent/child.txt", outside: outsideDirectory + "/parent" },
      { selected: "user-scope/descendants", outside: outsideDirectory + "/descendants/child.txt" },
    ];
    for (const { outside } of conflicts) writeFile(root, outside, outside);
    const index = path.join(root, ".git", "index");
    const originalIndex = fs.readFileSync(index);

    for (const { selected, outside } of conflicts) {
      expect(await Project.bindArtifactCommit({ project, paths: [selected], message: "reject an overlapping path" }))
        .toMatchObject({ ok: false, code: "REVERT_PRECHECK_FAILED", details: {
          effect: "none", issues: [expect.objectContaining({ file: selected })],
        } });
      expect(git(root, ["rev-parse", "HEAD"])).toBe(hostA);
      expect(fs.readFileSync(index)).toEqual(originalIndex);
      expect(fs.readFileSync(path.join(root, outside), "utf8")).toBe(outside);
    }
  });

  it("rejects directory selections and paths inside real nested repositories", { timeout: 180_000 }, async () => {
    const fixture = createFixture("bound-history");
    const { root, docsRepository: docs, project } = fixture;
    advanceToC(fixture);
    const nestedDirectory = "vendor/embedded";
    const nestedPath = `${nestedDirectory}/owned.txt`;
    const nested = [root, docs].map((cwd) => {
      fs.appendFileSync(path.join(cwd, ".git", "info", "exclude"), `/${nestedDirectory}/\n`, "utf8");
      const directory = path.join(cwd, nestedDirectory);
      initializeRepository(directory);
      writeFile(directory, "owned.txt", "owned by the nested repository\n");
      commitAll(directory, "nested repository baseline");
      writeFile(directory, "owned.txt", "nested staged content\n");
      git(directory, ["add", "--", "owned.txt"]);
      writeFile(directory, "owned.txt", "nested worktree content\n");
      return directory;
    });
    const version = "v9.9";
    const metadataPath = `.meta/versions/${version}.yaml`;
    const hostCommit = git(root, ["rev-parse", "HEAD"]);
    writeFile(docs, metadataPath, versionMetadata(version, hostCommit));
    const readAll = () => [readRepositoryState(root, [HOST_PATH]),
      readRepositoryState(docs, [DOCS_SPEC_PATH, METADATA_PATH, metadataPath]),
      ...nested.map((directory) => readRepositoryState(directory, ["owned.txt"]))];
    const before = readAll();
    const expectBoundaryFailure = (result: Protocol.Result<unknown>, relative: string, error: string) => {
      expect(result).toMatchObject({ ok: false, code: "REVERT_PRECHECK_FAILED", error,
        details: { effect: "none", issues: [expect.objectContaining({ file: relative })] } });
      expect(readAll()).toEqual(before);
    };

    for (const { hostPath, docsPath, reason } of [
      { hostPath: "src", docsPath: "docs", reason: "Selected path is a tracked directory: " },
      { hostPath: nestedPath, docsPath: nestedPath, reason: "Selected path enters a nested repository: " },
    ]) {
      expectBoundaryFailure(await Project.bindArtifactCommit({ project, paths: [hostPath], message: "host boundary" }),
        hostPath, reason + hostPath);
      expectBoundaryFailure(await Project.commitSpecificationCheckpoint({
        project, docsPaths: [metadataPath, docsPath], binding: { hostCommit },
        message: "document boundary", version, metadataPath,
      }), docsPath, reason + docsPath);
    }
    const input = restoreInput(fixture);
    for (const relative of [nestedPath, `project-docs/${nestedPath}`]) {
      expectBoundaryFailure(await Project.restoreRepositories({ ...input, paths: [...input.paths, relative] }),
        nestedPath, `Selected path enters a nested repository: ${nestedPath}`);
    }
  });

  it("restores a wide literal path set and stops before mutation when a later tree batch fails", { timeout: 180_000 }, async () => {
    const fixture = createFixture("bound-history");
    const { root, docsRepository: docs, hostA } = fixture;
    const tracked = Array.from({ length: 88 }, (_, index) => ({
      relative: "docs/wide/" + String(index).padStart(3, "0") + " " + "雪".repeat(32) + " [notes].bin",
      bytes: Buffer.from([index, 0, 255]),
    }));
    for (const { relative, bytes } of tracked) writeFile(docs, relative, bytes);
    const docsTarget = commitAll(docs, "target with many literal document paths");
    git(docs, ["tag", "-f", HISTORICAL_VERSION, docsTarget]);

    const deleted = tracked[0]!.relative;
    const modified = tracked.at(-1)!.relative;
    const laterOnly = "docs/wide/current only [notes].bin";
    fs.unlinkSync(path.join(docs, deleted));
    writeFile(docs, modified, "later bytes\n");
    writeFile(docs, laterOnly, "later file\n");
    const { hostC, docsC } = advanceToC(fixture);
    const checkDocs = preserveUserChanges(docs, "wide restore");

    const conflict = "unrelated/merge conflict.bin";
    const conflictBytes = Buffer.from([1, 0, 255]);
    writeFile(root, conflict, conflictBytes);
    const stageOids = git(root, ["rev-parse", hostA + ":" + HOST_PATH, hostC + ":" + HOST_PATH,
      hostA + ":" + STAGED_PATH]).split("\n");
    const stageRows = stageOids.map((oid, index) => "100644 " + oid + " " + (index + 1) + "\t" + conflict + "\0").join("");
    git(root, ["update-index", "-z", "--index-info"], stageRows);
    const conflictEntries = gitBuffer(root, ["ls-files", "--stage", "-z", "--", conflict]);
    expect(conflictEntries).toEqual(Buffer.from(stageRows));
    const indexes = [path.join(root, ".git", "index"), path.join(docs, ".git", "index")];
    const beforeIndexes = indexes.map((index) => fs.readFileSync(index));

    const original = restoreInput(fixture);
    const input: Project.RestoreRepositoriesInput = { ...original,
      target: { ...original.target, docsCommit: docsTarget },
      paths: [...tracked.map(({ relative }) => "project-docs/" + relative).reverse(),
        "project-docs/" + laterOnly, ...original.paths],
    };
    const documentPaths = [DOCS_SPEC_PATH, METADATA_PATH, laterOnly, ...tracked.map(({ relative }) => relative)].sort();
    const scopedDocumentTree = (cwd: string, args: readonly string[]): boolean =>
      cwd === docs && args[1] === "ls-tree" && args.includes("--");
    const runGitSync = GitRunner.runGitSync;
    const diagnostic = "fixture could not read the second selected tree batch";
    let failSecondBatch = true;
    let attemptedBatches = 0;
    let firstTreeEntry: string | undefined;
    const gitCalls = vi.spyOn(GitRunner, "runGitSync").mockImplementation((cwd, args, options) => {
      if (!scopedDocumentTree(cwd, args)) return runGitSync(cwd, args, options);
      attemptedBatches++;
      if (failSecondBatch && attemptedBatches === 2) {
        return { status: 128, signal: null, stdout: "", stderr: diagnostic };
      }
      const result = runGitSync(cwd, args, options);
      if (failSecondBatch || result.status !== 0) return result;
      if (attemptedBatches === 1) firstTreeEntry = result.stdout.split("\0", 1)[0];
      if (attemptedBatches === 2 && firstTreeEntry) {
        return { ...result, stdout: firstTreeEntry + "\0" + result.stdout };
      }
      return result;
    });
    try {
      expect(await Project.restoreRepositories(input)).toMatchObject({
        ok: false, code: "GIT_FAILED", error: "git ls-tree failed: " + diagnostic, details: { effect: "none" },
      });
      expect(attemptedBatches).toBe(2);
      expect(gitCalls.mock.calls.filter(([, args]) =>
        args[1] === "update-index" || args[1] === "checkout-index" || args[1] === "update-ref")).toEqual([]);
      expect(git(root, ["rev-parse", "HEAD"])).toBe(hostC);
      expect(git(docs, ["rev-parse", "HEAD"])).toBe(docsC);
      expect(indexes.map((index) => fs.readFileSync(index))).toEqual(beforeIndexes);
      expect(fs.existsSync(path.join(docs, deleted))).toBe(false);
      expect(fs.readFileSync(path.join(docs, modified), "utf8")).toBe("later bytes\n");
      expect(fs.readFileSync(path.join(docs, laterOnly), "utf8")).toBe("later file\n");
      checkDocs();

      failSecondBatch = false;
      attemptedBatches = 0;
      gitCalls.mockClear();
      expect(data(await Project.restoreRepositories(input), "restore all approved paths")).toEqual({
        restored: ["docs", "host"], binding: input.target, files: [...input.paths].sort(),
      });
      const batches = gitCalls.mock.calls.filter(([cwd, args]) => scopedDocumentTree(cwd, args)).map(([, args]) => {
        expect(args).toEqual(expect.arrayContaining(["--literal-pathspecs", "-z", docsTarget]));
        return args.slice(args.indexOf("--") + 1);
      });
      expect(batches.length).toBeGreaterThan(2);
      expect(batches.flat()).toEqual(documentPaths);
      for (const batch of batches) {
        const cost = batch.reduce((sum, relative) => sum + 2 * Math.max(Buffer.byteLength(relative), relative.length) + 3, 0);
        expect(cost).toBeLessThanOrEqual(8_000);
      }
      expect(firstTreeEntry).toBeTruthy();
      const presentPaths = documentPaths.filter((relative) => relative !== laterOnly);
      const checkout = gitCalls.mock.calls.find(([cwd, args]) => cwd === docs && args[1] === "checkout-index");
      expect(checkout?.[1]).toEqual(["--literal-pathspecs", "checkout-index", "--force", "-z", "--stdin"]);
      expect(checkout?.[2]?.input?.split("\0")).toEqual([...presentPaths, ""]);
      const update = gitCalls.mock.calls.find(([cwd, args]) => cwd === docs && args[1] === "update-index");
      expect(update?.[1]).toEqual(["--literal-pathspecs", "update-index", "-z", "--index-info"]);
      const indexRows = update?.[2]?.input?.split("\0") ?? [];
      expect(indexRows.slice(0, documentPaths.length).map((row) => row.split("\t")[1])).toEqual(documentPaths);
      expect(indexRows.slice(documentPaths.length, -1).map((row) => row.split("\t")[1])).toEqual(presentPaths);
      expect(indexRows.at(-1)).toBe("");

      gitCalls.mockClear();
      expect(data(await Project.restoreRepositories({ ...input, scope: "host", paths: [] }), "restore an empty host scope"))
        .toEqual({ restored: ["host"], binding: input.target, files: [] });
      expect(gitCalls.mock.calls.filter(([, args]) =>
        (args[1] === "ls-tree" || args[1] === "ls-files") && args.includes("--") ||
        args[1] === "update-index" || args[1] === "checkout-index" || args[1] === "update-ref")).toEqual([]);
    } finally {
      gitCalls.mockRestore();
    }
    expect(git(root, ["rev-parse", "HEAD"])).toBe(hostA);
    expect(git(docs, ["rev-parse", "HEAD"])).toBe(docsTarget);
    expect(git(docs, ["rev-parse", "refs/tags/" + HISTORICAL_VERSION + "^{commit}"])).toBe(docsTarget);
    expect(fs.readFileSync(path.join(root, HOST_PATH), "utf8")).toBe("host-a\n");
    expect(fs.readFileSync(path.join(docs, DOCS_SPEC_PATH), "utf8")).toBe("docs-a\n");
    expect(fs.readFileSync(path.join(docs, METADATA_PATH), "utf8")).toBe(versionMetadata(HISTORICAL_VERSION, hostA));
    for (const { relative, bytes } of tracked) expect(fs.readFileSync(path.join(docs, relative))).toEqual(bytes);
    expect(fs.existsSync(path.join(docs, laterOnly))).toBe(false);
    expect(gitBuffer(root, ["ls-files", "--stage", "-z", "--", conflict])).toEqual(conflictEntries);
    expect(fs.readFileSync(path.join(root, conflict))).toEqual(conflictBytes);
    checkDocs();
  });

  it("reports the real second-repository failure and rolls the local two-repository switch back", { timeout: 180_000 }, async () => {
    const fixture = createFixture("bound-history");
    const { root, docsRepository: docs } = fixture;
    const current = advanceToC(fixture);
    const checkHost = preserveUserChanges(fixture.root, "host failed restore");
    const checkDocs = preserveUserChanges(fixture.docsRepository, "docs failed restore");
    const gitDirectory = git(fixture.root, ["rev-parse", "--absolute-git-dir"]);
    const lock = path.join(gitDirectory, "refs", "heads", "main.lock");
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    fs.writeFileSync(lock, "foreign ref lock", "utf8");
    const readHost = () => readRepositoryState(root, [HOST_PATH, STAGED_PATH, WORKTREE_PATH, "unrelated/untracked.bin"]);
    const readDocs = () => readRepositoryState(docs,
      [DOCS_SPEC_PATH, METADATA_PATH, STAGED_PATH, WORKTREE_PATH, "unrelated/untracked.bin"]);
    const hostBefore = readHost();
    const docsBefore = readDocs();
    const input = restoreInput(fixture);
    const result = await Project.restoreRepositories(input);
    expect(result).toMatchObject({ ok: false, code: "GIT_FAILED", details: { effect: "rolled-back" } });
    if (result.ok) throw new Error("Locked host ref unexpectedly restored");
    expect(result.error).toMatch(/lock|update-ref/i);
    expect(git(fixture.docsRepository, ["rev-parse", "HEAD"])).toBe(current.docsC);
    expect(git(fixture.root, ["rev-parse", "HEAD"])).toBe(current.hostC);
    expect(fs.readFileSync(path.join(fixture.docsRepository, DOCS_SPEC_PATH), "utf8")).toBe("docs-c\n");
    expect(fs.readFileSync(path.join(fixture.root, HOST_PATH), "utf8")).toBe("host-c\n");
    expect(fs.readFileSync(lock, "utf8")).toBe("foreign ref lock");
    expect(readHost()).toEqual(hostBefore);
    expect(readDocs()).toEqual(docsBefore);
    checkHost();
    checkDocs();

    // Lock the document ref only after its forward switch, so compensation hits a real Git lock.
    const compensationLock = path.join(docs, ".git", "refs", "heads", "main.lock");
    let documentHeadWhenHostAttempted: string | undefined;
    const runGitSync = GitRunner.runGitSync;
    const gitCalls = vi.spyOn(GitRunner, "runGitSync").mockImplementation((cwd, args, options) => {
      if (cwd === root && args[1] === "update-ref" && documentHeadWhenHostAttempted === undefined) {
        documentHeadWhenHostAttempted = git(docs, ["rev-parse", "HEAD"]);
        fs.writeFileSync(compensationLock, "foreign compensation lock", "utf8");
      }
      return runGitSync(cwd, args, options);
    });
    const partial = await Project.restoreRepositories(input).finally(() => gitCalls.mockRestore());
    expect(documentHeadWhenHostAttempted).toBe(fixture.docsA);
    expect(partial).toMatchObject({ ok: false, code: "GIT_FAILED", details: {
      effect: "partial", retryable: false, issues: [
        expect.objectContaining({ code: "GIT_FAILED", file: root, message: expect.stringMatching(/main\.lock/i) }),
        expect.objectContaining({ code: "GIT_FAILED", file: docs, message: expect.stringMatching(/main\.lock/i) }),
      ],
    } });
    if (partial.ok) throw new Error("Locked compensation unexpectedly succeeded");
    expect(partial.error).toMatch(/main\.lock/i);
    expect(git(docs, ["rev-parse", "refs/heads/main"])).toBe(fixture.docsA);
    expect(git(docs, ["rev-parse", `refs/tags/${HISTORICAL_VERSION}^{commit}`])).toBe(fixture.docsA);
    expect(readHost()).toEqual(hostBefore);
    const { head, index, worktree } = readDocs();
    expect(head).toEqual(docsBefore.head);
    expect(git(docs, ["rev-parse", "HEAD"])).toBe(fixture.docsA);
    expect(index).toEqual(docsBefore.index);
    expect(worktree).toEqual(docsBefore.worktree);
    expect(gitBuffer(docs, ["show", `:${DOCS_SPEC_PATH}`])).toEqual(Buffer.from("docs-c\n"));
    expect(fs.readFileSync(lock, "utf8")).toBe("foreign ref lock");
    expect(fs.readFileSync(compensationLock, "utf8")).toBe("foreign compensation lock");
    expect(git(docs, ["diff", "--cached", "--name-only"]).split("\n").sort()).toEqual([DOCS_SPEC_PATH, STAGED_PATH]);
    checkHost();
  });

  it("reports an unbound host and explicitly restores older docs-only history", { timeout: 180_000 }, async () => {
    const root = temporaryRoot("ait-repository-history-no-host-");
    const home = temporaryRoot("ait-repository-history-home-");
    isolateProcess(home);
    const project = { cwd: root, docsRoot: path.join(root, "project-docs", "docs"),
      metaRoot: path.join(root, "project-docs", ".meta") };
    fs.mkdirSync(project.docsRoot, { recursive: true });
    writeFile(root, HOST_PATH, "untracked without Git\n");
    expect(await Project.bindArtifactCommit({ project, paths: [HOST_PATH], message: "no host" })).toEqual({
      ok: true, data: { commit: null, files: [], created: false },
    });
    expect(fs.readFileSync(path.join(root, HOST_PATH), "utf8")).toBe("untracked without Git\n");

    const fixture = createFixture("unbound-history");
    const current = advanceToC(fixture);
    const original = restoreInput(fixture);
    const input: Project.RestoreRepositoriesInput = { ...original, scope: "docs",
      target: { ...original.target, hostCommit: null }, paths: [PROJECT_DOCS_SPEC_PATH, PROJECT_METADATA_PATH] };
    expect(data(await Project.restoreRepositories(input), "restore docs-only historical version")).toEqual({
      restored: ["docs"], binding: input.target, files: [...input.paths].sort(),
    });
    expect(git(fixture.docsRepository, ["rev-parse", "HEAD"])).toBe(fixture.docsA);
    expect(git(fixture.root, ["rev-parse", "HEAD"])).toBe(current.hostC);
    expect(fs.readFileSync(path.join(fixture.root, HOST_PATH), "utf8")).toBe("host-c\n");
  });

  it("rejects bad bindings, missing tags and missing required hosts before switching either repository", { timeout: 180_000 }, async () => {
    const fixture = createFixture("bound-history");
    const current = advanceToC(fixture);
    const input = restoreInput(fixture);
    expect(await Project.restoreRepositories({ ...input,
      target: { ...input.target, hostCommit: current.hostC } })).toMatchObject({
      ok: false, code: "SOURCE_INVALID", details: { effect: "none" },
    });

    expect(await Project.restoreRepositories({ ...input,
      target: { ...input.target, docsCommit: "0".repeat(fixture.docsA.length) } })).toMatchObject({
      ok: false, code: "GIT_FAILED", details: { effect: "none" },
    });
    expect(git(fixture.docsRepository, ["rev-parse", "HEAD"])).toBe(current.docsC);
    expect(git(fixture.root, ["rev-parse", "HEAD"])).toBe(current.hostC);

    git(fixture.docsRepository, ["tag", "-d", HISTORICAL_VERSION]);
    expect(await Project.restoreRepositories(input)).toMatchObject({
      ok: false, code: "GIT_FAILED", details: { effect: "none" },
    });
    expect(git(fixture.docsRepository, ["rev-parse", "HEAD"])).toBe(current.docsC);
    expect(git(fixture.root, ["rev-parse", "HEAD"])).toBe(current.hostC);
    git(fixture.docsRepository, ["tag", HISTORICAL_VERSION, fixture.docsA]);

    const gitDirectory = path.join(fixture.root, ".git");
    const hiddenGitDirectory = path.join(fixture.root, ".fixture-git");
    fs.renameSync(gitDirectory, hiddenGitDirectory);
    try {
      expect(await Project.restoreRepositories(input)).toMatchObject({
        ok: false, code: "REVERT_PRECHECK_FAILED", details: { effect: "none" },
      });
      expect(git(fixture.docsRepository, ["rev-parse", "HEAD"])).toBe(current.docsC);
      expect(fs.readFileSync(path.join(fixture.root, HOST_PATH), "utf8")).toBe("host-c\n");
    } finally {
      fs.renameSync(hiddenGitDirectory, gitDirectory);
    }
    expect(git(fixture.root, ["rev-parse", "HEAD"])).toBe(current.hostC);
  });
});
