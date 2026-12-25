# 权限说明

## 必需权限

| 权限 | 用途 | 边界 |
|---|---|---|
| debugger | 对用户明确授权的标签页执行逐标签 CDP（快照/点击/输入/截图/读取文本） | 正向白名单；仅同源；只允许页面级/输入级方法；Browser/Target/SystemInfo 等一律拒绝 |
| nativeMessaging | 连接本机星弦 native host（`com.xingxian.bridge`） | HMAC 挑战握手；回环 TCP 随机令牌；不连接公网 |
| tabs | 列出标签页、读取当前标签 URL/标题、标签分组、下载/来源校验 | 只在本地使用 |
| storage | 保存策略/授权/录制/HMAC 密钥 | 仅 `chrome.storage.local` |
| tabGroups | 把授权调试的标签页归组 | 仅创建/查询/重命名星弦分组 |
| sidePanel | 侧栏资料库与录制/权限入口 | 用户点击打开 |
| alarms | 重连 native host、空闲断开巡检 | 仅本地定时器 |
| activeTab | 用户点击扩展后读取当前标签信息 | 不扩大站点范围 |
| scripting | 保留给用户触发的选区读取等能力 | 不在未授权页面自动注入 |

## 可选权限（按需申请，拒绝后功能降级并说明）

`bookmarks`、`history`、`sessions`、`topSites`、`downloads`、`contextMenus`。

## 明确不申请

- 不申请 `<all_urls>` 等主机权限（`host_permissions` 为空）；
- 不加载远程代码；所有脚本随包分发（CSP 默认 `script-src 'self'`）。

## 0.2.0 补充（scripting 的明确用途）

- `scripting` 仅用于向已授权演示录制的标签页注入随包静态脚本 `page/dsh-demo.js`（MAIN world）与 `page/dsh-demo-bridge.js`（ISOLATED world），以提供 `window.DSH.recordStart/recordStop` 与受控回放选择器/输入检查原语；不加载远程代码、不执行动态拼接 JS。`activeTab` 授权过期或无用户手势时，同一静态 `page/dsh-demo.js` 改由已获用户授权的 `debugger` 在页面内注入/调用，不扩大站点权限、不申请主机权限。
- `debugger` 写围栏：录制期间对 AI 发起的写/输入/导航/CDP 命令返回 `RECORDING_INPUT_BLOCKED`；写围栏白名单仅包含只读查询与停止/工作流控制命令；录制中页面右上角显示固定红底白字 `● REC` 浮层（`pointer-events:none`），与标签 `REC` 徽标、popup REC pill 同步显示/移除。
