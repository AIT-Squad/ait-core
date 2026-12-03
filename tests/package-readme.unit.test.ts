import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function source(file: string): string {
  return fs.readFileSync(path.join(ROOT, file), "utf8");
}

describe("unit_package_readme", () => {
  it("keeps existing README local links, source/tarball entry instructions and authentication boundaries readable", () => {
    const readme = source("README.md");
    const localFiles: string[] = [];
    for (const match of readme.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)) {
      const link = match[1]!;
      if (/^(?:https?:|#)/.test(link)) continue;
      const file = link.split("#")[0]!;
      localFiles.push(file);
      expect(fs.existsSync(path.resolve(ROOT, file)), link).toBe(true);
    }
    expect(localFiles).toEqual(expect.arrayContaining(["docs/node-api.md", "docs/cli.md"]));
    expect(readme).toMatch(/npm|tarball/); expect(readme).toMatch(/clone/); expect(readme).toMatch(/credential|凭据/);
    expect(readme).not.toMatch(/password:\s*['"][^'"]+['"]/);
    expect(readme).toMatch(/完整 PRD/u);
    const quickstart = readme.split(/\r?\n### 第二轮迭代[^\n]*\n/u)[1]?.split(/\r?\n### /u)[0] ?? "";
    expect(quickstart).toMatch(/graph\.export\(\)[\s\S]*graph\.export\(\{ version: opened\.version \}\)/u);
    expect(quickstart).toMatch(/'specgraph', 'export'[\s\S]*'--version', \$opened\.version/u);
    expect(quickstart).toContain("userRequest");
    expect(readme).toMatch(/before_hash[^\n]*可省略[^\n]*真实旧摘要/u);
    expect(readme).toMatch(/同一入口[^\n]*代码未变[^\n]*补验[^\n]*证据 ID 与起止时间沿用[^\n]*全量新轮次/u);
    const delivery = readme.split(/\r?\n### 交付、生成与回执\r?\n/u)[1]?.split(/\r?\n### /u)[0] ?? "";
    expect(delivery).toMatch(/artifact_binding\.owner[^\n]*chunk_id[^\n]*artifact_binding\.target[^\n]*containingChunk/u);
    expect(delivery).toMatch(/tdd-test[^\n]*TDD 全文[^\n]*现有代码[^\n]*现有单测文件内容/u);
    expect(delivery).toMatch(/tested_file[^\n]*只读[^\n]*absent/u);
    expect(delivery).toMatch(/tddRootId[^\n]*旧图[^\n]*ownerChunkId[^\n]*三类属主/u);
    expect(readme).toMatch(/source_graph_schema:"ait-specgraph\/1"[^\n]*target_graph_schema:"ait-specgraph\/2"[^\n]*target_owner_chunk/u);
  });

  it("uses the package and lock release consistently while keeping source, install and project identifiers distinct", () => {
    const readme = source("README.md");
    const manifest = JSON.parse(source("package.json")) as { name: string; version: string; engines: { node: string } };
    const lock = JSON.parse(source("package-lock.json")) as { version: string; packages: Record<string, { version: string }> };
    expect(manifest).toMatchObject({ name: "ait-core", engines: { node: ">=22" } });
    expect(lock.version).toBe(manifest.version);
    expect(lock.packages[""]?.version).toBe(manifest.version);
    expect(readme).toContain(manifest.name + " " + manifest.version);
    expect(readme).toContain("Node.js " + manifest.engines.node);
    expect(readme).toMatch(/npm ci\r?\nnpm run typecheck\r?\nnpm run build\r?\nnpm test\r?\nnpm pack/u);
    const tarball = `${manifest.name}-${manifest.version}.tgz`;
    expect(readme).toContain(`npm install "/absolute/path/to/${tarball}"`);
    expect(source("docs/cli.md")).toContain(tarball);
    expect(readme).toMatch(/AIT 项目版本 [^\n]*ait --version/u);
    expect(readme).toMatch(/项目 Git 标签与代码提交[^\n]*docs_ref[^\n]*code_result/u);
    expect(readme).toMatch(/Python AIT 历史项目[^\n]*legacy-v019/u);
  });

  it("locates the second-round module by exported edge URIs and carries AIT results into generation and receipt", () => {
    const readme = source("README.md");
    const nextRound = readme.split(/\r?\n### 第二轮迭代[^\n]*\n/u)[1]?.split(/\r?\n### /u)[0] ?? "";
    expect(nextRound).toMatch(/graph\.specs\.map\(node => \[node\.uri, node\]\)/u);
    expect(nextRound).toMatch(/edge\.rel === "decomposes"[\s\S]*byUri\.get\(edge\.src\)[\s\S]*byUri\.get\(edge\.dst\)[\s\S]*parentSplit: parent\.chunk_id, childRootId: child\.chunk_id/u);
    expect(nextRound).toMatch(/\$byUri\.Add\(\$node\.uri, \$node\)[\s\S]*\$byUri\[\$_\.src\][\s\S]*\$byUri\[\$_\.dst\]/u);
    expect(nextRound).toMatch(/Read-Host "输入本轮用户原话"[\s\S]*userRequest=\$UserRequest/u);
    expect(nextRound).not.toMatch(/\.meta(?:\/|\\)/u);

    const delivery = readme.split(/\r?\n### 交付、生成与回执\r?\n/u)[1]?.split(/\r?\n### /u)[0] ?? "";
    expect(delivery).toMatch(/core\.delivery\.prepare\(\{ version, \.\.\.selection \}\)[\s\S]*await generate\(delivery\)[\s\S]*generationToken: delivery\.generation_token/u);
    expect(delivery).toMatch(/'codegen', 'prepare', \$owners\[0\]\.chunk_id[\s\S]*'codegen', 'receipt', '--generation-token', \$delivery\.generation_token/u);
    expect(delivery).toMatch(/contentMode:"references"[^\n]*--content-mode references/u);
    expect(nextRound).toContain("includePendingOrigins:true");
    expect(nextRound).toContain("--include-pending-origins");
    expect(source("docs/node-api.md")).toContain("includePendingOrigins");
    expect(source("docs/cli.md")).toContain("--include-pending-origins");
  });
});
