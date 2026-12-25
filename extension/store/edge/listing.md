# 星弦浏览器桥 · Microsoft Edge 加载项商店材料（本地准备，未注册、未提交）

- 名称：星弦浏览器桥（短线：星弦桥）
- 版本：0.2.0
- 扩展 ID（自建 RSA 公钥派生，未沿用任何上游 key）：`imfpbfoondjdpaejgeepilmmkijgjgkn`
- 分发目标：先只上 Microsoft Edge 加载项商店；Chrome Web Store 暂不上。
- 包文件：`extension/dist/xingxian-edge-0.2.0.zip`（由 `node scripts/build-extension.mjs` 重新生成）
- 截图：`extension/store/edge/screenshot-1.png`（1280×800，自绘示意）
- 图标：`extension/icons/icon16.png` / `32` / `48` / `128`（脚本自绘四角星标志）
- 隐私政策：`extension/store/edge/privacy-policy.md`
- 数据用途说明：`extension/store/edge/data-usage.md`
- 权限说明：`extension/store/edge/permissions.md`
- 提交清单与人工步骤：`extension/store/edge/submission-checklist.md`

## 商店简介（中文，≤132 字）

星弦浏览器桥配合本机星弦（dsh-xingxian）使用：对已登录标签页按站点显式授权后，通过浏览器调试接口提供页面快照、点击/输入、截图、录制回放；侧栏汇总书签/历史/最近关闭/常用站点/下载；所有授权可在弹窗逐个暂停、断开或一键停止。

## 主要功能

1. 已登录标签页逐标签页调试：只对用户在弹窗/侧栏明确授权的同源站点附加 `chrome.debugger`，导航到其他源自动断开。
2. 每标签页暂停/恢复、断开、一键停止与恢复；Native Messaging 桥 HMAC 挑战握手。
3. 录制/回放：事件上限 2000、时长上限 5 分钟、每秒命令上限 40，敏感参数脱敏，空闲自动断开（标签关闭/跨源/断开/停止自动停录落盘）。
4. 标签分组：侧栏/接口把当前标签页或已授权标签页归入“星弦调试”分组。
5. 侧栏资料库：标签页、书签、历史、最近关闭、常用站点、下载（可选权限按需申请）。
6. 下载回报与页面文本防注入围栏：页面文本一律包在不可信围栏内，防止提示注入。
7. 可选权限：bookmarks / history / sessions / topSites / downloads / contextMenus，未授权时自动隐藏并提示原因。
8. Popup 状态/授权/更新：状态、逐站点授权/暂停/断开/停止、检查更新与手动重载入口（不自动升级）。

## 提交前检查（人工）

- [ ] 用 Edge 打开 `edge://extensions` 开启开发人员模式，“加载解压缩的扩展”选择 `extension/`；
- [ ] 打开 popup 确认状态、授权/暂停/断开按钮；打开侧栏确认资料库与权限申请；
- [ ] 在星弦 Host 调用 `POST /dsh-xingxian/api/extension/start`（confirm=true）启动扩展桥并生成 `%LOCALAPPDATA%\dsh-xingxian\browser-ext\native-host.json`，再手动执行 `extension/native-host/install-native-host.ps1`；
- [ ] 在 Edge 开发者模式实机加载后由维护者注册 Partner Center 并提交；星弦不自动注册、不自动发布。

## 0.2.0 新增能力（上游 0.1.2 / 0.1.3 对齐）

9. 演示录制独立单标签授权（`record-access-allow`），录制期间页面内红色 `● REC` 浮层 + 标签 REC 徽标 + popup「停止录制」，写围栏拦截 AI 操作（`RECORDING_INPUT_BLOCKED`），60 秒空闲断连豁免 + 15 分钟硬上限，敏感字段人工停步且不保存原始输入值。
10. 静态页内演示原语（`page/dsh-demo.js`，零 eval/动态脚本，`documentVersion` 防 TOCTOU）；个人浏览器工作流回放必须经不可跳过宿主确认（7 字段绑定 + HMAC 摘要，旧扩展要求更新），扩展更新提示/重载入口对齐 0.1.3。
