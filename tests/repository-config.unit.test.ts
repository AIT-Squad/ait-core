import fs from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { executeGit, runGit, runGitSync } from "../src/git/runner.js";
import {
  readRepositories, validateBranchName, validateRepositoryUrl, writeRepositories,
} from "../src/init/repository-config.js";
import type { ProjectContext } from "../src/protocol/types.js";

vi.mock("../src/git/runner.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/git/runner.js")>(),
  executeGit: vi.fn(),
  runGit: vi.fn(),
  runGitSync: vi.fn(),
}));

const TEMP = path.resolve(os.tmpdir());
const CONFIG_FILE = "repositories.yaml";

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

describe("unit_repository_config", () => {
  it("preserves supported URL spellings and rejects malformed or secret-bearing values", () => {
    const local = path.join(TEMP, "space 中文", "repo.git");
    for (const url of ["https://github.com/AIT-Squad/ait-core.git", "https://[::1]/repo.git", "ssh://git@example.invalid/team/repo.git",
      "git@example.invalid:team/repo.git", pathToFileURL(local).href, local]) expect(validateRepositoryUrl(url)).toBe(url);
    for (const url of ["ext::unknown-command", "../relative.git", "https:example.invalid/repo.git", "https:/example.invalid/repo.git",
      "https:\\example.invalid\\repo.git", "https://example.invalid/repo name.git", "[repo](https://example.invalid/repo.git)",
      "<https://example.invalid/repo.git>", "https://user:FIXTURE_SECRET@example.invalid/docs.git", "https://example.invalid/docs.git?token=secret"]) {
      expect(() => validateRepositoryUrl(url)).toThrowError(expect.objectContaining({ code: "REPOSITORIES_INVALID" }));
    }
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

      const hostUrl = path.join(project.cwd, "host.git");
      const docsUrl = path.join(project.cwd, "docs.git");
      const replaced = writeRepositories(project.cwd, { hostUrl, docsUrl });
      expect(replaced).toEqual({ path: file, repositories: { schema_version: 1,
        host: { url: hostUrl }, docs: { url: docsUrl, path: "project-docs" },
      } });
      const replacementBytes = fs.readFileSync(file);
      expect(replacementBytes).not.toEqual(originalBytes);
      expect(readRepositories(project.cwd)).toEqual(replaced);
      expect(await readRepositories({ project })).toEqual({ ok: true, data: replaced });
      expect(fs.readFileSync(file)).toEqual(replacementBytes);

      expect(await writeRepositories({ project, value: original })).toEqual(first);
      expect(fs.readFileSync(file)).toEqual(originalBytes);
      expect(await readRepositories({ project })).toEqual(first);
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
      expect(fs.readdirSync(project.metaRoot)).toEqual([]);
      const secret = "yaml-private-value";
      const badYaml = Buffer.from("host: [https://user:" + secret + "@example.invalid/repo\n");
      fs.writeFileSync(file, badYaml);
      const failed = await readRepositories({ project });
      expect(failed).toMatchObject({ ok: false, code: "REPOSITORIES_INVALID",
        error: expect.stringContaining(file), details: { effect: "none" },
      });
      expect(JSON.stringify(failed)).not.toContain(secret);
      expect(fs.readFileSync(file)).toEqual(badYaml);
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
        expect(fs.readFileSync(file)).toEqual(before);
      }

      const actualMeta = path.join(directory, "actual-meta");
      fs.renameSync(project.metaRoot, actualMeta);
      fs.symlinkSync(actualMeta, project.metaRoot, "junction");
      expect(await readRepositories({ project })).toMatchObject({ ok: false, code: "REPOSITORIES_INVALID" });
      expect(await writeRepositories({ project, value })).toMatchObject({
        ok: false, code: "REPOSITORIES_INVALID", details: { effect: "none" },
      });
      expect(fs.lstatSync(project.metaRoot).isSymbolicLink()).toBe(true);
      expect(fs.readFileSync(path.join(actualMeta, CONFIG_FILE))).toEqual(before);
      expectNoGit();
    });
  });
});
