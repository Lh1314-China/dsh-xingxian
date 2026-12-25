# 变更记录（CHANGELOG）

## 0.2.1 — DSH 0.4 兼容（2026-12-26）

- **DSH 0.4.0-alpha.1 兼容**：`@deepseek-ai/dsh-mcp-client` peer 范围由 `>=0.1.0 <0.3.0` 放宽为 `>=0.1.0 <0.5.0`（此前 0.4 alpha 会在加载阶段以 peer 不匹配跳过整个 bundle）。
- **验证**：在隔离的 DSH 0.4.0-alpha.1 测试 profile 中（无版本豁免）MCP server 正常启动并注册 37 个 `mcp__xingxian__*` 工具；`health`、`list_windows` 只读调用通过。
- **发布卫生**：兼容声明与包版本更新；客户端 bundle 同步重建；npm 包排除 `test/` 与 `bench/`；公开文档中的个人称呼与本机路径清理为中性表述；新增 `oneclick.config.json` 生成一键安装包。
- **说明**：未改桌面操控/浏览器/策略/审计行为。

## 0.2.0 — 迭代四（2026-12-16，未发布）

本轮目标：性能强于本地只读参考 `plugins/reference-implementation`（reference-desktop 0.6.10 基线）、补齐扩展 0.1.2 能力并对齐 0.1.3、修完 外部复审 第三轮遗留 P1/P2、补齐真实验证与长跑测试；只改 `plugins/dsh-xingxian` 与本地验证记录，不发布、不推送、不装 desktop profile、不改 reference-baseline、不写 HKCU、不注册/提交商店（Edge 优先、Chrome 暂不上）。

### 迭代四收尾（外部复审 第四轮复审 P1-R4/P2，2026-12-16）

- **P1-R4-1**：`mcp/tools/browser-tool.mjs` `launch`+`loginDomain` 真接线 `LoginProfileStore`（白名单校验、持久 profileDir；白名单外 `XX_POLICY_DENIED`）；`test-round4-fixes` 真调用测试。
- **P1-R4-2**：`mcp/policy.mjs` 高风险浏览器动作改为 ask/deny：`bidi_eval`/`frame_eval`（空或 >4000 字符 deny，否则 ask）、`bidi_navigate`（仅 http/https、非白名单 ask、`file:`/`javascript:` deny）、`bidi_start`/`extension_workflow_replay`/扩展集成写动作 ask；真 MCP server 测试无 grant `XX_APPROVAL_REQUIRED`、带 grant 进 handler/回放签批闸门。
- **P1-R4-3**：`mcp/dsh-plugin.mjs` 新增 `POST /workflow/extension-replay/confirm`（写路由 confirm + approvalSecret + `prepareHostExtensionReplayBinding` + `signReplayApproval` + 审计 `extension-workflow-replay-confirm`）；`test-host-ext` 端到端「未确认拒→确认签→篡改拒→回放成功」。
- **P1-R4-4**：`bench/compare-reference.mjs` 公平重写：同一受控 WPF 窗口 hwnd、同 `maxNodes=40/maxDepth=6`/同查询 `BenchFindTarget`/同区域；星弦 `refresh:true` 绕过 600ms 树缓存；双方公开 MCP stdio + `new-tab` 打开同一本地 HTTP 页；双方首个 worker 预热编译缓存；样本桌面 7 / 浏览器 5 / 启动 5，报 p50/p95/σ/cv 与冷热；桌面等价断言 nodes 40/40、find 2/2、截图 1538×1629、OCR 31/31。full 实测 PASS：代表项 **9/10** ≤ 参考×0.8、无一项 >×1.5、worker/browser 启动 0.711/0.442、几何均值 0.473、总耗时比 0.496（3624.2ms/7312.0ms）、失败 0。README/README.en/DESIGN/验收记录/进度已用新结果替换旧 full2 数字。
- **P2**：桌面树缓存 TTL 600ms + 前台窗口/窗口句柄校验 + refresh/写动作清缓存；`ProcessNameCache` 1s TTL + 进程创建时间双校验防 pid 复用；页面内固定红 `● REC` 浮层 `#xx-demo-rec-overlay`（`pointer-events:none`，真实 Edge 加载断言计算样式与停止移除；activeTab 过期时以同包静态脚本经 debugger 兜底）；`find` 基准验证补结构/上限；README 注明 `/update-check` 显式 confirm POST、不后台轮询、不自动安装；`test-round4-fixes` 改为真跑过滤 `test-pipeline`；补充修复 `BrowserChannel.close` 同签名方法覆盖导致 `browser close({tabId})` 误关整个浏览器：拆分为 `closeTab` / `close()`、标签关闭走 `Page.close`、`_resolveTab` 本地热路径、`find` 专用页面遍历脚本不复用 snapshot 树。
- 测试：全量 `node test/run-all.mjs --quiet` **21 文件 / 250 用例全 PASS**（`test-round4-fixes` 9 用例，新增缓存真链路与浏览器关闭回归；`test-extension-load` 真实 Edge 1/1 含页内 REC 浮层）；`bench/bench.mjs` full **52 条 E2E 断言全 ok**；ZIP 重打为 26 文件 216,570 字节。

### 维护者接手修复（外部复审 最终复审 P1-F1/F2，2026-12-16 晚）

- **P1-F1**：`mcp/server.mjs` `buildRuntime` 接 `options.approvalSecret ?? env.XX_APPROVAL_SECRET`；新增 `mcp/browser/extension-proxy.mjs`，MCP 子进程经 Host 回环 HTTP（`XX_HOST_PORT_FILE`/`XX_HOST_PORTS` 发现端口）调用 `/extension/status` 与 `/extension/command`，使 `extension_workflow_replay` 在真实 Runtime 中可用；`mcp/dsh-plugin.mjs` 对 `/extension/command` 的 JSON body 上限放宽到 256KiB（回放工作流/approval 超过 4KiB）。
- **P1-F2**：个人回放 `binding.tabKey` 必须等于真实 `tabId`——Host `mcp/tools/browser-tool.mjs` 在调用扩展桥前校验，扩展 `extension/sw.js` 的 `executeWorkflowReplay` 同步校验，不一致返回 `WORKFLOW_REPLAY_BINDING_MISMATCH`。
- **P2-F7**（外部复审 接手复审发现）：`extension-proxy` 的 `connected()` 是 async，`browser-tool.mjs` 两处仍当同步布尔用 → 修：两处 `await`；`extension_workflow_status.bridgeConnected` 不再恒 true，断桥预检 `XX_BROWSER_NOT_ATTACHED` 生效；`test-extension-replay-wiring` F2 补 `async connected()=false` 断言。
- **P2-F1**（单次 approval，2026-12-16 晚）：`consumeReplayApproval` 以 `confirmationDigest` 为键在 `locks/replay-approvals` 下 O_EXCL 原子占用（跨进程/重启）；`hmacReplayConfirmation` 覆盖 `confirmedAt/confirmedBy/随机 nonce`（同一 binding 每次确认得新 digest，单次使用不锁死后续确认）；每次重放复用被拒为 `WORKFLOW_REPLAY_APPROVAL_USED` 且不触达扩展；扩展 `sw.js` 同步做内存级单次校验。测试新增复用拒绝/新 approval 可再执行断言。
- **真机阻塞修复**：`paths.browserExtDir` 由 `browser-extensions` 对齐为 `browser-ext`（与 native host / install-native-host.ps1 一致）；`install-native-host.ps1` 改用无 BOM UTF-8 写 manifest/config（PS5.1 会带 BOM 且读中文模板乱码），保留 UTF-8 BOM 供 PS5.1 正确解析脚本；`test-extension-load` Windows 清理改用 `taskkill /T /F`（之前只杀主进程导致多批 Edge 子进程残留）。
- **P1-A**（外部复审 发现）：`install-native-host.ps1` 在 Windows PowerShell 5.1 无 token/无 config 分支用 .NET Core API `RandomNumberGenerator.Fill` → MethodNotFound，不写 config/manifest/HKCU；改用 `RandomNumberGenerator.Create()/GetBytes`（PS5.1 实测 exit 0、config/manifest 无 BOM 且中文正常）。
- **P1-B**（外部复审 定位）：`sw.js` `bootstrap()` 可重入（onInstalled + bootAll 并发）创建两个 `ExtensionHandshake` → hello 用 A 的 pairSecret、proof 用 B 的 secret → `HMAC proof mismatch`；`onStartup` 早于 handshake 直接 `connectNative()` 卡“已连接，握手中”；`HostHandshake` 在 hello 阶段就把未验证 pairSecret 持久化 → 下一次连接永久 `EXT_ALREADY_PAIRED`。修：`bootstrapPromise` 单例、`connectNative()` 等初始化、`onStartup` 走 bootstrap、`HostHandshake` 仅 proof 成功后才 `onSecret`、失败清掉未验证 secret；`test-extension` 增加失败配对不持久化测试；`test-extension-demo` 增加篡改 nonce/confirmedAt/confirmedBy 必须签名不匹配断言（关闭 HMAC 测试缺口）。
- **真实 Edge + Native host 回放**：`test/manual-edge-native-e2e.mjs`（临时 HKCU 注册并恢复、临时 Edge profile、本地已登录页、真实 buildRuntime/MCP 回放）**通过**：真实 Edge + 真实 Native host + ExtensionBridge + MCP 回放成功点击本地登录页按钮（steps=1/clickHits=1/commandSeen=1），复用同一 approval 被 `WORKFLOW_REPLAY_APPROVAL_USED` 拒绝且不触达扩展/页面；测试结束 HKCU 键已删除、无残留 Edge 进程。
- **P2-R1**（外部复审 复核发现）：`sw.js` `bootstrap()` 早退条件只判 `state.engine`，在 engine 已赋、handshake 未赋的窄窗口里 `connectNative()` 再次 `bootstrap()` 会立即返回形成微任务死循环；改 `if (state.engine && state.handshake) return;`，外部复审 的 mock-chrome 探针复跑通过（`connectNativeCalls=1 hellos=1 messages=hello`）。
- 全量测试 **22 文件 / 253 用例全 PASS**（另 `test-features` 14/14、`test-extension-demo` 11/11）；`bench/bench.mjs` full 52 条 E2E 断言 ok；`compare-reference` 安静复跑 PASS（代表项 9/10、无 >1.5、启动 0.673/0.709、几何 0.446、总比 0.529；另一轮 10/10；并行重负载下一次 `browser find` 1.525× 触发 >1.5 门 FAIL——已如实写入 README 区间）。代码量 **111 文件 / 33,869 行 / 1,704,881 字节**（Node 口径，排除 `mcp/client.js`/ZIP/文档）；ZIP 重打为 26 文件 **219,344 字节**，SHA256 `9429AADBA1512AC136D734D6D6B97E7C6BB61DEE40C9E1F75B449C14BAD41CD8`。

### 性能与对照

- 注：以下迭代四初版 full2 数据（桌面 5/浏览器 3/启动 3、10/10、0.215、0.409）已被上方收尾公平基准替代，仅作历史记录，不得再作为当前结果引用。

- 新增 `bench/compare-reference.mjs` 同机对照（本地参考 `plugins/reference-implementation` 源码/worker 可运行）：full 模式（桌面 ×5、浏览器 ×3、启动 ×3）全部 14 项有效，失败项 0，门槛判定 **PASS**：代表项 **10/10** p50 ≤ 参考×0.8（要求 ≥6/10）、无一项 > 参考×1.5、worker 启动 0.704 与 browser 启动 0.409（均 ≤1）、几何均值比 **0.215**、总耗时比 **0.409**（星弦 3544.9ms / 参考 8672.7ms）。报告输出每项 p50/p95/**σ**/variance/cv、冷/热（coldMs 与热 p50）与启动多采样（n=3）；`bench/bench.mjs` 删除未用 `measureAsync`，核心/E2E 增加方差/标准差。
- 优化：`scripts/xingxian-desktop.ps1` 热路径拆分懒加载动作到 `xingxian-desktop-actions.ps1`、C# 编译缓存清单；`XxUia.cs` CacheRequest/批量属性/profile；`XxNative.cs` pid→进程名缓存；OCR 懒加载/缓存/热引擎；find 复用树；`browser-channel.mjs` 用 CDP SystemInfo 取真实 browser pid、DevToolsActivePort 轮询提速；cdp-client onError 统一 finishClose。
- `bench/bench.mjs` full E2E 样本数提升（桌面 5、浏览器 3），失败显式 FAIL 且退出码非 0；`compare-reference.mjs` 启动也采 3 次并输出 σ 与冷/热对照。

### 修复（外部复审 第三轮复审 P0/P1/P2）

- **P1-R3-1**：`safety_mode(action="release_input")` 真实 `await` worker，失败记录 `release-input` 失败审计并返回 `XX_SYSTEM_ERROR`，不再假成功/未处理 rejection。
- **P1-R3-2**：VM/远程/多桌面后端去除伪造结果：`describeWindowStation` 真实枚举窗口站/桌面；`wsb` 不再返回 ephemeral-sandbox 假清单；`winrm` 清单/生命周期如实说明不支持；`virtualbox` 使用 `VBoxManage startvm/controlvm` 真命令。
- **P1-R3-3**：UIA `range/set_range/scroll_item/scroll_into_view`、`value/rangeValue` 接入 MCP schema/input/worker；受控 WPF Slider 真实点验通过 `test-round4-uia-live.mjs`。
- **P1-R3-4**：`test/test-pipeline.mjs` 补真实 worker `snapshot/accessibility_tree/find`、真实 MCP `release_input` 审批+复位、真实 server 软上限 `softLimit` + 可注入 `notifyFn`（`notifyOnSoftLimit:false` 不调用）、WAL 写失败注入；`test-policy` 使用真实 `command` `.lnk`；`test-mode` noCache 同 size/mtime 真断言；文档计数与声明同步。
- **P2 批次**：Host 写路由（`/update-check`、`/overlay/*`、`/sessions`、`/experience/feedback`、`/extension/stop`）统一要求 `confirm=true` 并审计，与 README 对齐（client 更新检查请求已同步带 confirm）；native host 安装脚本数据根解析改为与 Host 一致（XX_DATA_DIR→DSH_HOME→LOCALAPPDATA）；`notifyFn` 可注入；`release-input` 审计 kind 修正为 `release-input`；诊断视觉校验拒绝假阳性；数据目录检查只读不写盘；浏览器白名单/登录保持/extension replay/BiDi/会话接线补齐；native host 数据根与 Host 路径说明对齐；README 注明 `/update-check` 仅在显式 POST 时访问 npm registry。

### 上游扩展 0.1.2 能力 + 0.1.3 对齐（自建 key/ID 不变）

- 新增 `extension/src/demo.mjs`：独立单标签录制授权（`recording_demo_allow` / `record-access-allow`，仅 popup/侧栏 `extension-ui` 可授权）；录制期间正向白名单写围栏拦截全部 AI 操作（`RECORDING_INPUT_BLOCKED`）；60 秒空闲断连豁免 + 15 分钟硬上限；跨域/关页/断开/取消先撤权再停录（stop-first）；敏感字段 `manualBarrier=true` 人工停步，只记 `field_N`/长度不落原始输入值。
- 新增 `extension/src/workflow-ext.mjs`：版本门（<0.1.2 或非法版本返回 `WORKFLOW_EXTENSION_UPDATE_REQUIRED`）；个人浏览器工作流回放不可跳过宿主确认闸门（绑定 `personalReplay/browserSource/tabKey/browserKey/connectionId/tabOrigin/digest`，零风险步骤也需确认，拒绝 skip/bypass/auto/nonSkippable=false）；工作流校验（禁任意 JS、同源导航、步骤/选择器上限）、参数物化与 `documentVersion` TOCTOU 校验；敏感字段 `WORKFLOW_MANUAL_BARRIER`。
- 新增静态页内原语 `extension/page/dsh-demo.js`（MAIN world，定义 `window.DSH.recordStart/recordStop/workflowResolveSelector/InspectInput/InspectClick/workflowScrollIntoView/workflowSetSelect`，MutationObserver+token `documentVersion`，零动态 JS/eval）与 `extension/page/dsh-demo-bridge.js`（ISOLATED world 转发）。
- `extension/sw.js`：红色 `REC` 徽标（`#d32f2f` 红底白字）、popup「停止录制」/演示录制卡片、`recording_demo_start/stop/status/workflow`、`workflow_capability`、`workflow_replay_plan/execute`、`recording_replay` 写围栏检查、`cdp.mjs` writeFence 注入；0.1.3 的更新检查/同版本重载入口保留并对齐（`check_update/update_status/reload_extension`，不自动升级）。
- 新增 `mcp/workflow/extension-replay.mjs`：宿主侧个人回放绑定/摘要/HMAC 确认（`signReplayApproval`/`verifyHostExtensionReplay`，10 分钟 TTL、`confirmedBy` 仅 user/host-ui、绑定逐字段匹配、timingSafeEqual、错误码 `WORKFLOW_REPLAY_CONFIRMATION_REQUIRED`/`WORKFLOW_REPLAY_BINDING_MISMATCH`）。
- `mcp/browser/browser-tool.mjs` 新增 `bidi_start/tree/navigate/eval/end`、`extension_workflow_status/plan/replay`、`loginDomain` 白名单持久登录配置接线；`browser-channel.mjs` 支持 profileDir；schema 同步。
- 版本统一 0.2.0：`package.json`、`extension/manifest.json`、`extension/src/protocol.mjs`、`mcp/browser/extension.mjs`、`scripts/xingxian-desktop.ps1`、`mcp/client.js`；重建 `extension/dist/xingxian-edge-0.2.0.zip`（收尾重打后 26 文件 216,570 字节）与 Edge 商店材料（未注册、未提交、未发布、未写 HKCU；Chrome Web Store 暂不上）。

### 测试与真实验证

- 新增 `test/test-extension-demo.mjs`（11 用例）覆盖独立授权/写围栏/stop-first/硬上限/敏感分类/版本门/不可跳过确认/宿主 HMAC/静态原语与 UI 接线。
- 新增 `test/test-round4-fixes.mjs`（初版 6 用例，收尾扩至 9 用例）覆盖 P1-R3-1..4、诊断/接线、P1-R4-1/2、树缓存/ProcessNameCache 真链路与浏览器标签关闭回归。
- 新增 `test/test-round4-resilience.mjs`（4 用例）：真实 worker 1000 次热调用 + 40 路并发复用同进程、真实 worker 被杀后自动重启恢复、真实浏览器进程强杀后断线处理/重拉、40 路审计并发 WAL 一致性。
- 新增 `test/test-round4-uia-live.mjs`（1 用例）：受控临时 WPF Slider 窗口上真实 worker `find + set_range/range` 数值钳位回读。
- `test/test-pipeline.mjs` 扩至 18 用例（真实 server/worker/Host 钩子/软上限 notify/WAL 注入）；真实 Edge 解压加载扩展（popup/侧栏/更新/演示录制 REC UI）；真实临时 DSH 宿主加载；native host 进程/TCP/HMAC。
- 未验证/留待真实环境：Hyper-V / Windows Sandbox / VirtualBox / WinRM 真机后端（本机未安装对应组件，保留 mock/真实命令构造与诚实错误）；真实 Firefox WebDriver BiDi 会话（当前为协议级 fake client + 模块测试）；真实 Edge 商店账号注册与提交（等维护者人工执行）。


本项目遵循简单的日期版本记录；正式版本号见 `package.json`（当前 0.2.1）。

## 补充要求 — 浏览器扩展能力补全（2026-12-16 下午，未发布）

按维护者补充要求（第三轮需求说明 §4 更新）：**浏览器扩展接口/能力全做；只先上 Microsoft Edge 加载项（免费），Chrome Web Store 暂不上；自建 extension key/ID，不沿用上游 key；Edge 商店材料备齐但不注册账号、不提交发布，等维护者；真实 Edge 解压加载验证。**

- 新增 `extension/src/update.mjs`：版本比较、更新状态归一（no_update/update_available/throttled/unsupported/error）、描述与重载提示。
- 新增 `extension/src/tabs.mjs`：标签分组参数归一（显式 tabIds / 已授权标签归组 / 单 tabId、颜色与标题清洗、分组摘要）。
- `extension/sw.js`：`check_update`/`update_status`/`reload_extension`；`chrome.runtime.onUpdateAvailable` 状态与 Native `update-available` 事件；侧栏 UI 的 `tab_group_create`/`tab_group_list`；录制空闲自动停录（`autoStopIfIdle` 接入 `alarms` 空闲巡检）、标签关闭/跨源/断开/撤销授权/停止/原生断开时自动停录落盘并通知；Host `/extension/command` 的 `check_update`/`reload_extension` 纳入 confirm 写门。
- `extension/src/recording.mjs`：新增 `idleStopMs`（默认 180000）、`autoStopIfIdle()`、`stop({reason})` 落盘 `stopReason`，状态输出 `idleMs/idleStopMs`。
- `extension/popup/`：新增“扩展更新”卡片（当前状态、检查更新按钮、发现新版本后重载按钮），真实调用 `chrome.runtime.requestUpdateCheck`，不自动升级。
- `extension/sidepanel/`：新增标签分组卡片（当前标签归入星弦组 / 已授权标签归组 / 刷新分组列表）。
- `extension/manifest.json`：补 `incognito: not_allowed`；`mcp/browser/extension.mjs` 校验新增源文件/可选权限齐全、更新能力清单。
- Edge 商店材料：新增 `extension/store/edge/submission-checklist.md` 与 `extension/README.md`（含对上游能力清单对照、开发加载、测试、人工提交步骤）；`privacy-policy.md`/`data-usage.md` 补充更新检查说明（仅浏览器内置 API，无扩展自联网）；`listing.md` 补充 popup 更新与分组能力。重新打包 `extension/dist/xingxian-edge-0.1.0.zip`（22 文件，123,672 bytes，未发布；已由迭代四 0.2.0 ZIP 取代并移除旧包）。
- 测试：`test-extension.mjs` 新增更新/空闲停录/标签分组/商店材料/原创 key-ID 断言（8/8 PASS）；`test-extension-load.mjs` 真实 Edge 无头加载后点击“检查更新”并查询标签分组（1/1 PASS）；`test-host-ext.mjs` 验证扩展 update/reload 命令需 confirm（1/1 PASS）。全量 17 文件 / 221 用例 PASS。

## 第三轮返工 — 2026-12-16（未发布）

### 修复（对应第二轮 外部复审 NO-GO）

- **P0-N1**：`scripts/xingxian-desktop.ps1` 的 `[ordered]@{}` 不再调用 PS 5.1 不存在的 `.ContainsKey()`，改用 `.Contains()`；真实 worker 的 `snapshot` / `accessibility_tree` / `find` 恢复返回节点与结果。
- **P1-N1**：`mcp/server.mjs` 软上限通知分支引用未定义的 `settings` 改为 `runtime.settings?.notifyOnSoftLimit`。
- **P1-N2**：`process.start` 的 `.lnk` 审批规则改读 `args.command ?? args.path`，与 schema 对齐；`test-policy` 改用真实 `command` 字段。
- **P1-N3**：`registry.delete` 区分整键、默认值 `/ve` 与具名值 `/v`，缺失 name 不再误删整个 key；`test-p2` 覆盖 ExpandString 往返与默认值删除。
- **P1-N4**：`tools/input.mjs` 调整空闲复位顺序并在 `soft-limits` 暴露 `takeoverStartedAt/lastInputAt`；`test-pipeline` 改为真实空闲复位断言；新增 MCP `safety_mode(action="release_input", confirm=true)` 急停复位入口及审批。
- **P1-N5**：审计文件锁超时不再落盘写；陈旧锁按 pid/时间戳抢占清理；`test-p2` 覆盖陈旧锁抢占、活锁拒绝无锁写。
- **P1-N6**：`workflow.run` 审批展开到步骤粒度并绑定展开内容 digest（`buildWorkflowApprovalBinding` + `extraDigest`）；批准后替换 workflow 文件触发 TOCTOU 拒绝；steps 与 workflow.run 同传拒绝。
- **P1-N7**：`safety_mode.release_input` MCP 复位入口接入 policy ask + worker `release_input` + 审计；`tools/input.mjs` 急停错误附复位提示。
- **P2 批次**：
  - `mcp/sys/registry.mjs` 类型归一剥 `REG_` 前缀并识别 `expandsz/multisz`；
  - `wait` 的 `ms:0` 不再被当成缺省 1000ms；
  - `bench/bench.mjs` 不再吞错：E2E 断言 `ok`，失败显式 `FAIL` 且不计入耗时统计、非零退出；
  - `test-pipeline` 去掉弱静态断言，真实走过 server/worker/Host 钩子/审计链路；
  - CDP `onError` 统一 `finishClose` 并失败挂起请求；真实 `Target.targetDestroyed` 清理 tabs 并通过 `Target.setDiscoverTargets` 保证事件到达；
  - `scripts/cs/XxUia.cs` 密码字段脱敏、移除 `IsReadOnly && false` 死表达式、depth 截断保留 `HasChildren`；
  - `process.kill` 按 pid 解析进程名并命中 critical 拒绝（`XX_SELF_PROTECTED`）；
  - Host `PolicyEngine` 传入 `nonceDir`（`locksDir()/grant-nonces`）；
  - `test/run-all.mjs` 输出 `total cases/pass/fail/skip` 合计行；
  - `test-mode` 用真实 mtime 变更验证 `noCache` 开关；
  - `extension/src/cdp.mjs` 截图像素字节计算去除 base64 padding；`extension/src/policy.mjs` `allowFileUrls` 放行；`extension/src/handshake.mjs` 已配对重连初始化修正；`mcp/sys/registry.mjs` 解析鲁棒性修复。

### 广度能力（每项均有真实 handler + 测试 + 文档）

- **录制/回放**：`mcp/recording.mjs`（时间线、参数脱敏、事件上限、时长/频率限制、steps 回放校验与失败中止）接入 `batch` 与 Host；扩展内 `extension/src/recording.mjs` 独立实现录制/回放。
- **自学习/经验**：`mcp/experience.mjs`（经验记录、确认后写入、关键词检索、反馈有用度、数据目录持久化）与 Host 路由。
- **VM/远程/多桌面后端**：`mcp/backends/vm.mjs` 覆盖 Hyper-V / Windows Sandbox / VirtualBox / WinRM 适配与生命周期、执行确认；`mcp/host-compat.mjs` 探测 WSL、远程会话、多桌面/多显示器兼容状态。
- **浏览器能力**：`bidi-client.mjs`（Firefox BiDi 客户端与动作）、`frames.mjs`（iframe 枚举/切换）、`login-profiles.mjs`（隔离登录配置与清理，需审批）、`psl.mjs`（内置公共后缀表+例外）、`extension.mjs` 静态扩展管理、`extension-bridge.mjs` 本地 loopback 桥（随机 token、超时、事件转发、Native host 配置生成）。
- **浏览器扩展（自建完整能力级，优先 Edge）**：`extension/` 静态源（Manifest V3，自生成 RSA key 派生 ID `imfpbfoondjdpaejgeepilmmkijgjgkn`，核心权限 `debugger,nativeMessaging,tabs,storage,tabGroups,sidePanel,alarms,activeTab,scripting`，可选 `bookmarks,history,sessions,topSites,downloads,contextMenus`，`host_permissions=[]`）；含正向白名单 `debug-policy.json`、每标签+同源授权/暂停/断开/停止/空闲回收、`chrome.debugger` 逐标签 CDP 动作、标签分组、下载回报、侧栏资料库、防注入页面文本围栏、Native Messaging HMAC 挑战握手（`native-host/xingxian-native-host.mjs`）、popup/侧栏 UI、Edge 商店本地材料（listing/privacy/data-usage/permissions/自绘示意图）与 `scripts/build-extension.mjs` 无依赖 ZIP（`extension/dist/xingxian-edge-0.1.0.zip`，未发布未提交）。保留原有隔离 profile CDP 与 `attachUser` 回退。Host 新增 `/extension/status`、`/extension/native-manifest`、`/extension/start`、`/extension/stop`、`/extension/command`（写操作需 confirm + 审计）。
- **浮窗/进度/指示器**：`mcp/overlay.mjs`（任务进度浮窗渲染与 selftest）与 `/overlay` 路由。
- **更新检查**：`mcp/update-check.mjs`（本地版本与远端/模拟源检查、ready 状态）与 `/update-ready`；客户端 MainPage 显示更新 Banner。
- **诊断/视觉/浏览器检查**：`mcp/diagnostics.mjs`（环境、worker、PS1 解析、OCR/视觉、浏览器通道检查聚合并入 `/diagnostics`，保留 `checks/diagOk`）与 `/vision-check`、`/browser-check`、`/problem-report`。
- **多 session**：`mcp/sessions.mjs`（多会话隔离上下文与查询接口）与 `/sessions`。
- **UIA 扩展模式 / OCR 后处理**：`XxUia.cs` 新增 `range` / `set_range`（RangeValuePattern 只读拒绝、钳位、回读）与 `scroll_item` / `scroll_into_view`；`mcp/ocr-post.mjs` 接入 `observe` OCR 结果（词框合并、行/段归并、`postProcess:false` 可关）。
- **客户端**：设置/诊断面板新增视觉检查、浏览器检查、更新检查、问题报告、host 兼容按钮；扩展桥路由与状态接口接入 Host。

### 性能、测试与体量

- 新增 `test/test-p2.mjs`（5）、`test/test-features.mjs`（14）、`test/test-host-ext.mjs`（1）、`test/test-extension.mjs`（7）、`test/test-extension-load.mjs`（1，真实 Edge 无头加载扩展）、`test/test-dsh-host-real.mjs`（1，真实临时 DSH_HOME/profile/web 宿主加载，验证 profile 组合、星弦 MCP 启动、设置文件、client 模块加载、Web 鉴权门）。
- 全量测试：**17 文件 / 221 用例 / 0 失败**（`node test/run-all.mjs --quiet`；历史记录，迭代四初版扩至 21 文件 247 用例，收尾后为 21 文件 250 用例）。
- 全量 bench（`node bench/bench.mjs`）：20 项核心基准 + worker/browser 端到端 12 项 p50/p95；E2E 34 项断言全部 ok；失败会显式 `FAIL` 并非零退出。
- `settings-schema.mjs` 再次消除自然同形开头（`validateSetting`）；token 10-gram 自查：`settings-schema.mjs` containment 4.43%（jaccard 2.45%）、`dsh-plugin.mjs` 2.03%（0.89%）、`soft-limits.mjs` 0.03%（0.03%）。
- 代码量复算见验收记录/进度记录；体量目标仍如实报告差距，不灌水。

## 第二轮返工 — 2026-12-16（未发布）

### 修复（对应 外部复审 P0/P1）

- P0-1：`server.mjs` 先剥离 `__xxGrant` 再 `validateArguments`，policy 仍按 cleanArgs 评估并拒绝模型伪造 grant；Host 注入 grant 的真实审批链恢复。
- P0-2：`batch.workflow.run` 展开后的步骤进入 policy 评估；`runNestedTool` 对每个嵌套步骤重新 `evaluatePolicy`（deny 拒，ask 需父审批，嵌套禁 `__xxGrant`/batch）；workflow 保存带 template/digest，模板 saveAs 只保存不执行；`saveAs` 禁止保存展开后的 run。
- P0-3：`DesktopBackend` 区分空闲 reap 与永久 stop；reap 后下次请求懒重启自愈；`idleMs` 读 quotaProvider；修复超时/旧 exit 误计崩溃。
- P1-1：process.kill 去 `cmd.exe` 拼接，改 `execFile('taskkill', ['/IM', safe, '/T','/F'])`；pattern 白名单 + policy 非法字符/通配拒绝；critical/宿主 exe/pid 保护。
- P1-2：browser 规则识别 `attach` 与 `launch+attachUser`：未开开关 deny、空白名单 deny、否则 ask；schema 补 `port/button/count/pressEnter/format/quality/includeData/maxResults/selector/deltaX/deltaY/role` 等字段。
- P1-3：软暂停命中时阻止当前输入；空闲复位接管状态；到期清理；`resumeFile` 信号与 `POST /resume`（requireWrite+4KiB+confirm）；客户端加「继续」按钮；`softPauseTakeoverMinutes` 接入 resolveQuota。
- P1-4：grant nonce 文件系统原子认领（`locksDir()/grant-nonces`），重复/跨进程/重启重放拒绝。
- P1-5：PS1 统一 `Assert-ElementNotHost`；树/查找过滤宿主并统计；动作级 `CheckStop`，急停锁存仅 `release_input` 复位；Esc 仅武装时触发；中键双击常量修正；WinRtAwait 20s 超时。
- P1-6：mode 文案如实；`safeModeDefault` 首次落盘；`/mode` `/quota` `/settings` 统一 4KiB + `confirm:true`（缺 confirm 400、超限 413）；客户端同步。
- P1-7：接线 `terminalShell`、`notify.silent`、`service.timeoutMs`/状态等待、`notifyOnSoftLimit`、`browserIdleMs`、`watchdogPerStepMs`、`softPauseTakeoverMinutes`；`callsPerTurn` 改文档口径 `callsSemantics`。
- P1-8：脱敏规则收敛 `errors.mjs`；`audit` per-file 告警 + 文件锁（append/prune）；`walWarning` 合并进最终 `auditWarning`。
- P1-9：hover 脚本只发 mouseover/mouseenter/mousemove；浏览器参数全透传；删除死 eval 规则；screenshot/scroll/wait 等语义补齐。
- P1-10：去掉 `--remote-allow-origins=*`；`Target.targetDestroyed` 清理 tabs/snapshots；`_pageTargets` 竞态修复；CDP onError/onClose 统一 `finishClose`。

### 原创性与文档

- 结构性独立重写 `mcp/settings-schema.mjs`、`mcp/dsh-plugin.mjs`、`mcp/soft-limits.mjs`（新 19 维三档数值全部不同于基线）；token 10-gram 自查 containment 5.17% / 2.99% / 0.03%。
- `ORIGINALITY.md` 改为如实声明；`THIRD_PARTY.md` 补 optional peer `@deepseek-ai/dsh-mcp-client`、`@deepseek-ai/schemastery`；验收记录与返工进度更新。

### 性能与测试

- 新增 `test/test-pipeline.mjs`（14 场景：真实 server 子进程/Host 钩子/worker/隔离 CDP）；全量 11 文件 191 用例通过；runner 用例统计修正；self-test 临时数据目录 + 真断言。
- bench 增加真实 worker/CDP 端到端 p50/p95；path-guard 短 TTL 缓存（写/删/移动 fresh）热路径 ~114k ops/s；worker Add-Type dll 编译缓存（源 hash+CLR）；`XxUia.FindInStore` generation 过滤 + 节点缓存 + 超时 + 扫描上限 + 单调 seq 消除 ABA；fitObservation O(n²) 去除；readSpill 防逃逸；files/registry 边界修复。
- 代码量复算：60 文件 / 18,862 行 / 888,500 字节（距 40,000 仍差约 21.1k）。

## 0.1.0 — 2026-12-16（开发中，未发布）

### 新增

- 项目骨架与设计稿：`package.json`、`cordis.patch.yml`、`LICENSE`、`DESIGN.md`。
- 桌面引擎：`scripts/xingxian-desktop.ps1`（UTF-8 BOM）+ `scripts/cs/XxNative.cs`、`XxUia.cs`、`XxCapture.cs`、`XxInput.cs`；支持 health/DPI/多屏/OCR/UIA/截图/输入/窗口/剪贴板。
- MCP 协议层：`errors.mjs`（错误码与 XxError）、`protocol.mjs`（NDJSON/内容块/schema 校验/StdoutGuard）、`paths.mjs`、`mode.mjs`、`catalog.mjs`（37 工具与 full/lite/lazy/custom 预设）、`schema-defs.mjs`、`settings-schema.mjs`、`settings.mjs`。
- 工具层：`mcp/tools/`（observe / input / window / system / browser-tool / governance / batch / index），`desktop-backend.mjs` 常驻 worker 客户端（单飞队列、超时杀进程树、崩溃重试、空闲回收）。
- 策略与审计：`policy.mjs`（硬闸、grant HMAC/本地账本、batch 递归、宿主进程/端口保护）、`audit.mjs`（脱敏、WAL、查询、裁剪、摘要）、`soft-limits.mjs`（三档配额、输入限速、软暂停、预算整形）、`observation-budget.mjs`。
- 系统面：`mcp/sys/` 下 path-guard、ps-quote、files、terminal、process、clipboard、registry、service、notify。
- 浏览器面：`mcp/browser/` 下 cdp-client、selectors、ax-outline、browser-channel。
- 工作流：`mcp/workflow/store.mjs`。
- Host 适配：`mcp/dsh-plugin.mjs`（设置命名空间、MCP 桥配置、`tools/pre-execute`/`tools/execute` 审批钩子、`/dsh-xingxian/api` 路由、信任校验）。
- 设置页：`client/src/main.js` + 中英文文案 + `scripts/build-client.mjs` 生成 `mcp/client.js`。
- 测试：自建 runner（`test/helpers.mjs`、`test/run-all.mjs`）与 10 个测试文件（protocol/errors、catalog/schema、mode、settings、soft-limits、policy、audit、browser、sys、dsh-plugin）。
- 文档：`README.md`、`README.en.md`、`THIRD_PARTY.md`、`ORIGINALITY.md`、`CHANGELOG.md`。

### 修复（开发期自测发现）

- `soft-limits.mjs` QUOTA_DIMENSIONS 语法错误（缺 `)`）。
- `policy.mjs`：无 secret 时优先走本地账本；危险 scheme 只检查 URL 字段/scheme 起始字符串避免误伤普通文本；宿主端口检查无论是否存在宿主 PID 都生效并统一端口字符串比较；`\\?\` 先于 UNC 判定；`PolicyEngine` 支持传入 host 并归一化端口。
- `protocol.mjs`：清理残留无效字段。
- `catalog.mjs`：custom 预设去重。
- `observe.mjs`：treeHandler 结果附带 softLimit。
- `dsh-plugin.mjs`：修正设置/路径/审计模块导入与调用方式；Host 策略钩子注入 grant 后恢复参数。
- `audit.mjs`：`record` 负载统一脱敏；失败告警消息带统一前缀；查询首行与过滤条件一致；截断条目统一 `truncated` 标记。
- `browser/cdp-client.mjs`：HTTP 超时直接拒绝 Promise 并销毁请求。
- `browser/selectors.mjs`：允许 `>` 子代组合符与 `]`；空 tag 返回 `*`；拒绝控制字符。
- `sys/path-guard.mjs`：UNC 识别支持无尾斜杠共享路径；各失败分支补齐 `blocking`；8.3 短名扫描覆盖所有路径组件。
- `sys/registry.mjs`：修正错误消息中的 hive 名；reg query 输出无分隔线时也能解析值。
- `sys/terminal.mjs`：无效 cwd 报错不再因缺少字段崩溃。

### 已知未完成

- 第二轮结束时 60 文件 / 18,862 行，距 40,000 行目标仍差约 21.1k；录制/自学习、VM/远程后端、扩展/BiDi/iframe、浮窗、多 session 等广度能力未做；`XxUia.BuildTree` CacheRequest 批量读取未做。
- 真实 DSH 宿主槽位中设置页运行、真实浏览器 CDP 启动与操作、WinRT OCR 实际识别、长时稳定性与大规模 UI 树性能等仍需实机集成验证。
- 未发布、未推送、未安装 profile。
