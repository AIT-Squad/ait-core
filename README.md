# ait-core

ait-core 是以 TypeScript 实现的 Node 机制核心，提供 chunk 级规格版本控制与实现编排。PRD、FSD、TDD 是规格文档；TDD 的 `target_file` 指向生成制品，可以是源码、测试或其他文件。主线为：

```text
PRD → FSD（可递归分解）→ TDD（一文件一映射）→ 上下文交付 → 宿主生成制品
```

core 提供库与 `ait` CLI；CLI 直接适配同一公共 Node API。ait-pi、ait-skill 是独立的宿主胶水，负责模型调用、工具接入和实际拦截；core 不调用 LLM、不创建 agent、不生成内容。

本文适用于 **0.4.1** 公共接口。0.3.0 在 0.2.0 一次性迁移后的对象 API 上增加了双仓克隆与共享仓库配置能力，0.3.1 修正了仓库 URL 校验、原始 origin 识别和 Git 错误展示；0.4.0 统一了 Git 执行与凭据准备，0.4.1 补全缺少 credential helper 时的显式引导，两者均保持既有 47 个公共方法。完整参数、默认值、返回值、错误和流程示例见：

- [Node API 参考](docs/node-api.md)：`createCoreApi` 分组接口、内存交付和宿主接入。
- [CLI 参考](docs/cli.md)：命令行参数、文件交付和纯 CLI 回执闭环。

## 构建、安装与升级

需要 **Node.js >=22**、npm 和已安装的系统 Git。ait-core 通过 `simple-git` 调用原生 Git；它不是 Git 的替代实现。开发期优先从本地 tarball 安装。源码目录中的完整检查与打包顺序是：

```sh
npm ci
npm run typecheck
npm run build
npm test
npm pack
```

源码交付还必须在不复用 `node_modules` 的干净源码副本中，以仓库提交的 `package-lock.json` 执行 `npm ci`，并继续完成 typecheck 与 build。已有依赖目录中的回归通过或已打出的 tarball 可证明相应环境/制品可用，但不能替代 fresh-source 锁文件验收；若 `npm ci` 报告锁文件缺项或与 `package.json` 不一致，应修复并提交锁文件后重新执行 `npm ci`，不要删除锁文件或使用 `--force` 掩盖问题。

首次干净安装需要能从锁文件记录的来源取得依赖：可使用已包含所需包的可信 npm 缓存，否则需要网络访问 registry。离线或权限受限时，即使部分可选依赖未落地或安装过程表面成功，也不能据此断言依赖闭包完整；应结合锁文件闭包检查与干净 `npm ci` 结果确认。v0.16 曾修复源码锁缺项并补强该验证路径；当时 npm 包版本保持 **0.3.0**，运行时 API 和依赖范围未变。当前 npm 包版本为 **0.4.1**。

完整测试依赖构建产物，`npm test` 的 `pretest` 会先构建；`npm pack` 的 `prepack` 也会构建。构建失败时不能用陈旧产物作为验收依据。以 `npm pack` 输出的实际 `.tgz` 文件名为准，下面路径需替换成该文件的绝对路径。

对已有项目或准备执行 `init` 的项目，可在项目根本地安装：

```sh
npm install "/absolute/path/to/ait-core-0.4.1.tgz"
npm ls ait-core --depth=0
npm exec -- ait --version
```

安装同时提供 ESM 库、TypeScript 声明、`ait` bin 和两份参考文档；运行不依赖 Python。升级时在同一项目安装新打包文件，再核验包版本：

```sh
npm install "/absolute/path/to/ait-core-new-version.tgz"
npm ls ait-core --depth=0
```

安装验收须使用真实 tarball，并分别验证 Node API 与纯 CLI 各自完成规格写入、交付、实际制品生成、回执、验收、确认和合入；混合入口流程不能替代这两项检查。上述命令是检查方法，不表示已执行本次全量验收、真实 Python 项目接管或 LLM 生成验证，也不表示已发布到 registry。

从已有 AIT 文档仓恢复项目时，先在项目根之外安装 AIT（例如全局安装本地 tarball），然后创建并进入一个**空的最终项目根**，直接在当前目录执行：

```sh
npm install --global "/absolute/path/to/ait-core-0.4.1.tgz"
mkdir restored-project
cd restored-project
ait clone <docs-url> [--host-url <url>] [--branch <host-branch>] [--docs-branch <docs-branch>] [--git-username <account>]
```

`clone` 不接受额外的目标目录参数。它先把文档仓检出到当前目录的 `project-docs/`，再读取 `project-docs/.meta/repositories.yaml`，在当前目录就地恢复宿主代码仓。`--host-url`、`--branch` 只覆盖本次恢复；`--docs-branch` 选择本次文档分支。未指定分支时使用对应远端的默认分支，不假定 `main` 或 `master`。

仓库身份核对和成功结果使用 Git 本地配置中记录的原始 `remote.origin.url`。Git 仍可按用户已有的 `url.*.insteadOf` 规则把该地址重写为实际传输端点，但重写后的地址不替代原始 origin，也不会造成恢复身份的误判。Git 失败信息会保留经过安全处理的正常地址主机与路径以便定位，并遮蔽 userinfo、查询参数、片段等可能含凭据的部分；显示内容不是传给 Git 的占位符，也不能据此断言网络或 TLS 故障的根因。

克隆不安装项目依赖、不运行验收命令或仓库脚本。中途失败可能保留已成功的 `project-docs/`、宿主 `.git` 或本地恢复记录；这不是整个双仓操作的原子回滚。保留现场并在同一目录以完全相同的参数重试，core 会核对恢复记录与两个仓库的实际状态后续跑；未记录、参数或现场不一致时会拒绝覆盖。这些记录是本地进度事实，不是身份或凭据认证。

### Git 凭据与非交互传输

所有 Git 传输本身保持非交互：ait-core 禁用 Git 终端提示、askpass 和 `credential.interactive`，不把密码或 token 放入命令参数、远端 URL、进度或日志。AIT 的 CLI 提示是传输开始前的显式凭据准备界面，不会把 Git 子进程切换成交互模式。AIT 不依赖 Git Credential Manager（GCM）、提供商账号 API 或自建密码库；凭据的保存和读取使用标准 Git `credential.helper`。已有 helper 会原样保留，GCM 可以作为用户自行选择的 helper，但不是必需组件。

对于 HTTP(S) 远端，AIT 按以下顺序处理：

1. 解析 Git 实际使用的有效端点，并通过标准 `git credential fill` 查询对应账号的已有凭据；已有可用凭据时直接执行原命令。
2. 读取操作没有匹配凭据时，先做一次禁用 helper 的匿名读取探测；公开仓库可继续而不询问。写入操作不会用读取探测推断写权限。
3. 确认需要认证时，AIT 才进入凭据准备。已有 helper 时请求账号和密码或 token，经该 helper 保存并回读验证，然后重试一次原操作。
4. 没有 helper 且 CLI 可交互时，AIT 先显示安全的仓库 URL，并明确说明标准 Git `store` 会把凭据以明文写入用户的 `~/.git-credentials`（或现有 XDG store），配置只按该 HTTP(S) 仓库 URL 写入用户 Git 配置并启用 `useHttpPath`。此确认默认拒绝；只有用户明确同意后才继续询问用户名和隐藏的密码/token。拒绝或取消不会写入 Git 配置或凭据。
5. 同意后，AIT 为该仓库配置 URL 作用域的 `credential.helper=store`，保存并回读核验凭据，再执行原操作；不会启用无作用域的全局 helper，也不会覆盖已有 helper。宿主未同意存储或 helper 配置仍不可用时返回 `GIT_CREDENTIAL_HELPER_REQUIRED` 或 `GIT_CREDENTIAL_STORE_FAILED`，不会假称已保存。

CLI 仅在 stdin 和 stderr 都是 TTY 时显示用户名及隐藏的密码/token 提示；取消返回 `GIT_AUTH_CANCELLED`。在 CI、管道或其他非 TTY 环境中不会提示，缺少凭据时稳定返回 `GIT_AUTH_REQUIRED`。`ait clone` 和 `ait push` 可用 `--git-username <account>` 选择或约束账号；该值只是本次调用的账号提示，不会枚举或轮试凭据库中的所有账号。多账号环境中，如果已有账号被拒绝或没有权限，最多允许调用方明确选择另一个账号并重试一次。

Node 集成默认同样不提示。需要准备凭据时，使用 `createCoreApi({ gitUsername, onCredential })`；回调收到安全 URL、读写操作、原因、账号提示、尝试次数和 `canStore`。已有 helper 时 `canStore:true`，回调返回 `{username,password}` 或 `null`。缺少 helper 时 `canStore:false`；宿主只有在已经取得用户对上述仓库作用域明文 Git store 的知情同意后，才应返回 `{username,password,storage:"store"}`。省略 `storage` 不会配置 helper，`null` 表示取消且不写配置或凭据。回调只在宿主主线程执行，可以是异步函数；不得从该回调重入同一 AIT 写操作。SSH、scp 和本地/file 远端不请求 HTTP 用户名密码，继续使用预配置的 SSH key 或 agent，并保持非交互。

认证相关稳定错误码包括 `GIT_AUTH_REQUIRED`、`GIT_AUTH_CANCELLED`、`GIT_AUTH_REJECTED`、`GIT_REMOTE_ACCESS_DENIED`、`GIT_REMOTE_ACCESS_UNDETERMINED`、`GIT_CREDENTIAL_HELPER_REQUIRED` 和 `GIT_CREDENTIAL_STORE_FAILED`。明确的权限拒绝不会删除已有凭据；404、repository-not-found、TLS、连接失败等不能安全判断为“密码错误”的情况不会触发盲目换号或擦除凭据。`clone` 的认证码作为操作错误向上传递；`push` 仍按宿主仓与文档仓分别把失败码和原因写入各自的 `detail`，调用方必须逐仓检查结果。

新项目没有可克隆的文档仓时，在尚未纳管的项目根初始化：

```sh
npm exec -- ait init --name demo
npm exec -- ait init --check
```

之后从包含 `project-docs/` 的项目根运行命令，不要进入 `project-docs/` 运行。也可使用初始化或克隆生成的项目本地 wrapper：POSIX 为 `./project-docs/.ait/ait-cli`，Windows 为 `.\project-docs\.ait\ait-cli.cmd`。已有项目无需重复初始化；需要更新 wrapper 时使用 `npm exec -- ait init --refresh-wrapper`。初始化不会自动创建活动版本；无活动版本时不带版本参数的 `state` 返回 `NO_VERSION`。

维护者应在发布可克隆的文档仓前，先在现有项目根写入共享仓库关联：

```sh
ait repos set --host-url <host-url> --docs-url <docs-url> [--host-branch <branch>] [--docs-branch <branch>]
ait repos show
```

`repos set` 是完整替换，省略的可选分支不会从旧配置合并回来。它只原子写入 `project-docs/.meta/repositories.yaml`，不修改 Git remote，也不自动 commit 或 push。因此要让新机器的 `clone` 读到配置，必须由维护者事先将该文件提交并推送到文档仓。共享配置不得包含 token、密码或私钥。

## 公共 Node 接口

只从包根 `ait-core` 导入。包根运行时仅导出以下两个函数，公共类型随包提供：

| 接口 | 用途 |
| --- | --- |
| `createCoreApi(options?)` | 创建分组 client，提供项目初始化/克隆/仓库配置、版本、规格、图、检索、状态、交付、回执、验收和治理能力。 |
| `dispatch(argv, options?)` | 命令行适配入口，返回 `Promise<CliDispatchResult>`；Node 集成直接调用 client 方法。 |

公开类型包括 `CoreApi`、`CoreApiOptions`、`GitCredentialRequest`、`GitCredentialResponse`、`GitCredentialHandler`、`ApiResult<T>`、`CoreProgressEvent`、`MemoryDelivery`、`DeliveryPointer`、`GenerationReceipt` 及各方法的输入和读模型。内部模块不属于公开接口。

`createCoreApi()` 绑定**创建时的 `process.cwd()`**，后续不随 `process.chdir()` 改变目标。请在宿主项目根创建 client，无需拼装内部项目路径；不接受 `cwd` 或 `root` 选项。导入和创建 client 不执行文件读写，项目解析延迟到实际调用，因此空目录可调用 `core.project.init()` 或 `core.project.clone({docsUrl})`。`dispatch` 每次调用使用当时的当前目录。

业务输入使用单个对象和 camelCase 字段，无参数方法可直接调用。除同步纯函数 `core.guard.evaluate(...)` 外，方法均返回 `Promise<ApiResult<T>>`。成功为 `{ok:true,data}`，失败为 `{ok:false,code,error}`；先检查 `ok` 再取数据。工厂的非法选项同步抛出 `USAGE_ERROR`，方法的非法输入返回错误信封。

以下 ESM 示例可放在 `.mjs` 文件或 `"type": "module"` 的项目中。调用前应位于已初始化的项目根，目标 TDD 已确认。`generateAndTest` 由宿主提供：接收完整正文，限制生成器只能写入 `targetFile`，生成并完成制品测试后才返回，失败时拒绝 Promise。

```js
import { createHash } from "node:crypto";
import path from "node:path";
import { createCoreApi } from "ait-core";

function unwrap(result) {
  if (!result.ok) {
    throw Object.assign(new Error(result.error), { code: result.code });
  }
  return result.data;
}

export async function generateFromSpec(tddRootId, generateAndTest) {
  const core = createCoreApi();
  const session = unwrap(await core.session.get());
  const delivery = unwrap(await core.delivery.prepare({ tddRootId }));
  // 默认 output: "memory"，content 已是完整正文，不读 bundle 文件。
  if (delivery.target_state === "unreadable") {
    throw new Error("目标文件不可读，处理后重新准备交付");
  }
  const bytes = Buffer.from(delivery.content, "utf8");
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  if (bytes.length !== delivery.bytes || sha256 !== delivery.sha256) {
    throw new Error("生成上下文的字节数或 SHA-256 不匹配");
  }

  const targetFile = path.resolve(session.project_root, delivery.target_file);
  const guard = unwrap(core.guard.evaluate({
    toolName: "write",
    input: { path: targetFile },
  }));
  if (guard.decision === "block") throw new Error(guard.reason ?? "写入被阻止");

  await generateAndTest({ bundle: delivery.content, targetFile, session });
  const receipt = unwrap(await core.generation.registerReceipt({
    generationToken: delivery.generation_token,
  }));
  const verification = delivery.version === null
    ? null
    : unwrap(await core.generation.verifyReceipts({ version: delivery.version }));
  return { receipt, verification };
}
```

`prepare` 默认选活动版本，无活动版本时交付基线（`version:null`）。内存交付不创建 bundle 中间文件，但会登记交付元数据并签发 `generation_token`，不是只读调用。`target_state` 区分 `loaded/absent/unreadable`；宿主完整接收 `content` 后再启动生成器，不用摘要代替正文。

文件模式 `core.delivery.prepare({tddRootId,output:"file"})` 与内存模式共用正文和门禁，返回仓外 `bundle_path` 指针。CLI 固定使用文件模式。同一 TDD 再次交付会使旧令牌和回执失效；调用方应保留完整交付与令牌，丢失后重新 prepare。令牌签发已包含在 prepare 内，不提供独立公共签发接口。

API 和 CLI 只返回事实，没有 `next_action`、`next_call` 或 `required_next_call`；`session.text` 也不包含接续指令。宿主决定讨论、生成、测试及确认的顺序，core 继续执行相位、令牌、图和合入门禁。

可选 `createCoreApi({onProgress(event) { /* 展示实际阶段 */ }})` 报告操作、阶段和状态；耗时操作不阻塞宿主事件循环。远端凭据选项 `gitUsername` 与 `onCredential` 的使用边界见上文。进度回调只用于展示，不从回调重入写 API。同一项目的 AIT 写操作仍须串行完成。API 与 CLI 均不支持取消，不接受 `signal`、`AbortSignal` 或 `cancel`；外部终止不承诺撤销既有副作用。

## 规格到制品的流程

以下是纯 CLI 命令模板：`ait` 指已安装的 bin，本地安装可用 `npm exec -- ait` 或项目 wrapper 替代。示例使用独立于初始化根的新功能根 `[PRD]-feature`、`[FSD]-feature`，FSD 草稿需包含叶 split `[FSD]-feature:implementation`。版本号、ID、草稿路径和令牌须替换为实际值。每次无正文 `create` 返回讨论背景和 `context_token`，先据此讨论并准备草稿，再携带**同一意图**的令牌写入。可直接运行的完整示例见 [CLI 参考](docs/cli.md)。

```sh
ait version create v0.1

ait prd create "[PRD]-feature"
ait prd create "[PRD]-feature" --content-file "/absolute/path/to/prd.md" --context-token "PRD_CONTEXT_TOKEN"
ait prd confirm

ait fsd create "[FSD]-feature" --parent "[PRD]-feature"
ait fsd create "[FSD]-feature" --parent "[PRD]-feature" --content-file "/absolute/path/to/fsd.md" --context-token "FSD_CONTEXT_TOKEN"
ait fsd confirm

ait tdd create "[TDD]-feature" --parent "[FSD]-feature:implementation"
ait tdd create "[TDD]-feature" --parent "[FSD]-feature:implementation" --content-file "/absolute/path/to/tdd.md" --context-token "TDD_CONTEXT_TOKEN"
ait tdd confirm

ait codegen prepare "[TDD]-feature" --version v0.1
# 核对 bundle_path 文件的 bytes 和 sha256，完整读取正文。
# 调用方按规格生成唯一 target_file 并测试，保留本次 generation_token。
ait codegen receipt --generation-token "GENERATION_TOKEN"
ait codegen verify --version v0.1

ait acceptance set "npm test"
ait acceptance run
ait version confirm v0.1
ait version merge v0.1
```

`codegen prepare` 返回文件指针和令牌，不在 stdout 展开正文；目标状态在 bundle 中。`codegen receipt` 由 core 读取实际制品并计算 hash，调用方不能提交自填的 `artifact_sha256`。`codegen verify` 要求版本参数，不提供基线核验模式。流程无需 Node 回执桥接或手写元数据。

`npm test` 仅适用于该脚本确实完成制品验收的项目；请配置实际可用的验收命令。未配置时返回 `ran:false`，跳过不能作为业务正确性证明。上面每一步都应检查结果后再继续，回执核验还须检查 `enforcement/passed/findings`。Node 和 CLI prepare 共用交付规则；重复调用须使用新的交付和令牌。

需要递归分解时使用 `fsd decompose`；PRD 需求正文须带用户故事和编号验收标准，FSD 维护合法派生关系，TDD 须声明唯一 `target_file`。`--content-file` 与 `--content` 互斥；背景或意图改变后需重新取令牌。

返工使用对应的 `prd revert`、`fsd revert` 或 `tdd revert`，随后重新取背景、写入并逐层确认。整版撤销使用 `ait version revert <version> --confirm`；未合入版本会清理工作区，已合入版本涉及双仓回滚。不要直接修改受 AIT 管理的规格或索引来绕过流程。

`version confirm` 校验并持久化确认计划、绑定制品提交，宿主 Git 仓有未提交变更时会主动提交；`version merge` 才提升规格基线。确认后判定输入发生变化会使计划过期，需要重新确认。仅完成规格文档周期不能替代包含实际制品、回执和验收的完整自举。

## 结果与错误处理

除 `baseline-summary` 成功时的展示外，CLI stdout 为单个 JSON 信封，进度写入 stderr，退出码仅随外层 `ok` 为 `0/1`。`baseline-summary` 始终返回摘要，默认输出 YAML 序列，`--format json` 输出 `{ok:true,data:items}`；Node 对应方法返回 `{scope,items}`，统计另用 `core.search.baselineStats()`。

外层成功不等于业务检查通过：验收需检查 `ran/passed`，`init --check` 需检查 `data.ok`，图验证需检查 `passed` 及 `policy_violations`，回执需检查策略及发现，推送需检查 `host.status/docs.status`。Node 示例返回的 `verification` 也必须据此处理。

错误信封的 `code` 用于分支，`error` 保留定位信息。未知参数报 `USAGE_ERROR`；令牌过期或规格改变时重新取得背景/交付；`CONFIG_UNREADABLE`、`INDEX_UNREADABLE` 等读取失败不能当作空项目；一般未预期异常为 `INTERNAL_ERROR`。失败后先用状态、图或回执查询核对事实。`confirm`、`sync`、`reindex` 均有副作用，不能作为只读刷新或盲目重试手段。

## 回执与治理边界

共享配置位于 `project-docs/.meta/config.yaml`；机器本地覆盖位于 `project-docs/.meta/config.local.yaml`。回执策略配置示例：

```yaml
generation_receipts:
  enforcement: report
```

默认 `report` 会报告缺失、过期或字节不匹配等发现，不仅因回执问题阻断版本确认；需要门禁时设为 `block`，有此类发现就不能通过。`report` 下有发现也可能 `passed:true`。纯文档版本没有制品变更时不要求生成回执。配置存在但损坏会报告 `CONFIG_UNREADABLE`，不会静默放宽策略。

回执关联最新交付、当前规格与制品 SHA-256；重新交付、规格变化或登记后再次修改制品，都可能使回执失效。它证明字节关联，不认证 agent 身份，也不保证业务语义正确；业务正确性仍需制品验收。

已合入版本的回执属于历史只读证据：核验使用该版本保留的 TDD/交付定位和历史记录身份，不套用后来 baseline 的 `target_file`，也不会因为当时的 write token 已过期就把字节仍一致的历史回执改判为无效。它仍会报告历史制品缺失、不可读、字节改变或记录身份不一致；历史源损坏也不会被伪装成“当前文件不存在”。这种比对不会重新认证旧上下文的完整指纹或业务语义，也不写文件、重新 prepare 或为过期令牌新建记录。旧 token 不得用于 `registerReceipt`；当前变化应创建新版本并形成新的交付、回执、验收与合入记录。

`core.guard.evaluate(...)` 是同步纯判定函数。宿主须在每次真实工具执行前调用它，并实际执行 `block` 决定；示例只展示一次目标写入检查。受保护路径包括 `project-docs/docs/`、`project-docs/versions/`、`project-docs/.meta/`，应经 AIT 正式接口修改。守卫不会限制普通源码只能由指定生成器写入，宿主仍须单独限制生成任务的目标范围。

具备工具拦截能力且落实判定的宿主渠道可提供准强制治理；没有拦截接口时，守卫只具建议性。两种情况下，core 自身的写时校验、确认和合入门禁仍生效。纯函数不能监控所有文件系统写入、解析任意脚本或防止恶意绕过，治理强度需按实际宿主能力说明。

## 兼容方向与版本号

0.2.0 是开发期的一次性公共接口迁移。0.3.0 保留该迁移结果，并在 `core.project` 上增加 `clone`、`getRepositories` 和 `setRepositories`；0.3.1 继续保留这些接口并修正仓库 URL 处理；0.4.0 保持 47 个方法不变，新增工厂级 Git 凭据回调和账号提示，并统一 Git 执行；0.4.1 保持同样的 47 个方法和签名，为凭据响应增加可选的 `storage?: "store"`，用于缺少 helper 时的显式明文存储授权。它不恢复以下五个旧函数的包根兼容导出：

| 已移除出口 | 替代方式 |
| --- | --- |
| `getSessionContext(root)` | `await core.session.get()` |
| `evaluateWriteGuard(input)` | `core.guard.evaluate({toolName,input})` |
| `issueGenerationToken(root,delivery)` | `core.delivery.prepare(...)` 内部完成签发 |
| `registerGenerationReceipt(root,{generation_token})` | `await core.generation.registerReceipt({generationToken})` |
| `verifyGenerationReceipts(root,version)` | `await core.generation.verifyReceipts({version})` |

消费者须移除 `ProjectRoot` 拼装和 `NextAction` 等旧建议类型/字段，改用结果信封与异步方法，不通过深层导入继续调用内部实现。图方向统一为 `in/out/both`，不再接受 `from/to`；`specgraph query` 支持四种关系开关与 `--version`，默认读活动版本叠加基线。`baseline-summary` 的旧统计消费者迁移到 `core.search.baselineStats()`。详细差异见两份参考文档。

兼容方向是 **ait-core 接管 Python 版 AIT 管理的历史项目**。不承诺 Python 版能读取 Node 扩展数据，也不承诺两版写出的文件字节一致。

`package.json` 的 `version` 标识所安装的 npm 包，可用 `npm ls ait-core --depth=0` 核验。`ait --version` 表示当前项目文档版本：读取 `project-docs/.meta/versions/` 中按数值比较最大的版本号；没有版本记录或不在项目根时返回 `unversioned`。两者分别服务于工具升级和项目迭代，不应混用。
