# CLI 命令参考

本文描述 `ait-core` 的 CLI 接口，运行环境为 Node.js 22 及以上，项目和版本的 Git 操作需要系统 Git。CLI 通过公共业务接口执行规格、版本、图查询、交付与回执操作。`ait --version` 返回项目文档版本。用 `ait version status --capabilities` 查询已安装包的实际 `package_version` 和能力。Node 集成入口见 [Node API 参考](node-api.md)。

## 安装与运行目录

需要安装时使用完成构建、打包并已验收的实际本地 tarball；下面路径需替换为实际文件，不表示本轮已构建或安装。安装包同时提供 `ait` 命令：

```sh
npm install --global /absolute/path/ait-core-0.4.3.tgz
ait init --name demo
```

本页不表示该包版本已发布到公开 registry。只有目标版本已经发布到所配置的 registry 时，才可按包名安装：

```sh
npm install --global ait-core
```

除 `ait clone` 外，在宿主项目根目录执行命令，该目录应包含 `project-docs/`。首次初始化前可直接运行 `ait init`；从已有双仓恢复时，在空的最终项目根运行 `ait clone`。初始化或克隆后优先使用项目本地 wrapper：

| 环境 | 项目入口 |
| --- | --- |
| Windows PowerShell | `& .\project-docs\.ait\ait-cli.cmd <命令及参数>` |
| Linux / macOS | `./project-docs/.ait/ait-cli <命令及参数>` |

下文的 `ait` 均可替换为对应 wrapper。入口记录当前 Node 和 CLI 的路径；安装位置或 Node 路径改变后，在项目根使用新安装的 `ait init --refresh-wrapper` 刷新。读取 Python AIT 管理的既有项目不要求迁移或重新初始化；显式刷新 wrapper 才会替换项目入口。

`project-docs/docs`、`project-docs/versions` 和 `project-docs/.meta` 由 AIT 管理。通过文档、版本和回执命令修改它们；普通编辑器或脚本只负责草稿与目标制品，不直接写这些目录来绕过门禁。CLI 没有任意元数据文件写入命令，也没有 `--root` 项目路径覆盖参数。

## 参数、输出与退出码

语法中的 `<值>` 必填，`[选项]` 可省略，`a|b` 表示二选一。含空格的查询、命令正文和路径应按所用 shell 引号规则传成一个参数。带值选项支持 `--name value` 和 `--name=value`；布尔选项只写名称，例如 `--check`，不接受 `--check=true`。普通路由重复带值选项采用最后一次值；`version status` 的全部选项、图查询和导出的 `--include-pending-origins`、`codegen prepare` 和 `fsd confirm` 的 `--content-mode`、`acceptance set` 的 `--runner-file`，以及四个规格写入入口的 `--context-token-file` 均拒绝重复。

未知命令、未知选项、多余位置参数、缺少必填参数和非法枚举返回 `USAGE_ERROR`。没有通用 `--help`、短选项、`--root` 或取消选项。各命令仅接受本页列出的参数。按项目以单写者顺序执行命令。普通规格读写、图和索引、生成与回执、状态读取及 TEST 验收直接使用当前业务来源。AIT 自身只在明确的版本或仓库操作中调用 Git。

除 `baseline-summary` 的成功展示外，stdout 始终为一个单行 JSON 信封：

```json
{"ok":true,"data":{"version":"v0.1"}}
```

```json
{"ok":false,"code":"USAGE_ERROR","error":"缺参数：--generation-token"}
```

退出码只反映外层 `ok`：`true` 为 `0`，`false` 为 `1`。业务检查未通过不一定使进程退出 `1`：

| 命令 | 外层成功后仍须检查 |
| --- | --- |
| `init --check` | `data.ok`、`data.missing`，以及存在时的 `data.wrapper_issue` |
| `acceptance run` | `data.ran`、`data.passed`、`data.exitCode`、新格式的 `data.layered.complete` |
| `specgraph validate-new-model` | `data.passed`、`data.violations`，以及独立的 `data.policy_violations`、`data.warnings` |
| `codegen verify` | `data.enforcement`、`data.passed`、`data.findings` |
| `push` | `data.host.status`、`data.docs.status`。若返回 `data.publication`，以 `complete` 和各仓、各引用的实际状态判断发布是否完成。 |

例如验收失败可返回以下结果，AIT 进程退出码仍为 `0`：

```json
{"ok":true,"data":{"ran":true,"passed":false,"exitCode":1}}
```

这是独立 `acceptance run` 的业务失败结果。旧版 legacy-v019 的 `version confirm` 若实际取得验收进程无启动错误、无终止信号并以正整数退出码正常结束，则返回以下拒绝，CLI 退出 `1`：

```json
{"ok":false,"code":"ACCEPTANCE_FAILED","error":"制品验收命令 exit=7（期望 0）"}
```

该窄分支省略 `details`，不生成有效新确认；验收命令可能已经修改文件，不能据此认为无副作用、已补偿或可自动重试。启动异常、信号、null／负数／非整数／NaN 状态，以及执行后的来源、Git、存储失败均不适用；无法取得可信结果时仍为 `TRANSPORT_RESULT_UNKNOWN`。新 profile 按分层验收返回真实逐 TEST/run 结果。

耗时操作的实际阶段进度写到 stderr，stdout 不混入进度、验收子进程输出或 Git 输出。通常每个阶段事件是独立 JSON 行：

```json
{"operationId":"本次运行标识","operation":"version.confirm","stage":"acceptance","status":"started"}
```

`stage` 为 `read`、`validate`、`assemble`、`write_bundle`、`register_delivery`、`acceptance`、`git` 或 `persist`；`status` 为 `started`、`completed` 或 `failed`。一次操作不保证出现所有阶段；事件不表示完成百分比，最终结果信封才是调用结论。脚本应分别处理 stdout 和 stderr。

认证准备是 stderr 的明确例外：在真实 TTY 中需要新凭据时，如果没有适用的 credential helper，AIT 会先在 stderr 说明标准 Git credential-store 的明文存储位置和仓库作用域，并显示默认选择为 No 的确认；用户明确同意后，才依次显示可编辑用户名和遮蔽输入的密码/token 提示。已有 helper 时跳过存储确认，直接沿用用户名、密码/token 提示。这些交互文字不是进度 JSON。提示期间产生的进度事件会先排队，提示结束后再以完整 JSON 行输出，stdout 仍只包含最终单行结果信封。CI 或其他非 TTY 调用不得把 stderr 假定为纯 JSON 流。

结果不包含 `next_action`，也不提供下一次调用指令。读取背景、生成、安排已确认 TEST 的验收和后续调用由调用方负责。同一项目按单写者顺序调用；一次执行期间不监测外围变化。普通规格、图/索引、生成/回执、状态和 TEST 不因底层检查调用 Git；Git 只用于明确的版本和仓库业务。外部终止进程或未收到可信结果时，先等待已启动工作结束并核对公开业务状态，不能假定此前副作用已撤销。

## 39 条 CLI 路由

下列 38 个命令项及 `--version` 特殊路由保持原身份。各自参数、默认、输入载体、返回、退出、副作用和错误在本节列出；JSON 载体的完整字段见后文。

### `--version`

~~~text
ait --version
~~~

| 参数 | 必填/默认/语义 |
| --- | --- |
| 无 | 不接受额外位置参数或flag。 |

| 结果与执行 | 规约 |
| --- | --- |
| Node映射 | `core.project.documentVersion()` |
| 成功data | {version:string}，最大文档版本或unversioned；不是npm版本。 |
| 参数/编码 | 只接受本节列出参数；JSON 文件须为可读的严格 UTF-8 对象，未知字段和非法组合返回 `USAGE_ERROR`。 |
| 退出码 | 外层ok=true退出0，ok=false退出1；业务passed/ran/complete/partial另查。 |
| 副作用/错误/重试 | 只读；返回文档版本不表示项目健康。 通用输入错误为 `USAGE_ERROR`；来源损坏保留实际 code 和定位；失败先核对公开业务状态与 details，再决定后续调用。 |

### `init`

~~~text
ait init [--name <name>] [--check] [--refresh-wrapper] [--new-model]
~~~

| 参数 | 必填/默认/语义 |
| --- | --- |
| `--name <name>` | 缺省从当前目录名归一。 |
| `--check` | 缺省 false；只读检查，与 `--refresh-wrapper` 互斥。 |
| `--refresh-wrapper` | 缺省 false；按当前真实 Node/bin 刷新本平台入口，与 `--check` 互斥。 |
| `--new-model` | 历史兼容空操作；不会升级legacy profile。 |

| 结果与执行 | 规约 |
| --- | --- |
| Node映射 | `core.project.init` |
| 成功data | {createdFiles,chunks,specs,status,files,skipped,project_model?,specification_state?}；`--check` 返回 `{ok:boolean,missing:string[],wrapper_issue?,project_model?,specification_state?}`。`data.ok` 表示项目是否就绪。 |
| 参数/编码 | 只接受本节列出参数；JSON 文件须为可读的严格 UTF-8 对象，未知字段和非法组合返回 `USAGE_ERROR`。 |
| 退出码 | 外层ok=true退出0，ok=false退出1；业务passed/ran/complete/partial另查。 |
| 副作用/错误/重试 | 新建 `spec-evolution/1` 项目时建立合法空 `ait-specgraph/2` 基线。已有项目保留自己的实际图格式。检查、显式刷新和重复初始化不转换既有图。实际创建或刷新失败按真实结果报告。 |

`ait init --check` 只读，不会创建、修复或刷新入口。检查正常完成时外层 `ok:true`，即使项目未就绪，进程也退出 `0`。以 `data.ok` 判断项目是否就绪，用 `data.missing` 定位缺项。

| `data.wrapper_issue` | 入口检查结果 | `data.missing` 中的入口路径 |
| --- | --- | --- |
| `missing` | 当前平台的入口文件缺失。`data.ok=false`。 | 列出该入口的项目相对路径。 |
| `not_executable` | 入口文件存在，但无法按其目标执行或入口模板损坏。`data.ok=false`。 | 省略该入口路径。 |
| `mismatch` | 入口格式合法，但与当前安装和平台期望的入口不一致。`data.ok=false`。 | 省略该入口路径。 |

入口正常时省略 `wrapper_issue`。其他项目结构的缺项继续由 `data.missing` 报告。需要更新入口时，在项目根用当前安装的 `ait init --refresh-wrapper` 显式刷新，再运行 `ait init --check`。`--check` 与 `--refresh-wrapper` 同传返回 `USAGE_ERROR`。

### `clone`

~~~text
ait clone <docs-url> [--host-url <url>] [--branch <branch>] [--docs-branch <branch>] [--git-username <account>]
~~~

| 参数 | 必填/默认/语义 |
| --- | --- |
| `<docs-url>` | 必填，文档仓地址。接受合法网络地址或从最终宿主项目根定位的相对路径。 |
| `--host-url <url>` | 缺省读取文档仓的共享 `host.url`。显式地址采用相同规则，仅覆盖本次选择。 |
| `--branch <branch>` | 源码：显式值→共享host.branch→远端HEAD。 |
| `--docs-branch <branch>` | 文档：显式值→文档远端HEAD；共享docs.branch只用于诊断。 |
| `--git-username <account>` | 可省略，HTTP账户匹配提示，不是密码。 |

| 结果与执行 | 规约 |
| --- | --- |
| Node映射 | `core.project.clone` |
| 成功data | {directory,resumed,host:{path,url,branch,commit},docs:{path,url,branch,commit},wrapper,warnings:string[]}。 |
| 参数/编码 | 只接受本节列出参数；JSON 文件须为可读的严格 UTF-8 对象，未知字段和非法组合返回 `USAGE_ERROR`。 |
| 退出码 | 外层ok=true退出0，ok=false退出1；业务passed/ran/complete/partial另查。 |
| 副作用/错误/重试 | 空最终 cwd，先 docs 后原地 host init/fetch/checkout。显式地址非法报 `REPOSITORIES_INVALID`，项目不写入。共享地址非法时指出文件和字段，保留已取得的文档仓。部分失败保留现场。再次显式调用仅复用来源、分支与目录匹配的真实仓库，已完成不拉新提交。通用输入错误为 `USAGE_ERROR`。来源损坏保留实际 code 和定位。 |

Git保持非交互，凭据由AIT准备；已有匹配credential直接使用，缺少时终端由AIT询问信息并引导标准helper，只有明确同意才配置明文store。公共匿名读取不强制凭据，SSH沿现key/agent；没有GCM要求。认证取消/无TTY有稳定码，不用Git子进程提示密码。

克隆失败报告实际阶段及位置并保留已创建仓库。修正原因且已启动工作结束后，可再次明确调用 `clone`；先核对真实仓库与本次来源，不通过删除现场或猜测目录身份继续。

### `repos show`

~~~text
ait repos show
~~~

| 参数 | 必填/默认/语义 |
| --- | --- |
| 无 | 不接受额外位置参数或flag。 |

| 结果与执行 | 规约 |
| --- | --- |
| Node映射 | `core.project.getRepositories()` |
| 成功data | {path,repositories:{schema_version:1,host:{url,branch?},docs:{url,branch?,path:"project-docs"}}}。 |
| 参数/编码 | 只接受本节列出参数；JSON 文件须为可读的严格 UTF-8 对象，未知字段和非法组合返回 `USAGE_ERROR`。 |
| 退出码 | 外层ok=true退出0，ok=false退出1；业务passed/ran/complete/partial另查。 |
| 副作用/错误/重试 | 只读，不认证远端，不更新 Git remote。缺失报 `REPOSITORIES_NOT_FOUND`，损坏或地址非法报 `REPOSITORIES_INVALID`。旧机器地址的诊断包含配置文件、具体字段和可用地址格式。通用输入错误为 `USAGE_ERROR`。来源损坏保留实际 code 和定位。 |

### `repos set`

~~~text
ait repos set --host-url <url> --docs-url <url> [--host-branch <branch>] [--docs-branch <branch>]
~~~

| 参数 | 必填/默认/语义 |
| --- | --- |
| `--host-url <url>` | 必填，源码仓的合法网络地址或宿主项目根相对路径。 |
| `--docs-url <url>` | 必填，文档仓的合法网络地址或宿主项目根相对路径。 |
| `--host-branch <branch>` | 可省略；省略即删除此前可选值。 |
| `--docs-branch <branch>` | 可省略；省略即删除此前可选值。 |

| 结果与执行 | 规约 |
| --- | --- |
| Node映射 | `core.project.setRepositories` |
| 成功data | 同repos show。 |
| 参数/编码 | 只接受本节列出参数；JSON 文件须为可读的严格 UTF-8 对象，未知字段和非法组合返回 `USAGE_ERROR`。 |
| 退出码 | 外层ok=true退出0，ok=false退出1；业务passed/ran/complete/partial另查。 |
| 副作用/错误/重试 | 完整验证后原子替换共享 repositories 配置，保留地址原文。不改 Git remote、不 commit/push，不保存凭据。路径或内容非法报 `REPOSITORIES_INVALID`，通用输入错误为 `USAGE_ERROR`。失败先核对公开业务状态与 details，再决定后续调用。 |

### `version create`

~~~text
ait version create <version> [--migration-file <path>]
~~~

| 参数 | 必填/默认/语义 |
| --- | --- |
| `<version>` | 必填vx.x，无默认；建立唯一活动版本。 |
| `--migration-file <path>` | 可省略，省略时继承实际合入基线的图格式。显式迁移读取 UTF-8 JSON 对象 `{"protocol":"spec-migration/1","baselineFingerprint":"<预检返回的实际指纹>"}`。只接受这两个字段，`baselineFingerprint` 取 `ait version status --capabilities` 的 `data.migration.baseline_fingerprint`。 |

| 结果与执行 | 规约 |
| --- | --- |
| Node映射 | `core.version.create` |
| 成功data | `{version:string,created_at:string,based_on:string\|null,graph_schema?:"ait-specgraph/1"\|"ait-specgraph/2",interface_profile?:"spec-evolution/1",migration?}`。`graph_schema` 描述工作版本的实际图。 |
| `migration` | 仅显式迁移返回 `{protocol:"spec-migration/1",baseline_fingerprint:string,source_profile:"legacy-v019"\|"spec-evolution/1",target_profile:"spec-evolution/1",source_graph_schema?:"ait-specgraph/1",target_graph_schema?:"ait-specgraph/2"}`。已合入旧 Node 图的转换分支含两项图格式。 |
| 参数/编码 | 只接受本节列出参数；JSON 文件须为可读的严格 UTF-8 对象，未知字段和非法组合返回 `USAGE_ERROR`。 |
| 退出码 | 外层ok=true退出0，ok=false退出1；业务passed/ran/complete/partial另查。 |
| 副作用/错误/重试 | 建立版本后从 PRD 讨论开始。迁移须无活动版本且预检为 `eligible:true`。旧 Node 图还需 `direct_test_artifacts:1`、预检来源 `spec-evolution/1` 且图格式为 `/1` → `/2`。目标为合入绑定的旧图及其代码提交。活动版本、陈旧指纹、不具备转换条件分别检查 `ACTIVE_VERSION_EXISTS`、`MIGRATION_STALE`、`MIGRATION_UNSUPPORTED` 与实际来源错误。仅成功合入转换工作版才提升正式基线。 |

`based_on` 是当前实际生效的合入基线。整版本回退后开版时，它指向恢复到的版本。空项目无前版时为 `null`。版本编号的最大值只用于浏览历史，继承依据是实际生效的基线。

### `version commit`

~~~text
ait version commit <version>
~~~

| 参数 | 必填/默认/语义 |
| --- | --- |
| `<version>` | 必填，不含路径分隔符。 |

| 结果与执行 | 规约 |
| --- | --- |
| Node映射 | `core.version.commit` |
| 成功data | {committed:string[],changes:string[]}。 |
| 参数/编码 | 只接受本节列出参数；JSON 文件须为可读的严格 UTF-8 对象，未知字段和非法组合返回 `USAGE_ERROR`。 |
| 退出码 | 外层ok=true退出0，ok=false退出1；业务passed/ran/complete/partial另查。 |
| 副作用/错误/重试 | 提交已定义规格状态；COMMIT_EMPTY不等于失败丢失数据；不创建新需求。 通用输入错误为 `USAGE_ERROR`；来源损坏保留实际 code 和定位；失败先核对公开业务状态与 details，再决定后续调用。 |

### `version status`

~~~text
ait version status <version> [--inspect [--include-review-context]]
ait version status --capabilities
~~~

| 参数 | 必填/默认/语义 |
| --- | --- |
| `<version>` | 普通状态和 inspect 必填；capabilities 分支禁止提供。 |
| `--capabilities` | 只读有效策略、实际安装包版本、能力及适用的迁移预检。旧 Node 图和适用的 legacy 来源均可返回 `migration`；已有 `/2` 基线省略转换预检。 |
| `--inspect` | 普通完整版本读模型，默认不展开审阅正文。 |
| `--include-review-context` | 仅--inspect同用，缺省false。 |

| 结果与执行 | 规约 |
| --- | --- |
| Node映射 | `core.version.status / core.governance.getPolicy / core.version.inspect` |
| 成功data | 普通状态为 `{version,phase,working,staged,committed,by_action,graph_schema?,pending_origins?}`；inspect 为 `{version,phase,based_on,confirmation,bindings,recovery}`，按实际来源追加 `evolution`、`acceptance`、`interface_review`、`review_context`、`pending_origins`；capabilities 返回有效治理策略及能力/迁移预检。 |
| 领取设计待办 | 使用 `--inspect` 的 `data.evolution.pending[]`，按 `layer`、`root_id` 和 `file` 选定讨论范围。`causes` 和 `reason` 继续用于概览。读同版图确认父职责、子模块或模块 TEST，再用对应的 `create` 或 `fsd decompose` 取得完整来源。 |
| `pending[].targets` | 可选。每项 `{id,state:"ready"\|"blocked",blocked_by:string[],sources:{source_id:string,confirmation_id:string\|null,batch_id:string}[]}`。同文件不同目标分别判断。`ready` 可受理，`blocked_by` 列实际提供方。按 `source_id` 和 `batch_id` 对照讨论的 `upstream_changes`，按 `confirmation_id` 区分确认。旧结果、历史、迁移及独立原来源待办可省略 `targets`。旧文件身份另见 `pending_origins`。 |
| `graph_schema` | 普通状态在适用的 Node 版本返回 `ait-specgraph/1` 或 `ait-specgraph/2`，对应查询的工作版或历史已合入版。 |
| `--capabilities` 的能力位 | `chunk_readiness?:1` 表示支持逐目标就绪，`context_references?:1` 表示可选择引用正文，`model_input?:1` 表示可在讨论、只读接口审阅和生成交付中选择模型正文，`direct_test_artifacts?:1` 表示安装包支持直接 TEST 属主。`graph_test_execution?:1` 表示支持共享项目运行器及 `ait-specgraph/2` 的逐项运行定义。用版本普通状态的 `graph_schema` 判断所选版本是否已采用此格式。`data.capabilities.package_version` 是实际安装包版本。 |
| `--capabilities` 的迁移预检 | `data.migration` 若有，包含 `source_profile:"legacy-v019"\|"spec-evolution/1"`、`target_profile:"spec-evolution/1"`、`baseline_fingerprint:string`、`eligible:boolean`、`blockers:{code:string,message:string}[]`。已合入原 Node 图的转换候选还返回 `source_graph_schema:"ait-specgraph/1"`、`target_graph_schema:"ait-specgraph/2"`。已有活动版本时读取 `blockers`，预检不改变原基线指纹。 |
| 参数/编码 | 只接受本节列出参数；JSON 文件须为可读的严格 UTF-8 对象，未知字段和非法组合返回 `USAGE_ERROR`。 |
| 退出码 | 外层ok=true退出0，ok=false退出1；业务passed/ran/complete/partial另查。 |
| 副作用/错误/重试 | 只读；`--capabilities` 与 `--inspect` 互斥；`--include-review-context` 仅与 inspect 同用；全部选项拒绝重复，显式版本不存在报 `VERSION_NOT_FOUND`。 通用输入错误为 `USAGE_ERROR`；来源损坏保留实际 code 和定位；失败先核对公开业务状态与 details，再决定后续调用。 |

普通/inspect 可附 pending_origins 完整原来源数组；旧缺字段保持缺失，不伪造空完成。每项 id/root_id/file/layer 明确所待层，仅 active 图下层为空不能当完成。inspect 的 recovery 仅为旧历史只读摘要，新格式固定 `{state:"none",phase:null,diagnostic:null}`。普通状态及 JSON `state` 的 `by_action` 统计所查版本实际登记的变更。新普通版本只记录实际 `add` 和 `modify`，省略的块不计数，旧版 `keep` 和 `delete` 仍按原记录解释。历史 TEST 从所查版本的 `acceptance.evidence` 读取，当时的命令、实际版本与运行项在 `acceptance.plan` 中按原记录查询。 已移出工作树的记录按所查版本的原文档提交读取，条件和失败处理见[同轮补验、再次确认与历史结果](#同轮补验再次确认与历史结果)。

### `version confirm`

~~~text
ait version confirm <version>
~~~

| 参数 | 必填/默认/语义 |
| --- | --- |
| `<version>` | 必填。 |

| 结果与执行 | 规约 |
| --- | --- |
| Node映射 | `core.version.confirm` |
| 成功data | {version,passed:true,plan_fingerprint,planned_operations,conflict_policy,acceptance,generation_receipts,warnings,code_result}。 |
| 最终确认调度 | 准备命令与实际运行项共同计入并发，合计最多占用执行机器的物理 CPU 核心总数。等待前置的会话不占运行名额。图上的自动前置（直属 TDD 单测、直接子模块 TEST）及声明的 `after` 均须实际通过且各自的结果已可靠保存，后继才可启动。使用项目运行器时，仍需运行的项还要等待自己声明的准备。空位释放后立即调度就绪项。允许并发时优先启动后继依赖链较长的项，链长相同或单核运行时按计划顺序。前置失败、超时或所需准备未通过时，受阻项在 `acceptance.layered.evidence` 中记 `not_run` 并给出原因，独立分支继续。 |
| 逐项结果 | 以 `run_id` 对应本轮清单，`acceptance.layered.evidence` 按计划顺序返回。`acceptance.ran` 和 `acceptance.exitCode` 描述本次调用实际启动的 TEST，`acceptance.passed` 和 `acceptance.layered.complete` 描述整轮。失败用 `version status <version> --inspect` 的 `data.acceptance.evidence` 读取该轮的失败和受阻状态。 |
| 旧版确定验收失败 | legacy-v019 的验收进程正常正整数退出、无启动错误且无信号时，返回 `{ok:false,code:"ACCEPTANCE_FAILED",error}`，CLI退出1且省略details，不生成有效新确认。实际命令可能已改文件；不能据此自动重试或推断无效果。其它不确定终态和执行后的失败仍按权威原结果／TRANSPORT_RESULT_UNKNOWN处理，spec-evolution/1不变。 |
| 参数/编码 | 只接受本节列出参数；JSON 文件须为可读的严格 UTF-8 对象，未知字段和非法组合返回 `USAGE_ERROR`。 |
| 退出码 | 外层ok=true退出0，ok=false退出1；业务passed/ran/complete/partial另查。 |
| 副作用/错误/重试 | 校验完整图、来源、审阅、实际制品与生成回执。新轮执行本版完整 TEST 清单。启用共享运行器时从本版有效图和共享配置派生，旧显式模式使用该版已登记计划。每项取得可靠终态就保存结果，后继继续等待必需的通过记录。整轮必需项全部实际通过后保存有效确认及代码绑定，必要时提交宿主仓。缺完整运行清单报 `ACCEPTANCE_PLAN_REQUIRED`，读取 `details.issues` 定位入口、工具或准备缺项。实际验收失败返回 `ACCEPTANCE_FAILED`，其他失败保留真实来源、回执、配置、Git 或存储诊断。 |

`version confirm` 与 `acceptance run` 各自计轮。首次最终确认即使刚完成独立验收，也从全量开始。已成功后主动再次确认、产品或测试代码发生变化、新版本首次确认，都从全量开始。当前轮因失败或中断未结束时，从同一项目根再次执行 `ait version confirm <version>`。此前只有部分结果通过且没有失败也可继续。产品与测试代码未变时，沿用本轮已保存且仍有效的通过结果，只补失败、超时、未启动、未完成、未成功保存的项，以及前置就绪后解锁的项。

沿用的通过项保留原 `evidence_id`、`started_at` 和 `finished_at`。最后一项结果已保存而正式确认尚未完成时，再次执行同一命令会核实整轮依据并完成确认，可返回 `acceptance.ran=false`、`acceptance.exitCode=null`。只要整轮证据仍有效，成功确认的 `passed`、`acceptance.passed` 和 `acceptance.layered.complete` 都为 `true`。本次有实际启动 TEST 且整轮通过时，`acceptance.exitCode=0`。

进入最终验收后失败或覆盖未齐，先前成功的确认会失去合入资格。用 `ait version status <version> --inspect` 查看 `confirmation` 和 `acceptance`，用 `ait acceptance show` 查看当前配置、逐项证据和未覆盖项。处理实际失败原因后，再按同轮或新轮条件确认。无法取得可信结果时，先等待已启动的工作结束并核对公开状态。

### `version merge`

~~~text
ait version merge <version>
~~~

| 参数 | 必填/默认/语义 |
| --- | --- |
| `<version>` | 必填，需当前有效最终确认。 |

| 结果与执行 | 规约 |
| --- | --- |
| Node映射 | `core.version.merge` |
| 成功data | {version,merged_chunks,commit,git,tag_created,plan_fingerprint,generation_receipts,warnings}。 |
| 参数/编码 | 只接受本节列出参数；JSON 文件须为可读的严格 UTF-8 对象，未知字段和非法组合返回 `USAGE_ERROR`。 |
| 退出码 | 外层ok=true退出0，ok=false退出1；业务passed/ran/complete/partial另查。 |
| 副作用/错误/重试 | 消费最近仍有效的最终确认，合入规格并提交文档仓，直接使用确认中的有效 TEST 证据。读取该提交内预写的 `docs_ref` 并创建同名短标签。缺少或失效的确认分别报 `CONFIRMATION_REQUIRED`、`CONFIRMATION_STALE`。标签冲突或写入失败应读实际结果及公开版本状态。 |

合入不会启动 TEST。独立 `acceptance run` 通过、历史 TEST 通过或较早已失效的确认都无法满足此门禁。最终确认失败后，再次取得有效最终确认才可合入。`version status <version> --inspect` 的 `confirmation.state` 为 `valid` 表示当前确认有效。

每次成功合入后，工作树保留刚形成的基线证据及未完成工作。AIT 只移出可从该版原文档标签和提交精确读回的旧版证据，且本地证据须与原提交等价、没有独立改动。制品回退原件、版本目录和规格变更批次继续保留。旧证据目录有本地改动、含不明材料或来源无法核验时，AIT 保留该目录，并在 `data.warnings` 中按版本返回 `EVIDENCE_RETAINED`。该项的 `enforcement` 为 `warn`，`file` 定位 `project-docs/.meta/evidence/<v>`，`message` 包含版本和保留原因。

### `version revert`

~~~text
ait version revert <version> [--preview] [--confirm] [--rollback-file <path>] [--expected-fingerprint <sha>]
~~~

| 参数 | 必填/默认/语义 |
| --- | --- |
| `<version>` | 必填，目标版本自身；不是它的父版本。 |
| `--preview` | 缺省 false；true 仅返回只读预览，不落盘、不执行；即使同时有 `--confirm` 也只预览。 |
| `--confirm` | 实际执行必填；缺省false。 |
| `--rollback-file <path>` | 可省略，默认 `{kind:"version"}`。严格 UTF-8 JSON 只允许下面三个分支。两组 ID 均使用所选版本图中的身份，列表非空且成员唯一。 |
| 整版本 | `{"kind":"version"}`，无 ID 列表。 |
| 按实际属主回退 | `{"kind":"artifacts","ownerChunkIds":["<图中的属主 chunk ID>"]}`。`/2` 可分别选择普通 TDD 根、FSD TEST、TDD TEST，各 ID 只选其唯一文件。兼容旧图时实际属主须为原图中的 TDD 根。 |
| 按 TDD 根回退 | `{"kind":"artifacts","tddRootIds":["<图中的 TDD 根 ID>"]}`。旧图含真实测试 TDD 根。`/2` 只选择普通 TDD 根所绑定文件。与 `ownerChunkIds` 互斥。 |
| `--expected-fingerprint <sha>` | 可省略；提供时须为同范围真实预览的 64 位小写 SHA-256，仍匹配当前目标，否则 `STALE_INPUT`。 |

| 结果与执行 | 规约 |
| --- | --- |
| Node映射 | `core.version.revert` |
| 成功data | 预览 `{version,preview:true,scope,paths,fingerprint,issues,repositories,binding}`。执行 `{version,reverted:true,mode:"merged"\|"unmerged",docs_anchor:string\|null,host_anchor:string\|null,removed_versions:string[],rollback?}`。`rollback` 记录 `kind`、`restored_files`、`invalidated_tdds`、`invalidated_tests`、`remote_changed:false`。仅制品执行的 `mode` 为 `unmerged`，`removed_versions` 为空。 |
| 参数/编码 | 只接受本节列出参数；JSON 文件须为可读的严格 UTF-8 对象，未知字段和非法组合返回 `USAGE_ERROR`。 |
| 退出码 | 外层ok=true退出0，ok=false退出1；业务passed/ran/complete/partial另查。 |
| 副作用/错误/重试 | 执行需 `--confirm`。整版本范围撤销未合入轮次，或将双仓恢复到已合入目标自身状态，缺标签/代码绑定先失败；artifacts 仅回退当前未合入版本选定制品，保留设计确认并失效关联回执、TEST 和最终确认；远端不变。 通用输入错误为 `USAGE_ERROR`；来源损坏保留实际 code 和定位；失败先核对公开业务状态与 details，再决定后续调用。 |
| 回退范围与错误 | artifacts 恢复版本起始字节或原不存在状态，不等于 reuse 确认；重新生成并登记受影响制品的回执，再用最终确认运行全部必需 TEST。`USAGE_ERROR`、`REVERT_PRECHECK_FAILED`、`STALE_INPUT`、`REVERT_FAILED`、`GIT_FAILED` 或绑定/来源错误保留真实原因。 |

### `version backfill-tags`

~~~text
ait version backfill-tags
~~~

| 参数 | 必填/默认/语义 |
| --- | --- |
| 无 | 不接受额外位置参数或flag。 |

| 结果与执行 | 规约 |
| --- | --- |
| Node映射 | `core.version.backfillTags()` |
| 成功data | {backfilled,skipped:[{version,reason}],git}。 |
| 参数/编码 | 只接受本节列出参数；JSON 文件须为可读的严格 UTF-8 对象，未知字段和非法组合返回 `USAGE_ERROR`。 |
| 退出码 | 外层ok=true退出0，ok=false退出1；业务passed/ran/complete/partial另查。 |
| 副作用/错误/重试 | 仅可验证历史锚点；不造缺失commit，不任意扫描v*；新短tag引用来自元数据，legacy ait/旧引用保留兼容。 通用输入错误为 `USAGE_ERROR`；来源损坏保留实际 code 和定位；失败先核对公开业务状态与 details，再决定后续调用。 |

### `prd create`

~~~text
ait prd create <id> [--evolution-file <path>] [--context-token <token> | --context-token-file <path>] [--file <path>] [legacy正文选项]
~~~

| 参数 | 必填/默认/语义 |
| --- | --- |
| `<id>` | 必填，定位唯一现行 PRD 的根 chunk。空基线首次建立时使用计划新建的 PRD 根 ID。同一个根参数用于本次 analyze 和 apply。 |
| `--evolution-file <path>` | 新格式必用，传 UTF-8 JSON。analyze 提供 `protocol`、`kind` 和非空的原始自然语言 `userRequest`。apply 保留同一 `userRequest`，提交实际 `add`、`modify` 和完整 `graph` 差异。已有条款足够时 `decisions` 可为空。 |
| `--context-token <token>` | 直接传入同次讨论返回的 `data.context_token`。apply 必须从直接参数和文件参数中选一种，analyze 省略两者。旧正文写入保留原直接参数。 |
| `--context-token-file <path>` | 仅用于 `--evolution-file` 的 `kind:"apply"`，与 `--context-token` 互斥。相对路径按 CLI 调用时的工作目录解析。文件为严格 UTF-8 的一行完整令牌，允许文件头一个 BOM、末尾一个 LF 或 CRLF。冲突或坏文件返回 `USAGE_ERROR`，不写入规格。见[讨论令牌文件](#讨论令牌文件)。 |
| analyze JSON 的 `contentMode` | 可省略，默认 `"inline"`。显式 `"inline"` 保留原响应。`"references"` 需要 `data.capabilities.context_references === 1`。`"model"` 需要 `data.capabilities.model_input === 1`，返回模型可直接阅读的正文。仅在 `--evolution-file` 的 `kind:"analyze"` 对象中提供。apply 携带该字段、传 `null` 或未知值均为 `USAGE_ERROR`。 |
| `--file <path>` | 缺省按根ID选当前层文件；模块名内部用_，父子名字连接用-，不允许绝对路径/..。 |
| `--content <text>` | 仅legacy；显式空串仍是写请求。 |
| `--content-file <path>` | 仅legacy；UTF-8正文，和--content互斥。 |
| `--action <add\|modify>` | 仅legacy；已有ID默认modify，其他add。 |
| `--overrides <id>` | 仅legacy根替换。 |
| `--skip-context` | 仅legacy显式跳过；不能绕新格式完整决定。 |

| 结果与执行 | 规约 |
| --- | --- |
| Node映射 | `core.prd.create` |
| 成功data | 省略 `contentMode` 或选择 `"inline"` 的 analyze 返回 `{mode:"discussion-context",version,layer,id,parent,background,context_token,evolution}`。apply 返回 `{mode:"written",layer,id,file,chunks,edges,phase,audit?,evolution}`。旧调用的 `evolution` 可省略。 |
| references 成功结果 | `mode:"discussion-context-references"`，保留 `version`、`layer`、`id`、`parent` 和 `context_token`。完整背景由 `texts` 与有序 `background_refs` 还原，`evolution.sources[].content_ref` 和上游可空的 `before_ref`、`after_ref` 使用同一 UTF-8 字节表。还原方法见 [fsd create](#fsd-create)。 |
| model 成功结果 | `mode:"discussion-context-model"`，保留 `version`、`layer`、`id`、`parent`、`context_token` 和 `evolution`。直接将 `model_input.text` 交给模型。`content_ref` 及非空的 `before_ref`、`after_ref` 指向该次 `model_input.sources` 中从零起算的索引。字段和调用示例见 [模型阅读载体](#模型阅读载体)。 |
| 参数/编码 | 只接受本节列出参数；JSON 文件须为可读的严格 UTF-8 对象，未知字段和非法组合返回 `USAGE_ERROR`。 |
| 退出码 | 外层ok=true退出0，ok=false退出1；业务passed/ran/complete/partial另查。 |
| 副作用/错误/重试 | 仅活动版本；PRD原诉求userRequest必填，分析完整唯一PRD。 analyze 只读，apply 只提交实际增改或空差异。新格式 `--evolution-file` 与旧正文及 `--skip-context` 等选项互斥。 通用输入错误为 `USAGE_ERROR`；来源损坏保留实际 code 和定位；失败先核对公开业务状态与 details，再决定后续调用。 |

日常需求先运行 analyze。以下 `prd-analyze.json` 示例中的 `userRequest` 是用户交给宿主的原话，可以是一句需求或多段 Markdown。已有项目从 `ait baseline-summary --scope prd --format json` 的 `data` 数组中取得唯一的 `[PRD]-名称` 根 ID，同文档的子块 ID 带 `:` 后缀。项目确实没有 PRD 文件时，将 `$PrdRoot` 设为本轮拟新建的 PRD 根 ID。

```json
{"protocol":"spec-evolution/1","kind":"analyze","userRequest":"已有导出能力也应能保留字段顺序。"}
```

```powershell
ait prd create $PrdRoot --evolution-file .\prd-analyze.json
```

这条命令在 `version create` 建立活动工作版本后执行。命令的 `<id>` 用于定位 PRD 文件，`userRequest` 可以完全没有需求条目 ID。宿主完整读取响应中现行 PRD 的 `background` 与 `evolution.sources` 正文，再决定要改哪一条、是否需要新增，或现有条款是否已经足够。初建时按实际空基线讨论。apply 使用同一根和同一原诉求，并传入这次讨论返回的 `data.context_token`，示例见[单块修改、新增、空差异与仅边变更](#单块修改新增空差异与仅边变更)。PRD 输入禁止 `originId` 和 `originResolution`。返回的下层 `pending_origins` 由 FSD 或 TDD 分别处置。

### `prd confirm`

~~~text
ait prd confirm
~~~

| 参数 | 必填/默认/语义 |
| --- | --- |
| 无 | 不接受额外位置参数或flag。 |

| 结果与执行 | 规约 |
| --- | --- |
| Node映射 | `core.prd.confirm` |
| 成功data | `{version:string,confirmed:string[],phase:VersionPhase,confirmed_batches?:string[]}`。`confirmed` 是本层确认的 chunk ID。普通规格确认必返 `confirmed_batches`，按生效顺序列出本次确认的实际变更批次 ID。无新增变更时为 `[]`。历史兼容结果可省略。 |
| 参数/编码 | 只接受本节列出参数；JSON 文件须为可读的严格 UTF-8 对象，未知字段和非法组合返回 `USAGE_ERROR`。 |
| 退出码 | 外层ok=true退出0，ok=false退出1；业务passed/ran/complete/partial另查。 |
| 副作用/错误/重试 | 确认本轮 PRD 决定并开放 FSD 设计。先处置 PRD 层实际待办。已明确列出的 FSD/TDD 待办可留给下层。成功进入 `prd-confirm`，再用 `fsd create` 进入根设计及 `fsd decompose` 递归取得实际模块的讨论。PRD 层未开放、尚有本层待办（`IMPACT_UNRESOLVED`）或来源及关系核验失败时，保留错误定位，FSD 阶段仍未开放。 |

### `prd revert`

~~~text
ait prd revert
~~~

| 参数 | 必填/默认/语义 |
| --- | --- |
| 无 | 不接受位置参数或选项。 |

| 结果与执行 | 规约 |
| --- | --- |
| Node映射 | `core.prd.revert` |
| 成功data | {version,reverted:string[],phase,rollback?:{kind:"layer",layer,restored_files,invalidated_tdds,invalidated_tests,remote_changed:false}}；reverted 是本次返工的 chunk ID 数组。 |
| 参数/编码 | 只接受本节列出参数；JSON 文件须为可读的严格 UTF-8 对象，未知字段和非法组合返回 `USAGE_ERROR`。 |
| 退出码 | 外层ok=true退出0，ok=false退出1；业务passed/ran/complete/partial另查。 |
| 副作用/错误/重试 | 保留当前规格正文，重开指定层并失效受影响的下游设计、生成/复用、TEST 和最终确认；不运行测试或提交 Git。按真实 pending 重新 analyze/apply，不能用返工代替语义处置。 通用输入错误为 `USAGE_ERROR`；来源损坏保留实际 code 和定位；失败先核对公开业务状态与 details，再决定后续调用。 |

### `fsd create`

~~~text
ait fsd create <id> [--parent <chunk>] [--evolution-file <path>] [--context-token <token> | --context-token-file <path>] [--file <path>] [legacy正文选项]
~~~

| 参数 | 必填/默认/语义 |
| --- | --- |
| `<id>` | 必填真实根chunk ID。 |
| `--parent <chunk>` | 首个根FSD指PRD根；既有归属可由图确定。 |
| `--evolution-file <path>` | 新格式必用；UTF-8 JSON EvolutionInput。analyze可带originId；origin apply须同originId及originResolution:{action:"retain"\|"modify"\|"delete"}，analyze/current禁止resolution。无新origin命令行flag。 |
| `--context-token <token>` | 直接传入同次讨论返回的 `data.context_token`。apply 必须从直接参数和文件参数中选一种，analyze 省略两者。旧正文写入保留原直接参数。 |
| `--context-token-file <path>` | 仅用于 `--evolution-file` 的 `kind:"apply"`，与 `--context-token` 互斥。相对路径按 CLI 调用时的工作目录解析。文件为严格 UTF-8 的一行完整令牌，允许文件头一个 BOM、末尾一个 LF 或 CRLF。冲突或坏文件返回 `USAGE_ERROR`，不写入规格。见[讨论令牌文件](#讨论令牌文件)。 |
| analyze JSON 的 `contentMode` | 可省略，默认 `"inline"`。显式 `"inline"` 保留原响应。`"references"` 需要 `data.capabilities.context_references === 1`。`"model"` 需要 `data.capabilities.model_input === 1`，返回模型可直接阅读的正文。仅在 `--evolution-file` 的 `kind:"analyze"` 对象中提供。apply 携带该字段、传 `null` 或未知值均为 `USAGE_ERROR`。 |
| `--file <path>` | 缺省按根ID选当前层文件；模块名内部用_，父子名字连接用-，不允许绝对路径/..。 |
| `--content <text>` | 仅legacy；显式空串仍是写请求。 |
| `--content-file <path>` | 仅legacy；UTF-8正文，和--content互斥。 |
| `--action <add\|modify>` | 仅legacy；已有ID默认modify，其他add。 |
| `--overrides <id>` | 仅legacy根替换。 |
| `--skip-context` | 仅legacy显式跳过；不能绕新格式完整决定。 |

| 结果与执行 | 规约 |
| --- | --- |
| Node映射 | `core.fsd.create` |
| 成功data | 省略 `contentMode` 或选择 `"inline"` 的 analyze 返回 `{mode:"discussion-context",version,layer,id,parent,background,context_token,evolution}`。apply 返回 `{mode:"written",layer,id,file,chunks,edges,phase,audit?,evolution}`。旧调用的 `evolution` 可省略。 |
| references 成功结果 | `mode:"discussion-context-references"`，保留 `version`、`layer`、`id`、`parent` 和 `context_token`。完整背景由 `texts` 与有序 `background_refs` 还原，`evolution.sources[].content_ref` 和上游可空的 `before_ref`、`after_ref` 使用同一 UTF-8 字节表。还原方法见 [fsd create](#fsd-create)。 |
| model 成功结果 | `mode:"discussion-context-model"`，保留 `version`、`layer`、`id`、`parent`、`context_token` 和 `evolution`。直接将 `model_input.text` 交给模型。`content_ref` 及非空的 `before_ref`、`after_ref` 指向该次 `model_input.sources` 中从零起算的索引。字段和调用示例见 [模型阅读载体](#模型阅读载体)。 |
| 项目公开接口 | `graph.interfaces.set` 保留四个接口身份字段，可选 `project_public: true`。在 FSD 层把标记写在唯一顶层 FSD 的普通具体功能 chunk 所承诺的符号上。讨论中的 `evolution.interfaces` 和 `evolution.before_interfaces` 只在各自实际登记时返回该字段。`false`、`null`、字符串或未知字段返回 `USAGE_ERROR`。入口、来源和示例见[纠正顶层职责并登记项目公开接口](#纠正顶层职责并登记项目公开接口)。 |
| /2 模块 TEST 绑定 | `graph.artifacts.set` 的 `{owner_chunk,target_file}` 将该 FSD 的实际 TEST 绑定到模块验收文件，`graph.tests.set` 声明覆盖和必需运行项。启用共享运行器时，通过 `runs[].execution` 声明整文件或组及可选前置、准备和超时，见 [acceptance set](#acceptance-set)。转换讨论返回所选旧测试文件的 `evolution.migration.artifact_sources`，逐文件按原 `source_path` 和 `before_sha256` 写入实际新 `target_owner_chunk`。 |
| 目标就绪 | 普通讨论从 `data.evolution.pending[].targets` 读取每个目标的 `id`、`state`、`blocked_by` 和 `sources`。`required_decisions` 列本次可受理的已有目标。完整正文还包含只读依据。越序提交 `blocked` 目标返回 `SPEC_INVALID`，其 `details.effect` 为 `none`。 |
| 普通 analyze 的上游来源 | `data.evolution.upstream_changes` 必有。根据已确认 PRD 的变更、根规划和图关系选择当前文件需要承接的来源。同一批次的同一来源通过多条路径影响当前文件时，去重合并责任与原因。不同确认保留各自条目。确无相关已确认变化返回 `[]`。PRD、历史兼容及迁移原来源讨论允许省略该字段。 |
| `batch_id` / `source_id` | 均为 `string`。`batch_id` 是上层实际确认的批次 ID，可与上层确认返回的 `confirmed_batches` 对照。`source_id` 是上层变更 chunk 的稳定 ID。 |
| `source_revision` / `revision` | 均为 `string`，分别是该批次确认变化前后的来源修订。 |
| `target_ids` / `reasons` | 均为 `string[]`。`target_ids` 是当前文件受影响的责任 ID，`reasons` 是去重的实际关联原因。 |
| `before` / `after` | 内联讨论中为 `string \| null`，提供该次修订的完整源 chunk 正文。引用分支改用 `before_ref` 和 `after_ref`，类型为 `TextRef \| null`。模型分支的这两个字段是 `ModelContentRef \| null`，按模型来源区间还原。`null` 表示该侧对象不存在，零长度区间还原为空字符串。 |
| 顶层既有职责纠错 | `/2` 活动版的普通 PRD 空差异确认有效，且目标没有其他上游变更或待处置依据时，仍可通过同一 `fsd create` 讨论纠正顶层 FSD 的现行普通职责。用唯一 `derives` 选择根，从本次 `required_decisions` 选择同文件的实际既有目标，依据完整已确认 PRD 和现行设计提交 `modify`。陈旧令牌返回 `CONTEXT_TOKEN_STALE`，不在本次选取范围内的目标返回 `SPEC_INVALID`，仍待定的真实来源按原有门禁在写入前拒绝。 |
| 参数/编码 | 只接受本节列出参数；JSON 文件须为可读的严格 UTF-8 对象，未知字段和非法组合返回 `USAGE_ERROR`。 |
| 退出码 | 外层ok=true退出0，ok=false退出1；业务passed/ran/complete/partial另查。 |
| 副作用/错误/重试 | 活动版本须已确认 PRD。analyze 只读，继承该版原始诉求。`/2` 的顶层 FSD 获得整份现行 PRD，递归模块获得本版有效 PRD 变化、实际父职责、目标原文、必要公开接口及类型。apply 只提交实际增改或空差异。未确认时报 `PRD_NOT_CONFIRMED`。缺失或损坏按实际来源报告；`--evolution-file` 与旧正文及 `--skip-context` 等选项互斥。 |

originId取同版本公开pending_origins[].id。分析包含整份原文件、`required_decisions`、原 PRD 链、依赖、TEST 与当前 PRD。提交使用 `originResolution` 显式处置该原来源，并仅在 `decisions` 中填写实际增改。原父已delete可用于原闭包讨论；retain/modify恢复current须有真正current父。context_token 绑定本次完整来源和意图；跨调用来源改变须重新分析。来源缺坏或歧义拒绝，不解析私有 token 或替换 hash。

#### 纠正顶层职责并登记项目公开接口

如果已合入的 PRD 已经说明订单查询的可验收行为，偏差出现在顶层的订单职责，可以在新工作版本先提交 PRD 空差异，再确认 PRD。以下 PowerShell 7 示例沿用[完整调用模板](#完整-powershell-调用模板)的 `Invoke-Ait`、`Write-JsonUtf8` 和 `New-EmptyGraphChanges`。在项目根运行。`$Version` 是拟开版本，`$UserRequest` 是本轮完整原始诉求，`$DraftRoot` 是受管目录之外已创建的草稿目录。示例假定基线采用 `ait-specgraph/2`，订单职责已经登记了两个符号，例如公开查询 `getOrder` 和供模块协作的 `readOrderRow`。首次登记两个符号时沿用相同的四个身份字段，取本次讨论与合法图变更中实际存在的职责和契约。

~~~powershell
$opened = Invoke-Ait @('version', 'create', $Version)
if ($opened.graph_schema -cne 'ait-specgraph/2') { throw '本例需要 /2 工作版本' }
$graph = Invoke-Ait @('specgraph', 'export', '--version', $opened.version)
$derives = @($graph.edges | Where-Object { $_.rel -ceq 'derives' })
if ($derives.Count -ne 1) { throw '需要唯一 PRD 到顶层 FSD 的 derives' }
$prdRoot = $graph.specs | Where-Object { $_.uri -ceq $derives[0].src -and $_.type -ceq 'prd' -and $_.metadata.role -ceq 'root' }
$fsdRoot = $graph.specs | Where-Object { $_.uri -ceq $derives[0].dst -and $_.type -ceq 'fsd' -and $_.metadata.role -ceq 'root' }
if (-not $prdRoot -or -not $fsdRoot) { throw '缺少实际根节点' }

$analysisFile = Join-Path $DraftRoot 'prd-correction-analyze.json'
Write-JsonUtf8 @{protocol='spec-evolution/1'; kind='analyze'; userRequest=$UserRequest} $analysisFile
$prdArgs = @('prd', 'create', $prdRoot.chunk_id, '--file', $prdRoot.file)
$prd = Invoke-Ait ($prdArgs + @('--evolution-file', $analysisFile))
Write-JsonUtf8 $prd (Join-Path $DraftRoot 'prd-correction-context.json')
$null = Read-Host '完整阅读 PRD 讨论并确认现行条款已覆盖诉求后按 Enter'
$applyFile = Join-Path $DraftRoot 'prd-correction-apply.json'
Write-JsonUtf8 @{
    protocol='spec-evolution/1'; kind='apply'; userRequest=$UserRequest
    decisions=@(); graph=(New-EmptyGraphChanges)
} $applyFile
$null = Invoke-Ait ($prdArgs + @('--evolution-file', $applyFile, '--context-token', $prd.context_token))
$prdConfirmed = Invoke-Ait @('prd', 'confirm')
if ($prdConfirmed.version -cne $opened.version -or $null -eq $prdConfirmed.confirmed_batches -or
    $prdConfirmed.confirmed_batches.Count -ne 0) { throw '需要本版实际 PRD 空差异确认' }

$fsdArgs = @('fsd', 'create', $fsdRoot.chunk_id, '--file', $fsdRoot.file)
$analysisFile = Join-Path $DraftRoot 'fsd-correction-analyze.json'
Write-JsonUtf8 @{protocol='spec-evolution/1'; kind='analyze'} $analysisFile
$discussion = Invoke-Ait ($fsdArgs + @('--evolution-file', $analysisFile))
Write-JsonUtf8 $discussion (Join-Path $DraftRoot 'fsd-correction-context.json')
$eligible = @($graph.specs | Where-Object { $_.file -ceq $fsdRoot.file -and
    $_.metadata.role -ceq 'responsibility' -and $_.metadata.containingChunk -ceq $fsdRoot.chunk_id -and
    $_.chunk_id -cin $discussion.evolution.required_decisions.id })
$eligible | Select-Object chunk_id,title
$id = Read-Host '完整阅读本次 PRD 和 FSD 来源后，选择实际偏离的已有职责 ID'
if ($id -cnotin $eligible.chunk_id) { throw '请选择本次讨论中的顶层已有职责' }
$bindings = @($discussion.evolution.interfaces | Where-Object { $_.boundary_chunk -ceq $id })
$bindings | Select-Object symbol,definition_chunk,implementation_chunk,project_public
$publicName = Read-Host '输入确认要对项目调用方公开的真实符号'
$moduleName = Read-Host '输入继续供模块协作的另一真实符号'
$public = @($bindings | Where-Object { $_.symbol -ceq $publicName })
$module = @($bindings | Where-Object { $_.symbol -ceq $moduleName })
if ($public.Count -ne 1 -or $module.Count -ne 1 -or $publicName -ceq $moduleName -or
    $module[0].project_public -eq $true) { throw '请选择已有的两个不同接口，其中第二个仍为模块接口' }
$bodyPath = Read-Host '输入保留原 @id 的完整修改后块草稿路径'
$reason = Read-Host '说明哪项现有 PRD 条款与该职责不符，以及本次如何纠正'
$delta = New-EmptyGraphChanges
$delta.interfaces.set = @(
    @{boundary_chunk=$id; symbol=$publicName; definition_chunk=$public[0].definition_chunk
      implementation_chunk=$public[0].implementation_chunk; project_public=$true}
    @{boundary_chunk=$id; symbol=$moduleName; definition_chunk=$module[0].definition_chunk
      implementation_chunk=$module[0].implementation_chunk}
)
$applyFile = Join-Path $DraftRoot 'fsd-correction-apply.json'
Write-JsonUtf8 @{
    protocol='spec-evolution/1'; kind='apply'; graph=$delta
    decisions=@(@{id=$id; action='modify'; reason=$reason
        content=(Get-Content -LiteralPath $bodyPath -Raw -Encoding utf8)})
} $applyFile
$written = Invoke-Ait ($fsdArgs + @('--evolution-file', $applyFile, '--context-token', $discussion.context_token))
$written.evolution.decisions
$updated = Invoke-Ait @('specgraph', 'export', '--version', $opened.version)
$actualExports = @((($updated.specs | Where-Object { $_.chunk_id -ceq $id }).metadata.interface_exports))
$published = @($actualExports | Where-Object { $_.symbol -ceq $publicName -and $_.projectPublic -eq $true })
$internal = @($actualExports | Where-Object { $_.symbol -ceq $moduleName -and $null -eq $_.PSObject.Properties['projectPublic'] })
if ($published.Count -ne 1 -or $internal.Count -ne 1) { throw '项目公开或模块接口登记与实际图不符' }
$actualExports | Select-Object symbol,definition,implementation,projectPublic
~~~

`boundary_chunk` 说明哪个具体功能职责向调用方承诺此符号。`definition_chunk` 定位实际提供方的完整对外声明，`implementation_chunk` 定位该职责下的实际实现归属。两者须是该职责或其真实下游，TEST 不能充当端点。符号必须在该边界的对外接口区段出现，并能在实际提供方定位到声明。项目公开标记只可在 FSD 设计阶段登记或调整。非法边界、TEST 端点、冲突的提供方或未经 FSD 受理的可见性变化按 `MUTATION_CONFLICT` 等实际图诊断拒绝，缺提供方正文或声明按 `SOURCE_MISSING`、`INTERFACE_MISSING` 等实际诊断拒绝。通过 `details.issues` 定位实际符号、文件或 chunk。省略 `project_public` 的登记继续按既有模块可见性处理。旧记录按其原有登记读取。公开标记用于规格取源，运行时导出仍由项目实现。

只纠正文时可提交完整空 `graph`。示例的图差异只登记实际接口，唯一 `derives`、PRD 正文和同文件未选职责由当前工作态承接。普通纠错保持原块 ID 和位置，已有 PRD 缺少要求时先修改并确认 PRD。扩展讨论的只读来源、另一个文件、陈旧令牌或新职责均不能借用该次顶层纠错。提交后按 `evolution.pending` 完成本轮实际待办，通过 `fsd confirm` 审阅并确认，再按该职责的 `details` 完成普通 TDD 及单测。根 TEST 的交付见[为根模块 TEST 取得项目公开契约](#为根模块-test-取得项目公开契约)。

#### 读取同次讨论的内联正文与引用正文

以下 PowerShell 7 示例复用 [完整调用模板](#完整-powershell-调用模板) 的 `Invoke-Ait`、`Write-JsonUtf8` 和 `Read-AitTextRef`。`$Version` 是当前活动版本。`$FsdRoot` 和 `$FsdFile` 取该版本 `--inspect` 的普通根 FSD 待办，或取 `specgraph export` 确认的现行根。`$DraftRoot` 是受管目录之外已有的草稿目录。两次请求之间保持规格现状。

```powershell
$policy = Invoke-Ait @('version', 'status', '--capabilities')
if ($policy.capabilities.context_references -ne 1) { throw '当前实现未报告引用能力' }
$base = @('fsd', 'create', $FsdRoot, '--file', $FsdFile)
$analysisFile = Join-Path $DraftRoot 'fsd-content-mode.json'
$analysis = @{protocol='spec-evolution/1'; kind='analyze'}
Write-JsonUtf8 $analysis $analysisFile
$inline = Invoke-Ait ($base + @('--evolution-file', $analysisFile))
if ($inline.mode -cne 'discussion-context') { throw '缺少完整内联讨论' }
$analysis.contentMode = 'references'
Write-JsonUtf8 $analysis $analysisFile
$referenced = Invoke-Ait ($base + @('--evolution-file', $analysisFile))
if ($referenced.mode -cne 'discussion-context-references' -or $referenced.version -cne $Version) {
    throw '缺少当前版本的完整引用讨论'
}
$background = @($referenced.background_refs | ForEach-Object { Read-AitTextRef $referenced.texts $_ }) -join ''
if ($background -cne $inline.background) { throw '还原的背景与内联正文不同' }
$sources = @($referenced.evolution.sources | ForEach-Object {
    [pscustomobject]@{id=$_.id; file=$_.file; view=$_.view; content=(Read-AitTextRef $referenced.texts $_.content_ref)}
})
$changes = @($referenced.evolution.upstream_changes | Where-Object { $null -ne $_ } | ForEach-Object {
    [pscustomobject]@{
        source_id=$_.source_id; batch_id=$_.batch_id; target_ids=$_.target_ids
        before=if ($null -ne $_.before_ref) { Read-AitTextRef $referenced.texts $_.before_ref }
        after=if ($null -ne $_.after_ref) { Read-AitTextRef $referenced.texts $_.after_ref }
    }
})
$excerpt = Read-AitTextRef @('前需求😀后') @{text_index=0; start_byte=3; end_byte=13}
if ($excerpt -cne '需求😀') { throw 'UTF-8 半开区间解码不符' }
[pscustomobject]@{background=$background; sources=$sources; changes=$changes; context_token=$referenced.context_token}
```

显式写入 `contentMode:"inline"` 与省略的响应形状一致。引用只在同次返回的 `texts` 内有效。`before_ref` 或 `after_ref` 为 `null` 时表示缺少该态，`start_byte == end_byte` 的引用还原为空字符串。普通测试 TDD 的背景与迁移原来源也可从完整引用正文读取。迁移的 `evolution.migration.sources` 和 `artifact_sources` 使用 `content_ref`，原制品依照返回的 `encoding` 还原字节并核对长度和摘要。引用讨论继续用自己的 `context_token` 提交，apply JSON 省略 `contentMode`。

#### 对照已有 TEST 再提交变更

在普通 `/2` 的 `fsd create`、`fsd decompose` 和 `tdd create` 讨论中，`data.evolution.required_test_targets` 列出本次可受理的同文件既有 TEST ID。没有此类目标时返回 `[]`。当前及前态的覆盖和绑定还可包含只读依据。上层模块 TEST 供核对父级覆盖。`child_tests`、`unit_targets` 和 `execution.after` 所指的直接前置只用于核对执行条件和顺序。模块验收围绕本模块公共入口的可观察行为，单测围绕所属普通文件的行为。PRD、历史处置、迁移及旧图沿用各自的讨论范围。

有同文件既有 TEST 时，模型载体在 `model_input.text` 中提供 `Current TEST discussion` 来源，汇集可写状态、前后绑定路径、覆盖关系、原件状态及实际运行项的前后入口（`select`、`prepare`、`after`）。内联在 `background` 中提供“TEST 对照说明”，引用模式用 `background_refs` 还原同一正文。已有普通 TDD 单测的模型分支通过 `evolution.test_artifact` 定位同次读取的实际文件，`loaded` 时可按 `content_ref` 还原全文并核对 `sha256`。对照已有判据、现行断言和实际入口，只修改本次可受理且确有变化的判据或运行。替换过时断言，合并重复检查，保留独有场景。

普通 `/2` apply 写入前拒绝同一 TEST 新造成的等价运行，返回 `MUTATION_CONFLICT`，`details.effect` 为 `none`。等价按整文件或组选择、场景、准备集合和合并去重后的直接前置判断。只换运行 ID、超时或集合顺序仍等价。根据 `details.issues` 的 `chunk_id`、`file` 及消息中的选择和双方运行 ID 定位冲突。在该 TEST 原有的 `graph.tests.set[].runs` 条目中按原 `id` 更新实际变化，保留其他有效运行。整文件和分组各有选择语义，同组中确有不同场景、准备或前置的运行可继续独立声明。

#### 先受理同文件提供方，再处理消费者

此例复用 [完整调用模板](#完整-powershell-调用模板) 的 `Invoke-Ait`、`Write-JsonUtf8` 和 `New-EmptyGraphChanges`。`$Version`、`$FsdRoot` 和 `$DraftRoot` 使用上例的当前版本、现行根及草稿目录。选择已有两个受影响责任的普通根 FSD，其中消费者只等待同文件的一个提供方。脚本以当前公开就绪结果选择目标。提交前由宿主阅读本次完整讨论，为两个实际修改准备各自的完整块正文。

```powershell
$policy = Invoke-Ait @('version', 'status', '--capabilities')
if ($policy.capabilities.chunk_readiness -ne 1) { throw '当前实现未报告目标就绪状态' }
$inspect = Invoke-Ait @('version', 'status', $Version, '--inspect')
$scopes = @($inspect.evolution.pending | Where-Object { $_.layer -ceq 'fsd' -and $_.root_id -ceq $FsdRoot })
$files = @($scopes | Select-Object -ExpandProperty file -Unique)
if ($files.Count -ne 1) { throw '请选择一个有待办的现行根 FSD 文件' }
$fsdArgs = @('fsd', 'create', $FsdRoot, '--file', $files[0])
$readFile = Join-Path $DraftRoot 'same-fsd-analyze.json'
Write-JsonUtf8 @{protocol='spec-evolution/1'; kind='analyze'} $readFile
$first = Invoke-Ait ($fsdArgs + @('--evolution-file', $readFile))
if ($first.mode -cne 'discussion-context' -or $first.version -cne $Version) { throw '缺少当前 FSD 讨论' }
$targets = @($first.evolution.pending | Where-Object { $_.file -ceq $files[0] } |
    ForEach-Object { $_.targets } | Where-Object { $null -ne $_ })
$consumer = $targets | Where-Object { $_.state -ceq 'blocked' -and @($_.blocked_by).Count -eq 1 } | Select-Object -First 1
if ($null -eq $consumer) { throw '当前文件没有此例所需的消费者' }
$provider = $targets | Where-Object { $_.state -ceq 'ready' -and $_.id -ceq $consumer.blocked_by[0] } | Select-Object -First 1
if ($null -eq $provider) { throw '消费者的同文件提供方尚未就绪' }
$provider.sources | Select-Object source_id,confirmation_id,batch_id
$consumer.sources | Select-Object source_id,confirmation_id,batch_id

function Write-FsdModify($Context, $Target, [string]$Path, [switch]$BlockedExample) {
    Write-JsonUtf8 $Context (Join-Path $DraftRoot 'same-fsd-context.json')
    if (-not $BlockedExample -and $Target.id -cnotin $Context.evolution.required_decisions.id) {
        throw '本次讨论未将该目标列为可提交'
    }
    $bodyPath = Read-Host "阅读同次完整讨论后，输入 $($Target.id) 更新后的完整块草稿路径"
    $reason = Read-Host '输入本次实际修改的理由'
    Write-JsonUtf8 @{protocol='spec-evolution/1'; kind='apply'; graph=(New-EmptyGraphChanges); decisions=@(@{
        id=$Target.id; action='modify'; reason=$reason; content=(Get-Content -LiteralPath $bodyPath -Raw -Encoding utf8)
    })} $Path
}

$applyFile = Join-Path $DraftRoot 'same-fsd-apply.json'
Write-FsdModify $first $consumer $applyFile -BlockedExample
$argsForEarlyApply = $fsdArgs + @('--evolution-file', $applyFile, '--context-token', $first.context_token)
$earlyStdout = & ait @argsForEarlyApply
$exit = $LASTEXITCODE
$early = ($earlyStdout -join [Environment]::NewLine) | ConvertFrom-Json
if ($exit -ne 1 -or $early.ok -or $early.code -cne 'SPEC_INVALID' -or $early.details.effect -cne 'none') {
    throw '越序提交未返回预期的零写入拒绝'
}

Write-FsdModify $first $provider $applyFile
$accepted = Invoke-Ait ($fsdArgs + @('--evolution-file', $applyFile, '--context-token', $first.context_token))
if ($accepted.mode -cne 'written') { throw '提供方未写入' }
$second = Invoke-Ait ($fsdArgs + @('--evolution-file', $readFile))
$unblocked = $second.evolution.pending | Where-Object { $_.file -ceq $files[0] } |
    ForEach-Object { $_.targets } | Where-Object { $null -ne $_ -and $_.id -ceq $consumer.id } |
    Select-Object -First 1
if ($null -eq $unblocked -or $unblocked.state -cne 'ready') { throw '消费者仍有其他来源或提供方待处理' }
Write-FsdModify $second $unblocked $applyFile
$written = Invoke-Ait ($fsdArgs + @('--evolution-file', $applyFile, '--context-token', $second.context_token))
if ($written.mode -cne 'written') { throw '消费者未写入' }
$written
```

越序用例使用消费者的真实目标 ID、完整变更正文和同次令牌。已知拒绝时可从 `details.issues` 读具体 chunk 和文件，规格、关系及待办保持原样。提供方成功后重新讨论，按剩余 `sources` 核对本次实际确认。如果当前设计已承接就绪来源，可省下正文修改，提交空 `decisions` 与完整空 `graph`。

### `fsd confirm`

~~~text
ait fsd confirm [--review-context [--content-mode model] | --review-file <path>]
~~~

| 参数 | 必填/默认/语义 |
| --- | --- |
| `--review-context` | 缺省 false。显式提供时只读取得审阅上下文，与 `--review-file` 互斥。 |
| `--content-mode model` | 仅与 `--review-context` 同用，需 `data.capabilities.model_input === 1`。省略时返回原内联审阅上下文。缺值、空值、重复、传 `inline` 或 `references`、或用于实际确认和提交审阅，均在读取前返回 `USAGE_ERROR`。 |
| `--review-file <path>` | UTF-8 JSON InterfaceReviewSubmission；指纹/所有判据与上下文匹配。 |

| 结果与执行 | 规约 |
| --- | --- |
| Node映射 | `core.fsd.confirm` |
| 成功data | 内联上下文分支 `{protocol,version,rule_version,request_fingerprint,targets,sources}`。`model` 保留相同审阅指纹、目标、判据及场景，另有 `model_input`，每项 `sources` 保留身份和摘要，以 `content_ref` 指向本次 `model_input.sources` 的从零起算索引。见[模型阅读载体](#模型阅读载体)。确认分支 `{version,confirmed:string[],phase,confirmed_batches?:string[],interface_review?}`。普通规格实际确认必返 `confirmed_batches`，按生效顺序列出本次确认的实际变更批次 ID，确无新增变更时为 `[]`。历史兼容结果可省略。`--review-context` 只提供审阅来源，无批次字段。 |
| 参数/编码 | 只接受本节列出参数；JSON 文件须为可读的严格 UTF-8 对象，未知字段和非法组合返回 `USAGE_ERROR`。 |
| 退出码 | 外层ok=true退出0，ok=false退出1；业务passed/ran/complete/partial另查。 |
| 副作用/错误/重试 | 确认根 FSD 和所有递归模块的现行设计、模块 TEST 与接口审阅。完成实际 FSD 待办后，可用 `--review-context` 取得完整审阅来源。必需审阅记录缺失或失效时，通过 `--review-file` 提交本次审阅结果。实际确认成功后进入 `fsd-confirm`，再用 `tdd create` 由本层直接实现的普通职责细化。`/2` 的模块验收设计及文件绑定由所属 FSD 管理。项目采用共享运行器时，本层还收口其各 TEST 的运行入口定义。旧图保留模块 TEST 到实际测试 TDD 的 `details`。待办、审阅失效或来源错误会阻断确认，保留具体定位。 |

### `fsd revert`

~~~text
ait fsd revert
~~~

| 参数 | 必填/默认/语义 |
| --- | --- |
| 无 | 不接受位置参数或选项。 |

| 结果与执行 | 规约 |
| --- | --- |
| Node映射 | `core.fsd.revert` |
| 成功data | {version,reverted:string[],phase,rollback?:{kind:"layer",layer,restored_files,invalidated_tdds,invalidated_tests,remote_changed:false}}；reverted 是本次返工的 chunk ID 数组。 |
| 参数/编码 | 只接受本节列出参数；JSON 文件须为可读的严格 UTF-8 对象，未知字段和非法组合返回 `USAGE_ERROR`。 |
| 退出码 | 外层ok=true退出0，ok=false退出1；业务passed/ran/complete/partial另查。 |
| 副作用/错误/重试 | 保留当前规格正文，重开指定层并失效受影响的下游设计、生成/复用、TEST 和最终确认；不运行测试或提交 Git。按真实 pending 重新 analyze/apply，不能用返工代替语义处置。 通用输入错误为 `USAGE_ERROR`；来源损坏保留实际 code 和定位；失败先核对公开业务状态与 details，再决定后续调用。 |

### `tdd create`

~~~text
ait tdd create <id> [--parent <chunk>] [--evolution-file <path>] [--context-token <token> | --context-token-file <path>] [--file <path>] [legacy正文选项]
~~~

| 参数 | 必填/默认/语义 |
| --- | --- |
| `<id>` | 必填真实根chunk ID。 |
| `--parent <chunk>` | `/2` 的新 TDD 选择由所在模块直接实现的唯一 FSD 普通具体功能 chunk，由 `details` 关联。该职责不得已经分解子模块。同文件其他职责可以各自分解或直接实现。已有合法父关系可省略。旧图中的测试 TDD 可归属模块 TEST，跨父重入须明确指定本轮已确认的新父 TEST。 |
| `--evolution-file <path>` | 新格式必用；UTF-8 JSON EvolutionInput。analyze可带originId；origin apply须同originId及originResolution:{action:"retain"\|"modify"\|"delete"}，analyze/current禁止resolution。无新origin命令行flag。 |
| `--context-token <token>` | 直接传入同次讨论返回的 `data.context_token`。apply 必须从直接参数和文件参数中选一种，analyze 省略两者。旧正文写入保留原直接参数。 |
| `--context-token-file <path>` | 仅用于 `--evolution-file` 的 `kind:"apply"`，与 `--context-token` 互斥。相对路径按 CLI 调用时的工作目录解析。文件为严格 UTF-8 的一行完整令牌，允许文件头一个 BOM、末尾一个 LF 或 CRLF。冲突或坏文件返回 `USAGE_ERROR`，不写入规格。见[讨论令牌文件](#讨论令牌文件)。 |
| analyze JSON 的 `contentMode` | 可省略，默认 `"inline"`。显式 `"inline"` 保留原响应。`"references"` 需要 `data.capabilities.context_references === 1`。`"model"` 需要 `data.capabilities.model_input === 1`，返回模型可直接阅读的正文。仅在 `--evolution-file` 的 `kind:"analyze"` 对象中提供。apply 携带该字段、传 `null` 或未知值均为 `USAGE_ERROR`。 |
| `--file <path>` | 缺省按根ID选当前层文件；模块名内部用_，父子名字连接用-，不允许绝对路径/..。 |
| `--content <text>` | 仅legacy；显式空串仍是写请求。 |
| `--content-file <path>` | 仅legacy；UTF-8正文，和--content互斥。 |
| `--action <add\|modify>` | 仅legacy；已有ID默认modify，其他add。 |
| `--overrides <id>` | 仅legacy根替换。 |
| `--skip-context` | 仅legacy显式跳过；不能绕新格式完整决定。 |

| 结果与执行 | 规约 |
| --- | --- |
| `--evolution-file <path>` | 现有 UTF-8 JSON 载体。普通 `/2` 活动版可在 apply 中单独提交 `testInputCorrection`。当前迁移 TDD 可选 `includeArtifactPaths`，分析和提交须一致。两个分支的规约与例子见下文。 |
| apply JSON 的 `testInputCorrection` | 仅当前命令的普通 `/2` 活动版允许。值为 `{inputFile:string,testFile:string,reason:string}`，三项均非空。`inputFile` 是普通根绑定的原件，`testFile` 是同文件 TEST 绑定的外层单测。两个不同路径均相对于项目根并使用正斜杠。`decisions` 及 `graph` 中全部数组为 `[]`。沿用同一根、文件、父级及本次讨论令牌。迁移、历史处置及非空 `includeArtifactPaths` 与纠正互斥。 |
| Node映射 | `core.tdd.create` |
| 成功data | 省略 `contentMode` 或选择 `"inline"` 的 analyze 返回 `{mode:"discussion-context",version,layer,id,parent,background,context_token,evolution}`。apply 返回 `{mode:"written",layer,id,file,chunks,edges,phase,audit?,evolution}`。旧调用的 `evolution` 可省略。 |
| references 成功结果 | `mode:"discussion-context-references"`，保留 `version`、`layer`、`id`、`parent` 和 `context_token`。完整背景由 `texts` 与有序 `background_refs` 还原，`evolution.sources[].content_ref` 和上游可空的 `before_ref`、`after_ref` 使用同一 UTF-8 字节表。还原方法见 [fsd create](#fsd-create)。 |
| model 成功结果 | `mode:"discussion-context-model"`，保留 `version`、`layer`、`id`、`parent`、`context_token` 和 `evolution`。直接将 `model_input.text` 交给模型。`content_ref` 及非空的 `before_ref`、`after_ref` 指向该次 `model_input.sources` 中从零起算的索引。字段和调用示例见 [模型阅读载体](#模型阅读载体)。 |
| 目标就绪 | 普通讨论从 `data.evolution.pending[].targets` 读取每个目标的 `id`、`state`、`blocked_by` 和 `sources`。`required_decisions` 列本次可受理的已有目标。完整正文还包含只读依据。越序提交 `blocked` 目标返回 `SPEC_INVALID`，其 `details.effect` 为 `none`。 |
| /2 文件属主 | 同一 TDD 的普通根绑定普通制品，`role:"test"` 的 TEST 绑定单测文件。分别在 `graph.artifacts.set` 提交自己的 `owner_chunk` 和 `target_file`。兼容 `tdd_root` 仅指实际普通根。单测覆盖通过 `graph.tests.set` 声明。启用共享运行器时，`runs[].execution` 使用整文件或分组选择，见 [acceptance set](#acceptance-set)。 |
| 同一次讨论修改普通根 | 已有普通 `/2` TDD 的 analyze 可同时取得根设计、同文件直接 TEST 的判据、该 TEST 实际绑定文件的现行原文及两者各自所需的来源。内联正文中的 `现行测试文件` 段保留路径与原文，引用模式从 `background_refs` 还原该段。模型模式的 `evolution.test_artifact` 给出 `target` 和 `state`；`loaded` 分支另有 `sha256` 和 `content_ref`。与现有绑定、覆盖及关系均相同且实际仅改根时，沿用本次令牌提交根的完整新正文，`graph` 的各变更数组为空。AIT 按提交后的设计核对根和单测各自的依据。读 `data.evolution.decisions` 和 `data.evolution.pending`，再查当前待办。判据仍适用且依据已覆盖时一次结清。缺失或新增依据仍须重新讨论。见[仅修改已有普通 TDD 的根](#仅修改已有普通-tdd-的根)。可写 TEST 和运行冲突见[对照已有 TEST 再提交变更](#对照已有-test-再提交变更)。 |
| 转换的旧制品处置 | `migration.artifacts` 给出原路径、原摘要和 `old_tdd_root`。`migration.artifact_sources` 提供本次选择的完整旧字节。向 `/2` 转换的处置使用 `target_owner_chunk`；`reuse` 和 `regenerate` 写实际新属主，`retire` 写 `null`。与旧 `target_tdd_root` 互斥。 |
| 普通 analyze 的上游来源 | `data.evolution.upstream_changes` 必有，字段和空值规则同 [fsd create](#fsd-create)。`/1` 的测试 TDD 沿 `details` 从已确认 FSD 的模块 TEST 取得本文件所需的确认变化；普通 TDD 从已确认的实际实现职责取得。`/2` 按每个具体功能 chunk 分别判断去向。同一个职责不能同时分解子 FSD 并细化普通 TDD。模块 TEST 直接拥有验收文件，无须创建测试 TDD。讨论上溯需求和祖先，并提供完整目标设计、依赖公开接口与类型。原图的测试 TDD 还可取得已绑定测试制品的实际路径和正文。引用分支还原 `background_refs` 后可读同一段。确无相关确认变化为 `[]`。 |
| 参数/编码 | 只接受本节列出参数；JSON 文件须为可读的严格 UTF-8 对象，未知字段和非法组合返回 `USAGE_ERROR`。 |
| 退出码 | 外层ok=true退出0，ok=false退出1；业务passed/ran/complete/partial另查。 |
| 副作用/错误/重试 | 仅活动版本，且 FSD 已确认。继承 PRD 原始诉求，禁止另传 userRequest。analyze 只读，apply 只提交实际增改或空差异。未确认时报 `FSD_NOT_CONFIRMED`。来源或目标绑定缺坏按实际诊断拒绝。新格式 `--evolution-file` 与旧正文及 `--skip-context` 等选项互斥。 通用输入错误为 `USAGE_ERROR`；来源损坏保留实际 code 和定位；失败先核对公开业务状态与 details，再决定后续调用。 |

originId取同版本公开pending_origins[].id。分析包含整份原文件、`required_decisions`、原 PRD 链、依赖、TEST 与当前 PRD。提交使用 `originResolution` 显式处置该原来源，并仅在 `decisions` 中填写实际增改。原父已delete可用于原闭包讨论；retain/modify恢复current须有真正current父。context_token 绑定本次完整来源和意图；跨调用来源改变须重新分析。来源缺坏或歧义拒绝，不解析私有 token 或替换 hash。

已绑定的单测文件缺失时，模型载体报告 `state:"absent"`，默认或引用正文无该文件原文。缺失文件不能作为同次结清的依据，按实际待办补讨论并完成所需制品交付。不可读的绑定文件按实际 `READ_FAILED` 诊断处理。相关设计、来源、提供方或测试文件跨调用发生变化而使令牌失效时，按 `CONTEXT_TOKEN_STALE` 拒绝，使用同一目标重新分析。受阻目标继续等待实际提供方，模块 TEST 与旧图中的测试 TDD 仍依各自的来源和待办处理。

#### 纠正误登记的测试输入

适用于作为样例输入保留、此前误登记为产品制品的文件。前提是本项目唯一活动版本采用 `ait-specgraph/2`，本轮 PRD 和 FSD 已有效确认，阶段为 `fsd-confirm` 或 `tdd-creating`。选用现行普通 TDD 根及同一份 TDD 的 TEST。父职责必须仍有其他实际实现，且这份 TDD 的有效引用只包含允许解除的归属、覆盖和直接单测前置。

先分析现行设计，再提交独立纠正决定。成功的 `data.mode` 为 `written`，`data.evolution.decisions` 为 `[]`，`data.evolution.staged_deletions` 只列外层 TEST 属主 ID。这一步退出当前图中的整份 TDD、两个制品绑定及对应单元覆盖，仅从父模块移除这一项直接单测前置，保留父模块正文和独立运行项。两个宿主文件在 apply 时均保留原路径和字节。

缺少令牌、混入普通变更或使用其他命令时返回 `USAGE_ERROR`。令牌无效、来源过期、属主或路径不符、文件缺失或不可读、存在不能解除的外部引用时，在写入前拒绝。读取外层 `code` 及 `details.issues`，用 `details.effect="none"` 核对零写入。来源过期后使用当次状态重新分析。

以下两个 PowerShell 7 片段在同一会话中执行，复用[完整调用模板](#完整-powershell-调用模板)中的 `Invoke-Ait`、`Write-JsonUtf8`、`New-EmptyGraphChanges`、`Get-AitSha256` 和 `Read-AitGenerationBundle`，以及后者使用的 `Read-AitTextRef`。`$Version` 取当前轮 `fsd confirm` 成功返回的 `data.version`。`$DraftRoot` 为受管目录之外已创建的草稿目录。在项目根运行。

~~~powershell
$status = Invoke-Ait @('version', 'status', $Version)
if ($status.graph_schema -cne 'ait-specgraph/2' -or $status.phase -cnotin @('fsd-confirm', 'tdd-creating')) {
    throw '需要已确认 FSD 的普通 /2 工作版本'
}
$graph = Invoke-Ait @('specgraph', 'export', '--version', $Version)
$roots = @($graph.specs | Where-Object { $_.type -ceq 'tdd' -and $_.metadata.role -ceq 'root' -and
    $_.metadata.artifact_binding.owner -ceq $_.chunk_id })
$roots | Select-Object chunk_id,file,@{Name='inputFile';Expression={$_.metadata.artifact_binding.target}}
$id = Read-Host '输入误登记设计的现行 TDD 根 ID'
$selected = @($roots | Where-Object { $_.chunk_id -ceq $id })
if ($selected.Count -ne 1) { throw '请选择唯一的现行 TDD 根' }
$root = $selected[0]
$tests = @($graph.specs | Where-Object { $_.type -ceq 'tdd' -and $_.file -ceq $root.file -and
    $_.metadata.role -ceq 'test' -and $_.metadata.containingChunk -ceq $root.chunk_id -and
    $_.metadata.artifact_binding.owner -ceq $_.chunk_id })
if ($tests.Count -ne 1) { throw '缺少同一份 TDD 的唯一 TEST' }
$test = $tests[0]
$inputFile = $root.metadata.artifact_binding.target
$testFile = $test.metadata.artifact_binding.target
if (-not $inputFile -or -not $testFile -or $inputFile -ceq $testFile) { throw '两条制品路径须各自唯一' }

$tddArgs = @('tdd', 'create', $root.chunk_id, '--file', $root.file)
$analyzeFile = Join-Path $DraftRoot 'test-input-analyze.json'
Write-JsonUtf8 @{protocol='spec-evolution/1'; kind='analyze'} $analyzeFile
$discussion = Invoke-Ait ($tddArgs + @('--evolution-file', $analyzeFile))
if ($discussion.mode -cne 'discussion-context' -or $discussion.version -cne $Version -or
    $discussion.evolution.scope.root_id -cne $root.chunk_id -or $discussion.evolution.scope.file -cne $root.file) {
    throw '讨论与所选版本及规格文件不符'
}
Write-JsonUtf8 $discussion (Join-Path $DraftRoot 'test-input-context.json')
Write-Host "保留 $inputFile，退役 $testFile"
$reason = Read-Host '完整阅读本次讨论并核对两条绑定后，输入明确批准的纠正原因'
if ([string]::IsNullOrWhiteSpace($reason)) { throw '缺少纠正理由' }
$inputBeforeSha = Get-AitSha256 ([IO.File]::ReadAllBytes((Join-Path (Get-Location).Path $inputFile)))
$applyFile = Join-Path $DraftRoot 'test-input-apply.json'
Write-JsonUtf8 @{
    protocol='spec-evolution/1'; kind='apply'; decisions=@(); graph=(New-EmptyGraphChanges)
    testInputCorrection=@{inputFile=$inputFile; testFile=$testFile; reason=$reason}
} $applyFile
$written = Invoke-Ait ($tddArgs + @('--evolution-file', $applyFile, '--context-token', $discussion.context_token))
$staged = @($written.evolution.staged_deletions)
if ($written.mode -cne 'written' -or $staged.Count -ne 1 -or $staged[0] -cne $test.chunk_id) {
    throw '受理结果缺少预期的外层 TEST 退役义务'
}
~~~

完成本轮其余 TDD 待办后，继续执行[外层 TEST 的删除交付与回执](#外层-test-的删除交付与回执)。新的验收计划从本版 `acceptance show` 的 `data.layered.required_runs` 取得。已退出的 TEST 不再运行，父模块的独立运行项仍须实际通过。已合入旧版的图和验收记录按旧版 ID 查询。

#### tracked-unowned：原文件先讨论，再建立 TDD

此分支用于迁移实例中已跟踪、原图无 TDD 属主的现存文件。按本次讨论的 `migration.target_graph_schema` 选择处置字段，`/2` 使用 `target_owner_chunk`。先从前一步真实 PRD/FSD 讨论的 `evolution.migration.artifacts` 选择一个候选，再调用下列 analyze；不必先盲建 TDD。`old_tdd_root:null` 不是缺源或自动授权，候选枚举也不等于全部纳管。未选、未处置且没有当前 binding 的无属主文件只保护原现场，不要求新增 TDD，不进入 `pending_artifacts` 或公开 `artifact_states`。

| 当前 `tdd create` 的 JSON 字段 | 精确规约 |
| --- | --- |
| analyze / apply 的 `includeArtifactPaths` | 可省略的普通密集 `string[]`，只允许 0 或 1 项。省略、undefined（Node 调用）、JSON 的 `[]` 都是无选择；保持旧请求编码，无选择时省略 `artifact_sources`。JSON 本身没有 undefined，不能传 null。 |
| 唯一规范路径 | 相对项目根，使用 `/`；绝对路径、盘符、反斜杠、NUL、空段和 `.`/`..` 拒绝。不把路径当 chunk ID 放入 `includeChunkIds`，不放入 `version create` 的 migration 文件。 |
| 分支限制 | 非空只用于 `spec-migration/1` 活动版本的 TDD current scope，无 `originId`、`originResolution` 或 continuation 选择。PRD/FSD/decompose、普通版本和 origin 分支不能用此字段选择原文件。没有新的 CLI flag 或 capability。 |
| analyze 返回 | 原 `mode="discussion-context"`、`background`、`context_token` 及完整 `evolution`；`evolution.migration.artifact_sources` 恰一项。background 的独立原制品区段同样完整包含原载体，不摘要、不截断，不混入 chunk `sources` 或虚构旧 TDD。 |
| 同一次 apply | 保留原 `id/parent/file`、单一路径和同次讨论的令牌。JSON 中同批完整 `decisions/graph/migration` 在本 TDD scope 建立唯一路径绑定，并对原 path/hash 明确 reuse 或 regenerate；换路径、跨scope、双 owner 或缺原来源消费会被 core 拒绝。 |
| 真实复用 | `tdd confirm` 核验原 raw bytes/native mode、不可变原来源和唯一 owner 后生成独立 reuse evidence；不是 write Receipt，也不替代实际单元/模块测试。需要改字节用 regenerate，设计确认后实际 prepare/生成/receipt。没有旧 TDD 的文件不能 retire。 |
| 拒绝与后续处理 | 参数/路径/层或分支不合法为 `USAGE_ERROR`；原不可变来源缺坏报来源错误；跨调用来源改变按 `MIGRATION_STALE` 或 `CONTEXT_TOKEN_STALE` 拒绝；绑定冲突按图/唯一 owner 错误报告。失败先核对实际业务结果，再决定是否重新分析。 |
| 旧 runtime | 未支持可选字段的实现可能返回 `USAGE_ERROR`；立即停止并使用支持该字段的同版实现。不能吞错、删除 selector 后回退盲建，也不能从今日 HEAD/index、当前文件或自报 hash 补造历史。 |

`artifact_sources[0]` 的七个字段全部必有、无默认值，原样解释如下；完整结构同本页后文 JSON 载体定义。原载体不包含事务身份或内部存储路径，不要求脚本解析私有 `.meta`。

| 字段 | 类型 | 来源与读取方式 |
| --- | --- | --- |
| path | `string` | 原冻结的规范项目相对路径，与唯一选择一致。 |
| sha256 | `string` | 原完整 raw bytes 的 64 位小写 SHA-256；不是 Git blob OID 或当前新 hash。 |
| byte_length | `number` | 原完整字节数，非负安全整数；不是字符串字符数。 |
| mode | `number` | 原 regular file 的低九位权限整数 `0..0o777`，不是 Git `100644` 或包含文件类型位的 native mode。 |
| encoding | `"utf8" \| "base64"` | 严格 UTF-8 解码和重编码与原 bytes 完全相同时才用 utf8，否则为规范 base64。 |
| content | `string` | 从 offset 0 开始的完整载体，保留 BOM/CRLF/NUL/末尾状态；二进制不省略、不截断或替换为空串。还原 bytes 后同时核长度与 hash。 |
| host_commit | `string` | 原创建绑定的 host commit，不是今天的 mutable HEAD。 |

公开 carrier 始终来自版本创建时保存的不可变原字节。合法 regenerate 后当前文件可以不同，后续设计仍读原 carrier；reuse 另核当前 raw bytes/mode。Git blob/tree 成员身份与工作区 raw bytes 分开，CRLF/filter 不要求二者原文相等。

以下 PowerShell 7 短调用段独立于完整生命周期模板。`Candidate` 来自上述真实公开清单，`TddRoot/Parent/SpecFile` 来自本轮已确认模块设计。`Propose` 是调用方的人/模型编排：必须完整读取保存的讨论、background、原 carrier 和还原 bytes，再返回真实的 decisions、graph 与 migration；它不是 AIT 导出或“已读”布尔证明。草稿位于项目受管目录之外。

```powershell
function Invoke-AitSource([string[]]$CliArgs) {
    $stdout = & ait @CliArgs
    $exit = $LASTEXITCODE
    $result = ($stdout -join [Environment]::NewLine) | ConvertFrom-Json
    if ($exit -ne 0 -or -not $result.ok) { throw ($stdout -join [Environment]::NewLine) }
    return $result.data
}
function Write-AitSourceJson($Value, [string]$File) {
    [IO.File]::WriteAllText([IO.Path]::GetFullPath($File),
        ($Value | ConvertTo-Json -Depth 100), [Text.UTF8Encoding]::new($false))
}
function Invoke-TrackedUnownedTdd {
    param(
        [Parameter(Mandatory)][string]$TddRoot,
        [Parameter(Mandatory)][string]$Parent,
        [Parameter(Mandatory)][string]$SpecFile,
        [Parameter(Mandatory)][object]$Candidate,
        [Parameter(Mandatory)][string]$DraftRoot,
        [Parameter(Mandatory)][scriptblock]$Propose
    )
    if ($null -ne $Candidate.old_tdd_root) { throw '本例只选择原无属主文件' }
    $policy = Invoke-AitSource @('version', 'status', '--capabilities')
    if ($policy.capabilities.legacy_migration -ne 1) { throw '当前实现不支持迁移' }
    $null = New-Item -ItemType Directory -Force -Path $DraftRoot
    $includeArtifactPaths = @($Candidate.path)
    $baseArgs = @('tdd', 'create', $TddRoot, '--parent', $Parent, '--file', $SpecFile)
    $analyze = @{ protocol='spec-evolution/1'; kind='analyze'; includeArtifactPaths=$includeArtifactPaths }
    $analyzeFile = Join-Path $DraftRoot 'unowned-analyze.json'
    Write-AitSourceJson $analyze $analyzeFile
    # 首次 TDD 写入前取得原来源；旧 runtime 拒绝字段时直接停止。
    $context = Invoke-AitSource ($baseArgs + @('--evolution-file', $analyzeFile))
    if ($context.mode -cne 'discussion-context' -or $null -eq $context.evolution) { throw '缺少完整讨论' }
    $sources = @($context.evolution.migration.artifact_sources)
    if ($sources.Count -ne 1 -or $null -eq $sources[0]) { throw '缺少唯一完整原文件来源' }
    $source = $sources[0]
    if ($source.path -cne $Candidate.path -or $source.sha256 -cne $Candidate.sha256) { throw '原来源与候选不符' }
    if ($source.encoding -ceq 'utf8') {
        [byte[]]$originalBytes = [Text.UTF8Encoding]::new($false, $true).GetBytes([string]$source.content)
    } elseif ($source.encoding -ceq 'base64') {
        [byte[]]$originalBytes = [Convert]::FromBase64String([string]$source.content)
        if ([Convert]::ToBase64String($originalBytes) -cne $source.content) { throw 'base64不是规范完整编码' }
    } else { throw '未知原字节编码' }
    $hash = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($originalBytes)).ToLowerInvariant()
    if ($originalBytes.Length -ne $source.byte_length -or $hash -cne $source.sha256) { throw '原字节长度或hash不符' }
    Write-AitSourceJson $context (Join-Path $DraftRoot 'unowned-context.json')
    $proposal = & $Propose $context $source $originalBytes
    $dispositions = @($proposal.migration.artifacts | Where-Object { $_.source_path -ceq $source.path })
    if ($dispositions.Count -ne 1) { throw '缺少唯一原制品处置' }
    $disposition = $dispositions[0]
    $direct = $context.evolution.migration.target_graph_schema -ceq 'ait-specgraph/2'
    $dispositionOwner = if ($direct) { $disposition.target_owner_chunk } else { $disposition.target_tdd_root }
    if ($disposition.before_sha256 -cne $source.sha256 -or
        $dispositionOwner -cne $context.evolution.scope.root_id -or
        $disposition.action -notin @('reuse', 'regenerate')) { throw '处置不属于本scope' }
    $bindings = @($proposal.graph.artifacts.set | Where-Object {
        $bindingOwner = if ($_.owner_chunk) { $_.owner_chunk } else { $_.tdd_root }
        $bindingOwner -ceq $context.evolution.scope.root_id -and $_.target_file -ceq $source.path
    })
    if ($bindings.Count -ne 1) { throw '缺少同批唯一目标绑定' }
    $apply = @{
        protocol='spec-evolution/1'; kind='apply'
        includeArtifactPaths=$includeArtifactPaths
        decisions=$proposal.decisions; graph=$proposal.graph; migration=$proposal.migration
    }
    $applyFile = Join-Path $DraftRoot 'unowned-apply.json'
    Write-AitSourceJson $apply $applyFile
    return Invoke-AitSource ($baseArgs + @('--evolution-file', $applyFile, '--context-token', $context.context_token))
}
```

完成 apply 后仍按公开 pending 完成本层设计、`tdd confirm`、需要的真实生成/回执及全部 required runs。普通后继版本从完整 PRD 开始分析，仅提交实际增改。历史复用保留真实原迁移来源，当前文件观察按本轮依据独立核验。上段只演示请求传递和完整载体消费，不能当作实际接管或验收已通过。

| 旧测试TDD跨父重入 | 仅原图 `ait-specgraph/1` 适用的现有规约 |
| --- | --- |
| 命令锚点与阶段 | 沿用`tdd create <原root_id> --file <原file> --parent <新模块TEST> --evolution-file <UTF-8 JSON>`。新父必须是真实current、在当前FSD确认依据中已接受的模块TEST；只有已确认FSD后的TDD开放阶段可提交。analyze与apply使用相同原根、规格文件和新父；不增加CLI路由或origin专用flag。 |
| analyze/apply | analyze文件仅传既有`protocol/kind/originId`，取得完整原文件、原PRD链、TEST、当前来源、`required_decisions`及`context_token`。apply文件含相同`originId`、`originResolution:{action:"retain"或"modify"}`、完整`decisions/graph`；命令再传同次讨论的原令牌。FSD/TDD不另传`userRequest`。 |
| 原文件处置 | `originResolution.action:"retain"` 保全原文件的完整字节，`decisions:[]`。`"modify"` 只提交实际发生变化的原 chunk，`before_hash` 取本次 `required_decisions`。此受限重入保留原 chunk ID、原根、文件和制品目标。core 验证原来源和本轮已确认的新父模块。 |
| 唯一新父绑定 | `graph.tests.set`可提交自己的合法unit绑定，以及唯一新父TEST的完整module绑定。`test_tdd_roots`和`runs[].test_tdd_root`均使用本TDD根chunk ID，不能填SpecFile。保留原`subjects/child_tests/unit_targets`、所有既有测试根及每项run的`id/test_tdd_root/scenario_chunk`；只追加本根和一个全局新唯一run，run的根为自己，`scenario_chunk`为自己真实TEST。集合的顺序规范化不改变任何原成员事实。 |
| 同父及实现TDD | 同父原 coverage 可按合法来源恢复，不要求新增run。实现TDD重入所需父模块`unit_targets`由owner验证后补齐，调用方不冗余提交上层module行。该受限追加不要求FSD提前引用尚不存在的TDD，也不要求为此返工FSD。 |
| 拒绝与待办 | 原来源或新父依据无效，或尝试修改上层正文、旧 run、其他 scope、结构/接口/依赖及制品目标时拒绝。真实 raw 影响、本 TDD 修改后自身 TEST 待办和全部必要 run 仍需闭合，不删除或重解释历史 pending。历史交付/回执保持原记录，当前字节和不存在状态另作实际核验。 |

### `tdd confirm`

~~~text
ait tdd confirm
~~~

| 参数 | 必填/默认/语义 |
| --- | --- |
| 无 | 不接受额外位置参数或flag。 |

| 结果与执行 | 规约 |
| --- | --- |
| Node映射 | `core.tdd.confirm` |
| 成功data | `{version:string,confirmed:string[],phase:VersionPhase,confirmed_batches?:string[]}`。`confirmed` 是本层确认的 chunk ID。普通规格确认必返 `confirmed_batches`，按生效顺序列出本次确认的实际变更批次 ID。无新增变更时为 `[]`。历史兼容结果可省略。 |
| 参数/编码 | 只接受本节列出参数；JSON 文件须为可读的严格 UTF-8 对象，未知字段和非法组合返回 `USAGE_ERROR`。 |
| 退出码 | 外层ok=true退出0，ok=false退出1；业务passed/ran/complete/partial另查。 |
| 副作用/错误/重试 | 确认全部现行规格处置、每个文件的实际唯一属主、单元 TEST 和模块 TEST 设计。启用共享运行器时，单测须完成当版的运行定义。本层尚有待办、来源或属主不合法时按实际错误阻断确认。成功进入 `tdd-confirm`，再用 `codegen prepare` 为每个有效目标取得独立交付。经过本层确认且仍有效的继承 TDD 与本版修改的 TDD 同样可交付。`version confirm` 在生成回执核验后执行实际验收。 |

确认前用 `ait version status <version> --inspect` 核对 `evolution.pending` 和 `pending_origins`。已有普通 `/2` TDD 的根单独修改后，如果同一次有效讨论已覆盖单测对候选根的影响、判据仍适用且当前单测待办已结清，可继续确认，无需再提交空差异。仍有本文件 TEST 待办时，用当前有效来源重新 analyze。判据仍适用时，以新令牌提交空差异承接实际待办。确需修改判据时，只提交真实的 TEST `modify`。`IMPACT_UNRESOLVED` 表示仍有需处置的来源，按实际定位处理。设计确认保留单测与模块 TEST 各自的生成、回执和最终验收要求。

| 迁移确认与真实复用 | 规则 |
| --- | --- |
| required范围 | 只有原owner非null、已显式处置或当前binding命中的原路径是必需制品。未选无owner候选只保护，不制造必需TDD/处置或公开pending/artifact_states。 |
| selected reuse | 先验证本scope已通过原selector/token实际消费完整来源，随后确认原raw bytes/native mode、唯一owner及完整设计；生成独立reuse证据，无write Receipt。regenerate可等待确认后真实生成，version confirm前全部处置与测试必须闭合。默认TDD重开使旧reuse失效、selected状态pending/evidence_id=null；新确认须fresh讨论与完整apply。 |

### `tdd revert`

~~~text
ait tdd revert
~~~

| 参数 | 必填/默认/语义 |
| --- | --- |
| 无 | 不接受位置参数或选项。 |

| 结果与执行 | 规约 |
| --- | --- |
| Node映射 | `core.tdd.revert` |
| 成功data | {version,reverted:string[],phase,rollback?:{kind:"layer",layer,restored_files,invalidated_tdds,invalidated_tests,remote_changed:false}}；reverted 是本次返工的 chunk ID 数组。 |
| 参数/编码 | 只接受本节列出参数；JSON 文件须为可读的严格 UTF-8 对象，未知字段和非法组合返回 `USAGE_ERROR`。 |
| 退出码 | 外层ok=true退出0，ok=false退出1；业务passed/ran/complete/partial另查。 |
| 副作用/错误/重试 | 保留当前规格正文，重开指定层并失效受影响的下游设计、生成/复用、TEST 和最终确认；不运行测试或提交 Git。按真实 pending 重新 analyze/apply，不能用返工代替语义处置。 通用输入错误为 `USAGE_ERROR`；来源损坏保留实际 code 和定位；失败先核对公开业务状态与 details，再决定后续调用。 |

### `fsd decompose`

~~~text
ait fsd decompose <parentSplit> <childRootId> [--evolution-file <path>] [--context-token <token> | --context-token-file <path>] [--file <path>] [legacy正文选项]
~~~

| 参数 | 必填/默认/语义 |
| --- | --- |
| `<parentSplit>` | 必填父FSD模块边界chunk。 |
| `<childRootId>` | 必填。按同版图选择已有子模块的真实根，或在新增模块时填写本轮新根 ID。 |
| `--evolution-file <path>` | 新格式必用；UTF-8 JSON EvolutionInput。analyze可带originId；origin apply须同originId及originResolution:{action:"retain"\|"modify"\|"delete"}，analyze/current禁止resolution。无新origin命令行flag。 |
| `--context-token <token>` | 直接传入同次讨论返回的 `data.context_token`。apply 必须从直接参数和文件参数中选一种，analyze 省略两者。旧正文写入保留原直接参数。 |
| `--context-token-file <path>` | 仅用于 `--evolution-file` 的 `kind:"apply"`，与 `--context-token` 互斥。相对路径按 CLI 调用时的工作目录解析。文件为严格 UTF-8 的一行完整令牌，允许文件头一个 BOM、末尾一个 LF 或 CRLF。冲突或坏文件返回 `USAGE_ERROR`，不写入规格。见[讨论令牌文件](#讨论令牌文件)。 |
| analyze JSON 的 `contentMode` | 可省略，默认 `"inline"`。显式 `"inline"` 保留原响应。`"references"` 需要 `data.capabilities.context_references === 1`。`"model"` 需要 `data.capabilities.model_input === 1`，返回模型可直接阅读的正文。仅在 `--evolution-file` 的 `kind:"analyze"` 对象中提供。apply 携带该字段、传 `null` 或未知值均为 `USAGE_ERROR`。 |
| `--file <path>` | 缺省按根ID选当前层文件；模块名内部用_，父子名字连接用-，不允许绝对路径/..。 |
| `--content <text>` | 仅legacy；显式空串仍是写请求。 |
| `--content-file <path>` | 仅legacy；UTF-8正文，和--content互斥。 |
| `--action <add\|modify>` | 仅legacy；已有ID默认modify，其他add。 |
| `--overrides <id>` | 仅legacy根替换。 |
| `--skip-context` | 仅legacy显式跳过；不能绕新格式完整决定。 |

| 结果与执行 | 规约 |
| --- | --- |
| Node映射 | `core.fsd.decompose` |
| 成功data | 省略 `contentMode` 或选择 `"inline"` 的 analyze 返回 `{mode:"discussion-context",version,layer,id,parent,background,context_token,evolution}`。apply 返回 `{mode:"written",src,dst,rel:"decomposes",file,phase,audit?,evolution}`。旧调用的 `evolution` 可省略。 |
| references 成功结果 | `mode:"discussion-context-references"`，保留 `version`、`layer`、`id`、`parent` 和 `context_token`。完整背景由 `texts` 与有序 `background_refs` 还原，`evolution.sources[].content_ref` 和上游可空的 `before_ref`、`after_ref` 使用同一 UTF-8 字节表。还原方法见 [fsd create](#fsd-create)。 |
| model 成功结果 | `mode:"discussion-context-model"`，保留 `version`、`layer`、`id`、`parent`、`context_token` 和 `evolution`。直接将 `model_input.text` 交给模型。`content_ref` 及非空的 `before_ref`、`after_ref` 指向该次 `model_input.sources` 中从零起算的索引。字段和调用示例见 [模型阅读载体](#模型阅读载体)。 |
| 目标就绪 | 普通讨论从 `data.evolution.pending[].targets` 读取每个目标的 `id`、`state`、`blocked_by` 和 `sources`。`required_decisions` 列本次可受理的已有目标。完整正文还包含只读依据。越序提交 `blocked` 目标返回 `SPEC_INVALID`，其 `details.effect` 为 `none`。 |
| 普通 analyze 的上游来源 | `data.evolution.upstream_changes` 必有，字段和空值规则同 [fsd create](#fsd-create)。从本次父职责、模块树和同父依赖定位子模块，提供本文件相关的已确认 PRD 变化、父级现行设计及目标原文。确无相关已确认变化为 `[]`。 |
| 参数/编码 | 只接受本节列出参数；JSON 文件须为可读的严格 UTF-8 对象，未知字段和非法组合返回 `USAGE_ERROR`。 |
| 退出码 | 外层ok=true退出0，ok=false退出1；业务passed/ran/complete/partial另查。 |
| 副作用/错误/重试 | 不接受--parent/--version；新格式图通过显式 chunk ID 连边，在 `fsd-creating` 阶段对已有父职责递归分解，层数不限，之后统一执行 `fsd confirm`。父职责缺失、层未开放或来源无法核实时按实际诊断拒绝。apply 只提交真实增改或空差异，完整上游与原文取自公开讨论。 通用输入错误为 `USAGE_ERROR`；来源损坏保留实际 code 和定位；失败先核对公开业务状态与 details，再决定后续调用。 |

originId取同版本公开pending_origins[].id。分析包含整份原文件、`required_decisions`、原 PRD 链、依赖、TEST 与当前 PRD。提交使用 `originResolution` 显式处置该原来源，并仅在 `decisions` 中填写实际增改。原父已delete可用于原闭包讨论；retain/modify恢复current须有真正current父。context_token 绑定本次完整来源和意图；跨调用来源改变须重新分析。来源缺坏或歧义拒绝，不解析私有 token 或替换 hash。

上层条款已足以判断偏差时，先用同版导出图定位第一处不符合父职责的子模块或 TDD。已有子模块使用真实 `decomposes` 的父职责和子根运行 `fsd decompose` 的 analyze，文件设计使用 `details` 的本层实现职责与 TDD 根运行 `tdd create` 的 analyze。完整读取父职责、目标原文及必要契约后，在开放的对应设计层用本次令牌提交实际修改。若该层已冻结，先用对应层 `revert` 重开。使用已明确的上层条款作为纠错依据，附加只读来源的作用域保持为只读。

### `codegen prepare`

~~~text
ait codegen prepare <ownerChunkId> [--version <v>] [--artifact-action delete] [--content-mode <inline|references|model>]
~~~

| 参数 | 必填/默认/语义 |
| --- | --- |
| `<ownerChunkId>` | 必填。由同版 `specgraph export --version <v>` 取得文件绑定节点的 `chunk_id`。`/2` 接受普通 TDD 根、FSD 模块 TEST 或 TDD 单测 TEST。可生成的原图工作版本仍传普通或测试 TDD 的真实根 ID。退役传该次已批准的实际旧属主。 |
| `--version <v>` | 可省略，默认项目唯一活动版本。显式提供时须为同一个活动版本。 |
| `--artifact-action delete` | 省略时准备普通写入交付。唯一可显式传入的值为 `delete`，用于已批准退役的原文件绑定。测试输入纠正使用 `tdd create` 成功返回的 `data.evolution.staged_deletions` 中的外层 TEST ID。保留的输入文件只参加原件字节核对。 |
| `--content-mode <inline\|references\|model>` | 可省略，默认 `inline`，交付原完整正文。具备 `context_references:1` 时可选 `references`，具备 `model_input:1` 时可选 `model`，两项均交付 UTF-8 JSON。缺值、空值、未知值或重复该选项均为 `USAGE_ERROR`。模型交付要求受管 Node 规格图，旧 legacy 流程在版本和阶段检查通过后拒绝该模式。 |

| 结果与执行 | 规约 |
| --- | --- |
| Node映射 | `core.delivery.prepare` |
| 成功data | `bundle_path:string` 为仓外绝对路径，`sha256:string` 和 `bytes:number` 对应实际载体，`version:string` 为本次交付的活动版本，`target_file:string` 为项目根下唯一制品，`source_file:string` 为所选版本实际读取的规格正文路径，`generation_token:string` 为不透明令牌。删除还返回 `artifact_action:"delete"`、`before_artifact_sha256:string`。 |
| /2 普通 TDD 根 | `owner_chunk_id:string`、`owner_file:string`、`owner_kind:"tdd-root"` 与 `tdd_root:string` 均有。两个 ID 都是真实普通根。 |
| /2 直接 TEST | `owner_chunk_id:string` 为 TEST ID，`owner_file:string` 为所属 FSD 或 TDD 的规格相对路径，`owner_kind:"fsd-test"\|"tdd-test"`。省略 `tdd_root`。 |
| 原图 TDD | `tdd_root:string` 为原版实际文件属主，省略三项 `owner_*` 字段。退役交付按不可变旧绑定的真实身份返回。 |
| 文件载体 | `inline` 使用原完整生成文档。`references` 使用 `{mode:"generation-content-references",texts:string[],content_refs:TextRef[]}`，按 `content_refs` 顺序取 UTF-8 半开字节区间并连接，还原同一份完整正文。`model` 的 `bundle_path` 文件保存 `{mode:"model-input",text,sources}`。直接将 `text` 交给模型，用 `sources` 核对各原文。指针的 `bytes`、`sha256` 和令牌绑定本次实际文件字节。 |
| 交付准入 | 普通写入和已批准退役均要求唯一活动版本，且该版本的 TDD 层已有效确认。允许该版本中仍有效的继承设计。上游再次确认使目标待分析时，返回未承接的来源和位置。 |
| 版本和阶段错误 | 有效输入下，无活动版本返回 `NO_ACTIVE_VERSION`，多个活动版本返回 `ACTIVE_VERSION_CONFLICT`。已有唯一活动版本时，显式指定基线（`--version baseline`）或已合入版本返回 `PHASE_NOT_OPEN`，指定不存在的版本返回 `VERSION_NOT_FOUND`。活动版本的 TDD 层未有效确认时返回 `TDD_NOT_CONFIRMED`。这些错误在读取生成正文前返回，交付文件和记录均未写入，也无令牌。 |
| 根模块 TEST | 使用实际顶层 FSD 的 TEST ID 交付。根接口区段可以为空。交付按顶层普通职责的 `project_public: true` 登记选取项目公开调用，由实际提供方交付完整声明、参数、返回、错误及签名所需的公开类型。示例见[为根模块 TEST 取得项目公开契约](#为根模块-test-取得项目公开契约)。 |
| 交付正文与写入范围 | 普通制品取得完整目标 TDD。单测取得完整所属 TDD、只读被测普通文件和测试目标现状，以及必要接口；模块验收取得所属 FSD 根、自己的 TEST 判据、模块公开能力的调用契约、必要类型及验收文件现状。仅用于执行前置的子模块 TEST 和文件单测按 ID 参与调度，其正文不作为本模块的生成依据。`/2` 下层取本版有效 PRD 变化和真实父职责。纯导航根只使用 ID。完整相关接口、类型及实际来源按用途保留，重复正文共享。测试制品交付一并列出该文件的必需运行项和整文件或分组选择。只处理 `target_file`。 |
| 参数/编码 | 只接受本节列出参数；JSON 文件须为可读的严格 UTF-8 对象，未知字段和非法组合返回 `USAGE_ERROR`。 |
| 退出码 | 外层ok=true退出0，ok=false退出1；业务passed/ran/complete/partial另查。 |
| 副作用/错误/重试 | 输出固定为文件。命令组装并登记交付。宿主核对指针的实际 `bytes`、`sha256` 后完整读取载体，引用模式先还原正文，再核对 `Current target artifact` 中的 `target_file` 和 `state`。模型模式从 `Generation context` 来源核对同一目标和状态，见[模型阅读载体](#模型阅读载体)。`loaded` 包含原文，`absent` 允许新建，`unreadable` 停止生成。非法输入为 `USAGE_ERROR`。不存在的 `/2` 属主为 `MISSING_ENDPOINT`，旧根未命中为 `TDD_NOT_FOUND`。非法属主角色、缺绑定、目标设计失效分别检查 `SPEC_INVALID`、`TARGET_FILE_MISSING`、`TDD_NOT_CONFIRMED`。同一目标再次成功交付后，旧令牌失效。 |

待处置的 `pending-origin` 在决定获批前无法取得写入或删除令牌。批准的旧来源处置、迁移退役和测试输入归属纠正，都以本版有效 TDD 确认为删除交付前提。删除包包含真实旧设计、必要上游和依赖契约、批准决定及唯一目标现状。所需原来源缺失时报 `SOURCE_MISSING`。

已声明执行定义的直接 TEST 写入交付包含 `testReview`。内联和引用模式从还原后 `# AIT source bundle` 开头的 JSON 元数据读取，模型模式从 `Generation context` 来源读取。`kind` 区分模块验收和单测，`boundary` 分别为 `module-public-behavior` 和 `file`，`subjects` 列出覆盖对象，`checks` 提示本次核对事项。结合 `Current TEST execution` 中的真实选择、准备和前置，核对当前测试文件与已确认判据。启用共享运行器时从 `Current TEST runner selection` 取得该 TEST 适用的命令模板。按原判据替换过时断言、合并重复检查并保留独有场景和覆盖。只写本次绑定的 `target_file`。

#### 核验引用交付文件并还原完整正文

复用 [完整调用模板](#完整-powershell-调用模板) 中的 `Invoke-Ait`、`Read-AitTextRef`、`Get-AitSha256`、`Read-AitGenerationBundle` 和 `Get-AitTestedFile`。运行模板到 `tdd confirm` 成功后可改用本节片段，从仍处于活动状态的 `/2` 版本图选出实际文件属主。初建示例依次选 `tdd` 的 `root`、`fsd` 的 `test` 和 `tdd` 的 `test`，分别交付普通文件、模块验收和单测。每次调用只处理自己绑定的文件。

PowerShell 7 示例用 .NET 的 JSON 读取器原样取得正文字符串，保留看起来像日期的内容。复制完整调用模板中的上述函数定义到当前会话后，再运行本节的调用片段。解析器先核对指针的实际文件字节，再按引用顺序还原与 `inline` 相同的正文。来源段之后，已声明执行定义的直接 TEST 写入交付含 `Current TEST execution`，随后依次是可选的被测制品和必需的目标制品。启用共享运行器时，末尾的 `Current TEST runner selection` 提供 `protocol`、`timeoutMs` 和该 TEST 实际需要的命令模板。整份 TEST 只有一个整文件运行项时交付 `file`，只有一个组运行项时交付 `group` 和 `list`。整份 TEST 有多个必需运行项时交付 `session`，含分组选择时还交付 `list`。已有旧交付按各自的段结构读取。来源和已加载制品正文使用各段声明的字节数和 SHA-256 核验；两个 TEST 段与同版图的运行定义及本次公开交付指针对照。只有 TDD 单测的写入交付带被测制品，文件路径从同版图的所属 TDD 根取得。

```powershell
$Version = $tddConfirmed.version
$policy = Invoke-Ait @('version', 'status', '--capabilities')
if ($policy.capabilities.context_references -ne 1 -or $policy.capabilities.direct_test_artifacts -ne 1) {
    throw '当前安装不支持直接 TEST 或引用交付'
}
$status = Invoke-Ait @('version', 'status', $Version)
if ($status.graph_schema -cne 'ait-specgraph/2') { throw '请选择直接 TEST 图的工作版本' }
$ownerGraph = Invoke-Ait @('specgraph', 'export', '--version', $Version)
$owners = @($ownerGraph.specs | Where-Object { $_.metadata.artifact_binding.owner -ceq $_.chunk_id -and
    ($_.type -ceq 'tdd' -and $_.metadata.role -ceq 'root' -or
     $_.type -cin @('fsd', 'tdd') -and $_.metadata.role -ceq 'test') })
$owners | Select-Object chunk_id,type,file,@{Name='role';Expression={$_.metadata.role}},
    @{Name='target';Expression={$_.metadata.artifact_binding.target}}
$id = Read-Host '选择这次要生成的真实文件属主 ID'
$selected = @($owners | Where-Object { $_.chunk_id -ceq $id })
if ($selected.Count -ne 1) { throw '请选择图中的唯一文件属主' }
$owner = $selected[0]
$kind = if ($owner.metadata.role -ceq 'root') { 'tdd-root' } else { "$($owner.type)-test" }
$delivery = Invoke-Ait @('codegen', 'prepare', $owner.chunk_id, '--content-mode', 'references')
if ($delivery.version -cne $Version -or $delivery.owner_chunk_id -cne $owner.chunk_id -or
    $delivery.owner_file -cne $owner.file -or $delivery.target_file -cne $owner.metadata.artifact_binding.target -or
    $delivery.owner_kind -cne $kind -or
    ($kind -ceq 'tdd-root' -and $delivery.tdd_root -cne $owner.chunk_id) -or
    ($kind -cne 'tdd-root' -and 'tdd_root' -cin $delivery.PSObject.Properties.Name)) {
    throw '交付与该版图的属主不符'
}
$testedFile = Get-AitTestedFile $delivery $ownerGraph.specs $owner
$bundle = Read-AitGenerationBundle $delivery $testedFile $owner.metadata.test_coverage (-not $AcceptanceCommand)
Write-Host $bundle
$null = Read-Host "完整读取正文并完成唯一制品 $($delivery.target_file) 后按 Enter"
$receipt = Invoke-Ait @('codegen', 'receipt', '--generation-token', $delivery.generation_token)
if ($receipt.version -cne $Version -or $receipt.owner_chunk_id -cne $owner.chunk_id -or
    $receipt.owner_file -cne $owner.file -or
    $receipt.owner_kind -cne $kind -or $receipt.target_file -cne $delivery.target_file -or
    $receipt.bundle_sha256 -cne $delivery.sha256) { throw '回执与本次交付不符' }
$receipt
$checked = Invoke-Ait @('codegen', 'verify', '--version', $Version)
$checked.findings | Select-Object owner_chunk_id,owner_file,owner_kind,tdd_root,target_file,code,message
```

整版核验还可能列有其它待处理文件。默认 `ait codegen prepare <ownerChunkId>` 与显式 `--content-mode inline` 都交付完整原文。引用模式的 `bytes` 和 `sha256` 核验实际 JSON 文件。按顺序消费整个引用片段。规格、被测制品或目标现状正文内出现相同标题时，该标题仍属于正文。完整正文用于生成，登记回执仍使用此次交付的原令牌。已批准退役沿用显式 `--artifact-action delete` 的 prepare 和 receipt 配对。

#### 为根模块 TEST 取得项目公开契约

延续[顶层职责纠错示例](#纠正顶层职责并登记项目公开接口)。完成本轮 FSD 审阅与确认、下游 TDD 及 TEST 设计，再运行 `tdd confirm`。以下复用[引用交付示例](#核验引用交付文件并还原完整正文)中的函数。`$tddConfirmed` 是本次 TDD 确认的 `data`，`$AcceptanceCommand` 沿用模板的旧显式模式选择。

~~~powershell
$Version = $tddConfirmed.version
$graph = Invoke-Ait @('specgraph', 'export', '--version', $Version)
$roots = @($graph.specs | Where-Object { $_.chunk_id -ceq $fsdRoot.chunk_id -and
    $_.type -ceq 'fsd' -and $_.metadata.role -ceq 'root' })
if ($roots.Count -ne 1) { throw '缺少本版顶层 FSD 根' }
$rootTests = @($graph.specs | Where-Object { $_.type -ceq 'fsd' -and $_.metadata.role -ceq 'test' -and
    $_.metadata.containingChunk -ceq $roots[0].chunk_id -and $_.file -ceq $roots[0].file -and
    $_.metadata.artifact_binding.owner -ceq $_.chunk_id })
if ($rootTests.Count -ne 1) { throw '缺少该根模块唯一的 TEST 文件绑定' }
$rootTest = $rootTests[0]
$delivery = Invoke-Ait @('codegen', 'prepare', $rootTest.chunk_id, '--version', $Version,
    '--content-mode', 'references')
if ($delivery.version -cne $Version -or $delivery.owner_kind -cne 'fsd-test' -or
    $delivery.owner_chunk_id -cne $rootTest.chunk_id -or $delivery.owner_file -cne $rootTest.file -or
    $delivery.target_file -cne $rootTest.metadata.artifact_binding.target) { throw '交付与本版根模块 TEST 不符' }
Write-Host (Read-AitGenerationBundle $delivery '' $rootTest.metadata.test_coverage (-not $AcceptanceCommand))
$null = Read-Host "完整读取交付并完成唯一根验收文件 $($delivery.target_file) 后按 Enter"
$receipt = Invoke-Ait @('codegen', 'receipt', '--generation-token', $delivery.generation_token)
$receipt
~~~

若使用上文订单示例的两个符号，即使根 chunk 的接口区段为空，根 TEST 仍取得登记为项目公开的 `getOrder` 的真实调用契约，以及签名引用的输入、返回和错误类型及其公开嵌套定义。以提供方声明和交付中的正式入口编写黑盒用例。`readOrderRow` 仍供模块协作。其仅供模块使用的独立调用契约不因位于同一职责就进入根验收输入。仅内部实现或示例中提及的类型、子模块 TEST 正文、测试代码和执行结果均不作为根 TEST 的设计依据。旧图或未标记的历史登记按原有来源解释。完成本版其余交付后，按 `codegen verify`、`acceptance show` 和 `version confirm` 核对回执及实际运行。根 TEST 在现有直接前置通过后独立执行。

### `codegen receipt`

~~~text
ait codegen receipt --generation-token <token> [--artifact-action delete]
~~~

| 参数 | 必填/默认/语义 |
| --- | --- |
| `--generation-token <token>` | 必填字符串，原样传入本次成功 `codegen prepare` 的 `data.generation_token`。AIT 从交付取得版本、属主、目标和操作。 |
| `--artifact-action delete` | 省略时按普通写入处理。退役须传 `delete`，与当次交付的动作一致。 |

| 结果与执行 | 规约 |
| --- | --- |
| Node映射 | `core.generation.registerReceipt` |
| 成功data | 普通回执为 `{version:string,target_file:string,bundle_sha256:string,artifact_sha256:string,generated_at:string}` 加真实属主。删除回执为 `{version:string,target_file:string,bundle_sha256:string,artifact_action:"delete",artifact_state:"absent",before_artifact_sha256:string,deleted_at:string}` 加原属主。 |
| 结果属主 | `/2` 返回 `owner_chunk_id`、`owner_file`、`owner_kind`。普通根还返回 `tdd_root`，两类 TEST 省略。纠正分支的删除回执使用外层 `tdd-test` 的原身份。旧图返回该版真实 `tdd_root`。 |
| 图模式 TEST 入口核验 | 签收普通 TEST 文件时核对实际文件及运行项。整文件项使用绑定文件，分组项使用项目运行器的 `list` 核对实际文件中的唯一非空组和用例。错绑、歧义、空组或枚举失败返回 `GENERATION_INVALID`，诊断指明 TEST、运行项及文件。枚举只核对入口。 |
| 登记准入 | 普通写入和退役均要求唯一活动版本，且该版本的 TDD 层已有效确认。AIT 先核对活动版本和阶段，再核对令牌属于该版本的有效交付。 |
| 版本和阶段错误 | 有效输入下，无活动版本返回 `NO_ACTIVE_VERSION`，多个活动版本返回 `ACTIVE_VERSION_CONFLICT`，活动版本的 TDD 层未有效确认返回 `TDD_NOT_CONFIRMED`。这些错误在读取生成正文或核验制品前返回，回执未登记。基线、已合入版本或已被替换的交付令牌按现有令牌错误拒绝。 |
| 参数/编码 | 只接受本节列出参数；JSON 文件须为可读的严格 UTF-8 对象，未知字段和非法组合返回 `USAGE_ERROR`。 |
| 退出码 | 外层ok=true退出0，ok=false退出1；业务passed/ran/complete/partial另查。 |
| 副作用/错误/重试 | 普通回执以实际文件字节计算 SHA-256，删除回执核实该路径不存在。相同有效令牌与相同目标结果可重复登记。令牌无效、范围不匹配或动作不符时查看 `GENERATION_INVALID` 或旧格式的 `GENERATION_TOKEN_INVALID`。交付失效可返回 `STALE_INPUT` 或旧格式的 `GENERATION_TOKEN_STALE`。来源和制品问题保留实际诊断，例如 `GENERATION_SPEC_CHANGED`、`GENERATION_ARTIFACT_MISSING`、`GENERATION_ARTIFACT_UNREADABLE` 或 `GENERATION_ARTIFACT_CHANGED`。仍符合生成条件时，按具体诊断处理，再使用当前版本的交付登记。 |

Vitest 的 `list` 发现用例同时命中多个分组选择器时，本次签收以 `GENERATION_INVALID` 一次报告所发现的冲突用例及各自命中的组。以 `details.issues` 的 `file`、`chunk_id` 和消息定位各组，从 `Current TEST execution` 或同版有效图按组找到对应运行 ID。逐组修正实际用例归属或选择，保留独有场景。缺组、空组或未分配的常规用例依各自的诊断修正。若判据或选择需要变更，在所属规格层按原 TEST 和运行 ID 迭代并完成相应确认。若只需改测试文件，按原属主完成制品修改和登记，再核验回执。

#### 外层 TEST 的删除交付与回执

延续 [tdd create 的纠正示例](#纠正误登记的测试输入)，先完成本版其他 TDD 待办。以下调用用受理结果中的外层 TEST ID 准备删除，并核对实际文件和回执。示例选择引用交付，需具备 `context_references:1`。

~~~powershell
$policy = Invoke-Ait @('version', 'status', '--capabilities')
if ($policy.capabilities.context_references -ne 1) { throw '当前安装未报告引用交付能力' }
$confirmedTdd = Invoke-Ait @('tdd', 'confirm')
if ($confirmedTdd.version -cne $Version -or $confirmedTdd.phase -cne 'tdd-confirm') {
    throw 'TDD 确认与本次活动版不符'
}
$delivery = Invoke-Ait @('codegen', 'prepare', $staged[0], '--version', $Version,
    '--artifact-action', 'delete', '--content-mode', 'references')
if ($delivery.version -cne $Version -or $delivery.owner_kind -cne 'tdd-test' -or
    $delivery.owner_chunk_id -cne $test.chunk_id -or $delivery.owner_file -cne $discussion.evolution.scope.file -or
    $delivery.artifact_action -cne 'delete' -or $delivery.target_file -cne $testFile -or
    $delivery.target_file -ceq $inputFile) { throw '删除交付的版本、属主、动作或目标不符' }
$bundle = Read-AitGenerationBundle $delivery
Write-Host $bundle
$approvedTarget = Read-Host '完整阅读交付后，输入其中唯一的删除路径以执行该文件删除'
if ($approvedTarget -cne $delivery.target_file) { throw '删除路径与交付不符' }
Remove-Item -LiteralPath $delivery.target_file -ErrorAction Stop
$receipt = Invoke-Ait @('codegen', 'receipt', '--generation-token', $delivery.generation_token,
    '--artifact-action', 'delete')
if ($receipt.version -cne $Version -or $receipt.owner_chunk_id -cne $test.chunk_id -or
    $receipt.owner_file -cne $delivery.owner_file -or $receipt.owner_kind -cne 'tdd-test' -or
    $receipt.target_file -cne $testFile -or $receipt.artifact_state -cne 'absent' -or
    $receipt.bundle_sha256 -cne $delivery.sha256 -or
    $receipt.before_artifact_sha256 -cne $delivery.before_artifact_sha256) { throw '删除回执与本次交付不符' }
if ((Get-AitSha256 ([IO.File]::ReadAllBytes((Join-Path (Get-Location).Path $inputFile)))) -cne $inputBeforeSha) {
    throw '保留输入的原字节已改变'
}
$receipt
~~~

登记后用 `ait codegen verify --version <v>` 检查整版回执。用 `ait acceptance show` 确认当版 `required_runs` 已反映退役决定，再执行 `version confirm`。兼容显式模式仍为该版登记覆盖全部必需项的计划。最终确认核对保留输入的实际原字节、外层 TEST 的有效删除回执及本轮所有必需运行。已合入的历史版本仍可查当时的绑定和验收结果。

### `codegen verify`

~~~text
ait codegen verify --version <v>
~~~

| 参数 | 必填/默认/语义 |
| --- | --- |
| `--version <v>` | 必填。 |

| 结果与执行 | 规约 |
| --- | --- |
| Node映射 | `core.generation.verifyReceipts` |
| 成功data | `enforcement:"report"\|"block"`、`passed:boolean`、`findings` 数组。每项有 `code:string`、`message:string`、`target_file:string` 和实际属主。`/2` 返回 `owner_chunk_id:string`、`owner_file:string`、`owner_kind:"tdd-root"\|"fsd-test"\|"tdd-test"`，普通根还返回 `tdd_root:string`。旧图返回原版真实 `tdd_root:string`。无发现为 `[]`。 |
| 定位失败文件 | 检查 `target_file`、`code` 和 `message`。活动版本需补生成时，将该发现的 `owner_chunk_id` 或旧图 `tdd_root` 原样用于 `codegen prepare`。历史发现按所查版本的原文件绑定解释。 |
| 参数/编码 | 只接受本节列出参数；JSON 文件须为可读的严格 UTF-8 对象，未知字段和非法组合返回 `USAGE_ERROR`。 |
| 退出码 | 外层ok=true退出0，ok=false退出1；业务passed/ran/complete/partial另查。 |
| 副作用/错误/重试 | 只读；检查策略与全部findings，不能只看外层ok或report下passed。历史绑定与current drift分开。 通用输入错误为 `USAGE_ERROR`；来源损坏保留实际 code 和定位；失败先核对公开业务状态与 details，再决定后续调用。 |

基线设计与文件绑定通过 `ait specgraph export` 只读查询。已合入版本可用实际版本 ID 调用 `specgraph export --version <v>`、`version status <v>` 和 `codegen verify --version <v>` 查询该版设计、绑定和回执核验。 已移出的生成证据按[历史读取规则](#同轮补验再次确认与历史结果)取回。

当前工作版仍满足生成门禁时，按核验发现的 `target_file` 选择确需重新写入的文件。先用发现的实际属主准备该文件，按上文核验并读完交付后处理唯一目标，然后用本次新令牌登记回执并再次做整版核验。

```powershell
$verification = Invoke-Ait @('codegen', 'verify', '--version', $Version)
$verification.findings | Select-Object target_file,owner_chunk_id,tdd_root,code,message
$path = Read-Host '输入需补生成的普通写入目标路径'
$ownerIds = @($verification.findings | Where-Object { $_.target_file -ceq $path } | ForEach-Object {
    if ($_.owner_chunk_id) { $_.owner_chunk_id } else { $_.tdd_root }
} | Select-Object -Unique)
if ($ownerIds.Count -ne 1) { throw '请选择核验结果中有唯一属主的文件' }
$delivery = Invoke-Ait @('codegen', 'prepare', $ownerIds[0], '--version', $Version)
```

### `deps`

~~~text
ait deps <target> [--direction in|out|both]
~~~

| 参数 | 必填/默认/语义 |
| --- | --- |
| `<target>` | 必填chunk ID，非文件路径。 |
| `--direction <value>` | 缺省both；in是dst=target，out是src=target。 |

| 结果与执行 | 规约 |
| --- | --- |
| Node映射 | `core.graph.query` |
| 成功data | {found,target,direction,edges:[{src,dst,rel,metadata}]}。 |
| 参数/编码 | 只接受本节列出参数；JSON 文件须为可读的严格 UTF-8 对象，未知字段和非法组合返回 `USAGE_ERROR`。 |
| 退出码 | 外层ok=true退出0，ok=false退出1；业务passed/ran/complete/partial另查。 |
| 副作用/错误/重试 | 只读直接邻边，默认活动版本/基线；不接受关系过滤或--version，未知目标found:false。 通用输入错误为 `USAGE_ERROR`；来源损坏保留实际 code 和定位；失败先核对公开业务状态与 details，再决定后续调用。 |

### `impact`

~~~text
ait impact <target>
~~~

| 参数 | 必填/默认/语义 |
| --- | --- |
| `<target>` | 必填chunk ID。 |

| 结果与执行 | 规约 |
| --- | --- |
| Node映射 | `core.graph.impact` |
| 成功data | {found,impacted:string[],count}。 |
| 参数/编码 | 只接受本节列出参数；JSON 文件须为可读的严格 UTF-8 对象，未知字段和非法组合返回 `USAGE_ERROR`。 |
| 退出码 | 外层ok=true退出0，ok=false退出1；业务passed/ran/complete/partial另查。 |
| 副作用/错误/重试 | 只读真实影响闭包，节点边去重；无目标found:false。 通用输入错误为 `USAGE_ERROR`；来源损坏保留实际 code 和定位；失败先核对公开业务状态与 details，再决定后续调用。 |

### `specgraph query`

~~~text
ait specgraph query <target> [--direction in|out|both] [--derives] [--decomposes] [--details] [--depends-on] [--version <v>] [--include-pending-origins]
~~~

| 参数 | 必填/默认/语义 |
| --- | --- |
| `<target>` | 必填chunk ID。 |
| `--direction <value>` | 缺省both。 |
| `--derives / --decomposes / --details / --depends-on` | 缺省不过滤；多选取关系并集，然后与方向相交。 |
| `--include-pending-origins` | 可省略，默认false；仅无值flag。true附加原来源数组，不改变current图；重复或附值如=true拒绝。 |
| `--version <v>` | 缺省唯一活动版本/基线；baseline只基线，其他版本须存在。 |

| 结果与执行 | 规约 |
| --- | --- |
| Node映射 | `core.graph.query` |
| 原来源结果 | 显式flag时必有pending_origins/origin_edges，合法空=[]；默认省略这两键。原边按origin_id/source VersionRef独立，永不混入current edges。 |
| 成功data | {found,target,direction,edges:[{src,dst,rel,metadata}]}。 |
| 参数/编码 | 只接受本节列出参数；JSON 文件须为可读的严格 UTF-8 对象，未知字段和非法组合返回 `USAGE_ERROR`。 |
| 退出码 | 外层ok=true退出0，ok=false退出1；业务passed/ran/complete/partial另查。 |
| 副作用/错误/重试 | 只读图关系；端点是chunk ID。depends_on只有一种边，类型引用只是原因，不是第二种关系。 通用输入错误为 `USAGE_ERROR`；来源损坏保留实际 code 和定位；失败先核对公开业务状态与 details，再决定后续调用。 |

found只表示current节点存在；只有原来源时仍found:false。direction和四类关系flag同样筛origin_edges；未选关系表示不过滤，CLI没有Node的显式rels=[]载体。deps不接受新flag。

### `specgraph sync`

~~~text
ait specgraph sync
~~~

| 参数 | 必填/默认/语义 |
| --- | --- |
| 无 | 不接受额外位置参数或flag。 |

| 结果与执行 | 规约 |
| --- | --- |
| Node映射 | `core.graph.sync()` |
| 成功data | 存储图{version,updated,specs,edges}。 |
| 参数/编码 | 只接受本节列出参数；JSON 文件须为可读的严格 UTF-8 对象，未知字段和非法组合返回 `USAGE_ERROR`。 |
| 退出码 | 外层ok=true退出0，ok=false退出1；业务passed/ran/complete/partial另查。 |
| 副作用/错误/重试 | 显式写入同步后的图；不能作为只读刷新或掩盖坏来源。 通用输入错误为 `USAGE_ERROR`；来源损坏保留实际 code 和定位；失败先核对公开业务状态与 details，再决定后续调用。 |

### `specgraph export`

~~~text
ait specgraph export [--version <v>] [--include-pending-origins]
~~~

| 参数 | 必填/默认/语义 |
| --- | --- |
| `--include-pending-origins` | 可省略，默认false；仅无值flag。true附加原来源数组，不改变current图；重复或附值如=true拒绝。 |
| `--version <v>` | 省略或传入 `baseline` 读取正式基线，即使有活动版本。指定实际 `vMAJOR.MINOR` 读取该版的完整有效图。增量为空时仍包含从绑定父基线继承的节点及边，旧完整格式按原记录读取。 |

| 结果与执行 | 规约 |
| --- | --- |
| Node映射 | `core.graph.export` |
| 原来源结果 | 显式flag时必有pending_origins/origin_edges，合法空=[]；默认省略这两键。原边按origin_id/source VersionRef独立，永不混入current edges。 |
| 成功data | `{version,updated,specs,edges}` 是所选版本完整有效图，`version` 为数字存储格式。`edges[].src`、`dst` 指向 `specs[].uri`，`chunk_id` 可用于同版查询及属主选择。显式 `--include-pending-origins` 附上同版的两组原来源数组。 |
| `specs[].metadata.role` / `containingChunk` | Node 图的角色是 `root`、`responsibility` 或 `test`，所属根字段为实际 ID（根为 `null`）。结合节点 `type` 判断具体角色，`file` 为所在规格文件。 |
| `specs[].metadata.interface_exports` | 有实际接口登记的边界节点可含 `{boundary:string,symbol:string,definition:string,implementation:string,contractSha256:string,projectPublic?:true}[]`。`projectPublic` 只在该项真实登记了项目公开标记时出现。演进提交使用 `boundary_chunk`、`definition_chunk`、`implementation_chunk` 及 `project_public` 的公开 JSON 字段，当前及前态讨论的 `interfaces` / `before_interfaces` 同样返回该 JSON 形状。历史登记保留其原字段。 |
| `specs[].metadata.artifact_binding` | 文件属主节点有 `{owner:string,target:string,tdd?:string}`。`owner` 等于节点 `chunk_id`，`target` 为宿主根相对路径。旧图含原 `tdd` 规格路径，`/2` 按节点 `file` 定位。 |
| `specs[].metadata.test_coverage` | 已登记覆盖的 TEST 有 `{test,kind,subjects,testTdds,childTests,unitTargets,requiredRuns}`。`requiredRuns[]` 包含 `id`、`scenario` 和旧格式的 `testTdd`。`/2` 的 `testTdds` 为空，run 省略 `testTdd`，测试文件用 TEST 自己的 `artifact_binding.target` 定位，已声明的 `requiredRuns[].execution` 返回文件或分组选择、额外前置、准备和超时。 |
| 参数/编码 | 只接受本节列出参数；JSON 文件须为可读的严格 UTF-8 对象，未知字段和非法组合返回 `USAGE_ERROR`。 |
| 退出码 | 外层ok=true退出0，ok=false退出1；业务passed/ran/complete/partial另查。 |
| 副作用/错误/重试 | 只读，按所选版本还原实际增删和继承关系。合法空基线返回空节点与边。坏图返回 `GRAPH_UNREADABLE`，缺失、损坏或不可读的其他来源保留具体定位和错误码。旧存储图缺失可返回空图，版本存在性可用 `version status <version> --inspect` 核对。 |

原文件 `range`、来源摘要与 `origin_id` 取自所选版本的公开结果。原来源和原边独立于图主体；打开选项时，`specs` 和 `edges` 描述的仍是同一个有效图。

#### 用新版本的继承图定位实际讨论目标

以下 PowerShell 7 示例复用 [完整调用模板](#完整-powershell-调用模板) 的 `Invoke-Ait`。在已有正式基线的项目里，将 `$Version` 设为拟建立的新版本。把这段作为模板开版步骤，在任何规格修改之前执行。父版已有子模块时，导出可以立即给出子模块与其父职责。

```powershell
$opened = Invoke-Ait @('version', 'create', $Version)
$graph = Invoke-Ait @('specgraph', 'export', '--version', $opened.version, '--include-pending-origins')
$byUri = [Collections.Generic.Dictionary[string,object]]::new([StringComparer]::Ordinal)
foreach ($node in $graph.specs) { $byUri.Add($node.uri, $node) }
$modules = @($graph.edges | Where-Object { $_.rel -ceq 'decomposes' } | ForEach-Object {
    if (-not $byUri.ContainsKey($_.src) -or -not $byUri.ContainsKey($_.dst)) {
        throw '有效图中有缺少 URI 端点的边'
    }
    [pscustomobject]@{parentSplit=$byUri[$_.src].chunk_id; childRootId=$byUri[$_.dst].chunk_id; file=$byUri[$_.dst].file}
})
if ($modules.Count -gt 0) {
    $child = $modules[0]
    $adjacent = Invoke-Ait @('specgraph', 'query', $child.parentSplit, '--version', $opened.version, '--direction', 'out', '--decomposes')
    if (-not $adjacent.found -or $child.childRootId -cnotin $adjacent.edges.dst) {
        throw '相同版本的邻边与导出图不一致'
    }
    $child
}
$graph.pending_origins | Select-Object id,root_id,file,version
```

FSD 开放后，使用返回的 `parentSplit`、`childRootId` 和 `file` 调用 `fsd decompose`。同版 `details` 边也可用相同的 URI 映射定位 TDD 根及实际实现职责，实际交付对象以图中的唯一绑定为准。省略版本的 `ait specgraph export` 始终读取正式基线。

#### 读取已合入旧图的原文件属主

将 `$RecordedVersion` 设为实际已合入的旧 Node 版本，例如此前 `version merge` 返回的 `version`。以下调用只读取该版本的图与回执发现。

```powershell
$oldStatus = Invoke-Ait @('version', 'status', $RecordedVersion)
if ($oldStatus.graph_schema -cne 'ait-specgraph/1') { throw '所选版本不是旧 Node 图' }
$oldGraph = Invoke-Ait @('specgraph', 'export', '--version', $RecordedVersion)
$oldGraph.specs | Where-Object { $_.type -ceq 'tdd' -and $_.metadata.role -ceq 'root' -and
    $_.metadata.artifact_binding.owner -ceq $_.chunk_id } |
    Select-Object chunk_id,file,@{Name='target';Expression={$_.metadata.artifact_binding.target}}
$oldVerification = Invoke-Ait @('codegen', 'verify', '--version', $RecordedVersion)
$oldVerification.findings | Select-Object tdd_root,target_file,code,message
```

历史测试制品的原属主仍是该版的测试 TDD 根。查看旧 TEST 的覆盖可用图的 `metadata.test_coverage`；其中 `testTdds` 和 `requiredRuns[].testTdd` 使用原规格路径。还原到 `/2` 的工作流须由 [显式转换](#version-create) 启动，历史文件和运行身份仍可按原版本查询。

### `specgraph validate-new-model`

~~~text
ait specgraph validate-new-model [--version <v>]
~~~

| 参数 | 必填/默认/语义 |
| --- | --- |
| `--version <v>` | 缺省校验当前活动版本，无活动版本时校验基线。现行规格项目显式选择版本时校验该版本的完整有效视图，包括已合入版本。旧项目显式选择已合入版本时仍校验当前基线。命令只读，不切换工作树。 |

| 结果与执行 | 规约 |
| --- | --- |
| Node映射 | `core.graph.validateNewModel` |
| 成功data | {version,passed,violations,policy_violations,warnings,target_file_missing,derives_residue}。 |
| 参数/编码 | 只接受本节列出参数；JSON 文件须为可读的严格 UTF-8 对象，未知字段和非法组合返回 `USAGE_ERROR`。 |
| 退出码 | 外层ok=true退出0，ok=false退出1；业务passed/ran/complete/partial另查。 |
| 副作用/错误/重试 | 只读；业务违规仍outer ok/exit0，坏来源是错误；查完整所有列表。 通用输入错误为 `USAGE_ERROR`；来源损坏保留实际 code 和定位；失败先核对公开业务状态与 details，再决定后续调用。 |

### `search`

~~~text
ait search <query> [--scope baseline|all] [--regexp]
~~~

| 参数 | 必填/默认/语义 |
| --- | --- |
| `<query>` | 必填非空查询，使用 shell 引号传成一个参数。现行规格项目的空字符串和纯空白查询返回 `USAGE_ERROR`，旧检索路径的空查询沿用 `SEARCH_EMPTY_QUERY`。 |
| `--scope <value>` | 缺省 `baseline`，仅查正式基线。现行规格项目的 `all` 查正式基线和未合入的工作版本。 |
| `--regexp` | 缺省 `false`，按大小写不敏感的字面子串匹配。提供此选项时使用正则。原始表达式在预检中编译失败时返回 `USAGE_ERROR`。原始表达式通过预检且去掉首尾空白后才编译失败时，现行规格项目返回 `USAGE_ERROR`，旧检索路径返回 `INVALID_REGEXP`。 |

| 结果与执行 | 规约 |
| --- | --- |
| Node映射 | `core.search.query` |
| 成功data | `{query,count,hits:[{chunkId,file,heading,version,matches}]}`。现行规格项目的每个实际命中行生成一条 `hits` 记录，其中 `matches` 仅含一个 `{line,text}`。旧检索路径按块分组。 |
| 参数/编码 | 只接受本节列出参数；JSON 文件须为可读的严格 UTF-8 对象，未知字段和非法组合返回 `USAGE_ERROR`。 |
| 退出码 | 外层ok=true退出0，ok=false退出1；业务passed/ran/complete/partial另查。 |
| 副作用/错误/重试 | 只读，不将坏索引返回空。 通用输入错误为 `USAGE_ERROR`；来源损坏保留实际 code 和定位；失败先核对公开业务状态与 details，再决定后续调用。 |

### `baseline-summary`

~~~text
ait baseline-summary [--scope prd|fsd|tdd|all] [--format yaml|json]
~~~

| 参数 | 必填/默认/语义 |
| --- | --- |
| `--scope <value>` | 缺省 all；可选 prd、fsd、tdd，仅选择对应层摘要。 |
| `--format <value>` | 缺省yaml；json输出{ok:true,data:items}。 |

| 结果与执行 | 规约 |
| --- | --- |
| Node映射 | `core.search.baselineSummary` |
| 成功data | 摘要items数组，每项{id,heading,summary}；默认直接YAML，无JSON信封。 |
| 参数/编码 | 只接受本节列出参数；JSON 文件须为可读的严格 UTF-8 对象，未知字段和非法组合返回 `USAGE_ERROR`。 |
| 退出码 | 外层ok=true退出0，ok=false退出1；业务passed/ran/complete/partial另查。 |
| 副作用/错误/重试 | 只读摘要。有效索引为空或所选层无条目时返回空数组。旧格式的 `chunks-index.yaml` 存在 YAML 语法或结构损坏时返回 `INDEX_UNREADABLE`。现行规格索引格式不合法时返回 `SOURCE_INVALID`。两种情况下，无论选择哪种输出格式，stdout 都输出单行 JSON 失败信封，包含 `ok:false`、实际 `code` 和 `error` 诊断，进程退出 `1`。通用输入错误为 `USAGE_ERROR`。来源损坏保留实际错误码和定位。 |

### `state`

~~~text
ait state [--version <v>] [--format markdown|json] [--save]
~~~

| 参数 | 必填/默认/语义 |
| --- | --- |
| `--version <v>` | 缺省唯一活动版本；无版本NO_VERSION。 |
| `--format <value>` | 缺省markdown，只决定返回。 |
| `--save` | 缺省false；实际文件固定Markdown state.md，json只改变返回DTO。 |

| 结果与执行 | 规约 |
| --- | --- |
| Node映射 | `core.state.get / core.state.render / core.state.save` |
| 成功data | Markdown:{version,format:"markdown",content}；JSON:{version,title,phase,prd_locked,impl_locked,merged,working,staged,committed,by_action,prd_chunks,fsd_chunks,tdd_chunks,counts}；保存附saved_to。 |
| 参数/编码 | 只接受本节列出参数；JSON 文件须为可读的严格 UTF-8 对象，未知字段和非法组合返回 `USAGE_ERROR`。 |
| 退出码 | 外层ok=true退出0，ok=false退出1；业务passed/ran/complete/partial另查。 |
| 副作用/错误/重试 | 未 save 只读；save 将当前同一状态渲染为 Markdown 写入固定 state.md，JSON 只改变返回格式，不修改规格、索引或图。 通用输入错误为 `USAGE_ERROR`；来源损坏保留实际 code 和定位；失败先核对公开业务状态与 details，再决定后续调用。 |

pending_origins 随同一状态来源返回，Markdown 列数量、ID 和层；保存不推进待处置来源、确认或图关系。旧历史没有的可选字段保持缺失。

### `reindex`

~~~text
ait reindex
~~~

| 参数 | 必填/默认/语义 |
| --- | --- |
| 无 | 不接受额外位置参数或flag。 |

| 结果与执行 | 规约 |
| --- | --- |
| Node映射 | `core.index.rebuild()` |
| 成功data | 基线索引 `{version:number,scope:'global',updated:string\|null,chunks:{id:string,file:string,heading:string,level:number,summary:string\|null,metadata:Record<string,unknown>}[]}`。 |
| 参数/编码 | 只接受本节列出参数；JSON 文件须为可读的严格 UTF-8 对象，未知字段和非法组合返回 `USAGE_ERROR`。 |
| 退出码 | 外层ok=true退出0，ok=false退出1；业务passed/ran/complete/partial另查。 |
| 副作用/错误/重试 | 显式受管写，不以孤儿/坏图重建冒充修复。 通用输入错误为 `USAGE_ERROR`；来源损坏保留实际 code 和定位；失败先核对公开业务状态与 details，再决定后续调用。 |

### `acceptance set`

~~~text
ait acceptance set <command> [--plan-file <path>]
ait acceptance set --runner-file <path>
~~~

| 参数 | 必填/默认/语义 |
| --- | --- |
| `--runner-file <path>` | 读取 UTF-8 JSON `ProjectTestRunner`，文件正文为运行器对象。与 `<command>` 和 `--plan-file` 互斥，重复该选项为 `USAGE_ERROR`。配置与绑定示例见[配置项目运行器并绑定 TEST](#配置项目运行器并绑定-test)。 |
| `<command>` | 旧显式模式必填。把非空的默认 shell 命令作为一个位置参数传入。某个 run 同时省略 `command` 和 `argv` 时使用此命令。 |
| `--plan-file <path>` | 可省略。传入新格式完整分层验收的 UTF-8 JSON `AcceptancePlan`，仅含 `protocol:"spec-evolution/1"`、`version` 和非空 `runs`。每项绑定实际 TEST。兼容仅用旧命令的项目可以省略文件。采用直接 TEST 的显式计划模式需要完整计划。 |
| `plan.version` | 必填。`"current"` 在登记时绑定唯一活动版本。显式传入 `vMAJOR.MINOR` 时须与该活动版本相同。 |
| `runs[].command` | 可选的显式 shell 命令字符串，与同一项的 `argv` 互斥。既有字符串命令继续适用。 |
| `runs[].argv` | 可选的非空字符串数组。首项为本机可解析的工具名，例如 `"node"`，须省略路径，且不能包含空白或以 `-` 开头。其余每项原样作为一个参数传给本机可执行程序，允许空格、Unicode 和 shell 特殊字符，禁止 NUL。运行目录为项目根，相对路径参数以此为基准。 |
| `runner.session` | 可选的非空参数数组，供同一 TEST 文件有多个必需运行项时启动一个共享会话。必须把 `{file}` 作为独立参数传入，不能包含 `{group}`、`{groupPattern}` 或 `{runId}`。会话从标准输入读取逐行 JSON，并为每个运行项按原 `id` 与 `select` 返回 `started` 和 `result`。 |

| 结果与执行 | 规约 |
| --- | --- |
| Node映射 | `core.acceptance.set({runner})` 或旧 `core.acceptance.set({command,plan})`。 |
| 成功data | `{command,layered?:AcceptanceStatus}`。`command` 为有效旧式命令或 `null`。工作版 `data.layered.version` 为实际版本。清单可组成时，`data.layered.plan.version` 为实际活动版本号，`plan.runs` 返回使用的 `argv` 或适用的 shell 命令。图尚有缺项时 `plan` 可为 `null`，覆盖缺项仍可查询。 |
| 参数/编码 | 只接受本节列出参数；JSON 文件须为可读的严格 UTF-8 对象，未知字段和非法组合返回 `USAGE_ERROR`。 |
| 退出码 | 外层ok=true退出0，ok=false退出1；业务passed/ran/complete/partial另查。 |
| 副作用/错误/重试 | `--runner-file` 在唯一活动的直接 TEST 版本登记项目共享运行定义 `acceptance_runner`，可在开版后、规格绑定尚未建立时设置。它适用于后续版本，命令不会写逐版显式计划或启动测试。单个必需运行项继续按 `file` 或 `group` 选择执行，使用 `group` 时仍须用 `list` 发现整文件的组。同一 TEST 声明多个必需运行项时必须配置 `session`，含分组选择时还需要 `list`。每次调用中，AIT 只为有可执行项的文件启动一个会话。AIT 核对前置与准备的实际结果并分配运行名额，然后通过同一标准输入逐项发送运行身份、绑定文件、选择和超时。前置和准备由 AIT 自己调度。每个运行项独立保存终态。旧显式模式保存本机有效验收命令和版本绑定的计划，仍独立于共享运行器。测试由 `acceptance run` 或 `version confirm` 执行。每个 run 的 `id` 与 `testChunkId` 精确对应公开 `required_runs`。`/2` 用同版图中的 `test_chunk` 定位测试文件及场景，旧图保留测试 TDD 的身份。改变命令或计划可使相关旧证据失效。 |
| 计划拒绝 | 同一项同时提供 `command` 和 `argv`、空 `argv` 或非法输入形状返回 `USAGE_ERROR`。登记项目运行器或显式计划时，无活动版本返回 `NO_ACTIVE_VERSION`，多活动版本返回 `ACTIVE_VERSION_CONFLICT`。显式版本不匹配、工具名不合规、无法找到本机工具、命令指定另一平台的绝对程序路径，或计划缺项、重复、目标不存在、依赖成环时返回 `ACCEPTANCE_PLAN_INVALID`。现行图不支持共享运行器、运行器工具不可解析、模板缺所需占位符，或启用共享运行器后另行登记显式计划时，返回 `ACCEPTANCE_PLAN_INVALID`。多项 TEST 缺少 `session`、任一分组运行缺少 `list` 或仍缺准备对象时，由 `layered` 报告实际运行项及其 `ACCEPTANCE_RUN_NOT_CONFIGURED` 定位。配置或来源损坏沿用其实际诊断。 |

#### 以已合入版本跨平台交接

上一台机器先完成 `version confirm` 和 `version merge`，再用 `ait push` 发布到已配置的双仓上游并核对发布结果。接手者在空的最终宿主项目根运行 `ait clone "$docs_url"`（PowerShell 中变量写作 `$DocsUrl`，均填写实际已发布的文档仓地址）。使用相对仓库地址时，从接手机器的宿主项目根定位两仓来源。如分支不同，用 `clone` 的原有分支参数选择。两仓 Git 历史、文档标签和绑定的代码提交随项目取得，已经合入的共享项目运行器随文档仓获得。未合入工作态和旧显式模式的本地输入留在原机器。接手机器按项目要求准备本机依赖、工具和数据。

在克隆返回的 `data.directory` 中使用当前平台的 wrapper。`previous_version` / `$PreviousVersion` 取前一台机器成功合入的 `data.version`，`next_version` / `$NextVersion` 由接手者选择。先查看 `version status --inspect` 的原文档和代码绑定，再开版并核对 `version create` 返回的 `data.based_on`。新一轮从 PRD 讨论开始，按[完整调用模板](#完整-powershell-调用模板)完成逐层确认及所需生成回执。采用已继承的项目运行器时，通过 `acceptance show` 读取当前图清单，再直接执行本版最终确认。若已按下表完成开版，从模板的 PRD 步骤继续。

| 平台 | 核对已合入版 | 开下一版 |
| --- | --- | --- |
| Windows PowerShell | `& .\project-docs\.ait\ait-cli.cmd version status $PreviousVersion --inspect` | `& .\project-docs\.ait\ait-cli.cmd version create $NextVersion` |
| Linux / macOS | `./project-docs/.ait/ait-cli version status "$previous_version" --inspect` | `./project-docs/.ait/ait-cli version create "$next_version"` |

兼容旧显式模式时，可将下面的项目根 `acceptance-plan.json` 示例用于三个平台。先从本版 `acceptance show` 的 `data.layered.required_runs` 核对实际 `id` 和 `test_chunk`，并为全部必需项填写计划。只有项目确实声明了对应运行项并包含示例脚本时，才能原样使用示例。`示例 数据/输入 & 输出.json` 是交给验收脚本的一个字面参数。

```json
{
  "protocol": "spec-evolution/1",
  "version": "current",
  "runs": [
    {
      "id": "module_orders",
      "testChunkId": "[FSD]-orders:TEST",
      "argv": ["node", "tests/订单 验收.mjs", "示例 数据/输入 & 输出.json"]
    }
  ]
}
```

Windows PowerShell：

```powershell
& .\project-docs\.ait\ait-cli.cmd acceptance set "node --test" --plan-file .\acceptance-plan.json
```

Linux 和 macOS：

```sh
./project-docs/.ait/ait-cli acceptance set "node --test" --plan-file ./acceptance-plan.json
```

核对成功输出中 `data.layered.plan.version` 等于新版本的实际 ID，再通过本机入口执行 `version confirm`。本轮所有必需项实际通过后调用 `version merge`。前一版本的计划及证据仍可用 `version status <前版版本> --inspect` 只读查询，按原运行环境解释。跨机器交接以已完整合入并发布的版本为边界。

### 配置项目运行器并绑定 TEST

在项目根运行 `ait version status --capabilities`，确认 `data.capabilities.graph_test_execution === 1`。先用 `version create` 开版并查看返回的 `graph_schema`。工作版采用 `ait-specgraph/2` 时，使用 `--runner-file` 登记一次项目工具。配置文件正文如下，保存到项目根的 `test-runner.json`。下列配置可供每个 TEST 只有单个必需运行项的项目使用。Vitest 须已安装。订单示例引用的 `fixtures` 准备命令需要项目已有对应的实际脚本和输入文件。已有单项配置可以省略 `session`。如果有多项 TEST，请在登记前加入下文的会话入口。

~~~json
{
  "protocol": "ait-test-runner/1",
  "file": ["node", "node_modules/vitest/vitest.mjs", "run", "{file}"],
  "group": ["node", "node_modules/vitest/vitest.mjs", "run", "{file}", "-t", "{groupPattern}"],
  "list": ["node", "node_modules/vitest/vitest.mjs", "list", "{file}", "--json"],
  "prepare": {
    "fixtures": ["node", "scripts/prepare test fixtures.mjs", "示例 数据/输入 & 输出.json"]
  },
  "timeoutMs": 120000
}
~~~

| 平台 | 从项目根登记共享运行器 |
| --- | --- |
| Windows PowerShell | `& .\project-docs\.ait\ait-cli.cmd acceptance set --runner-file .\test-runner.json` |
| Linux / macOS | `./project-docs/.ait/ait-cli acceptance set --runner-file ./test-runner.json` |

`file`、`group`、`list`、`session` 及每个 `prepare` 值都是非空参数数组。首项为本机可解析且不带路径、不含空白、不以 `-` 开头的可执行工具名。命令在项目根直接启动工具，其余元素按原样分别传入，禁止 NUL。相对路径以项目根为准，路径中的空格、Unicode 及 `&` 等字符保留原参数边界。AIT 替换完全等于占位符所在的整个元素。`{groupPattern}` 将组名转义为按空白边界匹配的正则。单项运行使用 `file` 的 `{file}`，或使用 `group` 的 `{file}` 与 `{group}`/`{groupPattern}`。`list` 按 `{file}` 列举整个文件的用例，它不接收组名或运行项占位符，组选择必须同时提供 `list`。多项 TEST 按该 TEST 在图中声明的必需运行项总数选择 `session`，同轮补验只剩一项时仍用这一路径。`session` 要传独立的 `{file}`，不能带 `{group}`、`{groupPattern}` 或 `{runId}`。`prepare` 的名称必须以字母或数字开头，其余字符限字母、数字、下划线及连字符。`timeoutMs` 缺省 600000 毫秒，接受 1..2147483647 的整数，同时用于准备和组枚举。运行项可单独覆盖超时。

会话的标准输入和标准输出使用 UTF-8，每行一个 JSON 对象。AIT 向标准输入发送 `{type:"run",id,testChunkId,file,select,timeoutMs}`。`file` 为项目相对绑定路径，`select` 为 `"file"` 或 `{group:string}`。运行器按每项实际开始和完成的顺序，在标准输出用相同的 `id` 和 `select` 返回 `{type:"started",id,select}` 与 `{type:"result",id,select,status,exitCode,signal,count,reason}`。不同运行项的报告可以交错，诊断写标准错误。`status` 为 `passed`、`failed` 或 `skipped`，`exitCode` 为整数或 `null`，`signal` 和 `reason` 为字符串或 `null`，`count` 为实际用例数的非负整数。通过需要匹配的 `started` 和唯一可信的 `result`，实际执行用例数大于零，全部选中的用例和钩子已完成，且结果为 `status:"passed"`、`exitCode:0`、`signal:null`、`reason:null`。缺少报告、报告冲突或选择不符均无法计入通过，会话进程的退出码也不能代替逐项结果。AIT 按项从实际启动计时，超时发送 `{type:"cancel",id}`，运行器只中止该项并结束其执行。收齐该会话所属项或判明受阻后，AIT 关闭标准输入，运行器释放资源并退出。

本仓库的 `vitest.config.ts` 提供实际会话入口。从 ait-core 源码仓根目录运行，需要 Node.js 22 或以上以及本仓库锁文件对应的 Vitest 和 vite-node 开发依赖。在本仓库的运行器配置对象中添加下面的顶层字段，已有的 `file`、`group` 和 `list` 可继续使用。

~~~json
{
  "session": ["node", "node_modules/vite-node/vite-node.mjs", "--script", "vitest.config.ts", "--ait-session", "{file}"]
}
~~~

以下 PowerShell 7 片段直接向一个会话发送两条运行请求，用 `tests/baseline-summary.unit.test.ts` 中已有的 `baseline_summary` 和 `baseline_stats` 组演示协议。两组各执行自己的用例并报告真实结果，同一个 Vitest 会话为实际启动的组选用隔离的 worker。该片段直接调用测试工具，仅演示标准输入和输出协议。受管验收仍通过 `acceptance run` 或 `version confirm` 调度并保存证据。

~~~powershell
@'
{"type":"run","id":"baseline_summary","testChunkId":"[TDD]-baseline_summary:TEST","file":"tests/baseline-summary.unit.test.ts","select":{"group":"baseline_summary"},"timeoutMs":120000}
{"type":"run","id":"baseline_stats","testChunkId":"[TDD]-baseline_summary:TEST","file":"tests/baseline-summary.unit.test.ts","select":{"group":"baseline_stats"},"timeoutMs":120000}
'@ | node node_modules/vite-node/vite-node.mjs --script vitest.config.ts --ait-session tests/baseline-summary.unit.test.ts
~~~

按输出中各行的 `id` 与 `select` 对应原请求，分别读取 `started` 和 `result`。两组可以按任意先后完成。`result.count` 和 `result.status` 由选中用例与实际收尾决定。

`fsd create`、`fsd decompose` 和 `tdd create` 的 apply JSON 使用原 `--evolution-file`，并通过 `--context-token` 或 `--context-token-file` 提供同次讨论的令牌。在该份规格的 `graph.artifacts.set` 写入 TEST 的实际文件绑定，同时在 `graph.tests.set` 为该 TEST 声明运行项。下例是两次提交各自的 `graph.tests.set` 中的一项。使用项目中真实 TEST、被测职责及已声明的组。将文件 `tests/订单 验收.test.ts` 绑定到模块 TEST，将 `tests/订单 单测.test.ts` 绑定到单测 TEST。

~~~json
{
  "test_chunk": "[FSD]-orders:TEST",
  "kind": "module",
  "subjects": ["[FSD]-orders:orders"],
  "child_tests": [],
  "unit_targets": [],
  "test_tdd_roots": [],
  "runs": [
    { "id": "orders-read", "scenario_chunk": null,
      "execution": { "select": { "group": "orders-read" }, "prepare": ["fixtures"] } },
    { "id": "orders-write", "scenario_chunk": null,
      "execution": { "select": { "group": "orders-write" }, "prepare": ["fixtures"],
        "after": [{ "test": "[FSD]-orders:TEST", "run": "orders-read" }], "timeoutMs": 90000 } }
  ]
}
~~~

~~~json
{
  "test_chunk": "[TDD]-orders:TEST",
  "kind": "unit",
  "subjects": ["[TDD]-orders"],
  "child_tests": [],
  "unit_targets": [],
  "test_tdd_roots": [],
  "runs": [
    { "id": "orders-unit", "scenario_chunk": null, "execution": { "select": "file" } }
  ]
}
~~~

示例 FSD 首次提交尚无下游 TDD，因而 `unit_targets` 为空。TDD 细化后，单测按实际 `details` 关系纳入所属模块的前置。若更新已有模块，取同版有效图的真实直属单测与直接子模块 TEST。`execution.after` 和 `execution.prepare` 都可省略，缺省为空。显式前置由真实 TEST 与运行 ID 组成，错误归属、自指、重复及成环会拒绝本次写入。AIT 合并自动推导与显式前置。多个运行项等待同名准备时，展开到的命令须一致，所需准备实际通过并保存结果后，各消费者仍按自己的前置和选择执行。同一轮按需共享准备。同轮续验时，AIT 核实已保存的准备结果及准备产物是否仍可用。无法核实时，仅为仍需运行的消费者重做该准备。已保存且仍有效的通过项继续沿用。

订单模块有两个必需运行项，按上文配置 `session` 与 `list`，实际 Vitest 文件用两个稳定的 `describe` 名 `orders-read`、`orders-write` 分组，每组须含真实用例。单测只有一个整文件运行项，使用 `file`。签收时 `list` 可返回 Vitest 的 `[{name,file}, ...]` JSON 列表，或者由项目工具输出 `{"groups":[{"id":"orders-read","cases":["returns existing orders"]},{"id":"orders-write","cases":["stores a new order"]}]}` 这种形状的 JSON 对象，列出实际分组和各自的非空用例。所有声明的选择合起来须覆盖整文件的常规用例。签收验证文件和实际选择，轮次执行前不会为每次确认重新枚举用例。这一步只核对入口。

从 PRD 开始逐层确认，完成实际制品及 TEST 的生成和回执后执行 `ait acceptance show`。在 `data.layered.required_runs` 查看 `id`、`test_chunk`、`file` 和 `execution`，并用同版 `ait specgraph export --version <版本>` 查对应 TEST 的绑定与覆盖。`data.layered.plan` 提供当版组合清单，缺少清单时 `plan` 和 `plan_fingerprint` 均为 `null`，`uncovered_runs` 与 `uncovered_targets` 定位当前还未通过的对象。运行 `ait version confirm <本次开版返回的版本>`，完整通过后用同一 ID 执行 `ait version merge <版本>`。按图执行无需逐版登记计划。命令和出错后的实际查询见 [同轮补验](#同轮补验再次确认与历史结果)。

### `acceptance run`

~~~text
ait acceptance run
~~~

| 参数 | 必填/默认/语义 |
| --- | --- |
| 无 | 不接受额外位置参数或flag。 |

| 结果与执行 | 规约 |
| --- | --- |
| Node映射 | `core.acceptance.run()` |
| 成功data | `{ran:boolean,passed:boolean,exitCode:number\|null,layered?:AcceptanceStatus}`。完整字段见 [验收结果字段](#验收结果字段)。 |
| 参数/编码 | 只接受本节列出参数；JSON 文件须为可读的严格 UTF-8 对象，未知字段和非法组合返回 `USAGE_ERROR`。 |
| 退出码 | 外层ok=true退出0，ok=false退出1；业务passed/ran/complete/partial另查。 |
| 副作用/错误/重试 | 新轮按计划顺序和依赖执行全部必需项。每项取得可靠终态即保存结构化结果，直接前置实际通过且结果已保存后才放行后继。新执行的 `log_ref` 为 `null`。命令可能修改文件。有共享运行器时，从当版图与项目配置派生清单，按名称准备运行环境。准备失败时，其消费者和依赖其通过的后继受阻，独立分支继续。无活动版本报 `NO_ACTIVE_VERSION`，清单缺项报 `ACCEPTANCE_PLAN_REQUIRED`，从 `details.issues` 查看对应运行项或配置。跳过或失败均无法完成新格式验收。 |

首次独立验收、上一轮成功后的主动重验、产品或测试代码变化、新版本，均从完整计划开始。中断或失败后，先等已启动的工作结束，再查看 `ait acceptance show` 的 `layered.evidence` 和 `layered.uncovered_runs`。从同一项目根再次运行 `ait acceptance run` 可继续未结束的独立验收轮，即使此前只有部分通过且没有失败。产品及测试代码未变时，保留本轮已保存且仍适用的通过结果，只补失败、超时、未启动、未完成或未保存的项，以及前置就绪后解锁的项。仅增加失败项的 `timeoutMs` 时，仍适用的其他通过结果可以承接。共享准备无法核实时，只为仍需运行的消费者重做。

`ran` 表示本次至少启动了一项 TEST 运行，`exitCode` 只取本次实际启动项的结果。共享会话按逐项报告确定这些字段。`layered.evidence` 和 `layered.complete` 覆盖整轮，包含仍有效的已保存通过项。即使业务返回 `passed:false`，可信的 `ok:true` 信封仍退出 0。完整的逐项字段见[验收结果字段](#验收结果字段)。

### `acceptance show`

~~~text
ait acceptance show
~~~

| 参数 | 必填/默认/语义 |
| --- | --- |
| 无 | 不接受额外位置参数或flag。 |

| 结果与执行 | 规约 |
| --- | --- |
| Node映射 | `core.acceptance.show()` |
| 成功data | `{command:string\|null,layered?:AcceptanceStatus}`，含实际计划和逐 run 证据。`layered.required_runs[]` 为 `{id:string,test_chunk:string,scenario_chunk:string\|null,test_tdd_root?:string}`。`/2` 以 `test_chunk` 到同版图查唯一测试文件，省略 `test_tdd_root`；旧图返回真实测试 TDD 根。图运行模式另按实际来源提供可选 `file:string` 和 `execution:TestRunExecution`，用于查看绑定文件、选择、前置和准备。 |
| 参数/编码 | 只接受本节列出参数；JSON 文件须为可读的严格 UTF-8 对象，未知字段和非法组合返回 `USAGE_ERROR`。 |
| 退出码 | 外层ok=true退出0，ok=false退出1；业务passed/ran/complete/partial另查。 |
| 副作用/错误/重试 | 只读。图运行模式从当前有效图和共享配置构造清单，缺失的运行项、文件或准备定义可从覆盖缺项定位。显式模式读取已登记计划。命令不会启动 TEST、枚举测试组、执行准备或写入计划。新格式活动版即使尚未配置计划，也提供 `required_runs` 等真实范围。无适用活动版本时 `layered` 可省略。历史证据由 `version status <version> --inspect` 读取，旧控制台文件的可达性不影响查询。 通用输入错误为 `USAGE_ERROR`；来源损坏保留实际 code 和定位；失败先核对公开业务状态与 details，再决定后续调用。 |

### `push`

~~~text
ait push [--dry-run] [--git-username <account>]
~~~

`version confirm` 建立版本与宿主代码提交的绑定。`version merge` 核对绑定，提交文档仓并创建对应的短标签。

实际发布先将宿主仓当前代码分支推送到已配置的上游。只有宿主分支推送成功或远端已同步，文档仓才向已配置的上游推送其当前分支，并在同一次推送中发送全部已登记的版本短标签。文档仓以一次原子推送完成整批更新。正常双仓发布各执行一次推送。宿主分支推送失败或结果未知时，文档仓不执行。宿主目录确非 Git 仓库时，仅发布文档并报告宿主仓不适用。预览和实际推送都沿用确认及合入结果，不重新检查版本元数据中的绑定或代码提交可达性。

文档仓任一引用被明确拒绝，本次原子推送整批不更新。远端不支持原子推送时，文档仓报告 `failed`（`GIT_FAILED`），不会降级为非原子推送。未登记的标签排除在批次外。发布使用各仓当前分支的已配置上游。登记的标签缺失或未直接指向提交时，预检在推送前报告具体标签。若缺远端或上游，命令指出对应仓库，诊断可见 `PUSH_NO_REMOTE` 或 `PUSH_NO_UPSTREAM`，并保留现有上游配置。未提交的改动仅提示。

| 参数 | 必填/默认/语义 |
| --- | --- |
| `--dry-run` | 缺省 `false`。仅根据本地引用预览各仓的待推内容，不联系远端、不认证、不推送。`publication.dryRun` 为 `true`，`publication.complete` 为 `false`，代码前置状态为 `unverified`。 |
| `--git-username <account>` | 可省略，仅HTTP账户提示。 |

| 结果与执行 | 规约 |
| --- | --- |
| Node映射 | `core.publish.push` |
| 成功data | {host:{status,detail},docs:{status,detail},publication?:{planId,complete,dryRun,codePrerequisite,repositories:[{name,status,commit,code,error,dirty,refs:[{kind,source,destination,status,expectedCommit,observedCommit,code,error}]}]}}。 |
| `publication.codePrerequisite` | 反映宿主分支的推送结果。`requiredCommits` 固定为 `[]`。推送成功或远端已同步时，`observedCommit` 是远端宿主分支的提交。 |
| 参数/编码 | 只接受本节列出参数；JSON 文件须为可读的严格 UTF-8 对象，未知字段和非法组合返回 `USAGE_ERROR`。 |
| 退出码 | 外层ok=true退出0，ok=false退出1；业务passed/ran/complete/partial另查。 |
| 副作用/错误/重试 | 逐仓报告实际结果。`publication.repositories[].refs` 分别记录分支和标签已推送、已同步、明确拒绝、结果未知（`unknown`）或未执行（`not-run`），失败原因见 `code` 和 `error`。跨仓部分成功时，例如代码已推送、文档失败，`publication.complete` 为 `false`。文档仓原子推送失败后，原来就已同步的引用仍为 `nothing`，这些引用与失败项共存时该仓可返回 `partial`。同批待更新的引用不会标为已推送。连接中断且无法确认结果时保留 `unknown`。结果保留已确认成功的引用，远端推送不回滚，已发布的宿主代码不撤回。先核对公开业务状态、`details`（如有）、远端状态及失败原因，再显式重试 `ait push`。即使分支已经同步，仍可补齐远端缺失的已登记标签。命令不强推，也不扫描任意 `v*` 标签。通用输入错误为 `USAGE_ERROR`。预检或输入错误以失败信封返回，来源损坏保留实际 code 和定位。 |

当前实现的 `publication_details` 为 `1` 时，成功信封包含 `publication`。兼容字段 `host.status` 和 `docs.status` 将 `not-run`、`partial`、`unknown` 投影为 `failed`。程序分支直接读取 `publication` 的结构化结果。

```sh
ait push --dry-run
```

审阅本地预览后，在同一项目根运行实际发布并检查结果。两仓均已同步也是正常的完成结果。

```sh
ait push
```

## 仓库布局与 Git 认证

### `ait clone <docs-url> [--host-url <url>] [--branch <host-branch>] [--docs-branch <docs-branch>] [--git-username <account>]`

在当前空目录原地恢复文档仓和宿主代码仓；当前目录就是最终项目根，不接受目标目录等额外位置参数。执行顺序固定为：

1. 在当前目录创建 `project-docs/`，先把 `<docs-url>` 克隆到该目录。
2. 从已克隆文档仓读取 `project-docs/.meta/repositories.yaml`。
3. 在当前父目录原地执行宿主仓的 `git init`、添加 `origin`、获取并安全检出分支。

不会先把代码克隆到临时目录再搬迁，也不会对非空父目录执行 `git clone ... .`。每个 Git 子进程使用明确的工作目录；命令不改变调用进程的当前目录。

| 参数 | 默认值、优先级与含义 |
| --- | --- |
| `<docs-url>` | 必需，是本次文档仓来源的权威地址；可与共享配置中的 `docs.url` 不同，用于从 fork 恢复 |
| `--docs-branch <docs-branch>` | 缺省使用文档远端声明的默认分支；分支在读取共享元数据之前选定。共享配置中的 `docs.branch` 若与实际选择不同，只在 `warnings` 中提示，不切换分支、不使克隆失败 |
| `--host-url <url>` | 缺省读取共享配置的 `host.url`；显式值只覆盖本次克隆，不改写共享配置 |
| `--branch <host-branch>` | 宿主分支优先级为：显式 `--branch` > 共享配置 `host.branch` > 宿主远端默认分支；不硬编码 `main` 或 `master` |
| `--git-username <account>` | 可选的本次 Git 账号提示，用于从标准 credential helper 精确选择账号或预填 AIT 凭据提示；不写入共享配置，不枚举或轮试所有账号 |

仓库地址接受 `https://authority/path`、`ssh://authority/path`、scp 样式的 `git@host:team/repo.git` 和项目相对路径，例如 `../仓库 镜像/项目文档.git`。两仓相对地址都从宿主项目根定位，也就是调用 `clone` 的最终目录。分段用 `/`，允许空格和 Unicode，传参时按 shell 规则引用整个地址。在所有平台，机器本地绝对路径、盘符地址、UNC 和 `file://` URL 一律拒绝。

HTTPS 和 SSH URL 必须有 `://`、authority 和路径。单斜杠或无斜杠形式（如 `https:/host/x`、`https:host/x`）、反斜杠、未编码空白和 Markdown 链接包装均被拒绝。地址不得以 `-` 开头、含控制字符或内嵌秘密。URL 不接受查询参数和片段，`ext::` 等 external remote helper 形式也会被拒绝。SSH 的普通用户名可用。分支名必须是安全的 Git ref，排除选项以及 `@{-1}` 一类历史表达式。

CLI 原样传递合法网络地址，并从宿主项目根定位项目相对地址。共享配置保留声明的原文。Git 可用已有的 `url.*.insteadOf` 配置选择实际传输端点，AIT 保留声明的来源身份和现有映射。来源核对及成功结果中的 `host.url` / `docs.url` 读取各仓本地配置里唯一的 `remote.origin.url` 原始值。核对现有 origin 时按其实际 Git 传输含义解释本机地址。原始 `remote.origin.url` 被真实改动、缺失、重复或无法解释时，身份核对仍会拒绝。

首次执行要求目录为空，并拒绝卷根、用户根、符号链接/重解析路径、已有祖先 Git 工作树中的意外嵌套，以及宿主树中会与 `project-docs` 冲突的路径。获取完整分支和 tags，不提供 shallow、force、submodule 递归或固定 AIT `--version` 选项。成功后保留两仓各自的历史、分支、upstream 和 origin，生成当前平台 wrapper，并验证项目结构、基线索引和规格图；不会运行验收命令，也不声称文档分支与代码分支属于同一 AIT 发布。

`clone` 不提供 `--interactive` 或其他切换 Git 交互模式的参数。所有 Git 子进程始终禁用终端提示、askpass 和 `credential.interactive`；需要认证时，由 AIT 在实际传输前按下文规则准备凭据，然后继续非交互 Git 操作。

成功 stdout 的 `data` 为：

```text
{
  directory:string,
  resumed:boolean,
  host:{path:string,url:string,branch:string,commit:string},
  docs:{path:string,url:string,branch:string,commit:string},
  wrapper:string,
  warnings:string[]
}
```

`directory`、两仓 `path` 和 `wrapper` 均为绝对路径；URL 是完成后仓库本地配置中记录的原始 `remote.origin.url`，不是 `insteadOf` 展开后的传输端点；分支和 commit 来自完成后的真实仓库。`resumed` 表示本次调用复用了与请求匹配的既有仓库现场；不表示跳过来源、分支或工作区核对。

再次明确调用 clone 时，只有调用参数、两仓 origin、分支、Git 根和工作区状态与实际业务要求匹配，才会复用已创建仓库。共享 `repositories.yaml` 不能授权删除或覆盖文件；来源不一致的残留、脏工作区和未知 `.git` 会被拒绝，命令不会用 reset、clean、force 或覆盖来猜测现场。

文档仓成功而宿主初始化、fetch、checkout 或项目验证失败时，已成功的 `project-docs/` 和可能已创建的父 `.git` 会保留，错误文字包含失败阶段及位置；修正外部原因后，以相同 clone 参数再次调用，由 AIT 核对现场后决定可继续的实际步骤。已完成后重复调用只核对并返回当前两仓 HEAD，不拉取新提交、不覆盖后来编辑；若真实状态已变化，可以拒绝而不是改写。

以下示例假定 `./仓库 镜像/` 已有两个可读的 Git 仓库 `项目文档.git` 和 `项目源码.git`。文档仓应包含已提交的 AIT 项目。在 `仓库 镜像` 的同级位置创建空项目目录，再从新项目根定位两个相对地址。

```powershell
New-Item -ItemType Directory -Path 'restored-project' | Out-Null
Set-Location 'restored-project'
ait clone '../仓库 镜像/项目文档.git' --host-url '../仓库 镜像/项目源码.git'
```

如果文档仓共享配置中已有适用的 `host.url`，可省略 `--host-url`。显式提供两个地址时也须确保共享配置中的已有字段有效。

### Git 认证准备

ait-core 通过 `simple-git` 调用系统 Git，不实现自己的 Git 协议栈。AIT 不依赖 Git Credential Manager（GCM）、提供商账号 API 或自建密码库；凭据由用户已配置的标准 Git `credential.helper` 读取和保存。GCM 可以是用户自行选择的 helper，但不是运行要求。

HTTP(S) 远端操作按以下顺序进行：先解析 Git 实际使用的有效端点，并以 `git credential fill` 查找匹配账号的现有凭据；读取操作没有凭据时，会先做一次禁用 helper 的匿名读取探测，公开仓库因此无需询问；确认需要认证后，AIT 才请求用户名与密码/token，经配置的 helper 保存并回读验证，再重试一次原操作。写入不会以匿名读取推断写权限。纯本地 Git 操作不查询凭据，SSH/scp 使用预配置的 key 或 agent，也不会请求 HTTP 密码。

CLI 只在 stdin 与 stderr 都是 TTY 时显示凭据准备界面。用户名可编辑，密码/token 输入会遮蔽；提示不写 stdout。管道、CI 或其他非 TTY 环境不会提示，缺少凭据时返回 `GIT_AUTH_REQUIRED`。如果没有适用的 helper，AIT 会在询问用户名和密码/token 之前显示安全远端 URL，并明确说明 Git credential-store 会把凭据未加密地写入用户的 `~/.git-credentials`（或既有 XDG store），同时只在用户 Git 配置中为该仓库启用路径作用域；确认默认为 No。拒绝或取消时不会继续收集用户名或密码，也不会写 Git 配置或凭据，并返回取消结果。明确同意后，AIT 才收集凭据、配置该仓库作用域的标准 `store` helper、保存并回读验证，再继续原来的非交互 Git 操作。配置或回读失败返回 `GIT_CREDENTIAL_HELPER_REQUIRED` 或 `GIT_CREDENTIAL_STORE_FAILED`，不会静默降级。已有非空 helper 不会被覆盖或改写，也不会出现这一步明文存储确认。AIT 不创建自定义密码库，不把 secret 放进 argv、远端 URL、进度或结果。`--git-username` 只在 `clone` 和 `push` 上可用，没有全局同名参数。

权限与认证并非所有服务端都能可靠区分。明确的权限拒绝返回 `GIT_REMOTE_ACCESS_DENIED` 并保留已有凭据；凭据被明确拒绝可返回 `GIT_AUTH_REJECTED`。404、repository-not-found 等含义不明确的响应返回 `GIT_REMOTE_ACCESS_UNDETERMINED`，TLS、连接及其他无关失败保留原 Git 错误；这些情况不会触发盲目账号轮试或删除凭据。多账号时最多允许用户明确选择另一个账号并重试一次。

### `ait repos show`

无参数，只读返回当前项目的共享双仓配置。成功 `data` 为：

```text
{path:string,repositories:{schema_version:1,host:{url,branch?},docs:{url,branch?,path:"project-docs"}}}
```

`path` 是 `project-docs/.meta/repositories.yaml` 的绝对路径。文件缺失报 `REPOSITORIES_NOT_FOUND`。未知键、坏 YAML、错误 schema、非法地址或分支、`docs.path` 不是 `project-docs`，或 `.meta` 或配置文件为符号链接或越界路径时，报 `REPOSITORIES_INVALID`。既有项目没有该文件不影响其它旧命令。

遇到旧机器地址时，检查错误指出的配置文件与字段（`host.url` 或 `docs.url`）。配置原件保留到明确更正。用 `ait repos set` 一次提供两仓的有效地址，并重新提供需要保留的可选分支。若在 `clone` 中发现共享字段无效，保留已经取得的文档仓。在接手目录完整更正已取得的关联后，用原参数显式重试。需要在其他机器继续使用同一来源时，由源项目维护者把修正提交到文档仓。

### `ait repos set --host-url <url> --docs-url <url> [--host-branch <branch>] [--docs-branch <branch>]`

`--host-url` 和 `--docs-url` 都必需。命令完整验证后原子替换共享配置；它不合并旧的可选分支，因此省略 `--host-branch` 或 `--docs-branch` 会从新配置中删除对应旧值。成功返回与 `repos show` 相同的 `{path,repositories}`。

此命令只修改 `project-docs/.meta/repositories.yaml`，不修改两仓 Git remote，不 checkout 分支，不自动 commit 或 push，也不验证远端是否可达。地址和分支采用与 `clone` 相同的规则。配置不得保存密码、私钥或带 token 的查询 URL。

`repos show` 显示共享配置声明的地址原文，`clone` 结果显示实际仓库记录的原始 origin。Git 通过 `insteadOf` 选择传输地址时，两个结果均保留各自原值。

```powershell
# 从宿主项目根完整替换配置。两个相对地址指向该根相邻的仓库镜像。
ait repos set `
    --host-url '../仓库 镜像/项目源码.git' `
    --docs-url '../仓库 镜像/项目文档.git'
ait repos show
```



## 完整演进、图与验收约束

先运行 `ait version status --capabilities`，逐项确认所需的 `capabilities` 为 `1`。根据运行时报告选择可用的正文模式和就绪字段。新增能力的同版公开JSON完整字段见[Node API参考](node-api.md)，CLI 只使用本页公开 JSON 字段，不要求解析私有 .meta。

| JSON载体 | 字段/默认与约束 |
| --- | --- |
| Evolution analyze | {protocol:'spec-evolution/1',kind:'analyze',contentMode?,userRequest?,includeChunkIds?,includeArtifactPaths?,originId?}。`contentMode` 可取 `inline`、`references` 或 `model`，默认 `inline`。PRD 的 `userRequest` 为必填原始自由文本，无需提供待修改的条目 ID。FSD/TDD/decompose 继承原诉求，输入中禁止 `userRequest`。analyze 只读，禁止 graph、decisions、migration 和 `--context-token`、`--context-token-file`。 |
| Evolution apply | {protocol:'spec-evolution/1',kind:'apply',userRequest?,includeChunkIds?,includeArtifactPaths?,decisions,graph,migration?,originId?,originResolution?}；顶层命令用 `--context-token` 或 `--context-token-file` 传同次讨论的 `context_token`，二选一。apply 对象省略 `contentMode`。已有块只提交真实 `modify`，新增块才用 `add`。其余块继承最新已接受正文、身份和关联，可提交 `decisions:[]`。 |
| 测试输入纠正 apply | 普通 `/2` 活动版仅 `tdd create` 受理。apply JSON 包含 `testInputCorrection:{inputFile,testFile,reason}`、`decisions:[]` 及所有数组为空的 `graph`，用 `--context-token` 或 `--context-token-file` 传入同次讨论的令牌。省略 `userRequest`、`migration`、`originId`、`originResolution` 和 `contentMode`。`includeArtifactPaths` 省略或为 `[]`。 |
| 原来源配对 | originId为同版本真实po-身份；仅下层analyze/apply。originResolution={action:"retain"\|"modify"\|"delete"}只在origin apply必填；无缺省动作，普通current/analyze/PRD禁止。 |
| 原来源结果 | pending_origins项含{id,status:"pending-origin",version,source_revision,slice_id,root_id,file,layer,document_sha256,isolation,chunks,artifact,caused_by}；完整字段/UTF-8 range 见本页后文。origin_edges每项含origin_id/version/source_revision/src/dst/rel，不是另一种边。 |
| Decision | add:{id,action:'add',reason,content,placement:{file,after_chunk:string\|null}}。普通 modify:{id,action:'modify',reason,content,before_hash?,placement?}。提交变化后的完整 chunk。省略 `placement` 时保留原位置。普通修改可省略 `before_hash`，core 以本次令牌绑定的讨论来源核对前态。显式传入时按相同 ID 取 `evolution.required_decisions[].before_hash`。迁移和原来源处置的前态要求见各自命令。 |
| GraphChanges | nodes:{set:[{id,file,layer,containing_chunk,role}],remove:[]}；add/remove:[{src,dst,rel}]；artifacts:{set:[ArtifactBinding],remove:[]}；tests:{set:[TestBinding],remove:[]}；interfaces:{set:[InterfaceBinding],remove:[]}；uses:{set:[DependencyUse],remove:[]}。所有集合显式提供，无差异用 `[]`。`nodes.remove` 必须为空。 |
| TestBinding | `{test_chunk,kind,subjects,child_tests,unit_targets,test_tdd_roots,runs}`。`/2` 使用 `test_tdd_roots:[]`，run 为 `{id,scenario_chunk,execution?}`。启用共享运行器时须为每项提供 `execution`。旧图填写真实根 ID 的 `test_tdd_roots` 和各 run 的 `test_tdd_root`。两版 `scenario_chunk` 均允许 `null`。 |
| InterfaceBinding | `{boundary_chunk,symbol,definition_chunk,implementation_chunk,project_public?:true}`。`project_public` 是 FSD 写入时可选的项目公开标记，省略时按既有模块接口处理。`DependencyUse` 为 `{consumer_chunk,provider_chunk,symbols,boundary_consumer,boundary_provider}`。 |
| ProjectTestRunner | `--runner-file` 的完整 JSON 对象，必填字段为 `protocol:"ait-test-runner/1"` 和 `file`，可选字段为 `group`、`list`、`session`、`prepare` 和 `timeoutMs`。默认及组合见 [acceptance set](#acceptance-set)。 |
| AcceptancePlan | `{protocol:'spec-evolution/1',version,runs:[{id,testChunkId,command?,argv?:string[],after?:string[],timeoutMs?}]}`。`version` 可为 `current` 或实际活动版本。`command` 与 `argv` 互斥，均省略时使用命令位置参数。`after` 缺省 `[]`，`timeoutMs` 缺省 600000 且为 1..2147483647 的整数。`id` 和 `testChunkId` 取当前必需运行项。 |
| Review | `fsd confirm --review-context` 返回 `{protocol,version,rule_version,request_fingerprint,targets,sources}`。加 `--content-mode model` 使用 `ModelReviewContext`。submission:{protocol:'interface-review/1',mutationId,requestFingerprint,reviewer:{kind,identity},items}。每个item匹配targetChunk/sourceFingerprint，完整 checks/scenarios/anchors 见本页后文。 |
| Migration | version create的baselineFingerprint来自preflight；每层 apply 的 `migration` 只处置本层分析返回的真实旧 `chunks`、`artifacts` 和 `auxiliary_files`。`migration.chunks` 的动作是 `retain`、`replace`、`retire`，均不可用来移除当前有效节点。 |
| 原制品选择/输出 | `includeArtifactPaths` 仅在当前迁移 TDD 选择单个无属主原文件，analyze/apply 使用同一路径和令牌。旧 Node 转换还会按实际讨论范围选取已有绑定的原文件，可在 FSD 和 TDD 的 `migration.artifact_sources` 取得同样的完整字节载体。候选 `artifacts` 与本次交付的 `artifact_sources` 分属不同用途，未选无属主文件不会形成 pending。 |

| 关系 | 规则 |
| --- | --- |
| derives | `/2` 从唯一 PRD 根到唯一顶层 FSD 根。顶层 FSD 讨论取得整份已确认 PRD。原图按该版记录解释。 |
| decomposes | FSD chunk→子FSD根，每份FSD就是模块；递归层数不限。 |
| details | `/2` 从本层直接实现的 FSD 普通具体功能 chunk 到普通 TDD 根。同一职责的 `details` 与 `decomposes` 互斥。同一 FSD 内不同职责可以各自选择。旧图的模块 TEST 到实际测试 TDD 的历史关系沿用原记录。 |
| depends_on | 同父FSD兄弟chunk→chunk；跨子模块依赖提升到共同父FSD的两个边界chunk。类型引用只是依赖原因，不是另一种边。 |

所有关系由结构化graph变更交core校验，PRD/FSD/TDD正文不承载关系声明。`/2` 的 TEST 不作为任何规格业务边的端点。普通根及 TEST 分别从图中的独立绑定投影 `target_file`。测试覆盖及文件所属根单独记录。最终修改粒度是文件。无孤儿、完整上游可达PRD、每模块TEST、TDD单元TEST以及唯一制品属主都由core门禁约束。模块名内部使用下划线，如git_credentials；只有父子模块名字连接用连字符，如ait_core-git_credentials。

普通生成取得目标 TDD 全文，模块验收与文件单测使用各自的 TEST 设计和文件绑定。叶模块、父模块和根模块各按自身对外能力做黑盒验收，从公开调用验证组合行为、接口和失败边界，并保存各自实际执行的结果。根模块的项目公开符号按顶层职责的实际接口登记取源。`child_tests` 与 `unit_targets` 指定执行前置，`subjects` 描述本 TEST 要验证的能力。见 [codegen prepare](#codegen-prepare) 的完整输入。

FSD 和 TDD 提交后，按受理结果及 `version status <version> --inspect` 中仍有的同层待办逐文件再审。普通 `/2` TDD 的根修改和同文件单测可以在本次有效讨论已覆盖时一起结清。修改后出现的实际待办使用最新完整讨论，仍适用的设计可用本次令牌和空差异承接，确有变化时才提交实际的修改。一次只遍历取得的有限待办集合。若又产生未关闭设计待办，先分析实际原因。

### JSON 的完整字段与结果分支

下列类型说明 JSON 的结构；`?` 表示可省略，JSON 中不能写 `undefined`。除类型明确允许 `null` 外，不用 null 代替缺省值；未知字段一律拒绝。可选布尔缺省 false，可选选择数组缺省 []；GraphChanges 的各集合必须显式给出，空变更写 []。版本输入为 `vMAJOR.MINOR`，仅 `acceptance set` 的计划文件允许将 `version` 写为 `current`。规格路径相对当前规格层解析，制品路径相对项目根解析；不能把文件路径当作 chunk ID。以下信息和命令表一起构成 CLI 契约，不需要穿透源码。

```ts
type Layer = 'prd'|'fsd'|'tdd';
type VersionRef = {kind:'baseline'}|{kind:'version';id:string};
type EdgeRel = 'derives'|'decomposes'|'details'|'depends_on';
type Edge = {src:string;dst:string;rel:EdgeRel};
type Issue = {code:string;message:string;chunk_id?:string;file?:string};
type Failure = {ok:false;code:string;error:string;details?:{
  effect:'none'|'rolled_back'|'partial';retryable:boolean;issues:Issue[]
}};
type SourceItem = {
  id:string;file:string;version:string;view:'before'|'current';state:'active'|'retiring';
  hash:string;content:string;roles:('requirement'|'ancestor'|'target'|'dependency'|'test')[];
  origins:string[];projection:'document'|'content'|'public-interface';
  covered_chunks:{id:string;file:string;version:string;hash:string}[];
  continuation?:{origin_id:string;status:'pending-origin'}
};
type PendingOrigin = {
  id:string;status:'pending-origin';version:VersionRef;source_revision:string;
  slice_id:string;root_id:string;file:string;layer:'fsd'|'tdd';document_sha256:string;
  isolation:{kind:'structural'|'dependency';provider_roots:string[]};
  chunks:{id:string;file:string;document_sha256:string;
    range:{id:string;startByte:number;endByte:number;sha256:string}}[];
  artifact:{tdd_root:string;target_file:string}|null;
  caused_by:{base_revision:string;changes_sha256:string;layer:Layer}
};
type OriginEdge = Edge & {origin_id:string;version:VersionRef;source_revision:string};
type PendingScope = {
  root_id:string;file:string;layer:Layer;causes:string[];reason:string;
  targets?:{
    id:string;state:'ready'|'blocked';blocked_by:string[];
    sources:{source_id:string;confirmation_id:string|null;batch_id:string}[]
  }[]
};
type ArtifactBinding = {target_file:string} & (
  | {tdd_root:string;owner_chunk?:never}
  | {owner_chunk:string;tdd_root?:never}
);
type TestRunExecution = {
  select:"file"|{group:string};after?:{test:string;run:string}[];prepare?:string[];timeoutMs?:number
};
type TestBinding = {
  test_chunk:string;kind:'unit'|'module';subjects:string[];child_tests:string[];unit_targets:string[]
} & (
  | {test_tdd_roots:string[];runs:{id:string;test_tdd_root:string;scenario_chunk:string|null;execution?:never}[]}
  | {test_tdd_roots:[];runs:{id:string;test_tdd_root?:never;scenario_chunk:string|null;execution?:TestRunExecution}[]}
);
type InterfaceBinding = {
  boundary_chunk:string;symbol:string;definition_chunk:string;implementation_chunk:string;project_public?:true
};
type DependencyUse = {consumer_chunk:string;provider_chunk:string;symbols:string[];boundary_consumer:string;boundary_provider:string};
type UpstreamChange = {
  batch_id:string;source_id:string;source_revision:string;revision:string;
  target_ids:string[];reasons:string[];before:string|null;after:string|null
};
type EvolutionContext = {
  protocol:'spec-evolution/1';original_request:string;source_revision:string;
  scope:{root_id:string;file:string;layer:Layer};required_decisions:{id:string;before_hash:string}[];
  sources:SourceItem[];relations:Edge[];before_relations:Edge[];pending:PendingScope[];
  bindings:{artifacts:ArtifactBinding[];tests:TestBinding[]};
  before_bindings:{artifacts:ArtifactBinding[];tests:TestBinding[]};
  interfaces:InterfaceBinding[];dependency_uses:DependencyUse[];
  before_interfaces:InterfaceBinding[];before_dependency_uses:DependencyUse[];
  required_test_targets:string[];allowed_new_root:string;
  upstream_changes?:UpstreamChange[];migration?:MigrationContext;pending_origins?:PendingOrigin[]
};
type TextRef = {text_index:number;start_byte:number;end_byte:number};
type WithContentRef<T> = Omit<T,'content'> & {content_ref:TextRef};
type ReferencedContext = Omit<EvolutionContext,'sources'|'upstream_changes'|'migration'> & {
  sources:WithContentRef<SourceItem>[];
  upstream_changes?:(Omit<UpstreamChange,'before'|'after'> & {before_ref:TextRef|null;after_ref:TextRef|null})[];
  migration?:Omit<MigrationContext,'sources'|'artifact_sources'> & {
    sources:WithContentRef<MigrationContext['sources'][number]>[];
    artifact_sources?:WithContentRef<MigrationArtifactSource>[]
  }
};
type ReferencedDiscussion = {
  mode:'discussion-context-references';version:string;layer:Layer;id:string;parent:string|null;
  context_token:string;texts:string[];background_refs:TextRef[];evolution:ReferencedContext
};
type ModelInput = {
  mode:'model-input';text:string;
  sources:{id:string;view:'before'|'current';roles:string[];ranges:[number,number][]}[]
};
type ModelContentRef = number;
type WithModelContentRef<T> = Omit<T,'content'> & {content_ref:ModelContentRef};
type ModelTestArtifact = {target:string;state:'absent'} |
  {target:string;state:'loaded';sha256:string;content_ref:ModelContentRef};
type ModelContext = Omit<EvolutionContext,'sources'|'upstream_changes'|'migration'> & {
  sources:WithModelContentRef<SourceItem>[];
  upstream_changes?:(Omit<UpstreamChange,'before'|'after'> & {
    before_ref:ModelContentRef|null;after_ref:ModelContentRef|null
  })[];
  migration?:Omit<MigrationContext,'sources'|'artifact_sources'> & {
    sources:WithModelContentRef<MigrationContext['sources'][number]>[];
    artifact_sources?:WithModelContentRef<MigrationArtifactSource>[]
  };
  test_artifact?:ModelTestArtifact
};
type ModelDiscussion = {
  mode:'discussion-context-model';version:string;layer:Layer;id:string;parent:string|null;
  context_token:string;model_input:ModelInput;evolution:ModelContext
};
type Placement = {file:string;after_chunk:string|null};
type Decision = {id:string;reason:string} & (
  | {action:'add';content:string;placement:Placement}
  | {action:'modify';before_hash?:string;content:string;placement?:Placement}
);
type NodeInput = {id:string;file:string;layer:Layer;containing_chunk:string|null;
  role:'root'|'responsibility'|'test'};
type GraphChanges = {
  nodes:{set:NodeInput[];remove:string[]};add:Edge[];remove:Edge[];
  artifacts:{set:ArtifactBinding[];remove:string[]};
  tests:{set:TestBinding[];remove:string[]};
  interfaces:{set:InterfaceBinding[];remove:{boundary_chunk:string;symbol:string}[]};
  uses:{set:DependencyUse[];remove:{consumer_chunk:string;provider_chunk:string;symbol:string}[]}
};
type TestInputCorrectionApply = {
  protocol:'spec-evolution/1';kind:'apply';
  testInputCorrection:{inputFile:string;testFile:string;reason:string};
  includeChunkIds?:string[];includeArtifactPaths?:[];
  decisions:[];
  graph:{nodes:{set:[];remove:[]};add:[];remove:[];
    artifacts:{set:[];remove:[]};tests:{set:[];remove:[]};
    interfaces:{set:[];remove:[]};uses:{set:[];remove:[]}}
};
type EvolutionApplied = {
  protocol:'spec-evolution/1';revision:string;
  decisions:{id:string;action:'add'|'modify'}[];
  pending:PendingScope[];staged_deletions:string[];
  migration?:MigrationProgress;pending_origins?:PendingOrigin[]
};
type MigrationDispositions = {
  protocol:'spec-migration/1';
  chunks:{source_id:string;before_hash:string;action:'retain'|'replace'|'retire';target_ids:string[];reason:string}[];
  artifacts:({source_path:string;before_sha256:string;action:'reuse'|'regenerate'|'retire';reason:string}
    & ({target_tdd_root:string|null;target_owner_chunk?:never}
     | {target_owner_chunk:string|null;target_tdd_root?:never}))[];
  auxiliary_files:{path:string;before_sha256:string;action:'keep'|'archive';reason:string}[]
};
type MigrationVersion = {protocol:'spec-migration/1';baseline_fingerprint:string;
  source_profile:'legacy-v019'|'spec-evolution/1';target_profile:'spec-evolution/1';
  source_graph_schema?:'ait-specgraph/1';target_graph_schema?:'ait-specgraph/2'};
type MigrationArtifactSource = {path:string;sha256:string;byte_length:number;mode:number;
  encoding:'utf8'|'base64';content:string;host_commit:string};
type MigrationContext = MigrationVersion & {
  sources:{id:string;file:string;layer:Layer;content:string;hash:string}[];edges:Edge[];
  required_dispositions:{id:string;file:string;layer:Layer;hash:string}[];
  artifacts:{path:string;sha256:string;old_tdd_root:string|null}[];
  artifact_sources?:MigrationArtifactSource[];auxiliary_files:{path:string;sha256:string}[];
  dispositions:MigrationDispositions
};
type MigrationProgress = {
  protocol:'spec-migration/1';baseline_fingerprint:string;pending_source_ids:string[];
  pending_artifacts:string[];pending_auxiliary_files:string[];
  observation:{revision:string;host_commit:string;docs_commit:string;spec_revision:string;config_revision:string};
  artifact_states:({source_path:string;action:'reuse'|'regenerate'|'retire';
    status:'pending'|'verified'|'stale';before_sha256:string;current_sha256:string|null;evidence_id:string|null}
    & ({target_tdd_root:string|null;target_owner_chunk?:never}
     | {target_owner_chunk:string|null;target_tdd_root?:never}))[]
};
type ReviewCriterion = 'D19.01'|'D19.02'|'D19.03'|'D19.04'|'D19.05'|'D19.06'|
  'D19.07'|'D19.08'|'D19.09'|'D19.10'|'D19.11'|'D19.12';
type ScenarioKind = 'success'|'invalid_input'|'state_boundary'|'failure_recovery'|'compatibility';
type ReviewAnchor = {sourceId:string;startLine:number;endLine:number};
type ReviewContext = {
  protocol:'interface-review/1';version:string;rule_version:'D19/1';request_fingerprint:string;
  targets:{target_chunk:string;source_fingerprint:string;criteria:ReviewCriterion[];required_scenario_kinds:ScenarioKind[]}[];
  sources:{source_id:string;chunk_id:string;file:string;hash:string;content:string}[]
};
type ModelReviewContext = Omit<ReviewContext,'sources'> & {
  sources:WithModelContentRef<ReviewContext['sources'][number]>[];
  model_input:ModelInput
};
type ReviewSubmission = {
  protocol:'interface-review/1';mutationId:string;requestFingerprint:string;
  reviewer:{kind:'human'|'model';identity:string};
  items:{targetChunk:string;sourceFingerprint:string;
    checks:{criterion:ReviewCriterion;verdict:'supported'|'not_applicable'|'blocked';rationale:string;anchors:ReviewAnchor[]}[];
    scenarios:{id:string;kind:ScenarioKind;api:string;inputJson:string;expectedResultJson:string;
      continuation:string;basis:ReviewAnchor[]}[]}[]
};
type ReviewStatus = {protocol:'interface-review/1';state:'stale'|'missing'|'blocked'|'pending'|'valid';
  request_fingerprint:string;required_targets:string[];valid_targets:string[];
  issues:{code:string;message:string;severity:'block'|'warning';file?:string;chunk?:string;field?:string;line?:number}[]};
type ProjectTestRunner = {
  protocol:'ait-test-runner/1';file:string[];group?:string[];list?:string[];session?:string[];
  prepare?:Record<string,string[]>;timeoutMs?:number
};
type AcceptanceRun = {id:string;testChunkId:string;command?:string;argv?:string[];after?:string[];timeoutMs?:number};
type AcceptancePlan = {protocol:'spec-evolution/1';version:string;runs:AcceptanceRun[]};
type TestEvidence = {
  evidence_id:string;plan_id:string;test_chunk:string;run_id:string;
  status:'passed'|'failed'|'not_run'|'skipped'|'stale';source_fingerprint:string;
  exit_code:number|null;signal:string|null;reason:string|null;
  started_at:string|null;finished_at:string|null;log_ref:string|null
};
type AcceptanceStatus = {
  protocol:'spec-evolution/1';version:string;plan_fingerprint:string|null;
  required_targets:string[];uncovered_targets:string[];
  required_runs:{id:string;test_chunk:string;test_tdd_root?:string;scenario_chunk:string|null;file?:string;execution?:TestRunExecution}[];
  uncovered_runs:string[];plan:AcceptancePlan|null;evidence:TestEvidence[];complete:boolean
};
```

`sources.content` 是完整正文，`covered_chunks` 说明公共接口投影覆盖的 chunk。PRD 讨论使用全文和原始诉求，`required_decisions` 列出本次讨论涵盖的旧块及其前态摘要。调用方只提交实际变化，`required_decisions` 中其余块沿用原 ID、正文及关系。下层 FSD/TDD/decompose 继承 PRD 的完整原话。`includeChunkIds` 只补充只读依据，analyze 和 apply 使用同一选择。`includeArtifactPaths` 的非空范围见 `tdd create`。`PendingOrigin.chunks.range` 是完整 UTF-8 半开字节区间。`migration` 只在显式迁移 apply 中按当前层提供。

审阅的 mutationId 是调用方保存的普通审阅记录身份，不参与其他命令。requestFingerprint、sourceFingerprint、targetChunk 和 anchors 均取本次公开审阅来源；逐个覆盖要求的判据和场景，不能用一个总“通过”替代。failure_recovery 是既有场景分类；GitCredentialRequest.attempt 是正常凭据回调次数，两者继续保留各自业务含义。

#### 验收结果字段

旧显式计划的 `AcceptanceRun.id` 使用 1–128 个字母、数字、下划线或连字符。`id` 和 `testChunkId` 精确匹配 `required_runs`。`command` 与 `argv` 均省略时使用 `acceptance set` 的命令，`after` 缺省 `[]`，`timeoutMs` 缺省 600000 毫秒且为 1..2147483647 的整数。core 根据覆盖绑定自动加入由单元到模块再到父模块的前置关系，这些子项实际通过并成功保存结果后，才启动本模块的独立 run。旧显式计划中每个进程对应一个 run。按图执行时，一个多项 TEST 的会话共享工具进程，独立报告每个运行项。证据逐项记录实际执行、退出状态及失败或未运行原因。混合模块的 `unit_targets` 与 `child_tests` 共同提供前置，模块自身的 run 需要两组前置均满足该条件。

| 字段 | 含义 |
| --- | --- |
| `ran` | 本次调用是否实际启动至少一个 TEST 运行项。legacy 在没有配置命令时可返回 `ran:false, passed:true, exitCode:null`。 |
| `passed`、`layered.complete` | 新格式下表示当前轮所有 `required_runs` 都有已保存且仍有效的实际通过。使用这两个字段判断整轮，使用 `ran` 观察本次调用是否启动了 TEST。 |
| `exitCode` | 在本次实际启动的 TEST 中，按计划顺序取第一个非零退出码，否则取最后一个实际启动项的退出码。本次没有启动 TEST 时为 `null`，即使整轮已通过。 |
| `layered.required_runs`、`layered.uncovered_runs`、`layered.evidence` | 分别是完整必需项、尚未覆盖的项，以及整轮的逐项证据。最终确认的逐项证据以 `run_id` 按计划顺序返回。前置 TEST 失败、超时或所需准备未通过时，受阻项为 `not_run`，`reason` 记录原因，起止时间和退出码为 `null`。其他就绪分支继续。`not_run`、`skipped` 和 `stale` 无法计入通过。 |
| `evidence_id`、`started_at`、`finished_at` | 同轮沿用的通过项保留原执行身份及起止时间。新实际启动的项带本次执行证据。按 `run_id` 比较前后身份和启动时间可以识别实际补跑项。 |

`TestEvidence` 保留 run 身份、状态、退出码、信号、原因与起止时间。新执行只保留结构化证据，`log_ref` 固定为 `null`。旧记录可能保留原路径。异地取得双仓后，可用 `ait version status <记录所属版本> --inspect` 读取 `acceptance.evidence`。历史结果以原记录的状态和时间为准，原机器控制台文件是否存在不影响读取。历史记录用于查证当时的运行，当前版本仍按自己的确认轮验收。

| 结果中的复合字段 | 完整结构与含义 |
| --- | --- |
| Discussion | `{mode:'discussion-context',version:string,layer:Layer,id:string,parent:string\|null,background:string,context_token:string,evolution?:EvolutionContext}`；新格式 analyze 必有 evolution。 |
| ReferencedDiscussion | 显式 `contentMode:"references"` 的 analyze 返回此分支。`TextRef` 的索引和起止值是非负安全整数，范围取 UTF-8 字节，起点包含、终点排除，且两端位于字符边界。`null` 与零长度范围分别表示缺失一侧和已存在的空正文。 |
| ModelDiscussion / ModelReviewContext | 显式 `model` 讨论或只读接口审阅成功时返回。`ModelContentRef` 是当前响应 `model_input.sources` 的非负安全整数索引，从零开始，范围与原文核验见[模型阅读载体](#模型阅读载体)。原 `context_token` 和 `request_fingerprint` 继续用于各自的提交。 |
| Written | `{mode:'written',layer:Layer,id:string,file:string,chunks:string[],edges:Edge[],phase:VersionPhase,audit?:{skip_context:true,at:string},evolution?:EvolutionApplied}`。 |
| DecomposeWritten | `{mode:'written',src:string,dst:string,rel:'decomposes',file:string,phase:VersionPhase,audit?:{skip_context:true,at:string},evolution?:EvolutionApplied}`；没有 version/id/chunks 字段。 |
| VersionPhase | 新写流程使用 empty、prd-creating、prd-confirm、fsd-creating、fsd-confirm、tdd-creating、tdd-confirm、merged；最终确认是否仍有效由 `confirmation.state` 表达。prd_locked、impl_locked、coding、version-confirmed、recovery-pending 为历史兼容读值。 |
| inspection.confirmation | `{state:'missing'\|'valid'\|'stale'\|'not_applicable',plan_fingerprint:string\|null,current_fingerprint:string\|null,planned_operations:number}`。 |
| inspection.bindings | `{docs_ref:string\|null,docs_commit:string\|null,code_base:string\|null,code_result:string\|null,docs_anchor_resolvable:boolean\|null,host_anchor_resolvable:boolean\|null}`。 |
| inspection.evolution | 可选 `{protocol:'spec-evolution/1',original_request:string\|null,revision:string,pending:PendingScope[],migration?:MigrationProgress,pending_origins?:PendingOrigin[]}`。 |
| inspection.recovery | 旧历史只读 `{state:'none'\|'recorded',phase:'prepared'\|'applying'\|'compensating'\|'recovery_pending'\|null,diagnostic:string\|null}`；新格式固定 none/null/null。 |
| RollbackPreview | `{version,preview:true,scope,paths:string[],fingerprint,issues:{code,message}[],repositories:{name:'docs'\|'host',directory,current_commit:string\|null,target_commit,changed_paths:string[]}[],binding:{docs_commit,code_commit,docs_ref}\|null}`；预览完全不落盘。 |
| RollbackResult | `{kind:'version'\|'artifacts'\|'layer',layer?:Layer,restored_files:string[],invalidated_tdds:string[],invalidated_tests:string[],remote_changed:false}`。 |
| 存储图 SpecGraph | `{version:number,updated:string\|null,specs:{uri,title,type,version,chunk_id,file,metadata:Record<string,unknown>}[],edges:{src,dst,rel,weight:number,metadata:Record<string,unknown>}[]}`；除标注 number/null/Record 的字段外均为 string。query 的 ViewEdge 为 `{src,dst,rel,metadata}`，不含 weight。 |
| GenerationVerification | `{enforcement:"report"\|"block",passed:boolean,findings:object[]}`，逐属主完整字段见 [codegen verify](#codegen-verify)。 |
| GovernanceFinding | `{code:string,message:string,chunkId?:string,file?:string,targetFile?:string,enforcement:'warn'\|'block'}`；Violation 为 `{code,message,chunkId?,file?,enforcement?}`。 |
| capabilities | 八个能力 spec_evolution、structured_graph、layered_acceptance、scoped_revert、failure_details、interface_review、publication_details、legacy_migration 均为 1。`chunk_readiness?:1`、`context_references?:1`、`direct_test_artifacts?:1` 分别表示逐目标就绪、引用正文和直接 TEST 文件属主。`model_input?:1` 表示支持模型阅读载体。`graph_test_execution?:1` 表示支持项目运行器和按图执行。`package_version` 是实际安装包版本。 |
| 有效 policy | `{generation_receipts:{enforcement:'report'\|'block'},target_file_existence:{enforcement:'warn'\|'block'},derives_residue:{enforcement:'warn'\|'block'},artifact_scopes:{prefix:string,parent_suffix:string,enforcement:'warn'\|'block',exempt_paths:string[],exempt_test_splits:string[]}[],capabilities?,migration?}`；损坏配置报错，不返回空策略。 |
| policy.migration | 含适用来源格式、转换目标、基线指纹及阻断原因。完整字段见 [version status](#version-status)。 |

公开来源缺失、损坏、读取失败和配置损坏分别保留 `SOURCE_MISSING`、`SOURCE_INVALID`、`READ_FAILED`、`CONFIG_UNREADABLE` 等实际 code，不视作合法空结果。规格的正常拒绝包括层未开放、`EVOLUTION_REQUIRED`、`EVOLUTION_INVALID`、`CONTEXT_TOKEN_STALE`、`IMPACT_UNRESOLVED`、`GRAPH_CHANGE_INVALID`；FSD 审阅为 `INTERFACE_REVIEW_REQUIRED/INVALID/STALE/BLOCKED`；最终合入要求 `CONFIRMATION_REQUIRED/STALE` 门禁仍有效；验收配置可报 `ACCEPTANCE_PLAN_REQUIRED/INVALID/STALE`。这些是领域错误，CLI 外层失败退出 1；业务校验通过与否仍按各结果表判断。

## 原文件讨论与图投影

只有specgraph query/export原路由增加--include-pending-origins，无顶层origin命令，也没有--origin-id/--origin-resolution。从显式工作版本export响应选择真实origin，将id放在既有--evolution-file JSON；id/file/父锚点仍用原命令参数。模型必须收到整份background和evolution.sources，不能只看图摘要或root名。

| 阶段 | 输入与结果 |
| --- | --- |
| 找来源 | ait specgraph export --version <工作版本> --include-pending-origins；按pending_origins中的真实file/root_id选原文件。 |
| 讨论 | analyze JSON含protocol/kind/originId；fsd/tdd/decompose不再传userRequest。`context_token` 使用本次讨论原值。原来源处置所需的 `before_hash` 取 `required_decisions`，普通现行块修改可省略。 |
| 决定 | 同一命令目标/父/file和context-token，apply JSON含原originId、明确originResolution、完整decisions及graph。`retain` 承接原文件，`modify` 提交实际增改。`delete` 明确退出该旧来源，FSD 父来源关闭后仍须独立处置子来源，TDD 的合法旧绑定可形成待完成的批准退役。`decisions` 只接受增改，无正文增改时为 `[]`。移除现行节点或借原来源处置绕过图门禁的请求整批拒绝。 |
| 生成 | pending阶段不能write/delete；本层全部处置后confirm，才按真实active或approved旧binding准备唯一目标；`/2` 的 TEST 以自己的真实文件绑定交付并验收；旧图沿用原测试 TDD。 |
| 返回与失败 | 已知领域失败保留 details/effect/issues；未知传输仅 ok/code/error 三键。先等待已启动工作结束并核对公开状态；来源缺坏或跨调用已改变时停止，按真实原因重新分析。 |

## 模型阅读载体

先用 `ait version status --capabilities` 取得 `data.capabilities.model_input`。值为 `1` 时，可以在同一套讨论、接口审阅和单文件生成命令中选择 `model`。宿主把返回的 `text` 完整交给模型。每项来源的 `id`、`view`、`roles` 和 `ranges` 供宿主核对正文、用途及前后态。来自不同身份的同文契约仍有各自的来源条目。规格文件和版本可从讨论或审阅来源字段、生成上下文的条目元数据取得。原有 `inline` 和 `references` 按各自载体读取，旧运行时按公开能力选择支持的模式。

`ModelInput.sources` 保存本次来源的顺序。每项 `ranges` 的顺序对应其原文。字节范围可能指回正文不同位置，按返回顺序取片段并拼接即可还原该来源。起点包含，终点排除，二者均为 UTF-8 字符边界。保留 `null` 的缺失一侧。已存在的空正文可用零长度区间表示。生成中的空文件和不存在文件还须通过该制品的 `state` 区分。`content_ref` 等数值索引与正文标注的从一开始的来源编号分别解释。

下列 PowerShell 7 片段沿用[完整调用模板](#完整-powershell-调用模板)中定义的 `Invoke-Ait`、`Write-JsonUtf8` 和 `Get-AitSha256`。把相应例子用于模板中的同一阶段。`$DraftRoot` 是项目中受管目录之外的已有草稿目录。每个片段把完整正文保存到指定文件，宿主可读取完整文件送给模型。

~~~powershell
function Read-AitModelSource($ModelInput, $SourceIndex) {
    if ($ModelInput.mode -cne 'model-input' -or $ModelInput.text -isnot [string] -or
        ($SourceIndex -isnot [int] -and $SourceIndex -isnot [long]) -or
        $SourceIndex -lt 0 -or $SourceIndex -ge $ModelInput.sources.Count) {
        throw '模型正文或来源索引无效'
    }
    $source = $ModelInput.sources[[int]$SourceIndex]
    $utf8 = [Text.UTF8Encoding]::new($false, $true)
    $bytes = $utf8.GetBytes($ModelInput.text)
    $pieces = foreach ($range in $source.ranges) {
        if ($range.Count -ne 2 -or
            ($range[0] -isnot [int] -and $range[0] -isnot [long]) -or
            ($range[1] -isnot [int] -and $range[1] -isnot [long]) -or
            $range[0] -lt 0 -or $range[0] -gt $range[1] -or $range[1] -gt $bytes.Length) {
            throw '来源字节区间无效'
        }
        $start = [int]$range[0]
        $end = [int]$range[1]
        foreach ($offset in @($start, $end)) {
            if ($offset -lt $bytes.Length -and ($bytes[$offset] -band 0xc0) -eq 0x80) {
                throw '区间端点不在 UTF-8 字符边界'
            }
        }
        $utf8.GetString($bytes, $start, $end - $start)
    }
    return ($pieces -join '')
}

function Write-AitModelText($ModelInput, [string]$Path) {
    if ($ModelInput.mode -cne 'model-input' -or $ModelInput.text -isnot [string]) {
        throw '缺少完整模型正文'
    }
    [IO.File]::WriteAllText([IO.Path]::GetFullPath($Path), $ModelInput.text, [Text.UTF8Encoding]::new($false, $true))
}
~~~

### 从规格讨论的 JSON 取得模型正文

在 `version create` 成功后使用本例。`$PrdRoot` 为 `baseline-summary --scope prd --format json` 返回的唯一 PRD 根，空项目使用拟建根。`$UserRequest` 为完整的原始诉求。FSD/TDD 及 `fsd decompose` 沿用相同的 analyze 字段和各自公开锚点，省略 `userRequest`。缺必需来源或现行测试制品不可读时，按外层 `code` 和 `details.issues` 处理，修正问题后重新取得完整讨论。

~~~powershell
$policy = Invoke-Ait @('version', 'status', '--capabilities')
if ($policy.capabilities.model_input -ne 1) { throw '当前安装未报告模型阅读能力' }
$analysis = Join-Path $DraftRoot 'prd-model-analyze.json'
Write-JsonUtf8 @{
    protocol='spec-evolution/1'; kind='analyze'; contentMode='model'; userRequest=$UserRequest
} $analysis
$discussion = Invoke-Ait @('prd', 'create', $PrdRoot, '--evolution-file', $analysis)
if ($discussion.mode -cne 'discussion-context-model' -or $discussion.id -cne $PrdRoot) {
    throw '缺少所选 PRD 的模型讨论'
}
$prdSource = $discussion.evolution.sources | Where-Object {
    $_.id -ceq $PrdRoot -and $_.view -ceq 'current' -and $_.projection -ceq 'document'
} | Select-Object -First 1
if ($null -ne $prdSource) {
    $currentPrd = Read-AitModelSource $discussion.model_input $prdSource.content_ref
}
Write-AitModelText $discussion.model_input (Join-Path $DraftRoot 'prd-model.md')
~~~

模型读取 `prd-model.md` 后，宿主可用上一步的 `$discussion.context_token` 将实际决定提交到同一根和文件。apply 草稿仍用原 `userRequest`、`decisions` 和 `graph`，省略 `contentMode`。已有正文字段或图没有实际变化时提交相应空差异。实际提交可沿用 `Invoke-Ait @('prd','create',$PrdRoot,'--evolution-file',$ProposalFile,'--context-token',$discussion.context_token)`，其中 `$ProposalFile` 是根据本次讨论生成的 apply 草稿路径。

### 从只读审阅的 JSON 取得模型正文

本例在 FSD 设计及本层待办处置完成后、提交审阅前运行，使用前面已核对的 `model_input` 能力。审阅定位的行号按还原后的每份来源从一开始计算。如果审阅的来源或指纹过期，重新读取上下文并审阅当前来源。

~~~powershell
$review = Invoke-Ait @('fsd', 'confirm', '--review-context', '--content-mode', 'model')
$utf8 = [Text.UTF8Encoding]::new($false, $true)
foreach ($source in $review.sources) {
    $text = Read-AitModelSource $review.model_input $source.content_ref
    if ((Get-AitSha256 ($utf8.GetBytes($text))) -cne $source.hash) {
        throw "审阅来源摘要不符 $($source.source_id)"
    }
}
Write-AitModelText $review.model_input (Join-Path $DraftRoot 'fsd-review-model.md')
~~~

完成逐项目标、判据和场景的审阅后，将 `$review.request_fingerprint` 原样放入 `review.json` 的 `requestFingerprint`，用原 `source_id` 和逐源行号填 `anchors`、`basis`，再运行 `ait fsd confirm --review-file review.json`。此提交使用普通审阅结构。此前只读调用没有冻结 FSD 或登记审阅结论。

### 从生成指针读取模型正文并登记回执

在本次活动版本的 `tdd confirm` 成功后运行。`$tddConfirmed` 是该步骤的 `data`，同版图提供三类真实文件属主，下面从图选本次需要生成的一个文件。已有文件、空文件和新文件按核验后的目标状态处理。

~~~powershell
$Version = $tddConfirmed.version
$ownerGraph = Invoke-Ait @('specgraph', 'export', '--version', $Version)
$owners = @($ownerGraph.specs | Where-Object { $_.metadata.artifact_binding.owner -ceq $_.chunk_id })
$owners | Select-Object chunk_id,type,file,@{Name='target';Expression={$_.metadata.artifact_binding.target}}
$ownerId = Read-Host '选择这次要生成的文件属主 ID'
$selected = @($owners | Where-Object { $_.chunk_id -ceq $ownerId })
if ($selected.Count -ne 1) { throw '请选择同版图中的唯一文件属主' }
$delivery = Invoke-Ait @('codegen', 'prepare', $selected[0].chunk_id, '--version', $Version, '--content-mode', 'model')
$actualOwner = if ($delivery.owner_chunk_id) { $delivery.owner_chunk_id } else { $delivery.tdd_root }
if ($delivery.version -cne $Version -or $actualOwner -cne $selected[0].chunk_id -or
    $delivery.target_file -cne $selected[0].metadata.artifact_binding.target) {
    throw '交付的版本、属主或文件不符'
}
$utf8 = [Text.UTF8Encoding]::new($false, $true)
$raw = [IO.File]::ReadAllBytes($delivery.bundle_path)
if ($raw.Length -ne $delivery.bytes -or (Get-AitSha256 $raw) -cne $delivery.sha256) {
    throw '实际交付文件与指针的字节数或摘要不符'
}
$model = ConvertFrom-Json -InputObject ($utf8.GetString($raw))
if ($model.sources[0].id -cne 'Generation context') { throw '缺少生成上下文来源' }
$context = ConvertFrom-Json -InputObject (Read-AitModelSource $model 0)
$target = @($context.artifacts | Where-Object { $_.target_file -ceq $delivery.target_file })
if ($context.version.id -cne $Version -or $context.target -cne $delivery.target_file -or
    $target.Count -ne 1 -or $target[0].state -cnotin @('loaded', 'absent')) {
    throw '生成上下文中的目标不符或不可读'
}
foreach ($item in $context.items) {
    $index = $item.sourceNumber - 1
    $bytes = $utf8.GetBytes((Read-AitModelSource $model $index))
    if ($model.sources[$index].id -cne $item.id -or $bytes.Length -ne $item.textBytes -or
        (Get-AitSha256 $bytes) -cne $item.textSha256) { throw '规格来源字节不符' }
}
foreach ($artifact in $context.artifacts) {
    $index = $artifact.sourceNumber - 1
    if ($model.sources[$index].id -cne $artifact.id) { throw '制品来源身份不符' }
    if ($artifact.state -ceq 'loaded') {
        $bytes = $utf8.GetBytes((Read-AitModelSource $model $index))
        if ($bytes.Length -ne $artifact.bytes -or (Get-AitSha256 $bytes) -cne $artifact.sha256) {
            throw '制品原字节与交付摘要不符'
        }
    } elseif ($artifact.state -cne 'absent' -or $artifact.bytes -ne 0 -or
        $null -ne $artifact.sha256 -or $model.sources[$index].ranges.Count -ne 0) {
        throw '制品状态无法核实'
    }
}
Write-AitModelText $model (Join-Path $DraftRoot 'generation-model.md')
$null = Read-Host "完整读取 generation-model.md 并完成唯一制品 $($delivery.target_file) 后按 Enter"
$receipt = Invoke-Ait @('codegen', 'receipt', '--generation-token', $delivery.generation_token)
if ($receipt.target_file -cne $delivery.target_file -or $receipt.bundle_sha256 -cne $delivery.sha256) {
    throw '回执与实际交付不符'
}
$verification = Invoke-Ait @('codegen', 'verify', '--version', $Version)
$verification.findings | Select-Object owner_chunk_id,tdd_root,target_file,code,message
~~~

整版核验仍须检查 `passed`、`enforcement` 和全部 `findings`。CLI 指针的长度和摘要覆盖实际 UTF-8 JSON 文件，Node 内存结果把同一结构放在 `model_input`。再次准备成功会替换前次令牌。已批准的退役仍在 prepare 和 receipt 都传 `--artifact-action delete`，只处理该次交付的 `target_file`，并核对退役原字节和实际缺失状态。

## 完整 PowerShell 调用模板

这段 PowerShell 7 脚本只通过 CLI 调用 AIT。规划和生成由调用方的人或模型完成；core 不提供模型 API。脚本在取得本次完整上下文、审阅和交付后暂停，待真实草稿或制品完成才继续，不能直接把注释当作已执行。调用方提供 `Version`、`PrdRoot` 和原始 `UserRequest`。首次配置共享运行器时提供 `RunnerFile`，按图模式的后续版本沿用共享配置并省略该参数。使用旧显式模式时提供项目实际的 `AcceptanceCommand`。所有草稿JSON放在宿主草稿目录，避开project-docs。先完整读取每次公开context，再填写本层完整Proposal文件；fsd-tasks.json/tdd-tasks.json是调用方任务清单，不是AIT元数据或新命令。每个 task 包含 `id`、`proposalFile`，可选 `parent`、`file` 和实际只读补充来源 `includeChunkIds`。子模块使用 `parentSplit` 与 `childRootId`。原来源任务还使用真实 `originId`，Proposal 回传同一身份与 `originResolution`。清单覆盖真实 pending。

~~~powershell
param(
    [Parameter(Mandatory)][string]$Version,
    [Parameter(Mandatory)][string]$PrdRoot,
    [Parameter(Mandatory)][string]$UserRequest,
    [string]$AcceptanceCommand,
    [string]$RunnerFile,
    [string]$DraftRoot='.cli-drafts'
)
function Invoke-Ait([string[]]$CliArgs) {
    $stdout = & ait @CliArgs
    $exit = $LASTEXITCODE
    if ($exit -ne 0) { throw ($stdout -join [Environment]::NewLine) }
    $result = ($stdout -join [Environment]::NewLine) | ConvertFrom-Json
    if (-not $result.ok) { throw $result.error }
    return $result.data
}
function Write-JsonUtf8($Value,[string]$File) {
    [IO.File]::WriteAllText([IO.Path]::GetFullPath($File),($Value | ConvertTo-Json -Depth 100),[Text.UTF8Encoding]::new($false))
}
function Read-AitTextRef([string[]]$Texts, $Ref) {
    foreach ($name in @("text_index", "start_byte", "end_byte")) {
        if ($Ref.$name -isnot [long] -and $Ref.$name -isnot [int]) { throw "引用字段须为整数" }
        if ($Ref.$name -lt 0 -or $Ref.$name -gt 9007199254740991) { throw "引用字段超出安全范围" }
    }
    if ($Ref.text_index -ge $Texts.Length) { throw "正文索引越界" }
    $utf8 = [Text.UTF8Encoding]::new($false, $true)
    $bytes = $utf8.GetBytes($Texts[[int]$Ref.text_index])
    if ($Ref.start_byte -gt $Ref.end_byte -or $Ref.end_byte -gt $bytes.Length) { throw "正文范围越界" }
    $start = [int]$Ref.start_byte
    $end = [int]$Ref.end_byte
    foreach ($offset in @($start, $end)) {
        if ($offset -lt $bytes.Length -and ($bytes[$offset] -band 0xc0) -eq 0x80) {
            throw "引用端点不在 UTF-8 字符边界"
        }
    }
    return $utf8.GetString($bytes, $start, $end - $start)
}
function Get-AitSha256([byte[]]$Bytes) {
    $sha256 = [Security.Cryptography.SHA256]::Create()
    try { return [BitConverter]::ToString($sha256.ComputeHash($Bytes)).Replace('-', '').ToLowerInvariant() }
    finally { $sha256.Dispose() }
}
function Read-AitGenerationBundle($Delivery, [string]$TestedFile = '', $TestCoverage = $null, [bool]$GraphRunner = $false) {
    [byte[]]$raw = [IO.File]::ReadAllBytes($Delivery.bundle_path)
    $sha256 = Get-AitSha256 $raw
    if ($raw.Length -ne $Delivery.bytes -or $sha256 -cne $Delivery.sha256) { throw '交付指针与实际文件字节不符' }
    $utf8 = [Text.UTF8Encoding]::new($false, $true)
    $json = [System.Text.Json.JsonDocument]::Parse($utf8.GetString($raw), [System.Text.Json.JsonDocumentOptions]::new())
    try {
        $root = $json.RootElement
        $textArray = $root.GetProperty('texts')
        $referenceArray = $root.GetProperty('content_refs')
        if ($root.GetProperty('mode').GetString() -cne 'generation-content-references' -or
            $textArray.ValueKind -ne [System.Text.Json.JsonValueKind]::Array -or
            $referenceArray.ValueKind -ne [System.Text.Json.JsonValueKind]::Array) {
            throw '交付的正文引用结构不完整'
        }
        [string[]]$texts = @(foreach ($text in $textArray.EnumerateArray()) {
            if ($text.ValueKind -ne [System.Text.Json.JsonValueKind]::String) { throw '正文表只允许字符串' }
            $text.GetString()
        })
        $referenceJson = $referenceArray.GetRawText()
    } finally { $json.Dispose() }
    $refs = @(ConvertFrom-Json -InputObject $referenceJson)
    $parts = @($refs | ForEach-Object { Read-AitTextRef $texts $_ })
    if ($parts.Count -lt 3 -or $parts[0] -cne "# AIT source bundle`n`n") { throw '缺少交付来源头' }
    $sourceHeader = ConvertFrom-Json -InputObject $parts[1]
    if ($sourceHeader.fingerprint -isnot [string] -or $sourceHeader.fingerprint -cnotmatch '\A[0-9a-f]{64}\z' -or
        $sourceHeader.edges -isnot [array]) { throw '来源摘要或图边声明不完整' }
    $i = 2
    while ($i -lt $parts.Count) {
        $source = [regex]::Match($parts[$i], '\A\n## Source (?<id>[0-9a-f]{64})\n(?<json>\{[^\n]*\})\n\n\z')
        if (-not $source.Success) { break }
        $sourceMeta = $source.Groups['json'].Value | ConvertFrom-Json
        $sourceEnd = "`n`n<!-- end-source:$($source.Groups['id'].Value) -->`n"
        if ($i + 2 -ge $parts.Count -or $parts[$i+2] -cne $sourceEnd -or
            $utf8.GetByteCount($parts[$i+1]) -ne $sourceMeta.textBytes -or
            (Get-AitSha256 ($utf8.GetBytes($parts[$i+1]))) -cne $sourceMeta.textSha256) { throw '来源正文与边界不符' }
        $i += 3
    }
    $hasTestExecution = $Delivery.artifact_action -cne 'delete' -and $Delivery.owner_kind -cin @('fsd-test', 'tdd-test') -and
        @($TestCoverage.requiredRuns | Where-Object { $null -ne $_.execution }).Count -gt 0
    $hasGroups = $false
    if ($hasTestExecution) {
        if ($i + 1 -ge $parts.Count -or $parts[$i] -cne "`n`n## Current TEST execution`n`n" -or
            $parts[$i+1] -cnotmatch '\A\{[^\r\n]*\}\z') { throw '缺少同版图声明的 TEST 执行段' }
        $execution = ConvertFrom-Json -InputObject $parts[$i+1]
        $i += 2
        if ($execution.owner -cne $Delivery.owner_chunk_id -or $execution.owner -cne $TestCoverage.test -or
            $execution.target_file -cne $Delivery.target_file -or $execution.selections -isnot [array] -or
            (ConvertTo-Json -Compress -InputObject $execution.childTests) -cne (ConvertTo-Json -Compress -InputObject $TestCoverage.childTests) -or
            (ConvertTo-Json -Compress -InputObject $execution.unitTargets) -cne (ConvertTo-Json -Compress -InputObject $TestCoverage.unitTargets)) {
            throw 'TEST 执行段与同版覆盖或目标不符'
        }
        $seenRuns = [Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
        foreach ($selection in $execution.selections) {
            if ($selection.requiredRuns -isnot [array] -or $selection.requiredRuns.Count -eq 0) { throw 'TEST 选择缺少运行项' }
            $selector = ConvertTo-Json -Compress -InputObject $selection.select
            foreach ($run in $selection.requiredRuns) {
                $declared = @($TestCoverage.requiredRuns | Where-Object { $_.id -ceq $run.id })
                if ($run.id -isnot [string] -or $declared.Count -ne 1 -or $null -eq $declared[0].execution -or
                    -not $seenRuns.Add($run.id) -or $run.scenario -cne $declared[0].scenario -or
                    $selector -cne (ConvertTo-Json -Compress -InputObject $declared[0].execution.select)) {
                    throw 'TEST 运行身份、场景或文件/组选择与同版图不符'
                }
            }
            if ($selection.select -cne 'file') { $hasGroups = $true }
        }
        if ($seenRuns.Count -ne $TestCoverage.requiredRuns.Count) { throw 'TEST 执行段缺少必需运行项' }
    }
    $kinds = if ($TestedFile) { @('tested', 'target') } else { @('target') }
    foreach ($kind in $kinds) {
        if ($i -ge $parts.Count) { throw '交付缺少制品段' }
        $prefix = "`n`n## Current $kind artifact`n`n"
        if (-not $parts[$i].StartsWith($prefix, [StringComparison]::Ordinal)) { throw '制品段顺序不符' }
        $observed = $parts[$i].Substring($prefix.Length) | ConvertFrom-Json
        $i++
        $actualPath = if ($kind -ceq 'tested') { $observed.tested_file } else { $observed.target_file }
        $expectedPath = if ($kind -ceq 'tested') { $TestedFile } else { $Delivery.target_file }
        if ($actualPath -isnot [string] -or $actualPath -cne $expectedPath -or
            $observed.state -cnotin @('loaded', 'absent') -or
            ($observed.bytes -isnot [int] -and $observed.bytes -isnot [long])) {
            throw '制品路径不符或不可读'
        }
        if ($observed.state -ceq 'loaded') {
            if ($i + 1 -ge $parts.Count -or $parts[$i] -cne "`n### Exact current $kind content`n`n" -or
                $utf8.GetByteCount($parts[$i+1]) -ne $observed.bytes -or
                (Get-AitSha256 ($utf8.GetBytes($parts[$i+1]))) -cne $observed.sha256) { throw '制品现状原字节与摘要不符' }
            $i += 2
        } elseif ($observed.bytes -ne 0 -or $null -ne $observed.sha256) {
            throw '不存在的制品包含字节或摘要'
        }
    }
    if ($hasTestExecution -and $GraphRunner) {
        if ($i -ge $parts.Count) { throw '缺少项目运行器选择段' }
        $runnerSection = [regex]::Match($parts[$i], '\A\n\n## Current TEST runner selection\n\n(?<json>\{[^\r\n]*\})\n\z')
        if (-not $runnerSection.Success) { throw '项目运行器选择段边界不符' }
        $entries = @(
            if ($TestCoverage.requiredRuns.Count -gt 1) { 'session' }
            elseif ($hasGroups) { 'group' }
            else { 'file' }
            if ($hasGroups) { 'list' }
        )
        $fields = @('protocol', 'timeoutMs') + $entries
        $runnerDocument = [System.Text.Json.JsonDocument]::Parse($runnerSection.Groups['json'].Value,
            [System.Text.Json.JsonDocumentOptions]::new())
        try {
            $runner = $runnerDocument.RootElement
            $names = @($runner.EnumerateObject() | ForEach-Object { $_.Name })
            if ($names.Count -ne $fields.Count -or @($names | Where-Object { $_ -cnotin $fields }).Count) {
                throw '运行器字段与本 TEST 选择不符'
            }
            if ($runner.GetProperty('protocol').GetString() -cne 'ait-test-runner/1' -or
                $runner.GetProperty('timeoutMs').GetInt32() -lt 1) { throw '运行器协议或超时不符' }
            foreach ($entry in $entries) {
                $argv = @(foreach ($argument in $runner.GetProperty($entry).EnumerateArray()) {
                    if ($argument.ValueKind -ne [System.Text.Json.JsonValueKind]::String) { throw '运行器参数须为字符串' }
                    $argument.GetString()
                })
                if ('{file}' -cnotin $argv) { throw '运行器缺少绑定文件参数' }
                $groupArg = '{group}' -cin $argv -or '{groupPattern}' -cin $argv
                if ($entry -ceq 'group' -and -not $groupArg) { throw '运行器缺少组参数' }
                if (($entry -cne 'group' -and $groupArg) -or
                    ($entry -cin @('list', 'session') -and '{runId}' -cin $argv)) {
                    throw '运行器命令含当前入口不支持的占位符'
                }
            }
        } finally { $runnerDocument.Dispose() }
        $i++
    }
    if ($i -ne $parts.Count) { throw '交付末尾有无法匹配的正文段' }
    if ($Delivery.artifact_action -ceq 'delete' -and
        ($observed.state -cne 'loaded' -or $observed.sha256 -cne $Delivery.before_artifact_sha256)) {
        throw '退役目标与指针记录的前态不符'
    }
    return ($parts -join '')
}
function Get-AitTestedFile($Delivery, [object[]]$Nodes, $Owner) {
    if ($Delivery.owner_kind -cne 'tdd-test' -or $Delivery.artifact_action -ceq 'delete') { return '' }
    $testedRoot = @($Nodes | Where-Object { $_.chunk_id -ceq $Owner.metadata.containingChunk -and
        $_.type -ceq 'tdd' -and $_.metadata.role -ceq 'root' -and $_.metadata.artifact_binding.owner -ceq $_.chunk_id })
    if ($testedRoot.Count -ne 1 -or -not $testedRoot[0].metadata.artifact_binding.target) {
        throw '同版图缺少单测的被测普通文件绑定'
    }
    return $testedRoot[0].metadata.artifact_binding.target
}
function New-EmptyGraphChanges {
    return @{
        nodes=@{set=@();remove=@()}; add=@(); remove=@()
        artifacts=@{set=@();remove=@()}; tests=@{set=@();remove=@()}
        interfaces=@{set=@();remove=@()}; uses=@{set=@();remove=@()}
    }
}
function Apply-Spec([string[]]$BaseArgs,[string]$ProposalFile,[bool]$Prd=$false,[string]$OriginId="",[string[]]$IncludeChunkIds=@()) {
    $analyze=@{protocol='spec-evolution/1';kind='analyze'}
    if ($Prd) { $analyze.userRequest=$UserRequest; if ($OriginId) { throw "PRD禁止originId" } }
    elseif ($OriginId) { $analyze.originId=$OriginId }
    if ($IncludeChunkIds.Count) { $analyze.includeChunkIds=$IncludeChunkIds }
    $inputFile=Join-Path $DraftRoot 'analyze.json'
    Write-JsonUtf8 $analyze $inputFile
    $context=Invoke-Ait ($BaseArgs+@('--evolution-file',$inputFile))
    if ($context.mode -cne 'discussion-context' -or $null -eq $context.evolution) { throw '缺少完整演进上下文' }
    Write-JsonUtf8 $context (Join-Path $DraftRoot 'current-context.json')
    Write-Host ($context | ConvertTo-Json -Depth 100)
    # 完整读取本次 background、sources 及下层讨论的 upstream_changes，只为实际增改编写决定。
    $null=Read-Host "完成本次完整 apply 草稿 $ProposalFile 后按 Enter"
    if (-not (Test-Path -LiteralPath $ProposalFile)) { throw "缺少完整apply草稿：$ProposalFile" }
    $proposal=Get-Content -LiteralPath $ProposalFile -Raw -Encoding utf8 | ConvertFrom-Json
    if ($proposal.protocol -ne 'spec-evolution/1' -or $proposal.kind -ne 'apply') { throw '草稿不是完整apply分支' }
    if ($Prd -and $proposal.userRequest -cne $UserRequest) { throw 'PRD原诉求不一致' }
    if ($OriginId -and ($proposal.originId -cne $OriginId -or $proposal.originResolution.action -notin @('retain','modify','delete'))) { throw '原来源身份或明确决定缺失' }
    if (-not $OriginId -and ($proposal.originId -or $proposal.originResolution)) { throw 'current请求禁止原来源决定' }
    return Invoke-Ait ($BaseArgs+@('--evolution-file',$ProposalFile,'--context-token',$context.context_token))
}
function Review-CurrentPending([string]$Layer) {
    $initial=Invoke-Ait @('version','status',$Version,'--inspect')
    if ($null -eq $initial.evolution) { throw '缺少完整演进待办' }
    $work=@($initial.evolution.pending | Where-Object { $_.layer -eq $Layer } | Group-Object file | ForEach-Object { $_.Group[0] })
    $index=0
    # 只遍历仍有实际待办的文件，为每个待办文件取得新的完整讨论。
    foreach ($pending in $work) {
        $latest=Invoke-Ait @('version','status',$Version,'--inspect')
        if (-not @($latest.evolution.pending | Where-Object { $_.layer -eq $Layer -and $_.file -ceq $pending.file }).Count) { continue }
        $current=Invoke-Ait @('specgraph','query',$pending.root_id,'--version',$Version)
        if (-not $current.found) { throw '原来源须先以originId明确处置，不能伪装新增' }
        $proposalFile=Join-Path $DraftRoot "$Layer-pending-$index-apply.json"
        $null=Apply-Spec @($Layer,'create',$pending.root_id,'--file',$pending.file) $proposalFile
        $index++
    }
    $final=Invoke-Ait @('version','status',$Version,'--inspect')
    if (@($final.evolution.pending | Where-Object { $_.layer -eq $Layer }).Count -or @($final.pending_origins | Where-Object { $_.layer -eq $Layer }).Count) {
        throw '本层仍有真实待办，先分析设计；不自动循环或revert'
    }
}
function Confirm-Current([string]$Version) {
    $result=Invoke-Ait @('version','confirm',$Version)
    $acceptance=$result.acceptance
    $expectedExitCode = if ($acceptance.ran) { 0 } else { $null }
    if (-not $result.passed -or -not $acceptance.passed -or
        $acceptance.exitCode -ne $expectedExitCode -or $acceptance.layered.complete -ne $true) {
        throw '最终确认未完整通过'
    }
    return $result
}
if ($RunnerFile -and $AcceptanceCommand) { throw '请只选择共享运行器或旧显式命令' }
New-Item -ItemType Directory -Force -Path $DraftRoot | Out-Null
$null=Invoke-Ait @('init')
$policy=Invoke-Ait @('version','status','--capabilities')
$capabilityValues=@(
    $policy.capabilities.spec_evolution,$policy.capabilities.structured_graph,
    $policy.capabilities.layered_acceptance,$policy.capabilities.scoped_revert,
    $policy.capabilities.failure_details,$policy.capabilities.interface_review,
    $policy.capabilities.publication_details,$policy.capabilities.legacy_migration
)
if ($null -eq $policy.capabilities -or @($capabilityValues | Where-Object { $_ -ne 1 }).Count) { throw '安装包缺少所需公开能力' }
if ($policy.capabilities.context_references -ne 1) { throw '交付示例需要正文引用能力' }
$opened=Invoke-Ait @('version','create',$Version)
if (-not $AcceptanceCommand) {
    if ($policy.capabilities.graph_test_execution -ne 1 -or $opened.graph_schema -cne 'ait-specgraph/2') {
        throw '项目运行器需要支持按图执行并采用 /2 的活动版本'
    }
    if ($RunnerFile) { $null=Invoke-Ait @('acceptance','set','--runner-file',$RunnerFile) }
}
$openingGraph=Invoke-Ait @('specgraph','export','--version',$opened.version,'--include-pending-origins')
Write-JsonUtf8 $openingGraph (Join-Path $DraftRoot 'opening-graph.json')
$prd=Apply-Spec @('prd','create',$PrdRoot) (Join-Path $DraftRoot 'prd-apply.json') $true
$prdConfirmed=Invoke-Ait @('prd','confirm')
Write-JsonUtf8 $prdConfirmed (Join-Path $DraftRoot 'prd-confirmed.json')
$null=Read-Host '根据 PRD 确认批次和 version status --inspect 的真实待办填写 fsd-tasks.json 后按 Enter'
$fsdTasks=Get-Content (Join-Path $DraftRoot 'fsd-tasks.json') -Raw -Encoding utf8 | ConvertFrom-Json
foreach ($task in $fsdTasks) {
    if ($task.parentSplit) { $stageArgs=@('fsd','decompose',$task.parentSplit,$task.childRootId) }
    else { $stageArgs=@('fsd','create',$task.id); if ($task.parent) { $stageArgs+=@('--parent',$task.parent) } }
    if ($task.file) { $stageArgs+=@('--file',$task.file) }
    $null=Apply-Spec $stageArgs $task.proposalFile $false $task.originId $task.includeChunkIds
}
$null=Review-CurrentPending 'fsd'
$review=Invoke-Ait @('fsd','confirm','--review-context')
Write-JsonUtf8 $review (Join-Path $DraftRoot 'review-context.json')
# 人或模型完整读取所有 sources，按 targets 的真实判据/scenario/anchors 完成审阅。
$null=Read-Host '完成 review.json（mutationId 仅普通审阅记录 ID）后按 Enter'
$fsdConfirmed=Invoke-Ait @('fsd','confirm','--review-file',(Join-Path $DraftRoot 'review.json'))
Write-JsonUtf8 $fsdConfirmed (Join-Path $DraftRoot 'fsd-confirmed.json')
$null=Read-Host '根据 FSD 确认批次和 version status --inspect 的真实待办填写 tdd-tasks.json 后按 Enter'
$tddTasks=@(Get-Content (Join-Path $DraftRoot 'tdd-tasks.json') -Raw -Encoding utf8 | ConvertFrom-Json)
foreach ($task in $tddTasks) {
    $stageArgs=@('tdd','create',$task.id)
    if ($task.parent) { $stageArgs+=@('--parent',$task.parent) }
    if ($task.file) { $stageArgs+=@('--file',$task.file) }
    $accepted=Apply-Spec $stageArgs $task.proposalFile $false $task.originId $task.includeChunkIds
    $accepted.evolution.pending | Where-Object { $_.layer -ceq 'tdd' -and $_.file -ceq $accepted.file } |
        Select-Object root_id,file,causes,reason | Write-Host
}
$null=Review-CurrentPending 'tdd'
$tddConfirmed=Invoke-Ait @('tdd','confirm')
Write-JsonUtf8 $tddConfirmed (Join-Path $DraftRoot 'tdd-confirmed.json')
if ($tddConfirmed.version -cne $Version) { throw 'TDD 确认与本次工作版本不符' }
$generationGraph=Invoke-Ait @('specgraph','export','--version',$Version)
$artifactOwners=@($generationGraph.specs | Where-Object { $_.metadata.artifact_binding.owner -ceq $_.chunk_id })
Write-JsonUtf8 $artifactOwners (Join-Path $DraftRoot 'artifact-owners.json')
$generationStatus=Invoke-Ait @('codegen','verify','--version',$Version)
Write-JsonUtf8 $generationStatus (Join-Path $DraftRoot 'generation-findings.json')
$null=Read-Host '按 artifact-owners.json 中的真实属主和回执发现填写 delivery-tasks.json 后按 Enter'
$deliveryTasks=Get-Content (Join-Path $DraftRoot 'delivery-tasks.json') -Raw -Encoding utf8 | ConvertFrom-Json
foreach ($task in $deliveryTasks) {
    $prepareArgs=@('codegen','prepare',$task.id,'--version',$Version,'--content-mode','references')
    $deleting = $task.artifactAction -ceq 'delete'
    if ($deleting) { $prepareArgs+=@('--artifact-action','delete') }
    $delivery=Invoke-Ait $prepareArgs
    $reportedId=if ($delivery.owner_chunk_id) { $delivery.owner_chunk_id } else { $delivery.tdd_root }
    if ($reportedId -cne $task.id -or $delivery.version -cne $Version -or
        ($delivery.artifact_action -ceq 'delete') -ne $deleting) { throw '交付属主、版本或动作不符' }
    $testedFile = ''
    $testCoverage = $null
    if (-not $deleting) {
        $selected = @($artifactOwners | Where-Object { $_.chunk_id -ceq $task.id })
        if ($selected.Count -ne 1 -or $selected[0].metadata.artifact_binding.target -cne $delivery.target_file) {
            throw '交付目标与同版图的文件绑定不符'
        }
        $boundOwner = $selected[0]
        if ($opened.graph_schema -ceq 'ait-specgraph/2') {
            $kind = if ($boundOwner.metadata.role -ceq 'root') { 'tdd-root' } else { "$($boundOwner.type)-test" }
            if ($delivery.owner_file -cne $boundOwner.file -or $delivery.owner_kind -cne $kind) {
                throw '交付属主规格或类别与同版图不符'
            }
        }
        $testedFile = Get-AitTestedFile $delivery $generationGraph.specs $boundOwner
        $testCoverage = $boundOwner.metadata.test_coverage
    }
    $bundle = Read-AitGenerationBundle $delivery $testedFile $testCoverage (-not $AcceptanceCommand)
    Write-Host $bundle
    # 完整正文必须进入本次人/模型上下文；只生成/删除 delivery.target_file。
    # 此阶段不运行 npm/Vitest/构建/临时测试；所有 TEST 随后由 AIT acceptance 执行。
    $null=Read-Host "完整读取 bundle 并完成唯一目标 $($delivery.target_file) 后按 Enter"
    $receiptArgs=@('codegen','receipt','--generation-token',$delivery.generation_token)
    if ($task.artifactAction -eq 'delete') {
        if (Test-Path -LiteralPath $delivery.target_file) { throw '批准的唯一目标尚未删除，停止而不登记' }
        $receiptArgs+=@('--artifact-action','delete')
    } elseif (-not (Test-Path -LiteralPath $delivery.target_file)) { throw '目标尚未生成，停止而不登记' }
    $null=Invoke-Ait $receiptArgs
}
$verified=Invoke-Ait @('codegen','verify','--version',$Version)
if (-not $verified.passed -or $verified.findings.Count -ne 0) { throw '回执未完整通过' }
$requirements=Invoke-Ait @('acceptance','show')
if ($null -eq $requirements.layered) { throw '缺少完整分层 TEST/run 范围' }
Write-JsonUtf8 $requirements (Join-Path $DraftRoot 'acceptance-requirements.json')
if ($AcceptanceCommand) {
    $null=Read-Host '旧显式模式按真实 required_runs 填写 acceptance-plan.json 后按 Enter'
    $null=Invoke-Ait @('acceptance','set',$AcceptanceCommand,'--plan-file',(Join-Path $DraftRoot 'acceptance-plan.json'))
    $tested=Invoke-Ait @('acceptance','run')
    if (-not $tested.ran -or -not $tested.passed -or $tested.exitCode -ne 0 -or
        $tested.layered.complete -ne $true) { throw '单元、模块及根模块验收未完整通过' }
} elseif ($null -eq $requirements.layered.plan) {
    $requirements.layered.required_runs |
        Where-Object { $_.id -cin $requirements.layered.uncovered_runs } |
        Select-Object id,test_chunk,file,execution | Write-Host
    throw '当前图的运行入口或项目准备未齐，查看真实覆盖缺项'
}
$confirmed=Confirm-Current $Version
$merged=Invoke-Ait @('version','merge',$Version)
$merged
~~~

采用项目运行器的第一轮在开版后使用 `RunnerFile`，按[配置项目运行器并绑定 TEST](#配置项目运行器并绑定-test)的整文件和分组示例提交运行定义。回执核验后，`acceptance show` 取得当版清单，随后直接进入首轮最终确认。`AcceptanceCommand` 分支保留旧显式流程。第一轮用新版本新增实际设计，按普通 TDD 根、FSD TEST 和 TDD TEST 分别绑定制品。旧图沿用原普通或测试 TDD 的根。第二轮同样从 `version create` 和完整 PRD analyze 开始，沿用唯一现行 PRD 根。可用 `ait baseline-summary --scope prd --format json` 取得已有根 ID。后续只提交实际 `modify` 与必要 `add`，未改文件可以用空差异承接真实影响。`context_token`、`revision`、`generation_token` 和预览 `fingerprint` 均取自对应公开响应。普通修改可省略 `before_hash`。显式填写时使用本次讨论返回的真实值。审阅 submission 的 `mutationId` 是普通审阅记录 ID。

开版后的 `opening-graph.json` 来自该工作版的完整有效图，可用其中的 URI 端点定位继承模块和 TDD。修改已有普通 `/2` TDD 根时，完整读取 `current-context.json` 中的根、同文件 TEST 和实际测试文件，按[仅修改已有普通 TDD 的根](#仅修改已有普通-tdd-的根)判断候选根对单测的影响。TDD 提交返回剩余待办。`Review-CurrentPending` 再查当前状态，只为仍列有待办的文件取得新讨论。遇到阻塞项时，按 [fsd create](#fsd-create) 的逐目标示例先受理提供方，再为剩余目标取得新讨论。调用方须依据刚返回的`current-context.json`生成新的对应`*-pending-*-apply.json`，依据最新来源提交实际修改或空差异。原来源由 task 中的真实 `originId` 单独处理，仍有本层待办时先完成其分析和处置。

`delivery-tasks.json` 是调用方清单，每项的 `id` 是真实文件属主。从同版图的 `artifact_binding.owner` 选择普通根、模块验收或单测，结合核验发现判断需生成的文件。普通写入省略 `artifactAction`，仅已批准的旧绑定显式使用 `"delete"`。列出本轮实际需要生成的实现与测试制品；经现行依据核验可复用的制品使用复用记录。无需生成或删除时清单为 `[]`，最终仍核验全部回执及 TEST。

删除制品时，在本版 TDD 确认后执行 `codegen prepare <批准的旧属主 ID> --artifact-action delete`。旧图填写其原 TDD 根，测试输入纠正填写受理结果中的外层 TEST ID。完整核验并阅读交付，只删除 `target_file`，随后用本次实际令牌执行 `codegen receipt --generation-token <token> --artifact-action delete`。

主动回退先用 `ait version revert <version> --preview [--rollback-file <同 scope.json>]` 核对范围，保存真实 fingerprint；执行同一 version/scope 时加 `--confirm`，可选传 `--expected-fingerprint <实际 fingerprint>`。失败核对公开状态及真实 details，不自动再次执行。完整示例见后文。

### 讨论令牌文件

`prd create`、`fsd create`、`tdd create` 和 `fsd decompose` 的 `--evolution-file` apply 可以用 `--context-token-file` 传递长令牌。将同次讨论返回的 `data.context_token` 原样写入文件。文件可带一个开头的 UTF-8 BOM，也可在末尾带一个 LF 或 CRLF。CLI 只移除这些可选边界，原样校验剩下的一行令牌。保留讨论与提交的原目标、父级、文件和来源选择。

缺值、重复文件选项、同时传直接令牌、在 analyze 或 legacy 调用中使用文件选项，以及文件缺失、不可读、UTF-8 字节非法、令牌为空、含额外的换行、单独的 CR 或第二个开头的 BOM，均返回 `USAGE_ERROR`，退出 `1`，不写入规格。文件内容仍须通过原有的作用域、来源及有效性校验。令牌过期时返回 `CONTEXT_TOKEN_STALE`，应针对同一目标重新讨论。

在项目根使用[完整 PowerShell 调用模板](#完整-powershell-调用模板)。如需用文件交接令牌，只将 `Apply-Spec` 函数最后的 `return Invoke-Ait ...` 一行换成下列代码。函数仍通过实际 analyze 取得 `$context`，在完整讨论和实际草稿确认后提交。四个入口都复用这段代码，`$BaseArgs` 保留各自 analyze 所用的参数。模板默认以相对路径 `.cli-drafts/讨论 令牌.txt` 调用，路径中的空格和 Unicode 作为同一个参数传入。

~~~powershell
    $tokenFile = Join-Path $DraftRoot '讨论 令牌.txt'
    $tokenPath = [IO.Path]::GetFullPath($tokenFile, (Get-Location).Path)
    [IO.File]::WriteAllText($tokenPath, $context.context_token, [Text.UTF8Encoding]::new($false))
    return Invoke-Ait ($BaseArgs + @('--evolution-file', $ProposalFile, '--context-token-file', $tokenFile))
~~~

也可以保留模板原有的直接传参方式 `--context-token $context.context_token`。二选一提交同一份草稿。

## 单块修改、新增、空差异与仅边变更

以下 PowerShell 片段使用上面的 `Apply-Spec`、`New-EmptyGraphChanges` 与 `Write-JsonUtf8`。每次 `Apply-Spec` 暂停时，完整读取本次写出的 `current-context.json`。在另一 PowerShell 会话中载入上方两个草稿辅助函数，设置 `$DraftRoot` 与 `$ProposalFile` 为这次提示对应的实际路径，选择一个片段形成草稿后回到原会话继续提交。每个片段各用一次新的分析。`Apply-Spec` 会使用同一根、原始诉求及本次讨论令牌调用 apply。自行调用时，使用 `ait prd create $PrdRoot --evolution-file $ProposalFile --context-token $context.context_token`，其中 `$context` 是从本次 analyze 信封取出的 `data`。

```powershell
$context=Get-Content -LiteralPath (Join-Path $DraftRoot 'current-context.json') -Raw -Encoding utf8 | ConvertFrom-Json
$proposal=@{protocol='spec-evolution/1';kind='apply';decisions=@();graph=(New-EmptyGraphChanges)}
if ($context.layer -ceq 'prd') { $proposal.userRequest=$context.evolution.original_request }
$analysis=Get-Content -LiteralPath (Join-Path $DraftRoot 'analyze.json') -Raw -Encoding utf8 | ConvertFrom-Json
if ($null -ne $analysis.includeChunkIds) { $proposal.includeChunkIds=@($analysis.includeChunkIds) }
```

**单块修改。** 从本次 `required_decisions` 选择确需修改的现行块。此例省略可选的 `before_hash`，令牌仍绑定本次讨论的前态。修改草稿文件只含该块的完整 Markdown，保留相同 `@id` 及末尾换行。其他块和关系仍由当前工作态继承。

```powershell
$chunkId=Read-Host '输入本次讨论中实际要修改的 chunk ID'
$prior=@($context.evolution.required_decisions | Where-Object { $_.id -ceq $chunkId })
if ($prior.Count -ne 1) { throw '该 chunk 不在本次修改来源中' }
$bodyPath=Read-Host '输入已完成的该 chunk Markdown 草稿路径'
$reason=Read-Host '输入本次修改原因'
$proposal.decisions=@(@{
    id=$prior[0].id; action='modify'
    reason=$reason; content=(Get-Content -LiteralPath $bodyPath -Raw -Encoding utf8)
})
Write-JsonUtf8 $proposal $ProposalFile
```

**新增 PRD 条款。** 读完现行 PRD 后，为独立需求选择新 ID，写入包含该 `@id` 的完整 Markdown。既有 PRD 中，在 `reason` 里记录比较过的条款及本次 `evolution.source_revision`、新增条款要解决的独立用户目标。无相近条款时，写明已审范围和新增价值。`placement.file` 用本次 `evolution.scope.file`，`after_chunk` 用该文件中真实前置块的 ID，文件起始位置可用 `null`。同时在 `graph.nodes.set` 声明新节点的结构位置。首次创建 PRD 时，新 ID 就是 `<id>` 参数中的根，使用 `role:'root'`、`containing_chunk:null` 和 `after_chunk:null`。已有 PRD 内新增责任块使用 `role:'responsibility'`，`containing_chunk` 指向其所在的真实外层 chunk。其余图差异仍按实际关系填写。下面示例添加一条直接放在已有 PRD 根下的新条款，Markdown 草稿需要真实用户故事和可验收的条目。

```powershell
$newId=Read-Host '输入从未使用的 PRD 条目 chunk ID'
$bodyPath=Read-Host '输入包含该 @id 的完整 Markdown 草稿路径'
$reason=Read-Host '填写新增理由、实际比较依据及独立用户目标'
$scope=$context.evolution.scope
$proposal.decisions=@(@{
    id=$newId; action='add'; reason=$reason
    content=(Get-Content -LiteralPath $bodyPath -Raw -Encoding utf8)
    placement=@{file=$scope.file; after_chunk=$scope.root_id}
})
$proposal.graph.nodes.set=@(@{
    id=$newId; file=$scope.file; layer='prd'
    containing_chunk=$scope.root_id; role='responsibility'
})
Write-JsonUtf8 $proposal $ProposalFile
```

**无正文或图差异。** 完整分析后确认当前设计仍满足新来源，直接写出初始化的 `$proposal`。仍须通过 `--context-token` 或 `--context-token-file` 提供本次有效令牌。成功结果的 `evolution.decisions` 为空，`create` 路由的 `written.chunks` 也为空，且不新增 chunk 动作记录。读取返回的 `evolution.pending` 以确认还有哪些实际待办。

```powershell
Write-JsonUtf8 $proposal $ProposalFile
```

**只调整一条边。** 在现行 FSD 文件的完整讨论中，选择两个已有的同父普通职责。确认使用方确实依赖提供方的非空公开接口，且新增 `depends_on` 不成环。使用方和提供方 ID 取同版图，正文及实际接口取本次讨论。若缺提供方来源，在 analyze 中通过 `includeChunkIds` 加入后重新取得令牌，并在 apply 保持同一选择。已有关系不重复提交。移除可移除的关系时，`graph.remove` 必须精确匹配实际旧边。

```powershell
$graph = Invoke-Ait @('specgraph', 'export', '--version', $context.version)
$roles = @($graph.specs | Where-Object { $_.type -ceq 'fsd' -and
    $_.file -ceq $context.evolution.scope.file -and $_.metadata.role -ceq 'responsibility' })
$roles | Select-Object chunk_id,title,file
$consumer = Read-Host '选择实际使用方 chunk ID'
$provider = Read-Host '选择已阅读其接口的提供方 chunk ID'
$consumerNode = $roles | Where-Object { $_.chunk_id -ceq $consumer }
$providerNode = $roles | Where-Object { $_.chunk_id -ceq $provider }
if ($null -eq $consumerNode -or $null -eq $providerNode -or $consumer -ceq $provider -or
    $consumerNode.metadata.containingChunk -cne $providerNode.metadata.containingChunk) {
    throw '请选择两个真实的同父普通职责'
}
$proposal.graph.add = @(@{src=$consumer; dst=$provider; rel='depends_on'})
Write-JsonUtf8 $proposal $ProposalFile
```

仅边变更时 `decisions:[]`，返回的 `evolution.decisions` 仍为空。通过写入结果、对应版本的 `specgraph query` 与 inspect 待办观察实际的关系与影响。新写入拒绝旧 `keep`、`delete`、同文 `modify`、非空 `nodes.remove`、替换现有 ID 或移除最后合法结构、属主、TEST 绑定的提案。同批合法修改也不会提交。

### 仅修改已有普通 TDD 的根

在普通 `ait-specgraph/2` 工作版完成 FSD 确认后，从当前图选择已有普通根。本片段可替换完整模板中此文件的一次 `Apply-Spec` 调用。复用上文的 `Invoke-Ait`、`Write-JsonUtf8`、`New-EmptyGraphChanges`、`Read-AitModelSource`、`Write-AitModelText` 和 `Get-AitSha256`。使用本轮 `$fsdConfirmed.version` 与已有草稿目录 `$DraftRoot`。宿主完整阅读模型正文，并用候选根核对现行 TEST 的判据和实际断言。下面只提交一条真实的根修改，适用于本次判断单测判据仍适用的情况。如果已知需要调整判据，按同次讨论允许的范围提交真实的 TEST 修改。

~~~powershell
$Version = $fsdConfirmed.version
$policy = Invoke-Ait @('version', 'status', '--capabilities')
$status = Invoke-Ait @('version', 'status', $Version)
if ($policy.capabilities.model_input -ne 1 -or $status.graph_schema -cne 'ait-specgraph/2') {
    throw '本例需要 /2 工作版的模型讨论能力'
}
$graph = Invoke-Ait @('specgraph', 'export', '--version', $Version)
$roots = @($graph.specs | Where-Object { $_.type -ceq 'tdd' -and $_.metadata.role -ceq 'root' -and
    $_.metadata.artifact_binding.owner -ceq $_.chunk_id })
$roots | Select-Object chunk_id,file,@{Name='target';Expression={$_.metadata.artifact_binding.target}}
$rootId = Read-Host '选择现有普通 TDD 根 ID'
$root = @($roots | Where-Object { $_.chunk_id -ceq $rootId })
if ($root.Count -ne 1) { throw '请选择唯一的普通根' }
$test = @($graph.specs | Where-Object { $_.file -ceq $root[0].file -and $_.type -ceq 'tdd' -and
    $_.metadata.role -ceq 'test' -and $_.metadata.containingChunk -ceq $rootId -and
    $_.metadata.artifact_binding.owner -ceq $_.chunk_id })
if ($test.Count -ne 1) { throw '缺少同文件的唯一直接 TEST 及其绑定' }

$tddArgs = @('tdd', 'create', $rootId, '--file', $root[0].file)
$analyzeFile = Join-Path $DraftRoot 'tdd-root-analyze.json'
Write-JsonUtf8 @{protocol='spec-evolution/1';kind='analyze';contentMode='model'} $analyzeFile
$discussion = Invoke-Ait ($tddArgs + @('--evolution-file', $analyzeFile))
$artifact = $discussion.evolution.test_artifact
if ($discussion.mode -cne 'discussion-context-model' -or $discussion.version -cne $Version -or
    $discussion.evolution.scope.root_id -cne $rootId -or $discussion.evolution.scope.file -cne $root[0].file -or
    $rootId -cnotin $discussion.evolution.required_decisions.id -or
    $artifact.target -cne $test[0].metadata.artifact_binding.target -or $artifact.state -cne 'loaded') {
    throw '本例需要当前可受理的根和真实可读的单测文件，查看当前来源和待办'
}
$localSources = @($discussion.evolution.sources | Where-Object { $_.view -ceq 'current' -and
    $_.file -ceq $root[0].file -and $_.projection -cin @('document', 'content') })
$discussedIds = @($localSources.id) + @($localSources.covered_chunks.id)
if ($rootId -cnotin $discussedIds -or $test[0].chunk_id -cnotin $discussedIds) {
    throw '本次讨论须实际提供现行根和直接 TEST 的正文'
}
$testText = Read-AitModelSource $discussion.model_input $artifact.content_ref
$utf8 = [Text.UTF8Encoding]::new($false, $true)
if ((Get-AitSha256 ($utf8.GetBytes($testText))) -cne $artifact.sha256) { throw '单测来源摘要不符' }
$modelFile = Join-Path $DraftRoot 'tdd-root-model.md'
Write-AitModelText $discussion.model_input $modelFile
$bodyPath = Read-Host "完整阅读 $modelFile，核对根和 $($test[0].chunk_id) 后输入候选根的 Markdown 草稿路径"
$reason = Read-Host '说明本次真实的根修改及单测判据仍适用的依据'
$applyFile = Join-Path $DraftRoot 'tdd-root-apply.json'
Write-JsonUtf8 @{
    protocol='spec-evolution/1';kind='apply';graph=(New-EmptyGraphChanges)
    decisions=@(@{id=$rootId;action='modify';reason=$reason
        content=(Get-Content -LiteralPath $bodyPath -Raw -Encoding utf8)})
} $applyFile
$written = Invoke-Ait ($tddArgs + @('--evolution-file', $applyFile, '--context-token', $discussion.context_token))
$accepted = @($written.evolution.decisions)
if ($written.mode -cne 'written' -or $accepted.Count -ne 1 -or
    $accepted[0].id -cne $rootId -or $accepted[0].action -cne 'modify') { throw '受理结果缺少实际根修改' }
$written.evolution.pending | Where-Object { $_.layer -ceq 'tdd' -and $_.file -ceq $written.file } |
    Select-Object root_id,file,causes,reason
$current = Invoke-Ait @('version', 'status', $Version, '--inspect')
$remaining = @($current.evolution.pending | Where-Object { $_.layer -ceq 'tdd' -and $_.file -ceq $written.file })
if ($remaining.Count) {
    $remaining | Select-Object root_id,file,targets,causes,reason
} else {
    Write-Host '该文件的设计待办已结清'
}
~~~

本次已覆盖候选根对单测的影响、判据仍适用且查询显示该文件待办已结清时，无需再提交。仍有待办时，从 `targets`、`causes` 和 `reason` 定位实际缺口，先处置 `blocked_by` 列出的提供方。对该文件再讨论时，可调用 `Apply-Spec $tddArgs (Join-Path $DraftRoot 'tdd-test-followup-apply.json')`。此调用会先保存新的 `current-context.json`，随后用这次讨论返回的令牌提交草稿。判据仍适用时用空 `decisions` 和空图差异承接本次分析，确需改变判据时才用 TEST 的实际 ID 提交 `modify`。完成其余真实待办后继续 `tdd confirm`。同次结清属于设计受理，生成、回执和实际 TEST 结果仍按各自命令取得。

### 从两次确认取得下层讨论

在同一活动版本修改一条已有需求，记其三个真实正文状态为 A0、A1、A2。下面沿用模板中的 `Invoke-Ait`、`Apply-Spec` 和 `Write-JsonUtf8`。两次 PRD 草稿使用相同的现行 PRD 根和需求块 ID。`Apply-Spec` 会为每次修改取得新令牌并等待真实草稿，草稿只提交实际修改和合法图差异。先完成 A0→A1 的 PRD 确认，再从只读待办选择受影响的现行 FSD 文件。

```powershell
$null=Apply-Spec @('prd','create',$PrdRoot) (Join-Path $DraftRoot 'prd-a1.json') $true
$a1=Invoke-Ait @('prd','confirm')
$pending=(Invoke-Ait @('version','status',$Version,'--inspect')).evolution.pending
$fsdPending=@($pending | Where-Object { $_.layer -ceq 'fsd' })
$fsdPending | Select-Object root_id,file,causes,reason
$fsdId=Read-Host '选择受影响的现行 FSD 根 ID'
[string[]]$fsdFiles=@($fsdPending | Where-Object { $_.root_id -ceq $fsdId } |
    Select-Object -ExpandProperty file -Unique)
if ($fsdFiles.Count -ne 1) { throw '请选择一个实际 FSD 文件待办' }
$target=@('fsd','create',$fsdId,'--file',$fsdFiles[0])
$analyzeFile=Join-Path $DraftRoot 'downstream-analyze.json'
Write-JsonUtf8 @{protocol='spec-evolution/1';kind='analyze'} $analyzeFile
$first=Invoke-Ait ($target+@('--evolution-file',$analyzeFile))
$first.evolution.upstream_changes | Where-Object { $_.batch_id -cin $a1.confirmed_batches } |
    Select-Object source_id,batch_id,source_revision,revision,before,after,target_ids,reasons
$null=Apply-Spec $target (Join-Path $DraftRoot 'fsd-a1.json')

$null=Invoke-Ait @('prd','revert')
$null=Apply-Spec @('prd','create',$PrdRoot) (Join-Path $DraftRoot 'prd-a2.json') $true
$a2=Invoke-Ait @('prd','confirm')
$second=Invoke-Ait ($target+@('--evolution-file',$analyzeFile))
$second.evolution.upstream_changes | Where-Object { $_.batch_id -cin $a2.confirmed_batches } |
    Select-Object source_id,batch_id,source_revision,revision,before,after,target_ids,reasons
```

首次条目给出 A0 和 A1。第二次条目保留相同 `source_id`，使用第二次实际确认返回的批次 ID，并给出 A1 和 A2。已完成的 A0→A1 讨论及其令牌只承接实际消费过的来源。按第二次有效讨论继续处置 A1→A2。递归分解时，从本轮根 FSD 设计和现行图选真实父职责 `$ParentSplit`。`$ChildRoot` 是该职责的现行子模块根，或本轮为新增子模块选择的根。

```powershell
$child=Invoke-Ait @('fsd','decompose',$ParentSplit,$ChildRoot,'--evolution-file',$analyzeFile)
$child.evolution.upstream_changes | Select-Object batch_id,source_id,target_ids,reasons
```

处置 FSD 待办并按模板完成实际 `fsd confirm`。`/2` 在模块自己的 FSD 设计中确认 TEST 的判据、覆盖和文件绑定。按完整模板完成该活动版本的 `tdd confirm` 后，下面用同版图取得 `$child.id` 对应的模块 TEST，直接交付自己的验收文件。沿用 [引用交付示例](#核验引用交付文件并还原完整正文) 的函数。模块验收文件只验证该模块自身的对外能力。关联的文件单测和直接子模块 TEST 在验收执行时须先全部通过。

```powershell
$moduleGraph=Invoke-Ait @('specgraph','export','--version',$Version)
$moduleTests=@($moduleGraph.specs | Where-Object { $_.type -ceq 'fsd' -and
    $_.metadata.role -ceq 'test' -and $_.metadata.containingChunk -ceq $child.id -and
    $_.metadata.artifact_binding.owner -ceq $_.chunk_id })
if ($moduleTests.Count -ne 1) { throw '该模块缺少唯一绑定的模块 TEST' }
$moduleTest=$moduleTests[0]
$moduleDelivery=Invoke-Ait @('codegen','prepare',$moduleTest.chunk_id,'--version',$Version,'--content-mode','references')
if ($moduleDelivery.version -cne $Version -or $moduleDelivery.owner_kind -cne 'fsd-test' -or
    $moduleDelivery.owner_chunk_id -cne $moduleTest.chunk_id -or $moduleDelivery.owner_file -cne $moduleTest.file -or
    $moduleDelivery.target_file -cne $moduleTest.metadata.artifact_binding.target) { throw '模块验收交付与同版图不符' }
Write-Host (Read-AitGenerationBundle $moduleDelivery '' $moduleTest.metadata.test_coverage (-not $AcceptanceCommand))
$null=Read-Host "完整读取正文并完成唯一制品 $($moduleDelivery.target_file) 后按 Enter"
Invoke-Ait @('codegen','receipt','--generation-token',$moduleDelivery.generation_token)
```

旧 Node 图仍可从该版 TEST 的 `details` 邻边定位实际旧测试 TDD。在满足生成准入的旧图工作版本中，`codegen prepare` 使用原测试 TDD 根 ID。旧图的 `tdd create` 使用原测试 TDD 根 ID 和 `--parent <原图中的父 TEST ID>`。

## 同轮补验、再次确认与历史结果

下面用独立验收观察从实际业务失败继续同轮补验。可用它替换模板旧显式模式的单次 `acceptance run`，或在已有有效当前图清单时单独运行。示例适用于同一工作版本且产品和测试代码未变的情况，例如某个进程超时且只需要增加该项的 `timeoutMs`。如果修复了代码，下一次调用会执行全套。完成补验后再执行首次 `Confirm-Current $Version`，该确认另起全量轮。

```powershell
$firstRun=Invoke-Ait @('acceptance','run')
if (-not $firstRun.passed) {
    $firstRun.layered.evidence |
        Select-Object run_id,evidence_id,status,exit_code,reason,started_at,finished_at
    $null=Read-Host '查看实际失败和受阻项，处置原因并确认产品与测试代码未变，再按 Enter 补验'
    $retry=Invoke-Ait @('acceptance','run')
    $retainedIds=@($firstRun.layered.evidence |
        Where-Object { $_.status -eq 'passed' } |
        Select-Object -ExpandProperty evidence_id)
    $retry.layered.evidence |
        Select-Object run_id,evidence_id,status,started_at,finished_at,@{
            Name='started_in_retry'
            Expression={ $null -ne $_.started_at -and $_.evidence_id -notin $retainedIds }
        }
    $tested=$retry
} else {
    $tested=$firstRun
}
$expectedExitCode = if ($tested.ran) { 0 } else { $null }
if (-not $tested.passed -or $tested.exitCode -ne $expectedExitCode -or
    $tested.layered.complete -ne $true) { throw '本轮验收未完整通过' }
```

`started_in_retry` 是脚本根据结构化证据计算的显示列。首次尝试中已保存且仍有效的通过项沿用原证据 ID 和时间，本次实际启动的项取得新证据。若进程中断且拿不到 `$firstRun`，等已启动的工作结束后，用 `ait acceptance show` 查看已保存的结果，并从同一项目根重新运行 `ait acceptance run`。若 `version confirm` 返回已知的 `ACCEPTANCE_FAILED`，通过 `ait version status <version> --inspect` 的 `data.acceptance.evidence` 查看本轮失败状态，处理实际原因后再运行 `ait version confirm <version>`。

对于最终确认，可在真实计划中观察两个独立 run 汇合到一个后继。图模式下，后继的 `execution.after` 分别提交两个真实的 `{test,run}` 对象。读回的 `plan.runs[].after` 是合并后的前置 run ID，旧显式模式直接在 `plan` 中填该数组。物理核上限允许时，两个就绪项可同时开始。一个前置失败或超时时，另一个及其他独立分支可继续，汇合项报告 `not_run` 及原因。以下片段替换模板中的单次 `Confirm-Current`，读取实际失败和补验结果。重试可以从另一进程在同一项目根进行，使用原实际版本号。

```powershell
$firstConfirm=(& ait version confirm $Version) | ConvertFrom-Json
if ($firstConfirm.ok) {
    $confirmed=$firstConfirm.data
} elseif ($firstConfirm.code -ceq 'ACCEPTANCE_FAILED') {
    $failed=(Invoke-Ait @('version','status',$Version,'--inspect')).acceptance
    $failed.evidence | Select-Object run_id,evidence_id,status,reason,started_at,finished_at
    $null=Read-Host '按逐项结果处置实际失败。处理完成后按 Enter 再确认'
    $confirmed=Confirm-Current $Version
    $confirmed.acceptance.layered.plan.runs | Select-Object id,after
    $confirmed.acceptance.layered.evidence |
        Select-Object run_id,evidence_id,status,reason,started_at,finished_at
} else {
    throw $firstConfirm.error
}
```

比较计划 `runs[].id` 与结果 `evidence[].run_id` 可核对返回顺序。缺环境、准备未通过或被阻断的运行项读取 `reason`。未启动项的 `started_at`、`finished_at` 与 `exit_code` 为 `null`。代码未变时，已保存的有效通过项保留原身份和时间，汇合项等待直接前置实际通过并保存后才可启动。

如果最终确认进程中断，等已启动的工作结束后，用 `ait version status <version> --inspect` 核对 `data.acceptance.evidence` 和 `data.confirmation.state`。若最后一项结果已保存而本轮正式确认仍未完成，从同一项目根以同一版本执行 `ait version confirm <version>`。本次可不启动新的 TEST，仍须核实本轮全部结果并完成有效确认，才可执行 `version merge`。

若要观察相同版本的两次执行，在上方模板合入前用以下两次明确调用替换单次确认。两次成功的确认分别有各自整轮所有必需 run 的证据，`run_id` 对应同一个计划声明，`evidence_id` 及起止时间来自各次实际执行。首次最终确认已经通过时，新的确认仍从全套 TEST 开始。若新的验收失败，须处理该次失败并取得有效确认后再合入。

```powershell
$first=Confirm-Current $Version
$confirmed=Confirm-Current $Version
$first.acceptance.layered.evidence |
    Select-Object run_id,evidence_id,status,exit_code,started_at,finished_at,log_ref
$confirmed.acceptance.layered.evidence |
    Select-Object run_id,evidence_id,status,exit_code,started_at,finished_at,log_ref
```

取得双仓的另一份工作副本后，从项目根指定实际历史版本查询。例如 `$RecordedVersion` 可取合入成功结果的 `version`。查询不运行 TEST，也不要求从原机器搬运控制台日志。

查询已移出的审阅、生成或验收证据时，使用包含对应原文档标签和原提交的完整 `project-docs` 仓库。AIT 按所查版本从原文档提交按需只读取回证据，不向工作树回填。原标签或原提交不可用，或所需记录缺失、损坏时，按查询返回的实际错误码和来源定位处理。历史结果为空或省略对应字段，须符合该版本原先确无该记录的情形。

```powershell
$historical=Invoke-Ait @('version','status',$RecordedVersion,'--inspect')
if ($null -ne $historical.acceptance) {
    $historical.acceptance.evidence |
        Select-Object run_id,status,exit_code,signal,reason,started_at,finished_at,log_ref
}
```

新执行的 `log_ref` 为 `null`，仍可依据 `status`、`exit_code`、`signal`、`reason` 和起止时间读取历史结果。旧路径如果已不可达，也可使用原有结构化字段。未产生分层结果的旧记录可以省略 `acceptance`，查询按其实际版本及证据解释。

## content-file、迁移与主动回退示例

以下片段使用前面模板中的 Invoke-Ait、Write-JsonUtf8 和调用方已选择的真实版本/ID。它们是相应业务分支，不在新格式失败后自动切回 legacy。

legacy 正文从文件提交时，先取得普通讨论的实际 context_token，再完整编写 UTF-8 草稿；`--content-file` 与 `--content` 不可同用。已有 ID 的缺省 action 为 modify，新增为 add；显式根改名才用 `--overrides`。新格式仍使用 evolution JSON，不能混入旧正文参数。

```powershell
$context=Invoke-Ait @('prd','create',$PrdRoot)
Write-JsonUtf8 $context (Join-Path $DraftRoot 'legacy-prd-context.json')
$contentFile=Join-Path $DraftRoot 'prd-body.md'
$null=Read-Host "完整读取背景并完成 UTF-8 正文 $contentFile 后按 Enter"
$null=Invoke-Ait @('prd','create',$PrdRoot,'--content-file',$contentFile,
    '--context-token',$context.context_token)
$null=Invoke-Ait @('prd','confirm')
```

显式迁移从无活动版本的合格基线开始。已合入的旧 Node `ait-specgraph/1` 也可转换到 `/2`，来源 profile 仍是 `spec-evolution/1`。下面用公开预检指纹构造唯一 migration 文件，然后继续完整 PRD→FSD→TDD 主线；此创建替代正常模板中的 version create，不再创建第二次。首次读取 Python 历史本身不要求此迁移。每层 migration 处置来自该层真实讨论；reuse 经 TDD 确认形成独立证据，regenerate 才走写入 prepare/receipt，旧属主 retire 走批准删除。仅本轮已经处置且需生成/删除的目标加入交付清单，不对已确认 reuse 伪造 write Receipt。

```powershell
$policy=Invoke-Ait @('version','status','--capabilities')
if ($null -eq $policy.migration -or -not $policy.migration.eligible -or $policy.capabilities.legacy_migration -ne 1) {
    $policy.migration.blockers | Format-Table code,message
    throw '当前基线未通过迁移预检'
}
if ($policy.migration.source_profile -ceq 'spec-evolution/1' -and
    ($policy.capabilities.direct_test_artifacts -ne 1 -or
     $policy.migration.source_graph_schema -cne 'ait-specgraph/1' -or
     $policy.migration.target_graph_schema -cne 'ait-specgraph/2')) {
    throw '缺少旧 Node 图显式转换能力或实际格式不符'
}
$migrationFile=Join-Path $DraftRoot 'migration.json'
Write-JsonUtf8 @{
    protocol='spec-migration/1'
    baselineFingerprint=$policy.migration.baseline_fingerprint
} $migrationFile
$opened=Invoke-Ait @('version','create',$Version,'--migration-file',$migrationFile)
if ($policy.migration.source_profile -ceq 'spec-evolution/1' -and
    ($opened.graph_schema -cne 'ait-specgraph/2' -or $opened.migration.source_graph_schema -cne 'ait-specgraph/1' -or
     $opened.migration.target_graph_schema -cne 'ait-specgraph/2')) {
    throw '转换工作版的实际格式不符'
}
# 继续完整 PRD analyze/apply，逐层处置真实 sources/pending_origins。
# 原无属主文件的单一路径选择使用前文 Invoke-TrackedUnownedTdd。
```

主动回退有两个范围。整版本 `{kind:'version'}` 撤销当前未合入轮次，或回到已合入目标自身的文档/代码绑定；artifacts 只恢复当前未合入版本选定属主文件的版本起始状态，保留规格设计并失效受影响回执、TEST 和最终确认。层返工则直接调用 prd/fsd/tdd revert，不传额外参数，保留正文重开该层。所有范围均不改变远端。

```powershell
# $TargetVersion 由调用方从真实版本记录选择；这里预览整版本。
$preview=Invoke-Ait @('version','revert',$TargetVersion,'--preview')
Write-JsonUtf8 $preview (Join-Path $DraftRoot 'version-revert-preview.json')
Write-Host ($preview | ConvertTo-Json -Depth 100)
$null=Read-Host '审阅双仓目标、范围和影响后，决定执行则按 Enter；不执行则退出脚本'
$reverted=Invoke-Ait @('version','revert',$preview.version,'--confirm',
    '--expected-fingerprint',$preview.fingerprint)

```

仅回退制品时，独立运行下面的片段。可分别选择同一份 TDD 的普通文件或单测文件，也可以只选择 FSD 的模块验收文件。

```powershell
$status=Invoke-Ait @('version','status',$Version)
$rollbackGraph=Invoke-Ait @('specgraph','export','--version',$Version)
$bound=@($rollbackGraph.specs | Where-Object { $_.metadata.artifact_binding.owner -ceq $_.chunk_id })
$bound | Select-Object chunk_id,type,file,@{Name='path';Expression={$_.metadata.artifact_binding.target}}
$selectedId=Read-Host '选择单独回退的文件属主 ID'
if ($selectedId -cnotin $bound.chunk_id) { throw '请选择此版本的真实文件属主' }
$rollbackFile=Join-Path $DraftRoot 'artifacts-rollback.json'
if ($status.graph_schema -ceq 'ait-specgraph/2') {
    Write-JsonUtf8 @{kind='artifacts';ownerChunkIds=@($selectedId)} $rollbackFile
} else {
    Write-JsonUtf8 @{kind='artifacts';tddRootIds=@($selectedId)} $rollbackFile
}
$preview=Invoke-Ait @('version','revert',$Version,'--preview','--rollback-file',$rollbackFile)
Write-JsonUtf8 $preview (Join-Path $DraftRoot 'artifacts-revert-preview.json')
Write-Host ($preview | ConvertTo-Json -Depth 100)
$null=Read-Host '审阅选定制品范围后，决定执行则按 Enter；不执行则退出脚本'
$reverted=Invoke-Ait @('version','revert',$preview.version,'--confirm',
    '--rollback-file',$rollbackFile,'--expected-fingerprint',$preview.fingerprint)
# 核对 reverted.rollback 中真实 restored_files/invalidated_tdds/invalidated_tests。
# 重新完成受影响的生成/回执，再按当前计划完整确认并合入。
```

`--expected-fingerprint` 可省略；示例传真实预览值以核对同一范围，不能用固定字符串代替。preview 只读返回范围、双仓目标与指纹。结果未知时先等待已启动工作结束，再用 status/inspect、acceptance show 和 codegen verify 核对实际状态。

| 拒绝示例 | 预期结果 |
| --- | --- |
| `ait init --check --refresh-wrapper` | `USAGE_ERROR`，互斥分支不执行写入。 |
| `ait prd create <真实根> --content x --content-file body.md` | `USAGE_ERROR`，正文来源互斥。 |
| `ait fsd create <真实根> --evolution-file analyze.json --content x` | `USAGE_ERROR`，新旧正文输入互斥。 |
| 同一 apply 同时传 `--context-token` 和 `--context-token-file`，或重复传 `--context-token-file` | `USAGE_ERROR`，未写入规格。 |
| 在 analyze 或旧正文写入中使用 `--context-token-file`，或传入缺失、不可读、非 UTF-8、空或多行的令牌文件 | `USAGE_ERROR`，未写入规格。 |
| FSD apply 的 `graph.interfaces.set` 将 `project_public` 写为 `false`、`null` 或字符串 | `USAGE_ERROR`，不写入接口登记。 |
| `ait fsd confirm --review-context --review-file review.json` | `USAGE_ERROR`，只读上下文与提交互斥。 |
| `ait fsd confirm --content-mode model` 或 `ait fsd confirm --review-file review.json --content-mode model` | `USAGE_ERROR`，模型模式只用于审阅读取。 |
| `ait fsd confirm --review-context --content-mode references` | `USAGE_ERROR`，审阅读取的唯一显式模式为 `model`。 |
| analyze 中 `contentMode:"unknown"` 或 `null`，或 apply 中携带 `contentMode:"model"` | `USAGE_ERROR`，提交时不读取模型载体或写规格。 |
| `ait version status --capabilities <真实版本>` | `USAGE_ERROR`，能力查询不接受版本位置参数。 |
| `ait version revert <真实版本>` | `USAGE_ERROR`，执行缺少 confirm；`--preview` 可单独只读调用。 |
| `ait version confirm <真实版本> --root other` 或 `--cancel` | `USAGE_ERROR`，无项目根覆盖或取消选项。 |
| 普通 apply 的 `decisions` 中加入 `keep` 或 `delete` | `USAGE_ERROR`，同批增改及图均未提交。 |
| 普通 apply 的 `graph.nodes.remove` 填入现行 chunk ID | `USAGE_ERROR`，尝试间接换 ID 或断开最后有效归属也会按实际图/范围诊断整批拒绝。 |
| `ait codegen prepare <真实属主> --content-mode unknown` 或重复 `--content-mode` | `USAGE_ERROR`，参数检查停止交付。 |
| `ait codegen receipt` | `USAGE_ERROR`，缺少真实 generation-token。 |
| 无活动版本时执行 `ait codegen prepare <真实属主>` 或以同项目先前真实令牌调用 `ait codegen receipt --generation-token <token>` | `NO_ACTIVE_VERSION`，CLI 退出 1。 |
| 唯一活动版本尚未取得有效 TDD 确认时执行上述两种调用 | `TDD_NOT_CONFIRMED`，CLI 退出 1。 |
| 存在唯一活动版本时执行 `ait codegen prepare <真实属主> --version baseline` | `PHASE_NOT_OPEN`，CLI 退出 1。 |
| `ait acceptance set "node --test" --runner-file test-runner.json`，或 `ait acceptance set --runner-file test-runner.json --plan-file acceptance-plan.json` | `USAGE_ERROR`，两种输入分支互斥，未写入配置。 |
| `ait acceptance set --runner-file test-runner.json --runner-file second.json` | `USAGE_ERROR`，重复运行器选项在读取和写入前拒绝。 |
| `ait version confirm <活动版本>` 所需的运行入口或准备定义缺失 | `ACCEPTANCE_PLAN_REQUIRED`，CLI 退出 1。结合 `details.issues` 与 `ait acceptance show` 定位。 |
| JSON 未知字段、null 冒充必填字符串、无效 origin/source/hash/token | 形状错误为 `USAGE_ERROR`；真实来源、图或过期问题返回相应领域 code，不能吞错后降级。 |

## 效果、短标签与失败处理

| 结果 | 判断 |
| --- | --- |
| details.effect=none | 原预检确认未开始目标效果；不等同“所有失败默认无写入”。 |
| details.effect=rolled_back | 已在该明确本地操作范围内回到原态；仍是失败结果。 |
| details.effect=partial | 仍有部分效果；核对 issues 与公开业务状态，处理真实问题后重新安排调用。 |
| TRANSPORT_RESULT_UNKNOWN | 严格只有 ok/code/error，无 details；未收到可信终态，不能推断无效果。先等待已启动工作结束并核对公开状态。 |
| 旧版确认的确定验收拒绝 | 仅legacy-v019 version confirm实际取得无启动错误、无终止信号的正常正整数退出码时，保留ACCEPTANCE_FAILED与原exit诊断并省略details；不说明命令没有副作用，不自动重跑，不造恢复ID。退出0照常确认；其它终态或后续失败不能按同码冒用此例外。 |
| 源损坏 | SOURCE_MISSING/SOURCE_INVALID/READ_FAILED/CONFIG_UNREADABLE等保留定位，不当空状态，不sync/reindex洗掉。 |
| 图与接口 | IMPACT_UNRESOLVED/INTERFACE_REVIEW_REQUIRED/INVALID/STALE/BLOCKED按实际完整关联与审阅处理。 |
| 回执与验收 | GENERATION_ARTIFACT_MISSING/UNREADABLE/CHANGED 与 ACCEPTANCE_FAILED 保留实际错误。`ran:false` 表示本次未启动 TEST。新格式的整轮结果看 `passed` 和 `layered.complete`，能否合入看有效最终确认。 |
| Git认证 | 合法网络地址原样送 Git，项目相对地址从宿主根定位。显示脱敏不替换网络地址 argv。缺凭据、拒绝、权限不足与传输失败区分，不改 TLS 或全局网络设置。 |

.meta的docs_ref用简单vx.x短名，在文档提交之前写定，标签直接读取该commit内值创建；code_result绑定实际源码commit。文档Git提交记录不是版本身份的唯一来源。整版本revert a让文档和代码同时到a自身状态；缺tag、目标代码commit或受保护原关系时先拒绝，不能回a父提交或只回文档。发布先推宿主代码分支，再将文档分支和已登记短标签原子推送。跨仓分别报告结果，并保留已发布的代码。只选择登记允许的标签和引用，不扫描任意 `v*`，不强推。
