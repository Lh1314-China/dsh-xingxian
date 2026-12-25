# 星弦浏览器桥（`extension/`）· 自建 Edge 优先扩展

扩展版本 0.2.0（随 dsh-xingxian 0.2.1 分发；Edge 商店尚未提交）。分发范围：**只上 Microsoft Edge 加载项（免费）；Chrome Web Store 暂不上**。

## 文件结构

- `manifest.json`：Manifest V3；核心权限 `debugger,nativeMessaging,tabs,storage,tabGroups,sidePanel,alarms,activeTab,scripting`；可选权限 `bookmarks,history,sessions,topSites,downloads,contextMenus`；`host_permissions=[]`；自建 RSA 2048 `key` 派生固定 ID `imfpbfoondjdpaejgeepilmmkijgjgkn`（不沿用上游 key）；`incognito=not_allowed`。
- `debug-policy.json`：正向白名单调试策略（默认拒绝、loopback 可配、file:// 需显式 `allowFileUrls`、录制事件/时长/频率上限、空闲断开阈值）。
- `src/`：`protocol.mjs`（协议/脱敏/HMAC 原语）、`fence.mjs`（页面文本防注入围栏）、`policy.mjs`（白名单 + 每标签同源授权/暂停/恢复/断开/停止/空闲回收 + CDP 方法白名单）、`handshake.mjs`（Native Messaging HMAC 挑战握手）、`cdp.mjs`（`chrome.debugger` 逐标签 CDP 动作）、`recording.mjs`（录制/回放 + 频率/时长/事件上限 + 空闲自动停录）、`library.mjs`（侧栏资料库）、`update.mjs`（版本比较/更新状态归一）、`tabs.mjs`（标签分组参数归一）。
- `sw.js`：模块 service worker；bootstrap/存储恢复、Native 连接与重连、HMAC 握手、RPC 分发、UI 消息、`chrome.debugger` 事件、标签变更/跨源自动断开、alarms 空闲巡检、下载/右键菜单可选监听、更新检查与更新事件、录制生命周期自动停录。
- `popup/`：状态/Native 状态/当前标签/授权/连接调试/暂停/恢复/断开/停止全部/恢复启用/侧栏/重连/撤销 + **检查更新/重载扩展**卡片。
- `sidepanel/`：状态徽章、录制开始/停止/回放、资料库六类（标签页/书签/历史/最近关闭/常用站点/下载）、可选权限按需申请、跨库搜索、**标签分组（当前标签/已授权标签/刷新分组）**。
- `native-host/`：Node Native Messaging 宿主（4 字节小端帧 + HMAC 握手 + 回环 TCP 桥）、`com.xingxian.bridge.json` 模板、`install-native-host.ps1`（用户手动执行；本轮未写入 HKCU 注册表）。
- `icons/`：16/32/48/128 自绘 PNG；`store/edge/`：Edge 商店本地材料；`dist/xingxian-edge-0.2.0.zip`：由 `node scripts/build-extension.mjs` 生成的无依赖 ZIP（文件数/字节/SHA256 以 `node scripts/build-extension.mjs` 当次输出为准；本轮重打结果见顶层 CHANGELOG）。

## 能力对照（需求说明 §4 / 上游 `reference-desktop` 扩展能力清单，0.1.x）

| 能力 | 要求 | 星弦实现 | 测试/验证 |
| --- | --- | --- | --- |
| MV3 核心权限 | debugger/nativeMessaging/tabs/storage/tabGroups/sidePanel/alarms（+activeTab/scripting） | `manifest.json` 全部包含，`host_permissions=[]` | `test-extension` 清单校验；`validateExtensionDir` |
| 可选权限 | bookmarks/history/sessions/topSites/downloads/contextMenus | `optional_permissions` 六项全列，侧栏逐项申请；拒绝时降级并说明 | `test-extension` 资料库权限/下载、`test-extension-load` 侧栏渲染 |
| 连接已登录 Edge/Chrome | 通过浏览器扩展使用用户已登录标签页 | 扩展可加载 Edge/Chromium（当前真实验证用 Edge）；保留原 CDP 隔离 profile / `attachUser` 回退 | `test-extension-load` 真实 Edge 无头解压加载 |
| 逐标签 CDP | `chrome.debugger` 每标签独立附加/分离 | `ChromeDebuggerEngine` attach/detach/action/snapshot/read_text | `test-extension` mock 引擎；policy 测试 |
| 同源授权/暂停/断开/停止 | 每标签 + 同源授权，可暂停/恢复/断开/停止全部 | `DebugPolicy` grants、tabState、pause/resume、evaluateAttach、evaluateCommand 同源校验 | `test-extension` 策略/授权/暂停/停止/空闲 |
| debug 协议正向白名单 | 只允许页面/输入级方法，拒绝危险域 | 白名单 + 拒绝 `Browser.*`/`SystemInfo.*`/`Target.*`/`Storage.*` 等；`Runtime.evaluate`/`Page.navigate` 同源限制 | `test-extension` 策略测试（含跨源/危险方法拒绝） |
| 标签分组 | 把调试/授权标签归组 | Native RPC `tab_group_create`/`tab_group_list` + 侧栏按钮（当前标签/已授权标签/刷新） | `test-extension` `tabs.mjs` 归一测试；`test-extension-load` 侧栏按钮与真实 `chrome.tabs`/`tabGroups` 查询 |
| 下载回报 | 可选 downloads 权限，下载事件回传 | 申请权限后监听 `downloads.onCreated/onChanged`，去重后向 Native 发 `download`/`download-updated` | `test-extension` 下载归一化/危险标记；Host 事件桥 |
| 侧栏资料库 | 书签/历史/最近关闭/常用站点/下载 + 搜索 | `BrowserLibrary` + `sidepanel/` 六类标签、跨库搜索、可选权限申请 | `test-extension` 书签/历史/会话/常用站点/下载/搜索；load 测试 6 tabs |
| 录制/回放 | 时长/事件上限、频率限制、空闲断开、失败中止 | `ExtRecorder` maxEvents/maxDuration/commandsPerSecond/idleStopMs + `autoStopIfIdle`；标签关闭/跨源/断开/停止时自动落盘停录；回放逐步校验失败中止 | `test-extension` 录制限频/上限/脱敏/失败回放 + 新增空闲自动停录测试 |
| 页面文本防注入围栏 | 页面文本不可信围栏，防伪造围栏 | `fence.mjs` 固定隔离标记、中和伪造围栏、截断、`read_text` 强制围栏 | `test-extension` 围栏/伪造标记测试 |
| popup 状态/授权/更新 | 状态、授权/暂停/断开、停止、检查更新 | `popup/` 状态/授权/暂停/恢复/断开/停止/重连/侧栏/撤销 + 更新卡片（`chrome.runtime.requestUpdateCheck` + `onUpdateAvailable` + 重载按钮） | `test-extension` update 模块；`test-extension-load` 真实点击检查更新并断言渲染 |
| Native Messaging + HMAC 挑战 | 宿主 HMAC 配对/重连/防重放 | 4 字节小端帧、`HostHandshake`/`ExtensionHandshake`、nonce 单次/过期、pairSecret、回环 TCP 随机令牌桥 | `test-extension` 握手 + 真实 spawn native host 进程 + 真实 TCP 桥 |
| 更新/版本兼容 | 不自动升级，可检查/重载 | `update.mjs` 版本比较/状态归一；服务 worker 检查并转发 `update-available`；不自动安装 | `test-extension` + load 测试 |
| Edge 商店材料 | manifest/图标/截图/隐私/数据用途/权限说明/zip | `extension/store/edge/{listing,privacy-policy,data-usage,permissions,submission-checklist}.md`、`screenshot-1.png`（1280×800 自绘示意）、四尺寸图标、ZIP | `test-extension` 材料/PNG 尺寸断言；`scripts/build-extension.mjs` 重新打包 |
| 原创 key/ID | 自建 extension key，不沿用上游 | 自生成 RSA 2048 公钥，ID `imfpbfoondjdpaejgeepilmmkijgjgkn`；无上游 key/ID | `test-extension` 断言非上游 key/ID |
| CDP 隔离回退 | 保留原隔离 profile/attachUser | 原 `mcp/browser/browser-channel.mjs` + `extension-bridge.mjs` 并存；未连扩展时回退现有 CDP | `test-features`/`test-host-ext`/`test-extension-load` |

## 本地加载与验证

```powershell
cd plugins\dsh-xingxian
node scripts/build-extension.mjs       # 重新生成图标/示意图/ZIP，并校验自建 key 派生 ID
node test/test-extension.mjs           # 扩展单元 + 真实 native host 进程/TCP 桥
node test/test-extension-load.mjs      # 真实 Edge（无头）解压加载 popup/侧栏/更新检查
```

手动在 Edge 加载：`edge://extensions` → 开启开发人员模式 → 加载解压缩的扩展 → 选择 `extension/`。Native host 注册由用户手动运行 `extension/native-host/install-native-host.ps1`（本轮未写注册表）。商店材料与提交步骤见 `store/edge/submission-checklist.md`；**不自动注册账号、不提交、不发布**。Chrome Web Store 暂不上。

## 迭代四 0.2.0 扩展能力增量（上游 0.1.2 完整能力 + 0.1.3 对齐）

- **独立单标签演示录制授权**：`recording_demo_allow` / `record-access-allow`，仅 popup/侧栏（`extension-ui`）可授权；AI 命令不能自助授权；跨域、标签关闭、断连、取消先撤权再停录（stop-first）。
- **录制写围栏**：录制期间对该标签页启用正向白名单写围栏，AI 的所有写/输入/导航/CDP 动作返回 `RECORDING_INPUT_BLOCKED`；`ping/status/list_tabs/grants/recording_demo_status/stop/workflow` 等只读/控制命令保留白名单。
- **红色 REC 徽标 + 页内红 REC 浮层与停止录制**：`chrome.action.setBadgeText('REC')`、`setBadgeBackgroundColor('#d32f2f')`、白字；popup 显示红色 REC pill 与「停止录制」按钮；页面内注入固定右上角红底白字 `● REC` 浮层 `#xx-demo-rec-overlay`（`position:fixed; z-index:2147483647; pointer-events:none; role=status`），停止录制后移除（真实 Edge 加载测试断言 DOM、计算样式与移除）。
- **60 秒空闲断连豁免 + 15 分钟硬上限**：录制标签豁免空闲断连扫描，达到硬上限自动停录落盘，事件/速率/间隔/步骤上限由 `DemoRecordingController` 校验。
- **静态页内演示原语**：`page/dsh-demo.js`（MAIN world 静态脚本，定义 `window.DSH.recordStart/recordStop/workflowResolveSelector/InspectInput/InspectClick/workflowScrollIntoView/workflowSetSelect`，MutationObserver+token `documentVersion`，无 eval/动态脚本）与 `page/dsh-demo-bridge.js`（ISOLATED world 转发）；录制只上报脱敏 `field_N`/长度，不落原始输入值。`activeTab` 临时授权已过期或自动化无用户手势时，`sw.js` 用同包静态 `dsh-demo.js` 经 `chrome.debugger` 的 `Runtime.evaluate` 兜底注入与调用（仍不申请 `host_permissions`，不执行动态拼接代码）。
- **个人浏览器回放不可跳过确认**：宿主 `mcp/workflow/extension-replay.mjs` 与扩展 `src/workflow-ext.mjs` 双重闸门；绑定 `personalReplay/browserSource/tabKey/browserKey/connectionId/tabOrigin/digest`；零风险步骤也须宿主端人工确认，拒绝 skip/bypass/auto；`<0.1.2` 或非法版本返回 `WORKFLOW_EXTENSION_UPDATE_REQUIRED`；步骤执行前校验 `documentVersion` 防 TOCTOU；敏感字段 `manualBarrier` 人工停步。
- **0.1.3 更新对齐**：同版本旧后台/更新提示与点应用重载入口（`check_update/update_status/reload_extension`），不自动升级；`extension/dist/xingxian-edge-0.2.0.zip` 为当前提交包（自建 key/ID 不变：`imfpbfoondjdpaejgeepilmmkijgjgkn`）。
- 商店仍只准备 Microsoft Edge 加载项材料；未注册账号、未提交、未发布、未写 HKCU；Chrome Web Store 暂不上。
- Native host 安装脚本默认数据根按 Host 同一顺序解析（XX_DATA_DIR → DSH_HOME\\dsh-xingxian → LOCALAPPDATA\\dsh-xingxian → ~/.dsh/dsh-xingxian），也可 -DataRoot 显式指定；与 POST /extension/start 生成的 `browser-ext/native-host.json` 保持一致。
