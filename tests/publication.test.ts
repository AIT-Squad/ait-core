import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type * as Protocol from "../src/protocol/types.js";
import * as gitRunner from "../src/git/runner.js";
import { resolveProjectRoot } from "../src/foundation/root.js";
import { readPublicationRefs } from "../src/versioning/version-manager.js";
import { planPublication, publishProject, push } from "../src/versioning/publish.js";
import { createCoreApi, type ApiResult, type CoreApi, type CoreApiOptions } from "../src/index.js";
import { commitAll, configureRepository, initializeRepository, publicationGit, writeFile } from "./fixtures/lifecycle.js";

const HOST_PATH = "src/app.txt";
const temporaryRoots = new Set<string>();
const environmentBefore = new Map<string, string | undefined>();
const retainedPublicationFixtures = new Set<string>();
let publicationTimedOut = false;

function sha256(value: string | Uint8Array): Protocol.Sha256 {
  return createHash("sha256")
    .update(typeof value === "string" ? Buffer.from(value, "utf8") : Buffer.from(value))
    .digest("hex");
}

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

beforeEach(() => {
  if (publicationTimedOut) throw new Error("Prior publication test timed out; its original fixture and environment remain preserved");
});
afterEach((context) => {
  const result = context.task.result;
  const timedOut = result?.errors?.some((error) => /timed out|timeout of/i.test(error.message)) ?? false;
  if (result?.state === "fail" || timedOut) {
    if (timedOut) publicationTimedOut = true;
    for (const directory of temporaryRoots) retainedPublicationFixtures.add(directory);
    console.error(JSON.stringify({ publicationTest: context.task.name, timedOut,
      errors: result?.errors?.map((error) => error.message) ?? [], retainedPublicationFixtures: [...retainedPublicationFixtures] }));
  }
  if (publicationTimedOut) return;
  for (const [key, value] of environmentBefore) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  environmentBefore.clear();
  for (const directory of [...temporaryRoots].sort((left, right) => right.length - left.length)) {
    if (retainedPublicationFixtures.has(directory)) continue;
    const resolved = path.resolve(directory);
    const relative = path.relative(path.resolve(os.tmpdir()), resolved);
    if (
      !relative || relative.startsWith("..") ||
      path.isAbsolute(relative) ||
      path.dirname(resolved) !== path.resolve(os.tmpdir()) ||
      !(path.basename(resolved).startsWith("ait-publication-") || path.basename(resolved).startsWith("ait-pub-h-"))
    ) {
      throw new Error(`refusing to remove non-publication fixture: ${resolved}`);
    }
    fs.rmSync(resolved, { recursive: true, force: true });
    temporaryRoots.delete(directory);
  }
});

interface PublicationFixture {
  root: string;
  project: Protocol.ProjectContext;
  hostRemote: string;
  docsRemote: string;
}

async function withPublication<T>(
  work: (fixture: PublicationFixture) => Promise<T>,
  model: "current" | "legacy" = "current",
): Promise<T> {
  const root = temporaryRoot("ait-publication-new-project-");
  const home = temporaryRoot("ait-pub-h-");
  isolateProcess(home);
  const docs = path.join(root, "project-docs");
  const project = { cwd: root, docsRoot: path.join(docs, "docs"), metaRoot: path.join(docs, ".meta") };
  if (model === "legacy") {
    initializeRepository(docs);
    writeFile(docs, ".meta/config.yaml", "name: publication_fixture\n");
    writeFile(docs, "docs/release-note.txt", "legacy baseline\n");
    commitAll(docs, "legacy document baseline");
  } else {
    const initialized = publicData(await publicationClient(root).project.init({ name: "publication_fixture" }),
      "initialize empty publication project");
    expect(initialized).toMatchObject({ status: "fresh", project_model: "spec-evolution/1", specification_state: "empty" });
    configureRepository(docs);
    if (publicationGit(docs, ["symbolic-ref", "--short", "HEAD"]) !== "main") publicationGit(docs, ["branch", "-m", "main"]);
  }
  initializeRepository(root);
  fs.appendFileSync(path.join(root, ".git", "info", "exclude"), "/project-docs/\n", "utf8");
  writeFile(root, ".gitignore", "project-docs/\n");
  writeFile(root, HOST_PATH, "actual host baseline\n");
  commitAll(root, "host publication baseline");
  const hostRemote = temporaryRoot("ait-publication-new-host-remote-");
  publicationGit(root, ["init", "--bare", "--initial-branch=main", hostRemote]);
  publicationGit(root, ["remote", "add", "origin", hostRemote]);
  publicationGit(root, ["push", "--set-upstream", "origin", "main"]);
  const docsRemote = temporaryRoot("ait-publication-new-docs-remote-");
  publicationGit(root, ["init", "--bare", "--initial-branch=main", docsRemote]);
  publicationGit(docs, ["remote", "add", "origin", docsRemote]);
  publicationGit(docs, ["push", "--set-upstream", "origin", "main"]);
  return work({ root, project, hostRemote, docsRemote });
}

describe("unit_publish", () => {
  it("publishes 41 registered tags in two pushes and reports partial or unverified batch results", { timeout: 180_000 }, async () => {
    await withPublication(async (fixture) => {
      const docs = path.dirname(fixture.project.docsRoot);
      const branch = "refs/heads/main";
      const tags = Array.from({ length: 41 }, (_, index) => "v0." + (index + 1)).sort();
      const earlyTag = tags[0]!;
      const register = (tag: string) => writeFile(docs, ".meta/spec-confirmations/" + tag + ".json", JSON.stringify({
        schema: "ait-final-confirmation/1",
        state: "confirmed",
        request: { version: tag },
        result: { binding: { docsAnchor: tag, hostCommit: null } },
      }) + "\n");
      register(earlyTag);
      const earlyCommit = commitAll(docs, "first registered release without a host binding");
      for (const tag of tags.slice(1)) register(tag);
      const docsCommit = commitAll(docs, "remaining registered releases");
      const tagRefs = tags.map((tag) => "refs/tags/" + tag);
      const tagCommits = tags.map((tag) => tag === earlyTag ? earlyCommit : docsCommit);
      publicationGit(docs, ["update-ref", "--stdin"], tagRefs.map((ref, index) =>
        "create " + ref + " " + tagCommits[index]).join("\n") + "\n");
      publicationGit(docs, ["tag", "v99.0"]);
      writeFile(fixture.root, HOST_PATH, "host change for batch publication\n");
      const hostCommit = commitAll(fixture.root, "host change for registered releases");
      const root = resolveProjectRoot(fixture.root);
      const hostRemoteName = "release-host";
      const docsRemoteName = "release-docs";
      const hostUrl = pathToFileURL(fixture.hostRemote).href;
      const docsUrl = pathToFileURL(fixture.docsRemote).href;
      publicationGit(fixture.root, ["remote", "rename", "origin", hostRemoteName]);
      publicationGit(docs, ["remote", "rename", "origin", docsRemoteName]);
      publicationGit(fixture.root, ["remote", "set-url", "--push", hostRemoteName, hostUrl]);
      publicationGit(docs, ["remote", "set-url", "--push", docsRemoteName, docsUrl]);
      const hostTracking = "refs/remotes/" + hostRemoteName + "/main";
      const docsTracking = "refs/remotes/" + docsRemoteName + "/main";
      const expectedRefs = [
        { kind: "branch", source: branch, destination: branch, expectedCommit: docsCommit },
        ...tagRefs.map((ref, index) => ({ kind: "tag", source: ref, destination: ref, expectedCommit: tagCommits[index]! })),
      ];
      const pushedRefs = expectedRefs.map((ref) => ({ ...ref, status: "pushed", observedCommit: ref.expectedCommit,
        code: null, error: null }));
      const hostPushArgs = (commit: string) =>
        ["push", "--porcelain", "--no-follow-tags", "--", hostRemoteName, commit + ":" + branch];
      const docsBatchArgs = (refs: typeof expectedRefs) => ["push", "--atomic", "--porcelain", "--no-follow-tags", "--", docsRemoteName,
        ...refs.map((ref) => ref.expectedCommit + ":" + ref.destination)];
      const remoteDocsRefs = () => publicationGit(fixture.docsRemote,
        ["for-each-ref", "--format=%(refname) %(objectname)", branch, "refs/tags"]).split(/\r?\n/);

      const executeGit = gitRunner.executeGit;
      let hostAtDocsPush: string | undefined;
      const executed = vi.spyOn(gitRunner, "executeGit").mockImplementation(async (input) => {
        if (input.cwd === docs && input.command.args[0] === "push") {
          hostAtDocsPush = publicationGit(fixture.hostRemote, ["rev-parse", branch]);
        }
        return executeGit(input);
      });
      const inspected = vi.spyOn(gitRunner, "runGitSync");
      try {
        const result = await push(root);
        expect(executed.mock.calls.filter(([input]) => input.command.purpose !== "local")
          .map(([{ cwd, command }]) => [cwd, command.purpose, command.remote, command.args])).toEqual([
          [fixture.root, "write", hostUrl, hostPushArgs(hostCommit)],
          [docs, "write", docsUrl, docsBatchArgs(expectedRefs)],
        ]);
        expect(hostAtDocsPush).toBe(hostCommit);
        const localReads = [
          ...executed.mock.calls.filter(([{ command }]) => command.purpose === "local")
            .map(([{ command }]) => [command.args, command.stdin] as const),
          ...inspected.mock.calls.map(([, args, options]) => [args, options?.input] as const),
        ];
        expect(localReads.filter(([args]) => args[0] === "fetch" || args[0] === "update-ref")).toEqual([]);
        const refReaders = new Set(["cat-file", "for-each-ref", "log", "rev-list", "rev-parse", "show", "show-ref", "tag"]);
        const registeredNames = new Set([...tags, ...tagRefs]);
        const mentionsRegisteredTag = (value: string) => value.split(/[\s:^~]+/u).some((ref) => registeredNames.has(ref));
        const tagReads = localReads.filter(([args, input]) => args[0] === "ls-remote" ||
          (refReaders.has(args[0] ?? "") && [...args, input ?? ""].some(mentionsRegisteredTag)));
        expect(tagReads).toEqual([
          [expect.arrayContaining(["for-each-ref", "--stdin"]), tagRefs.join("\n") + "\n"],
        ]);
        expect(result.publication).toMatchObject({ complete: true, dryRun: false,
          codePrerequisite: { state: "verified", observedCommit: hostCommit, requiredCommits: [] },
          repositories: [
            { name: "host", status: "pushed", refs: [{ kind: "branch", source: branch, destination: branch,
              status: "pushed", expectedCommit: hostCommit, observedCommit: hostCommit }] },
            { name: "docs", status: "pushed", refs: pushedRefs },
          ],
        });
        expect(publicationGit(fixture.hostRemote, ["rev-parse", branch])).toBe(hostCommit);
        expect(publicationGit(fixture.root, ["rev-parse", hostTracking])).toBe(hostCommit);
        expect(publicationGit(docs, ["rev-parse", docsTracking])).toBe(docsCommit);
        expect(remoteDocsRefs()).toEqual(pushedRefs.map((ref) => ref.destination + " " + ref.expectedCommit));
      } finally {
        inspected.mockRestore();
        executed.mockRestore();
      }

      // Make both the branch and a missing tag pending when a different tag conflicts.
      writeFile(docs, "release-note.txt", "second documented release\n");
      const nextDocsCommit = commitAll(docs, "pending documents for atomic publication");
      const docsBranch = { ...pushedRefs[0]!, expectedCommit: nextDocsCommit, observedCommit: nextDocsCommit };
      const nextRefs = [docsBranch, ...pushedRefs.slice(1)];
      const missing = nextRefs[1]!;
      const conflicting = nextRefs.at(-1)!;
      publicationGit(fixture.docsRemote, ["update-ref", "-d", missing.destination]);
      publicationGit(fixture.docsRemote, ["update-ref", conflicting.destination, earlyCommit]);
      const beforeConflict = remoteDocsRefs();
      const failedRef = (ref: typeof docsBranch) => ({ ...ref, status: "failed", observedCommit: null,
        code: "GIT_FAILED", error: expect.stringMatching(/\S/) });
      const rejected = await push(root);
      expect(rejected.publication).toMatchObject({ complete: false,
        codePrerequisite: { state: "verified", observedCommit: hostCommit }, repositories: [
          { name: "host", status: "nothing" },
          { name: "docs", status: "partial", code: "GIT_FAILED", refs: nextRefs.map((ref) =>
            [docsBranch, missing, conflicting].includes(ref) ? failedRef(ref) : { ...ref, status: "nothing" }) },
        ],
      });
      expect(remoteDocsRefs()).toEqual(beforeConflict);
      expect(publicationGit(docs, ["rev-parse", docsTracking])).toBe(docsCommit);
      publicationGit(fixture.docsRemote, ["update-ref", "-d", conflicting.destination]);

      writeFile(fixture.root, HOST_PATH, "host change before an atomic rejection\n");
      const nextHostCommit = commitAll(fixture.root, "host release before the docs receive-pack rejection");
      const beforeUnsupported = remoteDocsRefs();
      const unsupportedDiagnostic = /(?:does not support (?:--)?atomic push|atomic push is not supported)/i;
      publicationGit(fixture.docsRemote, ["config", "receive.advertiseAtomic", "false"]);
      const noAtomic = vi.spyOn(gitRunner, "executeGit");
      try {
        const unsupported = await push(root);
        expect(noAtomic.mock.calls.filter(([{ command }]) => command.purpose !== "local")
          .map(([{ cwd, command }]) => [cwd, command.purpose, command.remote, command.args])).toEqual([
          [fixture.root, "write", hostUrl, hostPushArgs(nextHostCommit)],
          [docs, "write", docsUrl, docsBatchArgs(nextRefs)],
        ]);
        expect(unsupported.publication).toMatchObject({ complete: false,
          codePrerequisite: { state: "verified", observedCommit: nextHostCommit, requiredCommits: [] }, repositories: [
            { name: "host", status: "pushed" },
            { name: "docs", status: "failed", code: "GIT_FAILED", error: expect.stringMatching(unsupportedDiagnostic) },
          ],
        });
        const reportedRefs = unsupported.publication?.repositories[1]?.refs;
        expect(reportedRefs).toHaveLength(nextRefs.length);
        for (const ref of [docsBranch, missing, conflicting]) {
          expect(reportedRefs?.find(({ destination }) => destination === ref.destination)).toMatchObject({
            ...failedRef(ref), error: expect.stringMatching(unsupportedDiagnostic),
          });
        }
        expect(publicationGit(fixture.hostRemote, ["rev-parse", branch])).toBe(nextHostCommit);
        expect(publicationGit(fixture.root, ["rev-parse", hostTracking])).toBe(nextHostCommit);
        expect(remoteDocsRefs()).toEqual(beforeUnsupported);
        expect(publicationGit(docs, ["rev-parse", docsTracking])).toBe(docsCommit);
      } finally {
        noAtomic.mockRestore();
        publicationGit(fixture.docsRemote, ["config", "receive.advertiseAtomic", "true"]);
      }

      // Alter three response rows from the real retry after restoring atomic support.
      const omitted = nextRefs[2]!;
      const repeated = nextRefs[3]!;
      const wrongSource = nextRefs[4]!;
      const incomplete = vi.spyOn(gitRunner, "executeGit").mockImplementation(async (input) => {
        const actual = await executeGit(input);
        if (!actual.ok || input.cwd !== docs || input.command.args[0] !== "push") return actual;
        expect(actual.data.exitCode).toBe(0);
        const stdout = actual.data.stdout.split(/\r?\n/).reverse().flatMap((line) => {
          const destination = line.split("\t")[1]?.split(":").at(-1);
          if (destination === omitted.destination) return [];
          if (destination === repeated.destination) return [line, line];
          if (destination === wrongSource.destination) return [line.replace(wrongSource.expectedCommit, earlyCommit)];
          return [line];
        }).join("\n");
        return { ok: true, data: { ...actual.data, stdout } };
      });
      try {
        const unverified = await push(root);
        expect(unverified.publication).toMatchObject({ complete: false, repositories: [
          { name: "host", status: "nothing" },
          { name: "docs", status: "partial", code: "PUSH_REMOTE_UNVERIFIED", refs: nextRefs.map((ref) => {
            if ([omitted, repeated, wrongSource].includes(ref)) return { ...ref, status: "unknown", observedCommit: null,
              code: "PUSH_REMOTE_UNVERIFIED", error: expect.any(String) };
            return { ...ref, status: [docsBranch, missing, conflicting].includes(ref) ? "pushed" : "nothing" };
          }) },
        ] });
      } finally {
        incomplete.mockRestore();
      }
      const retry = publicData(await publicationClient(fixture.root).publish.push(), "synchronized publication retry");
      expect(retry.publication).toMatchObject({ complete: true, repositories: [
        { name: "host", status: "nothing" },
        { name: "docs", status: "nothing", refs: nextRefs.map((ref) => ({ ...ref, status: "nothing" })) },
      ] });
      expect(remoteDocsRefs()).toEqual(nextRefs.map((ref) => ref.destination + " " + ref.expectedCommit));
      expect(publicationGit(docs, ["rev-parse", docsTracking])).toBe(nextDocsCommit);
      expect(publicationGit(docs, ["rev-parse", "HEAD"])).toBe(nextDocsCommit);
      expect(publicationGit(fixture.root, ["rev-parse", "HEAD"])).toBe(nextHostCommit);

      // With no local host repository or shared association, only the missing tag changes remotely.
      fs.renameSync(path.join(fixture.root, ".git"), path.join(fixture.root, "former-host.git"));
      const hostDraft = Buffer.from("uncommitted host draft\n");
      const docsDraft = Buffer.from("uncommitted release notes\n");
      writeFile(fixture.root, HOST_PATH, hostDraft);
      writeFile(docs, "release-note.txt", docsDraft);
      publicationGit(fixture.docsRemote, ["update-ref", "-d", missing.destination, missing.expectedCommit]);
      const docsOnlyGit = vi.spyOn(gitRunner, "executeGit");
      try {
        const docsOnly = await push(root);
        expect(docsOnlyGit.mock.calls.filter(([{ command }]) => command.purpose !== "local")
          .map(([{ cwd, command }]) => [cwd, command.purpose, command.remote, command.args])).toEqual([
          [docs, "write", docsUrl, docsBatchArgs(nextRefs)],
        ]);
        expect(docsOnly.publication).toMatchObject({ complete: true,
          codePrerequisite: { state: "not-applicable", observedCommit: null, requiredCommits: [] },
          repositories: [
            { name: "host", status: "not-applicable", refs: [] },
            { name: "docs", status: "pushed", dirty: true, refs: nextRefs.map((ref) =>
              ref === missing ? ref : { ...ref, status: "nothing" }) },
          ],
        });
      } finally {
        docsOnlyGit.mockRestore();
      }
      expect(publicationGit(fixture.hostRemote, ["rev-parse", branch])).toBe(nextHostCommit);
      expect(remoteDocsRefs()).toEqual(nextRefs.map((ref) => ref.destination + " " + ref.expectedCommit));
      expect(fs.readFileSync(path.join(fixture.root, HOST_PATH))).toEqual(hostDraft);
      expect(fs.readFileSync(path.join(docs, "release-note.txt"))).toEqual(docsDraft);
    });
  });

  it.each(["remote", "upstream", "tracking"] as const)("rejects missing local %s evidence without inventing an empty publication difference", { timeout: 180_000 }, async (missing) => {
    await withPublication(async (fixture) => {
      const docs = path.dirname(fixture.project.docsRoot);
      const expectedCode = { remote: "REMOTE_NOT_CONFIGURED", upstream: "PUSH_NO_UPSTREAM", tracking: "SOURCE_MISSING" }[missing];
      if (missing === "remote") publicationGit(fixture.root, ["remote", "remove", "origin"]);
      else if (missing === "upstream") publicationGit(fixture.root, ["branch", "--unset-upstream"]);
      else publicationGit(fixture.root, ["update-ref", "-d", "refs/remotes/origin/main"]);
      const before = publicationGit(fixture.docsRemote, ["rev-parse", "refs/heads/main"]);
      const refs = data(await readPublicationRefs({ project: fixture.project }), "actual registered empty publication refs");
      expect(refs).toEqual({ revision: expect.stringMatching(/^[0-9a-f]{64}$/), docsTags: [] });
      const rejected = await planPublication({ project: fixture.project, refs });
      expect(rejected).toMatchObject({ ok: false, code: expectedCode, details: { effect: "none" } });
      expect(await publicationClient(fixture.root).publish.push()).toMatchObject({ ok: false, code: expectedCode });
      expect(publicationGit(fixture.docsRemote, ["tag", "--list"])).toBe("");
      expect(publicationGit(fixture.docsRemote, ["rev-parse", "refs/heads/main"])).toBe(before);
      expect(publicationGit(docs, ["rev-parse", "HEAD"])).toBe(before);
    });
  });

  it("keeps dry-run remote evidence unverified and does not authenticate, push or publish arbitrary tags", { timeout: 180_000 }, async () => {
    await withPublication(async (fixture) => {
      const docs = path.dirname(fixture.project.docsRoot);
      const hostBefore = publicationGit(fixture.hostRemote, ["rev-parse", "refs/heads/main"]);
      const registeredTag = "v0.1";
      const tagRef = "refs/tags/" + registeredTag;
      // The published docs history retains the early registration with an unbound host.
      writeFile(docs, ".meta/spec-confirmations/" + registeredTag + ".json", JSON.stringify({
        schema: "ait-final-confirmation/1",
        state: "confirmed",
        request: { version: registeredTag },
        result: { binding: { docsAnchor: registeredTag, hostCommit: null } },
      }) + "\n");
      const earlyDocsCommit = commitAll(docs, "historical docs release without a host binding");
      publicationGit(docs, ["push", "--no-follow-tags", "origin", "main"]);
      publicationGit(docs, ["tag", registeredTag]);

      writeFile(docs, "release-note.txt", "actual local-only docs change\n");
      const docsCommit = commitAll(docs, "actual local-only docs change");
      publicationGit(docs, ["tag", "v99.0"]);
      const hostUrl = "https://offline.invalid/never-contact-host.git";
      const docsUrl = "https://offline.invalid/never-contact-docs.git";
      publicationGit(fixture.root, ["remote", "set-url", "--push", "origin", hostUrl]);
      publicationGit(docs, ["remote", "set-url", "--push", "origin", docsUrl]);
      const refs = data(await readPublicationRefs({ project: fixture.project }), "registered preview refs");
      const oldPlan = data(await planPublication({ project: fixture.project, refs }), "plan before host commit");
      writeFile(fixture.root, HOST_PATH, "new actual host bytes\n");
      const hostCommit = commitAll(fixture.root, "actual local-only host change");

      let callbacks = 0;
      const onCredential = async () => { callbacks++; return null; };
      const client = publicationClient(fixture.root, { onCredential });
      const result = publicData(await client.publish.push({ dryRun: true }), "public dry-run publication");
      expect(callbacks).toBe(0);
      expect(result.publication).toMatchObject({
        dryRun: true, complete: false,
        codePrerequisite: { state: "unverified", observedCommit: null, requiredCommits: [] },
        repositories: [
          { name: "host", refs: [{ kind: "branch", status: "not-run", expectedCommit: hostCommit }] },
          { name: "docs", refs: [
            { kind: "branch", status: "not-run", expectedCommit: docsCommit },
            { kind: "tag", source: tagRef, destination: tagRef, status: "not-run", expectedCommit: earlyDocsCommit },
          ] },
        ],
      });

      const plan = data(await planPublication({ project: fixture.project, refs }), "current preview plan");
      const input = { plan, expectedFingerprint: plan.fingerprint, onCredential };
      const hostPlan = plan.repositories[0]!;
      const docsPlan = plan.repositories[1]!;
      const docsBranch = docsPlan.refs[0]!;
      const docsTag = docsPlan.refs[1]!;
      expect(oldPlan.repositories[0]?.head).toBe(hostBefore);
      expect(plan).toMatchObject({ project: fixture.project, refs, remoteVerification: "required-at-execution",
        fingerprint: expect.stringMatching(/^[0-9a-f]{64}$/), repositories: [
          { name: "host", head: hostCommit, remoteName: "origin", remoteUrl: hostUrl, upstream: "refs/remotes/origin/main" },
          { name: "docs", head: docsCommit, remoteName: "origin", remoteUrl: docsUrl, upstream: "refs/remotes/origin/main" },
        ],
      });
      expect(docsTag).toMatchObject({ kind: "tag", destination: tagRef });

      const cyclicTags: unknown[] = [];
      cyclicTags.push(cyclicTags);
      const invalidInputs = [
        ["non-string expected fingerprint", { expectedFingerprint: 123 }],
        ["non-string plan fingerprint", { plan: { ...plan, fingerprint: null } }],
        ["invalid project path type", { plan: { ...plan, project: { ...plan.project, docsRoot: null } } }],
        ["missing registration revision", { plan: { ...plan, refs: { docsTags: refs.docsTags } } }],
        ["sparse registered tag list", { plan: { ...plan, refs: { ...refs, docsTags: Array<string>(1) } } }],
        ["cyclic registered tag list", { plan: { ...plan, refs: { ...refs, docsTags: cyclicTags } } }],
        ["null upstream in an applicable repository", { plan: { ...plan,
          repositories: [{ ...hostPlan, upstream: null }, docsPlan] } }],
        ["non-finite commit entry", { plan: { ...plan,
          repositories: [{ ...hostPlan, commits: [Number.POSITIVE_INFINITY] }, docsPlan] } }],
        ["invalid document tag kind", { plan: { ...plan,
          repositories: [hostPlan, { ...docsPlan, refs: [docsBranch, { ...docsTag, kind: "note" }] }] } }],
        ["unknown field on a document tag", { plan: { ...plan,
          repositories: [hostPlan, { ...docsPlan, refs: [docsBranch, { ...docsTag, extra: true }] }] } }],
      ] as const;
      const executeGit = gitRunner.executeGit;
      const isRemote = ({ command }: Parameters<typeof executeGit>[0]) =>
        command.purpose !== "local" || command.args[0] === "push";
      const validationGit = vi.spyOn(gitRunner, "executeGit").mockImplementation(async (operation) => {
        if (isRemote(operation)) throw new Error("Publication validation attempted a remote Git operation");
        return executeGit(operation);
      });
      try {
        for (const [label, override] of invalidInputs) {
          const malformed = { ...input, ...override } as unknown as Parameters<typeof publishProject>[0];
          expect(await publishProject(malformed), label)
            .toMatchObject({ ok: false, code: "USAGE_ERROR", details: { effect: "none" } });
        }
        expect(await publishProject({ ...input, expectedFingerprint: sha256("unrelated publication plan") }))
          .toMatchObject({ ok: false, code: "STALE_INPUT", details: { effect: "none" } });
        expect(await publishProject({ ...input, plan: oldPlan, expectedFingerprint: oldPlan.fingerprint }))
          .toMatchObject({ ok: false, code: "STALE_INPUT", details: { effect: "none" } });
        expect(validationGit.mock.calls.filter(([operation]) => isRemote(operation))).toEqual([]);
        expect(callbacks).toBe(0);
      } finally {
        validationGit.mockRestore();
      }
      expect(publicationGit(fixture.hostRemote, ["rev-parse", "refs/heads/main"])).toBe(hostBefore);
      expect(publicationGit(fixture.docsRemote, ["rev-parse", "refs/heads/main"])).toBe(earlyDocsCommit);
      expect(publicationGit(fixture.docsRemote, ["tag", "--list"])).toBe("");

      // Observe failures at the Git boundary without contacting the offline URLs.
      const hostFailures = [
        { failureKind: "transport", status: "unknown", code: "GIT_FAILED", error: "unexpected disconnect while reading sideband packet" },
        { failureKind: "authentication", status: "failed", code: "GIT_AUTH_REJECTED", error: "Authentication failed" },
      ] as const;
      for (const failure of hostFailures) {
        const failedGit = vi.spyOn(gitRunner, "executeGit").mockImplementation(async (operation) => {
          if (!isRemote(operation)) return executeGit(operation);
          if (operation.cwd !== fixture.root) throw new Error("Publication attempted to push documents after a host failure");
          return { ok: true, data: { exitCode: 128, signal: null, stdout: "", stderr: failure.error, failureKind: failure.failureKind } };
        });
        try {
          const failed = data(await publishProject(input), failure.failureKind + " publication outcome");
          expect(failed).toMatchObject({ complete: false,
            codePrerequisite: { state: "failed", code: "PUSH_PREREQUISITE_FAILED", observedCommit: null }, repositories: [
              { name: "host", status: "failed", code: failure.code,
                refs: [{ status: failure.status, code: failure.code, observedCommit: null, error: failure.error }] },
              { name: "docs", status: "not-run", refs: [
                { kind: "branch", status: "not-run", code: "PUSH_PREREQUISITE_FAILED" },
                { kind: "tag", status: "not-run", code: "PUSH_PREREQUISITE_FAILED" },
              ] },
            ],
          });
          expect(failedGit.mock.calls.filter(([operation]) => isRemote(operation)).map(([{ cwd, command, onCredential }]) =>
            [cwd, command.remote, onCredential])).toEqual([[fixture.root, hostUrl, onCredential]]);
        } finally {
          failedGit.mockRestore();
        }
      }
      expect(callbacks).toBe(0);
      expect(publicationGit(fixture.hostRemote, ["rev-parse", "refs/heads/main"])).toBe(hostBefore);
      expect(publicationGit(fixture.docsRemote, ["rev-parse", "refs/heads/main"])).toBe(earlyDocsCommit);
      expect(publicationGit(fixture.docsRemote, ["tag", "--list"])).toBe("");

      publicationGit(fixture.root, ["config", "--unset", "remote.origin.pushurl"]);
      publicationGit(docs, ["config", "--unset", "remote.origin.pushurl"]);
      const competingCommit = publicationGit(fixture.hostRemote, [
        "-c", "user.name=competing publisher", "-c", "user.email=competing@example.invalid",
        "commit-tree", hostBefore + "^{tree}", "-p", hostBefore, "-m", "independent remote commit",
      ]);
      publicationGit(fixture.hostRemote, ["update-ref", "refs/heads/main", competingCommit, hostBefore]);
      const rejected = publicData(await client.publish.push(), "real host publication rejection");
      expect(rejected.publication).toMatchObject({
        complete: false, dryRun: false,
        codePrerequisite: { state: "failed", code: "PUSH_PREREQUISITE_FAILED", observedCommit: null, requiredCommits: [] },
        repositories: [
          { name: "host", status: "failed", refs: [
            { status: "failed", code: "GIT_FAILED", expectedCommit: hostCommit, observedCommit: null },
          ] },
          { name: "docs", status: "not-run", refs: [
            { kind: "branch", status: "not-run", code: "PUSH_PREREQUISITE_FAILED", observedCommit: null },
            { kind: "tag", destination: tagRef, status: "not-run", code: "PUSH_PREREQUISITE_FAILED", observedCommit: null },
          ] },
        ],
      });
      expect(rejected.publication?.repositories[0]?.refs[0]?.error).toMatch(/reject|fetch first|non.fast.forward/i);
      expect(publicationGit(fixture.hostRemote, ["rev-parse", "refs/heads/main"])).toBe(competingCommit);
      expect(publicationGit(fixture.docsRemote, ["rev-parse", "refs/heads/main"])).toBe(earlyDocsCommit);
      expect(publicationGit(fixture.docsRemote, ["tag", "--list"])).toBe("");
    });
  });

  it("publishes only a pending host commit while preserving dirty bytes and leaving configured acceptance idle", { timeout: 180_000 }, async () => {
    await withPublication(async (fixture) => {
      const docs = path.dirname(fixture.project.docsRoot);
      const docsBefore = publicationGit(fixture.docsRemote, ["rev-parse", "refs/heads/main"]);
      writeFile(fixture.root, HOST_PATH, "publish this host commit\n");
      const hostCommit = commitAll(fixture.root, "actual only-host publication");
      const dirty = Buffer.from("keep these uncommitted host bytes\n");
      writeFile(fixture.root, HOST_PATH, dirty);
      const marker = path.join(fixture.root, "unexpected-acceptance.txt");
      const script = path.join(fixture.root, "publication-acceptance.cjs");
      writeFile(fixture.root, "publication-acceptance.cjs",
        'require("node:fs").writeFileSync(' + JSON.stringify(marker) + ', "unexpected acceptance");\n');
      const command = '"' + process.execPath + '" "' + script + '"';
      writeFile(docs, ".meta/config.local.yaml", "acceptance_command: " + JSON.stringify(command) + "\n");

      const pushed = publicData(await publicationClient(fixture.root).publish.push(), "host-only publication");
      expect(pushed.publication).toMatchObject({ complete: true,
        codePrerequisite: { state: "verified", observedCommit: hostCommit, requiredCommits: [] }, repositories: [
        { name: "host", status: "pushed", dirty: true, refs: [{ expectedCommit: hostCommit, observedCommit: hostCommit }] },
        { name: "docs", status: "nothing", refs: [{ expectedCommit: docsBefore, observedCommit: docsBefore }] },
      ] });
      expect(publicationGit(fixture.hostRemote, ["rev-parse", "refs/heads/main"])).toBe(hostCommit);
      expect(publicationGit(fixture.docsRemote, ["rev-parse", "refs/heads/main"])).toBe(docsBefore);
      expect(publicationGit(fixture.root, ["rev-parse", "HEAD"])).toBe(hostCommit);
      expect(fs.readFileSync(path.join(fixture.root, HOST_PATH))).toEqual(dirty);
      expect(fs.existsSync(marker)).toBe(false);
    });
  });

  it("publishes legacy document tags with the branch in one atomic push", { timeout: 180_000 }, async () => {
    await withPublication(async (fixture) => {
      const docs = path.dirname(fixture.project.docsRoot);
      const root = resolveProjectRoot(fixture.root);
      const branch = "refs/heads/main";
      const oldVersion = "v0.1";
      const tag = "ait/" + oldVersion;
      const tagRef = "refs/tags/" + tag;
      const registeredTag = "v0.2";
      const registeredRef = "refs/tags/" + registeredTag;
      const activeVersion = "v0.3";
      const worktreeVersion = "v0.4";
      const stagedVersion = "v0.5";
      const versionPath = (version: string) => ".meta/versions/" + version + ".yaml";
      const writeVersion = (version: string, phase: Protocol.Phase, docsRef: string = version) =>
        writeFile(docs, versionPath(version), "version: " + version + "\nphase: " + phase +
          '\ncreated_at: "2026-01-01T00:00:00.000Z"\n' +
          (phase === "merged" ? 'merged_at: "2026-01-02T00:00:00.000Z"\n' : "") +
          "revert_anchor:\n  docs_ref: " + docsRef + "\n");
      writeVersion(oldVersion, "merged", tagRef);
      writeFile(docs, "docs/release-note.txt", "legacy release\n");
      const historicalCommit = commitAll(docs, "legacy release");
      writeVersion(registeredTag, "merged");
      writeVersion(activeVersion, "tdd-confirm");
      const docsCommit = commitAll(docs, "record the next release and the active version");
      writeVersion(worktreeVersion, "merged");
      writeVersion(stagedVersion, "merged");
      publicationGit(docs, ["add", "--", versionPath(stagedVersion)]);
      publicationGit(docs, ["update-ref", "--stdin"], [
        "create " + tagRef + " " + historicalCommit,
        "create refs/tags/" + oldVersion + " " + historicalCommit,
        ...[registeredTag, activeVersion, worktreeVersion, stagedVersion, "v99.0"].map((name) =>
          "create refs/tags/" + name + " " + docsCommit),
      ].join("\n") + "\n");

      const hostCommit = publicationGit(fixture.root, ["rev-parse", "HEAD"]);
      const hostUrl = publicationGit(fixture.root, ["remote", "get-url", "--push", "origin"]);
      const docsUrl = publicationGit(docs, ["remote", "get-url", "--push", "origin"]);
      const docsRefs = [
        { ref: branch, commit: docsCommit },
        { ref: tagRef, commit: historicalCommit },
        { ref: registeredRef, commit: docsCommit },
      ];
      const expectedPushes = (hostHead: string) => [
        [fixture.root, "write", hostUrl, ["push", "--porcelain", "--no-follow-tags", "--", "origin", hostHead + ":" + branch]],
        [docs, "write", docsUrl, ["push", "--atomic", "--porcelain", "--no-follow-tags", "--", "origin",
          ...docsRefs.map(({ ref, commit }) => commit + ":" + ref)]],
      ];
      const remoteRefs = (remote: string) => publicationGit(remote,
        ["for-each-ref", "--format=%(refname) %(objectname)"]).split(/\r?\n/);
      const expectRemotes = (hostHead: string, expectedDocs: string[]) => {
        expect(remoteRefs(fixture.hostRemote)).toEqual([branch + " " + hostHead]);
        expect(remoteRefs(fixture.docsRemote)).toEqual(expectedDocs);
      };
      const docsBefore = remoteRefs(fixture.docsRemote);
      const publishedDocs = docsRefs.map(({ ref, commit }) => ref + " " + commit);
      const executed = vi.spyOn(gitRunner, "executeGit");
      const remoteCalls = () => executed.mock.calls.filter(([{ command }]) => command.purpose !== "local")
        .map(([{ cwd, command }]) => [cwd, command.purpose, command.remote, command.args]);
      try {
        const preview = await push(root, { dryRun: true });
        expect(preview).toMatchObject({ host: { status: "nothing" }, docs: { status: "nothing" } });
        expect(preview.publication).toBeUndefined();
        expect(preview.docs.detail.match(/(?:ait\/)?v\d+\.\d+/g)).toEqual([tag, registeredTag]);
        expect(remoteCalls()).toEqual([]);
        expectRemotes(hostCommit, docsBefore);

        executed.mockClear();
        const result = await push(root);
        expect(result).toMatchObject({ host: { status: "nothing" }, docs: { status: "pushed" } });
        expect(result.publication).toBeUndefined();
        expect(remoteCalls()).toEqual(expectedPushes(hostCommit));
        expectRemotes(hostCommit, publishedDocs);
        expect(publicationGit(docs, ["rev-parse", "refs/remotes/origin/main"])).toBe(docsCommit);

        // Leave the docs branch synchronized with a missing remote tag and an unpublished host change.
        publicationGit(fixture.docsRemote, ["update-ref", "-d", registeredRef, docsCommit]);
        const docsWithoutShortTag = publishedDocs.slice(0, -1);
        writeFile(fixture.root, HOST_PATH, "pending host change\n");
        const pendingHostCommit = commitAll(fixture.root, "host change pending legacy tag validation");
        const invalidSources = [
          { code: "SOURCE_MISSING", args: ["update-ref", "-d", registeredRef, docsCommit] },
          { code: "SOURCE_INVALID", args: ["tag", "-a", "-m", "annotated instead of direct", registeredTag, docsCommit] },
        ];
        for (const { code, args } of invalidSources) {
          publicationGit(docs, args);
          executed.mockClear();
          const rejected = await push(root);
          expect(rejected.docs.status, code).toBe("failed");
          expect(rejected.docs.detail).toContain(code);
          expect(rejected.docs.detail).toContain(registeredRef);
          expect(remoteCalls()).toEqual([]);
          expectRemotes(hostCommit, docsWithoutShortTag);
        }

        publicationGit(docs, ["update-ref", registeredRef, docsCommit]);
        executed.mockClear();
        const retry = await push(root);
        expect(retry).toMatchObject({ host: { status: "pushed" }, docs: { status: "pushed" } });
        expect(remoteCalls()).toEqual(expectedPushes(pendingHostCommit));
        expectRemotes(pendingHostCommit, publishedDocs);

        const synchronized = await push(root);
        expect(synchronized).toMatchObject({ host: { status: "nothing" }, docs: { status: "nothing" } });
        expectRemotes(pendingHostCommit, publishedDocs);
      } finally {
        executed.mockRestore();
      }
    }, "legacy");
  });
});

describe("quality_publication_tests", () => {
  it("rejects publication refs that do not match committed owner metadata", { timeout: 180_000 }, async () => {
    await withPublication(async (fixture) => {
      const refs = data(await readPublicationRefs({ project: fixture.project }), "registered empty publication refs");
      const hostBefore = publicationGit(fixture.hostRemote, ["rev-parse", "refs/heads/main"]);
      const docsBefore = publicationGit(fixture.docsRemote, ["rev-parse", "refs/heads/main"]);
      const rejected = await planPublication({ project: fixture.project, refs: { ...refs, docsTags: ["v99.0"] } });
      expect(rejected).toMatchObject({ ok: false, code: "STALE_INPUT", details: { effect: "none" } });
      const plan = data(await planPublication({ project: fixture.project, refs }), "actual owner plan");
      const extraField = { plan, expectedFingerprint: plan.fingerprint, tagName: "v99.0" };
      expect(await publishProject(extraField)).toMatchObject({ ok: false, code: "USAGE_ERROR", details: { effect: "none" } });
      expect(await publishProject({ plan, expectedFingerprint: sha256("unrelated project publication") }))
        .toMatchObject({ ok: false, code: "STALE_INPUT", details: { effect: "none" } });
      expect(publicationGit(fixture.hostRemote, ["rev-parse", "refs/heads/main"])).toBe(hostBefore);
      expect(publicationGit(fixture.docsRemote, ["rev-parse", "refs/heads/main"])).toBe(docsBefore);
      expect(publicationGit(fixture.docsRemote, ["tag", "--list"])).toBe("");
    });
  });
});
function publicData<T extends object>(result: ApiResult<T>, label: string): T {
  expect(result.ok, label + ": " + JSON.stringify(result)).toBe(true);
  if (!result.ok) throw new Error(label + ": " + result.code + ": " + result.error);
  return result.data;
}

function publicationClient(cwd: string, options?: CoreApiOptions): CoreApi {
  const previous = process.cwd(); process.chdir(cwd);
  try { return createCoreApi(options); } finally { process.chdir(previous); }
}
