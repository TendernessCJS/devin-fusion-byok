---
trigger: model_decision
description: "改探针标记表或缓存判定，或排查「Devin 升级后插件静默失效」时必读"
---

# 原生契约漂移探针（native-contract）

`src/activation/native-contract.cjs` —— 只读自检：Devin 升级后私有 ACP 契约（RPC 名、protobuf 字段、缓存代际、stopReason 枚举、bundle 字符串）可能变化而测试仍全绿，探针让升级**自报漂移**而非依赖人肉逆向。

- **调用时机**：`enable.cjs` 激活完成后 fire-and-forget，结果存 `lifecycle.nativeContract`；失败永不抛到激活流程。返回契约：`status: ok|drift` 命中缓存时附 `reused:true`；`unavailable`（含 `code`）与 `unsupported` 不写缓存、不上面板。
- **五个产物**：`native.extensionPath` 实为 `.../extensions/windsurf`（无 `/devin`）。**不要按层级推算路径**——`findAppRoot` 从 extensionPath 向上最多 6 层按 **`.app` 结构**锚定 app root：目录名 `app`、父 `Resources`、祖父 `Contents` 且 `Contents/Info.plist` 存在（不再用目标产物 `workbench.desktop.main.js` 当锚——锚与目标同源会让产物丢失被误判成 layout-unknown；该产物现在只叫 `DESKTOP_BUNDLE`）；找不到 → `layout-unknown`（`unavailable`，不写缓存、下次重试，属环境问题**不是契约漂移**）。结构分类与超限策略由 `inspectArtifacts` 统一提供给探针与 `scripts/native-contract-report.cjs`，两处不得各自实现。app root 记 `<app>`：
  | 键 | 路径 | 缺失语义 |
  | --- | --- | --- |
  | `cli` | `<app>/extensions/windsurf/devin/bin/devin` | `unavailable`，不写缓存、不报警 |
  | `ls` | `<app>/extensions/windsurf/bin/language_server_macos_arm` | 同上 |
  | `desktop` | `<app>/out/vs/workbench/workbench.desktop.main.js` | **drift**，记 `artifact-missing` |
  | `acp` | `<app>/extensions/windsurf/dist/extension.js` | **drift**，记 `artifact-missing` |
  | `exthost` | `<app>/out/vs/workbench/api/node/extensionHostProcess.js` | **drift**，记 `artifact-missing` |
  plist = `<app>/../../Info.plist`（即 `Contents/Info.plist`），正则取 `CFBundleShortVersionString`，取不到记 null。缺失语义两档的理由：bundle 被改名/拆分 = 集成面**无法验证**，必须让人看见而非安静跳过。
- **两级标记**：`REQUIRED` 缺失即 drift——cli `GetCliModelConfigs`/`GetUserStatus`/`GetCliTeamSettings`；ls 三个服务命名空间（见下条）+`cascade_model_config_data`/`GetUserJwt`/`GetWebSearchResults`（后两个支撑外部 Fast Context MCP）；desktop `cascade_model_config_data`/`userStatusProtoBinaryBase64`（后者是 auth-status 注入写入字段；改名会让注入静默失效）；acp `state_update`/`plan_update`/`available_commands_update`/`config_option_update`/`session/set_config_option`/`cognition.ai/subagent_context`/`cognition.ai/clientMessageId`/`cognition.ai/isOptimistic`/`reconnectingMaxDelay`（`subagent_context` 是 3.16.11 从 chat 档迁入；`context-state`/`auto-continue`/`goal` 都读该 `_meta`；最后一个是本地 connector 崩溃的唯一可观测状态，改名即失明）；exthost `windsurfLanguageServer`/`setPort`/`windsurfAuth`/`setAuthStatus`/`windsurfAcp`/`registerConnection`/`updateConnection`/`getRemoteExecServer`。`INFORMATIONAL` 缺失只记录——cli `model_configs_v7`/`max_turn_requests`/`end_turn`/`refusal`/`assignment_jwt`；ls `GetUserStatus`/`GetCliModelConfigsForSite`/`GetCascadeModelConfigsForSite`/`GetCommandModelConfigsForSite`/`assignment_jwt`/`GetModelStatuses`（`GetModelStatuses` 结论见 `catalog-and-picker.md`；`*ForSite` 未触发见 `retired-and-deadends.md`）；acp `cognition.ai/auth`/`cognition.ai/finishedOutcome`/`cognition.ai/abort`/`plan_removed`/`_session/elicitation`/`session/archive`/`_cognition.ai/session/archive`/`ext/method`（前三个 `_meta` 键是 3.16.11 从 chat 档迁入；`clientMessageId` 已在 acp REQUIRED；`auth` 在 3.12.17 里零消费者，保持 INFORMATIONAL）；exthost `setCsrfToken`/`registerAvailableConnector`/`registerRemoteHostProvider`/`handleClientRequest`。exthost 覆盖扩展宿主隐藏 API 面：3.16.11 整段移除 `setChildLanguageServerInfo`（连同 worktree LS group 符号）时，旧四产物仍全命中、运行也不报错；把宿主 API 面纳入扫描后，同类删除会在 `missing.exthost` 或 behavioral fallback 前有静态告警。扩展已不保留该分支，因此该 API 仍**刻意不列入任何标记表**，避免永久 informational 噪音。代际与枚举会演进，**误报比漏报更伤**。
- **服务命名空间是已纳入探针的无声失效面，2026-10-28 起进 REQUIRED（当时 `PROBE_VERSION` 6，现为 13）**：桥的 `CATALOG` 正则（`src/runtime/bridge.cjs`）按**完整方法路径**匹配，路径里的三个命名空间
  `exa.language_server_pb.LanguageServerService` / `exa.api_server_pb.ApiServerService` / `exa.seat_management_pb.SeatManagementService` 一旦改名，后果是三层同时静默：
  桥不拦截（BYOK 从 picker 消失）→ 运行期未知上报**不报**（它只报方法名含 `Model|ModelConfig|Catalog` 的，`GetUserStatus` 不含）→ 探针原先不含服务名，仍报 `ok`。
  三个名字在 ls 产物里均实测存在（`ls/desktop/acp` 亦含前两个与第三个），所以设卡不会误报。诊断口径：面板「更新/契约」显示 drift 时先看 `missing.ls` 里是不是这三个之一——是则说明 Devin 换了命名空间，**拦截正则必须同步改**，不是简单加白名单。
- **凭据存储探针（`authStoreStatus`）**：只读打开 `state.vscdb` 查 `windsurfAuthStatus` 是否存在 → `present|missing|unknown`；**只上报、不参与 drift、绝不读值**，且只在真扫描路径执行（`stat`/`signature` 命中时不打开数据库）。
- **三级缓存判定**（缓存 = globalStorage `native-contract.json`）：`stat`（五产物 size+mtimeMs 全等）→ `signature`（五 sha256 按 cli:ls:desktop:acp:exthost 拼接，mtime 变字节不变走这层并回写 stat）→ 每产物单遍合并扫描。单产物 >400 MB 记 `too-large`（cli/ls→unavailable，bundle→drift）。
- **纪律**：探针只读，**不得据此自动降级或关闭任何功能**；drift 写一条 `native-contract-drift` 并在面板显示「桌面主 bundle 缺少 …」；`reused`/`unavailable`/`unsupported` 静默。
- **报告脚本**：`node scripts/native-contract-report.cjs [--json]` 输出五产物 sha256 与标记命中快照，发布前留档 diff。只读。
- **已知边界**：只覆盖字符串级契约——字段号语义、行为、消息形状变化查不出来。
- **缓存键** = `stat`/`signature` + `PROBE_VERSION`：**改标记表或探针语义必须 +1**，否则旧判定被复用、新标记永不扫描。实测依据：0.5.1→0.5.2 真机缓存缺 `authStore` 键（0.5.1 写入），证明旧 `ok` 被复用、`GetUserJwt`/`GetWebSearchResults` 未被扫描。desktop 的 `devin.refreshUserStatus` 降级为 INFORMATIONAL（3.12.17）即触发 `PROBE_VERSION` 6 → 7；`cognition.ai/auth` 降为 INFORMATIONAL 即 7 → 8。3.14.30825 的内置 CLI 已改用 v7，因此诊断标记改为 `model_configs_v7`（仍为 INFORMATIONAL），`PROBE_VERSION` 8 → 9；不改变缓存写入资格。3.14.30833 复核标记全命中、仍为 v7，probe 保持 9。3.16.11 移除独立 chat bundle、`_meta` 键并入 acp，`PROBE_VERSION` 9 → 10；同版完整审查新增 exthost 产物与 desktop `userStatusProtoBinaryBase64`，`PROBE_VERSION` 10 → 11；删除已死的 desktop `devin.refreshUserStatus` informational，`PROBE_VERSION` 11 → 12；app root 锚定从目标产物改为 `.app` 结构检查并共享 `inspectArtifacts`，`PROBE_VERSION` 12 → 13。
- **运行期未知目录 RPC 侦测**：`bridge.cjs` 对「RPC 形状 + 方法名含 `Model|ModelConfig|Catalog` + 不匹配 `CATALOG` 正则」的请求记一次 `catalog-rpc-unknown`，按方法名去重后落到 globalStorage `catalog-unknown.json`（`{at, rpc}`，上限 50，只记方法名）。理由：桥的方法名是硬编码白名单，Devin 新增一个携带目录的 RPC 不会报错，只会让 picker 里 BYOK 条目**安静地少一部分**。这份收据是升级后唯一能自查「有没有新目录面冒出来」的落点——**不得**据它自动降级或自动放行。
- **`assignment_jwt` 是 INFORMATIONAL 标记**（cli+ls）：官方 `ModelAssignment` 带该字段，我们的本地应答刻意不带（CLI 3000.11.228 实测仍不校验）。标记消失说明契约变了，届时本地指派可能被校验失败——这是提前量，**不是**要求我们伪造 jwt。

- **覆盖边界**：本探针只做产物内**字符串存在性**扫描；字段号/字段名的强断言在 `test/native-field-contract.test.cjs`（`EXPECTED_FIELDS`/`EXPECTED_REFS`/`EXPECTED_ENUMS`）。两者互补——「探针 ok」不等于「字段号还成立」，反之亦然。
- **markers `ok` 不证明行为**：`status:"ok"` 只是标记命中快照，新 hook 的真实运行、`assignment_jwt` 的运行时校验、端到端验收都不在其覆盖内。升级后先跑 `npm run verify -- --with-tests`（静态契约 + 运行期契约缓存 + 已安装身份 + 日志聚合 + 窄测）；3.12.32 与 3.12.43 均 `ok`、`missing` 为空，逐版记录见 `docs/native-compat-verification.md`。
