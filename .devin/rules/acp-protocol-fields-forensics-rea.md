---
trigger: model_decision
description: REA 原生面与 JS 语义图的能力边界与预算实测——本机哪些 REA 工具不可用及原因、语义图为何拿不到、partial evidence 的同会话失效纪律、产物指纹交叉验证；用 REA 取证或怀疑证据可复用性时必读
---

# REA 取证：能力边界与语义图预算

本卷是从 `acp-protocol-fields-forensics.md` 拆出的 **REA 侧证据**：字段号读法留在原卷，这里只记本机 REA 能做什么、不能做什么，以及为什么。

## 插件交付包的独立证据（2026-10-31，REA 6.8.0）

上述大型 Devin bundle 的预算结论**不推翻也不涵盖插件小型交付包**：对 0.6.2 VSIX 解包副本的 121 个 JavaScript 文件，REA 全部解析成功、零解析失败；但后续关键链路的语义图仍是 partial，含 unknowns。它只能提供静态关系线索，本轮两项收尾缺陷与一项诊断遗漏均由源码核对和有界合成复现确认，不能称为自动扫描发现或“无漏洞”证明。证据在 `/tmp/rea-review-0.6.2/`，是本次分析留档，不是永久权威来源。

## REA 的原生面与语义图预算（2026-10-28 复测，REA 6.8.0）

- **原生面整体不可用**，错误码是 `provider_unavailable`（旧的 `capability_unavailable` 记录已过期）：候选
  `ghidra/hopper/ida/kuna` 全被拒，Ghidra 一项的 `java_probe_failure` 显示**本机没有 Java 运行时**（`java` 退出 1）
  ⇒ 只装 Ghidra 不够，还要 JDK。`binary_overview`（仅读 Mach-O 元数据）走同一 provider 选择器，**同样不可用**——元数据不是绕道。
- **`search_strings` 不是 JS 检索工具**：它只按原生 provider 选路，对本仓 JS bundle 一样返回 `provider_unavailable`。
  查 bundle 字面量只能用 `grep -abo` 取偏移 + `dd` 读窗口。
- **`find_xrefs_to_name` 仍是 `target_unavailable`**：JS 分析产出是证据快照，不是活符号库。
- **另两处能力缺口**：`recover_javascript_sources` 需要 `REA_WAKARU_COMMAND` 指向
  **Wakaru ^1.13.0 Linux x64**，macOS 无解；`analyze_web_bundle` 需要活浏览器 `cdp_endpoint` + `target_id`，
  **对磁盘产物不适用**。

#### 语义图预算实测表（8 组，结论一致：拿不到可用图）

| 输入 / 预算 | 结果 |
| --- | --- |
| 单文件路径 | 拒绝 `unsupported_target`（只收目录或 `.asar`） |
| `/Applications/Devin.app` | 预算耗尽，停在 `node_modules/react-dom/...development.js`，未触及 sessions |
| `out/vs/sessions`(40 MB) | 解析期堆耗尽：heap `1098907648 B`、`visited_ast_nodes 4479`、`skipped_javascript_files 1`、`partial`、`retryable:false` |
| `sessions` + `max_heap_mb:4096` + `detail:summary` | 仍堆耗尽：`heap_limit_bytes 4320133120`、`parsed_javascript_files 0` |
| `dist/extension.js`，6.7.0 默认（1024 MB / 300 s） | `interrupted` + `resource_constraint`，stderr 是真 V8 `Ineffective mark-compacts near heap limit` |
| 同上，6.8.0 `max_heap_mb:4096` / `300000` | `provider_timeout`（堆没爆，撞的是时间） |
| 同上，6.8.0 `max_heap_mb:8192` / `900000` | 仍 `provider_timeout`：**0 节点、0 unknowns、峰值 RSS 3.5 GB**（离 8 GiB 上限很远） |
| 同上，4 GiB + 语义配额（nodes 20000 / unknowns 5000）+ `detail:summary` | 仍 `provider_timeout`，`parent_evidence_id` 为 `null`——**语义配额不参与解析期的早停** |

判读：

- **瓶颈是时间不是内存**：8192 MB 只用到 3.5 GB。别再把「加大内存」当解法；`javascript.analysis_timeout_ms` 上限
  2147483647，但 15 分钟不够，是否 30 分钟够**未测**（要试就按次传，且预算 ≥30 分钟）。
- **旧的「1 GiB 硬顶、无运行时覆盖」是错的**：该说法出处是上游 `docs/javascript-recovery.md`，与已装 skill v49 正文相反。
  6.8.0 起 `analyze_javascript_application` 可用 `max_heap_mb` / `analysis_timeout_ms` **按次覆盖**，也可用
  `update_analysis_settings` 改运行期默认；实证是 worker argv 真带 `--max-old-space-size=8192`。这两项**不影响** MCP 进程堆与客户端工具超时。
- 上一轮记的「partial(truncated) / 1,085 模块 / unknowns 79,318·142,708·18,203」**不可复现**，降级为历史一次性观测：
  不得当基线，更不得当「不存在某调用」的证明。只指向 `dist` 目录时只出 9 节点 partial 图（无 app 结构），同样不可用。
- 根 digest 两次一致（`4d07c15a…f9f2c`）；`source_paths` 只选 1 个文件时目录摘要 `examined 2 / total 7`。

⇒ 上表中的大范围或预算不足输入，证据只能停在**字节级静态观察**（`grep -abo` 取偏移 + `dd` 读窗口）。

**3.16.11 ACP bundle 的可行配方（新实测）**：`analyze_javascript_application` 只接受目录或 `.asar`，单文件要先拷进临时目录；6.9 MB 的 ACP bundle 在默认 `max_heap_mb: 1024` 下 OOM，`max_heap_mb: 6144` 可完成（1,712,358 AST 节点、961 模块、`parse_failures: 0`）。结果超过 MCP stdio 10 MiB 预算时必须立即 `export_evidence_bundle` 落地，再在本地解析导出包；不要把「超时/内存失败」误当目标符号不存在。

**取证纪律**：超时/中断会留 `error.details.partial_observation`（`kind:"retained-evidence"` + `evidence_id`），但它只在
**同一 MCP 会话内**有效——进程一退就取不到（2026-10-28 三次超时的 id 全部作废）。要留住部分证据必须**在同一次会话里**
紧接着 `inspect_analysis_view`，或立刻 `export_evidence_bundle`；会话重启后按旧 id 取会得
`evidence_integrity_mismatch`（`reason: missing`）。

**交叉验证一条（历史口径）**：REA `open_binary` 的 `sha256` 曾与本仓探针 `native-contract.json` 的旧五段 `signature` 逐段对应
（历史顺序 `cli:ls:desktop:chat:acp`；2026-10-28 复核 ls=第 2 段 `9d9fad2b…`、acp=第 5 段 `fa7fbaba…`）。
这只是历史证据：现行签名是 `cli`/`desktop`/`acp`/`exthost` 四个 keyed hash 依序拼接，不得再把旧五段格式当当前契约。

## 3.17.20 REA 7.1.0 复核（2026-12-15）

- member-mutation alias states 默认门槛为 `524288`；CLI 按次提高用环境变量 `REA_JAVASCRIPT_MEMBER_MUTATION_ALIAS_STATES`（放在单次调用环境，不写持久配置）。`1048576` + `max_heap_mb:8192` + `analysis_timeout_ms:180000` 也已试过：进程 exit 0，但成员变更阶段仍超限，retained call-flow 为 0；不要把 exit 0 当完成证明。
- 优先使用聚焦、未执行的 fragments 取证：每个 fragment 记录原始路径、sha256 与字节范围、wrapper 出处，并用跨模块静态锚点互证；这种证据只能证明静态结构，不能声称运行时行为或完整性。

## 聚焦 fragment 的切取方法（3.17.21 复核实测，2026-12-16）

- **任意字节窗口不是语法单元**：±700 字节窗口直接喂 REA 会 12/12 解析失败，这种证据无价值。必须先按模块边界切。
- **webpack 模块边界定位**：本仓目标 bundle 的模块头是 `,NNN(e,t,n){` / `,NNN(e,t){`（对象方法速写，非箭头函数），模块尾是下一个 `},NNN(...){ ` 的 `}`。从锚点向后扫 200 KB 找最后一个模块头、向前扫找下一个模块头即得完整模块；包成 `var __m={<module>};` 后用 `node --check` 验证语法再喂 REA。class 不在模块头内的（如 exthost `var xv=class{`）可用朴素大括号扫描切类体，同样 `node --check` 把关。
- 按此法切的 4 个模块（2.9–22 KB）REA 7.1.0 默认预算全部解析成功、0 失败、视图内覆盖完整——**不需要**提高 alias/heap/timeout 预算；预算问题只存在于整包分析。
- manifest 必须记录：产物绝对路径、锚点字符串与偏移、`range` 起止、切片 sha256；证据目录放 `/private/tmp` 属临时留档，引用时注明非永久。

## 逐版本复核（3.11.228 / 3.12.28，结论）

- 两个版本的产物复核均未发现字段号变化；有界产物分析的具体中间步骤已删。字段号以 `acp-protocol-fields.md` 与 `acp-protocol-fields-forensics.md` 的现行表为准。
- 保留判据：`model-picker-concept-*.js` 自身声明是 **non-production mock/playground**，不得当生产 picker 证据；小型有界产物可分析（语义图 partial、含 unknowns），不改变「大型原生 bundle 拿不到可用图」的预算结论。`GetModelStatusesRequest` f1=`metadata`、响应 f1=repeated `model_status_infos`；`ModelStatus` 三态（`UNSPECIFIED=0`/`INFO=1`/`WARNING=2`）语义见 `catalog-publication.md`；`ClientModelSort.groups` 内层类型无独立 `typeName`，f1 `name`/f2 `label` 仅靠夹具覆盖，不能宣称已由描述符断言；本地指派故意不发 `assignment_jwt`；字段断言在 `test/native-field-contract.test.cjs` 的 `EXPECTED_FIELDS`/`EXPECTED_REFS`。
