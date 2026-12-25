# 星弦（dsh-xingxian）设计文档

> 版本：0.2.1（设计稿基于 0.2.0；0.2.1 仅兼容声明与发布卫生）· 作者：Lh1314-China · 状态：M1 设计定稿，按 M1–M6 实施
> 一句话：**一双只设软上限的原创之手**——Windows 桌面（UIA/截图/OCR/输入/窗口）、浏览器（CDP）、系统管理面（终端/文件/进程/剪贴板/注册表/服务/通知）、策略与审计、软配额，全部从零编写，体量、能力、性能与 `reference-desktop` 同档。

## 1. 命名与隔离约定

| 项 | 取值 |
|---|---|
| 中文名 | 星弦 |
| npm 包名 / 插件名 | `dsh-xingxian`（不与现有 38 个插件重名） |
| bundle entry id | `mcp-dsh-xingxian` |
| MCP serverName | `xingxian` → DSH 工具名 `mcp__xingxian__<tool>` |
| Host 路由前缀 | `/dsh-xingxian/api/*` |
| 环境变量前缀 | `XX_` |
| 设置命名空间 | `xingxian`（客户端 locale 命名空间 `xingxian`） |
| 数据根 | `XX_DATA_DIR` → `$DSH_HOME/dsh-xingxian` → `%LOCALAPPDATA%\dsh-xingxian`，由 Host 显式下发，MCP / PS1 worker / 浏览器通道读同一份 |
| 控制管道前缀 | `\\.\pipe\dsh-xingxian-<pid>-<rand>` |
| 扩展/native host 名（预留） | `com.dsh.xingxian`（本版浏览器走自有隔离 profile + CDP，不需要扩展） |
| 临时文件/截图目录 | `<data>/shots`、`<data>/spill`、`<data>/audit.jsonl`、`<data>/mode.json`、`<data>/workflows`、`<data>/profiles/browser` |

以上命名全部为本插件自创，不复用 `legacy_`、`legacy-plugin`、`legacy_prefix_*`、`reference-baseline` 等前缀。

## 2. 原创红线与来源

1. 不复制、不改写换皮、不粘贴 `reference-desktop`、`reference-implementation`、`reference-baseline`、`reference-computer-use` 的代码/注释/常量表/测试/资源。只把它们的**文档、行为、接口约定与既有复审报告里的缺陷清单**当规格参考。
2. DSH 插件公开样板（package.json 字段、cordis.patch.yml、`@deepseek-ai/dsh-mcp-client` 桥、ctx 钩子签名）按 DSH 0.2.2 的公开约定编写，不复用其业务实现。
3. 第三方仅用 Windows 自带 .NET Framework / PowerShell / C# 编译器（Add-Type）与 Node 22 内置模块（`node:fs`、`node:child_process`、`node:net`、全局 `WebSocket` 等）；不引入任何 npm 运行时依赖，不引入 GPL/AGPL，不下载模型。
4. `ORIGINALITY.md` 记录原创声明、参考过的文档与阅读范围、与参考实现的差异；`THIRD_PARTY.md` 记录运行时依赖的 Windows 组件与许可。

## 3. 架构

```
┌──────────────────────────── DSH Host (Electron Node 模式) ────────────────────────────┐
│ mcp/dsh-plugin.mjs  (Host 半身)                                                        │
│   ├─ Config/SettingsConfig (schemastery) + settings-schema.mjs / settings.mjs          │
│   ├─ policy.installHostPolicy(ctx): tools/pre-execute(ask/deny) + tools/execute(grant) │
│   ├─ webServer exact 路由: /dsh-xingxian/api/{status,mode,settings,audit,diagnostics}   │
│   ├─ 模式/配额切换只走 UI 路由（回环 Host + x-xx-request:1 + 同源 Origin + 用户手势）   │
│   └─ @deepseek-ai/dsh-mcp-client bridge → 拉起 stdio MCP server (ELECTRON_RUN_AS_NODE) │
└───────────────────────────────────┬────────────────────────────────────────────────────┘
                                    │ MCP JSON-RPC (stdio, NDJSON)
┌───────────────────────────────────▼────────────────────────────────────────────────────┐
│ mcp/server.mjs  (MCP stdio server)                                                     │
│   protocol.mjs (framing/校验) · errors.mjs · catalog.mjs · schema-defs.mjs             │
│   policy.mjs（单一策略引擎 evaluate(op,args,ctx)→allow|ask|deny|log）                 │
│   soft-limits.mjs（三档配额表，全维度接线：步数/墙钟/观察字节/节点/深度/超时/截图宽/  │
│                    输入频率/保留时长/软暂停）                                          │
│   observation-budget.mjs（summary→actionable→cut/spill + tree delta）                 │
│   audit.mjs（JSONL、脱敏、长度截断、WAL/receipt、查询）                                │
│   tools/*（observe/input/window/system/browser/batch/governance 处理器）               │
│   desktop-backend.mjs（常驻 worker 管理：排队、单飞、超时杀+懒重启+release_input 清扫）│
│   browser/*（CDP：隔离 profile 启动、标签、AX 大纲、点击/输入/导航/文本/截图/等待）   │
│   sys/*（terminal/file/process/clipboard/registry/service/notify + 路径守卫/引号）    │
│   workflow/store.mjs（工作流保存/回放）                                                │
└───────┬───────────────────────────────────────────────┬────────────────────────────────┘
        │ stdin/stdout NDJSON（常驻）                    │ 子进程（系统面）
┌───────▼───────────────────────────────┐      ┌────────▼───────────────────────────────┐
│ scripts/xingxian-desktop.ps1          │      │ PowerShell 7 / powershell.exe / reg.exe │
│  Windows PowerShell 5.1 常驻 worker   │      │ taskkill / sc / Start-Process / Toast   │
│  Add-Type 编译 scripts/cs/*.cs(一次)  │      └────────────────────────────────────────┘
│  ├─ XxNative.cs  P/Invoke/DPI/窗口/输入  │
│  ├─ XxUia.cs     UIA 树/Pattern/元素缓存 │
│  ├─ XxCapture.cs 截图/PrintWindow/黑帧/  │
│  │               遮挡/缩放/落盘          │
│  ├─ XxInput.cs   SendInput/PostMessage/  │
│  │               急停线程/按键释放       │
│  └─ (OCR 由 PS1 调 WinRT Windows.Media.Ocr)│
└────────────────────────────────────────┘

client/src/main.js + strings (zh/en) ──scripts/build-client.mjs──▶ mcp/client.js
  设置页 section（状态/模式/配额/工具预设/浏览器/安全）、侧栏只读徽标
```

### 3.1 数据流

1. 模型调用 `mcp__xingxian__click {elementId:"e12"}` → DSH `tools/pre-execute`：Host 用同一套 `policy.evaluate` 判断 `ask/deny`；`ask` 等用户确认；`tools/execute` 铸造一次性 grant 并注入 `exec.arguments.__xxGrant`（仅 Host 可写，工具调用自带则拒绝）。
2. MCP server 校验参数（schema-defs）→ 策略引擎再评估（同一实现）→ 通过 `__xxGrant` 用共享密钥+HMAC 校验（无密钥时退化为本地 grant 账本）→ 软上限检查（只告警/整形/软暂停）→ 处理器。
3. 桌面动作经 `desktop-backend.mjs` 常驻 worker（每请求一行 JSON，响应一行 JSON）；截图落盘后以 image content block + 文本摘要返回。
4. 每个工具调用（成功/失败/耗时/softLimit）追加审计 JSONL（脱敏 + 截断）；有副作用操作先写 WAL 再执行并附回执。
5. 浏览器动作走 `browser/`：懒连接，空闲 120 s 释放，隔离 profile 位于 `<data>/profiles/browser`；连接用户浏览器（远程调试端口）须审批 + 白名单。

## 4. 安全模型（硬闸只留安全底线）

| 硬闸 | 说明 |
|---|---|
| 模式（safe/free）只能用户 UI 切 | 工具 `safety_mode` 只读；POST `/dsh-xingxian/api/mode` 校验回环 Host、`x-xx-request:1`、同源 Origin、JSON 体 ≤4 KiB，并需 `confirm:true`；每次切换写审计。模式文件缺失/损坏 **fail-closed 为 safe** |
| 配额档位只能用户 UI 切 | 工具只读；POST `/dsh-xingxian/api/quota`；写审计（前后值、操作者、时间） |
| 宿主自保护 | 环境注入 `XX_HOST_PID/XX_HOST_UI_PID/XX_HOST_EXE/XX_HOST_PORTS`；拒绝向宿主进程/窗口物理输入（safe 与 free 皆保留"不向 DSH 宿主自身注入"）；拒绝访问宿主端口与云 metadata 地址 |
| 破坏性/外发确认（一次性 grant） | 启动带参数可执行或 `.lnk`、HKLM/HKCR/HKU 注册表写/删、服务启停、系统路径写/删、批量删除、连接用户已登录浏览器、上传文件（浏览器 attach 用户 profile） |
| 输入租约与急停 | worker 内单飞输入锁；Esc + 屏幕角落热区（默认左上角 6×6 px）触发急停，立刻释放已按下键/鼠标并中止后续动作；每次异常重启先 `release_input` 清扫 |
| 审计不可关 | 没有关闭审计的工具/设置；写失败 stderr 告警一次且结果里带 `auditWarning` |
| 路径/命令边界 | UNC、`\\?\`、8.3 短名、指向系统目录的符号链接/junction 一律解析后判定；PowerShell 参数全部经 `psq()`（含 Unicode 引号归一）或 `execFile` argv 传递，`terminal` 是显式 shell 工具（授权即执行） |
| 拒绝清单 | 云 metadata（169.254.169.254 / metadata.google.internal / 100.100.100.200）、DSH 宿主端口、`file:`/`javascript:`/`data:` 导航（file: 需审批）、UNC 路径 |

**软上限（只整形/告警/软停，不拒绝普通调用）**：

| 维度 | standard | relaxed | unlimited（默认） |
|---|---|---|---|
| batch 步数软限（告警线） | 50（40） | 200（160） | 无（仅看门狗） |
| batch 墙钟（ms） | 60000 | 180000 | 无（仅取消/看门狗） |
| 每轮工具调用 | 200 | 1000 | 无（仅审计） |
| 连续接管时长（ms） | 600000 | 3600000 | 无 |
| 观察字节 maxBytes | 65536 | 262144 | 1048576（0=不整形） |
| 截图默认宽度 | 1600 | 2560 | 0（原图） |
| UIA maxNodes / maxDepth | 1000 / 8 | 5000 / 16 | 20000 / 32 |
| 输入频率（次/10s） | 30 | 120 | 无 |
| 截图/大结果保留（ms） | 1800000 | 7200000 | 86400000 |
| 软暂停倍数 | 3× | 3× | 无 |

所有档位都真实接线（`soft-limits.mjs` 的每个字段都有消费点与测试）；超限只产生 `softLimit:{kind,used,limit,action,advice}` 与 `audit.soft_limit`，动作照常完成；观察类按 summary→actionable→cut+spill 整形；频率/时长到 3× 才软暂停（返回 `softPaused:true` 与可继续提示，不硬拒）。

## 5. 工具清单（37 个，含 `tools` 发现入口）

| 分组 | 工具 | 说明 | 只读 | lite |
|---|---|---|---|---|
| 观察 | `health` | 后端/DPI/多屏/模式/配额/OCR/浏览器状态 | ✓ | ✓ |
| 观察 | `snapshot` | 截图 + 有界 UIA 树（summary/full、delta、标注） | ✓ | ✓ |
| 观察 | `accessibility_tree` | 仅 UIA 树（有界/缓存/增量） | ✓ | |
| 观察 | `list_windows` | 顶层窗口枚举（z-order、PID、矩形、最小化） | ✓ | ✓ |
| 观察 | `find` | 按文本/角色/条件查找控件，UIA 稀疏时 OCR 回退 | ✓ | ✓ |
| 观察 | `element_info` | 元素详情（模式、可操作点、遮挡） | ✓ | |
| 观察 | `ocr` | Windows.Media.Ocr（带屏幕物理坐标） | ✓ | ✓ |
| 观察 | `screenshot` | 纯截图（多屏/窗口裁剪/zoom 区域放大） | ✓ | ✓ |
| 观察 | `wait_for` | 等窗口/元素/文本/像素稳定 | ✓ | ✓ |
| 交互 | `click` | elementId 或坐标点击（左/右/中、双击、后台/物理） | | ✓ |
| 交互 | `double_click` | 坐标/元素双击 | | |
| 交互 | `move` | 鼠标移动（可带轨迹步数） | | |
| 交互 | `drag` | 从 from 拖到 to（元素或坐标） | | |
| 交互 | `scroll` | 元素/坐标/全局滚轮（水平/垂直） | | ✓ |
| 交互 | `type_text` | 文本输入（uia-value / sendinput / clipboard / background） | | ✓ |
| 交互 | `keypress` | 组合键、长按、文本序列 | | ✓ |
| 交互 | `focus` | 元素聚焦/窗口激活 | | |
| 交互 | `invoke` | UIA Invoke/Toggle/Select/Expand 模式 | | |
| 交互 | `set_value` | UIA ValuePattern 写值 | | |
| 窗口 | `activate_window` | 激活窗口（标题/进程/句柄） | | |
| 窗口 | `move_window` | 移动/缩放/最大化/最小化/还原 | | |
| 窗口 | `close_window` | 关闭窗口（WM_CLOSE） | | |
| 窗口 | `launch_app` | 启动程序（参数/.lnk 需确认） | | ✓ |
| 系统 | `terminal` | PowerShell/cmd 一次命令（超时 + 进程树终止） | | |
| 系统 | `file` | read/write/append/list/stat/hash/mkdir/copy/move/delete/exists | | |
| 系统 | `process` | list/start/kill/tree | | |
| 系统 | `clipboard` | get/set/clear | | |
| 系统 | `registry` | get/set/delete/list（机器级写需确认） | | |
| 系统 | `service` | query/list/start/stop/restart | | |
| 系统 | `notify` | Windows Toast | | |
| 浏览器 | `browser` | action: status/launch/tabs/open/close/navigate/snapshot/find/click/type/press/text/eval?/screenshot/wait/back/forward/reload | | |
| 组合 | `batch` | 1–N 步顺序执行 + 一次观察；target/expect；工作流 save/run | | ✓ |
| 组合 | `wait` | 毫秒等待 | ✓ | ✓ |
| 治理 | `tools` | list/describe/enable/disable/reset 工具发现开关 | ✓ | ✓ |
| 治理 | `audit` | 查询最近审计（limit/kind） | ✓ | |
| 治理 | `safety_mode` | **只读**当前模式与配额（切换只能 UI） | ✓ | |
| 治理 | `user_guide` | 人工引导：请用户用真鼠标指向/点击目标 | | ✓ |

预设：`full`（全部 37 个）、`lite`（16 个：按表内 ✓lite 列实际计数为准，测试断言一致）、`lazy`（初始仅 `tools`）、`custom`。描述里的数字由 schema 常量生成并测试断言 prose 上限 == schema 上限。

## 6. 目录与文件规划

```
plugins/dsh-xingxian/
  package.json  cordis.patch.yml  LICENSE  DESIGN.md  README.md  README.en.md
  THIRD_PARTY.md  ORIGINALITY.md  CHANGELOG.md
  mcp/
    server.mjs protocol.mjs errors.mjs catalog.mjs schema-defs.mjs
    settings-schema.mjs settings.mjs paths.mjs mode.mjs soft-limits.mjs
    policy.mjs audit.mjs observation-budget.mjs desktop-backend.mjs
    dsh-plugin.mjs client.js(生成物)
    tools/{index,observe,input,window,system,browser-tool,batch,governance}.mjs
    browser/{cdp-client,browser-channel,ax-outline,selectors}.mjs
    sys/{path-guard,ps-quote,terminal,files,process,clipboard,registry,service,notify}.mjs
    workflow/store.mjs
  scripts/
    xingxian-desktop.ps1  build-client.mjs
    cs/{XxNative,XxUia,XxCapture,XxInput}.cs
  client/src/main.js  client/src/strings/{zh,en}.mjs
  test/*.mjs  bench/bench.mjs
```

代码行目标：≥40,000 行（不含 .md/.json/node_modules），模块化拆分、无灌水。

## 7. 测试计划

- 语法：全部 `.mjs/.js` `node --check`；全部 `.ps1` 过 PowerShell Parser；C# 由 `Add-Type` 编译验证。
- 单元：schema/参数校验、策略拒绝（UNC/metadata/宿主端口/危险 scheme/宿主进程）、路径校验（UNC/8.3/junction/`\\?\`）、`psq` Unicode 引号、脱敏与截断、软上限三档全字段、观察整形与 spill、模式 fail-closed、审批 grant 一次性与参数绑定、会话隔离。
- 集成：MCP `initialize`/`tools/list`/`tools/call`（health/list_windows/snapshot/find/ocr/screenshot/wait/audit/safety_mode/tools）、桌面只读安全动作、系统工具（含失败路径）、浏览器隔离 profile 打开 about:blank + 本地 data URL 页面做导航/文本/点击/输入（不访问外网）。
- `--self-test` 与冷/热启动健康检查；`tools/list` 快照测试。
- `bench/bench.mjs`：health/list_windows/snapshot/find/click（空白安全区）/ocr p50/p95。

## 8. 里程碑

- **M1**：DESIGN.md、进度记录、目录、package/cordis/host/server 骨架可 `tools/list`。
- **M2**：桌面引擎（PS1/C# 后端、UIA/截图/OCR/输入/窗口、health/snapshot/list_windows/find）。
- **M3**：全部 MCP 工具 schema + 路由 + batch/tools + 错误处理 + 超时/回收。
- **M4**：浏览器 CDP、系统工具、策略、审计、软上限全接线。
- **M5**：client UI（源码+构建+--check）、设置、i18n、README×2、LICENSE、THIRD_PARTY、ORIGINALITY。
- **M6**：测试、bench、自审修复、给维护者的验收记录、进度“完成”。

## 9. 第三轮扩展设计（2026-12-16）

### 9.1 安全与一致性修正

- **Worker 树/查找**：`scripts/xingxian-desktop.ps1` 的 `[ordered]@{}` 使用 `.Contains()`（PS 5.1 无 `.ContainsKey()`）；真实 UIA `snapshot` / `accessibility_tree` / `find` 在真实 worker 上返回节点/结果。
- **软上限与审批**：`server.mjs` 软上限通知读取 `runtime.settings`；`workflow.run` 展开步骤后进入 policy 评估，审批 grant 绑定展开内容摘要（`buildWorkflowApprovalBinding` + `extraDigest`），执行前复验防 TOCTOU；`safety_mode.release_input` 提供 MCP 急停复位入口。
- **审计锁**：文件锁 `pid+时间戳`、陈旧锁抢占、拿不到锁拒绝写入并告警；`registry.delete` 区分整键/默认值/具名值；`process.kill` 按 pid 名识别 critical 进程。
- **Host 路由**：`PolicyEngine` 传入 `nonceDir`；Host API 写路由要求 loopback/Origin/`x-xx-request`/`confirm` 并写审计。

### 9.2 新增能力模块

| 模块 | 职责与边界 |
| --- | --- |
| `mcp/recording.mjs` | 录制/回放计划：事件上限、频率/时长限制、参数脱敏、回放逐步校验与失败中止 |
| `mcp/experience.mjs` | 自学习经验：确认写入、检索打分、反馈、隔离数据目录 |
| `mcp/backends/vm.mjs` | Hyper-V / WSB / VirtualBox / WinRM 适配器探测与生命周期/执行确认（只调用本机已装工具） |
| `mcp/host-compat.mjs` | WSL、远程会话、多桌面/多显示器能力探测（不修改系统设置） |
| `mcp/browser/{bidi-client,frames,login-profiles,psl,extension,extension-bridge}.mjs` | Firefox BiDi、iframe 枚举/切换、隔离登录配置、公共后缀、扩展管理与 loopback 桥（随机 token、pending 超时、事件转发、native config 写入） |
| `mcp/overlay.mjs` | 任务进度浮窗状态与自检（不干扰用户输入） |
| `mcp/update-check.mjs` | 版本/更新 ready 状态检查（默认不自动下载/安装） |
| `mcp/diagnostics.mjs` | 环境、worker、PS1 解析、OCR/视觉、浏览器通道检查聚合与问题报告 |
| `mcp/sessions.mjs` | 多会话上下文隔离与查询 |
| `mcp/ocr-post.mjs` | OCR 词框合并、行/段归并（可关闭） |

### 9.3 浏览器扩展信任边界（Edge 优先）

- **静态源**：`extension/`（MV3，名称「星弦浏览器桥」），自生成 RSA key 派生固定扩展 ID `imfpbfoondjdpaejgeepilmmkijgjgkn`；`host_permissions=[]`，核心权限限定 `debugger,nativeMessaging,tabs,storage,tabGroups,sidePanel,alarms,activeTab,scripting`，可选权限仅 `bookmarks,history,sessions,topSites,downloads,contextMenus`。
- **授权模型**：`debug-policy.json` 正向白名单（默认 deny，loopback 放行可配，`file://` 需 `allowFileUrls`），禁止 `Browser.*`/`SystemInfo.*`/`Target.*`/`Storage.*` 等危险 CDP 域；每标签 + 同源授权、暂停/恢复/断开/停止、空闲回收；页面文本以固定围栏包裹并中和伪造围栏，防注入模型指令。
- **Native Messaging**：Node 原生宿主 `xingxian-native-host.mjs` 用 4 字节小端帧，首次 `pairSecret` + nonce/HMAC-SHA256 挑战握手，配对后持久 secret 重连；仅 stderr 日志；由 Host `POST /extension/start` 生成 `browser-ext/native-host.json`，Native host 注册表写入脚本 `install-native-host.ps1` 仅供用户手动执行。
- **Host 桥**：`ExtensionBridge` 只绑定 loopback，随机 token，行 JSON 协议 `register/response/event/ping`；`/extension/command` 写动作要求 `confirm=true` 并审计。未连接扩展时保留既有隔离 profile CDP 与 `attachUser` 回退。维护者接手修复 P1-F1/F2：MCP 子进程读取 `XX_APPROVAL_SECRET` 验签，并经 `mcp/browser/extension-proxy.mjs` 走 Host 回环 `/extension/command` 转发（body 上限 256KiB）；个人回放 approval 的 `binding.tabKey` 必须等于真实 `tabId`，Host 与扩展双端校验；P2-F7：代理 `connected()` 为 async，`browser-tool` 的 `extension_workflow_status` 与 `BROWSER_NOT_ATTACHED` 预检均 `await`。
- **更新/分组/空闲**：popup 更新卡片走 `chrome.runtime.requestUpdateCheck` + `onUpdateAvailable`（不自动升级，可在发现新版后手动重载）；侧栏/接口支持标签分组参数归一与已授权标签归组；录制在空闲、标签关闭、跨源、断开、撤销授权、停止或原生桥断开时自动停录并落盘（`stopReason` 标注原因），alarms 同时负责调试标签空闲回收与录制空闲停录。
- **商店材料**：`extension/store/edge/` 下 listing/privacy/data-usage/permissions/submission-checklist 与脚本自绘示意图；`scripts/build-extension.mjs` 产出 `extension/dist/xingxian-edge-0.2.0.zip`（26 文件，219,344 字节，未发布）。本轮不注册、不提交、不发布；Chrome Web Store 暂不上。

### 9.4 验收门

- 全量测试 `node test/run-all.mjs --quiet`：迭代四 0.2.0 + 外部复审 第四轮收尾实测 **22 文件 253 用例全 PASS**（含真实 worker 长跑/崩溃重启、隔离 CDP、真实 Edge 无头加载扩展与页内红 REC 浮层、真实临时 DSH_HOST 加载、受控 WPF Slider UIA range 点验、worker 树缓存 TTL/写失效/关窗失效真链路）。
- 全量 bench `node bench/bench.mjs`：20 项核心基准 + 12 项 E2E（52 条断言全部 ok）；E2E 每条断言显式 `ok`，失败打印 `FAIL` 并非零退出。
- 体量：继续向 40,000 行推进，但以真实能力/测试/文档为准，禁止灌水/复制/空壳；当前实测与差距以进度记录/验收记录为准。

## 10. 迭代四 0.2.0 设计增量（2026-12-16）

### 10.1 性能设计

- 同机性能对照 `bench/compare-reference.mjs` 以本地只读参考 `plugins/reference-implementation`（reference-desktop 0.6.10 基线）为对象：公平口径（同一 WPF 窗口 hwnd、同 maxNodes=40/maxDepth=6/同查询/同区域、星弦 `refresh:true` 绕过 600ms 树缓存、双方公开 MCP stdio + new-tab 同页、双方首个 worker 预热编译缓存；桌面 7、浏览器 5、启动 5 样本）；门槛要求代表项 ≥6/10 p50 ≤ 参考×0.8、无一项 >×1.5、worker/browser 启动不慢于参考、几何均值/总耗时 <1。实测 full PASS（9/10 达标、无 >1.5、启动 0.711/0.442、几何均值 0.473、总耗时比 0.496、桌面等价 nodes 40/40、find 2/2、截图 1538×1629、OCR 31/31）；报告每项输出 p50/p95/σ/variance/cv 与冷/热。
- 热路径优化：worker 启动拆离动作定义与 C# 编译缓存；UIA CacheRequest/批量属性；pid→进程名缓存（1s TTL + 进程创建时间双校验防 pid 复用）；OCR 懒加载+缓存+热引擎；树缓存 600ms + 前台窗口/句柄校验 + 写动作/refresh 清缓存；`browser.close({tabId})` 走 `Page.close` 仅关标签页（不再误关整个浏览器）、`_resolveTab` 本地热路径免 `Target.getTargets`、`find` 专用页面遍历脚本不复用 snapshot 树；浏览器真实 pid 查询与 DevToolsActivePort 快速轮询；CDP onError 统一 finishClose。

### 10.2 扩展 0.1.2/0.1.3 安全边界

- `extension/src/demo.mjs` 为录制单独授权（不与其他授权共用），录中写围栏正向白名单拦截 AI 命令；stop-first 顺序；60s 空闲断连豁免 + 15min 硬上限；敏感字段人工停步且不保存原始值。
- `extension/src/workflow-ext.mjs` + `extension/page/dsh-demo*.js` 提供静态页内原语（零 eval/动态脚本）与 `documentVersion` 防 TOCTOU；个人回放宿主 HMAC 确认不可跳过，绑定 7 字段与 digest，10 分钟 TTL、`confirmedBy` 仅 user/host-ui；旧扩展返回 `WORKFLOW_EXTENSION_UPDATE_REQUIRED`。
- Host 写路由（`/update-check`、`/overlay/*`、`/sessions`、`/experience/feedback`、`/extension/start|stop|command`、`/workflow/extension-replay/confirm` 等）统一 `confirm=true` 与审计；`/update-check` 仅在显式 POST 时访问 npm registry，不后台轮询、不自动安装或重启，离线返回错误不阻塞本地功能。

### 10.3 验收口径

- 全量测试 `node test/run-all.mjs --quiet`：22 个测试文件 / 253 用例（含真实 worker 长跑/崩溃重启/浏览器断线/UIA 实机点验/真实 Edge 加载/真实 DSH 临时宿主/树缓存真链路）。
- 未真实验证：Hyper-V/WSB/VirtualBox/WinRM 未安装对应组件（保留真实命令构造/mock 与诚实报错）；真实 Firefox BiDi 未启动（协议级 fake client）；Edge 商店账号与提交由维护者人工完成。

### 10.4 迭代四收尾（外部复审 第四轮复审 P1-R4/P2，2026-12-16）

- **P1-R4-1**：`browser` `launch` + `loginDomain` 真接线：`LoginProfileStore` 白名单校验后 `persist:true` 取 `profileDir` 传 `launch`，白名单外抛 `XX_POLICY_DENIED`；`test-round4-fixes` 真调用断言。
- **P1-R4-2**：浏览器高风险动作不再默认 allow：`bidi_eval`/`frame_eval` 空或 >4000 字符 deny、否则 ask；`bidi_navigate` 仅 http/https 且非白名单 ask、`file:`/`javascript:` deny；`bidi_start`/`extension_workflow_replay`/扩展集成写动作 ask；真 MCP server 验证无 grant `XX_APPROVAL_REQUIRED`、带 grant 到达 handler/工具层签批闸门。
- **P1-R4-3**：`signReplayApproval` 生产调用方为 Host `POST /workflow/extension-replay/confirm`（写路由 confirm + `approvalSecret` 检查 + `prepareHostExtensionReplayBinding` + 审计 `extension-workflow-replay-confirm`）；`test-host-ext` 端到端「无鉴权 403 → 缺 confirm 400 → 确认签发 `confirmationDigest` → 无 approval 拒 → 篡改拒 → 宿主 approval 回放成功」。
- **P1-R4-4**：公平基准与文档如实化：`bench/compare-reference.mjs` 同 hwnd/同 maxNodes/同查询/同区域、星弦 `refresh:true` 绕过缓存、双方公开 MCP stdio + new-tab 同本地 HTTP 页、双方预热门槛、桌面 7/浏览器 5/启动 5、输出中位数+σ/cv+冷热、桌面等价检查（nodes 40/40、find 2/2、截图 1538×1629、OCR 31/31）；旧 full2 数据全部由新 fair 结果替换。
- **P2**：树缓存 600ms + 前台窗口/句柄校验 + 写动作 finally 清缓存 + `find refresh`；`ProcessNameCache` 1s TTL + 进程创建时间双校验；页内固定红 `● REC` 浮层（Edge 真加载断言计算样式/移除）；bench `find` 校验结构/上限；README/README.en 注明 `/update-check` 外网说明（显式 confirm POST、不后台轮询、不自动装）；`test-round4-fixes` 的 P1-R3-4 改为真跑过滤 `test-pipeline`；额外修复 `BrowserChannel.close` 重复方法覆盖导致 `browser close({tabId})` 误关整个浏览器的问题，`Page.close` + 本地热路径 + 专用 `find` 脚本使公平基准全部达标。
