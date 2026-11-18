# ait-core

ait-core 是以 TypeScript 实现的规格演进与制品治理核心。项目持续维护一份完整 PRD，通过递归模块设计和文件级详细设计，把用户诉求推进为可追溯、可验收、可返工的版本。主线为：

```text
完整 PRD → FSD 模块树 → 文件级 TDD → 上下文交付 → 宿主生成制品
        → 真实回执与分层 TEST → version confirm → version merge → 新基线
```

core 提供库与 `ait` CLI；CLI 直接适配同一公共 Node API。ait-pi、ait-skill 是独立的宿主胶水，负责模型调用、工具接入和实际拦截；core 不调用 LLM、不创建 agent、不生成内容。

本文适用于 **ait-core 0.4.3**。库与统一 `ait` bin 随包交付；新工作流使用 `spec-evolution/1`。完整参数、默认值、类型、返回值、错误和首轮／后续迭代的可执行示例见：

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

源码使用仓库提交的 `package-lock.json`，应能在没有 `node_modules` 的干净副本中直接执行 `npm ci`、类型检查和构建。使用者不需要删除或补写锁文件；锁文件与包定义不一致属于源码交付缺陷，应由维护者修复，不能用删除锁文件或 `--force` 掩盖。

首次安装须能取得锁文件记录的依赖，可使用可信的完整缓存或访问对应 registry。已有依赖目录中的检查结果和 tarball 安装结果，分别证明对应环境与制品的情况，不能替代干净源码安装。

完整测试依赖构建产物，`npm test` 的 `pretest` 会先构建；`npm pack` 的 `prepack` 也会构建。构建失败时不能用陈旧产物作为验收依据。以 `npm pack` 输出的实际 `.tgz` 文件名为准，下面路径需替换成该文件的绝对路径。

对已有项目或准备执行 `init` 的项目，可在项目根本地安装：

```sh
npm install "/absolute/path/to/ait-core-0.4.3.tgz"
npm ls ait-core --depth=0
npm exec -- ait --version
```

安装同时提供 ESM 库、TypeScript 声明、`ait` bin 和两份参考文档；运行不依赖 Python。升级时在同一项目安装新打包文件，再核验包版本：

```sh
npm install "/absolute/path/to/ait-core-new-version.tgz"
npm ls ait-core --depth=0
```

源码命令用于构建和检查源码；安装 tarball 用于消费已经打包的库与 CLI。安装验收使用实际 tarball，分别验证 Node API 与纯 CLI 的完整生命周期。本文不表示该版本已经发布到公开 registry；按包名安装前应确认目标 registry 已有该版本。ait-core 自身的受治理开发仍通过正式 TDD、生成回执和 AIT TEST 推进。

从已有 AIT 文档仓恢复项目时，先在项目根之外安装 AIT（例如全局安装本地 tarball），然后创建并进入一个**空的最终项目根**，直接在当前目录执行：

```sh
npm install --global "/absolute/path/to/ait-core-0.4.3.tgz"
mkdir restored-project
cd restored-project
ait clone <docs-url> [--host-url <url>] [--branch <host-branch>] [--docs-branch <docs-branch>] [--git-username <account>]
```

`clone` 不接受额外的目标目录参数。它先把文档仓检出到当前目录的 `project-docs/`，再读取 `project-docs/.meta/repositories.yaml`，在其父层，也就是当前目录，就地恢复代码仓。`--host-url`、`--branch` 只覆盖本次调用；代码分支依次取显式参数、共享 `host.branch`、代码远端默认分支。文档分支取 `--docs-branch`，省略时取文档远端默认分支，不由共享 `docs.branch` 覆盖，也不假定 `main` 或 `master`。

仓库身份核对和成功结果使用 Git 本地配置中记录的原始 `remote.origin.url`。Git 仍可按用户已有的 `url.*.insteadOf` 规则把该地址重写为实际传输端点，但重写后的地址不替代原始 origin，也不会造成恢复身份的误判。Git 失败信息会保留经过安全处理的正常地址主机与路径以便定位，并遮蔽 userinfo、查询参数、片段等可能含凭据的部分；显示内容不是传给 Git 的占位符，也不能据此断言网络或 TLS 故障的根因。

克隆不安装项目依赖、不运行验收命令或仓库脚本。中途失败会报告实际阶段和位置，并保留已创建的 `project-docs/` 或宿主 `.git`。修正原因、确认已启动工作结束后，可以在同一目录以相同来源和分支明确再次调用 `clone`。AIT 依据两仓实际 origin、分支、Git 根和工作区状态判断可复用的步骤；来源不符、未知仓库或脏现场会拒绝覆盖。它不提供持久恢复记录、恢复句柄或自动重放。成功后再次调用只核对并返回当前两仓 HEAD，不拉取新提交或覆盖后来的编辑。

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

之后从包含 `project-docs/` 的项目根运行命令，不要进入 `project-docs/` 运行。也可使用初始化或克隆生成的项目本地 wrapper：POSIX 为 `./project-docs/.ait/ait-cli`，Windows 为 `.\project-docs\.ait\ait-cli.cmd`。已有项目无需重复初始化；需要更新 wrapper 时使用 `npm exec -- ait init --refresh-wrapper`。

`init` 建立合法空骨架、独立文档仓、空索引／图和本机入口，不预造 PRD、FSD、关系或工作版本。`init --check` 的外层 `ok` 表示调用成功，还须检查 `data.ok` 和 `missing`；合法的空规格状态可以就绪。`version create` 才建立一轮工作版本。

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

接入新工作流前，用 `core.governance.getPolicy()` 或 CLI 的 `ait version status --capabilities` 核对能力。`spec_evolution`、`structured_graph`、`layered_acceptance`、`scoped_revert`、`failure_details`、`interface_review`、`publication_details`、`legacy_migration` 为 `1` 时才使用相应协议；`package_version` 标识实际工具版本。旧实现缺能力或拒绝字段时应停止，不能删掉新字段退回不完整流程。

以下 ESM 示例可放在 `.mjs` 文件或 `"type": "module"` 的项目中。调用前应位于已初始化的项目根，目标 TDD 已确认。`generateArtifact` 由宿主提供：完整读取交付正文、只生成 `targetFile`，失败时拒绝 Promise。受管 TEST 在全部必要实现和测试制品就绪后另行执行。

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

export async function generateFromSpec(tddRootId, generateArtifact) {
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

  await generateArtifact({ bundle: delivery.content, targetFile, session });
  const receipt = unwrap(await core.generation.registerReceipt({
    generationToken: delivery.generation_token,
  }));
  const verification = delivery.version === null
    ? null
    : unwrap(await core.generation.verifyReceipts({ version: delivery.version }));
  return { receipt, verification };
}
```

`prepare` 默认选活动版本，无活动版本时可交付基线（`version:null`）；新工作版本必须使用本轮交付，不能用基线 token 替代。内存交付不创建 bundle 中间文件，但会登记交付元数据并签发 `generation_token`，不是只读调用。`target_state` 区分 `loaded/absent/unreadable`；宿主完整接收 `content` 后再启动生成器，不用摘要代替正文。字节数和 hash 正确也不能证明模型已读全文。

文件模式 `core.delivery.prepare({tddRootId,output:"file"})` 与内存模式共用正文和门禁，返回仓外 `bundle_path` 指针。CLI 固定使用文件模式。同一 TDD 再次交付会使旧令牌和回执失效；调用方应保留完整交付与令牌，丢失后重新 prepare。令牌签发已包含在 prepare 内，不提供独立公共签发接口。

API 和 CLI 只返回事实，没有 `next_action`、`next_call` 或 `required_next_call`；`session.text` 也不包含接续指令。宿主决定讨论、生成、测试及确认的顺序，core 继续执行相位、令牌、图和合入门禁。

可选 `createCoreApi({onProgress(event) { /* 展示实际阶段 */ }})` 报告操作、阶段和状态；耗时操作不阻塞宿主事件循环。远端凭据选项 `gitUsername` 与 `onCredential` 的使用边界见上文。进度回调只用于展示，不从回调重入写 API。同一项目的 AIT 写操作仍须串行完成。API 与 CLI 均不支持取消，不接受 `signal`、`AbortSignal` 或 `cancel`；外部终止不承诺撤销既有副作用。

## 规格到制品的流程

首次开发和后续迭代都从**唯一完整 PRD 加本轮用户原始诉求**开始。`create` 表示进入该层的受控分析与变更，可以新增、修改、删除或保留；新诉求不等于新增需求 chunk、模块或文件。已有项目沿用现行 PRD 根和稳定 chunk 身份，按既有关系分析下层现状，不为每个任务再建一份 PRD。

| 对象 | 职责与关系 |
| --- | --- |
| PRD | 唯一现行产品需求，包含用户故事和编号验收标准；向下承接一个根 FSD。 |
| FSD | 每文件一个模块，子 FSD 为子模块，递归层数不限。每模块有自己的 TEST 和明确的“对外接口”区段。 |
| TDD | 每文件描述一个制品的完整详细设计及单元 TEST；制品可为源码、测试、文档或配置。 |
| SpecGraph | 保存 chunk→chunk 的关系、接口绑定、TEST 覆盖与唯一制品属主；规格正文不另写关系声明。 |

`derives` 表达需求承接，`decomposes` 由 FSD 职责 chunk 指向子模块根，`details` 由叶职责或 TEST 指向文件 TDD。一个 FSD 的普通职责统一选择继续分解或细化文件，不能混用；TEST 可以直接细化测试 TDD。`depends_on` 只连接同一父 FSD 内的兄弟 chunk；跨子树协作在最近共同父模块的两个边界 chunk 定义，不跨层直连任意后代。

制品归属由 `graph.artifacts` 绑定 TDD 根与唯一 `target_file`，core 将其投影到 TDD 正文；不要手填正文目标或让多个 TDD 共同拥有一个文件。接口的边界、定义、实现及消费位置也由图绑定。

### 分析、决定与逐层确认

Node 的 `evolution` 对象和 CLI 的 `--evolution-file` 使用同一公开 `spec-evolution/1` 输入。先 `kind:"analyze"` 取得完整 `background`、`evolution.sources`、图和 `required_decisions`，再以同一意图的真实 `context_token` 提交 `kind:"apply"`。PRD 两次均传同一完整 `userRequest`；后层继承已记录诉求，不另传 `userRequest`。

例如，PRD 分析文件是以下 UTF-8 JSON；诉求应替换为实际原文：

```json
{
  "protocol": "spec-evolution/1",
  "kind": "analyze",
  "userRequest": "本轮完整用户诉求"
}
```

以下只是调用模板，`ait` 可替换为 `npm exec -- ait` 或项目 wrapper。`v0.1` 和 `[PRD]-product` 在首轮由调用方选择；已有项目使用真实版本与唯一 PRD 根。apply 文件必须根据本次完整分析编写，令牌必须来自实际返回：

```sh
ait version create v0.1
ait prd create "[PRD]-product" --evolution-file "/absolute/path/to/prd-analyze.json"
# 完整讨论后准备 apply JSON，覆盖所有 required_decisions 和合法 graph 变更。
ait prd create "[PRD]-product" --evolution-file "/absolute/path/to/prd-apply.json" --context-token "<实际 context_token>"
ait prd confirm
```

`decisions` 对每个旧 chunk 明确 `keep/modify/delete`，使用返回的 `before_hash`；新增才用 `add` 并给出完整正文与 placement。省略不是保留或删除。`graph` 显式表达节点、关系、制品、TEST 和接口等变更；不变的集合也按契约提供。新格式不能与旧 `--content`、`--content-file`、`--action`、`--overrides`、`--skip-context` 混用。

PRD 确认后，用 `fsd create` 分析／调整根模块，用 `fsd decompose <parentSplit> <childRootId>` 逐层处理子模块；两者同样使用 analyze／apply 载体。FSD 设计完成后，以 `fsd confirm --review-context` 取得完整接口审阅依据，提交真实审阅的 `--review-file` 后确认。审阅覆盖与指纹检查不等于机器证明设计语义正确。

随后用 `tdd create` 逐文件分析／决定，在图中绑定制品与 TEST，再 `tdd confirm`。各层都依据公开结果及 `version status <version> --inspect` 处理真实 `pending` 和 `pending_origins`；未决原文件不等于已删除。FSD／TDD 修改后若自身 TEST 出现新待办，须重新 analyze 完整最新来源再决定，不能沿用修改前的 keep。完整 Node 与 PowerShell 演进、图、审阅和迁移示例见两份参考文档。

### 交付、生成与回执

`codegen prepare`／`core.delivery.prepare` 组装完整 TDD 文件、向上追溯至 PRD 的相关路径块、原用户诉求与路径依赖公共接口，并按来源去重。AIT 不调用模型，不在 prepare 中生成代码。宿主核对完整 UTF-8 字节数与 SHA-256、完整读取正文和目标状态，然后只修改指定 `target_file`。测试文件也须有独立 TDD，分别交付、生成和登记。

```sh
ait codegen prepare "<实际 TDD 根>" --version "<实际版本>"
# 核对实际 bundle_path、bytes、sha256，完整读取；宿主生成唯一目标。
ait codegen receipt --generation-token "<本次实际 generation_token>"
ait codegen verify --version "<实际版本>"
```

CLI prepare 固定文件交付，只返回指针和令牌，目标状态在 bundle 中；Node 默认内存交付。真实文件写入后，receipt 由 core 读取制品原字节并计算 hash，不接受调用方自填 `artifact_sha256`。同一 TDD 再次 prepare 会失效旧令牌；回执登记后继续修改制品，也须形成新的有效交付和回执。verify 必须指定版本，并检查 `enforcement/passed/findings`。

整份 TDD 已明确删除并通过 TDD 确认后，退役使用 `codegen prepare ... --artifact-action delete`，宿主只删除交付指定文件，再以同一动作登记 receipt。prepare 不删除文件；删除回执核验真实不存在状态。未决来源不能直接生成或删除，父模块 TEST 仍须验证移除行为。

### 受管 TEST 与合入

| 验证层 | 要证明的范围 |
| --- | --- |
| TDD TEST | 该文件的单元行为。 |
| FSD TEST | 整个模块及其子模块组合；子层通过不能替代本模块验收。 |
| 根模块 TEST | 完整项目的端到端验收。 |

TEST 覆盖、测试制品与固定 run 身份通过 SpecGraph 保存。先 `acceptance show` 取得本轮 `layered.required_runs`，再按实际测试制品配置完整 `AcceptancePlan`，每个 run 精确匹配真实 `id/testChunkId`。CLI 使用 `acceptance set <command> --plan-file <UTF-8 JSON>`，Node 使用 `core.acceptance.set({command,plan})`；保存计划不会执行测试。

`acceptance run` 按单元→模块→父模块的依赖顺序实际运行，保存逐项日志、来源指纹、退出码及状态。检查 `ran/passed/exitCode`、`layered.complete` 和逐 run 证据；`not_run/skipped/stale`、缺配置或非零退出不能当作通过。一个进程结果只对应其声明的 run，不复制子层通过给父层。新格式显式 run 全部完成时为 `ran:true, passed:true, exitCode:0, layered.complete:true`。

制品和必要 TEST 均完成后，依次执行：

```sh
ait version confirm "<实际版本>"
ait version merge "<实际版本>"
```

`confirm` 核对完整规格／图、接口审阅、逐文件生成／复用／退役和全部必要 TEST，保存最终确认并绑定真实代码提交；必要时提交受管制品。它复用同计划仍有效的真实通过证据，只执行缺失或失效项，因此确认结果可出现 `ran:false, passed:true, layered.complete:true`，须与此前实际运行证据一起判断。输入变化使最终确认失效时，先完成受影响工作，再重新确认。

`merge` 消费仍有效的最终确认，将规格变更合入 `project-docs/docs/` 的完整新基线，更新索引／图并提交文档仓。`project-docs/versions/<version>/` 保留该轮改动文件和记录，不是每版完整规格副本。下一轮从新基线开始，版本自身变更历史重新建立。只有规格确认而没有实际制品、回执和受管 TEST，不能算完成项目生命周期。

合入不推送远端；`ait push` 单独发布，先代码仓、后文档仓及明确绑定标签。检查各仓和各 ref 的实际结果；双远端不原子，已发布侧不会自动撤回，也不 force。`--dry-run` 只查看本地计划，不证明远端代码前置已验证。

### 返工与主动回退

`prd revert`、`fsd revert`、`tdd revert` 在同一未合入版本保留当前正文并重开对应层，失效受影响下游。随后重新 analyze／apply、逐层确认；层返工不选择任意历史内容点。

`version revert <version> --preview` 只读展示目标、文件、双仓绑定和指纹。核对后用同一版本／范围加 `--confirm` 执行，可用 `--expected-fingerprint` 传入实际预览指纹。默认撤销未合入轮次，或恢复到指定已合入版本**自身**的文档与代码状态；缺少标签或代码绑定会拒绝，远端不变。

仅制品回退使用 `--rollback-file`，JSON 为 `{ "kind":"artifacts", "tddRootIds":["<真实 TDD 根>"] }`。它只适用于当前未合入版本，将选定文件恢复为本轮开始的字节或原不存在状态，保留设计确认，失效关联回执、TEST 和最终确认。之后重新生成、登记和验收。完整范围、结果及失败处理见参考文档，不手写受管规格或元数据来实现回退。

## 结果与错误处理

除 `baseline-summary` 成功时的展示外，CLI stdout 为单个 JSON 信封，进度写入 stderr，退出码仅随外层 `ok` 为 `0/1`。`baseline-summary` 始终返回摘要，默认输出 YAML 序列，`--format json` 输出 `{ok:true,data:items}`；Node 对应方法返回 `{scope,items}`，统计另用 `core.search.baselineStats()`。

外层成功不等于业务检查通过：验收需检查 `ran/passed/exitCode`、`layered.complete` 及逐 run 证据，`init --check` 需检查 `data.ok`，图验证需检查 `passed` 及 `policy_violations`，回执需检查策略及发现，推送还须检查 `host.status/docs.status` 与 `publication.complete`、逐 ref 结果。Node 示例返回的 `verification` 也必须据此处理。

错误信封的 `code` 用于分支，`error` 保留脱敏定位。未知参数报 `USAGE_ERROR`；令牌过期或规格改变时重新取得分析／交付；`CONFIG_UNREADABLE`、`INDEX_UNREADABLE` 等读取失败不能当作空项目。已知失败可带 `details.effect`（`none/rolled_back/partial`）、`retryable` 和定位 `issues`，须按实际结果判断后续操作。

`TRANSPORT_RESULT_UNKNOWN` 表示未取得可信终态，不代表没有副作用。先等待已启动工作结束，再通过公开状态、回执和验收证据核对；不能据此自动重启验收或提交。`confirm`、`sync`、`reindex` 均有副作用，不能作为只读刷新。API 不提供通用快照、持久续作或一次执行保证；同一项目按单写者顺序推进。

## 回执与治理边界

共享配置位于 `project-docs/.meta/config.yaml`；机器本地覆盖位于 `project-docs/.meta/config.local.yaml`。回执策略配置示例：

```yaml
generation_receipts:
  enforcement: report
```

旧格式的 `report` 会报告缺失、过期或字节不匹配等发现，仍可能 `passed:true`；`block` 会据此阻断。`spec-evolution/1` 工作版本强制完整制品和 TEST 门禁，不能用 `report`、目录豁免或“只是文档”跳过受管制品的必要回执／验收。配置存在但损坏会报告 `CONFIG_UNREADABLE`，不会静默放宽策略。

回执关联最新交付、当前规格与制品 SHA-256；重新交付、规格变化或登记后再次修改制品，都可能使回执失效。它证明字节关联，不认证 agent 身份、不证明模型完整读取，也不保证业务语义正确；业务正确性仍需真实制品验收。

已合入版本的回执属于历史只读证据：核验使用该版本保留的 TDD/交付定位和历史记录身份，不套用后来 baseline 的 `target_file`，也不会因为当时的 write token 已过期就把字节仍一致的历史回执改判为无效。它仍会报告历史制品缺失、不可读、字节改变或记录身份不一致；历史源损坏也不会被伪装成“当前文件不存在”。这种比对不会重新认证旧上下文的完整指纹或业务语义，也不写文件、重新 prepare 或为过期令牌新建记录。旧 token 不得用于 `registerReceipt`；当前变化应创建新版本并形成新的交付、回执、验收与合入记录。

`core.guard.evaluate(...)` 是同步纯判定函数。宿主须在每次真实工具执行前调用它，并实际执行 `block` 决定；示例只展示一次目标写入检查。受保护路径包括 `project-docs/docs/`、`project-docs/versions/`、`project-docs/.meta/`，应经 AIT 正式接口修改。守卫不会限制普通源码只能由指定生成器写入，宿主仍须单独限制生成任务的目标范围。

具备工具拦截能力且落实判定的宿主渠道可提供准强制治理；没有拦截接口时，守卫只具建议性。两种情况下，core 自身的写时校验、确认和合入门禁仍生效。纯函数不能监控所有文件系统写入、解析任意脚本或防止恶意绕过，治理强度需按实际宿主能力说明。

## 兼容方向与版本号

兼容方向是 **ait-core 接管 Python 版 AIT 管理的历史项目**。读取历史、`init --check` 和刷新 wrapper 不会自动迁移正文／图，也不承诺 Python 实现能够读取 Node 新写的数据或两者写出相同字节。接手从已合入基线开始，不在活动版本中混用新旧 writer、临时讨论 token 或确认计划。

旧格式基线进入新工作流需显式迁移：读取 `core.governance.getPolicy()`／`ait version status --capabilities` 的实时迁移预检，确认 `legacy_migration:1`、`migration.eligible:true` 且无活动版本，再以返回的 `baseline_fingerprint` 构造 `spec-migration/1` 请求。Node 将其传给 `version.create({version,migration})`；CLI 使用 `version create <version> --migration-file <UTF-8 JSON>`。继续完整 PRD→FSD→TDD 的来源处置、制品核验和 TEST，合入后才成为后续普通迭代的新基线。不要直接写 profile、复制候选图或通过省略字段绕过迁移。

包根使用分组对象 API；以下旧函数没有兼容导出：

| 已移除出口 | 替代方式 |
| --- | --- |
| `getSessionContext(root)` | `await core.session.get()` |
| `evaluateWriteGuard(input)` | `core.guard.evaluate({toolName,input})` |
| `issueGenerationToken(root,delivery)` | `core.delivery.prepare(...)` 内部完成签发 |
| `registerGenerationReceipt(root,{generation_token})` | `await core.generation.registerReceipt({generationToken})` |
| `verifyGenerationReceipts(root,version)` | `await core.generation.verifyReceipts({version})` |

消费者须移除 `ProjectRoot` 拼装和 `NextAction` 等旧建议类型/字段，改用结果信封与异步方法，不通过深层导入继续调用内部实现。图方向统一为 `in/out/both`，不再接受 `from/to`；`specgraph query` 支持四种关系开关与 `--version`，默认读活动版本叠加基线。`baseline-summary` 的旧统计消费者迁移到 `core.search.baselineStats()`。详细差异见两份参考文档。

| 标识 | 含义 |
| --- | --- |
| npm 包版本 `0.4.3` | 工具分发版本，见 `package.json`、`npm ls ait-core --depth=0` 或公开能力的 `package_version`。 |
| AIT 项目版本 `vMAJOR.MINOR` | 一轮项目迭代；`ait --version` 返回项目记录中数值最大的文档版本，没有记录或不在项目根时为 `unversioned`，不能据此判断工具包版本或项目健康。 |
| 项目 Git 标签与代码提交 | 文档合入提交内保存该版本的 `docs_ref` 和实际 `code_result`；文档标签从该提交记录创建，绑定对应代码提交，用于双仓追溯与回退。它不是 npm 版本标签。 |
