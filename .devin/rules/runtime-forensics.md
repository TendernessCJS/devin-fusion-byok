---
trigger: model_decision
description: "排查「注入/目录改写改了没生效」、日志归属或凭据优先级时必读。"
---

# 运行时实测与排障（runtime-forensics）

`runtime-and-injection.md` 里「这些约束为什么存在」的实测依据与排障判据：api server 凭据优先级、`agentEnv` 的覆盖范围、注入是否真的生效、日志归属怎么判、连接归属怎么判、转发的体积开销。

结论性禁令仍在 `runtime-and-injection.md`（尤其「不要用 `meta.api_key` 替代 env 注入」）；本卷是它们的证据。**改注入、改日志归属或排查「改了没生效」时必读**，否则会按错误因果动手。
- **api server 入口的优先级与凭据策略（2026-10-18 实测，`devin acp` 3000.10.67，六臂对照）**：`authenticate._meta.api_server_url`
  **也能**重定向 CLI 的 api server 面——控制面（`GetUserStatus`/`GetCliTeamSettings`/`GetCliModelConfigs`）**和推理面 `GetChatMessage` 都在内**；
  但它**优先级低于** `WINDSURF_API_SERVER_URL` env，两处同时存在时一律走 env 且失败不回退。桌面端每次 `authenticate` 都带官方的
  `api_server_url`（`getConfig(Config.API_SERVER_URL)`），BYOK 没被它拨回官方正是靠 env 优先。另一条硬约束（CLI 日志原文）：
  `ACP server credential policy: ACP host is the sole source of credentials. Local CLI credentials (env vars, on-disk REPL store) will NOT be used.`
  —— acp 子进程不读本地凭据，`meta.api_key` 必须由宿主提供，而扩展拿不到 key，因此**不要试图用 meta 替代 env 注入**。对照事实：
  env=<X> + meta=死端口 → 命中 X；env=死端口 + meta=<X> → 认证直接对死端口失败、X 零命中；只给 URL 不给 key → `authenticate` 返回 `{}`
  但**零网络**（走 PKCE 分支），URL 从未被采用。方法：本机起一个只记路径的 HTTP 收集器/透传中继，用临时 `HOME` 与假 key 臂隔离，
  需要「假 key 也能认证成功」时让中继回放 `~/.cache/devin/cli/*.bin` 里的真实 protobuf。
- **`agentEnv` 通常按 connector id 取；当时的 summarizer 实例未继承 `devin-cli` 设置**（2026-10-18 真机，0.3.49）。当时 `RegistryAcpConnector.get env()` 是
  `getWindsurfOrDevinConfiguration('acp.agentEnv').get(this.id)`，桌面端同时跑两个 `devin acp`：主 agent（connector `devin-cli`）与
  `devin acp --agent-type summarizer`（CLI 原生 agent 类型，`man devin-acp`：无工具、把摘要写到 `~/.local/share/devin/summaries/`）。实测后者 env 只有
  内置的 `WINDSURF_IDE_TYPE`/`WINDSURF_EXT_HOST_PID`、**没有任何 TCP 套接字**，因此它的推理走官方、**不进 monitor 账本**。
  **这不是注入失败**：`devin.acp.enabledAgents` 里只有 `devin-cli` 与 `__cascade__`，没有 summarizer 的键。要覆盖它得先弄清它挂在哪个 connector id
  （`__cascade__` 是**未验证的假设**），且把 Devin 自己的 cascade 面拨到本地 backend 风险明显更高——不做之前别写成「覆盖不全的 bug」。
- **3.17.20 静态复核**：常规 connector 在受信工作区读按 ID 合并的值，不受信时只读全局值；隐藏 `devin-local-tools` 显式复用 `devin-cli` 全局值。此例外不是 summarizer 运行证据，不能把旧观察泛化为「只有主 agent 能读取」。
- **验证注入是否真的生效，判据是进程 env + socket，不是 settings.json**（2026-10-18）：`ps eww -p <pid> | tr ' ' '\n' | grep -a '^WINDSURF_API_SERVER_URL='`
  只输出该变量（**别直接打印 `ps eww` 全量输出，里面有权钥**），再用 `lsof -a -nP -p <pid> -iTCP` 确认它确实连到 backend 端口。`lsof` 的 `-p` 与 `-i`
  默认是**或**关系，缺 `-a` 会把全机 TCP socket 都列出来（会误读成「这个进程连了一堆端口」）。
- **`remote_config` 每 60–70 秒超时一次，两侧都有 ⇒ 不要归因 backend**（2026-10-18）：主 agent（已注入）与 summarizer（未注入）的 CLI 日志各出现
  `remote config revalidation failed, keeping last-good value: fetch timed out after 5000ms`，且在 `authenticate`/`session/new`/`user_status_refresh`
  的关键路径上各算 2–5 秒。**未注入的那一侧同样报**，说明是本机到官方 remote-config 端点的网络问题，有 last-good 兜底、非致命。做归因前先比对
  一个未注入实例，否则很容易把它误判成「BYOK 后台拖慢了会话创建」。
- **catalog 只剩一条转发路径，渲染端 picker 由 auth-status 发布**（2026-12-11 起；旧桥证据见 `retired-and-deadends.md`）：
  ① **渲染端 picker 路径 = auth-status**：`auth-status.cjs` 包装 `setAuthStatus`，把 `catalog-sync` 组装出的自有条目写进原生 auth-status；原生条目来自 auth-status 事件与 ACP 观测，不再有渲染端网络桥。判「picker 没生效」看宿主 output channel 与面板原生目录状态。
  ② **CLI/ACP 路径 = backend**：CLI 的 api server 就是 backend（env 注入），控制面 RPC 由 backend 经 `forward.cjs` 的 `forward` 转发到
  `server.codeium.com` 后改写，`catalog` 事件写 `runtime.log`（**`runtime.log` 的唯一写入点是 `backend.cjs`**）。
  backend 的 forward 类事件（`catalog` / `catalog-error` / `forward-timeout`）**带 `peerPort`**（该请求客户端 socket 的 `remotePort`，由
  `backend.cjs` 的 `forwardLog` 逐请求包装注入；`forward.cjs` 的事件都经这个回调写出）——事后 `lsof -nP -i TCP:<peerPort>` 即可反查 pid 定性。
  **归属已实测坐实（0.3.50 首验）**：`catalog peerPort 55805` 的对端是 `devin acp`（主 agent，`ps eww` 里含 `WINDSURF_API_SERVER_URL`），
  所以「backend 的 CLI 侧 catalog 转发由 ACP CLI 发起」不再是排除法结论。
  `forward-timeout` 早期条目缺 `rpc` 属**历史**（32 条全在 2026-10-16，之后的代码已带 `rpc` 与 `peerPort`），不要据此判断当前实现丢字段。
  `native-chat` 统计透传 `GetChatMessage` 的完整上游响应（含非 2xx，不代表推理成功）：只含固定 rpc、状态码与耗时计数，不带 `peerPort`，不含模型身份/会话/正文；仅在上游响应完整结束且转发未失败时记一行，不能归因到角色或会话。
- **转发保留传输层 gzip（2026-10-19 测量，现实现仍在 `forward.cjs`）**：旧版解压后明文回写曾放大约 28.8×；修复后实测 `47,222 B → 73,935 B`（1.566×，新增目录条目的真实开销）。不得把旧测量当现状，也不得通过放宽改写降低体积；逐消息压缩仍按原逻辑展平。
- **旧桥时代的两条取证提醒**：曾有「渲染端→桥 / 宿主→LS」连接与真实 LS 端口的连接池残渣；按 **pid** 判归属（`lsof` 的进程名会被截断）。这套拓扑在 3.17.16 已不存在，只能用于解读旧日志，不能当当前架构。

- **`close-timeout` 是关闭方式分类，不是错误计数（2026-10-26 实测校正）**：它由**即将退场**的 backend 写进 `runtime.log`，只标记「第三段
  `server.close()` 等连接没在预算内结束，已 `closeAllConnections()` 强断」。全仓无任何读取者，面板不展示，不影响流程走向。判读：无该事件 = 优雅关闭
  （实测交班 2.2 s：宿主 ready → 新 backend ready）；有该事件 = 强制收尾，交班约 5.1 s（旧实现三段共用 5 s）或约 1.1 s（`socketCloseTimeoutMs` 拆出后）。
  交接期间**新请求会拿到 503**（`draining` 在网关入口直接拒收），且新 backend 要等旧进程退出才拉起，所以这段是真实不可用窗口，不是「后台无感换血」。
  历史 4 次触发都紧贴一次新 `ready`（间隔 82–259 ms），但有一次落在新 `ready` 之后 5 s，说明日志是多进程交织，**不能只按相邻两行推顺序**。
  事件现在带 `connections`（超时瞬间、强断前的连接数采样），用于区分「1 条空闲连接」与「多条卡死」。
- **回合提前结束用 `acp-turn` 判定**：`session/prompt` settle 记 `{stopReason, ok, code, durationMs}`（只枚举/布尔/耗时，
  不记正文/sessionId/metadata）。CLI 自己的 devin-cli.log 只有 span、没有 stopReason；`session/prompt` 385ms 被关且
  `turn_stats` 紧跟 close 的实测场景里，`acp-turn.stopReason` 是区分 `max_turn_requests`/`end_turn`/`cancelled` 的唯一通道。

- 激活层耦合度量、host-builds 快照与 ACP 注入边界、以及 LS 注入历史证据见 `architecture-forensics.md`。
- **窗口重载不重启 backend**（2026-11-02 实测）：重载只换扩展宿主，`runtime.log` 的 `ready` 时间与端口都不变
  （重载前后仍是 `02:02:37 / 39842`）。判「是否重载过」看宿主 output 日志的新目录
  `logs/<session>/windowN/exthost/output_logging_<ts>/1-Devin Fusion BYOK.log`，不要用 `ready` 或 `host-build.json`（后者停更在 0.5.6）。

- **catalog 事件的诊断字段（0.6.10 起）**：`auth`（`sha256(authorization || x-api-key)` 前 12 位，无头为 `none`）、`native`（观测到的原生条目数）、
  `families`（按家族计数）、`allowedCount`/`allowedKind`（allowlist 快照；非 `GetCliTeamSettings` 为 `-1`/`null`）、mirror 开启时另外带 `mirror`。
  用途：`auth` 用来分辨凭据身份（桌面 `accessToken`、ACP 递给 CLI 的 key、`credentials.toml` 三者指纹各不相同），**同一结果 + 不同 `auth` 即账号级**；
  `families` 缺哪个家族就是准入层砍掉的那批。判据见 `model-entitlement-forensics.md`。
