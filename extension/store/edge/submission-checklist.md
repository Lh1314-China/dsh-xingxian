# Edge 加载项商店提交清单（本地准备，未注册、未提交）

分发目标：**只先上 Microsoft Edge 加载项（免费）；Chrome Web Store 暂不上**。账号注册与提交由维护者人工完成；星弦不自动注册、不自动提交、不发布。

## 1. 提交材料（全部已备齐）

| 材料 | 位置 | 状态 |
| --- | --- | --- |
| Manifest V3 清单 | `extension/manifest.json` | 已备；自建 RSA key/ID `imfpbfoondjdpaejgeepilmmkijgjgkn`；`host_permissions=[]` |
| 扩展包 ZIP | `extension/dist/xingxian-edge-0.2.0.zip` | 已备（文件数/字节/SHA256 以 `node scripts/build-extension.mjs` 当次输出为准；本轮重打结果见顶层 CHANGELOG）；`node scripts/build-extension.mjs` 生成（未发布） |
| 图标 16/32/48/128 | `extension/icons/icon{16,32,48,128}.png` | 已备；自绘 PNG |
| 商店截图 1280×800 | `extension/store/edge/screenshot-1.png` | 已备；自绘几何示意（非真实界面冒充） |
| 商店文案/简介/功能列表 | `extension/store/edge/listing.md` | 已备；中文简介 ≤132 字、功能列表、提交前检查 |
| 隐私政策 | `extension/store/edge/privacy-policy.md` | 已备；仅本机处理、不上传；提交时如需公网 URL 由维护者托管此文本 |
| 数据用途表单草拟 | `extension/store/edge/data-usage.md` | 已备；对应 Partner Center 数据使用问题 |
| 权限说明 | `extension/store/edge/permissions.md` | 已备；必需/可选/明确不申请；不申请 `<all_urls>`，不加载远程代码 |
| 提交步骤 | 本文件 | 已备 |

## 2. 人工提交步骤（维护者）

1. 在 Edge 打开 `edge://extensions`，开启开发人员模式，“加载解压缩的扩展”选择 `extension/`，确认 popup/侧栏可用。
2. 如需本机 Native 桥：启动星弦 Host `POST /dsh-xingxian/api/extension/start`（`confirm=true`）生成 `%LOCALAPPDATA%\dsh-xingxian\browser-ext\native-host.json`，再手动执行 `extension/native-host/install-native-host.ps1`。
3. 由维护者登录 Microsoft Partner Center（Edge 扩展开发者账号）→ 新建加载项 → 上传 ZIP → 填入 `listing.md` 文案、`privacy-policy.md`（需可公开访问的 URL 时先托管文本）、`data-usage.md` 选项、`permissions.md` 权限用途说明、截图与图标。
4. 提交审核前再次确认：版本 0.2.0、未包含 Chrome Web Store 包、未引用远程代码、`host_permissions=[]`、自建扩展 ID。
5. 审核通过/驳回信息由维护者处理；星弦不代替提交、不注册账号、不发布。

## 3. 提交前自动校验

```powershell
cd plugins\dsh-xingxian
node scripts/build-extension.mjs
node test/test-extension.mjs
node test/test-extension-load.mjs
```

`build-extension.mjs` 会校验 manifest.key 派生 ID、生成 ZIP 并列出打包文件；`test-extension` 校验商店材料齐全、PNG 尺寸、清单权限与原创 key/ID；`test-extension-load` 用本机真实 Edge 无头解压加载扩展并验证 popup/侧栏渲染与更新检查。

## 4. 未做/待人工

- [ ] 未注册 Microsoft Partner Center 账号、未提交审核、未发布。
- [ ] 未执行 `install-native-host.ps1`（未写 HKCU 注册表）。
- [ ] 隐私政策公网 URL 需维护者在提交时托管（文本已备）。
- [ ] Chrome Web Store 暂不上，无 Chrome 商店包；Chrome/Chromium 仅作为开发者模式加载目标之一，当前真实加载验证使用 Edge。