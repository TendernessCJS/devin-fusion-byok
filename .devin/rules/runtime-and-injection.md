---
trigger: model_decision
description: "改 ACP 注入、backend 生命周期、日志、受管设置写入、重试预算或安全校验时必读。"
---

# 运行时与注入（runtime-and-injection）

Devin 私有接口依赖、ACP 注入、backend 生命周期与关闭、日志与密钥纪律、用户设置写入、重试预算、安全边界。

- 全部为 CommonJS（`.cjs`），`package.json` 无 `dependencies`。**不要引入运行时依赖**，也不要改成 ESM。
- 日志只允许记录模型名、工具名、状态码、计数。**禁止**把 `apiKey`、控制令牌、`authorization` 头、对话正文写入 output channel 或 `runtime.log`；新增日志前确认
  payload 不含凭证。
- 用户可见文案（面板、错误消息、README、命令标题）用中文；代码注释用英文。
- 面向供应商的发现与推理请求必须带 `redirect: 'error'`，避免密钥和对话被重定向到其他地址。
- 写用户设置（`devin.acp.agentEnv` / `devin.acp.agentPreferences`）必须走 `src/lifecycle/owned-settings.cjs` 的 receipt
  流程，且 key 需在 `permitted()` 白名单内，保证可回滚。不要直接写 `settings.json`。
  已配置 `http.proxy` 时 `enable()` 还会经同一 receipt 写入 `NO_PROXY=127.0.0.1,localhost,::1` 回环豁免，代理清空后由迁移分支自动还原。
  上游代理由宿主经认证控制面下发给独立 backend，不依赖扩展宿主网络补丁；配置、换代与身份验收见 `upstream-routing.md`。代理 URL/凭据不进日志或收据。
- 服务商错误自动继续的连续预算是 **5 次自动重试 / 10 分钟窗口**；触顶必须停止、结算等待中的请求并提示用户。截断续跑链的预算是**每个真实用户轮次最多 10 次自动续接**（`PLAN_ATTEMPT_LIMIT`，触顶记 `plan-attempt-limit` 并提示）；可续 `stopReason` 只有 `max_tokens` 与 `max_turn_requests`（`end_turn` 是正常收尾，不续）；**有未完成 plan 时额外要求 plan 确有进展**（否则记 `plan-no-progress` 并停），无 plan 的截断直接续；计划状态按原生语义**只保留当前计划**（新计划取代旧的、`plan_update` 非 `items` 类型不产生计划记录），不做累积，旧的「按 planId 累积」已移除；两链预算彼此独立，也都与 Goal 的预算独立，不能互相绕过；plan-retry 与 error-retry **计数分离**——error 重试不增加 plan 的 `attempts`、不占 plan 名额（共享时实测退避被拉成 2s→4s→8s→16s）；截断但**零正文且零工具调用**不续（`decision: stop`、`reason: truncated-empty`，同一预算下必然复现）。所有合成乐观 user 消息（auto-continue 与 goal 两处）**必须**带 `cognition.ai/messageSubIndex: 0`：客户端只在 clientMessageId 与 messageSubIndex 同时匹配时把回显并入 part，缺它则 append 成第二个 part、气泡文案重复。**依据**：原生只给 `max_turn_requests` 配 continue 语义、`max_tokens` 无任何处理、`end_turn` 无 affordance（枚举与偏移见 `acp-protocol-fields-forensics.md`），且本机全量 31 条评估里 `hasPendingPlan` 恒为 false（2026-10-28 跨 23 个宿主 channel 文件统计）——旧门控等于永不生效。**未验证的假设**：CLI 是否把供应商截断报成 `max_tokens`（本机 `max_tokens` 出现 0 次）；验证只需等一次真实截断后看 `acp-turn.stopReason`，**若落在 `end_turn`** 说明截断不可区分，应回退为「`end_turn` 仅在 `hasPendingPlan` 时续」的上游形态，不要靠加宽 `CONTINUABLE_STOP` 掩盖。
- **两个开关默认关**，运行期从未触发过时不要假设它们有效：每次轮次结算都写一条 `auto-continue-evaluated`（固定 14 字段：`site`/`stopReason`/`enabled`/`onProviderError`/`untilPlanComplete`/`suppressed`/`retryDisallowed`/`providerErrorMatched`/`terminalBlocker`/`hasPendingPlan`/`planUpdates`/`pendingItems`/`decision`/`reason`，**不记任何正文或 id**）。`decision` 取值 `error-retry`/`plan-retry`/`stop`/`untracked`；`reason` 只在非正常路径为字符串（`disposed`/`inactive`/`retry-disallowed`/`session-gone`/`superseded`/`generation-mismatch`/`no-stop-reason`/`cancelled`/`refusal`/`truncated-empty`），正常评估为 `null`；`planUpdates`=本轮收到的 plan 家族 session/update 数，`pendingItems`=未完成条目总数——两者用于判定「原生是否真的下发 plan 事件」。判断"某次为什么没续"只认这条事件，别靠猜——`auto-continue-miss` 只在尾部文本像供应商错误时才写，plan 链完全无记录。该事件字段集有测试钉死，加字段须同步改测试。**「为什么被取消资格」认 `auto-continue-disqualified`**：`reason` = `permission`(`method`) / `state`(`state`,`stopReason`) / `reset-method`(`method`) / `session-info`(`trigger`, `outcome` 仅枚举值) / `new-prompt`。`permission`/`session-info` 标记仅撤销已排队续跑（运行中只观测）；`finishedOutcome` 仍终止（判据见 `auto-continue-forensics.md`）。
- **合成的 `continue` 必须带 `cognition.ai/messageSubIndex`**（2026-10-28 真机复现并修复）：原生客户端把 update 的 `_meta` 继承到每个 content part，chunk reducer 只在 **`clientMessageId` 与 `messageSubIndex` 同时相等**时才把 agent 回显的 chunk 合并进已有 part，否则走 `content.concat` 追加新 part——缺 subindex 的表现是**同一条气泡里显示 `continuecontinue`**（v1 `user_message_chunk` 与 v2 `user_message` 两条分支都要带，`auto-continue-stream` 用例已钉住）。给合成消息加 `_meta` 字段时照这个形状抄：native 自己的乐观消息就是 `isOptimistic` + `clientMessageId` + `messageSubIndex` + `timestamp`。

- `SOURCE_FILES` 由加载期 require 图推导，机制见 `architecture-boundaries.md`；此处只记禁令：**backend 闭包禁止动态 require**（非字面量 specifier 让推导抛错、起不来）。

- 本扩展不修改 Devin 应用本体、不重新签名、不安装证书、不改系统代理。保持这个前提。
- 强依赖 Devin 私有接口：catalog 的 protobuf 字段号与 Connect 帧（`src/protocol/wire.cjs`、`src/catalog.cjs`）、ACP 连接器面
  （`windsurfAcp.registerConnection` / `connector.sendRequest` / `connector.forwardClientRequest`，被 `acp-observer.cjs`、`auto-continue.cjs`、
  `goal/continue-hook.cjs` 观察与包装）、CLI 的 `WINDSURF_API_SERVER_URL` env 覆盖（经 `devin.acp.agentEnv` 受管设置注入，ACP
  通道的实际入口）、Fast Context 的 `GetDevstralStream`（`src/fast-context/remote-client.cjs`）。这些接口不稳定，改动附近代码时按「可能失败」处理，
  不要在失败路径上伪装成功。legacy Language Server 桥接面已随 Devin 3.17.16 整体退役：本仓不再保留 LS `Heartbeat` 抓端口、`setPort` 包装或目录桥，
  桌面目录由 auth-status 写入，ACP 仅旁观会话目录；两条健康信号不可互相替代，backend 转发核心在 `src/runtime/forward.cjs`。
- **实测依据与排障判据已分卷到 `runtime-forensics.md`**：`authenticate._meta` 与 env 的凭据优先级、`agentEnv` 只覆盖主 agent、注入是否生效的判据、catalog 路径与日志归属、连接归属、转发的 gzip 体积都在那一卷。**改注入或排查「改了没生效」前必读**；两条禁令仍留在本卷：**不要用 `meta.api_key` 替代 env 注入**，**不要把某一时刻的 `lsof` 计数当作架构常量**。
- **ACP 注入的两条边界**：ACP 只钩未来注册、本地 connector 的终态是 `reconnectingMaxDelay`——判据见 `runtime-forensics.md`。LS 时代的 `http.request` 共享补丁已随桥删除，不得作为现状引用。
- **远端窗口（Remote-SSH/WSL）只提供反向隧道**：完整契约、probe 与 `getRemoteExecServer` 降级语义见 `remote-injection.md`；本地窗口仍走本卷的注入面。
- 模块归属/`src/runtime` 分区/门面/架构守卫的完整表述见 `architecture-boundaries.md`（职责清单以该卷为准）。
- **配对/形状判断必须复用出站构造，不要另写一套**（2026-10-26）：`anthropic.cjs` 的 `buildTurns(request)` 是「neutral history → 合并后 turns」的**唯一**实现，`buildAnthropicBody` 与观测用的 `inspectToolPairing` 都复用它。为诊断另写一份合并逻辑会把并行工具结果判成「非相邻」——这是本区块唯一容易做错的地方。诊断**只读不写**：探针在 `buildRequestBody` 之前跑，不得改变报文；新增探针一律「计数 > 0 才记」并包 try/catch，避免每轮刷日志或让观测拖垮请求。
- `AssignModel` 本地应答不含 `assignment_jwt`（官方 `ModelAssignment` 响应带该字段）。CLI **3000.11.228** 实测仍不校验（本地应答不带 jwt，指派与推理均正常；3000.10.48 起一直如此）；若未来版本强制校验，
  本地指派整体失效——届时改为转发上游或显式降级，不得伪造成功。
- **backend 转发目标由宿主推送并受硬门控**（完整契约见 `upstream-routing.md`）：生产 backend 冷启动 originless，
  宿主只把 auth-status 已确认的 `apiServerUrl` 经 `POST /_runtime/upstream` 提交（`null` 才是显式 SaaS），
  protocol 2/`upstreamReady` 不达标时不得写代理或托管设置；remote 只消费已确认的共享 backend，永不自行选择
  origin。只传 URL、仅内存、拒自指；写入点只在 `enable.cjs`。
- 修改行为时不要放宽现有安全校验（Origin 一律 403、控制令牌 `timingSafeEqual`、webview 只用 `createElement`/`textContent` 不用
  `innerHTML`、CSP nonce）。
- **backend 的 ingest 必须拒绝我方 uid**（`/^(?:fusion-)?dfbyok-/`）：宿主的读取端把「被提供的 dfbyok uid」当作非法目录并直接抛
  `native_catalog_invalid`，一旦 backend 存了我方条目，**宿主的每一次 refresh 都会失败**。`pushNativeModels` 与 `isUpstreamUid`
  共用同一个谓词，避免两侧漂移。

- **关闭路径的每一段等待都必须有上限**：`close()` 里三段等待（在途请求排水、监控队列 flush、`server.close()` 等连接结束）原本都无上限。半读的 SSE 流会让请求既不 finish
  也不 close → `release()` 永不执行 → 排水永不完成 → `close()`/`stopped` 永不 resolve；而 SIGTERM 的处理器本身就在 `await close()`，
  于是**信号变成空操作**，进程只能 SIGKILL（2026-10-14 实测：必须 `kill -9` 才清掉孤儿 backend）。现在前两段用 `drainTimeoutMs`（5 s）兜底，第三段
  **单独用 `socketCloseTimeoutMs`（1 s）**——它只等连接消失、不与请求工作重叠，共用 5 s 会把每次交班的不可用窗口拖满 5 秒；超时后先 `getConnections`
  采样连接数、再 `closeAllConnections()` 强制收尾并继续走到 `stopped`，保证「关得掉、也杀得掉」。**不要退回无上限等待**，也不要只在超时日志里记录而不强制关闭。
- **流式 RPC 不设 body 空闲上限**：`/exa.<pkg>.<Name>Service/Stream*` 与 `.../HandleStreaming*` 是长连接推送，事件间隔按分钟计——body 空闲上限换不到保护，只会误杀（3 天 316 次 `forward-timeout`、全部 `phase=body`、约 30 分钟周期、均在 `StreamCascade*ReactiveUpdates`；响应是 pipe 直通不缓冲、客户端断开即 destroy upstream）。`streamingIdleMs` 仅作显式覆盖（测试注入用）；
  `connect`/`headers` 计时器**不变**——不把「上游不可达」拖成永久挂起。改 `forward` 时不得退回对推送流施加普通 idle 超时，也不得放宽前两个阶段的快速失败。

## ACP 附着判定的激活语义（2026-12-04；2026-12-15 修订）

- `acp-observer.status.attached` 只表示**本次 observer 安装后**是否有新注册连接完成原生 `registerConnection` 注册，不是宿主进程生命周期状态；wrap/attach 提前成功但原生注册抛错时必须回滚且不计数。同一宿主此前附着过、dispose 后重装且无新注册时必须回到 `false`。
- registry 的 `everAttached()` 与缺失探针计数也只应在原生注册成功后推进；它仍可作为层内诊断保留，但面板/健康判定不得再消费它，否则停用→启用后会把无观测面的窗口误导向「重载窗口」。
- `acp-attach-missing` 同样按激活 arm：以 arm 时的注册计数为基线，只看之后是否有新附着；层数归零后重置并在下次 `addLayer` 重新 arm。
- 会话模型健康证据与原始观测计数分离：`responses/last` 仍是全部已观察响应的原始遥测，健康判定只消费 `modelResponses/lastModel`——只有带 model selector 的响应才能证明或推翻会话目录；mode-only 响应不能覆盖上一次 selector 证据。
- 面板「推理入口设置」只读当前 `devin.acp.agentEnv` 配置（受信读合并值、不受信只读 global）；它不代表已经 spawn 的 devin-cli 进程实际环境。

## 架构审查结论（2026-10-26 实测；耦合清单，不是待办清单）

- **激活层没有共享容器**：`shared`/`deps.stores` 已随每激活实例重构整体移除，`test/architecture.test.cjs` 的形状守卫直接禁止 activation 代码里出现 `shared`/`stores` 标识符（注释剥离后扫描）。服务状态私有于各 factory（`catalogSync`/`cacheSync`/`settingsOwner`/`selection`/`continuation`/`panel`/`session`），跨服务只走命名方法；**不要重建任何共享可变对象**，跨 activate 串状态的事故会以「旧实例回调写进新实例」的形式回归。
- **激活期新增 `await` 后必须检查代次**（`isSuperseded(generation)`），避免停用后装回钩子。
- **`runtime/port.cjs` 留在 `runtime/` 是刻意的，别挪**：`backend.cjs` 自己 `require('./port.cjs')`，而 backend 闭包守卫禁止 `network` 目录、根文件只允许 `catalog.cjs` ⇒ 挪到 `network/` 或 `src/` 根会让两条守卫**同时**失败。看着像层方向倒置，实际是 `BACKEND_RUNTIME_ROOT` 白名单允许的设计（`catalog/build.cjs` 与 `config/config.cjs` 引它只为“单一地址来源”）。
- **失效判据统一在 `src/activation/liveness.cjs`，两个函数语义不可互换**（2026-10-26）：`live(lifecycle, config)` = `!activationDisposed && enabled !== false`（还能用吗）；`superseded(lifecycle, config, generation)` = `generation !== activationGeneration || enabled === false`（这一刻的代次工作是否该放弃）。**`superseded` 不含 `disposed`**——禁用会作废在途工作但激活并未销毁，需要两者时**显式组合**（`superseded(...) || lifecycle.activationDisposed`）；把 `disposed` 并进 `superseded` 会悄悄改变行为。
- **不要重建已退役的发布确认链**；`devin.refreshUserStatus` 自 3.12.17 删除，现行目录写入契约见 `catalog-publication.md`。
