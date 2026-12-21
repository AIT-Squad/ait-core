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
    const design = readme.split(/\r?\n### 分析、决定与逐层确认\r?\n/u)[1]?.split(/\r?\n### /u)[0] ?? "";
    expect(design).toContain('ait fsd decompose "[FSD]-product:checkout" "[FSD]-product-checkout" --evolution-file design-analyze.json');
    expect(design).toContain('ait tdd create "[TDD]-order_pricing" --parent "[FSD]-product:pricing" --evolution-file design-analyze.json');
    expect(readme).toMatch(/同一份 FSD 的两个职责[^\n]*分别采用这两种关系[^\n]*同一个职责混用[^\n]*写入前被拒绝/u);
    const quickstart = readme.split(/\r?\n### 第二轮迭代[^\n]*\n/u)[1]?.split(/\r?\n### /u)[0] ?? "";
    expect(quickstart).toMatch(/graph\.export\(\)[\s\S]*graph\.export\(\{ version: opened\.version \}\)/u);
    expect(quickstart).toMatch(/'specgraph', 'export'[\s\S]*'--version', \$opened\.version/u);
    expect(quickstart).toContain("userRequest");
    expect(readme).toMatch(/before_hash[^\n]*可省略[^\n]*真实旧摘要/u);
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
    expect(nextRound).toMatch(/edge\.rel === "details"[\s\S]*const parent = byUri\.get\(edge\.src\)[\s\S]*const tdd = byUri\.get\(edge\.dst\)[\s\S]*parent: parent\.chunk_id, id: tdd\.chunk_id/u);
    expect(nextRound).toMatch(/\$_\.rel -ceq 'details'[\s\S]*\$parent = \$byUri\[\$_\.src\][\s\S]*\$tdd = \$byUri\[\$_\.dst\][\s\S]*parent = \$parent\.chunk_id; id = \$tdd\.chunk_id/u);
    expect(nextRound).toMatch(/Read-Host "输入本轮用户原话"[\s\S]*userRequest=\$UserRequest/u);
    expect(nextRound).not.toMatch(/\.meta(?:\/|\\)/u);

    const delivery = readme.split(/\r?\n### 交付、生成与回执\r?\n/u)[1]?.split(/\r?\n### /u)[0] ?? "";
    expect(delivery).toMatch(/core\.delivery\.prepare\(\{ version, \.\.\.selection \}\)[\s\S]*await generate\(delivery\)[\s\S]*generationToken: delivery\.generation_token/u);
    expect(delivery).toMatch(/'codegen', 'prepare', \$owners\[0\]\.chunk_id[\s\S]*'codegen', 'receipt', '--generation-token', \$delivery\.generation_token/u);
    expect(delivery).toMatch(/contentMode:"references"[^\n]*--content-mode references/u);
    expect(delivery).toContain("两个入口默认使用完整内联正文");

    const acceptance = readme.split(/\r?\n### 受管 TEST 与合入\r?\n/u)[1]?.split(/\r?\n### /u)[0] ?? "";
    const [workflow = "", compatibility = ""] = acceptance.split("**旧显式验收入口。**");
    expect(workflow).toMatch(/首次开版后[\s\S]*ait acceptance set --runner-file test-runner\.json/u);
    expect(workflow).toContain("core.acceptance.set({runner})");
    expect(workflow).toMatch(/适用于每个 TEST 均只有一个必需运行项的项目/u);
    expect(workflow).toMatch(/后续版本沿用该配置[^\n]*当版有效图推导运行清单/u);
    expect(workflow).toMatch(/保存为项目共享的 `acceptance_runner`[\s\S]*后续版本沿用该配置[\s\S]*当版有效图推导运行清单/u);
    expect(workflow).toMatch(/`set` 和 `acceptance show` 的 `layered\.required_runs` 列出已知运行项[\s\S]*`layered\.uncovered_runs` 显示缺少当前有效通过证据的项[\s\S]*`layered\.plan` 可为 `null`[\s\S]*`set` 只配置，`show` 只读/u);
    expect(workflow).not.toMatch(/--plan-file|core\.acceptance\.set\(\{\s*command/u);

    expect(workflow).toMatch(/同一 TEST 属主只有一个必需运行项时[\s\S]*整文件继续用 `file`[\s\S]*单组继续用 `group`/u);
    expect(workflow).toMatch(/同一属主有多个必需运行项时[\s\S]*同一个 `ait-test-runner\/1` 对象中配置 `session`[\s\S]*把 `\{file\}` 作为独立参数传入/u);
    expect(workflow).toMatch(/只要测试选择中包含分组，就还需配置 `list`[\s\S]*列举绑定文件里的实际用例/u);
    expect(workflow).toContain("[Node API 共用入口](docs/node-api.md#共用入口的逐行协议)");
    expect(workflow).toContain("[CLI 运行器配置](docs/cli.md#配置项目运行器并绑定-test)");

    const runnerJson = workflow.match(/```json\r?\n([\s\S]*?)\r?\n```/u)?.[1] ?? "";
    expect(JSON.parse(runnerJson)).toMatchObject({
      protocol: "ait-test-runner/1",
      file: expect.arrayContaining(["run", "{file}"]),
      group: expect.arrayContaining(["run", "{file}", "{groupPattern}"]),
      list: expect.arrayContaining(["list", "{file}", "--json"]),
    });
    expect(workflow).toMatch(/graph\.artifacts\.set[^\n]*graph\.tests\.set[^\n]*test_chunk/u);
    expect(workflow).toMatch(/\{\s*"select"\s*:\s*"file"\s*\}/u);
    const selectedGroup = workflow.match(/"select"\s*:\s*\{\s*"group"\s*:\s*"([^"\n]+)"\s*\}/u)?.[1];
    expect(selectedGroup).toBeTruthy();
    expect(workflow.match(/describe\(\s*"([^"\n]+)"/u)?.[1]).toBe(selectedGroup);
    expect(workflow).toMatch(/acceptance show[^\n]*layered\.required_runs[^\n]*layered\.uncovered_runs/u);
    expect(workflow).toMatch(/分组 TEST 签收[^\n]*`list`[^\n]*实际用例/u);

    const steps = [...workflow.matchAll(/ait acceptance set --runner-file|graph\.tests\.set|整版回执核验后[^\n]*?(ait acceptance show)|ait version (?:confirm|merge)/gu)]
      .map(([text, command]) => command ?? text);
    expect(steps).toEqual([
      "ait acceptance set --runner-file", "graph.tests.set", "ait acceptance show",
      "ait version confirm", "ait version merge",
    ]);
    expect(workflow).toMatch(/独立验收与 `version confirm` 的最终确认各自计轮[^\n]*每个新轮次[^\n]*运行该版完整清单/u);
    expect(workflow).toMatch(/实际结果后立即保存[^\n]*所需准备及直接前置通过并成功保存后才启动后继/u);
    expect(workflow).toMatch(/用原入口继续未结束的一轮[^\n]*代码未变时[^\n]*保留已保存且仍适用的通过项[^\n]*只补失败、超时、未启动、未完成、未成功保存及随后解锁的项/u);
    expect(workflow).toMatch(/无法核实的准备只为仍需运行的项重做[^\n]*证据 ID 与起止时间沿用/u);
    expect(workflow).toMatch(/产品或测试代码变化、新版本、成功后主动重验[^\n]*全量新轮次/u);
    expect(workflow).toMatch(/多项 TEST 每次调用只为有可执行项的属主及其绑定文件启动一次 `session`[\s\S]*即使同轮补验只剩一项也沿用该入口/u);
    expect(workflow).toMatch(/入口内的各项共用同一次测试工具启动[\s\S]*逐行 JSON 报告各项的实际开始和终态[\s\S]*各项超时从自己的实际启动计时/u);
    expect(workflow).toMatch(/整轮通过须有 `passed:true`、`layered\.complete:true`[^\n]*每个必需 run 都有本轮真实有效的通过证据/u);
    expect(workflow).toMatch(/`ran` 表示本次调用是否启动过 TEST[\s\S]*`exitCode` 汇总实际启动项的退出状态/u);
    expect(workflow).toMatch(/按 `layered\.evidence` 的 `test_chunk` 与 `run_id` 查看每项状态、退出码、原因与时间[\s\S]*共用进程的启动次数和退出码不能代替逐项结果/u);
    expect(workflow).toMatch(/只有与实际选择匹配且可核实的结果才计入通过[\s\S]*未运行、跳过、过期、缺配置、非零退出以及缺失或冲突的报告均不能计入通过/u);
    expect(workflow).toMatch(/只调整失败项的超时[^\n]*承接其他通过项/u);
    expect(workflow).toMatch(/独立验收的通过结果不抵扣最终确认[^\n]*确认未完成时[^\n]*再次执行同一版本的 `version confirm`/u);
    expect(workflow).toMatch(/末项结果已保存且整轮证据仍有效[^\n]*核验整轮并完成正式确认[^\n]*无须启动新的 TEST 进程/u);
    expect(compatibility).toContain("ait acceptance set <command> --plan-file <UTF-8 JSON>");
    expect(compatibility).toContain("core.acceptance.set({command,plan})");

    const model = readme.split(/\r?\n### 模型阅读载体\r?\n/u)[1]?.split(/\r?\n### /u)[0] ?? "";
    expect(model).toMatch(/`core\.governance\.getPolicy\(\)`[^\n]*`ait version status --capabilities`[^\n]*`capabilities\.model_input`[^\n]*`1`/u);
    expect(model).toMatch(/`evolution`[^\n]*`kind:"analyze"`[^\n]*`contentMode:"model"`[^\n]*`--evolution-file`[^\n]*`"contentMode":"model"`/u);
    expect(model).toContain('core.fsd.confirm({reviewContext:true,contentMode:"model"})');
    expect(model).toContain("ait fsd confirm --review-context --content-mode model");
    expect(model).toContain('core.delivery.prepare({ownerChunkId,contentMode:"model"})');
    expect(model).toContain("ait codegen prepare <属主ID> --content-mode model");
    expect(model).toMatch(/`bundle_path`[^\n]*UTF-8 JSON[^\n]*先用指针的 `bytes` 和 `sha256` 核对文件字节，再取其中的 `text`/u);

    const modelExample = model.match(/```js\r?\n([\s\S]*?)\r?\n```/u)?.[1] ?? "";
    expect(modelExample).toMatch(/const policy = take\(await core\.governance\.getPolicy\(\)\);\s*if \(policy\.capabilities\?\.model_input !== 1\) \{\s*throw new Error\([^\n]+\);\s*\}[\s\S]*const context = take\(await core\.prd\.create\(/u);
    expect(modelExample).toMatch(/evolution:\s*\{[^}\n]*kind:\s*"analyze"[^}\n]*contentMode:\s*"model"[^}\n]*\}/u);
    expect(modelExample).toMatch(/context\.mode !== "discussion-context-model"[^\n]*context\.model_input\.mode !== "model-input"[\s\S]*await askModel\(context\.model_input\.text\)/u);

    expect(nextRound).toContain("includePendingOrigins:true");
    expect(nextRound).toContain("--include-pending-origins");
    expect(source("docs/node-api.md")).toContain("includePendingOrigins");
    expect(source("docs/cli.md")).toContain("--include-pending-origins");
  });
});
