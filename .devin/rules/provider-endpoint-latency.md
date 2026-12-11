---
trigger: model_decision
description: "排查首响慢、upstream_timeout/upstream_stream_error，或要动超时预算时必读。"
---

# 端点延迟与超时判据（provider-endpoint-latency）

2026-10-23 本机会话诊断。以下是当时日志快照和独立请求的观测，不代表端点长期可用性；改超时预算或归因前先区分证据与推断。

## 极小请求的响应头时间

方法：终端 Node fetch 使用各 provider 已配置凭据，发送极小流式请求，不经过插件 backend。Proxy 用 Responses 格式、`gpt-6.1-sol`、`input:"hi"`；DeepSeek Chat 用 Chat Completions 格式、`deepseek-flash`、单条 `hi`。未显式设置 effort。只输出时间与状态，不输出凭据或响应正文。

| 端点 | HTTP 状态 | 响应头时间 |
| --- | --- | --- |
| `Proxy` = `https://superaichao.xin/openai` | 200 | 13.1s / 12.4s / 18.4s（3 次） |
| `DeepSeek Chat` = `https://api.deepseek.com/v1` | 200 | 0.17s / 0.10s（2 次） |

这说明 Proxy 的极小请求也观察到了较长等待。两个样本组的模型、协议和推理配置不同，不能据此把时间差全部归因为 relay 排队，也不能排除大请求或状态回放对实际会话的影响。探针没有解析完整终止事件，HTTP 200 不等于已验证推理成功。

## 历史记录快照的统计口径

当时 `monitor.jsonl` 中 `gpt-6.1-sol` 共 186 条：175 success、10 error、1 cancelled。10 条 error 包括 `upstream_timeout` 5、`upstream_stream_error` 4、`upstream_http` 1（HTTP 402）。按全部请求为分母，error 为 **10/186 ≈ 5.38%**；取消请求单列，不能算端点故障。

DeepSeek Anthropic provider 的 4816 条记录中有 8 条非 success；当时未拆分 error/cancelled，不能直接称为失败率。不同 provider 的模型、协议、时间窗口和负载也不同，不能用比值证明端点是唯一原因。

在上述 175 条成功且有 `firstOutputMs` 的记录中，首输出 p50 **21.7s**、p90 **52.8s**、p99 **66.2s**、max **81.7s**（按排序下标 `floor((n-1)*p)` 取值）。这不是响应头时间或面板 `firstResponseMs`，也未按 effort 分组；失败请求未进入该分布。

## 本次两条失败

- 本地时间 **08:01:19** 开始：120.004s 后 `upstream_timeout`、HTTP 状态记录为 0、transport 为 AbortError，首输出为空。结合 `serveChat` 代码，符合等待上游响应头时插件的默认计时器触发取消；日志不能区分 DNS、连接、TLS、上传、服务端等待等阶段，也不能证明上游若继续等待是否会成功。
- 本地时间 **08:03:32** 开始：HTTP 200，约 3.816s 有首输出，9.522s 后收到 `response.failed`；日志为 `upstream_stream_error`、`errorCode: server_error`、`errorType: service_unavailable_error`。此前已观察到 `response.created`、`response.in_progress`、输出 delta 和 output_item.done 等事件。这里能确认端点主动报告失败，无法仅凭该帧定位 relay 还是其上游模型服务故障。
- 第二条没有完整用量（`usageState: missing`），面板 token 显示 `—` 符合记录，不应推算成零 token。两条记录不足以证明或排除本次重构与所有端点故障的关联。

## 超时实际作用范围

- `src/protocol/inference.cjs` 的 `serveChat`：发送前启动 `firstResponseLimit`，默认 **120000 ms**；fetch 返回响应头后清除。随后对每次流读取启动默认 **120000 ms** 的 idleLimit，成功读取后清除。因此前者是响应头等待预算，后者是逐次读取的空闲预算，不是整次请求的总时长。
- `src/runtime/backend.cjs` 命中 BYOK route 后直接调用 `serveChat`，未传 timeouts，实际使用默认值。
- `src/runtime/forward.cjs` 的 `forward` 另有 connect/headers/body 预算，普通 headers/body 默认也是 120000 ms，但它属于转发路径。**不能仅凭相同数字认定 forward 位于上述 BYOK 推理的必经链路，也不能要求放宽时两处一律同步修改**；应先确认请求实际走哪条路径。推送 RPC 的独立长空闲预算仍按 runtime 规则处理。

## 后续判断边界

本次确认了插件主动超时和端点显式失败两种机制。响应头探针等待已包含连接、上传和服务端等待，历史首输出时间同样从请求开始计算；两者不能相加，否则会重复计时。现有数据不足以确认排队时长、请求体影响或延长超时后的成功率。

记录本身不改变超时或重试。后续若调整预算或重试，应按实际请求路径验证取消、资源释放、部分输出和工具调用的重复风险，并保留有界等待。

## 2026-10-24 00:02 一次「零字节」超时（Anthropic 端点，不是 relay）

本地 00:02:26（UTC+8）本机会话实测。与上面两条 Proxy 失败**不是同一端点**，不能合并归因。

- 通道：provider `DeepSeek` = `https://api.deepseek.com/anthropic/v1`（Anthropic Messages），providerId `provider-9f5adb21…`，模型 `deepseek-flash`、effort `high`；`monitor.jsonl` 记录 id `1d9c1743-…`。
- 记录：`upstream_timeout`、`httpStatus 0`、`firstOutputMs` / `firstTextMs` 均为 null、`usageState: missing`、持续 **120,005 ms**；`runtime.log` 同时段 `chat-error` 的 transport 为 `AbortError`。与 `serveChat` 默认 `firstResponseLimit` 一致，是**插件计时器**取消，不是上游回的错误帧。
- 对照（同一 provider、同一模型）：失败前 7.3s（16:02:19.573Z）一条 `inputTokens 312,984` 的请求 `firstTextMs 6,433`、总 7,078 ms 成功；失败后 16:06:46Z 起连续成功（输入降到约 178,718，疑似期间发生过压缩）。
- 6 小时窗口（10:02:26Z–16:02:26Z，provider-9f5adb21）：**277 success / 2 error / 3 cancelled**。成功且 `firstOutputMs` 可用 277 条：p50 **2,498 ms**、p90 **25,743 ms**、p99 **52,944 ms**、max **85,081 ms**；`firstTextMs`：p50 **6,967 ms**、p90 **33,441 ms**、p99 **47,002 ms**、max **52,190 ms**。
- 该 provider 全部 4,925 条 `deepseek-flash` 记录中 error 仅 4 条：`upstream_invalid_tool` 2 条（`httpStatus 200`）、`upstream_network` 1 条（ECONNRESET，1,798 ms，14:11:44Z）、`upstream_timeout` 1 条（本次）。

边界：

- 零字节 120s 只说明该请求在上限内**没拿到响应头**；日志无法区分 DNS、建连、TLS、上传、服务端排队卡在哪一步，也**不能**据此说该端点整体变慢——同尺寸请求在它前后几秒内都成功了。
- 反过来，同尺寸成功也不能排除上下文规模的影响：这次失败紧接在 `inputTokens ≈ 313k` 之后，但同一规模的前一条成功，**规模不是充分条件**。
- 因此**不建议**拿「调高上限」当处理方式：等待更久对零字节停滞没有证据收益；且 `firstResponseLimit` 是响应头预算，不是整次请求总时长。

重试面（该次未开启，随后由用户开启 `autoContinueOnProviderError`）：

- 超时现在有专属文案 `Provider response timed out after <预算>s/ms`（`src/protocol/inference.cjs` 按 `status` 选 `firstResponseLimit` 或 `idleLimit`）；`upstream_stream_error` / `upstream_stream_incomplete` / `upstream_network` 仍走通用文案 `Provider response could not be completed.`。两类文案都被 `src/runtime/host/auto-continue.cjs` 匹配为可重试目标（`TARGET_ERROR` + `TIMEOUT_RE`）；终止判定 `TERMINAL_BLOCKER_RE` 匹配 `Provider returned HTTP 4xx/5xx.`、格式类错误与 `Provider account has insufficient balance.`，所以这两类文案**都会**被自动重试。匹配失败只在 tail 末尾 400 字符含「provider response」时记 `auto-continue-miss`（只记 `reason`/`tailLength`/布尔量/`stopReason`，绝不记正文），据此区分 `tail-mismatch`/`session-suppressed`/`retry-disallowed`/`reject-mismatch`。
- 预算：`ERROR_ATTEMPT_LIMIT = 5`、`ERROR_WINDOW_MS = 10 min`，超出即停止，不会无限重试。
- 配额/余额不足单独归类为 `upstream_quota`，回显固定文案 `Provider account has insufficient balance.`，判定顺序：
  1. **HTTP 402 直判、不等正文**（`readDetail` 不被调用，延迟 body 不会拖慢终态）；
  2. **HTTP 400/429** 读一次 body 分类：先试 `JSON.parse` 结构化精确白名单（`error.code`/`code` 精确等于 `insufficient_quota` → 配额，`type`/`message` 里的限流词不挡）；**未命中精确白名单 code 时**正文启发式限流优先——`rate limit`/`too many requests`/`retry-after`/`per minute` 等先短路返回 null（否则 Gemini 每分钟限流的 `Quota exceeded … per minute` 会被误判成余额不足），之后才试配额模式（逐字来自 `.refs/WindsurfAPI/src/devin-connect.js` 的 `classifyUpstreamError` QUOTA 分支：`insufficient…`、`out of …`、`(credit|quota|balance|allowance|usage)…(exceeded|exhausted|depleted|used up)`、`on.?demand…`、`running out of…`，含**参考实现真机**观测到的 `…quota has been exhausted` body（本仓真机配额命中共 4 次，2026-11-27、`deepseek-flash`，**全部为 HTTP 402 直判**、响应体未被读取；正文启发式至今 0 次真实命中，等价于未经真机验证的兜底）；唯一改写是 `insufficient…` 由无界 `.*` 收紧为 ≤40 字符且不跨 `.`；早期加的 `credit balance is too low` 与中文 `余额不足` 已移除，无本项目实测依据）；**方向不同，只借措辞不借信封**：该参考实现是反方向服务（把上游暴露给外部客户端），它分类的是上游服务器返回给自己的 body、产物是它自己的错误信封（如 `quotaPeriod`），我们分类的是第三方 provider 的 body、产物只有本仓固定枚举，信封字段一律不移植；400 同时保留签名取证；
  3. **流内帧三处位置**都取 `data.error.code || data.response.error.code || data.code` 写入 `err.providerCode`，精确等于 `insufficient_quota` 时提升 `upstream_stream_error` → `upstream_quota`（chat 与 responses 路径相同），其它 code 与无 code 的帧维持 `upstream_stream_error`。
  隐私与预算不变：响应体只归约成**布尔标记**，原文不落日志、不进文案；命中时 `chat-error` 带 `diagnostic: 'quota-exhausted'`；该类错误在 `TERMINAL_BLOCKER_RE` 内 **0 次自动重试**；响应体无标记的限流类 429 仍是 `upstream_http`，照常可重试 5 次。边界：启发式来自参考实现 + 合成测试，本仓真实配额命中只出现过 402（2026-11-27、4 次、均为状态直判，响应体未读取）；400/429 的**正文启发式本机 0 次命中**，流内路径同样仅测试覆盖，真机出现再扩表白名单。
- Anthropic HTTP 429 的额外精确分支：`error.details.error_code` 为 `contract_spend_limit_reached` / `enforced_spend_limit_reached` 走配额终态，为 `ramp_limit_exceeded` 保留临时 429，其余走原判据。只覆盖已有有界读取，不扩大到 SSE 或改重试预算；用合成报文验证，真实兼容端点未验证。

## 重试提示头的分层策略（2026-11-28）

官方 SDK（OpenAI 7.65.0 / Anthropic 1.14.0 的 `client.ts`，逐行同构）分两层：**决策层**先看 `x-should-retry: true|false`，否则只看状态是否属 `408/409/429/≥500`；**延迟层**按 `retry-after-ms` → `retry-after`（秒或 HTTP-date）取等待，解析失败/负数/**>60s 一律丢弃**并退回抖动退避。提示头不参与「是否重试」。

我们分层错位：看得到头的 `inference.cjs` 不重试；真正重试的 `auto-continue.cjs`（429 属 `TRANSIENT_HTTP_RE`，5 次/10 分钟、2s→30s）看不到头，所以提示头落不到「同一层既判断又等待」。

现状只观测：400/429 时 `classifyRetryHint` 归约为 `chat-error.retryHint`（`<=5s|5s-60s|>60s|date|invalid`）与 `shouldRetry`（`true|false`），原值不落日志。

行为层待首次真实 429 再做，顺序是：`x-should-retry:false` → 先做决策层（终止分类进 `TERMINAL_BLOCKER_RE`）；`<=5s` → 请求内短等待（不占第一响预算）；`>60s`/`invalid` → 不做。**禁止**照 `.refs/WindsurfAPI/src/reset-hints.js`（6h 才截断、缺两个头）。

## 供应商侧首字节前连接失败的有界重试（Devin 3.11.216 / CLI 3000.11.216）

实测：runtime.log/monitor.jsonl 累计 12 次 `upstream_network` 全部发生在 `firstOutputMs: null`、`usageComplete: false`
（零字节输出即断）：ECONNRESET 3、UND_ERR_SOCKET 3、EPIPE 3、UND_ERR_CONNECT_TIMEOUT 2、upstream_timeout(AbortError) 1；
同轮上下文内紧接的后续请求多数直接成功。宿主→本地 backend 已有 `withConnectionRetry` 覆盖同类失败，供应商侧此前没有。

`src/protocol/inference.cjs` 对 `send(body)` rejection 做最多 **3 次重试 / 4 次尝试**（`MAX_CONNECT_ATTEMPTS = 4`），判据：

- 仅连接层中断可重试：`err?.cause?.code || err?.code` ∈ `{UND_ERR_SOCKET, ECONNRESET, EPIPE, UND_ERR_CONNECT_TIMEOUT}`；
  不碰消息文本、HTTP 状态、DNS/TLS、AbortError。
- 前置：客户端与 upstream signal 均未 abort、尚未向客户端写字节（`res.headersSent`）。
- 退避以 `retryPauseMs`（默认 600ms，可注入、上限 5000ms 夹取）为基数按 2 的幂放大，仍取预算 50%–100% 的随机抖动：
  三次等待区间依次 300–600 / 600–1200 / 1200–2400ms；`retryPauseMs: 0` 时全部为 0（零等待仍重试）。
- 总预算 `retryDeadlineMs`（默认 120s，可注入、上限 600s 夹取）：从第一次 `send` 起累计，
  「已耗时 + 下一次等待」超预算即停止并抛原错误；`retryDeadlineMs: 0` 表示完全不重试。
  每个 attempt 独立 120s 首响预算（各自 `armTimer`）。
- 每次失败记 `upstream-retry`（`attempt`、`transport` 枚举、`pauseMs`、该次 `elapsedMs`、请求体 `bytes`；
  `bytes` 是 `JSON.stringify(body)` 的字节数——fetch 不暴露字节级上传进度，上传进度不可得）；
  重试的 `send` 成功记 `upstream-retry-recovered`（`attempt` = 成功那次的重试序号、`attempts` = 总尝试数，
  与随后读流是否失败无关）；第 4 次失败不再记 retry，全部失败仍记原 `chat-error`。
- `chat-error` 在多于一次尝试时新增 `attempts[]`（每条 `attempt`/`elapsedMs`/枚举化 `code`）；
  `transport` 报**最后一次**失败 attempt 的 transport。
- 实测依据：2026-10-26 13:08–13:29Z 21 分钟窗口内 9 次 `upstream-retry`、6 次救回、3 次两连败（`UND_ERR_SOCKET`/`ECONNRESET`/`EPIPE`，`status:0`）；同期基线约 0.47 次/小时，故抖动窗口内密度约 70 倍——「固定偏移会重复撞同一段抖动」与「需要 recovered 事件来度量」的依据；后续线上日志显示单次重试仍会在一段持续抖动内耗尽，遂扩到 3 次。
- **「重试走新连接」在当前传输层做不到**（2026-10-27 实测，Node 24）：`fetch(url, { headers: { connection: 'close' } })`
  不能强制新连接（undici 仍复用池中 socket，端口级实测复用）；全局 `fetch` 下 `require('undici')` 为
  `MODULE_NOT_FOUND`，拿不到 `Agent`。彻底消除「同一 peer 复用」需换 `node:https`——未做，属单独决策。
- **禁止在已有输出后重试**：读流阶段（reader.read()/SSE/`upstream_stream_error`）与 HTTP 非 2xx 一律不重试；
  「0 字节客户端输出」只是本插件允许重试的边界，不证明供应商未接收或执行请求，不能保证不重复计费——
  重试上限扩到 3 次后重复计费窗口相应变大，同一轮最多可能重复提交 4 次。
