---
description: backend 转发目标（upstream origin）与原生 auth-status 上游的契约、确认门控、校验与观测落点——排查「转发打到了哪里」、改 backend 转发目标或上游控制面时必读
trigger: model_decision
---

# 上游转发目标（upstream routing）

backend 转发非拦截 RPC 的目标 origin **不是启动默认值，也不是进程扫描结果**：生产 backend 冷启动为
originless，只有宿主确认原生 auth-status 里的 `apiServerUrl` 并显式提交后才会转发。显式 `null` 才是
“已确认的默认 SaaS”；“没有提交”与“默认 SaaS”必须严格区分。

## backend 协议与门禁

- `UPSTREAM_PROTOCOL = 2` 由 `src/runtime/upstream-origin.cjs` 唯一导出，backend、host client、
  enable/watchdog/verifier 共用。`/health` 同时报告 `upstreamProtocol` 与 `upstreamReady`；旧 backend
  没有该能力位时宿主按 `unsupported` 处理，不得当作成功。
- `startBackend` 生产路径不传 `initialUpstream`：`upstreamOrigin` 初始为 `null`，`upstreamReady=false`。
  测试夹具要模拟“显式 SaaS”时传 `initialUpstream:null`；省略它表示生产冷启动，二者语义不同。
- `POST /_runtime/upstream` body 必须**自有** `origin` 字段：缺失是 invalid payload，不改变现状；`null`
  是 deliberate commit，提交后解析成 `DEFAULT_UPSTREAM`；自定义值经 `resolveUpstreamOrigin` 校验。只传 URL，
  不传凭据；origin 只留在内存，不持久化。
- origin 校验（激活侧解析与 backend 共用 `resolveUpstreamOrigin`）：只接受 `https:`；`http:` 仅限回环
  host；拒 userinfo、query、hash、畸形 URL、backend 自身回环端口；保留路径前缀并去尾斜杠。
- 每请求固定 `upstreamOrigin` 快照；只在 `upstreamForward` 内构造 `new URL(origin + rpc + incoming.search)`。
  安全检查顺序不得变：先代理缺失 503 `proxy_unavailable`，再 originless 503 `upstream_unavailable`；
  两者都不得产生任何上游连接。`AssignModel` 与自有 `GetChatMessage` 拦截可以独立于 native routing 工作。
- **转发判定用逻辑 RPC 路径**：目录增强 / team-settings 白名单 / 流式空闲预算按 `rpc` 判定，不是
  `target.pathname`——后者携带部署前缀；前缀本身仍原样进真实上游请求。

## 宿主侧 origin 确认

- `src/activation/effective-origin.cjs` 只读本机 auth-store SQLite 中 `windsurfAuthStatus` 的
  `apiServerUrl` 投影（`node:sqlite` 只读连接；键或值缺失、JSON 非法、库里无值、读取失败都为
  `source:'unconfirmed'`）。实现不得改成进程扫描、deployment default、用户/工作区 portal 猜测或强制 SaaS。
- 读到字符串后仍走 `resolveUpstreamOrigin`；值等于 `DEFAULT_UPSTREAM` 时推送 `origin:null`，否则推送规范化
  自定义 origin。合法确认的 `source` 当前只有 `auth-status`；`unconfirmed` 表示**没有证据**，不是默认上游。
- `resolveEffectiveOriginWhenAvailable` 用 250/750/1500 ms 的有界重试吸收激活早于 auth-status 落盘的窗口；
  `immediate` 可跳过等待（watchdog），caller signal 与 `shouldContinue` 可随时终止。未确认时不发 POST，
  宿主记录/返回 `{ok:false,reason:'unconfirmed',source:'unconfirmed'}`。
- `codeium.apiServerUrl`、`devin.portalUrl`、`windsurf.portalUrl`、`windsurf.serviceUrl`、
  `devin.environment` 的配置订阅只是**唤醒信号**：事件触发重新读 auth-status，不作为 origin 来源。
  尤其不要恢复“手写 `codeium.apiServerUrl` 生效”的旧假设。
- 测试只能造 synthetic SQLite/fixture；不得读取真实用户 auth DB。

## 生命周期与唯一写入点

- 唯一写入点是 `activation/enable.cjs` 的 session 内 `triggerPush`/`syncUpstream`：激活后强制同步一次，
  配置事件热触发；同 `(activationGeneration, origin, source)` 去重不发。别在 auth-status、backend 或 remote
  侧另写第二套推送。
- 本地 native 激活必须先 `syncUpstream({force:true})` 成功，再做 proxy 同步与任何托管设置写入；失败置
  `backendStatus='upstream_unavailable'` 并抛 `RuntimeError('upstream_unavailable')`。await 后仍要重新检查
  激活代次与 liveness。
- 兼容旧 backend 提前服务时，replacement 到达后也必须先强制 upstream、再强制 proxy；只有 proxyProtocol=1、
  proxyReady=true、upstreamProtocol=2、upstreamReady=true 的旧实例才允许 native 提前采用。upstream 失败不得
  落到“proxy-ready 但 originless”的运行态。
- watchdog 健康采用同一双重门：`upstreamProtocol===2 && upstreamReady===true` 且 proxy ready；缺 upstream
  时 miss `phase:'upstream'`。重启恢复必须先 `syncUpstream({force:true,signal,immediate:true})`、再强制 proxy，
  两段都成功才清除恢复标记。
- remote 窗口**永远不解析或选择 origin**，也不允许提前采用；只能使用最终 health 已证明 protocol 2 且
  `upstreamReady:true` 的共享桌面 backend。它不证明远端账号/租户身份，也不得声称真实远端操作已验收。
- **每次触发都以代际取消上一代**：新触发 abort 旧 controller，signal 直达 resolver 与 `pushUpstream`；
  解析完成后与串行提交点各再校验一次。`upstreamPushedKey` 只在 POST 前失效，成功后才重记——被取消/失败的
  推送不得沿用旧键（A→B→A 里 backend 可能停在 B）。resolver 阶段取消不清键；去重命中不写日志。
- `pushUpstream` 的连接层失败与可重试 identity detail 共用 100/250/500 ms 有界重试，最多 4 次；每次 attempt
  前先查 signal，pre-aborted 连 `/health` 都不发。不要把 success 伪装出来。

## 观测落点

| 事件 | 落点 | 说明 |
| --- | --- | --- |
| `upstream-push` | 扩展 output channel「Devin Fusion BYOK」 | 成功 `{ok:true,custom,source}`；失败 `{ok:false,reason,source,code?,detail?}`；`source` 是枚举，不含 host |
| `upstream-origin` | backend `runtime.log` | 只有 backend 真收到推送才写，`{custom}` |
| `upstream-push.json` | `<globalStorage>/upstream-push.json` | 宿主侧推送结果收据 `{at, ok, custom\|reason, source, code?, detail?}`（包括未到达 POST 的失败）；origin 永不落盘 |
| `upstream-push-skipped` | 扩展 output channel | 推送被代际取消，每触发至多一条，`reason: disabled\|superseded`；去重命中不写日志 |

- payload 一律不含 host/origin（租户域名不得进日志），别为排障加。
- 去重命中时不写日志也不写收据；`unconfirmed` 在进入 `pushUpstream` 前停止，因此也只留 output channel、
  不写新收据。「没有新收据」不等于没触发。「`runtime.log` 没有 `upstream-origin`」只说明推送没到达 backend，
  不说明没尝试过——看 output channel 与收据。
- `custom` =「与默认上游不同」，不是「设成功了」：显式推默认值记 `false`。
- `reason`：`unconfirmed`=没有可信 auth-status origin、`unavailable`=连不上或超时、`identity`=身份或控制文件
  不符、`unsupported`=旧 backend、`invalid`=origin 被拒、`rejected`=其它非 2xx。连接层失败可带 `code`，
  但不得带 host。
- identity `detail` 分级：不可重试 `service`/`root`；可重试 `control`/`instance`/`source`/`token`/
  `post-instance`。`retriable` 只作内部控制流，绝不进日志或收据。

## 已退役的 LS/portal 派生链（历史证据，不是现状）

2026-10-27 曾实测 LS `--api_server_url`、portal 派生、部署默认三级链及 0/2/5/10s 收敛窗口；也实测手写
`codeium.apiServerUrl` 被原生 getter 静默忽略、单次激活推送会落在同端口交接的死 socket/旧实例窗口。
这些记录解释了为什么保留有界重试、身份分级与去重纪律，但**LS 可执行文件已不在 shipped Devin 3.17.21 中，
resolver 已不再读取 LS argv、portal 或部署默认**；不要把上述历史链路当当前行为引用，更不要恢复进程扫描。

## 上游代理与独立 backend

- `activation/proxy-settings.cjs` 只读用户本机全局 `http.proxy`/`http.noProxy`，环境变量为回落；不采用工作区
  覆盖。`runtime/host/proxy.cjs` 用未补丁的 ClientRequest 构造器向认证端点推送策略；不改 upstream 协议。
- backend 按实例持有代理策略，health 声明 `proxyProtocol`/`proxyReady`；冷启动未同步时转发 503，不先直连。
  非法载荷 400 且不改变上次成功策略。代理凭据只在内存、认证回环载荷和 CONNECT 头出现，不进日志、health 或收据。
- upstream 与 proxy 是两道独立硬门：任一侧未就绪都不能打开 native passthrough。每请求固定策略快照；失败不回退
  直连。localhost、127/8、::1 强制绕过；BYOK 供应商不在该上游代理策略范围。
