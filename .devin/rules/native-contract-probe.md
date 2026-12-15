---
trigger: model_decision
description: "改探针标记表或缓存判定，或排查「Devin 升级后插件静默失效」时必读"
---

# 原生契约漂移探针（native-contract）

`src/activation/native-contract.cjs` —— 只读自检：Devin 升级后私有 ACP 契约（RPC 名、protobuf 字段、缓存代际、stopReason 枚举、bundle 字符串）可能变化而测试仍全绿，探针让升级**自报漂移**而非依赖人肉逆向。

- **调用时机**：`enable.cjs` 激活完成后 fire-and-forget，结果存 `lifecycle.nativeContract`；失败永不抛到激活流程。返回契约：`status: ok|drift` 命中缓存时附 `reused:true`；`unavailable`（含 `code`）与 `unsupported` 不写缓存、不上面板。
- **四个产物**：`native.extensionPath` 实为 `.../extensions/windsurf`（无 `/devin`）。**不要按层级推算路径**——`findAppRoot` 从 extensionPath 向上最多 6 层按 **`.app` 结构**锚定 app root：目录名 `app`、父 `Resources`、祖父 `Contents` 且 `Contents/Info.plist` 存在（不再用目标产物 `workbench.desktop.main.js` 当锚——锚与目标同源会让产物丢失被误判成 layout-unknown；该产物现在只叫 `DESKTOP_BUNDLE`）；找不到 → `layout-unknown`（`unavailable`，不写缓存、下次重试，属环境问题**不是契约漂移**）。结构分类与超限策略由 `inspectArtifacts` 统一提供给探针与 `scripts/native-contract-report.cjs`，两处不得各自实现。app root 记 `<app>`：
  | 键 | 路径 | 缺失语义 |
  | --- | --- | --- |
  | `cli` | `<app>/extensions/windsurf/devin/bin/devin` | `unavailable`，不写缓存、不报警 |
  | `desktop` | `<app>/out/vs/workbench/workbench.desktop.main.js` | **drift**，记 `artifact-missing` |
  | `acp` | `<app>/extensions/windsurf/dist/extension.js` | **drift**，记 `artifact-missing` |
  | `exthost` | `<app>/out/vs/workbench/api/node/extensionHostProcess.js` | **drift**，记 `artifact-missing` |
  plist = `<app>/../../Info.plist`（即 `Contents/Info.plist`），正则取 `CFBundleShortVersionString`，取不到记 null。缺失语义两档的理由：bundle 被改名/拆分 = 集成面**无法验证**，必须让人看见而非安静跳过。3.17.16 实测 LS 二进制与 `windsurfLanguageServer`/`setPort` 一起消失；该退役面已从探针删除，不再是缺席判定对象。
- **标记契约**：以代码中的 `REQUIRED` 和 `INFORMATIONAL` 为准；前者缺失是 drift，后者仅诊断。桌面 auth-status、宿主 ACP/远端钩子与 CLI 目录协议分别依赖不同产物，不能用另一产物的同名字符串代替。

- **服务命名空间**：三个 LS 时代命名空间卡控已随目录桥一起退役；Fast Context 的 `GetUserJwt`/`GetWebSearchResults` 改在 acp `REQUIRED` 设卡。

- **凭据存储探针（`authStoreStatus`）**：只读打开 `state.vscdb` 查 `windsurfAuthStatus` 是否存在 → `present|missing|unknown`；**只上报、不参与 drift、绝不读值**，且只在真扫描路径执行（`stat`/`signature` 命中时不打开数据库）。
- **三级缓存判定**（缓存 = globalStorage `native-contract.json`）：`stat`（四产物 size、mtimeMs、ctimeMs、dev、ino 全等）→ `signature`（`cli=<sha256>:desktop=<sha256>:acp=<sha256>:exthost=<sha256>` 的键控拼接，mtime 变字节不变走这层并回写 stat）→ 每产物单遍合并扫描。单产物 >400 MB 记 `too-large`（cli→unavailable，bundle→drift）。保留大小和 mtime 的替换仍会失去此快速命中；签名缺失时也不复用。
- **纪律**：探针只读，**不得据此自动降级或关闭任何功能**；drift 写一条 `native-contract-drift` 并在面板显示「桌面主 bundle 缺少 …」；`reused`/`unavailable`/`unsupported` 静默。
- **报告脚本**：`node scripts/native-contract-report.cjs [--json]` 输出四产物 sha256 与标记命中快照，发布前留档 diff。只读。
- **已知边界**：只覆盖字符串级契约——字段号语义、行为、消息形状变化查不出来。
- **缓存键** = `appVersion` + `PROBE_VERSION` + `stat`/键控 `signature`：缓存仅当其 `appVersion` 等于当前 plist 版本且 `probe` 等于当前 `PROBE_VERSION` 时可复用；键控签名逐产物绑定哈希，避免产物顺序或拼接歧义。**改标记表或缓存语义必须 bump `PROBE_VERSION`**；只改 Devin plist 版本而产物字节不变也强制重扫，不能沿用旧版本缓存。
- **`assignment_jwt` 是 INFORMATIONAL 标记**（cli）：官方 `ModelAssignment` 带该字段，我们的本地应答刻意不带（CLI 3000.11.228 实测仍不校验）。标记消失说明契约变了，届时本地指派可能被校验失败——这是提前量，**不是**要求我们伪造 jwt。

- **覆盖边界**：本探针只做产物内**字符串存在性**扫描；字段号/字段名的强断言在 `test/native-field-contract.test.cjs`（`EXPECTED_FIELDS`/`EXPECTED_REFS`/`EXPECTED_ENUMS`）。两者互补——「探针 ok」不等于「字段号还成立」，反之亦然。
- **markers `ok` 不证明行为**：`status:"ok"` 只是标记命中快照，新 hook 的真实运行、`assignment_jwt` 的运行时校验、端到端验收都不在其覆盖内。升级后先跑 `npm run verify -- --with-tests`（静态契约 + 运行期契约缓存 + 已安装身份 + 日志聚合 + 窄测）；要手动核验当前 backend 的 BYOK 流量，可追加 `--require-live=byok --since=<ISO time>`。`--require-live=fusion` 在缺少单独证明的 Lead/Sidekick 角色关联证据时会失败；这不是已安装包已变更的声明。
