# Devin 原生兼容复验记录（滚动）

本文件记录 Devin Desktop 的复验结果。**它是观测记录，不是兼容性承诺**：`status: ok` 与测试全绿只说明本轮核对过的面仍然成立，不覆盖真实会话的端到端行为。

## 3.17.16 基线

| 产物 | 路径 | 字节 | sha256 |
| --- | --- | --- | --- |
| cli | `…/extensions/windsurf/devin/bin/devin` | 236,997,232 | `e95f248f2b5cc596153deae02cd4f9b76e7521ec61e45055e3cac36fb16b185d` |
| desktop | `…/out/vs/workbench/workbench.desktop.main.js` | 23,881,441 | `e52decc69f9ffba84a494d163a6f2abc8d74bfbe4173e5da60cf7f6b45d9645f` |
| acp | `…/extensions/windsurf/dist/extension.js` | 6,518,945 | `96d3760d3f970267e899b846018d70f5e74743154de4f64db72a24de386c5598` |
| exthost | `…/out/vs/workbench/api/node/extensionHostProcess.js` | 2,645,743 | `36a2ff9883fc5f1205b3604ca1a19564321f289877caefd9a86616379680483c` |

- `language_server_macos_arm` 已不存在；`windsurfLanguageServer`/`setPort` 在产物中消失。探针删除 ls 产物与这两个 exthost 标记，`GetUserJwt`/`GetWebSearchResults` 在 acp REQUIRED。
- `node scripts/native-contract-report.cjs` 本轮实测：四产物、`status ok`、`missing {}`、informational 仅 `exthost: setCsrfToken`、凭据存储 `present`。
- 2026-12-11 历史观测：当时已安装的 1.0.0 是**上一份基线，不是本源码树的新安装**；装后 `verify --with-tests` 六项全 PASS，窄测 153 通过 / 0 失败，基线源码 `npm test` 2193 通过 / 0 失败。运行日志窗口内 `chat-complete` 全 200、`request-error` 0。桌面目录由 auth-status 写入，ACP 提供独立会话观测。
- 2026-12-11 历史观测中的同版本回滚产物 `devin-fusion-byok-1.0.0.vsix`：449,482 B，SHA-256 `4deb6da4a8191644905cf7dd02558e4990ca17bcfccdfd9d4f7c5150b74ce648`；它不是当前候选包。回滚并重载后，核对活动 backend 的 `sourceId` 和 `instanceId`，不能只核对磁盘目录。
- 后续源码契约（探针 v16、激活期桌面版本栅栏、models-only 上传、authStatus 健康面）只由本仓合成测试覆盖；在未重新打包安装前，不声称运行中的 1.0.0 已具备这些行为，也不声称当前 1.0.0 已经发布。
- 2026-12-14 同版本覆盖安装后的实例扫描验证了真实 BYOK 完成与 assignment 固定枚举；`native-chat` 只证明透传 `GetChatMessage` 的上游 HTTP 响应完整结束，不证明 SWE 执行或角色关联。

### 原生 allowlist 权威边界（2026-12-11）

后续源码契约中，宿主上传 `/_runtime/native-models` 只含 `models` 与可选 `revision`；`allowedMode`/`allowedUids` 仅由 backend 对 CLI `GetCliTeamSettings` 的原始观测写入，控制面收到这两个旧字段会在任何 ingest 变更前拒绝。宿主只在身份校验后的读取中采纳该清单，缺失、失败或自相矛盾的读取保留上一次已验证视图；验证过的 backend instance 更换只触发模型载荷重推。该边界由本地合成测试覆盖（三次空观测去抖、错误打断、legacy 字段拒绝、models-only 保留清单、instance 更换重推）；这里不表示当前已安装扩展或 backend 已具备该行为。

### 3.17.20 聚焦 fragment 复核（2026-12-15）

3.17.20 的 9 个聚焦 fragment 全部完成解析，得到 850 条 relations 与 10 条 call-flow 的本地候选证据；它们只用于静态交叉定位，不宣称运行时覆盖。复核确认宿主 connector 仍在私有 `Map` 中、只能钩未来注册；配置读取存在受信 merged scope 与不受信 global-only 之分；隐藏的 local-tools 面显式复用 global `devin-cli` 配置。该次静态取证时仍在运行的是此前已启动的 backend；这段取证不证明新 Electron 已加载代码，重载后的身份和流量需单独验收。

### 3.17.21 复验（2026-12-16）

| 产物 | 字节 | sha256 |
| --- | --- | --- |
| cli | 237,375,632 | `d3643b5b30f7d9380b167313dd63bba9fc89dfd986f30d7dc954f182968f3b84` |
| desktop | 23,882,213 | `2c8a679c9736d40f8888cfa034951439a4ad8b8d9328ab2861f711735d55804e` |
| acp | 6,520,108 | `6ce32fea84caf9f861ec4fa5ce34c249f09bd28a9121d0c485d8345613041f59` |
| exthost | 2,645,833 | `e7b4b43617722877c1d14fe8afce64a90e787e660dec107e8ee9fec3acbb45f4` |

- 官方 changelog 仅一条修复：Home composer 组织选择器切换。desktop/acp/exthost 字节数与 3.17.20 完全相同（原位小补丁形态），cli 收缩约 50 KB；全部 REQUIRED 标记命中，探针 `status: ok`。
- 聚焦 fragment 复核：按 webpack 模块边界切出 4 个完整模块（acp 注册连接器 / local-tools / spawn 链、exthost ExtHostWindsurfAcp 注册面），REA 7.1.0 全部解析成功、0 失败。三条链路结构与 3.17.20 一致：connector 仍在宿主私有 `_connectors` Map、constructor 内 `registerConnection(this)`；`agentEnv` 受信 `.get(this.id)` / 不受信 `inspect(this.id)?.globalValue`，local-tools 仍显式读 `devin-cli` globalValue；`spawnChild` 合并 `env:{...process.env, ...connectorEnv, WINDSURF_EXT_HOST_PID}`。证据 manifest 在 `/private/tmp/rea-3.17.21-impact.mGbuCV/`（临时目录，非永久留档）。
- 运行验收：标准 `verdict ok`，窄测 164 通过 / 0 失败；backend 未随应用更新重启（昨天 12:21 的 PID 1964 仍在服务），新扩展宿主激活链路 `proxy-push`/`upstream-push`/`native-push` 正常，`acp-models` 观测 `modelSelectors=1`。观察窗内唯一失败是 deepseek 供应商 402 配额错误，与升级无关。

### 3.18.2 复验（2026-12-22）

| 产物 | 字节 | sha256 |
| --- | --- | --- |
| cli | 239,457,872 | `89f5d3a54755c4d02623efe31fe76ade1bb97827d947c9289206e52fa92c4093` |
| desktop | 29,470,666 | `4f4ab08ae70e021548d1fedd6e52f5a379ffaa1cc148db3446bb2f33598cbeb8` |
| acp | 7,228,377 | `33d41efa41a74229b4b13bdff61809322f6da73feb715177f9e06ab1cc10ce93` |
| exthost | 2,788,638 | `72374d168058fc7ded7ed4b4ed8d36946342532ae208ef5929cf99232e755f66` |

- 官方 changelog：Devin Local computer use（三平台）、Remote SSH Windows 主机、开机自启、`/handoff` 提议推分支、Plan 转 Cloud 等。全部 REQUIRED 标记命中，探针 `status: ok`，四产物相对 3.17.21 均有字节变化（正常版本更新形态）。
- **webapp picker 产物漂移（本次复验的实质变化）**：`chunk-home-page-*` 的 intersection 函数仍在原 bundle（pick/mapper 锚可复用），但周边重构——catalog merge 反转为 `{...t,label:e.label,...}`（`provider` 字段消失）、optionMerge 不再包 display mapper（`modern-agent-chat`→`standard-picker` 面整体删除）、disabled 合并函数消失（fast path 改为原样透传）、misses 桶变惰性 `var`、option flattener 迁出到 `chunk-app-initial-*`。`installed-renderer.cjs` 的 `loadWebappPicker` 锚点集已按新形状重写；flattener 沿真实 ESM import→export 链（`chunk-home-page` 的 `Ee` → `chunk-app-initial` 的 `pS as B`）解析并校验实现形状，不手写内联等价体；merge 锚变异抽检证明有牙。
- **protobuf-es 产物引入属性简写**：字段描述符出现 `{no:1,name:`metadata`,kind:`message`,T}` 形态（全 assets 100 处，仅 `T`，无 `repeated`/`opt` 简写），命中我们断言的 `GetCliTeamSettingsRequest.f1`。`native-field-contract.test.cjs` 的 `topLevelProps` 已支持简写（值=同名标识符，经既有 import/export 解析链可达引用类型）；标量若出现简写 `T` 仍 fail-loud。
- **REA 聚焦复核（2026-12-22）**：REA 对安装产物 `/Applications/Devin.app` 的桌面应用清单为 Electron 候选（8,030 项）；随后按模块/类边界切出 29 个聚焦 fragment（ACP extension.js 7 个 webpack 模块、exthost 3 个类、desktop 1 个类、webapp picker 4 个函数与 app-initial 的实际 `pS` flattener、15 个 protobuf 描述符类），REA `analyze_javascript_application` 全部解析（29/29，0 失败，34,107 AST 节点；语义图含 17,583 个 unknown，覆盖不完整，只能作静态关系线索）。复核确认：picker `_I` 静态调用 `Ee(e.options)`、`hI`、`fI`、`mI`，真实 flattener 经跨 chunk import/export 链成立；ACP connector 仍调用宿主 `registerConnection`/`updateConnection` 且 `spawnChild` 注入 `WINDSURF_EXT_HOST_PID`；local-tools 仍读 `devin.acp.agentEnv` 的 `devin-cli` `globalValue`；远端仍调用隐藏的 `workspace.getRemoteExecServer`；exthost `ExtHostWindsurfAcp` 保留私有 `_connectors` Map，`ExtHostWindsurfAuthService` 保留 `setWindsurfAuthStatus`；desktop auth store 仍以 `windsurfAuthStatus` 为键并在 `loadAuthStatus()` 读取 `userStatusProtoBinaryBase64`。证据 manifest 在 `/private/tmp/rea-3.18.2-audit/fragments-manifest.json`（临时目录，非永久留档）。REA 解不出字段号语义，字段契约仍由 `test/native-field-contract.test.cjs` 以真实描述符为准。
- **REA 复核后的实现/适配审查**：3.18.2 schema 在已登记字段之外另有 `GetChatMessageResponse` f31/f32、`ChatMessagePrompt` f23–f25、`ClientModelConfig` f38、`UserStatus` f38（插件未消费；proto 改写路径以 `field.raw` 保留未知顶层字段，JSON 路径展开原对象，因此原生新字段不丢）；`acp-protocol-fields.md` 的「完整 N 字段」表述已同步。3.18.2 的 Local computer use 工具 `computer_use_config` 仍只做存在性探测并记 `native-computer-use-tool`，不解析/不透传该配置（三种外部协议无等价字段）；Remote SSH Windows 主机不在本插件支持面：ssh `-R` 注入条件仍命中，但 stdio 隧道按 POSIX `sh` 启动会在预检阶段失败关闭，不会写入受管设置。两项均未做真机端到端验证。
- 运行验收：静态契约/契约缓存/installed/live-backend 全 PASS；窄测 164 通过 / 0 失败 / 0 跳过，全量 `npm test` 2249 通过 / 0 失败。标准 verify verdict `warn`，唯一 WARN 是观察窗 1 条 chat-error（2026-12-22 02:43 `deepseek-flash` Responses 面 `upstream_invalid_tool`/`invalid-json`，供应商侧工具 JSON 非法，与升级无关，与 3.17.21 复验的 deepseek 错误同类先例）。

## 当前复验

一条命令覆盖「静态契约 → 运行期契约缓存 → 已安装扩展身份 → 活 backend 身份/代理就绪 → 运行日志聚合」；日志读取合并保留期内的 `runtime.log` 与 `runtime.log.previous`：

```bash
npm run verify                    # 默认 24h 日志窗口
npm run verify -- --with-tests    # 追加窄测（强制选定 app root，覆盖 ACP 与 protobuf 契约）
```

要严格核验当前 backend 的 BYOK 流量，使用带时间窗的实例标记判定：

```bash
npm run verify -- --with-tests --require-live=byok --since='2026-12-11T13:09:00Z'
```

`--require-live=fusion` 在缺少单独证明的 Lead/Sidekick 角色关联证据时会失败。`native-chat` 统计透传原生 Chat 的完整上游响应（含非 2xx），不代表推理成功，也不能归因到角色或会话。退出码：`FAIL` → 1；仅 `WARN` → 0；`ok` → 0；用法错误 → 2。`--json` 给出同结构的机器可读结果。

运行期契约缓存必须与静态报告里 `cli`/`desktop`/`acp`/`exthost` 四个 keyed artifact hash 依序组成的签名一致；缺 hash、签名缺失或不一致都是不可验证，而不是靠版本号近似放行。`--with-tests` 启动窄测时显式用本次核验的 app root 覆盖环境变量，ACP 与 protobuf 契约都绑定同一产物树，环境里的旧 `DFBYOK_TEST_APP_ROOT` 不会改道。

目录改写的历史窗口口径与严格实例口径分离：`catalog-error` 或已知 `shape-unrecognized`/`transform-failed` 在历史聚合中是 WARN；只有在已验证 backend instance 且处于 `--since` 观察窗内时才使 strict live 判定 FAIL。这个 FAIL 不回填、不重置历史证据，未知 skip 字符串永远不投影。`forward-*` 的 INFO 映射不变。

判定口径不随版本调整：`state-envelope-replay-failed`、`tool-name-unknown`、`forward-timeout` 固定为 INFO——回放未命中是回退而非错误，后两者不阻断请求，把稳态升级成 WARN 只会制造假故障（`test/verify-install.test.cjs` 守着这条映射）。

### installed 与 live-backend 的区分

`installed` 比较磁盘上的已安装副本与当前源码身份；`live-backend` 独立读取回环 `/health`，将活进程 `sourceId` 与已安装副本的新鲜源码身份比较，并报告受限的 PID、instanceId、Node/Electron 版本、启动时间。**磁盘一致不等于进程已加载新代码。** `proxyReady=false` 或 `upstreamReady=false` 是 FAIL；旧 backend 无相应能力字段、不可达或无法计算安装身份是 WARN/unknown，不是通过。探测仅有界只读，不重启进程、不更改控制面。

### 夹具与版本的绑定关系

`test/fixtures/real-picker.json` 捕获于 3.12.28。重捕的触发条件是：**这些行发生变化，或 picker 报文契约发生变化**；版本号前进本身不构成重捕理由。

## 未验证

- 真实企业部署的出口、账号/租户切换与远端归属仍未验收。源码已移除旧 LS 取源，改用本地原生 `windsurfAuthStatus.apiServerUrl`；冷启动未确认时不转发。远端只复用已就绪的共享 backend，这不证明远端原生会话与本地账号或部署相同。
- 真实 Fusion Lead/Sidekick 端到端会话：BYOK 完成与 assignment 枚举已有实例窗口证据，但角色关联到具体 SWE 执行的证据仍未验证。
- 远端窗口（Remote-SSH/WSL/cloud）的真实隧道、目录与推理行为。
- `assignment_jwt` 的运行时校验。
