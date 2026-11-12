# CLI 命令参考

本文描述源码 `ait-core` 0.4.3 的接口；过渡源码不代表已安装包已支持新增能力，运行环境为 Node.js 22 及以上，并要求系统已安装 Git。CLI 通过同一套公共业务接口执行规格、版本、图查询、交付与回执操作。Node 集成入口见 [Node API 参考](node-api.md)。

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

语法中的 `<值>` 必填，`[选项]` 可省略，`a|b` 表示二选一。含空格的查询、命令正文和路径应按所用 shell 引号规则传成一个参数。带值选项支持 `--name value` 和 `--name=value`；布尔选项只写名称，例如 `--check`，不接受 `--check=true`。普通路由重复带值选项采用最后一次值；`version status` 的全部选项及图查询的 `--include-pending-origins` 拒绝重复。

未知命令、未知选项、多余位置参数、缺少必填参数和非法枚举返回 `USAGE_ERROR`。没有通用 `--help`、短选项、`--root` 或取消选项。各命令仅接受本页列出的参数。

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
| `init --check` | `data.ok`、`data.missing` |
| `acceptance run` | `data.ran`、`data.passed`、`data.exitCode` |
| `specgraph validate-new-model` | `data.passed`、`data.violations`，以及独立的 `data.policy_violations`、`data.warnings` |
| `codegen verify` | `data.enforcement`、`data.passed`、`data.findings` |
| `push` | `data.host.status` 和 `data.docs.status` |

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
| 成功data | {createdFiles,chunks,specs,status,files,skipped,project_model?,specification_state?}；check为{ok,missing,project_model?,specification_state?}。 |
| 参数/编码 | 只接受本节列出参数；JSON 文件须为可读的严格 UTF-8 对象，未知字段和非法组合返回 `USAGE_ERROR`。 |
| 退出码 | 外层ok=true退出0，ok=false退出1；业务passed/ran/complete/partial另查。 |
| 副作用/错误/重试 | 新建合法空spec-evolution/1，没有PRD/FSD占位或版本；已有内容/profile保持。实际创建或刷新失败按真实结果报告。 通用输入错误为 `USAGE_ERROR`；来源损坏保留实际 code 和定位；失败先核对公开业务状态与 details，再决定后续调用。 |

### `clone`

~~~text
ait clone <docs-url> [--host-url <url>] [--branch <branch>] [--docs-branch <branch>] [--git-username <account>]
~~~

| 参数 | 必填/默认/语义 |
| --- | --- |
| `<docs-url>` | 必填，文档原URL；不能含秘密。 |
| `--host-url <url>` | 缺省读取文档.meta中的host.url；仅本次覆盖。 |
| `--branch <branch>` | 源码：显式值→共享host.branch→远端HEAD。 |
| `--docs-branch <branch>` | 文档：显式值→文档远端HEAD；共享docs.branch只用于诊断。 |
| `--git-username <account>` | 可省略，HTTP账户匹配提示，不是密码。 |

| 结果与执行 | 规约 |
| --- | --- |
| Node映射 | `core.project.clone` |
| 成功data | {directory,resumed,host:{path,url,branch,commit},docs:{path,url,branch,commit},wrapper,warnings:string[]}。 |
| 参数/编码 | 只接受本节列出参数；JSON 文件须为可读的严格 UTF-8 对象，未知字段和非法组合返回 `USAGE_ERROR`。 |
| 退出码 | 外层ok=true退出0，ok=false退出1；业务passed/ran/complete/partial另查。 |
| 副作用/错误/重试 | 空最终 cwd，先 docs 后原地 host init/fetch/checkout。部分失败保留现场；再次显式调用仅复用来源、分支与目录匹配的真实仓库，已完成不拉新提交。 通用输入错误为 `USAGE_ERROR`；来源损坏保留实际 code 和定位；失败先核对公开业务状态与 details，再决定后续调用。 |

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
| 副作用/错误/重试 | 只读，不认证远端，不更新Git remote；缺失REPOSITORIES_NOT_FOUND，损坏REPOSITORIES_INVALID。 通用输入错误为 `USAGE_ERROR`；来源损坏保留实际 code 和定位；失败先核对公开业务状态与 details，再决定后续调用。 |

### `repos set`

~~~text
ait repos set --host-url <url> --docs-url <url> [--host-branch <branch>] [--docs-branch <branch>]
~~~

| 参数 | 必填/默认/语义 |
| --- | --- |
| `--host-url <url>` | 必填，源码原URL。 |
| `--docs-url <url>` | 必填，文档原URL。 |
| `--host-branch <branch>` | 可省略；省略即删除此前可选值。 |
| `--docs-branch <branch>` | 可省略；省略即删除此前可选值。 |

| 结果与执行 | 规约 |
| --- | --- |
| Node映射 | `core.project.setRepositories` |
| 成功data | 同repos show。 |
| 参数/编码 | 只接受本节列出参数；JSON 文件须为可读的严格 UTF-8 对象，未知字段和非法组合返回 `USAGE_ERROR`。 |
| 退出码 | 外层ok=true退出0，ok=false退出1；业务passed/ran/complete/partial另查。 |
| 副作用/错误/重试 | 完整验证后原子替换共享 repositories 配置，不改 remote、不 commit/push，不保存凭据。 通用输入错误为 `USAGE_ERROR`；来源损坏保留实际 code 和定位；失败先核对公开业务状态与 details，再决定后续调用。 |

### `version create`

~~~text
ait version create <version> [--migration-file <path>]
~~~

| 参数 | 必填/默认/语义 |
| --- | --- |
| `<version>` | 必填vx.x，无默认；建立唯一活动版本。 |
| `--migration-file <path>` | 可省略；UTF-8 JSON {protocol:"spec-migration/1",baselineFingerprint}，指纹取capabilities响应migration.baseline_fingerprint。 |

| 结果与执行 | 规约 |
| --- | --- |
| Node映射 | `core.version.create` |
| 成功data | {version,created_at,based_on,interface_profile?,migration?}。 |
| 参数/编码 | 只接受本节列出参数；JSON 文件须为可读的严格 UTF-8 对象，未知字段和非法组合返回 `USAGE_ERROR`。 |
| 退出码 | 外层ok=true退出0，ok=false退出1；业务passed/ran/complete/partial另查。 |
| 副作用/错误/重试 | 建立版本，不代替PRD分析；legacy 迁移须 eligible、无活动版本且基线指纹仍匹配。失败不自动切profile。 通用输入错误为 `USAGE_ERROR`；来源损坏保留实际 code 和定位；失败先核对公开业务状态与 details，再决定后续调用。 |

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
| `--capabilities` | 只读策略+真实package_version/capabilities，legacy时附migration。 |
| `--inspect` | 普通完整版本读模型，默认不展开审阅正文。 |
| `--include-review-context` | 仅--inspect同用，缺省false。 |

| 结果与执行 | 规约 |
| --- | --- |
| Node映射 | `core.version.status / core.governance.getPolicy / core.version.inspect` |
| 成功data | 普通状态为 `{version,phase,working,staged,committed,by_action,pending_origins?}`；inspect 为版本、confirmation、bindings 和旧历史 recovery 摘要，按实际来源追加 evolution、acceptance、interface_review、review_context、pending_origins；capabilities 返回有效治理策略及能力/迁移预检。 |
| 参数/编码 | 只接受本节列出参数；JSON 文件须为可读的严格 UTF-8 对象，未知字段和非法组合返回 `USAGE_ERROR`。 |
| 退出码 | 外层ok=true退出0，ok=false退出1；业务passed/ran/complete/partial另查。 |
| 副作用/错误/重试 | 只读；`--capabilities` 与 `--inspect` 互斥；`--include-review-context` 仅与 inspect 同用；全部选项拒绝重复，显式版本不存在报 `VERSION_NOT_FOUND`。 通用输入错误为 `USAGE_ERROR`；来源损坏保留实际 code 和定位；失败先核对公开业务状态与 details，再决定后续调用。 |

普通/inspect 可附 pending_origins 完整原来源数组；旧缺字段保持缺失，不伪造空完成。每项 id/root_id/file/layer 明确所待层，仅 active 图下层为空不能当完成。inspect 的 recovery 仅为旧历史只读摘要；新格式固定 `{state:"none",phase:null,diagnostic:null}`。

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
| 旧版确定验收失败 | legacy-v019 的验收进程正常正整数退出、无启动错误且无信号时，返回 `{ok:false,code:"ACCEPTANCE_FAILED",error}`，CLI退出1且省略details，不生成有效新确认。实际命令可能已改文件；不能据此自动重试或推断无效果。其它不确定终态和执行后的失败仍按权威原结果／TRANSPORT_RESULT_UNKNOWN处理，spec-evolution/1不变。 |
| 参数/编码 | 只接受本节列出参数；JSON 文件须为可读的严格 UTF-8 对象，未知字段和非法组合返回 `USAGE_ERROR`。 |
| 退出码 | 外层ok=true退出0，ok=false退出1；业务passed/ran/complete/partial另查。 |
| 副作用/错误/重试 | 校验完整图、生成回执、分层 TEST/run 与实际制品；可合法复用仍有效的真实验收证据，不能把未执行冒充 ran。确认可能提交 host 并保存版本确认及代码绑定，后续变更使确认失效。 通用输入错误为 `USAGE_ERROR`；来源损坏保留实际 code 和定位；失败先核对公开业务状态与 details，再决定后续调用。 |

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
| 副作用/错误/重试 | 消费仍有效的最终确认，合入规格并提交文档仓；读取该提交内预写的 docs_ref 短 tag 创建同名标签。缺精确绑定不放行；保留版本历史。 通用输入错误为 `USAGE_ERROR`；来源损坏保留实际 code 和定位；失败先核对公开业务状态与 details，再决定后续调用。 |

### `version revert`

~~~text
ait version revert <version> [--preview] [--confirm] [--rollback-file <path>] [--expected-fingerprint <sha>]
~~~

| 参数 | 必填/默认/语义 |
| --- | --- |
| `<version>` | 必填，目标版本自身；不是它的父版本。 |
| `--preview` | 缺省 false；true 仅返回只读预览，不落盘、不执行；即使同时有 `--confirm` 也只预览。 |
| `--confirm` | 实际执行必填；缺省false。 |
| `--rollback-file <path>` | 可省略，默认 `{kind:"version"}`；UTF-8 JSON 严格联合为 `{kind:"version"}` 或 `{kind:"artifacts",tddRootIds:string[]}`，后者须非空唯一的真实 TDD 根 ID。 |
| `--expected-fingerprint <sha>` | 可省略；提供时须为同范围真实预览的 64 位小写 SHA-256，仍匹配当前目标，否则 `STALE_INPUT`。 |

| 结果与执行 | 规约 |
| --- | --- |
| Node映射 | `core.version.revert` |
| 成功data | preview:{version,preview:true,scope,paths,fingerprint,issues,repositories,binding}；execute:{version,reverted:true,mode,docs_anchor,host_anchor,removed_versions,rollback:{kind,restored_files,invalidated_tdds,invalidated_tests,remote_changed:false}}。 |
| 参数/编码 | 只接受本节列出参数；JSON 文件须为可读的严格 UTF-8 对象，未知字段和非法组合返回 `USAGE_ERROR`。 |
| 退出码 | 外层ok=true退出0，ok=false退出1；业务passed/ran/complete/partial另查。 |
| 副作用/错误/重试 | 执行需 `--confirm`。整版本范围撤销未合入轮次，或将双仓恢复到已合入目标自身状态，缺标签/代码绑定先失败；artifacts 仅回退当前未合入版本选定制品，保留设计确认并失效关联回执、TEST 和最终确认；远端不变。 通用输入错误为 `USAGE_ERROR`；来源损坏保留实际 code 和定位；失败先核对公开业务状态与 details，再决定后续调用。 |
| 回退范围与错误 | artifacts 恢复版本起始字节或原不存在状态，不等于 reuse 确认；重新生成后登记回执、运行受影响 TEST 并最终确认。`USAGE_ERROR`、`REVERT_PRECHECK_FAILED`、`STALE_INPUT`、`REVERT_FAILED`、`GIT_FAILED` 或绑定/来源错误保留真实原因。 |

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
ait prd create <id> [--evolution-file <path>] [--context-token <token>] [--file <path>] [legacy正文选项]
~~~

| 参数 | 必填/默认/语义 |
| --- | --- |
| `<id>` | 必填真实根chunk ID。 |
| `--evolution-file <path>` | 新格式必用；UTF-8 JSON EvolutionInput。analyze取完整背景，apply提交完整decisions/graph。 |
| `--context-token <token>` | analyze不提供；apply必填，取同意图公开context_token。 |
| `--file <path>` | 缺省按根ID选当前层文件；模块名内部用_，父子名字连接用-，不允许绝对路径/..。 |
| `--content <text>` | 仅legacy；显式空串仍是写请求。 |
| `--content-file <path>` | 仅legacy；UTF-8正文，和--content互斥。 |
| `--action <add\|modify>` | 仅legacy；已有ID默认modify，其他add。 |
| `--overrides <id>` | 仅legacy根替换。 |
| `--skip-context` | 仅legacy显式跳过；不能绕新格式完整决定。 |

| 结果与执行 | 规约 |
| --- | --- |
| Node映射 | `core.prd.create` |
| 成功data | {mode:"discussion-context",version,layer,id,parent,background,context_token,evolution}或{mode:"written",layer,id,file,chunks,edges,phase,evolution}。 |
| 参数/编码 | 只接受本节列出参数；JSON 文件须为可读的严格 UTF-8 对象，未知字段和非法组合返回 `USAGE_ERROR`。 |
| 退出码 | 外层ok=true退出0，ok=false退出1；业务passed/ran/complete/partial另查。 |
| 副作用/错误/重试 | 仅活动版本；PRD原诉求userRequest必填，分析完整唯一PRD。 analyze只读，apply完整增改删留；新格式content/skip等旧参数拒绝。 通用输入错误为 `USAGE_ERROR`；来源损坏保留实际 code 和定位；失败先核对公开业务状态与 details，再决定后续调用。 |

PRD的evolution JSON禁止originId/originResolution；先分析唯一完整PRD及本轮原诉求。返回下层pending_origins后由FSD/TDD各自决定，不让PRD替下层删除或重新生成。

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
| 成功data | `{version:string,confirmed:string[],phase:VersionPhase}`，confirmed 是本层确认的 chunk ID 数组。 |
| 参数/编码 | 只接受本节列出参数；JSON 文件须为可读的严格 UTF-8 对象，未知字段和非法组合返回 `USAGE_ERROR`。 |
| 退出码 | 外层ok=true退出0，ok=false退出1；业务passed/ran/complete/partial另查。 |
| 副作用/错误/重试 | 确认当前层设计并推进阶段，不运行测试、不提交 Git；未完成影响、缺 TEST、孤儿或跨层非法关系不能通过。 通用输入错误为 `USAGE_ERROR`；来源损坏保留实际 code 和定位；失败先核对公开业务状态与 details，再决定后续调用。 |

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
ait fsd create <id> [--parent <chunk>] [--evolution-file <path>] [--context-token <token>] [--file <path>] [legacy正文选项]
~~~

| 参数 | 必填/默认/语义 |
| --- | --- |
| `<id>` | 必填真实根chunk ID。 |
| `--parent <chunk>` | 首个根FSD指PRD根；既有归属可由图确定。 |
| `--evolution-file <path>` | 新格式必用；UTF-8 JSON EvolutionInput。analyze可带originId；origin apply须同originId及originResolution:{action:"retain"\|"modify"\|"delete"}，analyze/current禁止resolution。无新origin命令行flag。 |
| `--context-token <token>` | analyze不提供；apply必填，取同意图公开context_token。 |
| `--file <path>` | 缺省按根ID选当前层文件；模块名内部用_，父子名字连接用-，不允许绝对路径/..。 |
| `--content <text>` | 仅legacy；显式空串仍是写请求。 |
| `--content-file <path>` | 仅legacy；UTF-8正文，和--content互斥。 |
| `--action <add\|modify>` | 仅legacy；已有ID默认modify，其他add。 |
| `--overrides <id>` | 仅legacy根替换。 |
| `--skip-context` | 仅legacy显式跳过；不能绕新格式完整决定。 |

| 结果与执行 | 规约 |
| --- | --- |
| Node映射 | `core.fsd.create` |
| 成功data | {mode:"discussion-context",version,layer,id,parent,background,context_token,evolution}或{mode:"written",layer,id,file,chunks,edges,phase,evolution}。 |
| 参数/编码 | 只接受本节列出参数；JSON 文件须为可读的严格 UTF-8 对象，未知字段和非法组合返回 `USAGE_ERROR`。 |
| 退出码 | 外层ok=true退出0，ok=false退出1；业务passed/ran/complete/partial另查。 |
| 副作用/错误/重试 | 仅活动版本；继承PRD原始诉求，禁止另传userRequest。 analyze只读，apply完整增改删留；新格式content/skip等旧参数拒绝。 通用输入错误为 `USAGE_ERROR`；来源损坏保留实际 code 和定位；失败先核对公开业务状态与 details，再决定后续调用。 |

originId取同版本公开pending_origins[].id。分析包含整份原文件每chunk的required_decisions、原PRD链/依赖/TEST和当前PRD；提交须逐块显式决定。原父已delete可用于原闭包讨论；retain/modify恢复current须有真正current父。context_token 绑定本次完整来源和意图；跨调用来源改变须重新分析。来源缺坏或歧义拒绝，不解析私有 token 或替换 hash。

### `fsd confirm`

~~~text
ait fsd confirm [--review-context | --review-file <path>]
~~~

| 参数 | 必填/默认/语义 |
| --- | --- |
| `--review-context` | 只读取得完整InterfaceReviewContext，和--review-file互斥。 |
| `--review-file <path>` | UTF-8 JSON InterfaceReviewSubmission；指纹/所有判据与上下文匹配。 |

| 结果与执行 | 规约 |
| --- | --- |
| Node映射 | `core.fsd.confirm` |
| 成功data | 上下文分支:{protocol,version,rule_version,request_fingerprint,targets,sources}；确认分支:{version,confirmed:string[],phase,interface_review?}。 |
| 参数/编码 | 只接受本节列出参数；JSON 文件须为可读的严格 UTF-8 对象，未知字段和非法组合返回 `USAGE_ERROR`。 |
| 退出码 | 外层ok=true退出0，ok=false退出1；业务passed/ran/complete/partial另查。 |
| 副作用/错误/重试 | 确认当前层设计并推进阶段，不运行测试、不提交 Git；未完成影响、缺 TEST、孤儿或跨层非法关系不能通过。 通用输入错误为 `USAGE_ERROR`；来源损坏保留实际 code 和定位；失败先核对公开业务状态与 details，再决定后续调用。 |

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
ait tdd create <id> [--parent <chunk>] [--evolution-file <path>] [--context-token <token>] [--file <path>] [legacy正文选项]
~~~

| 参数 | 必填/默认/语义 |
| --- | --- |
| `<id>` | 必填真实根chunk ID。 |
| `--parent <chunk>` | 普通TDD指唯一叶FSD责任chunk；测试TDD可直接指该模块TEST。已有合法关系可从图取得；旧测试TDD跨父重入必须明确指定当前已确认的新父模块TEST。 |
| `--evolution-file <path>` | 新格式必用；UTF-8 JSON EvolutionInput。analyze可带originId；origin apply须同originId及originResolution:{action:"retain"\|"modify"\|"delete"}，analyze/current禁止resolution。无新origin命令行flag。 |
| `--context-token <token>` | analyze不提供；apply必填，取同意图公开context_token。 |
| `--file <path>` | 缺省按根ID选当前层文件；模块名内部用_，父子名字连接用-，不允许绝对路径/..。 |
| `--content <text>` | 仅legacy；显式空串仍是写请求。 |
| `--content-file <path>` | 仅legacy；UTF-8正文，和--content互斥。 |
| `--action <add\|modify>` | 仅legacy；已有ID默认modify，其他add。 |
| `--overrides <id>` | 仅legacy根替换。 |
| `--skip-context` | 仅legacy显式跳过；不能绕新格式完整决定。 |

| 结果与执行 | 规约 |
| --- | --- |
| `--evolution-file <path>` | 既有UTF-8 JSON载体；current迁移TDD可选includeArtifactPaths密集0/1路径，analyze/apply一致。空/省略兼容，非空分支、完整原carrier及短调用段见下表；不增加flag。 |
| Node映射 | `core.tdd.create` |
| 成功data | {mode:"discussion-context",version,layer,id,parent,background,context_token,evolution}或{mode:"written",layer,id,file,chunks,edges,phase,evolution}。 |
| 参数/编码 | 只接受本节列出参数；JSON 文件须为可读的严格 UTF-8 对象，未知字段和非法组合返回 `USAGE_ERROR`。 |
| 退出码 | 外层ok=true退出0，ok=false退出1；业务passed/ran/complete/partial另查。 |
| 副作用/错误/重试 | 仅活动版本；继承PRD原始诉求，禁止另传userRequest。 analyze只读，apply完整增改删留；新格式content/skip等旧参数拒绝。 通用输入错误为 `USAGE_ERROR`；来源损坏保留实际 code 和定位；失败先核对公开业务状态与 details，再决定后续调用。 |

originId取同版本公开pending_origins[].id。分析包含整份原文件每chunk的required_decisions、原PRD链/依赖/TEST和当前PRD；提交须逐块显式决定。原父已delete可用于原闭包讨论；retain/modify恢复current须有真正current父。context_token 绑定本次完整来源和意图；跨调用来源改变须重新分析。来源缺坏或歧义拒绝，不解析私有 token 或替换 hash。

#### tracked-unowned：原文件先讨论，再建立 TDD

此分支用于迁移实例中已跟踪、原图无 TDD 属主的现存 regular file。先从前一步真实 PRD/FSD 讨论的 `evolution.migration.artifacts` 选择一个候选，再调用下列 analyze；不必先盲建 TDD。`old_tdd_root:null` 不是缺源或自动授权，候选枚举也不等于全部纳管。未选、未处置且没有当前 binding 的无属主文件只保护原现场，不要求新增 TDD，不进入 `pending_artifacts` 或公开 `artifact_states`。

| 当前 `tdd create` 的 JSON 字段 | 精确规约 |
| --- | --- |
| analyze / apply 的 `includeArtifactPaths` | 可省略的普通密集 `string[]`，只允许 0 或 1 项。省略、undefined（Node 调用）、JSON 的 `[]` 都是无选择；保持旧请求编码，无选择时省略 `artifact_sources`。JSON 本身没有 undefined，不能传 null。 |
| 唯一规范路径 | 相对项目根，使用 `/`；绝对路径、盘符、反斜杠、NUL、空段和 `.`/`..` 拒绝。不把路径当 chunk ID 放入 `includeChunkIds`，不放入 `version create` 的 migration 文件。 |
| 分支限制 | 非空只用于 `spec-migration/1` 活动版本的 TDD current scope，无 `originId`、`originResolution` 或 continuation 选择。PRD/FSD/decompose、普通版本和 origin 分支不能用此字段选择原文件。没有新的 CLI flag 或 capability。 |
| analyze 返回 | 原 `mode="discussion-context"`、`background`、`context_token` 及完整 `evolution`；`evolution.migration.artifact_sources` 恰一项。background 的独立原制品区段同样完整包含原载体，不摘要、不截断，不混入 chunk `sources` 或虚构旧 TDD。 |
| 同一次 apply | 原 `id/parent/file`、单一路径及原 `--context-token` 保持。JSON 中同批完整 `decisions/graph/migration` 在本 TDD scope 建立唯一路径绑定，并对原 path/hash 明确 reuse 或 regenerate；换路径、跨scope、双 owner 或缺原来源消费会被 core 拒绝。 |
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
    if ($disposition.before_sha256 -cne $source.sha256 -or
        $disposition.target_tdd_root -cne $context.evolution.scope.root_id -or
        $disposition.action -notin @('reuse', 'regenerate')) { throw '处置不属于本scope' }
    $bindings = @($proposal.graph.artifacts.set | Where-Object {
        $_.tdd_root -ceq $context.evolution.scope.root_id -and $_.target_file -ceq $source.path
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

完成 apply 后仍按公开 pending 完成本层设计、`tdd confirm`、需要的真实生成/回执及全部 required runs。普通后继版本从完整 PRD 开始 keep/modify，并保留真实原迁移 reuse 来源；历史来源与当前文件观察不能相互替换。上段只演示请求传递和完整载体消费，不能当作实际接管或验收已通过。

| 旧测试TDD跨父重入 | 既有命令及JSON载体的完整规则 |
| --- | --- |
| 命令锚点与阶段 | 沿用`tdd create <原root_id> --file <原file> --parent <新模块TEST> --evolution-file <UTF-8 JSON>`。新父必须是真实current、在当前FSD确认依据中已接受的模块TEST；只有已确认FSD后的TDD开放阶段可提交。analyze与apply使用相同原根、规格文件和新父；不增加CLI路由或origin专用flag。 |
| analyze/apply | analyze文件仅传既有`protocol/kind/originId`，取得完整原文件、原PRD链、TEST、当前来源、`required_decisions`及`context_token`。apply文件含相同`originId`、`originResolution:{action:"retain"或"modify"}`、完整`decisions/graph`；命令再传原`--context-token`。FSD/TDD不另传`userRequest`。 |
| 原文件完整决定 | 逐项使用本次`required_decisions[].before_hash`；retain对原文件全部chunk keep并保全原raw，modify仅逐块keep/modify。本分支不把旧ID作add，不增删原chunk、不rename根或file，不换原制品target。无需自报内部确认身份，core 验证原来源和本轮已确认父模块依据。 |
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
| 成功data | `{version:string,confirmed:string[],phase:VersionPhase}`，confirmed 是本层确认的 chunk ID 数组。 |
| 参数/编码 | 只接受本节列出参数；JSON 文件须为可读的严格 UTF-8 对象，未知字段和非法组合返回 `USAGE_ERROR`。 |
| 退出码 | 外层ok=true退出0，ok=false退出1；业务passed/ran/complete/partial另查。 |
| 副作用/错误/重试 | 确认当前层设计并推进阶段，不运行测试、不提交 Git；未完成影响、缺 TEST、孤儿或跨层非法关系不能通过。 通用输入错误为 `USAGE_ERROR`；来源损坏保留实际 code 和定位；失败先核对公开业务状态与 details，再决定后续调用。 |

确认前用`ait version status <version> --inspect`核对`evolution.pending`及`pending_origins`。正文修改后新建的本文件TEST待办必须在修改完成后重新analyze、完整决定再apply；同批原keep、重入成功或绑定追加均不代替这次再审。处理真实待办后才confirm，不以重复confirm或无条件revert消除待办。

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
ait fsd decompose <parentSplit> <childRootId> [--evolution-file <path>] [--context-token <token>] [--file <path>] [legacy正文选项]
~~~

| 参数 | 必填/默认/语义 |
| --- | --- |
| `<parentSplit>` | 必填父FSD模块边界chunk。 |
| `<childRootId>` | 必填新子模块根ID。 |
| `--evolution-file <path>` | 新格式必用；UTF-8 JSON EvolutionInput。analyze可带originId；origin apply须同originId及originResolution:{action:"retain"\|"modify"\|"delete"}，analyze/current禁止resolution。无新origin命令行flag。 |
| `--context-token <token>` | analyze不提供；apply必填，取同意图公开context_token。 |
| `--file <path>` | 缺省按根ID选当前层文件；模块名内部用_，父子名字连接用-，不允许绝对路径/..。 |
| `--content <text>` | 仅legacy；显式空串仍是写请求。 |
| `--content-file <path>` | 仅legacy；UTF-8正文，和--content互斥。 |
| `--action <add\|modify>` | 仅legacy；已有ID默认modify，其他add。 |
| `--overrides <id>` | 仅legacy根替换。 |
| `--skip-context` | 仅legacy显式跳过；不能绕新格式完整决定。 |

| 结果与执行 | 规约 |
| --- | --- |
| Node映射 | `core.fsd.decompose` |
| 成功data | Discussion 或 DecomposeWritten，完整字段见后文；新格式各分支必有 evolution。 |
| 参数/编码 | 只接受本节列出参数；JSON 文件须为可读的严格 UTF-8 对象，未知字段和非法组合返回 `USAGE_ERROR`。 |
| 退出码 | 外层ok=true退出0，ok=false退出1；业务passed/ran/complete/partial另查。 |
| 副作用/错误/重试 | 不接受--parent/--version；新格式图通过显式chunk ID连边，递归层数不限。完整上游/原文取自public context。 通用输入错误为 `USAGE_ERROR`；来源损坏保留实际 code 和定位；失败先核对公开业务状态与 details，再决定后续调用。 |

originId取同版本公开pending_origins[].id。分析包含整份原文件每chunk的required_decisions、原PRD链/依赖/TEST和当前PRD；提交须逐块显式决定。原父已delete可用于原闭包讨论；retain/modify恢复current须有真正current父。context_token 绑定本次完整来源和意图；跨调用来源改变须重新分析。来源缺坏或歧义拒绝，不解析私有 token 或替换 hash。

### `codegen prepare`

~~~text
ait codegen prepare <tddRootId> [--version <v>] [--artifact-action delete]
~~~

| 参数 | 必填/默认/语义 |
| --- | --- |
| `<tddRootId>` | 必填实际唯一TDD根，包含测试TDD。 |
| `--version <v>` | 可省略；新格式取唯一活动版本，显式版本须真实匹配。 |
| `--artifact-action delete` | 可省略为write；delete仅退役原绑定，不可任意删除。 |

| 结果与执行 | 规约 |
| --- | --- |
| Node映射 | `core.delivery.prepare` |
| 成功data | {bundle_path,sha256,bytes,version,target_file,tdd_root,source_file,generation_token,artifact_action?,before_artifact_sha256?}。 |
| 参数/编码 | 只接受本节列出参数；JSON 文件须为可读的严格 UTF-8 对象，未知字段和非法组合返回 `USAGE_ERROR`。 |
| 退出码 | 外层ok=true退出0，ok=false退出1；业务passed/ran/complete/partial另查。 |
| 副作用/错误/重试 | 固定 output:file，组装并登记完整生成交付；不调用模型、不生成或删除目标。核完整文件bytes/SHA及全正文后单目标执行。 通用输入错误为 `USAGE_ERROR`；来源损坏保留实际 code 和定位；失败先核对公开业务状态与 details，再决定后续调用。 |

pending-origin的write/delete均拒绝且无generation_token；只有TDD整文件明确delete形成唯一approved-retirement并完成TDD确认后，才可显式delete交付。bundle完整包含旧TDD/TEST、原PRD与祖先和路径依赖公共接口。退役所需原来源缺失时报 `SOURCE_MISSING`；不能用当前裸 hash 伪填，必须有真实原设计、绑定与字节依据。

### `codegen receipt`

~~~text
ait codegen receipt --generation-token <token> [--artifact-action delete]
~~~

| 参数 | 必填/默认/语义 |
| --- | --- |
| `--generation-token <token>` | 必填prepare公开结果，不能自造。 |
| `--artifact-action delete` | 删除交付必须同样显式；普通写入省略。 |

| 结果与执行 | 规约 |
| --- | --- |
| Node映射 | `core.generation.registerReceipt` |
| 成功data | write:{version,tdd_root,target_file,bundle_sha256,artifact_sha256,generated_at}；delete:{version,tdd_root,target_file,bundle_sha256,artifact_action:"delete",artifact_state:"absent",before_artifact_sha256,deleted_at}。 |
| 参数/编码 | 只接受本节列出参数；JSON 文件须为可读的严格 UTF-8 对象，未知字段和非法组合返回 `USAGE_ERROR`。 |
| 退出码 | 外层ok=true退出0，ok=false退出1；业务passed/ran/complete/partial另查。 |
| 副作用/错误/重试 | core读真实制品/不存在状态，不接受自报hash；写原回执，同token同字节幂等；旧merged token不得写。 通用输入错误为 `USAGE_ERROR`；来源损坏保留实际 code 和定位；失败先核对公开业务状态与 details，再决定后续调用。 |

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
| 成功data | {enforcement,passed,findings:[{code,message,tdd_root,target_file}]}。 |
| 参数/编码 | 只接受本节列出参数；JSON 文件须为可读的严格 UTF-8 对象，未知字段和非法组合返回 `USAGE_ERROR`。 |
| 退出码 | 外层ok=true退出0，ok=false退出1；业务passed/ran/complete/partial另查。 |
| 副作用/错误/重试 | 只读；检查策略与全部findings，不能只看外层ok或report下passed。历史绑定与current drift分开。 通用输入错误为 `USAGE_ERROR`；来源损坏保留实际 code 和定位；失败先核对公开业务状态与 details，再决定后续调用。 |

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
| `--version <v>` | 缺省基线存储图，指定对应版本存储图。 |

| 结果与执行 | 规约 |
| --- | --- |
| Node映射 | `core.graph.export` |
| 原来源结果 | 显式flag时必有pending_origins/origin_edges，合法空=[]；默认省略这两键。原边按origin_id/source VersionRef独立，永不混入current edges。 |
| 成功data | 存储图{version,updated,specs,edges}，端点可能为存储URI。 |
| 参数/编码 | 只接受本节列出参数；JSON 文件须为可读的严格 UTF-8 对象，未知字段和非法组合返回 `USAGE_ERROR`。 |
| 退出码 | 外层ok=true退出0，ok=false退出1；业务passed/ran/complete/partial另查。 |
| 副作用/错误/重试 | 只读，与query组合视图不同；不提供DOT或HTML，调用方可自己绘图。 通用输入错误为 `USAGE_ERROR`；来源损坏保留实际 code 和定位；失败先核对公开业务状态与 details，再决定后续调用。 |

省略version仍读取baseline存储图及同一baseline原来源，不改成活动版本。需要工作版本必须显式--version；原文件range/source hash和origin_id来自公开投影，不能从文件名、最大版本或时间推断。

### `specgraph validate-new-model`

~~~text
ait specgraph validate-new-model [--version <v>]
~~~

| 参数 | 必填/默认/语义 |
| --- | --- |
| `--version <v>` | 缺省当前活动/基线，显式选择指定规格视图；不切换工作树。 |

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
| `<query>` | 必填，可为空字符串；shell引号传单参数。 |
| `--scope <value>` | 缺省baseline。 |
| `--regexp` | 缺省false；正则非法USAGE_ERROR，普通查询按字面。 |

| 结果与执行 | 规约 |
| --- | --- |
| Node映射 | `core.search.query` |
| 成功data | {query,count,hits:[{chunkId,file,heading,version,matches}]}。 |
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
| 副作用/错误/重试 | 只读，非统计；错误仍单JSON/exit1。 通用输入错误为 `USAGE_ERROR`；来源损坏保留实际 code 和定位；失败先核对公开业务状态与 details，再决定后续调用。 |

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
~~~

| 参数 | 必填/默认/语义 |
| --- | --- |
| `<command>` | 必填，一个shell命令参数；plan每run可覆盖。 |
| `--plan-file <path>` | 新格式完整分层验收 UTF-8 JSON AcceptancePlan，仅含 protocol、version、runs；runs 非空，绑定真实 TEST。 |

| 结果与执行 | 规约 |
| --- | --- |
| Node映射 | `core.acceptance.set` |
| 成功data | {command,layered?:AcceptanceStatus}。 |
| 参数/编码 | 只接受本节列出参数；JSON 文件须为可读的严格 UTF-8 对象，未知字段和非法组合返回 `USAGE_ERROR`。 |
| 退出码 | 外层ok=true退出0，ok=false退出1；业务passed/ran/complete/partial另查。 |
| 副作用/错误/重试 | 只写本机有效验收命令与计划，不运行测试；每个 run 的 id/testChunkId 精确对应公开 required_runs，测试 TDD 与 scenario 由图声明。改变命令/计划使相关旧证据失效。 通用输入错误为 `USAGE_ERROR`；来源损坏保留实际 code 和定位；失败先核对公开业务状态与 details，再决定后续调用。 |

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
| 成功data | {ran:boolean,passed:boolean,exitCode:number|null,layered?:AcceptanceStatus}；完整 AcceptanceStatus/TestEvidence 见后文。 |
| 参数/编码 | 只接受本节列出参数；JSON 文件须为可读的严格 UTF-8 对象，未知字段和非法组合返回 `USAGE_ERROR`。 |
| 退出码 | 外层ok=true退出0，ok=false退出1；业务passed/ran/complete/partial另查。 |
| 副作用/错误/重试 | 按合法依赖顺序实际执行已配置的已确认 TEST，保存逐 run 真实证据和日志；命令可能修改文件。ran:false 不等于新测试通过，缺配置、缺 run、skip 或失败不能完成新格式验收；未知结果先等待已启动工作结束并核对状态。 通用输入错误为 `USAGE_ERROR`；来源损坏保留实际 code 和定位；失败先核对公开业务状态与 details，再决定后续调用。 |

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
| 成功data | {command,layered?:AcceptanceStatus}，含原公开plan和逐run证据。 |
| 参数/编码 | 只接受本节列出参数；JSON 文件须为可读的严格 UTF-8 对象，未知字段和非法组合返回 `USAGE_ERROR`。 |
| 退出码 | 外层ok=true退出0，ok=false退出1；业务passed/ran/complete/partial另查。 |
| 副作用/错误/重试 | 只读；缺记录与损坏分开；历史按原证据读取，不使用当前制品替代。 通用输入错误为 `USAGE_ERROR`；来源损坏保留实际 code 和定位；失败先核对公开业务状态与 details，再决定后续调用。 |

### `push`

~~~text
ait push [--dry-run] [--git-username <account>]
~~~

| 参数 | 必填/默认/语义 |
| --- | --- |
| `--dry-run` | 缺省false；只本地预览，不认证远端、不保证可推送。 |
| `--git-username <account>` | 可省略，仅HTTP账户提示。 |

| 结果与执行 | 规约 |
| --- | --- |
| Node映射 | `core.publish.push` |
| 成功data | {host:{status,detail},docs:{status,detail},publication?:{planId,complete,dryRun,codePrerequisite,repositories:[{name,status,commit,code,error,dirty,refs:[{kind,source,destination,status,expectedCommit,observedCommit,code,error}]}]}}。 |
| 参数/编码 | 只接受本节列出参数；JSON 文件须为可读的严格 UTF-8 对象，未知字段和非法组合返回 `USAGE_ERROR`。 |
| 退出码 | 外层ok=true退出0，ok=false退出1；业务passed/ran/complete/partial另查。 |
| 副作用/错误/重试 | host先docs后，按原已记录短标签发布；逐ref partial/unknown/not-run不可丢，失败不回滚成功远端、不force、不扫v*。 通用输入错误为 `USAGE_ERROR`；来源损坏保留实际 code 和定位；失败先核对公开业务状态与 details，再决定后续调用。 |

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

仓库地址支持完整的 `https://authority/path`、`ssh://authority/path`、scp 样式、完整 `file://` URL 和绝对本地路径。`https`/`ssh` 地址必须明确包含 `://`、authority 和路径；单斜杠或无斜杠形式（例如 `https:/host/x`、`https:host/x`）、反斜杠、未编码空白和 Markdown 链接包装都会被拒绝，不能依赖 URL 解析器自动纠正后再把畸形原文交给 Git。相对路径、以 `-` 开头、含控制字符、内嵌凭据、查询参数或片段的 URL，以及 `ext::` 等 external remote helper 地址也会被拒绝；SSH 的普通用户名可用。Windows 绝对本地路径中的空格、中文和反斜杠按本地路径处理，不套用远端 URL 规则。分支名必须是安全 Git ref，不能是选项或 `@{-1}` 一类历史表达式。

CLI 将通过校验的地址原样交给 Git；规范化只用于身份比较，不改写传输参数。来源核对及成功结果中的 `host.url` / `docs.url` 读取各仓本地配置里唯一的 `remote.origin.url` 原始值。Git 可按用户已有的 `url.*.insteadOf` 配置选择实际传输端点，但这种传输重写不会改变声明的 origin，也不会改变仓库来源身份；AIT 不禁用、修改或保存该映射。若原始 `remote.origin.url` 被真实改动、缺失、重复或变得非法，身份核对仍会拒绝。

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

```powershell
New-Item -ItemType Directory -Path 'restored-project' | Out-Null
Set-Location 'restored-project'
ait clone 'https://example.invalid/team/project-docs.git' `
    --host-url 'git@example.invalid:team/project.git' `
    --branch 'release' --docs-branch 'docs-release' `
    --git-username 'release-bot'
```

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

`path` 是 `project-docs/.meta/repositories.yaml` 的绝对路径。文件缺失报 `REPOSITORIES_NOT_FOUND`；未知键、坏 YAML、错误 schema、非法地址/分支、`docs.path` 不是 `project-docs`，或 `.meta`/配置文件是符号链接或越界路径时，报 `REPOSITORIES_INVALID`。既有项目没有该文件不影响其它旧命令。

### `ait repos set --host-url <url> --docs-url <url> [--host-branch <branch>] [--docs-branch <branch>]`

`--host-url` 和 `--docs-url` 都必需。命令完整验证后原子替换共享配置；它不合并旧的可选分支，因此省略 `--host-branch` 或 `--docs-branch` 会从新配置中删除对应旧值。成功返回与 `repos show` 相同的 `{path,repositories}`。

此命令只修改 `project-docs/.meta/repositories.yaml`，不修改两仓 Git remote，不 checkout 分支，不自动 commit 或 push。地址和分支采用与 `clone` 相同的安全规则；配置不得保存密码、私钥或带 token 的查询 URL。

`repos show` 显示共享配置声明的地址，`clone` 结果显示实际仓库记录的原始 origin；两者都不是 Git 经 `insteadOf` 展开的传输地址。配置读取与 Git 的传输重写彼此独立，AIT 不据此修改用户 Git 配置。

```powershell
# 维护者从项目根登记双仓关系；文件保存到文档仓，随后审阅并提交。
ait repos set `
    --host-url 'git@example.invalid:team/project.git' `
    --docs-url 'git@example.invalid:team/project-docs.git' `
    --host-branch 'release' `
    --docs-branch 'docs-release'
ait repos show
```



## 完整演进、图与验收约束

先 ait version status --capabilities，确认所需capabilities为1。缺能力的旧0.4.1不能接收新字段；不要通过吞掉USAGE_ERROR后自动退回旧写法启用新协议。新增能力的同版公开JSON完整字段见[Node API参考](node-api.md)，CLI 只使用本页公开 JSON 字段，不要求解析私有 .meta。

| JSON载体 | 字段/默认与约束 |
| --- | --- |
| Evolution analyze | {protocol:'spec-evolution/1',kind:'analyze',userRequest?,includeChunkIds?,includeArtifactPaths?,originId?}；PRD必有本轮原userRequest，FSD/TDD/decompose禁止userRequest；analyze 不带 graph、decisions、migration 或顶层 context-token；原始诉求完整保留。 |
| Evolution apply | {protocol:'spec-evolution/1',kind:'apply',userRequest?,includeChunkIds?,includeArtifactPaths?,decisions,graph,migration?,originId?,originResolution?}；顶层命令传同讨论context_token。原chunk逐个keep/modify/delete，新增才add；旧ID稳定，不能按开发任务一律新建。 |
| 原来源配对 | originId为同版本真实po-身份；仅下层analyze/apply。originResolution={action:"retain"\|"modify"\|"delete"}只在origin apply必填；无缺省动作，普通current/analyze/PRD禁止。 |
| 原来源结果 | pending_origins项含{id,status:"pending-origin",version,source_revision,slice_id,root_id,file,layer,document_sha256,isolation,chunks,artifact,caused_by}；完整字段/UTF-8 range 见本页后文。origin_edges每项含origin_id/version/source_revision/src/dst/rel，不是另一种边。 |
| Decision | add:{id,action:'add',reason,content,placement:{file,after_chunk:string|null}}；modify:{id,action:'modify',reason,before_hash,content,placement?}；keep/delete:{id,action,reason,before_hash}。before_hash取evolution.required_decisions，不用整文件hash替代。 |
| GraphChanges | nodes:{set:[{id,file,layer,containing_chunk,role}],remove:[]}；add/remove:[{src,dst,rel}]；artifacts:{set:[{tdd_root,target_file}],remove:[]}；tests:{set:[TestBinding],remove:[]}；interfaces:{set:[InterfaceBinding],remove:[]}；uses:{set:[DependencyUse],remove:[]}，所有集合明确给出。 |
| TestBinding | {test_chunk,kind:'unit'或'module',test_tdd_roots,subjects,child_tests,unit_targets,runs:[{id,test_tdd_root,scenario_chunk:string|null}]}；test_tdd_roots及run.test_tdd_root使用真实TDD根chunk ID，不是file路径。TEST是受图管理的chunk，单元测试和整个模块验收分开；跨父旧测试TDD仅可按tdd create表向唯一新父追加本根和自身TEST的唯一新run。 |
| InterfaceBinding | {boundary_chunk,symbol,definition_chunk,implementation_chunk}；DependencyUse:{consumer_chunk,provider_chunk,symbols,boundary_consumer,boundary_provider}。 |
| AcceptancePlan | {protocol:'spec-evolution/1',version,runs:[{id,testChunkId,command?,after?:string[],timeoutMs?}]}；command缺省命令位置参数，after缺省[]，timeoutMs缺省600000且为1..2147483647整数。id/测试来源必须已在图声明，不能另取任意文件。 |
| Review | fsd confirm --review-context返回{protocol,version,rule_version,request_fingerprint,targets,sources}；submission:{protocol:'interface-review/1',mutationId,requestFingerprint,reviewer:{kind,identity},items}。每个item匹配targetChunk/sourceFingerprint，完整 checks/scenarios/anchors 见本页后文。 |
| Migration | version create的baselineFingerprint来自preflight；每层apply的migration逐项处置原chunks/artifacts/auxiliary_files，不能把整份候选图直接写.meta。 |
| 原制品选择/输出 | includeArtifactPaths仅在当前迁移TDD按上表选择一个原文件，analyze/apply同path/token。MigrationContext.artifact_sources?:MigrationArtifactSource[]仅非空选择时恰一项、无选择省字段；候选artifacts不自动变成pending。完整七字段/原 raw 字节与身份见tdd create，不能广播到PRD/FSD或伪成chunk。 |

| 关系 | 规则 |
| --- | --- |
| derives | 唯一PRD向下只关联一个根FSD文件，通过chunk ID表达需求承接。 |
| decomposes | FSD chunk→子FSD根，每份FSD就是模块；递归层数不限。 |
| details | 叶FSD chunk→唯一文件TDD，TDD→唯一制品文件；普通职责同一FSD只能采用decompose或detail之一。TEST可特殊直接details测试TDD。 |
| depends_on | 同父FSD兄弟chunk→chunk；跨子模块依赖提升到共同父FSD的两个边界chunk。类型引用只是依赖原因，不是另一种边。 |

所有关系由结构化graph变更交core校验，PRD/FSD/TDD正文不承载关系声明。TDD的target_file由SpecGraph绑定填充；最终修改粒度是文件。无孤儿、完整上游可达PRD、每模块TEST、TDD单元TEST以及唯一制品属主都由core门禁约束。模块名内部使用下划线，如git_credentials；只有父子模块名字连接用连字符，如ait_core-git_credentials。

codegen prepare包含整份TDD、从PRD开始的完整相关祖先chunk与路径depends_on公共接口；正文/节点/边去重，不枚举全部简单路径。宿主必须完整核验并读取bundle，不能只给模型摘要。每次生成只修改唯一target_file；测试制品也先设计TDD、交付、生成、登记和验收。

FSD和TDD正文提交后，应按公开结果及`version status <version> --inspect`中的真实同层pending逐文件再审，包括修改后自身TEST的新待办。重新取得当前完整analyze上下文，逐项决定全部`required_decisions`；不能机械沿用修改前同批keep、伪造modify或为小验证反复revert。一次只遍历实际取得的有限待办集合；若又产生未关闭设计待办，先停止并分析原因，不无限自动循环。

### JSON 的完整字段与结果分支

下列类型说明 JSON 的结构；`?` 表示可省略，JSON 中不能写 `undefined`。除类型明确允许 `null` 外，不用 null 代替缺省值；未知字段一律拒绝。可选布尔缺省 false，可选选择数组缺省 []；GraphChanges 的各集合必须显式给出，空变更写 []。版本输入为 `vMAJOR.MINOR`。规格路径相对当前规格层解析，制品路径相对项目根解析；不能把文件路径当作 chunk ID。以下信息和命令表一起构成 CLI 契约，不需要穿透源码。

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
type PendingScope = {root_id:string;file:string;layer:Layer;causes:string[];reason:string};
type ArtifactBinding = {tdd_root:string;target_file:string};
type TestBinding = {
  test_chunk:string;kind:'unit'|'module';test_tdd_roots:string[];subjects:string[];
  child_tests:string[];unit_targets:string[];
  runs:{id:string;test_tdd_root:string;scenario_chunk:string|null}[]
};
type InterfaceBinding = {boundary_chunk:string;symbol:string;definition_chunk:string;implementation_chunk:string};
type DependencyUse = {consumer_chunk:string;provider_chunk:string;symbols:string[];boundary_consumer:string;boundary_provider:string};
type EvolutionContext = {
  protocol:'spec-evolution/1';original_request:string;source_revision:string;
  scope:{root_id:string;file:string;layer:Layer};required_decisions:{id:string;before_hash:string}[];
  sources:SourceItem[];relations:Edge[];before_relations:Edge[];pending:PendingScope[];
  bindings:{artifacts:ArtifactBinding[];tests:TestBinding[]};
  before_bindings:{artifacts:ArtifactBinding[];tests:TestBinding[]};
  interfaces:InterfaceBinding[];dependency_uses:DependencyUse[];
  before_interfaces:InterfaceBinding[];before_dependency_uses:DependencyUse[];
  required_test_targets:string[];allowed_new_root:string;
  migration?:MigrationContext;pending_origins?:PendingOrigin[]
};
type EvolutionApplied = {
  protocol:'spec-evolution/1';revision:string;
  decisions:{id:string;action:'add'|'modify'|'delete'|'keep'}[];
  pending:PendingScope[];staged_deletions:string[];
  migration?:MigrationProgress;pending_origins?:PendingOrigin[]
};
type MigrationDispositions = {
  protocol:'spec-migration/1';
  chunks:{source_id:string;before_hash:string;action:'retain'|'replace'|'retire';target_ids:string[];reason:string}[];
  artifacts:{source_path:string;before_sha256:string;action:'reuse'|'regenerate'|'retire';target_tdd_root:string|null;reason:string}[];
  auxiliary_files:{path:string;before_sha256:string;action:'keep'|'archive';reason:string}[]
};
type MigrationVersion = {protocol:'spec-migration/1';baseline_fingerprint:string;
  source_profile:'legacy-v019';target_profile:'spec-evolution/1'};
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
  artifact_states:{source_path:string;target_tdd_root:string|null;action:'reuse'|'regenerate'|'retire';
    status:'pending'|'verified'|'stale';before_sha256:string;current_sha256:string|null;evidence_id:string|null}[]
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
type AcceptanceRun = {id:string;testChunkId:string;command?:string;after?:string[];timeoutMs?:number};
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
  required_runs:{id:string;test_chunk:string;test_tdd_root:string;scenario_chunk:string|null}[];
  uncovered_runs:string[];plan:AcceptancePlan|null;evidence:TestEvidence[];complete:boolean
};
```

`sources.content` 是完整正文；`covered_chunks` 说明公共接口投影覆盖哪些 chunk。`PendingOrigin.chunks.range` 是完整 UTF-8 半开字节区间，不是字符位置。`includeChunkIds` 只补充真实只读依据，不裁减自动来源或扩大写集，analyze/apply 应保持同选择；`includeArtifactPaths` 的非空范围按前文 TDD 表。`migration` 只在显式迁移 apply 中按当前层提供。PRD 的 userRequest 必填且保留原话；FSD/TDD/decompose 继承它。

审阅的 mutationId 是调用方保存的普通审阅记录身份，不参与其他命令。requestFingerprint、sourceFingerprint、targetChunk 和 anchors 均取本次公开审阅来源；逐个覆盖要求的判据和场景，不能用一个总“通过”替代。failure_recovery 是既有场景分类；GitCredentialRequest.attempt 是正常凭据回调次数，两者继续保留各自业务含义。

AcceptanceRun.id 必须是 1–128 个字母、数字、下划线或连字符；testChunkId 与 id 精确匹配 required_runs。command 省略使用 acceptance set 的命令，after 缺省 []，timeoutMs 缺省 600000 毫秒且为 1..2147483647 整数。core 自动加入单元→模块→父模块的前置，after 不能移除它。一个进程结果只对应其声明的 run，不复制子层通过给父层。legacy 无命令的 `{ran:false,passed:true,exitCode:null}` 不表示实际测试通过；新格式缺计划、缺 run、skip 或失败均不能 complete。

| 结果中的复合字段 | 完整结构与含义 |
| --- | --- |
| Discussion | `{mode:'discussion-context',version:string,layer:Layer,id:string,parent:string\|null,background:string,context_token:string,evolution?:EvolutionContext}`；新格式 analyze 必有 evolution。 |
| Written | `{mode:'written',layer:Layer,id:string,file:string,chunks:string[],edges:Edge[],phase:VersionPhase,audit?:{skip_context:true,at:string},evolution?:EvolutionApplied}`。 |
| DecomposeWritten | `{mode:'written',src:string,dst:string,rel:'decomposes',file:string,phase:VersionPhase,audit?:{skip_context:true,at:string},evolution?:EvolutionApplied}`；没有 version/id/chunks 字段。 |
| VersionPhase | 新写流程使用 empty、prd-creating、prd-confirm、fsd-creating、fsd-confirm、tdd-creating、tdd-confirm、merged；最终确认在 tdd-confirm 上由 confirmation.valid 表达。prd_locked、impl_locked、coding、version-confirmed、recovery-pending 为历史兼容读值。 |
| inspection.confirmation | `{state:'missing'\|'valid'\|'stale'\|'not_applicable',plan_fingerprint:string\|null,current_fingerprint:string\|null,planned_operations:number}`。 |
| inspection.bindings | `{docs_ref:string\|null,docs_commit:string\|null,code_base:string\|null,code_result:string\|null,docs_anchor_resolvable:boolean\|null,host_anchor_resolvable:boolean\|null}`。 |
| inspection.evolution | 可选 `{protocol:'spec-evolution/1',original_request:string\|null,revision:string,pending:PendingScope[],migration?:MigrationProgress,pending_origins?:PendingOrigin[]}`。 |
| inspection.recovery | 旧历史只读 `{state:'none'\|'recorded',phase:'prepared'\|'applying'\|'compensating'\|'recovery_pending'\|null,diagnostic:string\|null}`；新格式固定 none/null/null。 |
| RollbackPreview | `{version,preview:true,scope,paths:string[],fingerprint,issues:{code,message}[],repositories:{name:'docs'\|'host',directory,current_commit:string\|null,target_commit,changed_paths:string[]}[],binding:{docs_commit,code_commit,docs_ref}\|null}`；预览完全不落盘。 |
| RollbackResult | `{kind:'version'\|'artifacts'\|'layer',layer?:Layer,restored_files:string[],invalidated_tdds:string[],invalidated_tests:string[],remote_changed:false}`。 |
| 存储图 SpecGraph | `{version:number,updated:string\|null,specs:{uri,title,type,version,chunk_id,file,metadata:Record<string,unknown>}[],edges:{src,dst,rel,weight:number,metadata:Record<string,unknown>}[]}`；除标注 number/null/Record 的字段外均为 string。query 的 ViewEdge 为 `{src,dst,rel,metadata}`，不含 weight。 |
| GenerationVerification | `{enforcement:'report'\|'block',passed:boolean,findings:{code:string,message:string,tdd_root:string,target_file:string}[]}`；完整检查 findings。 |
| GovernanceFinding | `{code:string,message:string,chunkId?:string,file?:string,targetFile?:string,enforcement:'warn'\|'block'}`；Violation 为 `{code,message,chunkId?,file?,enforcement?}`。 |
| capabilities | 八个能力 spec_evolution、structured_graph、layered_acceptance、scoped_revert、failure_details、interface_review、publication_details、legacy_migration 均为 1；package_version 为真实包版本。 |
| 有效 policy | `{generation_receipts:{enforcement:'report'\|'block'},target_file_existence:{enforcement:'warn'\|'block'},derives_residue:{enforcement:'warn'\|'block'},artifact_scopes:{prefix:string,parent_suffix:string,enforcement:'warn'\|'block',exempt_paths:string[],exempt_test_splits:string[]}[],capabilities?,migration?}`；损坏配置报错，不返回空策略。 |
| policy.migration | 可选 `{source_profile:'legacy-v019',target_profile:'spec-evolution/1',baseline_fingerprint:string,eligible:boolean,blockers:{code,message}[]}`；只读预检，不切换 profile。 |

公开来源缺失、损坏、读取失败和配置损坏分别保留 `SOURCE_MISSING`、`SOURCE_INVALID`、`READ_FAILED`、`CONFIG_UNREADABLE` 等实际 code，不视作合法空结果。规格的正常拒绝包括层未开放、`EVOLUTION_REQUIRED`、`EVOLUTION_INVALID`、`CONTEXT_TOKEN_STALE`、`IMPACT_UNRESOLVED`、`GRAPH_CHANGE_INVALID`；FSD 审阅为 `INTERFACE_REVIEW_REQUIRED/INVALID/STALE/BLOCKED`；最终合入要求 `CONFIRMATION_REQUIRED/STALE` 门禁仍有效；验收配置可报 `ACCEPTANCE_PLAN_REQUIRED/INVALID/STALE`。这些是领域错误，CLI 外层失败退出 1；业务校验通过与否仍按各结果表判断。

## 原文件讨论与图投影

只有specgraph query/export原路由增加--include-pending-origins，无顶层origin命令，也没有--origin-id/--origin-resolution。从显式工作版本export响应选择真实origin，将id放在既有--evolution-file JSON；id/file/父锚点仍用原命令参数。模型必须收到整份background和evolution.sources，不能只看图摘要或root名。

| 阶段 | 输入与结果 |
| --- | --- |
| 找来源 | ait specgraph export --version <工作版本> --include-pending-origins；按pending_origins中的真实file/root_id选原文件。 |
| 讨论 | analyze JSON含protocol/kind/originId；fsd/tdd/decompose不再传userRequest。context_token及每chunk before_hash原样保留。 |
| 决定 | 同一命令目标/父/file和context-token，apply JSON含原originId、明确originResolution、完整decisions及graph。retain/modify关闭该origin；FSD delete关闭父origin但不替子决定；TDD delete转为approved-retirement。 |
| 生成 | pending阶段不能write/delete；本层全部处置后confirm，才按真实active或approved旧binding准备唯一目标；TEST制品同样需要独立TDD/验收。 |
| 返回与失败 | 已知领域失败保留 details/effect/issues；未知传输仅 ok/code/error 三键。先等待已启动工作结束并核对公开状态；来源缺坏或跨调用已改变时停止，按真实原因重新分析。 |

## 完整 PowerShell 调用模板

这段 PowerShell 7 脚本只通过 CLI 调用 AIT。规划和生成由调用方的人或模型完成；core 不提供模型 API。脚本在取得本次完整上下文、审阅和交付后暂停，待真实草稿或制品完成才继续，不能直接把注释当作已执行。Version、PrdRoot、原始 UserRequest 与项目实际 AcceptanceCommand 由调用方明确提供。所有草稿JSON放在宿主草稿目录，避开project-docs。先完整读取每次公开context，再填写本层完整Proposal文件；fsd-tasks.json/tdd-tasks.json是调用方任务清单，不是AIT元数据或新命令。每个task含id、可选parent/file（子模块改为parentSplit/childRootId）与proposalFile；原文件task再带从真实公开投影取得的originId，Proposal含相同identity及明确resolution。TDD任务的artifactAction只可根据批准旧binding显式为delete，普通写入省略。清单必须覆盖真实pending；下层确认门禁会检查完整性。

~~~powershell
param(
    [Parameter(Mandatory)][string]$Version,
    [Parameter(Mandatory)][string]$PrdRoot,
    [Parameter(Mandatory)][string]$UserRequest,
    [Parameter(Mandatory)][string]$AcceptanceCommand,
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
function Apply-Spec([string[]]$BaseArgs,[string]$ProposalFile,[bool]$Prd=$false,[string]$OriginId="") {
    $analyze=@{protocol='spec-evolution/1';kind='analyze'}
    if ($Prd) { $analyze.userRequest=$UserRequest; if ($OriginId) { throw "PRD禁止originId" } }
    elseif ($OriginId) { $analyze.originId=$OriginId }
    $inputFile=Join-Path $DraftRoot 'analyze.json'
    Write-JsonUtf8 $analyze $inputFile
    $context=Invoke-Ait ($BaseArgs+@('--evolution-file',$inputFile))
    if ($context.mode -cne 'discussion-context' -or $null -eq $context.evolution) { throw '缺少完整演进上下文' }
    Write-JsonUtf8 $context (Join-Path $DraftRoot 'current-context.json')
    Write-Host ($context | ConvertTo-Json -Depth 100)
    # 完整读取刚取得的 context/background/sources 后，生成并审阅本次 proposal。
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
    $reviewed=@(); $index=0
    # 只遍历已取得的有限集合；每个文件在正文修改后取得fresh完整context。
    foreach ($pending in $work) {
        $latest=Invoke-Ait @('version','status',$Version,'--inspect')
        if (-not @($latest.evolution.pending | Where-Object { $_.layer -eq $Layer -and $_.file -ceq $pending.file }).Count) { continue }
        $current=Invoke-Ait @('specgraph','query',$pending.root_id,'--version',$Version)
        if (-not $current.found) { throw '原来源须先以originId明确处置，不能伪装新增' }
        $proposalFile=Join-Path $DraftRoot "$Layer-pending-$index-apply.json"
        $null=Apply-Spec @($Layer,'create',$pending.root_id,'--file',$pending.file) $proposalFile
        $reviewed+=@{id=$pending.root_id;file=$pending.file}
        $index++
    }
    $final=Invoke-Ait @('version','status',$Version,'--inspect')
    if (@($final.evolution.pending | Where-Object { $_.layer -eq $Layer }).Count -or @($final.pending_origins | Where-Object { $_.layer -eq $Layer }).Count) {
        throw '本层仍有真实待办，先分析设计；不自动循环或revert'
    }
    return $reviewed
}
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
$null=Invoke-Ait @('version','create',$Version)
$prd=Apply-Spec @('prd','create',$PrdRoot) (Join-Path $DraftRoot 'prd-apply.json') $true
$null=Invoke-Ait @('prd','confirm')
$null=Read-Host '依据已确认 PRD 及真实 pending_origins 填写 fsd-tasks.json 后按 Enter'
$fsdTasks=Get-Content (Join-Path $DraftRoot 'fsd-tasks.json') -Raw -Encoding utf8 | ConvertFrom-Json
foreach ($task in $fsdTasks) {
    if ($task.parentSplit) { $stageArgs=@('fsd','decompose',$task.parentSplit,$task.childRootId) }
    else { $stageArgs=@('fsd','create',$task.id); if ($task.parent) { $stageArgs+=@('--parent',$task.parent) } }
    if ($task.file) { $stageArgs+=@('--file',$task.file) }
    $null=Apply-Spec $stageArgs $task.proposalFile $false $task.originId
}
$null=Review-CurrentPending 'fsd'
$review=Invoke-Ait @('fsd','confirm','--review-context')
Write-JsonUtf8 $review (Join-Path $DraftRoot 'review-context.json')
# 人或模型完整读取所有 sources，按 targets 的真实判据/scenario/anchors 完成审阅。
$null=Read-Host '完成 review.json（mutationId 仅普通审阅记录 ID）后按 Enter'
$null=Invoke-Ait @('fsd','confirm','--review-file',(Join-Path $DraftRoot 'review.json'))
$null=Read-Host '依据已确认模块及真实 pending_origins 填写 tdd-tasks.json 后按 Enter'
$tddTasks=@(Get-Content (Join-Path $DraftRoot 'tdd-tasks.json') -Raw -Encoding utf8 | ConvertFrom-Json)
foreach ($task in $tddTasks) {
    $stageArgs=@('tdd','create',$task.id)
    if ($task.parent) { $stageArgs+=@('--parent',$task.parent) }
    if ($task.file) { $stageArgs+=@('--file',$task.file) }
    $null=Apply-Spec $stageArgs $task.proposalFile $false $task.originId
}
foreach ($reviewed in @(Review-CurrentPending 'tdd')) {
    $existing=@($tddTasks | Where-Object { $_.id -ceq $reviewed.id })
    if (@($existing | Where-Object { $_.artifactAction -eq 'delete' }).Count) { throw 'current再审文件不能同时声明删除' }
    if (-not $existing.Count) { $tddTasks+= $reviewed }
}
$null=Invoke-Ait @('tdd','confirm')
foreach ($task in $tddTasks) {
    $prepareArgs=@('codegen','prepare',$task.id,'--version',$Version)
    if ($task.artifactAction -eq 'delete') { $prepareArgs+=@('--artifact-action','delete') }
    $delivery=Invoke-Ait $prepareArgs
    $bytes=(Get-Item -LiteralPath $delivery.bundle_path).Length
    $hash=(Get-FileHash -LiteralPath $delivery.bundle_path -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($bytes -ne $delivery.bytes -or $hash -cne $delivery.sha256) { throw '完整交付身份不符' }
    $bundle=Get-Content -LiteralPath $delivery.bundle_path -Raw -Encoding utf8
    $targetState=[regex]::Match($bundle,'(?m)^target_state:\s*(loaded|absent|unreadable)\s*$').Groups[1].Value
    if ($targetState -notin @('loaded','absent')) { throw '目标不可读或缺少明确状态，停止生成' }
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
$null=Read-Host '按真实 required_runs 完成 acceptance-plan.json 后按 Enter'
$null=Invoke-Ait @('acceptance','set',$AcceptanceCommand,'--plan-file',(Join-Path $DraftRoot 'acceptance-plan.json'))
$tested=Invoke-Ait @('acceptance','run')
if (-not $tested.ran -or -not $tested.passed -or -not $tested.layered.complete) { throw '模块/单元验收未完整通过' }
$confirmed=Invoke-Ait @('version','confirm',$Version)
if (-not $confirmed.passed -or -not $confirmed.acceptance.passed -or -not $confirmed.acceptance.layered.complete) { throw '最终确认未完整通过' }
$null=Invoke-Ait @('version','merge',$Version)
~~~

第一轮用新版本、完整add设计；第二轮同样从version create与完整PRD analyze开始，Proposal对旧chunk逐项keep/modify/delete，必要时add。context_token、before_hash、revision、generation_token和预览fingerprint都来自真实公开响应，不能填写固定示例字符串。evolution apply 和 AcceptancePlan 只写上述正常字段；审阅 submission 的 mutationId 仅为普通审阅记录 ID。

`Review-CurrentPending`仅对当前有效文件的实际同层待办重新取得完整讨论；调用方须依据刚返回的`current-context.json`生成新的对应`*-pending-*-apply.json`，不能把之前的keep原样冒充后续审阅。原来源由task中的真实originId单独处理；最后仍有本层待办则停止，不反复confirm/revert。额外再审的有效测试TDD同样加入后面的逐文件交付与回执清单。

删除制品的额外步骤：在已批准退役绑定后执行codegen prepare <旧TDD根> --artifact-action delete，完整核验交付，宿主只删除该target_file，然后codegen receipt --generation-token <本次实际token> --artifact-action delete。删除后确认旧路径不存在；core不会替宿主删除未知文件。

主动回退先用 `ait version revert <version> --preview [--rollback-file <同 scope.json>]` 核对范围，保存真实 fingerprint；执行同一 version/scope 时加 `--confirm`，可选传 `--expected-fingerprint <实际 fingerprint>`。失败核对公开状态及真实 details，不自动再次执行。完整示例见后文。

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

显式迁移只从无活动版本的 legacy 基线开始。下面用公开预检指纹构造唯一 migration 文件，然后继续完整 PRD→FSD→TDD 主线；此创建替代正常模板中的 version create，不再创建第二次。首次读取 Python 历史本身不要求此迁移。每层 migration 处置来自该层真实讨论；reuse 经 TDD 确认形成独立证据，regenerate 才走写入 prepare/receipt，旧属主 retire 走批准删除。仅本轮已经处置且需生成/删除的目标加入交付清单，不对已确认 reuse 伪造 write Receipt。

```powershell
$policy=Invoke-Ait @('version','status','--capabilities')
if ($null -eq $policy.migration -or -not $policy.migration.eligible) { throw '当前基线不可迁移' }
$migrationFile=Join-Path $DraftRoot 'migration.json'
Write-JsonUtf8 @{
    protocol='spec-migration/1'
    baselineFingerprint=$policy.migration.baseline_fingerprint
} $migrationFile
$null=Invoke-Ait @('version','create',$Version,'--migration-file',$migrationFile)
# 继续完整 PRD analyze/apply，逐层处置真实 sources/pending_origins。
# 原无属主文件的单一路径选择使用前文 Invoke-TrackedUnownedTdd。
```

主动回退有两个范围。整版本 `{kind:'version'}` 撤销当前未合入轮次，或回到已合入目标自身的文档/代码绑定；artifacts 只恢复当前未合入版本选定 TDD 制品的版本起始状态，保留规格设计并失效受影响回执、TEST 和最终确认。层返工则直接调用 prd/fsd/tdd revert，不传额外参数，保留正文重开该层。所有范围均不改变远端。

```powershell
# $TargetVersion 由调用方从真实版本记录选择；这里预览整版本。
$preview=Invoke-Ait @('version','revert',$TargetVersion,'--preview')
Write-JsonUtf8 $preview (Join-Path $DraftRoot 'version-revert-preview.json')
Write-Host ($preview | ConvertTo-Json -Depth 100)
$null=Read-Host '审阅双仓目标、范围和影响后，决定执行则按 Enter；不执行则退出脚本'
$reverted=Invoke-Ait @('version','revert',$preview.version,'--confirm',
    '--expected-fingerprint',$preview.fingerprint)

# 另一种独立选择：$TddRootIds 来自当前版本公开图中的真实 TDD 根。
$rollbackFile=Join-Path $DraftRoot 'artifacts-rollback.json'
Write-JsonUtf8 @{kind='artifacts';tddRootIds=@($TddRootIds)} $rollbackFile
$preview=Invoke-Ait @('version','revert',$Version,'--preview','--rollback-file',$rollbackFile)
Write-JsonUtf8 $preview (Join-Path $DraftRoot 'artifacts-revert-preview.json')
Write-Host ($preview | ConvertTo-Json -Depth 100)
$null=Read-Host '审阅选定制品范围后，决定执行则按 Enter；不执行则退出脚本'
$reverted=Invoke-Ait @('version','revert',$preview.version,'--confirm',
    '--rollback-file',$rollbackFile,'--expected-fingerprint',$preview.fingerprint)
# 核对 reverted.rollback 中真实 restored_files/invalidated_tdds/invalidated_tests。
# 重新完成受影响的生成/回执和 AIT acceptance，之后正常 confirm/merge。
```

`--expected-fingerprint` 可省略；示例传真实预览值以核对同一范围，不能用固定字符串代替。preview 不写文件或建立用户可管理的内容点。结果未知时先等待已启动工作结束，再用 status/inspect、acceptance show 和 codegen verify 核对实际状态。

| 拒绝示例 | 预期结果 |
| --- | --- |
| `ait init --check --refresh-wrapper` | `USAGE_ERROR`，互斥分支不执行写入。 |
| `ait prd create <真实根> --content x --content-file body.md` | `USAGE_ERROR`，正文来源互斥。 |
| `ait fsd create <真实根> --evolution-file analyze.json --content x` | `USAGE_ERROR`，新旧正文输入互斥。 |
| `ait fsd confirm --review-context --review-file review.json` | `USAGE_ERROR`，只读上下文与提交互斥。 |
| `ait version status --capabilities <真实版本>` | `USAGE_ERROR`，能力查询不接受版本位置参数。 |
| `ait version revert <真实版本>` | `USAGE_ERROR`，执行缺少 confirm；`--preview` 可单独只读调用。 |
| `ait codegen receipt` | `USAGE_ERROR`，缺少真实 generation-token。 |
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
| 回执与验收 | GENERATION_ARTIFACT_MISSING/UNREADABLE/CHANGED与ACCEPTANCE_FAILED不伪造hash/通过；ran:false不是新执行成功。 |
| Git认证 | 原始URL送Git，显示脱敏不替换argv；缺凭据、拒绝、权限不足与传输失败区分，不改TLS/全局网络设置。 |

.meta的docs_ref用简单vx.x短名，在文档提交之前写定，标签直接读取该commit内值创建；code_result绑定实际源码commit。文档Git提交记录不是版本身份的唯一来源。整版本revert a让文档和代码同时到a自身状态；缺tag、目标代码commit或受保护原关系时先拒绝，不能回a父提交或只回文档。push仅选原记录允许的tag/ref，不扫描任意v*，不force，不保证双远端原子性。

source0.4.3过渡版本不安装替换、不代表已发布；本页的可运行契约与真实安装/完整双轮验收证据分开记录。用户项目不会因读状态自动迁移，Claude宿主验证只有明确授权才执行。
