// [TDD]-ordinary_project_fixture:TEST

import { execFileSync } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readChunk } from "../src/doc-model/chunk-parser.js";
import { VersionMetaSchema } from "../src/doc-model/schemas.js";
import { loadModel } from "../src/foundation/yaml.js";
import type { Result } from "../src/protocol/types.js";
import { readMutationSnapshot, readSpecSnapshot, readVersionIdentity } from "../src/specgraph/snapshot.js";
import { createLifecycleWorkspace, readOrdinaryProjectSeed, writeOrdinaryProjectSeed } from "./fixtures/lifecycle.js";

const seedPath = new URL("./fixtures/ordinary-project/seed.json", import.meta.url);
const baseline = { kind: "baseline" } as const;
const version = { kind: "version", id: "v0.1" } as const;
const views = [
  { ref: baseline, docsPath: "project-docs/docs" },
  { ref: version, docsPath: `project-docs/versions/${version.id}` },
];
const prd = "[PRD]-greeting";
const fsd = "[FSD]-greeting";
const tdd = "[TDD]-greeting";
const specs = [
  { id: prd, file: `prd/${prd}.md`, heading: "Greeting program" },
  { id: fsd, file: `fsd/${fsd}.md`, heading: "Greeting module" },
  { id: tdd, file: `tdd/${tdd}.md`, heading: "Node greeting entrypoint" },
];
const scope = { ids: specs.map(({ id }) => id), files: [] };
const workspaces: ReturnType<typeof createLifecycleWorkspace>[] = [];

function expandProject() {
  const workspace = createLifecycleWorkspace({ initializeGit: false });
  workspaces.push(workspace);
  writeOrdinaryProjectSeed(workspace.project.cwd);
  return workspace.project;
}

function readData<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(`${result.code}: ${result.error}`);
  return result.data;
}

afterEach(() => {
  for (const workspace of workspaces.splice(0)) workspace.cleanup();
});

describe("unit-ordinary_project_fixture", () => {
  it("runs the expanded greeting program and its bundled tests with Node", () => {
    const { cwd } = expandProject();
    const manifest = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8")) as { main: string };
    const options = { cwd, encoding: "utf8", timeout: 10_000, windowsHide: true } as const;

    expect(manifest.main).toBe("src/main.mjs");
    expect(execFileSync(process.execPath, [manifest.main], options)).toBe("Hello, world!\n");
    expect(execFileSync(process.execPath, [manifest.main, "Ada"], options)).toBe("Hello, Ada!\n");
    execFileSync(process.execPath, ["--test", "tests/main.test.mjs", "tests/cli.test.mjs"], options);
  });

  it("reads matching specifications, indexes, and relations in the baseline and published version", async () => {
    const project = expandProject();

    expect(readData(await readVersionIdentity({ project, version: version.id }))).toEqual({
      version: version.id,
      phase: "merged",
      merged: true,
      basedOn: null,
    });

    for (const { ref, docsPath } of views) {
      const indexed = readData(await readMutationSnapshot({ project, version: ref, scope }));
      const snapshot = readData(await readSpecSnapshot({ project, version: ref }));
      const indexedNodes = new Map(indexed.index.chunks.map(({ id, file }) => [id, file]));
      const graphNodes = new Map(indexed.graph.nodes.map(({ id, file }) => [id, file]));

      expect(indexed.version).toEqual(ref);
      expect(indexed.projection).toBe("indexed/1");
      if (ref.kind === "version") {
        const metadata = loadModel(join(project.metaRoot, "versions", `${ref.id}.yaml`), VersionMetaSchema);
        expect(metadata).toMatchObject({
          projection: indexed.projection,
          lifecycle: { mutationRevision: indexed.mutationRevision },
        });
      }
      expect(indexedNodes).toEqual(graphNodes);
      expect(indexed.graph.edges).toHaveLength(2);
      expect(indexed.graph.edges).toEqual(expect.arrayContaining([
        { src: prd, dst: fsd, rel: "derives" },
        { src: `${fsd}:format`, dst: tdd, rel: "details" },
      ]));
      expect(snapshot.edges).toEqual(indexed.graph.edges);
      expect(indexed.graph.artifacts).toEqual(expect.arrayContaining([
        { owner: tdd, target: "src/main.mjs" },
        { owner: `${fsd}:TEST`, target: "tests/cli.test.mjs" },
        { owner: `${tdd}:TEST`, target: "tests/main.test.mjs" },
      ]));

      for (const { id, file, heading } of specs) {
        const path = `${docsPath}/${file}`;
        const chunk = readData(readChunk({ snapshot, chunk: id, projection: "full" }));
        const indexedChunk = indexed.index.chunks.find((row) => row.id === id);
        const document = indexed.documents.find((row) => row.file === file);

        expect(indexedNodes.get(id)).toBe(file);
        expect(indexed.origins).toContainEqual({ file, path });
        expect(document).toMatchObject({ content: readFileSync(join(project.cwd, path), "utf8"), version: ref });
        expect(indexed.index.documents).toContainEqual({ file, sha256: document?.sha256 });
        expect(chunk.source).toMatchObject({ file, chunk: id, version: ref });
        expect(indexedChunk).toMatchObject({ id, file, range: { sha256: chunk.source.sha256 } });
        expect(chunk.content).toContain(`## ${heading}`);
      }
    }
  });

  it("preserves every seed member's bytes across independent expansions", () => {
    const original = readFileSync(seedPath);
    const { files } = readOrdinaryProjectSeed();
    const first = expandProject();
    const second = expandProject();

    for (const [file, content] of Object.entries(files)) {
      expect(readFileSync(join(first.cwd, file)), file).toEqual(Buffer.from(content, "utf8"));
      expect(readFileSync(join(second.cwd, file)), file).toEqual(Buffer.from(content, "utf8"));
    }
    const edited = join(first.cwd, "src/main.mjs");
    writeFileSync(edited, "// Edited in the first expansion\n", "utf8");
    expect(readFileSync(edited, "utf8")).toBe("// Edited in the first expansion\n");

    for (const [file, content] of Object.entries(files)) {
      expect(readFileSync(join(second.cwd, file)), file).toEqual(Buffer.from(content, "utf8"));
    }
    expect(readFileSync(seedPath)).toEqual(original);
  });

  it.each([
    { ref: baseline, member: `project-docs/docs/fsd/${fsd}.md`, reported: `fsd/${fsd}.md` },
    { ref: baseline, member: "project-docs/.meta/chunks-index.yaml" },
    { ref: baseline, member: "project-docs/.meta/specgraph.yaml" },
    { ref: version, member: `project-docs/.meta/chunks-index-${version.id}.yaml` },
  ])("reports missing $member from the indexed reader", async ({ ref, member, reported = member }) => {
    const project = expandProject();
    rmSync(join(project.cwd, member));

    expect(await readMutationSnapshot({ project, version: ref, scope })).toMatchObject({
      ok: false,
      code: "SOURCE_MISSING",
      details: { issues: [expect.objectContaining({ file: reported })] },
    });
  });
});
