# ait-core

ait-core 是以 TypeScript 实现的规格演进与制品治理核心。项目持续维护一份完整 PRD，将每轮用户的自由文本诉求推进为可追溯、可验收、可返工的版本。

```text
完整现行 PRD + 用户原话 → PRD 增改或空差异 → FSD 模块树 → 文件级 TDD
                       → 交付给宿主生成制品并登记回执
                       → version confirm（受管 TEST 与最终确认）→ version merge → 新基线
```

本文介绍 npm 包 **ait-core 0.4.3** 的 `spec-evolution/1` 工作流。包内包含 ESM 库和统一的 `ait` CLI，两者使用相同的业务门禁。ait-pi、ait-skill 等宿主可以按已安装包声明的能力，将规格讨论、接口审阅和单文件生成的正文直接交给模型，并负责实际制品修改与工具拦截。

- [Node API 参考](docs/node-api.md) 提供完整类型、方法、结果字段及宿主集成示例。
- [CLI 参考](docs/cli.md) 提供命令、参数、文件交付及纯 CLI 的 PowerShell 调用模板。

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

从空的最终项目根执行 `clone` 时，可用网络地址，也可用从该项目根定位的相对地址。若上一级目录的 `镜像 仓库/` 中已有文档仓和代码仓，下面的命令用引号保留路径中的空格和 Unicode。省略 `--host-url` 时，代码仓地址取自文档仓的共享配置，同样从宿主项目根解析。

```sh
ait clone "../镜像 仓库/产品文档.git" --host-url "../镜像 仓库/产品代码.git"
```

`clone` 不接受额外的目标目录参数。它先把文档仓检出到当前目录的 `project-docs/`，再读取 `project-docs/.meta/repositories.yaml`，在其父层，也就是当前目录，就地恢复代码仓。`--host-url`、`--branch` 只覆盖本次调用。代码分支依次取显式参数、共享 `host.branch`、代码远端默认分支。文档分支取 `--docs-branch`，省略时取文档远端默认分支，不由共享 `docs.branch` 覆盖，也不假定 `main` 或 `master`。

仓库身份核对和成功结果使用 Git 本地配置中记录的原始 `remote.origin.url`。Git 仍可按用户已有的 `url.*.insteadOf` 规则把该地址重写为实际传输端点，但重写后的地址不替代原始 origin，也不会造成恢复身份的误判。Git 失败信息会保留经过安全处理的正常地址主机与路径以便定位，并遮蔽 userinfo、查询参数、片段等可能含凭据的部分；显示内容不是传给 Git 的占位符，也不能据此断言网络或 TLS 故障的根因。

显式克隆地址不合法时，`clone` 返回 `REPOSITORIES_INVALID` 并保持项目目录原样。若文档仓已取得，随后发现旧共享地址不合法，则保留已取得的文档仓并报告文件及字段，由维护者按下文更正共享配置。

克隆不安装项目依赖、不运行验收命令或仓库脚本。中途失败会报告实际仓库、阶段和位置，并保留已创建的 `project-docs/` 或宿主 `.git`。修正原因、确认已启动工作结束后，可以在同一目录以相同来源和分支明确再次调用 `clone`。AIT 依据两仓实际 origin、分支、Git 根和工作区状态判断可复用的步骤。来源不符、未知仓库或脏现场会拒绝覆盖。成功后再次调用只核对并返回当前两仓 HEAD，拉取后续提交由调用方另行管理。

### Git 凭据与非交互传输

所有 Git 传输本身保持非交互：ait-core 禁用 Git 终端提示、askpass 和 `credential.interactive`，不把密码或 token 放入命令参数、远端 URL、进度或日志。AIT 的 CLI 提示是传输开始前的显式凭据准备界面，不会把 Git 子进程切换成交互模式。AIT 不依赖 Git Credential Manager（GCM）、提供商账号 API 或自建密码库；凭据的保存和读取使用标准 Git `credential.helper`。已有 helper 会原样保留，GCM 可以作为用户自行选择的 helper，但不是必需组件。

对于 HTTP(S) 远端，AIT 按以下顺序处理：

1. 解析 Git 实际使用的有效端点，并通过标准 `git credential fill` 查询对应账号的已有凭据；已有可用凭据时直接执行原命令。
2. 读取操作没有匹配凭据时，先做一次禁用 helper 的匿名读取探测；公开仓库可继续而不询问。写入操作不会用读取探测推断写权限。
3. 确认需要认证时，AIT 才进入凭据准备。已有 helper 时请求账号和密码或 token，经该 helper 保存并回读验证，然后重试一次原操作。
4. 没有 helper 且 CLI 可交互时，AIT 先显示安全的仓库 URL，并明确说明标准 Git `store` 会把凭据以明文写入用户的 `~/.git-credentials`（或现有 XDG store），配置只按该 HTTP(S) 仓库 URL 写入用户 Git 配置并启用 `useHttpPath`。此确认默认拒绝；只有用户明确同意后才继续询问用户名和隐藏的密码/token。拒绝或取消不会写入 Git 配置或凭据。
5. 同意后，AIT 为该仓库配置 URL 作用域的 `credential.helper=store`，保存并回读核验凭据，再执行原操作；不会启用无作用域的全局 helper，也不会覆盖已有 helper。宿主未同意存储或 helper 配置仍不可用时返回 `GIT_CREDENTIAL_HELPER_REQUIRED` 或 `GIT_CREDENTIAL_STORE_FAILED`，不会假称已保存。

CLI 仅在 stdin 和 stderr 都是 TTY 时显示用户名及隐藏的密码/token 提示；取消返回 `GIT_AUTH_CANCELLED`。在 CI、管道或其他非 TTY 环境中不会提示，缺少凭据时稳定返回 `GIT_AUTH_REQUIRED`。`ait clone` 和 `ait push` 可用 `--git-username <account>` 选择或约束账号；该值只是本次调用的账号提示，不会枚举或轮试凭据库中的所有账号。多账号环境中，如果已有账号被拒绝或没有权限，最多允许调用方明确选择另一个账号并重试一次。

Node 集成默认同样不提示。需要准备凭据时，使用 `createCoreApi({ gitUsername, onCredential })`；回调收到安全 URL、读写操作、原因、账号提示、尝试次数和 `canStore`。已有 helper 时 `canStore:true`，回调返回 `{username,password}` 或 `null`。缺少 helper 时 `canStore:false`；宿主只有在已经取得用户对上述仓库作用域明文 Git store 的知情同意后，才应返回 `{username,password,storage:"store"}`。省略 `storage` 不会配置 helper，`null` 表示取消且不写配置或凭据。回调只在宿主主线程执行，可以是异步函数；不得从该回调重入同一 AIT 写操作。SSH、scp 地址继续使用预配置的 SSH key 或 agent。SSH、scp 以及现有 Git remote 使用的本地路径或 file URL 均保持非交互，不请求 HTTP 用户名密码。

认证相关稳定错误码包括 `GIT_AUTH_REQUIRED`、`GIT_AUTH_CANCELLED`、`GIT_AUTH_REJECTED`、`GIT_REMOTE_ACCESS_DENIED`、`GIT_REMOTE_ACCESS_UNDETERMINED`、`GIT_CREDENTIAL_HELPER_REQUIRED` 和 `GIT_CREDENTIAL_STORE_FAILED`。明确的权限拒绝不会删除已有凭据；404、repository-not-found、TLS、连接失败等不能安全判断为“密码错误”的情况不会触发盲目换号或擦除凭据。`clone` 的认证码作为操作错误向上传递；`push` 仍按宿主仓与文档仓分别把失败码和原因写入各自的 `detail`，调用方必须逐仓检查结果。

新项目没有可克隆的文档仓时，在尚未纳管的项目根初始化：

```sh
npm exec -- ait init --name demo
npm exec -- ait init --check
```

之后从包含 `project-docs/` 的项目根运行命令，不要进入 `project-docs/` 运行。也可使用初始化或克隆生成的项目本地 wrapper：POSIX 为 `./project-docs/.ait/ait-cli`，Windows 为 `.\project-docs\.ait\ait-cli.cmd`。已有项目无需重复初始化；需要更新 wrapper 时使用 `npm exec -- ait init --refresh-wrapper`。

`init` 为新项目建立合法空骨架、独立文档仓、空索引、`ait-specgraph/2` 空图和本机入口，不预造 PRD、FSD、关系或工作版本。`init --check` 的外层 `ok` 表示调用成功，还须检查 `data.ok` 和 `missing`；合法的空规格状态可以就绪。`version create` 才建立一轮工作版本。

维护者应在发布可克隆的文档仓前，先在现有项目根写入共享仓库关联：

```sh
ait repos set --host-url <host-url> --docs-url <docs-url> [--host-branch <branch>] [--docs-branch <branch>]
ait repos show
```

共享配置和 `clone` 使用相同的地址规则。合法网络地址可用 HTTPS（`https://example.com/team/product.git`）、SSH（`ssh://git@example.com/team/product.git`）或 scp 形式（`git@example.com:team/product.git`），按原文保留。相对路径用 `/` 分段，以包含 `project-docs/` 的宿主项目根为起点，支持 Unicode 和空格。所有平台均拒绝机器绝对路径（如 `/srv/git/product.git`）、盘符路径（如 `C:/git/product.git`）、UNC 路径和 `file://` URL。地址不得包含密码、token 或私钥。

旧配置里的本机地址会使 `ait repos show` 报 `REPOSITORIES_INVALID`，诊断指出 `project-docs/.meta/repositories.yaml`、具体字段 `host.url` 或 `docs.url` 及可用格式。原配置保留到明确更正。若两仓位于项目根上一级的 `镜像 仓库/` 中，可从项目根提交一组完整替换值。

```sh
ait repos set --host-url "../镜像 仓库/产品代码.git" --docs-url "../镜像 仓库/产品文档.git"
ait repos show
```

`repos set`（Node 为 `core.project.setRepositories`）完整替换 `project-docs/.meta/repositories.yaml`。两仓地址均须传入，需要保留的分支也须显式填写。命令不改已有 Git remote 或当前分支，也不自动 commit 或 push。Git remote 中已有的本机传输地址独立于共享配置。为使新的 `clone` 读到更正后的配置，维护者需要将该文件提交并推送到文档仓。

## 公共 Node 接口

只从 ESM 包根 `ait-core` 导入。`createCoreApi(options?)` 提供项目、版本、规格、图、检索、状态、交付、回执、验收和治理的分组 client。`dispatch(argv, options?)` 是 CLI 适配入口，返回 `Promise<CliDispatchResult>`。包根同时提供 TypeScript 公开类型，例如 `CoreApi`、`CoreApiOptions`、`ApiResult<T>` 和交付、回执、验收类型。

在宿主项目根创建 `createCoreApi()` client。它绑定创建当时的 `process.cwd()`，可在空目录调用 `core.project.init()` 或 `core.project.clone({docsUrl})`。`dispatch` 使用调用当时的目录。除同步判定 `core.guard.evaluate(...)` 外，业务方法均返回 `Promise<ApiResult<T>>`，先检查 `ok` 再读取 `data`。宿主根据公开事实决定下一步，同一项目的写调用按顺序完成。进度和凭据回调应避免重入 AIT 写调用。

接入前可用 `core.governance.getPolicy()` 或 `ait version status --capabilities` 核对 `package_version` 与所需能力，例如 `spec_evolution:1`、`structured_graph:1`、`layered_acceptance:1`。`capabilities.direct_test_artifacts:1` 表示安装包支持 TEST 直接持有测试文件。使用这一能力前，再用 `core.version.status({version})` 或 `ait version status <version>` 确认所选版本的 `graph_schema` 为 `ait-specgraph/2`。`capabilities.model_input:1` 表示安装包支持模型阅读载体。能力不足或参数被拒绝时停止对应流程，保留分析、图和 TEST 门禁。工厂选项、完整 Node 示例与公开类型见 [Node API 参考](docs/node-api.md)。

## 规格到制品的流程

首次开发和后续迭代都从**唯一完整的现行 PRD 加本轮用户原话**开始。新项目从合法的空基线开始。用户直接说明希望实现的行为，已有项目沿用现行 PRD 根和稳定的 chunk ID。宿主把 `prd create` 的完整讨论正文交给模型，由模型比较现行条款、判断已有能力是否满足诉求，再提出本轮实际正文与图差异。

| 对象 | 职责与关系 |
| --- | --- |
| PRD | 唯一现行产品需求，包含用户故事和编号验收标准；向下承接一个根 FSD。 |
| FSD | 每文件一个模块，子 FSD 为子模块，递归层数不限。每模块有自己的 TEST 和明确的“对外接口”区段。 |
| TDD | 在 `ait-specgraph/2` 中，每份 TDD 描述一个普通制品（如源码、文档、配置）的完整设计。根 chunk 持有普通制品，同一 TDD 的 TEST 持有单测文件。 |
| SpecGraph | 保存 chunk→chunk 的关系、接口绑定、TEST 覆盖与唯一制品属主；规格正文不另写关系声明。 |

在 `ait-specgraph/2` 中，`derives` 从唯一 PRD 根指向顶层 FSD 根。每个普通 FSD 职责按自身设计选择去向。本层直接实现的职责用 `details` 指向一个或多个普通 TDD 根，每份 TDD 仍只有一个上游职责。需要划分子模块的职责用 `decomposes` 指向子 FSD 根。同一份 FSD 的两个职责可以分别采用这两种关系，同一个职责混用则在写入前被拒绝。`depends_on` 连接同一父 FSD 内的兄弟职责。跨子树协作使用最近共同父模块中代表双方的职责边界。

两类 TEST 的业务入边和出边均为空。节点的 `containingChunk` 保存所属根，图中的 `graph.artifacts.set` 用 `owner_chunk` 与 `target_file` 把普通根或 TEST 绑定到唯一制品，`graph.tests` 单独登记覆盖和运行项。core 将文件路径投影到对应属主的规格正文。接口的边界、定义、实现和消费位置也由图绑定。接口提供方在自己的职责中定义参数、结果、错误和行为。依赖或实现这些接口的下层设计从讨论取得完整契约及必要类型，正文描述自己的实现、调用和额外约束。公开契约变更在提供方受理，再沿图通知受影响的使用方。`ait-specgraph/1` 中已有的 TEST → 测试 TDD 关系和制品绑定继续按所选旧版读取。

### 分析、决定与逐层确认

Node 的 `evolution` 对象和 CLI 的 `--evolution-file` 使用公开协议 `spec-evolution/1`。以 `kind:"analyze"` 读取完整 `background`、`evolution.sources`、相关图和 `required_decisions`。即使只想修改一个既有块，宿主也要向模型提供整份现行 PRD 和原话。PRD 的 analyze 与 apply 都传同一份 `userRequest`，包括其中的换行。顶层 FSD 讨论取得完整 PRD 和已记录的用户原话。`ait-specgraph/2` 的下层 FSD、TDD 和生成交付使用本轮有效确认的 PRD 变化、实际父职责和所需接口，已有条款足以指导纠错时，可在对应子文件分析并修正第一处偏差。

例如，将实际用户原话写入 UTF-8 的 `prd-analyze.json`。

```json
{
  "protocol": "spec-evolution/1",
  "kind": "analyze",
  "userRequest": "希望在提交订单前看到按商品和运费分开的费用明细。"
}
```

以下是首轮 CLI 调用模板。`v0.1` 与 `[PRD]-product` 可替换为调用方选择的合法版本和初始根。后续迭代使用新版本和现行唯一 PRD 根，见下方第二轮示例。apply 文件由宿主在完整讨论后按本次结果编写，`--context-token` 使用同一目标此次 analyze 返回的真实 `context_token`。

```sh
ait version create v0.1
ait prd create "[PRD]-product" --evolution-file "/absolute/path/to/prd-analyze.json"
ait prd create "[PRD]-product" --evolution-file "/absolute/path/to/prd-apply.json" --context-token "<实际 context_token>"
ait prd confirm
```

- **修改既有条款**用 `modify` 提交原 chunk ID、修改理由和该块的新完整正文。`before_hash` 可省略，传入时按本次讨论的真实旧摘要核对。未提交的条款及未涉及的关系自动继承。
- **新增独立条款**用 `add` 提交新 ID、完整正文、放置位置与实际图差异。在已有 PRD 中，理由应说明比较过的条款及其来源修订、新条款解决的独立用户目标。找不到相近条款时说明已审范围与新增价值。下游优先分析可承接它的现有模块。
- **已有条款足够**可在本次完整讨论后提交 `decisions: []`，按公开 `graph` 结构将各变更数组置空，仍须使用当前讨论令牌。成功的空差异不新增 chunk 动作记录。只改关系时也用 `decisions: []`，并在 `graph` 提交实际合法差异。剩余待办从公开结果读取并另行处置。

正常演进的 `decisions` 只接受 `add` 和 `modify`。显式 `keep`、`delete`、换 ID 替代旧块、移除存量图节点或破坏其最后合法归属都会使整批被拒。需求范围收窄时修改原 ID。旧版本的历史动作和显式迁移中的原来源处置按相应合同解释。

成功的 apply 在受理时即保存实际改动，按 chunk ID 记录所属文件、受理后的正文和真实图差异。后续分析承接最新受理状态。已确认内容需要修改时，先按层返工。各层 `confirm` 核对已有记录、审阅与该层待办，然后开放下一阶段。层确认由此承接实际改动与空差异两种路径。

PRD 确认后，`fsd create` 分析或调整根模块，`fsd decompose <parentSplit> <childRootId>` 逐层处理子模块。FSD 设计完成后，以 `fsd confirm --review-context` 取得完整接口审阅依据，经真实审阅后用 `--review-file` 提交确认。在 `ait-specgraph/2` 中，模块 TEST 的制品归属随 FSD 设计确认。随后以 `tdd create` 逐文件分析和提交普通 TDD、其普通制品与单测绑定，再执行 `tdd confirm`。依据各层公开结果及 `version status <version> --inspect` 处置真实的 `pending` 和 `pending_origins`。修改使当前层 TEST 产生新待办时，对最新来源重新分析。

可执行的首轮、后续迭代、单块修改、空差异与仅边变更示例见 [Node 完整流程](docs/node-api.md#完整-node-流程首轮与第二轮)和 [CLI PowerShell 模板](docs/cli.md#完整-powershell-调用模板)。

例如，订单项目的 `[FSD]-product` 已受理两个普通职责。`[FSD]-product:checkout` 拆出 `[FSD]-product-checkout` 子模块，`[FSD]-product:pricing` 直接细化成 `[TDD]-order_pricing` 文件设计。使用包含 `{"protocol":"spec-evolution/1","kind":"analyze"}` 的 `design-analyze.json`，在对应阶段分别读取两份讨论。

```sh
ait fsd decompose "[FSD]-product:checkout" "[FSD]-product-checkout" --evolution-file design-analyze.json
ait tdd create "[TDD]-order_pricing" --parent "[FSD]-product:pricing" --evolution-file design-analyze.json
```

第一条在 FSD 层开放且父职责已受理时调用。宿主根据该讨论的实际 `context_token` 提交子模块设计，完成接口审阅和 `fsd confirm` 后，再调用第二条讨论直接由定价职责承接的制品。每个模块仍单独定义自己的 TEST。

### 模型阅读载体

先通过 `core.governance.getPolicy()` 或 `ait version status --capabilities` 检查 `capabilities.model_input` 是否为 `1`。支持时，可在三个现有入口显式选择 `model`。

| 用途 | Node API | CLI |
| --- | --- | --- |
| 规格讨论 | `prd.create`、`fsd.create`、`fsd.decompose` 或 `tdd.create` 的 `evolution` 中传入 `kind:"analyze"` 与 `contentMode:"model"` | 在 `--evolution-file` 的 analyze JSON 中设置 `"contentMode":"model"` |
| 接口审阅读取 | `core.fsd.confirm({reviewContext:true,contentMode:"model"})` | `ait fsd confirm --review-context --content-mode model` |
| 单个制品生成 | `core.delivery.prepare({ownerChunkId,contentMode:"model"})`。需要文件指针时额外传 `output:"file"` | `ait codegen prepare <属主ID> --content-mode model`，返回文件指针 |

讨论、审阅读取及内存生成从成功结果的 `model_input.text` 取模型正文。文件生成读取 `bundle_path` 指向的完整 UTF-8 JSON，先用指针的 `bytes` 和 `sha256` 核对文件字节，再取其中的 `text`。`sources` 保留每项来源的身份、前后视图、用途和有序 `[startByte, endByte)` 区间。宿主以 UTF-8 字节切片并按顺序连接区间，可精确还原该来源，用于核对和定位审阅行号。缺失的变更一侧以 `null` 表示，空正文仍有自己的来源条目。模型直接读取单份 `text`。

下面的 Node ESM 示例在已开版且可讨论 PRD 的项目根运行。保存为 `discuss-prd.mjs`。第三个参数指定宿主自己的 `.mjs` 模型适配器，其默认导出接收完整正文并返回模型结果。已有项目的 PRD 根取自正式基线，空项目使用调用者选定的初始根。

```js
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createCoreApi } from "ait-core";

const [id, userRequest, modelFile] = process.argv.slice(2);
if (!id || !userRequest?.trim() || !modelFile) {
  throw new Error("请提供 PRD 根 ID、用户原话和模型适配器路径");
}

function take(result) {
  if (!result.ok) throw new Error(`${result.code}: ${result.error}`);
  return result.data;
}

const core = createCoreApi();
const policy = take(await core.governance.getPolicy());
if (policy.capabilities?.model_input !== 1) {
  throw new Error("当前安装未声明模型阅读载体能力");
}
const { default: askModel } = await import(pathToFileURL(resolve(modelFile)).href);
if (typeof askModel !== "function") throw new Error("模型适配器须默认导出函数");

const context = take(await core.prd.create({
  id,
  evolution: { protocol: "spec-evolution/1", kind: "analyze", userRequest, contentMode: "model" },
}));
if (context.mode !== "discussion-context-model" || context.model_input.mode !== "model-input") {
  throw new Error("缺少本次讨论的完整模型正文");
}
const proposal = await askModel(context.model_input.text);
console.log(JSON.stringify({ contextToken: context.context_token, proposal }, null, 2));
```

例如从项目根运行 `node discuss-prd.mjs "[PRD]-product" "希望在提交订单前看到费用明细" ./ask-model.mjs`。核对模型决定后，宿主使用原 `context_token`、同一目标和原始诉求提交实际 apply。接口审阅同样先读取完整材料，再按原协议提交实际审阅，保留 `request_fingerprint` 及逐源定位。apply 和审阅提交均省略 `contentMode`。原有默认或显式 `inline`、`references` 载体按其各自契约继续使用。

完整生成载体、回执与逐源区间的用法见 [Node 模型阅读示例](docs/node-api.md#模型阅读载体的完整消费)和 [CLI 模型阅读示例](docs/cli.md#模型阅读载体)。

### 第二轮迭代：从正式基线定位现有模块

首轮合入后，从项目根开始下一轮。`core.graph.export()` 或 `ait specgraph export` 默认读取正式基线。开版后，把返回的 `version` 显式传给图导出。AIT 按该工作版本绑定的父基线及本轮差异还原完整有效图，新轮尚无差异时也能读到继承的节点、边和制品归属。两个导出调用都只读。`project-docs/versions/<version>/` 保存本轮实际改动及记录，未改的规格沿用父基线。以下示例以 `ait-specgraph/2` 的已合入项目为起点，使用尚未占用的版本号。

**Node ESM。** 将以下内容保存为 `next-round.mjs`，从项目根运行 `node next-round.mjs v0.2 "用户原话"`。

```js
import { createCoreApi } from "ait-core";

const [version, userRequest] = process.argv.slice(2);
if (!version || !userRequest?.trim()) throw new Error("请提供新版本号和本轮用户原话");
const core = createCoreApi();
function take(result) {
  if (!result.ok) throw new Error(`${result.code}: ${result.error}`);
  return result.data;
}

const baseline = take(await core.graph.export());
const [prd, ...otherRoots] = baseline.specs.filter(node => node.type === "prd" && !node.chunk_id.includes(":"));
if (!prd || otherRoots.length) throw new Error("正式基线须有唯一 PRD 根");
const opened = take(await core.version.create({ version }));
const graph = take(await core.graph.export({ version: opened.version }));
const byUri = new Map(graph.specs.map(node => [node.uri, node]));
for (const edge of graph.edges.filter(edge => edge.rel === "derives" && byUri.get(edge.src)?.chunk_id === prd.chunk_id)) {
  const module = byUri.get(edge.dst);
  if (!module) throw new Error("继承边缺少目标节点");
  console.log({ root: module.chunk_id, file: module.file, parent: prd.chunk_id });
}
for (const edge of graph.edges.filter(edge => edge.rel === "decomposes")) {
  const parent = byUri.get(edge.src);
  const child = byUri.get(edge.dst);
  if (!parent || !child) throw new Error("继承的模块关系缺少端点");
  console.log({ parentSplit: parent.chunk_id, childRootId: child.chunk_id, file: child.file });
}
for (const edge of graph.edges.filter(edge => edge.rel === "details")) {
  const parent = byUri.get(edge.src);
  const tdd = byUri.get(edge.dst);
  if (!parent || !tdd) throw new Error("继承的文件细化关系缺少端点");
  console.log({ parent: parent.chunk_id, id: tdd.chunk_id, file: tdd.file });
}
const discussion = take(await core.prd.create({ id: prd.chunk_id,
  evolution: { protocol: "spec-evolution/1", kind: "analyze", userRequest } }));
if (discussion.mode !== "discussion-context" || !discussion.evolution) throw new Error("缺少完整 PRD 讨论");
console.dir(discussion, { depth: null, maxArrayLength: null, maxStringLength: null });
```

**CLI（PowerShell 7）。** 在项目根运行。将 `$Version` 设为下一轮版本，草稿 JSON 放在受管目录之外。

```powershell
function Invoke-Ait([string[]]$CliArgs) {
    $stdout = & ait @CliArgs
    $exit = $LASTEXITCODE
    $result = ($stdout -join [Environment]::NewLine) | ConvertFrom-Json
    if ($exit -ne 0 -or -not $result.ok) { throw "$($result.code): $($result.error)" }
    return $result.data
}
$Version = Read-Host "输入新版本号"
$UserRequest = Read-Host "输入本轮用户原话"
$baseline = Invoke-Ait @('specgraph', 'export')
$prd = @($baseline.specs | Where-Object { $_.type -ceq 'prd' -and $_.chunk_id -cnotmatch ':' })
if ($prd.Count -ne 1) { throw '正式基线须有唯一 PRD 根' }
$opened = Invoke-Ait @('version', 'create', $Version)
$graph = Invoke-Ait @('specgraph', 'export', '--version', $opened.version)
$byUri = [Collections.Generic.Dictionary[string,object]]::new([StringComparer]::Ordinal)
foreach ($node in $graph.specs) { $byUri.Add($node.uri, $node) }
$graph.edges | Where-Object { $_.rel -ceq 'derives' -and $byUri[$_.src].chunk_id -ceq $prd[0].chunk_id } |
    ForEach-Object { $byUri[$_.dst] } | Select-Object chunk_id, file
$graph.edges | Where-Object { $_.rel -ceq 'decomposes' } | ForEach-Object {
    $parent = $byUri[$_.src]
    $child = $byUri[$_.dst]
    if ($null -eq $parent -or $null -eq $child) { throw '继承的模块关系缺少端点' }
    [pscustomobject]@{ parentSplit = $parent.chunk_id; childRootId = $child.chunk_id; file = $child.file }
}
$graph.edges | Where-Object { $_.rel -ceq 'details' } | ForEach-Object {
    $parent = $byUri[$_.src]
    $tdd = $byUri[$_.dst]
    if ($null -eq $parent -or $null -eq $tdd) { throw '继承的文件细化关系缺少端点' }
    [pscustomobject]@{ parent = $parent.chunk_id; id = $tdd.chunk_id; file = $tdd.file }
}
$draft = Join-Path $PWD.Path 'next-prd-analyze.json'
@{protocol='spec-evolution/1'; kind='analyze'; userRequest=$UserRequest} |
    ConvertTo-Json | Set-Content -LiteralPath $draft -Encoding utf8NoBOM
$discussion = Invoke-Ait @('prd', 'create', $prd[0].chunk_id, '--evolution-file', $draft)
if ($discussion.mode -cne 'discussion-context' -or $null -eq $discussion.evolution) { throw '缺少完整 PRD 讨论' }
$discussion | ConvertTo-Json -Depth 100
```

默认讨论返回完整内联正文。宿主把 `background` 和 `evolution.sources` 中的整份现行 PRD 连同用户原话交给模型。用本次的 `context_token` 提交实际 `add`、`modify` 或空差异，未涉及的块和关系继续继承。PRD 确认后，从 `core.version.inspect({version})` 或 `ait version status <version> --inspect` 读取本轮待办并选择实际目标。导出图中 `edges[].src` 和 `dst` 对应 `specs[].uri`，`derives` 找到顶层 FSD，`decomposes` 给出子模块讨论的 `parentSplit` 和 `childRootId`，`details` 给出文件设计讨论的 `parent` 和 `id`。讨论时使用实际节点的 `chunk_id` 和规格 `file`。

需要查看所选版本的未决原来源时，使用 `core.graph.export({version, includePendingOrigins:true})` 或 `ait specgraph export --version <version> --include-pending-origins`。`pending_origins` 和 `origin_edges` 保留原来源身份，现行模块定位继续使用 `specs` 和 `edges`。逐目标就绪和可选引用正文的调用见 [Node API 参考](docs/node-api.md)和 [CLI 参考](docs/cli.md)。

### 交付、生成与回执

设计确认后，从 `core.graph.export({version})` 或 `ait specgraph export --version <version>` 的 `specs` 选择文件目标。`metadata.artifact_binding.owner` 是实际属主的 `chunk_id`，`metadata.artifact_binding.target` 是相对项目根的制品路径。`metadata.containingChunk` 将 TEST 定位到同一版本的被测根。`core.generation.status({version})` 也会按实际属主列出文件和核验发现。

| `ait-specgraph/2` 属主 | 图节点 | 生成包中的主要依据 | 唯一写入目标 |
| --- | --- | --- | --- |
| 普通 TDD 根（`tdd-root`） | `type=tdd`，`role=root` | 目标 TDD 全文、上游职责、本轮有效需求变化和依赖接口 | 根 chunk 绑定的普通制品 |
| FSD TEST（`fsd-test`） | `type=fsd`，`role=test` | 所属 FSD 根正文、TEST 判据、被测职责、模块入口及所需接口、现有验收文件内容 | TEST 绑定的模块验收文件，包括根模块验收 |
| TDD TEST（`tdd-test`） | `type=tdd`，`role=test` | 所属 TDD 全文（含被测根和 TEST）、从被测根绑定读取的普通制品路径与现有代码、现有单测文件内容及所需接口 | TEST 绑定的单测文件 |

每份生成包都记录唯一 `target_file` 的现状。单测生成包另以 `tested_file` 标记从被测 TDD 根读取的只读普通制品。已有文件提供完整原文，真实缺失的文件保留路径和 `absent` 状态，必要来源不可读时停止生成。被测根正文与其他所需正文重合时共享一次。只用于反查父职责的祖先根仅提供定位身份。来源仍有效的已确认继承制品也可以交付。

Node 的 `core.delivery.prepare` 恰选 `tddRootId` 或 `ownerChunkId`。显式 `tddRootId` 在新图中选择普通根，在旧图中兼容该版真实 TDD 根。`ownerChunkId` 可选新图三类属主。新图返回 `owner_chunk_id`、`owner_file`、`owner_kind` 与 `target_file`，普通根同时返回 `tdd_root`，两类 TEST 省略 `tdd_root`。TypeScript 可将显式 TDD 根调用返回的 `generation_token` 原样传给 `registerReceipt`，成功回执的 `tdd_root` 仍为必有字符串。通用选择和按字符串读取的令牌按实际角色判读结果。

CLI 的 `codegen prepare` 接收实际属主 ID 作为位置参数，固定返回仓外 `bundle_path`，目标状态在包内。Node 缺省返回内联 `content` 和 `target_state`，可用 `output:"file"` 选择文件交付。两个入口默认使用完整内联正文。选用 `contentMode:"references"` 或 `--content-mode references` 时，宿主核对该次载体的 UTF-8 字节数与 SHA-256 后，按同次引用还原完整正文。默认内联使用完整正文，`references` 使用还原的完整正文。选择 `model` 时直接把载体的 `text` 交给模型，`bytes` 和 `sha256` 绑定完整 `{mode,text,sources}` JSON。模型载体的 `Generation context` 来源保留目标和适用被测文件的真实状态及字节依据，可按返回的来源区间核对。实际写入仅限 `target_file`。

**Node ESM。** 在项目根从宿主调用下面的函数。`targetFile` 取自所选版本已确认图中的真实绑定。`generate` 由宿主提供，读取完整 `content` 并写入唯一 `target_file`。

```js
import { createHash } from "node:crypto";
import { createCoreApi } from "ait-core";

export async function generateArtifact(version, targetFile, generate) {
  const core = createCoreApi();
  function data(result) {
    if (!result.ok) throw new Error(result.code + ": " + result.error);
    return result.data;
  }
  const graph = data(await core.graph.export({ version }));
  const owners = graph.specs.filter(node =>
    node.metadata.artifact_binding?.owner === node.chunk_id &&
    node.metadata.artifact_binding.target === targetFile);
  if (owners.length !== 1) throw new Error("目标须有唯一属主");
  const owner = owners[0];
  const selection = owner.type === "tdd" && owner.metadata.role === "root"
    ? { tddRootId: owner.chunk_id } : { ownerChunkId: owner.chunk_id };
  const delivery = data(await core.delivery.prepare({ version, ...selection }));
  const bytes = Buffer.from(delivery.content, "utf8");
  if (delivery.target_state === "unreadable" ||
      bytes.length !== delivery.bytes || createHash("sha256").update(bytes).digest("hex") !== delivery.sha256) {
    throw new Error("目标不可读或生成包校验失败");
  }
  await generate(delivery);
  return data(await core.generation.registerReceipt({ generationToken: delivery.generation_token }));
}
```

**CLI（PowerShell 7）。** 复用前面的 `Invoke-Ait`，将 `$Version` 设为已完成 `tdd confirm` 的工作版本。用图中实际路径选择一份普通、模块验收或单测制品。

```powershell
$graph = Invoke-Ait @('specgraph', 'export', '--version', $Version)
$path = Read-Host '输入图中 artifact_binding.target 的项目相对路径'
$owners = @($graph.specs | Where-Object {
    $_.metadata.artifact_binding.owner -ceq $_.chunk_id -and
    $_.metadata.artifact_binding.target -ceq $path
})
if ($owners.Count -ne 1) { throw '目标须有唯一属主' }
$delivery = Invoke-Ait @('codegen', 'prepare', $owners[0].chunk_id, '--version', $Version)
$bundle = Get-Item -LiteralPath $delivery.bundle_path
if ($bundle.Length -ne $delivery.bytes -or (Get-FileHash -LiteralPath $bundle.FullName).Hash -ine $delivery.sha256) {
    throw '生成包校验失败'
}
Get-Content -LiteralPath $bundle.FullName -Raw -Encoding utf8
```

查看包内目标状态和完整正文。模型完成实际写入后，用本次返回的令牌登记回执。所有制品就绪后核验整版。

```powershell
Invoke-Ait @('codegen', 'receipt', '--generation-token', $delivery.generation_token)
Invoke-Ait @('codegen', 'verify', '--version', $Version)
```

回执从实际文件原字节计算 SHA-256，令牌已绑定该次交付的版本、属主与唯一目标。同一属主再次成功准备后应使用新令牌，已登记字节又发生变化时应重新交付并登记。Node 使用 `core.generation.verifyReceipts({version})`，CLI 使用 `ait codegen verify --version <version>` 核验整版。两种入口均检查 `enforcement`、`passed` 与 `findings`，按新图发现的 `owner_chunk_id` 或历史结果中的 `tdd_root` 定位要补生成的文件。

已有批准退役义务的版本继续使用 `codegen prepare ... --artifact-action delete`，宿主根据返回的实际目标执行删除，再以同一动作登记回执。普通规格增改须保留已有规格身份。完整调用和错误分支见 [Node API 参考](docs/node-api.md)和 [CLI 参考](docs/cli.md)。

### 受管 TEST 与合入

| 验证层 | 要证明的范围 |
| --- | --- |
| TDD TEST | 该文件的单元行为。 |
| FSD TEST | 本模块的对外行为及组合场景。模块自己的验收在直属 TDD 单测和直接子 FSD 验收两类必需前置均通过后运行。 |
| 根模块 TEST | 根模块自身的端到端验收，按同一前置规则独立运行。 |

**配置项目运行器。** 首次开版后，从项目根为当前 `ait-specgraph/2` 工作版本配置共享运行器。下面使用项目已安装的 Vitest，适用于每个 TEST 均只有一个必需运行项的项目。将 JSON 对象保存为 UTF-8 的 `test-runner.json`。

```json
{
  "protocol": "ait-test-runner/1",
  "file": ["node", "node_modules/vitest/vitest.mjs", "run", "{file}"],
  "group": ["node", "node_modules/vitest/vitest.mjs", "run", "{file}", "-t", "{groupPattern}"],
  "list": ["node", "node_modules/vitest/vitest.mjs", "list", "{file}", "--json"]
}
```

```sh
ait acceptance set --runner-file test-runner.json
```

Node 使用 `core.acceptance.set({runner})`，其中 `runner` 是同一个 JSON 对象。AIT 将它保存为项目共享的 `acceptance_runner`。后续版本沿用该配置，从当版有效图推导运行清单。合法配置可在 TEST 绑定尚未齐全时先保存。`set` 和 `acceptance show` 的 `layered.required_runs` 列出已知运行项，`layered.uncovered_runs` 显示缺少当前有效通过证据的项。必要定义缺失时 `layered.plan` 可为 `null`。`set` 只配置，`show` 只读。

同一 TEST 属主只有一个必需运行项时，整文件继续用 `file`，单组继续用 `group`。同一属主有多个必需运行项时，在同一个 `ait-test-runner/1` 对象中配置 `session`，指向项目已提供、支持共用协议的测试工具入口，并把 `{file}` 作为独立参数传入。只要测试选择中包含分组，就还需配置 `list`，用它列举绑定文件里的实际用例。缺少必需入口时，`layered` 会指出受影响的运行项。完整协议与适配器示例见 [Node API 共用入口](docs/node-api.md#共用入口的逐行协议)和 [CLI 运行器配置](docs/cli.md#配置项目运行器并绑定-test)。

**在设计时绑定 TEST。** 在所属 FSD 或 TDD 的 `apply` 中用 `graph.artifacts.set` 绑定 TEST 文件，用 `graph.tests.set` 记录覆盖及 `runs`。每个 run 用自己的稳定 `id`，通过 `test_chunk` 定位 TEST 直接绑定的文件。`execution` 可写 `{"select":"file"}` 运行整文件，或写 `{"select":{"group":"orders-read"}}` 运行稳定组。以示例的 Vitest 配置为例，测试文件用 `describe("orders-read", ...)` 声明含实际用例的组。`execution.after` 可按真实 TEST 与 run 的 ID 添加前置，`execution.prepare` 引用共享配置中的准备项。将旧显式计划迁入图模式时，逐项把文件、选择、前置和准备等运行意图落实到实际图绑定及共享模板，沿用已有稳定身份。

**生成并签收。** 各层确认后，按前一节分别生成受管文件并用各自的令牌登记回执。分组 TEST 签收时，AIT 通过共享 `list` 命令列举该文件的实际用例，核对所有已声明组。缺失、空组、歧义或错绑会阻止签收。整版回执核验后，运行 `ait acceptance show` 或调用 `core.acceptance.show()`，核对当前版本和推导出的清单。完整图绑定、模板参数与签收约定见 [Node API 参考](docs/node-api.md#绑定整文件与分组运行项)。

`acceptance run` 的独立验收与 `version confirm` 的最终确认各自计轮。每个新轮次都按依赖顺序运行该版完整清单，最终确认以物理 CPU 核心数为并发上限。多项 TEST 每次调用只为有可执行项的属主及其绑定文件启动一次 `session`，即使同轮补验只剩一项也沿用该入口。入口内的各项共用同一次测试工具启动。AIT 按各项的准备和直接前置独立放行，工具通过逐行 JSON 报告各项的实际开始和终态。各项超时从自己的实际启动计时。AIT 在每项准备或 TEST 得到实际结果后立即保存，所需准备及直接前置通过并成功保存后才启动后继。

验收失败、超时或主进程中断后，用原入口继续未结束的一轮。产品和测试代码未变时，保留已保存且仍适用的通过项，只补失败、超时、未启动、未完成、未成功保存及随后解锁的项。无法核实的准备只为仍需运行的项重做。比如单元已通过、模块超时、根 TEST 等待模块，单元的证据 ID 与起止时间沿用，重新执行模块，模块通过后执行根 TEST。只调整失败项的超时可承接其他通过项。产品或测试代码变化、新版本、成功后主动重验都开启全量新轮次。

按结构化结果判断业务状态。整轮通过须有 `passed:true`、`layered.complete:true`，且每个必需 run 都有本轮真实有效的通过证据。`ran` 表示本次调用是否启动过 TEST，`exitCode` 汇总实际启动项的退出状态。按 `layered.evidence` 的 `test_chunk` 与 `run_id` 查看每项状态、退出码、原因与时间。共用进程的启动次数和退出码不能代替逐项结果。只有与实际选择匹配且可核实的结果才计入通过。未运行、跳过、过期、缺配置、非零退出以及缺失或冲突的报告均不能计入通过。新执行的 `log_ref` 为 `null`，控制台输出用于当次排错。通过 `version status <version> --inspect` 或 `core.version.inspect({version})` 可读取结构化结果、退出码、原因与时间，包括异地取得的历史版本。

制品、回执和当版 TEST 清单就绪后，执行首次最终确认。检查实际验收结果后再合入。

```sh
ait version confirm "<实际版本>"
ait version merge "<实际版本>"
```

`version confirm` 核对各层确认、完整规格和图、接口审阅、待办及实际生成、复用或已有退役义务，然后按自己的验收轮取得全部必要 TEST 的真实通过，再保存最终确认并绑定实际代码提交。独立验收的通过结果不抵扣最终确认。即使分析和各层确认后没有制品变化，新版本也须完成本轮最终验收。确认未完成时先检查实际状态，处理原因后再次执行同一版本的 `version confirm`。若末项结果已保存且整轮证据仍有效，AIT 可直接核验整轮并完成正式确认，无须启动新的 TEST 进程。

`version merge` 消费仍有效的最终确认并核对其中的代码提交绑定，无须重新运行 TEST。确认依据变化时先重新确认。合入按受理记录取每个 ID 最后仍有效的正文和图差异，写入 `project-docs/docs/` 的完整新基线，同步索引与图，建立文档提交及其登记的版本短标签。`project-docs/versions/<version>/` 保存该轮改动文件和记录，未变规格从基线继承。下一轮承接这次实际合入形成的基线，各自记录增量。

每次成功合入都保留本次形成的最新基线证据和未完成工作。此前已合入版本的证据，只有在原文档标签和对应提交均可核实、工作树中的证据与原提交等价且没有独立改动时，才会从日常工作树移出。若旧证据有本地改动、含不明材料或来源无法核实，AIT 会保留该版本的证据目录。合入结果的 `warnings` 会报告 `EVIDENCE_RETAINED`，其中 `file` 指向保留的证据目录，`message` 包含版本和保留原因。制品回退原件、规格变更批次和版本目录均保留。

**旧显式验收入口。** 沿用旧显式配置的项目可使用 `ait acceptance set <command> --plan-file <UTF-8 JSON>` 或 `core.acceptance.set({command,plan})`。从同版 `layered.required_runs` 按真实 `id` 和 `test_chunk` 填写 `id/testChunkId`，旧图按实际 `test_tdd_root` 定位测试制品。`plan.version` 可用 `"current"` 在登记时绑定活动版本。每项 `argv` 的首元素为本机工具名，参数原样传递，路径相对项目根解析。`argv` 与该项的 `command` 互斥。已启用共享运行器的直接 TEST 图使用图推导的清单。

### 发布代码与文档

从宿主项目根先预览，再执行发布。Node 对应 `core.publish.push({dryRun:true})` 和 `core.publish.push()`。

```sh
ait push --dry-run
ait push
```

`--dry-run` 只读取本地引用并列出待推内容，不访问远端或准备认证。预览的 `publication.dryRun` 为 `true`，`publication.complete` 为 `false`，代码前置仍为 `unverified`。预览与发布均在本地检查已登记的文档标签。标签缺失或未直接指向提交时，AIT 会在推送前报告。实际发布使用各仓当前分支已配置的上游，缺少 remote 或上游时会指出对应仓库。未提交的改动不会随推送发布。发布沿用确认与合入的绑定结果，无须重新核验本版或历史版本的制品提交绑定。

1. 先推送代码仓当前分支。代码仓推送成功或远端报告已同步后，才开始推送文档仓。代码结果为失败或未知时，文档仓为 `not-run`。合法的纯文档项目直接推送文档仓。
2. 文档仓把当前分支与全部已登记版本标签一次原子推送。未登记的标签不会推送。任何待更新引用遭到拒绝（例如同名标签已指向不同提交），本批文档引用都不会更新。远端不支持原子推送时，结果为 `failed`，失败码为 `GIT_FAILED`，不会退回逐引用或非原子推送。
3. 分别查看两仓及每个分支、标签的实际结果。文档仓整批被拒时，原来已同步的引用仍记为 `nothing`，与失败项并存时仓库可为 `partial`。连接中断且无法确定结果时记为 `unknown`，调用方不能视为完成。若代码已发布而文档未完成，代码侧的成功结果保留。修正问题后显式再次执行 `ait push`，AIT 按实际状态补齐缺失项，分支已同步时仍可发布缺失标签。两仓均已同步也是正常结果。发布不强推，也不撤回已成功推送的代码。

先检查外层 `ok`。在 `capabilities.publication_details` 为 `1` 时，从 `publication.complete`、逐仓和逐引用状态判断结果。`codePrerequisite` 反映代码分支的实际结果，`requiredCommits` 为空，`observedCommit` 按实际响应报告。原有 `host.status`、`docs.status` 与各自的 `detail` 仍可读取，旧状态会将 `not-run`、`partial`、`unknown` 映射为 `failed`。完整字段和命令参数见 [Node API 参考](docs/node-api.md)和 [CLI 参考](docs/cli.md)。

### 返工与主动回退

`prd revert`、`fsd revert`、`tdd revert` 在同一未合入版本保留当前正文并重开对应层，失效受影响下游。随后重新 analyze／apply、逐层确认；层返工不选择任意历史内容点。

`version revert <version> --preview` 只读展示目标、文件、双仓绑定和指纹。核对后用同一版本／范围加 `--confirm` 执行，可用 `--expected-fingerprint` 传入实际预览指纹。默认撤销未合入轮次，或恢复到指定已合入版本**自身**的文档与代码状态；缺少标签或代码绑定会拒绝，远端不变。

仅制品回退只适用于当前未合入版本。预览时，Node 将 `rollback:{kind:"artifacts",ownerChunkIds}` 和 `preview:true` 传给 `core.version.revert`，CLI 将同一范围对象写入 UTF-8 JSON 后传给 `--rollback-file`，并加 `--preview`。在新图中，`ownerChunkIds` 可单独选择任一普通文件、模块验收文件或单测文件。兼容选项 `tddRootIds` 使用所选版本的真实 TDD 根。两组 ID 恰选一组，列表非空且成员唯一。核对预览路径后，沿用同一范围确认执行，恢复选定文件本轮开始的字节或原不存在状态。规格确认保留，关联回执、TEST 和最终确认失效。重新生成、登记并完成相关验收后，再做最终确认。

## 结果与错误处理

除 `baseline-summary` 成功时的展示外，CLI stdout 为单个 JSON 信封，进度写入 stderr，退出码仅随外层 `ok` 为 `0/1`。`baseline-summary` 始终返回摘要，默认输出 YAML 序列，`--format json` 输出 `{ok:true,data:items}`；Node 对应方法返回 `{scope,items}`，统计另用 `core.search.baselineStats()`。

外层成功不等于业务检查通过：验收需检查 `ran/passed/exitCode`、`layered.complete` 及逐 run 证据，`init --check` 需检查 `data.ok`，图验证需检查 `passed` 及 `policy_violations`，回执需检查策略及发现，推送还须检查 `host.status/docs.status` 与 `publication.complete`、逐 ref 结果。

错误信封的 `code` 用于分支，`error` 保留脱敏定位。未知参数报 `USAGE_ERROR`；令牌过期或规格改变时重新取得分析／交付；`CONFIG_UNREADABLE`、`INDEX_UNREADABLE` 等读取失败不能当作空项目。已知失败可带 `details.effect`（`none/rolled_back/partial`）、`retryable` 和定位 `issues`，须按实际结果判断后续操作。

`TRANSPORT_RESULT_UNKNOWN` 表示未取得可信终态，不代表没有副作用。先等待已启动工作结束，再通过公开状态、回执和验收证据核对；不能据此自动重启验收或提交。`confirm`、`sync`、`reindex` 均有副作用，不能作为只读刷新。API 不提供通用快照、任意操作的持久续作或一次执行保证；同一项目按单写者顺序推进。

## 回执与治理边界

共享配置位于 `project-docs/.meta/config.yaml`；机器本地覆盖位于 `project-docs/.meta/config.local.yaml`。回执策略配置示例：

```yaml
generation_receipts:
  enforcement: report
```

旧格式的 `report` 会报告缺失、过期或字节不匹配等发现，仍可能 `passed:true`；`block` 会据此阻断。`spec-evolution/1` 工作版本强制完整制品和 TEST 门禁，不能用 `report`、目录豁免或“只是文档”跳过受管制品的必要回执／验收。配置存在但损坏会报告 `CONFIG_UNREADABLE`，不会静默放宽策略。

回执关联最新交付、当前规格与制品 SHA-256；重新交付、规格变化或登记后再次修改制品，都可能使回执失效。它证明字节关联，不认证 agent 身份、不证明模型完整读取，也不保证业务语义正确；业务正确性仍需真实制品验收。

按所属版本查询审阅、生成和验收等证据时，仍在工作树中的记录按原布局读取。已移出的记录需要完整的文档仓以及该版本的原标签和提交对象。AIT 从原文档提交按需只读取回证据，查询不会回填工作树。若证据异常缺失、损坏或原来源不可用，查询会报告具体问题。只有原本无记录时，空结果才表示该版本没有相应证据。

已合入版本的回执属于历史只读证据：核验使用该版本保留的文件属主、交付定位和历史记录身份，不套用后来 baseline 的 `target_file`，也不会因为当时的 write token 已过期就把字节仍一致的历史回执改判为无效。它仍会报告历史制品缺失、不可读、字节改变或记录身份不一致；历史源损坏也不会被伪装成“当前文件不存在”。这种比对不会重新认证旧上下文的完整指纹或业务语义，也不写文件、重新 prepare 或为过期令牌新建记录。旧 token 不得用于 `registerReceipt`；当前变化应创建新版本并形成新的交付、回执、验收与合入记录。

`core.guard.evaluate(...)` 是同步纯判定函数。宿主在每次实际执行工具前调用它，并落实 `block` 决定。受保护路径包括 `project-docs/docs/`、`project-docs/versions/`、`project-docs/.meta/`，应经 AIT 正式接口修改。守卫不会限制普通源码只能由指定生成器写入，宿主仍须单独限制生成任务的目标范围。

具备工具拦截能力且落实判定的宿主渠道可提供准强制治理；没有拦截接口时，守卫只具建议性。两种情况下，core 自身的写时校验、确认和合入门禁仍生效。纯函数不能监控所有文件系统写入、解析任意脚本或防止恶意绕过，治理强度需按实际宿主能力说明。

## 兼容方向与版本号

已有 Node 项目的普通 `version create` 继承实际正式基线的图格式，`ait-specgraph/1` 会继续使用 /1 的 TDD 根和测试 TDD 约定。`init`、`init --check`、刷新 wrapper 和只读图导出同样保持既有格式。显式指定旧版查询时，读取该版本自己的图、TEST 与证据。转换工作版合入后，正式基线才采用 `ait-specgraph/2`，之前已合入的 /1 版本仍可按原图只读查询。

从已合入基线显式转换或接管时，先用 `core.governance.getPolicy()` 或 `ait version status --capabilities` 读取实时预检。两条路径均要求 `capabilities.legacy_migration:1`、`migration.eligible:true` 且无活动版本。预检不通过时读取 `migration.blockers`。

| 现有基线 | 预检识别 | 承接方式 |
| --- | --- | --- |
| Node `ait-specgraph/1` | `source_profile:"spec-evolution/1"`、`source_graph_schema:"ait-specgraph/1"`、`target_graph_schema:"ait-specgraph/2"`，安装包还须有 `capabilities.direct_test_artifacts:1` | 显式开转换工作版，按原图取得旧测试 TDD 及制品来源，通过对应 FSD/TDD 的讨论与处置，把测试文件承接给真实 TEST，必要时重新生成。以 `target_owner_chunk` 指明该文件的新图属主。 |
| Python AIT 历史项目 | `source_profile:"legacy-v019"`，使用该来源的迁移预检 | 从已合入状态接管，按公开讨论中的历史来源、文件与辅助资料完成处置。旧历史保持原字节，活动版本使用同一套 writer 与本轮签发的令牌。 |

两条路径均将预检实际返回的 `baseline_fingerprint` 原样作为 `baselineFingerprint`。Node 调用 `core.version.create({version,migration:{protocol:"spec-migration/1",baselineFingerprint}})`，CLI 将同一 `migration` 对象存为 UTF-8 JSON 并传给 `ait version create <version> --migration-file <JSON>`。工作版仍走完整 PRD、FSD、TDD、制品与受管 TEST 流程，成功合入后才成为后续普通迭代的基线。Python 版能否读取 Node 新写记录取决于相应实现支持的格式。

旧命名导出迁移到包根的分组 API，例如从 `getSessionContext` 迁到 `core.session.get()`，从独立令牌签发迁到 `core.delivery.prepare(...)`。完整替换表见 [Node 从旧命名导出迁移](docs/node-api.md#从旧命名导出迁移)。

| 标识 | 含义 |
| --- | --- |
| npm 包版本 `0.4.3` | 工具分发版本，见 `package.json`、`npm ls ait-core --depth=0` 或公开能力的 `package_version`。 |
| AIT 项目版本 `vMAJOR.MINOR` | 一轮项目迭代；`ait --version` 返回项目记录中数值最大的文档版本，没有记录或不在项目根时为 `unversioned`，不能据此判断工具包版本或项目健康。 |
| 规格图格式 `ait-specgraph/1` 或 `ait-specgraph/2` | 由所选版本的 `graph_schema` 指明。规格演进输入协议继续使用 `spec-evolution/1`。 |
| 项目 Git 标签与代码提交 | 文档合入提交内保存该版本的 `docs_ref` 和实际 `code_result`；文档标签从该提交记录创建，绑定对应代码提交，用于双仓追溯与回退。它不是 npm 版本标签。 |
