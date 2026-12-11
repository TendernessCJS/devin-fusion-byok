---
trigger: model_decision
description: "改原生 auth-status 目录写入、GetModelStatuses，或怀疑「改了配置会话看不见」时必读；发布确认链已随 3.12.17 删除。"
---

# 目录写入（catalog-publication，已退役记录 + 仍有效契约）

`windsurfAuth.setAuthStatus` 原地改写与观测、`GetModelStatuses` 结论仍有效。发布确认链已随 2026-11-07 的 Devin 3.12.17 整链删除（无 `devin.refreshUserStatus` 即无确认发射器，**不要重建**；清单与判据见 `retired-and-deadends.md`）。

## 桌面 auth 目录面（仍有效契约）

- **写入面**：新 agent 窗口 picker 把 configOptions 与 `userStatus.cascadeModelConfigData` 按 UID 求交；
  交集缺失条目进 `catalogMisses` 被丢弃。`windsurfAuth.setAuthStatus` 的
  `userStatusProtoBinaryBase64` 是裸 `UserStatus`（模型列表在 f33），`auth-status.cjs` 在该调用处原地改写，
  与 CLI 缓存改写共用 `augmentCatalog`（backend 的 forward 看到的则是 f1→f33 信封，`collectNativeModels` 同判别读两形）。
- **该拦截点现在只有三个职责**：重写 stored userStatus 供 picker 使用、`collect`+`onNativeModels` 观测原生
  条目回喂目录同步、反向观测本扩展条目（`isOwnUid` 计数进 `status`）。重写产物必须经 `verify` 证明
  emit 真的在字节里（每条目标 uid 命中其 raw 条目、隐藏 uid 不存活）；无法验证时**原样透传**，
  不重写、不抛错、不改 Promise 身份。`deactivate()` 后透传，`dispose()` 恢复原方法。

## `GetModelStatuses` 结论（3.11.228 取证）

调用点是 Agent Window 会话面板（`out/vs/sessions/sessions.desktop.main.js`，60s 节流）；
`ModelStatusInfo.status` 只有 UNSPECIFIED/INFO/WARNING 三态 + message——**是提示徽标不是可用性白名单**。
因此 forward **不改写响应**（它不在 `CATALOG` 正则内）；缺我方 uid 无功能影响。
若哪天出现 `MODEL_STATUS_UNAVAILABLE` 之类的第四态，先取证再决定是否合成条目。

## ACP `configOptions` 只在会话建立时读取（2026-11-02 实测）

- agent 窗口与 Fusion 卡片的候选来自 ACP `configOptions`，它在**会话建立时**读取一次；运行期改配置不会让它重读。
  实测：停用一家供应商 + 启用一家新供应商后，`userStatus` 发布成功（`afterOwn 189 → 1080`）、
  磁盘缓存也重写了（`cli-cache-refreshed` 三个文件），但宿主 output 的 `acp-models` 从 `02:02:42` 到 `02:06:27` 恒为
  `models 1123 / ownModels 90 / plain 9 / fusion 81`；重载窗口后才变成 `models 1531 / ownModels 156 / plain 12 / fusion 144`。
- **滞留层是会话目录，不是磁盘缓存**：磁盘 CLI 缓存每次配置变更都被我们重写（`cli-cache-refreshed` 三个文件，实测 `force:false`），
  它是新的；旧的是会话内 `configOptions`。把两者混说会推出错误预期（「缓存已刷新为何还看不见」）。
- **判据是 uid 是否已在会话目录里，不是「供应商是否被重载过」**：已在目录中的 uid，启用/停用、排序、角色白名单都即时生效
  （改的是 userStatus 的可见性与组合）；不在目录中的 uid，无论怎么改配置都选不到，直到新会话或窗口重载。
  反例说明粒度：一个重载时已启用的供应商，事后**新增一个模型**——那条新 uid 仍需新对话；而同一供应商下已在目录里的模型照常即时。
  两类典型观察（2026-11-02 用户实测）：①重载前禁用、重载后启用 → 等同新增，picker 不刷新；②重载前启用、重载后禁用 → 后续开关全即时。
- 桌面端同一机制（2026-11-27 REA 坐实）：模型菜单项直接构建自这份 `configOptions`（`chunk-app-initial-D6JSDa9O.js` 按 `category==='model' && type==='select'` 取选项，再按 uid 取 catalog 元数据补 `displayOption`）。所以「会话建立时读一次」对桌面菜单同样成立，运行期改目录不会立刻改变已打开会话的菜单。
- **显式隐藏配置触发一次独立缓存失效**：`cache-sync` 把 `config.hiddenNativeModelUids` 去重排序成 `hiddenNativeSignature`，仅在权威检查
  后记录；与上一记录不同则 `effectiveForce` 强刷一次（augment 删隐藏原生条目，unhide 同样失效一次但字节恢复靠上游），观测派生的
  `hiddenFusionUids`/allowlist 抖动不参与该签名，uid 值不进日志。
- 面板用 `catalogDrift` 把这层暴露出来（`panel-state.cjs`：`catalog.models` 里 `isOwnUid` 的条数 vs `acpObservation.ownModels`），
  **只在 `emitted > observed` 时提示**「还有 N 个模型/组合没进入当前会话」，因为只有「新增未进目录」才真需要新对话。
  反方向（会话里还列着我们已停发的条目）**不得提示**：那些条目在 userStatus 层面已不再引用，picker 早就看不到了——
  2026-11-02 首版按「不等即提示」实现，对「重载前启用、重载后停用」误报，把已经生效的事说成还需新对话。
  判据是**数量**不是集合，增删相抵时不提示；观察值未建立（0）时不提示，避免误报。观察器只把数字交给面板，**uid 值不进日志**（`acp-observer.cjs` 顶部禁令）。
- 面板同时把 ACP 侧按 `ok / bad / unknown` 三态暴露；只有观测面已附着、`unknown` 且我方仍在发模型时才给 `health.acp.pending`（当前会话可能建立于启用之前）与一次性「重载窗口」按钮。仍然不得引入自动重载或 picker 刷新命令。
- **会话目录是「目录 ∩ 生效中的 f7 白名单」，所以只重载不一定能消掉 drift**：目录重算与三个缓存文件重写不在同一批完成时，
  会话会在新目录 + 旧白名单上求交。实测 2026-11-26：`05:52:10` 目录已 336/327（自有 237），但磁盘白名单仍是 prune 前那份
  （1145 条、自有 255），求交只剩 **180** → 面板报 57；此后 `GetCliTeamSettings` 三次重写把白名单覆盖到 237/237，
  **面板刷缓存 + 重载**后 `acp-models` 变为 `own 237`，提示消失。判据：重载后数字不变就查白名单覆盖（自有 uid 是否全集），
  别反复重载——重载只会用同一份白名单重新求交。
- 所以面板文案按这两类分开：`已保存，新对话中生效。`（含「已导入/已添加」）用于新增、改名、改密钥、改档位；开关、隐藏、排序等目录内操作统一走
  `catalogSuccess()`（`client.cjs`），按 `catalogDrift` **动态**取文案——无 drift 报「已保存，目录即刻更新。」，有 drift 报「另有 N 个模型/组合需新对话才能看到」，而不是静态分工。
  计数两侧同用 `isOwnUid`：acp-observer 的 `ownModels` 与面板 `catalogDrift` 的 emit 侧都是普通 `dfbyok-*`，以及 Lead 或
  Sidekick 任一侧属于 BYOK 的 `fusion-*`——包括 `fusion-<native>-sidekick-dfbyok-*`，均由 `isOwnUid` 判定（排除纯官方 fusion-*）。
  **不要**把新增类也写成「即刻更新」——2026-11-02 正是这句误导致使把时序问题当成发布失败查了三轮。
- 版本范围：以上是 **Devin 3.11.238 / macOS / 本机**的实测，不是无条件的跨版本契约。若官方改变会话建立时的目录读取时机，本条须重新取证。

## ACP 观测面未附着不是会话陈旧（2026-12-03T18:19Z 实测）

活跃宿主可长期只有 `connections: 0` + `acp-attach-missing`、健康 `acp=unknown`，同时 picker 与推理完全正常：既有 connector 在宿主私有 map 里，后安装的 registry 无法枚举。因此面板**不得在未附着时催重载**；`attached=false` 只说明无法观测，不代表模型不可用。自动重载与 picker 刷新命令仍然禁止。

## picker 闸门存储与启用回放（2026-12-04 实测）

- picker 的模型闸门是 sqlite `state.vscdb` ItemTable 里 `windsurfAuthStatus` 的 `userStatusProtoBinaryBase64`；它只由 `windsurfAuth.setAuthStatus` 写入。判定时直接读 store 字节数，并用原始字节中 `dfbyok-` 标记出现次数判断我方条目是否在闸门内（标记计数不是模型数）。
- 同一宿主 pid 46621：00:21:55Z store JSON 927,917，proto **695,306**、own 标记 **0**（原生-only，picker 空）；00:22:47Z 一次 `auth-status` 重写从 `before 695306/beforeOwn 0` 到 `after 999349/afterOwn 1044`，picker 当即恢复。原生每次送入钩子的输入恒定是 695,306 字节、own 标记 0。
- 启用时 `authStatus.refresh()` 回放可用的最近输入：回放必须经 `verify` 后的 `augment`，只调用保存下来的原生 `original` 写回，失败关闭；跳过只记 `auth-status-refresh-skipped` 的固定 reason 枚举，payload/apiKey/authorization 不进日志。
- 权威判据（2026-12-04 起）只有一个：`status === 'ready' && models.length > 0`；`empty`/`unsupported` 是可观测状态而非完备性证明，非权威答复保留既有视图、不清空、不触发退休；`stop()` 复位权威标志并等下一轮权威观测。
- 启用回放必须等目录同步**首次进入权威状态**（`nativeAuthoritative` 首次为 true，经 `catalogSync.whenAuthoritative()`）后触发；权威不到则超时 15s 记 `auth-status-refresh-skipped {reason:'catalog-not-ready'}` 并放弃，本代不再回放，超时与权威就绪谁先到谁生效。等「首次 sync promise 落地」不够：2026-12-04 实测 backend 冷启动时首次 sync 在激活后 **3ms** 即以 `unavailable`、count 0 快速落空，真正的权威同步 3 秒后才到（`native-sync count 0 → 827`）；按首次落地回放会把 fusion 矩阵未同步回来的半成品写进闸门——输入为原生-only 时防降级守卫不拦（没有收缩），store 从完整 1044 个 own 标记写残到 **324**。多窗口下同批激活的另一窗口完整写（afterOwn 1044）可覆盖救回，单窗口没有这层兜底；更早一轮实测提前 9ms 触发时同因写残。
- 回放自带防降级守卫：`afterOwn < beforeOwn` 即拒绝并零写入。启用窗口内用户合法删减模型造成的收缩同样不由回放负责；合法收缩只能走常规 `setAuthStatus` 改写路径。
- **待定项**：00:16:02–00:22:47 之间 store 变回原生-only 却没有 `auth-status` 日志，可能是停用窗口内透传落盘，也可能存在不经过扩展宿主的旁路写路径；下次停用时用前后两次读取的字节数与标记数判定。
- 落盘读取带**有界重试**：锁/忙错误按 50ms、150ms 各睡一次再试，最坏 200ms、每次激活仅一次、不在用户输入路径；其他错误立即放弃。注意证据分级：`journal_mode=delete` 下的 `database is locked` 只是**合成库复现**（3/3），真机 13/13 次零回放的实测原因其实是 `no-path`——`authStorePath` 只认 Uri 形状而宿主传入判定不成立（修复后从已验证的 `root` 派生）；锁冲突路径至今未在真机观测到，重试是按合成证据保留的防御。`no-capture` 判定**总是携带 store 原因**（`no-path`/`missing`/`locked`/`open-failed`/`invalid-json`/`invalid-shape`/`unreadable`），`enable` 对一切非 ok 回放判定都记 `auth-status-refresh-skipped`（含 `no-capture`，附 `store` 字段）——只有原因字符串进日志，值本身绝不进。
- 刷新输入**只有落盘 `windsurfAuthStatus` 一个数据源**（2026-12-09 起内存捕获回放已删除）：不存在独立的原生账号身份 API，落盘读取落空时无法判定内存里那份输入属于哪个账号，复活旧代观测到的字节可能把甲账号的 auth 写进乙账号——不可用/locked/missing/形状不符一律跳过（`no-capture` + store 原因），绝不复活。落盘源必须带非空字符串 `apiKey` 与 `userStatusProtoBinaryBase64`、且 `allowedCommandModelConfigsProtoBinaryBase64` 必须是 `undefined | string | string[]`，任一不满足即 fail-closed。写回只经保存的原生 `original`，除 `userStatusProtoBinaryBase64` 外字段原样透传。实测锚点仍是原生输入 695,306 B / 0 标记，我方重写后 999,349 B / 1044 标记（标记计数≠模型数）。`allowedCommandModelConfigsProtoBinaryBase64` 在生产是**字符串数组**（live 实测，长度 2，元素 len 260/248），校验必须是「undefined | string | string[]」，按字符串校验会让 store 源在生产恒不可用（2026-12-04 实测踩中）。
