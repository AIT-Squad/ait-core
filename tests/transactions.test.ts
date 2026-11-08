// [TDD]-transaction_tests — real finite-file and Git mutation execution/recovery.

import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  captureRepositoryState,
  decodeMutationRecipeBytes,
  decodeRepositorySnapshotBytes,
  encodeMutationRecipeBytes,
  encodeRepositorySnapshotBytes,
  executeMutation,
  prepareMutation,
  readMutation,
  resolveRepositoryStorageRoots,
  type MutationRecord,
  type MutationPurpose,
  type MutationRecipe,
  type Outcome,
  type Plan,
  type PrepareInput,
  type RepositoryChange,
  type RepositorySnapshot,
  type RepositoryStorageRoots,
} from "../src/transactions/mutations.js";
import { withVerifiedOperation } from "../src/foundation/io.js";
import type {
  Before,
  OperationApproval,
  OperationGrant,
  Write,
  WriteSet,
} from "../src/foundation/types.js";
import type {
  ErrorCode,
  Failure,
  ProjectContext,
  Result,
  Sha256,
  VersionRef,
} from "../src/protocol/types.js";
import type { GitOptions, GitResult } from "../src/git/types.js";

interface ObservedGitCall {
  cwd: string;
  args: string[];
  input: string | null;
  status: number | null;
  stdout: string;
  stderr: string;
}

const gitObservation = vi.hoisted(() => ({
  calls: [] as ObservedGitCall[],
  beforeCall: undefined as
    | ((call: Omit<ObservedGitCall, "status" | "stdout" | "stderr">) => void)
    | undefined,
  afterCall: undefined as ((call: ObservedGitCall) => void) | undefined,
}));

vi.mock("../src/git/runner.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/git/runner.js")>();
  return {
    ...actual,
    runGitSync(
      cwd: string,
      args: readonly string[],
      options: GitOptions = {},
    ): GitResult {
      const pending = {
        cwd,
        args: [...args],
        input: options.input ?? null,
      };
      gitObservation.beforeCall?.(pending);
      const result = actual.runGitSync(cwd, args, options);
      const observed: ObservedGitCall = {
        ...pending,
        status: result.status,
        stdout: result.stdout,
        stderr: result.stderr,
      };
      gitObservation.calls.push(observed);
      gitObservation.afterCall?.(observed);
      return result;
    },
  };
});

const mutableFs = createRequire(import.meta.url)("node:fs") as typeof fs;
const DIST_MUTATIONS_URL = pathToFileURL(
  path.resolve("dist/src/transactions/mutations.js"),
).href;
const DIST_IO_URL = pathToFileURL(path.resolve("dist/src/foundation/io.js")).href;
const CRASH_EXIT = 86;

let fixtureSequence = 0;
let temporaryRoots: string[] = [];
let environmentRestorers: Array<() => void> = [];

type MutationSeed =
  | {
      path: string;
      before: Uint8Array | null;
      action: "write";
      bytes: Uint8Array;
      mode?: number;
      afterMode?: number;
    }
  | {
      path: string;
      before: Uint8Array | null;
      action: "delete";
      mode?: number;
    };

interface TransactionFixture {
  root: string;
  recoveryRoot: string;
  project: ProjectContext;
  version: VersionRef;
  purpose: MutationPurpose;
  authorityPath: string;
  input: PrepareInput;
  seeds: readonly (readonly MutationSeed[])[];
  target(relative: string): string;
}

interface FixtureOptions {
  mutationId?: string;
  purpose?: MutationPurpose;
  version?: VersionRef;
  directoryMode?: number;
  root?: string;
  recoveryRoot?: string;
}

interface ExternalCheckpointFixture {
  fixture: TransactionFixture;
  home: string;
  roots: RepositoryStorageRoots;
  target: string;
  relativePath: string;
  bytes: Buffer;
}

interface RepositoryFixture extends TransactionFixture {
  hostRepository: string;
  docsRepository: string;
  hostBase: string;
  docsBase: string;
  metadataPath: string;
  managedTextPath: string;
  managedBinaryPath: string;
}

interface FixtureGitOptions {
  input?: string;
  accepted?: readonly number[];
}

interface ChildSummary {
  ok: boolean;
  data?: {
    state: MutationRecord["state"];
    canResume: boolean;
    canCompensate: boolean;
    outcome: Outcome | null;
  } | null;
  code?: ErrorCode;
  error?: string;
  details?: Failure["details"];
}

interface ChildResult {
  before: ChildSummary;
  result: Result<Outcome>;
  after: ChildSummary;
}

function mkTmp(prefix = "ait-transactions-"): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temporaryRoots.push(directory);
  return directory;
}

afterEach(() => {
  gitObservation.calls.length = 0;
  gitObservation.beforeCall = undefined;
  gitObservation.afterCall = undefined;
  for (const restore of environmentRestorers.reverse()) restore();
  environmentRestorers = [];
  for (const directory of [...new Set(temporaryRoots)].reverse()) {
    try {
      fs.rmSync(directory, { recursive: true, force: true });
    } catch {
      // A failed fixture cleanup is diagnosed by the test that left the handle;
      // never broaden cleanup beyond the exact temporary root.
    }
  }
  temporaryRoots = [];
});

function rawSha256(bytes: Uint8Array | string): Sha256 {
  return createHash("sha256").update(bytes).digest("hex");
}

function snapshotTreeWithTimes(root: string): unknown[] {
  return snapshotTree(root).map((entry) => ({
    ...entry,
    mtimeNs: fs.lstatSync(path.join(root, normalizeRelative(entry.path)), { bigint: true }).mtimeNs.toString(),
  }));
}

function bindFixtureRequest(fixture: TransactionFixture, requestFingerprint: Sha256): void {
  const authority = JSON.parse(fs.readFileSync(fixture.authorityPath, "utf8")) as Record<string, unknown>;
  const bytes = Buffer.from(`${JSON.stringify({ ...authority, requestFingerprint })}\n`, "utf8");
  fs.writeFileSync(fixture.authorityPath, bytes);
  fixture.input = {
    ...fixture.input,
    requestFingerprint,
    intent: { ...fixture.input.intent, sourceRevision: rawSha256(bytes) },
  };
}

function isolateGitConfiguration(directory: string): void {
  const globalConfig = path.join(directory, "isolated-global.gitconfig");
  fs.mkdirSync(path.dirname(globalConfig), { recursive: true });
  fs.writeFileSync(globalConfig, "", "utf8");
  const overrides: Record<string, string> = {
    GIT_CONFIG_GLOBAL: globalConfig,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: "",
    SSH_ASKPASS: "",
  };
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(overrides)) {
    previous.set(key, process.env[key]);
    process.env[key] = value;
  }
  environmentRestorers.push(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

function isolateHome(directory: string): void {
  const home = path.resolve(directory);
  fs.mkdirSync(home, { recursive: true });
  const overrides: Record<string, string> = {
    HOME: home,
    USERPROFILE: home,
  };
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(overrides)) {
    previous.set(key, process.env[key]);
    process.env[key] = value;
  }
  environmentRestorers.push(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  if (path.resolve(os.homedir()) !== home) {
    throw new Error(`failed to isolate os.homedir(): expected ${home}`);
  }
}

function fixtureGit(
  cwd: string,
  args: readonly string[],
  options: FixtureGitOptions = {},
): { status: number; stdout: Buffer; stderr: Buffer } {
  const result = spawnSync("git", ["--literal-pathspecs", ...args], {
    cwd,
    encoding: null,
    windowsHide: true,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_ASKPASS: "",
      SSH_ASKPASS: "",
    },
    ...(options.input === undefined ? {} : { input: options.input }),
  });
  if (result.error !== undefined) throw result.error;
  const status = result.status ?? -1;
  const accepted = options.accepted ?? [0];
  if (!accepted.includes(status)) {
    throw new Error(
      `git ${args.join(" ")} failed (${status}): ${String(result.stderr)}`,
    );
  }
  return {
    status,
    stdout: Buffer.from(result.stdout ?? []),
    stderr: Buffer.from(result.stderr ?? []),
  };
}

function fixtureGitText(
  cwd: string,
  args: readonly string[],
  options: FixtureGitOptions = {},
): string {
  return fixtureGit(cwd, args, options).stdout.toString("utf8").replace(/\r?\n$/, "");
}

function gitHead(cwd: string): string {
  return fixtureGitText(cwd, ["rev-parse", "--verify", "HEAD"]);
}

function gitStatus(cwd: string): Buffer {
  return fixtureGit(cwd, ["status", "--porcelain=v1", "-z"]).stdout;
}

function gitShowBytes(cwd: string, object: string): Buffer {
  return fixtureGit(cwd, ["show", object]).stdout;
}

function writeFixtureFile(
  root: string,
  relative: string,
  bytes: Uint8Array | string,
): void {
  const absolute = path.join(root, normalizeRelative(relative));
  fs.mkdirSync(path.dirname(absolute), { recursive: true });
  fs.writeFileSync(absolute, bytes);
}

function initializeFixtureRepository(cwd: string, message: string): string {
  fs.mkdirSync(cwd, { recursive: true });
  fixtureGit(cwd, ["init", "--initial-branch=main"]);
  fixtureGit(cwd, ["config", "user.name", "AIT Transaction Tests"]);
  fixtureGit(cwd, ["config", "user.email", "transactions@example.invalid"]);
  fixtureGit(cwd, ["config", "commit.gpgSign", "false"]);
  fixtureGit(cwd, ["config", "tag.gpgSign", "false"]);
  fixtureGit(cwd, ["config", "core.autocrlf", "false"]);
  fixtureGit(cwd, ["config", "core.safecrlf", "false"]);
  fixtureGit(cwd, [
    "config",
    "core.hooksPath",
    process.platform === "win32" ? "NUL" : "/dev/null",
  ]);
  fixtureGit(cwd, ["add", "--all"]);
  fixtureGit(cwd, ["commit", "-m", message]);
  return gitHead(cwd);
}

function commitFixtureRepository(cwd: string, message: string): string {
  fixtureGit(cwd, ["add", "--all"]);
  fixtureGit(cwd, ["commit", "-m", message]);
  return gitHead(cwd);
}

function versionMetadata(
  version: string,
  codeCommit: string | null,
  docsRef = version,
): string {
  return [
    `version: ${version}`,
    `code_result: ${codeCommit === null ? "null" : codeCommit}`,
    "revert_anchor:",
    `  docs_ref: ${docsRef}`,
    "",
  ].join("\n");
}

function makeRepositoryFixture(options: FixtureOptions = {}): RepositoryFixture {
  const fixture = makeTransactionFixture([[]], {
    ...options,
    purpose: options.purpose ?? "version.merge",
  });
  isolateGitConfiguration(fixture.recoveryRoot);
  const hostRepository = fixture.root;
  const docsRepository = path.dirname(fixture.project.docsRoot);
  const managedTextPath = "src/managed.txt";
  const managedBinaryPath = "src/[PRD]-雪 space.bin";
  const metadataPath = ".meta/v0.20.yaml";

  writeFixtureFile(hostRepository, ".gitignore", "project-docs/\n");
  writeFixtureFile(hostRepository, managedTextPath, "host-a\n");
  writeFixtureFile(
    hostRepository,
    managedBinaryPath,
    Buffer.from([0x00, 0xff, 0x5b, 0x50, 0x52, 0x44, 0x5d, 0x0a]),
  );
  writeFixtureFile(hostRepository, "unrelated/staged.txt", "staged-a\n");
  writeFixtureFile(hostRepository, "unrelated/worktree.txt", "worktree-a\n");
  const hostBase = initializeFixtureRepository(hostRepository, "host a");

  writeFixtureFile(
    docsRepository,
    ".gitignore",
    ".meta/.transaction-authority-*\n",
  );
  writeFixtureFile(docsRepository, metadataPath, versionMetadata("v0.20", hostBase));
  writeFixtureFile(docsRepository, "docs/spec.md", "spec-a\n");
  writeFixtureFile(docsRepository, "unrelated/staged.txt", "docs-staged-a\n");
  writeFixtureFile(docsRepository, "unrelated/worktree.txt", "docs-worktree-a\n");
  const docsBase = initializeFixtureRepository(docsRepository, "docs a");

  return {
    ...fixture,
    hostRepository,
    docsRepository,
    hostBase,
    docsBase,
    metadataPath,
    managedTextPath,
    managedBinaryPath,
  };
}

function setRepositoryInput(
  fixture: TransactionFixture,
  repositories: readonly unknown[],
): PrepareInput {
  const requestFingerprint = rawSha256(
    Buffer.from(
      JSON.stringify({
        mutationId: fixture.input.mutationId,
        purpose: fixture.purpose,
        repositories,
      }),
      "utf8",
    ),
  );
  const authorityBytes = Buffer.from(
    `${JSON.stringify({
      schema: "transaction-test-authority/1",
      mutationId: fixture.input.mutationId,
      requestFingerprint,
      purpose: fixture.purpose,
      version: fixture.version,
    })}\n`,
    "utf8",
  );
  fs.writeFileSync(fixture.authorityPath, authorityBytes);
  fixture.input = {
    ...fixture.input,
    requestFingerprint,
    intent: {
      ...fixture.input.intent,
      sourceRevision: rawSha256(authorityBytes),
    },
    repositories: repositories as RepositoryChange[],
  };
  return fixture.input;
}

async function captureOrThrow(
  fixture: RepositoryFixture,
  cwd: string,
  paths: string[],
): Promise<RepositorySnapshot> {
  const captured = await captureRepositoryState({
    project: fixture.project,
    cwd,
    paths,
  });
  if (!captured.ok) throw new Error(`${captured.code}: ${captured.error}`);
  return captured.data;
}

async function makeRepositoryCrashFixture(label: string): Promise<RepositoryFixture> {
  const fixture = makeRepositoryFixture({ purpose: "version.confirm" });
  writeFixtureFile(
    fixture.hostRepository,
    fixture.managedTextPath,
    `repository-crash-after-${label}\n`,
  );
  const before = await captureOrThrow(fixture, fixture.hostRepository, [
    fixture.managedTextPath,
  ]);
  setRepositoryInput(fixture, [
    {
      id: `repository_crash_${label}`,
      cwd: fixture.hostRepository,
      beforeFingerprint: before.fingerprint,
      paths: [fixture.managedTextPath],
      action: "commit",
      message: `repository crash ${label}`,
    } satisfies RepositoryChange,
  ]);
  return fixture;
}

function ok<T>(data: T): Result<T> {
  return { ok: true, data };
}

function failed(code: ErrorCode, error: string = code): Failure {
  return {
    ok: false,
    code,
    error,
    details: {
      issues: [],
      retryable: false,
      effect: "none",
      recoveryId: null,
    },
  };
}

function beforeFor(bytes: Uint8Array | null): Before {
  return bytes === null
    ? { state: "absent" }
    : { state: "loaded", sha256: rawSha256(bytes) };
}

function normalizeRelative(relative: string): string {
  return relative.split("/").join(path.sep);
}

function relativeWithin(root: string, target: string): string {
  const relative = path.relative(path.resolve(root), path.resolve(target));
  if (
    relative.length === 0 ||
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    throw new Error(`target is outside fixture scope: root=${root} target=${target}`);
  }
  return relative.split(path.sep).join("/");
}

function transactionTarget(
  fixture: TransactionFixture,
  setIndex = 0,
  changeIndex = 0,
): string {
  const writeSet = fixture.input.fileSets[setIndex];
  const change = writeSet?.changes[changeIndex];
  if (writeSet === undefined || change === undefined) {
    throw new Error(`missing transaction target ${setIndex}:${changeIndex}`);
  }
  return path.resolve(writeSet.scope.root, normalizeRelative(change.path));
}

function makeTransactionFixture(
  seeds: readonly (readonly MutationSeed[])[],
  options: FixtureOptions = {},
): TransactionFixture {
  const root = options.root ?? mkTmp();
  const recoveryRoot = options.recoveryRoot ?? mkTmp("ait-transaction-store-");
  const docsRoot = path.join(root, "project-docs", "docs");
  const metaRoot = path.join(root, "project-docs", ".meta");
  fs.mkdirSync(docsRoot, { recursive: true });
  fs.mkdirSync(metaRoot, { recursive: true });

  const project: ProjectContext = {
    cwd: path.resolve(root),
    docsRoot: path.resolve(docsRoot),
    metaRoot: path.resolve(metaRoot),
  };
  const version: VersionRef = options.version ?? { kind: "version", id: "v0.21" };
  const purpose = options.purpose ?? "generation.prepare";
  const mutationId =
    options.mutationId ??
    `transaction-${String(++fixtureSequence).padStart(6, "0")}`;

  for (const set of seeds) {
    for (const seed of set) {
      const absolute = path.join(root, normalizeRelative(seed.path));
      if (seed.before === null) {
        if (fs.existsSync(absolute)) {
          throw new Error(`fixture expected absent path: ${absolute}`);
        }
        continue;
      }
      fs.mkdirSync(path.dirname(absolute), { recursive: true });
      fs.writeFileSync(absolute, seed.before);
      if (seed.mode !== undefined && process.platform !== "win32") {
        fs.chmodSync(absolute, seed.mode);
      }
    }
  }

  const fileSets: WriteSet[] = seeds.map((set) => ({
    scope: {
      root: project.cwd,
      allowRoot: false,
      ...(options.directoryMode === undefined
        ? {}
        : { directoryMode: options.directoryMode }),
    },
    changes: set.map((seed): Write => {
      const common = { path: seed.path, before: beforeFor(seed.before) };
      return seed.action === "write"
        ? {
            ...common,
            action: "write",
            bytes: new Uint8Array(seed.bytes),
            ...(seed.afterMode === undefined
              ? {}
              : { afterMode: seed.afterMode }),
          }
        : { ...common, action: "delete" };
    }),
  }));
  const requestFingerprint = rawSha256(
    Buffer.from(
      JSON.stringify({
        mutationId,
        purpose,
        fileSets: seeds.map((set) =>
          set.map((seed) => ({
            path: seed.path,
            before:
              seed.before === null
                ? null
                : { sha256: rawSha256(seed.before), length: seed.before.byteLength },
            action: seed.action,
            directoryMode: options.directoryMode ?? null,
            after:
              seed.action === "write"
                ? {
                    sha256: rawSha256(seed.bytes),
                    length: seed.bytes.byteLength,
                    mode: seed.afterMode ?? null,
                  }
                : null,
          })),
        ),
      }),
      "utf8",
    ),
  );
  const authorityPath = path.join(
    metaRoot,
    `.transaction-authority-${mutationId}.json`,
  );
  const authorityBytes = Buffer.from(
    `${JSON.stringify({
      schema: "transaction-test-authority/1",
      mutationId,
      requestFingerprint,
      purpose,
      version,
    })}\n`,
    "utf8",
  );
  fs.writeFileSync(authorityPath, authorityBytes);
  const sourceRevision = rawSha256(authorityBytes);
  const input: PrepareInput = {
    project,
    mutationId,
    requestFingerprint,
    intent: { version, purpose, sourceRevision },
    fileSets,
    recoveryRoot: path.resolve(recoveryRoot),
  };

  return {
    root,
    recoveryRoot: path.resolve(recoveryRoot),
    project,
    version,
    purpose,
    authorityPath,
    input,
    seeds,
    target: (relative) => path.join(root, normalizeRelative(relative)),
  };
}

async function makeExternalCheckpointFixture(options: {
  purpose: MutationPurpose;
  home: string;
  scopeRoot?: string;
  root?: string;
  mutationId?: string;
  fileName: string;
  bytes?: Buffer;
  version?: VersionRef;
}): Promise<ExternalCheckpointFixture> {
  const version =
    options.version ??
    (options.purpose === "version.create" ||
    options.purpose === "project.checkpoint"
      ? ({ kind: "baseline" } as const)
      : ({ kind: "version", id: "v0.21" } as const));
  const fixture = makeTransactionFixture([[]], {
    purpose: options.purpose,
    version,
    ...(options.root === undefined ? {} : { root: options.root }),
    ...(options.mutationId === undefined
      ? {}
      : { mutationId: options.mutationId }),
  });
  const resolved = await resolveRepositoryStorageRoots({ project: fixture.project });
  if (!resolved.ok) throw new Error(`${resolved.code}: ${resolved.error}`);
  const roots = resolved.data;
  expect(path.resolve(os.homedir())).toBe(path.resolve(options.home));
  expect(roots.recoveryRoot).toBe(
    path.join(path.resolve(options.home), ".ait", "recovery", roots.projectKey),
  );
  expect(roots.checkpointRoot).toBe(
    path.join(path.resolve(options.home), ".ait", "checkpoints", roots.projectKey),
  );

  const scopeRoot = path.resolve(options.scopeRoot ?? options.home);
  const target = path.join(roots.checkpointRoot, normalizeRelative(options.fileName));
  const relativePath = relativeWithin(scopeRoot, target);
  const bytes = options.bytes ?? Buffer.from(`${options.purpose}:${options.fileName}\n`, "utf8");
  const fileSets: WriteSet[] = [
    {
      scope: { root: scopeRoot, directoryMode: 0o700 },
      changes: [
        {
          path: relativePath,
          before: { state: "absent" },
          action: "write",
          bytes: new Uint8Array(bytes),
          afterMode: 0o600,
        },
      ],
    },
  ];
  const requestFingerprint = rawSha256(
    Buffer.from(
      JSON.stringify({
        schema: "transaction-test-checkpoint/1",
        mutationId: fixture.input.mutationId,
        purpose: options.purpose,
        version,
        scopeRoot,
        relativePath,
        bytes: { sha256: rawSha256(bytes), length: bytes.byteLength },
        directoryMode: 0o700,
        afterMode: 0o600,
      }),
      "utf8",
    ),
  );
  const authorityBytes = Buffer.from(
    `${JSON.stringify({
      schema: "transaction-test-authority/1",
      mutationId: fixture.input.mutationId,
      requestFingerprint,
      purpose: options.purpose,
      version,
    })}\n`,
    "utf8",
  );
  fs.writeFileSync(fixture.authorityPath, authorityBytes);
  const { recoveryRoot: _unusedRecoveryRoot, ...withoutRecoveryRoot } =
    fixture.input;
  fixture.version = version;
  fixture.purpose = options.purpose;
  fixture.recoveryRoot = roots.recoveryRoot;
  fixture.seeds = [
    [
      {
        path: relativePath,
        before: null,
        action: "write",
        bytes,
        afterMode: 0o600,
      },
    ],
  ];
  fixture.input = {
    ...withoutRecoveryRoot,
    requestFingerprint,
    intent: {
      version,
      purpose: options.purpose,
      sourceRevision: rawSha256(authorityBytes),
    },
    fileSets,
  };
  return {
    fixture,
    home: path.resolve(options.home),
    roots,
    target,
    relativePath,
    bytes,
  };
}

function snapshotTree(root: string): Array<{
  path: string;
  type: "directory" | "file" | "link";
  sha256?: string;
  mode?: number;
}> {
  if (!fs.existsSync(root)) return [];
  const result: Array<{
    path: string;
    type: "directory" | "file" | "link";
    sha256?: string;
    mode?: number;
  }> = [];
  const visit = (directory: string): void => {
    const entries = fs.readdirSync(directory, { withFileTypes: true });
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      const absolute = path.join(directory, entry.name);
      const relative = path.relative(root, absolute).split(path.sep).join("/");
      const stat = fs.lstatSync(absolute);
      if (entry.isSymbolicLink()) {
        result.push({ path: relative, type: "link", mode: stat.mode & 0o7777 });
      } else if (entry.isDirectory()) {
        result.push({ path: relative, type: "directory", mode: stat.mode & 0o7777 });
        visit(absolute);
      } else {
        result.push({
          path: relative,
          type: "file",
          sha256: rawSha256(fs.readFileSync(absolute)),
          mode: stat.mode & 0o7777,
        });
      }
    }
  };
  visit(root);
  return result;
}

async function readAuthority(
  fixture: TransactionFixture,
): Promise<Result<{ revision: Sha256 }>> {
  let bytes: Buffer;
  try {
    bytes = await fs.promises.readFile(fixture.authorityPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return failed(code === "ENOENT" ? "SOURCE_MISSING" : "READ_FAILED");
  }
  const revision = rawSha256(bytes);
  if (revision !== fixture.input.intent.sourceRevision) {
    return failed("STALE_INPUT", "transaction authority changed");
  }
  let value: unknown;
  try {
    value = JSON.parse(bytes.toString("utf8"));
  } catch {
    return failed("SOURCE_INVALID", "transaction authority is invalid");
  }
  if (
    typeof value !== "object" ||
    value === null ||
    (value as { mutationId?: unknown }).mutationId !== fixture.input.mutationId ||
    (value as { requestFingerprint?: unknown }).requestFingerprint !==
      fixture.input.requestFingerprint ||
    (value as { purpose?: unknown }).purpose !== fixture.purpose
  ) {
    return failed("SOURCE_INVALID", "transaction authority no longer matches the request");
  }
  return ok({ revision });
}

async function executePlan(
  fixture: TransactionFixture,
  plan: Plan,
  options: {
    recovery?: "resume" | "compensate";
    grants?: readonly OperationGrant[];
  } = {},
): Promise<Result<Outcome>> {
  const grants = options.grants ?? plan.executionUses.map((use) => use.grant);
  return withVerifiedOperation({
    authorize: async () => {
      const authority = await readAuthority(fixture);
      if (!authority.ok) return authority;
      return ok<OperationApproval>({
        project: fixture.project,
        version: fixture.version,
        purpose: fixture.purpose,
        expectedRevision: authority.data.revision,
        grants,
      });
    },
    revalidate: async (approval) => {
      const authority = await readAuthority(fixture);
      if (!authority.ok) return authority;
      if (approval.expectedRevision !== authority.data.revision) {
        return failed("STALE_INPUT", "transaction authority revision changed");
      }
      return ok({ revision: approval.expectedRevision });
    },
    execute: (operation) =>
      executeMutation({
        operation,
        plan,
        ...(options.recovery === undefined ? {} : { recovery: options.recovery }),
      }),
  });
}

async function patchPromiseMethod<T>(
  method: "open" | "rename",
  replacement: unknown,
  work: () => Promise<T>,
): Promise<T> {
  const promises = mutableFs.promises as unknown as Record<string, unknown>;
  const descriptor = Object.getOwnPropertyDescriptor(promises, method);
  if (descriptor === undefined) throw new Error(`missing fs.promises.${method}`);
  Object.defineProperty(promises, method, { ...descriptor, value: replacement });
  try {
    return await work();
  } finally {
    Object.defineProperty(promises, method, descriptor);
  }
}

function injectedIoError(code: string, syscall: string): NodeJS.ErrnoException {
  const error = new Error(`${code}: injected ${syscall} failure`) as NodeJS.ErrnoException;
  error.code = code;
  error.syscall = syscall;
  return error;
}

async function withShortBusinessWrites<T>(
  work: () => Promise<T>,
): Promise<{ result: T; shortWrites: number }> {
  const originalOpen = mutableFs.promises.open;
  let shortWrites = 0;
  const replacement = async (
    file: fs.PathLike,
    flags: string | number,
    mode?: number,
  ): Promise<fs.promises.FileHandle> => {
    const handle = (await Reflect.apply(originalOpen, mutableFs.promises, [
      file,
      flags,
      mode,
    ])) as fs.promises.FileHandle;
    if (!path.basename(String(file)).endsWith(".stage")) return handle;
    type WriteBuffer = (
      buffer: Uint8Array,
      offset: number,
      length: number,
      position: number | null,
    ) => Promise<{ bytesWritten: number; buffer: Uint8Array }>;
    const originalWrite = handle.write.bind(handle) as WriteBuffer;
    Object.defineProperty(handle, "write", {
      configurable: true,
      value: async (
        buffer: Uint8Array,
        offset: number,
        length: number,
        position: number | null,
      ): Promise<{ bytesWritten: number; buffer: Uint8Array }> => {
        shortWrites += 1;
        return originalWrite(buffer, offset, Math.min(length, 2), position);
      },
    });
    return handle;
  };
  const result = await patchPromiseMethod("open", replacement, work);
  return { result, shortWrites };
}

async function failBusinessRename<T>(
  target: string,
  work: () => Promise<T>,
  beforeFailure?: () => void,
): Promise<T> {
  const originalRename = mutableFs.promises.rename;
  let injected = false;
  const replacement = async (
    source: fs.PathLike,
    destination: fs.PathLike,
  ): Promise<void> => {
    if (
      !injected &&
      path.basename(String(source)).endsWith(".stage") &&
      path.resolve(String(destination)) === path.resolve(target)
    ) {
      injected = true;
      beforeFailure?.();
      throw injectedIoError("EACCES", "rename-business-target");
    }
    await Reflect.apply(originalRename, mutableFs.promises, [source, destination]);
  };
  return patchPromiseMethod("rename", replacement, work);
}

async function failCompletedJournalRename<T>(
  work: () => Promise<T>,
): Promise<{ result: T; failures: number }> {
  const originalRename = mutableFs.promises.rename;
  let failures = 0;
  const replacement = async (
    source: fs.PathLike,
    destination: fs.PathLike,
  ): Promise<void> => {
    if (
      path.basename(String(source)) === ".journal.tmp" &&
      path.basename(String(destination)) === "journal.json"
    ) {
      const candidate = JSON.parse(
        await fs.promises.readFile(String(source), "utf8"),
      ) as { state?: unknown };
      if (candidate.state === "completed") {
        failures += 1;
        throw injectedIoError("EACCES", "rename-completed-journal");
      }
    }
    await Reflect.apply(originalRename, mutableFs.promises, [source, destination]);
  };
  const result = await patchPromiseMethod("rename", replacement, work);
  return { result, failures };
}

function childInput(input: PrepareInput): unknown {
  return {
    ...input,
    fileSets: input.fileSets.map((writeSet) => ({
      scope: writeSet.scope,
      changes: writeSet.changes.map((change) =>
        change.action === "write"
          ? {
              path: change.path,
              before: change.before,
              action: change.action,
              bytesBase64: Buffer.from(change.bytes).toString("base64"),
              ...(change.afterMode === undefined
                ? {}
                : { afterMode: change.afterMode }),
            }
          : {
              path: change.path,
              before: change.before,
              action: change.action,
            },
      ),
    })),
  };
}

const CHILD_SCRIPT = String.raw`
  const { createHash } = await import("node:crypto");
  const fs = await import("node:fs");
  const path = await import("node:path");
  const { createRequire } = await import("node:module");
  const mutableFs = createRequire(import.meta.url)("node:fs");
  const config = JSON.parse(process.env.AIT_TRANSACTION_CHILD_CONFIG);
  const mutations = await import(config.mutationsUrl);
  const io = await import(config.ioUrl);
  const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
  const ok = (data) => ({ ok: true, data });
  const failed = (code, error = code) => ({
    ok: false,
    code,
    error,
    details: { issues: [], retryable: false, effect: "none", recoveryId: null },
  });
  const decodeInput = (raw) => ({
    ...raw,
    fileSets: raw.fileSets.map((writeSet) => ({
      scope: writeSet.scope,
      changes: writeSet.changes.map((change) =>
        change.action === "write"
          ? {
              path: change.path,
              before: change.before,
              action: "write",
              bytes: new Uint8Array(Buffer.from(change.bytesBase64, "base64")),
              ...(change.afterMode === undefined
                ? {}
                : { afterMode: change.afterMode }),
            }
          : { path: change.path, before: change.before, action: "delete" },
      ),
    })),
  });
  let input;
  let recoveredPlan = null;
  const readAuthority = async () => {
    let bytes;
    try {
      const authorityPath = path.join(
        input.project.metaRoot,
        ".transaction-authority-" + input.mutationId + ".json",
      );
      bytes = await fs.promises.readFile(authorityPath);
    } catch (error) {
      return failed(error?.code === "ENOENT" ? "SOURCE_MISSING" : "READ_FAILED");
    }
    const revision = sha256(bytes);
    if (revision !== input.intent.sourceRevision) {
      return failed("STALE_INPUT", "transaction authority changed");
    }
    let value;
    try {
      value = JSON.parse(bytes.toString("utf8"));
    } catch {
      return failed("SOURCE_INVALID", "transaction authority is invalid");
    }
    if (
      value?.mutationId !== input.mutationId ||
      value?.requestFingerprint !== input.requestFingerprint ||
      value?.purpose !== input.intent.purpose
    ) {
      return failed("SOURCE_INVALID", "transaction authority no longer matches the request");
    }
    return ok({ revision });
  };
  const run = async (plan, recovery) => io.withVerifiedOperation({
    authorize: async () => {
      const authority = await readAuthority();
      if (!authority.ok) return authority;
      return ok({
        project: input.project,
        version: input.intent.version,
        purpose: input.intent.purpose,
        expectedRevision: authority.data.revision,
        grants: plan.executionUses.map((use) => use.grant),
      });
    },
    revalidate: async (approval) => {
      const authority = await readAuthority();
      if (!authority.ok) return authority;
      return authority.data.revision === approval.expectedRevision
        ? ok({ revision: approval.expectedRevision })
        : failed("STALE_INPUT", "transaction authority revision changed");
    },
    execute: (operation) => mutations.executeMutation({
      operation,
      plan,
      ...(recovery === undefined ? {} : { recovery }),
    }),
  });
  const summarize = (result) => {
    if (!result.ok || result.data === null) return result;
    return {
      ok: true,
      data: {
        state: result.data.state,
        canResume: result.data.canResume,
        canCompensate: result.data.canCompensate,
        outcome: result.data.outcome,
      },
    };
  };

  let before = null;
  if (config.mode === "crash" || config.mode === "repository-crash") {
    input = decodeInput(config.input);
  } else {
    const located = await mutations.readMutation(config.locator);
    before = summarize(located);
    if (!located.ok || located.data === null) {
      process.stdout.write(JSON.stringify({ before, result: located, after: before }));
      process.exit(23);
    }
    recoveredPlan = located.data.plan;
    input = recoveredPlan.input;
  }

  const originalRename = mutableFs.promises.rename;
  if (
    config.mode === "crash" ||
    config.mode === "repository-crash" ||
    config.stopAfterJournalState !== undefined ||
    config.rejectBusinessRename === true ||
    config.failCompletedJournalRename === true
  ) {
    const descriptor = Object.getOwnPropertyDescriptor(mutableFs.promises, "rename");
    Object.defineProperty(mutableFs.promises, "rename", {
      ...descriptor,
      value: async (source, destination) => {
        const businessRename =
          typeof config.crashTarget === "string" &&
          path.basename(String(source)).endsWith(".stage") &&
          path.resolve(String(destination)) === path.resolve(config.crashTarget);
        const finalJournalRename =
          config.failCompletedJournalRename === true &&
          path.basename(String(source)) === ".journal.tmp" &&
          path.basename(String(destination)) === "journal.json";
        const repositoryJournalCrash =
          config.mode === "repository-crash" &&
          path.basename(String(source)) === ".journal.tmp" &&
          path.basename(String(destination)) === "journal.json";
        if (repositoryJournalCrash) {
          const temp = JSON.parse(await fs.promises.readFile(String(source), "utf8"));
          if (temp.repositories?.some((step) => step.state === "applied")) {
            process.exit(config.crashExit);
          }
        }
        if (finalJournalRename) {
          const temp = JSON.parse(await fs.promises.readFile(String(source), "utf8"));
          if (temp.state === "completed") {
            const error = new Error("injected completed journal rename failure");
            error.code = "EACCES";
            throw error;
          }
        }
        if (businessRename && config.rejectBusinessRename === true) {
          const error = new Error("unexpected business rename during replay");
          error.code = "EUNEXPECTED";
          throw error;
        }
        await Reflect.apply(originalRename, mutableFs.promises, [source, destination]);
        if (config.stopAfterJournalState !== undefined &&
            path.basename(String(source)) === ".journal.tmp" &&
            path.basename(String(destination)) === "journal.json") {
          const journal = JSON.parse(await fs.promises.readFile(String(destination), "utf8"));
          if (journal.state === config.stopAfterJournalState) process.exit(config.crashExit);
        }
        if (businessRename && config.mode === "crash") {
          process.exit(config.crashExit);
        }
      },
    });
  }

  if (config.mode === "crash" || config.mode === "repository-crash") {
    const planned = await mutations.prepareMutation(input);
    if (!planned.ok) {
      process.stdout.write(JSON.stringify(planned));
      process.exit(21);
    }
    const result = await run(planned.data, undefined);
    process.stdout.write(JSON.stringify(result));
    process.exit(22);
  }

  const result = await run(recoveredPlan, config.mode);
  const after = summarize(await mutations.readMutation(config.locator));
  process.stdout.write(JSON.stringify({ before, result, after }));
`;

function runChild(
  fixture: TransactionFixture,
  mode: "crash" | "repository-crash" | "resume" | "compensate",
  options: {
    rejectBusinessRename?: boolean;
    failCompletedJournalRename?: boolean;
    stopAfterJournalState?: "prepared" | "executing";
  } = {},
): ReturnType<typeof spawnSync> {
  const crashTarget =
    mode === "crash" || options.rejectBusinessRename === true
      ? transactionTarget(fixture)
      : undefined;
  return spawnSync(
    process.execPath,
    ["--input-type=module", "--eval", CHILD_SCRIPT],
    {
      cwd: process.cwd(),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 30_000,
      windowsHide: true,
      env: {
        ...process.env,
        AIT_TRANSACTION_CHILD_CONFIG: JSON.stringify({
          mode,
          crashExit: CRASH_EXIT,
          ...(crashTarget === undefined ? {} : { crashTarget }),
          rejectBusinessRename: options.rejectBusinessRename === true,
          failCompletedJournalRename:
            options.failCompletedJournalRename === true,
          ...(options.stopAfterJournalState === undefined
            ? {} : { stopAfterJournalState: options.stopAfterJournalState }),
          mutationsUrl: DIST_MUTATIONS_URL,
          ioUrl: DIST_IO_URL,
          input:
            mode === "crash" || mode === "repository-crash"
              ? childInput(fixture.input)
              : null,
          locator: {
            project: fixture.project,
            recoveryRoot: fixture.recoveryRoot,
            mutationId: fixture.input.mutationId,
          },
        }),
      },
    },
  );
}

function parseChildResult(child: ReturnType<typeof spawnSync>): ChildResult {
  expect(child.error).toBeUndefined();
  expect(child.status, String(child.stderr)).toBe(0);
  return JSON.parse(String(child.stdout)) as ChildResult;
}

function publicFailureText(result: Result<unknown>): string {
  if (result.ok) return "";
  return JSON.stringify({
    code: result.code,
    error: result.error,
    issues: result.details?.issues ?? [],
  });
}

describe("quality_transaction_tests", () => {
  it("captures real repository bytes without writes and distinguishes equal status labels with different worktree, index, or ref state", async () => {
    const fixture = makeRepositoryFixture();
    const beforeCapture = snapshotTree(fixture.hostRepository);
    const first = await captureOrThrow(fixture, fixture.hostRepository, [
      fixture.managedBinaryPath,
      fixture.managedTextPath,
    ]);
    const reordered = await captureOrThrow(fixture, fixture.hostRepository, [
      fixture.managedTextPath,
      fixture.managedBinaryPath,
    ]);
    expect(snapshotTree(fixture.hostRepository)).toEqual(beforeCapture);
    expect(reordered.fingerprint).toBe(first.fingerprint);
    expect(reordered.paths).toEqual([
      fixture.managedBinaryPath,
      fixture.managedTextPath,
    ]);
    const binary = reordered.files.find(
      (file) => file.path === fixture.managedBinaryPath,
    );
    expect(binary?.state).toBe("loaded");
    if (binary?.state === "loaded") {
      expect(Buffer.from(binary.bytes)).toEqual(
        Buffer.from([0x00, 0xff, 0x5b, 0x50, 0x52, 0x44, 0x5d, 0x0a]),
      );
    }

    writeFixtureFile(fixture.hostRepository, fixture.managedTextPath, "work-a\n");
    const workStatusA = gitStatus(fixture.hostRepository);
    const workA = await captureOrThrow(fixture, fixture.hostRepository, [
      fixture.managedTextPath,
    ]);
    writeFixtureFile(fixture.hostRepository, fixture.managedTextPath, "work-b\n");
    const workStatusB = gitStatus(fixture.hostRepository);
    const workB = await captureOrThrow(fixture, fixture.hostRepository, [
      fixture.managedTextPath,
    ]);
    expect(workStatusB).toEqual(workStatusA);
    expect(workB.head).toBe(workA.head);
    expect(workB.fingerprint).not.toBe(workA.fingerprint);

    fixtureGit(fixture.hostRepository, ["reset", "--hard", "HEAD"]);
    writeFixtureFile(fixture.hostRepository, fixture.managedTextPath, "index-a\n");
    fixtureGit(fixture.hostRepository, ["add", "--", fixture.managedTextPath]);
    writeFixtureFile(fixture.hostRepository, fixture.managedTextPath, "work-constant\n");
    const indexStatusA = gitStatus(fixture.hostRepository);
    const indexA = await captureOrThrow(fixture, fixture.hostRepository, [
      fixture.managedTextPath,
    ]);
    writeFixtureFile(fixture.hostRepository, fixture.managedTextPath, "index-b\n");
    fixtureGit(fixture.hostRepository, ["add", "--", fixture.managedTextPath]);
    writeFixtureFile(fixture.hostRepository, fixture.managedTextPath, "work-constant\n");
    const indexStatusB = gitStatus(fixture.hostRepository);
    const indexB = await captureOrThrow(fixture, fixture.hostRepository, [
      fixture.managedTextPath,
    ]);
    expect(indexStatusB).toEqual(indexStatusA);
    expect(indexB.head).toBe(indexA.head);
    expect(indexB.files).toEqual(indexA.files);
    expect(indexB.fingerprint).not.toBe(indexA.fingerprint);

    fixtureGit(fixture.hostRepository, ["reset", "--hard", "HEAD"]);
    const alternate = fixtureGitText(
      fixture.hostRepository,
      ["commit-tree", "HEAD^{tree}", "-p", "HEAD"],
      { input: "unreferenced alternate\n" },
    );
    fixtureGit(fixture.hostRepository, [
      "update-ref",
      "refs/heads/side-state",
      fixture.hostBase,
    ]);
    const refStatusA = gitStatus(fixture.hostRepository);
    const refA = await captureOrThrow(fixture, fixture.hostRepository, []);
    fixtureGit(fixture.hostRepository, [
      "update-ref",
      "refs/heads/side-state",
      alternate,
      fixture.hostBase,
    ]);
    const refStatusB = gitStatus(fixture.hostRepository);
    const refB = await captureOrThrow(fixture, fixture.hostRepository, []);
    expect(refStatusB).toEqual(refStatusA);
    expect(refB.head).toBe(refA.head);
    expect(refB.fingerprint).not.toBe(refA.fingerprint);
  }, 30_000);

  it("round-trips a real finite repository snapshot while ignoring unlisted worktree bytes and rejecting malformed envelopes", async () => {
    const fixture = makeRepositoryFixture();
    const scopedPaths = [fixture.managedBinaryPath, fixture.managedTextPath];
    const snapshot = await captureOrThrow(
      fixture,
      fixture.hostRepository,
      scopedPaths,
    );
    writeFixtureFile(
      fixture.hostRepository,
      "unrelated/worktree.txt",
      "outside-snapshot-scope\n",
    );
    const outsideChanged = await captureOrThrow(
      fixture,
      fixture.hostRepository,
      scopedPaths,
    );
    expect(outsideChanged.fingerprint).toBe(snapshot.fingerprint);
    expect(outsideChanged.files).toEqual(snapshot.files);

    const encoded = encodeRepositorySnapshotBytes({ snapshot });
    expect(encoded.ok, JSON.stringify(encoded)).toBe(true);
    if (!encoded.ok) throw new Error(encoded.error);
    expect(encoded.data).toMatchObject({
      protocol: "ait-repository-snapshot-bytes/1",
      sha256: rawSha256(encoded.data.bytes),
    });
    const canonicalBytes = Buffer.from(encoded.data.bytes);
    const loadedFile = snapshot.files.find((file) => file.state === "loaded");
    if (loadedFile?.state === "loaded" && loadedFile.bytes.length > 0) {
      loadedFile.bytes[0] = (loadedFile.bytes[0] ?? 0) ^ 0xff;
    }
    expect(Buffer.from(encoded.data.bytes)).toEqual(canonicalBytes);

    const decoded = decodeRepositorySnapshotBytes({
      bytes: encoded.data.bytes,
      expectedSha256: encoded.data.sha256,
    });
    expect(decoded.ok, JSON.stringify(decoded)).toBe(true);
    if (!decoded.ok) throw new Error(decoded.error);
    expect(decoded.data).toEqual(outsideChanged);
    const reencoded = encodeRepositorySnapshotBytes({ snapshot: decoded.data });
    expect(reencoded).toMatchObject({
      ok: true,
      data: { sha256: encoded.data.sha256 },
    });
    if (!reencoded.ok) throw new Error(reencoded.error);
    expect(Buffer.from(reencoded.data.bytes)).toEqual(canonicalBytes);
    encoded.data.bytes.fill(0);
    expect(encodeRepositorySnapshotBytes({ snapshot: decoded.data })).toMatchObject({
      ok: true,
      data: { sha256: reencoded.data.sha256 },
    });

    const raw = JSON.parse(canonicalBytes.toString("utf8")) as Record<
      string,
      unknown
    >;
    const withExtra = Buffer.from(
      `${JSON.stringify({ ...raw, unexpected: true })}\n`,
      "utf8",
    );
    expect(
      decodeRepositorySnapshotBytes({
        bytes: withExtra,
        expectedSha256: rawSha256(withExtra),
      }),
    ).toMatchObject({ ok: false, code: "SOURCE_INVALID" });

    const invalidMode = structuredClone(raw) as {
      index?: { mode?: number };
    };
    if (invalidMode.index === undefined) {
      throw new Error("real repository snapshot did not contain an index");
    }
    invalidMode.index.mode = 0o10000;
    const invalidModeBytes = Buffer.from(
      `${JSON.stringify(invalidMode)}\n`,
      "utf8",
    );
    expect(
      decodeRepositorySnapshotBytes({
        bytes: invalidModeBytes,
        expectedSha256: rawSha256(invalidModeBytes),
      }),
    ).toMatchObject({ ok: false, code: "SOURCE_INVALID" });
    expect(
      decodeRepositorySnapshotBytes({
        bytes: canonicalBytes,
        expectedSha256: "0".repeat(64),
      }),
    ).toMatchObject({ ok: false, code: "SOURCE_INVALID" });
  }, 30_000);

  it("keeps prepare/read side-effect free and confines every recovery path to an isolated store", async () => {
    const fixture = makeTransactionFixture([
      [
        {
          path: "artifacts/output.bin",
          before: Buffer.from("before", "utf8"),
          action: "write",
          bytes: Buffer.from("after", "utf8"),
        },
      ],
    ]);
    const projectBefore = snapshotTree(fixture.root);
    const storeBefore = snapshotTree(fixture.recoveryRoot);

    const planned = await prepareMutation(fixture.input);
    expect(planned).toMatchObject({ ok: true, data: { replay: null } });
    if (!planned.ok) throw new Error(planned.error);
    expect(snapshotTree(fixture.root)).toEqual(projectBefore);
    expect(snapshotTree(fixture.recoveryRoot)).toEqual(storeBefore);
    expect(
      await readMutation({
        project: fixture.project,
        recoveryRoot: fixture.recoveryRoot,
        mutationId: fixture.input.mutationId,
      }),
    ).toEqual({ ok: true, data: null });
    expect(path.relative(fixture.root, planned.data.storage.directory)).toMatch(/^\.\./);
    expect(planned.data.storage.directory.startsWith(fixture.recoveryRoot)).toBe(true);
    for (const payload of planned.data.storage.payloads) {
      expect(payload.path).not.toMatch(/^(?:\.\.?\/|[A-Za-z]:|\\)/);
      expect(payload.sha256).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  it("observes real short writes and still commits the complete requested bytes", async () => {
    const after = Buffer.from("0123456789-雪-abcdefghijklmnopqrstuvwxyz\0tail", "utf8");
    const fixture = makeTransactionFixture([
      [
        {
          path: "artifacts/short.bin",
          before: Buffer.from("stable-before", "utf8"),
          action: "write",
          bytes: after,
        },
      ],
    ]);
    const planned = await prepareMutation(fixture.input);
    if (!planned.ok) throw new Error(planned.error);
    const execution = await withShortBusinessWrites(() =>
      executePlan(fixture, planned.data),
    );

    expect(execution.shortWrites).toBeGreaterThan(1);
    expect(execution.result).toMatchObject({
      ok: true,
      data: { status: "completed" },
    });
    expect(fs.readFileSync(fixture.target("artifacts/short.bin"))).toEqual(after);
  });
});

describe("unit_mutation_engine", () => {
  it.each([
    ["no selector", {}],
    ["mutation and query", { mutationId: "query-selector-id", completedRequest: { purpose: "version.revert", requestFingerprint: "a".repeat(64) } }],
    ["recovery and query", { recoveryId: `mu-${"a".repeat(64)}`, completedRequest: { purpose: "version.revert", requestFingerprint: "a".repeat(64) } }],
    ["both IDs", { mutationId: "query-selector-id", recoveryId: `mu-${"a".repeat(64)}` }],
    ["all selectors", { mutationId: "query-selector-id", recoveryId: `mu-${"a".repeat(64)}`, completedRequest: { purpose: "version.revert", requestFingerprint: "a".repeat(64) } }],
    ["present undefined ID", { mutationId: undefined, completedRequest: { purpose: "version.revert", requestFingerprint: "a".repeat(64) } }],
    ["null query", { completedRequest: null }],
    ["unknown purpose", { completedRequest: { purpose: "version.unknown", requestFingerprint: "a".repeat(64) } }],
    ["uppercase fingerprint", { completedRequest: { purpose: "version.revert", requestFingerprint: "A".repeat(64) } }],
    ["short fingerprint", { completedRequest: { purpose: "version.revert", requestFingerprint: "a".repeat(63) } }],
    ["missing fingerprint", { completedRequest: { purpose: "version.revert" } }],
    ["extra query field", { completedRequest: { purpose: "version.revert", requestFingerprint: "a".repeat(64), extra: true } }],
    ["extra input field", { completedRequest: { purpose: "version.revert", requestFingerprint: "a".repeat(64) }, extra: true }],
  ] as const)("completed-request rejects %s without filesystem effects", async (_name, selector) => {
    const fixture = makeTransactionFixture([[]]);
    const before = snapshotTreeWithTimes(fixture.root);
    const store = snapshotTreeWithTimes(fixture.recoveryRoot);
    const input = { project: fixture.project, recoveryRoot: fixture.recoveryRoot, ...selector };
    expect(await readMutation(input as unknown as Parameters<typeof readMutation>[0]))
      .toMatchObject({ ok: false, code: "USAGE_ERROR", details: { effect: "none" } });
    expect(snapshotTreeWithTimes(fixture.root)).toEqual(before);
    expect(snapshotTreeWithTimes(fixture.recoveryRoot)).toEqual(store);
  });

  it("completed-request returns null before execution and the exact unique original completed record without writes", async () => {
    const fixture = makeTransactionFixture([[{
      path: "query/unique.bin", before: null, action: "write", bytes: Buffer.from("real completed bytes\0雪"),
    }]], { purpose: "version.revert" });
    const input = { project: fixture.project, recoveryRoot: fixture.recoveryRoot,
      completedRequest: { purpose: fixture.purpose, requestFingerprint: fixture.input.requestFingerprint } };
    const initial = snapshotTreeWithTimes(fixture.recoveryRoot);
    expect(await readMutation(input)).toEqual(ok(null));
    const planned = await prepareMutation(fixture.input);
    if (!planned.ok) throw new Error(planned.error);
    expect(await readMutation(input)).toEqual(ok(null));
    expect(snapshotTreeWithTimes(fixture.recoveryRoot)).toEqual(initial);
    expect(await executePlan(fixture, planned.data)).toMatchObject({ ok: true, data: { status: "completed" } });
    const before = snapshotTreeWithTimes(fixture.root);
    const store = snapshotTreeWithTimes(fixture.recoveryRoot);
    const byId = await readMutation({ project: fixture.project, recoveryRoot: fixture.recoveryRoot, mutationId: fixture.input.mutationId });
    const byRecovery = await readMutation({ project: fixture.project, recoveryRoot: fixture.recoveryRoot, recoveryId: planned.data.storage.recoveryId });
    expect(byId).toMatchObject({ ok: true, data: { state: "completed", outcome: { status: "completed" } } });
    expect(await readMutation(input)).toEqual(byId);
    expect(byRecovery).toEqual(byId);
    expect(await readMutation({ ...input, completedRequest: { ...input.completedRequest, purpose: "version.create" } })).toEqual(ok(null));
    expect(await readMutation({ ...input, completedRequest: { ...input.completedRequest, requestFingerprint: rawSha256("different complete request") } })).toEqual(ok(null));
    expect(snapshotTreeWithTimes(fixture.root)).toEqual(before);
    expect(snapshotTreeWithTimes(fixture.recoveryRoot)).toEqual(store);
  });

  it("completed-request rejects two genuine completed matches instead of choosing by ID or time", async () => {
    const requestFingerprint = rawSha256("one semantic request completed by two distinct transactions");
    const first = makeTransactionFixture([[{ path: "query/first.bin", before: null, action: "write", bytes: Buffer.from("first") }]], { purpose: "version.revert" });
    bindFixtureRequest(first, requestFingerprint);
    const firstPlan = await prepareMutation(first.input);
    if (!firstPlan.ok) throw new Error(firstPlan.error);
    expect(await executePlan(first, firstPlan.data)).toMatchObject({ ok: true, data: { status: "completed" } });
    const second = makeTransactionFixture([[{ path: "query/second.bin", before: null, action: "write", bytes: Buffer.from("second") }]], {
      purpose: "version.revert", root: first.root, recoveryRoot: first.recoveryRoot,
    });
    bindFixtureRequest(second, requestFingerprint);
    const secondPlan = await prepareMutation(second.input);
    if (!secondPlan.ok) throw new Error(secondPlan.error);
    expect(await executePlan(second, secondPlan.data)).toMatchObject({ ok: true, data: { status: "completed" } });
    const before = snapshotTreeWithTimes(first.root);
    const store = snapshotTreeWithTimes(first.recoveryRoot);
    expect(await readMutation({ project: first.project, recoveryRoot: first.recoveryRoot,
      completedRequest: { purpose: first.purpose, requestFingerprint } }))
      .toMatchObject({ ok: false, code: "MUTATION_CONFLICT" });
    expect(snapshotTreeWithTimes(first.root)).toEqual(before);
    expect(snapshotTreeWithTimes(first.recoveryRoot)).toEqual(store);
  });

  it.each(["prepared", "executing", "rolled-back", "partial"] as const)(
    "completed-request excludes a genuine %s record and leaves it untouched", async (state) => {
      const fixture = makeTransactionFixture([[{
        path: "query/state-first.bin", before: null, action: "write", bytes: Buffer.from("first after"),
      }, {
        path: "query/state-second.bin", before: null, action: "write", bytes: Buffer.from("second after"),
      }]], { purpose: "version.revert" });
      const planned = await prepareMutation(fixture.input);
      if (!planned.ok) throw new Error(planned.error);
      if (state === "prepared" || state === "executing") {
        const child = runChild(fixture, "crash", state === "prepared" ? { stopAfterJournalState: "prepared" } : {});
        expect(child.error).toBeUndefined();
        expect(child.status, String(child.stderr)).toBe(CRASH_EXIT);
      } else {
        const result = await failBusinessRename(fixture.target("query/state-second.bin"),
          () => executePlan(fixture, planned.data),
          state === "partial" ? () => fs.writeFileSync(fixture.target("query/state-first.bin"), "foreign owner") : undefined);
        expect(result).toMatchObject({ ok: true, data: { status: state } });
      }
      expect(await readMutation({ project: fixture.project, recoveryRoot: fixture.recoveryRoot, mutationId: fixture.input.mutationId }))
        .toMatchObject({ ok: true, data: { state } });
      const before = snapshotTreeWithTimes(fixture.root);
      const store = snapshotTreeWithTimes(fixture.recoveryRoot);
      expect(await readMutation({ project: fixture.project, recoveryRoot: fixture.recoveryRoot,
        completedRequest: { purpose: fixture.purpose, requestFingerprint: fixture.input.requestFingerprint } })).toEqual(ok(null));
      expect(snapshotTreeWithTimes(fixture.root)).toEqual(before);
      expect(snapshotTreeWithTimes(fixture.recoveryRoot)).toEqual(store);
    }, 30_000,
  );

  it("completed-request leaves an uncommitted completed-journal temp for explicit recovery", async () => {
    const fixture = makeTransactionFixture([[{ path: "query/temp.bin", before: null, action: "write", bytes: Buffer.from("temp after") }]], { purpose: "version.revert" });
    const planned = await prepareMutation(fixture.input);
    if (!planned.ok) throw new Error(planned.error);
    const interrupted = await failCompletedJournalRename(() => executePlan(fixture, planned.data));
    expect(interrupted.failures).toBe(1);
    expect(interrupted.result).toMatchObject({ ok: true, data: { status: "partial" } });
    const before = snapshotTreeWithTimes(fixture.recoveryRoot);
    expect(await readMutation({ project: fixture.project, recoveryRoot: fixture.recoveryRoot,
      completedRequest: { purpose: fixture.purpose, requestFingerprint: fixture.input.requestFingerprint } })).toEqual(ok(null));
    expect(snapshotTreeWithTimes(fixture.recoveryRoot)).toEqual(before);
    expect(fs.existsSync(path.join(planned.data.storage.directory, planned.data.storage.journalTempFile))).toBe(true);
  });

  it.each(["plan", "journal", "payload"] as const)(
    "completed-request refuses an unrelated corrupt %s and retains its diagnostic bytes", async (kind) => {
      const fixture = makeTransactionFixture([[{ path: "query/corrupt.bin", before: Buffer.from("before"), action: "write", bytes: Buffer.from("after") }]], { purpose: "version.create" });
      const planned = await prepareMutation(fixture.input);
      if (!planned.ok) throw new Error(planned.error);
      expect(await executePlan(fixture, planned.data)).toMatchObject({ ok: true, data: { status: "completed" } });
      const relative = kind === "plan" ? planned.data.storage.planFile : kind === "journal"
        ? planned.data.storage.journalFile : planned.data.storage.payloads[0]!.path;
      const target = path.join(planned.data.storage.directory, relative);
      const sentinel = `PRIVATE-UNRELATED-${kind}-MUST-NOT-LEAK`;
      const bytes = Buffer.from(`{"private":"${sentinel}"`, "utf8");
      fs.writeFileSync(target, bytes);
      const before = snapshotTreeWithTimes(fixture.root);
      const store = snapshotTreeWithTimes(fixture.recoveryRoot);
      const result = await readMutation({ project: fixture.project, recoveryRoot: fixture.recoveryRoot,
        completedRequest: { purpose: "version.revert", requestFingerprint: rawSha256("nonmatching request") } });
      expect(result).toMatchObject({ ok: false, code: "SOURCE_INVALID" });
      expect(publicFailureText(result)).not.toContain(sentinel);
      expect(fs.readFileSync(target)).toEqual(bytes);
      expect(snapshotTreeWithTimes(fixture.root)).toEqual(before);
      expect(snapshotTreeWithTimes(fixture.recoveryRoot)).toEqual(store);
    },
  );

  it.each(["unknown-file", "linked-record", "missing-plan"] as const)(
    "completed-request rejects %s inside its one recovery records directory without repair", async (kind) => {
      const fixture = makeTransactionFixture([[]]);
      const records = path.join(fixture.recoveryRoot, "records");
      fs.mkdirSync(records);
      const record = path.join(records, `mu-${"b".repeat(64)}`);
      if (kind === "unknown-file") fs.writeFileSync(path.join(records, "unknown.bin"), "foreign record");
      else if (kind === "linked-record") fs.symlinkSync(mkTmp("ait-query-foreign-"), record, process.platform === "win32" ? "junction" : "dir");
      else fs.mkdirSync(record);
      const before = snapshotTreeWithTimes(fixture.recoveryRoot);
      expect(await readMutation({ project: fixture.project, recoveryRoot: fixture.recoveryRoot,
        completedRequest: { purpose: fixture.purpose, requestFingerprint: fixture.input.requestFingerprint } }))
        .toMatchObject({ ok: false, code: "SOURCE_INVALID" });
      expect(snapshotTreeWithTimes(fixture.recoveryRoot)).toEqual(before);
    },
  );

  it.each(["mutationId", "recoveryId", "status", "missing-outcome"] as const)(
    "completed-request rejects a completed journal with mismatched %s", async (field) => {
      const fixture = makeTransactionFixture([[{
        path: "query/outcome.bin", before: null, action: "write", bytes: Buffer.from("real completed outcome"),
      }]], { purpose: "version.revert" });
      const planned = await prepareMutation(fixture.input);
      if (!planned.ok) throw new Error(planned.error);
      expect(await executePlan(fixture, planned.data)).toMatchObject({ ok: true, data: { status: "completed" } });
      const journalPath = path.join(planned.data.storage.directory, planned.data.storage.journalFile);
      const journal = JSON.parse(fs.readFileSync(journalPath, "utf8")) as { outcome: Outcome | null };
      if (journal.outcome === null) throw new Error("genuine completed journal has no outcome");
      if (field === "mutationId") journal.outcome.mutationId = "other-completed-mutation";
      else if (field === "recoveryId") journal.outcome.recoveryId = `mu-${"c".repeat(64)}`;
      else if (field === "status") journal.outcome.status = "rolled-back";
      else journal.outcome = null;
      fs.writeFileSync(journalPath, `${JSON.stringify(journal)}\n`);
      const before = snapshotTreeWithTimes(fixture.recoveryRoot);
      expect(await readMutation({ project: fixture.project, recoveryRoot: fixture.recoveryRoot,
        completedRequest: { purpose: fixture.purpose, requestFingerprint: fixture.input.requestFingerprint } }))
        .toMatchObject({ ok: false, code: "SOURCE_INVALID" });
      expect(snapshotTreeWithTimes(fixture.recoveryRoot)).toEqual(before);
    },
  );

  it("completed-request uses only the canonical project root and honors an explicit isolated override", async () => {
    const home = mkTmp("ait-query-home-");
    isolateHome(home);
    const fingerprint = rawSha256("same request in distinct projects and stores");
    const first = makeTransactionFixture([[{ path: "query/canonical.bin", before: null, action: "write", bytes: Buffer.from("canonical") }]], { purpose: "version.revert" });
    bindFixtureRequest(first, fingerprint);
    const firstRoots = await resolveRepositoryStorageRoots({ project: first.project });
    if (!firstRoots.ok) throw new Error(firstRoots.error);
    first.recoveryRoot = firstRoots.data.recoveryRoot;
    delete first.input.recoveryRoot;
    const firstPlan = await prepareMutation(first.input);
    if (!firstPlan.ok) throw new Error(firstPlan.error);
    expect(await executePlan(first, firstPlan.data)).toMatchObject({ ok: true, data: { status: "completed" } });
    const foreign = makeTransactionFixture([[{ path: "query/foreign.bin", before: null, action: "write", bytes: Buffer.from("foreign") }]], { purpose: "version.revert" });
    bindFixtureRequest(foreign, fingerprint);
    const foreignRoots = await resolveRepositoryStorageRoots({ project: foreign.project });
    if (!foreignRoots.ok) throw new Error(foreignRoots.error);
    foreign.recoveryRoot = foreignRoots.data.recoveryRoot;
    delete foreign.input.recoveryRoot;
    const foreignPlan = await prepareMutation(foreign.input);
    if (!foreignPlan.ok) throw new Error(foreignPlan.error);
    expect(await executePlan(foreign, foreignPlan.data)).toMatchObject({ ok: true, data: { status: "completed" } });
    fs.writeFileSync(path.join(foreignPlan.data.storage.directory, "journal.json"), "corrupt foreign journal");
    const override = makeTransactionFixture([[{ path: "query/override.bin", before: null, action: "write", bytes: Buffer.from("override") }]], { root: first.root, purpose: "version.revert" });
    bindFixtureRequest(override, fingerprint);
    const overridePlan = await prepareMutation(override.input);
    if (!overridePlan.ok) throw new Error(overridePlan.error);
    expect(await executePlan(override, overridePlan.data)).toMatchObject({ ok: true, data: { status: "completed" } });
    const before = snapshotTreeWithTimes(home);
    expect(await readMutation({ project: first.project, completedRequest: { purpose: first.purpose, requestFingerprint: fingerprint } }))
      .toMatchObject({ ok: true, data: { plan: { input: { mutationId: first.input.mutationId } }, state: "completed" } });
    expect(await readMutation({ project: first.project, recoveryRoot: override.recoveryRoot,
      completedRequest: { purpose: first.purpose, requestFingerprint: fingerprint } }))
      .toMatchObject({ ok: true, data: { plan: { input: { mutationId: override.input.mutationId } }, state: "completed" } });
    expect(snapshotTreeWithTimes(home)).toEqual(before);
  });

  it.each([
    ["short", "short"],
    ["long", "x".repeat(129)],
    ["dot", "mutation.with.dot"],
  ] as const)("rejects an invalid mutationId shape before IO: %s", async (_kind, mutationId) => {
    const fixture = makeTransactionFixture([[]]);
    const input: PrepareInput = { ...fixture.input, mutationId };
    const projectBefore = snapshotTree(fixture.root);
    const storeBefore = snapshotTree(fixture.recoveryRoot);

    expect(await prepareMutation(input)).toMatchObject({
      ok: false,
      code: "USAGE_ERROR",
      details: { effect: "none" },
    });
    expect(snapshotTree(fixture.root)).toEqual(projectBefore);
    expect(snapshotTree(fixture.recoveryRoot)).toEqual(storeBefore);
  });

  it("continues to prepare every previously approved transaction purpose without side effects", async () => {
    const previousPurposes = [
      "spec.apply",
      "version.create",
      "layer.confirm",
      "layer.revert",
      "version.confirm",
      "version.merge",
      "version.revert",
      "acceptance.set",
      "interface.review",
      "configuration.update",
      "project.init",
      "project.clone",
      "state.save",
      "generation.prepare",
      "generation.receipt",
    ] as const;

    for (const purpose of previousPurposes) {
      const fixture = makeTransactionFixture([[]], { purpose });
      const projectBefore = snapshotTree(fixture.root);
      const storeBefore = snapshotTree(fixture.recoveryRoot);
      const planned = await prepareMutation(fixture.input);
      expect(planned.ok, `${purpose}: ${JSON.stringify(planned)}`).toBe(true);
      if (!planned.ok) throw new Error(planned.error);
      expect(planned.data.input.intent.purpose).toBe(purpose);
      expect(planned.data.executionUses.length).toBeGreaterThan(0);
      expect(planned.data.executionUses.every((use) => use.purpose === purpose)).toBe(
        true,
      );
      expect(snapshotTree(fixture.root)).toEqual(projectBefore);
      expect(snapshotTree(fixture.recoveryRoot)).toEqual(storeBefore);
    }
  });

  it("round-trips a complete mutation recipe without a mutationId and rejects purpose, mode, and shape drift", () => {
    const fixture = makeTransactionFixture(
      [
        [
          {
            path: "recipe/nested/value.bin",
            before: null,
            action: "write",
            bytes: Buffer.from([0x00, 0xff, 0x52, 0x45, 0x43, 0x49, 0x50, 0x45]),
            afterMode: 0o600,
          },
        ],
      ],
      { purpose: "version.revert.plan", directoryMode: 0o700 },
    );
    const { mutationId: _mutationId, ...recipe } = fixture.input;
    const encoded = encodeMutationRecipeBytes({ recipe });
    expect(encoded.ok, JSON.stringify(encoded)).toBe(true);
    if (!encoded.ok) throw new Error(encoded.error);
    expect(encoded.data).toMatchObject({
      protocol: "ait-mutation-recipe-bytes/1",
      sha256: rawSha256(encoded.data.bytes),
    });
    const raw = Buffer.from(encoded.data.bytes);
    expect(raw.toString("utf8")).not.toContain("mutationId");
    const firstRecipeBytes = recipe.fileSets[0]?.changes[0];
    if (firstRecipeBytes?.action !== "write") {
      throw new Error("expected mutation recipe write");
    }
    firstRecipeBytes.bytes.fill(0);
    expect(Buffer.from(encoded.data.bytes)).toEqual(raw);

    const decoded = decodeMutationRecipeBytes({
      bytes: encoded.data.bytes,
      expectedSha256: encoded.data.sha256,
    });
    expect(decoded.ok, JSON.stringify(decoded)).toBe(true);
    if (!decoded.ok) throw new Error(decoded.error);
    expect(decoded.data.intent.purpose).toBe("version.revert.plan");
    expect(decoded.data.fileSets[0]?.scope.directoryMode).toBe(0o700);
    const decodedWrite = decoded.data.fileSets[0]?.changes[0];
    expect(decodedWrite).toMatchObject({ action: "write", afterMode: 0o600 });
    if (decodedWrite?.action !== "write") {
      throw new Error("decoded recipe did not contain a write");
    }
    expect(Buffer.from(decodedWrite.bytes)).toEqual(
      Buffer.from([0x00, 0xff, 0x52, 0x45, 0x43, 0x49, 0x50, 0x45]),
    );
    const reencoded = encodeMutationRecipeBytes({ recipe: decoded.data });
    expect(reencoded).toMatchObject({
      ok: true,
      data: { sha256: encoded.data.sha256 },
    });
    if (!reencoded.ok) throw new Error(reencoded.error);
    expect(Buffer.from(reencoded.data.bytes)).toEqual(raw);
    encoded.data.bytes.fill(0);
    expect(encodeMutationRecipeBytes({ recipe: decoded.data })).toMatchObject({
      ok: true,
      data: { sha256: reencoded.data.sha256 },
    });

    const rawValue = JSON.parse(raw.toString("utf8")) as {
      intent: { purpose: string };
      fileSets: Array<{
        scope: { directoryMode?: number };
        changes: Array<Record<string, unknown>>;
      }>;
      unexpected?: boolean;
    };
    const malformedValues: unknown[] = [
      { ...structuredClone(rawValue), unexpected: true },
      (() => {
        const value = structuredClone(rawValue);
        value.intent.purpose = "unknown.purpose";
        return value;
      })(),
      (() => {
        const value = structuredClone(rawValue);
        value.fileSets[0]!.scope.directoryMode = 0o1000;
        return value;
      })(),
      (() => {
        const value = structuredClone(rawValue);
        value.fileSets[0]!.changes[0]!.afterMode = -1;
        return value;
      })(),
    ];
    for (const malformed of malformedValues) {
      const bytes = Buffer.from(`${JSON.stringify(malformed)}\n`, "utf8");
      expect(
        decodeMutationRecipeBytes({
          bytes,
          expectedSha256: rawSha256(bytes),
        }),
      ).toMatchObject({ ok: false, code: "SOURCE_INVALID" });
    }
    expect(
      decodeMutationRecipeBytes({
        bytes: raw,
        expectedSha256: "f".repeat(64),
      }),
    ).toMatchObject({ ok: false, code: "SOURCE_INVALID" });
  });

  it("treats baseline as an ordinary explicit version identity rather than a repository scope", async () => {
    const before = Buffer.from("baseline-before", "utf8");
    const fixture = makeTransactionFixture(
      [
        [
          {
            path: "baseline/finite.bin",
            before,
            action: "write",
            bytes: Buffer.from("baseline-after", "utf8"),
          },
        ],
      ],
      { version: { kind: "baseline" }, purpose: "state.save" },
    );
    const planned = await prepareMutation(fixture.input);
    expect(planned.ok, JSON.stringify(planned)).toBe(true);
    if (!planned.ok) throw new Error(planned.error);
    expect(planned.data.input.intent.version).toEqual({ kind: "baseline" });
    expect(planned.data.input.repositories).toBeUndefined();
    expect(
      planned.data.executionUses.every(
        (use) =>
          use.version.kind === "baseline" &&
          use.grant.effect !== "repository.commit" &&
          use.grant.effect !== "repository.restore" &&
          use.grant.effect !== "repository.refs",
      ),
    ).toBe(true);
    expect(await executePlan(fixture, planned.data)).toMatchObject({
      ok: true,
      data: { status: "completed" },
    });
    expect(fs.readFileSync(fixture.target("baseline/finite.bin"), "utf8")).toBe(
      "baseline-after",
    );

    const { mutationId: _id, ...baselineRecipe } = fixture.input;
    const encodedBaseline = encodeMutationRecipeBytes({
      recipe: baselineRecipe,
    });
    if (!encodedBaseline.ok) throw new Error(encodedBaseline.error);
    const recipe = JSON.parse(
      Buffer.from(encodedBaseline.data.bytes).toString("utf8"),
    ) as { intent: { version: unknown } };
    recipe.intent.version = "0";
    const invalid = Buffer.from(`${JSON.stringify(recipe)}\n`, "utf8");
    expect(
      decodeMutationRecipeBytes({
        bytes: invalid,
        expectedSha256: rawSha256(invalid),
      }),
    ).toMatchObject({ ok: false, code: "SOURCE_INVALID" });
  });

  it("rejects an unknown transaction purpose before planning or writing recovery state", async () => {
    const before = Buffer.from("unknown-purpose-before", "utf8");
    const fixture = makeTransactionFixture([
      [
        {
          path: "purpose/unknown.bin",
          before,
          action: "write",
          bytes: Buffer.from("must-not-be-written", "utf8"),
        },
      ],
    ]);
    const invalid = structuredClone(fixture.input) as unknown as {
      intent: { purpose: string };
    };
    invalid.intent.purpose = "version.commit.unapproved";
    const projectBefore = snapshotTree(fixture.root);
    const storeBefore = snapshotTree(fixture.recoveryRoot);

    expect(await prepareMutation(invalid as unknown as PrepareInput)).toMatchObject({
      ok: false,
      code: "USAGE_ERROR",
      details: {
        effect: "none",
        issues: [expect.objectContaining({ field: "intent.purpose" })],
      },
    });
    expect(fs.readFileSync(fixture.target("purpose/unknown.bin"))).toEqual(before);
    expect(snapshotTree(fixture.root)).toEqual(projectBefore);
    expect(snapshotTree(fixture.recoveryRoot)).toEqual(storeBefore);
  });

  it("plans exact recovery bytes/modes and rejects a missing finite grant before any effect", async () => {
    const before = Buffer.from("mode-before\r\n\0", "utf8");
    const fixture = makeTransactionFixture([
      [
        {
          path: "data/mode.bin",
          before,
          action: "write",
          bytes: Buffer.from("mode-after", "utf8"),
          mode: 0o640,
        },
      ],
    ]);
    const planned = await prepareMutation(fixture.input);
    if (!planned.ok) throw new Error(planned.error);
    const recovery = planned.data.fileExecutions[0]?.recovery;
    expect(recovery).toBeDefined();
    expect(recovery?.files[0]).toMatchObject({
      path: "data/mode.bin",
      before: { state: "loaded", sha256: rawSha256(before) },
      after: { state: "loaded", sha256: rawSha256(Buffer.from("mode-after")) },
    });
    expect(recovery?.files[0]?.mode).toBe(
      fs.statSync(fixture.target("data/mode.bin")).mode & 0o7777,
    );
    const backup = planned.data.storage.payloads.find((payload) =>
      payload.path.endsWith("/before/000000.bin"),
    );
    expect(backup).toMatchObject({ sha256: rawSha256(before) });
    expect(Buffer.from(backup?.bytesBase64 ?? "", "base64")).toEqual(before);

    for (const use of planned.data.executionUses) {
      expect(path.isAbsolute(use.grant.root)).toBe(true);
      expect(use.grant.paths.length).toBeGreaterThan(0);
      expect(new Set(use.grant.paths).size).toBe(use.grant.paths.length);
      expect(use.grant.paths).not.toContain("");
      for (const grantedPath of use.grant.paths) {
        expect(grantedPath).not.toMatch(/[*?]/);
        expect(grantedPath).not.toMatch(/^(?:\.\.?\/|[A-Za-z]:|\\)/);
      }
    }
    expect(
      planned.data.executionUses.filter(
        (use) => use.grant.effect === "transaction.execute",
      ),
    ).toHaveLength(1);

    const denied = await executePlan(fixture, planned.data, {
      grants: planned.data.executionUses
        .filter((use) => use.grant.effect !== "transaction.execute")
        .map((use) => use.grant),
    });
    expect(denied).toMatchObject({
      ok: false,
      code: "OPERATION_SCOPE_MISMATCH",
      details: { effect: "none" },
    });
    expect(fs.readFileSync(fixture.target("data/mode.bin"))).toEqual(before);
    expect(snapshotTree(fixture.recoveryRoot)).toEqual([]);
  });

  it("persists directoryMode and afterMode through execution and restores original file modes on compensation", async () => {
    const existingBefore = Buffer.from("mode-existing-before", "utf8");
    const fixture = makeTransactionFixture(
      [
        [
          {
            path: "permissions/new/nested.bin",
            before: null,
            action: "write",
            bytes: Buffer.from("mode-new-after", "utf8"),
            afterMode: 0o600,
          },
          {
            path: "permissions/existing.bin",
            before: existingBefore,
            action: "write",
            bytes: Buffer.from("mode-existing-after", "utf8"),
            mode: 0o640,
            afterMode: 0o600,
          },
        ],
      ],
      { directoryMode: 0o700 },
    );
    const existingOriginalMode =
      fs.statSync(fixture.target("permissions/existing.bin")).mode & 0o7777;
    const planned = await prepareMutation(fixture.input);
    if (!planned.ok) throw new Error(planned.error);
    expect(planned.data.input.fileSets[0]?.scope.directoryMode).toBe(0o700);
    expect(planned.data.fileExecutions[0]?.recovery.files).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: "permissions/new/nested.bin",
          mode: null,
          afterMode: 0o600,
        }),
        expect.objectContaining({
          path: "permissions/existing.bin",
          mode: existingOriginalMode,
          afterMode: 0o600,
        }),
      ]),
    );

    const executed = await executePlan(fixture, planned.data);
    expect(executed).toMatchObject({
      ok: true,
      data: { status: "completed" },
    });
    expect(fs.readFileSync(fixture.target("permissions/new/nested.bin"), "utf8"))
      .toBe("mode-new-after");
    expect(fs.readFileSync(fixture.target("permissions/existing.bin"), "utf8"))
      .toBe("mode-existing-after");
    if (process.platform !== "win32") {
      expect(
        fs.statSync(fixture.target("permissions/new")).mode & 0o777,
      ).toBe(0o700);
      expect(
        fs.statSync(fixture.target("permissions/new/nested.bin")).mode & 0o777,
      ).toBe(0o600);
      expect(
        fs.statSync(fixture.target("permissions/existing.bin")).mode & 0o777,
      ).toBe(0o600);
    }

    const rolledBack = await executePlan(fixture, planned.data, {
      recovery: "compensate",
    });
    expect(rolledBack).toMatchObject({
      ok: false,
      code: "MUTATION_CONFLICT",
      details: { effect: "none" },
    });

    const compensationFixture = makeTransactionFixture(
      [
        [
          {
            path: "permissions/restore.bin",
            before: existingBefore,
            action: "write",
            bytes: Buffer.from("mode-restore-after", "utf8"),
            mode: 0o640,
            afterMode: 0o600,
          },
        ],
        [
          {
            path: "permissions/fail.bin",
            before: Buffer.from("mode-fail-before", "utf8"),
            action: "write",
            bytes: Buffer.from("mode-fail-after", "utf8"),
          },
        ],
      ],
      { directoryMode: 0o700 },
    );
    const restoreOriginalMode =
      fs.statSync(compensationFixture.target("permissions/restore.bin")).mode &
      0o7777;
    const compensationPlan = await prepareMutation(compensationFixture.input);
    if (!compensationPlan.ok) throw new Error(compensationPlan.error);
    const failure = await failBusinessRename(
      compensationFixture.target("permissions/fail.bin"),
      () => executePlan(compensationFixture, compensationPlan.data),
    );
    expect(failure).toMatchObject({
      ok: true,
      data: { status: "rolled-back" },
    });
    expect(
      fs.readFileSync(compensationFixture.target("permissions/restore.bin")),
    ).toEqual(existingBefore);
    if (process.platform !== "win32") {
      expect(
        fs.statSync(compensationFixture.target("permissions/restore.bin")).mode &
          0o7777,
      ).toBe(restoreOriginalMode);
    }
  });

  it.each([
    ["directoryMode", 0o1000],
    ["afterMode", -1],
  ] as const)("rejects an invalid %s before any durable or business effect", async (field, mode) => {
    const fixture = makeTransactionFixture([
      [
        {
          path: "permissions/invalid.bin",
          before: null,
          action: "write",
          bytes: Buffer.from("must-not-exist", "utf8"),
        },
      ],
    ]);
    const invalid = structuredClone(fixture.input) as unknown as {
      fileSets: Array<{
        scope: { directoryMode?: number };
        changes: Array<Record<string, unknown>>;
      }>;
    };
    if (field === "directoryMode") {
      invalid.fileSets[0]!.scope.directoryMode = mode;
    } else {
      invalid.fileSets[0]!.changes[0]!.afterMode = mode;
    }
    const projectBefore = snapshotTree(fixture.root);
    const storeBefore = snapshotTree(fixture.recoveryRoot);
    expect(await prepareMutation(invalid as unknown as PrepareInput)).toMatchObject({
      ok: false,
      code: "USAGE_ERROR",
      details: { effect: "none" },
    });
    expect(snapshotTree(fixture.root)).toEqual(projectBefore);
    expect(snapshotTree(fixture.recoveryRoot)).toEqual(storeBefore);
  });

  it.each(["project.checkpoint", "version.revert.plan"] as const)(
    "keeps %s file-only and rejects repository participants before capture effects",
    async (purpose) => {
      const fixture = makeRepositoryFixture({ purpose });
      const before = await captureOrThrow(fixture, fixture.hostRepository, []);
      setRepositoryInput(fixture, [
        {
          id: `file_only_${purpose.replaceAll(".", "_")}`,
          cwd: fixture.hostRepository,
          beforeFingerprint: before.fingerprint,
          paths: [],
          action: "commit",
          message: "must remain file-only",
        } satisfies RepositoryChange,
      ]);
      const repositoryBefore = snapshotTree(fixture.hostRepository);
      const storeBefore = snapshotTree(fixture.recoveryRoot);
      expect(await prepareMutation(fixture.input)).toMatchObject({
        ok: false,
        code: "USAGE_ERROR",
        details: { effect: "none" },
      });
      expect(snapshotTree(fixture.hostRepository)).toEqual(repositoryBefore);
      expect(snapshotTree(fixture.recoveryRoot)).toEqual(storeBefore);
    },
  );

  it("rejects a live layer.confirm operation used for a version.commit plan with zero writes", async () => {
    const before = Buffer.from("version-commit-scope-before", "utf8");
    const fixture = makeTransactionFixture(
      [
        [
          {
            path: "purpose/scope.bin",
            before,
            action: "write",
            bytes: Buffer.from("version-commit-scope-after", "utf8"),
          },
        ],
      ],
      { purpose: "version.commit" },
    );
    const planned = await prepareMutation(fixture.input);
    if (!planned.ok) throw new Error(planned.error);
    const projectBefore = snapshotTree(fixture.root);
    const storeBefore = snapshotTree(fixture.recoveryRoot);

    const result = await withVerifiedOperation({
      authorize: async () => {
        const authority = await readAuthority(fixture);
        if (!authority.ok) return authority;
        return ok<OperationApproval>({
          project: fixture.project,
          version: fixture.version,
          purpose: "layer.confirm",
          expectedRevision: authority.data.revision,
          grants: planned.data.executionUses.map((use) => use.grant),
        });
      },
      revalidate: async (approval) => {
        const authority = await readAuthority(fixture);
        if (!authority.ok) return authority;
        return authority.data.revision === approval.expectedRevision
          ? ok({ revision: approval.expectedRevision })
          : failed("STALE_INPUT", "transaction authority revision changed");
      },
      execute: (operation) => executeMutation({ operation, plan: planned.data }),
    });

    expect(result).toMatchObject({
      ok: false,
      code: "OPERATION_SCOPE_MISMATCH",
      details: { effect: "none" },
    });
    expect(fs.readFileSync(fixture.target("purpose/scope.bin"))).toEqual(before);
    expect(snapshotTree(fixture.root)).toEqual(projectBefore);
    expect(snapshotTree(fixture.recoveryRoot)).toEqual(storeBefore);
  });

  it("treats empty and byte-identical write sets as a completed no-op without a business rename", async () => {
    const same = Buffer.from("already-correct", "utf8");
    const fixture = makeTransactionFixture([
      [],
      [
        {
          path: "same.bin",
          before: same,
          action: "write",
          bytes: same,
        },
      ],
    ]);
    const planned = await prepareMutation(fixture.input);
    if (!planned.ok) throw new Error(planned.error);
    expect(planned.data.fileExecutions.map((item) => item.setIndex)).toEqual([1]);

    const originalRename = mutableFs.promises.rename;
    const rejectBusinessRename = async (
      source: fs.PathLike,
      destination: fs.PathLike,
    ): Promise<void> => {
      if (path.basename(String(source)).endsWith(".stage")) {
        throw injectedIoError("EUNEXPECTED", "rename-no-op");
      }
      await Reflect.apply(originalRename, mutableFs.promises, [source, destination]);
    };
    const result = await patchPromiseMethod("rename", rejectBusinessRename, () =>
      executePlan(fixture, planned.data),
    );
    expect(result).toMatchObject({
      ok: true,
      data: { status: "completed", changed: [], replayed: false },
    });
    expect(fs.readFileSync(fixture.target("same.bin"))).toEqual(same);
    expect(
      await readMutation({
        project: fixture.project,
        recoveryRoot: fixture.recoveryRoot,
        mutationId: fixture.input.mutationId,
      }),
    ).toMatchObject({
      ok: true,
      data: {
        state: "completed",
        canResume: false,
        canCompensate: false,
        outcome: { status: "completed", changed: [] },
      },
    });
  });

  it("replays the same completed mutation without side effects and rejects a different request under the same ID", async () => {
    const fixture = makeTransactionFixture([
      [
        {
          path: "idempotent.bin",
          before: Buffer.from("before", "utf8"),
          action: "write",
          bytes: Buffer.from("after", "utf8"),
        },
      ],
    ]);
    const firstPlan = await prepareMutation(fixture.input);
    if (!firstPlan.ok) throw new Error(firstPlan.error);
    expect(await executePlan(fixture, firstPlan.data)).toMatchObject({
      ok: true,
      data: { status: "completed", replayed: false },
    });

    const replayPlan = await prepareMutation(fixture.input);
    expect(replayPlan).toMatchObject({
      ok: true,
      data: { replay: { status: "completed", replayed: true } },
    });
    if (!replayPlan.ok) throw new Error(replayPlan.error);
    const storeBeforeReplay = snapshotTree(fixture.recoveryRoot);
    const originalRename = mutableFs.promises.rename;
    const rejectBusinessRename = async (
      source: fs.PathLike,
      destination: fs.PathLike,
    ): Promise<void> => {
      if (path.basename(String(source)).endsWith(".stage")) {
        throw injectedIoError("EUNEXPECTED", "rename-replay");
      }
      await Reflect.apply(originalRename, mutableFs.promises, [source, destination]);
    };
    const replayed = await patchPromiseMethod("rename", rejectBusinessRename, () =>
      executePlan(fixture, replayPlan.data),
    );
    expect(replayed).toMatchObject({
      ok: true,
      data: { status: "completed", replayed: true },
    });
    expect(fs.readFileSync(fixture.target("idempotent.bin"), "utf8")).toBe("after");
    expect(snapshotTree(fixture.recoveryRoot)).toEqual(storeBeforeReplay);

    const conflicting = structuredClone(fixture.input);
    const change = conflicting.fileSets[0]?.changes[0];
    if (change?.action !== "write") throw new Error("expected write request");
    change.bytes = Buffer.from("different-payload", "utf8");
    conflicting.requestFingerprint = rawSha256("different-request");
    expect(await prepareMutation(conflicting)).toMatchObject({
      ok: false,
      code: "MUTATION_CONFLICT",
      details: { effect: "none" },
    });
    expect(fs.readFileSync(fixture.target("idempotent.bin"), "utf8")).toBe("after");
  });

  it("requires a live verified operation even for a completed read-only replay", async () => {
    const fixture = makeTransactionFixture([
      [
        {
          path: "verified-replay.bin",
          before: Buffer.from("before", "utf8"),
          action: "write",
          bytes: Buffer.from("after", "utf8"),
        },
      ],
    ]);
    const planned = await prepareMutation(fixture.input);
    if (!planned.ok) throw new Error(planned.error);
    expect(await executePlan(fixture, planned.data)).toMatchObject({
      ok: true,
      data: { status: "completed" },
    });
    const replay = await prepareMutation(fixture.input);
    if (!replay.ok) throw new Error(replay.error);
    const storeBefore = snapshotTree(fixture.recoveryRoot);
    const targetBefore = fs.readFileSync(fixture.target("verified-replay.bin"));

    const forged = JSON.parse(
      JSON.stringify({
        operationId: "forged",
        project: fixture.project,
        version: fixture.version,
        expectedRevision: fixture.input.intent.sourceRevision,
        purpose: fixture.purpose,
        allowedPaths: [],
      }),
    ) as Parameters<typeof executeMutation>[0]["operation"];
    expect(await executeMutation({ operation: forged, plan: replay.data })).toMatchObject({
      ok: false,
      code: "OPERATION_INVALID",
      details: { effect: "none" },
    });

    let expiredOperation: Parameters<typeof executeMutation>[0]["operation"] | null = null;
    const issued = await withVerifiedOperation({
      authorize: async () => {
        const authority = await readAuthority(fixture);
        if (!authority.ok) return authority;
        return ok<OperationApproval>({
          project: fixture.project,
          version: fixture.version,
          purpose: fixture.purpose,
          expectedRevision: authority.data.revision,
          grants: replay.data.executionUses.map((use) => use.grant),
        });
      },
      revalidate: async (approval) => {
        const authority = await readAuthority(fixture);
        if (!authority.ok) return authority;
        return authority.data.revision === approval.expectedRevision
          ? ok({ revision: approval.expectedRevision })
          : failed("STALE_INPUT", "transaction authority revision changed");
      },
      execute: async (operation) => {
        expiredOperation = operation;
        return ok({ captured: true });
      },
    });
    expect(issued).toEqual({ ok: true, data: { captured: true } });
    expect(expiredOperation).not.toBeNull();
    expect(
      await executeMutation({
        operation: expiredOperation as unknown as Parameters<
          typeof executeMutation
        >[0]["operation"],
        plan: replay.data,
      }),
    ).toMatchObject({
      ok: false,
      code: "OPERATION_EXPIRED",
      details: { effect: "none" },
    });
    expect(fs.readFileSync(fixture.target("verified-replay.bin"))).toEqual(targetBefore);
    expect(snapshotTree(fixture.recoveryRoot)).toEqual(storeBefore);
  });

  it("rejects authority drift before creating the recovery record or changing a target", async () => {
    const before = Buffer.from("source-before", "utf8");
    const fixture = makeTransactionFixture([
      [
        {
          path: "source.bin",
          before,
          action: "write",
          bytes: Buffer.from("source-after", "utf8"),
        },
      ],
    ]);
    const planned = await prepareMutation(fixture.input);
    if (!planned.ok) throw new Error(planned.error);
    fs.appendFileSync(fixture.authorityPath, "drift", "utf8");

    expect(await executePlan(fixture, planned.data)).toMatchObject({
      ok: false,
      code: "STALE_INPUT",
      details: { effect: "none" },
    });
    expect(fs.readFileSync(fixture.target("source.bin"))).toEqual(before);
    expect(snapshotTree(fixture.recoveryRoot)).toEqual([]);
  });

  it("rolls back the first real target when a second target rename fails", async () => {
    const firstBefore = Buffer.from("first-before", "utf8");
    const secondBefore = Buffer.from("second-before", "utf8");
    const fixture = makeTransactionFixture([
      [
        {
          path: "first.bin",
          before: firstBefore,
          action: "write",
          bytes: Buffer.from("first-after", "utf8"),
          mode: 0o640,
        },
        {
          path: "second.bin",
          before: secondBefore,
          action: "write",
          bytes: Buffer.from("second-after", "utf8"),
        },
      ],
    ]);
    const firstMode = fs.statSync(fixture.target("first.bin")).mode & 0o7777;
    const planned = await prepareMutation(fixture.input);
    if (!planned.ok) throw new Error(planned.error);
    const result = await failBusinessRename(
      fixture.target("second.bin"),
      () => executePlan(fixture, planned.data),
    );

    expect(result).toMatchObject({
      ok: true,
      data: {
        status: "rolled-back",
        changed: [],
        replayed: false,
        recoveryId: planned.data.storage.recoveryId,
      },
    });
    if (result.ok) {
      expect(result.data.issues).toEqual(expect.arrayContaining([
        expect.objectContaining({
          code: "WRITE_FAILED",
          severity: "block",
          message: expect.stringContaining("was restored"),
        }),
        expect.objectContaining({
          code: "target-rename",
          severity: "block",
          file: "second.bin",
          message: expect.stringContaining("EACCES"),
        }),
      ]));
    }
    expect(fs.readFileSync(fixture.target("first.bin"))).toEqual(firstBefore);
    expect(fs.readFileSync(fixture.target("second.bin"))).toEqual(secondBefore);
    if (process.platform !== "win32") {
      expect(fs.statSync(fixture.target("first.bin")).mode & 0o7777).toBe(firstMode);
    }
    expect(
      await readMutation({
        project: fixture.project,
        recoveryRoot: fixture.recoveryRoot,
        mutationId: fixture.input.mutationId,
      }),
    ).toMatchObject({
      ok: true,
      data: { state: "rolled-back", canResume: true, canCompensate: false },
    });
  });

  it("reports partial and preserves third-party bytes encountered during cross-write-set compensation", async () => {
    const firstBefore = Buffer.from("set-one-before", "utf8");
    const secondBefore = Buffer.from("set-two-before", "utf8");
    const foreign = Buffer.from("third-party-content-must-survive", "utf8");
    const fixture = makeTransactionFixture([
      [
        {
          path: "set-one.bin",
          before: firstBefore,
          action: "write",
          bytes: Buffer.from("set-one-after", "utf8"),
        },
      ],
      [
        {
          path: "set-two.bin",
          before: secondBefore,
          action: "write",
          bytes: Buffer.from("set-two-after", "utf8"),
        },
      ],
    ]);
    const planned = await prepareMutation(fixture.input);
    if (!planned.ok) throw new Error(planned.error);
    const result = await failBusinessRename(
      fixture.target("set-two.bin"),
      () => executePlan(fixture, planned.data),
      () => fs.writeFileSync(fixture.target("set-one.bin"), foreign),
    );

    expect(result).toMatchObject({
      ok: true,
      data: {
        status: "partial",
        recoveryId: planned.data.storage.recoveryId,
        replayed: false,
      },
    });
    expect(fs.readFileSync(fixture.target("set-one.bin"))).toEqual(foreign);
    expect(fs.readFileSync(fixture.target("set-two.bin"))).toEqual(secondBefore);
    expect(
      await readMutation({
        project: fixture.project,
        recoveryRoot: fixture.recoveryRoot,
        mutationId: fixture.input.mutationId,
      }),
    ).toMatchObject({
      ok: true,
      data: { state: "partial", canResume: false, canCompensate: false },
    });
  });

  it("rejects protected, linked, unknown-scratch and arbitrary recovery locations before effects", async () => {
    const fixture = makeTransactionFixture([
      [
        {
          path: "guarded.bin",
          before: Buffer.from("guarded-before", "utf8"),
          action: "write",
          bytes: Buffer.from("guarded-after", "utf8"),
        },
      ],
    ]);
    const inProject = structuredClone(fixture.input);
    inProject.mutationId = `${fixture.input.mutationId}-inside`;
    inProject.recoveryRoot = path.join(fixture.root, "recovery");
    expect(await prepareMutation(inProject)).toMatchObject({
      ok: false,
      code: "INVALID_PATH",
    });

    const linkParent = mkTmp("ait-transaction-link-");
    const linkedRoot = path.join(linkParent, "linked-store");
    fs.symlinkSync(
      fixture.root,
      linkedRoot,
      process.platform === "win32" ? "junction" : "dir",
    );
    const linked = structuredClone(fixture.input);
    linked.mutationId = `${fixture.input.mutationId}-linked`;
    linked.recoveryRoot = linkedRoot;
    expect(await prepareMutation(linked)).toMatchObject({
      ok: false,
      code: "INVALID_PATH",
    });

    const planned = await prepareMutation(fixture.input);
    if (!planned.ok) throw new Error(planned.error);
    const stage = planned.data.fileExecutions[0]?.recovery.files[0]?.stagePath;
    if (stage === undefined) throw new Error("missing planned stage path");
    const foreignScratch = Buffer.from("unknown-scratch-owner", "utf8");
    fs.writeFileSync(fixture.target(stage), foreignScratch);
    expect(await prepareMutation(fixture.input)).toMatchObject({
      ok: false,
      code: "INVALID_PATH",
    });
    expect(fs.readFileSync(fixture.target(stage))).toEqual(foreignScratch);
    expect(
      await readMutation({
        project: fixture.project,
        recoveryRoot: fixture.recoveryRoot,
        recoveryId: "../not-a-record",
      }),
    ).toMatchObject({ ok: false, code: "USAGE_ERROR" });
    expect(fs.readFileSync(fixture.target("guarded.bin"), "utf8")).toBe(
      "guarded-before",
    );
  });

  it.each(["plan", "journal"] as const)(
    "fails closed on corrupt %s JSON without leaking its sentinel or deleting evidence",
    async (recordKind) => {
      const after = Buffer.from(`after-${recordKind}`, "utf8");
      const fixture = makeTransactionFixture([
        [
          {
            path: `${recordKind}.bin`,
            before: Buffer.from(`before-${recordKind}`, "utf8"),
            action: "write",
            bytes: after,
          },
        ],
      ]);
      const planned = await prepareMutation(fixture.input);
      if (!planned.ok) throw new Error(planned.error);
      expect(await executePlan(fixture, planned.data)).toMatchObject({
        ok: true,
        data: { status: "completed" },
      });
      const planPath = path.join(
        planned.data.storage.directory,
        planned.data.storage.planFile,
      );
      const journalPath = path.join(
        planned.data.storage.directory,
        planned.data.storage.journalFile,
      );
      const untouchedPath = recordKind === "plan" ? journalPath : planPath;
      const untouchedBytes = fs.readFileSync(untouchedPath);
      const targetRecord = recordKind === "plan" ? planPath : journalPath;
      const sentinel = `PRIVATE-${recordKind}-SENTINEL-DO-NOT-ECHO`;
      const corruption = Buffer.from(`{"secret":"${sentinel}"`, "utf8");
      fs.writeFileSync(targetRecord, corruption);

      const result = await readMutation({
        project: fixture.project,
        recoveryRoot: fixture.recoveryRoot,
        mutationId: fixture.input.mutationId,
      });
      expect(result).toMatchObject({ ok: false, code: "SOURCE_INVALID" });
      expect(publicFailureText(result)).not.toContain(sentinel);
      expect(fs.readFileSync(targetRecord)).toEqual(corruption);
      expect(fs.readFileSync(untouchedPath)).toEqual(untouchedBytes);
      expect(fs.readFileSync(fixture.target(`${recordKind}.bin`))).toEqual(after);
      expect(fs.existsSync(planned.data.storage.directory)).toBe(true);
    },
  );

  it("rejects a recovery directory with no plan and retains the unknown record", async () => {
    const fixture = makeTransactionFixture([[]]);
    const planned = await prepareMutation(fixture.input);
    if (!planned.ok) throw new Error(planned.error);
    fs.mkdirSync(planned.data.storage.directory, { recursive: true });
    const sentinelPath = path.join(planned.data.storage.directory, "unknown.bin");
    const sentinel = Buffer.from("unknown-record-owner", "utf8");
    fs.writeFileSync(sentinelPath, sentinel);

    expect(
      await readMutation({
        project: fixture.project,
        recoveryRoot: fixture.recoveryRoot,
        mutationId: fixture.input.mutationId,
      }),
    ).toMatchObject({ ok: false, code: "SOURCE_INVALID" });
    expect(fs.readFileSync(sentinelPath)).toEqual(sentinel);
  });

  it("commits only a finite real allowlist, reports actual changed paths, and preserves unrelated staged/worktree bytes", async () => {
    const fixture = makeRepositoryFixture();
    const managedAfter = Buffer.from("host-b-雪\n", "utf8");
    const stagedAfter = Buffer.from("staged-user-change\n", "utf8");
    const worktreeAfter = Buffer.from("worktree-user-change\n", "utf8");
    const untrackedAfter = Buffer.from([0x75, 0x73, 0x65, 0x72, 0x00, 0xff]);
    writeFixtureFile(fixture.hostRepository, fixture.managedTextPath, managedAfter);
    writeFixtureFile(fixture.hostRepository, "unrelated/staged.txt", stagedAfter);
    fixtureGit(fixture.hostRepository, ["add", "--", "unrelated/staged.txt"]);
    writeFixtureFile(
      fixture.hostRepository,
      "unrelated/worktree.txt",
      worktreeAfter,
    );
    writeFixtureFile(fixture.hostRepository, "unrelated/untracked.bin", untrackedAfter);

    const before = await captureOrThrow(fixture, fixture.hostRepository, [
      fixture.managedTextPath,
      fixture.managedBinaryPath,
    ]);
    const statusBefore = gitStatus(fixture.hostRepository);
    const stagedBlobBefore = gitShowBytes(
      fixture.hostRepository,
      ":unrelated/staged.txt",
    );
    const repository: RepositoryChange = {
      id: "repository_commit_01",
      cwd: fixture.hostRepository,
      beforeFingerprint: before.fingerprint,
      paths: [fixture.managedTextPath, fixture.managedBinaryPath],
      action: "commit",
      message: "finite repository commit",
    };
    setRepositoryInput(fixture, [repository]);
    const storeBefore = snapshotTree(fixture.recoveryRoot);
    const planned = await prepareMutation(fixture.input);
    if (!planned.ok) throw new Error(`${planned.code}: ${planned.error}`);
    expect(planned.data.input.repositories?.[0]?.paths).toEqual([
      fixture.managedBinaryPath,
      fixture.managedTextPath,
    ]);
    expect(gitStatus(fixture.hostRepository)).toEqual(statusBefore);
    expect(snapshotTree(fixture.recoveryRoot)).toEqual(storeBefore);

    const result = await executePlan(fixture, planned.data);
    const newHead = gitHead(fixture.hostRepository);
    expect(result.ok, JSON.stringify(result)).toBe(true);
    if (!result.ok) throw new Error(result.error);
    expect(result.data.status, JSON.stringify(result.data)).toBe("completed");
    expect(result.data).toMatchObject({
      status: "completed",
      changed: [fixture.target(fixture.managedTextPath)],
      repositories: [
        {
          stepId: repository.id,
          cwd: fixture.hostRepository,
          commit: newHead,
          restored: false,
          tag: null,
          codeCommit: null,
        },
      ],
    });
    expect(newHead).not.toBe(fixture.hostBase);
    const changedInCommit = fixtureGit(
      fixture.hostRepository,
      ["diff-tree", "--no-commit-id", "--name-only", "-r", "-z", "HEAD"],
    ).stdout
      .toString("utf8")
      .split("\0")
      .filter(Boolean);
    expect(changedInCommit).toEqual([fixture.managedTextPath]);
    expect(gitShowBytes(fixture.hostRepository, `HEAD:${fixture.managedTextPath}`))
      .toEqual(managedAfter);
    expect(
      gitShowBytes(fixture.hostRepository, `HEAD:${fixture.managedBinaryPath}`),
    ).toEqual(Buffer.from([0x00, 0xff, 0x5b, 0x50, 0x52, 0x44, 0x5d, 0x0a]));
    expect(gitShowBytes(fixture.hostRepository, ":unrelated/staged.txt")).toEqual(
      stagedBlobBefore,
    );
    expect(fs.readFileSync(fixture.target("unrelated/staged.txt"))).toEqual(
      stagedAfter,
    );
    expect(fs.readFileSync(fixture.target("unrelated/worktree.txt"))).toEqual(
      worktreeAfter,
    );
    expect(fs.readFileSync(fixture.target("unrelated/untracked.bin"))).toEqual(
      untrackedAfter,
    );
    const after = await captureOrThrow(fixture, fixture.hostRepository, [
      fixture.managedTextPath,
      fixture.managedBinaryPath,
    ]);
    expect(after.head).toBe(newHead);
    expect(after.branchRef).toBe("refs/heads/main");
    expect(after.index.state).toBe("loaded");
    expect(after.fingerprint).not.toBe(before.fingerprint);
  }, 60_000);

  it("treats repository paths=[] as no file effects, permits ref-only same-tree work, and rejects omitted tracked restore differences", async () => {
    const commitFixture = makeRepositoryFixture();
    const commitBefore = await captureOrThrow(
      commitFixture,
      commitFixture.hostRepository,
      [],
    );
    const commitStatus = gitStatus(commitFixture.hostRepository);
    setRepositoryInput(commitFixture, [
      {
        id: "empty_commit_scope_01",
        cwd: commitFixture.hostRepository,
        beforeFingerprint: commitBefore.fingerprint,
        paths: [],
        action: "commit",
        message: "empty finite scope",
      } satisfies RepositoryChange,
    ]);
    const commitPlan = await prepareMutation(commitFixture.input);
    if (!commitPlan.ok) throw new Error(`${commitPlan.code}: ${commitPlan.error}`);
    const committed = await executePlan(commitFixture, commitPlan.data);
    expect(committed).toMatchObject({
      ok: true,
      data: {
        status: "completed",
        changed: [],
        repositories: [{ commit: commitFixture.hostBase, restored: false }],
      },
    });
    expect(gitHead(commitFixture.hostRepository)).toBe(commitFixture.hostBase);
    expect(gitStatus(commitFixture.hostRepository)).toEqual(commitStatus);

    const restoreFixture = makeRepositoryFixture();
    const sameTreeCommit = fixtureGitText(
      restoreFixture.hostRepository,
      ["commit-tree", "HEAD^{tree}", "-p", "HEAD"],
      { input: "same tree target\n" },
    );
    const restoreBefore = await captureOrThrow(
      restoreFixture,
      restoreFixture.hostRepository,
      [],
    );
    const restoreTreeBefore = snapshotTree(restoreFixture.hostRepository);
    setRepositoryInput(restoreFixture, [
      {
        id: "empty_restore_scope_01",
        cwd: restoreFixture.hostRepository,
        beforeFingerprint: restoreBefore.fingerprint,
        paths: [],
        action: "restore",
        targetCommit: sameTreeCommit,
      } satisfies RepositoryChange,
    ]);
    const restorePlan = await prepareMutation(restoreFixture.input);
    if (!restorePlan.ok) throw new Error(`${restorePlan.code}: ${restorePlan.error}`);
    const restored = await executePlan(restoreFixture, restorePlan.data);
    expect(restored).toMatchObject({
      ok: true,
      data: {
        status: "completed",
        changed: [],
        repositories: [{ commit: sameTreeCommit, restored: true }],
      },
    });
    expect(gitHead(restoreFixture.hostRepository)).toBe(sameTreeCommit);
    const restoreTreeAfter = snapshotTree(restoreFixture.hostRepository).filter(
      (entry) =>
        entry.path !== ".git" &&
        !entry.path.startsWith(".git/") &&
        entry.path !== "project-docs" &&
        !entry.path.startsWith("project-docs/"),
    );
    const restoreTreeExpected = restoreTreeBefore.filter(
      (entry) =>
        entry.path !== ".git" &&
        !entry.path.startsWith(".git/") &&
        entry.path !== "project-docs" &&
        !entry.path.startsWith("project-docs/"),
    );
    expect(restoreTreeAfter).toEqual(restoreTreeExpected);

    const rejectedFixture = makeRepositoryFixture();
    writeFixtureFile(
      rejectedFixture.hostRepository,
      rejectedFixture.managedTextPath,
      "host-b\n",
    );
    commitFixtureRepository(rejectedFixture.hostRepository, "host b");
    const rejectedBefore = await captureOrThrow(
      rejectedFixture,
      rejectedFixture.hostRepository,
      [],
    );
    setRepositoryInput(rejectedFixture, [
      {
        id: "empty_restore_reject_01",
        cwd: rejectedFixture.hostRepository,
        beforeFingerprint: rejectedBefore.fingerprint,
        paths: [],
        action: "restore",
        targetCommit: rejectedFixture.hostBase,
      } satisfies RepositoryChange,
    ]);
    expect(await prepareMutation(rejectedFixture.input)).toMatchObject({
      ok: false,
      code: "INVALID_PATH",
      details: { effect: "none" },
    });
    expect(gitHead(rejectedFixture.hostRepository)).not.toBe(
      rejectedFixture.hostBase,
    );
  }, 60_000);

  it("creates the specification branch and short tag in one real ref transaction using metadata read from committed D", async () => {
    const fixture = makeRepositoryFixture();
    const metadataPath = ".meta/v0.21.yaml";
    const specPath = "docs/[PRD]-版本 雪.md";
    const codeCommit = gitHead(fixture.hostRepository);
    const committedMetadata = Buffer.from(
      versionMetadata("v0.21", codeCommit),
      "utf8",
    );
    writeFixtureFile(fixture.docsRepository, metadataPath, committedMetadata);
    writeFixtureFile(fixture.docsRepository, specPath, "# 版本 雪\n");
    const before = await captureOrThrow(fixture, fixture.docsRepository, [
      metadataPath,
      specPath,
    ]);
    const repository: RepositoryChange = {
      id: "specification_commit_01",
      cwd: fixture.docsRepository,
      beforeFingerprint: before.fingerprint,
      paths: [metadataPath, specPath],
      action: "commit-specification",
      message: "commit specification v0.21",
      specification: {
        version: "v0.21",
        metadataPath,
        expectedCodeCommit: codeCommit,
        branchRef: "refs/heads/main",
        expectedHead: fixture.docsBase,
      },
    };
    expect(Object.hasOwn(repository, "tagName")).toBe(false);
    setRepositoryInput(fixture, [repository]);
    const planned = await prepareMutation(fixture.input);
    if (!planned.ok) throw new Error(`${planned.code}: ${planned.error}`);

    let commitD: string | null = null;
    let observedDReadWhileWorkspaceDiffered = false;
    const metadataAbsolute = path.join(
      fixture.docsRepository,
      normalizeRelative(metadataPath),
    );
    const conflictingWorkspaceMetadata = Buffer.from(
      versionMetadata("v0.21", codeCommit, "v9.9"),
      "utf8",
    );
    gitObservation.beforeCall = (call) => {
      if (
        commitD !== null &&
        call.cwd === fixture.docsRepository &&
        call.args.includes("show") &&
        call.args.includes(`${commitD}:${metadataPath}`)
      ) {
        observedDReadWhileWorkspaceDiffered = fs
          .readFileSync(metadataAbsolute)
          .equals(conflictingWorkspaceMetadata);
      }
    };
    gitObservation.afterCall = (call) => {
      if (
        call.cwd === fixture.docsRepository &&
        call.args.includes("commit-tree") &&
        call.status === 0
      ) {
        commitD = call.stdout.trim();
        fs.writeFileSync(metadataAbsolute, conflictingWorkspaceMetadata);
        return;
      }
      if (
        commitD !== null &&
        call.cwd === fixture.docsRepository &&
        call.args.includes("show") &&
        call.args.includes(`${commitD}:${metadataPath}`)
      ) {
        fs.writeFileSync(metadataAbsolute, committedMetadata);
      }
    };

    const result = await executePlan(fixture, planned.data);
    gitObservation.beforeCall = undefined;
    gitObservation.afterCall = undefined;
    expect(result.ok, JSON.stringify(result)).toBe(true);
    if (!result.ok) throw new Error(result.error);
    expect(result.data.status, JSON.stringify(result.data)).toBe("completed");
    const docsHead = gitHead(fixture.docsRepository);
    expect(commitD).toBe(docsHead);
    expect(observedDReadWhileWorkspaceDiffered).toBe(true);
    expect(result.data).toMatchObject({
      status: "completed",
      repositories: [
        {
          stepId: repository.id,
          commit: docsHead,
          restored: false,
          tag: "v0.21",
          codeCommit,
        },
      ],
    });
    expect(fixtureGitText(fixture.docsRepository, ["rev-parse", "refs/tags/v0.21"]))
      .toBe(docsHead);
    expect(gitShowBytes(fixture.docsRepository, `${docsHead}:${metadataPath}`))
      .toEqual(committedMetadata);
    expect(fs.readFileSync(metadataAbsolute)).toEqual(committedMetadata);

    const refTransaction = gitObservation.calls.find(
      (call) =>
        call.cwd === fixture.docsRepository &&
        call.args.includes("update-ref") &&
        call.input?.includes("refs/tags/v0.21") === true,
    );
    expect(refTransaction?.status).toBe(0);
    expect(refTransaction?.input).toBe(
      [
        "start",
        `update refs/heads/main ${docsHead} ${fixture.docsBase}`,
        `create refs/tags/v0.21 ${docsHead}`,
        "prepare",
        "commit",
        "",
      ].join("\n"),
    );
    expect(refTransaction?.input).not.toContain("v9.9");
  }, 60_000);

  it("rejects aliased, wildcard, directory, outside, and stale repository paths before durable effects", async () => {
    const fixture = makeRepositoryFixture();
    const repositoryBefore = snapshotTree(fixture.hostRepository);
    const invalidPaths = [
      [fixture.managedTextPath, "src/./managed.txt"],
      ["src/*.txt"],
      ["src"],
      ["../outside.txt"],
    ];
    for (const paths of invalidPaths) {
      expect(
        await captureRepositoryState({
          project: fixture.project,
          cwd: fixture.hostRepository,
          paths,
        }),
      ).toMatchObject({ ok: false, code: "INVALID_PATH" });
    }
    expect(snapshotTree(fixture.hostRepository)).toEqual(repositoryBefore);

    const captured = await captureOrThrow(fixture, fixture.hostRepository, [
      fixture.managedTextPath,
    ]);
    writeFixtureFile(fixture.hostRepository, fixture.managedTextPath, "external-drift\n");
    setRepositoryInput(fixture, [
      {
        id: "stale_repository_01",
        cwd: fixture.hostRepository,
        beforeFingerprint: captured.fingerprint,
        paths: [fixture.managedTextPath],
        action: "commit",
        message: "must reject stale before state",
      } satisfies RepositoryChange,
    ]);
    const storeBefore = snapshotTree(fixture.recoveryRoot);
    expect(await prepareMutation(fixture.input)).toMatchObject({
      ok: false,
      code: "STALE_INPUT",
      details: { effect: "none" },
    });
    expect(snapshotTree(fixture.recoveryRoot)).toEqual(storeBefore);
    expect(fs.readFileSync(fixture.target(fixture.managedTextPath), "utf8")).toBe(
      "external-drift\n",
    );
  }, 60_000);

  it("rejects alternate tag input, invalid or stale committed bindings, changed branch conditions, and occupied tags", async () => {
    const fixture = makeRepositoryFixture();
    const metadataPath = ".meta/v0.21.yaml";
    const codeCommit = gitHead(fixture.hostRepository);
    const makeSpecification = (
      beforeFingerprint: Sha256,
      overrides: Partial<Extract<RepositoryChange, { action: "commit-specification" }>["specification"]> = {},
    ): Extract<RepositoryChange, { action: "commit-specification" }> => ({
      id: "specification_negative_01",
      cwd: fixture.docsRepository,
      beforeFingerprint,
      paths: [metadataPath],
      action: "commit-specification",
      message: "negative specification commit",
      specification: {
        version: "v0.21",
        metadataPath,
        expectedCodeCommit: codeCommit,
        branchRef: "refs/heads/main",
        expectedHead: fixture.docsBase,
        ...overrides,
      },
    });

    writeFixtureFile(
      fixture.docsRepository,
      metadataPath,
      versionMetadata("v0.21", codeCommit),
    );
    let captured = await captureOrThrow(fixture, fixture.docsRepository, [metadataPath]);
    const alternateTagInput = {
      ...makeSpecification(captured.fingerprint),
      tagName: "v0.21",
    };
    setRepositoryInput(fixture, [alternateTagInput]);
    expect(await prepareMutation(fixture.input)).toMatchObject({
      ok: false,
      code: "USAGE_ERROR",
      details: { effect: "none" },
    });

    writeFixtureFile(
      fixture.docsRepository,
      metadataPath,
      versionMetadata("v0.21", codeCommit, "v9.9"),
    );
    captured = await captureOrThrow(fixture, fixture.docsRepository, [metadataPath]);
    setRepositoryInput(fixture, [makeSpecification(captured.fingerprint)]);
    expect(await prepareMutation(fixture.input)).toMatchObject({
      ok: false,
      code: "SOURCE_INVALID",
      details: { effect: "none" },
    });

    writeFixtureFile(
      fixture.docsRepository,
      metadataPath,
      versionMetadata("v0.21", codeCommit),
    );
    captured = await captureOrThrow(fixture, fixture.docsRepository, [metadataPath]);
    setRepositoryInput(fixture, [
      makeSpecification(captured.fingerprint, { expectedCodeCommit: null }),
    ]);
    expect(await prepareMutation(fixture.input)).toMatchObject({
      ok: false,
      code: "STALE_INPUT",
      details: { effect: "none" },
    });

    captured = await captureOrThrow(fixture, fixture.docsRepository, [metadataPath]);
    setRepositoryInput(fixture, [
      makeSpecification(captured.fingerprint, {
        expectedHead: "0".repeat(40),
      }),
    ]);
    expect(await prepareMutation(fixture.input)).toMatchObject({
      ok: false,
      code: "STALE_INPUT",
      details: { effect: "none" },
    });

    fixtureGit(fixture.docsRepository, ["tag", "v0.21", fixture.docsBase]);
    captured = await captureOrThrow(fixture, fixture.docsRepository, [metadataPath]);
    setRepositoryInput(fixture, [makeSpecification(captured.fingerprint)]);
    expect(await prepareMutation(fixture.input)).toMatchObject({
      ok: false,
      code: "MUTATION_CONFLICT",
      details: { effect: "none" },
    });
    expect(gitHead(fixture.docsRepository)).toBe(fixture.docsBase);
    expect(fixtureGitText(fixture.docsRepository, ["rev-parse", "refs/tags/v0.21"]))
      .toBe(fixture.docsBase);
  }, 60_000);

  it("blocks a different mutationId while an earlier mutation for the same project is unresolved", async () => {
    const pending = makeTransactionFixture([
      [
        {
          path: "pending.bin",
          before: Buffer.from("pending-before", "utf8"),
          action: "write",
          bytes: Buffer.from("pending-after", "utf8"),
        },
      ],
    ]);
    const crash = runChild(pending, "crash");
    expect(crash.error).toBeUndefined();
    expect(crash.status, String(crash.stderr)).toBe(CRASH_EXIT);
    expect(fs.readFileSync(pending.target("pending.bin"), "utf8")).toBe(
      "pending-after",
    );

    const next = makeTransactionFixture(
      [
        [
          {
            path: "next.bin",
            before: null,
            action: "write",
            bytes: Buffer.from("must-not-be-written", "utf8"),
          },
        ],
      ],
      {
        root: pending.root,
        recoveryRoot: pending.recoveryRoot,
        mutationId: `${pending.input.mutationId}-next`,
      },
    );
    const planned = await prepareMutation(next.input);
    if (planned.ok) {
      expect(await executePlan(next, planned.data)).toMatchObject({
        ok: false,
        code: "RECOVERY_PENDING",
        details: { effect: "partial" },
      });
    } else {
      expect(planned).toMatchObject({
        ok: false,
        code: "RECOVERY_PENDING",
        details: { effect: "partial" },
      });
    }
    expect(fs.existsSync(next.target("next.bin"))).toBe(false);
    expect(
      await readMutation({
        project: pending.project,
        recoveryRoot: pending.recoveryRoot,
        mutationId: pending.input.mutationId,
      }),
    ).toMatchObject({
      ok: true,
      data: { state: "executing", canResume: true, canCompensate: true },
    });
  });
});

describe("module_transactions_transaction_tests", () => {
  it("completed-request validates unrelated Git history without observing its live repository", async () => {
    const repository = makeRepositoryFixture({ purpose: "version.merge" });
    const captured = await captureOrThrow(repository, repository.hostRepository, []);
    setRepositoryInput(repository, [{
      id: "query_unrelated_repository", cwd: repository.hostRepository,
      beforeFingerprint: captured.fingerprint, paths: [], action: "commit", message: "unrelated completed history",
    } satisfies RepositoryChange]);
    const repositoryPlan = await prepareMutation(repository.input);
    if (!repositoryPlan.ok) throw new Error(repositoryPlan.error);
    expect(await executePlan(repository, repositoryPlan.data)).toMatchObject({ ok: true, data: { status: "completed" } });
    const matching = makeTransactionFixture([[{
      path: "query/file-only.bin", before: null, action: "write", bytes: Buffer.from("matching original result"),
    }]], { root: repository.root, recoveryRoot: repository.recoveryRoot, purpose: "version.revert" });
    const matchingPlan = await prepareMutation(matching.input);
    if (!matchingPlan.ok) throw new Error(matchingPlan.error);
    expect(await executePlan(matching, matchingPlan.data)).toMatchObject({ ok: true, data: { status: "completed" } });
    gitObservation.calls.length = 0;
    const before = snapshotTreeWithTimes(matching.root);
    const store = snapshotTreeWithTimes(matching.recoveryRoot);
    expect(await readMutation({ project: matching.project, recoveryRoot: matching.recoveryRoot,
      completedRequest: { purpose: matching.purpose, requestFingerprint: matching.input.requestFingerprint } }))
      .toMatchObject({ ok: true, data: { plan: { input: { mutationId: matching.input.mutationId } }, state: "completed" } });
    expect(gitObservation.calls).toEqual([]);
    expect(snapshotTreeWithTimes(matching.root)).toEqual(before);
    expect(snapshotTreeWithTimes(matching.recoveryRoot)).toEqual(store);
  }, 30_000);

  it.each(["success", "second-repository-failure", "external-drift"] as const)(
    "restores finite managed untracked files with real bytes, index protection, and %s", async (scenario) => {
      const fixture = makeRepositoryFixture({ purpose: "version.revert" });
      writeFixtureFile(fixture.hostRepository, fixture.managedTextPath, "later host\n");
      const hostLater = commitFixtureRepository(fixture.hostRepository, "later host");
      writeFixtureFile(fixture.docsRepository, "docs/spec.md", "later docs\n");
      const docsLater = commitFixtureRepository(fixture.docsRepository, "later docs");
      const hostManaged = "managed/new-雪.bin", docsManaged = "managed/new-doc.bin";
      const original = Buffer.from([0, 255, 13, 10, 77]);
      writeFixtureFile(fixture.hostRepository, hostManaged, original);
      writeFixtureFile(fixture.docsRepository, docsManaged, original);
      if (process.platform !== "win32") {
        fs.chmodSync(fixture.target(hostManaged), 0o640);
        fs.chmodSync(path.join(fixture.docsRepository, normalizeRelative(docsManaged)), 0o600);
      }
      const hostMode = fs.statSync(fixture.target(hostManaged)).mode & 0o777;
      const docsMode = fs.statSync(path.join(fixture.docsRepository, normalizeRelative(docsManaged))).mode & 0o777;
      const hostForeign = Buffer.from("unrelated host owner\0"), docsForeign = Buffer.from("unrelated docs owner\0");
      writeFixtureFile(fixture.hostRepository, "unrelated/keep-user.bin", hostForeign);
      writeFixtureFile(fixture.docsRepository, "unrelated/keep-user.bin", docsForeign);
      writeFixtureFile(fixture.hostRepository, "unrelated/staged.txt", "host private stage\n");
      writeFixtureFile(fixture.docsRepository, "unrelated/staged.txt", "docs private stage\n");
      fixtureGit(fixture.hostRepository, ["add", "--", "unrelated/staged.txt"]);
      fixtureGit(fixture.docsRepository, ["add", "--", "unrelated/staged.txt"]);
      const hostStage = gitShowBytes(fixture.hostRepository, ":unrelated/staged.txt");
      const docsStage = gitShowBytes(fixture.docsRepository, ":unrelated/staged.txt");
      const hostPaths = [hostManaged, fixture.managedTextPath], docsPaths = [docsManaged, "docs/spec.md"];
      const hostBefore = await captureOrThrow(fixture, fixture.hostRepository, hostPaths);
      const docsBefore = await captureOrThrow(fixture, fixture.docsRepository, docsPaths);
      const repositories: RepositoryChange[] = [{
        id: "finite_untracked_docs", cwd: fixture.docsRepository, beforeFingerprint: docsBefore.fingerprint,
        paths: docsPaths, action: "restore", targetCommit: fixture.docsBase,
      }, {
        id: "finite_untracked_host", cwd: fixture.hostRepository, beforeFingerprint: hostBefore.fingerprint,
        paths: hostPaths, action: "restore", targetCommit: fixture.hostBase,
      }];
      setRepositoryInput(fixture, repositories);
      const planned = await prepareMutation(fixture.input);
      if (!planned.ok) throw new Error(`${planned.code}: ${planned.error}`);
      const hostIndex = fs.readFileSync(path.join(hostBefore.gitDirectory, "index"));
      const docsIndex = fs.readFileSync(path.join(docsBefore.gitDirectory, "index"));
      const lock = path.join(hostBefore.gitDirectory, "refs", "heads", "main.lock");
      const drift = Buffer.from("third-party managed bytes must survive\n");
      if (scenario === "external-drift") fs.writeFileSync(fixture.target(hostManaged), drift);
      if (scenario === "second-repository-failure") {
        fs.mkdirSync(path.dirname(lock), { recursive: true });
        fs.writeFileSync(lock, "foreign reference lock\n");
      }
      const result = await executePlan(fixture, planned.data);
      if (scenario === "success") {
        expect(result).toMatchObject({ ok: true, data: { status: "completed" } });
        expect(gitHead(fixture.hostRepository)).toBe(fixture.hostBase);
        expect(gitHead(fixture.docsRepository)).toBe(fixture.docsBase);
        expect(fs.existsSync(fixture.target(hostManaged))).toBe(false);
        expect(fs.existsSync(path.join(fixture.docsRepository, normalizeRelative(docsManaged)))).toBe(false);
      } else {
        expect(result).toMatchObject(scenario === "external-drift"
          ? { ok: false, code: "STALE_INPUT", details: { effect: "none" } }
          : { ok: true, data: { status: "rolled-back" } });
        expect(gitHead(fixture.hostRepository)).toBe(hostLater);
        expect(gitHead(fixture.docsRepository)).toBe(docsLater);
        expect(fs.readFileSync(fixture.target(hostManaged))).toEqual(scenario === "external-drift" ? drift : original);
        expect(fs.readFileSync(path.join(fixture.docsRepository, normalizeRelative(docsManaged)))).toEqual(original);
        expect(fs.readFileSync(path.join(hostBefore.gitDirectory, "index"))).toEqual(hostIndex);
        expect(fs.readFileSync(path.join(docsBefore.gitDirectory, "index"))).toEqual(docsIndex);
        if (scenario === "second-repository-failure") {
          expect(fs.readFileSync(lock, "utf8")).toBe("foreign reference lock\n");
          expect(fs.statSync(fixture.target(hostManaged)).mode & 0o777).toBe(hostMode);
          expect(fs.statSync(path.join(fixture.docsRepository, normalizeRelative(docsManaged))).mode & 0o777).toBe(docsMode);
        }
      }
      expect(gitShowBytes(fixture.hostRepository, ":unrelated/staged.txt")).toEqual(hostStage);
      expect(gitShowBytes(fixture.docsRepository, ":unrelated/staged.txt")).toEqual(docsStage);
      expect(fs.readFileSync(fixture.target("unrelated/keep-user.bin"))).toEqual(hostForeign);
      expect(fs.readFileSync(path.join(fixture.docsRepository, "unrelated", "keep-user.bin"))).toEqual(docsForeign);
    }, 90_000,
  );

  it.each([
    "version.create",
    "generation.prepare",
    "project.checkpoint",
    "version.revert.plan",
  ] as const)(
    "writes the first cold and next warm external checkpoint for %s with finite private modes",
    async (purpose) => {
      const home = mkTmp("ait-transaction-home-");
      isolateHome(home);
      expect(snapshotTree(home)).toEqual([]);

      const cold = await makeExternalCheckpointFixture({
        purpose,
        home,
        fileName: `${purpose.replaceAll(".", "-")}/cold.bin`,
      });
      expect(snapshotTree(home)).toEqual([]);
      expect(fs.existsSync(cold.roots.checkpointRoot)).toBe(false);
      expect(fs.existsSync(cold.roots.recoveryRoot)).toBe(false);
      const coldPlan = await prepareMutation(cold.fixture.input);
      expect(coldPlan.ok, JSON.stringify(coldPlan)).toBe(true);
      if (!coldPlan.ok) throw new Error(coldPlan.error);
      expect(coldPlan.data.input.fileSets[0]?.scope).toMatchObject({
        root: path.resolve(home),
        directoryMode: 0o700,
      });
      expect(coldPlan.data.fileExecutions[0]?.recovery.files[0]).toMatchObject({
        path: cold.relativePath,
        before: { state: "absent" },
        afterMode: 0o600,
      });
      expect(snapshotTree(home)).toEqual([]);

      const coldResult = await executePlan(cold.fixture, coldPlan.data);
      expect(coldResult).toMatchObject({
        ok: true,
        data: {
          status: "completed",
          changed: [cold.target],
          repositories: [],
        },
      });
      expect(fs.readFileSync(cold.target)).toEqual(cold.bytes);
      expect(fs.existsSync(cold.roots.recoveryRoot)).toBe(true);
      if (process.platform !== "win32") {
        expect(fs.statSync(cold.target).mode & 0o777).toBe(0o600);
        expect(fs.statSync(path.dirname(cold.target)).mode & 0o777).toBe(0o700);
      }

      const warm = await makeExternalCheckpointFixture({
        purpose,
        home,
        root: cold.fixture.root,
        scopeRoot: cold.roots.checkpointRoot,
        fileName: `${purpose.replaceAll(".", "-")}/warm.bin`,
      });
      expect(warm.roots).toEqual(cold.roots);
      const warmPlan = await prepareMutation(warm.fixture.input);
      expect(warmPlan.ok, JSON.stringify(warmPlan)).toBe(true);
      if (!warmPlan.ok) throw new Error(warmPlan.error);
      expect(warmPlan.data.input.fileSets[0]?.scope.root).toBe(
        cold.roots.checkpointRoot,
      );
      const warmResult = await executePlan(warm.fixture, warmPlan.data);
      expect(warmResult).toMatchObject({
        ok: true,
        data: {
          status: "completed",
          changed: [warm.target],
          repositories: [],
        },
      });
      expect(fs.readFileSync(warm.target)).toEqual(warm.bytes);
      expect(fs.readFileSync(cold.target)).toEqual(cold.bytes);
      expect(fs.existsSync(path.join(home, ".ait"))).toBe(true);
    },
    60_000,
  );

  it("replays the immutable cold home-scoped Plan after checkpointRoot exists without replanning or changing its anchor", async () => {
    const home = mkTmp("ait-transaction-anchor-");
    isolateHome(home);
    const cold = await makeExternalCheckpointFixture({
      purpose: "project.checkpoint",
      home,
      fileName: "anchor/completed.bin",
    });
    const planned = await prepareMutation(cold.fixture.input);
    if (!planned.ok) throw new Error(planned.error);
    expect(planned.data.input.fileSets[0]?.scope.root).toBe(path.resolve(home));
    expect(await executePlan(cold.fixture, planned.data)).toMatchObject({
      ok: true,
      data: { status: "completed", replayed: false },
    });
    expect(fs.existsSync(cold.roots.checkpointRoot)).toBe(true);
    const persisted = await readMutation({
      project: cold.fixture.project,
      mutationId: cold.fixture.input.mutationId,
    });
    expect(persisted).toMatchObject({
      ok: true,
      data: {
        state: "completed",
        plan: { input: { fileSets: [{ scope: { root: path.resolve(home) } }] } },
      },
    });
    if (!persisted.ok || persisted.data === null) {
      throw new Error("cold checkpoint Plan was not durable");
    }
    const planBytes = fs.readFileSync(
      path.join(
        persisted.data.plan.storage.directory,
        persisted.data.plan.storage.planFile,
      ),
    );
    const replay = await executePlan(cold.fixture, persisted.data.plan, {
      recovery: "resume",
    });
    expect(replay.ok, JSON.stringify(replay)).toBe(true);
    if (!replay.ok) throw new Error(`${replay.code}: ${replay.error}`);
    expect(replay.data).toMatchObject({ status: "completed", replayed: true });
    expect(fs.readFileSync(cold.target)).toEqual(cold.bytes);
    expect(
      fs.readFileSync(
        path.join(
          persisted.data.plan.storage.directory,
          persisted.data.plan.storage.planFile,
        ),
      ),
    ).toEqual(planBytes);
  }, 60_000);

  it.each(["resume", "compensate"] as const)(
    "uses the same durable cold checkpoint Plan in a fresh process after rename: %s",
    async (recoveryMode) => {
      const home = mkTmp(`ait-transaction-cold-${recoveryMode}-`);
      isolateHome(home);
      const checkpoint = await makeExternalCheckpointFixture({
        purpose: "generation.prepare",
        home,
        fileName: `fresh/${recoveryMode}.bin`,
      });
      const crash = runChild(checkpoint.fixture, "crash");
      expect(crash.error).toBeUndefined();
      expect(crash.status, `${String(crash.stderr)}\n${String(crash.stdout)}`).toBe(
        CRASH_EXIT,
      );
      expect(crash.stdout).toBe("");
      expect(fs.readFileSync(checkpoint.target)).toEqual(checkpoint.bytes);

      const recovered = parseChildResult(
        runChild(checkpoint.fixture, recoveryMode, {
          rejectBusinessRename: recoveryMode === "resume",
        }),
      );
      expect(recovered.before).toMatchObject({
        ok: true,
        data: {
          state: "executing",
          canResume: true,
          canCompensate: true,
        },
      });
      expect(recovered.result.ok, JSON.stringify(recovered.result)).toBe(true);
      if (!recovered.result.ok) {
        throw new Error(`${recovered.result.code}: ${recovered.result.error}`);
      }
      expect(recovered.result.data).toMatchObject({
        status: recoveryMode === "resume" ? "completed" : "rolled-back",
        replayed: false,
      });
      expect(fs.existsSync(checkpoint.target)).toBe(recoveryMode === "resume");
      if (recoveryMode === "resume") {
        expect(fs.readFileSync(checkpoint.target)).toEqual(checkpoint.bytes);
      }
      expect(fs.existsSync(path.join(home, ".ait"))).toBe(true);
      expect(fs.existsSync(checkpoint.roots.recoveryRoot)).toBe(true);
    },
    60_000,
  );

  it("preserves third-party checkpoint bytes as partial during fresh-process compensation of the original warm Plan", async () => {
    const home = mkTmp("ait-transaction-checkpoint-foreign-");
    isolateHome(home);
    const cold = await makeExternalCheckpointFixture({
      purpose: "project.checkpoint",
      home,
      fileName: "foreign/cold.bin",
    });
    const coldPlan = await prepareMutation(cold.fixture.input);
    if (!coldPlan.ok) throw new Error(coldPlan.error);
    expect(await executePlan(cold.fixture, coldPlan.data)).toMatchObject({
      ok: true,
      data: { status: "completed" },
    });

    const warm = await makeExternalCheckpointFixture({
      purpose: "project.checkpoint",
      home,
      root: cold.fixture.root,
      scopeRoot: cold.roots.checkpointRoot,
      fileName: "foreign/warm.bin",
    });
    const crash = runChild(warm.fixture, "crash");
    expect(crash.error).toBeUndefined();
    expect(crash.status, `${String(crash.stderr)}\n${String(crash.stdout)}`).toBe(
      CRASH_EXIT,
    );
    const foreign = Buffer.from("third-party-checkpoint-owner\n", "utf8");
    fs.writeFileSync(warm.target, foreign);
    const compensated = parseChildResult(runChild(warm.fixture, "compensate"));
    expect(compensated.result).toMatchObject({
      ok: true,
      data: {
        status: "partial",
        recoveryId: expect.stringMatching(/^mu-[0-9a-f]{64}$/),
      },
    });
    expect(fs.readFileSync(warm.target)).toEqual(foreign);
    expect(compensated.after).toMatchObject({
      ok: true,
      data: { state: "partial", canResume: false, canCompensate: false },
    });
  }, 60_000);

  it("runs version.commit through prepare, execute, durable read, and resume replay", async () => {
    const before = Buffer.from("version-commit-before\r\n\0", "utf8");
    const after = Buffer.from("version-commit-after\n\0", "utf8");
    const fixture = makeTransactionFixture(
      [
        [
          {
            path: "purpose/version-commit.bin",
            before,
            action: "write",
            bytes: after,
            mode: 0o640,
          },
        ],
      ],
      { purpose: "version.commit" },
    );

    const planned = await prepareMutation(fixture.input);
    if (!planned.ok) throw new Error(planned.error);
    expect(planned.data.input.intent.purpose).toBe("version.commit");
    expect(
      planned.data.fileExecutions.every(
        (execution) => execution.recovery.intent.purpose === "version.commit",
      ),
    ).toBe(true);
    expect(
      planned.data.executionUses.every((use) => use.purpose === "version.commit"),
    ).toBe(true);
    expect(snapshotTree(fixture.recoveryRoot)).toEqual([]);

    const executed = await executePlan(fixture, planned.data);
    expect(executed).toMatchObject({
      ok: true,
      data: {
        status: "completed",
        replayed: false,
        changed: [fixture.target("purpose/version-commit.bin")],
        recoveryId: planned.data.storage.recoveryId,
      },
    });
    expect(fs.readFileSync(fixture.target("purpose/version-commit.bin"))).toEqual(after);

    const durable = await readMutation({
      project: fixture.project,
      recoveryRoot: fixture.recoveryRoot,
      mutationId: fixture.input.mutationId,
    });
    expect(durable).toMatchObject({
      ok: true,
      data: {
        state: "completed",
        canResume: false,
        canCompensate: false,
        plan: {
          fingerprint: planned.data.fingerprint,
          input: { intent: { purpose: "version.commit" } },
          fileExecutions: [
            { recovery: { intent: { purpose: "version.commit" } } },
          ],
        },
        outcome: { status: "completed", replayed: false },
      },
    });
    if (!durable.ok || durable.data === null) {
      throw new Error("version.commit durable record was not readable");
    }

    const planPath = path.join(
      durable.data.plan.storage.directory,
      durable.data.plan.storage.planFile,
    );
    const planBytesBeforeReplay = fs.readFileSync(planPath);
    const storeBeforeReplay = snapshotTree(fixture.recoveryRoot);
    const replayed = await executePlan(fixture, durable.data.plan, {
      recovery: "resume",
    });
    expect(replayed).toMatchObject({
      ok: true,
      data: {
        status: "completed",
        replayed: true,
        changed: [fixture.target("purpose/version-commit.bin")],
        recoveryId: planned.data.storage.recoveryId,
      },
    });
    expect(fs.readFileSync(fixture.target("purpose/version-commit.bin"))).toEqual(after);
    expect(fs.readFileSync(planPath)).toEqual(planBytesBeforeReplay);
    expect(snapshotTree(fixture.recoveryRoot)).toEqual(storeBeforeReplay);
  });

  it("runs prepare -> verified operation -> execute -> read for real rewrite/delete/new/empty participants", async () => {
    const rewriteBefore = Buffer.from("rewrite-before\r\n\0", "utf8");
    const rewriteAfter = Buffer.from("rewrite-after\n\0", "utf8");
    const deleteBefore = Buffer.from("delete-before", "utf8");
    const emptyBefore = Buffer.from("become-empty", "utf8");
    const newAfter = Buffer.from("new-file-雪", "utf8");
    const fixture = makeTransactionFixture([
      [
        {
          path: "data/rewrite.bin",
          before: rewriteBefore,
          action: "write",
          bytes: rewriteAfter,
          mode: 0o640,
        },
        {
          path: "data/delete.bin",
          before: deleteBefore,
          action: "delete",
        },
        {
          path: "data/new.bin",
          before: null,
          action: "write",
          bytes: newAfter,
        },
        {
          path: "data/empty.bin",
          before: emptyBefore,
          action: "write",
          bytes: Buffer.alloc(0),
        },
      ],
    ]);
    const originalMode =
      fs.statSync(fixture.target("data/rewrite.bin")).mode & 0o7777;

    const planned = await prepareMutation(fixture.input);
    if (!planned.ok) throw new Error(planned.error);
    const outcome = await executePlan(fixture, planned.data);
    const expectedChanged = [
      "data/rewrite.bin",
      "data/delete.bin",
      "data/new.bin",
      "data/empty.bin",
    ].map((relative) => fixture.target(relative));
    expect(outcome).toMatchObject({
      ok: true,
      data: {
        mutationId: fixture.input.mutationId,
        status: "completed",
        changed: expectedChanged,
        repositories: [],
        recoveryId: planned.data.storage.recoveryId,
        replayed: false,
        issues: [],
      },
    });
    expect(fs.readFileSync(fixture.target("data/rewrite.bin"))).toEqual(rewriteAfter);
    expect(fs.existsSync(fixture.target("data/delete.bin"))).toBe(false);
    expect(fs.readFileSync(fixture.target("data/new.bin"))).toEqual(newAfter);
    expect(fs.readFileSync(fixture.target("data/empty.bin"))).toHaveLength(0);
    if (process.platform !== "win32") {
      expect(fs.statSync(fixture.target("data/rewrite.bin")).mode & 0o7777)
        .toBe(originalMode);
    }

    const byMutation = await readMutation({
      project: fixture.project,
      recoveryRoot: fixture.recoveryRoot,
      mutationId: fixture.input.mutationId,
    });
    const byRecovery = await readMutation({
      project: fixture.project,
      recoveryRoot: fixture.recoveryRoot,
      recoveryId: planned.data.storage.recoveryId,
    });
    expect(byMutation).toMatchObject({
      ok: true,
      data: {
        state: "completed",
        canResume: false,
        canCompensate: false,
        outcome: { status: "completed", changed: expectedChanged },
        plan: {
          fingerprint: planned.data.fingerprint,
          storage: { recoveryId: planned.data.storage.recoveryId },
        },
      },
    });
    expect(byRecovery).toEqual(byMutation);
    if (byMutation.ok && byMutation.data !== null) {
      const persistedChange = byMutation.data.plan.input.fileSets[0]?.changes[0];
      expect(persistedChange?.action).toBe("write");
      if (persistedChange?.action === "write") {
        expect(Buffer.from(persistedChange.bytes)).toEqual(rewriteAfter);
      }
      expect(
        path.relative(fixture.root, byMutation.data.plan.storage.directory),
      ).toMatch(/^\.\./);
    }
  });

  it("restores docs first, rereads the restored code_result binding, then restores code while preserving unrelated state", async () => {
    const fixture = makeRepositoryFixture({ purpose: "version.revert" });
    const hostA = fixture.hostBase;
    const docsA = fixture.docsBase;

    writeFixtureFile(fixture.hostRepository, fixture.managedTextPath, "host-b\n");
    writeFixtureFile(
      fixture.hostRepository,
      fixture.managedBinaryPath,
      Buffer.from([0x00, 0x42, 0xff]),
    );
    const hostB = commitFixtureRepository(fixture.hostRepository, "host b");
    writeFixtureFile(
      fixture.docsRepository,
      fixture.metadataPath,
      versionMetadata("v0.20", hostB),
    );
    writeFixtureFile(fixture.docsRepository, "docs/spec.md", "spec-b\n");
    commitFixtureRepository(fixture.docsRepository, "docs b");

    writeFixtureFile(fixture.hostRepository, fixture.managedTextPath, "host-c\n");
    writeFixtureFile(
      fixture.hostRepository,
      fixture.managedBinaryPath,
      Buffer.from([0x00, 0x43, 0xfe]),
    );
    const hostC = commitFixtureRepository(fixture.hostRepository, "host c");
    writeFixtureFile(
      fixture.docsRepository,
      fixture.metadataPath,
      versionMetadata("v0.20", hostC),
    );
    writeFixtureFile(fixture.docsRepository, "docs/spec.md", "spec-c\n");
    const docsC = commitFixtureRepository(fixture.docsRepository, "docs c");

    const hostStaged = Buffer.from("host-user-staged\n", "utf8");
    const docsStaged = Buffer.from("docs-user-staged\n", "utf8");
    const hostDirty = Buffer.from("host-user-worktree\n", "utf8");
    const docsDirty = Buffer.from("docs-user-worktree\n", "utf8");
    writeFixtureFile(fixture.hostRepository, "unrelated/staged.txt", hostStaged);
    fixtureGit(fixture.hostRepository, ["add", "--", "unrelated/staged.txt"]);
    writeFixtureFile(fixture.docsRepository, "unrelated/staged.txt", docsStaged);
    fixtureGit(fixture.docsRepository, ["add", "--", "unrelated/staged.txt"]);
    writeFixtureFile(fixture.hostRepository, "unrelated/worktree.txt", hostDirty);
    writeFixtureFile(fixture.docsRepository, "unrelated/worktree.txt", docsDirty);
    writeFixtureFile(fixture.hostRepository, "unrelated/keep-host.bin", Buffer.from([1, 0, 2]));
    writeFixtureFile(fixture.docsRepository, "unrelated/keep-docs.bin", Buffer.from([3, 0, 4]));

    const docsBefore = await captureOrThrow(fixture, fixture.docsRepository, [
      fixture.metadataPath,
      "docs/spec.md",
    ]);
    const hostBefore = await captureOrThrow(fixture, fixture.hostRepository, [
      fixture.managedTextPath,
      fixture.managedBinaryPath,
    ]);
    const docsRestoreId = "restore_docs_step_01";
    const repositories: RepositoryChange[] = [
      {
        id: docsRestoreId,
        cwd: fixture.docsRepository,
        beforeFingerprint: docsBefore.fingerprint,
        paths: [fixture.metadataPath, "docs/spec.md"],
        action: "restore",
        targetCommit: docsA,
      },
      {
        id: "restore_code_step_02",
        cwd: fixture.hostRepository,
        beforeFingerprint: hostBefore.fingerprint,
        paths: [fixture.managedTextPath, fixture.managedBinaryPath],
        action: "restore-bound-code",
        bindingSource: {
          afterStep: docsRestoreId,
          docsDirectory: fixture.docsRepository,
          version: "v0.20",
          metadataPath: fixture.metadataPath,
          docsCommit: docsA,
          expectedCodeCommit: hostA,
        },
      },
    ];
    setRepositoryInput(fixture, repositories);
    const planned = await prepareMutation(fixture.input);
    if (!planned.ok) throw new Error(`${planned.code}: ${planned.error}`);
    gitObservation.calls.length = 0;
    const result = await executePlan(fixture, planned.data);
    expect(result.ok, JSON.stringify(result)).toBe(true);
    if (!result.ok) throw new Error(result.error);
    expect(result.data.status, JSON.stringify(result.data)).toBe("completed");
    expect(result.data).toMatchObject({
      status: "completed",
      repositories: [
        { stepId: docsRestoreId, commit: docsA, restored: true },
        { stepId: "restore_code_step_02", commit: hostA, restored: true },
      ],
    });
    expect(gitHead(fixture.docsRepository)).toBe(docsA);
    expect(gitHead(fixture.hostRepository)).toBe(hostA);
    expect(fs.readFileSync(fixture.target(fixture.managedTextPath), "utf8")).toBe(
      "host-a\n",
    );
    expect(fs.readFileSync(fixture.target(fixture.managedBinaryPath))).toEqual(
      Buffer.from([0x00, 0xff, 0x5b, 0x50, 0x52, 0x44, 0x5d, 0x0a]),
    );
    expect(
      fs.readFileSync(path.join(fixture.docsRepository, "docs", "spec.md"), "utf8"),
    ).toBe("spec-a\n");
    expect(
      fs.readFileSync(
        path.join(fixture.docsRepository, normalizeRelative(fixture.metadataPath)),
        "utf8",
      ),
    ).toBe(versionMetadata("v0.20", hostA));
    expect(gitShowBytes(fixture.hostRepository, ":unrelated/staged.txt")).toEqual(
      hostStaged,
    );
    expect(gitShowBytes(fixture.docsRepository, ":unrelated/staged.txt")).toEqual(
      docsStaged,
    );
    expect(fs.readFileSync(fixture.target("unrelated/worktree.txt"))).toEqual(
      hostDirty,
    );
    expect(
      fs.readFileSync(path.join(fixture.docsRepository, "unrelated", "worktree.txt")),
    ).toEqual(docsDirty);
    expect(fs.readFileSync(fixture.target("unrelated/keep-host.bin"))).toEqual(
      Buffer.from([1, 0, 2]),
    );
    expect(
      fs.readFileSync(path.join(fixture.docsRepository, "unrelated", "keep-docs.bin")),
    ).toEqual(Buffer.from([3, 0, 4]));

    const docsRefIndex = gitObservation.calls.findIndex(
      (call) =>
        call.cwd === fixture.docsRepository &&
        call.args.includes("update-ref") &&
        call.input?.includes(docsA) === true,
    );
    const bindingRereadIndex = gitObservation.calls.findIndex(
      (call, index) =>
        index > docsRefIndex &&
        call.cwd === fixture.docsRepository &&
        call.args.includes("rev-parse") &&
        call.args.includes("HEAD"),
    );
    const hostRestoreIndex = gitObservation.calls.findIndex(
      (call, index) =>
        index > bindingRereadIndex &&
        call.cwd === fixture.hostRepository &&
        (call.args.includes("restore") || call.args.includes("update-ref")),
    );
    expect(docsRefIndex).toBeGreaterThanOrEqual(0);
    expect(bindingRereadIndex).toBeGreaterThan(docsRefIndex);
    expect(hostRestoreIndex).toBeGreaterThan(bindingRereadIndex);
    expect(docsC).not.toBe(docsA);
  }, 60_000);

  it("rereads restored metadata before code restore and preserves an unknown external binding change as partial", async () => {
    const fixture = makeRepositoryFixture({ purpose: "version.revert" });
    const hostA = fixture.hostBase;
    const docsA = fixture.docsBase;
    writeFixtureFile(fixture.hostRepository, fixture.managedTextPath, "host-b\n");
    const hostB = commitFixtureRepository(fixture.hostRepository, "host b");
    writeFixtureFile(
      fixture.docsRepository,
      fixture.metadataPath,
      versionMetadata("v0.20", hostB),
    );
    writeFixtureFile(fixture.docsRepository, "docs/spec.md", "spec-b\n");
    commitFixtureRepository(fixture.docsRepository, "docs b");
    const docsBefore = await captureOrThrow(fixture, fixture.docsRepository, [
      fixture.metadataPath,
      "docs/spec.md",
    ]);
    const hostBefore = await captureOrThrow(fixture, fixture.hostRepository, [
      fixture.managedTextPath,
    ]);
    const docsStep = "runtime_binding_docs";
    setRepositoryInput(fixture, [
      {
        id: docsStep,
        cwd: fixture.docsRepository,
        beforeFingerprint: docsBefore.fingerprint,
        paths: [fixture.metadataPath, "docs/spec.md"],
        action: "restore",
        targetCommit: docsA,
      } satisfies RepositoryChange,
      {
        id: "runtime_binding_code",
        cwd: fixture.hostRepository,
        beforeFingerprint: hostBefore.fingerprint,
        paths: [fixture.managedTextPath],
        action: "restore-bound-code",
        bindingSource: {
          afterStep: docsStep,
          docsDirectory: fixture.docsRepository,
          version: "v0.20",
          metadataPath: fixture.metadataPath,
          docsCommit: docsA,
          expectedCodeCommit: hostA,
        },
      } satisfies RepositoryChange,
    ]);
    const planned = await prepareMutation(fixture.input);
    if (!planned.ok) throw new Error(`${planned.code}: ${planned.error}`);
    const externalMetadata = Buffer.from(
      versionMetadata("v0.20", hostB),
      "utf8",
    );
    const metadataAbsolute = path.join(
      fixture.docsRepository,
      normalizeRelative(fixture.metadataPath),
    );
    let docsApplied = false;
    let externalChangeInjected = false;
    gitObservation.afterCall = (call) => {
      if (
        call.cwd === fixture.docsRepository &&
        call.args.includes("update-ref") &&
        call.input?.includes(docsA) === true
      ) {
        docsApplied = true;
      }
    };
    gitObservation.beforeCall = (call) => {
      if (
        docsApplied &&
        !externalChangeInjected &&
        call.cwd === fixture.hostRepository &&
        call.args.includes("rev-parse") &&
        call.args.includes("--show-toplevel")
      ) {
        fs.writeFileSync(metadataAbsolute, externalMetadata);
        externalChangeInjected = true;
      }
    };

    const result = await executePlan(fixture, planned.data);
    gitObservation.beforeCall = undefined;
    gitObservation.afterCall = undefined;
    expect(externalChangeInjected).toBe(true);
    expect(result.ok, JSON.stringify(result)).toBe(true);
    if (!result.ok) throw new Error(result.error);
    expect(result.data.status).toBe("partial");
    expect(result.data.recoveryId).toBe(planned.data.storage.recoveryId);
    expect(result.data.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "STALE_INPUT", severity: "block" }),
      ]),
    );
    expect(fs.readFileSync(metadataAbsolute)).toEqual(externalMetadata);
    expect(gitHead(fixture.hostRepository)).toBe(hostB);
    expect(
      await readMutation({
        project: fixture.project,
        recoveryRoot: fixture.recoveryRoot,
        mutationId: fixture.input.mutationId,
      }),
    ).toMatchObject({
      ok: true,
      data: { state: "partial", canResume: false, canCompensate: false },
    });
  }, 60_000);

  it("compensates the first repository after a genuine second-repository ref-lock failure", async () => {
    const fixture = makeRepositoryFixture({ purpose: "version.confirm" });
    const hostAfter = Buffer.from("host-transaction-after\n", "utf8");
    const docsAfter = Buffer.from("docs-transaction-after\n", "utf8");
    writeFixtureFile(fixture.hostRepository, fixture.managedTextPath, hostAfter);
    writeFixtureFile(fixture.docsRepository, "docs/spec.md", docsAfter);
    const hostBefore = await captureOrThrow(fixture, fixture.hostRepository, [
      fixture.managedTextPath,
    ]);
    const docsBefore = await captureOrThrow(fixture, fixture.docsRepository, [
      "docs/spec.md",
    ]);
    setRepositoryInput(fixture, [
      {
        id: "first_repository_commit",
        cwd: fixture.hostRepository,
        beforeFingerprint: hostBefore.fingerprint,
        paths: [fixture.managedTextPath],
        action: "commit",
        message: "first repository",
      } satisfies RepositoryChange,
      {
        id: "second_repository_commit",
        cwd: fixture.docsRepository,
        beforeFingerprint: docsBefore.fingerprint,
        paths: ["docs/spec.md"],
        action: "commit",
        message: "second repository",
      } satisfies RepositoryChange,
    ]);
    const planned = await prepareMutation(fixture.input);
    if (!planned.ok) throw new Error(`${planned.code}: ${planned.error}`);
    const docsGitDirectory = fixtureGitText(fixture.docsRepository, [
      "rev-parse",
      "--absolute-git-dir",
    ]);
    const lockPath = path.join(docsGitDirectory, "refs", "heads", "main.lock");
    let injected = false;
    gitObservation.calls.length = 0;
    gitObservation.beforeCall = (call) => {
      if (
        !injected &&
        call.cwd === fixture.docsRepository &&
        call.args.includes("update-ref")
      ) {
        fs.mkdirSync(path.dirname(lockPath), { recursive: true });
        fs.writeFileSync(lockPath, "foreign ref lock", "utf8");
        injected = true;
      }
    };
    gitObservation.afterCall = (call) => {
      if (
        injected &&
        call.cwd === fixture.docsRepository &&
        call.args.includes("update-ref")
      ) {
        fs.rmSync(lockPath, { force: true });
      }
    };

    const result = await executePlan(fixture, planned.data);
    gitObservation.beforeCall = undefined;
    gitObservation.afterCall = undefined;
    expect(injected, JSON.stringify(result)).toBe(true);
    expect(result.ok, JSON.stringify(result)).toBe(true);
    if (!result.ok) throw new Error(result.error);
    expect(result.data).toMatchObject({
      status: "rolled-back",
      changed: [],
      recoveryId: planned.data.storage.recoveryId,
    });
    expect(result.data.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "GIT_FAILED",
          severity: "block",
        }),
      ]),
    );
    expect(gitHead(fixture.hostRepository)).toBe(fixture.hostBase);
    expect(gitHead(fixture.docsRepository)).toBe(fixture.docsBase);
    expect(fs.readFileSync(fixture.target(fixture.managedTextPath))).toEqual(
      hostAfter,
    );
    expect(
      fs.readFileSync(path.join(fixture.docsRepository, "docs", "spec.md")),
    ).toEqual(docsAfter);
    expect(fs.existsSync(lockPath)).toBe(false);
    const failedRefUpdate = gitObservation.calls.find(
      (call) =>
        call.cwd === fixture.docsRepository &&
        call.args.includes("update-ref") &&
        call.status !== 0,
    );
    expect(failedRefUpdate).toBeDefined();
  }, 60_000);

  it.each(["resume", "compensate"] as const)(
    "recovers in a fresh process after genuine death immediately after rename: %s",
    async (recoveryMode) => {
      const before = Buffer.from(`before-${recoveryMode}`, "utf8");
      const after = Buffer.from(`after-${recoveryMode}`, "utf8");
      const fixture = makeTransactionFixture([
        [
          {
            path: `crash-${recoveryMode}.bin`,
            before,
            action: "write",
            bytes: after,
            mode: 0o640,
          },
        ],
      ]);
      const originalMode =
        fs.statSync(fixture.target(`crash-${recoveryMode}.bin`)).mode & 0o7777;

      const crash = runChild(fixture, "crash");
      expect(crash.error).toBeUndefined();
      expect(crash.status, String(crash.stderr)).toBe(CRASH_EXIT);
      expect(crash.stdout).toBe("");
      expect(fs.readFileSync(fixture.target(`crash-${recoveryMode}.bin`))).toEqual(
        after,
      );

      const recoveredChild = runChild(fixture, recoveryMode, {
        rejectBusinessRename: recoveryMode === "resume",
      });
      const recovered = parseChildResult(recoveredChild);
      expect(recovered.before).toMatchObject({
        ok: true,
        data: {
          state: "executing",
          canResume: true,
          canCompensate: true,
          outcome: null,
        },
      });
      expect(recovered.result).toMatchObject({
        ok: true,
        data: {
          status: recoveryMode === "resume" ? "completed" : "rolled-back",
          recoveryId: expect.stringMatching(/^mu-[0-9a-f]{64}$/),
          replayed: false,
        },
      });
      expect(recovered.after).toMatchObject({
        ok: true,
        data: {
          state: recoveryMode === "resume" ? "completed" : "rolled-back",
          canResume: recoveryMode === "compensate",
          canCompensate: false,
        },
      });
      expect(fs.readFileSync(fixture.target(`crash-${recoveryMode}.bin`))).toEqual(
        recoveryMode === "resume" ? after : before,
      );
      if (process.platform !== "win32") {
        expect(
          fs.statSync(fixture.target(`crash-${recoveryMode}.bin`)).mode & 0o7777,
        ).toBe(originalMode);
      }
    },
  );

  it("resumes and replays in fresh processes after death between a real Git ref effect and its journal update", async () => {
    const fixture = await makeRepositoryCrashFixture("resume");
    const beforeHead = fixture.hostBase;
    const crash = runChild(fixture, "repository-crash");
    expect(crash.error).toBeUndefined();
    expect(crash.status, `${String(crash.stderr)}\n${String(crash.stdout)}`).toBe(
      CRASH_EXIT,
    );
    expect(crash.stdout).toBe("");
    const effectHead = gitHead(fixture.hostRepository);
    expect(effectHead).not.toBe(beforeHead);
    expect(
      await readMutation({
        project: fixture.project,
        recoveryRoot: fixture.recoveryRoot,
        mutationId: fixture.input.mutationId,
      }),
    ).toMatchObject({
      ok: true,
      data: {
        state: "executing",
        canResume: true,
        canCompensate: true,
        outcome: null,
      },
    });

    const resumed = parseChildResult(runChild(fixture, "resume"));
    expect(resumed.before).toMatchObject({
      ok: true,
      data: { state: "executing", canResume: true, canCompensate: true },
    });
    expect(resumed.result).toMatchObject({
      ok: true,
      data: {
        status: "completed",
        replayed: false,
        repositories: [{ commit: effectHead, restored: false }],
      },
    });
    expect(resumed.after).toMatchObject({
      ok: true,
      data: { state: "completed", canResume: false, canCompensate: false },
    });
    expect(gitHead(fixture.hostRepository)).toBe(effectHead);

    const replayed = parseChildResult(runChild(fixture, "resume"));
    expect(replayed.before).toMatchObject({
      ok: true,
      data: { state: "completed", canResume: false, canCompensate: false },
    });
    expect(replayed.result).toMatchObject({
      ok: true,
      data: { status: "completed", replayed: true },
    });
    expect(replayed.after).toMatchObject({
      ok: true,
      data: { state: "completed", canResume: false, canCompensate: false },
    });
    expect(gitHead(fixture.hostRepository)).toBe(effectHead);
  }, 60_000);

  it("compensates a crash-observed Git effect, but preserves a foreign ref as partial", async () => {
    const compensatedFixture = await makeRepositoryCrashFixture("compensate");
    const compensatedCrash = runChild(compensatedFixture, "repository-crash");
    expect(compensatedCrash.error).toBeUndefined();
    expect(
      compensatedCrash.status,
      `${String(compensatedCrash.stderr)}\n${String(compensatedCrash.stdout)}`,
    ).toBe(CRASH_EXIT);
    expect(gitHead(compensatedFixture.hostRepository)).not.toBe(
      compensatedFixture.hostBase,
    );
    const compensated = parseChildResult(
      runChild(compensatedFixture, "compensate"),
    );
    expect(compensated.result).toMatchObject({
      ok: true,
      data: {
        status: "rolled-back",
        changed: [],
        replayed: false,
      },
    });
    expect(gitHead(compensatedFixture.hostRepository)).toBe(
      compensatedFixture.hostBase,
    );
    expect(
      fs.readFileSync(
        compensatedFixture.target(compensatedFixture.managedTextPath),
        "utf8",
      ),
    ).toBe("repository-crash-after-compensate\n");

    const foreignFixture = await makeRepositoryCrashFixture("foreign");
    const foreignCrash = runChild(foreignFixture, "repository-crash");
    expect(foreignCrash.error).toBeUndefined();
    expect(
      foreignCrash.status,
      `${String(foreignCrash.stderr)}\n${String(foreignCrash.stdout)}`,
    ).toBe(CRASH_EXIT);
    const plannedHead = gitHead(foreignFixture.hostRepository);
    const foreignHead = fixtureGitText(
      foreignFixture.hostRepository,
      ["commit-tree", "HEAD^{tree}", "-p", "HEAD"],
      { input: "foreign owner\n" },
    );
    fixtureGit(foreignFixture.hostRepository, [
      "update-ref",
      "refs/heads/main",
      foreignHead,
      plannedHead,
    ]);
    const partial = parseChildResult(runChild(foreignFixture, "compensate"));
    expect(partial.result).toMatchObject({
      ok: true,
      data: {
        status: "partial",
        recoveryId: expect.stringMatching(/^mu-[0-9a-f]{64}$/),
      },
    });
    expect(gitHead(foreignFixture.hostRepository)).toBe(foreignHead);
    expect(partial.after).toMatchObject({
      ok: true,
      data: { state: "partial", canResume: false, canCompensate: false },
    });
  }, 60_000);

  it("reconciles a durable completed journal temp before replay and never lets compensate undo it", async () => {
    const before = Buffer.from("journal-before", "utf8");
    const after = Buffer.from("journal-after", "utf8");
    const fixture = makeTransactionFixture([
      [
        {
          path: "journal-final.bin",
          before,
          action: "write",
          bytes: after,
        },
      ],
    ]);
    const planned = await prepareMutation(fixture.input);
    if (!planned.ok) throw new Error(planned.error);

    const faulted = await failCompletedJournalRename(() =>
      executePlan(fixture, planned.data),
    );
    expect(faulted.failures).toBe(1);
    expect(faulted.result).toMatchObject({
      ok: true,
      data: {
        status: "partial",
        changed: [fixture.target("journal-final.bin")],
        recoveryId: planned.data.storage.recoveryId,
      },
    });
    expect(fs.readFileSync(fixture.target("journal-final.bin"))).toEqual(after);
    const journalPath = path.join(
      planned.data.storage.directory,
      planned.data.storage.journalFile,
    );
    const journalTempPath = path.join(
      planned.data.storage.directory,
      planned.data.storage.journalTempFile,
    );
    expect(JSON.parse(fs.readFileSync(journalPath, "utf8"))).toMatchObject({
      state: "executing",
    });
    expect(JSON.parse(fs.readFileSync(journalTempPath, "utf8"))).toMatchObject({
      state: "completed",
      outcome: { status: "completed" },
    });
    expect(
      await readMutation({
        project: fixture.project,
        recoveryRoot: fixture.recoveryRoot,
        mutationId: fixture.input.mutationId,
      }),
    ).toMatchObject({
      ok: true,
      data: {
        state: "partial",
        canResume: true,
        canCompensate: false,
        outcome: { status: "completed" },
      },
    });
    expect(fs.existsSync(journalTempPath)).toBe(true);

    const storeBeforeCompensate = snapshotTree(fixture.recoveryRoot);
    const compensateChild = runChild(fixture, "compensate");
    const compensate = parseChildResult(compensateChild);
    expect(compensate.before).toMatchObject({
      ok: true,
      data: {
        state: "partial",
        canResume: true,
        canCompensate: false,
        outcome: { status: "completed" },
      },
    });
    expect(compensate.result).toMatchObject({
      ok: false,
      code: "MUTATION_CONFLICT",
      details: { effect: "none" },
    });
    expect(compensate.after).toMatchObject({
      ok: true,
      data: {
        state: "partial",
        canResume: true,
        canCompensate: false,
        outcome: { status: "completed" },
      },
    });
    expect(snapshotTree(fixture.recoveryRoot)).toEqual(storeBeforeCompensate);
    expect(fs.existsSync(journalTempPath)).toBe(true);
    expect(JSON.parse(fs.readFileSync(journalPath, "utf8"))).toMatchObject({
      state: "executing",
    });
    expect(fs.readFileSync(fixture.target("journal-final.bin"))).toEqual(after);

    const resumeChild = runChild(fixture, "resume", {
      rejectBusinessRename: true,
    });
    const resumed = parseChildResult(resumeChild);
    expect(resumed.before).toMatchObject({
      ok: true,
      data: { state: "partial", canResume: true, canCompensate: false },
    });
    expect(resumed.result).toMatchObject({
      ok: true,
      data: { status: "completed", replayed: true },
    });
    expect(resumed.after).toMatchObject({
      ok: true,
      data: { state: "completed", canResume: false, canCompensate: false },
    });
    expect(fs.existsSync(journalTempPath)).toBe(false);
    expect(JSON.parse(fs.readFileSync(journalPath, "utf8"))).toMatchObject({
      state: "completed",
      outcome: { status: "completed" },
    });
    expect(fs.readFileSync(fixture.target("journal-final.bin"))).toEqual(after);
  });
});
