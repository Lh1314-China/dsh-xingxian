# 第三方组件与许可（THIRD_PARTY）

星弦不引入任何 npm 运行时依赖，不下载模型，也不内嵌 GPL/AGPL 代码。运行时只使用操作系统/运行时自带组件；许可归各自权利人所有。

| 组件 | 用途 | 提供方式 | 许可/授权 |
| --- | --- | --- | --- |
| Node.js 22+ 内置模块（`node:fs`、`node:path`、`node:http`、`node:child_process`、`node:crypto`、`node:events`、全局 `WebSocket`） | MCP 服务器、Host 适配、CDP 客户端 | 宿主运行时自带 | Node.js 采用 MIT 及其第三方组件许可（见 Node.js LICENSE） |
| Windows PowerShell 5.1 / .NET Framework 4.x（`Add-Type`、C# 编译器） | 编译并运行 `scripts/cs/*.cs` 桌面引擎；注册表/服务/进程/剪贴板/通知调用 | Windows 自带 | Microsoft .NET Framework / Windows 组件许可 |
| Windows Win32 API（user32、gdi32、ole32、oleaut32 等） | 窗口枚举、DPI、截图、输入注入、剪贴板 | Windows 系统 DLL | Windows SDK / 系统组件许可 |
| Windows UI Automation（UIAutomationClient、UIAutomationTypes） | 无障碍树查询、元素定位、模式调用 | Windows 系统程序集 | Windows SDK / 系统组件许可 |
| Windows.Media.Ocr（WinRT OCR） | 屏幕文字识别 | Windows 10/11 系统组件 | Windows 系统组件许可 |
| Windows.UI.Notifications（Toast） | 系统通知 | Windows 10/11 系统组件 | Windows 系统组件许可 |
| Microsoft Edge / Google Chrome / Chromium | 浏览器工具的 CDP 通道目标（可选） | 用户本机安装 | 各自浏览器许可；星弦不随包分发 |
| reg.exe / sc.exe / taskkill.exe / cmd.exe | 系统管理命令（`execFile` argv 调用） | Windows 自带 | Windows 系统组件许可 |
| React（仅在设置页构建产物中以外部注入/宿主提供的 `React` 全局使用） | 设置页界面描述 | 若宿主提供则由宿主负责；星弦不随包分发 React | React 采用 MIT 许可 |
| `@deepseek-ai/dsh-mcp-client`（peerDependency，optional） | DSH Host 内的 MCP 桥接客户端（若宿主已安装则动态加载，未安装走自研回退） | 不随包分发；由 DSH 宿主提供 | 按上游包许可（DeepSeek 发布） |
| `@deepseek-ai/schemastery`（peerDependency，optional） | 设置 schema 包装（若宿主已提供则使用，未安装走内置 Config 回退） | 不随包分发；由 DSH 宿主提供 | 按上游包许可（DeepSeek 发布） |

| Windows Virtualization（Hyper-V `Get-VM`/`Start-VM` 等）、Windows Sandbox、VirtualBox（`VBoxManage`）、WinRM（`wsman`/PowerShell Remoting） | 可选 VM/远程后端适配（`mcp/backends/vm.mjs`）；仅调用本机已安装组件，不随包分发，未安装时如实返回不可用 | 用户本机/Windows 自带（各组件按自身许可） | 各自组件许可 |
| Microsoft Edge / Chromium 浏览器扩展 API（`chrome.debugger`、`chrome.tabs`、`chrome.tabGroups`、`chrome.sidePanel`、`chrome.alarms`、`chrome.storage`、Native Messaging，以及可选 `bookmarks/history/sessions/topSites/downloads/contextMenus`） | 自建浏览器扩展（`extension/`）运行时宿主接口；扩展源码/图标/商店材料均为星弦自绘自写 | 运行于用户本机浏览器；未提交商店、未随包注册 Native host | 浏览器各自许可 |
| Windows 浏览器扩展 Native Messaging 宿主（`extension/native-host/`） | 自建 Node 原生宿主与安装脚本（用户手动执行；本轮未运行注册表写入） | 随插件源提供，不自动注册 | 星弦原创（MIT） |

## 原创边界

- 星弦未复制、粘贴或换皮 `reference-desktop`、`reference-implementation`、`reference-baseline`、`reference-computer-use` 的代码、注释、资源、常量表或测试。
- 第一轮曾因参考 `reference-implementation` / `reference-baseline` 模块组织导致三块同源；第二轮已对 `mcp/settings-schema.mjs`、`mcp/dsh-plugin.mjs`、`mcp/soft-limits.mjs` 做结构性独立重写，并把三档 19 维数值全部重新设计（详见 `ORIGINALITY.md`）；第三轮再次消除 `validateSetting` 自然同形开头。
- 第三轮新增的浏览器扩展（`extension/`）、Native host、录制/经验/VM/诊断/浮窗/多会话/扩展桥模块均为星弦独立实现；扩展公钥/扩展 ID 为自生成，图标与商店示意图为脚本自绘，不含任何第三方图片/代码素材。
- 对接 DSH Host 只使用公开插件接口约定（插件导出形态、`ctx.inject`、`tools/pre-execute`/`tools/execute` 钩子签名、设置命名空间注册方式、Web 路由注册）。
- 如后续引入任何第三方代码或素材，应在此文件补充名称、来源、版本与许可文本，并在 `ORIGINALITY.md` 记录使用范围。

## 迭代四 0.2.0 增补（2026-12-16）

- 本轮未引入任何新的第三方代码、图标、字体或测试素材；新增 `extension/src/demo.mjs`、`extension/src/workflow-ext.mjs`、`extension/page/dsh-demo*.js`、`mcp/workflow/extension-replay.mjs` 均为星弦原创（MIT）。
- 性能对照仅以只读方式运行本机 `plugins/reference-implementation`（reference-desktop 0.6.10 基线）作为本地参考对象，未复制其源码、注释或资源；参考来源许可按其自身声明，星弦分发物中不包含参考代码。
- 扩展运行时仍只使用浏览器提供的 MV3 API 与本机 Node Native Messaging 宿主；未引入远程脚本、未注册商店、未写 HKCU。
