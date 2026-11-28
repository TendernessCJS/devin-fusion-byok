---
trigger: model_decision
description: "判断某个 provider 线格式字段是否合法、该不该发，或更新 .refs 里的 SDK 时必读。"
---

# 供应商 SDK 对照（provider-sdk-parity）

## 基线版本（2026-11-28 更新）

| 包 | `.refs/` 目录 | 版本 | tag | commit |
| --- | --- | --- | --- | --- |
| `@anthropic-ai/sdk` | `anthropic-sdk-typescript` | **1.14.0** | `sdk-v1.14.0` | `554d74b2` |
| `openai` | `openai-node` | **7.65.0** | `v7.65.0` | `3ee4d75b` |
| `@google/genai` | `js-genai` | **3.6.1** | `v3.6.1` | `719dffc91` |

参照物（不是我们的对照实现）：Devin.app 自带 **`@anthropic-ai/sdk 0.82.0`**，**没有** `openai`。

**2026-10-26 那条「未发布预警」已结案**：当时远端 HEAD 领先 `v7.43.0`，其中 `d8931e7f` 给 Responses 的显式缓存断点加 `ttl?: '30m' | '12h'`。**已发布并在 7.47.0 基线核实**——`responses.ts` 里 `ttl?: '30m' | '12h'` 的出现次数 7.43.0 是 3 处、7.47.0 是 9 处，且 `prompt_cache_retention` 已被 SDK 标注 `@deprecated`（改用 `prompt_cache_options.ttl`）。**重评结论：仍然不发**（理由见下文「刻意不发」表）。

## 更新方式：必须是 git 克隆，不能是 npm tarball

`test/sdk-contract.test.cjs` 读的是 `src/resources/messages/messages.ts` 这类 **TypeScript 源码**；npm 包里只有编译产物（`resources/*.mjs` 与 `.d.mts`），**没有 `src/`**——拿 tarball 覆盖会让契约测试解析不出而红。

```bash
git -C .refs/<repo> fetch --tags origin  # 先按 github-proxy.md 确认 GitHub URL 限定代理
git -C .refs/<repo> switch --detach <稳定 tag>
node --test test/sdk-contract.test.cjs     # 判据：pass 全绿且 skipped 0
```

`skipped` 的含义是「`.refs` 不存在」（CI 上就是这样），**全绿但 skip 没有信息量**；「文件在、却解析不出」必须**失败**。更新完把新版本号回填到本卷表格与 `testing-notes.md` 的同一段落。

## 我们发出的字段：三协议逐条合法

已对 1.1.0 / 1.3.0（以及 Devin 自带 0.82.0 的稳定面）分别核过，**没有一处非法或多余字段**。

| 协议 | 我们发送的顶层字段 | 说明 |
| --- | --- | --- |
| Anthropic Messages | `model` `max_tokens` `messages` `stream` `system`（字符串）`output_config.effort` `tools[]` `tool_choice` | `effort` 联合 `low\|medium\|high\|xhigh\|max` 与 SDK 逐字相同；`minimal` 已映射为 `low`，未知值拒收（契约测试钉住） |
| Anthropic 内容块 | `text` `image{source:{type:base64}}` `document{source:{type:text,media_type:'text/plain'}}` `thinking` `redacted_thinking{data}` `tool_use` `tool_result{is_error}` | 与 `PlainTextSource` / `Base64PDFSource` 形状一致 |
| Chat Completions | `system` 角色 `tool` 角色 + `tool_call_id` `file{file_data,filename}` `max_completion_tokens` `stream_options.include_usage` `prompt_cache_key` `parallel_tool_calls` `reasoning_effort` `tool_choice{type:'function'}` | `file_data` 传**裸 base64**（SDK 注释原文：base64 encoded file data），不加 data URL 前缀 |
| Responses | `developer` 角色 `input_file` `function_call`/`custom_tool_call`（含 `*_output`）`store:false` `include:['reasoning.encrypted_content']` `reasoning{effort,summary:'auto'}` `max_output_tokens` `tools[].strict` | `store:false` + `encrypted_content` 是配套要求；`summary:'auto'` 在 `Shared.Reasoning` 联合内 |

**两条别顺手「统一升级」的**：Chat 用 `system` 角色、只有 Responses 用 `developer`——Chat 兼容面窄，很多第三方网关只认 `system`；`file_data` 的裸 base64 也不是疏漏。

**按主机加的请求头只有 OpenCode 一家**（`provider-request.cjs` 的 `providerHeaders()`）：主机为 `opencode.ai` 或其子域时，带 `user-agent: devin-fusion-byok/<版本>` 与 `x-opencode-session`。OpenCode Go 缺后者直接 400 `missing_session_id`（见 https://opencode.ai/docs/go/#where-can-i-use-it）。会话号取 f27 `prompt_cache_key`（缺失时退回首条消息的 `messageId`）的 sha256 前 32 位，原生标识不出本机；两者都没有时不编造会话号。其他主机不加任何头。

## 出站约束：SDK 已证实的三条（2026-11-28 核对 1.14.0 / 7.65.0）

| 约束 | 出处 | 我们的处理 |
| --- | --- | --- |
| OpenAI 函数名必须匹配 `[A-Za-z0-9_-]`、最长 64 | `openai-node/src/resources/shared.ts` 的 `FunctionDefinition.name` 注释原文 | **不校验**。本机 717 个含工具名事件、17 个去重名全部合规；判据是出现 400 且正文点名工具名/名称非法时再实现清洗，且必须两遍映射（改名要能在 tool_call 回放时还原） |
| 工具重名是硬 400：`error_code: 'tool_name_conflict'` | `anthropic-sdk-typescript` 的 `ToolNameConflictError`，`@throws` 挂在 `Messages.create`/`stream` 上 | **发送前按名去重**（`protocol/tool-list.cjs` 的 `uniqueTools`，chat/Responses/Anthropic 三个 builder 共用），保留首个定义 |
| 重试提示：`x-should-retry` 优先，可重试状态为 `408/409/429/≥500`，`retry-after-ms` 先于 `retry-after`（秒或 HTTP-date），**hint > 60s 即丢弃并退回默认退避** | 两个 SDK 的 `client.ts` 逐行同构（Anthropic 与 OpenAI 一致） | **未实现**：我们只读 402/400/429 的状态与正文，不读任何重试头；auto-continue 是 2s→30s 指数退避。无 429 实测，实现时按本行语义，**不要按 `.refs/WindsurfAPI/src/reset-hints.js`**（它 6h 才截断、无 `retry-after-ms`、无 `x-should-retry`） |

**Anthropic 工具名的字符集与长度在 SDK 里没有记载**（`Tool.name` 只有一句 “Name of the tool.”），外部实现注释里的「1–128」**无 SDK 依据**，不得当作事实引用。

## 刻意不发：SDK 有、原生无法表达

判据是「ACP 请求里有没有对应控制位」。没有控制位就不发——发了等于替用户做决定，且第三方兼容网关更容易 400。

| SDK 字段 | 原生有无对应 | 结论 |
| --- | --- | --- |
| Anthropic `thinking`（`budget_tokens` / `adaptive`） | 无 | 不请求扩展思考。`output_config.effort` 是**力度**，不等于开启思考；`anthropic.cjs` 的 thinking/signature/redacted 回放只在**上游自己吐**时才走到 |
| Anthropic `cache_control`（缓存断点） | **已实现**（见下节） | 由 `prompt_cache_key` 驱动，带 400 因果降级 |
| OpenAI `verbosity` / `text.verbosity` | 无 | 力度已由目录里的 effort 变体表达 |
| `prompt_cache_options` / `prompt_cache_retention` / `prompt_cache_breakpoint` | 无 | 默认即 implicit 缓存，行为等价；这些新字段第三方网关普遍不认。**7.44+ 把 `ttl?: '30m'|'12h'` 正式化、并把 `prompt_cache_retention` 标为 deprecated——仍不发**：ttl 是「缓存保多久」的账单/延迟取舍，原生没有对应控制位，发了等于替用户做决定 |
| `max_tool_calls`（7.43 新增） | 无 | 不设上限 |
| `safety_identifier` / `metadata.user_id` | 无 | 不从账号数据反推身份 |
| `text.format`（结构化输出） | 无 | 原生工具已用 JSON schema，不需要额外输出格式 |

## 原生唯一的缓存信号是 `GetChatMessageRequest#27`

`prompt_cache_key` 原样转发给 OpenAI（自动缓存即生效）。**Anthropic 没有等价参数**——它的缓存必须靠显式 `cache_control: {type:'ephemeral'}` 断点，否则每轮全价重发整段历史。

**现在的实现**（`anthropic.cjs` 的 `buildAnthropicBody` 第 4 参 `options.cacheBreakpoints`）：

- 仅当 `options.cacheBreakpoints === true` **且** 原生给了 f27 **且** 合并后的 `messages.length >= 2` 时打**一个**断点
- 落点：**倒数第二条**消息里最后一个 `text`/`tool_result`/`tool_use`/`image`/`document` 块；**绝不打在最后一条**（那是本轮新内容，写不进缓存）
- 只打在消息块上就够：Anthropic 的前缀顺序是 **tools → system → messages**，断点缓存「该块之前的一切」，因此一个消息级断点同时覆盖工具定义与 system，**不必**把 `system` 改成数组形态

**降级：不靠关键词，靠因果**

打点后收到 400 → 剥掉全部 `cache_control`（`stripCacheControl`）**重试一次**：

- 重试**成功** ⇒ 就是断点导致的 ⇒ 把该 provider 写进 `<存储根>/provider-cache.json` 持久标记，此后不再打点，并记 `cache-breakpoint-disabled`（一次性，不每轮刷）
- 重试**仍失败** ⇒ 与断点无关（上下文超限、参数错），照原样以 `upstream_http` 抛出，**不标记**

之所以不用关键词匹配（现有 `tool_choice` / `store|include` 两条分支是关键词门控的）：网关拒绝措辞五花八门，猜错等于「以为降级了其实没降」。因果判定不需要维护词表，也不会被措辞变更悄悄打破。

**状态文件纪律**：键是 `sha256(JSON.stringify([provider.id, provider.baseUrl]))`，文件里**不出现 apiKey、也不出现 baseUrl 明文**；上限 32 条按时间淘汰；临时文件 + `rename` 原子写，权限 `0o600`；缺失/非法 JSON/版本不符一律按空状态（全放行），不抛。用户改 `baseUrl` 会导致键变化，能力**自动重评**，无需清理逻辑。

**尚未验证的事实（不要写成结论）**：生效判据是真实 provider 上 `cache_read_input_tokens` / `cache_creation_input_tokens` 从 0 变为非 0——这两个数我们已经在读并入库，但**截至本卷更新时还没有真实观测数据**。写任何「已生效」的断言前先拿到该数据。实测边界（2026-10-25，DeepSeek）：DeepSeek 的 anthropic 面忽略该字段（带/不带断点用量完全一致），其自动缓存独立生效；所以「缓存计数变为非 0」只有在真 Anthropic 端点上才算断点生效的证据。

## 为什么 REA 在这一层不适用（重要）

「冲突时以本机 REA 为准」只对 **ACP 字段号**成立，对 provider 线格式**不成立**，因为原生侧根本没有这条线：

| 检索项 | 194 MB CLI 二进制命中 |
| --- | --- |
| `anthropic-version`、`cache_control`、`anthropic-beta`、`budget_tokens`、`output_config`、`max_completion_tokens`、`stream_options` | **全部 0** |
| `reasoning_effort` / `prompt_cache_key` / `verbosity` | 4 / 11 / 25（是它自己的模型配置与 ACP 面，不是 HTTP 请求构造） |

也就是说：原生不跟这两家 API 说话，**漏了字段也没有补偿层**；字段合法性只能以 SDK/API 为准。

## 早期版本变化（2026-10-31 前，仅存结论）

- anthropic 1.1.0 → 1.3.0、openai 7.41.0 → 7.43.0 → 7.47.0 三次升级均为**发送面零动作**（字段零增删、`ResponseStreamEvent` 零变化）；逐版本明细已删。当前基线以本卷顶部表格为准。`input_image.detail` 为可选字段、我方形状已符合；`max_tool_calls` 结论见上方发放表。

## 2026-11-19 同步：值得跟进的变化

- **OpenAI 7.47.0 → 7.60.0**：Responses 用量新增 `input_tokens_details.cache_write_tokens` 与可选 TTL 分桶 `cache_write_tokens_details`（`ttl_30m_tokens` / `ttl_12h_tokens`）；`ResponseStreamEvent` 联合仍 59 个成员；`background_options` 仍不主动发送。实现边界见下。
- **Anthropic 1.3.0 → 1.10.0**：新增细分计费/限额错误 `linked_organization_spend_limit_reached`（402）、`contract_spend_limit_reached` / `enforced_spend_limit_reached` / `ramp_limit_exceeded`（429）。稳定 Messages 的停止原因、effort、工具选择与签名仍通过契约测试，不改发包；不记录原始错误正文。

**兼容接口实现边界**：Responses 仅在完成链路收到有效的总缓存写入计数时附加到监控记录；缺报/无效不置零，不解析 TTL 分桶，不改总量、面板汇总或 ACP。Anthropic 仅在 HTTP 429 且收到明确的 `error.details.error_code` 时区分硬上限和 ramp，其余保留旧判断。官方 SDK 类型和合成场景不是任一兼容供应商的能力证明；未发真实请求。

## 2026-11-28 同步：值得跟进的变化

- **Anthropic 1.13.0 → 1.14.0**：`src/resources/messages/messages.ts` **零差异**（`StopReason`、`output_config.effort`、`ToolChoice`、`ThinkingBlockParam` 全未动），契约测试 10/10、`skipped 0`。改动集中在合规审查与 Google Cloud 数据控制等新资源面，不在我们发送面。
- **OpenAI 7.63.0 → 7.65.0**：`shared.ts` 仅新增 4 个 healthcare 模型 ID（`gpt-6-astra-healthcare`、`gpt-6.1-sol-healthcare`、`gpt-6.2-astra-healthcare`、`gpt-6.2-sol-healthcare`），`ReasoningEffort` 仍为 `none|minimal|low|medium|high|xhigh|max|null`；`responses.ts` 只加文档注释与**响应侧**字段（`safety_identifier`、compaction 的 `service_tier`），请求侧无新增。发送面零动作，`safety_identifier` 已在本卷「刻意不发」表内，结论不变。
- **WindsurfAPI `v3.2.11` → `v4.0.2`**（外部实现，非 SDK 契约）：字段号锚点文件 `src/devin-connect-catalog.js` 自 `b00b3b9` 起仍零差异、`F_*` 仍 14 处，见 `acp-protocol-fields-forensics.md`。v4.x 主要是控制面板与发布整理，仅作行为旁证。
- **新增 `@google/genai 3.6.1`（`.refs/js-genai`）**：目前**没有**契约测试消费它，仅作原生 `generateContent` 字段的只读参照。只有当真的新增第 4 条 `gemini` 线格式时才需要把它纳入 `sdk-contract` 类断言；走 OpenAI 兼容面则不需要。

## 2026-11-24 同步：值得跟进的变化

- **Anthropic 1.10.0 → 1.13.0**：`MessageCreateParamsBase` 字段零增删，`StopReason` 与 effort 联合未变，10/10 契约测试通过、`skipped 0`。新增错误类 `ImageDimensionsTooLargeError`（400，`error_code: image_dimensions_too_large`，details 带 `max_side_length_pixels` 与 `paths`）及一批 beta/组织/外部存储错误；`DEPRECATED_MODELS` 与 `MODELS_TO_WARN_WITH_THINKING_ENABLED` 移入 `internal/data`（`claude-sonnet-4-5` 2026-11-30 弃用、`claude-opus-4-5` EOL 2027-01-22）。发送面零动作；图片错误可作「超大图」诊断候选，但 ACP 侧无尺寸控制位，暂不特殊处理。
- **OpenAI 7.60.0 → 7.63.0**：`src/resources/responses/**` 与 `src/resources/shared.ts` **零变化**（`ResponseStreamEvent` 联合仍 59 个成员）；仅 `chat/completions.ts` 的 `n` 注释变化——新模型拒绝显式 `n`（含 `n=1`），本仓不发 `n`，无影响。新增 Live WebRTC、agent session spending limits 等均不在本仓发送面。
- **WindsurfAPI `v3.141.592661` → `v3.2.11`**（外部实现，非 SDK 契约）：改动集中在服务端 ACP/pool/cache/SSE（SSE 错误体保留、rate-limit retry hints、按预算拒绝请求等）。没有可直接移植的发送面变化，仅作行为旁证。

## 纪律

- 改 `src/protocol/*` 的发送面之前，先读 `provider-measurements.md`（跨面与 Responses 实测事实）、`provider-measurements-anthropic-chat.md`（Anthropic / Chat 单面契约）与本卷（合法性/该不该发）。
- 新增字段的唯一正当理由是「原生给了对应控制位」，不是「SDK 加了」。
- 任何「我们发的字段 SDK 里没有」都视为缺陷；反之（SDK 有而我们不发）先查本卷的刻意不发表，别当成缺漏。
- provider 侧的「能自愈的 400」目前只有三种：`tool_choice`、Responses 的 `store|include`、以及 Anthropic 的 `cache_control`。前两者语义面小、可按关键词判定；新增同类降级时优先用**因果判定**（改动后重试成功才算该因子导致），不要继续堆关键词。
