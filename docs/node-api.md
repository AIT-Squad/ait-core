# Node API 参考

`ait-core` 为 Node.js 22 及以上环境提供 ESM API。集成代码从包根导入 `createCoreApi`，通过 `CoreApi` 的 47 个分组方法读写项目；类型也从包根导入。本文介绍随包提供的公开 Node 接口，包括按所选版本读取有效图、登记项目公开接口、纠正顶层 FSD 的既有设计偏差、使用直接 TEST 制品、纠正误登记的测试输入、配置项目运行器及按图执行 TEST，以及在讨论、审阅和生成中使用单份模型阅读正文。ait-pi 和 ait-skill 可从包根使用这些接口。调用 `core.governance.getPolicy()` 读取已安装包报告的 `package_version` 与 `capabilities`，再决定能否采用 `spec-evolution/1`。0.4.1 保留旧调用形态。

```ts
import { createCoreApi } from "ait-core";
import type { ApiResult, CoreApi, CoreProgressEvent } from "ait-core";

const core: CoreApi = createCoreApi();
const result = await core.session.get();
if (result.ok) {
  console.log(result.data.active_version, result.data.phase);
} else {
  console.error(result.code, result.error);
}
```

包根另有用于命令行适配的 `dispatch`，不需要通过它调用 Node 业务能力。内部模块、项目路径结构对象和令牌签发函数不属于公共接口。命令行参数及输出见 [CLI 参考](cli.md)。

## 创建 client 与结果约定

### `createCoreApi(options?: CoreApiOptions): CoreApi`

`options` 可省略，支持 `onProgress`、`onCredential` 和 `gitUsername` 三个可选字段：

```ts
interface CoreApiOptions {
  onProgress?: (event: CoreProgressEvent) => void;
  onCredential?: GitCredentialHandler;
  gitUsername?: string;
}
```

不接受 `cwd`、`root`、`signal` 或其他选项；字段类型非法、`gitUsername` 为空白或含 CR/LF/NUL 时，工厂同步抛出带 `code: "USAGE_ERROR"` 的错误。

client 绑定创建时的 `process.cwd()`，调用方应在宿主项目根目录创建它。项目规格位于该目录下的 `project-docs`；无需自行构造内部路径。包根导入和创建 client 均不执行文件读写、不初始化项目。项目结构在需要它的调用中才解析，因此未初始化的目录仍可调用 `project.init()` 或 `project.init({ check: true })`。client 后续不会随外部 `process.chdir()` 改变目标，也不会自行切换进程目录。

### Git 凭据回调与账号提示

远端 Git 子进程始终以非交互方式运行，不会从 Git 子进程读取用户名或密码。纯本地 Git 命令不查询凭据；SSH 地址使用已经配置的 key 或 agent。HTTP(S) 远端先按有效远端 URL 和可选账号提示查询标准 Git `credential.helper`，已有匹配凭据时直接执行，不调用 `onCredential`。公开仓库的读取可先匿名探测，匿名成功时也不调用回调。

```ts
interface GitCredentialRequest {
  url: string;
  operation: "read" | "write";
  reason: "missing" | "rejected" | "denied" | "unknown";
  username?: string;
  attempt: number;
  canStore: boolean;
}

interface GitCredentialResponse {
  username: string;
  password: string;
  storage?: "store";
}

type GitCredentialHandler = (
  request: GitCredentialRequest,
) => GitCredentialResponse | null | Promise<GitCredentialResponse | null>;
```

`gitUsername` 是此 client 的账号匹配提示，不是密码，也不会改写仓库 URL。它用于选择同一服务上的明确账号；core 不枚举或自动轮试其他已存账号。回调请求只包含安全 URL、操作类型、原因、账号提示、尝试次数和 `canStore`，不会包含已有密码或令牌。`canStore: true` 表示已有有效 helper 可保存凭据；`false` 不会短路请求，回调仍会收到请求，以便宿主询问是否配置标准存储。返回的 `username` 和 `password` 必须非空白且不得含 CR/LF/NUL；`storage` 省略或只能为字面量 `"store"`。

```ts
import { createCoreApi } from "ait-core";
import type {
  GitCredentialRequest,
  GitCredentialResponse,
} from "ait-core";

interface CredentialUi {
  prompt(
    request: GitCredentialRequest,
  ): Promise<GitCredentialResponse | null>;
  confirmPlaintextStore(url: string): Promise<boolean>;
}

export function createAuthenticatedClient(ui: CredentialUi) {
  return createCoreApi({
    gitUsername: "alice",
    async onCredential(request) {
      if (!request.canStore) {
        // 此确认界面须说明标准 Git store 会明文持久化凭据，并显示
        // request.url，明确其配置仅适用于该仓库范围。
        if (!await ui.confirmPlaintextStore(request.url)) return null;
      }
      // UI 自行隐藏 password；不要记录 response 或放入命令行参数。
      const response = await ui.prompt(request);
      if (response === null || request.canStore) return response;
      return { ...response, storage: "store" };
    },
  });
}
```

`onCredential` 在调用方主线程执行，可以异步显示宿主自己的账号选择或秘密输入界面；Git 工作仍在 worker 中等待响应。每次请求最多等待 120 秒。返回 `null` 表示用户取消并得到 `GIT_AUTH_CANCELLED`，不会写入 Git 配置或凭据。回调抛错或超时会转换为安全的 `GIT_AUTH_REQUIRED`，异常文本不会原样回显，以免泄露秘密。回调执行期间不得重入任何写 API；这种重入返回 `USAGE_ERROR`，避免同项目串行队列死锁。只读 API 可以调用，但不构成原远端操作的原子快照。

新凭据优先交给用户已经配置的标准 `credential.helper` 保存并再次读取核验。既有非空 helper 始终保留，即使响应包含 `storage: "store"` 也不会被覆盖。没有有效 helper 时，core 仍以 `canStore: false` 调用 `onCredential`；只有宿主已经明确告知用户 Git 标准 `store` 会把凭据以明文写入用户的 `~/.git-credentials`（或现有 XDG store），并取得明确知情同意后，才可返回 `storage: "store"`。

该显式选择会在用户级/全局 Git 配置中仅为请求的安全 HTTP(S) 仓库 URL 配置标准 `store`，同时为该 URL 配置 `useHttpPath=true`，使新凭据保持仓库路径作用域；不会启用无作用域的全局 helper、改写其他 URL、接受任意 helper 命令或创建 AIT 自有密码库。配置后 core 会重新读取 helper 与 `useHttpPath` 并核验凭据。若响应省略 `storage` 且仍无 helper，则在回调后返回可操作的 `GIT_CREDENTIAL_HELPER_REQUIRED`，不修改全局配置或持久化秘密。返回 `null` 同样不产生任何配置或凭据写入。

AIT 不要求或调用 Git Credential Manager（GCM）；GCM 若恰好是用户配置的标准 helper，可由 Git 自身使用，但不是依赖。无 `onCredential` 时仍会复用已有凭据和匿名读取；确实缺少认证信息则返回 `GIT_AUTH_REQUIRED`，不会弹出 Git 交互提示。

远端错误保留可诊断区分：被拒凭据为 `GIT_AUTH_REJECTED`，明确无权限为 `GIT_REMOTE_ACCESS_DENIED`，404 等无法判断认证还是仓库存在性的情况为 `GIT_REMOTE_ACCESS_UNDETERMINED`，保存后无法读回为 `GIT_CREDENTIAL_STORE_FAILED`。一次已拒凭据最多触发一次受控更新或账号切换；权限不足和原因不明不会自动擦除已有凭据。密码或令牌不会进入业务结果、进度、元数据、仓库 URL 或错误日志。

除同步纯函数 `guard.evaluate` 外，所有分组方法返回 `Promise<ApiResult<T>>`。下文用 `R<T>` 表示这一类型：

```ts
type ApiResult<T extends object> =
  | { ok: true; data: T }
  | { ok: false; code: string; error: string; details?: FailureDetails };

type R<T extends object> = Promise<ApiResult<T>>;
```

输入统一为一个对象，使用 camelCase；无参数方法直接调用即可，不要求传 `{}`。输出保留各业务已有字段名，例如 `context_token`、`target_file`、`exitCode`。调用方应省略不需要的可选字段；不传 `null` 代替缺省值。运行时仍验证字段、枚举和类型，未知字段会返回 `USAGE_ERROR`，不会被静默忽略。公开方法将业务错误转为错误信封；写入前的已知错误保留领域 code；无法取得权威领域终态时返回 `TRANSPORT_RESULT_UNKNOWN`，不能据此推断副作用。

`ok: true` 表示调用正常完成，业务检查仍可能失败：

| 调用 | 仍须检查的业务字段 |
| --- | --- |
| `project.init({ check: true })` | 用 `data.ok` 判断项目是否就绪，读取 `data.missing` 和可选的 `data.wrapper_issue` 了解原因。 |
| `acceptance.run()` | 新格式用 `data.passed`、`data.layered.complete` 和逐项证据判断独立验收整轮结果。`data.ran` 表示本次调用是否有 TEST 实际开始，`data.exitCode` 是按计划顺序汇总的分项退出码。 |
| `graph.validateNewModel()` | 现行规格项目无阻断项时 `data.passed` 为 `true`，旧项目无结构违规时为 `true`。查看 `data.violations`、`data.policy_violations`、`data.warnings`、`data.target_file_missing` 和 `data.derives_residue`。 |
| `generation.verifyReceipts(...)` | `data.passed`、`data.enforcement`、`data.findings`；`report` 策略可带发现通过 |
| `publish.push(...)` | 分别检查 `data.host.status` 与 `data.docs.status`。有 `data.publication` 时，用 `publication.complete` 及逐仓、逐引用结果判断实际发布是否完成。 |

例如 `{ ok: true, data: { ran: true, passed: false, exitCode: 1 } }` 表示验收命令已运行但未通过。不要仅凭外层 `ok` 进入合入步骤。

结果只包含业务事实，不含 `next_action`、`next_call` 或 `required_next_call`。讨论、生成、测试、用户交互和调用顺序由宿主安排；相位、关系、上下文令牌、回执和合入门禁仍由 core 执行。

### 阶段进度与并发边界

```ts
import { createCoreApi } from "ait-core";

const core = createCoreApi({
  onProgress(event) {
    console.error(event.operationId, event.operation, event.stage, event.status);
  },
});
const result = await core.acceptance.run();
```

| `CoreProgressEvent` 字段 | 类型与含义 |
| --- | --- |
| `operationId` | `string`，本次调用的运行标识，不是持久化 AIT 状态 |
| `operation` | `string`，公共方法路径，例如 `version.confirm` |
| `stage` | `"read" \| "validate" \| "assemble" \| "write_bundle" \| "register_delivery" \| "acceptance" \| "git" \| "persist"` |
| `status` | `"started" \| "completed" \| "failed"` |

I/O、扫描、验收和 Git 操作在内部 worker 中执行，宿主事件循环可以继续处理事件。独立验收与版本确认内的验收采用同一隔离执行边界。进度只报告实际阶段，不承诺每次调用出现所有阶段，也不提供百分比或后续操作建议。同一次调用的事件按顺序送达，最终结果信封才是调用结论。库不会自行向宿主 stdout 打印进度或业务输出；示例中的输出由调用方选择。

回调用于展示，其异常不触发业务重试或回滚；不得从回调重入写 API。同一项目按单写者顺序推进，应 `await` 完成本次写调用后再发起下一次。规格写入、生成准备、回执和显式写操作使用同项目串行队列；回退预览只读，不保存配方或业务文件。不要依赖 Promise 或多个 client 实现跨进程并发修改；多次只读调用也不构成原子快照。

API 不提供 `signal`、`AbortSignal`、`cancel`、取消状态或取消错误码。外部终止进程可能已产生文件、Git 或验收副作用；重新开始前读取公开业务状态，核对实际结果。


## 能力、输入分支与生命周期

所有可选字段用省略表达缺省；只有明确包含 null 的字段才接受 null。空数组是确无成员或显式清空指定集合，不等于缺来源或读取失败。参数形态和互斥在探测项目之前校验。业务关系只由 SpecGraph 的 chunk→chunk 边表达，正文不声明 derives/decomposes/details/depends_on；普通 TDD 根及每个 TEST 的 `target_file` 分别由各自唯一的图绑定投影到正文。

| 场景 | 输入与判断 |
| --- | --- |
| 能力握手 | 调用 core.governance.getPolicy()；检查 capabilities 中 spec_evolution、structured_graph、layered_acceptance、scoped_revert、failure_details、interface_review、publication_details、legacy_migration 均为 1，package_version 是实际包版本。选择正文引用前检查 `context_references === 1`，按目标就绪状态安排受理前检查 `chunk_readiness === 1`。选择模型阅读载体前检查 `model_input === 1`。采用项目运行器与逐项图调度前检查 `graph_test_execution === 1`，并确认所选版本使用 `ait-specgraph/2`。各项能力分别判断，缺省时继续按已支持的旧结果形状消费。 |
| 图格式 | 使用 `version.create` 返回的 `graph_schema` 或 `core.version.status({version})` 查询版本格式，并用同一 `version` 导出有效图。新建项目的空基线使用 `ait-specgraph/2`。已有项目普通开版沿用实际基线格式。旧 Node 图 `ait-specgraph/1` 由显式迁移工作版本转换，合入后成为正式基线。两个图格式的演进请求仍使用 `protocol:"spec-evolution/1"`。 |
| 新建版本 | version.create({version}) 只建立版本；prd.create 的 analyze 开始完整 PRD 需求分析。init 只建立空规格状态，没有 PRD/FSD 样板、虚构关系或预建版本。 |
| 旧项目迁移 | init/check/读取保持 legacy-v019。只有 migration.eligible=true、无活动版本、baseline_fingerprint 未漂移时，version.create 的 migration 才进入显式受控迁移；合入前不把候选 profile 写成已迁移基线。 |
| PRD analyze | id 加 evolution:{protocol:'spec-evolution/1',kind:'analyze',userRequest}；返回本项目唯一现行 PRD 的完整正文、本轮用户原话、已有块 ID、图与 `context_token`。`userRequest` 必填，分析和提交使用同一原文。 |
| 后层 analyze | FSD、TDD 及 decompose 继承本轮用户原话。`ait-specgraph/2` 的顶层 FSD 取得完整已确认的 PRD，更下层讨论及制品生成取得本版已确认且仍有效的 PRD 增量，新增包含新正文，修改包含前后正文，空差异给零项。另有实际父职责、目标设计及所需公开接口。 |
| apply | 沿用同一讨论意图、原 `contextToken` 及 PRD 的完整原始 `userRequest`。`decisions` 只提交实际 `add`/`modify`。修改使用模型从完整 PRD 选出的原 ID，可省略 `before_hash`，其余块继承最新工作态。`graph` 提交实际差异，正文无变化时用 `decisions:[]`。顶层 `content`、`action`、`overrides`、`skipContext` 不能与 `evolution` 混用。 |
| 模块分解 | 新图只有 PRD 根到顶层 FSD 根的一条 derives。每份 FSD 表示一个模块，每个普通具体功能 chunk 可分解到子 FSD 根或直接细化到普通 TDD 根。同一具体功能 chunk 的两种去向互斥，兄弟职责可以各自选择，因此同一模块可同时有直属 TDD 与直接子模块。depends_on 连接同父的使用方与提供方。 |
| 接口与测试 | FSD 的 chunk 均保留对外接口区段，各参数、默认值、返回与失败含义列在具体 API 内。新图的 FSD TEST 直接拥有模块验收文件，TDD TEST 直接拥有普通文件的单测文件。每个 TEST 的业务入边及出向规格边为零。旧图的测试 TDD 按该版原绑定解释。 |
| 确认与返工 | PRD→FSD→TDD 逐层确认；FSD confirm 可先只读索取 reviewContext，审阅者提交匹配上下文指纹的完整 review。分层 revert 保留当前正文并重开对应层，失效受影响下游。最终 confirm 核验完整图、有效制品证据及终审轮次的全部 `required_runs`。新轮全量执行，同一未完成轮按已保存且仍有效的结果补验。独立 `acceptance.run()` 单独计轮。 |
| 制品上下文 | 先开唯一活动版本并有效确认本版 TDD，再准备制品或登记回执。普通生成取得目标 TDD 全文、直接上游本层实现职责和逐层父具体功能 chunk。借 FSD 根 ID 导航时只取该 ID。遵循本版 PRD 增量与依赖接口规则。模块 TEST 按本模块的公开契约黑盒验收，TDD TEST 取得被测 TDD、普通制品和必要接口。 |
| 双仓锚点 | .meta 保存目标版本绑定的 code_result 与预写 docs_ref=vx.x。文档提交从该提交内 docs_ref 创建对应 tag。version.revert a 恢复文档与代码到 a 自身状态；缺 tag/代码绑定先拒绝，不猜父提交，不改远端。 |


## 失败与副作用

已知业务失败返回 `{ok:false,code,error,details?}`。`details.effect` 记录实际效果。`none` 表示尚未产生目标效果，`rolled_back` 表示该操作已返回原态，`partial` 表示仍有部分效果。收到 `retryable:true` 后应按该方法核对阶段、来源和实际结果。`issues` 提供错误定位。

| 字段/分支 | 精确含义 |
| --- | --- |
| details.issues | `{code:string,message:string,chunk_id?:string,file?:string}[]`；保留全部可公开定位，不含秘密。 |
| TRANSPORT_RESULT_UNKNOWN | 严格为 `{ok:false,code:"TRANSPORT_RESULT_UNKNOWN",error:string}`，没有 details。宿主没有收到可信终态，不能据此推断无效果或重启可能仍在执行的验收/Git。先等待已启动工作结束，再读取公开业务状态。 |
| 已知验收未通过 | `acceptance.run` 可返回成功信封但 `passed=false`。legacy-v019 的 `version.confirm` 若取得无启动错误/信号且正整数退出码的确定验收终态，返回 `ACCEPTANCE_FAILED` 并省略 details；命令可能已改文件，省略不代表无副作用。 |
| clone | 子进程非交互。接收合法的网络地址或相对于宿主项目根的路径。已有匹配凭据直接使用，确有需要才调用宿主凭据界面。失败保留实际现场，再次显式 clone 只复用来源、分支和目录均匹配的真实仓库。 |
| 主动 revert | 显式选择整版本或非空的文件属主列表，仅制品操作按所选版本的真实绑定定位。预览只读；执行需 confirm:true，提供的指纹必须匹配。分层返工保留正文。 |
| 发布 | 代码分支推送成功或已同步后，文档分支和全部已登记版本标签在文档仓一次原子推送。两仓分别报告每个引用的结果，可能出现跨仓部分成功、结果未知或未执行。文档发布失败时保留已成功发布的代码，可修正原因后显式重试。 |

参数、来源、关系和阶段在效果前检查；普通规格、图/索引、交付/回执、状态和 TEST 不为底层校验调用 Git。Git 只用于明确版本与仓库业务。一次命令期间按单写者约定执行，不建立外围持续监测、持久续作或通用补偿协议。只读查询不隐式修复、sync、reindex 或推进确认。

## 47 个具名方法

以下每个具体 API 表格同时给出参数、缺省、省略/null/空数组、返回、前置、错误与副作用。本文的互斥重载补充用于精确区分同一方法的结果分支。

### `core.project.documentVersion`

| 项目 | 规约 |
| --- | --- |
| 调用签名 | `core.project.documentVersion(): R<DocumentVersionResult>` |
| 调用与缺省语义 | 无额外缺省规则；输入按下表及该方法语义。 |
| 返回语义 | 返回 `{ version: string }`，取最大数值文档版本号；无记录或无法按项目根读取时回退 `"unversioned"`。这不是 npm 包版本 |
| 错误、前置条件与副作用 | 只读；回退语义不能用于判断项目健康 |
| Node 用法 | `await core.project.documentVersion()`；实际 ID/版本/令牌取本轮公开来源，先判断结果信封。 |
| CLI 调用 | `ait --version` |

| 输入字段 | 类型 | 必填性 | 默认值及说明 |
| --- | --- | --- | --- |
| — | — | 无参数 | 不得传额外业务字段。 |

| 成功结果字段 | 类型 | 出现条件 | 语义 |
| --- | --- | --- | --- |
| data.version | `string` | 所有成功结果 | 当前文档最大数值版本号；无法取得时为 unversioned，不是 npm 包版本。 |

### `core.project.init`

| 项目 | 规约 |
| --- | --- |
| 调用签名 | `core.project.init(input?: InitInput): R<InitResponse>` |
| 调用与缺省语义 | `name?: string`，缺省从当前目录名归一生成项目名称；`check?: boolean = false`；`refreshWrapper?: boolean = false`。`check:true` 与 `refreshWrapper:true` 互斥 |
| 返回语义 | 普通初始化和显式刷新返回 `InitResult`。`check: true` 返回 `ProjectCheckResult`，包含 `ok`、`missing` 及适用时的 `wrapper_issue`。 |
| 错误、前置条件与副作用 | 初始化项目骨架、基线、文档 Git 仓和 wrapper，宿主为 Git 仓时维护忽略项；检查分支只读。常见 `WRAPPER_PATH_UNRESOLVED`；文件/Git 故障保留错误 |
| Node 用法 | `await core.project.init({ check: true })` 执行只读检查，先判断外层 `ok`，再读取 `data.ok`。用 `await core.project.init({ refreshWrapper: true })` 单独显式刷新入口。 |
| CLI 调用 | `ait init [--name <name>] [--check] [--refresh-wrapper] [--new-model]` |
| CLI 与 Node 的既有差异 | CLI --new-model 是为旧调用保留的空操作，不作为 Node InitInput 新字段。check=true 与 refreshWrapper=true 同现返回 USAGE_ERROR。 |

| 输入字段 | 类型 | 必填性 | 默认值及说明 |
| --- | --- | --- | --- |
| input.name | `string \| undefined` | 可省略 | 省略时从绑定目录名归一生成项目名称。 |
| input.check | `boolean \| undefined` | 可省略 | 缺省 false；true 只读返回检查结果，与 refreshWrapper=true 互斥。 |
| input.refreshWrapper | `boolean \| undefined` | 可省略 | 缺省 false；check=false 时显式刷新本平台项目入口。 |

| 成功结果字段 | 类型 | 出现条件 | 语义 |
| --- | --- | --- | --- |
| data.createdFiles | `string[]` | input.check 不为 true | 本次实际新建文件路径列表。 |
| data.chunks | `number` | input.check 不为 true | 本次初始化统计的 chunk 数量。 |
| data.specs | `number` | input.check 不为 true | 本次初始化统计的规格节点数量。 |
| data.status | `"fresh" \| "existing"` | input.check 不为 true | 该对象的真实操作状态；初始化为 fresh/existing，推送为逐仓状态。 |
| data.files | `Record<string, string>` | input.check 不为 true | 初始化结果的路径到内容映射，不是制品属主映射。 |
| data.skipped | `string[]` | input.check 不为 true | 本次跳过的对象；若条目含 reason 必须同时读取，不等于执行成功。 |
| data.ok | `boolean` | input.check=true | 项目是否就绪。外层 `ok: true` 表示检查已执行，项目就绪还需 `data.ok: true`。 |
| data.missing | `string[]` | input.check=true | 项目检查缺失项。入口文件确实缺失时才列出其项目相对路径。即使数组为空，仍须用 `data.ok` 判断项目是否就绪。 |
| data.wrapper_issue | `"missing" \| "not_executable" \| "mismatch"` | input.check=true 且检测到入口问题 | `missing` 表示入口文件缺失，`not_executable` 表示现有脚本无法按其目标执行或模板损坏，`mismatch` 表示合法脚本与当前期望入口不同。三种原因均使 `data.ok` 为 `false`。入口健康时省略该字段。 |

| 前置状态 | 成功状态 | 重试及失败处理 |
| --- | --- | --- |
| 无项目或已有项目 | 初始化或就绪检查；不建开发版本 | 重复调用按既有幂等规则；失败先 check，不把半初始化当作就绪 |

| 受控扩展协议 | 参数、结果与规则 |
| --- | --- |
| 新增结果 | 支持新协议的实现保留原InitResponse分支及字段，新增project_model:legacy-v019/spec-evolution/1/null与specification_state:uninitialized/empty/populated/invalid。check的data.ok仍表示项目就绪，区别外层ok。 |
| 新项目 | init仅建立project-docs骨架、合法空索引/图、项目格式记录、独立文档仓、忽略规则和本机wrapper；不建立PRD/FSD占位节点、边、工作版本或假确认。fresh初始化的chunks/specs均为0。新建项目的合法空图采用 `ait-specgraph/2`。重复 init、check 或刷新入口保留既有格式。 |
| 就绪检查 | 新格式允许规格为空，项目基础结构、存储和入口均通过时返回 `data.ok: true`。损坏空索引、半初始化或格式不明仍返回对应的 `missing` 或错误。 |
| 旧项目与刷新 | `check: true` 只读。需要更新入口时单独传 `refreshWrapper: true`，按当前平台和安装版本显式刷新入口。检查和刷新均保留现有规格正文与图。 |
| 首轮 | init→version.create→prd.create分析/apply→prd.confirm→fsd.create/decompose→fsd.confirm审阅与确认→tdd.create/confirm→codegen；无完整PRD不开放FSD，不在init提前填造内容。 |
| 格式与能力 | project_model表达项目持久形态；governance.capabilities表达安装工具能力，二者不可互代。旧基线在新工具下可读取，新工作版本仍按完整决定和新阶段规则受控推进。 |

| 成功结果补充 | 类型与语义 |
| --- | --- |
| project_model | `ProjectModel\|null`，可省略；新格式与旧基线表示分开，值为 legacy-v019/spec-evolution/1/null。 |
| specification_state | `"uninitialized"\|"empty"\|"populated"\|"invalid"`，可省略；合法 empty 与损坏分开。 |
| check + refreshWrapper | 两者均为 true 是互斥错误 `USAGE_ERROR`，不执行检查、刷新或初始化。 |

在项目根目录运行以下只读示例。旧版检查结果可能只提供 `ok` 和 `missing`，同样用 `data.ok` 判断就绪。

```ts
import { createCoreApi } from "ait-core";

const core = createCoreApi();
const result = await core.project.init({ check: true });
if (!result.ok) {
  throw new Error(`${result.code} ${result.error}`);
}
if (!("ok" in result.data)) {
  throw new Error("未收到项目检查结果");
}

const { ok: ready, missing, wrapper_issue } = result.data;
if (ready) {
  console.log("项目已就绪");
} else {
  console.error("项目尚未就绪", { missing, wrapper_issue });
}
```

需要显式刷新时，另行调用 `await core.project.init({ refreshWrapper: true })` 并检查外层 `ok`。刷新成功后可再次调用 `core.project.init({ check: true })` 检查就绪状态。

### `core.project.clone`

| 项目 | 规约 |
| --- | --- |
| 调用签名 | `core.project.clone(input: CloneInput): R<CloneResult>` |
| 调用与缺省语义 | `docsUrl: string`、`hostUrl?: string`、代码分支 `branch?: string`、文档分支 `docsBranch?: string`。接受合法 HTTPS、SSH、SCP 形式的 Git 网络仓库地址，或相对于宿主项目根、以 `/` 分段的路径。相对路径支持空格和 Unicode。从宿主项目根定位两仓的相对地址，包括从文档仓共享配置读取的 `host.url`。所有平台都拒绝机器绝对路径、根路径、Windows 盘符地址、UNC、`file` URL、畸形地址及内嵌凭据。 |
| 返回语义 | 在 client 绑定的空目录中先克隆文档仓，再按共享配置或本次显式 `hostUrl` 恢复代码仓。返回宿主项目根、是否复用匹配仓库、两仓实际 `origin` 地址及分支和提交、本机 wrapper 路径与警告。 |
| 错误、前置条件与副作用 | 非法的显式仓库地址在克隆前返回 `REPOSITORIES_INVALID`，项目目录不产生克隆写入。已取得文档仓后，如共享仓库地址非法，保留文档仓并报告配置文件、具体字段和允许的格式。正常执行写入两套 Git 工作区、忽略项和 wrapper，并检查项目就绪性。Git 失败的消息定位实际仓库、阶段和脱敏地址。另见 `CLONE_DIRECTORY_NOT_EMPTY`、`CLONE_REPOSITORY_MISMATCH`、`CLONE_PATH_CONFLICT`、`CLONE_GIT_FAILED`、`CLONE_BRANCH_NOT_FOUND`、`CLONE_STATE_INVALID`、`CLONE_PROJECT_INVALID`。 |
| Node 用法 | `await core.project.clone({docsUrl:"../共享 仓库/文档.git"})`。从目标宿主项目根调用，路径指向已存在的文档仓，先判断结果信封。 |
| CLI 调用 | `ait clone <docs-url> [--host-url <url>] [--branch <host-branch>] [--docs-branch <branch>] [--git-username <account>]` |
| CLI 与 Node 的既有差异 | CLI --git-username 进入本次 client 的 gitUsername，不是 CloneInput 字段；命令当前目录就是最终项目根，没有额外目标目录位置参数。 |

| 输入字段 | 类型 | 必填性 | 默认值及说明 |
| --- | --- | --- | --- |
| input.docsUrl | `string` | 必填 | 明确提供文档仓地址。相对地址从 client 绑定的宿主项目根定位。 |
| input.hostUrl | `string \| undefined` | 可省略 | 源码仓地址。省略时读共享配置 `host.url`，显式提供则只覆盖本次克隆的源码来源。两种地址均从同一宿主根定位。 |
| input.branch | `string \| undefined` | 可省略 | 本次代码仓分支；省略先用共享 host.branch，再用远端 HEAD。 |
| input.docsBranch | `string \| undefined` | 可省略 | 本次文档仓分支；省略用文档远端 HEAD，不由共享 docs.branch 覆盖。 |

| 成功结果字段 | 类型 | 出现条件 | 语义 |
| --- | --- | --- | --- |
| data.directory | `string` | 所有成功结果 | 恢复项目的实际宿主根绝对路径。 |
| data.resumed | `boolean` | 所有成功结果 | 本次是否复用了来源/分支均匹配的已有真实仓库。 |
| data.host | `ClonedRepository` | 所有成功结果 | 宿主仓的实际工作区 `path`、原始 `origin` 的 `url`、`branch`、`commit`。 |
| data.docs | `ClonedRepository` | 所有成功结果 | 文档仓的实际工作区 `path`、原始 `origin` 的 `url`、`branch`、`commit`。 |
| data.wrapper | `string` | 所有成功结果 | 当前机器项目入口的绝对路径。 |
| data.warnings | `string[]` | 所有成功结果 | 当前未阻断的诊断，不是可以无视的测试结果。 |

| 前置状态 | 成功状态 | 重试及失败处理 |
| --- | --- | --- |
| 空项目目录或完全匹配的可续做现场 | 完整双仓可读 | 失败保留现场；只用相同来源/分支重试，身份不符停止 |

已有两个同级镜像仓库时，可在接手用的空目录中调用下例。`../共享 仓库/文档.git` 与 `../共享 仓库/源码.git` 先从该空目录定位，文档仓检出到其中的 `project-docs`。文档仓须包含有效基线和下文示例登记的共享关联。使用网络仓库时，传实际 HTTPS、SSH 或 SCP 地址。AIT 保留合法网络地址原文，Git 的 `insteadOf` 映射仍用于实际传输与来源比对。

```ts
import { createCoreApi } from "ait-core";

export async function cloneProjectFromMirrors() {
  const core = createCoreApi();
  const cloned = await core.project.clone({ docsUrl: "../共享 仓库/文档.git" });
  if (!cloned.ok) throw Object.assign(new Error(cloned.error), { code: cloned.code, details: cloned.details });
  return cloned.data;
}
```

`data.host.url` 与 `data.docs.url` 描述本机 Git 工作区的 `origin`。从相对地址克隆后，本机 `origin` 可以是解析得到的绝对路径。跨机器交接时继续使用共享配置中的可移植地址。文档已取得但源码克隆失败时，修正报告的原因，在同一宿主项目根显式重试。


### `core.project.getRepositories`

| 项目 | 规约 |
| --- | --- |
| 调用签名 | `core.project.getRepositories(): R<RepositoriesResult>` |
| 调用与缺省语义 | 无额外缺省规则；输入按下表及该方法语义。 |
| 返回语义 | 读取 `project-docs/.meta/repositories.yaml`，返回 `{ path, repositories }`，包含 `schema_version: 1`、`host` 与固定 `path: "project-docs"` 的 `docs`。`host.url` 和 `docs.url` 保留共享配置中登记的地址原文。 |
| 错误、前置条件与副作用 | 只读。不存在报 `REPOSITORIES_NOT_FOUND`，损坏、路径链接或非法地址、分支报 `REPOSITORIES_INVALID`。旧机器地址的错误指出配置文件、`host.url` 或 `docs.url` 的具体字段及允许的地址格式。原配置保留至显式更正，使用 `core.project.setRepositories` 一次提交两个合法地址和需要保留的分支。 |
| Node 用法 | `await core.project.getRepositories()`；实际 ID/版本/令牌取本轮公开来源，先判断结果信封。 |
| CLI 调用 | `ait repos show` |

| 成功结果字段 | 类型 | 出现条件 | 语义 |
| --- | --- | --- | --- |
| data.path | `string` | 所有成功结果 | 该配置文件或对象实际路径，按本方法约定的根位置解释。 |
| data.repositories | `RepositoriesConfig` | 所有成功结果 | 共享仓库关联，含 schema_version、host 和固定 docs.path。 |

### `core.project.setRepositories`

| 项目 | 规约 |
| --- | --- |
| 调用签名 | `core.project.setRepositories(input: SetRepositoriesInput): R<RepositoriesResult>` |
| 调用与缺省语义 | `hostUrl: string`、`docsUrl: string` 必填，`hostBranch?: string`、`docsBranch?: string` 可省略。地址接受合法 HTTPS、SSH、SCP 形式的 Git 网络仓库地址，或从宿主项目根定位、以 `/` 分段的相对路径。相对路径支持空格和 Unicode。所有平台都拒绝机器绝对路径、根路径、Windows 盘符地址、UNC、`file` URL、畸形地址及内嵌凭据。 |
| 返回语义 | 校验后原子写入完整共享仓库配置，保留地址原文，并返回 `{ path, repositories }`。省略的分支字段从新配置中省略。 |
| 错误、前置条件与副作用 | 写入 `project-docs/.meta/repositories.yaml`。路径或内容非法报 `REPOSITORIES_INVALID`。一次调用完整替换配置，可用于更正报错定位的旧地址。此调用不验证远端存在、不切换分支、不修改现有 Git remote。 |
| Node 用法 | `await core.project.setRepositories({hostUrl:"../共享 仓库/源码.git",docsUrl:"../共享 仓库/文档.git"})`。从宿主项目根调用，先判断结果信封。 |
| CLI 调用 | `ait repos set --host-url <url> --docs-url <url> [--host-branch <branch>] [--docs-branch <branch>]` |

| 输入字段 | 类型 | 必填性 | 默认值及说明 |
| --- | --- | --- | --- |
| input.hostUrl | `string` | 必填 | 共享源码仓地址。使用合法网络地址或宿主项目根相对路径。 |
| input.docsUrl | `string` | 必填 | 共享文档仓地址。使用与 `hostUrl` 相同的地址规则，基准也是宿主项目根。 |
| input.hostBranch | `string \| undefined` | 可省略 | 可省略；共享配置中不记录该分支，不读取远端 HEAD，也不保留上一次配置值。 |
| input.docsBranch | `string \| undefined` | 可省略 | 可省略；共享配置中不记录该分支，不读取远端 HEAD，也不保留上一次配置值。 |

| 成功结果完整字段 | 类型与语义 |
| --- | --- |
| path | `string`，实际共享配置绝对路径。 |
| repositories | `RepositoriesConfig`；`schema_version:1;host:RepositoryReference;docs:RepositoryReference & {path:"project-docs"}`；每仓含 url:string、可选 branch:string。 |

在已初始化的宿主项目根目录登记两个实际存在的同级镜像仓库。两台机器若保持相同的相对布局，可共享这组地址。使用同一接口更正旧配置时，若要保留原分支选择，显式提供原来有效的 `hostBranch`、`docsBranch`。把更正后的共享关联随文档仓发布，接手者才会读到新值。各工作区用于实际推送的 Git 上游仍由各仓配置。

```ts
import { createCoreApi } from "ait-core";

export async function configureRepositoryMirrors() {
  const core = createCoreApi();
  const configured = await core.project.setRepositories({
    hostUrl: "../共享 仓库/源码.git",
    docsUrl: "../共享 仓库/文档.git",
  });
  if (!configured.ok) {
    throw Object.assign(new Error(configured.error), { code: configured.code, details: configured.details });
  }
  return configured.data.repositories;
}
```


### `core.publish.push`

| 项目 | 规约 |
| --- | --- |
| 调用签名 | `core.publish.push(input?: PushInput): R<PushReport>` |
| 调用与缺省语义 | `dryRun?: boolean = false` |
| 返回语义 | 实际发布先推宿主代码分支。远端接受或报告已同步后，文档仓将当前分支和全部已登记的版本标签一次原子推送。分别返回两仓状态，支持发布详情时也返回各目标引用的结果。`dryRun:true` 只读取本地计划。 |
| 错误、前置条件与副作用 | 各仓的当前分支使用已配置的上游。缺远端或上游时报告实际仓库及原因。预览和实际发布均批量读取已登记的本地文档标签及其直接指向的提交。已登记的本地标签缺失或未直接指向提交时，预检在推送前报错。未提交改动只作提示。文档仓原子推送发生引用冲突时整批不更新，远端不支持原子推送时明确失败。各仓 `status/detail` 保留实际结果。不创建远端或上游，不强推，不回滚已成功的远端更新。 |
| Node 用法 | `await core.publish.push({dryRun:true})` 预览本地待推内容。确认后显式调用 `await core.publish.push()` 实际发布，依次检查外层 `ok`、各仓结果和可用的 `publication`。 |
| CLI 调用 | `ait push [--dry-run] [--git-username <account>]` |
| CLI 与 Node 的既有差异 | CLI --git-username 进入认证选项，PushInput 只有 dryRun；--dry-run 不实际推送或触发认证。 |

| 输入字段 | 类型 | 必填性 | 默认值及说明 |
| --- | --- | --- | --- |
| input.dryRun | `boolean \| undefined` | 可省略 | 缺省 false；true 只检查待推内容，不推送或触发认证。 |

| 成功结果字段 | 类型 | 出现条件 | 语义 |
| --- | --- | --- | --- |
| data.host | `PushResult` | 所有成功结果 | 宿主仓的 `status` 与 `detail`。宿主确实没有适用的 Git 仓时为 `not_applicable`，仍可发布文档。应存在但缺失或损坏的宿主仓按错误报告。 |
| data.docs | `PushResult` | 所有成功结果 | 文档仓结果，必须与 host 分别判断，不用一个外层 ok 代替两仓结果。 |
| data.publication | `PublicationResult` | `publication_details === 1` 时必有 | `complete` 表示整体发布完成，预览固定为 `false`。`repositories` 分仓记录状态和 `refs`，用每项 `code`、`error` 定位原因。 |

| 前置状态 | 成功状态 | 重试及失败处理 |
| --- | --- | --- |
| 仓库有已提交状态及上游 | 逐仓 `pushed` 或 `nothing`，纯文档项目的宿主为 `not_applicable` | 代码已推送但文档失败时保留代码结果，解除冲突或处理失败后再次显式调用。 |

| spec-evolution/1调用补充 | 完整规约 |
| --- | --- |
| v1 能力 | 方法名和PushInput(dryRun默认false)保持；governance.getPolicy.capabilities.publication_details===1时data必有publication:PublicationResult。旧host/docs字段保留：内部not-run/partial/unknown映射旧status=failed，完整机器含义读取publication，不解析detail。 |
| v1执行 | `dryRun:true` 只读取本地引用，不访问远端或触发认证。此时 `publication.dryRun=true`、`complete=false`、`codePrerequisite.state="unverified"`。实际发布先将代码当前分支推至已配置的上游。Git 返回推送成功或已同步后，文档仓将当前分支与全部已登记的版本标签在一次推送中共同发送，使用 Git 原子推送。未登记标签不在推送范围内。正常双仓发布每仓各推送一次。代码分支推送失败或结果无法确认时，文档仓不执行。 |
| 代码绑定 | `version.confirm` 建立本版代码提交绑定，`version.merge` 核对绑定并生成文档提交和版本标签。预览和发布只使用各仓当前分支及已登记的版本标签，不重读本版或历版的 `code_result`，也不复查代码提交的可达性。 |
| 代码分支结果 | `publication.codePrerequisite` 表示实际代码分支推送的结果。`verified` 表示推送成功或上游已同步，`observedCommit` 给出 Git 报告推送成功或已同步的代码分支提交。`failed` 阻止发布文档。`not-applicable` 只用于确实不适用的宿主 Git 仓。兼容字段 `requiredCommits` 始终为 `[]`。 |
| v1失败 | 执行阶段用成功信封返回真实的逐仓及逐引用结果，发布不完整时 `publication.complete=false`。预检或输入错误用失败信封。代码分支推送失败或结果未知时，文档仓及其目标引用均为 `not-run`，原因见宿主结果。文档仓同批各目标的结果见 `publication.repositories[].refs`。`pushed` 表示已推送，`nothing` 表示已同步，`failed` 表示明确失败，`unknown` 表示结果无法确认。失败或未知的原因见相应引用的 `code` 和 `error`。任一引用被拒绝时，文档仓本批全部引用均不更新。远端不支持原子推送时，文档仓报告 `failed` 和 `GIT_FAILED`，不降级为非原子推送。同批原本已同步的引用保留 `nothing`，与失败或结果未知的引用共存时，文档仓报告 `partial`。已成功的远端更新保留，代码仓已经成功的推送不撤回。修正原因后可再次调用同一方法，即使文档分支已同步也能补齐远端缺失的已登记标签。CLI `ait push` 输出同一扩展数据。 |

| 扩展签名 | 接口状态 |
| --- | --- |
| `push(input?:PushInput):R<PushReport & {publication?:PublicationResult}>` | 需 capability 的 spec-evolution/1 扩展；类型及本方法各结果分支随公共接口交付。旧签名保留为0.4.1兼容基准。 |

以下示例从已配置各仓 Git 上游的宿主项目根运行，默认只预览。确认发布时调用 `publishConfiguredBranches(false)`，以返回的 `complete` 判断整体结果。若存在详细结果，按 `publication.repositories` 查看各仓及其 `refs`。例如，文档分支原已同步、登记标签冲突时，文档仓可能为 `partial`，分支是 `nothing`，待推标签是 `failed`，本次文档引用没有更新。若连接中断导致引用结果无法判定，查看标记为 `unknown` 的引用及其原因。处理冲突或核对远端状态后显式重试，API 会按实际状态补齐。

```ts
import { createCoreApi } from "ait-core";

export async function publishConfiguredBranches(dryRun = true) {
  const core = createCoreApi();
  const pushed = await core.publish.push({ dryRun });
  if (!pushed.ok) throw Object.assign(new Error(pushed.error), { code: pushed.code, details: pushed.details });
  const { host, docs, publication } = pushed.data;
  const hostReady = host.status === "pushed" || host.status === "nothing" || host.status === "not_applicable";
  const docsReady = docs.status === "pushed" || docs.status === "nothing";
  const complete = publication?.complete ?? (!dryRun && hostReady && docsReady);
  return { complete, host, docs, publication };
}
```


### `core.version.create`

| 项目 | 规约 |
| --- | --- |
| 调用签名 | `core.version.create(input: VersionCreateInput): R<VersionCreateResult>` |
| 调用与缺省语义 | `version: string`，无默认版本 |
| 返回语义 | 返回 `{ version, created_at, based_on }`；`based_on` 为开版时实际生效的已合入基线或 `null` |
| 错误、前置条件与副作用 | 创建工作区、版本元数据和空索引。已有活动版本报 `ACTIVE_VERSION_EXISTS`，多活动版本报 `ACTIVE_VERSION_CONFLICT`，重复版本报 `USAGE_ERROR` |
| Node 用法 | `await core.version.create({version:"v0.2"})`；实际 ID/版本/令牌取本轮公开来源，先判断结果信封。 |
| CLI 调用 | `ait version create <version>` |

| 输入字段 | 类型 | 必填性 | 默认值及说明 |
| --- | --- | --- | --- |
| input.version | `string` | 必填 | 必填、非空且不得含路径分隔符/NUL，不得为 . 或 ..；宿主新建使用 v<major>.<minor>（如 v0.20），按数值比较。不要用工具包版本代替项目版本。 |

| 成功结果字段 | 类型 | 出现条件 | 语义 |
| --- | --- | --- | --- |
| data.version | `string` | 所有成功结果 | 本次对象所属版本；null 只在声明允许时表示基线交付或没有活动版本。 |
| data.created_at | `string` | 所有成功结果 | 该版本创建时间，ISO 8601；不用于决定当前活动版本。 |
| data.based_on | `string \| null` | 所有成功结果 | 本轮直接继承的实际基线。显式回退后取回退目标，空项目为 null。 |
| data.graph_schema | `"ait-specgraph/1" \| "ait-specgraph/2"` | 所选版本有 Node 图格式时 | 普通开版继承实际基线。显式转换工作版返回 `ait-specgraph/2`。历史无格式字段时保留缺省。 |

| 前置状态 | 成功状态 | 重试及失败处理 |
| --- | --- | --- |
| 项目就绪且没有活动版本 | empty，待 PRD 分析 | 响应丢失先 list/inspect；发现同版本则继续读，不再创建不同版本 |

| v1 新增结果 | 含义 |
| --- | --- |
| data.interface_profile | 必为 spec-evolution/1，表明本轮受严格规范管理；旧调用形状仍只有version。缺失时不能按v1继续。 |

| 迁移候选输入/结果 | 规约 |
| --- | --- |
| 签名扩展 | `create(input:VersionCreateInput):R<VersionCreateResult>`。`migration?:{protocol:"spec-migration/1";baselineFingerprint:string}`，省略时普通开版。 |
| 入口 | `migration.baselineFingerprint` 取实时 `getPolicy().data.migration.baseline_fingerprint`。`legacy_migration:1`、`eligible:true` 且无活动版时方可提交。从旧 Node 图转换还需 `direct_test_artifacts:1`，`source_profile:"spec-evolution/1"`、`source_graph_schema:"ait-specgraph/1"`、`target_graph_schema:"ait-specgraph/2"`。原 `legacy-v019` 按该来源预检。 |
| 成功 | 建立以原已合入基线为依据的工作版本。`migration` 返回实际来源与目标 `source_profile`、`target_profile`、`baseline_fingerprint`，旧 Node 图另有 `source_graph_schema` 和 `target_graph_schema`。原图继续只读解释，合入前仍是正式基线。 |
| 拒绝 | MIGRATION_UNSUPPORTED能力未实现；MIGRATION_STALE基线改变；MIGRATION_INCOMPLETE只用于后续confirm的未闭合处置；已有活动仍ACTIVE_VERSION_EXISTS。来源/参数错误在效果前拒绝；其他失败按真实效果报告。 |
| CLI | 原version create <v>新增可选--migration-file <UTF-8 JSON>，JSON为migration对象；不得接受任意profile或scope bypass。 |

#### 显式转换旧图或迁移旧项目

本例复用下方完整 Node 流程的包根导入以及 `Host`、`unwrap` 与 `evolve`。宿主在 `propose` 中逐文件读取完整 migration 来源，再提交真实处置。

```ts
export async function migrateLegacy(host:Host,version:string,userRequest:string){
  const core=createCoreApi();
  const policy=unwrap(await core.governance.getPolicy());
  if(policy.capabilities?.legacy_migration!==1||!policy.migration?.eligible)
    throw Error('迁移能力或实时前置不足，读取公开blockers');
  if(policy.migration.source_profile==='spec-evolution/1' &&
     (policy.capabilities.direct_test_artifacts!==1 ||
      policy.migration.source_graph_schema!=='ait-specgraph/1' ||
      policy.migration.target_graph_schema!=='ait-specgraph/2')) {
    throw Error('旧 Node 图的转换能力或源、目标格式不匹配');
  }
  return evolve(host,version,userRequest,{
    protocol:'spec-migration/1',
    baselineFingerprint:policy.migration.baseline_fingerprint,
  });
}
```

### `core.version.commit`

| 项目 | 规约 |
| --- | --- |
| 调用签名 | `core.version.commit(input: VersionInput): R<VersionCommitResult>` |
| 调用与缺省语义 | `version: string`，无默认版本 |
| 返回语义 | 返回 `{ committed: string[], changes: string[] }`；提交 working/staged chunk，无 `message` 输入 |
| 错误、前置条件与副作用 | 写变更记录、版本索引/图和元数据；不等同宿主 Git 提交。无可提交项报 `COMMIT_EMPTY`，版本不存在报 `VERSION_NOT_FOUND` |
| Node 用法 | `await core.version.commit({version:"v0.2"})`；实际 ID/版本/令牌取本轮公开来源，先判断结果信封。 |
| CLI 调用 | `ait version commit <version>` |

| 成功结果字段 | 类型 | 出现条件 | 语义 |
| --- | --- | --- | --- |
| data.committed | `string[]` | 所有成功结果 | 已提交到本轮版本记录的 chunk ID 清单，不等于远端已发布。 |
| data.changes | `string[]` | 所有成功结果 | 本次产生的变更记录 ID；用于历史追溯，不是正文内容。 |

### `core.version.status`

| 项目 | 规约 |
| --- | --- |
| 调用签名 | `core.version.status(input: VersionInput): R<VersionStatus>` |
| 调用与缺省语义 | `version: string`，无默认版本 |
| 返回语义 | 返回版本、相位、working/staged/committed ID 与 `by_action` 计数。按文件和目标查看实际待办与阻塞来源时，使用 `version.inspect({version})` 的 `data.evolution.pending`。普通 /2 版本仅修改既有 TDD 根后，也用该查询判断同文单测是否仍有待办。 |
| 错误、前置条件与副作用 | 只读；`VERSION_NOT_FOUND`、索引/元数据损坏 |
| Node 用法 | `await core.version.status({version:"v0.2"})`；实际 ID/版本/令牌取本轮公开来源，先判断结果信封。 |
| CLI 调用 | `ait version status <version>` |

| 成功结果字段 | 类型 | 出现条件 | 语义 |
| --- | --- | --- | --- |
| data.version | `string` | 所有成功结果 | 本次对象所属版本；null 只在声明允许时表示基线交付或没有活动版本。 |
| data.phase | `VersionPhase` | 所有成功结果 | 业务阶段。历史 prd_locked/impl_locked/coding 仅为兼容读值；新流程使用 *-creating/*-confirm/merged，不将其当作测试通过。 |
| data.working | `string[]` | 所有成功结果 | 尚在编辑态的 chunk ID 清单。 |
| data.staged | `string[]` | 所有成功结果 | 已暂存、尚未提交的 chunk ID 清单。 |
| data.committed | `string[]` | 所有成功结果 | 已提交到本轮版本记录的 chunk ID 清单，不等于远端已发布。 |
| data.by_action | `Record<string, number>` | 所有成功结果 | 按所查版本各块最近的正文决定计数。当前普通写入仅计 `add`、`modify`，纯图变化不增加正文动作计数。历史 `add`、`modify`、`delete`、`keep` 按原记录解释。 |
| data.graph_schema | `"ait-specgraph/1" \| "ait-specgraph/2"` | 所查版本有 Node 图时 | 工作版或已合入版的实际图格式。其他历史格式可省略。 |

| 待处置来源字段 | 类型、条件与含义 |
| --- | --- |
| pending_origins | `PendingOriginView[]`可选；仅实际来源提供continuation时出现，旧缺字段保持缺失。逐项含原文件/层/完整chunk范围；不能把active下层为空解释为完成。 |

### `core.version.confirm`

| 项目 | 规约 |
| --- | --- |
| 调用签名 | `core.version.confirm(input: VersionMutationInput): R<VersionConfirmResult>`；`VersionMutationInput=VersionInput`。 |
| 参数与默认 | `version:string` 必填，格式 `vMAJOR.MINOR`；无默认，不接受其他字段。 |
| 返回分支 | 成功为 `VersionConfirmResult`。顶层 `passed:true` 表示最终门禁已完成，`acceptance` 同时报告本次调用实际启动的 TEST 和整个终审轮次的核验结果。 |
| 前置与副作用 | 当前版本已到 `tdd-confirm`，须核验规格、图、来源、接口审阅和逐文件生成、复用或既有退役义务。共享运行器模式从本版有效图和项目定义取得执行清单。单项按选择使用 `file` 或 `group`，同一 TEST 的多个必需项使用 `session`，分组还需要 `list`。旧显式模式使用本版已有计划。终审单独计轮，新版本、产品或测试代码变化、成功后主动再确认均全量运行。产品和测试代码未变时，同一未完成轮保留已保存且仍有效的通过项，只补失败、超时、未启动、未完成、未成功保存的项及由此解锁的后继。即使此前没有失败项，也按此规则补齐。末项已保存而正式确认未完成时，再次确认核验整轮，完成尚未成功的确认及 `code_result` 绑定，所有通过仍有效时可以不启动新的 TEST 进程。 |
| TEST 调度 | 调度开始前读取执行机器的物理 CPU 核心总数，作为准备任务与实际运行项共享的并发上限。只等待依赖的会话入口不占执行名额。每项等待所需准备、显式 `after` 和图推导的直接前置实际成功且结果已可靠保存。每个模块等待全部直属普通 TDD 的必需单测及全部直接子模块的必需验收，再运行自己的脚本。每项结束后立即保存实际结果，直接后继等通过结果成功保存后才可启动。空闲位置立即启动已就绪项。可并发时优先选择后继依赖链更长的项，同长及单核运行按原计划顺序。失败或超时只阻断依赖分支，受阻项记录 `status:"not_run"`、`reason`，`started_at`、`finished_at` 和 `exit_code` 为 `null`。其他就绪分支继续执行。无法取得有效物理核心数时返回 `READ_FAILED`。 |
| 命名准备 | 每轮按实际需求共享同名准备，完成时保存结果，只有消费者等待。补验时核实已保存的准备及实际产物，两者仍有效时继续使用。缺失或无法核实时，仅在仍需执行的消费项需要时重新准备。准备失败时记录所阻断运行的 `reason`，相关后继保持未运行，独立分支继续。 |
| 错误 | `CONFIRMATION_REQUIRED`、`IMPACT_UNRESOLVED`、`INVARIANT_VIOLATION`、`SPEC_CONTENT_MISMATCH`、`GENERATION_RECEIPTS_FAILED`、`ACCEPTANCE_PLAN_REQUIRED`、`ACCEPTANCE_FAILED`、`MIGRATION_INCOMPLETE`、实际来源/配置/Git/存储错误；进入最终验收后，本次失败、缺项、跳过、未启动或过期结果阻止有效确认，先前的成功确认也不能继续授权合入。 |
| Node 用法 | `const confirmed = await core.version.confirm({version:"v0.2"});`，先检查 ok 再读 data。 |
| CLI 调用 | `ait version confirm <version>`。 |

| 成功结果字段 | 类型 | 语义 |
| --- | --- | --- |
| version / passed | `string / true` | 实际确认版本与核验结论。 |
| plan_fingerprint / planned_operations | `string / number` | 普通确认内容指纹及限定制品数量；由 core 记录，宿主不构造通用执行计划。 |
| conflict_policy | `string` | 该确认实际采用的策略，不是自由输入。 |
| acceptance | `AcceptanceResult` | `layered.evidence` 按计划顺序返回本轮证据，以 `run_id` 对应实际运行项。同轮保留的通过项使用原 `run_id`、`evidence_id`、`started_at`、`finished_at` 及原执行结果，本次重跑的项取得自己的新证据。`ran` 表示本次调用有 TEST 实际开始。在 `session` 模式以有效 `started` 识别每个实际开始的项。`exitCode` 按计划顺序取本次实际启动项中的首个非零分项退出码，没有非零码时取最后一个实际启动项的退出码。若本次未启动 TEST，则为 `ran:false`、`exitCode:null`。`acceptance.passed:true`、`layered.complete:true` 表示终审轮次每个必需项都有已保存且经核验的真实通过。全部结果已保存后继续完成正式确认时，该轮仍可通过，即使本次未启动 TEST。 |
| generation_receipts | `GenerationVerification` | 同一确认核验的逐制品发现及策略。 |
| generation_receipts.findings | `GenerationVerification["findings"]` | 各项使用所选工作图的真实属主。新图两类 TEST 通过 `owner_chunk_id`、`owner_file`、`owner_kind` 定位。普通根另有 `tdd_root`，历史旧图仍返回该版原 `tdd_root`。 |
| warnings | `GovernanceFinding[]` | 未阻断发现，不等于测试通过。 |
| code_result | `string \| null` | 实际宿主提交；无适用宿主仓才可为 null。 |

收到已知失败后，通过 `version.inspect({version})` 的 `acceptance` 状态和 `generation.status({version})` 定位原因。配置缺项时同时读 `details.issues` 与 `acceptance.show()`。修正原因后可在同一 client 或重启进程、从同一项目根创建新 client 后再次调用 `version.confirm({version})`。例如在已有图前置的基础上，两个就绪的模块 run `module-a`、`module-b` 在物理核容量足够时可同时启动，根 run 的 `after` 等待两者。若 `module-a` 超时，`module-b` 仍可通过，`root` 登记为 `not_run`。若只调整 `module-a` 的超时且其它通过证据仍有效，同轮重试保留 `module-b` 的原执行身份和起止时间，补验 `module-a`，在两项通过都已保存后运行 `root`。若 `root` 的通过已经保存而正式确认尚未成功，仍从 `version.inspect({version})` 核对 `acceptance` 和 `confirmation.state`，再调用 `version.confirm({version})` 核验整轮并完成确认。成功后调用 `version.merge({version})` 使用这次确认。在合入前主动再次确认一个已经成功的轮次会全量新开一轮。

遇到 `TRANSPORT_RESULT_UNKNOWN`，先等待已启动工作结束并核对公开状态。legacy-v019 确定非零退出的 `ACCEPTANCE_FAILED` 见“失败与副作用”。迁移版本的 `baseline_fingerprint` 始终标识原基线。

### `core.version.merge`

| 项目 | 规约 |
| --- | --- |
| 调用签名 | `core.version.merge(input: VersionMutationInput): R<VersionMergeResult>`。 |
| 参数与默认 | `version:string` 必填，格式 `vMAJOR.MINOR`；无默认，无额外令牌或身份参数。 |
| 返回分支 | `VersionMergeResult`；仅实际合入及标签成功才是成功。 |
| 前置与副作用 | 消费仍有效的最终确认，复核来源、关系、接口审阅和回执。合入使用该次确认结果，无须重新运行 TEST。随后写基线、索引、图及元数据，提交文档为 D。标签短名直接取 D 内 `.meta.docs_ref`，格式 `vx.x`，代码绑定也在同一 D 中。 |
| 错误 | `CONFIRMATION_REQUIRED` 缺确认，`CONFIRMATION_STALE` 确认失效；另有生成/不变式/来源/Git/`MERGE_ROLLBACK` 错误。标签冲突或失败不能返回 merged。 |
| Node 用法 | `const merged = await core.version.merge({version:"v0.2"});`。 |
| CLI 调用 | `ait version merge <version>`。 |

| 成功结果字段 | 类型 | 语义 |
| --- | --- | --- |
| version / merged_chunks | `string / string[]` | 真实版本及合入的 chunk。 |
| commit / git | `string \| null / "committed" \| "unavailable"` | 文档提交及 Git 可用性事实。 |
| tag_created | `boolean` | 实际标签结果；新格式成功要求其真实创建/合法存在，不用补标签掩盖失败。 |
| plan_fingerprint | `string` | 所消费确认/实际合入的指纹投影。 |
| generation_receipts / warnings | `GenerationVerification / GovernanceFinding[]` | 制品核验与未阻断发现。旧版证据无法安全移出时，`warnings` 按版本报告 `EVIDENCE_RETAINED`，其中 `enforcement` 为 `"warn"`，`file` 定位 `project-docs/.meta/evidence/<v>`，`message` 说明版本和保留原因。 |

合入只操作本地。失败后读取公开状态，并核对实际本地仓库结果。

每次成功合入保留最新基线的证据和未完成版本的工作。旧版证据只有在原文档标签和提交可核实、能从该提交精确读回，且工作树中的证据与原提交等价、没有本地改动时，才会从日常工作树移出。已有本地修改或无法验证来源时保留该旧版证据目录。制品回退原件、版本目录和规格变更批次仍保留。

### `core.version.revert`

| 项目 | 规约 |
| --- | --- |
| 调用签名 | `core.version.revert(input: VersionRevertInput & { preview: true }): R<RollbackPreview>`<br>`core.version.revert(input: VersionRevertInput & { preview?: false }): R<VersionRevertResult>`<br>`core.version.revert(input: VersionRevertInput): R<VersionRevertResult \| RollbackPreview>` |
| 输入字段与默认 | `version:string` 必填 `vMAJOR.MINOR`；`preview?:boolean=false`；`confirm?:boolean=false`；`rollback?:RollbackScope={kind:"version"}`；`expectedFingerprint?:string` 可省略，提供时必须是仍匹配目标的64位小写 SHA-256。 |
| 范围联合 | `rollback.kind="version"` 时省略两种 ID 列表。`kind="artifacts"` 时恰选 `tddRootIds:string[]` 或 `ownerChunkIds:string[]`，非空且成员唯一。后者按实际属主选择普通 TDD 根、FSD TEST 或 TDD TEST。每个 ID 按所选版本的真实图解析到唯一文件。缺失、重复、路径或混用列表在执行前拒绝。 |
| 单独回退 TEST | 仅对未合入的活动版执行。可单独选择同份 TDD 的普通文件或单测文件。`restored_files` 返回实际恢复或撤除的路径，`invalidated_tdds`、`invalidated_tests` 指明失效范围。回退后按实际状态重新生成、登记回执并完成受影响的 TEST 及最终确认。 |
| 返回分支 | `preview:true` 只读返回范围、仓库与 fingerprint，忽略 confirm，不执行；执行必须 `confirm:true`，否则 USAGE_ERROR。 |
| 前置与副作用 | version 范围撤销未合入轮次，或恢复到已合入目标自身的文档 D/代码 C；目标绑定缺失先拒绝。artifacts 仅对当前未合入版本，恢复选定文件的版本起始字节或原不存在状态，保留设计确认，失效关联回执/TEST/最终确认。远端不变。 |
| 错误 | `USAGE_ERROR`、`REVERT_PRECHECK_FAILED`、`STALE_INPUT`（可选 fingerprint 不匹配）、`REVERT_FAILED`、`GIT_FAILED` 或来源/绑定错误。旧 legacy 无宿主绑定的明确兼容分支可仅恢复文档，不能代替新格式完整双仓要求。 |
| Node 用法 | `const preview=await core.version.revert({version:"v0.2",preview:true});`；核对成功 data 后可 `await core.version.revert({version:"v0.2",confirm:true,expectedFingerprint:preview.data.fingerprint});`。 |
| CLI 调用 | `ait version revert <version> [--confirm] [--rollback-file <JSON>] [--preview] [--expected-fingerprint <sha256>]`。 |

| 成功结果 | 完整字段与语义 |
| --- | --- |
| RollbackPreview | `version:string;preview:true;scope:RollbackScope;paths:string[];fingerprint:string;issues:{code:string;message:string}[];repositories:{name:"docs"\|"host";directory:string;current_commit:string\|null;target_commit:string;changed_paths:string[]}[];binding:{docs_commit:string;code_commit:string;docs_ref:string}\|null`。路径由 repositories 区分两仓；binding 只在已合入整版本目标非空。预览不落盘。 |
| VersionRevertResult | `version:string;reverted:true;mode:"merged"\|"unmerged";docs_anchor:string\|null;host_anchor:string\|null;removed_versions:string[];rollback?:RollbackResult`。新格式 rollback 列真实文件和失效 TDD/TEST；artifacts 保持 mode=unmerged，removed_versions=[]。 |
| RollbackResult | `kind:"version"\|"artifacts"\|"layer";layer?:DocLayer;restored_files:string[];invalidated_tdds:string[];invalidated_tests:string[];remote_changed:false`。 |

需要保留正文返工时使用对应层 revert。仅制品回退不是设计复用确认；重新生成后重新登记回执、运行所需 TEST 并最终确认。未知结果先核对实际公开状态，不承诺重复执行只发生一次。

#### 预览并执行指定制品回退

本例复用下方完整 Node 流程的包根导入和 `unwrap`。

```ts
export async function previewArtifacts(version:string,tddRootIds:string[]){
  const core=createCoreApi();
  return unwrap(await core.version.revert({
    version,rollback:{kind:'artifacts',tddRootIds},preview:true,
  }));
}
export async function previewOwnedFiles(version:string,ownerChunkIds:string[]){
  const core=createCoreApi();
  return unwrap(await core.version.revert({version, rollback:{kind:"artifacts",ownerChunkIds}, preview:true}));
}
export async function executeArtifactRevert(preview:T.RollbackPreview){
  if(preview.scope.kind!=='artifacts')throw Error('需要明确制品范围');
  const core=createCoreApi();
  return unwrap(await core.version.revert({
    version:preview.version,rollback:preview.scope,confirm:true,
    expectedFingerprint:preview.fingerprint,
  }));
}
```

`previewArtifacts` 和 `previewOwnedFiles` 的只读结果供宿主展示并由用户决定执行。需要只回退已有 TDD 的单测时，将制品交付示例中的图查询所得单测 TEST ID 作为 `ownerChunkIds` 唯一成员；执行时可选指纹仍核对同一目标。返回后读 generation/acceptance 状态，重新完成受影响的真实生成与 TEST；文档与制品的合入仍使用正常 confirm/merge。撤销整轮或回到已合入版本时同样预览 `rollback:{kind:"version"}`，执行的目标是该版本自身的 D/C，远端不变。

### `core.version.backfillTags`

| 项目 | 规约 |
| --- | --- |
| 调用签名 | `core.version.backfillTags(): R<BackfillTagsResult>` |
| 调用与缺省语义 | 无额外缺省规则；输入按下表及该方法语义。 |
| 返回语义 | 为可验证的历史文档提交补齐缺失锚点标签；返回补齐与跳过列表 |
| 错误、前置条件与副作用 | 写 Git 标签，已存在项跳过；检查 `git` 和 `skipped[].reason`，例如 `tag_failed` |
| Node 用法 | `await core.version.backfillTags()`；实际 ID/版本/令牌取本轮公开来源，先判断结果信封。 |
| CLI 调用 | `ait version backfill-tags` |

| 成功结果字段 | 类型 | 出现条件 | 语义 |
| --- | --- | --- | --- |
| data.backfilled | `string[]` | 所有成功结果 | 成功补齐历史锚点的版本列表。 |
| data.skipped | `BackfillSkip[]` | 所有成功结果 | 本次跳过的对象；若条目含 reason 必须同时读取，不等于执行成功。 |
| data.git | `"committed" \| "unavailable"` | 所有成功结果 | 该操作是否能取得 Git 绑定的状态字段。 |

### `core.version.list`

| 项目 | 规约 |
| --- | --- |
| 调用签名 | `core.version.list(): R<VersionListResult>` |
| 调用与缺省语义 | 无额外缺省规则；输入按下表及该方法语义。 |
| 返回语义 | `{ versions: VersionSummary[] }`，按版本数值序列出；空项目为 `[]` |
| 错误、前置条件与副作用 | 只读；多活动版本 `ACTIVE_VERSION_CONFLICT`，损坏元数据不降级为空列表 |
| Node 用法 | `await core.version.list()`；实际 ID/版本/令牌取本轮公开来源，先判断结果信封。 |
| CLI 调用 | 无一一对应的已定稿命令，不为展示方便虚构。 |

| 成功结果字段 | 类型 | 出现条件 | 语义 |
| --- | --- | --- | --- |
| data.versions | `VersionSummary[]` | 所有成功结果 | 轻量历史版本列表，不含全部分析正文。 |

### `core.version.inspect`

| 项目 | 规约 |
| --- | --- |
| 调用签名 | `core.version.inspect(input:InspectVersionInput):R<VersionInspection & EvolutionInspection>`。 |
| 参数与默认 | `version:string` 必填 `vMAJOR.MINOR`；`includeReviewContext?:boolean=false`。无隐式活动版本，不接收其他字段。 |
| 返回分支 | 普通版本状态、确认与绑定，按实际来源追加 evolution/acceptance/interface_review/pending_origins；true 才展开完整 review_context。 |
| 前置与副作用 | 只读；历史绑定按所选版本读取。普通查询只读取所需业务来源，不展开无关历史分析正文，不运行测试或修复来源。 |
| 错误 | `VERSION_NOT_FOUND`、`SPEC_CONTENT_MISMATCH`、来源/配置/存储/Git 错误；损坏不返回空记录。 |
| Node 用法 | `const inspection=await core.version.inspect({version,includeReviewContext:true});`。先判断 `ok`，再按 `evolution?.pending` 中的 `file`、`root_id`、`layer` 与 `targets` 选择下一次讨论范围。 |
| CLI 调用 | `ait version status <version> --inspect [--include-review-context]`。 |

| 成功结果字段 | 类型 | 语义 |
| --- | --- | --- |
| version / phase / based_on | `string / VersionPhase / string \| null` | 版本、当前阶段与原基线。新格式内部最终确认对外仍投影 tdd-confirm，以 confirmation.state 区分。 |
| confirmation | `{state:"missing"\|"valid"\|"stale"\|"not_applicable";plan_fingerprint:string\|null;current_fingerprint:string\|null;planned_operations:number}` | 普通最终确认是否存在且仍有效。 |
| bindings | `{docs_ref:string\|null;docs_commit:string\|null;code_base:string\|null;code_result:string\|null;docs_anchor_resolvable:boolean\|null;host_anchor_resolvable:boolean\|null}` | 文档标签/提交和真实代码绑定；解析性 null 表示未探测或不适用。 |
| recovery | `VersionInspection["recovery"]` | 仅旧历史只读摘要。新格式固定 `{state:"none",phase:null,diagnostic:null}`。 |
| evolution | `EvolutionVersionStatus`，可省略 | 完整原始用户诉求、语义 revision、`pending: PendingScope[]`、可选 migration/pending_origins。`pending:[]` 表示该次读取没有待办。 |
| evolution.pending[].targets | `targets?: {id:string;state:"ready"\|"blocked";blocked_by:string[];sources:{source_id:string;confirmation_id:string\|null;batch_id:string}[]}[]` | 当前普通版本中由真实确认驱动的目标提供此字段。每项以 `id` 定位，`blocked_by` 列实际提供方。分别保留 `source_id`、`confirmation_id` 与最后生效的 `batch_id`，同一来源因多条路径到达同一目标时去重。历史或旧结果、迁移与原来源待办可省略 `targets`。 |
| 同文件单测待办 | `evolution.pending` | 普通 /2 版本的 `tdd.create` 成功后，先看 `written.evolution.pending`，再用本查询读取当前状态。按 TDD 的 `file`、`root_id` 和实际单测 ID 匹配 `targets[].id`。没有逐目标明细时也要读取同文件待办的 `causes` 和 `reason`。已覆盖的单测来源退出相应待办，仍缺的来源和阻塞方继续列出。这里判断的是设计处置，运行证据见 `acceptance`。 |
| acceptance | `AcceptanceStatus`，可省略 | 历史或当前逐 TEST/run 的结构化证据。已合入版本查其原格式清单及证据，现有项目运行器、环境或文件的变化不改写原命令及原结果。读取历史保留原退出码、信号、原因、时间及原 `log_ref`，旧日志文件缺失也能查询。新执行的 `log_ref` 为 `null`。 |
| interface_review / review_context | `InterfaceReviewStatus / InterfaceReviewContext`，可省略 | 审阅状态与显式请求时的完整依据，二者与最终确认分开判断。 |
| pending_origins | `PendingOriginView[]`，可省略 | 未处置旧来源身份与定位；active 下层为空不能解释成完成。 |

### `core.prd.create`

| 项目 | 规约 |
| --- | --- |
| 调用签名 | `core.prd.create(input: WithAnalysisMode<PrdInput, "model">): R<ModelDiscussion>`<br>`core.prd.create(input: WithAnalysisMode<PrdInput, "references">): R<ReferencedDiscussion>`<br>`core.prd.create(input: PrdInput): R<DocumentResult>`<br>`core.prd.create(input: PrdInput \| WithAnalysisMode<PrdInput, "inline" \| "references">): R<DocumentResult \| ReferencedDiscussion>`<br>`core.prd.create<M extends ContentMode>(input: WithAnalysisMode<PrdInput, M>): R<AnalysisResult<M, DocumentResult>>`<br>`core.prd.create(input: PrdInput \| WithAnalysisMode<PrdInput, ContentMode>): R<DocumentResult \| ReferencedDiscussion \| ModelDiscussion>` |
| 调用与缺省语义 | `evolution.kind="analyze"` 的 `contentMode` 默认 `"inline"`。传模式变量时按成功结果的 `data.mode` 缩窄。既有 apply 和旧调用继续使用原参数。 |
| model 成功分支 | `ModelDiscussion` 的 `mode:"discussion-context-model"`、`version`、`layer`、`id`、`parent`、`context_token`、`model_input:ModelInput` 与 `evolution:ModelContext`。`parent` 为实际父锚点，PRD 为 null。没有 `background` 或 `texts` 字符串副本。`evolution.sources[].content_ref`、可空 `upstream_changes[].before_ref`/`after_ref`、迁移来源和已绑定测试文件的引用均以本次 `model_input.sources` 的零起始索引定位，参见模型阅读示例。原讨论令牌及 apply 规则保持。 |
| 返回语义 | `analyze` 只读。省略模式或显式 `"inline"` 返回 `discussion-context`，`"references"` 返回 `discussion-context-references`，`"model"` 返回 `discussion-context-model`。提供整份现行 PRD 与本轮完整用户原话。 `apply` 返回 `written`。旧调用按是否提供 `content` 区分讨论与写入。 |
| 错误、前置条件与副作用 | 活动版本须为 `empty` 或 `prd-creating`。讨论只读，apply 写入正文、图/索引、实际变更决定及语义 revision。PRD 拒绝 `parent`。来源、内容、令牌和阶段失效按以下失败分支处理。非法正文模式或 apply 携带 `contentMode` 返回 `USAGE_ERROR`。 |
| Node 用法 | `await core.prd.create({id:"[PRD]-product",evolution:{protocol:"spec-evolution/1",kind:"analyze",userRequest:"本轮完整用户诉求"}})`；实际 ID/版本/令牌取本轮公开来源，先判断结果信封。 |
| CLI 调用 | `ait prd create <id> [--content <text> 或 --content-file <path>] [--action add\|modify] [--context-token <token>] [--skip-context] [--overrides <id>] [--file <path>]` |
| 新规范适用性 | 0.4.1 使用本条既有形态；能力探测通过后才使用同条下方的 spec-evolution/1 扩展，不以内部类型冒充公开参数。 |

| 输入字段 | 类型 | 必填性 | 默认值及说明 |
| --- | --- | --- | --- |
| input.id | `string` | 必填 | 必填完整 chunk ID：[PRD]/[FSD]/[TDD]-名称，名称为小写字母/数字/下划线及连字符分段；可带 :子块（TEST 保留大写）。层必须与方法一致。v1 analyze/apply 均以目标文件根 ID 为锚点。 |
| input.content | `string \| undefined` | 可省略 | 旧调用：省略取得背景，提供（含空串）进入写入。v1 evolution 输入存在时顶层 content 必须省略，正文放在 decisions 的对应 chunk；返回仍沿用原 mode。 |
| input.action | `"add" \| "modify" \| undefined` | 可省略 | 缺省时，ID 已在基线则为 `modify`，否则为 `add`；显式值不绕过已有 chunk 或修改目标检查 |
| input.overrides | `string \| undefined` | 可省略 | 可选，被替换的基线根 ID，用于根重命名；不支持借此重命名 split |
| input.contextToken | `string \| undefined` | 可省略 | 旧有正文写入且不 skipContext 时条件必填。v1 kind=apply 必填、kind=analyze 不传；必须与同一 id/parent/file/操作及来源匹配。 |
| input.skipContext | `boolean \| undefined` | 可省略 | 旧签名保留，缺省 false，与 contextToken 互斥。spec-evolution/1 版本 true 明确报 EVOLUTION_REQUIRED，不允许省略必要分析。 |
| input.file | `string \| undefined` | 可省略 | 相对该层规格目录，可带或不带层前缀/.md；禁止绝对路径、.. 或跨层。v1 请求建议完整 prd\|fsd\|tdd/[类型]-名称.md；讨论和提交采用等价规范位置。 |

| 成功结果字段 | 类型 | 出现条件 | 语义 |
| --- | --- | --- | --- |
| data.mode | `"discussion-context"` | 未提交 content（v1:kind=analyze） | 本方法返回联合的判别字段；具体取值和字段条件见本 API。 |
| data.version | `string` | mode="discussion-context" | 本次对象所属版本；null 只在声明允许时表示基线交付或没有活动版本。 |
| data.layer | `DocLayer` | discussion-context 与 written 均有 | 当前规格层 prd/fsd/tdd，不是模块深度。 |
| data.id | `string` | discussion-context 与 written 均有 | 当前结果对应的完整 chunk 身份，不能用标题代替。 |
| data.parent | `string \| null` | mode="discussion-context" | 结构父 chunk；PRD 没有父级，因此为 null。 |
| data.background | `string` | mode="discussion-context" | 完整模型讨论正文；宿主必须完整读取，不能拿摘要代替。 |
| data.context_token | `string` | mode="discussion-context" | 绑定本次版本、来源和写入意图的 opaque token；不得解码或伪造。 |
| data.mode | `"written"` | 提交 content（v1:kind=apply） | 本方法返回联合的判别字段；具体取值和字段条件见本 API。 |
| data.file | `string` | mode="written" | 规格逻辑文件位置，旧形态可无 .md；读取 API 的返回值原样使用，不拼成制品路径。 |
| data.chunks | `string[]` | mode="written" | 本次实际触及的 chunk ID。新格式纯图提交只新增一条合法边时，返回该边的两个端点，调用方按集合比较。正文和图均无差异时返回 `[]`。 |
| data.edges | `EdgeRef[]` | mode="written" | 实际图关系；不是用正文猜出的引用。端点在查询结果中为 chunk ID，在存储图中为 URI。 |
| data.phase | `VersionPhase` | mode="written" | 业务阶段。历史 prd_locked/impl_locked/coding 仅为兼容读值；新流程使用 *-creating/*-confirm/merged，不将其当作测试通过。 |
| data.audit | `SkipContextAudit \| undefined` | mode="written" 且旧策略 skipContext=true | 旧 skipContext 路径留下的审计；不证明完整分析已完成，v1 不允许用它跳过必要输入。 |

| 该 API 的 v1 新增输入 | 类型 | 必填/默认 | 精确含义 |
| --- | --- | --- | --- |
| evolution | `EvolutionInput` | 旧调用可省略 | 现行协议为 `spec-evolution/1`，`kind` 为 `analyze` 或 `apply`。PRD 两种分支均必须传同一份 `userRequest`。 |
| evolution.contentMode | `"inline" \| "references" \| "model"` | 仅 analyze 可选，默认 `"inline"` | 省略和显式 `"inline"` 返回原讨论正文。`"references"` 需要 `capabilities.context_references === 1`，`"model"` 需要 `capabilities.model_input === 1`。模型直接读取成功结果的 `model_input.text`，来源由有序 UTF-8 区间核对。apply 中出现该字段或传非法值、`null`，返回 `USAGE_ERROR`。 |
| evolution.userRequest | `string` | analyze、apply 均必填，无默认 | 接受非空自由文本。直接传本轮完整用户原话，保留原文和换行。宿主从整份 PRD 中判断受影响的需求，用户只需说明诉求。 |
| evolution.decisions | `Decision[]` | apply 必填，analyze 省略 | 新需求用 `add` 并提供新 ID、完整正文、插入位置及依据。实际修改用模型选出的原块 ID、完整更新正文及依据，`before_hash` 可省略，传入时 AIT 核对本次讨论中的旧摘要。无正文变化传 `[]`。 |
| evolution.graph | `GraphChanges` | apply 必填，analyze 省略 | 明确送入实际图差异。各数组均必填，无差异传空数组。 |
| 原 id/file | 原参数 | 保留 | `id` 是唯一 PRD 文件根。新项目由宿主选择合法根，已有项目通过 `search.baselineSummary({scope:"prd"})` 查唯一无冒号根。 |

| 前置状态 | 成功状态 | 重试及失败处理 |
| --- | --- | --- |
| empty 或 prd-creating | 讨论不改阶段，成功 apply 进入/保持 prd-creating | 提交后再次规划变更，或收到 `CONTEXT_TOKEN_STALE` 时，重新调用 `analyze` 获取当前完整讨论和新令牌。 |

| v1 调用规则 | 内容 |
| --- | --- |
| origin参数 | PRD的analyze/apply均禁止originId和originResolution；本层只决定完整PRD，返回的下层pending_origins必须继续逐层处理。 |
| 分析分支 | 以唯一 PRD 根 `id` 与可选 `file` 发起 `evolution:{protocol:"spec-evolution/1",kind:"analyze",userRequest}`。省略顶层 `content`、`action`、`overrides`、`skipContext` 和 `contextToken`。已有项目返回完整现行 PRD。首轮没有既有 PRD 时，现行正文来源为空。 |
| 提交分支 | 沿用同一 `id`/`file`、原 `contextToken` 和分析时的原始 `userRequest`，调用 `evolution.kind="apply"`。修改用分析选出的已有需求 ID，提供修改后的完整块。新增在当前 PRD 文件内指定插入位置。省略未改块，AIT 继承其当前正文、身份和有效关系。 |
| 返回兼容 | 默认与显式 inline 仍使用 `discussion-context` 与原字段。引用分析使用 `discussion-context-references`，模型阅读分析使用 `discussion-context-model`。提交仍是 `written`，其 evolution 为 `EvolutionApplied`。 |
| 用户诉求保存 | analyze只读；首次PRD apply才把原始诉求和决定一起持久化。PRD返工后变更诉求必须重新analyze并在apply时替换本轮诉求来源，失效受影响下游。 |
| 合法正文 | 每个content为该chunk完整Markdown，自身 @id 与该层标题正确。PRD需求有用户故事和编号验收；FSD每chunk含唯一 ### 对外接口，无接口留空且每文件有 :TEST；TDD每文件有 :TEST。content不得声明具体关系或手填target_file，后者由图投影补入。 |
| 结构归属 | `spec-evolution/1` 的 `parent` 和 `parentSplit` 用于选定讨论范围。新增结构边由调用方在 `evolution.graph.add` 中提交，文件内归属用 `graph.nodes.set[].containing_chunk`。已有合法边在无图差异时沿用。仅在支持省略 `evolution` 的旧接口中，正文写入根据传入的父锚点生成结构边。 |
| 输入完整性 | `background` 是完整模型讨论正文，`evolution.original_request` 是原始用户诉求，`evolution.sources` 提供按来源投影的全文、块和接口。唯一现行 PRD 以完整文档参与分析，即使诉求只改一项。`required_decisions` 提供已有 ID 和可选提交的前态摘要。把完整输入交给模型，结合全篇选择原 ID。 |
| 仅图变化 | `decisions:[]` 可以和真实、合法的边差异一起提交，端点须在讨论允许范围，变更后仍须满足唯一归属、需求追溯和 TEST 绑定。本次只新增一条合法边时，`evolution.decisions` 为 `[]`，`chunks` 包含该边两个端点。新增时省略 `file` 由合法根推导，已有文件复用原图位置。 |
| 图变更 | graph中四种边端点必须真实存在或由同次合法add产生。remove精确匹配旧边，未列边保留；artifacts/tests的set只替换该owner/test键，remove为明确移除列表。模型检查及正文/图/决定/状态一次受控提交。 |
| 关联写入范围 | 边的两端须为当前文件与本次真实来源或同批新增的对象。/2 中没有 TEST 业务边，制品与覆盖使用所属规格的独立绑定；/1 的旧测试 TDD 跨父登记参见 `core.tdd.create`。其它模块或冻结层正文不得借此写入。 |
| 新增依赖提供方 | 需要尚未进入上下文的既有模块时，先用search.baselineSummary或graph.query识别真实chunk，再在analyze的evolution.includeChunkIds追加其身份；core提取所需完整接口/上游并绑定token，apply回传相同集合。此字段只扩展只读依据，不扩大正文修改范围，也不允许裁剪自动必需来源。端点不存在报MISSING_ENDPOINT，仍缺来源报CONTEXT_SOURCE_REQUIRED，重新分析后再提交。 |
| 分步完整性 | FSD阶段不要求尚不存在的TDD端点；TDD阶段可先建立实现文件，再创建测试文件并补齐真实测试绑定。未完成项进入pending，禁止虚构端点。层confirm只阻断本层未处置项，允许明确的下层待办；tdd.confirm要求全部有效规格/测试绑定闭合，退役制品则可待codegen删除。version.confirm/merge不得保留未闭合待办。 |
| 修改后的自身 TEST | FSD 或 TDD 正文提交后，从 `version.inspect({version})` 的 `data.evolution.pending` 取得真实待办。普通 /2 既有 TDD 仅改根时，首次讨论已覆盖候选根对同文件直接单测的影响且判据仍适用，可随根提交一并结清。仍有待办时重新 `analyze`，按最新有效来源处理。判据确有变化才提交 `modify`，无需改正文或图时提交真实空差异。模块验收与旧图仍按各自的待办处理。本层待办未处置时仍不能确认。 |
| 非法修改 | 普通 `decisions` 中的 `keep` 或 `delete`、非空的 `graph.nodes.remove` 均在写入前报 `USAGE_ERROR`。提交同文并标为 `modify`、间接换掉现有 ID、删除最后一个合法归属或破坏唯一制品及 TEST 绑定按图约束拒绝，同批其他变更一并拒绝。历史退役与旧来源的已存动作按原版本解释。 |
| 完整空差异 | 完成讨论后传原令牌、`decisions:[]` 与各数组均为空的完整 `graph`。正文和图均无差异时，写入结果的 `chunks` 和 `evolution.decisions` 都返回 `[]`。正文、身份、有效关系继承当前工作态，仍可完成当次分析。 |
| 失败 | EVOLUTION_REQUIRED：必须使用新协议；EVOLUTION_INVALID：字段冲突/模式非法；IMPACT_UNRESOLVED：缺处置；SPEC_INVALID：包括普通下层 apply 提交仍等待提供方的目标；CONTEXT_TOKEN_STALE：现状变更；GRAPH_CHANGE_INVALID：图不合法。除明确partial故障外失败不产生半写入。 |
| CLI 扩展 | 沿用原create/decompose位置参数，新增可选 --evolution-file <UTF-8 JSON> 读取 EvolutionInput，提交仍用原 --context-token；不得同时传 --content/--content-file/--action/--overrides/--skip-context。不是通用 --input-file，更不新增顶层命令。 |

| 迁移版本的同一路径 | 规则 |
| --- | --- |
| analyze | 同一命令/方法按已存migration版本返回完整evolution.migration；PRD仍全篇原需求+原请求，后层从相关PRD前后开始。 |
| apply | evolution.migration为上述处置集合；目标文件正常decisions/graph必须同时合法。迁移context限定本层可处置源，跨层/未知hash/同源重复/target层不符拒绝；不能临时把整份候选图写进.meta。 |
| 旧新文件重组 | 新目标file/id需在本层分析范围内；source_id原文件可不同，replace记录为谱系pending，真正新图只由正常graph维护。共享内容不自动级联删除。 |

| 跨文件来源处置 | 规则 |
| --- | --- |
| 明确本层来源 | `includeChunkIds` 增加真实只读来源，传给 analyze 和 apply 的集合一致。普通 `modify` 可省略 `before_hash`，提供时 AIT 对照本次讨论中的对应块核对。旧来源、已存处置、待处理义务及共享身份按其来源读取。显式迁移继续使用 `MigrationDispositions`。 |
| 制品退出 | 旧源独有TDD的retire决定将完整旧TDD文件及TEST、到原PRD的去重祖先/依赖、唯一原制品绑定物化进retiring；不会加入active图。delivery.prepare({tddRootId,artifactAction:"delete"})仅选该版本不可变旧绑定，write仅选active；同ID换父/换路径的old/current由角色分离，禁止双active owner。没有旧owner的制品不能无设计删除。 |

| 成功结果完整分支 | 字段、类型与语义 |
| --- | --- |
| discussion-context | `mode:"discussion-context";version:string;layer:DocLayer;id:string;parent:string\|null;background:string;context_token:string;evolution?:EvolutionContext`。完整 background 与 evolution 供模型全文读取；新格式 analyze 必有 evolution，讨论不推进阶段。 |
| discussion-context-references | `ReferencedDiscussion`。保留 `version`、`layer`、`id`、`parent`、`context_token`。`texts:string[]` 和有序 `background_refs:TextRef[]` 还原完整背景。`evolution` 为 `ReferencedContext`，来源正文读取 `content_ref`，前后完整正文读取可空的 `before_ref` 与 `after_ref`。参见 `core.fsd.create` 的引用还原示例。 |
| written | `mode:"written";layer:DocLayer;id:string;file:string;chunks:string[];edges:EdgeRef[];phase:VersionPhase;audit?:SkipContextAudit;evolution?:EvolutionApplied`。新格式 apply 必有 evolution，包含 revision/decisions/pending/staged_deletions、可选 migration/pending_origins。`decisions` 列出本次实际正文增改，`chunks` 列出实际触及的块。只新增一条合法边时 `decisions` 为 `[]`，`chunks` 包含两个端点。正文和图均无差异时两者均为 `[]`。当前普通 `staged_deletions` 为空；written 不含 version，不等于已确认/生成/验收。 |

| 本方法演进字段与默认 | 规约 |
| --- | --- |
| evolution.protocol / kind | `"spec-evolution/1" / "analyze"\|"apply"`；新格式必需。 |
| includeChunkIds | `string[]` 可省略，默认[]；只扩展真实只读依据，不裁减自动来源、不扩大正文写集，analyze/apply相同。 |
| includeArtifactPaths | `string[]` 可省略，默认[]；本方法只接受无选择，非空为 USAGE_ERROR，原文件接管选择仅 TDD current 允许。 |
| decisions / graph | apply 必填 `Decision[]` 与 `GraphChanges`。只传实际增改和明确图差异。可以省略普通修改的 `before_hash`。无正文变化用 `decisions:[]`，图中各无差异的数组传 `[]`。 |
| migration | `MigrationDispositions` 可省略，仅显式迁移版本按当前层来源提供，普通版本禁止。 |
| 返回分支与副作用 | analyze 完整只读讨论；apply 保存本文件正文、图、决定及语义 revision。普通规格操作不调用 Git。 |
| 本方法失败补充 | `USAGE_ERROR`、`EVOLUTION_REQUIRED`、`EVOLUTION_INVALID`、`CONTEXT_TOKEN_STALE`、`IMPACT_UNRESOLVED`、`GRAPH_CHANGE_INVALID`、`SOURCE_MISSING`/`SOURCE_INVALID`；实际领域错误以 code 与完整 issues 为准。 |

#### 用用户原话分析，再按原 ID 提交

在 `empty` 或 `prd-creating` 的活动版本调用。`prdRootId` 是唯一 PRD 根。把用户输入原样交给 `analyze`，再把返回的完整 `background` 和 `evolution` 给模型。模型可以选择更新一个已有块、提出一个新块，或确认现有正文已满足诉求。以下示例处理这三个结果。

~~~ts
import type { ApiResult, CoreApi, Decision, EvolutionDiscussionResult, GraphChanges } from "ait-core";

function readResult<T extends object>(result: ApiResult<T>): T {
  if (!result.ok) throw Object.assign(new Error(result.error), { code: result.code, details: result.details });
  return result.data;
}

function emptyGraphChanges(): GraphChanges {
  return {
    nodes: { set: [], remove: [] },
    add: [],
    remove: [],
    artifacts: { set: [], remove: [] },
    tests: { set: [], remove: [] },
    interfaces: { set: [], remove: [] },
    uses: { set: [], remove: [] },
  };
}

export async function applyPrdRevision(
  core: CoreApi,
  prdRootId: string,
  userRequest: string,
  decide: (discussion: EvolutionDiscussionResult) => Promise<Decision | null>,
) {
  const discussed = readResult(await core.prd.create({
    id: prdRootId,
    evolution: { protocol: "spec-evolution/1", kind: "analyze", userRequest },
  }));
  if (discussed.mode !== "discussion-context" || !discussed.evolution) {
    throw new Error("缺少完整 PRD 讨论");
  }
  const change = await decide({ ...discussed, evolution: discussed.evolution });
  const graph = emptyGraphChanges();
  if (change?.action === "modify" &&
      !discussed.evolution.required_decisions.some(chunk => chunk.id === change.id)) {
    throw new Error("修改须使用本次讨论中的已有块 ID");
  }
  if (change?.action === "add") {
    const root = change.id === prdRootId;
    graph.nodes.set.push({
      id: change.id,
      file: discussed.evolution.scope.file,
      layer: "prd",
      containing_chunk: root ? null : prdRootId,
      role: root ? "root" : "responsibility",
    });
  }
  const written = readResult(await core.prd.create({
    id: prdRootId,
    contextToken: discussed.context_token,
    evolution: {
      protocol: "spec-evolution/1",
      kind: "apply",
      userRequest,
      decisions: change === null ? [] : [change],
      graph,
    },
  }));
  if (written.mode !== "written" || !written.evolution) {
    throw new Error("缺少完整 PRD 写入结果");
  }
  return written;
}
~~~

- 修改时，模型从完整 PRD 选出原 ID，返回 `action:"modify"`、`id`、更新后的完整 `content` 和非空 `reason`。可附上本次 `required_decisions` 中对应的 `before_hash`。AIT 用原令牌校验讨论来源，并核对传入的摘要。
- 新增时，模型返回 `action:"add"`、新 `id`、完整 `content`、非空 `reason` 及 `placement:{file:discussion.evolution.scope.file,after_chunk}`。`after_chunk:null` 表示文档头之后，字符串表示同文件的实际锚点。示例为该新增块声明图节点。
- 没有必要更改时，模型返回 `null`。提交使用原令牌、`decisions:[]` 和各数组为空的 `graph`。成功时 `evolution.decisions` 与 `chunks` 均为空。JavaScript 请求中的普通 `keep`、`delete` 和非空 `graph.nodes.remove` 返回 `USAGE_ERROR`，同批其它差异一起拒绝。

### `core.prd.confirm`

| 项目 | 规约 |
| --- | --- |
| 调用签名 | `core.prd.confirm():R<LayerConfirmResult>`。 |
| 参数与默认 | 无参数，无业务字段。 |
| 返回分支 | `version:string;confirmed:string[];phase:VersionPhase`。普通确认的 `confirmed_batches?:string[]` 按生效顺序返回本次确认实际纳入的变更批次 ID；没有批次在本次生效时为 `[]`。兼容结果可以省略此字段。 |
| 前置与副作用 | prd-creating 且完整 PRD 决定闭合，冻结 PRD 为 prd-confirm；保留真实下层待办。写设计状态与变更，不运行测试或提交 Git。 |
| 错误 | `PRD_LAYER_NOT_OPEN`、`PHASE_NOT_OPEN`、`IMPACT_UNRESOLVED`、`CONTENT_INVALID` 或来源/关系错误；失败不开放 FSD。 |
| Node 用法 | `const locked=await core.prd.confirm();`。 |
| CLI 调用 | `ait prd confirm`。 |

### `core.prd.revert`

| 项目 | 规约 |
| --- | --- |
| 调用签名 | `core.prd.revert(input?:LayerRevertInput):R<LayerRevertResult>`。 |
| 参数与默认 | `LayerRevertInput=Record<string,never>`；省略或空对象，无其他字段。 |
| 返回分支 | `version:string;reverted:string[];phase:VersionPhase;rollback?:RollbackResult`；reverted 是本次返工 chunk ID，不是布尔。 |
| 前置与副作用 | 同一未合入版本已到本层或更后层；重开 PRD 为 prd-creating，保留当前正文，失效相应下游生成、验收及最终确认；不运行测试、不提交 Git。 |
| 错误 | `PRD_LAYER_NOT_OPEN`（旧形态）、`PHASE_NOT_OPEN`、`NO_ACTIVE_VERSION`、缺来源或存储错误；失败不伪造内容点或通过。 |
| Node 用法 | `const reopened=await core.prd.revert();`，随后重新 analyze/apply 处理真实待办。 |
| CLI 调用 | `ait prd revert`。 |

新格式成功的 `rollback` 为 `{kind:"layer",layer:"prd",restored_files:string[],invalidated_tdds:string[],invalidated_tests:string[],remote_changed:false}`；只保留正文重开时 restored_files 可为空。层返工不撤销整个版本，也不代替保留设计的仅制品回退。

### `core.fsd.create`

| 项目 | 规约 |
| --- | --- |
| 调用签名 | `core.fsd.create(input: WithAnalysisMode<DocumentInput, "model">): R<ModelDiscussion>`<br>`core.fsd.create(input: WithAnalysisMode<DocumentInput, "references">): R<ReferencedDiscussion>`<br>`core.fsd.create(input: DocumentInput): R<DocumentResult>`<br>`core.fsd.create(input: DocumentInput \| WithAnalysisMode<DocumentInput, "inline" \| "references">): R<DocumentResult \| ReferencedDiscussion>`<br>`core.fsd.create<M extends ContentMode>(input: WithAnalysisMode<DocumentInput, M>): R<AnalysisResult<M, DocumentResult>>`<br>`core.fsd.create(input: DocumentInput \| WithAnalysisMode<DocumentInput, ContentMode>): R<DocumentResult \| ReferencedDiscussion \| ModelDiscussion>` |
| 调用与缺省语义 | `evolution.kind="analyze"` 的 `contentMode` 默认 `"inline"`。传模式变量时按成功结果的 `data.mode` 缩窄。既有 apply 和旧调用继续使用原参数。 |
| model 成功分支 | `ModelDiscussion` 的 `mode:"discussion-context-model"`、`version`、`layer`、`id`、`parent`、`context_token`、`model_input:ModelInput` 与 `evolution:ModelContext`。`parent` 为实际父锚点，PRD 为 null。没有 `background` 或 `texts` 字符串副本。`evolution.sources[].content_ref`、可空 `upstream_changes[].before_ref`/`after_ref`、迁移来源和已绑定测试文件的引用均以本次 `model_input.sources` 的零起始索引定位，参见模型阅读示例。原讨论令牌及 apply 规则保持。 |
| 返回语义 | `analyze` 只读。省略模式或显式 `"inline"` 返回 `discussion-context`，`"references"` 返回 `discussion-context-references`，`"model"` 返回 `discussion-context-model`。提供当前根模块及实际确认的上游来源。`apply` 返回 `written`，包含实际触及的 `chunks` 和与根相关的 `edges`。旧调用按是否提供 `content` 区分讨论与写入。 |
| 顶层与下层来源 | /2 顶层 FSD 的讨论始终包含完整已确认 PRD 和现有顶层 FSD 全文；需求只有局部增改或本轮 PRD 空差异时仍交付全文。子模块讨论按当前轮有效的 PRD 增量和实际父职责选取来源。 |
| 顶层已有职责纠错 | 普通 `ait-specgraph/2` 版本完成 PRD 空差异提交并确认后，即使没有其他上游变更或 FSD 待办，也可从唯一 `derives` 定位的既有顶层 FSD 取得纠错讨论。`evolution.upstream_changes` 可为 `[]`，可提交的当前普通职责见 `evolution.required_decisions`。沿用原职责 ID、同一讨论范围和 `context_token`，提交实际 `modify` 及完整新正文、修正理由和真实图差异。若 PRD 缺少该条款或实际需求发生改变，先修改并确认 PRD。 |
| 错误、前置条件与副作用 | 讨论只读，写入有持久化；需 PRD 已确认，常见 `PRD_NOT_CONFIRMED`、FSD 声明及关系错误。非法正文模式或 apply 携带 `contentMode` 返回 `USAGE_ERROR`。普通 apply 提交仍等待提供方的目标时，写入前返回 `SPEC_INVALID`，`details.effect` 为 `none`。 |
| Node 用法 | `await core.fsd.create({id:"[FSD]-product",parent:"[PRD]-product",evolution:{protocol:"spec-evolution/1",kind:"analyze"}})`；实际 ID/版本/令牌取本轮公开来源，先判断结果信封。 |
| CLI 调用 | `ait fsd create <id> [共用正文选项] [--parent <prdRootId>]` |
| 新规范适用性 | 0.4.1 使用本条既有形态；能力探测通过后才使用同条下方的 spec-evolution/1 扩展，不以内部类型冒充公开参数。 |

| 输入字段 | 类型 | 必填性 | 默认值及说明 |
| --- | --- | --- | --- |
| input.id | `string` | 必填 | 必填完整 chunk ID：[PRD]/[FSD]/[TDD]-名称，名称为小写字母/数字/下划线及连字符分段；可带 :子块（TEST 保留大写）。层必须与方法一致。v1 analyze/apply 均以目标文件根 ID 为锚点。 |
| input.parent | `string \| undefined` | 可省略 | 普通 /2 分析可传已确认的唯一 PRD 根 ID 来指定讨论范围，省略时使用当前唯一 PRD。提交沿用该次讨论的输入和令牌。旧接口正文写入时，传入父锚点会创建 `derives`。 |
| input.content | `string \| undefined` | 可省略 | 旧调用：省略取得背景，提供（含空串）进入写入。v1 evolution 输入存在时顶层 content 必须省略，正文放在 decisions 的对应 chunk；返回仍沿用原 mode。 |
| input.action | `"add" \| "modify" \| undefined` | 可省略 | 缺省时，ID 已在基线则为 `modify`，否则为 `add`；显式值不绕过已有 chunk 或修改目标检查 |
| input.overrides | `string \| undefined` | 可省略 | 可选，被替换的基线根 ID，用于根重命名；不支持借此重命名 split |
| input.contextToken | `string \| undefined` | 可省略 | 旧有正文写入且不 skipContext 时条件必填。v1 kind=apply 必填、kind=analyze 不传；必须与同一 id/parent/file/操作及来源匹配。 |
| input.skipContext | `boolean \| undefined` | 可省略 | 旧签名保留，缺省 false，与 contextToken 互斥。spec-evolution/1 版本 true 明确报 EVOLUTION_REQUIRED，不允许省略必要分析。 |
| input.file | `string \| undefined` | 可省略 | 相对该层规格目录，可带或不带层前缀/.md；禁止绝对路径、.. 或跨层。v1 请求建议完整 prd\|fsd\|tdd/[类型]-名称.md；讨论和提交采用等价规范位置。 |

| 该 API 的 v1 新增输入 | 类型 | 必填/默认 | 精确含义 |
| --- | --- | --- | --- |
| evolution | EvolutionInput | 扩展可选字段 | kind=analyze 不传 userRequest，继承本轮 PRD 已确认的原始诉求；kind=apply 使用原 contextToken，提交该文件的实际增改或空差异，未改身份继承当前工作态。 |
| evolution.graph.interfaces.set / remove | `InterfaceBinding[]` / `{boundary_chunk:string;symbol:string}[]` | apply 的 `GraphChanges` 中均必填，无差异用 `[]` | 以边界职责与符号为键；`set` 新增或替换登记，`remove` 明确移除既有登记，未列项沿用。普通顶层 FSD 的职责可为实际对项目调用方承诺的符号填 `project_public:true`，模块专用符号省略该字段。定义和实现须位于该职责或它的实际结构承接范围，并提供可核对的有效声明。参数形状错误为 `USAGE_ERROR`，边界、归属或唯一性冲突为 `MUTATION_CONFLICT`，缺接口声明为 `INTERFACE_MISSING`，缺定义来源为 `SOURCE_MISSING`。 |
| /2 顶层结构边 | `EdgeInput`，放在 `evolution.graph.add` | 新建顶层 FSD 时必填 | 例如 `{src:"[PRD]-product",dst:"[FSD]-product",rel:"derives"}`。`src` 是已确认 PRD 的根 chunk ID，`dst` 是本次新增的唯一顶层 FSD 根 chunk ID。已有该边时沿用，PRD 具体功能 chunk 不建 `derives`。在 `graph.nodes.set` 同批提交新增节点，根的 `containing_chunk` 为 `null`。 |
| /2 职责与下游 | 同版有效图及实际 `GraphChanges` | 本层规划与分解，TDD 层细化 | 同份 FSD 的不同普通具体功能 chunk 可以分别 `decomposes` 到子 FSD 根、`details` 到普通 TDD 根。子模块用本层 `fsd.decompose` 承接，本层直接实现职责的文件设计由后续 `tdd.create` 承接。每个源 chunk 自己的向下去向互斥，未到下层的设计可保持明确待办。错误组合在写入前整体拒绝；已有 `depends_on` 仍须为合法同父责任之间的契约依赖。每个模块 TEST 直接绑定自己的文件。 |
| evolution.contentMode | `"inline" \| "references" \| "model"` | 仅 analyze 可选，默认 `"inline"` | 省略和显式 `"inline"` 返回原讨论正文。`"references"` 需要 `capabilities.context_references === 1`，`"model"` 需要 `capabilities.model_input === 1`。模型直接读取成功结果的 `model_input.text`，来源由有序 UTF-8 区间核对。apply 中出现该字段或传非法值、`null`，返回 `USAGE_ERROR`。 |
| evolution.originId | `string` | 下层analyze/apply可省略；PRD禁止 | 从同版本 `pending_origins[].id` 原样取得，格式po-加64位小写SHA256；省略只分析current，pending-only目标不会被当成新文件。 |
| evolution.originResolution | `{action:"retain"\|"modify"\|"delete"}` | 仅origin apply必填 | 与originId同时提供；analyze和普通current apply禁止。retain逐块承接原文件，modify调整或重归属，delete明确退出原文件；AIT 根据本次讨论核对所选旧来源的完整内容和身份。 |
| `ait-specgraph/2` 的模块 TEST | `GraphChanges` | apply 时按本文件提交 | 模块 TEST 的 ID 取当前 FSD 实际 TEST 节点。apply 在 `graph.artifacts.set` 中提供 `{owner_chunk:<TEST ID>,target_file:<项目相对路径>}`。`graph.tests.set` 以该 TEST 为 `test_chunk`、`kind:"module"`，另填 `subjects`、`child_tests`、`unit_targets`、`runs`。`test_tdd_roots` 为 `[]`，每个 run 给 `id` 与 `scenario_chunk`，省略 `test_tdd_root`。启用共享运行器后，在 `runs[].execution` 声明文件或组、额外直接前置、准备名称及可选超时，见 `core.acceptance.set` 的示例。TEST 没有业务入边及出边。 |
| 显式转换旧模块测试 | `MigrationContext` / `MigrationDispositions` | 仅显式转换 | analyze 从本次所选 TEST、原覆盖和旧属主取得测试文件，`evolution.migration.artifact_sources` 携带其完整原字节载体与来源。apply 对每条旧路径以 `source_path`、`before_sha256` 与 `action` 记录处置。`reuse`、`regenerate` 的 `target_owner_chunk` 为已选定的新属主，`retire` 为 `null`；与 `target_tdd_root` 恰选一个。 |

| 前置状态 | 成功状态 | 重试及失败处理 |
| --- | --- | --- |
| prd-confirm 或 fsd-creating | 讨论只读，成功 apply 为 fsd-creating | 同 PRD；不能跳过已确认需求 |

| 成功结果完整分支 | 字段、类型与语义 |
| --- | --- |
| discussion-context | `mode:"discussion-context";version:string;layer:DocLayer;id:string;parent:string\|null;background:string;context_token:string;evolution?:EvolutionContext`。完整 background 与 evolution 供模型全文读取；新格式 analyze 必有 evolution，讨论不推进阶段。 |
| discussion-context-references | `ReferencedDiscussion`。保留 `version`、`layer`、`id`、`parent`、`context_token`。`texts:string[]` 和有序 `background_refs:TextRef[]` 还原完整背景。`evolution` 为 `ReferencedContext`，来源正文读取 `content_ref`，前后完整正文读取可空的 `before_ref` 与 `after_ref`。参见 `core.fsd.create` 的引用还原示例。 |
| `evolution.pending[].targets` | `targets?: {id:string;state:"ready"\|"blocked";blocked_by:string[];sources:{source_id:string;confirmation_id:string\|null;batch_id:string}[]}[]`。普通讨论列出实际目标及各自来源。`ready` 是当前可受理目标，`blocked` 先处理 `blocked_by` 指明的提供方。`required_decisions` 仅列本次可提交的已有目标；`sources` 还包含只读依据。 |
| `evolution.required_test_targets` | 普通 `/2` 讨论中，列出本 FSD 文件内本次可受理的既有 TEST ID。父级与直接下级覆盖只作读取依据。见下方“既有 TEST 的讨论与修改”，其中说明模型来源、写前运行冲突和修订方式。 |
| `evolution.upstream_changes` | 普通 `analyze` 返回影响当前根模块文件的已确认 PRD 来源，无相关变化时为 `[]`。历史兼容、显式迁移及 `originId` 旧来源讨论可省略。每项的 `batch_id:string` 是该来源在本次上层确认中最后生效的变更批次 ID，可与该次确认返回的 `confirmed_batches` 对照。`source_id:string` 为稳定的上层 chunk ID。`source_revision:string`、`revision:string` 分别标识这条来源的前、后修订，外层 `evolution.source_revision` 绑定本次讨论。`target_ids:string[]` 列当前文件被影响的责任 ID，`reasons:string[]` 列去重后的传播原因。`before`、`after` 各为 `string \| null`，分别给完整的前、后 chunk 正文，缺少对应态时为 `null`，例如新增块的 `before`。同一块在一次确认前多次提交时，仍给首次变更前的正文和最终生效后的正文。同一来源沿多条路径到达当前文件时合并原因，不同确认分别保留。 |
| written | `mode:"written";layer:DocLayer;id:string;file:string;chunks:string[];edges:EdgeRef[];phase:VersionPhase;audit?:SkipContextAudit;evolution?:EvolutionApplied`。新格式 apply 必有 evolution，包含 revision/decisions/pending/staged_deletions、可选 migration/pending_origins。`decisions` 列出本次实际正文增改，`chunks` 列出实际触及的块。只新增一条合法边时 `decisions` 为 `[]`，`chunks` 包含两个端点。正文和图均无差异时两者均为 `[]`。当前普通 `staged_deletions` 为空；written 不含 version，不等于已确认/生成/验收。 |

| 本方法演进字段与默认 | 规约 |
| --- | --- |
| evolution.protocol / kind | `"spec-evolution/1" / "analyze"\|"apply"`；新格式必需。 |
| includeChunkIds | `string[]` 可省略，默认[]；只扩展真实只读依据，不裁减自动来源、不扩大正文写集，analyze/apply相同。 |
| includeArtifactPaths | `string[]` 可省略，默认[]；本方法只接受无选择，非空为 USAGE_ERROR，原文件接管选择仅 TDD current 允许。 |
| decisions / graph | 仅 apply 必填，只传实际增改（无正文变化为 `decisions:[]`），普通 `modify` 沿用原 ID，`before_hash` 可省略，填入时由 AIT 对照本次 `required_decisions` 核对。`GraphChanges` 的各数组均需提供，无差异用 `[]`。analyze 省略 `decisions` 与 `graph`。 |
| migration | `MigrationDispositions` 可省略，仅显式迁移版本按当前层来源提供，普通版本禁止。 |
| 返回分支与副作用 | analyze 完整只读讨论；apply 保存本文件正文、图、决定及语义 revision。普通规格操作不调用 Git。 |
| 本方法失败补充 | `USAGE_ERROR`、`EVOLUTION_REQUIRED`、`EVOLUTION_INVALID`、`CONTEXT_TOKEN_STALE`、`SPEC_INVALID`、`IMPACT_UNRESOLVED`、`GRAPH_CHANGE_INVALID`、`SOURCE_MISSING`/`SOURCE_INVALID`；实际领域错误以 code 与完整 issues 为准。 |

#### 既有 TEST 的讨论与修改

普通 `ait-specgraph/2` 版本通过 `core.fsd.create`、`core.fsd.decompose` 或 `core.tdd.create` 讨论既有设计时，`evolution.required_test_targets` 是当前同一规格文件中有覆盖记录且本次可受理的 TEST ID，去重后按稳定顺序返回，无符合项时为 `[]`。只读或受阻的 TEST、上层模块 TEST、直属子模块 TEST 和直属单测前置均不在此清单。其他分支沿用各自的范围。

讨论并列呈现已有判据、前态和当前绑定路径与运行入口，以及当前覆盖、父级模块 TEST 和直属验收前置。入口信息包括运行 ID、整文件或分组选择、`prepare` 和 `after`。父级 TEST 和直属前置只提供覆盖边界与执行顺序的参照。绑定路径表示图归属，已绑定测试文件的加载状态及实际正文反映当前工作区，签收用 `list` 核对分组文件中实际可选的用例。模型分支在 `model_input.text` 中以 `Current TEST discussion`（来源 ID，角色 `test`）提供对照说明。按有序 UTF-8 区间可还原该来源。实际文件另见 `evolution.test_artifact` 及加载时的 `content_ref`。

连续修改时，从上一次有效判据、现行文件及已确认入口出发，沿用仍有效的 TEST 和运行 ID。模块 TEST 通过公开入口验证可观察行为，单测验证所属文件的行为。替换过时断言，合并重复检查，保留独有场景。判据和图均适用时，可按待办提交真实空差异。确需改判据时，沿用本次范围及原讨论令牌，对可受理的原 TEST 提交 `modify`。每次受理后按实际结果和当前待办决定是否需要重新讨论。

普通 `/2` apply 在写入前检查同一 TEST 的等价运行。整文件或分组选择、场景锚点、准备名称集合和有效直接前置集合（包括图推导的直属前置）均相同，即属同一入口。另起 ID 或设置不同超时均无法使运行独立。新增等价运行时，AIT 以 `MUTATION_CONFLICT` 拒绝提交，`details.effect` 为 `none`，诊断定位规格文件、TEST、冲突的运行 ID 和选择。旧图及原样沿用的历史等价项按原记录读取。同组可以承担确有独立场景、准备条件或直接前置的不同阶段，各阶段保留自己的运行 ID 和结果。

#### 在 PRD 空差异确认后纠正顶层职责

本例从普通 `ait-specgraph/2` 活动版本开始。宿主先阅读完整 PRD，确认已存在足以判定偏差的验收条款。`checkRequirement` 完成这项判断，`proposeCorrection` 基于完整已确认需求与既有顶层设计，返回一个已有普通职责的完整新正文和引用实际条款的理由。示例内的 `applyPrdRevision` 用原始请求取得完整讨论，并用本次令牌提交空的正文决定和图差异。

~~~ts
import type * as CorrectionApi from "ait-core";

function readResult<T extends object>(result: CorrectionApi.ApiResult<T>): T {
  if (!result.ok) throw Object.assign(new Error(result.error), { code: result.code, details: result.details });
  return result.data;
}

function emptyGraphChanges(): CorrectionApi.GraphChanges {
  return {
    nodes: { set: [], remove: [] },
    add: [],
    remove: [],
    artifacts: { set: [], remove: [] },
    tests: { set: [], remove: [] },
    interfaces: { set: [], remove: [] },
    uses: { set: [], remove: [] },
  };
}

async function applyPrdRevision(
  core: CorrectionApi.CoreApi,
  id: string,
  userRequest: string,
  review: (discussion: CorrectionApi.EvolutionDiscussionResult) => Promise<null>,
): Promise<void> {
  const discussed = readResult(await core.prd.create({
    id,
    evolution: { protocol: "spec-evolution/1", kind: "analyze", userRequest },
  }));
  if (discussed.mode !== "discussion-context" || discussed.evolution === undefined) {
    throw new Error("缺少完整 PRD 讨论");
  }
  await review({ ...discussed, evolution: discussed.evolution });
  const written = readResult(await core.prd.create({
    id,
    contextToken: discussed.context_token,
    evolution: {
      protocol: "spec-evolution/1", kind: "apply", userRequest, decisions: [], graph: emptyGraphChanges(),
    },
  }));
  if (written.mode !== "written" || written.evolution === undefined) {
    throw new Error("缺少 PRD 空差异写入结果");
  }
}

type TopLevelFsdCorrection = Extract<CorrectionApi.Decision, { action: "modify" }>;

export async function correctTopLevelFsd(
  core: CorrectionApi.CoreApi,
  version: string,
  userRequest: string,
  checkRequirement: (discussion: CorrectionApi.EvolutionDiscussionResult) => Promise<void>,
  proposeCorrection: (discussion: CorrectionApi.EvolutionDiscussionResult, targets: readonly string[]) => Promise<TopLevelFsdCorrection>,
): Promise<CorrectionApi.EvolutionWrittenResult> {
  const status = readResult(await core.version.status({ version }));
  const session = readResult(await core.session.get());
  if (status.graph_schema !== "ait-specgraph/2" || session.active_version !== version) {
    throw new Error("需要当前活动的 /2 版本");
  }
  const current = readResult(await core.graph.export({ version }));
  const derivesEdges = current.edges.filter(edge => edge.rel === "derives");
  const [derives] = derivesEdges;
  const prd = current.specs.find(node => node.uri === derives?.src && node.type === "prd" && node.metadata.role === "root");
  const fsd = current.specs.find(node => node.uri === derives?.dst && node.type === "fsd" && node.metadata.role === "root");
  if (derivesEdges.length !== 1 || prd === undefined || fsd === undefined) {
    throw new Error("缺少唯一的 PRD 根到顶层 FSD 根关系");
  }
  await applyPrdRevision(core, prd.chunk_id, userRequest, async discussion => {
    await checkRequirement(discussion);
    return null;
  });
  const confirmation = readResult(await core.prd.confirm());
  if (confirmation.version !== version || confirmation.phase !== "prd-confirm") {
    throw new Error("未取得本轮 PRD 确认");
  }
  const intent = { id: fsd.chunk_id, file: fsd.file, parent: prd.chunk_id };
  const analyzed = readResult(await core.fsd.create({
    ...intent, evolution: { protocol: "spec-evolution/1", kind: "analyze" },
  }));
  if (analyzed.mode !== "discussion-context" || analyzed.evolution === undefined) {
    throw new Error("缺少当前顶层 FSD 的完整讨论");
  }
  const allowed = new Set(analyzed.evolution.required_decisions.map(chunk => chunk.id));
  const targets = current.specs.filter(node => node.type === "fsd" && node.file === fsd.file &&
    node.metadata.role === "responsibility" && node.metadata.containingChunk === fsd.chunk_id && allowed.has(node.chunk_id))
    .map(node => node.chunk_id);
  if (targets.length === 0) throw new Error("本次讨论没有可修改的已有顶层职责");
  const change = await proposeCorrection({ ...analyzed, evolution: analyzed.evolution }, targets);
  if (!targets.includes(change.id)) throw new Error("纠错须使用本次讨论允许的原职责 ID");
  const written = readResult(await core.fsd.create({
    ...intent, contextToken: analyzed.context_token,
    evolution: { protocol: "spec-evolution/1", kind: "apply", decisions: [change], graph: emptyGraphChanges() },
  }));
  if (written.mode !== "written" || written.evolution === undefined) throw new Error("缺少 FSD 纠错结果");
  return { ...written, evolution: written.evolution };
}
~~~

这里的修正只改正文，已存在的根、`derives` 和其他图关系沿用。实际涉及关系或接口登记时，在同一 `apply` 提交这些差异。受理后用 `version.inspect({version})` 查看真实下层待办。讨论范围之外的职责、仍在等待提供方的目标及失效令牌按本方法错误规则处理。

#### 为同一普通职责登记项目公开及模块专用符号

以已有的订单模块为例。顶层订单职责的对外接口区段列出 `readOrder` 和 `readOrderCache`。项目调用方使用 `readOrder`，相邻模块可沿已登记的依赖使用模块专用的 `readOrderCache`。下例中同一实际提供方的对外接口区段分别声明 `readOrder(input: OrderQuery): OrderResult` 和 `readOrderCache(id: string): CachedOrder | null`。`OrderQuery`、`OrderResult` 及其必要嵌套类型的定义按真实提供方登记。传入本轮实际图中的顶层 FSD 根及三个职责 ID。示例允许定义或实现由该职责本身承接，也允许使用沿其结构关系定位的独立职责。若需要新建声明，须随相应 FSD 的正常正文决定受理。以下示例使用原有声明，只提交图差异。

~~~ts
import type * as OrderApi from "ait-core";

function readResult<T extends object>(result: OrderApi.ApiResult<T>): T {
  if (!result.ok) throw Object.assign(new Error(result.error), { code: result.code, details: result.details });
  return result.data;
}

export async function registerOrderInterfaces(
  core: OrderApi.CoreApi,
  id: string,
  locations: Pick<OrderApi.InterfaceBinding, "boundary_chunk" | "definition_chunk" | "implementation_chunk">,
): Promise<OrderApi.EvolutionWrittenResult> {
  const includeChunkIds = [...new Set([locations.definition_chunk, locations.implementation_chunk])];
  const discussed = readResult(await core.fsd.create({ id,
    evolution: { protocol: "spec-evolution/1", kind: "analyze", includeChunkIds },
  }));
  if (discussed.mode !== "discussion-context" || discussed.evolution === undefined) {
    throw new Error("缺少接口登记的完整讨论与来源");
  }
  const graph: OrderApi.GraphChanges = {
    nodes: { set: [], remove: [] },
    add: [],
    remove: [],
    artifacts: { set: [], remove: [] },
    tests: { set: [], remove: [] },
    interfaces: { set: [], remove: [] },
    uses: { set: [], remove: [] },
  };
  graph.interfaces.set.push(
    { ...locations, symbol: "readOrder", project_public: true },
    { ...locations, symbol: "readOrderCache" },
  );
  const result = readResult(await core.fsd.create({ id, contextToken: discussed.context_token,
    evolution: { protocol: "spec-evolution/1", kind: "apply", includeChunkIds, decisions: [], graph },
  }));
  if (result.mode !== "written" || result.evolution === undefined) throw new Error("缺少接口登记结果");
  return { ...result, evolution: result.evolution };
}
~~~

可用同一版本的 `graph.export({version})` 在边界职责的 `metadata.interface_exports` 核对两条登记。当前 FSD 讨论的 `evolution.interfaces` 使用 `InterfaceBinding` 字段形状。变更公开范围时以同一 `boundary_chunk` 和 `symbol` 提交完整的 `set` 项。旧记录中省略该标记的符号仍按原模块边界解释。

若订单职责直接承接实现，FSD 确认后用该职责的实际 ID 作 `core.tdd.create` 的 `parent`，按普通文件流程提交 `details` 及目标文件绑定。根模块验收的交付仍用根 FSD 的 TEST ID。从同一有效图以 `type:"fsd"`、`metadata.role:"test"`、`metadata.containingChunk` 等于顶层 FSD 根 ID 定位节点，将其 `chunk_id` 传给 `core.delivery.prepare({version,ownerChunkId,contentMode:"model"})`。该交付包含 `readOrder` 的定义和调用所需类型。`readOrderCache` 保留模块专用的可见范围。

#### 只新增一条合法规格关系

本例复用 `core.prd.create` 示例的 `readResult` 和 `emptyGraphChanges`。宿主据本次完整讨论选择一条合法关系。`ait-specgraph/2` 的 `derives` 只能连接 PRD 根与顶层 FSD 根，已存在时保持原边。若要在该格式演示纯图增量，可选择同一父 FSD 的两个普通职责之间缺少的合法 `depends_on`，并登记所用接口符号。如需引入本次讨论之外的既有依赖，先通过 `graph.query` 或 `search.baselineSummary` 取得真实提供方 ID，再用 `includeChunkIds` 重新 analyze，并在 apply 传入同一集合。

~~~ts
import type { CoreApi, EdgeInput, EvolutionContext, EvolutionWrittenResult, GraphChanges } from "ait-core";

export async function addReviewedFsdEdge(
  core: CoreApi,
  id: string,
  chooseEdge: (context: EvolutionContext) => EdgeInput,
  uses: GraphChanges["uses"]["set"] = [],
): Promise<EvolutionWrittenResult> {
  const context = readResult(await core.fsd.create({ id, evolution: { protocol: "spec-evolution/1", kind: "analyze" } }));
  if (context.mode !== "discussion-context" || !context.evolution) throw new Error("缺少完整 FSD 讨论");
  const graph = emptyGraphChanges();
  graph.add.push(chooseEdge(context.evolution));
  graph.uses.set.push(...uses);
  const written = readResult(await core.fsd.create({
    id,
    contextToken: context.context_token,
    evolution: { protocol: "spec-evolution/1", kind: "apply", decisions: [], graph },
  }));
  if (written.mode !== "written" || !written.evolution) throw new Error("缺少完整 FSD 写入结果");
  return { ...written, evolution: written.evolution };
}
~~~

成功时 `written.evolution.decisions` 为 `[]`，`written.chunks` 包含新增边的 `src` 与 `dst`，按集合判断。`core.version.status({version}).data.by_action` 按每块最近一次的正文决定计数，纯图变化不增加正文动作计数。

#### 读取内联讨论和引用讨论

调用者传入当前活动版本的实际根 FSD ID。下例使用 `core.prd.create` 示例中的 `readResult`，并从包根导入类型。默认模式直接读取 `background` 和 `sources[].content`。选择引用模式前检查当前运行时能力。`TextRef` 在本次结果内有效，`text_index` 从零开始，起止字节是 UTF-8 的半开区间，两个端点均须在字符边界上。空区间还原为 `""`，可空引用为 `null` 时表示缺少该侧对象。

```ts
import { Buffer } from "node:buffer";
import type { CoreApi, TextRef } from "ait-core";

export function readTextRef(texts: readonly string[], ref: TextRef): string {
  const { text_index, start_byte, end_byte } = ref;
  if (![text_index, start_byte, end_byte].every(Number.isSafeInteger) ||
      text_index < 0 || start_byte < 0 || end_byte < start_byte) {
    throw new RangeError("无效的正文引用");
  }
  const text = texts[text_index];
  if (text === undefined) throw new RangeError("正文索引越界");
  const bytes = Buffer.from(text, "utf8");
  const boundary = (offset: number): boolean =>
    offset === bytes.length || (bytes.readUInt8(offset) & 0xc0) !== 0x80;
  if (end_byte > bytes.length || !boundary(start_byte) || !boundary(end_byte)) {
    throw new RangeError("引用须落在 UTF-8 字符边界内");
  }
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
    .decode(bytes.subarray(start_byte, end_byte));
}

export async function readFsdDiscussion(core: CoreApi, id: string, preferReferences: boolean) {
  const policy = readResult(await core.governance.getPolicy());
  const analyze = { protocol: "spec-evolution/1", kind: "analyze" } as const;
  const contentMode = preferReferences && policy.capabilities?.context_references === 1
    ? "references" : "inline";
  const discussion = contentMode === "inline"
    ? readResult(await core.fsd.create({ id, evolution: analyze }))
    : readResult(await core.fsd.create({ id, evolution: { ...analyze, contentMode } }));
  if (discussion.mode === "discussion-context") {
    if (discussion.evolution === undefined) throw new Error("缺少当前规格讨论来源");
    return { discussion, background: discussion.background, sources: discussion.evolution.sources,
      changes: discussion.evolution.upstream_changes, migration: discussion.evolution.migration };
  }
  if (discussion.mode !== "discussion-context-references") throw new Error("预期只读讨论结果");
  const read = (ref: TextRef) => readTextRef(discussion.texts, ref);
  const optional = (ref: TextRef | null) => ref === null ? null : read(ref);
  const { sources, upstream_changes, migration } = discussion.evolution;
  return {
    discussion,
    background: discussion.background_refs.map(read).join(""),
    sources: sources.map(({ content_ref, ...source }) => ({ ...source, content: read(content_ref) })),
    changes: upstream_changes?.map(({ before_ref, after_ref, ...change }) => ({
      ...change, before: optional(before_ref), after: optional(after_ref),
    })),
    migration: migration === undefined ? undefined : {
      ...migration,
      sources: migration.sources.map(({ content_ref, ...source }) => ({ ...source, content: read(content_ref) })),
      ...(migration.artifact_sources === undefined ? {} : {
        artifact_sources: migration.artifact_sources.map(({ content_ref, ...source }) => ({
          ...source, content: read(content_ref),
        })),
      }),
    },
  };
}

const excerpt = readTextRef(["前需求😀后"], { text_index: 0, start_byte: 3, end_byte: 13 });
if (excerpt !== "需求😀") throw new Error("UTF-8 字节范围不匹配");
```

宿主若已持有 `contentMode: "inline" | "references"`，可以直接调用 `core.fsd.create({id,evolution:{...analyze,contentMode}})`，然后按上述 `mode` 缩窄。显式传 `contentMode:"inline"` 与省略的返回类型相同。显式引用的令牌仍取 `discussion.context_token`，apply 继续使用原图与正文决定字段。迁移原制品按还原的 `content` 及原 `encoding` 取字节，并核对原 `byte_length` 和 `sha256`。

#### 在同一 FSD 中先受理提供方

本例面向 `version.inspect({version})` 报告的普通根 FSD 待办。`fileRoot` 来自该待办的 `root_id`，实际 `target.id` 用于块决定。`planModify` 由宿主实现，使用完整讨论与分配给它的目标生成实际 `modify` 决定。每次提交后重新读取本文件。源块的前后正文见 `upstream_changes`，用目标的 `sources` 对照实际 `source_id` 和 `batch_id`。保持不同确认的来源身份。

```ts
import type { CoreApi, Decision, EvolutionDiscussionResult, PendingScope } from "ait-core";

export async function acceptProviderThenConsumer(
  core: CoreApi,
  version: string,
  fileRoot: string,
  planModify: (discussion: EvolutionDiscussionResult, target: NonNullable<PendingScope["targets"]>[number]) => Promise<Extract<Decision, { action: "modify" }>>,
) {
  const policy = readResult(await core.governance.getPolicy());
  if (policy.capabilities?.chunk_readiness !== 1) throw new Error("当前实现未报告逐目标就绪状态");
  const inspection = readResult(await core.version.inspect({ version }));
  const scope = inspection.evolution?.pending.find(item => item.layer === "fsd" && item.root_id === fileRoot);
  if (scope === undefined) throw new Error("当前版本没有该根 FSD 的待办");
  const identity = { id: scope.root_id, file: scope.file };
  const request = { protocol: "spec-evolution/1", kind: "analyze" } as const;
  const discuss = async (): Promise<EvolutionDiscussionResult> => {
    const result = readResult(await core.fsd.create({ ...identity, evolution: request }));
    if (result.mode !== "discussion-context" || result.evolution === undefined) throw new Error("缺少当前讨论");
    return { ...result, evolution: result.evolution };
  };
  const targets = (discussion: EvolutionDiscussionResult) => discussion.evolution.pending
    .filter(item => item.file === discussion.evolution.scope.file).flatMap(item => item.targets ?? []);
  const apply = (discussion: EvolutionDiscussionResult, decision: Extract<Decision, { action: "modify" }>) =>
    core.fsd.create({ ...identity, contextToken: discussion.context_token,
      evolution: { protocol: "spec-evolution/1", kind: "apply", decisions: [decision], graph: emptyGraphChanges() } });

  const first = await discuss();
  const observed = targets(first);
  const consumer = observed.find(target => target.state === "blocked" && target.blocked_by.length === 1);
  const provider = observed.find(target => target.state === "ready" && target.id === consumer?.blocked_by[0]);
  if (consumer === undefined || provider === undefined) throw new Error("此示例需要同文件内一个待受理的提供方及其消费者");
  const providerDecision = await planModify(first, provider);
  if (!first.evolution.required_decisions.some(item => item.id === provider.id) || providerDecision.id !== provider.id) {
    throw new Error("决定须使用本次就绪的原目标 ID");
  }
  const providerResult = readResult(await apply(first, providerDecision));
  if (providerResult.mode !== "written") throw new Error("提供方决定未返回写入结果");
  const second = await discuss();
  const readyConsumer = targets(second).find(target => target.id === consumer.id && target.state === "ready");
  if (readyConsumer === undefined || !second.evolution.required_decisions.some(item => item.id === consumer.id)) {
    throw new Error("消费者仍待其他来源或提供方处置");
  }
  const consumerDecision = await planModify(second, readyConsumer);
  if (consumerDecision.id !== readyConsumer.id) throw new Error("决定须使用消费者的原目标 ID");
  const consumerResult = readResult(await apply(second, consumerDecision));
  if (consumerResult.mode !== "written") throw new Error("消费者决定未返回写入结果");
  return { providerResult, consumerResult };
}
```

例如，若调用方先把消费者作为 `modify` 目标提交，且当前讨论仍将其列为 `blocked`，该 apply 返回 `ok:false`、`code:"SPEC_INVALID"`、`details.effect:"none"`。错误消息指出消费者和等待的提供方，`details.issues` 标记目标 chunk 与规格文件。本次目标正文、图和待办保持原样。先提交提供方，再用新讨论读取消费者的实际来源及令牌。仍存在其他阻塞方时，继续处理实际提供方。若已就绪目标经核对无需改动，可用原令牌和完整空差异受理该讨论中的就绪目标。

### `core.fsd.confirm`

| 项目 | 规约 |
| --- | --- |
| 调用签名 | `core.fsd.confirm(input: { reviewContext: true; contentMode: "model"; review?: never }): R<ModelInterfaceReviewContext>`<br>`core.fsd.confirm(input: { reviewContext: true; contentMode?: never; review?: never }): R<InterfaceReviewContext>`<br>`core.fsd.confirm(input: { reviewContext: true; contentMode?: "model"; review?: never }): R<InterfaceReviewContext \| ModelInterfaceReviewContext>`<br>`core.fsd.confirm(input?: { reviewContext?: false; contentMode?: never; review?: InterfaceReviewSubmission }): R<LayerConfirmResult>`<br>`core.fsd.confirm(input: FsdConfirmInput): R<LayerConfirmResult \| InterfaceReviewContext \| ModelInterfaceReviewContext>` |
| 参数与默认 | `reviewContext?:boolean=false`。`reviewContext:true` 时为只读上下文，可选 `contentMode:"model"`；省略时返回原 `InterfaceReviewContext`。只有该只读分支允许 `contentMode`，不接受 `"inline"`、`"references"`、`null` 或其他值。`review?:InterfaceReviewSubmission` 只用于实际确认，不能与只读分支或 `contentMode` 同用。必需审阅缺失/失效时不得省略以绕过。非法组合或未知字段返回 `USAGE_ERROR`。 |
| 返回分支 | `reviewContext:true` 缺省直接返回完整 protocol/version/rule_version/request_fingerprint/targets/sources；选择 `contentMode:"model"` 返回 `ModelInterfaceReviewContext`，保留这些身份和 `targets`，各 `sources` 的 `content_ref` 改用本次 `model_input.sources` 零起始索引并携带 `model_input:ModelInput`，直接将 `model_input.text` 交给审阅者。两种选择都是只读预览，不含 `confirmed`、`phase`、`confirmed_batches`，不冻结或写审阅；实际确认返回 `version`、`confirmed`、`phase` 及 `interface_review?:InterfaceReviewStatus`，新格式须 `state=valid`。普通确认的 `confirmed_batches?:string[]` 按生效顺序返回本次确认实际纳入的变更批次 ID；没有批次在本次生效时为 `[]`。兼容结果可以省略此字段。 |
| 前置与副作用 | fsd-creating 且全部受影响递归模块已处置；按每个具体功能 chunk 核对分解与本层细化职责、下阶段明确的 TDD 待办及每份 FSD TEST 的唯一文件绑定。兄弟职责可有不同去向，同一职责不得混用；先取得完整审阅依据，宿主逐 target 按12项判据给真实定位和完整调用示例。提交审阅与冻结 FSD 同次保存，成功 phase=fsd-confirm；不运行测试、不提交 Git。 |
| 错误 | 只读选择的非法组合返回 `USAGE_ERROR`，必需来源缺失、不可读或损坏返回对应已有来源错误。`IMPACT_UNRESOLVED`、`INTERFACE_REVIEW_REQUIRED`、`INTERFACE_REVIEW_INVALID`、`INTERFACE_REVIEW_STALE`、`INTERFACE_REVIEW_BLOCKED`、阶段/来源/图错误；失败不保存有效确认或伪造通过。 |
| Node 用法 | `const context=await core.fsd.confirm({reviewContext:true});`；完整审阅后提交 `await core.fsd.confirm({review});`，review 来自该成功 context。 |
| CLI 调用 | `ait fsd confirm --review-context` 或 `ait fsd confirm --review-context --content-mode model`；实际确认 `ait fsd confirm [--review-file <UTF-8 JSON>]`。 |

| 审阅输入/结果 | 精确规则 |
| --- | --- |
| reviewer 与记录身份 | review.protocol="interface-review/1"；`mutationId:string` 是普通审阅记录 ID，`requestFingerprint` 原样取公开 context.request_fingerprint；reviewer 为 `{kind:"human"\|"model",identity:string}`，items 覆盖全部 target。 |
| checks / scenarios | 每 target 的12项 criterion 不重复，verdict 为 supported/not_applicable/blocked；给 rationale 和真实 anchors。scenarios 覆盖上下文要求的 kind，inputJson/expectedResultJson 是完整 JSON，continuation 说明后续处理，basis 指完整 source 内容中的1起始闭区间。 |
| 结构与语义 | core 检查覆盖、类型、定位、hash、必要样例和 blocked；不机器证明语义理解。合法空接口保留标题并检查依赖。设计改变后重新取得上下文，原记录失效。 |
| 后续门禁 | TDD confirm、生成、最终 confirm/merge 核对相关接口来源与审阅。设计审阅不能代替单元/模块/根 TEST。 |

### `core.fsd.revert`

| 项目 | 规约 |
| --- | --- |
| 调用签名 | `core.fsd.revert(input?:LayerRevertInput):R<LayerRevertResult>`。 |
| 参数与默认 | `LayerRevertInput=Record<string,never>`；省略或空对象，无其他字段。 |
| 返回分支 | `version:string;reverted:string[];phase:VersionPhase;rollback?:RollbackResult`；reverted 是本次返工 chunk ID，不是布尔。 |
| 前置与副作用 | 同一未合入版本已到本层或更后层；保留有效 PRD，重开 FSD 为 fsd-creating，保留当前正文，失效相应下游生成、验收及最终确认；不运行测试、不提交 Git。 |
| 错误 | `FSD_LAYER_NOT_OPEN`（旧形态）、`PHASE_NOT_OPEN`、`NO_ACTIVE_VERSION`、缺来源或存储错误；失败不伪造内容点或通过。 |
| Node 用法 | `const reopened=await core.fsd.revert();`，随后重新 analyze/apply 处理真实待办。 |
| CLI 调用 | `ait fsd revert`。 |

新格式成功的 `rollback` 为 `{kind:"layer",layer:"fsd",restored_files:string[],invalidated_tdds:string[],invalidated_tests:string[],remote_changed:false}`；只保留正文重开时 restored_files 可为空。层返工不撤销整个版本，也不代替保留设计的仅制品回退。

### `core.fsd.decompose`

| 项目 | 规约 |
| --- | --- |
| 调用签名 | `core.fsd.decompose(input: WithAnalysisMode<DecomposeInput, "model">): R<ModelDiscussion>`<br>`core.fsd.decompose(input: WithAnalysisMode<DecomposeInput, "references">): R<ReferencedDiscussion>`<br>`core.fsd.decompose(input: DecomposeInput): R<DecomposeResult>`<br>`core.fsd.decompose(input: DecomposeInput \| WithAnalysisMode<DecomposeInput, "inline" \| "references">): R<DecomposeResult \| ReferencedDiscussion>`<br>`core.fsd.decompose<M extends ContentMode>(input: WithAnalysisMode<DecomposeInput, M>): R<AnalysisResult<M, DecomposeResult>>`<br>`core.fsd.decompose(input: DecomposeInput \| WithAnalysisMode<DecomposeInput, ContentMode>): R<DecomposeResult \| ReferencedDiscussion \| ModelDiscussion>` |
| 调用与缺省语义 | `evolution.kind="analyze"` 的 `contentMode` 默认 `"inline"`。传模式变量时按成功结果的 `data.mode` 缩窄。既有 apply 和旧调用继续使用原参数。 |
| model 成功分支 | `ModelDiscussion` 的 `mode:"discussion-context-model"`、`version`、`layer`、`id`、`parent`、`context_token`、`model_input:ModelInput` 与 `evolution:ModelContext`。`parent` 为实际父锚点，PRD 为 null。没有 `background` 或 `texts` 字符串副本。`evolution.sources[].content_ref`、可空 `upstream_changes[].before_ref`/`after_ref`、迁移来源和已绑定测试文件的引用均以本次 `model_input.sources` 的零起始索引定位，参见模型阅读示例。原讨论令牌及 apply 规则保持。 |
| 返回语义 | `analyze` 只读。省略模式或显式 `"inline"` 返回 `discussion-context`，`"references"` 返回 `discussion-context-references`，`"model"` 返回 `discussion-context-model`。提供所选父职责与子模块的实际承接来源。 `apply` 返回 `written`。旧调用按是否提供 `content` 区分讨论与写入。 |
| 既有子模块 TEST 讨论 | 普通 `/2` 的 `evolution.required_test_targets` 只列当前子 FSD 文件内本次可受理的 TEST。父模块 TEST 与直接验收前置为只读。模型来源及等价运行的写前 `MUTATION_CONFLICT` 见 `core.fsd.create` 的“既有 TEST 的讨论与修改”。 |
| 定位已有偏差 | 上层条款已经明确时，从同版图的 `decomposes` 读实际父职责与子模块根，在 `parentSplit`、`childRootId` 与 `file` 指定的范围按完整讨论修正第一处偏差。无须改动已充分的上层正文。 |
| 错误、前置条件与副作用 | 写入原子维护子文档及关系；常见 `MISSING_ENDPOINT`、`FSD_LAYER_NOT_OPEN`、上下文及关系错误。非法正文模式或 apply 携带 `contentMode` 返回 `USAGE_ERROR`。普通 apply 提交仍等待提供方的目标时，写入前返回 `SPEC_INVALID`，`details.effect` 为 `none`。 |
| Node 用法 | `await core.fsd.decompose({parentSplit:"[FSD]-product:module",childRootId:"[FSD]-product-module",evolution:{protocol:"spec-evolution/1",kind:"analyze"}})`；实际 ID/版本/令牌取本轮公开来源，先判断结果信封。 |
| CLI 调用 | `ait fsd decompose <parentSplit> <childRootId> [共用正文选项]` |
| 新规范适用性 | 0.4.1 使用本条既有形态；能力探测通过后才使用同条下方的 spec-evolution/1 扩展，不以内部类型冒充公开参数。 |

| 输入字段 | 类型 | 必填性 | 默认值及说明 |
| --- | --- | --- | --- |
| input.content | `string \| undefined` | 可省略 | 旧调用：省略取得背景，提供（含空串）进入写入。v1 evolution 输入存在时顶层 content 必须省略，正文放在 decisions 的对应 chunk；返回仍沿用原 mode。 |
| input.action | `"add" \| "modify" \| undefined` | 可省略 | 缺省时，ID 已在基线则为 `modify`，否则为 `add`；显式值不绕过已有 chunk 或修改目标检查 |
| input.overrides | `string \| undefined` | 可省略 | 可选，被替换的基线根 ID，用于根重命名；不支持借此重命名 split |
| input.contextToken | `string \| undefined` | 可省略 | 旧有正文写入且不 skipContext 时条件必填。v1 kind=apply 必填、kind=analyze 不传；必须与同一 id/parent/file/操作及来源匹配。 |
| input.skipContext | `boolean \| undefined` | 可省略 | 旧签名保留，缺省 false，与 contextToken 互斥。spec-evolution/1 版本 true 明确报 EVOLUTION_REQUIRED，不允许省略必要分析。 |
| input.file | `string \| undefined` | 可省略 | 相对该层规格目录，可带或不带层前缀/.md；禁止绝对路径、.. 或跨层。v1 请求建议完整 prd\|fsd\|tdd/[类型]-名称.md；讨论和提交采用等价规范位置。 |
| input.parentSplit | `string` | 必填 | 普通 /2 中使用父 FSD 的一个具体功能 chunk ID。与 `childRootId` 和 `file` 一起确定分析及提交范围。旧接口正文写入时用此锚点生成 `decomposes`。 |
| input.childRootId | `string` | 必填 | 所选子 FSD 的根 chunk ID。创建时用新 ID，继续已有模块时用图中原 ID。此方法的身份字段为 `parentSplit` 和 `childRootId`。 |

| 成功结果字段 | 类型 | 出现条件 | 语义 |
| --- | --- | --- | --- |
| data.mode | `"discussion-context"` | 未提交 content（v1:kind=analyze） | 本方法返回联合的判别字段；具体取值和字段条件见本 API。 |
| data.version | `string` | mode="discussion-context" | 本次对象所属版本；null 只在声明允许时表示基线交付或没有活动版本。 |
| data.layer | `DocLayer` | mode="discussion-context" | 当前规格层 prd/fsd/tdd，不是模块深度。 |
| data.id | `string` | mode="discussion-context" | 当前结果对应的完整 chunk 身份，不能用标题代替。 |
| data.parent | `string \| null` | mode="discussion-context" | 分解讨论的父锚点，取请求的 `parentSplit`。通过 `graph.query` 查已建立的边。 |
| data.background | `string` | mode="discussion-context" | 完整模型讨论正文；宿主必须完整读取，不能拿摘要代替。 |
| data.context_token | `string` | mode="discussion-context" | 绑定本次版本、来源和写入意图的 opaque token；不得解码或伪造。 |
| data.mode | `"written"` | 提交 content（v1:kind=apply） | 本方法返回联合的判别字段；具体取值和字段条件见本 API。 |
| data.src | `string` | mode="written" | 关系源 chunk ID，存储图中是 URI，按本方法定义区分。 |
| data.dst | `string` | mode="written" | 关系目标 chunk ID 或存储 URI。 |
| data.rel | `"decomposes"` | mode="written" | derives/decomposes/details/depends_on 中的关系类型，或旧存储图保留的实际关系。 |
| data.file | `string` | mode="written" | 规格逻辑文件位置，旧形态可无 .md；读取 API 的返回值原样使用，不拼成制品路径。 |
| data.phase | `VersionPhase` | mode="written" | 业务阶段。历史 prd_locked/impl_locked/coding 仅为兼容读值；新流程使用 *-creating/*-confirm/merged，不将其当作测试通过。 |
| data.audit | `SkipContextAudit \| undefined` | mode="written" 且旧策略 skipContext=true | 旧 skipContext 路径留下的审计；不证明完整分析已完成，v1 不允许用它跳过必要输入。 |

| 该 API 的 v1 新增输入 | 类型 | 必填/默认 | 精确含义 |
| --- | --- | --- | --- |
| evolution | EvolutionInput | 扩展可选字段 | 保留 parentSplit/childRootId/file；kind=analyze 取得该父职责上下文，kind=apply 创建/调整子 FSD。普通迭代保留既有子模块节点及其合法归属。 |
| /2 子模块结构边 | `EdgeInput`，放在 `evolution.graph.add` | 新建子 FSD 时必填 | 提交 `{src:parentSplit,dst:childRootId,rel:"decomposes"}`。父端是父文件的具体功能 chunk，子端是另一份 FSD 的根 chunk。同批提交新根及新增块。可在 `fsd-creating` 递归分解，已有边从同版本图查询并沿用。`parentSplit` 自身不能同时作为普通 TDD 的 `details` 源，父文件中的其他普通职责可以直接实现制品。候选中的混合去向按图错误在写入前拒绝。 |
| evolution.contentMode | `"inline" \| "references" \| "model"` | 仅 analyze 可选，默认 `"inline"` | 省略和显式 `"inline"` 返回原讨论正文。`"references"` 需要 `capabilities.context_references === 1`，`"model"` 需要 `capabilities.model_input === 1`。模型直接读取成功结果的 `model_input.text`，来源由有序 UTF-8 区间核对。apply 中出现该字段或传非法值、`null`，返回 `USAGE_ERROR`。 |
| evolution.originId | `string` | 下层analyze/apply可省略；PRD禁止 | 从同版本 `pending_origins[].id` 原样取得，格式po-加64位小写SHA256；省略只分析current，pending-only目标不会被当成新文件。 |
| evolution.originResolution | `{action:"retain"\|"modify"\|"delete"}` | 仅origin apply必填 | 与originId同时提供；analyze和普通current apply禁止。retain逐块承接原文件，modify调整或重归属，delete明确退出原文件；AIT 根据本次讨论核对所选旧来源的完整内容和身份。 |
| `ait-specgraph/2` 的模块 TEST | `GraphChanges` | apply 时按本文件提交 | 模块 TEST 的 ID 取当前 FSD 实际 TEST 节点。apply 在 `graph.artifacts.set` 中提供 `{owner_chunk:<TEST ID>,target_file:<项目相对路径>}`。`graph.tests.set` 以该 TEST 为 `test_chunk`、`kind:"module"`，另填 `subjects`、`child_tests`、`unit_targets`、`runs`。`test_tdd_roots` 为 `[]`，每个 run 给 `id` 与 `scenario_chunk`，省略 `test_tdd_root`。启用共享运行器后，在 `runs[].execution` 声明文件或组、额外直接前置、准备名称及可选超时，见 `core.acceptance.set` 的示例。TEST 没有业务入边及出边。 |
| 显式转换旧模块测试 | `MigrationContext` / `MigrationDispositions` | 仅显式转换 | analyze 从本次所选 TEST、原覆盖和旧属主取得测试文件，`evolution.migration.artifact_sources` 携带其完整原字节载体与来源。apply 对每条旧路径以 `source_path`、`before_sha256` 与 `action` 记录处置。`reuse`、`regenerate` 的 `target_owner_chunk` 为已选定的新属主，`retire` 为 `null`；与 `target_tdd_root` 恰选一个。 |

| 前置状态 | 成功状态 | 重试及失败处理 |
| --- | --- | --- |
| fsd-creating，真实父职责存在 | fsd-creating，允许继续递归 | 不要求先 fsd confirm；失败先检查公开待办，来源改变时重新 analyze |

| 完整扩展结果 | 语义 |
| --- | --- |
| discussion-context | `DiscussionResult`：mode/version/layer/id/parent/background/context_token；新格式另有完整 `evolution:EvolutionContext`。 |
| discussion-context-references | `ReferencedDiscussion`。保留 `version`、`layer`、`id`、`parent`、`context_token`。`texts:string[]` 和有序 `background_refs:TextRef[]` 还原完整背景。`evolution` 为 `ReferencedContext`，来源正文读取 `content_ref`，前后完整正文读取可空的 `before_ref` 与 `after_ref`。参见 `core.fsd.create` 的引用还原示例。 |
| `evolution.pending[].targets` | `targets?: {id:string;state:"ready"\|"blocked";blocked_by:string[];sources:{source_id:string;confirmation_id:string\|null;batch_id:string}[]}[]`。普通讨论列出实际目标及各自来源。`ready` 是当前可受理目标，`blocked` 先处理 `blocked_by` 指明的提供方。`required_decisions` 仅列本次可提交的已有目标；`sources` 还包含只读依据。 |
| `evolution.upstream_changes` | 普通 `analyze` 返回此子模块文件承接的上层来源，无相关变化时为 `[]`。历史兼容、显式迁移及 `originId` 旧来源讨论可省略。每项的 `batch_id:string` 是该来源在本次上层确认中最后生效的变更批次 ID，可与该次确认返回的 `confirmed_batches` 对照。递归分解还可提供父模块尚未冻结的实际变更，此类来源的 `batch_id` 取父文件对该来源最后受理的变更批次 ID。`source_id:string` 为稳定的上层 chunk ID。`source_revision:string`、`revision:string` 分别标识这条来源的前、后修订，外层 `evolution.source_revision` 绑定本次讨论。`target_ids:string[]` 列当前文件被影响的责任 ID，`reasons:string[]` 列去重后的传播原因。`before`、`after` 各为 `string \| null`，分别给完整的前、后 chunk 正文，缺少对应态时为 `null`，例如新增块的 `before`。同一块在一次确认前多次提交时，仍给首次变更前的正文和最终生效后的正文。同一来源沿多条路径到达当前文件时合并原因，不同确认分别保留。 |
| written | `DecomposeWrittenResult`：mode="written"、src/dst/rel="decomposes"/file/phase、可选 audit；新格式另有 `evolution:EvolutionApplied`，无 version/id/chunks 字段。 |

| 本方法演进字段与默认 | 规约 |
| --- | --- |
| evolution.protocol / kind | `"spec-evolution/1" / "analyze"\|"apply"`；新格式必需。 |
| includeChunkIds | `string[]` 可省略，默认[]；只扩展真实只读依据，不裁减自动来源、不扩大正文写集，analyze/apply相同。 |
| includeArtifactPaths | `string[]` 可省略，默认[]；本方法只接受无选择，非空为 USAGE_ERROR，原文件接管选择仅 TDD current 允许。 |
| decisions / graph | 仅 apply 必填，只传实际增改（无正文变化为 `decisions:[]`），普通 `modify` 沿用原 ID，`before_hash` 可省略，填入时由 AIT 对照本次 `required_decisions` 核对。`GraphChanges` 的各数组均需提供，无差异用 `[]`。analyze 省略 `decisions` 与 `graph`。 |
| migration | `MigrationDispositions` 可省略，仅显式迁移版本按当前层来源提供，普通版本禁止。 |
| 返回分支与副作用 | analyze 完整只读讨论；apply 保存本文件正文、图、决定及语义 revision。普通规格操作不调用 Git。 |
| 本方法失败补充 | `USAGE_ERROR`、`EVOLUTION_REQUIRED`、`EVOLUTION_INVALID`、`CONTEXT_TOKEN_STALE`、`SPEC_INVALID`、`IMPACT_UNRESOLVED`、`GRAPH_CHANGE_INVALID`、`SOURCE_MISSING`/`SOURCE_INVALID`；实际领域错误以 code 与完整 issues 为准。 |

### `core.tdd.create`

| 项目 | 规约 |
| --- | --- |
| 调用签名 | `core.tdd.create(input: WithAnalysisMode<DocumentInput, "model">): R<ModelDiscussion>`<br>`core.tdd.create(input: WithAnalysisMode<DocumentInput, "references">): R<ReferencedDiscussion>`<br>`core.tdd.create(input: DocumentInput): R<DocumentResult>`<br>`core.tdd.create(input: TddInput): R<DocumentResult>`<br>`core.tdd.create(input: DocumentInput \| WithAnalysisMode<DocumentInput, "inline" \| "references">): R<DocumentResult \| ReferencedDiscussion>`<br>`core.tdd.create(input: TddInput \| WithAnalysisMode<DocumentInput, "inline" \| "references">): R<DocumentResult \| ReferencedDiscussion>`<br>`core.tdd.create<M extends ContentMode>(input: WithAnalysisMode<DocumentInput, M>): R<AnalysisResult<M, DocumentResult>>`<br>`core.tdd.create(input: TddInput \| WithAnalysisMode<DocumentInput, ContentMode>): R<DocumentResult \| ReferencedDiscussion \| ModelDiscussion>` |
| 调用与缺省语义 | `evolution.kind="analyze"` 的 `contentMode` 默认 `"inline"`。传模式变量时按成功结果的 `data.mode` 缩窄。既有 apply 和旧调用继续使用原参数。 |
| model 成功分支 | `ModelDiscussion` 的 `mode:"discussion-context-model"`、`version`、`layer`、`id`、`parent`、`context_token`、`model_input:ModelInput` 与 `evolution:ModelContext`。`parent` 为实际父锚点，PRD 为 null。没有 `background` 或 `texts` 字符串副本。`evolution.sources[].content_ref`、可空 `upstream_changes[].before_ref`/`after_ref`、迁移来源和已绑定测试文件的引用均以本次 `model_input.sources` 的零起始索引定位，参见模型阅读示例。原讨论令牌及 apply 规则保持。 |
| 返回语义 | `analyze` 只读。省略模式或显式 `"inline"` 返回 `discussion-context`，`"references"` 返回 `discussion-context-references`，`"model"` 返回 `discussion-context-model`。在 /2 提供已确认的 FSD 本层实现职责、有效需求变化、当前 TDD 及其 TEST 的来源。旧图仍支持原来的测试 TDD 来源。 `apply` 返回 `written`。旧调用按是否提供 `content` 区分讨论与写入。 |
| 错误、前置条件与副作用 | 需 FSD 已确认；校验唯一目标文件及父级。常见 `FSD_NOT_CONFIRMED`、`TDD_TARGET_FILE_REQUIRED`、`DUPLICATE_TARGET_FILE`、`TDD_MULTI_PARENT`。非法正文模式或 apply 携带 `contentMode` 返回 `USAGE_ERROR`。普通 apply 提交仍等待提供方的目标时，写入前返回 `SPEC_INVALID`，`details.effect` 为 `none`。 |
| Node 用法 | `await core.tdd.create({id:"[TDD]-file",parent:"[FSD]-product:file",evolution:{protocol:"spec-evolution/1",kind:"analyze"}})`；实际 ID/版本/令牌取本轮公开来源，先判断结果信封。 |
| CLI 调用 | `ait tdd create <id> [共用正文选项] [--parent <fsdSplitId>]` |
| 新规范适用性 | 0.4.1 使用本条既有形态；能力探测通过后才使用同条下方的 spec-evolution/1 扩展，不以内部类型冒充公开参数。 |

| 该 API 的 v1 新增输入 | 类型 | 必填/默认 | 精确含义 |
| --- | --- | --- | --- |
| input.parent | `string \| undefined` | 新建普通 /2 TDD 的分析必填 | 传已确认的本层直接实现的 FSD 具体功能 chunk ID，不能是继续分解子模块的该 chunk。其他兄弟职责的分解不影响本职责的细化资格。已有设计且图中只有一个入向 `details` 时可省略，由 AIT 从该边取得父级。提交使用同一文件、根 ID、讨论令牌及父级选择。旧接口正文写入时，传入父锚点会创建 `details`。 |
| evolution | EvolutionInput | 扩展可选字段 | 保留 id/parent/file；target_file 不写进正文，提交 graph.artifacts.set。core 填充正文展示。 |
| evolution.testInputCorrection | `{inputFile:string;testFile:string;reason:string}` | 仅普通 /2 活动版的 `tdd.create` apply 可选，无默认 | 使用同一现行 TDD 根的分析令牌。`inputFile` 是根绑定的原件，`testFile` 是同文件 TEST 绑定的外层单测，`reason` 说明两者的实际用途和纠正理由。两个路径须为不同的规范项目相对路径。提交时 `decisions:[]`，`graph` 的所有数组为空。迁移、历史来源处置和非空 `includeArtifactPaths` 与此决定互斥。 |
| /2 普通制品结构边 | `EdgeInput`，放在 `evolution.graph.add` | 新建普通 TDD 时必填 | 同批提交 `{src:parent,dst:id,rel:"details"}`，从本层直接实现的 FSD 具体功能 chunk 连到新 TDD 根。该源 chunk 不得同时 `decomposes`，同文件其他职责仍可独立分解子模块。已有合法边直接沿用。模块 TEST 和单元 TEST 使用各自的 `graph.artifacts` 与 `graph.tests` 绑定。 |
| evolution.contentMode | `"inline" \| "references" \| "model"` | 仅 analyze 可选，默认 `"inline"` | 省略和显式 `"inline"` 返回原讨论正文。`"references"` 需要 `capabilities.context_references === 1`，`"model"` 需要 `capabilities.model_input === 1`。模型直接读取成功结果的 `model_input.text`，来源由有序 UTF-8 区间核对。apply 中出现该字段或传非法值、`null`，返回 `USAGE_ERROR`。 |
| evolution.includeArtifactPaths | `string[] \| undefined` | 可省略；密集 0/1 项 | 省略、undefined、[]均无选择；非空仅 migration 当前 TDD 且无origin/continuation。analyze先取完整原文件来源，apply必须同一路径、原token及本scope唯一binding和明确处置；完整规约及短调用段见下表。 |
| /2 根与单测绑定 | `GraphChanges` | apply 按本文件提交 | 在同一份 TDD 中，普通根与真实 `role:"test"` 的 chunk 分别以 `artifacts.set` 的 `owner_chunk` 各绑定一个不同的 `target_file`。兼容 `tdd_root` 只选普通根。以 `tests.set[].test_chunk` 选单测 TEST，`kind:"unit"`，覆盖 `subjects` 指向被测根，`child_tests`、`unit_targets`、`test_tdd_roots` 为 `[]`，run 指定 `id`、`scenario_chunk:null` 并省略 `test_tdd_root`。启用共享运行器后，每项在 `execution` 给出实际运行入口，见 `core.acceptance.set` 的示例。 |
| 显式转换旧单测 | `MigrationContext` / `MigrationDispositions` | 仅显式转换 | 已有测试按原 TEST、历史覆盖与真实旧属主自动读取原字节，见 `evolution.migration.artifact_sources`。apply 按原 `path`、`sha256` 提交 `source_path`、`before_sha256` 与明确处置。新图的 `target_owner_chunk` 选本 TDD 根或 TEST，批准退役填 `null`，与 `target_tdd_root` 互斥。 |
| evolution.originId | `string` | 下层analyze/apply可省略；PRD禁止 | 从同版本 `pending_origins[].id` 原样取得，格式po-加64位小写SHA256；省略只分析current，pending-only目标不会被当成新文件。 |
| evolution.originResolution | `{action:"retain"\|"modify"\|"delete"}` | 仅origin apply必填 | 与originId同时提供；analyze和普通current apply禁止。retain逐块承接原文件，modify调整或重归属，delete明确退出原文件；AIT 根据本次讨论核对所选旧来源的完整内容和身份。 |

| 前置状态 | 成功状态 | 重试及失败处理 |
| --- | --- | --- |
| fsd-confirm 或 tdd-creating | tdd-creating | 唯一目标/TEST/映射失败零有效写入 |

#### 纠正误登记的测试输入

适用于仅供项目测试读取或执行、此前误作为产品制品登记的样例输入。使用普通 `ait-specgraph/2` 活动版本，完成 PRD 和 FSD 确认后，在 `fsd-confirm` 或 `tdd-creating` 选择现有普通 TDD。先用该根 `id` 调用当前 `analyze`。已有唯一 `details` 父边时可以省略 `parent`。把完整讨论和两份真实绑定交给宿主核对，然后将 `context_token` 原样作为同一作用域 apply 的 `contextToken`。如讨论中显式传了父级、文件或 `includeChunkIds`，提交沿用同一选择。

| 结果或拒绝 | 可核验事实 |
| --- | --- |
| 受理为 `written` | `evolution.decisions` 为 `[]`，`evolution.staged_deletions` 只列外层 TEST 属主 ID。当前图退出整份误登记的 TDD、两条制品绑定和独立单元覆盖。父模块只移除这一项直接单测前置，保留正文及自己的运行项。两份宿主文件在这一步均保留原路径和字节。 |
| 输入或令牌不合规 | 混合变更、其他方法或缺令牌返回 `USAGE_ERROR`。格式错误的令牌报 `CONTEXT_TOKEN_INVALID`，已变化的讨论来源或不同作用域按实际错误拒绝。上层未确认或活动阶段不符时先处理相应阶段错误。 |
| 属主、字节或引用不符 | 图中父职责、现行根、同文 TEST 及其路径必须吻合。实际字节摘要由 AIT 读取。缺失或不可读返回 `SOURCE_MISSING` 或 `READ_FAILED`，冲突、残留外部引用或使本层实现职责失去制品时整批拒绝。写入前的拒绝可从 `details.effect:"none"` 核对。 |

`id` 可从同版 `core.graph.export({version})` 中选择，节点须为普通 TDD 根。`approve` 由宿主阅读完整讨论后返回用户批准的非空理由。两个宿主路径取自该次讨论返回的真实绑定。

```ts
import type { CoreApi, EvolutionApply, EvolutionDiscussionResult, EvolutionWrittenResult } from "ait-core";

export async function correctTestInput(
  core: CoreApi,
  id: string,
  approve: (discussion: EvolutionDiscussionResult, paths: { inputFile: string; testFile: string }) => Promise<string>,
): Promise<{ version: string; inputFile: string; testFile: string; written: EvolutionWrittenResult }> {
  const analysis = await core.tdd.create({
    id,
    evolution: { protocol: "spec-evolution/1", kind: "analyze" },
  });
  if (!analysis.ok) throw Object.assign(new Error(analysis.error), { code: analysis.code, details: analysis.details });
  const discussed = analysis.data;
  if (discussed.mode !== "discussion-context" || discussed.evolution === undefined) {
    throw new Error("缺少当前 TDD 的完整讨论");
  }
  const { scope, bindings } = discussed.evolution;
  const unit = bindings.tests.find(test => test.kind === "unit" && test.subjects.includes(scope.root_id));
  const inputFile = bindings.artifacts.find(binding => binding.owner_chunk === scope.root_id)?.target_file;
  const testFile = bindings.artifacts.find(binding => binding.owner_chunk === unit?.test_chunk)?.target_file;
  if (scope.root_id !== id || unit === undefined || inputFile === undefined || testFile === undefined || inputFile === testFile) {
    throw new Error("缺少当前 TDD 根及其单测的文件绑定");
  }
  const paths = { inputFile, testFile };
  const evolution = {
    protocol: "spec-evolution/1",
    kind: "apply",
    decisions: [],
    graph: {
      nodes: { set: [], remove: [] },
      add: [],
      remove: [],
      artifacts: { set: [], remove: [] },
      tests: { set: [], remove: [] },
      interfaces: { set: [], remove: [] },
      uses: { set: [], remove: [] },
    },
    testInputCorrection: { ...paths, reason: await approve({ ...discussed, evolution: discussed.evolution }, paths) },
  } satisfies EvolutionApply;
  const applied = await core.tdd.create({ id, file: scope.file, contextToken: discussed.context_token, evolution });
  if (!applied.ok) throw Object.assign(new Error(applied.error), { code: applied.code, details: applied.details });
  const written = applied.data;
  if (written.mode !== "written" || written.evolution === undefined ||
      written.evolution.staged_deletions.length !== 1 || written.evolution.staged_deletions[0] !== unit.test_chunk) {
    throw new Error("纠正结果缺少该外层 TEST 的退役义务");
  }
  return { version: discussed.version, ...paths, written: { ...written, evolution: written.evolution } };
}
```

继续完成其他 TDD 待办并调用 `core.tdd.confirm()`。按下方的删除交付示例取得并处理外层 TEST。当前验收计划应退出该 TEST 的运行及其作为父模块单测前置的登记，原来的父模块运行项继续执行。过往版本仍可按其原图、设计及结果查询。

#### tracked-unowned：首次 TDD 设计前取得原文件

迁移中的 `migration.artifacts` 是已冻结的候选清单，`old_tdd_root: null` 只表示原图没有 TDD 属主。调用方可从前一步完整 PRD/FSD 讨论的公开清单选择一个文件，再调用本方法的 analyze；无需先写一个不知道原文件内容的 TDD。候选不等于必须纳管：未选、未处置且未被当前绑定命中的无属主文件只受原现场保护，不要求补 TDD，也不进入 `pending_artifacts` 或公开 `artifact_states`。

| 本方法的原文件选择 | 参数、结果与边界 |
| --- | --- |
| `evolution.includeArtifactPaths` | `string[]`，可省略；普通密集数组，只能 0 或 1 项。省略、`undefined`、`[]` 都表示无选择，维持旧请求编码及省略输出字段。非空路径为项目根相对路径，使用 `/`；拒绝绝对路径、盘符、反斜杠、NUL、空路径段及 `.`/`..`，不替调用方归一化。 |
| 可用范围 | 非空仅允许已由 `version.create` 建立的 `spec-migration/1` 活动版本、TDD current 分支；不得带 `originId`、`originResolution` 或 continuation 选择。PRD/FSD/decompose、普通版本和 origin 分支不能用此字段选择文件。它不是 chunk ID，不放入 `includeChunkIds` 或开版参数。 |
| analyze 的完整结果 | `mode="discussion-context"`，保留原 `background`、`context_token` 和完整 `evolution`；`evolution.migration.artifact_sources` 恰有一个 `MigrationArtifactSource`。`background` 的独立原制品来源区段同样完整提供原字节载体和原来源身份；不截断、不把文件伪装成 `SourceItem`、chunk 或虚构旧 TDD。 |
| apply 的相同来源 | 原样复用同一 `id/parent/file` 意图、`contextToken` 和单一路径；`decisions` 及 `graph` 完整属于本次 TDD scope。同批 `graph.artifacts.set` 将该路径绑定到本 scope 的唯一 TDD 根，`migration.artifacts` 对该原 path/hash 明确选择 `reuse` 或 `regenerate`。不能换选择、用另一个 TDD 的讨论，或先创建后声称已消费原来源。 |
| reuse / regenerate | reuse 由 `tdd.confirm` 核验原完整 raw 字节、原 native mode、不可变原来源与唯一属主，保存独立 reuse evidence，不产生 write Receipt，也不代替实际单元/模块测试。需要改字节用 regenerate，在 TDD 确认后走实际交付、生成和回执。无旧 TDD 的文件不能 retire。 |
| 原文与当前观察 | 公开 carrier 始终是原版本创建时保存的不可变字节；合法 regenerate 后当前文件可以不同，设计读取仍给原 carrier。reuse 则另须当前完整字节和权限与原来源一致。Git blob/tree 成员身份和工作区 raw bytes 分开，CRLF 或 filter 不要求两者原文相等。 |
| 拒绝与重试 | 非法形状/路径/层或分支为 `USAGE_ERROR`；原不可变来源缺坏报来源错误；跨调用来源改变按 `MIGRATION_STALE` 或 `CONTEXT_TOKEN_STALE` 拒绝，图与唯一属主冲突按相应领域错误报告。不能用当前 HEAD/index、当前文件或自报 hash 代替原来源。已知/未知失败均先核对实际业务结果，再决定是否重新分析。 |
| 版本兼容 | 本字段沿用既有协议及方法，不新增 capability、方法或 CLI flag。旧 runtime 可能将该可选字段作为未知字段以 `USAGE_ERROR` 拒绝；此时停止接管并使用支持该字段的同版实现，不能删字段回退为盲建 TDD。类型存在、background 已返回或代码已 decode 不等于模型已完整读取。 |

下面的短调用段只使用包根 API 和标准库。`candidate` 必须来自前一步真实 `EvolutionContext.migration.artifacts`，`intent` 来自本轮模块设计，`host.propose` 负责完整读取 background、全部上下文和还原原字节后作语义决定。它不从候选清单自动推导设计，也不自行报告“已读”。

```ts
import { createCoreApi } from "ait-core";
import type * as T from "ait-core";
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";

type UnownedProposal = Pick<T.EvolutionApply, "decisions" | "graph" | "migration">;
interface UnownedSourceHost {
  propose(
    discussion: T.EvolutionDiscussionResult,
    original: T.MigrationArtifactSource,
    originalBytes: Uint8Array,
  ): Promise<UnownedProposal>;
}
function sourceResult<A extends object>(value: T.ApiResult<A>): A {
  if (!value.ok) throw Object.assign(new Error(value.error), {
    code: value.code, details: value.details,
  });
  return value.data;
}
export async function adoptTrackedUnownedFile(
  intent: { id: string; parent: string; file?: string },
  candidate: T.MigrationContext["artifacts"][number],
  host: UnownedSourceHost,
) {
  if (candidate.old_tdd_root !== null) throw Error("本例只选择原无属主文件");
  const core = createCoreApi();
  const policy = sourceResult(await core.governance.getPolicy());
  if (policy.capabilities?.legacy_migration !== 1) throw Error("当前实现不支持迁移");
  const includeArtifactPaths = [candidate.path];
  // 先讨论，不先写入 TDD；旧 runtime 拒绝字段时本次即停止。
  const discussed = sourceResult(await core.tdd.create({
    ...intent,
    evolution: { protocol: "spec-evolution/1", kind: "analyze", includeArtifactPaths },
  }));
  if (discussed.mode !== "discussion-context" || discussed.evolution === undefined)
    throw Error("缺少完整讨论上下文");
  const originals = discussed.evolution.migration?.artifact_sources;
  if (originals?.length !== 1) throw Error("缺少唯一完整原文件来源");
  const original = originals[0];
  if (original === undefined || original.path !== candidate.path || original.sha256 !== candidate.sha256)
    throw Error("返回的原文件与真实候选不一致");
  const bytes = original.encoding === "utf8"
    ? Buffer.from(original.content, "utf8") : Buffer.from(original.content, "base64");
  if (original.encoding === "base64" && bytes.toString("base64") !== original.content)
    throw Error("base64 载体不是完整规范编码");
  if (bytes.byteLength !== original.byte_length ||
      createHash("sha256").update(bytes).digest("hex") !== original.sha256)
    throw Error("原字节长度或 SHA-256 不匹配");
  const proposal = await host.propose({ ...discussed, evolution: discussed.evolution }, original, bytes);
  const dispositions = proposal.migration?.artifacts.filter(item => item.source_path === original.path);
  const disposition = dispositions?.[0];
  const root = discussed.evolution.scope.root_id;
  if (dispositions?.length !== 1 || disposition === undefined ||
      disposition.before_sha256 !== original.sha256 ||
      (disposition.target_owner_chunk ?? disposition.target_tdd_root) !== root ||
      (disposition.action !== "reuse" && disposition.action !== "regenerate"))
    throw Error("缺少本 scope 的明确 reuse/regenerate 决定");
  if (!proposal.graph.artifacts.set.some(item => (item.owner_chunk ?? item.tdd_root) === root && item.target_file === original.path))
    throw Error("缺少同批唯一目标绑定");
  return sourceResult(await core.tdd.create({
    ...intent, contextToken: discussed.context_token,
    evolution: {
      protocol: "spec-evolution/1", kind: "apply",
      ...proposal, includeArtifactPaths,
    },
  }));
}
```

此函数只完成一次实际讨论和提交。其后按公开 pending 完成本层决定、`tdd.confirm`、需要的生成回执以及全部 required runs；不会把 `written` 或 reuse evidence 当作版本已验收。普通后继版本从完整 PRD 继续分析，只提交实际增改或空差异，历史 reuse 的原来源保持不变，查询中的当前文件观察仍须独立判断。

| 旧测试 TDD 跨父重入（仅 `ait-specgraph/1`） | 调用参数、完整图输入与边界 |
| --- | --- |
| 选择原来源 | `id`和`file`固定为同版本`pending_origins`中该原TDD的`root_id`和`file`；`parent`明确选择真实current、在本轮FSD确认中已接受的新模块TEST。analyze传`evolution.originId`；apply传相同scope、原`contextToken`及`originId`与`originResolution:{action:"retain"或"modify"}`。不增加额外控制参数。 |
| 原文件内容 | 原来源包含完整原文件、已有块和哈希。已有历史处置及当时的 `before_hash` 按其原版本解释。处置真实待办时，`originResolution.action:"retain"` 继承原正文，`"modify"` 仅提交实际增改。该受限分支保留原来源、块身份、根、规格文件及制品 `target_file`。 |
| 唯一新父module绑定 | `graph.tests.set`可含自己的合法unit绑定，以及唯一新父TEST的完整`kind:"module"`绑定。现行绑定中的 `test_tdd_roots`及`runs[].test_tdd_root`填本TDD根chunk ID；保留原`subjects/child_tests/unit_targets`、所有既有测试根与每项run的`id/test_tdd_root/scenario_chunk`，只追加本根及一个全局新唯一run；该run的`test_tdd_root`为本根，`scenario_chunk`为本TDD真实自身TEST。不能用内部SpecFile代替根ID，不能删除或修改其他成员；集合/顺序的规范化不改变这些成员事实。 |
| 同父与实现TDD | 同父重入承接原 coverage，无须另造 run。实现TDD重入所需父模块`unit_targets`由owner验证后补齐，不由调用方冗余提交一条上层module绑定来扩大写入范围。 |
| 拒绝与后续处理 | 新父未current、未属于当前已确认FSD依据，或完整原来源无法验证时，在效果前拒绝。改上层正文、既有run、其他scope、结构/接口/依赖或换制品目标同样拒绝。允许的唯一module追加不要求FSD提前引用尚不存在的TDD，也不要求为此返工FSD；确需改变模块设计时仍在正确层显式修改。 |
| 待办与原证据 | 此例外只授权上述追加；实际正文影响、当前 TDD 自身 TEST 待办及全部必要 run 仍需完成。已有选定删除的历史交付、回执和原来源保持原身份，不能把当前文件观察改写成历史。 |

| 成功结果完整分支 | 字段、类型与语义 |
| --- | --- |
| discussion-context | `mode:"discussion-context";version:string;layer:DocLayer;id:string;parent:string\|null;background:string;context_token:string;evolution?:EvolutionContext`。完整 background 与 evolution 供模型全文读取；新格式 analyze 必有 evolution，讨论不推进阶段。 |
| discussion-context-references | `ReferencedDiscussion`。保留 `version`、`layer`、`id`、`parent`、`context_token`。`texts:string[]` 和有序 `background_refs:TextRef[]` 还原完整背景。`evolution` 为 `ReferencedContext`，来源正文读取 `content_ref`，前后完整正文读取可空的 `before_ref` 与 `after_ref`。参见 `core.fsd.create` 的引用还原示例。 |
| `evolution.pending[].targets` | `targets?: {id:string;state:"ready"\|"blocked";blocked_by:string[];sources:{source_id:string;confirmation_id:string\|null;batch_id:string}[]}[]`。普通讨论列出实际目标及各自来源。`ready` 是当前可受理目标，`blocked` 先处理 `blocked_by` 指明的提供方。`required_decisions` 仅列本次可提交的已有目标；`sources` 还包含只读依据。 |
| `evolution.upstream_changes` | 普通 `analyze` 返回影响当前文件设计的已确认 FSD 来源，无相关变化时为 `[]`。历史兼容、显式迁移及 `originId` 旧来源讨论可省略。每项的 `batch_id:string` 是该来源在本次上层确认中最后生效的变更批次 ID，可与该次确认返回的 `confirmed_batches` 对照。`source_id:string` 为稳定的上层 chunk ID。`source_revision:string`、`revision:string` 分别标识这条来源的前、后修订，外层 `evolution.source_revision` 绑定本次讨论。`target_ids:string[]` 列当前文件被影响的责任 ID，`reasons:string[]` 列去重后的传播原因。`before`、`after` 各为 `string \| null`，分别给完整的前、后 chunk 正文，缺少对应态时为 `null`，例如新增块的 `before`。同一块在一次确认前多次提交时，仍给首次变更前的正文和最终生效后的正文。同一来源沿多条路径到达当前文件时合并原因，不同确认分别保留。 |
| 普通测试制品现状 | 普通 /2 版本讨论既有 TDD 时，一次 `analyze` 取得根设计、同文件直接单测判据及两者各自必要的来源。已绑定的测试文件由图定位。完整背景的“现行测试文件”段给出实际路径及工作区完整 UTF-8 正文，保留空文件。/1 中已绑定唯一制品的旧测试 TDD 继续按原规则交付。引用分支按 `background_refs` 还原该段。模型分支在 `evolution.test_artifact` 中区分 `loaded` 与 `absent`，用 `target` 取得路径，用 `loaded` 的 `content_ref` 还原同次 `model_input` 中的完整原文。文件不存在时内联及引用背景省略该段，模型分支保留 `absent`。不可读或无法按 UTF-8 解码时返回 `READ_FAILED` 和文件定位。新建且未绑定测试制品时没有该项。`includeArtifactPaths` 仍用于既有迁移接管分支。 |
| 既有单测讨论 | 普通 `/2` 的 `evolution.required_test_targets` 只列当前 TDD 文件内本次可受理的既有 TEST。上层模块 TEST 与运行前置为只读。`Current TEST discussion` 中的选择、准备和依赖描述图中的入口，`test_artifact` 描述实际单测文件。等价运行在写前以 `MUTATION_CONFLICT` 拒绝，见 `core.fsd.create` 的“既有 TEST 的讨论与修改”。 |
| /2 仅改既有普通根 | 用同一次讨论的原令牌提交根的 `modify`。根与单测都已进入有效讨论并就绪，现行测试文件已读，候选根对单测的依据已经覆盖，且判据、归属、覆盖、绑定和相关图关系保持有效时，根和单测可在同次受理中结清。`evolution.decisions` 只列实际修改的根。仍缺依据、存在阻塞或实际测试文件缺失时，按返回的待办继续处置。 |
| written | `mode:"written";layer:DocLayer;id:string;file:string;chunks:string[];edges:EdgeRef[];phase:VersionPhase;audit?:SkipContextAudit;evolution?:EvolutionApplied`。新格式 apply 必有 evolution，包含 revision/decisions/pending/staged_deletions、可选 migration/pending_origins。`decisions` 列出本次实际正文增改，`chunks` 列出实际触及的块。只新增一条合法边时 `decisions` 为 `[]`，`chunks` 包含两个端点。普通提交的正文和图均无差异时，`decisions` 与 `chunks` 均为 `[]`。普通提交的 `evolution.staged_deletions` 为 `[]`。`testInputCorrection` 成功时，`evolution.decisions` 为 `[]`，`evolution.staged_deletions` 只包含待退役的外层 TEST 属主 ID。written 不含 version，不等于已确认/生成/验收。 |

| 本方法全部基础输入 | 类型、默认与组合 |
| --- | --- |
| id | `string` 必填；本文件 TDD 根 ID。 |
| parent | `string` 可省略；新文件必填真实父级。`ait-specgraph/2` 接受本层直接实现的 FSD 普通责任 chunk（该 chunk 没有 `decomposes` 去向）；旧 `ait-specgraph/1` 流程的测试 TDD 可沿用真实 TEST 父级。已有合法父级不变时省略，显式冲突则拒绝。 |
| file | `string` 可省略；规范 tdd/[TDD]-name.md，已有沿用原图位置，新文件省略可从合法根推导；禁止越根/跨层。 |
| content / action | `content?:string` 省略为旧讨论、存在为旧写入；`action?:"add"\|"modify"` 省略按原 ID 是否在基线判定。新格式 evolution 分支两字段必须省略，完整正文放 decisions。 |
| overrides | `string` 可省略，旧根重命名的被替换根；不支持 split 重命名，新格式 evolution 禁止。 |
| contextToken / skipContext | `contextToken?:string`；`skipContext?:boolean=false`。旧写入默认须 contextToken，两者互斥；新格式 analyze 禁止 token，apply 必须 token，skipContext 禁止。 |
| evolution | `EvolutionInput`，旧形态可省略；新格式必须以 analyze/apply 正常推进。includeChunkIds 默认[]，includeArtifactPaths 默认[]但仅迁移 TDD current 可非空；originId 与 originResolution 按本方法逐项规则。 |
| decisions / graph | apply 必填 `Decision[]` 与 `GraphChanges`。普通 `modify` 保留原 ID，`before_hash` 可省略，提供时核对本次旧摘要。正文无变化用 `decisions:[]`，图中各无变化数组用 `[]`。analyze 省略这两个字段。 |
| 新格式返回 | 上方基础结果与 data.evolution 完整分支并存。 |
| 本方法失败补充 | `USAGE_ERROR`、`EVOLUTION_REQUIRED`、`EVOLUTION_INVALID`、`CONTEXT_TOKEN_STALE`、`SPEC_INVALID`、`IMPACT_UNRESOLVED`、`GRAPH_CHANGE_INVALID`、`SOURCE_MISSING`/`SOURCE_INVALID`；按实际阶段、来源和关系拒绝，不能以空成功绕过。 |

#### 在一次讨论后只修改既有 TDD 根

本例用于已确认 FSD 的普通 `ait-specgraph/2` 活动版本。`id` 取同版 `graph.export({version})` 中的实际普通 TDD 根。已有唯一 `details` 父边时可省略 `parent`。宿主的 `proposeRoot` 阅读完整 `model_input.text`，对照现行单测判据、测试文件和各自来源，检查候选根。此处示范单测判据仍适用时提交的一条实际根修改。

~~~ts
import { Buffer } from "node:buffer";
import type { ApiResult, CoreApi, Decision, EvolutionWrittenResult, ModelDiscussion, ModelInput, PendingScope } from "ait-core";

type ModifyTddChunk = Extract<Decision, { action: "modify" }>;

function readTddResult<T extends object>(result: ApiResult<T>): T {
  if (!result.ok) throw Object.assign(new Error(result.error), { code: result.code, details: result.details });
  return result.data;
}

function readTddTestSource(input: ModelInput, sourceIndex: number): string {
  const source = input.sources[sourceIndex];
  if (source === undefined) throw new RangeError("无效的单测来源索引");
  const bytes = Buffer.from(input.text, "utf8");
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const isBoundary = (offset: number): boolean =>
    offset === bytes.length || (bytes.readUInt8(offset) & 0xc0) !== 0x80;
  return source.ranges.map(([start, end]) => {
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 ||
        end < start || end > bytes.length || !isBoundary(start) || !isBoundary(end)) {
      throw new RangeError("无效的单测来源 UTF-8 字节范围");
    }
    return decoder.decode(bytes.subarray(start, end));
  }).join("");
}

export async function reviseTddRoot(
  core: CoreApi, version: string, id: string,
  proposeRoot: (discussion: ModelDiscussion, testFile: string, testText: string | null) => Promise<ModifyTddChunk>,
): Promise<{ written: EvolutionWrittenResult; testId: string; pending: PendingScope[] }> {
  const status = readTddResult(await core.version.status({ version }));
  if (status.graph_schema !== "ait-specgraph/2") throw new Error("需要 /2 版本");
  const discussion = readTddResult(await core.tdd.create({
    id, evolution: { protocol: "spec-evolution/1", kind: "analyze", contentMode: "model" },
  }));
  const { scope, bindings, test_artifact: testArtifact } = discussion.evolution;
  const unit = bindings.tests.find(test => test.kind === "unit" && test.subjects.includes(scope.root_id));
  if (discussion.version !== version || scope.root_id !== id || unit === undefined || testArtifact === undefined ||
      !bindings.artifacts.some(binding => binding.owner_chunk === unit.test_chunk && binding.target_file === testArtifact.target)) {
    throw new Error("缺少本版普通根、直接单测或实际测试文件绑定");
  }
  const testText = testArtifact.state === "loaded"
    ? readTddTestSource(discussion.model_input, testArtifact.content_ref) : null;
  const change = await proposeRoot(discussion, testArtifact.target, testText);
  if (change.id !== scope.root_id) throw new Error("只提交本次讨论的原 TDD 根 ID");
  const written = readTddResult(await core.tdd.create({
    id: scope.root_id, file: scope.file, contextToken: discussion.context_token,
    evolution: {
      protocol: "spec-evolution/1", kind: "apply", decisions: [change],
      graph: {
        nodes: { set: [], remove: [] },
        add: [],
        remove: [],
        artifacts: { set: [], remove: [] },
        tests: { set: [], remove: [] },
        interfaces: { set: [], remove: [] },
        uses: { set: [], remove: [] },
      },
    },
  }));
  if (written.mode !== "written" || written.evolution === undefined) throw new Error("缺少受理结果");
  const current = readTddResult(await core.version.inspect({ version: discussion.version }));
  if (current.evolution === undefined) throw new Error("缺少当前演进待办");
  const pending = current.evolution.pending.filter(item =>
    item.layer === "tdd" && item.file === written.file && item.root_id === written.id);
  return { written: { ...written, evolution: written.evolution }, testId: unit.test_chunk, pending };
}
~~~

- 查看 `written.evolution.decisions` 与 `written.evolution.pending`，以 `version.inspect` 的当前 `pending` 核对本文件。判据仍适用且单测的待办已结清时，继续处理其他实际待办，无需为该单测重提一次空差异。设计层确认后仍按该版真实 TEST 计划执行。
- 若返回的待办仍指向 `testId`，按 `targets` 中的 `state`、`blocked_by` 与 `sources` 判断下一步。先处理阻塞提供方，再用本例同一 `id` 和 `file` 重新调用 `core.tdd.create` 的 `analyze`，取得最新根设计、单测判据、文件及令牌。需要改判据时，以实际 `testId` 提交 `modify`。补讨论后若正文与图均无需改变，可用新 `context_token` 提交 `decisions:[]` 和完整空图差异，受理这次实际覆盖的就绪来源。其他待办继续按其作用域处理。
- `test_artifact.state:"absent"` 时保留实际测试文件路径，单测能否结清仍由受理及公开待办决定。当前缺失的测试文件仍须按该版有效设计准备。令牌失效报 `CONTEXT_TOKEN_STALE`，须先重新讨论。强行修改受阻目标会在写入前返回 `SPEC_INVALID` 和 `details.effect:"none"`。

#### 处置已返回的历史来源

此例适用于 `fsd.create` 或 `tdd.create`，前提是当前版本已通过公开状态返回 `pending_origins`。原文件的完整来源和历史决定可以按原版本读取。现行 `decisions` 仍只提交实际增改，`originResolution` 则处置选中的旧来源。

```ts
import { createCoreApi } from "ait-core";
import type * as T from "ait-core";

function result<A extends object>(value:T.ApiResult<A>):A {
  if(!value.ok)throw Object.assign(new Error(value.error),{code:value.code,details:value.details});
  return value.data;
}
export async function resolveOriginal(
  version:string, origin:T.PendingOriginView, parent:string,
  action:T.OriginResolutionInput["action"],
  decide:(context:T.EvolutionContext)=>Promise<Pick<T.EvolutionApply,"decisions"|"graph">>,
){
  const core=createCoreApi();
  const current=result(await core.graph.export({version,includePendingOrigins:true}));
  if(!current.pending_origins?.some(item=>item.id===origin.id))throw Error("原来源已变化，重新分析");
  const intent={id:origin.root_id,file:origin.file,parent};
  const discussed=result(await core[origin.layer].create({...intent,evolution:{protocol:"spec-evolution/1",kind:"analyze",originId:origin.id}}));
  if(discussed.mode!=="discussion-context"||!discussed.evolution)throw Error("缺少完整讨论来源");
  const proposal=await decide(discussed.evolution);
  return result(await core[origin.layer].create({...intent,contextToken:discussed.context_token,evolution:{protocol:"spec-evolution/1",kind:"apply",originId:origin.id,originResolution:{action},...proposal}}));
}

```

`decide` 使用完整上下文，只提交实际增改及合法图差异。历史来源中已经登记的摘要保持原义。选择 `retain` 或 `modify` 时，传入对应分支允许的有效现行父级。关闭父 origin 仍须处理实际存在的子义务。令牌过期重新讨论，缺失或损坏的真实旧来源须先处理。未闭合的来源阻止相应层确认及最终合入。

### `core.tdd.confirm`

| 项目 | 规约 |
| --- | --- |
| 调用签名 | `core.tdd.confirm():R<LayerConfirmResult>`。 |
| 参数与默认 | 无参数，无业务字段。 |
| 返回分支 | `version:string;confirmed:string[];phase:VersionPhase`，成功时 `phase="tdd-confirm"`。普通确认的 `confirmed_batches?:string[]` 按生效顺序返回本次确认实际纳入的变更批次 ID；没有批次在本次生效时为 `[]`。兼容结果可以省略此字段。 |
| 前置与副作用 | tdd-creating 且文件设计、来源决定、唯一属主、全部有效 FSD/TDD TEST 绑定闭合；先查看 `version.inspect({version})` 返回的 `data.evolution.pending` 与 `data.pending_origins`。仍有实际待办时先补齐。已随同文件根提交完成受理的单测无需重复提交。保存设计确认，不运行测试或提交 Git。 |
| 迁移与复用 | required 原来源需在对应 scope 完整 apply；reuse 核验不可变原字节、mode、唯一属主及已审阅设计，保存独立 reuse evidence；不产生 write Receipt，不接受自报 evidence_id。regenerate 可待实际生成，retire 可待明确删除；最终确认前所有必需文件和 TEST 必须完成。 |
| 错误 | `TDD_LAYER_NOT_OPEN`、`PHASE_NOT_OPEN`、`IMPACT_UNRESOLVED`、`MIGRATION_INCOMPLETE`、`DUPLICATE_TARGET_FILE`、测试绑定/来源/审阅错误。 |
| Node 用法 | `const locked=await core.tdd.confirm();`，成功后可为该活动版本中的普通 TDD 根、FSD TEST 和 TDD TEST 准备交付。 |
| CLI 调用 | `ait tdd confirm`。 |

TDD 重开会使旧 reuse/交付/回执及相关测试证据失效；重新 analyze/apply、确认及实际核验后才可继续。未选无属主候选不自动成为 required 待办。辅助文件 archive 的实际删除属于显式 merge 范围，不能提前改基线。

### `core.tdd.revert`

| 项目 | 规约 |
| --- | --- |
| 调用签名 | `core.tdd.revert(input?:LayerRevertInput):R<LayerRevertResult>`。 |
| 参数与默认 | `LayerRevertInput=Record<string,never>`；省略或空对象，无其他字段。 |
| 返回分支 | `version:string;reverted:string[];phase:VersionPhase;rollback?:RollbackResult`；reverted 是本次返工 chunk ID，不是布尔。 |
| 前置与副作用 | 同一未合入版本已到本层或更后层；保留有效 PRD/FSD，重开 TDD 为 tdd-creating，保留当前正文，失效相应下游生成、验收及最终确认；不运行测试、不提交 Git。 |
| 错误 | `TDD_LAYER_NOT_OPEN`（旧形态）、`PHASE_NOT_OPEN`、`NO_ACTIVE_VERSION`、缺来源或存储错误；失败不伪造内容点或通过。 |
| Node 用法 | `const reopened=await core.tdd.revert();`，随后重新 analyze/apply 处理真实待办。 |
| CLI 调用 | `ait tdd revert`。 |

新格式成功的 `rollback` 为 `{kind:"layer",layer:"tdd",restored_files:string[],invalidated_tdds:string[],invalidated_tests:string[],remote_changed:false}`；只保留正文重开时 restored_files 可为空。层返工不撤销整个版本，也不代替保留设计的仅制品回退。

### `core.delivery.prepare`

| 项目 | 规约 |
| --- | --- |
| 调用签名 | `core.delivery.prepare(input: DeliveryPrepareInput & { tddRootId: string; artifactAction: "delete"; output: "file"; }): R<TddRootDelivery<DeletionPointer>>`<br>`core.delivery.prepare(input: DeliveryPrepareInput & { tddRootId: string; artifactAction: "delete"; output?: "memory"; contentMode: "model"; }): R<TddRootDelivery<ModelDeletionMemory>>`<br>`core.delivery.prepare(input: LegacyDeliveryInput & { tddRootId: string; artifactAction: "delete"; output?: "memory"; }): R<TddRootDelivery<DeletionMemory>>`<br>`core.delivery.prepare(input: DeliveryPrepareInput & { tddRootId: string; artifactAction: "delete"; output?: "memory"; }): R<TddRootDelivery<DeletionMemory \| ModelDeletionMemory>>`<br>`core.delivery.prepare(input: DeliveryPrepareInput & { tddRootId: string; artifactAction?: never; output: "file"; }): R<TddRootDelivery<DeliveryPointer>>`<br>`core.delivery.prepare(input: DeliveryPrepareInput & { tddRootId: string; artifactAction?: never; output?: "memory"; contentMode: "model"; }): R<TddRootDelivery<ModelMemoryDelivery>>`<br>`core.delivery.prepare(input: LegacyDeliveryInput & { tddRootId: string; artifactAction?: never; output?: "memory"; }): R<TddRootDelivery<MemoryDelivery>>`<br>`core.delivery.prepare(input: DeliveryPrepareInput & { tddRootId: string; artifactAction?: never; output?: "memory"; }): R<TddRootDelivery<MemoryDelivery \| ModelMemoryDelivery>>`<br>`core.delivery.prepare(input: DeliveryPrepareInput & { tddRootId: string; output: "file"; }): R<TddRootDelivery<DeliveryPointer \| DeletionPointer>>`<br>`core.delivery.prepare(input: LegacyDeliveryInput & { tddRootId: string; }): R<TddRootDelivery<MemoryDelivery \| DeliveryPointer \| DeletionMemory \| DeletionPointer>>`<br>`core.delivery.prepare(input: DeliveryPrepareInput & { tddRootId: string; contentMode: "model"; }): R<TddRootDelivery<ModelMemoryDelivery \| DeliveryPointer \| ModelDeletionMemory \| DeletionPointer>>`<br>`core.delivery.prepare(input: DeliveryPrepareInput & { tddRootId: string; }): R<TddRootDelivery<MemoryDelivery \| ModelMemoryDelivery \| DeliveryPointer \| DeletionMemory \| ModelDeletionMemory \| DeletionPointer>>`<br>`core.delivery.prepare(input: DeliveryPrepareInput & { artifactAction: "delete"; output: "file" }): R<DeletionPointer>`<br>`core.delivery.prepare(input: DeliveryPrepareInput & { artifactAction: "delete"; output?: "memory"; contentMode: "model"; }): R<ModelDeletionMemory>`<br>`core.delivery.prepare(input: LegacyDeliveryInput & { artifactAction: "delete"; output?: "memory" }): R<DeletionMemory>`<br>`core.delivery.prepare(input: DeliveryPrepareInput & { artifactAction: "delete"; output?: "memory"; }): R<DeletionMemory \| ModelDeletionMemory>`<br>`core.delivery.prepare(input: DeliveryPrepareInput & { artifactAction?: never; output: "file" }): R<DeliveryPointer>`<br>`core.delivery.prepare(input: DeliveryPrepareInput & { artifactAction?: never; output?: "memory"; contentMode: "model"; }): R<ModelMemoryDelivery>`<br>`core.delivery.prepare(input: LegacyDeliveryInput & { artifactAction?: never; output?: "memory" }): R<MemoryDelivery>`<br>`core.delivery.prepare(input: DeliveryPrepareInput & { artifactAction?: never; output?: "memory" }): R<MemoryDelivery \| ModelMemoryDelivery>`<br>`core.delivery.prepare(input: DeliveryPrepareInput & { output: "file" }): R<DeliveryPointer \| DeletionPointer>`<br>`core.delivery.prepare(input: LegacyDeliveryInput): R<MemoryDelivery \| DeliveryPointer \| DeletionMemory \| DeletionPointer>`<br>`core.delivery.prepare(input: DeliveryPrepareInput & { contentMode: "model"; }): R<ModelMemoryDelivery \| DeliveryPointer \| ModelDeletionMemory \| DeletionPointer>`<br>`core.delivery.prepare(input: DeliveryPrepareInput): R<MemoryDelivery \| ModelMemoryDelivery \| DeliveryPointer \| DeletionMemory \| ModelDeletionMemory \| DeletionPointer>` |
| 调用与缺省语义 | `tddRootId` 与 `ownerChunkId` 恰选一个。`version` 省略时取本项目唯一活动版本，显式值须与该版本相同。`output` 缺省 `"memory"`，`contentMode` 缺省 `"inline"`，二者独立。普通写入省略 `artifactAction`，已批准退役用 `"delete"`。 |
| 返回语义 | `output:"file"` 的普通写入返回 `DeliveryPointer`，删除返回 `DeletionPointer`，包括实际 JSON 或内联文件指针。默认内存的 inline/references 分别返回 `MemoryDelivery` 或 `DeletionMemory`；选择 `contentMode:"model"` 则分别返回 `ModelMemoryDelivery` 或 `ModelDeletionMemory`。当模式或载体为动态变量时，返回对应成功类型的联合；用实际 `bundle_path`、`model_input`、`content` 及 `artifact_action` 缩窄。TDD 根兼容选择保留 `TddRootDelivery<...>` 的根与令牌类型。 |
| TypeScript 已知根令牌 | `TddRootGenerationToken` 是字符串的静态子类型。以 tddRootId 请求时，成功结果的 tdd_root 和原样传递的 generation_token 定位该 TDD 根。通用 ownerChunkId 的结果由实际角色区分；Node 和 CLI 的运行时令牌均为普通字符串。 |
| 错误、前置条件与副作用 | 先校验参数，非法 `output`、`contentMode`、`null` 或未知字段返回 `USAGE_ERROR`。无活动版本返回 `NO_ACTIVE_VERSION`，多个活动版本返回 `ACTIVE_VERSION_CONFLICT`。已有活动版本时，指定 `baseline` 或已合入版本返回 `PHASE_NOT_OPEN`，指定不存在的版本返回 `VERSION_NOT_FOUND`。本版 TDD 尚未有效确认返回 `TDD_NOT_CONFIRMED`。这些版本或阶段错误均发生在加载生成正文、保存原件、签发令牌、写交付文件和登记交付之前。通过准入后核验唯一属主、目标和来源。`contentMode:"model"` 需要 Node 规格图，旧项目未进入适用的受管图时返回 `USAGE_ERROR`。成功登记交付并签发令牌，`output:"file"` 另写仓外交付文件。目标和来源诊断包括 `TDD_NOT_FOUND`、`TARGET_FILE_MISSING`、`CODEGEN_SOURCE_MISSING`、`CODEGEN_CHUNK_MISSING`、`TRACE_BROKEN`、`SPEC_CYCLE`。 |
| 属主选择错误 | 选择缺失、重复或用 `tddRootId` 指向已知非 TDD 根为 `USAGE_ERROR`。未知兼容根为 `TDD_NOT_FOUND`，未知通用 ID 为 `MISSING_ENDPOINT`，无文件属主资格为 `SPEC_INVALID`，缺目标绑定为 `TARGET_FILE_MISSING`。 |
| Node 用法 | `await core.delivery.prepare({tddRootId,version:opened.version})`。`opened` 取成功开版的 `data`，先完成该版 `tdd.confirm()`，再以该版有效图中的实际根 ID 准备交付。两类 TEST 传 `ownerChunkId`。读取 `data` 前检查 `ok`。 |
| CLI 调用 | `ait codegen prepare <属主chunk ID> [--version <v>] [--content-mode <inline\|references\|model>]` |
| CLI 与 Node 的既有差异 | CLI 固定输出文件，可用 `--content-mode` 选择正文编码。Node 缺省为 `output:"memory"`，也可选择 `"file"`。 |
| 新规范适用性 | 0.4.1 使用本条既有形态；能力探测通过后才使用同条下方的 spec-evolution/1 扩展，不以内部类型冒充公开参数。 |

| 输入字段 | 类型 | 必填性 | 默认值及说明 |
| --- | --- | --- | --- |
| input.tddRootId | `string` | 和 ownerChunkId 恰选一个 | 从所选版本原图读取 TDD 根，旧图已有测试 TDD 可沿用。在新图中只接受普通 TDD 根。 |
| input.ownerChunkId | `string` | 和 tddRootId 恰选一个 | 从所选版本的公开图取得实际属主 ID。接受普通 TDD 根、模块 TEST 或单测 TEST。未公开 direct_test_artifacts 能力时只使用兼容参数。 |
| input.version | `string \| undefined` | 可省略 | 省略时取唯一活动版本，显式版本须与之相同。基线与已合入版本通过只读接口查阅。 |
| input.output | `"file" \| "memory"` | 可省略，默认 `"memory"` | `"file"` 返回 `bundle_path`。CLI 固定输出文件。 |
| input.contentMode | `"inline" \| "references" \| "model"` | 可省略，默认 `"inline"` | `"inline"` 交付原完整正文；具备 `context_references:1` 时可选 `"references"`，在内存字符串或文件中交付原 UTF-8 JSON。具备 `model_input:1` 时可选 `"model"`，在内存直接返回 `model_input` 对象，文件内为同一对象的 UTF-8 JSON。CLI 对应 `--content-mode inline`、`references` 或 `model`。 |
| input.artifactAction | `"delete"` | 可省略 | 省略准备写入。仅对已明确批准的现有退役义务传 `"delete"`。`"write"`、`null` 及其它值均无此输入分支。 |

| 成功结果字段 | 类型 | 出现条件 | 语义 |
| --- | --- | --- | --- |
| data.bundle_path | `string` | input.output="file" | 完整仓外交付文件的绝对路径；按 bytes/sha256 核对后完整读取。 |
| data.sha256 | `string` | memory 与 file 均有 | 本交付实际 UTF-8 字节的 SHA-256；不可用内容字符数或归一化 hash 代替。 |
| data.bytes | `number` | memory 与 file 均有 | 实际 UTF-8 字节数，不是 JS content.length。 |
| data.version | `string \| null` | memory 与 file 均有 | 新签发的交付总是返回唯一活动版本的字符串 ID。公开类型保留 `null` 以兼容历史记录。 |
| data.target_file | `string` | memory 与 file 均有 | 唯一制品路径，相对 client 绑定的宿主根。 |
| data.tdd_root | `string` | 原图 TDD 结果或新图普通 TDD 根 | 值为真实 TDD 根 ID。新图两类 TEST 成功时省略。 |
| data.owner_chunk_id | `string` | `ait-specgraph/2` | 本次交付实际属主的完整 chunk ID。 |
| data.owner_file | `string` | `ait-specgraph/2` | 属主所在的规格文件，相对于规格目录，如 `fsd/[FSD]-orders.md`。 |
| data.owner_kind | `"tdd-root" \| "fsd-test" \| "tdd-test"` | `ait-specgraph/2` | 分别为普通文件、模块验收文件和单元测试文件。 |
| data.source_file | `string` | memory 与 file 均有 | 本次读取的实际规格正文绝对路径，可能来自本版或继承源。`owner_file` 则相对于规格根。 |
| data.generation_token | `string` | memory 与 file 均有 | 本次有效交付令牌，用于 registerReceipt；过期时重新取得交付，不能自行修改。 |
| data.content | `string` | 内存且 inline 或 references | 内联模式返回完整原正文。引用模式返回完整 JSON 字符串 `{mode:"generation-content-references",texts:string[],content_refs:TextRef[]}`。按 `content_refs` 顺序拼接 UTF-8 字节区间还原全文。 |
| data.model_input | `ModelInput` | 内存且 `contentMode:"model"` | 仅向模型提交该对象的 `text`。`sources` 记录有序 UTF-8 半开区间，源 ID、视图与用途。模型模式内存结果没有 `content`；文件结果仍通过 `bundle_path` 读取相同的完整 `ModelInput` JSON。见下方可执行示例。 |
| data.target_state | `"loaded" \| "absent" \| "unreadable"` | input.output 省略或 "memory" | loaded 已读取；absent 不存在；unreadable 存在但不可读。unreadable 必须停止生成。 |
| data.artifact_action / before_artifact_sha256 | `"delete"` / `string` | 仅删除交付 | 本次准备的退役动作及核验的旧原始文件 SHA-256，内存、文件两种载体均有。普通交付省略。 |

| 前置状态 | 成功状态 | 重试及失败处理 |
| --- | --- | --- |
| 本项目唯一活动版本已有效确认 TDD 层 | 新交付已登记，仍待宿主生成 | 响应丢失可重新 prepare，成功重发后须使用新令牌。 |

| 调用边界 | 含义 |
| --- | --- |
| mode/载体 | `output:"memory"` 的 inline/references 有 `content` 与 `target_state`，model 有 `model_input` 与 `target_state`。`"file"` 有 `bundle_path`，正文编码依 `contentMode`。references 在字符串或文件中交付判别值 `generation-content-references` 的 JSON，按范围还原原文后从 `## Current target artifact` 下的 JSON 读取目标与状态。model 交付 `{mode:"model-input",text,sources}`，从其 `Generation context` 来源核对同次目标与状态。文件/内存对同一模式采用完全相同的字节编码；`bytes` 与 `sha256` 绑定当次实际载体（model 的完整 JSON），不绑定单独的 `text`。 |
| 基线/工作版本 | 已有效确认的继承设计可作为本版生成依据，交付和令牌仍绑定当前活动版本。基线图用 `graph.export({version:"baseline"})` 查询，已合入版本的设计及回执用下方只读方法查阅。 |
| 读取失败 | loaded可生成，absent按新建，unreadable停止并处理读取问题；不能把已登记交付等同允许覆盖不可读文件。 |
| 根模块 TEST 的公开调用来源 | FSD 根自己的接口区段可为空。首次生成或重新生成根 TEST 时，AIT 仍按有效图取得顶层普通职责通过 `project_public:true` 登记的项目公开调用。来源包括真实定义处的签名、参数、返回、错误和签名所需的公开类型，并递归包含公开字段与联合分支所实际引用的类型。未标记的模块专用符号仅按原模块边界消费，内部实现、仅出现在示例中的类型、子模块 TEST 正文、测试代码与执行结果均不进入该公开调用来源。缺失、不可读或失效的必需定义按来源错误处理。已保存的旧记录按原图、来源及契约读取。 |
| 测试输入与写入范围 | TEST 从所选图的 `containingChunk` 定位并读取所属根，重合的根正文只交付一次。模块 TEST 取得所属 FSD 根、自身 TEST 判据、本模块的公开能力与调用契约、必要类型和测试文件现状。若公开契约在上一级 FSD 代表本模块的具体功能 chunk 中，只取对应契约。黑盒场景通过模块公开入口施加输入，验证返回值、错误和对外可观察的状态。仅用于执行前置的子模块 TEST 正文、测试代码、执行结果及内部实现均不作为父模块 TEST 的生成依据。单测取得完整所属 TDD、必要接口和 TEST 文件现状，并通过该 TDD 根绑定读取普通文件。inline/references 还原后的正文 `## Current tested artifact` 提供 `tested_file`、`state`、`sha256` 与 `bytes`，`loaded` 时随附完整当前代码，真实 `absent` 时保留路径，读取错误失败。`## Current target artifact` 及内存的 `target_state` 描述这次实际生成的文件。model 模式将同样的完整被测文件、目标文件及设计来源纳入 `model_input.text`，在 `Generation context` 来源内保存其身份、真实状态、摘要及字节数；按有序区间核对相应来源。仅用于反查父职责的祖先根只取 ID。测试交付同时提供该绑定文件的必需运行 ID 及整文件或分组选择。宿主只写本次 `target_file`。 |
| TEST 的运行与修订依据 | 写入普通 `/2` 的直接 TEST 且图中已有运行定义时，`Current TEST execution` 提供当前选择、必需运行项、准备和直接前置。生成来源元数据中的 `testReview` 给出测试类别、被测边界、覆盖对象和核对建议。inline/references 在还原后的 `# AIT source bundle` 元数据中读取，model 在 `Generation context` 来源中读取。用同次交付的原判据、现行测试文件和入口比对断言，替换已过时的断言、合并重复检查并保留独有场景。直接前置仅用于理解执行顺序。没有运行定义的历史 TEST 沿用原载体。 |

| 已批准制品退役 | 输入与返回规则 |
| --- | --- |
| 退役任务来源 | `generation.status.retirements` 列出版本中明确批准的退役义务，保留完整旧设计和旧制品映射。既有退役记录仍按原版本读取。普通 `tdd.create` 的稀疏 `decisions` 不能删除现行 chunk 或创建这种义务。 |
| 测试输入纠正 | `tdd.create` 受理后，`written.evolution.staged_deletions` 列出外层 TEST ID。成功确认本版 TDD 后，以该 ID 作为 `ownerChunkId` 并传 `artifactAction:"delete"`。交付从该 TEST 的原设计和绑定取得唯一删除目标，核对原始字节。保留的 `inputFile` 只作字节核对。 |
| 准备删除 | delivery.prepare保留原输入，新增显式artifactAction:"delete"重载，output仍默认memory。返回原载体字段加artifact_action:"delete"和before_artifact_sha256。旧TDD完整正文、上游/依赖及本轮删除依据一并交付；确认退役前态并保留必要原文件字节，不在prepare中删文件。 |
| 真实删除 | 宿主根据已确认删除决定，只删除交付指定target_file；随后generation.registerReceipt({generationToken,artifactAction:"delete"})。core核验该路径不存在、令牌前态与本轮退役决定一致，返回DeletionReceipt。不把文件不存在算出伪artifact_sha256；普通无artifactAction回执仍保留原GenerationReceipt。 |
| 返回与重复 | 删除prepare首次必须读到已知旧文件，unreadable或未经本任务已被删除应失败；重发prepare会失效旧token。删除receipt同token同缺失状态幂等；已删除的任务从 status 查询确认，不能再次prepare假装新任务。普通prepare对退役对象报ARTIFACT_ACTION_REQUIRED。 |
| 门禁与范围 | verifyReceipts与version.confirm同时核验写入和退役结果；残留旧文件报GENERATION_ARTIFACT_PRESENT，未准备就删除报GENERATION_ARTIFACT_MISSING，前态变化报GENERATION_ARTIFACT_CHANGED。删除的TEST不再要求运行，存续父模块TEST必须验证移除行为。 |
| CLI对应 | 既有codegen prepare/receipt新增可选 --artifact-action delete，分别映射同名Node字段；省略维持普通写入。verify和version confirm的公开输入不变。扩展只在v1 能力已声明时启用。 |

| 迁移退役的source选择 | 规则 |
| --- | --- |
| delete / write | 旧源独有TDD的retire决定将完整旧TDD文件及TEST、到原PRD的去重祖先/依赖、唯一原制品绑定物化进retiring；不会加入active图。delivery.prepare({tddRootId,artifactAction:"delete"})仅选该版本不可变旧绑定，write仅选active；同ID换父/换路径的old/current由角色分离，禁止双active owner。没有旧owner的制品不能无设计删除。 |
| 允许写集 | 有效 generation_token 绑定当前规格与唯一 target_file；宿主只修改该目标，登记回执时 core 读取真实字节并核跨调用来源。普通生成/回执不调用 Git，不要求消费者维护事务预期链。 |

| 来源状态 | 实际约束 |
| --- | --- |
| pending-origin | write和delete均拒绝，不签generation_token；先用明确originId逐文件处置。 |
| approved-retirement | 从当前版本选中真实已批准退役的唯一旧绑定，并完成 TDD 层确认后，显式artifactAction:"delete"取得完整旧TDD/TEST、原PRD链、依赖接口和类型；模型只能删除该唯一target_file。 |


| 输入/结果补充 | 完整规约 |
| --- | --- |
| input.artifactAction | 仅字面量 `"delete"` 可选；省略为普通 write，不能传 `"write"` 字段。 |
| 删除返回 | 公共共享 DeliveryMetadata 加 `artifact_action:"delete";before_artifact_sha256:string`；memory 另有 content/target_state，file 另有 bundle_path。删除版 version:string。 |
| 来源与范围错误 | pending-origin 未处置、未确认设计、不可读目标、缺旧字节或绑定均拒绝；不会用已登记 token 允许越唯一 target_file。普通生成/回执不调用 Git。 |

#### 交付并登记已批准的退役制品

在开版并处置该版待处理来源之后，成功执行 `tdd.confirm()`，再从 `generation.status({version})` 的 `retirements` 取得实际属主。本例演示具有 `tdd_root` 的退役分支，复用 `core.tdd.create` 中的 `result`。

```ts
import { createCoreApi } from "ait-core";
import type { DeletionMemory } from "ait-core";

export async function deleteApprovedTarget(
  version:string,tddRootId:string,remove:(delivery:DeletionMemory)=>Promise<void>,
){
  const core=createCoreApi();
  const delivery=result(await core.delivery.prepare({version,tddRootId,artifactAction:"delete"}));
  await remove(delivery); // 先核bytes/SHA并完整读content，只处理唯一target_file。
  return result(await core.generation.registerReceipt({generationToken:delivery.generation_token,artifactAction:"delete"}));
}
```

#### 删除纠正后的外层 TEST 并登记回执

`confirmed` 取同一版本 `core.tdd.confirm()` 的成功返回。`correction` 取上方 `correctTestInput` 返回的版本、批准路径和写入结果。`remove` 是宿主执行的文件操作，须先核对完整交付并读取旧测试设计，然后只删除返回的 `target_file`。

```ts
import { createHash } from "node:crypto";
import type { CoreApi, DeletionMemory, DeletionReceipt, EvolutionWrittenResult, LayerConfirmResult } from "ait-core";

export async function retireCorrectedTest(
  core: CoreApi,
  confirmed: LayerConfirmResult,
  correction: { version: string; inputFile: string; testFile: string; written: EvolutionWrittenResult },
  remove: (delivery: DeletionMemory) => Promise<void>,
): Promise<DeletionReceipt> {
  const { version, inputFile, testFile, written } = correction;
  const [ownerChunkId] = written.evolution.staged_deletions;
  if (confirmed.version !== version || confirmed.phase !== "tdd-confirm" ||
      written.evolution.staged_deletions.length !== 1 || ownerChunkId === undefined) {
    throw new Error("缺少本版 TDD 确认或唯一退役属主");
  }
  const prepared = await core.delivery.prepare({
    version: confirmed.version,
    ownerChunkId,
    artifactAction: "delete",
  });
  if (!prepared.ok) throw Object.assign(new Error(prepared.error), { code: prepared.code, details: prepared.details });
  const delivery = prepared.data;
  const bytes = Buffer.from(delivery.content, "utf8");
  if (delivery.version !== confirmed.version || delivery.owner_chunk_id !== ownerChunkId ||
      delivery.owner_kind !== "tdd-test" || delivery.target_file !== testFile || delivery.target_file === inputFile ||
      delivery.target_state !== "loaded" || bytes.length !== delivery.bytes ||
      createHash("sha256").update(bytes).digest("hex") !== delivery.sha256) {
    throw new Error("外层 TEST 删除交付的属主、目标或字节不符");
  }
  await remove(delivery);
  const registered = await core.generation.registerReceipt({
    generationToken: delivery.generation_token,
    artifactAction: "delete",
  });
  if (!registered.ok) throw Object.assign(new Error(registered.error), { code: registered.code, details: registered.details });
  const receipt = registered.data;
  if (receipt.version !== version || receipt.owner_chunk_id !== ownerChunkId || receipt.target_file !== testFile ||
      receipt.artifact_state !== "absent" || receipt.before_artifact_sha256 !== delivery.before_artifact_sha256) {
    throw new Error("外层 TEST 的删除回执与交付不符");
  }
  return receipt;
}
```

登记后核对 `core.generation.verifyReceipts({version})`，再用 `acceptance.show()` 查看当前 `required_runs` 及其执行清单，随后执行版本确认。最终确认同时核对保留文件的原路径和原始字节，以及外层 TEST 的有效删除回执。旧版的同名文件和回执仍按其所属版本读取。

#### 核验实际交付，再还原生成正文

本例用于 `spec-evolution/1` 项目，接在开版并成功执行 `tdd.confirm()` 之后。`version` 取 `version.create` 成功返回的活动版本，`tddRootId` 取该版 `generation.status({version}).data.items[].tdd_root`。本例复用 `readResult` 和 `core.fsd.create` 下的 `readTextRef`。内存交付直接将 `MemoryDelivery.content` 的 JSON 字符串编码为 UTF-8，文件交付直接读取文件字节。先按本次交付的 `bytes` 和 `sha256` 校验，再解析 JSON、还原正文并读取目标状态。`loaded` 表示正文末尾附有现行制品内容，空文件的内容也有效。`absent` 表示目标待新建。回执使用本次交付的 `generation_token`。

```ts
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { CoreApi, TextRef } from "ait-core";

function isTextRef(value: unknown): value is TextRef {
  return typeof value === "object" && value !== null &&
    "text_index" in value && typeof value.text_index === "number" &&
    "start_byte" in value && typeof value.start_byte === "number" &&
    "end_byte" in value && typeof value.end_byte === "number";
}

function readGenerationBody(bytes: Uint8Array): string {
  const data: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  if (typeof data !== "object" || data === null ||
      !("mode" in data) || data.mode !== "generation-content-references" ||
      !("texts" in data) || !Array.isArray(data.texts) ||
      !("content_refs" in data) || !Array.isArray(data.content_refs)) {
    throw new Error("交付缺少有效的正文引用结构");
  }
  const texts: unknown[] = data.texts;
  const refs: unknown[] = data.content_refs;
  if (!texts.every((item): item is string => typeof item === "string") ||
      !refs.every(isTextRef) || refs.length === 0) {
    throw new Error("交付缺少完整正文表或范围");
  }
  return refs.map(ref => readTextRef(texts, ref)).join("");
}

export async function prepareReferencedBundle(
  core: CoreApi, version: string, tddRootId: string, output: "memory" | "file",
) {
  const policy = readResult(await core.governance.getPolicy());
  if (policy.capabilities?.context_references !== 1) throw new Error("当前实现不支持引用交付");
  const input = { version, tddRootId, contentMode: "references" } as const;
  const delivery = output === "file"
    ? readResult(await core.delivery.prepare({ ...input, output: "file" }))
    : readResult(await core.delivery.prepare({ ...input, output: "memory" }));
  const encoded = "bundle_path" in delivery
    ? await readFile(delivery.bundle_path) : Buffer.from(delivery.content, "utf8");
  if (delivery.version !== version || delivery.tdd_root !== tddRootId ||
      encoded.byteLength !== delivery.bytes || createHash("sha256").update(encoded).digest("hex") !== delivery.sha256) {
    throw new Error("交付身份或原始字节不符");
  }
  const body = readGenerationBody(encoded);
  const section = /\n<!-- end-source:[a-f0-9]{64} -->\n\n\n## Current target artifact\n\n(\{\n(?:  [^\n]*\n)+\})\n/u;
  const metadata = section.exec(body)?.[1];
  if (metadata === undefined) throw new Error("交付缺少目标现状段");
  const target: unknown = JSON.parse(metadata);
  if (typeof target !== "object" || target === null ||
      !("target_file" in target) || target.target_file !== delivery.target_file ||
      !("state" in target) || (target.state !== "loaded" && target.state !== "absent")) {
    throw new Error("交付目标身份或状态不符");
  }
  if ("target_state" in delivery && delivery.target_state !== target.state) {
    throw new Error("内存结果与正文的目标状态不符");
  }
  return { delivery, body, targetState: target.state };
}
```

调用 `core.delivery.prepare({version,tddRootId})` 或显式传 `contentMode:"inline"` 时，`data.content` 直接提供完整生成正文。旧项目的内联正文仍使用 `target_state:` 行，内存结果也可读取 `data.target_state`。现行与旧式载体均按各自交付的 `bytes` 和 `sha256` 核验原始字节，再处理同次 `target_file`。

#### 生成同一 TDD 的普通文件、单测及其模块验收文件

在已初始化项目上调用本例，从 `version.create` 开始。宿主的 `prepareDesign` 依照下方完整流程确认 PRD 和 FSD、完成 TDD 分析与提交，返回真实普通根 ID，例如 `tdd.create` 的 `written.id`。本例随后确认该版 TDD，通过根的入向 `details` 边定位本层实现职责，从该职责的 `containingChunk` 取得所属 FSD 根，再按 `containingChunk` 找到两个 TEST。每个 TEST 的 `test_coverage` 给出被测对象和执行前置，`artifact_binding` 给出该 TEST 自己的文件。以下函数复用前文的 `readResult`。`generate` 是宿主的真实生成过程，须完整读取、核验交付，并仅修改该次 `target_file`。同一 TDD 的普通文件先生成，之后准备单测，以交付该实现的当前代码。模块验收根据所属模块的公开契约独立生成。

```ts
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import type { CoreApi, MemoryDelivery, Spec } from "ait-core";

function boundPath(node: Spec): string {
  const binding = node.metadata.artifact_binding;
  if (typeof binding !== "object" || binding === null ||
      !("owner" in binding) || binding.owner !== node.chunk_id ||
      !("target" in binding) || typeof binding.target !== "string") {
    throw new Error("缺少该属主的唯一文件绑定");
  }
  return binding.target;
}

function checkDelivery(delivery: MemoryDelivery, version: string, target: string): void {
  const bytes = Buffer.from(delivery.content, "utf8");
  if (delivery.version !== version || delivery.target_file !== target ||
      delivery.target_state === "unreadable" || bytes.byteLength !== delivery.bytes ||
      createHash("sha256").update(bytes).digest("hex") !== delivery.sha256) {
    throw new Error("交付版本、目标、可读性或字节校验失败");
  }
}

export async function generateFileAndTests(
  core: CoreApi, requestedVersion: string,
  prepareDesign: (core: CoreApi, version: string) => Promise<string>,
  generate: (delivery: MemoryDelivery) => Promise<void>,
) {
  const policy = readResult(await core.governance.getPolicy());
  if (policy.capabilities?.direct_test_artifacts !== 1) throw new Error("当前实现需要支持直接 TEST");
  const opened = readResult(await core.version.create({ version: requestedVersion }));
  const { version } = opened;
  if (opened.graph_schema !== "ait-specgraph/2") throw new Error("本例需要 /2 工作图");
  const tddRootId = await prepareDesign(core, version);
  const confirmed = readResult(await core.tdd.confirm());
  if (confirmed.version !== version) throw new Error("TDD 确认与本次开版不匹配");
  const view = readResult(await core.graph.export({ version }));
  const root = view.specs.find(node => node.chunk_id === tddRootId &&
    node.type === "tdd" && node.metadata.role === "root" && node.metadata.containingChunk === null);
  if (root === undefined) throw new Error("缺少该版本的普通 TDD 根");
  const responsibility = view.specs.find(node => node.type === "fsd" &&
    view.edges.some(edge => edge.rel === "details" && edge.src === node.uri && edge.dst === root.uri));
  const moduleRoot = responsibility?.metadata.containingChunk;
  if (typeof moduleRoot !== "string") throw new Error("缺少拥有该本层实现职责的 FSD 根");
  const unit = view.specs.find(node => node.type === "tdd" && node.metadata.role === "test" &&
    node.metadata.containingChunk === root.chunk_id);
  const moduleTest = view.specs.find(node => node.type === "fsd" && node.metadata.role === "test" &&
    node.metadata.containingChunk === moduleRoot);
  if (unit === undefined || moduleTest === undefined) throw new Error("缺少实际 TEST 属主");
  const filePath = boundPath(root);
  const unitPath = boundPath(unit);
  const modulePath = boundPath(moduleTest);
  if (new Set([filePath, unitPath, modulePath]).size !== 3) throw new Error("三个目标须各自唯一");

  const rootDelivery = readResult(await core.delivery.prepare({ version, tddRootId: root.chunk_id }));
  checkDelivery(rootDelivery, version, filePath);
  if (rootDelivery.owner_kind !== "tdd-root" || rootDelivery.owner_chunk_id !== root.chunk_id ||
      rootDelivery.owner_file !== root.file) throw new Error("普通文件交付属主与所选图不一致");
  await generate(rootDelivery);
  const rootReceipt = readResult(await core.generation.registerReceipt({
    generationToken: rootDelivery.generation_token,
  }));
  const confirmedRoot: string = rootReceipt.tdd_root;
  if (confirmedRoot !== root.chunk_id || rootReceipt.owner_kind !== "tdd-root" ||
      rootReceipt.owner_chunk_id !== root.chunk_id || rootReceipt.version !== version ||
      rootReceipt.target_file !== filePath) throw new Error("普通文件回执与交付不匹配");

  for (const [test, ownerKind, target] of [[unit, "tdd-test", unitPath], [moduleTest, "fsd-test", modulePath]] as const) {
    const coverage = test.metadata.test_coverage;
    if (typeof coverage !== "object" || coverage === null ||
        !("test" in coverage) || coverage.test !== test.chunk_id ||
        !("kind" in coverage) || coverage.kind !== (ownerKind === "tdd-test" ? "unit" : "module")) {
      throw new Error("缺少该 TEST 在所选图中的覆盖记录");
    }
    const delivery = readResult(await core.delivery.prepare({ version, ownerChunkId: test.chunk_id }));
    checkDelivery(delivery, version, target);
    if (delivery.owner_kind !== ownerKind || delivery.owner_chunk_id !== test.chunk_id ||
        delivery.owner_file !== test.file || delivery.tdd_root !== undefined) {
      throw new Error("TEST 交付属主与所选图不一致");
    }
    await generate(delivery);
    const token: string = delivery.generation_token;
    const receipt = readResult(await core.generation.registerReceipt({ generationToken: token }));
    if (receipt.owner_kind !== ownerKind || receipt.owner_chunk_id !== test.chunk_id ||
        receipt.version !== version || receipt.target_file !== target) throw new Error("TEST 回执与交付不匹配");
  }
  return readResult(await core.generation.verifyReceipts({ version }));
}
```

`rootDelivery.generation_token` 原样传入回执时保留 TypeScript 的根类型。作为普通 `string` 持有的令牌仍可直接登记，成功后用 `owner_kind` 或真实 `tdd_root` 区分返回分支。以上调用按三个身份分别产生回执。`verifyReceipts` 检查整版，任何其他文件的发现仍会返回。先处理 `findings` 并检查 `passed`，再进入验收。

### `core.acceptance.set`

| 项目 | 规约 |
| --- | --- |
| 调用签名 | `core.acceptance.set(input:AcceptanceSetInput):R<AcceptanceConfigResult>`。 |
| 参数与默认 | 按图执行传 `{runner}`。旧显式模式传 `{command,plan?}`。两个分支互斥。`runner.protocol` 必须为 `"ait-test-runner/1"`。显式模式的 `command` 是非空默认 shell 命令，`plan` 包含 `protocol:"spec-evolution/1"`、`version:string` 和非空 `runs:AcceptanceRun[]`。`plan.version` 可用 `"current"` 绑定唯一活动版本，或传该活动版本的实际 ID。 |
| 项目配置 | 当前活动版本使用 `ait-specgraph/2` 时，可用 `runner` 分支。项目运行定义保存在共享配置的 `acceptance_runner`，作用于后续版本。可在首次开版后、绑定尚未齐全时先设置运行器，结果仍报告当前缺项。保存后，活动版本的运行清单从有效图及配置派生。`set` 不执行 TEST、生成通过记录或写入逐版计划文件。启用共享运行器的当前 /2 图会拒绝另行登记显式计划。 |
| `runner.file` | `string[]`，项目配置必填，首项为工具名。一个 TEST 只有一项且选择整文件时，使用 `file`，以独立参数传入 `{file}`。单个分组使用 `group`。 |
| `runner.session` | `string[]`，可选。有效图给同一 TEST 属主定义了多个必需项时必须配置，包含分组还须配置 `list`。每次调用有需执行的项时，为该属主及绑定文件启动一次共享进程。即使补验只剩一项，仍用 `session`。启动命令以独立参数传入 `{file}`，禁止 `{group}`、`{groupPattern}` 和 `{runId}`。 |
| `runner.group` / `runner.list` | 均为可选 `string[]`。一个 TEST 只有一个分组项时用 `group` 执行，传独立的 `{file}` 和 `{group}` 或 `{groupPattern}`。只要存在分组项，签收均通过 `list` 按绑定文件枚举用例，传独立的 `{file}`，禁用组和运行项占位。多项 TEST 的分组执行走 `session`，无需 `group`。 |
| `runner.prepare` | `Record<string,string[]>`，省略时没有准备项。每个名称对应独立工具参数数组。名称以字母或数字开头，其后只用字母、数字、下划线或连字符。图中的 `execution.prepare` 引用名称。多个消费者引用同一准备时，其展开后的命令须一致。 |
| `runner.timeoutMs` | 可省略，默认 `600000` 毫秒，取 `1..2147483647` 的整数。作为运行项缺省超时，也是组枚举与准备命令的超时。 |
| 旧计划版本及 run | `plan.version` 用 `"current"` 在登记时绑定唯一活动版本，也可传该活动版本的实际版本号。`id` 取 `required_runs[].id`，1 至 128 个字母、数字、下划线或连字符。`testChunkId` 取同项 `test_chunk`。`after?:string[]` 缺省 `[]`，追加合法前置。`timeoutMs?:number` 默认 `600000`，取上述整数范围。 |
| run.command | `string`，旧显式模式可省略。提供时以 shell 执行，与 `argv` 互斥。两者均省略时使用顶层 `command`。 |
| run.argv | `string[]`，旧显式模式可省略，提供时非空。首项本机可解析的工具名，其余字符串逐项原样传递，工作目录固定为项目根。与 `command` 互斥。旧图保留 `test_tdd_root`，直接 TEST 图按 `test_chunk` 的制品绑定识别测试文件。 |
| 返回分支 | `AcceptanceConfigResult`。`command` 为有效旧式命令或 `null`。活动受管版有 `layered`，其 `version` 为真实版本。清单可取得时，`plan` 返回当版运行命令与计划前置，`layered.plan.version` 为实际版本号。缺项可使 `plan` 和 `plan_fingerprint` 为 `null`，`required_runs` 仍列实际运行项。历史显式计划保留已登记的格式、参数和版本。 |
| 错误 | 输入分支混用、非法形状及同一旧运行项同时传 `command` 和 `argv` 为 `USAGE_ERROR`。项目运行器分支需要唯一活动的直接 TEST 版本。无活动版本为 `NO_ACTIVE_VERSION`，多活动为 `ACTIVE_VERSION_CONFLICT`。模板非法、工具无法解析、旧计划版本不符或依赖错误按 `ACCEPTANCE_PLAN_INVALID` 等实际诊断报告。缺运行入口、列举或命名准备时，`layered` 显示当前覆盖缺项。`acceptance.run` 或最终确认返回 `ACCEPTANCE_PLAN_REQUIRED` 时，从 `details.issues` 中的 `ACCEPTANCE_RUN_NOT_CONFIGURED` 定位 TEST、绑定文件、运行项与所缺入口。另有 `CONFIG_UNREADABLE`、`ACCEPTANCE_PLAN_STALE` 及实际读取或写入错误。 |
| Node 用法 | `await core.acceptance.set({runner})` 或 `await core.acceptance.set({command,plan})`。先读取 `ok`，成功后用 `data.layered` 核对当前图入口及清单。 |
| CLI 调用 | `ait acceptance set --runner-file <UTF-8 JSON>`，JSON 是 `runner` 对象本身。旧显式用法为 `ait acceptance set <command> [--plan-file <UTF-8 JSON>]`。两种用法互斥。 |

项目运行器与旧 `argv` 均以非空数组表示工具及逐项参数。拒绝作为首项的绝对或相对程序路径。旧显式 shell 命令以另一平台的绝对程序路径开头时也会被拒绝。首项必须为本机可解析、无路径、无空白和无前导 `-` 的工具名，例如 `node`。参数按原样传入。相对路径以 client 绑定的宿主项目根为准。含空格、Unicode 或 shell 特殊字符的单项参数保留原边界。项目运行器只替换完整参数 `{file}`、`{group}`、`{groupPattern}` 和 `{runId}`。`{groupPattern}` 生成对组名转义并按空白边界匹配的正则。选择的命令须能取得其占位参数的实际值。`argv` 及项目运行器都直接启动工具。

省略 `session` 的旧项目运行器配置仍可读取和登记，并继续执行单项整文件或单项分组。新增多项 TEST 时须提供 `session`，缺少能力会阻止该清单的执行。`acceptance.show()` 的 `layered.required_runs`、`uncovered_runs` 和 `plan` 可核对对象和覆盖。`{command,plan?}` 是旧显式配置分支，按其原命令和计划运行。启用按图执行的当前 /2 版本拒绝另行登记显式计划，已合入版仍按其原模式查询。

#### 绑定整文件与分组运行项

先开版并调用 `core.acceptance.set({runner})`。在每份 FSD 或 TDD 的 `apply` 中，将自己的 TEST 文件写入 `evolution.graph.artifacts.set`，运行项写入 `evolution.graph.tests.set`，与同一次讨论的原令牌一起提交。根模块在自己的 `child_tests`、`unit_targets` 登记实际直接覆盖。下面是分别放入相应 FSD、TDD 首次提交的数据。示例 FSD 在提交时已有一个直属实现职责，尚未建立该职责的 TDD，因此 `unit_targets` 暂为空。TDD 的单测按实际 `details` 归属纳入模块覆盖。后续提交从当版有效图取得已存在的 `child_tests` 和 `unit_targets`。ID、被测对象与文件须是当前项目定义的实际值。

~~~ts
import type { ArtifactInput, TestBinding } from "ait-core";

const unitTestId = "[TDD]-orders:TEST";
const moduleTestId = "[FSD]-orders:TEST";
const unitArtifact: ArtifactInput = {
  owner_chunk: unitTestId, target_file: "tests/订单 单测.test.ts",
};
const unitTest: TestBinding = {
  test_chunk: unitTestId, kind: "unit", subjects: ["[TDD]-orders"],
  child_tests: [], unit_targets: [], test_tdd_roots: [],
  runs: [{ id: "orders-unit", scenario_chunk: null, execution: { select: "file" } }],
};
const moduleArtifact: ArtifactInput = {
  owner_chunk: moduleTestId, target_file: "tests/订单 验收.test.ts",
};
const moduleTest: TestBinding = {
  test_chunk: moduleTestId, kind: "module", subjects: ["[FSD]-orders:orders"],
  child_tests: [], unit_targets: [], test_tdd_roots: [],
  runs: [
    { id: "orders-read", scenario_chunk: null,
      execution: { select: { group: "orders-read" }, prepare: ["fixtures"] } },
    { id: "orders-write", scenario_chunk: null,
      execution: { select: { group: "orders-write" },
        after: [{ test: moduleTestId, run: "orders-read" }], prepare: ["fixtures"], timeoutMs: 90000 } },
  ],
};
~~~

同一 TEST 的两个分组各有运行 ID、选择、前置、超时和实际结果。图有多个必需项时，每次调用按 TEST 属主及绑定文件只启动一次 `session`，相同命令的其他属主仍各自启动。共享入口须复用同一个测试工具，不能为每个 `run` 重新启动一次测试工具。两个分组的列举使用 `list`，仅在使用单项分组的 TEST 时才需要 `group`。`after` 与 `prepare` 可省略，缺省 `[]`。`after` 每条同时给真实已登记 TEST 属主和运行 ID，禁止错误归属、重复、自指或成环。这样的图提案在写入前整批拒绝。`timeoutMs` 省略取 `runner.timeoutMs`（未配置默认 600000 毫秒），显式接受 1..2147483647 毫秒。AIT 合并图推导的直属单测、直接子模块前置和显式前置。必需准备及前置项实际通过且保存后才可调度本项。

以下 JSON 以本仓库的 Vitest 适配器为例。需要从仓库根运行，并具有仓库的 `vitest.config.ts` 和锁定的开发依赖（Vitest 与 vite-node 均为 2.1.9）。`--ait-session` 由本仓库的 `vitest.config.ts` 脚本处理，Vitest CLI 的 `run` 和 `list` 仍用于一次性执行和列举。其他项目需提供具备下述协议的适配入口，并把 `session` 指向该入口。上面的 orders 绑定还需要项目提供对应的两个测试文件、实际组以及准备脚本，`示例 数据/输入 & 输出.json` 作为一个字面参数传给该脚本。通过 `core.acceptance.set({runner})` 传入同形对象，或另存为 `test-runner.json` 后运行 `ait acceptance set --runner-file test-runner.json`。

~~~json
{
  "protocol": "ait-test-runner/1",
  "file": ["node", "node_modules/vitest/vitest.mjs", "run", "{file}"],
  "group": ["node", "node_modules/vitest/vitest.mjs", "run", "{file}", "-t", "{groupPattern}"],
  "list": ["node", "node_modules/vitest/vitest.mjs", "list", "{file}", "--json"],
  "session": ["node", "node_modules/vite-node/vite-node.mjs", "--script", "vitest.config.ts", "--ait-session", "{file}"],
  "prepare": { "fixtures": ["node", "scripts/prepare test fixtures.mjs", "示例 数据/输入 & 输出.json"] },
  "timeoutMs": 120000
}
~~~

签收分组 TEST 时，`list` 可使用 Vitest 的 `list <file> --json`，其用例包含 `name` 和 `file`。项目脚本也可在标准输出返回 `{"groups":[{"id":"orders-read","cases":["returns existing orders"]},{"id":"orders-write","cases":["stores a new order"]}]}`。返回应覆盖全部声明的组，各组身份唯一且至少有一个实际用例。只有整文件选择同时覆盖该文件时，才允许列表中有未分配给已声明组的用例。列举结果须能稳定重建。错绑、空组、漏选、歧义、列举失败或缺少入口会使签收返回 `GENERATION_INVALID`。诊断读取和修订方式见 `core.generation.registerReceipt`。

#### 共用入口的逐行协议

`session` 使用 UTF-8 逐行 JSON，每一行是一个完整对象，以换行符结束。AIT 向工具的标准输入发送 `run` 和 `cancel`。工具通过标准输出返回 `started` 和 `result`。各类消息只使用表中的字段。普通日志和诊断写标准错误。

| 消息 | 必填字段与校验 |
| --- | --- |
| AIT → 工具 `run` | `type:"run"`、`id:string`、`testChunkId:string`、`file:string`、`select:"file" \| {group:string}`、`timeoutMs:number`。`id` 是本轮运行项 ID，`testChunkId` 是实际 TEST 属主，`file` 是从项目根定位的绑定路径，与启动参数对应。`select` 指明整文件或准确的非空组名，`timeoutMs` 是本项的毫秒超时，取 1..2147483647 的整数。AIT 仅发送满足前置且已取得名额的就绪项。 |
| 工具 → AIT `started` | `type:"started"`、`id:string`、`select:"file" \| {group:string}`。工具实际开始本项时发送一次，回传请求中的 `id` 和 `select`。 |
| 工具 → AIT `result` | `type:"result"`、`id:string`、`select:"file" \| {group:string}`、`status:"passed" \| "failed" \| "skipped"`、`exitCode:number \| null`、`signal:string \| null`、`count:number`、`reason:string \| null`。`id` 和 `select` 与请求相同，`exitCode` 是本项真实的安全整数状态或 `null`，`signal` 是非空信号名或 `null`，`count` 是实际执行用例数，取非负安全整数，`reason` 是本项原因或 `null`。 |
| AIT → 工具 `cancel` | `type:"cancel"`、`id:string`。只中止这个 ID 对应的执行，完成该项的资源收尾后将终态报告给 AIT。 |

同项先发一次 `started`，再发唯一的 `result`。不同项的消息可交错。`result` 在该项实际收尾后发送，通过要求所有选中用例和钩子均已完成、`status:"passed"`、`count > 0`、`exitCode:0`、`signal:null`、`reason:null`。首次开始有独立的等待期限，从各项实际 `started` 分别计运行超时。超时或无效开始会触发 `cancel`，其他已受理项可继续。若工具未完成取消并收尾，该会话停止接收新项，待其他正在执行的项收尾后回收。

缺失、损坏、未按行结束、未开始即返回、重复或冲突的报告，以及错 ID、错选组、零用例、跳过和非零状态，均无法为对应项证明通过。已开始但无可靠终态的项记录为 `failed`，未能实际开始的项记录为 `not_run`。合法的跳过终态可记为 `skipped`。进程意外退出时，已独立核实并保存的结果仍按其各自证据解释。共享进程的退出码不能代替分项状态。AIT 收齐本次所属项或判明受阻后关闭标准输入，工具释放资源并退出。每项取得可靠结论后立即保存，依赖项只有在前置实际通过且已保存后才能放行。同轮重启后，仅向该属主的共享入口派发缺失或需要补验的项。

#### 用仓库适配器执行两项真实测试

在本仓库根保存下例为 `verify-ait-session.mjs` 并运行 `node verify-ait-session.mjs`。它向同一个适配器进程发送两条真实运行指令，分别选中 `tests/baseline-summary.unit.test.ts` 现有的 `baseline_summary` 和 `baseline_stats`。两项彼此独立，输入用测试程序的实际分组。这里直接演示协议，`testChunkId` 用示例身份。由 AIT 调用时以当前图的真实 TEST 属主和运行 ID 为准。

~~~js
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";

const file = "tests/baseline-summary.unit.test.ts";
const requests = ["baseline_summary", "baseline_stats"].map(group => ({
  type: "run",
  id: group,
  testChunkId: "[TDD]-baseline_summary:TEST",
  file,
  select: { group },
  timeoutMs: 120_000,
}));
const tool = spawnSync(process.execPath, [
  "node_modules/vite-node/vite-node.mjs", "--script", "vitest.config.ts", "--ait-session", file,
], {
  input: requests.map(message => JSON.stringify(message) + "\n").join(""),
  encoding: "utf8",
  stdio: ["pipe", "pipe", "inherit"],
  timeout: 180_000,
});
if (tool.error) throw tool.error;
assert.equal(tool.status, 0);
const reports = tool.stdout.trim().split("\n").map(line => JSON.parse(line));
assert.equal(reports.length, requests.length * 2);
for (const request of requests) {
  const [started, result, extra] = reports.filter(report => report.id === request.id);
  assert.deepEqual(started, { type: "started", id: request.id, select: request.select });
  assert.equal(extra, undefined);
  assert.equal(result?.type, "result");
  assert.deepEqual(result.select, request.select);
  assert.equal(result.status, "passed", result.reason ?? request.id);
  assert.ok(Number.isSafeInteger(result.count) && result.count > 0);
  assert.equal(result.exitCode, 0);
  assert.equal(result.signal, null);
  assert.equal(result.reason, null);
}
~~~

完成各层确认、各制品生成及签收后，先用 `acceptance.show()` 读取当前图运行项，再用 `version.confirm({version})` 进入首次最终确认。检查 `acceptance.layered.evidence` 每项真实执行、全项通过及 `complete`，随后 `version.merge({version})`。接手已发布项目时，从目标宿主项目根调用 `project.clone({docsUrl})`，其中 `docsUrl` 取实际网络地址或相对于该宿主根的路径。用返回的 `directory` 与 `wrapper` 在同一宿主根开下一版并逐层推进。共享项目运行定义可继续使用，本机须提供定义引用的工具和项目输入。历史结果用 `version.inspect({version:previousVersion})` 查询。

下列调用可在同一项目工作区执行。初次开版后的配置和绑定按上一段完成，`version` 使用本轮实际开放版本的 ID。它根据最终确认的真实失败分支返回可核对的状态，修正环境后可再次调用，已经进行的有效轮次由 AIT 识别。

~~~ts
import { createCoreApi } from "ait-core";
import type { AcceptanceSetInput, CoreApi } from "ait-core";

export async function configureProjectRunner(core: CoreApi, runner: NonNullable<AcceptanceSetInput["runner"]>) {
  return readResult(await core.acceptance.set({ runner }));
}

export async function confirmConfiguredVersion(version: string) {
  const core = createCoreApi();
  const view = readResult(await core.acceptance.show());
  if (view.layered === undefined || view.layered.version !== version || view.layered.plan === null) {
    return { stage: "configuration" as const, view };
  }
  const confirmed = await core.version.confirm({ version });
  if (!confirmed.ok) {
    const current = readResult(await core.version.inspect({ version }));
    return { stage: "confirmation" as const, failure: confirmed, current };
  }
  const { acceptance } = confirmed.data;
  const layered = acceptance.layered;
  if (!acceptance.passed || !layered?.complete ||
      layered.uncovered_runs.length !== 0 || !layered.required_runs.every(run => layered.evidence.some(entry =>
        entry.run_id === run.id && entry.test_chunk === run.test_chunk && entry.status === "passed" &&
        entry.exit_code === 0 && entry.signal === null && entry.started_at !== null &&
        entry.finished_at !== null))) throw new Error("缺少实际 TEST 通过证据");
  const merged = readResult(await core.version.merge({ version }));
  return { stage: "merged" as const, confirmed: confirmed.data, merged };
}
~~~

此示例复用前文的 `readResult`。失败后先查 `current.acceptance` 和 `current.confirmation.state`。确认轮尚未结束时，可在同一项目根重启进程，再用相同版本执行 `confirmConfiguredVersion(version)`。核对保留的通过项及其原 `evidence_id`、`started_at` 和 `finished_at`。如果所有必需项都已有有效通过，但正式确认尚未成功，示例仍检查整轮证据并要求确认成功后才合入。此时 `confirmed.acceptance` 可以报告 `ran:false`、`exitCode:null`。

#### 旧显式计划的跨平台接手

先在原机器完成 `version.confirm`、`version.merge` 和已配置的双仓发布。接手者在另一台 Windows、Linux 或 macOS 机器的空目录中创建 client，通过 `core.project.clone({docsUrl})` 获取文档基线和绑定的宿主仓。`docsUrl` 用实际网络地址，或从该空目录定位的相对地址，例如 `../共享 仓库/文档.git`。成功结果中的 `directory` 是本机项目根，`wrapper` 是本机 CLI 入口的绝对路径。需要使用 CLI 时，从 `directory` 调用返回的入口。依赖和 TEST 所需工具由接手机器按项目要求准备。交接依据是已合入的文档标签和绑定的代码提交，本轮未合入的工作态和机器专用 TEST 配置留在原机器。

接手后，可用 `core.version.inspect({version:previousVersion})` 核对已合入版本的文档和代码绑定。调用 `core.version.create({version:nextVersion})` 并检查 `data.based_on` 是所接手的版本。新一轮从 PRD 讨论开始，按本页完整流程完成 FSD、TDD、必要的生成和回执。历史计划和结果可继续查询，新版本用当前机器登记并实际执行自己的计划。

旧显式模式仍接受下面的 `plan` JSON 模板。项目需有对应脚本和运行项，登记前从 `core.acceptance.show().data.layered.required_runs` 核对实际 `id` 和 `test_chunk` 并覆盖全部必需项。示例中 `示例 数据/输入 & 输出.json` 是传给脚本的单个字面参数。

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

用 `core.acceptance.set({command, plan})` 登记这一模板，其中 `command` 是项目配置的默认 shell 命令。若从本机 wrapper 使用 CLI，把 JSON 保存为项目根的 `acceptance-plan.json`。在 Windows 的 PowerShell 中，`$wrapper` 取克隆结果中的 `wrapper`，执行 `& $wrapper acceptance set "node --test" --plan-file acceptance-plan.json`。在 Linux 或 macOS 的 shell 中，`wrapper` 取该机返回的路径，执行 `"$wrapper" acceptance set "node --test" --plan-file acceptance-plan.json`。以登记结果的 `data.layered.plan.version` 核对当前实际版本，再运行 `core.version.confirm({version:nextVersion})`。读取真实 `acceptance.layered.evidence` 确认全部必需项通过后，调用 `core.version.merge({version:nextVersion})`。

### `core.acceptance.show`

| 项目 | 规约 |
| --- | --- |
| 调用签名 | `core.acceptance.show():R<AcceptanceConfigResult>`。 |
| 参数与默认 | 无参数。 |
| 返回分支 | `command:string\|null` 是本地覆盖共享后的有效命令。活动新格式追加 `layered:AcceptanceStatus`，未配置仍提供 `required_targets`、`required_runs`、`uncovered_runs`。在项目运行器模式下，AIT 以当版有效图和项目配置组成 `layered.plan`，清单不完整时可为 `null`。显式模式显示该版的已登记计划。无 v1 活动版本时可省略 `layered`。通过 `version.inspect({version})` 读取已合入版本的原清单与结果，按当时的版本、命令和执行环境解释。 |
| 必需项 | `layered.required_runs` 各项含 `id`、`test_chunk` 和可空的 `scenario_chunk`。/1 还返回原测试 TDD 的 `test_tdd_root`。/2 的图运行模式按实际来源提供可选 `file` 和 `execution`，可用于查文件、整文件或组选择、直接前置、准备及超时。清单中 `plan.runs[].after` 使用合并后的前置 run ID。`uncovered_runs` 与 `uncovered_targets` 指出缺当前有效通过的真实对象，包括缺运行入口、准备定义或执行证据的项。 |
| 前置与副作用 | 只读，只查询当前工作版和有效配置。不会启动 TEST 或准备命令，也不会枚举测试组或写入计划及执行记录。 |
| 错误 | `CONFIG_UNREADABLE` 或来源/存储错误，不降级为空状态。 |
| Node 用法 | `const configuration=await core.acceptance.show();`。 |
| CLI 调用 | `ait acceptance show`。 |

### `core.acceptance.run`

| 项目 | 规约 |
| --- | --- |
| 调用签名 | `core.acceptance.run():R<AcceptanceResult>`。 |
| 参数与默认 | 无参数。项目运行器模式从当版有效图与共享配置组成清单。只有一个整文件项时用 `file`，只有一个分组项时用 `group`，一个 TEST 有多个必需项时用 `session`。分组均需 `list`。兼容模式使用已登记的显式计划或旧式命令。工作目录固定为 client 绑定的项目根。 |
| 返回分支 | `ran:boolean;passed:boolean;exitCode:number\|null;layered?:AcceptanceStatus`。legacy 未配置保留 `{ran:false,passed:true,exitCode:null}`，不能当已测试；新格式未配置/缺run/skip/失败不能 complete=true。 |
| 前置与副作用 | 新格式须有活动版本、有效计划及实际实现与测试制品。独立验收的新轮覆盖整份计划，按计划顺序调度已满足依赖的项。模块等待本轮全部直属普通 TDD 必需单测和全部直接子模块必需验收均已通过并保存后，运行自己的脚本。有前置失败时，父模块为 `not_run` 并记录原因。产品和测试代码未变时，从同一入口继续未完成的一轮，保留仍有效且已保存的通过项，补验失败、超时、未启动、未完成和未成功保存的项，再运行由此解锁的后继。TEST 和准备命令可能改文件。 |
| 准备与保存 | 按实际需要共享同名准备，只有消费者等待准备成功并保存。续验核对原准备记录和实际产物，只为仍需运行的消费者重做无法核实的准备。准备失败会阻断这些消费者和依赖后继，独立分支继续。每个 TEST 取得可靠结论后立即逐项保存，直接后继必须等前置的通过结果成功保存。 |
| 错误 | 新格式无活动版本报 `NO_ACTIVE_VERSION`，有活动版本但清单不可构成报 `ACCEPTANCE_PLAN_REQUIRED`，通过 `details.issues` 核对 TEST、绑定文件、运行项和缺少的入口或准备名称。另有 `ACCEPTANCE_PLAN_STALE`、`ACCEPTANCE_PLAN_INVALID`、`CONFIG_UNREADABLE` 及启动/存储错误。超时、缺失或无效分项报告、进程非零等执行问题通常见于成功信封中的逐项证据，核对该项 `status`、`reason`、退出码和信号。 |
| Node 用法 | `const tested=await core.acceptance.run();`。外层成功后用 `data.passed`、`data.layered?.complete` 与本轮逐项证据判断新格式独立验收，用 `data.ran` 判断本次调用是否有 TEST 实际开始，用 `data.exitCode` 读取按计划顺序汇总的分项退出码。 |
| CLI 调用 | `ait acceptance run`。 |

| 结果判定 | 规约 |
| --- | --- |
| 逐项证据 | `TestEvidence` 包含 `evidence_id`、`plan_id`、`test_chunk`、`run_id`、状态、指纹、退出码、信号、原因、起止时间及 `log_ref:string\|null`。`layered.evidence` 按计划顺序返回。同轮补验保留仍有效的通过项及其原 `run_id`、`evidence_id`、`started_at`、`finished_at` 和执行结果，新执行项取得自己的新证据。新证据的 `log_ref` 为 `null`。标准输出和标准错误仅供当次观察。历史证据保留原日志引用，读取记录无需访问旧机器的日志。 |
| 不完整 | 前置失败使后继 `not_run` 并说明原因。未取得或未保存可靠结论的项仍待补验。来源或制品变化可使证据 `stale`。`failed`、`skipped`、`not_run`、`stale` 及缺失记录均不能计为通过。 |
| 总体 | `ran` 表示本次调用有 TEST 实际开始。在 `session` 模式以有效 `started` 识别每个实际开始的项。`exitCode` 按计划顺序取本次实际启动项中的首个非零码，否则取按计划顺序的最后一个实际启动项的退出码。共享进程内使用各项自己的退出码。未启动 TEST 时为 `ran:false`、`exitCode:null`。整轮通过须以 `passed:true`、`layered.complete:true` 和每个必需项已保存且仍有效的实际通过为依据。 |
| 后续 | 独立验收成功后主动重验、产品或测试代码改变、新开版本均进入全量新轮。重启后用同一入口继续未完成的独立验收轮次。响应丢失时先等待已启动工作结束，再用 `acceptance.show()` 或 `version.inspect({version})` 看实际证据。`version.confirm` 使用独立的终审轮次，`acceptance.run()` 的通过记录不计入终审。 |

### `core.generation.registerReceipt`

| 项目 | 规约 |
| --- | --- |
| 调用签名 | `core.generation.registerReceipt(input: GenerationReceiptInput & { generationToken: TddRootGenerationToken; artifactAction: "delete"; }): R<DeletionReceipt & { tdd_root: string }>`<br>`core.generation.registerReceipt(input: GenerationReceiptInput & { generationToken: TddRootGenerationToken; artifactAction?: never; }): R<GenerationReceipt & { tdd_root: string }>`<br>`core.generation.registerReceipt(input: GenerationReceiptInput & { generationToken: TddRootGenerationToken; }): R<(GenerationReceipt \| DeletionReceipt) & { tdd_root: string }>`<br>`core.generation.registerReceipt(input: GenerationReceiptInput & { artifactAction: "delete" }): R<DeletionReceipt>`<br>`core.generation.registerReceipt(input: GenerationReceiptInput & { artifactAction?: never }): R<GenerationReceipt>`<br>`core.generation.registerReceipt(input: GenerationReceiptInput): R<GenerationReceipt \| DeletionReceipt>` |
| 调用与缺省语义 | `generationToken:string` 必填，取当前活动版本 `delivery.prepare` 的 `generation_token`。省略 `artifactAction` 登记普通写入，已批准退役传 `"delete"`，动作须与准备交付一致。版本、真实属主和目标来自令牌对应的交付。 |
| 返回语义 | 按有效令牌读取目标实际字节，由 core 计算制品 SHA-256 并登记 |
| TypeScript 结果 | 显式 TDD 根交付的 generation_token 原样传入时，成功回执的 tdd_root 为 string。反序列化后声明为 string 的令牌使用通用联合。登记所需运行时字段仍为 generationToken 及适用的退役动作，真实属主由 AIT 查询。 |
| 错误、前置条件与副作用 | 参数形状不符返回 `USAGE_ERROR`。有效输入先核对本项目唯一活动版本及本版 TDD 确认，无活动版本返回 `NO_ACTIVE_VERSION`，多个活动版本返回 `ACTIVE_VERSION_CONFLICT`，本版 TDD 未有效确认返回 `TDD_NOT_CONFIRMED`。版本或阶段拒绝时，读取生成正文与写入回执均为零。通过后只接受该版有效交付的令牌。无法识别或已失效的令牌分别按 `GENERATION_TOKEN_INVALID` 或 `GENERATION_TOKEN_STALE` 诊断。基线和历史交付的令牌不能登记本版回执。有效令牌的后续检查包括 `GENERATION_SPEC_CHANGED`、`GENERATION_ARTIFACT_MISSING`、`GENERATION_ARTIFACT_UNREADABLE`、`GENERATION_ARTIFACT_CHANGED`。 |
| Node 用法 | `await core.generation.registerReceipt({generationToken:delivery.generation_token})`；实际 ID/版本/令牌取本轮公开来源，先判断结果信封。 |
| CLI 调用 | `ait codegen receipt --generation-token <token>` |

| 输入字段 | 类型 | 必填性 | 默认值及说明 |
| --- | --- | --- | --- |
| input.generationToken | `string` | 必填 | 当前活动版本有效交付返回的 `generation_token`，原样传递。 |
| 属主输入 | 无额外 ID 参数 | Node 与 CLI 相同 | 从准备交付返回的令牌确定属主、目标与操作。 |

| 成功结果字段 | 类型 | 出现条件 | 语义 |
| --- | --- | --- | --- |
| data.tdd_root | `string` | 旧图 TDD 或新图普通 TDD | 已登记交付的 TDD 根。新图两类 TEST 省略此字段。 |
| data.owner_chunk_id | `string` | `ait-specgraph/2` | 本次交付实际属主的完整 chunk ID。 |
| data.owner_file | `string` | `ait-specgraph/2` | 属主所在的规格文件，相对于规格目录，如 `fsd/[FSD]-orders.md`。 |
| data.owner_kind | `"tdd-root" \| "fsd-test" \| "tdd-test"` | `ait-specgraph/2` | 分别为普通文件、模块验收文件和单元测试文件。 |
| data.target_file | `string` | 所有成功结果 | 唯一制品路径，相对 client 绑定的宿主根。 |
| data.version | `string \| null` | 所有成功结果 | 新登记的回执总是返回签发该交付的活动版本 ID。公开类型保留 `null` 以兼容历史记录。 |
| data.bundle_sha256 | `string` | 所有成功结果 | 登记回执所绑定的完整生成交付 hash。 |
| data.artifact_sha256 | `string` | 普通 write 成功结果 | core 实际读取制品原字节计算的 hash，不接收模型自行提供；delete 分支无此字段。 |
| data.generated_at | `string` | 普通 write 成功结果 | 回执登记时间，ISO 8601 字符串；delete 分支为 deleted_at。 |

| 前置状态 | 成功状态 | 重试及失败处理 |
| --- | --- | --- |
| 本项目唯一活动版本已有效确认 TDD，令牌有效，宿主已完成本轮动作 | 记录本轮实际文件状态及属主 | 当前活动版本内，同令牌同字节重复登记沿用原结果。写入字节变化后须重新 prepare。 |

| 输入/结果分支补充 | 完整规约 |
| --- | --- |
| input.artifactAction | 可省略；仅 `"delete"` 为显式删除，必须与 prepare 的动作一致，未知动作/字段 USAGE_ERROR。 |
| write | `GenerationReceipt` 含交付的真实属主分支及 target_file、version、bundle_sha256、artifact_sha256、generated_at。后两项取自实际写入。 |
| delete | `DeletionReceipt` 含来源版本实际属主分支及 `target_file`、`version`、`bundle_sha256`、`before_artifact_sha256`、`deleted_at`。`artifact_action` 为 `"delete"`，`artifact_state` 为 `"absent"`。测试输入纠正的回执定位外层 `tdd-test`，使用 `owner_chunk_id`、`owner_file`、`owner_kind`，省略 `tdd_root`。 |
| 副作用/失败 | 只登记实际结果，不替宿主生成或删除；动作不匹配、文件仍在、前态或 token 失效均拒绝。 |
| 图模式 TEST 入口核验 | TEST 写入回执核对实际绑定文件和该文件全部必需运行项。一个整文件项用 `file`，一个组用 `group`，多项用 `session`。分组项均用项目运行器的 `list` 验证绑定文件中的唯一非空组及实际用例。错文件、空组、清单漏选、歧义、枚举失败或缺入口返回 `GENERATION_INVALID`。此枚举只核对入口。 |
| TEST 入口诊断与修订 | `GENERATION_INVALID` 的 `details.issues` 用 `chunk_id` 和 `file` 定位 TEST 与绑定文件，`message` 说明冲突或缺漏。诊断包含组名时，对照 `core.acceptance.show()` 返回的 `layered.required_runs` 查找该 TEST 的运行 ID。使用 Vitest 清单时，若发现用例匹配多个不同组，签收先汇总并返回这些歧义。修正组名或用例归属后再次签收，核对缺失组、空组或漏选。没有整文件选择时，清单中未被任何组覆盖的常规用例会按实际名称报告。按原判据保留独有覆盖。若修订改变了已确认的选择、覆盖或前置，回到该 TEST 的讨论和受理，再依原有确认及交付流程登记。 |

### `core.generation.verifyReceipts`

| 项目 | 规约 |
| --- | --- |
| 调用签名 | `core.generation.verifyReceipts(input: VersionInput): R<GenerationVerification>` |
| 调用与缺省语义 | `version: string`，无默认版本 |
| 返回语义 | 核验指定版本的规格、交付、回执与该目标路径的实际制品。接受具名历史版本，基线图用 `graph.export` 查询。 |
| 错误、前置条件与副作用 | 只读；缺失/过期等通常作为 `findings` 返回；版本/配置/存储损坏仍返回错误信封 |
| Node 用法 | `await core.generation.verifyReceipts({version:"v0.2"})`；实际 ID/版本/令牌取本轮公开来源，先判断结果信封。 |
| CLI 调用 | `ait codegen verify --version <v>` |
| 新规范适用性 | 0.4.1 使用本条既有形态；能力探测通过后才使用同条下方的 spec-evolution/1 扩展，不以内部类型冒充公开参数。 |

| 成功结果字段 | 类型 | 出现条件 | 语义 |
| --- | --- | --- | --- |
| data.enforcement | `"report" \| "block"` | 所有成功结果 | 当前有效的 report/block 治理强度；v1 最终门禁仍必须满足新规范，不能用 report 绕过。 |
| data.passed | `boolean` | 所有成功结果 | 本次回执核验的业务结论。外层 `ok` 只表示取得核验结果，还需读取 `enforcement` 和 `findings`。 |
| data.findings | `(ArtifactOwnerIdentity & { code:string; message:string; target_file:string })[]` | 所有成功结果 | 逐项核对真实属主、文件和回执。新图报告 owner_chunk_id、owner_file 和 owner_kind，两类 TEST 省略 tdd_root。旧图保留原 TDD 标识；无发现返回 []。 |

#### 从整版核验发现定位待补文件

以下复用 `readResult`。只展示时消费 `target_file`、`code` 与 `message`。补生成前先确认状态仍属于所查工作版本，并区分写入、既有退役及旧来源待处置。

```ts
import type { CoreApi, GenerationItemStatus, MemoryDelivery } from "ait-core";

export async function generationRepairCandidates(core: CoreApi, version: string) {
  const verification = readResult(await core.generation.verifyReceipts({ version }));
  const candidates = new Map<string, GenerationItemStatus>();
  const deferred: typeof verification.findings = [];
  const status = readResult(await core.generation.status({ version }));
  for (const item of status.items) {
    if (item.findings.length === 0) continue;
    const id = item.owner_chunk_id ?? item.tdd_root;
    const selected = item.owner_chunk_id === undefined
      ? readResult(await core.generation.status({ version, tddRootId: item.tdd_root }))
      : readResult(await core.generation.status({ version, ownerChunkId: item.owner_chunk_id }));
    const write = selected.items.find(entry => entry.target_file === item.target_file &&
      (entry.owner_chunk_id ?? entry.tdd_root) === id);
    if (write !== undefined && write.artifact_state !== "unreadable") {
      candidates.set(JSON.stringify([id, write.target_file]), write);
    }
  }
  for (const finding of verification.findings) {
    const ownerId = finding.owner_chunk_id ?? finding.tdd_root;
    if (!candidates.has(JSON.stringify([ownerId, finding.target_file]))) deferred.push(finding);
  }
  return { passed: verification.passed, candidates: [...candidates.values()], deferred };
}

export async function regenerateCandidate(
  core: CoreApi, version: string, item: GenerationItemStatus,
  generate: (delivery: MemoryDelivery) => Promise<void>,
) {
  const delivery = item.owner_chunk_id === undefined
    ? readResult(await core.delivery.prepare({ version, tddRootId: item.tdd_root }))
    : readResult(await core.delivery.prepare({ version, ownerChunkId: item.owner_chunk_id }));
  // 复用上面的 checkDelivery，核对完整载体和本次的唯一写入目标。
  checkDelivery(delivery, version, item.target_file);
  if ((delivery.owner_chunk_id ?? delivery.tdd_root) !== (item.owner_chunk_id ?? item.tdd_root)) {
    throw new Error("新交付与实际待补属主不一致");
  }
  await generate(delivery);
  return readResult(await core.generation.registerReceipt({ generationToken: delivery.generation_token }));
}
```

补生成须在唯一活动版本已有效确认本版 TDD 后进行。对选中的普通写入候选重新调用 `delivery.prepare` 并使用它自己的新令牌。旧调用使用该项的 `tdd_root`。新图可用该项的 `owner_chunk_id`，其中 `owner_kind` 区分普通文件、模块验收与单测。生成后重新登记并核验整版。

### `core.generation.status`

| 项目 | 规约 |
| --- | --- |
| 调用签名 | `core.generation.status(input: GenerationStatusInput & { tddRootId: string }): R<TddRootGenerationStatus>`<br>`core.generation.status(input: GenerationStatusInput): R<GenerationStatus>` |
| 调用与缺省语义 | `version` 必填。`tddRootId` 或 `ownerChunkId` 最多选一个。两者均省略返回所选版本的全部候选。 |
| 返回语义 | 逐属主返回交付、回执、实际文件与发现。活动版与具名历史版本均可查询。新图按 `owner_kind` 区分普通文件、模块验收文件和单测文件。 |
| 按根筛选的类型 | 公开的已知 tddRootId 筛选使返回的逐项 tdd_root 必有。ownerChunkId 或整版查询按真实属主返回；只显示失败时读 target_file 和原因，补生成按每项属主选择。 |
| 错误、前置条件与副作用 | 只读。旧筛选未命中为 `TDD_NOT_FOUND`，通用筛选未命中为 `MISSING_ENDPOINT`，冲突字段为 `USAGE_ERROR`，无效版本为 `VERSION_NOT_FOUND`。读错不产生 absent。 |
| Node 用法 | `await core.generation.status({version:"v0.2"})`；实际 ID/版本/令牌取本轮公开来源，先判断结果信封。 |
| CLI 调用 | 无一一对应的已定稿命令，不为展示方便虚构。 |

| 输入字段 | 类型 | 必填性 | 默认值及说明 |
| --- | --- | --- | --- |
| input.tddRootId | `string` | 可省略，和 ownerChunkId 互斥 | 兼容所选版本的 TDD 根查询。 |
| input.ownerChunkId | `string` | 可省略，和 tddRootId 互斥 | 按新图实际属主 ID 筛选，不接受文件路径。 |
| input.version | `string` | 必填 | 必填、非空且不得含路径分隔符/NUL，不得为 . 或 ..；宿主新建使用 v<major>.<minor>（如 v0.20），按数值比较。不要用工具包版本代替项目版本。 |

| 成功结果字段 | 类型 | 出现条件 | 语义 |
| --- | --- | --- | --- |
| data.version | `string` | 所有成功结果 | 所查询版本的字符串 ID。 |
| data.enforcement | `"report" \| "block"` | 所有成功结果 | 当前有效的 report/block 治理强度；v1 最终门禁仍必须满足新规范，不能用 report 绕过。 |
| data.items | `GenerationItemStatus[]`（按 `tddRootId` 筛选时逐项含 `tdd_root:string`） | 所有成功结果 | 每项返回真实的属主、唯一 `target_file`、交付与回执存在性、实际文件状态、两个可空 SHA-256 及 `findings`。整版及 `ownerChunkId` 查询同回执使用 `ArtifactOwnerIdentity`，旧图返回原 `tdd_root`，新图为普通根与两类 TEST 返回 `owner_chunk_id`、`owner_file`、`owner_kind`，其中仅普通根保留 `tdd_root`。 |
| data.retirements | `RetirementStatus[]`，可省略 | 有退役投影时 | 各项使用该旧来源的真实属主，含 `pending`、`prepared` 或 `deleted`、`before_artifact_sha256` 及 `findings`。同版写入候选留在 `items`。 |
| data.pending_origin_targets | `PendingOriginTarget[]`，可省略 | 有未处置的适用原来源时 | 各项含 `origin_id`、实际属主、`target_file` 及 `status:"blocked-pending-origin"`，先按旧来源处置。 |

| 新字段/失败 | 类型与语义 |
| --- | --- |
| pending_origin_targets | `PendingOriginTarget[]`可选；每项status固定blocked-pending-origin，pending原TDD不会进入items或已批准retirements。 |
| selected delete | `retirements` 按所查版本返回真实既有义务；同名历史切片和 `pending-origin` 都不会自动形成新删除。 |
| 原字节尚不可证明 | `before_artifact_sha256`始终是受保护原字节身份。尚无delete delivery且版本内改写/新建文件不能匹配不可变原来源时可报SOURCE_MISSING；不得拿当前裸hash或另一历史文件代替。 |

#### 只读查询基线设计与历史回执

用 `core.graph.export({version:"baseline"})` 读取正式基线的设计节点及 `metadata.artifact_binding`。历史版本 ID 取 `core.version.list()`。将同一历史 ID 传给 `core.version.inspect({version})` 查看版本绑定，传给 `core.graph.export({version})` 查看该版设计与制品绑定，传给 `core.generation.status({version})` 查看该版记录与当前目标文件状态，或传给 `core.generation.verifyReceipts({version})` 查看核验发现。`receipt_present` 与 `receipt_artifact_sha256` 表示原回执事实，`artifact_state` 与 `artifact_sha256` 表示同路径当前观察。当前文件变化、缺失或不可读时，历史回执保持其原记录。

已移出工作树的接口审阅、生成和验收证据，仍可用上述方法按所属版本查询。查询需要完整的文档 Git 仓库、该版本的原标签及其指向的原提交。AIT 按需从原提交读取所需证据，查询不回填工作树。原本没有记录时，沿用各方法的省略或空值约定。标签、提交或必需记录缺失、损坏或不可读时，查询报告实际来源错误。

### `core.graph.query`

| 项目 | 规约 |
| --- | --- |
| 调用签名 | `core.graph.query(input: GraphQueryInput): R<DepsResult>` |
| 调用与缺省语义 | `target: string`；`direction?: "in" \| "out" \| "both" = "both"`；`rels?: EdgeRel[]`，缺省不过滤；`version?: string`，默认活动版本、无活动版本时基线 |
| 返回语义 | 返回所选版本有效图中的直接邻边。增量版本以自身绑定的父基线与本版实际差异还原。省略 `version` 时查询活动版本，无活动版本时查询正式基线。 |
| 属主和覆盖 | 查询边只返回按方向及关系筛选的真实业务邻边。`ait-specgraph/2` 的 TEST 可以 `found:true` 且 `edges:[]`。通过同版 `graph.export({version}).data.specs[].metadata` 读取 `containingChunk`、`artifact_binding` 和 `test_coverage`。 |
| 错误、前置条件与副作用 | 只读；非法方向/关系 `USAGE_ERROR`，显式版本不存在 `VERSION_NOT_FOUND`，默认选择冲突 `ACTIVE_VERSION_CONFLICT` |
| Node 用法 | `await core.graph.query({target:"[FSD]-product",direction:"both",includePendingOrigins:true})`；实际 ID/版本/令牌取本轮公开来源，先判断结果信封。 |
| CLI 调用 | `ait specgraph query <target> [--direction <in\|out\|both>] [--derives] [--decomposes] [--details] [--depends-on] [--version <v>] [--include-pending-origins]；ait deps <target> [--direction <in\|out\|both>]` |
| CLI 与 Node 的既有差异 | Node rels=[] 表示空边集；CLI specgraph query 仅有各关系布尔选项，未选任何关系表示不过滤。deps 只支持 direction，不能带关系过滤或 version。 |

| 输入字段 | 类型 | 必填性 | 默认值及说明 |
| --- | --- | --- | --- |
| input.target | `string` | 必填 | 完整 chunk ID，用于图查询；不是文件路径。 |
| input.direction | `Direction \| undefined` | 可省略 | 缺省 both；只接受 in/out/both，不接受 from/to。 |
| input.rels | `EdgeRel[] \| undefined` | 可省略 | 省略不过滤，[] 空选择，多个关系取并集；类型保持四种公开关系。 |
| input.includePendingOrigins | `boolean` | 可省略，默认false | true附加原来源投影；false或省略不输出pending_origins/origin_edges；不改变current found/edges。 |
| input.version | `string \| undefined` | 可省略 | 省略活动版本，无活动取基线；显式版本按本方法状态约束处理。 |

| 成功结果字段 | 类型 | 出现条件 | 语义 |
| --- | --- | --- | --- |
| data.found | `boolean` | 所有成功结果 | 只表示current目标存在；只有pending旧源时仍为false；坏来源返回错误。 |
| data.target | `string` | 所有成功结果 | 图查询目标 chunk；结果即使未找到也保留请求目标。 |
| data.direction | `Direction` | 所有成功结果 | 本次 in/out/both 查询方向，不代表递归展开。 |
| data.edges | `ViewEdge[]` | 所有成功结果 | 实际图关系；不是用正文猜出的引用。端点在查询结果中为 chunk ID，在存储图中为 URI。 |
| data.pending_origins | `PendingOriginView[]` | includePendingOrigins=true必有 | 仅原闭包含target的未决来源，合法空=[]；rels=[]仍保留描述。 |
| data.origin_edges | `PendingOriginEdge[]` | includePendingOrigins=true必有 | 按原origin身份独立列边，复用direction/rels过滤；不混入data.edges。 |


### `core.graph.impact`

| 项目 | 规约 |
| --- | --- |
| 调用签名 | `core.graph.impact(input: GraphImpactInput): R<ImpactResult>` |
| 调用与缺省语义 | `target: string`，chunk ID |
| 返回语义 | 在活动版本叠加基线的视图上分析影响范围；无活动版本读基线；返回 `{ found, impacted: string[], count: number }` |
| 错误、前置条件与副作用 | 只读；`ACTIVE_VERSION_CONFLICT`、图/版本读取错误 |
| Node 用法 | `await core.graph.impact({target:"[FSD]-product"})`；实际 ID/版本/令牌取本轮公开来源，先判断结果信封。 |
| CLI 调用 | `ait impact <target>` |

| 输入字段 | 类型 | 必填性 | 默认值及说明 |
| --- | --- | --- | --- |
| input.target | `string` | 必填 | 完整 chunk ID，用于图查询；不是文件路径。 |

| 成功结果字段 | 类型 | 出现条件 | 语义 |
| --- | --- | --- | --- |
| data.found | `boolean` | 所有成功结果 | 是否存在目标；false 是正常未命中，不等同源损坏。 |
| data.impacted | `string[]` | 所有成功结果 | 已去重的受影响 chunk ID，旧接口不提供每条影响的完整来源细节。 |
| data.count | `number` | 所有成功结果 | 返回命中/受影响对象的数量。 |

### `core.graph.sync`

| 项目 | 规约 |
| --- | --- |
| 调用签名 | `core.graph.sync(): R<SpecGraph>` |
| 调用与缺省语义 | 无额外缺省规则；输入按下表及该方法语义。 |
| 返回语义 | 同步基线和未合入版本的存储图，返回基线图。按实际版本格式维护图的派生表示。`ait-specgraph/2` 的属主和覆盖资料按节点身份保留。 |
| 错误、前置条件与副作用 | 写图；可能报告 `GRAPH_UNREADABLE`、索引或内容错误；不应作为只读刷新 |
| Node 用法 | `await core.graph.sync()`；实际 ID/版本/令牌取本轮公开来源，先判断结果信封。 |
| CLI 调用 | `ait specgraph sync` |

| 成功结果字段 | 类型 | 出现条件 | 语义 |
| --- | --- | --- | --- |
| data.version | `number` | 所有成功结果 | 存储图格式的数字版本，不是项目迭代版本。 |
| data.updated | `string \| null` | 所有成功结果 | 索引/图最后记录更新时间，可能为 null；不是版本确认依据。 |
| data.specs | `{ type: string; file: string; version: string; uri: string; title: string; chunk_id: string; metadata: Record<string, unknown>; }[]` | 所有成功结果 | 基线存储图的节点数组，节点含 URI、chunk_id、文件和来源版本。 |
| data.edges | `{ metadata: Record<string, unknown>; src: string; dst: string; rel: string; weight: number; }[]` | 所有成功结果 | 实际图关系；不是用正文猜出的引用。端点在查询结果中为 chunk ID，在存储图中为 URI。 |

### `core.graph.export`

| 项目 | 规约 |
| --- | --- |
| 调用签名 | `core.graph.export(input?: GraphExportInput & { includePendingOrigins?: false }): R<SpecGraph>`<br>`core.graph.export(input: GraphExportInput): R<GraphExportResult>` |
| 调用与缺省语义 | 省略 `version` 或使用 `"baseline"` 时读取正式基线。传 `vMAJOR.MINOR` 读取该版本的完整有效图。增量版由 AIT 基于该版本绑定的父基线和本版增量还原，空增量仍包含继承节点与边。旧完整格式按原版本读取。 |
| 返回语义 | `SpecGraph` 包含有效节点和边。普通导出读取受管图记录，无需加载各规格的 Markdown 正文。边的 `src`、`dst` 是对应节点的 `uri`。`graph.query` 按同版关系返回 chunk ID。显式 `includePendingOrigins:true` 返回 `GraphExportResult`，增加独立的原来源和原边。 |
| 错误、前置条件与副作用 | 只读，不更新图或切换工作树。合法空基线返回空节点与边。损坏存储图返回 `GRAPH_UNREADABLE`，所选版本已声明的父来源或本版差异缺失时返回具体的来源错误，其他读取失败按原错误定位，例如 `SOURCE_INVALID`、`SOURCE_MISSING` 或 `READ_FAILED`。旧格式缺失存储图时可返回空图。使用 `version.status({version})` 的 `graph_schema` 读取所选版本的图格式。 |
| Node 用法 | `await core.graph.export({version:"v0.2",includePendingOrigins:true})`；实际 ID/版本/令牌取本轮公开来源，先判断结果信封。 |
| CLI 调用 | `ait specgraph export [--version <v>] [--include-pending-origins]` |

| 输入字段 | 类型 | 必填性 | 默认值及说明 |
| --- | --- | --- | --- |
| input.includePendingOrigins | `boolean` | 可省略，默认false | `true` 附加同版原来源数组，合法无来源时两项为空数组。`false` 或省略时两字段均省略。 |
| input.version | `string \| undefined` | 可省略 | 省略或 `"baseline"` 读取正式基线，显式版本读取该版本的完整有效图。 |

| 成功结果字段 | 类型 | 出现条件 | 语义 |
| --- | --- | --- | --- |
| data.version | `number` | 所有成功结果 | 存储图格式的数字版本，不是项目迭代版本。 |
| data.updated | `string \| null` | 所有成功结果 | 索引/图最后记录更新时间，可能为 null；不是版本确认依据。 |
| data.specs | `{ type: string; file: string; version: string; uri: string; title: string; chunk_id: string; metadata: Record<string, unknown>; }[]` | 所有成功结果 | 所选版本的有效节点，包含从绑定基线继承的成员。 |
| data.specs[].metadata.role / containingChunk | `string` / `string \| null` | spec-evolution/1 节点 | 同一节点的 type 和 role 区分普通 TDD 根与 FSD 或 TDD 的 TEST。根的 containingChunk 为 null，其余为所属根 ID。节点所属规格由 `file` 取得。`specs[].version` 表示节点来源，显式导出时的查询版本仍取 `version.create` 或 `version.status` 的 `data.version`。 |
| data.specs[].metadata.interface_exports | `{boundary:string;symbol:string;definition:string;implementation:string;contractSha256:string;projectPublic?:true}[]` | 节点是接口登记边界时 | 用本次导出节点的 `chunk_id` 对照 `boundary`，按 `definition` 查真实声明，按 `implementation` 查实现职责。只有显式项目公开登记带 `projectPublic:true`。历史导出保留当版原值。 |
| data.specs[].metadata.artifact_binding | `{owner:string;target:string;tdd?:string}` | 该节点是文件属主时 | owner 等于这个节点的 chunk_id，target 是相对项目根的真实文件路径。原图含 `tdd` 规格路径。新图直接 TEST 由节点的 `file` 定位所属规格。`artifact_binding.target` 是由图确定的唯一制品路径，可传交付 API 的是该节点的 `chunk_id`。CLI 用同一 `specgraph export --version` 读取，再将实际 `chunk_id` 传给 `codegen prepare`。 |
| data.specs[].metadata.test_coverage | `{test:string;kind:"module"\|"unit";subjects:string[];testTdds:string[];childTests:string[];unitTargets:string[];requiredRuns:{id:string;testTdd?:string;scenario:string\|null;execution?:TestRunExecution}[]}` | 有覆盖登记的 TEST | 新图 `testTdds` 为 `[]`，run 省略 `testTdd`，声明过的 `execution` 保留选择、额外前置、准备与超时。以 test 指明 TEST，subjects、childTests、unitTargets 与 requiredRuns 分别表示被测对象、子模块前置、文件单测前置及运行场景。覆盖信息留在节点的 `metadata` 中，文件属主使用同节点的 `artifact_binding` 查询。`childTests` 与 `unitTargets` 分别登记直接子模块和直属普通制品的单测前置，模块的运行等待两者所指向的全部必需 run。父模块的生成依据取本模块的公开契约和自身判据。 |
| data.edges | `{ metadata: Record<string, unknown>; src: string; dst: string; rel: string; weight: number; }[]` | 所有成功结果 | 有效图关系，包含本版增删结果与仍有效的继承边。端点为 `specs[].uri`。 |
| data.pending_origins | `PendingOriginView[]` | includePendingOrigins=true必有 | 同一选定版本未决原文件；缺省baseline不自动改成活动版本。 |
| data.origin_edges | `PendingOriginEdge[]` | includePendingOrigins=true必有 | 按原 `VersionRef` 和 `origin_id` 独立列出。打开此选项时 `specs` 和 `edges` 仍为同一有效图。 |

#### 开版后用继承图确定讨论目标

`opened` 取同一 client 成功的 `version.create` 返回值。下一次讨论所需的子模块根与父职责可以从该版本继承的 `decomposes` 边取得。调用 `graph.query` 时传同一版本并用 chunk ID 复核边。示例复用 `core.prd.create` 的 `readResult`。

```ts
import type { CoreApi, VersionCreateResult } from "ait-core";

export async function inheritedModules(core: CoreApi, opened: VersionCreateResult) {
  const version = opened.version;
  const graph = readResult(await core.graph.export({ version, includePendingOrigins: true }));
  const byUri = new Map(graph.specs.map(node => [node.uri, node]));
  const modules = graph.edges.filter(edge => edge.rel === "decomposes").map(edge => {
    const parent = byUri.get(edge.src), child = byUri.get(edge.dst);
    if (parent === undefined || child === undefined) throw new Error("导出边缺少 URI 端点");
    return { parentSplit: parent.chunk_id, childRootId: child.chunk_id, file: child.file };
  });
  const first = modules[0];
  if (first !== undefined) {
    const adjacent = readResult(await core.graph.query({ version, target: first.parentSplit,
      direction: "out", rels: ["decomposes"] }));
    if (!adjacent.found || !adjacent.edges.some(edge => edge.dst === first.childRootId && edge.rel === "decomposes")) {
      throw new Error("同一版本的邻边与导出图不一致");
    }
  }
  return { modules, pendingOrigins: graph.pending_origins ?? [], originEdges: graph.origin_edges ?? [] };
}
```

在子模块层开放后，可将 `modules` 的任一项连同 `evolution:{protocol:"spec-evolution/1",kind:"analyze"}` 传给 `core.fsd.decompose`。`core.graph.export()` 读取正式基线，即使此时有活动版本。启用原来源扩展时，请根据 `pending_origins` 的原版本、`root_id` 与 `file` 选择另行处置的原文件。

### `core.graph.validateNewModel`

| 项目 | 规约 |
| --- | --- |
| 调用签名 | `core.graph.validateNewModel(input?: OptionalVersionInput): R<ValidationReport>` |
| 调用与缺省语义 | version 可省略，默认活动版本，无活动版本时检查基线。 |
| 返回语义 | 现行规格项目显式指定版本时，校验该版本的完整有效视图，包含已合入版本。旧项目显式指定已合入版本时，沿用校验当前基线的规则。 |
| 错误、前置条件与副作用 | 只读；无效版本/损坏图返回错误；不变式与治理发现见结果字段 |
| Node 用法 | `await core.graph.validateNewModel({version:"v0.2"})`；实际 ID/版本/令牌取本轮公开来源，先判断结果信封。 |
| CLI 调用 | `ait specgraph validate-new-model [--version <v>]` |

| 输入字段 | 类型 | 必填性 | 默认值及说明 |
| --- | --- | --- | --- |
| input.version | `string \| undefined` | 可省略 | 省略活动版本，无活动取基线；显式版本按本方法状态约束处理。 |

| 成功结果字段 | 类型 | 出现条件 | 语义 |
| --- | --- | --- | --- |
| data.version | `string` | 所有成功结果 | 实际校验的版本 ID。校验基线时为 `"baseline"`，包括旧项目显式指定已合入版本的情况。 |
| data.passed | `boolean` | 所有成功结果 | 现行规格项目无阻断项时为 `true`，旧项目在 `data.violations` 为空时为 `true`。查看 `data.violations`、`data.policy_violations`、`data.warnings`、`data.target_file_missing` 和 `data.derives_residue`。 |
| data.violations | `Violation[]` | 所有成功结果 | 结构不变式的违规列表，必须读取定位与错误码。 |
| data.policy_violations | `GovernanceFinding[]` | 所有成功结果 | 治理策略阻断发现，与一般结构违规分开。 |
| data.warnings | `GovernanceFinding[]` | 所有成功结果 | 当前未阻断的诊断，不是可以无视的测试结果。 |
| data.target_file_missing | `GovernanceFinding[]` | 所有成功结果 | TDD 目标缺失的诊断项；尚待生成与已丢失文件必须按相应阶段解释。 |
| data.derives_residue | `GovernanceFinding[]` | 所有成功结果 | 既有正文需求提及与图关系不一致的诊断/策略，v1 不继续以正文声明关系。 |

### `core.search.query`

| 项目 | 规约 |
| --- | --- |
| 调用签名 | `core.search.query(input: SearchInput): R<SearchResult>` |
| 调用与缺省语义 | `query: string`；`scope?: "baseline" \| "all" = "baseline"`；`regexp?: boolean = false` |
| 返回语义 | 默认只查基线，按大小写不敏感的字面量子串匹配。`regexp: true` 使用正则。现行规格项目的 `scope:"all"` 包含基线和未合入的工作版本。旧检索路径的 `all` 也可搜索版本工作区。 |
| 错误、前置条件与副作用 | 只读。空字符串或纯空白查询在现行规格项目返回 `USAGE_ERROR`，在旧检索路径返回 `SEARCH_EMPTY_QUERY`。原正则表达式编译失败返回 `USAGE_ERROR`。仅去掉首尾空白后才编译失败时，现行规格项目返回 `USAGE_ERROR`，旧检索路径返回 `INVALID_REGEXP`。来源读取、解析和结构错误保留其实际诊断。 |
| Node 用法 | `await core.search.query({query:"完整需求",scope:"all"})`；实际 ID/版本/令牌取本轮公开来源，先判断结果信封。 |
| CLI 调用 | `ait search <query> [--scope baseline\|all] [--regexp]` |

| 输入字段 | 类型 | 必填性 | 默认值及说明 |
| --- | --- | --- | --- |
| input.query | `string` | 必填 | 检索文本，非空；非法正则或空查询按公开错误返回。 |
| input.scope | `SearchScope \| undefined` | 可省略 | 缺省 baseline，可为 all。 |
| input.regexp | `boolean \| undefined` | 可省略 | 缺省 `false`。`true` 使用大小写不敏感的正则。编译错误按上表的原表达式预检及实际检索路径返回。 |

| 成功结果字段 | 类型 | 出现条件 | 语义 |
| --- | --- | --- | --- |
| data.query | `string` | 所有成功结果 | 本次实际检索文本。 |
| data.count | `number` | 所有成功结果 | 等于 `hits.length`。现行规格项目按命中行计数，旧检索路径按命中块分组计数。 |
| data.hits | `SearchHit[]` | 所有成功结果 | 现行规格项目每个命中行产生一个条目，`matches` 恰含一个 `{line,text}`。旧检索路径按块分组，同一块的多个命中行可出现在同一个 `matches` 数组中。空列表表示未命中。 |

### `core.search.baselineSummary`

| 项目 | 规约 |
| --- | --- |
| 调用签名 | `core.search.baselineSummary(input?: BaselineSummaryInput): R<BaselineSummary>` |
| 调用与缺省语义 | `scope?: "prd" \| "fsd" \| "tdd"`，省略表示全部基线条目；不接受 `"all"` 或 `format` 字段 |
| 返回语义 | 默认全部基线索引摘要，按索引顺序；可筛 PRD/FSD/TDD |
| 错误、前置条件与副作用 | 只读，不重建索引。合法空索引或所选层无匹配条目时返回 `items: []`。旧格式 `chunks-index.yaml` 可读但 YAML 无法解析或内容不符合旧索引格式时，返回 `ok:false` 和 `code:"INDEX_UNREADABLE"`，错误消息包含索引路径。现行规格索引格式不合法时返回 `ok:false` 和 `code:"SOURCE_INVALID"`。其他读取故障保留实际错误码。 |
| Node 用法 | `await core.search.baselineSummary({scope:"prd"})`；实际 ID/版本/令牌取本轮公开来源，先判断结果信封。 |
| CLI 调用 | `ait baseline-summary [--scope prd\|fsd\|tdd\|all] [--format yaml\|json]` |
| CLI 与 Node 的既有差异 | Node 返回 {scope,items}，scope 可省略或 prd/fsd/tdd。CLI 接受 prd/fsd/tdd/all，缺省 all；成功默认输出 items 的 YAML 序列，--format json 输出 {ok:true,data:items}，不返回 Node 外层 scope/items 对象。可读索引内容损坏时，CLI 保留所用索引格式对应的实际错误码，在 stdout 输出带 `ok:false`、`code` 和 `error` 的单行 JSON，退出码为 `1`。此失败格式适用于默认输出和显式指定的两种 `--format`。 |

| 输入字段 | 类型 | 必填性 | 默认值及说明 |
| --- | --- | --- | --- |
| input.scope | `LayerScope \| undefined` | 可省略 | 省略全部基线条目，只允许 prd/fsd/tdd；不接受 all 字面量。 |

| 成功结果字段 | 类型 | 出现条件 | 语义 |
| --- | --- | --- | --- |
| data.scope | `"all" \| LayerScope` | 所有成功结果 | 摘要的实际层范围或检索范围；不把 CLI all 字面量传给不接受它的 Node 输入。 |
| data.items | `BaselineSummaryItem[]` | 所有成功结果 | 本次摘要或状态条目；排序及空值遵守本方法，不用摘要替代完整模型输入。 |

### `core.search.baselineStats`

| 项目 | 规约 |
| --- | --- |
| 调用签名 | `core.search.baselineStats(): R<BaselineStats>` |
| 调用与缺省语义 | 无额外缺省规则；输入按下表及该方法语义。 |
| 返回语义 | 基线文档、chunk、关系计数与版本列表，独立于摘要 |
| 错误、前置条件与副作用 | 只读；索引/图等存储错误原样报告 |
| Node 用法 | `await core.search.baselineStats()`；实际 ID/版本/令牌取本轮公开来源，先判断结果信封。 |
| CLI 调用 | 无一一对应的已定稿命令，不为展示方便虚构。 |

| 成功结果字段 | 类型 | 出现条件 | 语义 |
| --- | --- | --- | --- |
| data.docs | `{ prd: number; fsd: number; tdd: number; }` | 所有成功结果 | prd/fsd/tdd 各层文档文件数量。 |
| data.chunks | `number` | 所有成功结果 | 基线 chunk 总数量。 |
| data.edges | `Record<EdgeRel, number>` | 所有成功结果 | 按四类关系分别统计的边数。 |
| data.versions | `string[]` | 所有成功结果 | 基线索引记录的版本号字符串数组。 |

### `core.state.get`

| 项目 | 规约 |
| --- | --- |
| 调用签名 | `core.state.get(input?: OptionalVersionInput): R<StatePanel>` |
| 调用与缺省语义 | version 可省略，默认唯一活动版本；没有活动版本返回 NO_VERSION。 |
| 返回语义 | 返回结构化状态面板。需要当前版本每个待办目标的确认来源与提供方时，使用 `core.version.inspect({version})`。 |
| 错误、前置条件与副作用 | 只读；未指定且无活动版本 `NO_VERSION`，显式不存在 `VERSION_NOT_FOUND` |
| Node 用法 | `await core.state.get({version:"v0.2"})`；实际 ID/版本/令牌取本轮公开来源，先判断结果信封。 |
| CLI 调用 | `ait state [--version <v>] --format json` |

| 输入字段 | 类型 | 必填性 | 默认值及说明 |
| --- | --- | --- | --- |
| input.version | `string \| undefined` | 可省略 | 省略选活动版本；无活动返回 NO_VERSION。 |

| 成功结果字段 | 类型 | 出现条件 | 语义 |
| --- | --- | --- | --- |
| data.version | `string` | 所有成功结果 | 本次对象所属版本；null 只在声明允许时表示基线交付或没有活动版本。 |
| data.title | `string \| null` | 所有成功结果 | 版本标题；无标题时为 null，不是 chunk ID。 |
| data.phase | `string` | 所有成功结果 | 业务阶段。历史 prd_locked/impl_locked/coding 仅为兼容读值；新流程使用 *-creating/*-confirm/merged，不将其当作测试通过。 |
| data.prd_locked | `boolean` | 所有成功结果 | PRD 层当前是否冻结，修改前需受控返工。 |
| data.impl_locked | `boolean` | 所有成功结果 | 实现设计层当前的冻结状态，不能代替实际 phase 判断。 |
| data.merged | `boolean` | 所有成功结果 | 该版本是否已合入；不表示已 push。 |
| data.working | `string[]` | 所有成功结果 | 尚在编辑态的 chunk ID 清单。 |
| data.staged | `string[]` | 所有成功结果 | 已暂存、尚未提交的 chunk ID 清单。 |
| data.committed | `string[]` | 所有成功结果 | 已提交到本轮版本记录的 chunk ID 清单，不等于远端已发布。 |
| data.by_action | `Record<string, number>` | 所有成功结果 | 按所查版本各块最近的正文决定计数。当前普通写入仅计 `add`、`modify`，纯图变化不增加正文动作计数。历史 `add`、`modify`、`delete`、`keep` 按原记录解释。 |
| data.prd_chunks | `string[]` | 所有成功结果 | 本轮 PRD 层 chunk ID 清单。 |
| data.fsd_chunks | `string[]` | 所有成功结果 | 本轮 FSD 层 chunk ID 清单。 |
| data.tdd_chunks | `string[]` | 所有成功结果 | 本轮 TDD 层 chunk ID 清单，可能含内部 TEST，生成时取相应根 ID。 |
| data.counts | `{ working: number; staged: number; committed: number; prd: number; fsd: number; tdd: number; }` | 所有成功结果 | 按声明键给出的状态/层计数，不推导成已经验收通过。 |

| 待处置来源字段 | 类型、条件与含义 |
| --- | --- |
| pending_origins | `PendingOriginView[]`可选；仅实际来源提供continuation时出现，旧缺字段保持缺失。逐项含原文件/层/完整chunk范围；不能把active下层为空解释为完成。 |

### `core.state.render`

| 项目 | 规约 |
| --- | --- |
| 调用签名 | `core.state.render(input?: OptionalVersionInput): R<MarkdownState>` |
| 调用与缺省语义 | version 可省略，默认唯一活动版本；没有活动版本返回 NO_VERSION。 |
| 返回语义 | 同一状态模型渲染 Markdown，默认活动版本 |
| 错误、前置条件与副作用 | 只读；同 `state.get` |
| Node 用法 | `await core.state.render({version:"v0.2"})`；实际 ID/版本/令牌取本轮公开来源，先判断结果信封。 |
| CLI 调用 | `ait state [--version <v>]` |

| 成功结果字段 | 类型 | 出现条件 | 语义 |
| --- | --- | --- | --- |
| data.version | `string` | 所有成功结果 | 本次对象所属版本；null 只在声明允许时表示基线交付或没有活动版本。 |
| data.format | `"markdown"` | 所有成功结果 | 返回内容格式的判别；state.save 的文件本身始终 Markdown。 |
| data.content | `string` | 所有成功结果 | 本结果对应的完整正文；生成交付不可用截断文本替代。 |

| 待处置来源字段 | 类型、条件与含义 |
| --- | --- |
| pending_origins | `PendingOriginView[]`可选；仅实际来源提供continuation时出现，旧缺字段保持缺失。逐项含原文件/层/完整chunk范围；不能把active下层为空解释为完成。 |

### `core.state.save`

| 项目 | 规约 |
| --- | --- |
| 调用签名 | `core.state.save(input?: StateSaveInput): R<StateSaveResult>` |
| 调用与缺省语义 | `version?: string`，默认活动版本；`format?: "markdown" \| "json" = "markdown"`，决定返回格式 |
| 返回语义 | 从同一次读取生成保存内容和返回值；默认返回 Markdown，`format: "json"` 返回面板 |
| 错误、前置条件与副作用 | 写该版本 `state.md`；保存文件始终为 Markdown，`format` 只选返回结构。错误同 `state.get` 加写入错误 |
| Node 用法 | `await core.state.save({version:"v0.2",format:"json"})`；实际 ID/版本/令牌取本轮公开来源，先判断结果信封。 |
| CLI 调用 | `ait state [--version <v>] --save [--format markdown\|json]` |

| 输入字段 | 类型 | 必填性 | 默认值及说明 |
| --- | --- | --- | --- |
| input.format | `StateFormat \| undefined` | 可省略 | 缺省 markdown，仅决定 state.save 返回结构；保存文件始终 Markdown。 |
| input.version | `string \| undefined` | 可省略 | 省略选活动版本；无活动返回 NO_VERSION。 |

| 成功结果字段 | 类型 | 出现条件 | 语义 |
| --- | --- | --- | --- |
| data.version | `string` | 全部成功结果 | 本次对象所属版本；null 只在声明允许时表示基线交付或没有活动版本。 |
| data.title | `string \| null` | format="json" | 版本标题；无标题时为 null，不是 chunk ID。 |
| data.phase | `string` | format="json" | 业务阶段。历史 prd_locked/impl_locked/coding 仅为兼容读值；新流程使用 *-creating/*-confirm/merged，不将其当作测试通过。 |
| data.prd_locked | `boolean` | format="json" | PRD 层当前是否冻结，修改前需受控返工。 |
| data.impl_locked | `boolean` | format="json" | 实现设计层当前的冻结状态，不能代替实际 phase 判断。 |
| data.merged | `boolean` | format="json" | 该版本是否已合入；不表示已 push。 |
| data.working | `string[]` | format="json" | 尚在编辑态的 chunk ID 清单。 |
| data.staged | `string[]` | format="json" | 已暂存、尚未提交的 chunk ID 清单。 |
| data.committed | `string[]` | format="json" | 已提交到本轮版本记录的 chunk ID 清单，不等于远端已发布。 |
| data.by_action | `Record<string, number>` | format="json" | 按所查版本各块最近的正文决定计数。当前普通写入仅计 `add`、`modify`，纯图变化不增加正文动作计数。历史 `add`、`modify`、`delete`、`keep` 按原记录解释。 |
| data.prd_chunks | `string[]` | format="json" | 本轮 PRD 层 chunk ID 清单。 |
| data.fsd_chunks | `string[]` | format="json" | 本轮 FSD 层 chunk ID 清单。 |
| data.tdd_chunks | `string[]` | format="json" | 本轮 TDD 层 chunk ID 清单，可能含内部 TEST，生成时取相应根 ID。 |
| data.counts | `{ working: number; staged: number; committed: number; prd: number; fsd: number; tdd: number; }` | format="json" | 按声明键给出的状态/层计数，不推导成已经验收通过。 |
| data.saved_to | `string` | 全部成功结果 | 显式保存的状态文件绝对路径。 |
| data.format | `"markdown"` | format 省略或 "markdown" | 返回内容格式的判别；state.save 的文件本身始终 Markdown。 |
| data.content | `string` | format 省略或 "markdown" | 本结果对应的完整正文；生成交付不可用截断文本替代。 |

| 待处置来源字段 | 类型、条件与含义 |
| --- | --- |
| pending_origins | `PendingOriginView[]`可选；仅实际来源提供continuation时出现，旧缺字段保持缺失。逐项含原文件/层/完整chunk范围；不能把active下层为空解释为完成。 |
| 同次读取 | 返回 pending_origins 与 Markdown 来自同次状态读取；文件仍只写固定版本 state.md，不把旧字段缺失补成当前状态。 |

### `core.index.rebuild`

| 项目 | 规约 |
| --- | --- |
| 调用签名 | `core.index.rebuild(): R<BaselineIndex>` |
| 调用与缺省语义 | 无额外缺省规则；输入按下表及该方法语义。 |
| 返回语义 | 重建基线索引，返回 `{ version, scope, updated, chunks }`，`version` 是索引格式版本 |
| 错误、前置条件与副作用 | 扫描并写基线索引；源文件解析/读取错误不伪装成功，不应作为只读刷新 |
| Node 用法 | `await core.index.rebuild()`；实际 ID/版本/令牌取本轮公开来源，先判断结果信封。 |
| CLI 调用 | `ait reindex` |

| 成功结果字段 | 类型 | 出现条件 | 语义 |
| --- | --- | --- | --- |
| data.version | `number` | 所有成功结果 | 基线索引格式的数字版本。 |
| data.updated | `string \| null` | 所有成功结果 | 索引/图最后记录更新时间，可能为 null；不是版本确认依据。 |
| data.scope | `"global"` | 所有成功结果 | 固定 global，表示整个基线索引。 |
| data.chunks | `{ id: string; file: string; metadata: Record<string, unknown>; heading: string; level: number; summary: string \| null; }[]` | 所有成功结果 | 基线 chunk 索引记录数组，含身份、文件、标题、层级和摘要。 |

### `core.session.get`

| 项目 | 规约 |
| --- | --- |
| 调用签名 | `core.session.get(): R<SessionContext>` |
| 调用与缺省语义 | 无额外缺省规则；输入按下表及该方法语义。 |
| 返回语义 | 读取项目根、活动版本、相位、分层三态计数、基线是否为空及事实文本。计算 `baseline_empty` 时只读取基线索引。 |
| 错误、前置条件与副作用 | 只读。缺少 `project-docs` 目录时返回 `NOT_AT_PROJECT_ROOT`。无活动版本时，成功结果的 `active_version` 和 `phase` 为 `null`。多活动版本报 `ACTIVE_VERSION_CONFLICT`。基线索引文件不可读时报 `READ_FAILED`。文件可读，但 YAML 无法解析或内容不符合受支持的索引格式时，返回 `ok:false` 和 `code:"SOURCE_INVALID"`，由 `details.issues[].file` 定位索引来源。 |
| Node 用法 | `await core.session.get()`；实际 ID/版本/令牌取本轮公开来源，先判断结果信封。 |
| CLI 调用 | 无一一对应的已定稿命令，不为展示方便虚构。 |

| 成功结果字段 | 类型 | 出现条件 | 语义 |
| --- | --- | --- | --- |
| data.project_root | `string` | 所有成功结果 | 当前 client 绑定的宿主项目根绝对路径。 |
| data.active_version | `string \| null` | 所有成功结果 | 唯一未结束版本身份；null 表示没有活动版本。 |
| data.phase | `VersionPhase \| null` | 所有成功结果 | 业务阶段。历史 prd_locked/impl_locked/coding 仅为兼容读值；新流程使用 *-creating/*-confirm/merged，不将其当作测试通过。 |
| data.layers | `{ prd: LayerCounts; fsd: LayerCounts; tdd: LayerCounts; }` | 所有成功结果 | prd/fsd/tdd 的三态统计，不含宿主 agent 正在运行的猜测。 |
| data.baseline_empty | `boolean` | 所有成功结果 | 整个基线索引是否没有 chunk，不能仅从某一层为空推断。 |
| data.text | `string` | 所有成功结果 | 同次状态事实的展示文本，不是下一步执行指令。 |

| 待处置来源字段 | 类型、条件与含义 |
| --- | --- |
| pending_origins | `PendingOriginView[]`可选；仅实际来源提供continuation时出现，旧缺字段保持缺失。逐项含原文件/层/完整chunk范围；不能把active下层为空解释为完成。 |

### `core.governance.getPolicy`

| 项目 | 规约 |
| --- | --- |
| 调用签名 | `core.governance.getPolicy(): R<EffectiveGovernancePolicy>` |
| 调用与缺省语义 | 无额外缺省规则；输入按下表及该方法语义。 |
| 返回语义 | 返回应用本地覆盖、默认值和归一规则后的有效策略 |
| 错误、前置条件与副作用 | 只读，不暴露完整机器配置；损坏配置报 `CONFIG_UNREADABLE` |
| Node 用法 | `await core.governance.getPolicy()`；实际 ID/版本/令牌取本轮公开来源，先判断结果信封。 |
| CLI 调用 | `ait version status --capabilities`；旧包可能不支持。 |

| 成功结果字段 | 类型 | 出现条件 | 语义 |
| --- | --- | --- | --- |
| data.generation_receipts | `{ enforcement: "report" \| "block"; }` | 所有成功结果 | 回执 enforcement 策略；此对象不包含核验结果或 findings。 |
| data.target_file_existence | `{ enforcement: "warn" \| "block"; }` | 所有成功结果 | 目标存在性检查策略。 |
| data.derives_residue | `{ enforcement: "warn" \| "block"; }` | 所有成功结果 | 既有正文需求提及与图关系不一致的诊断/策略，v1 不继续以正文声明关系。 |
| data.artifact_scopes | `{ prefix: string; parent_suffix: string; enforcement: "warn" \| "block"; exempt_paths: string[]; exempt_test_splits: string[]; }[]` | 所有成功结果 | 有效制品治理范围和历史策略；新核心约束不能靠目录豁免绕过。 |

| v1 新增结果 | 类型/规则 |
| --- | --- |
| data.capabilities | `Capabilities`，可省略。包含 `package_version` 和既有的八项能力 `spec_evolution`、`structured_graph`、`layered_acceptance`、`scoped_revert`、`failure_details`、`interface_review`、`publication_details`、`legacy_migration`。每项能力值为 `1`。随后列出可选能力。 |
| data.capabilities.chunk_readiness | `1`，可省略。值为 `1` 时，本运行时支持按 chunk 目标读取确认来源与就绪状态。见 `version.inspect` 与普通下层讨论。 |
| data.capabilities.context_references | `1`，可省略。值为 `1` 时，可为 analyze 或 `delivery.prepare` 选择 `contentMode:"references"`。 |
| data.capabilities.model_input | `1`，可省略。值为 `1` 时，可为规格 analyze、只读 FSD 接口审阅及 `delivery.prepare` 选择 `contentMode:"model"`，取得单份可直接阅读的正文与完整来源映射。缺省表明当前运行时未声明此能力；使用已有内联或引用载体。 |
| data.capabilities.direct_test_artifacts | `1`，可省略。值为 `1` 时支持 `ait-specgraph/2` 的直接 TEST 与按属主选择制品。另用 `version.status({version}).data.graph_schema` 判断所查版本格式。 |
| data.capabilities.graph_test_execution | `1`，可省略。值为 `1` 时支持共享项目运行器及当前图的逐项运行定义。另查本版图和 `acceptance.show()` 确定当前工作版的实际入口及必需项。 |
| 运行时判定 | getPolicy 失败时处理项目或配置错误。成功后逐项检查能力值是否为 `1`。旧实现可能省略可选能力或整个 `capabilities`。`package_version` 用于报告实际安装版本。 |
| 策略优先级 | v1工作版本强制新结构、上下文、回执、测试门禁；旧enforcement字段用于历史解释和既有报告，不得把report当作新版本可跳过。 |

| 迁移预检公开输出 | 类型 | 语义 |
| --- | --- | --- |
| data.migration | `MigrationPreflight`，可省略 | 基线为 `legacy-v019` 或旧 Node 图时返回来源、目标、实时基线指纹、`eligible` 与 `blockers`。旧 Node 图额外返回 `source_graph_schema:"ait-specgraph/1"` 与 `target_graph_schema:"ait-specgraph/2"`。有活动版本或缺已合入的 Node 基线时读取阻断清单。预检只读，实际转换在 `version.create` 核对两仓及本轮来源。 |
| 能力缺失 | 规则 | legacy_migration不为1或migration缺失时停止迁移，不手写配置。source fingerprint覆盖实际当前基线和制品原字节，不能复用D4离线报告hash充作实时值。 |

| 活动迁移预检 | 规则 |
| --- | --- |
| 已有活动版本 | eligible=false，blockers含ACTIVE_VERSION_EXISTS；baseline_fingerprint仍指原基线，不提供重置活动源指纹的入口。 |
| 只读边界 | 预检只读返回，不保存credential、不初始化、不刷新wrapper；getPolicy结果的完整字段结构保持。 |

### `core.guard.evaluate`

| 项目 | 规约 |
| --- | --- |
| 调用签名 | `core.guard.evaluate(input: GuardEvaluateInput): ApiResult<GuardDecision>` |
| 调用与缺省语义 | `toolName: string`；`input: unknown`，实际工具参数，字段本身必需 |
| 返回语义 | 同步纯判定，返回 `{ decision: "allow" \| "block", reason: string \| null }` |
| 错误、前置条件与副作用 | 不读文件/相位，不执行或拦截工具；输入形态非法返回 `USAGE_ERROR` |
| Node 用法 | `core.guard.evaluate({toolName:"write",input:{path:"src/file.ts"}})`；实际 ID/版本/令牌取本轮公开来源，先判断结果信封。 |
| CLI 调用 | 无一一对应的已定稿命令，不为展示方便虚构。 |

| 输入字段 | 类型 | 必填性 | 默认值及说明 |
| --- | --- | --- | --- |
| input.toolName | `string` | 必填 | 实际宿主工具名。 |
| input.input | `unknown` | 必填 | Guard 的实际工具参数；unknown 是已定稿的动态输入，并非漏定义。 |

| 成功结果字段 | 类型 | 出现条件 | 语义 |
| --- | --- | --- | --- |
| data.decision | `"block" \| "allow"` | 所有成功结果 | allow 或 block；allow 只表示本守卫没有明确阻断，不证明操作安全或符合全部流程。 |
| data.reason | `string \| null` | 所有成功结果 | 阻断或失败的解释；无原因时为 null，不应按文字匹配代替稳定错误码。 |

| 宿主工具映射 | 实际 input 形状 | 宿主责任 |
| --- | --- | --- |
| write / edit | {path:string}、{file_path:string} 或 {target_file:string}；可有其它真实工具参数 | ait-pi工具名不同先映射到write/edit，路径相对绑定项目根；每次真实执行前检查。 |
| shell | {command:string} 或 {cmd:string}；仅静态识别受管路径重定向 | pi的bash工具先映射为shell；动态变量、任意脚本不是完整安全分析，不能因allow认定安全。 |
| 未知工具/形状 | 没有明确可识别写入目标时allow | allow不是授权。宿主仍限制本次生成只写target_file；block必须阻止实际执行并展示reason。 |
| 保护范围 | project-docs/docs、versions、.meta | 这些路径只由AIT受控方法维护；不因普通源码不在保护范围就允许生成器任意写多个文件。 |


## 模型阅读载体的完整消费

调用 `core.governance.getPolicy()` 并核对 `capabilities.model_input === 1` 后，可在规格讨论、FSD 只读审阅和单个制品生成中显式选择 `model`。例如 PRD 分析用 `evolution.contentMode:"model"`，只读 FSD 审阅用 `{reviewContext:true,contentMode:"model"}`，生成用 `contentMode:"model"`（同时选普通根或 TEST 的真实属主）。原有省略、inline 及 references 调用继续使用各自的类型和载体。模型阅读载体在讨论与审阅中以 `model_input` 返回，内存生成也使用 `model_input`；文件生成指针的 `bundle_path` 是同一对象的完整 UTF-8 JSON。CLI 对应 `--evolution-file` 中的 analyze 选择、`ait fsd confirm --review-context --content-mode model` 和 `ait codegen prepare <owner> --content-mode model`。

`ModelInput.mode` 固定为 `"model-input"`。`text` 保留来源身份及用途、共享位置和实际正文，可直接交给模型；调用方只将该 `text` 送给模型，不将 `sources` 再展开为重复材料。每个 `sources[]` 保留本次来源 ID、`view`、`roles` 和有序 `ranges`。一个范围 `[startByte,endByte]` 按 `text` 的 UTF-8 字节计，起点包含、终点排除。按原顺序连接一项的各个区间可完整还原该来源。多个来源共享一段文字时仍保留各自的身份；范围不得排序或去重。讨论的版本、来源修订及投影继续通过 `evolution` 的各项来源与变更记录取得，审阅保留其原版本和来源身份，生成在 `Generation context` 来源中记录实际版本、来源投影及文件状态。`ranges:[]` 或空区间可还原空正文，原始变更中不存在的一侧用 `before_ref:null` 或 `after_ref:null` 表示。接口审阅的 `sourceId` 与 `startLine`、`endLine` 仍对应各原始来源和还原原文的行号，不以共享正文的全局行号代替。

下面的三个函数由宿主在相同的真实项目 client 上调用。`model` 回调只接收共享正文，宿主将真实的分析决定或者审阅结果与公开返回的原身份组合。`readModelSource` 用于核对原文、审阅定位和生成目标状态，不需要调用方将还原后的材料再次发送给模型。

```ts
import type { ApiResult, CoreApi, EvolutionApply, EvolutionWrittenResult, GenerationReceipt, ModelInput, ModelInterfaceReviewContext } from "ait-core";
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

function modelResult<T extends object>(result: ApiResult<T>): T {
  if (!result.ok) throw Object.assign(new Error(result.error), { code: result.code, details: result.details });
  return result.data;
}

async function requireModelInput(core: CoreApi): Promise<void> {
  const policy = modelResult(await core.governance.getPolicy());
  if (policy.capabilities?.model_input !== 1) throw new Error("当前运行时未报告模型阅读载体能力");
}

export function readModelSource(carrier: ModelInput, sourceIndex: number): string {
  if (!Number.isSafeInteger(sourceIndex) || sourceIndex < 0) throw new RangeError("无效来源索引");
  const source = carrier.sources[sourceIndex];
  if (source === undefined) throw new RangeError("来源索引越界");
  const bytes = Buffer.from(carrier.text, "utf8");
  const boundary = (offset: number): boolean =>
    offset === bytes.byteLength || (bytes.readUInt8(offset) & 0xc0) !== 0x80;
  return source.ranges.map(([startByte, endByte]) => {
    if (![startByte, endByte].every(Number.isSafeInteger) || startByte < 0 ||
        endByte < startByte || endByte > bytes.byteLength || !boundary(startByte) || !boundary(endByte)) {
      throw new RangeError("无效 UTF-8 来源区间");
    }
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
      .decode(bytes.subarray(startByte, endByte));
  }).join("");
}

// 当前活动版的唯一 PRD 根 id 来自 graph.export 或首次建版设计。
export async function discussPrdWithModel(
  core: CoreApi, id: string, userRequest: string,
  model: (text: string) => Promise<Pick<EvolutionApply, "decisions" | "graph">>,
): Promise<{ written: EvolutionWrittenResult; firstSource: string | null }> {
  await requireModelInput(core);
  const discussion = modelResult(await core.prd.create({ id,
    evolution: { protocol: "spec-evolution/1", kind: "analyze", userRequest, contentMode: "model" },
  }));
  const proposal = await model(discussion.model_input.text);
  const source = discussion.evolution.sources[0];
  const firstSource = source === undefined ? null
    : readModelSource(discussion.model_input, source.content_ref);
  const written = modelResult(await core.prd.create({ id, contextToken: discussion.context_token,
    evolution: { protocol: "spec-evolution/1", kind: "apply", userRequest,
      decisions: proposal.decisions, graph: proposal.graph },
  }));
  if (written.mode !== "written" || written.evolution === undefined) throw new Error("未取得本次实际写入结果");
  return { written: { ...written, evolution: written.evolution }, firstSource };
}

// FSD 分层确认前读取审阅材料，此函数不冻结阶段。
export async function readModelReview(core: CoreApi, model: (text: string) => Promise<void>): Promise<{ review: ModelInterfaceReviewContext; firstSource: string | null }> {
  await requireModelInput(core);
  const review = modelResult(await core.fsd.confirm({ reviewContext: true, contentMode: "model" }));
  await model(review.model_input.text);
  const source = review.sources[0];
  const firstSource = source === undefined ? null : readModelSource(review.model_input, source.content_ref);
  return { review, firstSource };
}

function modelRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validModelInput(value: unknown): value is ModelInput {
  return modelRecord(value) && value.mode === "model-input" && typeof value.text === "string" &&
    Array.isArray(value.sources) && value.sources.every(source => modelRecord(source) &&
      typeof source.id === "string" && (source.view === "before" || source.view === "current") &&
      Array.isArray(source.roles) && source.roles.every(role => typeof role === "string") &&
      Array.isArray(source.ranges) && source.ranges.every(range => Array.isArray(range) &&
        range.length === 2 && range.every(Number.isSafeInteger)));
}

function checkModelTarget(carrier: ModelInput, target: string): "loaded" | "absent" {
  const contextIndex = carrier.sources.findIndex(source => source.id === "Generation context");
  const context: unknown = JSON.parse(readModelSource(carrier, contextIndex));
  if (!modelRecord(context) || context.target !== target || !Array.isArray(context.artifacts)) {
    throw new Error("模型交付缺少完整目标身份");
  }
  const observation: unknown = context.artifacts.find((entry: unknown) =>
    modelRecord(entry) && entry.target_file === target);
  if (!modelRecord(observation) || typeof observation.id !== "string") throw new Error("缺少目标文件状态");
  const artifactIndex = carrier.sources.findIndex(source => source.id === observation.id && source.roles.includes("target"));
  const current = readModelSource(carrier, artifactIndex);
  if (observation.state === "absent" && current === "" && observation.sha256 === null && observation.bytes === 0) {
    return "absent";
  }
  if (observation.state !== "loaded") throw new Error("目标文件无法用于生成");
  const bytes = Buffer.from(current, "utf8");
  if (bytes.byteLength !== observation.bytes || createHash("sha256").update(bytes).digest("hex") !== observation.sha256) {
    throw new Error("当前制品原字节与交付中的状态不符");
  }
  return "loaded";
}

// 本轮 tdd.confirm 成功后，从同版有效图选出实际 ownerChunkId。
// model 只接收 text；writeTarget 由宿主限制为本次唯一目标。
export async function generateWithModel(
  core: CoreApi, version: string, ownerChunkId: string, output: "memory" | "file",
  model: (text: string) => Promise<string>,
  writeTarget: (targetFile: string, content: string) => Promise<void>,
): Promise<GenerationReceipt> {
  await requireModelInput(core);
  const request = { version, ownerChunkId, contentMode: "model" } as const;
  const delivery = output === "file"
    ? modelResult(await core.delivery.prepare({ ...request, output: "file" }))
    : modelResult(await core.delivery.prepare({ ...request, output: "memory" }));
  const raw = "bundle_path" in delivery ? await readFile(delivery.bundle_path) : Buffer.from(JSON.stringify({
    mode: delivery.model_input.mode, text: delivery.model_input.text, sources: delivery.model_input.sources,
  }), "utf8");
  if (delivery.version !== version || (delivery.owner_chunk_id ?? delivery.tdd_root) !== ownerChunkId ||
      raw.byteLength !== delivery.bytes || createHash("sha256").update(raw).digest("hex") !== delivery.sha256) {
    throw new Error("交付身份或完整载体字节校验失败");
  }
  const carrier: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
  if (!validModelInput(carrier)) throw new Error("缺少完整模型阅读载体");
  // 核对本次来源映射对原文的合法 UTF-8 范围，不向模型重复展开。
  carrier.sources.forEach((_, index) => { readModelSource(carrier, index); });
  const state = checkModelTarget(carrier, delivery.target_file);
  if ("target_state" in delivery && delivery.target_state !== state) throw new Error("目标状态与交付不符");
  const generated = await model(carrier.text);
  await writeTarget(delivery.target_file, generated);
  const receipt = modelResult(await core.generation.registerReceipt({ generationToken: delivery.generation_token }));
  if (receipt.version !== version || (receipt.owner_chunk_id ?? receipt.tdd_root) !== ownerChunkId ||
      receipt.target_file !== delivery.target_file || receipt.bundle_sha256 !== delivery.sha256) {
    throw new Error("回执与本次交付不符");
  }
  return receipt;
}

const shared: ModelInput = { mode: "model-input", text: "前需求😀后", sources: [
  { id: "example", view: "current", roles: ["target"], ranges: [[3, 9], [9, 13]] },
] };
if (readModelSource(shared, 0) !== "需求😀") throw new Error("UTF-8 来源范围不匹配");
```

已开始分析但需要选择更多真实依赖时，仍按本方法原参数重新 analyze；实际 apply 使用同一讨论意图、令牌和必要原始诉求，省略 `contentMode`。下层可用 `upstream_changes` 的 `before_ref`、`after_ref` 取得该确认来源的前后原文，例如 `change.before_ref === null ? null : readModelSource(discussion.model_input, change.before_ref)`，源索引为 0 同样有效。FSD 审阅的 `review.request_fingerprint`、`targets` 和 `sources[].source_id` 按原提交协议形成 `review`，调用 `core.fsd.confirm({review:submission})` 才实际确认，不传 model 选择。生成例的 `bytes` 和 `sha256` 校验整份载体，目标路径从交付和同次正文的状态中共同核对。需要删除已批准目标时显式 `artifactAction:"delete"`，所选模型载体仍使用相同规则，按真实文件不存在登记删除回执；见退役示例。任何非法 mode 或把 model 选择用于 apply 或审阅提交都返回 `USAGE_ERROR`，来源缺失/损坏或生成阶段无效则保留该入口的具体错误。

## 完整公开类型

下列定义闭合本文47个方法的输入、结果及其全部包内引用；TypeScript 标准工具类型无需额外模块。消费者从 `ait-core` 包根导入公开类型，不需要源码或私有元数据。`ControlledInput`、`ChangeSource` 与 `Migration` 用于展示公开类型之间的关系。字段可省略/null/联合分支以声明为准；动态业务数据用 `Record<string,unknown>` 或 `unknown` 时保留其开放含义，不能猜成未列出的授权字段。

```ts

export type VersionPhase="empty"|"prd_locked"|"impl_locked"|"coding"|"prd-creating"|"prd-confirm"|"fsd-creating"|"fsd-confirm"|"tdd-creating"|"tdd-confirm"|"version-confirmed"|"merged"|"recovery-pending";
export interface BaselineChunkEntry {id:string;file:string;heading:string;level:number;summary:string|null;metadata:Record<string,unknown>;}
export interface BaselineIndex {version:number;scope:"global";updated:string|null;chunks:BaselineChunkEntry[];}
export interface Spec {uri:string;title:string;type:string;version:string;chunk_id:string;file:string;metadata:Record<string,unknown>;}
export interface StoredEdge {src:string;dst:string;rel:string;weight:number;metadata:Record<string,unknown>;}
export interface SpecGraph {version:number;updated:string|null;specs:Spec[];edges:StoredEdge[];}
export type ArtifactOwnerIdentity =
  | { tdd_root: string; owner_chunk_id?: never; owner_file?: never; owner_kind?: never }
  | { tdd_root: string; owner_chunk_id: string; owner_file: string; owner_kind: "tdd-root" }
  | { tdd_root?: never; owner_chunk_id: string; owner_file: string; owner_kind: "fsd-test" | "tdd-test" };

export type GenerationReceipt = ArtifactOwnerIdentity & {
  version: string | null;
  target_file: string;
  bundle_sha256: string;
  artifact_sha256: string;
  generated_at: string;
};

export interface GenerationVerification {
  enforcement: "report" | "block";
  passed: boolean;
  findings: (ArtifactOwnerIdentity & { code: string; target_file: string; message: string })[];
}

export interface CloneInput {
  docsUrl: string;
  hostUrl?: string;
  branch?: string;
  docsBranch?: string;
}

export interface ClonedRepository {
  path: string;
  url: string;
  branch: string;
  commit: string;
}

export interface CloneResult {
  directory: string;
  resumed: boolean;
  host: ClonedRepository;
  docs: ClonedRepository;
  wrapper: string;
  warnings: string[];
}

export interface RepositoryReference {
  url: string;
  branch?: string;
}

export interface RepositoriesConfig {
  schema_version: 1;
  host: RepositoryReference;
  docs: RepositoryReference & { path: "project-docs" };
}

export interface RepositoriesResult {
  path: string;
  repositories: RepositoriesConfig;
}

export interface SetRepositoriesInput {
  hostUrl: string;
  docsUrl: string;
  hostBranch?: string;
  docsBranch?: string;
}

export interface GovernanceFinding {
  code: string;
  message: string;
  chunkId?: string;
  file?: string;
  targetFile?: string;
  enforcement: "warn" | "block";
}

export interface EdgeRef {
  src: string;
  dst: string;
  rel: EdgeRel;
}

export interface SkipContextAudit {
  skip_context: true;
  at: string;
}

export interface Violation {
  code: string;
  message: string;
  chunkId?: string;
  file?: string;
  enforcement?: "block" | "warn";
}

export interface GuardDecision {
  decision: "allow" | "block";
  reason: string | null;
}

export interface LayerCounts {
  working: number;
  staged: number;
  committed: number;
}

export interface SearchHit {
  chunkId: string;
  file: string;
  heading: string;
  version: string | null;
  matches: { line: number; text: string }[];
}

export type EdgeRel = "derives" | "decomposes" | "details" | "depends_on";

export interface ViewEdge {
  src: string;
  dst: string;
  rel: string;
  metadata: Record<string, unknown>;
}

export interface ImpactResult {
  found: boolean;
  impacted: string[];
  count: number;
}

export interface PushResult {
  status: "pushed" | "nothing" | "failed" | "not_applicable";
  detail: string;
}

export type BackfillSkipReason =
  | "no_anchor"
  | "tag_present"
  | "no_docs_commit"
  | "tag_failed";

export interface BackfillSkip {
  version: string;
  reason: BackfillSkipReason;
}

export interface BackfillTagsResult {
  backfilled: string[];
  skipped: BackfillSkip[];
  git: "committed" | "unavailable";
}

export type InterfaceReviewCriterion =
  | "D19.01"
  | "D19.02"
  | "D19.03"
  | "D19.04"
  | "D19.05"
  | "D19.06"
  | "D19.07"
  | "D19.08"
  | "D19.09"
  | "D19.10"
  | "D19.11"
  | "D19.12";

export type ReviewScenarioKind =
  | "success"
  | "invalid_input"
  | "state_boundary"
  | "failure_recovery"
  | "compatibility";

export interface ReviewAnchor {
  sourceId: string;
  startLine: number;
  endLine: number;
}

export interface ReviewScenario {
  id: string;
  kind: ReviewScenarioKind;
  api: string;
  inputJson: string;
  expectedResultJson: string;
  continuation: string;
  basis: ReviewAnchor[];
}

export interface InterfaceReviewCheck {
  criterion: InterfaceReviewCriterion;
  verdict: "supported" | "not_applicable" | "blocked";
  rationale: string;
  anchors: ReviewAnchor[];
}

export interface InterfaceReviewItem {
  targetChunk: string;
  sourceFingerprint: string;
  checks: InterfaceReviewCheck[];
  scenarios: ReviewScenario[];
}

export interface InterfaceReviewSubmission {
  protocol: "interface-review/1";
  mutationId: string;
  requestFingerprint: string;
  reviewer: { kind: "human" | "model"; identity: string };
  items: InterfaceReviewItem[];
}

export interface InterfaceReviewSource {
  source_id: string;
  chunk_id: string;
  file: string;
  hash: string;
  content: string;
}

export interface InterfaceReviewTarget {
  target_chunk: string;
  source_fingerprint: string;
  criteria: InterfaceReviewCriterion[];
  required_scenario_kinds: ReviewScenarioKind[];
}

export interface InterfaceReviewContext {
  protocol: "interface-review/1";
  version: string;
  rule_version: "D19/1";
  request_fingerprint: string;
  targets: InterfaceReviewTarget[];
  sources: InterfaceReviewSource[];
}

export interface InterfaceReviewStatus {
  protocol: "interface-review/1";
  state: "stale" | "missing" | "blocked" | "pending" | "valid";
  request_fingerprint: string;
  required_targets: string[];
  valid_targets: string[];
  issues: {code:string;message:string;severity:"block"|"warning";file?:string;chunk?:string;field?:string;line?:number}[];
}

export interface VersionMergeResult {
  version: string;
  merged_chunks: string[];
  commit: string | null;
  git: "committed" | "unavailable";
  tag_created: boolean;
  plan_fingerprint: string;
  generation_receipts: GenerationVerification;
  warnings: GovernanceFinding[];
}

export interface GitCredentialRequest {
  url: string;
  operation: "read" | "write";
  reason: "missing" | "rejected" | "denied" | "unknown";
  username?: string;
  attempt: number;
  canStore: boolean;
}

export interface GitCredentialResponse {
  username: string;
  password: string;
  /** Explicit informed consent to enable Git's standard plaintext credential store for this remote. */
  storage?: "store";
}

export type GitCredentialHandler = (
  request: GitCredentialRequest,
) =>
  | GitCredentialResponse
  | null
  | Promise<GitCredentialResponse | null>;

export interface GitAuthenticationOptions {
  onCredential?: GitCredentialHandler;
  username?: string;
}

export interface FailureIssue {
  code: string;
  message: string;
  chunk_id?: string;
  file?: string;
}

export interface FailureDetails {
  effect: "none" | "rolled_back" | "partial";
  retryable: boolean;
  issues: FailureIssue[];
}

export interface ApiFailure {
  ok: false;
  code: string;
  error: string;
  details?: FailureDetails;
}

/** Runtime validation enforces this reserved code's absence of details. */
export interface TransportResultUnknown {
  ok: false;
  code: "TRANSPORT_RESULT_UNKNOWN";
  error: string;
  details?: never;
}

export type ApiResult<T extends object> =
  | { ok: true; data: T }
  | ApiFailure;

export type R<T extends object> = Promise<ApiResult<T>>;

/** Generic argv result; named API methods retain their precise business DTO. */
export type CoreResult = ApiResult<Record<string, unknown>>;

/** Only the CLI uses this projection; the API always returns the complete DTO. */
export interface CliPresentation {
  format: "yaml" | "json";
  projection: "baseline-items";
}

export type CliDispatchResult =
  | { ok: true; data: Record<string, unknown>; presentation?: CliPresentation }
  | ApiFailure;

export type ProgressStage =
  | "read"
  | "validate"
  | "assemble"
  | "write_bundle"
  | "register_delivery"
  | "acceptance"
  | "git"
  | "persist";

export type ProgressStatus = "started" | "completed" | "failed";

export interface CoreProgressEvent {
  operationId: string;
  operation: string;
  stage: ProgressStage;
  status: ProgressStatus;
}

export interface CoreApiOptions {
  onProgress?: (event: CoreProgressEvent) => void;
  onCredential?: GitCredentialHandler;
  gitUsername?: string;
}

export type Direction = "in" | "out" | "both";
export type LayerScope = "prd" | "fsd" | "tdd";
export type SearchScope = "baseline" | "all";
export type StateFormat = "markdown" | "json";
export type GitAvailability = "committed" | "unavailable";

export interface InitInput {
  name?: string;
  check?: boolean;
  refreshWrapper?: boolean;
}

export interface VersionInput {
  version: string;
}

export interface OptionalVersionInput {
  version?: string;
}

export interface VersionRevertInput extends VersionInput {
  confirm?: boolean;
  rollback?: RollbackScope;
  preview?: boolean;
  expectedFingerprint?: string;
}

export interface VersionCreateInput extends VersionInput {
  migration?: MigrationRequest;
}

export type VersionMutationInput = VersionInput;

export interface InspectVersionInput extends VersionInput {
  includeReviewContext?: boolean;
}

export type VersionInspectInput = InspectVersionInput;

/** Compatibility input; new-profile writers use the controlled branches. */
export interface LegacyDocumentInput {
  id: string;
  parent?: string;
  content?: string;
  action?: "add" | "modify";
  overrides?: string;
  contextToken?: string;
  skipContext?: boolean;
  file?: string;
}

type ControlledInput<T, Request, Apply extends EvolutionApply = OrdinaryEvolutionApply> =
  | (T & { evolution?: never })
  | (Omit<T, "content" | "action" | "overrides" | "skipContext" | "contextToken"> & {
      content?: never;
      action?: never;
      overrides?: never;
      skipContext?: never;
    } & (
      | { evolution: EvolutionAnalyze & Request; contextToken?: never }
      | { evolution: Apply & Request; contextToken: string }
    ));

export type DocumentInput = ControlledInput<LegacyDocumentInput, { userRequest?: never }>;

type TddInput = ControlledInput<LegacyDocumentInput, { userRequest?: never }, EvolutionApply>;

export type PrdInput = ControlledInput<Omit<LegacyDocumentInput, "parent">, {
  userRequest: string;
  originId?: never;
  originResolution?: never;
}>;

export type LegacyDecomposeInput = Omit<LegacyDocumentInput, "id" | "parent"> & {
  parentSplit: string;
  childRootId: string;
};

export type DecomposeInput = ControlledInput<LegacyDecomposeInput, { userRequest?: never }>;

export type LayerRevertInput = Record<string, never>;

export type FsdConfirmInput =
  | { reviewContext: true; contentMode?: "model"; review?: never }
  | { reviewContext?: false; contentMode?: never; review?: InterfaceReviewSubmission };

export type ContentMode = "inline" | "references" | "model";

export type DeliveryPrepareInput = (
  | { tddRootId: string; ownerChunkId?: never }
  | { ownerChunkId: string; tddRootId?: never }
) & {
  contentMode?: ContentMode;
  version?: string;
  output?: "memory" | "file";
  artifactAction?: "delete";
};

export interface GraphQueryInput {
  target: string;
  direction?: Direction;
  rels?: EdgeRel[];
  version?: string;
  /** Defaults to false; original edges remain separate from current edges. */
  includePendingOrigins?: boolean;
}

/** This graph-only flag is not accepted by ordinary state/version inputs. */
export interface GraphExportInput {
  version?: string;
  includePendingOrigins?: boolean;
}

export interface GraphImpactInput {
  target: string;
}

export interface SearchInput {
  query: string;
  scope?: SearchScope;
  regexp?: boolean;
}

export interface BaselineSummaryInput {
  scope?: LayerScope;
}

export interface StateSaveInput extends OptionalVersionInput {
  format?: StateFormat;
}

// The runner shape is available as NonNullable<AcceptanceSetInput["runner"]>.
// Single file: file. Single group: group + list. Multiple runs for one TEST: session, with list for any group.
interface ProjectTestRunner {
  protocol: "ait-test-runner/1";
  file: string[];
  group?: string[];
  list?: string[];
  session?: string[];
  prepare?: Record<string, string[]>;
  timeoutMs?: number;
}

export type AcceptanceSetInput =
  | { command: string; plan?: AcceptancePlan; runner?: never }
  | { runner: ProjectTestRunner; command?: never; plan?: never };

export interface PushInput {
  dryRun?: boolean;
}

export interface GenerationReceiptInput {
  generationToken: string;
  artifactAction?: "delete";
}

export type GenerationStatusInput = VersionInput & (
  | { tddRootId?: string; ownerChunkId?: never }
  | { ownerChunkId: string; tddRootId?: never }
);

export interface GuardEvaluateInput {
  toolName: string;
  input: unknown;
}

export interface DocumentVersionResult {
  version: string;
}

export interface ProjectCheckResult {
  ok: boolean;
  missing: string[];
  wrapper_issue?: "missing" | "not_executable" | "mismatch";
  project_model?: ProjectModel | null;
  specification_state?: SpecificationState;
}

export type ProjectModel = "legacy-v019" | Profile;
export type SpecificationState = "uninitialized" | "empty" | "populated" | "invalid";

export interface InitResult { createdFiles:string[]; chunks:number; specs:number; status:"fresh"|"existing"; files:Record<string,string>; skipped:string[]; project_model?:ProjectModel|null; specification_state?:SpecificationState; }

export type InitResponse = InitResult | ProjectCheckResult;

export interface VersionCreateResult {
  version: string;
  created_at: string;
  based_on: string | null;
  graph_schema?: "ait-specgraph/1" | "ait-specgraph/2";
  interface_profile?: Profile;
  migration?: MigrationVersion;
}

export interface VersionCommitResult {
  committed: string[];
  changes: string[];
}

export interface VersionStatus {
  version: string;
  phase: VersionPhase;
  working: string[];
  staged: string[];
  committed: string[];
  by_action: Record<string, number>;
  graph_schema?: "ait-specgraph/1" | "ait-specgraph/2";
  pending_origins?: PendingOriginView[];
}

export type DeliveryMetadata = ArtifactOwnerIdentity & {
  sha256: string;
  bytes: number;
  version: string | null;
  target_file: string;
  source_file: string;
  generation_token: string;
};

export type MemoryDelivery = DeliveryMetadata & {
  content: string;
  target_state: "loaded" | "absent" | "unreadable";
};

export type ModelMemoryDelivery = DeliveryMetadata & {
  model_input: ModelInput;
  target_state: "loaded" | "absent" | "unreadable";
};

export type DeliveryPointer = DeliveryMetadata & { bundle_path: string };

export type TddRootGenerationToken = string & {
  readonly __aitTddRootGenerationToken: unique symbol;
};

export type TddRootDelivery<T extends object> = T & {
  tdd_root: string;
  generation_token: TddRootGenerationToken;
};

export interface DepsResult extends PendingGraphExtension {
  found: boolean;
  target: string;
  direction: Direction;
  edges: ViewEdge[];
}

export interface ValidationReport {
  version: string;
  passed: boolean;
  violations: Violation[];
  policy_violations: GovernanceFinding[];
  warnings: GovernanceFinding[];
  target_file_missing: GovernanceFinding[];
  derives_residue: GovernanceFinding[];
}

export interface SearchResult {
  query: string;
  count: number;
  hits: SearchHit[];
}

export interface BaselineSummaryItem {
  id: string;
  heading: string;
  summary: string | null;
}

export interface BaselineSummary {
  scope: "all" | LayerScope;
  items: BaselineSummaryItem[];
}

export interface BaselineStats {
  docs: { prd: number; fsd: number; tdd: number };
  chunks: number;
  edges: Record<EdgeRel, number>;
  versions: string[];
}

export interface StatePanel {
  version: string;
  title: string | null;
  phase: string;
  prd_locked: boolean;
  impl_locked: boolean;
  merged: boolean;
  working: string[];
  staged: string[];
  committed: string[];
  by_action: Record<string, number>;
  prd_chunks: string[];
  fsd_chunks: string[];
  tdd_chunks: string[];
  pending_origins?: PendingOriginView[];
  counts: {
    working: number;
    staged: number;
    committed: number;
    prd: number;
    fsd: number;
    tdd: number;
  };
}

export interface MarkdownState {
  version: string;
  format: "markdown";
  content: string;
  pending_origins?: PendingOriginView[];
}

export interface SessionContext { project_root:string; active_version:string|null; phase:VersionPhase|null; layers:{prd:LayerCounts;fsd:LayerCounts;tdd:LayerCounts}; baseline_empty:boolean; text:string; pending_origins?:PendingOriginView[]; }

export type StateSaveResult = (StatePanel | MarkdownState) & { saved_to: string };

export interface AcceptanceConfigResult {
  command: string | null;
  layered?: AcceptanceStatus;
}

export interface VersionSummary {
  version: string;
  title: string | null;
  phase: VersionPhase;
  merged: boolean;
  created_at: string;
  merged_at: string | null;
  based_on: string | null;
}

export interface VersionListResult {
  versions: VersionSummary[];
}

export interface VersionInspection {
  version: string;
  phase: VersionPhase;
  based_on: string | null;
  confirmation: {
    state: "missing" | "valid" | "stale" | "not_applicable";
    plan_fingerprint: string | null;
    current_fingerprint: string | null;
    planned_operations: number;
  };
  bindings: {
    docs_ref: string | null;
    docs_commit: string | null;
    code_base: string | null;
    code_result: string | null;
    docs_anchor_resolvable: boolean | null;
    host_anchor_resolvable: boolean | null;
  };
  recovery: {
    state: "none" | "recorded";
    phase: "prepared" | "applying" | "compensating" | "recovery_pending" | null;
    diagnostic: string | null;
  };
}

export type GenerationItemStatus = ArtifactOwnerIdentity & {
  target_file: string;
  delivery_present: boolean;
  receipt_present: boolean;
  artifact_state: "loaded" | "absent" | "unreadable";
  artifact_sha256: string | null;
  receipt_artifact_sha256: string | null;
  findings: Array<{ code: string; message: string }>;
};

export interface GenerationStatus {
  version: string;
  enforcement: "report" | "block";
  items: GenerationItemStatus[];
  retirements?: RetirementStatus[];
  /** Unresolved sources are not approved artifact deletion obligations. */
  pending_origin_targets?: PendingOriginTarget[];
}

export type TddRootGenerationStatus = Omit<GenerationStatus, "items" | "retirements" | "pending_origin_targets"> & {
  items: (GenerationItemStatus & { tdd_root: string })[];
  retirements?: (RetirementStatus & { tdd_root: string })[];
  pending_origin_targets?: (PendingOriginTarget & { tdd_root: string })[];
};

export interface EffectiveGovernancePolicy {
  generation_receipts: { enforcement: "report" | "block" };
  target_file_existence: { enforcement: "warn" | "block" };
  derives_residue: { enforcement: "warn" | "block" };
  artifact_scopes: Array<{
    prefix: string;
    parent_suffix: string;
    enforcement: "warn" | "block";
    exempt_paths: string[];
    exempt_test_splits: string[];
  }>;
  capabilities?: Capabilities;
  migration?: MigrationPreflight;
}

export type Profile = "spec-evolution/1";

/** Presence of a capability is a verified runtime promise, not version guessing. */
export interface Capabilities {
  direct_test_artifacts?: 1;
  spec_evolution: 1;
  structured_graph: 1;
  layered_acceptance: 1;
  scoped_revert: 1;
  failure_details: 1;
  interface_review: 1;
  publication_details: 1;
  legacy_migration: 1;
  chunk_readiness?: 1;
  context_references?: 1;
  model_input?: 1;
  graph_test_execution?: 1;
  package_version: string;
}

export interface Placement {
  file: string;
  after_chunk: string | null;
}

export interface NodeInput {
  id: string;
  file: string;
  layer: DocLayer;
  containing_chunk: string | null;
  role: "root" | "responsibility" | "test";
}

export type DocLayer = "prd" | "fsd" | "tdd";

export type Decision = { id: string; reason: string } & (
  | { action: "add"; content: string; placement: Placement }
  | { action: "modify"; before_hash?: string; content: string; placement?: Placement }
);

export interface EdgeInput {
  src: string;
  dst: string;
  rel: EdgeRel;
}

export type ArtifactInput = (
  | { tdd_root: string; owner_chunk?: never }
  | { owner_chunk: string; tdd_root?: never }
) & { target_file: string };

interface TestRunExecution {
  select: "file" | { group: string };
  after?: { test: string; run: string }[];
  prepare?: string[];
  timeoutMs?: number;
}

export type TestBinding = {
  test_chunk: string;
  kind: "unit" | "module";
  subjects: string[];
  child_tests: string[];
  unit_targets: string[];
} & (
  | { test_tdd_roots: string[]; runs: { id: string; test_tdd_root: string; scenario_chunk: string | null; execution?: never }[] }
  | { test_tdd_roots: []; runs: { id: string; test_tdd_root?: never; scenario_chunk: string | null; execution?: TestRunExecution }[] }
);

export interface InterfaceBinding {
  boundary_chunk: string;
  symbol: string;
  definition_chunk: string;
  implementation_chunk: string;
  project_public?: true;
}

export interface DependencyUse {
  consumer_chunk: string;
  provider_chunk: string;
  symbols: string[];
  boundary_consumer: string;
  boundary_provider: string;
}

export interface GraphChanges {
  nodes: { set: NodeInput[]; remove: string[] };
  add: EdgeInput[];
  remove: EdgeInput[];
  artifacts: { set: ArtifactInput[]; remove: string[] };
  tests: { set: TestBinding[]; remove: string[] };
  interfaces: {
    set: InterfaceBinding[];
    remove: { boundary_chunk: string; symbol: string }[];
  };
  uses: {
    set: DependencyUse[];
    remove: { consumer_chunk: string; provider_chunk: string; symbol: string }[];
  };
}

export interface EvolutionAnalyze {
  protocol: Profile;
  kind: "analyze";
  contentMode?: "inline";
  userRequest?: string;
  includeChunkIds?: string[];
  /** Zero or one frozen unowned artifact path; migration TDD current scope only. */
  includeArtifactPaths?: string[];
  originId?: string;
  originResolution?: never;
  decisions?: never;
  graph?: never;
  migration?: never;
  testInputCorrection?: never;
}

type EvolutionApplyFields = {
  protocol: Profile;
  kind: "apply";
  contentMode?: never;
  userRequest?: string;
  includeChunkIds?: string[];
  /** Must match the original analyze selection and context token. */
  includeArtifactPaths?: string[];
};

type OrdinaryEvolutionApply = EvolutionApplyFields & {
  decisions: Decision[];
  graph: GraphChanges;
  migration?: MigrationDispositions;
  testInputCorrection?: never;
} & (
  | { originId?: never; originResolution?: never }
  | { originId: string; originResolution: OriginResolutionInput }
);

type EmptyGraphChanges = {
  [Section in keyof GraphChanges]: GraphChanges[Section] extends unknown[]
    ? []
    : { [Edit in keyof GraphChanges[Section]]: [] };
};

type TestInputCorrectionApply = EvolutionApplyFields & {
  /** Only tdd.create accepts this branch. Each string must be nonempty. */
  testInputCorrection: { inputFile: string; testFile: string; reason: string };
  decisions: [];
  graph: EmptyGraphChanges;
  migration?: never;
  originId?: never;
  originResolution?: never;
};

export type EvolutionApply = OrdinaryEvolutionApply | TestInputCorrectionApply;

export interface OriginResolutionInput {
  action: "retain" | "modify" | "delete";
}

export type EvolutionInput = EvolutionAnalyze | EvolutionApply;

export interface SourceItem {
  id: string;
  file: string;
  version: string;
  view: "before" | "current";
  state: "active" | "retiring";
  hash: string;
  content: string;
  roles: ("requirement" | "ancestor" | "target" | "dependency" | "test")[];
  origins: string[];
  projection: "document" | "content" | "public-interface";
  covered_chunks: { id: string; file: string; version: string; hash: string }[];
  continuation?: { origin_id: string; status: "pending-origin" };
}

/** Source identity and byte ranges only; full original text stays in SourceItem. */
export interface PendingOriginView {
  id: string;
  status: "pending-origin";
  version: { kind: "baseline" } | { kind: "version"; id: string };
  source_revision: string;
  slice_id: string;
  root_id: string;
  file: string;
  layer: "fsd" | "tdd";
  document_sha256: string;
  isolation: { kind: "structural" | "dependency"; provider_roots: string[] };
  chunks: {
    id: string;
    file: string;
    document_sha256: string;
    range: { id: string; startByte: number; endByte: number; sha256: string };
  }[];
  artifact: { tdd_root: string; target_file: string } | null;
  caused_by: { base_revision: string; changes_sha256: string; layer: DocLayer };
}

export interface PendingOriginEdge {
  origin_id: string;
  version: { kind: "baseline" } | { kind: "version"; id: string };
  source_revision: string;
  src: string;
  dst: string;
  rel: EdgeRel;
}

/** These optional fields are omitted unless the graph query explicitly asks. */
export interface PendingGraphExtension {
  pending_origins?: PendingOriginView[];
  origin_edges?: PendingOriginEdge[];
}

export type GraphExportResult = SpecGraph & PendingGraphExtension;

export type PendingOriginTarget = ArtifactOwnerIdentity & {
  origin_id: string;
  target_file: string;
  status: "blocked-pending-origin";
};

export interface PendingScope {
  root_id: string;
  file: string;
  layer: DocLayer;
  causes: string[];
  reason: string;
  targets?: {
    id: string;
    state: "ready" | "blocked";
    blocked_by: string[];
    sources: {
      source_id: string;
      confirmation_id: string | null;
      batch_id: string;
    }[];
  }[];
}

export interface EvolutionContext {
  protocol: Profile;
  original_request: string;
  source_revision: string;
  upstream_changes?: {
    batch_id: string;
    source_id: string;
    source_revision: string;
    revision: string;
    target_ids: string[];
    reasons: string[];
    before: string | null;
    after: string | null;
  }[];
  scope: { root_id: string; file: string; layer: DocLayer };
  required_decisions: { id: string; before_hash: string }[];
  sources: SourceItem[];
  relations: EdgeInput[];
  before_relations: EdgeInput[];
  pending: PendingScope[];
  bindings: { artifacts: ArtifactInput[]; tests: TestBinding[] };
  before_bindings: { artifacts: ArtifactInput[]; tests: TestBinding[] };
  interfaces: InterfaceBinding[];
  dependency_uses: DependencyUse[];
  before_interfaces: InterfaceBinding[];
  before_dependency_uses: DependencyUse[];
  required_test_targets: string[];
  allowed_new_root: string;
  migration?: MigrationContext;
  pending_origins?: PendingOriginView[];
}

export interface EvolutionApplied {
  protocol: Profile;
  revision: string;
  decisions: { id: string; action: "add" | "modify" }[];
  pending: PendingScope[];
  staged_deletions: string[];
  migration?: MigrationProgress;
  pending_origins?: PendingOriginView[];
}

export interface MigrationRequest {
  protocol: "spec-migration/1";
  baselineFingerprint: string;
}

export interface MigrationVersion {
  protocol: "spec-migration/1";
  baseline_fingerprint: string;
  source_profile: "legacy-v019" | "spec-evolution/1";
  source_graph_schema?: "ait-specgraph/1";
  target_graph_schema?: "ait-specgraph/2";
  target_profile: Profile;
}

export interface MigrationDispositions {
  protocol: "spec-migration/1";
  chunks: {
    source_id: string;
    before_hash: string;
    action: "retain" | "replace" | "retire";
    target_ids: string[];
    reason: string;
  }[];
  artifacts: ({
    source_path: string;
    before_sha256: string;
    action: "reuse" | "regenerate" | "retire";
    reason: string;
  } & (
    | { target_tdd_root: string | null; target_owner_chunk?: never }
    | { target_owner_chunk: string | null; target_tdd_root?: never }
  ))[];
  auxiliary_files: {
    path: string;
    before_sha256: string;
    action: "keep" | "archive";
    reason: string;
  }[];
}

/** Complete original file bytes and source identity, separate from chunk sources. */
export interface MigrationArtifactSource {
  path: string;
  sha256: string;
  byte_length: number;
  mode: number;
  encoding: "utf8" | "base64";
  content: string;
  host_commit: string;
}

export interface MigrationContext extends MigrationVersion {
  sources: { id: string; file: string; layer: DocLayer; content: string; hash: string }[];
  edges: EdgeInput[];
  required_dispositions: { id: string; file: string; layer: DocLayer; hash: string }[];
  artifacts: { path: string; sha256: string; old_tdd_root: string | null }[];
  /** Frozen artifact bytes for an explicit selection or a converted TEST in this scope. */
  artifact_sources?: MigrationArtifactSource[];
  auxiliary_files: { path: string; sha256: string }[];
  dispositions: MigrationDispositions;
}

export interface MigrationProgress {
  protocol: "spec-migration/1";
  baseline_fingerprint: string;
  pending_source_ids: string[];
  pending_artifacts: string[];
  pending_auxiliary_files: string[];
  observation: {
    revision: string;
    host_commit: string;
    docs_commit: string;
    spec_revision: string;
    config_revision: string;
  };
  artifact_states: ({
    source_path: string;
    action: "reuse" | "regenerate" | "retire";
    status: "pending" | "verified" | "stale";
    before_sha256: string;
    current_sha256: string | null;
    evidence_id: string | null;
  } & (
    | { target_tdd_root: string | null; target_owner_chunk?: never }
    | { target_owner_chunk: string | null; target_tdd_root?: never }
  ))[];
}

export interface MigrationPreflight {
  source_profile: "legacy-v019" | "spec-evolution/1";
  source_graph_schema?: "ait-specgraph/1";
  target_graph_schema?: "ait-specgraph/2";
  target_profile: Profile;
  baseline_fingerprint: string;
  eligible: boolean;
  blockers: { code: string; message: string }[];
}

export interface AcceptanceRun {
  id: string;
  testChunkId: string;
  /** Explicit shell command. Omit both command and argv to use the configured default. */
  command?: string;
  /** Tool name followed by literal arguments. Mutually exclusive with command. */
  argv?: string[];
  after?: string[];
  timeoutMs?: number;
}

export interface AcceptancePlan {
  protocol: Profile;
  /** Input templates may use "current". Returned plans record the actual version. */
  version: string;
  runs: AcceptanceRun[];
}

export interface TestEvidence {
  evidence_id: string;
  plan_id: string;
  test_chunk: string;
  run_id: string;
  status: "passed" | "failed" | "not_run" | "skipped" | "stale";
  source_fingerprint: string;
  exit_code: number | null;
  signal: string | null;
  reason: string | null;
  started_at: string | null;
  finished_at: string | null;
  log_ref: string | null;
}

export interface AcceptanceStatus {
  protocol: Profile;
  version: string;
  plan_fingerprint: string | null;
  required_targets: string[];
  uncovered_targets: string[];
  required_runs: {
    id: string;
    test_chunk: string;
    test_tdd_root?: string;
    scenario_chunk: string | null;
    file?: string;
    execution?: TestRunExecution;
  }[];
  uncovered_runs: string[];
  plan: AcceptancePlan | null;
  evidence: TestEvidence[];
  complete: boolean;
}

export interface AcceptanceResult { ran:boolean; passed:boolean; exitCode:number|null; layered?:AcceptanceStatus; }
export type AcceptanceOutcome = AcceptanceResult;
export interface VersionConfirmResult { version:string;passed:true;plan_fingerprint:string;planned_operations:number;conflict_policy:string;acceptance:AcceptanceResult;generation_receipts:GenerationVerification;warnings:GovernanceFinding[];code_result:string|null; }

export type RollbackScope =
  | { kind: "version"; tddRootIds?: never; ownerChunkIds?: never }
  | { kind: "artifacts"; tddRootIds: string[]; ownerChunkIds?: never }
  | { kind: "artifacts"; ownerChunkIds: string[]; tddRootIds?: never };

export interface RollbackPreview {
  version: string;
  preview: true;
  scope: RollbackScope;
  paths: string[];
  fingerprint: string;
  issues: { code: string; message: string }[];
  repositories: {
    name: "docs" | "host";
    directory: string;
    current_commit: string | null;
    target_commit: string;
    changed_paths: string[];
  }[];
  binding: { docs_commit: string; code_commit: string; docs_ref: string } | null;
}

export interface RollbackResult {
  kind: "version" | "artifacts" | "layer";
  layer?: DocLayer;
  restored_files: string[];
  invalidated_tdds: string[];
  invalidated_tests: string[];
  remote_changed: false;
}

export interface VersionRevertResult {version:string;reverted:true;mode:"unmerged"|"merged";docs_anchor:string|null;host_anchor:string|null;removed_versions:string[];rollback?:RollbackResult;}
export interface LayerConfirmResult {version:string;confirmed:string[];phase:VersionPhase;confirmed_batches?:string[];interface_review?:InterfaceReviewStatus;}
export interface LayerRevertResult {version:string;reverted:string[];phase:VersionPhase;rollback?:RollbackResult;}
export interface DiscussionResult {mode:"discussion-context";version:string;layer:DocLayer;id:string;parent:string|null;background:string;context_token:string;evolution?:EvolutionContext;}
export type TextRef = { text_index: number; start_byte: number; end_byte: number };
export type WithContentRef<T> = Omit<T, "content"> & { content_ref: TextRef };

type ChangeSource = NonNullable<EvolutionContext["upstream_changes"]>[number];
type Migration = NonNullable<EvolutionContext["migration"]>;

export type ReferencedContext = Omit<EvolutionContext, "sources" | "upstream_changes" | "migration"> & {
  sources: WithContentRef<SourceItem>[];
  upstream_changes?: (Omit<ChangeSource, "before" | "after"> & {
    before_ref: TextRef | null;
    after_ref: TextRef | null;
  })[];
  migration?: Omit<Migration, "sources" | "artifact_sources"> & {
    sources: WithContentRef<Migration["sources"][number]>[];
    artifact_sources?: WithContentRef<NonNullable<Migration["artifact_sources"]>[number]>[];
  };
};

export type ReferencedDiscussion = Omit<DiscussionResult, "mode" | "background" | "evolution"> & {
  mode: "discussion-context-references";
  texts: string[];
  background_refs: TextRef[];
  evolution: ReferencedContext;
};

export interface ModelInput<Role extends string = string> {
  mode: "model-input";
  text: string;
  sources: {
    id: string;
    view: "before" | "current";
    roles: Role[];
    ranges: [startByte: number, endByte: number][];
  }[];
}

/** A zero-based source index in the model_input returned by the same call. */
export type ModelContentRef = number;
export type WithModelContentRef<T> = Omit<T, "content"> & { content_ref: ModelContentRef };

export type ModelTestArtifact =
  | { target: string; state: "absent" }
  | { target: string; state: "loaded"; sha256: string; content_ref: ModelContentRef };

export type ModelContext = Omit<EvolutionContext, "sources" | "upstream_changes" | "migration"> & {
  sources: WithModelContentRef<SourceItem>[];
  upstream_changes?: (Omit<ChangeSource, "before" | "after"> & {
    before_ref: ModelContentRef | null;
    after_ref: ModelContentRef | null;
  })[];
  migration?: Omit<Migration, "sources" | "artifact_sources"> & {
    sources: WithModelContentRef<Migration["sources"][number]>[];
    artifact_sources?: WithModelContentRef<NonNullable<Migration["artifact_sources"]>[number]>[];
  };
  test_artifact?: ModelTestArtifact;
};

export type ModelDiscussion = Omit<DiscussionResult, "mode" | "background" | "evolution"> & {
  mode: "discussion-context-model";
  model_input: ModelInput;
  evolution: ModelContext;
};

export type ModelInterfaceReviewContext = Omit<InterfaceReviewContext, "sources"> & {
  sources: WithModelContentRef<InterfaceReviewContext["sources"][number]>[];
  model_input: ModelInput;
};

export type WithAnalysisMode<I, M extends ContentMode> =
  I extends { evolution: infer E extends { kind: "analyze" } }
    ? Omit<I, "evolution"> & { evolution: Omit<E, "contentMode"> & { contentMode: M } }
    : never;

export interface DocumentWrittenResult {mode:"written";layer:DocLayer;id:string;file:string;chunks:string[];edges:EdgeRef[];phase:VersionPhase;audit?:SkipContextAudit;evolution?:EvolutionApplied;}
export interface DecomposeWrittenResult {mode:"written";src:string;dst:string;rel:"decomposes";file:string;phase:VersionPhase;audit?:SkipContextAudit;evolution?:EvolutionApplied;}
export type DocumentResult = DiscussionResult | DocumentWrittenResult;
export type DecomposeResult = DiscussionResult | DecomposeWrittenResult;

export type EvolutionDiscussionResult=DiscussionResult & {evolution:EvolutionContext};
export type EvolutionWrittenResult=DocumentWrittenResult & {evolution:EvolutionApplied};
export type EvolutionDecomposeWrittenResult=DecomposeWrittenResult & {evolution:EvolutionApplied};

export interface EvolutionVersionStatus {
  protocol: Profile;
  original_request: string | null;
  revision: string;
  pending: PendingScope[];
  migration?: MigrationProgress;
  pending_origins?: PendingOriginView[];
}

export interface EvolutionInspection {
  evolution?: EvolutionVersionStatus;
  acceptance?: AcceptanceStatus;
  interface_review?: InterfaceReviewStatus;
  review_context?: InterfaceReviewContext;
  pending_origins?: PendingOriginView[];
}

export type RetirementStatus = ArtifactOwnerIdentity & {
  target_file: string;
  status: "pending" | "prepared" | "deleted";
  before_artifact_sha256: string;
  findings: { code: string; message: string }[];
};

export type DeletionReceipt = ArtifactOwnerIdentity & {
  artifact_action: "delete";
  artifact_state: "absent";
  target_file: string;
  version: string;
  bundle_sha256: string;
  before_artifact_sha256: string;
  deleted_at: string;
};

export type DeletionMemory = MemoryDelivery & {
  artifact_action: "delete";
  before_artifact_sha256: string;
};
export type ModelDeletionMemory = ModelMemoryDelivery & {
  artifact_action: "delete";
  before_artifact_sha256: string;
};
export type DeletionPointer = DeliveryPointer & {
  artifact_action: "delete";
  before_artifact_sha256: string;
};

export interface PublicationReferenceResult {
  kind: "branch" | "tag";
  source: string;
  destination: string;
  status: "pushed" | "nothing" | "failed" | "not-run" | "unknown";
  expectedCommit: string;
  observedCommit: string | null;
  code: string | null;
  error: string | null;
}

export interface PublicationRepositoryResult {
  name: "host" | "docs";
  status: "pushed" | "nothing" | "failed" | "not-applicable" | "not-run" | "partial";
  commit: string | null;
  code: string | null;
  error: string | null;
  dirty: boolean;
  refs: PublicationReferenceResult[];
}

export interface PublicationResult {
  planId: string;
  complete: boolean;
  dryRun: boolean;
  codePrerequisite: {
    state: "unverified" | "verified" | "not-applicable" | "failed";
    code: string | null;
    remoteRef: string | null;
    observedCommit: string | null;
    requiredCommits: string[];
    verifiedAt: string | null;
  };
  repositories: PublicationRepositoryResult[];
}

export interface PushReport {host:PushResult;docs:PushResult;publication?:PublicationResult;}

export interface ProjectApi {
  documentVersion(): R<DocumentVersionResult>;
  init(input?: InitInput): R<InitResponse>;
  clone(input: CloneInput): R<CloneResult>;
  getRepositories(): R<RepositoriesResult>;
  setRepositories(input: SetRepositoriesInput): R<RepositoriesResult>;
}

export interface VersionApi {
  create(input: VersionCreateInput): R<VersionCreateResult>;
  commit(input: VersionInput): R<VersionCommitResult>;
  status(input: VersionInput): R<VersionStatus>;
  confirm(input: VersionMutationInput): R<VersionConfirmResult>;
  merge(input: VersionMutationInput): R<VersionMergeResult>;
  revert(input: VersionRevertInput & { preview: true }): R<RollbackPreview>;
  revert(input: VersionRevertInput & { preview?: false }): R<VersionRevertResult>;
  revert(input: VersionRevertInput): R<VersionRevertResult | RollbackPreview>;
  backfillTags(): R<BackfillTagsResult>;
  list(): R<VersionListResult>;
  inspect(input: InspectVersionInput): R<VersionInspection & EvolutionInspection>;
}

type AnalysisResult<M extends ContentMode, InlineResult extends object> =
  M extends "model" ? ModelDiscussion : M extends "references" ? ReferencedDiscussion : InlineResult;

export interface PrdApi {
  create(input: WithAnalysisMode<PrdInput, "model">): R<ModelDiscussion>;
  create(input: WithAnalysisMode<PrdInput, "references">): R<ReferencedDiscussion>;
  create(input: PrdInput): R<DocumentResult>;
  create(
    input: PrdInput | WithAnalysisMode<PrdInput, "inline" | "references">,
  ): R<DocumentResult | ReferencedDiscussion>;
  create<M extends ContentMode>(input: WithAnalysisMode<PrdInput, M>): R<AnalysisResult<M, DocumentResult>>;
  create(input: PrdInput | WithAnalysisMode<PrdInput, ContentMode>): R<DocumentResult | ReferencedDiscussion | ModelDiscussion>;
  confirm(): R<LayerConfirmResult>;
  revert(input?: LayerRevertInput): R<LayerRevertResult>;
}

export interface FsdApi {
  create(input: WithAnalysisMode<DocumentInput, "model">): R<ModelDiscussion>;
  create(input: WithAnalysisMode<DocumentInput, "references">): R<ReferencedDiscussion>;
  create(input: DocumentInput): R<DocumentResult>;
  create(
    input: DocumentInput | WithAnalysisMode<DocumentInput, "inline" | "references">,
  ): R<DocumentResult | ReferencedDiscussion>;
  create<M extends ContentMode>(input: WithAnalysisMode<DocumentInput, M>): R<AnalysisResult<M, DocumentResult>>;
  create(input: DocumentInput | WithAnalysisMode<DocumentInput, ContentMode>): R<DocumentResult | ReferencedDiscussion | ModelDiscussion>;
  confirm(input: { reviewContext: true; contentMode: "model"; review?: never }): R<ModelInterfaceReviewContext>;
  confirm(input: { reviewContext: true; contentMode?: never; review?: never }): R<InterfaceReviewContext>;
  confirm(input: { reviewContext: true; contentMode?: "model"; review?: never }): R<InterfaceReviewContext | ModelInterfaceReviewContext>;
  confirm(input?: { reviewContext?: false; contentMode?: never; review?: InterfaceReviewSubmission }): R<LayerConfirmResult>;
  confirm(input: FsdConfirmInput): R<LayerConfirmResult | InterfaceReviewContext | ModelInterfaceReviewContext>;
  revert(input?: LayerRevertInput): R<LayerRevertResult>;
  decompose(input: WithAnalysisMode<DecomposeInput, "model">): R<ModelDiscussion>;
  decompose(input: WithAnalysisMode<DecomposeInput, "references">): R<ReferencedDiscussion>;
  decompose(input: DecomposeInput): R<DecomposeResult>;
  decompose(
    input: DecomposeInput | WithAnalysisMode<DecomposeInput, "inline" | "references">,
  ): R<DecomposeResult | ReferencedDiscussion>;
  decompose<M extends ContentMode>(input: WithAnalysisMode<DecomposeInput, M>): R<AnalysisResult<M, DecomposeResult>>;
  decompose(input: DecomposeInput | WithAnalysisMode<DecomposeInput, ContentMode>): R<DecomposeResult | ReferencedDiscussion | ModelDiscussion>;
}

export interface TddApi {
  create(input: WithAnalysisMode<DocumentInput, "model">): R<ModelDiscussion>;
  create(input: WithAnalysisMode<DocumentInput, "references">): R<ReferencedDiscussion>;
  create(input: DocumentInput): R<DocumentResult>;
  create(input: TddInput): R<DocumentResult>;
  create(
    input: DocumentInput | WithAnalysisMode<DocumentInput, "inline" | "references">,
  ): R<DocumentResult | ReferencedDiscussion>;
  create(
    input: TddInput | WithAnalysisMode<DocumentInput, "inline" | "references">,
  ): R<DocumentResult | ReferencedDiscussion>;
  create<M extends ContentMode>(input: WithAnalysisMode<DocumentInput, M>): R<AnalysisResult<M, DocumentResult>>;
  create(input: TddInput | WithAnalysisMode<DocumentInput, ContentMode>): R<DocumentResult | ReferencedDiscussion | ModelDiscussion>;
  confirm(): R<LayerConfirmResult>;
  revert(input?: LayerRevertInput): R<LayerRevertResult>;
}

type LegacyDeliveryInput = DeliveryPrepareInput & { contentMode?: "inline" | "references" };

export interface DeliveryApi {
  prepare(input: DeliveryPrepareInput & {
    tddRootId: string;
    artifactAction: "delete";
    output: "file";
  }): R<TddRootDelivery<DeletionPointer>>;
  prepare(input: DeliveryPrepareInput & {
    tddRootId: string;
    artifactAction: "delete";
    output?: "memory";
    contentMode: "model";
  }): R<TddRootDelivery<ModelDeletionMemory>>;
  prepare(input: LegacyDeliveryInput & {
    tddRootId: string;
    artifactAction: "delete";
    output?: "memory";
  }): R<TddRootDelivery<DeletionMemory>>;
  prepare(input: DeliveryPrepareInput & {
    tddRootId: string;
    artifactAction: "delete";
    output?: "memory";
  }): R<TddRootDelivery<DeletionMemory | ModelDeletionMemory>>;
  prepare(input: DeliveryPrepareInput & {
    tddRootId: string;
    artifactAction?: never;
    output: "file";
  }): R<TddRootDelivery<DeliveryPointer>>;
  prepare(input: DeliveryPrepareInput & {
    tddRootId: string;
    artifactAction?: never;
    output?: "memory";
    contentMode: "model";
  }): R<TddRootDelivery<ModelMemoryDelivery>>;
  prepare(input: LegacyDeliveryInput & {
    tddRootId: string;
    artifactAction?: never;
    output?: "memory";
  }): R<TddRootDelivery<MemoryDelivery>>;
  prepare(input: DeliveryPrepareInput & {
    tddRootId: string;
    artifactAction?: never;
    output?: "memory";
  }): R<TddRootDelivery<MemoryDelivery | ModelMemoryDelivery>>;
  prepare(input: DeliveryPrepareInput & {
    tddRootId: string;
    output: "file";
  }): R<TddRootDelivery<DeliveryPointer | DeletionPointer>>;
  prepare(input: LegacyDeliveryInput & {
    tddRootId: string;
  }): R<TddRootDelivery<MemoryDelivery | DeliveryPointer | DeletionMemory | DeletionPointer>>;
  prepare(input: DeliveryPrepareInput & {
    tddRootId: string;
    contentMode: "model";
  }): R<TddRootDelivery<ModelMemoryDelivery | DeliveryPointer | ModelDeletionMemory | DeletionPointer>>;
  prepare(input: DeliveryPrepareInput & {
    tddRootId: string;
  }): R<TddRootDelivery<MemoryDelivery | ModelMemoryDelivery | DeliveryPointer | DeletionMemory | ModelDeletionMemory | DeletionPointer>>;
  prepare(input: DeliveryPrepareInput & { artifactAction: "delete"; output: "file" }): R<DeletionPointer>;
  prepare(input: DeliveryPrepareInput & {
    artifactAction: "delete";
    output?: "memory";
    contentMode: "model";
  }): R<ModelDeletionMemory>;
  prepare(input: LegacyDeliveryInput & { artifactAction: "delete"; output?: "memory" }): R<DeletionMemory>;
  prepare(input: DeliveryPrepareInput & {
    artifactAction: "delete";
    output?: "memory";
  }): R<DeletionMemory | ModelDeletionMemory>;
  prepare(input: DeliveryPrepareInput & { artifactAction?: never; output: "file" }): R<DeliveryPointer>;
  prepare(input: DeliveryPrepareInput & {
    artifactAction?: never;
    output?: "memory";
    contentMode: "model";
  }): R<ModelMemoryDelivery>;
  prepare(input: LegacyDeliveryInput & { artifactAction?: never; output?: "memory" }): R<MemoryDelivery>;
  prepare(input: DeliveryPrepareInput & { artifactAction?: never; output?: "memory" }): R<MemoryDelivery | ModelMemoryDelivery>;
  prepare(input: DeliveryPrepareInput & { output: "file" }): R<DeliveryPointer | DeletionPointer>;
  prepare(input: LegacyDeliveryInput): R<MemoryDelivery | DeliveryPointer | DeletionMemory | DeletionPointer>;
  prepare(input: DeliveryPrepareInput & {
    contentMode: "model";
  }): R<ModelMemoryDelivery | DeliveryPointer | ModelDeletionMemory | DeletionPointer>;
  prepare(input: DeliveryPrepareInput): R<MemoryDelivery | ModelMemoryDelivery | DeliveryPointer | DeletionMemory | ModelDeletionMemory | DeletionPointer>;
}

export interface GraphApi {
  query(input: GraphQueryInput): R<DepsResult>;
  impact(input: GraphImpactInput): R<ImpactResult>;
  sync(): R<SpecGraph>;
  export(input?: GraphExportInput & { includePendingOrigins?: false }): R<SpecGraph>;
  export(input: GraphExportInput): R<GraphExportResult>;
  validateNewModel(input?: OptionalVersionInput): R<ValidationReport>;
}

export interface SearchApi {
  query(input: SearchInput): R<SearchResult>;
  baselineSummary(input?: BaselineSummaryInput): R<BaselineSummary>;
  baselineStats(): R<BaselineStats>;
}

export interface StateApi {
  get(input?: OptionalVersionInput): R<StatePanel>;
  render(input?: OptionalVersionInput): R<MarkdownState>;
  save(input?: StateSaveInput): R<StateSaveResult>;
}

export interface IndexApi {
  rebuild(): R<BaselineIndex>;
}

export interface AcceptanceApi {
  set(input: AcceptanceSetInput): R<AcceptanceConfigResult>;
  show(): R<AcceptanceConfigResult>;
  run(): R<AcceptanceResult>;
}

export interface PublishApi {
  push(input?: PushInput): R<PushReport>;
}

export interface SessionApi {
  get(): R<SessionContext>;
}

export interface GenerationApi {
  registerReceipt(input: GenerationReceiptInput & {
    generationToken: TddRootGenerationToken;
    artifactAction: "delete";
  }): R<DeletionReceipt & { tdd_root: string }>;
  registerReceipt(input: GenerationReceiptInput & {
    generationToken: TddRootGenerationToken;
    artifactAction?: never;
  }): R<GenerationReceipt & { tdd_root: string }>;
  registerReceipt(input: GenerationReceiptInput & {
    generationToken: TddRootGenerationToken;
  }): R<(GenerationReceipt | DeletionReceipt) & { tdd_root: string }>;
  registerReceipt(input: GenerationReceiptInput & { artifactAction: "delete" }): R<DeletionReceipt>;
  registerReceipt(input: GenerationReceiptInput & { artifactAction?: never }): R<GenerationReceipt>;
  registerReceipt(input: GenerationReceiptInput): R<GenerationReceipt | DeletionReceipt>;
  verifyReceipts(input: VersionInput): R<GenerationVerification>;
  status(input: GenerationStatusInput & { tddRootId: string }): R<TddRootGenerationStatus>;
  status(input: GenerationStatusInput): R<GenerationStatus>;
}

export interface GovernanceApi {
  getPolicy(): R<EffectiveGovernancePolicy>;
}

export interface GuardApi {
  evaluate(input: GuardEvaluateInput): ApiResult<GuardDecision>;
}

export interface CoreApi {
  project: ProjectApi;
  version: VersionApi;
  prd: PrdApi;
  fsd: FsdApi;
  tdd: TddApi;
  delivery: DeliveryApi;
  graph: GraphApi;
  search: SearchApi;
  state: StateApi;
  index: IndexApi;
  acceptance: AcceptanceApi;
  publish: PublishApi;
  session: SessionApi;
  generation: GenerationApi;
  governance: GovernanceApi;
  guard: GuardApi;
}

```

### 来源、决定、图与测试绑定

| 类型/字段 | 完整语义 |
| --- | --- |
| ModelInput / ModelContentRef | `ModelInput.text` 是模型直接阅读的完整共享正文，来源的 `ranges` 为有序 UTF-8 半开区间。`ModelContentRef` 为对同次 `sources` 的零起始索引；`content_ref` 索引可为 0。空正文的来源可含空区间或空 `ranges`，缺失的变更一侧用 `null`。`ModelContext` 和 `ModelInterfaceReviewContext` 的每项来源保留原身份与哈希，可按区间逐字还原以核对；审阅 anchor 行号仍基于对应原始来源。 |
| EvolutionAnalyze / EvolutionApply | protocol 固定 spec-evolution/1；analyze 不传 contextToken/decisions/graph，apply 顶层 contextToken 必填。PRD 两次都传同一完整 userRequest，其他层禁止。includeChunkIds 默认[]，只扩展依据，analyze/apply保持同一集合。 |
| EvolutionApply.testInputCorrection | 仅 `tdd.create` 的普通 /2 活动版 apply 受理。两个文件路径分别取该设计的根和单测 TEST 绑定。与实际增改、图差异、迁移和历史处置互斥。`EvolutionApplied.decisions` 为空，`staged_deletions` 给出待删除的外层 TEST ID。 |
| Decision / EvolutionApplied | 输入 `Decision` 只提交实际 `add` 和 `modify`，每项有真实 ID 和非空 `reason`。`add` 给完整正文及 `placement`，`modify` 沿用原 ID、给更新后的完整正文，可选 `placement`。`before_hash` 可省略，提供时须等于本次 `required_decisions` 中对应的摘要。输出 `EvolutionApplied.decisions` 只返回实际正文增改的 `id` 和 `action`，纯图提交时为 `[]`。 |
| Placement / NodeInput | file 为含层前缀及 .md 的规范规格文件；after_chunk=null 表示头部后首位，否则同文件保留/新增锚点。节点明确 layer/containing_chunk/role，不从名称猜；不能越当前文件写正文。 |
| GraphChanges | nodes、artifacts、tests、interfaces、uses 各 `set`、`remove` 及边 `add`、`remove` 均给数组。空数组表示该类无差异。普通写入 `nodes.remove` 为空，旧节点保有合法归属。/2 的 `artifacts.set` 以 `owner_chunk` 为普通 TDD 根、FSD TEST 或 TDD TEST 各绑定唯一 `target_file`，兼容 `tdd_root` 仅用于普通根。路径由图投影，正文不声明绑定。 |
| InterfaceBinding | `boundary_chunk` 为承诺符号的边界职责，`symbol` 为实际声明的符号，`definition_chunk` 与 `implementation_chunk` 分别指向定义及实现职责。`project_public` 只能省略或取字面量 `true`，包括显式 `undefined`、`false`、`null` 在内的其他写法返回 `USAGE_ERROR`。当前项目公开登记需属于唯一顶层 FSD 的普通职责，定义与实现须沿其实际结构归属，符号须有真实声明和唯一提供方。无该字段的历史登记及现有模块专用登记按原边界解释。`evolution.interfaces` 与 `before_interfaces` 分别保留所读当前及前态登记，显式标记为真时才返回 `project_public:true`。 |
| DependencyUse | 按实际使用的符号登记消费者和提供者。`depends_on` 连接同父的职责，跨子模块依赖在共同父的职责边界登记。项目可见性不授予额外依赖关系。 |
| TestBinding | `test_chunk` 使用真实 TEST ID。/2 中 `test_tdd_roots` 为 `[]`，每个 run 给 `id`、`scenario_chunk`。图运行模式还给 `execution`，包含 `select`、可选 `after`、`prepare` 与 `timeoutMs`。继续使用显式计划的直接 TEST 可省略 `execution`。`subjects` 列真实被测对象，`child_tests` 列直接子模块 TEST，`unit_targets` 列本模块直属普通 TDD 的单测前置。同一模块可由不同兄弟职责分别提供这两类前置，均须纳入模块自身运行的先决条件。/1 保留测试 TDD 根 ID、每个 run 的 `test_tdd_root` 及原覆盖。两者均以图和当前阶段校验，不能用文件路径作 ID。 |
| SourceItem | before 为目标上次已承接来源，current 为最新有效来源；content 按 projection 给完整文档/chunk/接口，hash 不混用。covered_chunks 列整文覆盖，roles/origins 合并保留不同用途与需求因果；共享来源去重，不枚举全部路径。 |
| EvolutionContext.upstream_changes / LayerConfirmResult.confirmed_batches | 普通下层讨论按实际来源提供 `upstream_changes`，本文件无相关变化时为 `[]`。PRD、历史兼容及迁移或旧来源讨论可省略。已确认来源的 `batch_id` 取该来源在对应上层确认中最后生效的变更批次 ID，可与该次确认的 `confirmed_batches` 对照。递归分解另可提供父模块尚未冻结的变化，其 `batch_id` 取父文件对该来源最后受理的真实变更批次 ID。一次确认前多次提交同一块时，`before` 和 `after` 仍是首次变更前和最终生效后的正文，来源项的 `source_revision` 和 `revision` 分别标识前、后修订。 |
| PendingScope / pending_origins | `pending` 保留待处理文件及现有定位字段。`targets` 可选，每个实际目标有独立的状态、提供方和确认来源。`pending_origins` 列未处置的完整旧文件来源。`originId` 取同版公开结果，`originResolution` 在选定原来源的 apply 中必填。 |
| PendingOriginView / Edge | 图 flag=true 时两数组必有；current found/edges 与旧来源 origin_edges 分开。chunks.range 为完整 UTF-8 半开字节区间；source VersionRef、revision、slice 与文档 SHA 保持原身份。坏来源拒绝而非空成功。 |
| Profile / VersionPhase | 当前写流程按新阶段推进，最终确认在公共状态投影为 tdd-confirm+confirmation.valid；prd_locked/impl_locked/coding/recovery-pending 仅为历史兼容读值。普通版本号为 vMAJOR.MINOR；图/索引 version:number 是存储格式号。 |
| InterfaceReviewSubmission | mutationId 仅普通审阅记录身份；requestFingerprint/sourceFingerprint/anchors 对应本次完整公开 context。failure_recovery 是既有审阅场景分类，表达已知失败后的业务处理。 |
| GitCredentialRequest.attempt | 正常凭据回调次数，保留已交付认证契约。 |
| FailureDetails | effect 为 none/rolled_back/partial；retryable 不等于重新启动副作用的授权；issues 保留完整定位。TRANSPORT_RESULT_UNKNOWN 没有 details。 |
| GenerationStatus / 回执 | items/retirements/pending_origin_targets 含义分别为写候选/已批准退役/未决来源。历史 receipt_artifact_sha256 不因当前字节变化重写；artifact_state/artifact_sha256 是当前同路径观察，缺失/不可读均不能伪造 hash。 |

### 迁移与完整原文件

| 类型/字段 | 完整语义 |
| --- | --- |
| MigrationRequest / Preflight | `baselineFingerprint` 原样取实时预检。`eligible:true` 且无活动版才显式开迁移。转换旧 Node 图另核对 `direct_test_artifacts:1` 及 `source_graph_schema:"ait-specgraph/1"`、`target_graph_schema:"ait-specgraph/2"`。合入前正式基线保持源格式。 |
| MigrationDispositions | `chunks` 的每个来源明确 `retain`、`replace` 或 `retire` 与 `target_ids`。`artifacts` 逐原路径和 SHA-256 作 `reuse`、`regenerate`、`retire` 决定，目标填 `target_owner_chunk`（/2）或 `target_tdd_root`（旧形状），复用和重生成给真实目标，退役给 `null`。`auxiliary_files` 明确 `keep` 或 `archive`。只在本次讨论范围处置原对象，同时提交正常 `decisions`、`graph`。 |
| MigrationProgress | baseline_fingerprint 是不可变原来源；observation 是正常已记录业务进度。pending_* 真实保留未完成项，artifact_states 只列 required 文件及当前证据。未选、未处置且未绑定的 owner:null 候选不成为待办。 |
| MigrationArtifactSource | 严格7字段：path/sha256/byte_length/mode/encoding/content/host_commit。原完整 raw 字节载体，不是 chunk，不加入 sources/required_decisions/图。host_commit 绑定原来源，不能拿当前 HEAD 代替；不含事务或任意内容点身份。 |
| 字节还原 | encoding=utf8 仅在严格解码再编码与原字节相同；否则规范 base64。content 从 offset0 完整保留 BOM/CRLF/NUL/末尾状态，不截断；还原后同时核 byte_length 与64位小写 sha256。mode 是0..0o777低九位权限，不是 Git100644。 |
| 文件选择 | includeArtifactPaths 省略/undefined/[] 无选择，字段输出省略；非空为密集0/1规范项目相对路径，仅活动迁移 TDD current、无 origin/continuation。analyze 提供唯一原 carrier，apply 复用同意图/token/path，在本 scope 同批绑定唯一 TDD 并给 reuse/regenerate 决定。 |
| 复用与退役 | reuse 核原完整 raw 字节/mode/唯一属主及设计，独立 evidence，不产生 write Receipt，也不代替 TEST。regenerate 走交付/实际生成/回执。无旧 owner 文件不能 retire；旧 owner retire 交付完整旧设计并显式删除唯一目标后登记 DeletionReceipt。 |
| RollbackScope | 仅 `version` 和 `artifacts` 两个分支。仅制品回退按所选属主恢复文件的版本起始状态，`tddRootIds`、`ownerChunkIds` 恰选一个列表。层 revert 保留正文重开。 |

## 完整 Node 流程：首轮与第二轮

`Host` 由调用方实现，负责需求分析、递归模块规划、审阅和隔离生成。采用项目运行器时，在开版后、FSD/TDD 设计确认前配置一次共享运行定义，后续版本沿用。旧显式模式使用 `host.acceptance` 登记当版计划。首轮在空 PRD 中添加实际需求。第二轮仍分析整份 PRD 和完整原始诉求，每次只提交实际增改。修改沿用模型从完整现行 PRD 选出的原 ID。普通 `modify` 可以省略 `before_hash`，也可使用当次讨论中的对应摘要。未改部分沿用当前有效内容，原有条款足够时可提交空差异。

`host.propose(c)` 为普通 FSD 或 TDD 讨论拟定提案时，从当前目标文件的完整正文或 `core.graph.export({ version: c.version })` 返回的 `specs[].chunk_id` 判断块是否已经存在。首轮创建文件时，提案的 `graph.add` 按相应方法给出 `derives`、`decomposes` 或 `details`，并在同批提交目标节点。循环中的 `parent` 和 `parentSplit` 是讨论锚点。第二轮已有合法边由当前图继承，提案只填实际图差异。`c.evolution.pending[].targets` 中的 `ready` 表示本次可受理的待办目标，`c.evolution.required_decisions` 列出本次可修改的已有块。已有但未就绪的 TEST 保留原 ID、正文和有效图关系。提供方受理后，从公开待办判断哪些目标仍需刷新讨论。对照当前正文和有效图，只提交实际差异。确需新增且当前不存在的块用 `add`，本次可修改且正文确有变化的块用 `modify` 并沿用原 ID。正文和图均无变化时，提交 `decisions: []`，并将 `graph` 的各差异数组留空。

~~~ts
import { createCoreApi } from 'ait-core';
import type * as T from 'ait-core';

type Proposal = Pick<T.EvolutionApply,'decisions'|'graph'|'migration'>;
type Task = {id:string;parent?:string;file?:string;parentSplit?:string;childRootId?:string;originId?:string;originAction?:T.OriginResolutionInput['action'];includeChunkIds?:string[];includeArtifactPaths?:string[]};
function selectedSources(task:Task):Pick<T.EvolutionAnalyze,'includeChunkIds'|'includeArtifactPaths'> {
  return {...(task.includeChunkIds===undefined?{}:{includeChunkIds:task.includeChunkIds}),...(task.includeArtifactPaths===undefined?{}:{includeArtifactPaths:task.includeArtifactPaths})};
}
function originAnalyze(task:Task):Pick<T.EvolutionAnalyze,'originId'> { return task.originId===undefined?{}:{originId:task.originId}; }
type OriginChoice={originId?:never;originResolution?:never}|{originId:string;originResolution:T.OriginResolutionInput};
function originApply(task:Task):OriginChoice {
  if(task.originId===undefined){if(task.originAction!==undefined)throw Error('无originId不能提交原来源决定');return {};}
  if(task.originAction===undefined)throw Error('原来源任务必须有明确处置决定');
  return {originId:task.originId,originResolution:{action:task.originAction}};
}
interface Host {
  propose(context:T.EvolutionDiscussionResult):Promise<Proposal>;
  modules(prd:T.EvolutionWrittenResult):Promise<Task[]>;
  tdds(fsd:(T.EvolutionWrittenResult|T.EvolutionDecomposeWrittenResult)[]):Promise<Task[]>;
  review(context:T.InterfaceReviewContext):Promise<T.InterfaceReviewSubmission>;
  generate(delivery:T.MemoryDelivery):Promise<void>;
  removeTarget(delivery:T.DeletionMemory):Promise<void>;
  acceptance?(required:T.AcceptanceStatus,version:string):Promise<{command:string;plan:T.AcceptancePlan}>;
}
function unwrap<A extends object>(result:T.ApiResult<A>):A {
  if(!result.ok)throw Object.assign(new Error(result.error),{code:result.code,details:result.details});
  return result.data;
}
function discussion(value:T.DocumentResult|T.DecomposeResult):T.EvolutionDiscussionResult {
  if(value.mode!=='discussion-context'||value.evolution===undefined)throw Error('需要完整演进上下文');
  return {...value,evolution:value.evolution};
}
function written(value:T.DocumentResult):T.EvolutionWrittenResult {
  if(value.mode!=='written'||value.evolution===undefined)throw Error('需要实际写入结果');
  return {...value,evolution:value.evolution};
}
function decomposed(value:T.DecomposeResult):T.EvolutionDecomposeWrittenResult {
  if(value.mode!=='written'||value.evolution===undefined)throw Error('需要实际子模块写入结果');
  return {...value,evolution:value.evolution};
}
function pendingIdentity(item:T.PendingScope):string {
  const sources=(item.targets??[]).flatMap(target=>target.sources.map(source=>
    JSON.stringify([target.id,source.confirmation_id,source.source_id,source.batch_id]))).sort();
  return JSON.stringify([item.file,item.root_id,[...item.causes].sort(),sources]);
}
async function reviewCurrentPending(core:T.CoreApi,host:Host,version:string,layer:'fsd'|'tdd'){
  const readPending=async()=>{
    const current=unwrap(await core.version.inspect({version}));
    if(current.evolution===undefined)throw Error('缺少完整演进待办');
    if(current.pending_origins?.some(item=>item.layer===layer))
      throw Error('本层有旧来源，须先用 originId 明确处置');
    return current.evolution.pending.filter(item=>item.layer===layer);
  };
  const reviewed:{id:string;result:T.EvolutionWrittenResult|T.EvolutionDecomposeWrittenResult}[]=[];
  const analyze={protocol:'spec-evolution/1',kind:'analyze'} as const;
  const apply=async(c:T.EvolutionDiscussionResult)=>
    ({protocol:'spec-evolution/1',kind:'apply',...await host.propose(c)} satisfies T.EvolutionApply & {userRequest?:never});
  let pending=await readPending();
  while(pending.length>0){
    const ready=pending.filter(item=>item.targets?.some(target=>target.state==='ready'));
    const next=ready[0]??pending.find(item=>item.targets===undefined&&
      !pending.some(other=>other.file===item.file&&other.targets?.length));
    if(next===undefined)throw Error('本层只有阻塞待办，先审阅 blocked_by 指明的提供方');
    const before=ready.filter(item=>item.file===next.file).map(pendingIdentity);
    if(before.length===0)before.push(pendingIdentity(next));
    const current=unwrap(await core.graph.query({version,target:next.root_id,direction:'in',
      rels:layer==='fsd'?['decomposes']:[]}));
    if(!current.found)throw Error('待办缺少当前规格，须审阅其来源');
    const parents=current.edges.filter(edge=>edge.rel==='decomposes'&&edge.dst===next.root_id);
    if(parents.length>1)throw Error('子 FSD 的父职责不唯一，须审阅有效图');
    const file=next.file, id=next.root_id;
    let result:T.EvolutionWrittenResult|T.EvolutionDecomposeWrittenResult;
    if(layer==='fsd'&&parents[0]!==undefined){
      const intent={parentSplit:parents[0].src,childRootId:id,file};
      const c=discussion(unwrap(await core.fsd.decompose({...intent,evolution:analyze})));
      result=decomposed(unwrap(await core.fsd.decompose({...intent,contextToken:c.context_token,evolution:await apply(c)})));
    }else{
      const intent={id,file};
      const c=discussion(unwrap(await core[layer].create({...intent,evolution:analyze})));
      result=written(unwrap(await core[layer].create({...intent,contextToken:c.context_token,evolution:await apply(c)})));
    }
    pending=await readPending();
    const remaining=new Set(pending.map(pendingIdentity));
    if(before.every(key=>remaining.has(key)))throw Error('本次受理未消除待办，须审阅当前目标和来源');
    reviewed.push({id,result});
  }
  return reviewed;
}
export async function evolve(host:Host,version:string,userRequest:string,migration?:T.MigrationRequest,
  runner?:NonNullable<T.AcceptanceSetInput["runner"]>,graphExecution=runner!==undefined){
  const core=createCoreApi();
  unwrap(await core.project.init());
  const policy=unwrap(await core.governance.getPolicy());
  if(!policy.capabilities||[policy.capabilities.spec_evolution,policy.capabilities.structured_graph,policy.capabilities.layered_acceptance,policy.capabilities.scoped_revert,policy.capabilities.failure_details,policy.capabilities.interface_review,policy.capabilities.publication_details,policy.capabilities.legacy_migration,policy.capabilities.chunk_readiness].some(value=>value!==1))throw Error('当前安装不支持完整演进');
  const opened=unwrap(await core.version.create({version,...(migration===undefined?{}:{migration})}));
  const inherited=unwrap(await core.graph.export({version:opened.version}));
  if(opened.graph_schema==='ait-specgraph/2'&&policy.capabilities.direct_test_artifacts!==1)
    throw Error('当前构建未报告直接 TEST 能力');
  if(graphExecution){
    if(opened.graph_schema!=='ait-specgraph/2'||policy.capabilities.graph_test_execution!==1)
      throw Error('当前运行时或所选图未支持项目运行器');
    if(runner!==undefined)unwrap(await core.acceptance.set({runner}));
  }
  const roots=inherited.specs.filter(node=>node.type==='prd'&&!node.chunk_id.includes(':'));
  if(roots.length>1)throw Error('基线必须只有一个完整PRD根');
  const id=roots[0]?.chunk_id??'[PRD]-product';
  const context=discussion(unwrap(await core.prd.create({id,evolution:{protocol:'spec-evolution/1',kind:'analyze',userRequest}})));
  const prd=written(unwrap(await core.prd.create({id,contextToken:context.context_token,evolution:{protocol:'spec-evolution/1',kind:'apply',userRequest,...await host.propose(context)}})));
  const prdConfirmation=unwrap(await core.prd.confirm());
  const fsds:(T.EvolutionWrittenResult|T.EvolutionDecomposeWrittenResult)[]=[];
  for(const task of await host.modules(prd)){
    if(task.parentSplit!==undefined){
      if(task.childRootId===undefined)throw Error('子模块必须有实际根ID');
      const intent={parentSplit:task.parentSplit,childRootId:task.childRootId,...(task.file===undefined?{}:{file:task.file})};
      const c=discussion(unwrap(await core.fsd.decompose({...intent,evolution:{protocol:'spec-evolution/1',kind:'analyze',...selectedSources(task),...originAnalyze(task)}})));
      fsds.push(decomposed(unwrap(await core.fsd.decompose({...intent,contextToken:c.context_token,evolution:{protocol:'spec-evolution/1',kind:'apply',...selectedSources(task),...originApply(task),...await host.propose(c)}}))));
    }else{
      const intent={id:task.id,...(task.parent===undefined?{}:{parent:task.parent}),...(task.file===undefined?{}:{file:task.file})};
      const c=discussion(unwrap(await core.fsd.create({...intent,evolution:{protocol:'spec-evolution/1',kind:'analyze',...selectedSources(task),...originAnalyze(task)}})));
      fsds.push(written(unwrap(await core.fsd.create({...intent,contextToken:c.context_token,evolution:{protocol:'spec-evolution/1',kind:'apply',...selectedSources(task),...originApply(task),...await host.propose(c)}}))));
    }
  }
  for(const reviewed of await reviewCurrentPending(core,host,version,'fsd'))fsds.push(reviewed.result);
  const review=unwrap(await core.fsd.confirm({reviewContext:true}));
  const fsdConfirmation=unwrap(await core.fsd.confirm({review:await host.review(review)}));
  const targets=await host.tdds(fsds);
  for(const task of targets){
    const intent={id:task.id,...(task.parent===undefined?{}:{parent:task.parent}),...(task.file===undefined?{}:{file:task.file})};
    const c=discussion(unwrap(await core.tdd.create({...intent,evolution:{protocol:'spec-evolution/1',kind:'analyze',...selectedSources(task),...originAnalyze(task)}})));
    unwrap(await core.tdd.create({...intent,contextToken:c.context_token,evolution:{protocol:'spec-evolution/1',kind:'apply',...selectedSources(task),...originApply(task),...await host.propose(c)}}));
  }
  const reviewedTdds=await reviewCurrentPending(core,host,version,'tdd');
  const tddConfirmation=unwrap(await core.tdd.confirm());
  if(tddConfirmation.version!==opened.version)throw Error('TDD 确认与本次开版不匹配');
  const generation=unwrap(await core.generation.status({version}));
  const ownerId=(item:T.ArtifactOwnerIdentity):string=>item.owner_chunk_id??item.tdd_root;
  const retiredOwners=new Set((generation.retirements??[]).map(ownerId));
  const beforeGeneration=unwrap(await core.version.inspect({version}));
  const migrationArtifacts=beforeGeneration.evolution?.migration?.artifact_states??[];
  const currentOwners=new Set(generation.items.map(ownerId));
  const currentTargets=new Set(generation.items.map(item=>item.target_file));
  if(currentOwners.size!==generation.items.length||currentTargets.size!==generation.items.length){
    throw Error('属主与现行制品的绑定须唯一');
  }
  for(const id of new Set([...targets.map(task=>task.id),...reviewedTdds.map(item=>item.id)])){
    if(!currentOwners.has(id)&&!retiredOwners.has(id))throw Error('缺少TDD制品状态');
  }
  for(const item of generation.items){
    const id=ownerId(item);
    if(item.artifact_state==='unreadable')throw Error('制品不可读');

    const verifiedArtifact=item.artifact_state==='loaded'&&item.artifact_sha256!==null&&item.findings.length===0;
    const hasReceipt=verifiedArtifact&&item.receipt_present&&item.receipt_artifact_sha256===item.artifact_sha256;
    const hasReuse=verifiedArtifact&&!item.receipt_present&&item.receipt_artifact_sha256===null;
    const migrationReady=migrationArtifacts.filter(entry=>(entry.target_owner_chunk??entry.target_tdd_root)===id).every(entry=>
      entry.status==='verified'&&entry.evidence_id!==null&&entry.current_sha256===item.artifact_sha256&&
      (entry.action==='regenerate'&&hasReceipt||
       entry.action==='reuse'&&hasReuse&&entry.source_path===item.target_file&&entry.before_sha256===item.artifact_sha256));
    if((hasReceipt||hasReuse)&&migrationReady)continue;

    const delivery=item.tdd_root===undefined
      ? unwrap(await core.delivery.prepare({ownerChunkId:item.owner_chunk_id,version}))
      : unwrap(await core.delivery.prepare({tddRootId:item.tdd_root,version}));
    if(delivery.version!==version||ownerId(delivery)!==id||delivery.target_file!==item.target_file){
      throw Error('交付未匹配当前版本的唯一制品');
    }
    if(delivery.target_state==='unreadable')throw Error('制品不可读');
    await host.generate(delivery); // 完整content及bytes/SHA核验，唯一target_file；包含测试制品。
    unwrap(await core.generation.registerReceipt({generationToken:delivery.generation_token}));
  }
  for(const item of generation.retirements??[]){
    if(item.status==='deleted')continue;
    const delivery=item.tdd_root===undefined
      ? unwrap(await core.delivery.prepare({ownerChunkId:item.owner_chunk_id,version,artifactAction:'delete'}))
      : unwrap(await core.delivery.prepare({tddRootId:item.tdd_root,version,artifactAction:'delete'}));
    await host.removeTarget(delivery);
    unwrap(await core.generation.registerReceipt({generationToken:delivery.generation_token,artifactAction:'delete'}));
  }
  const verified=unwrap(await core.generation.verifyReceipts({version}));
  if(!verified.passed||verified.findings.length!==0)throw Error('制品回执未完整通过');
  const configuration=unwrap(await core.acceptance.show());
  if(configuration.layered===undefined)throw Error('缺少完整TEST范围');
  if(!graphExecution){
    if(host.acceptance===undefined)throw Error('旧显式模式需要实际运行命令');
    const acceptance=await host.acceptance(configuration.layered,version);
    unwrap(await core.acceptance.set(acceptance));
  }else if(configuration.layered.plan===null){
    throw Error('图中的执行入口或项目运行配置未齐：'+configuration.layered.uncovered_runs.join(', '));
  }
  // acceptance.run 属于独立轮次。本例直接进入该版本的首轮最终确认。
  const confirmed=unwrap(await core.version.confirm({version}));
  const tested=confirmed.acceptance;
  const layered=tested.layered;
  if(!tested.passed||!layered?.complete||
    !layered.required_runs.every(run=>layered.evidence.some(evidence=>
      evidence.run_id===run.id&&evidence.test_chunk===run.test_chunk&&evidence.status==='passed'&&
      evidence.exit_code===0&&evidence.signal===null&&evidence.started_at!==null&&evidence.finished_at!==null))){
    throw Error('本轮最终确认缺少必需 TEST 的真实通过');
  }
  const merged=unwrap(await core.version.merge({version}));
  return {prdConfirmation,fsdConfirmation,tddConfirmation,confirmed,merged};
}

export async function twoRounds(host:Host){
  await evolve(host,'v0.1','建立项目的完整需求与模块、测试和逐文件制品');
  return evolve(host,'v0.2','调整已有需求的验收条件并分析相关模块和测试，现有条款已满足的部分保持原样');
}

export async function twoGraphRounds(host:Host,runner:NonNullable<T.AcceptanceSetInput['runner']>){
  await evolve(host,'v0.1','建立项目的完整需求与模块、测试和逐文件制品',undefined,runner);
  return evolve(host,'v0.2','调整已有需求的验收条件并分析相关模块和测试，现有条款已满足的部分保持原样',undefined,undefined,true);
}
~~~

`twoGraphRounds` 演示带实际运行器的首版确认与下一版继承。由 `host.propose` 提交各自 FSD/TDD 的运行定义，`runner` 依 `core.acceptance.set` 提供单项整文件的 `file`、单项分组的 `group` 或同一 TEST 多项的 `session`。有分组时还须提供 `list`。首轮保存项目运行器后，第二轮沿用运行定义，仅由当前图得出清单并完成实际确认。`twoRounds` 通过 `host.acceptance` 使用旧显式模式。两种调用都需要宿主提供真实设计、生成和审阅。

`Host` 根据 `modules`、`tdds` 和公开待办逐文件处理影响。示例中的三次规格确认分别提供 `confirmed_batches`；每次 `host.propose(c)` 消费对应方法返回的完整讨论。普通 FSD 或 TDD 讨论使用 `c.evolution.upstream_changes` 中该文件的来源、前后修订和正文作设计判断。若同文件有被阻塞的目标，按 `core.fsd.create` 的受理示例先处理就绪提供方，刷新讨论后仅提交本次可受理的目标。以 `change` 表示数组中的一项，可用 `prdConfirmation.confirmed_batches?.includes(change.batch_id)` 对照本次 PRD 已确认来源，用 `fsdConfirmation.confirmed_batches?.includes(change.batch_id)` 对照本次 FSD 已确认来源。递归分解中的未冻结父模块变化随讨论一并交付。/2 的普通 TDD 由 FSD 本层直接实现的具体职责细化，FSD TEST 在本层直接绑定模块验收文件，TDD TEST 绑定自己的单测文件。/1 的测试 TDD 按原图和原来源消费。选中的旧来源通过公开 `originId` 处置。最终确认失败后按 `core.version.confirm` 的结果表判断是同轮补验还是开启新轮，保留适用的本轮通过证据。

`reviewCurrentPending` 每提交一次就重新读取本层待办，优先处理就绪目标。父职责受理后新出现的子 FSD，或同一文件中剩余的就绪目标，由宿主根据新讨论的实际来源再次提案。子 FSD 的 `parentSplit` 从当前图的传入 `decomposes` 边取得，同一组 `parentSplit`、`childRootId` 和 `file` 用于 `fsd.decompose` 的分析与提交，提交沿用该次讨论令牌。普通根 FSD 和 TDD 分别用各自的 `create`。原有正文、关系或测试判据仍适用时，宿主可交付空差异以受理本次就绪目标。只剩阻塞目标、发现未处置的旧来源或提交未消除任何本次选中的目标及其来源待办时，流程停下等待审阅。

示例检查当前版本的全部生成候选及退役义务。目标字节已加载且 findings 为空时，匹配当前字节的写入回执或已核验的复用都可以满足生成要求。普通复用没有写入回执，仍保持原字节。缺少有效证据的可写制品继续交付和生成。显式迁移中尚未完成的 regenerate 仍须实际改动目标字节并登记写入回执。随后核验整版制品与本轮全部必需 TEST 的真实通过。生成模块 TEST 时根据该模块自己的公开契约编写黑盒场景。生成根模块 TEST 时，使用该版所选顶层职责的项目公开调用与所需公开类型。根 FSD 的空接口区段仍允许从显式登记取得这些契约。执行时模块等待其全部直属普通 TDD 的必需单测与所有直接子模块的必需验收实际通过，再取得本模块自己的运行证据。

## 从旧命名导出迁移

0.2.0 在开发期一次性替换旧接口，不保留旧五函数的包根兼容导出：

| 已移除的包根函数 | 公共替代方式 |
| --- | --- |
| `getSessionContext(root)` | `await core.session.get()`，从结果信封读取事实 DTO |
| `evaluateWriteGuard(input)` | `core.guard.evaluate({ toolName, input })`；项目目录由 client 注入，返回结果信封 |
| `issueGenerationToken(root, delivery)` | `await core.delivery.prepare({ tddRootId, version? })` 内部完成签发；不接受自行组装的交付身份 |
| `registerGenerationReceipt(root, { generation_token })` | `await core.generation.registerReceipt({ generationToken })` |
| `verifyGenerationReceipts(root, version)` | `await core.generation.verifyReceipts({ version })` |

同步旧读/回执调用改为 `await`；先判断 `ok`，再读 `data`。移除消费者的 `ProjectRoot` 拼装、`NextAction` 等旧建议类型与字段；不使用深层 import 继续调用内部实现。令牌的输出字段仍为 snake_case，输入改用 camelCase。

| 与 CLI 或旧行为的差异 | Node 集成方式 |
| --- | --- |
| 图方向 `from/to` 已移除 | 使用 `in/out/both`；方向原值在结果中返回 |
| 关系过滤与版本选择 | `rels` 使用四种实际 `EdgeRel`，与 `direction` 独立；`version` 由共享 API 校验；CLI `--depends-on` 对应 `depends_on` |
| `baseline-summary` 始终表示摘要 | Node `baselineSummary()` 返回 `{ scope, items }`；原统计消费者改用 `baselineStats()` |
| CLI 摘要默认 YAML，JSON 成功为 `{ ok: true, data: items }` | API 始终返回完整 DTO，CLI 成功结果只投影条目数组。CLI 的 `--scope` 接受 `prd`、`fsd`、`tdd` 和 `all`，缺省为 `all`。Node 调用省略 `scope` 即查询全部基线条目。 |
| CLI `--content-file` | Node 只收 `content` 字符串；不传 shell 引号、argv 或文件来源选项 |
| CLI `codegen prepare` 固定文件交付 | Node 缺省内存交付；`output: "file"` 才返回文件指针，两者均登记元数据 |
| CLI `--new-model` 为兼容空操作 | Node `InitInput` 不包含 `newModel` |
| CLI stdout 与进度 | CLI 进度输出到 stderr，普通命令输出单 JSON；Node 用回调和结果信封，不自动打印；CLI 退出码只镜像外层 `ok` |

`dispatch(argv, options?)` 仍是包根的 CLI 适配函数，返回 `Promise<CliDispatchResult>`；摘要成功可能带 `presentation: { format: "yaml" | "json", projection: "baseline-items" }`，供 CLI 选择展示，不是 Node 业务 DTO 或持久化内容。通用 `CoreResult` 为 `ApiResult<Record<string, unknown>>`；各个命名方法保留具体结果类型。Node 集成直接调用本文的分组方法即可。
