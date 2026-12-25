# 星弦 · dsh-xingxian

原创的 DSH 电脑操控插件：通过 MCP stdio 服务器向 DSH 暴露桌面观察、鼠标/键盘输入、窗口/系统管理、文件/终端/剪贴板/注册表/服务、浏览器 CDP 操控与批量工作流能力，并在 Host 侧提供策略闸门、审批 grant、软上限、审计与设置页面。

- 中文名：星弦
- 包名：`dsh-xingxian`
- MCP serverName：`xingxian`（工具前缀 `mcp__xingxian__`）
- 路由前缀：`/dsh-xingxian/api`
- 环境变量前缀：`XX_`
- 设置命名空间：`xingxian`
- 平台：Windows 10/11 x64（Node.js ≥ 22，Windows PowerShell 5.1 可编译 .NET Framework C#）

## 安装

- **一键包（Windows，适合不熟悉命令行）**：从 [Releases](https://github.com/Lh1314-China/dsh-xingxian/releases) 下载 `dsh-xingxian-<version>-oneclick.zip`，解压后双击 `install.cmd`；可先运行 `.\install.ps1 -DryRun` 只看计划（零改动）。
- **DSH CLI / npm**：`dsh plugin --profile desktop add dsh-xingxian@latest`，装完重启 DSH。
- **手动加载浏览器扩展**：见下方「扩展手动加载」；需要 Edge 开发者模式，不自动注册/提交商店。

**兼容性**：以 `package.json` 为准；当前要求 Node.js ≥ 22、`@deepseek-ai/dsh-mcp-client >=0.1.0 <0.5.0`（覆盖 DSH 0.2.x / 0.3.x / 0.4.0-alpha.1），Windows 10/11 x64。0.4.0-alpha.1 已在隔离 web profile 中验证（37 个工具注册，health / list_windows 通过）。

## 能力一览（37 个工具）

| 分组 | 工具 |
| --- | --- |
| 观察 | `health`、`snapshot`、`accessibility_tree`、`list_windows`、`find`、`element_info`、`ocr`、`screenshot`、`wait_for` |
| 输入 | `click`、`double_click`、`move`、`drag`、`scroll`、`type_text`、`keypress`、`focus`、`invoke`、`set_value` |
| 窗口 | `activate_window`、`move_window`、`close_window` |
| 系统 | `launch_app`、`terminal`、`file`、`process`、`clipboard`、`registry`、`service`、`notify` |
| 浏览器 | `browser`（隔离 profile 的 CDP 通道，含标签页/导航/快照/点击/输入/等待/截图） |
| 治理与组合 | `batch`、`wait`、`tools`、`audit`、`safety_mode`、`user_guide` |

工具预设：`full`（全部）、`lite`（16 个常用工具）、`lazy`（仅 `tools` 入口）、`custom`（自选列表）。工具模式：`full` / `observe` / `custom`。

## 第三轮新增广度能力（2026-12-16）

37 个 MCP 工具面保持不变；新增能力通过工具动作、Host 路由、扩展桥与后端适配提供：

| 能力 | 实现落点 | 说明 |
| --- | --- | --- |
| 录制/回放 | `mcp/recording.mjs`、`batch`、扩展 `extension/src/recording.mjs` | 录制时间线、参数脱敏、频率/时长/事件上限，回放逐步校验与失败中止 |
| 自学习/经验 | `mcp/experience.mjs`、`/experience` | 经验确认后落盘、关键词检索、有用/无用反馈 |
| VM/远程/多桌面 | `mcp/backends/vm.mjs`、`mcp/host-compat.mjs`、`/vm`、`/host-compat` | Hyper-V / Windows Sandbox / VirtualBox / WinRM 适配与生命周期确认；WSL/远程会话/多桌面探测 |
| 浏览器增强 | `mcp/browser/{bidi-client,frames,login-profiles,psl,extension,extension-bridge}.mjs` | Firefox BiDi、iframe 切换、隔离登录配置清理、公共后缀表、扩展管理与 loopback 桥；保留隔离 profile CDP 与 `attachUser` 回退 |
| 浏览器扩展（Edge 优先） | `extension/`、`scripts/build-extension.mjs`、Host `/extension/*` | 自建 MV3「星弦浏览器桥」：逐标签+同源授权/暂停/断开、`chrome.debugger` CDP 动作、标签分组（侧栏按钮+接口）、下载回报、侧栏资料库（标签/书签/历史/最近关闭/常用站点/下载）、录制/回放（时长/事件/频率上限+空闲/关页/跨源/断开自动停录）、防注入围栏、Native Messaging HMAC 挑战握手、popup 状态/授权/检查更新/重载；录制时页内固定红 `● REC` 浮层 + 标签 REC 徽标 + popup REC pill；Edge 商店材料与 ZIP 本地备齐（26 文件），**未注册 Native host、未提交商店、Chrome Web Store 暂不上** |
| 浮窗/进度 | `mcp/overlay.mjs`、`/overlay` | 任务进度浮窗状态与自检 |
| 更新检查 | `mcp/update-check.mjs`、`/update-ready` | 版本与更新 ready 状态，客户端显示 Banner |
| 诊断/视觉/浏览器检查 | `mcp/diagnostics.mjs`、`/diagnostics`、`/vision-check`、`/browser-check`、`/problem-report` | 环境/worker/PS1 解析/OCR/浏览器检查聚合与问题报告 |
| 多 session | `mcp/sessions.mjs`、`/sessions` | 多会话隔离上下文查询 |
| UIA 扩展模式 / OCR 后处理 | `scripts/cs/XxUia.cs`、`mcp/ocr-post.mjs` | `range`/`set_range`（RangeValue 钳位回读）、`scroll_item`/`scroll_into_view`；OCR 词框合并与行/段归并 |

扩展手动加载（开发者模式）：Edge 打开 `edge://extensions` → 开启开发者模式 → “加载解压缩的扩展” 选择 `extension/`；Native Messaging 注册需用户手动运行 `extension/native-host/install-native-host.ps1`（数据根默认按 Host 同一顺序解析 XX_DATA_DIR→DSH_HOME→LOCALAPPDATA，也可 `-DataRoot` 指定；本轮未执行，未写注册表）。扩展与 Host 桥接流程：Host `POST /extension/start` 生成 `browser-ext/native-host.json` 并启动本机 loopback bridge → Edge 扩展 popup 连接；商店材料位于 `extension/store/edge/`。

## 目录结构

```
dsh-xingxian/
├─ DESIGN.md                 设计稿（威胁模型、架构、策略、软上限、工具清单）
├─ package.json              DSH 插件与 npm 元数据（无运行时 npm 依赖）
├─ cordis.patch.yml          DSH 插件补丁入口
├─ mcp/
│  ├─ dsh-plugin.mjs         Host 入口：设置命名空间、MCP 桥、审批钩子、API 路由
│  ├─ server.mjs             MCP stdio 服务器（NDJSON 握手、tools/list、tools/call）
│  ├─ client.js              设置页面构建产物（由 scripts/build-client.mjs 生成）
│  ├─ errors.mjs / protocol.mjs / paths.mjs / mode.mjs / catalog.mjs
│  ├─ schema-defs.mjs / settings-schema.mjs / settings.mjs
│  ├─ policy.mjs             统一策略引擎（硬闸 + 一次性 grant）
│  ├─ audit.mjs              脱敏 JSONL 审计 + WAL + 查询/裁剪/摘要
│  ├─ soft-limits.mjs        三档软配额（standard / relaxed / unlimited）
│  ├─ observation-budget.mjs 观察预算整形
│  ├─ desktop-backend.mjs    常驻桌面 worker 客户端（单飞、超时、崩溃恢复）
│  ├─ sys/                   路径守卫、PowerShell 转义、文件、终端、进程、剪贴板、注册表、服务、通知
│  ├─ browser/               CDP 客户端、选择器脚本、页面大纲、浏览器通道、BiDi、iframe、登录配置、PSL、扩展管理与扩展桥
│  ├─ backends/              VM/远程后端适配（Hyper-V / WSB / VirtualBox / WinRM）
│  ├─ recording.mjs / experience.mjs / overlay.mjs / update-check.mjs / diagnostics.mjs / sessions.mjs / host-compat.mjs / ocr-post.mjs
│  ├─ workflow/              工作流存储
│  └─ tools/                 各工具处理器与分发
├─ extension/                自建 Edge 浏览器扩展（MV3 源、src 模块、popup/sidepanel、native-host、store/edge 本地材料、dist ZIP）
├─ scripts/
│  ├─ xingxian-desktop.ps1   Windows 桌面引擎（Win32 + UIA + OCR + 截图 + 输入注入）
│  ├─ cs/                    C# 源码（XxNative / XxUia / XxCapture / XxInput）
│  ├─ build-client.mjs       设置页构建（无打包器，生成 mcp/client.js）
│  └─ build-extension.mjs    扩展图标/示意图/校验/无依赖 ZIP 打包
├─ client/src/               设置页前端（React.createElement，无 JSX）
├─ test/                     单元/集成测试（node:test 风格自建 runner）
└─ bench/bench.mjs           性能基准脚本
```

## 快速验证

```powershell
# 1) 自检（含桌面 worker health）
node mcp/server.mjs --self-test

# 2) 列出工具
node mcp/server.mjs --list-tools

# 3) 全量测试
node test/run-all.mjs

# 4) 重建设置页产物并校验
node scripts/build-client.mjs --check

# 5) 性能基准
node bench/bench.mjs
```

MCP stdio 冒烟：`node mcp/server.mjs`，向其 stdin 写入一行 JSON-RPC 请求（例如 `initialize`、`tools/list`、`tools/call`），每行读取一行 JSON 响应。

## 数据目录

优先级：

1. `XX_DATA_DIR`
2. `%DSH_HOME%\dsh-xingxian`
3. `%LOCALAPPDATA%\dsh-xingxian`
4. `~/.dsh/dsh-xingxian`

文件：`mode.json`、`quota.json`、`settings.json`、`audit.jsonl`、`audit-wal.jsonl`、`shots/`、`spill/`、`workflows/`、`profiles/browser/`、`runtime/`、`logs/`、`locks/`、`grant-ledger.json`。

## 安全模型（要点）

- **安全模式 fail-closed**：模式文件缺失/损坏/未知值都退回 `safe`；`safe` 下写操作需用户确认，`free` 仅放宽可逆写操作，硬闸（系统/宿主/危险 scheme/云 metadata）在任何模式都生效。
- **统一策略引擎**：每次工具调用先过 `evaluatePolicy`（deny / ask / allow）；`ask` 经 Host 审批后生成绑定工具、参数摘要、一次性且 90 秒过期的 grant（HMAC 或本地账本）。
- **宿主保护**：拒绝终止 DSH 宿主进程/自身进程/关键系统进程，拒绝访问宿主 Web 端口与云 metadata，终端命令不能指向宿主。
- **路径守卫**：拒绝 UNC、`\\?\`/`\\.\`、保留设备名、尾随点/空格、未解析 8.3 短名，以及解析后落入系统目录的符号链接/junction。
- **路径/命令注入防护**：PowerShell 参数走 `psq()`（Unicode 引号归一、单引号翻倍、控制字符剥离）或 `execFile` argv；浏览器脚本不直接拼接用户文本，改用 base64/JSON 字面量。
- **脱敏审计**：所有调用记录经关键字段脱敏与截断；有副作用操作先写 WAL 回执，失败不阻塞但记录一次告警。
- **软上限**：`standard`/`relaxed`/`unlimited` 三档只做软约束（告警、降速、软暂停、预算钳制），不替代硬闸；`quota.json` 可热刷新。

## 设置页面

Host 通过 `/dsh-xingxian/api` 提供：

- `GET /status`、`/settings`、`/audit`、`/diagnostics`、`/update-ready`、`/extension/status`、`/extension/native-manifest`、`/overlay`、`/sessions`、`/experience`、`/host-compat`、`/browser-check`、`/vision-check`、`/problem-report`（`/update-check` 仅在显式 POST 且 `confirm=true` 时访问 npm registry；不后台轮询、不自动安装或重启，离线返回错误不影响本地功能）
- `POST /mode`（仅 `safe`/`free`，用户 UI 发起）
- `POST /quota`（`standard`/`relaxed`/`unlimited`）
- `POST /settings`（patch，`quotaProfile` 被剥离）
- `POST /resume`、`/update-check`、`/overlay/*`、`/sessions`、`/experience/config|feedback`、`/extension/start|stop|command` 等写操作需要 `confirm: true` 与审计；只读 POST 查询（`/experience/search`、`/vm/detect|list`）不需要 confirm

所有路由校验 loopback 来源、Host 头、`Sec-Fetch-Site`、`Origin`；写路由额外要求 `x-xx-request: 1` 与 `application/json`。

**外部复审 第四轮收尾**：`browser` `launch` 的 `loginDomain` 真接线（白名单校验后传持久 `profileDir`）；`bidi_eval`/`frame_eval`/`bidi_navigate`/`extension_workflow_replay`/扩展集成写动作按风险 `ask/deny`（`file:`/`javascript:` 等硬拒）；Host 新增 `POST /workflow/extension-replay/confirm` 真签发个人回放确认（`signReplayApproval` 生产调用方 + 端到端「未确认拒→确认签→拒绝篡改→回放成功」）；P2 树缓存 600ms + 前台窗口/句柄校验 + 写动作清缓存、进程名缓存按创建时间双校验（1s TTL）、`find` 输出结构与上限校验、页内红 `● REC` 浮层（真实 Edge 计算样式断言）、`browser.close({tabId})` 仅关闭标签页而不再误关整个浏览器（独立 `find` 页面遍历，不复用 snapshot 树缓存）。

**维护者接手修复（2026-12-16 晚，P1-F1/F2）**：`mcp/server.mjs` `buildRuntime` 接 `XX_APPROVAL_SECRET`，并经 `mcp/browser/extension-proxy.mjs` 通过 Host 回环 HTTP `/extension/command` 转发扩展命令（Host 对该路由 body 上限放宽到 256KiB）；个人回放 approval 的 `binding.tabKey` 必须等于真实 `tabId`，Host `browser-tool.mjs` 与扩展 `extension/sw.js` 双端硬校验（`WORKFLOW_REPLAY_BINDING_MISMATCH`）；新增 `test-extension-replay-wiring.mjs`（2 用例：真实 `buildRuntime`+server 管线的 F1 接线/回放转发；tabKey 不一致拒绝且不触达扩展）。P2-F7：扩展桥代理的 `connected()` 是 async，`browser-tool` 两处判断改为 `await`（状态不再恒为 true、断桥预检真实生效）；同文件 F2 用例补 `async connected()=false → XX_BROWSER_NOT_ATTACHED` 断言。**P2-F1**：个人回放 approval 改为单次使用——`consumeReplayApproval` 以 `confirmationDigest` 为键在 `locks/replay-approvals` 下 O_EXCL 原子占位（跨进程/重启），签名同时覆盖 `confirmedAt/confirmedBy/随机 nonce`（同一 binding 每次确认得新 digest）；扩展 `sw.js` 同步做内存级单次校验，复用返回 `WORKFLOW_REPLAY_APPROVAL_USED`。另修两处真机阻塞：Host `paths.browserExtDir` 由 `browser-extensions` 对齐为 `browser-ext`（与 Native host/安装脚本一致）；`install-native-host.ps1` 改用无 BOM UTF-8 写 manifest/config（PS5.1 `Set-Content -Encoding utf8` 会带 BOM 且按 ANSI 读模板导致中文乱码）。真实 Edge+Native host 回放：`test/manual-edge-native-e2e.mjs`（临时 HKCU 注册、结束恢复、临时 Edge profile+本地登录页）**已通过**——真实 Edge（临时 profile）+ 真实 Native host + ExtensionBridge + MCP 回放点中本地已登录页按钮（steps=1、clickHits=1），同一 approval 第二次复用被 `WORKFLOW_REPLAY_APPROVAL_USED` 拒绝且不触达扩展/页面。过程中又修：**P1-A** `install-native-host.ps1` 在 PS5.1 无 token 分支用 .NET Core 专有 API 报 MethodNotFound（改用 `RandomNumberGenerator.Create()/GetBytes`）；**P1-B** `sw.js` `bootstrap()` 可重入导致双 `ExtensionHandshake`、`connectNative()` 早于 handshake、`HostHandshake` 在 hello 阶段提前持久化未验证 pairSecret 污染已配对状态（已加 bootstrap 单例、connectNative 等初始化、仅 proof 成功后才持久化，并补测试）。

全部测试（**22 文件 / 253 用例**）通过；`bench/bench.mjs` full 20 项核心 + 12 项 E2E（**52 条断言全部 ok**）；`bench/compare-reference.mjs` full 公平同机对照（同一受控 WPF 窗口 `hwnd`、同 `maxNodes=40/maxDepth=6`/同查询 `BenchFindTarget`/同区域、星弦 `refresh:true` 显式绕过 600ms 树缓存、双方公开 MCP stdio 且 `new-tab` 打开同一本地 HTTP 页、双方首个 worker 预热磁盘 C# 编译缓存；样本桌面 7 / 浏览器 5 / 启动 5，输出 p50/p95/σ/cv 与冷热；对等性断言 nodes 40/40、find 2/2、截图 1538×1629 一致、OCR 31/31）门槛 **PASS**（安静复跑）：代表项 **9/10** p50 ≤ 参考×0.8（`browser find`≈1.03 为 OK≤1.0）；多轮实测代表项 **9–10/10**，启动 worker 0.67–0.71 / browser 0.44–0.75、几何均值 0.41–0.47、总耗时比 0.45–0.58；`browser find` 在 0.94–1.15× 间波动，**一次与 外部复审/测试并行重负载时曾出现 1.525×（15.1ms vs 9.9ms）触发“无一项 > 参考×1.5”门槛 FAIL**，安静复跑恢复 PASS——数字随样本/负载浮动，**以当次 `--out=%TEMP%\xx-compare-fair.json` 输出为准**，不写死单次值；运行 `node bench/compare-reference.mjs --out=%TEMP%\xx-compare-fair.json`。扩展能力对照与 Edge 手动提交步骤见 `extension/README.md` 与 `extension/store/edge/submission-checklist.md`；内部验收记录不随包分发。

客户端源码在 `client/src/`，构建产物 `mcp/client.js` 由 `node scripts/build-client.mjs` 生成；支持中文/英文文案切换与六个页签（状态、安全与配额、工具、设置、审计、诊断）。

## 原创与许可

- 本项目为原创实现，未复制/换皮参考插件源码或资源；详见 `ORIGINALITY.md`。
- 第三方组件与许可见 `THIRD_PARTY.md`；项目自身许可见 `LICENSE`。
- 版本变化见 `CHANGELOG.md`。