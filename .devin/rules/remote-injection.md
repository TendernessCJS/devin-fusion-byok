---
trigger: model_decision
description: "改远端窗口（Remote-SSH/WSL）的反向隧道、probe、enable 门控或 getRemoteExecServer 降级时必读——与本地注入面的边界。"
---

# 远端窗口注入（Remote-SSH/WSL）

本地窗口的 ACP/LS 注入面见 `runtime-and-injection.md`；移植取舍见 `upstream-port-history.md`。

## 远端窗口只提供反向隧道

**远端窗口（Remote-SSH/WSL）不提供目录注入，只提供反向隧道**（2026-10-29 按 upstream v0.4.7 移植）：本扩展是 `extensionKind: ["ui"]`，远端窗口里它在本地跑、原生 `codeium.windsurf` 在远端 → `nativeMain` 为 null，`auth-status` / ACP registry 装不上（legacy `ls-injection` 已整体退役）。远端分支只做两件事：`src/runtime/host/remote-tunnel.cjs` 建反向隧道（ssh 注入 `-R 127.0.0.1:39842:127.0.0.1:39842`，或经 `getRemoteExecServer` 起远端 node 做 stdio 帧复用），以及既有 agentEnv 写入把远端 CLI 指向 `http://127.0.0.1:39842`。**桌面目录在远端窗口永远观测不到**（`nativeCatalogStatus` 直接置 `unsupported`），不要为此加轮询或伪造 ready。隧道安装的 `child_process.spawn` 是**进程级共享**补丁（与 `http.request` 同类），只对带 `SSH_ASKPASS`/`WINDSURF_SSH_ASKPASS_` 且含 `-v -T -D` 的 ssh 调用注入参数；`installRemoteSupport` 不得重复安装（重复包装只有一份能还原）。**只有 `vscode.env.remoteName` 存在时才 eager start**：本地窗口没有可隧道的 authority，装上去的进程级补丁只会白装。`devin-cloud`（3.16.11 随包扩展 `windsurf-remote-devin`，authority `devin-cloud`，main `./dist/extension`）不在支持面内，`ensureTunnel` 只认 `ssh-remote|wsl`；`start()` 直接跳过并记一次 `remote-cloud-unsupported`，不要再让它退化成一串 `remote-tunnel-unavailable`。本地窗口改跑 `probeRemoteSupport`（`isEnabled: () => false` 装一次、立刻 dispose、记 `remote-support-probe`）——它是「这台宿主还能不能被包装」的金丝雀，缺了它，可包装性的破坏要等到第一次开远端窗口才暴露。安装失败**不得只记事件名**——`describeError` 记 `code` + 截断到 200 字符的 `message`，否则「远端支持其实一直没装上」和「无影响噪声」在日志里长得一模一样。`installRemoteSupport` 分两段独立安装、**不整体抛错**：`-R` 段只用 `node:child_process`；exec 段在 resolver workspace 缺 `getRemoteExecServer`（隐藏 API，公开 d.ts 无此方法）时降级 stub（`tunnel=false`、`resolver` 仍为 true），在 wrap 失败时回滚本段并同样降级 stub；`-R` 包装可单独保留，但 stub 的 `ensureCurrentRemoteWindowTunnel()` 必须拒绝（无法验证远端已监听）；每段失败只 `unwind` 自己的包装，否则那份进程级补丁永远没有还原者。probe 以 `sshForward || resolver` 判定 host 可 patch。**capabilities 不是握手**（2026-12-09）：`sshForward` 只是 spawn 包装形状，证明不了远端 exec 可用——`enable` 的远端准入只看 `capabilities.tunnel`；且真正 opting-in 之前必须先过**预飞**：backend 门禁收敛后、首笔托管写入前 `await ensureCurrentRemoteWindowTunnel()`，失败置 `backendStatus='remote_support_unavailable'`、记 `remote-tunnel-unavailable` 并抛错，**全程零托管写入**（不得写后回滚——共享全局设置可能属于另一窗口）。`openWrites` 因此从 enable 开头下沉到预飞之后。失败的激活不留 connection，`ensureEnabled` 下次触发重跑整条幂等握手即恢复。远端链路**未在真实远端窗口验收**（判据与移植取舍见 `upstream-port-history.md`）。

## stdio 隧道超时与活性恢复

- 每次 `ensureTunnel` 只有一个 deferred entry promise；`getRemoteExecServer`、远端 spawn 或 READY 任一段卡住都受同一 `startupTimeoutMs`（默认 15 s，可注入）限制，超时以 `remote_tunnel_timeout` 拒绝并清出 entry map。晚到的 child 只结束 stdin 一次，不再挂 stdout/stderr/onExit 监听；dispose 会立即拒绝仍在预飞中的 promise。
- READY 后 `direct` 模式只是“远端已有正确服务”的收据，entry 立即关闭且不触发生命周期丢失；`stdio` 模式才持有复用通道。当前 authority 的 stdio 通道在非 dispose、功能仍启用时意外退出/关闭，才回调一次 `onCurrentTunnelLost`；direct close、非当前 authority、已停用或主动 dispose 都不算 spontaneous loss。
- enable 侧收到该回调必须立刻作废 activation generation、清掉 ready connection、置 `remote_support_unavailable` 并发布——这会抢在旧 sentinel 之前让在途激活失效。只有此前已经 ready 且距上次自动重试至少 30 s 才重跑 `ensureEnabled`；重预飞失败仍保持零托管写入，之后成功重试走同一幂等链恢复。不要为止损重启无关 backend/SSH，也不要把该回调扩到 direct 模式。

**`createRequire` 锚点必须是真实文件**：`discoverRemoteMain` 的 `base`→`.js`→`.json`→`index.js` 归一化不得移除（见 `runtime-forensics.md`）。
