import fs from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { executeGit, runGit, runGitSync } from "../src/git/runner.js";
import {
  canonicalRepositoryUrl, readRepositories, validateBranchName, validateRepositoryUrl, writeRepositories,
  type RepositoriesResult,
} from "../src/init/repository-config.js";
import type { ProjectContext, Result } from "../src/protocol/types.js";

vi.mock("../src/git/runner.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/git/runner.js")>(),
  executeGit: vi.fn(),
  runGit: vi.fn(),
  runGitSync: vi.fn(),
}));

const TEMP = path.resolve(os.tmpdir());
const CONFIG_FILE = "repositories.yaml";
const FIXTURE_SECRET = "fixture-private-value";
const PORTABLE_ADDRESSES = [
  "https://github.com/AIT-Squad/ait-core.git",
  "https://[::1]/repo.git",
  "ssh://git@example.invalid/team/repo.git",
  "git@example.invalid:team/repo.git",
  "remotes/团队 仓/docs.git",
  "./remotes/团队 仓/docs.git",
  "../团队 仓/docs.git",
  "../relative.git",
];
const REJECTED_PROJECT_ADDRESSES = [
  "/srv/repositories/docs.git",
  "D:/repositories/docs.git",
  "D:\\repositories\\docs.git",
  "D:repositories/docs.git",
  "//server/share/docs.git",
  "\\\\server\\share\\docs.git",
  "\\repositories\\docs.git",
  "file:///srv/repositories/docs.git",
  "remotes\\docs.git",
  "~/repositories/docs.git",
  "http://example.invalid/repo.git",
  "ftp://example.invalid/repository.git",
  "ext::unknown-command",
  "https:example.invalid/repo.git",
  "https:/example.invalid/repo.git",
  "https:\\example.invalid\\repo.git",
  "https://example.invalid/",
  "https://example.invalid/repo name.git",
  "[repo](https://example.invalid/repo.git)",
  "<https://example.invalid/repo.git>",
  '"https://example.invalid/repo.git"',
  "'https://example.invalid/repo.git'",
  "https://user@example.invalid/docs.git",
  "https://user:" + FIXTURE_SECRET + "@example.invalid/docs.git",
  "ssh://git:" + FIXTURE_SECRET + "@example.invalid/docs.git",
  "https://example.invalid/docs.git?token=" + FIXTURE_SECRET,
  "https://example.invalid/docs.git#fragment",
  "--upload-pack=bad",
  "../line\nfeed.git",
  "../nul\u0000byte.git",
  " ../remotes/docs.git",
  "../remotes/docs.git ",
];
const ADDRESS_FIELDS = [
  ["host", "hostUrl"],
  ["docs", "docsUrl"],
] as const;

async function withProject(work: (project: ProjectContext, directory: string) => Promise<void>): Promise<void> {
  const directory = fs.mkdtempSync(path.join(TEMP, "ait-repository-config-"));
  const cwd = path.join(directory, "space 中文");
  const docsRoot = path.join(cwd, "project-docs", "docs");
  const metaRoot = path.join(cwd, "project-docs", ".meta");
  try {
    fs.mkdirSync(docsRoot, { recursive: true });
    fs.mkdirSync(metaRoot);
    await work({ cwd, docsRoot, metaRoot }, directory);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

function expectNoGit(): void {
  expect(executeGit).not.toHaveBeenCalled();
  expect(runGit).not.toHaveBeenCalled();
  expect(runGitSync).not.toHaveBeenCalled();
}

function thrownError(operation: () => unknown): Error {
  try {
    operation();
  } catch (error) {
    if (error instanceof Error) return error;
    throw error;
  }
  throw new Error("Expected a repository configuration error");
}

function expectAddressDiagnostic(message: string, locations: string[], address: string): void {
  for (const location of locations) expect(message).toContain(location);
  for (const format of ["HTTPS", "SSH", "scp", "相对路径"]) expect(message).toContain(format);
  expect(message).not.toContain(address);
  expect(message).not.toContain(FIXTURE_SECRET);
}

function expectSharedAddressRejection(
  result: Result<RepositoriesResult>,
  legacyError: Error,
  locations: string[],
  address: string,
): void {
  expect(result).toMatchObject({ ok: false, code: "REPOSITORIES_INVALID", details: { effect: "none" } });
  expect(legacyError).toMatchObject({ code: "REPOSITORIES_INVALID" });
  if (!result.ok) expectAddressDiagnostic(result.error, locations, address);
  expectAddressDiagnostic(legacyError.message, locations, address);
  expect(JSON.stringify(result)).not.toContain(FIXTURE_SECRET);
}

describe("unit_repository_config", () => {
  it("preserves supported URL spellings and rejects malformed or secret-bearing values", () => {
    for (const url of PORTABLE_ADDRESSES) {
      expect(validateRepositoryUrl(url)).toBe(url);
      expect(validateRepositoryUrl(url, "project")).toBe(url);
    }
    for (const url of ["", ...REJECTED_PROJECT_ADDRESSES]) {
      const failure = { code: "REPOSITORIES_INVALID" };
      const implicit = thrownError(() => validateRepositoryUrl(url));
      expect(implicit).toMatchObject(failure);
      expect(implicit.message).not.toContain(FIXTURE_SECRET);
      expect(() => validateRepositoryUrl(url, "project")).toThrowError(expect.objectContaining(failure));
    }
    expectNoGit();
  });

  it("preserves native transport addresses and canonical comparison semantics", () => {
    const local = path.join(TEMP, "space 中文", "repo.git");
    const fileUrl = pathToFileURL(local).href;
    for (const address of [local, fileUrl]) {
      expect(validateRepositoryUrl(address, "transport")).toBe(address);
      expect(() => validateRepositoryUrl(address)).toThrowError(expect.objectContaining({ code: "REPOSITORIES_INVALID" }));
    }
    for (const address of [
      "file:/srv/docs.git",
      fileUrl + "?query=bad",
      fileUrl + "#fragment",
      fileUrl.replace("%20", " "),
      fileUrl.replace("repo.git", "encoded%2Fseparator.git"),
      "D:repositories/docs.git",
      "ext::unknown-command",
    ]) {
      expect(() => validateRepositoryUrl(address, "transport")).toThrowError(expect.objectContaining({ code: "REPOSITORIES_INVALID" }));
    }

    const normalizedLocal = process.platform === "win32" ? local.toLowerCase() : local;
    const canonicalFileUrl = pathToFileURL(normalizedLocal).href;
    expect(canonicalRepositoryUrl(local)).toBe(canonicalFileUrl);
    expect(canonicalRepositoryUrl(fileUrl)).toBe(canonicalFileUrl);
    expect(canonicalRepositoryUrl("HTTPS://EXAMPLE.INVALID:443/team/repo.git/")).toBe("https://example.invalid/team/repo.git");
    expect(canonicalRepositoryUrl("ssh://Git@EXAMPLE.INVALID/team/repo.git/")).toBe("ssh://Git@example.invalid/team/repo.git");
    expect(canonicalRepositoryUrl("Git@EXAMPLE.INVALID:Team/仓.git")).toBe("Git@example.invalid:Team/仓.git");
    expect(() => canonicalRepositoryUrl("../团队 仓/docs.git")).toThrowError(expect.objectContaining({ code: "REPOSITORIES_INVALID" }));
    expectNoGit();
  });

  it("validates branch references before any repository operation", () => {
    expect(validateBranchName("release/v1")).toBe("release/v1");
    for (const branch of ["", "release one", "HEAD", "--upload-pack=bad", "@{-1}", "release/../main", "release/file.lock", "release/line\nfeed"]) {
      expect(() => validateBranchName(branch)).toThrowError(expect.objectContaining({ code: "REPOSITORIES_INVALID" }));
    }
    expectNoGit();
  });

  it("writes only a complete replacement and drops omitted branch values", async () => {
    await withProject(async (project) => {
      const file = path.join(project.metaRoot, CONFIG_FILE);
      const original = {
        hostUrl: "git@example.com:team/host.git", docsUrl: "ssh://git@example.com/team/docs.git",
        hostBranch: "release/one", docsBranch: "specs/one",
      };
      expect(fs.existsSync(file)).toBe(false);
      const first = await writeRepositories({ project, value: original });
      expect(first).toEqual({ ok: true, data: { path: file, repositories: { schema_version: 1,
        host: { url: "git@example.com:team/host.git", branch: "release/one" },
        docs: { url: "ssh://git@example.com/team/docs.git", branch: "specs/one", path: "project-docs" },
      } } });
      const originalBytes = fs.readFileSync(file);
      expect(await readRepositories({ project })).toEqual(first);
      expect(await writeRepositories({ project, value: original })).toEqual(first);
      expect(fs.readFileSync(file)).toEqual(originalBytes);

      const hostUrl = "./remotes/团队 仓/host.git";
      const docsUrl = "../团队 仓/docs.git";
      const replaced = writeRepositories(project.cwd, { hostUrl, docsUrl });
      expect(replaced).toEqual({ path: file, repositories: { schema_version: 1,
        host: { url: hostUrl }, docs: { url: docsUrl, path: "project-docs" },
      } });
      const replacementBytes = fs.readFileSync(file);
      expect(replacementBytes).not.toEqual(originalBytes);
      expect(readRepositories(project.cwd)).toEqual(replaced);
      expect(await readRepositories({ project })).toEqual({ ok: true, data: replaced });
      expect(await writeRepositories({ project, value: { hostUrl, docsUrl } })).toEqual({ ok: true, data: replaced });
      expect(fs.readFileSync(file)).toEqual(replacementBytes);

      expect(await writeRepositories({ project, value: original })).toEqual(first);
      expect(fs.readFileSync(file)).toEqual(originalBytes);
      expect(await readRepositories({ project })).toEqual(first);
      expect(fs.readdirSync(project.metaRoot)).toEqual([CONFIG_FILE]);
      expectNoGit();
    });
  });

  it("rejects nonportable shared addresses on writes through both entry points", async () => {
    await withProject(async (project) => {
      const file = path.join(project.metaRoot, CONFIG_FILE);
      const portable = { hostUrl: "https://example.invalid/host.git", docsUrl: "../团队 仓/docs.git" };
      const machineAddress = { ...portable, docsUrl: path.join(project.cwd, "docs.git") };
      const firstFailure = await writeRepositories({ project, value: machineAddress });
      expect(fs.readdirSync(project.metaRoot)).toEqual([]);
      const legacyFailure = thrownError(() => writeRepositories(project.cwd, machineAddress));
      expectSharedAddressRejection(firstFailure, legacyFailure, ["docsUrl"], machineAddress.docsUrl);
      expect(fs.readdirSync(project.metaRoot)).toEqual([]);

      const first = writeRepositories(project.cwd, portable);
      const originalBytes = fs.readFileSync(file);
      for (const [, parameter] of ADDRESS_FIELDS) {
        for (const address of REJECTED_PROJECT_ADDRESSES) {
          const value = { ...portable, [parameter]: address };
          const failure = await writeRepositories({ project, value });
          expect(fs.readFileSync(file)).toEqual(originalBytes);
          const legacy = thrownError(() => writeRepositories(project.cwd, value));
          expectSharedAddressRejection(failure, legacy, [parameter], address);
          expect(fs.readFileSync(file)).toEqual(originalBytes);
        }
      }
      expect(fs.readdirSync(project.metaRoot)).toEqual([CONFIG_FILE]);
      expect(await readRepositories({ project })).toEqual({ ok: true, data: first });
      expectNoGit();
    });
  });

  it("reports invalid stored addresses without rewriting them and accepts an explicit repair", async () => {
    await withProject(async (project) => {
      const file = path.join(project.metaRoot, CONFIG_FILE);
      const hostUrl = "https://example.invalid/host.git";
      const docsUrl = "../团队 仓/docs.git";
      for (const [field] of ADDRESS_FIELDS) {
        for (const address of REJECTED_PROJECT_ADDRESSES) {
          const originalBytes = Buffer.from([
            "# Existing association",
            "schema_version: 1",
            "host:",
            "  url: " + JSON.stringify(field === "host" ? address : hostUrl),
            "  branch: legacy-host",
            "docs:",
            "  url: " + JSON.stringify(field === "docs" ? address : docsUrl),
            "  branch: legacy-docs",
            "  path: project-docs",
            "",
          ].join("\n"));
          fs.writeFileSync(file, originalBytes);
          const failure = await readRepositories({ project });
          expect(fs.readFileSync(file)).toEqual(originalBytes);
          const legacy = thrownError(() => readRepositories(project.cwd));
          expectSharedAddressRejection(failure, legacy, [file, field + ".url"], address);
          expect(fs.readFileSync(file)).toEqual(originalBytes);
        }
      }

      const originalBytes = fs.readFileSync(file);
      const expected = { path: file, repositories: { schema_version: 1,
        host: { url: hostUrl }, docs: { url: docsUrl, path: "project-docs" },
      } };
      expect(await writeRepositories({ project, value: { hostUrl, docsUrl } })).toEqual({ ok: true, data: expected });
      expect(fs.readFileSync(file)).not.toEqual(originalBytes);
      expect(readRepositories(project.cwd)).toEqual(expected);
      expect(await readRepositories({ project })).toEqual({ ok: true, data: expected });
      expect(fs.readdirSync(project.metaRoot)).toEqual([CONFIG_FILE]);
      expectNoGit();
    });
  });

  it("reports a final rename failure and leaves the previous configuration readable", async () => {
    await withProject(async (project, directory) => {
      const file = path.join(project.metaRoot, CONFIG_FILE);
      const original = { hostUrl: "https://example.invalid/host-a.git", docsUrl: "https://example.invalid/docs-a.git" };
      const replacement = { hostUrl: "https://example.invalid/host-b.git", docsUrl: "https://example.invalid/docs-b.git" };
      const first = await writeRepositories({ project, value: original });
      expect(first).toMatchObject({ ok: true, data: { path: file } });
      const originalBytes = fs.readFileSync(file);

      const mutableFs = createRequire(import.meta.url)("node:fs") as typeof fs;
      const rename = mutableFs.renameSync.bind(mutableFs);
      const missingSource = path.join(directory, "missing-rename-source");
      let targetRenames = 0;
      const fault = vi.spyOn(mutableFs, "renameSync").mockImplementation((from, to) => {
        if (to === file) {
          targetRenames += 1;
          // Exercise native rename with an absent source and the original destination.
          return rename(missingSource, to);
        }
        return rename(from, to);
      });
      try {
        syncBuiltinESMExports();
        const failed = await writeRepositories({ project, value: replacement });
        expect(failed).toMatchObject({
          ok: false, code: "WRITE_FAILED", error: expect.stringContaining(file), details: { effect: "none" },
        });
        expect(failed).toHaveProperty("error", expect.stringContaining("ENOENT"));
      } finally {
        fault.mockRestore();
        syncBuiltinESMExports();
      }

      expect(targetRenames).toBe(1);
      expect(fs.readFileSync(file)).toEqual(originalBytes);
      expect(fs.readdirSync(project.metaRoot)).toEqual([CONFIG_FILE]);
      expect(await readRepositories({ project })).toEqual(first);
      const retried = await writeRepositories({ project, value: replacement });
      expect(retried).toEqual({ ok: true, data: { path: file, repositories: { schema_version: 1,
        host: { url: replacement.hostUrl }, docs: { url: replacement.docsUrl, path: "project-docs" },
      } } });
      expect(await readRepositories({ project })).toEqual(retried);
      expectNoGit();
    });
  });

  it("distinguishes absent and malformed YAML and leaves its original bytes in place", async () => {
    await withProject(async (project) => {
      const file = path.join(project.metaRoot, CONFIG_FILE);
      expect(await readRepositories({ project })).toMatchObject({ ok: false,
        code: "REPOSITORIES_NOT_FOUND", error: expect.stringContaining(file), details: { effect: "none" },
      });
      expect(thrownError(() => readRepositories(project.cwd))).toMatchObject({
        code: "REPOSITORIES_NOT_FOUND", message: expect.stringContaining(file),
      });
      expect(fs.readdirSync(project.metaRoot)).toEqual([]);
      const secret = "yaml-private-value";
      const badYaml = Buffer.from("host: [https://user:" + secret + "@example.invalid/repo\n");
      fs.writeFileSync(file, badYaml);
      const failed = await readRepositories({ project });
      expect(failed).toMatchObject({ ok: false, code: "REPOSITORIES_INVALID",
        error: expect.stringContaining(file), details: { effect: "none" },
      });
      expect(JSON.stringify(failed)).not.toContain(secret);
      const legacy = thrownError(() => readRepositories(project.cwd));
      expect(legacy).toMatchObject({ code: "REPOSITORIES_INVALID", message: expect.stringContaining(file) });
      expect(legacy.message).not.toContain(secret);
      expect(fs.readFileSync(file)).toEqual(badYaml);
      expectNoGit();
    });
  });

  it("rejects unknown YAML keys and invalid stored fields without repairing them", async () => {
    await withProject(async (project) => {
      const file = path.join(project.metaRoot, CONFIG_FILE);
      const portable = {
        schema_version: 1,
        host: { url: "https://example.invalid/host.git" },
        docs: { url: "https://example.invalid/docs.git", path: "project-docs" },
      };
      for (const invalid of [
        { ...portable, unexpected: FIXTURE_SECRET },
        { ...portable, host: { ...portable.host, unexpected: FIXTURE_SECRET } },
        { ...portable, docs: { ...portable.docs, unexpected: FIXTURE_SECRET } },
        { ...portable, host: { ...portable.host, branch: "release/../main" } },
        { ...portable, docs: { ...portable.docs, path: "different-docs" } },
      ]) {
        const originalBytes = Buffer.from(JSON.stringify(invalid, null, 2) + "\n");
        fs.writeFileSync(file, originalBytes);
        const failure = await readRepositories({ project });
        expect(failure).toMatchObject({ ok: false, code: "REPOSITORIES_INVALID",
          error: expect.stringContaining(file), details: { effect: "none" },
        });
        expect(JSON.stringify(failure)).not.toContain(FIXTURE_SECRET);
        const legacy = thrownError(() => readRepositories(project.cwd));
        expect(legacy).toMatchObject({ code: "REPOSITORIES_INVALID", message: expect.stringContaining(file) });
        expect(legacy.message).not.toContain(FIXTURE_SECRET);
        expect(fs.readFileSync(file)).toEqual(originalBytes);
      }
      expectNoGit();
    });
  });

  it("rejects invalid replacements and linked metadata without writing either location", async () => {
    await withProject(async (project, directory) => {
      const value = { hostUrl: "https://example.invalid/h.git", docsUrl: "https://example.invalid/d.git" };
      const file = path.join(project.metaRoot, CONFIG_FILE);
      expect(await writeRepositories({ project, value })).toMatchObject({ ok: true });
      const before = fs.readFileSync(file);
      const replacementWithExtraField = { ...value, unexpected: true };
      for (const [replacement, code] of [
        [{ ...value, hostUrl: "https://user:secret@example.invalid/h.git" }, "REPOSITORIES_INVALID"],
        [{ ...value, docsBranch: "--upload-pack=bad" }, "REPOSITORIES_INVALID"],
        [replacementWithExtraField, "USAGE_ERROR"],
      ] as const) {
        expect(await writeRepositories({ project, value: replacement })).toMatchObject({
          ok: false, code, details: { effect: "none" },
        });
        expect(thrownError(() => writeRepositories(project.cwd, replacement))).toMatchObject({ code });
        expect(fs.readFileSync(file)).toEqual(before);
      }

      const actualMeta = path.join(directory, "actual-meta");
      fs.renameSync(project.metaRoot, actualMeta);
      fs.symlinkSync(actualMeta, project.metaRoot, "junction");
      expect(await readRepositories({ project })).toMatchObject({ ok: false, code: "REPOSITORIES_INVALID" });
      expect(await writeRepositories({ project, value })).toMatchObject({
        ok: false, code: "REPOSITORIES_INVALID", details: { effect: "none" },
      });
      expect(thrownError(() => readRepositories(project.cwd))).toMatchObject({ code: "REPOSITORIES_INVALID" });
      expect(thrownError(() => writeRepositories(project.cwd, value))).toMatchObject({ code: "REPOSITORIES_INVALID" });
      expect(fs.lstatSync(project.metaRoot).isSymbolicLink()).toBe(true);
      expect(fs.readFileSync(path.join(actualMeta, CONFIG_FILE))).toEqual(before);
      expectNoGit();
    });
  });
});
