---
trigger: model_decision
description: 原生观测与 CLI 缓存的实测依据与事故记录——picker 刷新风暴、缓存删除/改名实验、裸 UserStatus 形状事故、fixture 误触真实缓存的证据
---

# 原生观测与 CLI 缓存：实测依据与事故

本卷是从 `native-observation-and-cli-cache.md` 拆出的**证据**；契约与禁令在契约卷。

## picker 刷新命令的风暴

`devin.reloadAcpConnections` 实测会断开全部 ACP 连接（用户可见「ACP connection closed」+
  会话区刷新），且每次执行后 5–35 秒内整个窗口被重载（2026-10-14 真机，reload 循环达每小时十余次）。

另：扩展宿主对该窗口反复重启的另一嫌疑是 `saveReceipt`
  往**安装目录**写 `.fusion-byok-storage.json`（POINTERS）——目录被监视则每次 activate 都触发重启，现已改为 roots 不变则不写。

`force()` 与 `changed()` 共用 `cliCacheMs` 间隔时期的实测：刷新风暴曾 30 秒内连断 3 次 ACP。

## 缓存删除与改名实验

实测（2026-10-24）删掉全部 `model_configs*` 后，CLI 在约 1 分钟内只重建了
  **v6**（两个身份，字节数与删除前完全一致，v1–v5 一个没回来），且由哪条路径、在什么时机触发这次重建未确认；更早一次改写 `model_configs_v5` 后实测两小时零
  `GetCliModelConfigs`、picker 一直空。

`force` 连按不 churn 的旁证：实测二次调用即 `no-improvement`。

**重写「比对后替换」的发现过程（2026-10-16）**：CLI
  自己也写这些文件（它经 backend forward 拿增强目录再落盘），所以落盘前会重读一次、要求字节与所增强的那份**完全一致**，不一致就跳过（`concurrent-write`，等下一轮自动检查重读）——否则会用「旧
  payload 的增强结果」覆盖 CLI 刚写入的更新版本，静默丢掉它存的内容；窗口是「重读→rename」之间的几微秒。

## 裸 UserStatus 形状事故

2026-10-16：原地修复路径只认信封形状，裸形状下 `rewriteMessage(data, 1, …)` 抛 `Ambiguous` 被 `catch` 吞掉 → 每次重写都逐字节相同 →
  记成 `no-improvement` 并**上报成功**（实测 `user_status` 期望 uid 236/456、8 个已退役 fusion uid 滞留，且只认信封的 `staleFusionUids`
  对同一份 payload 报 0）。修复后对同一份真实缓存的强制刷新：236/456 → 456/456、陈旧 fusion uid 8 → 0，且二次/三次强刷仍为 `no-improvement`（不
  churn）。

回归防线是 `test/cli-cache.test.cjs` 的端到端用例（真实裸形状
  payload → 真实 `augmentCatalog` → 真实重写链路）：**它在本修复之前必然失败**，而此前分层的单测都放过——catalog 侧用信封形状构造 payload，cache 侧用合成
  augmenter，缺口正好在接缝上。

## fixture 误触真实缓存

历史上未 stub 的 fixture 曾把用户真实缓存改名搬走、清空 picker。

## 后端换进程清空视图的实测

后端换进程的那几秒（实测 12 秒）会把 885 条已发布条目清成 0，picker 显示「没有模型」——这是 `unavailable` 必须被拦住的因果证据。

## 原生目录 mapper 的 label→uid 解析是后写覆盖

实测（REA 解析 `modelCatalogSource-*.js` + 本机端到端复现）：webapp 的目录 mapper 先建 `Map<label, modelUid>`
（**同 label 后写覆盖**），再把 sort 分组的 `modelLabels` 逐条映射为 uid。两个 uid 共享一个最终 label 时，
**两 uid 都留在 `models`、但分组里前一个 uid 消失、后一个出现两次**——所以 emit 侧最终展示标签必须唯一；
去重只按 familyLabel 做不够（effort 后缀在之后追加，`Foo`+High 与 `Foo High`+无档位可撞）。另一个实测边界：
`GetCliModelConfigs` 载荷**无排序区**（own group 不会注入），`GetCascadeModelConfigs` 才有
`clientModelSorts`——「分组丢 uid」只在后者一类带 sorts 的 RPC 上表现。

## team_settings 每 3 秒 `no-improvement` 的爆发（已知残留，非缺陷）

停用某个 BYOK 供应商后，`allowedModelUids` 里会留下一批「原生 Lead × 该 BYOK Sidekick」的组合 uid。
`inspectCliCaches` 用 `isOwnUid`（**任一侧**含 `dfbyok-` 即算我们的）判「自有但不在发射集」→ 报陈旧；
`augmentLocalModelChoices` 的清理用 `ownUid`（只认 BYOK 作 Lead）→ 删不掉。于是每次目录同步都「有事可做」、
改写后字节相同 → `no-improvement`，每 3 秒重试一次（2026-11-02 实测 82 条 / 5 分钟，每次读 81 KB，零写入、零报错）。

实测规模：禁用 OpenAI 时 342 条 = `gpt-6.1-sol` 的 6 个 effort uid × 57 个原生 Lead；这 6 个尾缀与按
`digest([provider.id, model.id, effort])` 重算的当前配置逐条一致，说明它们是「停用期暂时不可发射」的组合，不是作废垃圾。

自愈路径：CLI 自己重新持久化白名单时按目录求交，死引用被清掉（2026-11-02 实测 f7 1487 → 1145，死引用 342 → 0），
循环随即停止；同一现象在 2026-10-30 的旧构建上已出现（16–33 条后自行停下），所以它**不是**新版引入的回归。
若要消除噪音，只能让陈旧判定承认「augmenter 删不掉的类别」，不要靠删 uid。


**`ModelInfo` f5 的规模实测（2026-11-06，`catalog-and-picker.md` 的判据出处）**：CLI 缓存 1205 条原生条目中 **234 条**带 f5、值恒为 `LLAMA_WITH_SPECIAL`，**971 条**不带；我方 `encodeConfig`（`catalog/codec.cjs`）**72 条**全部不发。形态看是提示词模板/分词器类型，字段名未在 bundle 里确证。不发的**影响未验证**——可能 harness 已在服务端提供模板故留空无害，也可能客户端回落默认模板。

## 官方 picker 分组的实测结构（2026-11-26，Devin 3.15.14）

`GetUserStatus` 载荷（`~/.cache/devin/cli/user_status.<digest>.bin`，JSON 信封 + base64 protobuf）的 f33 容器里，
f2 是**三个排序 section**，不是一段分组：

| section | 组数 | label 数 | 内容 |
| --- | --- | --- | --- |
| `Recommended` | 1 | 16 | 组消息只有 f2 labels、**没有 f1 组名**；每族一个代表项 |
| `Provider` | 10 | 319 | 全部命名组，覆盖三段并集的**全部** 319 个 label |
| `Cost` | 1 | 319 | 无名组，组内还带 f3（价格档相关，未取证） |

`Provider` 段顺序与 label 数：Cognition 27 / OpenAI 135 / Anthropic 78 / Google 28 / xAI 8 / DeepSeek 8 /
Moonshot 9 / Z.ai 12 / NVIDIA 8 / Meta 6。

**陷阱（已修）**：按「跨 section 首次出现」取组会把 `Recommended` 的无名组排在前面，它的 16 个 label 被登记成空组、
Provider 的正确归属被「已存在」判据丢弃（实测 319 → 303 有组），`GLM-5.3` 整族因此回落成启发式厂商名。正确口径是
**section 作用域**：`pickerListed` 取三段并集（319 不变），`pickerGroup`/`pickerGroupRank` 只取 `Provider` 段，
rank 为该段内命名组的 0 基序号（Cognition 0 … Meta 9），无名组只贡献 listed。

族级（`familyUid` 归并，user_status 面 55 族）：Cognition 5 / OpenAI 14（含无 familyUid 的 `MODEL_GPT_OSS_120B`）/
Anthropic 12 / Google 8 / Moonshot 4 / Z.ai 3 / xAI 2 / Meta 1 / NVIDIA 3 / DeepSeek 3，0 跨组分歧。
内部门面族（adaptive、fusion、swe-check 等 11 个）只存在于 `model_configs` 面，该面**没有排序区**——
所以分组字段在那面必然缺席，`mergeNativeEntry` 必须成对 carry `pickerGroup` 与 `pickerGroupRank`。

若厂商改了 section 名：回落为「第一个至少含一个命名组的 section」；全为无名组时不写分组字段，面板走启发式厂商表。

## REA 取证：sorts 与 provider 枚举的两条消费路径（2026-11-26，Devin 3.15.14）

REA `analyze_javascript_application` 对 4 个 webapp chunk（54,655 B）成功：4/4 解析、`evidence_id ev_ec56cd43d173…`；语义图仍是 partial（8,878 unknowns），
整包依旧超时/超堆，故只作**字节级静态观察**，不能当「不存在」的证明。

**picker 消费排序区**（`chunk-modelCatalogSource-Btz8hEjS.js`）：`clientModelSorts` 被映射成
`{name, isDefault: name==='All'||name==='Recommended', displayMetric, groups:[{name: groupName, modelUids}]}`；label→uid 用
`Map(label, modelUid)` 解析，**解析不到的组被丢弃**，全空段也被丢弃。⇒ 段名/组名是纯数据（客户端只特判 `All`/`Recommended`），
我们的 label 必须唯一（重复 label 后者覆盖，前者在 sorts 里永远解析不到）。`Sa()` 另把「组内选项全是 `model-router`」的组标 `isFeatured`。

**设置页（允许列表）不读 sorts**（`chunk-AllowlistedModelsSection-p9l5yx_a.js`）：`Vt()` 按每行 `provider` 枚举分组，顺序来自客户端常量数组；
组内 `Bt()` 按 `modelInfo.modelFamilyUid` 分族、`modelFamilyMetadata.modelFamilyLabel` 取名，族内按维度 order 排序；表头名来自 `providerNames`
（服务端映射），副标题是「启用族数/总族数」。默认成员用 `ModelFamilyMetadata.f3 is_default_model_in_family`，缺失则取首个非 disabled。

**两条来源实测等价**：`clientModelConfigs` 里 318 行同时有 `f10` 与 Provider 段归属，1:1 无跨组——`WINDSURF(1) ⇄ Cognition`、`ZAI(9) ⇄ Z.ai`、
`META(13) ⇄ Meta`，`adaptive`/`fusion`/工具行也都是 1。枚举全表：`WINDSURF 1 / OPENAI 2 / ANTHROPIC 3 / GOOGLE 4 / XAI 5 / DEEPSEEK 6 / MOONSHOT 7 /
QWEN 8 / ZAI 9 / MINIMAX 10 / NVIDIA 11 / THINKING_MACHINES 12 / META 13`。⇒ `pickerGroup` 以 sorts 为准、`f10` 作兜底（CLI 面无排序区）。

**f32 判据实测**：`model_configs_v7.ca58930127d504dd.bin` 451 条 `fusion-*` 全部带 f32（0 条缺）；被扩展重写过的 `b0239737b4184efa.bin` 778 条里
327 条缺 f32，恰等于发射集。⇒ proto 观测可直接剔除 f32-less fusion 行。

**schema 有、数据没有**：`ClientModelConfig.f21 fast_status`（780 行 0 条）、`ModelFamilyMetadata.f3 is_default_model_in_family`（55 族 0 族置位）。
所以 Fast Mode 只能读 Fusion 维度、族默认成员只能按 uid/label 推断；不要在评审里把它们当漏读。

**`displayOption` 语义**（`y()`）：`0/缺省→standard-picker`、`1→arena`、`3→model-router`、`4→quick-review`、`8→modern-agent-chat`（`chunk-app-initial-D6JSDa9O.js` 的 `Ca()` 再归一化为 `standard-picker`）、`2/5/6/7→invisible`——与我们 emit 组合写 3、声明行写 6 一致。

**菜单可见性还取决于元数据是否存在**（2026-11-27 REA，`ev_a8a8728d…b8375`，3 chunk / 47,263 AST 节点 / parse_failures 0）：菜单项来自会话 `configOptions` 的 model select options，构造时**先写死 `displayOption: 'standard-picker'`**，只有 catalog 里存在同 uid 元数据时才被真实值覆盖；过滤式是 `standard-picker || (model-router && arenaMode==='disabled')`，`invisible`/`arena`/`quick-review` 不进列表。⇒ `uid=fusion` 只在 CLI `model_configs` 面、桌面 catalog 无其元数据，故按默认值显示；同 kind 6 的 `subagent-default`/`memory-migration-default` 因不在会话选项里而不出现。**「2/5/6/7 invisible」只在有元数据时成立**，别当绝对结论。

另：顶层 f6 `listed` 标记已随 2026-11-25 的清理删除，服务端也不再发；契约卷只留 `pickerListed` 判据，事实记在此。

## 契约卷移入的实测片段（2026-11-27 自 native-observation-and-cli-cache.md 逐字搬移）

- 「读失败不是空目录」为 2026-10-19 定论。
- 重写量级：逐字节判据可能永不收敛，重复探测会变成每 3 秒重写约 1.6 MB×2；signature 不含隐藏名单，因为原生白名单计数实测抖动会误触发。
- 2026-10-14：信息性维度加 `order` 的修复就是这样落地的（修改 emit 形态后走一次强制刷新）。
- 裸 `UserStatus` 实测：顶层 f33 = 526 条条目 + 3 个排序区。
- fusion 镜像剔除判据的实测：ca58 451/451 有 f32；b023 恰 327 条无 = 发射集。
- seed 条目数缘由：seed 已是满员（875）时条目数永不变化，只看数量就永远不会把更完整的观测写回磁盘，每次重启都重新 seed 回贫化形态（`runtime.log` 的 `native-observed` 全天只出现 2 次就是这个征兆）。
- 代际版本史：Devin 3.11.216 / CLI 3000.11.216 实测后新增本节；3.11.228、3.12.17、3.12.43 复核仍 `model_configs_v6`；3.14.30833 / CLI 3000.14.30833 复核仍为 v7（v8 不存在）。
- `GetCliTeamSettings` 的允许列表改写上报 skip 前，它是唯一剩下的静默路径。
