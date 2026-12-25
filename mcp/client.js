// 星弦（dsh-xingxian）客户端模块 · 由 scripts/build-client.mjs 生成，请勿手改；请修改 client/src。
(function () {
  if (typeof window === 'undefined' || !window.__ModuleLoader__ || typeof window.__ModuleLoader__.load !== 'function') return;
  var META = {"version":"0.2.1","apiPrefix":"/dsh-xingxian/api","pluginId":"dsh-xingxian","allToolNames":["health","snapshot","accessibility_tree","list_windows","find","element_info","ocr","screenshot","wait_for","click","double_click","move","drag","scroll","type_text","keypress","focus","invoke","set_value","activate_window","move_window","close_window","launch_app","terminal","file","process","clipboard","registry","service","notify","browser","batch","wait","tools","audit","safety_mode","user_guide"],"liteTools":["health","snapshot","list_windows","find","ocr","screenshot","wait_for","click","scroll","type_text","keypress","launch_app","batch","wait","tools","user_guide"],"toolDefs":[{"name":"health","title":"健康检查","group":"observe","summary":"后端/DPI/多屏/模式/配额/OCR/浏览器状态","readOnly":true,"lite":true},{"name":"snapshot","title":"界面快照","group":"observe","summary":"截图 + 有界 UIA 树（summary/full、增量 delta、标注）","readOnly":true,"lite":true},{"name":"accessibility_tree","title":"无障碍树","group":"observe","summary":"仅 UIA 树（有界/缓存/增量）","readOnly":true,"lite":false},{"name":"list_windows","title":"窗口列表","group":"observe","summary":"顶层窗口枚举（z-order、PID、矩形、最小化）","readOnly":true,"lite":true},{"name":"find","title":"查找控件","group":"observe","summary":"按文本/角色/条件查找控件，UIA 稀疏时回退 OCR","readOnly":true,"lite":true},{"name":"element_info","title":"元素详情","group":"observe","summary":"元素模式、可操作点、遮挡信息","readOnly":true,"lite":false},{"name":"ocr","title":"屏幕 OCR","group":"observe","summary":"Windows.Media.Ocr 识别（带屏幕物理坐标）","readOnly":true,"lite":true},{"name":"screenshot","title":"截图","group":"observe","summary":"多屏/窗口裁剪/zoom 区域放大/黑帧检测","readOnly":true,"lite":true},{"name":"wait_for","title":"等待条件","group":"observe","summary":"等待窗口/元素/文本出现或消失","readOnly":true,"lite":true},{"name":"click","title":"点击","group":"input","summary":"elementId 或坐标点击（左右中键、双击、物理/后台）","readOnly":false,"lite":true},{"name":"double_click","title":"双击","group":"input","summary":"元素或坐标双击","readOnly":false,"lite":false},{"name":"move","title":"移动鼠标","group":"input","summary":"移动鼠标到元素或坐标（可设步数）","readOnly":false,"lite":false},{"name":"drag","title":"拖拽","group":"input","summary":"从 from 拖到 to（元素或坐标）","readOnly":false,"lite":false},{"name":"scroll","title":"滚轮","group":"input","summary":"元素/坐标/当前光标处滚轮（垂直/水平）","readOnly":false,"lite":true},{"name":"type_text","title":"输入文本","group":"input","summary":"文本输入（uia-value/sendinput/clipboard/background）","readOnly":false,"lite":true},{"name":"keypress","title":"按键","group":"input","summary":"组合键、长按、键序列","readOnly":false,"lite":true},{"name":"focus","title":"聚焦","group":"input","summary":"聚焦元素或激活窗口","readOnly":false,"lite":false},{"name":"invoke","title":"调用控件","group":"input","summary":"UIA Invoke/Toggle/Select/Expand 模式动作","readOnly":false,"lite":false},{"name":"set_value","title":"写控件值","group":"input","summary":"UIA ValuePattern 写值并回读","readOnly":false,"lite":false},{"name":"activate_window","title":"激活窗口","group":"window","summary":"按标题/进程/句柄激活窗口","readOnly":false,"lite":false},{"name":"move_window","title":"移动窗口","group":"window","summary":"移动/缩放/最大化/最小化/还原窗口","readOnly":false,"lite":false},{"name":"close_window","title":"关闭窗口","group":"window","summary":"向窗口发送关闭（WM_CLOSE）","readOnly":false,"lite":false},{"name":"launch_app","title":"启动程序","group":"window","summary":"启动程序（带参数或 .lnk 需确认）","readOnly":false,"lite":true},{"name":"terminal","title":"终端命令","group":"system","summary":"PowerShell/cmd 执行一次命令（超时 + 进程树终止）","readOnly":false,"lite":false},{"name":"file","title":"文件操作","group":"system","summary":"read/write/append/list/stat/hash/mkdir/copy/move/delete/exists","readOnly":false,"lite":false},{"name":"process","title":"进程","group":"system","summary":"list/start/kill/tree","readOnly":false,"lite":false},{"name":"clipboard","title":"剪贴板","group":"system","summary":"get/set/clear","readOnly":false,"lite":false},{"name":"registry","title":"注册表","group":"system","summary":"get/set/delete/list（机器级写需确认）","readOnly":false,"lite":false},{"name":"service","title":"服务","group":"system","summary":"list/query/start/stop/restart（启停需确认）","readOnly":false,"lite":false},{"name":"notify","title":"系统通知","group":"system","summary":"Windows Toast 通知","readOnly":false,"lite":false},{"name":"browser","title":"浏览器","group":"browser","summary":"CDP：status/launch/tabs/open/close/navigate/snapshot/find/click/type/press/text/screenshot/wait/back/forward/reload/select/hover","readOnly":false,"lite":false},{"name":"batch","title":"批量执行","group":"compose","summary":"多步顺序执行 + 一次观察（支持 target/expect/工作流）","readOnly":false,"lite":true},{"name":"wait","title":"等待","group":"compose","summary":"等待指定毫秒（受软上限整形）","readOnly":true,"lite":true},{"name":"tools","title":"工具管理","group":"govern","summary":"list/describe/enable/disable/reset 工具发现","readOnly":true,"lite":true},{"name":"audit","title":"审计查询","group":"govern","summary":"查询最近审计记录（limit/kind/tool）","readOnly":true,"lite":false},{"name":"safety_mode","title":"安全模式（只读）","group":"govern","summary":"只读当前 safe/free 模式与软配额；切换只能由用户在设置页完成","readOnly":true,"lite":false},{"name":"user_guide","title":"人工引导","group":"govern","summary":"请用户用真实鼠标指向/点击目标，返回屏幕物理坐标","readOnly":false,"lite":true}],"settingsSchema":{"computerUseEnabled":{"type":"boolean","default":true,"description":"启用星弦电脑操控 / Enable Xingxian computer use"},"desktopEnabled":{"type":"boolean","default":true,"description":"启用桌面通道（UIA/截图/输入） / Enable desktop channel"},"browserEnabled":{"type":"boolean","default":true,"description":"启用浏览器通道（CDP） / Enable browser channel"},"toolMode":{"type":"enum","default":"full","description":"启动工具模式 / Startup tool mode","choices":["full","lite","lazy"]},"toolPreset":{"type":"enum","default":"auto","description":"工具预设 / Tool preset","choices":["auto","full","lite","lazy","custom"]},"enabledTools":{"type":"tools","default":["health","snapshot","accessibility_tree","list_windows","find","element_info","ocr","screenshot","wait_for","click","double_click","move","drag","scroll","type_text","keypress","focus","invoke","set_value","activate_window","move_window","close_window","launch_app","terminal","file","process","clipboard","registry","service","notify","browser","batch","wait","tools","audit","safety_mode","user_guide"],"description":"自定义启用的工具 / Enabled tools"},"quotaProfile":{"type":"enum","default":"unlimited","description":"软上限档位 / Soft quota profile","choices":["standard","relaxed","unlimited"]},"safeModeDefault":{"type":"enum","default":"safe","description":"首次启动安全模式（写入 mode.json 的初始值） / Initial safety mode","choices":["safe","free"]},"ocrLanguage":{"type":"text","default":"","description":"OCR 语言（留空=用户语言，如 zh-Hans-CN） / OCR language","maxLength":32},"browserApp":{"type":"enum","default":"auto","description":"浏览器 / Browser","choices":["auto","edge","chrome","custom"]},"browserPath":{"type":"text","default":"","description":"自定义浏览器路径 / Custom browser executable","maxLength":1024},"browserHeadless":{"type":"boolean","default":false,"description":"无头启动浏览器 / Headless browser"},"browserAttachUser":{"type":"boolean","default":false,"description":"允许连接用户浏览器（需白名单+审批） / Allow attaching to user browser"},"browserWhitelist":{"type":"domains","default":[],"description":"连接用户浏览器时允许的域名 / Domains allowed for user browser","maxItems":64,"maxLength":253},"browserIdleSeconds":{"type":"integer","default":120,"description":"浏览器空闲回收秒数 / Browser idle release (s)","min":15,"max":3600},"terminalShell":{"type":"enum","default":"powershell","description":"终端默认 shell / Default terminal shell","choices":["powershell","pwsh","cmd"]},"terminalTimeoutMs":{"type":"integer","default":30000,"description":"终端默认超时毫秒 / Default terminal timeout (ms)","min":1000,"max":600000},"auditRetentionDays":{"type":"integer","default":30,"description":"审计日志保留天数 / Audit retention (days)","min":1,"max":365},"auditMaxBytes":{"type":"integer","default":4194304,"description":"审计查询最大字节 / Audit query cap (bytes)","min":65536,"max":67108864},"softPauseTakeoverMinutes":{"type":"integer","default":30,"description":"软暂停接管阈值（分钟，standard/relaxed 档按档位倍数触发） / Soft pause takeover minutes","min":1,"max":600},"notifyOnSoftLimit":{"type":"boolean","default":true,"description":"触发软上限时通知 / Notify on soft limit"}},"settingsFields":[{"key":"computerUseEnabled","type":"boolean","default":true,"description":"启用星弦电脑操控 / Enable Xingxian computer use"},{"key":"desktopEnabled","type":"boolean","default":true,"description":"启用桌面通道（UIA/截图/输入） / Enable desktop channel"},{"key":"browserEnabled","type":"boolean","default":true,"description":"启用浏览器通道（CDP） / Enable browser channel"},{"key":"toolMode","type":"enum","default":"full","choices":["full","lite","lazy"],"description":"启动工具模式 / Startup tool mode"},{"key":"toolPreset","type":"enum","default":"auto","choices":["auto","full","lite","lazy","custom"],"description":"工具预设 / Tool preset"},{"key":"enabledTools","type":"tools","default":["health","snapshot","accessibility_tree","list_windows","find","element_info","ocr","screenshot","wait_for","click","double_click","move","drag","scroll","type_text","keypress","focus","invoke","set_value","activate_window","move_window","close_window","launch_app","terminal","file","process","clipboard","registry","service","notify","browser","batch","wait","tools","audit","safety_mode","user_guide"],"description":"自定义启用的工具 / Enabled tools"},{"key":"quotaProfile","type":"enum","default":"unlimited","choices":["standard","relaxed","unlimited"],"description":"软上限档位 / Soft quota profile"},{"key":"safeModeDefault","type":"enum","default":"safe","choices":["safe","free"],"description":"首次启动安全模式（写入 mode.json 的初始值） / Initial safety mode"},{"key":"ocrLanguage","type":"text","default":"","description":"OCR 语言（留空=用户语言，如 zh-Hans-CN） / OCR language"},{"key":"browserApp","type":"enum","default":"auto","choices":["auto","edge","chrome","custom"],"description":"浏览器 / Browser"},{"key":"browserPath","type":"text","default":"","description":"自定义浏览器路径 / Custom browser executable"},{"key":"browserHeadless","type":"boolean","default":false,"description":"无头启动浏览器 / Headless browser"},{"key":"browserAttachUser","type":"boolean","default":false,"description":"允许连接用户浏览器（需白名单+审批） / Allow attaching to user browser"},{"key":"browserWhitelist","type":"domains","default":[],"description":"连接用户浏览器时允许的域名 / Domains allowed for user browser"},{"key":"browserIdleSeconds","type":"integer","default":120,"min":15,"max":3600,"description":"浏览器空闲回收秒数 / Browser idle release (s)"},{"key":"terminalShell","type":"enum","default":"powershell","choices":["powershell","pwsh","cmd"],"description":"终端默认 shell / Default terminal shell"},{"key":"terminalTimeoutMs","type":"integer","default":30000,"min":1000,"max":600000,"description":"终端默认超时毫秒 / Default terminal timeout (ms)"},{"key":"auditRetentionDays","type":"integer","default":30,"min":1,"max":365,"description":"审计日志保留天数 / Audit retention (days)"},{"key":"auditMaxBytes","type":"integer","default":4194304,"min":65536,"max":67108864,"description":"审计查询最大字节 / Audit query cap (bytes)"},{"key":"softPauseTakeoverMinutes","type":"integer","default":30,"min":1,"max":600,"description":"软暂停接管阈值（分钟，standard/relaxed 档按档位倍数触发） / Soft pause takeover minutes"},{"key":"notifyOnSoftLimit","type":"boolean","default":true,"description":"触发软上限时通知 / Notify on soft limit"}],"choices":{"toolMode":["full","lite","lazy"],"toolPreset":["auto","full","lite","lazy","custom"],"quotaProfile":["standard","relaxed","unlimited"],"safeModeDefault":["safe","free"],"browserApp":["auto","edge","chrome","custom"],"terminalShell":["powershell","pwsh","cmd"]},"defaults":{"computerUseEnabled":true,"desktopEnabled":true,"browserEnabled":true,"toolMode":"full","toolPreset":"auto","enabledTools":["health","snapshot","accessibility_tree","list_windows","find","element_info","ocr","screenshot","wait_for","click","double_click","move","drag","scroll","type_text","keypress","focus","invoke","set_value","activate_window","move_window","close_window","launch_app","terminal","file","process","clipboard","registry","service","notify","browser","batch","wait","tools","audit","safety_mode","user_guide"],"quotaProfile":"unlimited","safeModeDefault":"safe","ocrLanguage":"","browserApp":"auto","browserPath":"","browserHeadless":false,"browserAttachUser":false,"browserWhitelist":[],"browserIdleSeconds":120,"terminalShell":"powershell","terminalTimeoutMs":30000,"auditRetentionDays":30,"auditMaxBytes":4194304,"softPauseTakeoverMinutes":30,"notifyOnSoftLimit":true},"quotaProfiles":["standard","relaxed","unlimited"],"strings":{"zh":{"locale":"zh-CN","nav":"星弦","pluginName":"星弦","pluginSubtitle":"原创 Windows 电脑操控插件","pluginDescription":"让 AI 操作 Windows 桌面程序和网页，覆盖桌面控制、浏览器、系统管理、工作流与审计；可设置安全模式、软上限、工具与浏览器。","openSettings":"点击进行具体设置 →","sidebar":{"label":"星弦","safe":"安全","free":"自由","switchHint":"星弦：点击切换安全/自由模式（切到自由模式会先确认）"},"loading":"正在读取星弦状态…","loadFailed":"读取状态失败","refresh":"刷新","refreshing":"刷新中…","tabs":{"status":"状态","safety":"安全与配额","tools":"工具","settings":"设置","audit":"审计","diagnostics":"诊断"},"status":{"title":"运行状态","plugin":"插件","version":"版本","mode":"当前模式","quota":"软上限档位","bridge":"MCP 桥","connected":"已连接","disconnected":"未连接","enabledTools":"已启用工具","dataRoot":"数据目录","secureGrants":"Host 签名 grant","localLedger":"本地 grant 账本","hostPorts":"Host 端口","auditWrites":"审计写入","auditFailures":"审计失败","modeSafe":"安全模式（safe）","modeFree":"自由模式（free）","modeWarning":"模式文件异常：已按 fail-closed 回退到 safe","modeFileMissing":"模式文件不存在：默认按 safe 处理","quotaValid":"配额文件有效","quotaWarning":"配额文件异常：已回退默认档位","browser":"浏览器","desktop":"桌面通道","lastUpdated":"更新于"},"safety":{"title":"安全模式与软上限","hintMode":"safe/free 只能由你在这里点击切换；模型调用 safety_mode 只能读取。","hintQuota":"软上限只整形观察结果、提示或软暂停，不拒绝普通调用。","currentMode":"当前模式：","currentQuota":"当前档位：","setSafe":"切换到安全模式 safe","setFree":"切换到自由模式 free","safeDesc":"安全模式：限制破坏性/越权动作，更多动作需要你逐次确认。","freeDesc":"自由模式：允许对可能被遮挡的点发送物理输入；宿主保护、危险动作审批等策略与 safe 相同（不放宽硬底线）。","quotaTitle":"软上限档位","changeQuota":"应用档位","confirmFree":"确定切换到自由模式？更多动作只会经过硬安全底线。","confirmQuota":"确定切换软上限档位？","resumeSoftPause":"继续（解除软暂停）","confirmResume":"确定解除软暂停并从当前时刻重新计算连续接管时间？","resumed":"已请求解除软暂停","actionOk":"已更新","actionFailed":"更新失败","modeChanged":"安全模式已切换","quotaChanged":"软上限档位已更新","profiles":{"standard":{"label":"标准 standard","desc":"观察更紧凑、调用额度更低、输入限速更明显；适合日常稳妥使用。"},"relaxed":{"label":"宽松 relaxed","desc":"居中的观察预算与调用额度；适合复杂界面长流程。"},"unlimited":{"label":"不限 unlimited","desc":"默认档位；仅保留硬 schema 上限与常量级安全边界。"}}},"tools":{"title":"工具列表","enabled":"已启用","disabled":"未启用","lite":"精简集","group":"分组","readOnly":"只读","sideEffect":"有副作用","searchPlaceholder":"按名称或中文标题筛选…","countLabel":"共 {total} 个工具，当前会话启用 {enabled} 个","groupLabels":{"observe":"观察","input":"输入","window":"窗口","system":"系统管理面","browser":"浏览器","workflow":"流程编排","governance":"治理与发现"}},"settings":{"title":"插件设置","hint":"修改后保存；影响 MCP 桥的参数会自动重启桥。配额档位请到「安全与配额」页切换。","save":"保存设置","saving":"保存中…","saved":"已保存","saveFailed":"保存失败","reset":"恢复默认","confirmReset":"确定把星弦设置恢复为默认值？","quotaLiveHint":"配额档位由「安全与配额」页单独管理，这里不可直接修改。","fieldLabels":{"computerUseEnabled":"启用电脑操控","desktopEnabled":"启用桌面通道（UIA/截图/输入）","browserEnabled":"启用浏览器通道（CDP）","toolMode":"启动工具模式","toolPreset":"工具预设","enabledTools":"自定义启用的工具","quotaProfile":"软上限档位","safeModeDefault":"首次启动安全模式","ocrLanguage":"OCR 语言","browserApp":"浏览器选择","browserPath":"自定义浏览器路径","browserHeadless":"无头启动浏览器","browserAttachUser":"允许连接用户浏览器","browserWhitelist":"用户浏览器域名白名单","browserIdleSeconds":"浏览器空闲回收（秒）","terminalShell":"终端默认 shell","terminalTimeoutMs":"终端默认超时（毫秒）","auditRetentionDays":"审计保留天数","auditMaxBytes":"审计查询字节上限","softPauseTakeoverMinutes":"软暂停触发时长（分钟）","notifyOnSoftLimit":"触发软上限时通知"},"choiceLabels":{"auto":"自动","full":"完整 full","lite":"精简 lite","lazy":"懒加载 lazy","custom":"自定义 custom","standard":"标准 standard","relaxed":"宽松 relaxed","unlimited":"不限 unlimited","safe":"安全 safe","powershell":"Windows PowerShell 5.1","pwsh":"PowerShell 7+","cmd":"cmd.exe","edge":"Microsoft Edge","chrome":"Google Chrome","customApp":"自定义路径"},"whitelistPlaceholder":"每行一个域名，例如 example.com","unsupportedField":"此字段由 DSH 设置页或高级配置管理。","readOnlyHere":"只读展示（由设置命名空间管理）"},"audit":{"title":"最近审计","hint":"只读查询最近 100 条审计事件（已脱敏）。","time":"时间","kind":"类型","tool":"工具","ok":"结果","duration":"耗时","code":"代码","error":"错误","empty":"暂无审计记录","success":"成功","failed":"失败","filterAll":"全部"},"diagnostics":{"title":"诊断信息","hint":"复制以下 JSON 发给维护者排查问题（已隐藏密钥/令牌）。","copy":"复制诊断","copied":"已复制","copyFailed":"复制失败","detail":"完整诊断 JSON"},"common":{"yes":"是","no":"否","close":"关闭","unknown":"未知","error":"错误","retry":"重试"}},"en":{"locale":"en-US","nav":"Xingxian","pluginName":"Xingxian","pluginSubtitle":"Original Windows computer-use plugin","pluginDescription":"Let the agent use your Windows desktop and web pages: desktop control, browser, system tools, workflows and audit; configure safety mode, soft quotas, tools and browser.","openSettings":"Click to configure →","sidebar":{"label":"Xingxian","safe":"safe","free":"free","switchHint":"Xingxian: click to switch safe/free mode (free asks for confirmation)"},"loading":"Loading Xingxian status…","loadFailed":"Failed to load status","refresh":"Refresh","refreshing":"Refreshing…","tabs":{"status":"Status","safety":"Safety & Quota","tools":"Tools","settings":"Settings","audit":"Audit","diagnostics":"Diagnostics"},"status":{"title":"Runtime Status","plugin":"Plugin","version":"Version","mode":"Mode","quota":"Soft quota profile","bridge":"MCP bridge","connected":"Connected","disconnected":"Disconnected","enabledTools":"Enabled tools","dataRoot":"Data root","secureGrants":"Host-signed grants","localLedger":"Local grant ledger","hostPorts":"Host ports","auditWrites":"Audit writes","auditFailures":"Audit failures","modeSafe":"Safe mode","modeFree":"Free mode","modeWarning":"Mode file invalid: failed closed to safe","modeFileMissing":"Mode file missing: treated as safe","quotaValid":"Quota file valid","quotaWarning":"Quota file invalid: fell back to default profile","browser":"Browser","desktop":"Desktop channel","lastUpdated":"Updated at"},"safety":{"title":"Safety Mode & Soft Quotas","hintMode":"Only you can switch safe/free here; the safety_mode tool is read-only.","hintQuota":"Soft quotas shape observations, warn, or soft-pause; they never reject ordinary calls.","currentMode":"Current mode: ","currentQuota":"Current profile: ","setSafe":"Switch to safe mode","setFree":"Switch to free mode","safeDesc":"Safe mode: destructive or elevated actions require your explicit approval.","freeDesc":"Free mode: allows physical input at occluded points; host protection and approval policies still match safe mode.","quotaTitle":"Soft quota profile","changeQuota":"Apply profile","confirmFree":"Switch to free mode? More actions will only be checked by hard safety floors.","confirmQuota":"Switch the soft quota profile?","resumeSoftPause":"Resume (clear soft pause)","confirmResume":"Clear the soft pause and restart the continuous takeover timer?","resumed":"Soft-pause resume requested","actionOk":"Updated","actionFailed":"Update failed","modeChanged":"Safety mode updated","quotaChanged":"Soft quota profile updated","profiles":{"standard":{"label":"standard","desc":"Tighter observation shaping, lower call budget, stronger input pacing."},"relaxed":{"label":"relaxed","desc":"Balanced observation budget and call budget for long UI workflows."},"unlimited":{"label":"unlimited","desc":"Default profile; only hard schema and constant-level safety bounds apply."}}},"tools":{"title":"Tool Catalog","enabled":"Enabled","disabled":"Disabled","lite":"Lite set","group":"Group","readOnly":"Read-only","sideEffect":"Side effects","searchPlaceholder":"Filter by name or title…","countLabel":"{total} tools total, {enabled} enabled in this session","groupLabels":{"observe":"Observe","input":"Input","window":"Window","system":"System","browser":"Browser","workflow":"Workflow","governance":"Governance"}},"settings":{"title":"Plugin Settings","hint":"Save to apply. Bridge-affecting fields restart the MCP bridge automatically. Quota profile is managed on the Safety & Quota tab.","save":"Save settings","saving":"Saving…","saved":"Saved","saveFailed":"Save failed","reset":"Restore defaults","confirmReset":"Restore Xingxian settings to defaults?","quotaLiveHint":"Quota profile is managed on the Safety & Quota tab and is not editable here.","fieldLabels":{"computerUseEnabled":"Enable computer use","desktopEnabled":"Enable desktop channel (UIA/screenshot/input)","browserEnabled":"Enable browser channel (CDP)","toolMode":"Startup tool mode","toolPreset":"Tool preset","enabledTools":"Custom enabled tools","quotaProfile":"Soft quota profile","safeModeDefault":"Initial safety mode","ocrLanguage":"OCR language","browserApp":"Browser","browserPath":"Custom browser path","browserHeadless":"Headless browser","browserAttachUser":"Allow attaching to user browser","browserWhitelist":"User browser domain whitelist","browserIdleSeconds":"Browser idle release (seconds)","terminalShell":"Default terminal shell","terminalTimeoutMs":"Terminal timeout (ms)","auditRetentionDays":"Audit retention (days)","auditMaxBytes":"Audit query byte cap","softPauseTakeoverMinutes":"Soft pause takeover minutes","notifyOnSoftLimit":"Notify on soft limit"},"choiceLabels":{"auto":"Auto","full":"full","lite":"lite","lazy":"lazy","custom":"custom","standard":"standard","relaxed":"relaxed","unlimited":"unlimited","safe":"safe","powershell":"Windows PowerShell 5.1","pwsh":"PowerShell 7+","cmd":"cmd.exe","edge":"Microsoft Edge","chrome":"Google Chrome","customApp":"Custom path"},"whitelistPlaceholder":"One domain per line, e.g. example.com","unsupportedField":"Managed by the DSH settings page or advanced configuration.","readOnlyHere":"Read-only here (managed by settings namespace)"},"audit":{"title":"Recent Audit","hint":"Read-only view of the latest 100 redacted audit events.","time":"Time","kind":"Kind","tool":"Tool","ok":"Result","duration":"Duration","code":"Code","error":"Error","empty":"No audit events yet","success":"OK","failed":"Failed","filterAll":"All"},"diagnostics":{"title":"Diagnostics","hint":"Copy this JSON when reporting an issue (secrets/tokens are omitted).","copy":"Copy diagnostics","copied":"Copied","copyFailed":"Copy failed","detail":"Full diagnostics JSON"},"common":{"yes":"Yes","no":"No","close":"Close","unknown":"unknown","error":"Error","retry":"Retry"}}}};
  window.__ModuleLoader__.load({
    id: 'dsh-xingxian',
    factory: function (require) {
      'use strict';
      var __XX_CLIENT_META = META;
      var __exports = (function () {
        /* 星弦（dsh-xingxian）· 客户端界面源文件
         * 由 scripts/build-client.mjs 打包为 mcp/client.js（window.__ModuleLoader__ 模块）。
         * 依赖：require('react')；由构建器注入常量 __XX_CLIENT_META。
         * 这里只通过同源 /dsh-xingxian/api 与 Host 通信；写操作携带 x-xx-request: 1。
         */
        
        'use strict';
        
        var React = require('react');
        var h = React.createElement;
        var useState = React.useState;
        var useEffect = React.useEffect;
        var useMemo = React.useMemo;
        var useCallback = React.useCallback;
        var useRef = React.useRef;
        
        var META = __XX_CLIENT_META;
        var API = META.apiPrefix || '/dsh-xingxian/api';
        var STYLE_ID = 'dsh-xingxian-client-style';
        
        function pickLocale() {
          try {
            var nav = typeof navigator !== 'undefined' && navigator.language ? navigator.language : 'zh-CN';
            return /^zh/i.test(nav) ? 'zh' : 'en';
          } catch (e) { return 'zh'; }
        }
        
        function getStrings(localeHint) {
          var key = localeHint || pickLocale();
          if (key && typeof key === 'string' && /^en/i.test(key)) return META.strings.en;
          return META.strings.zh;
        }
        
        function fmt(template) {
          var args = Array.prototype.slice.call(arguments, 1);
          return String(template).replace(/\{(\w+)\}/g, function (m, k) {
            return args[0] && Object.prototype.hasOwnProperty.call(args[0], k) ? String(args[0][k]) : m;
          });
        }
        
        function apiUrl(path) {
          return API + path;
        }
        
        function jsonFetch(path, options) {
          var opts = options || {};
          var headers = Object.assign({ 'accept': 'application/json' }, opts.headers || {});
          if (opts.body !== undefined) {
            headers['content-type'] = 'application/json';
            headers['x-xx-request'] = '1';
          }
          return fetch(apiUrl(path), {
            method: opts.method || 'GET',
            credentials: 'same-origin',
            cache: 'no-store',
            headers: headers,
            body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
          }).then(function (res) {
            return res.text().then(function (text) {
              var data = null;
              try { data = text ? JSON.parse(text) : {}; } catch (e) { data = { ok: false, error: 'XX_BAD_RESPONSE', message: text.slice(0, 200) }; }
              if (!res.ok && data && data.ok !== false) data.ok = false;
              if (!res.ok && data && !data.error) data.error = 'HTTP_' + res.status;
              return data;
            });
          });
        }
        
        function installStyles() {
          if (typeof document === 'undefined' || document.getElementById(STYLE_ID)) return;
          var css = [
            '.xx-root{font-family:system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif;color:var(--xx-fg,#1f2328);font-size:13px;line-height:1.55;display:flex;flex-direction:column;gap:12px}',
            '.xx-card{border:1px solid var(--xx-border,rgba(128,128,128,.28));border-radius:10px;padding:14px 16px;background:var(--xx-bg,transparent)}',
            '.xx-title{font-size:15px;font-weight:650;margin:0 0 8px;display:flex;align-items:center;gap:8px;justify-content:space-between}',
            '.xx-sub{opacity:.72;font-size:12px;margin:0 0 10px}',
            '.xx-tabs{display:flex;gap:6px;flex-wrap:wrap;border-bottom:1px solid var(--xx-border,rgba(128,128,128,.25));padding-bottom:8px}',
            '.xx-tab{border:0;background:transparent;color:inherit;padding:6px 12px;border-radius:8px;cursor:pointer;font-size:13px;opacity:.75}',
            '.xx-tab:hover{background:rgba(128,128,128,.12);opacity:1}',
            '.xx-tab[data-active="1"]{background:rgba(88,120,255,.16);opacity:1;font-weight:600}',
            '.xx-btn{border:1px solid var(--xx-border,rgba(128,128,128,.35));background:rgba(128,128,128,.08);color:inherit;border-radius:8px;padding:5px 12px;cursor:pointer;font-size:12.5px}',
            '.xx-btn:hover:not(:disabled){background:rgba(128,128,128,.18)}',
            '.xx-btn:disabled{opacity:.5;cursor:default}',
            '.xx-btn[data-kind="primary"]{background:rgba(60,110,255,.16);border-color:rgba(60,110,255,.45)}',
            '.xx-btn[data-kind="danger"]{background:rgba(220,60,60,.12);border-color:rgba(220,60,60,.4)}',
            '.xx-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:8px}',
            '.xx-kv{display:flex;flex-direction:column;gap:2px;padding:8px 10px;border-radius:8px;background:rgba(128,128,128,.07)}',
            '.xx-k{font-size:11.5px;opacity:.65}',
            '.xx-v{font-size:13px;word-break:break-all}',
            '.xx-pill{display:inline-flex;align-items:center;padding:1px 8px;border-radius:999px;font-size:11px;border:1px solid rgba(128,128,128,.35)}',
            '.xx-pill[data-tone="ok"]{color:#1a7f37;border-color:rgba(26,127,55,.45);background:rgba(26,127,55,.08)}',
            '.xx-pill[data-tone="warn"]{color:#9a6700;border-color:rgba(154,103,0,.45);background:rgba(154,103,0,.08)}',
            '.xx-pill[data-tone="bad"]{color:#c9312a;border-color:rgba(201,49,42,.45);background:rgba(201,49,42,.08)}',
            '.xx-row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}',
            '.xx-field{display:flex;flex-direction:column;gap:4px;margin:8px 0}',
            '.xx-field label{font-size:12.5px;font-weight:550}',
            '.xx-field input[type="text"],.xx-field input[type="number"],.xx-field select,.xx-field textarea{border:1px solid var(--xx-border,rgba(128,128,128,.35));background:var(--xx-input-bg,transparent);color:inherit;border-radius:7px;padding:5px 8px;font-size:12.5px;font-family:inherit;max-width:520px}',
            '.xx-field textarea{min-height:64px;resize:vertical}',
            '.xx-field input[type="text"],.xx-field input[type="number"],.xx-field select{height:30px}',
            '.xx-tools-table{width:100%;border-collapse:collapse;font-size:12px}',
            '.xx-tools-table th,.xx-tools-table td{text-align:left;padding:5px 8px;border-bottom:1px solid rgba(128,128,128,.16)}',
            '.xx-tools-table th{font-weight:600;opacity:.75;font-size:11.5px}',
            '.xx-mono{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:11.5px}',
            '.xx-audit{width:100%;border-collapse:collapse;font-size:12px}',
            '.xx-audit th,.xx-audit td{text-align:left;padding:4px 8px;border-bottom:1px solid rgba(128,128,128,.15);vertical-align:top}',
            '.xx-audit td.xx-err{color:#c9312a;max-width:280px;word-break:break-word}',
            '.xx-pre{max-height:360px;overflow:auto;background:rgba(128,128,128,.08);border-radius:8px;padding:10px;white-space:pre-wrap;word-break:break-word;margin:8px 0 0}',
            '.xx-banner{padding:8px 12px;border-radius:8px;background:rgba(201,49,42,.1);border:1px solid rgba(201,49,42,.35);color:#c9312a}',
            '.xx-ok{border-color:rgba(26,127,55,.4);background:rgba(26,127,55,.08);color:#1a7f37}',
            '.xx-muted{opacity:.68;font-size:12px}',
            '.xx-check{display:flex;align-items:center;gap:6px;font-size:12.5px}',
            '.xx-profile{border:1px solid var(--xx-border,rgba(128,128,128,.25));border-radius:8px;padding:10px 12px;display:flex;flex-direction:column;gap:4px;cursor:pointer;flex:1;min-width:180px}',
            '.xx-profile[data-active="1"]{border-color:rgba(60,110,255,.6);background:rgba(60,110,255,.08)}',
            '.xx-footer{display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-top:4px}',
          ].join('\n');
          var style = document.createElement('style');
          style.id = STYLE_ID;
          style.textContent = css;
          document.head.appendChild(style);
        }
        
        // ---------------------------------------------------------------------------
        // 基础展示组件
        // ---------------------------------------------------------------------------
        function Card(props) {
          return h('section', { className: 'xx-card' }, props.children);
        }
        
        function Pill(props) {
          return h('span', { className: 'xx-pill', 'data-tone': props.tone || undefined }, props.children);
        }
        
        function KV(props) {
          return h('div', { className: 'xx-kv' }, h('div', { className: 'xx-k' }, props.label), h('div', { className: 'xx-v' }, props.children));
        }
        
        function Banner(props) {
          var cls = 'xx-banner' + (props.ok ? ' xx-ok' : '');
          return h('div', { className: cls, role: props.ok ? 'status' : 'alert' }, props.children);
        }
        
        function Spinner(props) {
          return h('span', { className: 'xx-muted' }, props.text || '…');
        }
        
        // ---------------------------------------------------------------------------
        // 状态面板
        // ---------------------------------------------------------------------------
        function StatusPanel(props) {
          var s = props.status;
          var t = props.t;
          if (!s) return h(Card, null, h(Spinner, { text: t.loading }));
          var mode = s.mode || {};
          var quota = s.quota || {};
          var audit = s.audit || {};
          var policy = s.policy || {};
          var bridge = s.bridge || {};
          var auditStatus = audit.status || {};
          var modeOk = Boolean(mode.valid);
          var quotaOk = Boolean(quota.valid);
          return h(Card, null,
            h('h3', { className: 'xx-title' }, t.status.title,
              h(Pill, { tone: s.connection ? 'ok' : 'warn' }, s.connection ? t.status.connected : t.status.disconnected)),
            h('div', { className: 'xx-grid' },
              h(KV, { label: t.status.plugin }, (s.plugin && s.plugin.title ? s.plugin.title : '星弦') + ' · ' + (s.plugin && s.plugin.version ? s.plugin.version : '?')),
              h(KV, { label: t.status.mode }, h(Pill, { tone: mode.mode === 'free' ? 'warn' : 'ok' }, mode.mode === 'free' ? t.status.modeFree : t.status.modeSafe)),
              h(KV, { label: t.status.quota }, (quota.profile || 'unlimited')),
              h(KV, { label: t.status.enabledTools }, String(s.settings && s.settings.enabledToolCount != null ? s.settings.enabledToolCount : '?')),
              h(KV, { label: t.status.bridge }, bridge.error ? h(Pill, { tone: 'bad' }, String(bridge.error).slice(0, 60)) : h(Pill, { tone: bridge.moduleAvailable ? 'ok' : 'warn' }, bridge.moduleAvailable ? 'ready' : 'module missing')),
              h(KV, { label: t.status.secureGrants }, policy.secretBackedGrants ? t.common.yes : t.common.no),
              h(KV, { label: t.status.hostPorts }, (policy.hostPorts && policy.hostPorts.length ? policy.hostPorts.join(', ') : '—')),
              h(KV, { label: t.status.auditWrites }, String(auditStatus.writes != null ? auditStatus.writes : '0') + ' / ' + String(auditStatus.failures != null ? auditStatus.failures : '0')),
              h(KV, { label: t.status.browser }, (s.settings && s.settings.browserEnabled ? (s.settings.browserHeadless ? 'CDP headless' : 'CDP visible') : 'disabled')),
              h(KV, { label: t.status.desktop }, (s.settings && s.settings.desktopEnabled ? 'worker' : 'disabled')),
              h(KV, { label: t.status.dataRoot }, h('span', { className: 'xx-mono' }, s.dataRoot || '—'))
            ),
            mode.warning ? h('div', { className: 'xx-muted', style: { marginTop: '8px' } }, '⚠ ' + mode.warning) : null,
            quota.warning ? h('div', { className: 'xx-muted', style: { marginTop: '4px' } }, '⚠ ' + quota.warning) : null,
            s.lastUpdatedAt ? h('div', { className: 'xx-muted', style: { marginTop: '8px' } }, t.status.lastUpdated + ' ' + new Date(s.lastUpdatedAt).toLocaleString()) : null
          );
        }
        
        // ---------------------------------------------------------------------------
        // 安全模式与配额面板
        // ---------------------------------------------------------------------------
        function SafetyPanel(props) {
          var s = props.status;
          var t = props.t;
          var [busy, setBusy] = useState('');
          var [message, setMessage] = useState(null);
          var selectedQuota = props.selectedQuota;
          var setSelectedQuota = props.setSelectedQuota;
        
          var doMode = function (nextMode) {
            if (nextMode === 'free') {
              try { if (typeof window !== 'undefined' && typeof window.confirm === 'function' && !window.confirm(t.safety.confirmFree)) return; } catch (e) { /* ignore */ }
            }
            setBusy('mode');
            setMessage(null);
            jsonFetch('/mode', { method: 'POST', body: { mode: nextMode, confirm: true } }).then(function (data) {
              if (data && data.ok) {
                setMessage({ ok: true, text: t.safety.modeChanged + ' → ' + data.mode });
                props.onRefresh();
              } else {
                setMessage({ ok: false, text: t.safety.actionFailed + ': ' + (data && (data.message || data.error) || 'unknown') });
              }
            }).catch(function (err) {
              setMessage({ ok: false, text: t.safety.actionFailed + ': ' + (err && err.message || err) });
            }).finally(function () { setBusy(''); });
          };
        
          var doQuota = function () {
            var profile = selectedQuota;
            if (!profile) return;
            try { if (typeof window !== 'undefined' && typeof window.confirm === 'function' && !window.confirm(t.safety.confirmQuota)) return; } catch (e) { /* ignore */ }
            setBusy('quota');
            setMessage(null);
            jsonFetch('/quota', { method: 'POST', body: { profile: profile, confirm: true } }).then(function (data) {
              if (data && data.ok) {
                setMessage({ ok: true, text: t.safety.quotaChanged + ' → ' + data.profile });
                props.onRefresh();
              } else {
                setMessage({ ok: false, text: t.safety.actionFailed + ': ' + (data && (data.message || data.error) || 'unknown') });
              }
            }).catch(function (err) {
              setMessage({ ok: false, text: t.safety.actionFailed + ': ' + (err && err.message || err) });
            }).finally(function () { setBusy(''); });
          };
        
          var doResume = function () {
            try { if (typeof window !== 'undefined' && typeof window.confirm === 'function' && !window.confirm(t.safety.confirmResume)) return; } catch (e) { /* ignore */ }
            setBusy('resume');
            setMessage(null);
            jsonFetch('/resume', { method: 'POST', body: { confirm: true } }).then(function (data) {
              if (data && data.ok) {
                setMessage({ ok: true, text: t.safety.resumed });
                props.onRefresh();
              } else {
                setMessage({ ok: false, text: t.safety.actionFailed + ': ' + (data && (data.message || data.error) || 'unknown') });
              }
            }).catch(function (err) {
              setMessage({ ok: false, text: t.safety.actionFailed + ': ' + (err && err.message || err) });
            }).finally(function () { setBusy(''); });
          };
        
          if (!s) return h(Card, null, h(Spinner, { text: t.loading }));
          var mode = (s.mode && s.mode.mode) || 'safe';
          var quota = (s.quota && s.quota.profile) || 'unlimited';
          var profiles = (s.quota && s.quota.profiles) || META.quotaProfiles || [];
          var profileKeys = ['standard', 'relaxed', 'unlimited'];
          return h(Card, null,
            h('h3', { className: 'xx-title' }, t.safety.title),
            h('p', { className: 'xx-sub' }, t.safety.hintMode),
            h('div', { className: 'xx-row', style: { marginBottom: '8px' } },
              h('strong', null, t.safety.currentMode),
              h(Pill, { tone: mode === 'free' ? 'warn' : 'ok' }, mode === 'free' ? t.status.modeFree : t.status.modeSafe)
            ),
            h('p', { className: 'xx-muted', style: { margin: '0 0 8px' } }, mode === 'free' ? t.safety.freeDesc : t.safety.safeDesc),
            h('div', { className: 'xx-row' },
              h('button', { className: 'xx-btn', 'data-kind': mode === 'safe' ? 'primary' : undefined, disabled: busy !== '' || mode === 'safe', onClick: function () { doMode('safe'); } }, t.safety.setSafe),
              h('button', { className: 'xx-btn', 'data-kind': mode === 'free' ? 'primary' : undefined, disabled: busy !== '' || mode === 'free', onClick: function () { doMode('free'); } }, t.safety.setFree)
            ),
            h('hr', { style: { border: 0, borderTop: '1px solid rgba(128,128,128,.2)', margin: '14px 0' } }),
            h('p', { className: 'xx-sub' }, t.safety.hintQuota),
            h('div', { className: 'xx-row', style: { marginBottom: '8px' } },
              h('strong', null, t.safety.currentQuota),
              h(Pill, { tone: 'ok' }, quota)
            ),
            h('div', { className: 'xx-grid' },
              profileKeys.map(function (key) {
                var info = (t.safety.profiles && t.safety.profiles[key]) || { label: key, desc: '' };
                return h('div', {
                  key: key,
                  className: 'xx-profile',
                  'data-active': selectedQuota === key ? '1' : '0',
                  role: 'button',
                  tabIndex: 0,
                  onClick: function () { setSelectedQuota(key); },
                  onKeyDown: function (ev) { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); setSelectedQuota(key); } },
                },
                  h('strong', null, info.label),
                  h('span', { className: 'xx-muted' }, info.desc)
                );
              })
            ),
            h('div', { className: 'xx-row', style: { marginTop: '10px' } },
              h('button', { className: 'xx-btn', 'data-kind': 'primary', disabled: busy !== '' || !selectedQuota || selectedQuota === quota, onClick: doQuota }, busy === 'quota' ? t.refreshing : t.safety.changeQuota),
              h('button', { className: 'xx-btn', disabled: busy !== '', onClick: doResume }, busy === 'resume' ? t.refreshing : t.safety.resumeSoftPause)
            ),
            message ? h('div', { style: { marginTop: '10px' } }, h(Banner, { ok: message.ok }, message.text)) : null
          );
        }
        
        // ---------------------------------------------------------------------------
        // 工具列表
        // ---------------------------------------------------------------------------
        function ToolsPanel(props) {
          var s = props.status;
          var t = props.t;
          var [query, setQuery] = useState('');
          var [group, setGroup] = useState('all');
          var defs = META.toolDefs || [];
          var enabledList = (s && s.settings && Array.isArray(s.settings.enabledTools)) ? s.settings.enabledTools : null;
          var enabledSet = useMemo(function () {
            var set = {};
            (enabledList || META.allToolNames || []).forEach(function (n) { set[n] = true; });
            return set;
          }, [enabledList]);
          var filtered = useMemo(function () {
            var q = query.trim().toLowerCase();
            return defs.filter(function (d) {
              if (group !== 'all' && d.group !== group) return false;
              if (!q) return true;
              return String(d.name).toLowerCase().indexOf(q) >= 0 || String(d.title || '').toLowerCase().indexOf(q) >= 0 || String(d.summary || '').toLowerCase().indexOf(q) >= 0;
            });
          }, [query, group, defs]);
          var groups = useMemo(function () {
            var seen = {};
            var out = [];
            defs.forEach(function (d) { if (!seen[d.group]) { seen[d.group] = true; out.push(d.group); } });
            return out;
          }, [defs]);
          var enabledCount = enabledList ? enabledList.length : (s && s.settings ? s.settings.enabledToolCount : 0);
          return h(Card, null,
            h('h3', { className: 'xx-title' }, t.tools.title),
            h('p', { className: 'xx-sub' }, fmt(t.tools.countLabel, { total: defs.length, enabled: enabledCount })),
            h('div', { className: 'xx-row', style: { marginBottom: '8px' } },
              h('input', {
                type: 'text',
                placeholder: t.tools.searchPlaceholder,
                value: query,
                onChange: function (ev) { setQuery(ev.target.value); },
                style: { minWidth: '220px', border: '1px solid rgba(128,128,128,.35)', borderRadius: '7px', padding: '5px 8px', background: 'transparent', color: 'inherit', fontSize: '12.5px' },
              }),
              h('select', {
                value: group,
                onChange: function (ev) { setGroup(ev.target.value); },
                style: { border: '1px solid rgba(128,128,128,.35)', borderRadius: '7px', padding: '5px 8px', background: 'transparent', color: 'inherit', fontSize: '12.5px' },
              }, h('option', { value: 'all' }, t.audit.filterAll),
                groups.map(function (g) {
                  var label = (t.tools.groupLabels && t.tools.groupLabels[g]) || g;
                  return h('option', { key: g, value: g }, label);
                }))
            ),
            h('div', { style: { maxHeight: '360px', overflow: 'auto' } },
              h('table', { className: 'xx-tools-table' },
                h('thead', null, h('tr', null,
                  h('th', null, t.tools.group),
                  h('th', null, 'name'),
                  h('th', null, 'title'),
                  h('th', null, t.tools.enabled),
                  h('th', null, 'flags')
                )),
                h('tbody', null,
                  filtered.map(function (d) {
                    var groupLabel = (t.tools.groupLabels && t.tools.groupLabels[d.group]) || d.group;
                    return h('tr', { key: d.name },
                      h('td', null, groupLabel),
                      h('td', { className: 'xx-mono' }, d.name),
                      h('td', null, d.title || '—'),
                      h('td', null, enabledSet[d.name] ? h(Pill, { tone: 'ok' }, t.tools.enabled) : h(Pill, { tone: 'warn' }, t.tools.disabled)),
                      h('td', null,
                        d.lite ? h(Pill, null, t.tools.lite) : null,
                        ' ',
                        d.readOnly ? h(Pill, { tone: 'ok' }, t.tools.readOnly) : h(Pill, { tone: 'warn' }, t.tools.sideEffect)
                      )
                    );
                  })
                )
              ),
              filtered.length === 0 ? h('div', { className: 'xx-muted', style: { padding: '10px' } }, '—') : null
            )
          );
        }
        
        // ---------------------------------------------------------------------------
        // 设置表单
        // ---------------------------------------------------------------------------
        function fieldLabel(t, key, fallback) {
          return (t.settings.fieldLabels && t.settings.fieldLabels[key]) || fallback || key;
        }
        
        function choiceLabel(t, value) {
          var map = t.settings.choiceLabels || {};
          if (value === 'custom' && map.custom && map.customApp) return map.customApp;
          return map[value] || value;
        }
        
        function clonePlain(obj) {
          var out = {};
          Object.keys(obj || {}).forEach(function (k) { out[k] = obj[k]; });
          return out;
        }
        
        function SettingsPanel(props) {
          var s = props.status;
          var t = props.t;
          var [serverSettings, setServerSettings] = useState(null);
          var [draft, setDraft] = useState(null);
          var [busy, setBusy] = useState(false);
          var [message, setMessage] = useState(null);
          var meta = META.settingsFields || [];
          var schema = META.settingsSchema || {};
        
          useEffect(function () {
            var alive = true;
            jsonFetch('/settings').then(function (data) {
              if (!alive) return;
              if (data && data.ok && data.settings) {
                setServerSettings(data.settings);
                setDraft(clonePlain(data.settings));
              } else if (s && s.settings) {
                setServerSettings(s.settings);
                setDraft(clonePlain(s.settings));
              }
            }).catch(function () {
              if (alive && s && s.settings) { setServerSettings(s.settings); setDraft(clonePlain(s.settings)); }
            });
            return function () { alive = false; };
          }, [s && s.lastUpdatedAt]);
        
          var updateField = function (key, value) {
            setDraft(function (prev) { var next = clonePlain(prev || {}); next[key] = value; return next; });
          };
        
          var save = function () {
            if (!draft) return;
            setBusy(true);
            setMessage(null);
            var patch = {};
            Object.keys(schema).forEach(function (key) {
              if (key === 'quotaProfile') return;
              if (serverSettings && JSON.stringify(draft[key]) !== JSON.stringify(serverSettings[key])) patch[key] = draft[key];
            });
            if (Object.keys(patch).length === 0) {
              setMessage({ ok: true, text: t.settings.saved });
              setBusy(false);
              return;
            }
            jsonFetch('/settings', { method: 'POST', body: { patch: patch, confirm: true } }).then(function (data) {
              if (data && data.ok) {
                setMessage({ ok: true, text: t.settings.saved });
                props.onRefresh();
              } else {
                setMessage({ ok: false, text: t.settings.saveFailed + ': ' + (data && (data.message || data.error) || 'unknown') });
              }
            }).catch(function (err) {
              setMessage({ ok: false, text: t.settings.saveFailed + ': ' + (err && err.message || err) });
            }).finally(function () { setBusy(false); });
          };
        
          var reset = function () {
            try { if (typeof window !== 'undefined' && typeof window.confirm === 'function' && !window.confirm(t.settings.confirmReset)) return; } catch (e) { /* ignore */ }
            var patch = {};
            Object.keys(schema).forEach(function (key) {
              if (key === 'quotaProfile') return;
              patch[key] = schema[key].default;
            });
            setBusy(true);
            jsonFetch('/settings', { method: 'POST', body: { patch: patch, confirm: true } }).then(function (data) {
              if (data && data.ok) {
                setServerSettings(data.settings);
                setDraft(clonePlain(data.settings));
                setMessage({ ok: true, text: t.settings.saved });
                props.onRefresh();
              } else {
                setMessage({ ok: false, text: t.settings.saveFailed });
              }
            }).catch(function (err) {
              setMessage({ ok: false, text: t.settings.saveFailed + ': ' + (err && err.message || err) });
            }).finally(function () { setBusy(false); });
          };
        
          if (!draft) return h(Card, null, h('h3', { className: 'xx-title' }, t.settings.title), h(Spinner, { text: t.loading }));
          return h(Card, null,
            h('h3', { className: 'xx-title' }, t.settings.title),
            h('p', { className: 'xx-sub' }, t.settings.hint),
            meta.map(function (field) {
              var key = field.key;
              var label = fieldLabel(t, key, key);
              var value = draft[key];
              if (field.key === 'quotaProfile') {
                return h('div', { className: 'xx-field', key: key },
                  h('label', null, label),
                  h('div', { className: 'xx-muted' }, t.settings.quotaLiveHint + '（' + String(value || '') + '）')
                );
              }
              if (field.type === 'boolean') {
                return h('div', { className: 'xx-field', key: key },
                  h('label', { className: 'xx-check' },
                    h('input', { type: 'checkbox', checked: Boolean(value), onChange: function (ev) { updateField(key, ev.target.checked); } }),
                    label
                  )
                );
              }
              if (field.type === 'enum') {
                var choices = field.choices || (META.choices && META.choices[key]) || [];
                return h('div', { className: 'xx-field', key: key },
                  h('label', null, label),
                  h('select', { value: value, onChange: function (ev) { updateField(key, ev.target.value); } },
                    choices.map(function (c) { return h('option', { key: c, value: c }, choiceLabel(t, c)); })
                  )
                );
              }
              if (field.type === 'integer') {
                return h('div', { className: 'xx-field', key: key },
                  h('label', null, label + (field.min != null ? ' (' + field.min + '–' + field.max + ')' : '')),
                  h('input', {
                    type: 'number', min: field.min, max: field.max, step: 1, value: value != null ? value : '',
                    onChange: function (ev) { var n = Number(ev.target.value); updateField(key, Number.isFinite(n) ? Math.round(n) : ev.target.value); }
                  })
                );
              }
              if (field.type === 'domains') {
                var textValue = Array.isArray(value) ? value.join('\n') : '';
                return h('div', { className: 'xx-field', key: key },
                  h('label', null, label),
                  h('textarea', {
                    value: textValue, placeholder: t.settings.whitelistPlaceholder,
                    onChange: function (ev) { updateField(key, String(ev.target.value).split(/\r?\n/).map(function (x) { return x.trim(); }).filter(Boolean)); }
                  })
                );
              }
              if (field.type === 'tools') {
                var selected = {};
                (Array.isArray(value) ? value : []).forEach(function (n) { selected[n] = true; });
                var toggleTool = function (name, on) {
                  var set = {};
                  Object.keys(selected).forEach(function (n) { if (selected[n]) set[n] = true; });
                  if (on) set[name] = true; else delete set[name];
                  var list = (META.allToolNames || []).filter(function (n) { return set[n]; });
                  updateField(key, list);
                };
                return h('div', { className: 'xx-field', key: key },
                  h('label', null, label + '（' + (Array.isArray(value) ? value.length : 0) + '）'),
                  h('div', { className: 'xx-muted' }, t.settings.unsupportedField + ' · ' + t.settings.readOnlyHere),
                  h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '6px 12px', marginTop: '4px' } },
                    (META.allToolNames || []).map(function (name) {
                      return h('label', { key: name, className: 'xx-check' },
                        h('input', { type: 'checkbox', checked: Boolean(selected[name]), onChange: function (ev) { toggleTool(name, ev.target.checked); } }),
                        h('span', { className: 'xx-mono' }, name)
                      );
                    })
                  )
                );
              }
              // text
              return h('div', { className: 'xx-field', key: key },
                h('label', null, label + (field.maxLength ? ' (≤' + field.maxLength + ')' : '')),
                h('input', { type: 'text', value: value != null ? String(value) : '', maxLength: field.maxLength || undefined, onChange: function (ev) { updateField(key, ev.target.value); } })
              );
            }),
            h('div', { className: 'xx-row', style: { marginTop: '10px' } },
              h('button', { className: 'xx-btn', 'data-kind': 'primary', disabled: busy, onClick: save }, busy ? t.settings.saving : t.settings.save),
              h('button', { className: 'xx-btn', disabled: busy, onClick: reset }, t.settings.reset)
            ),
            message ? h('div', { style: { marginTop: '10px' } }, h(Banner, { ok: message.ok }, message.text)) : null
          );
        }
        
        // ---------------------------------------------------------------------------
        // 审计面板
        // ---------------------------------------------------------------------------
        function AuditPanel(props) {
          var t = props.t;
          var [records, setRecords] = useState(null);
          var [error, setError] = useState(null);
          var [kind, setKind] = useState('');
          var load = useCallback(function () {
            var qs = '?limit=100' + (kind ? '&kind=' + encodeURIComponent(kind) : '');
            jsonFetch('/audit' + qs).then(function (data) {
              if (data && data.ok) { setRecords(data.records || []); setError(null); }
              else { setError((data && (data.message || data.error)) || 'failed'); }
            }).catch(function (err) { setError(String(err && err.message || err)); });
          }, [kind]);
          useEffect(function () { load(); }, [load]);
          return h(Card, null,
            h('h3', { className: 'xx-title' }, t.audit.title,
              h('span', { className: 'xx-row' },
                h('select', {
                  value: kind, onChange: function (ev) { setKind(ev.target.value); },
                  style: { border: '1px solid rgba(128,128,128,.35)', borderRadius: '7px', padding: '3px 6px', background: 'transparent', color: 'inherit', fontSize: '12px' }
                },
                  h('option', { value: '' }, t.audit.filterAll),
                  ['tool', 'soft_limit', 'approval', 'deny', 'mode', 'quota', 'event'].map(function (k) { return h('option', { key: k, value: k }, k); })
                ),
                h('button', { className: 'xx-btn', onClick: load }, t.refresh)
              )
            ),
            h('p', { className: 'xx-sub' }, t.audit.hint),
            error ? h(Banner, { ok: false }, error) : null,
            records === null ? h(Spinner, { text: t.loading }) :
              records.length === 0 ? h('div', { className: 'xx-muted' }, t.audit.empty) :
                h('div', { style: { maxHeight: '360px', overflow: 'auto' } },
                  h('table', { className: 'xx-audit' },
                    h('thead', null, h('tr', null,
                      h('th', null, t.audit.time), h('th', null, t.audit.kind), h('th', null, t.audit.tool),
                      h('th', null, t.audit.ok), h('th', null, t.audit.duration), h('th', null, t.audit.error)
                    )),
                    h('tbody', null, records.map(function (r, idx) {
                      var ts = r.ts ? new Date(r.ts).toLocaleTimeString() : '—';
                      var ok = r.ok;
                      return h('tr', { key: String(r.seq || idx) + ':' + String(r.ts || idx) },
                        h('td', { className: 'xx-mono' }, ts),
                        h('td', null, String(r.kind || '—')),
                        h('td', { className: 'xx-mono' }, String(r.tool || '—')),
                        h('td', null, ok === undefined ? '—' : (ok ? t.audit.success : t.audit.failed)),
                        h('td', null, r.durationMs != null ? Math.round(r.durationMs) + ' ms' : '—'),
                        h('td', { className: 'xx-err' }, String(r.error || r.code || r.reason || '—').slice(0, 160))
                      );
                    }))
                  )
                )
          );
        }
        
        // ---------------------------------------------------------------------------
        // 诊断面板
        // ---------------------------------------------------------------------------
        function DiagnosticsPanel(props) {
          var t = props.t;
          var [diag, setDiag] = useState(null);
          var [error, setError] = useState(null);
          var [copied, setCopied] = useState(false);
          var [extra, setExtra] = useState(null);
          var [extraBusy, setExtraBusy] = useState('');
          var load = useCallback(function () {
            jsonFetch('/diagnostics').then(function (data) {
              if (data && data.ok) { setDiag(data.diagnostics || data); setError(null); }
              else setError((data && (data.message || data.error)) || 'failed');
            }).catch(function (err) { setError(String(err && err.message || err)); });
          }, []);
          useEffect(function () { load(); }, [load]);
          var runExtra = function (kind) {
            setExtraBusy(kind);
            setExtra(null);
            var p = kind === 'vision' ? jsonFetch('/vision-check', { method: 'POST' })
              : kind === 'browser' ? jsonFetch('/browser-check')
              : kind === 'report' ? jsonFetch('/problem-report')
              : kind === 'update' ? jsonFetch('/update-check', { method: 'POST', body: { force: true, confirm: true } })
              : jsonFetch('/host-compat');
            p.then(function (data) { setExtra({ kind: kind, data: data }); }).catch(function (err) { setExtra({ kind: kind, error: String(err && err.message || err) }); }).finally(function () { setExtraBusy(''); });
          };
        
          var copy = function () {
            var text = JSON.stringify(diag || {}, null, 2);
            try {
              if (navigator.clipboard && navigator.clipboard.writeText) {
                navigator.clipboard.writeText(text).then(function () { setCopied(true); setTimeout(function () { setCopied(false); }, 1500); });
              }
            } catch (e) { /* ignore */ }
          };
        
          return h(Card, null,
            h('h3', { className: 'xx-title' }, t.diagnostics.title,
              h('span', { className: 'xx-row' },
                h('button', { className: 'xx-btn', onClick: copy, disabled: !diag }, copied ? t.diagnostics.copied : t.diagnostics.copy),
                h('button', { className: 'xx-btn', onClick: load }, t.refresh)
              )
            ),
            h('p', { className: 'xx-sub' }, t.diagnostics.hint),
            h('div', { className: 'xx-row', style: { marginBottom: '10px', flexWrap: 'wrap' } },
              h('button', { className: 'xx-btn', disabled: extraBusy !== '', onClick: function () { runExtra('vision'); } }, extraBusy === 'vision' ? '…' : (t.diagnostics.vision || '视觉检查')),
              h('button', { className: 'xx-btn', disabled: extraBusy !== '', onClick: function () { runExtra('browser'); } }, extraBusy === 'browser' ? '…' : (t.diagnostics.browser || '浏览器检查')),
              h('button', { className: 'xx-btn', disabled: extraBusy !== '', onClick: function () { runExtra('update'); } }, extraBusy === 'update' ? '…' : (t.diagnostics.update || '检查更新')),
              h('button', { className: 'xx-btn', disabled: extraBusy !== '', onClick: function () { runExtra('report'); } }, extraBusy === 'report' ? '…' : (t.diagnostics.report || '问题报告')),
              h('button', { className: 'xx-btn', disabled: extraBusy !== '', onClick: function () { runExtra('compat'); } }, extraBusy === 'compat' ? '…' : (t.diagnostics.compat || '宿主兼容'))
            ),
            error ? h(Banner, { ok: false }, error) : null,
            extra ? h(Card, null,
              h('h4', { className: 'xx-title' }, String(extra.kind)),
              extra.error ? h(Banner, { ok: false }, extra.error) : h('pre', { className: 'xx-pre xx-mono' }, JSON.stringify(extra.data, null, 2))
            ) : null,
            diag ? h('pre', { className: 'xx-pre xx-mono' }, JSON.stringify(diag, null, 2)) : h(Spinner, { text: t.loading })
          );
        }
        
        // ---------------------------------------------------------------------------
        // 主页面
        // ---------------------------------------------------------------------------
        function SummaryCard(props) {
          var t = getStrings(pickLocale());
          return h('span', { 'data-xx-summary': true },
            t.pluginDescription + ' ',
            h('span', { style: { color: 'var(--dsw-alias-label-link,#71a7ff)' } }, t.openSettings)
          );
        }
        
        // 插件页条目：DSH 的 plugins.item 会分别用 view='summary' 和 view='page' 渲染；
        // 之前星弦忽略 view 总是返回完整六页签面板，既和其他插件不一样，点开还会出现两份面板。
        function MainPage(props) {
          var view = props && props.view;
          if (view === 'summary') return h(SummaryCard, props);
          return h(FullPage, props);
        }
        
        // 左侧栏底部模式按钮：显示星弦当前模式，点击切换 safe/free。
        function SidebarModeButton(props) {
          var t = getStrings(pickLocale());
          var [mode, setMode] = useState(null);
          var [busy, setBusy] = useState(false);
          useEffect(function () {
            var alive = true;
            jsonFetch('/status').then(function (data) {
              if (!alive) return;
              if (data && data.ok && data.mode) setMode(data.mode.mode === 'free' ? 'free' : 'safe');
            }).catch(function () { /* ignore */ });
            return function () { alive = false; };
          }, []);
          var toggle = function () {
            if (busy) return;
            var next = mode === 'free' ? 'safe' : 'free';
            if (next === 'free') {
              try { if (typeof window !== 'undefined' && typeof window.confirm === 'function' && !window.confirm(t.safety.confirmFree)) return; } catch (e) { /* ignore */ }
            }
            setBusy(true);
            jsonFetch('/mode', { method: 'POST', body: { mode: next, confirm: true } }).then(function (data) {
              if (data && data.ok) setMode(data.mode === 'free' ? 'free' : 'safe');
            }).catch(function () { /* ignore */ }).finally(function () { setBusy(false); });
          };
          var modeText = mode === 'free' ? t.sidebar.free : t.sidebar.safe;
          var wide = !props || props.wide !== false;
          return h('button', {
            type: 'button', className: 'xx-side-mode', disabled: busy, onClick: toggle,
            title: t.sidebar.switchHint, 'aria-label': t.sidebar.label + ' · ' + modeText,
            style: {
              display: 'inline-flex', alignItems: 'center', gap: '6px',
              border: '1px solid var(--xx-border,rgba(128,128,128,.35))', background: 'rgba(128,128,128,.08)', color: 'inherit',
              borderRadius: '8px', padding: '4px 8px', cursor: busy ? 'default' : 'pointer', fontSize: '12px', lineHeight: 1.3,
              opacity: busy ? 0.5 : 1, whiteSpace: 'nowrap',
            },
          }, wide ? (t.sidebar.label + ' · ' + modeText) : '星');
        }
        
        function FullPage(props) {
          var [localeKey, setLocaleKey] = useState(pickLocale);
          var t = getStrings(localeKey);
          var [status, setStatus] = useState(null);
          var [error, setError] = useState(null);
          var [loading, setLoading] = useState(false);
          var [tab, setTab] = useState('status');
          var [selectedQuota, setSelectedQuota] = useState(null);
          var [updateReady, setUpdateReady] = useState(null);
        
          var checkUpdate = useCallback(function () {
            jsonFetch('/update-ready').then(function (data) {
              if (data && data.updateAvailable) setUpdateReady(data);
            }).catch(function () { /* ignore */ });
          }, []);
          useEffect(function () { checkUpdate(); }, [checkUpdate]);
        
          var refresh = useCallback(function () {
            setLoading(true);
            jsonFetch('/status').then(function (data) {
              if (data && data.ok) {
                var stamped = Object.assign({}, data, { lastUpdatedAt: Date.now() });
                setStatus(stamped);
                setError(null);
                setSelectedQuota(function (prev) { return prev || (data.quota && data.quota.profile) || 'unlimited'; });
              } else {
                setError((data && (data.message || data.error)) || t.loadFailed);
              }
            }).catch(function (err) {
              setError(String(err && err.message || err));
            }).finally(function () { setLoading(false); });
          }, [localeKey]);
        
          useEffect(function () { installStyles(); }, []);
          useEffect(function () { refresh(); }, [refresh]);
        
          // 尝试从 DSH 客户端上下文读取界面语言；失败不影响默认检测
          var ctx = props && props.__ctx;
          useEffect(function () {
            try {
              if (ctx && ctx.locale) {
                var cur = typeof ctx.locale.current === 'function' ? ctx.locale.current() : (ctx.locale.current || ctx.locale.value);
                if (typeof cur === 'string' && cur) setLocaleKey(/^en/i.test(cur) ? 'en' : 'zh');
              }
            } catch (e) { /* ignore */ }
          }, [ctx]);
        
          var tabs = [
            ['status', t.tabs.status],
            ['safety', t.tabs.safety],
            ['tools', t.tabs.tools],
            ['settings', t.tabs.settings],
            ['audit', t.tabs.audit],
            ['diagnostics', t.tabs.diagnostics],
          ];
        
          return h('div', { className: 'xx-root' },
            h('div', { className: 'xx-row', style: { justifyContent: 'space-between' } },
              h('div', null,
                h('strong', { style: { fontSize: '16px' } }, t.pluginName),
                h('span', { className: 'xx-muted', style: { marginLeft: '8px' } }, t.pluginSubtitle)
              ),
              h('button', { className: 'xx-btn', disabled: loading, onClick: refresh }, loading ? t.refreshing : t.refresh)
            ),
            error ? h(Banner, { ok: false }, t.loadFailed + ': ' + error) : null,
            updateReady ? h(Banner, { ok: true }, (t.status.updateAvailable || '发现新版本') + ': ' + updateReady.latestVersion + (updateReady.hint ? ' — ' + updateReady.hint : '')) : null,
            h('div', { className: 'xx-tabs', role: 'tablist' },
              tabs.map(function (pair) {
                return h('button', {
                  key: pair[0], className: 'xx-tab', role: 'tab', 'data-active': tab === pair[0] ? '1' : '0',
                  'aria-selected': tab === pair[0] ? 'true' : 'false',
                  onClick: function () { setTab(pair[0]); },
                }, pair[1]);
              })
            ),
            tab === 'status' ? h(StatusPanel, { status: status, t: t }) : null,
            tab === 'safety' ? h(SafetyPanel, { status: status, t: t, onRefresh: refresh, selectedQuota: selectedQuota, setSelectedQuota: setSelectedQuota }) : null,
            tab === 'tools' ? h(ToolsPanel, { status: status, t: t }) : null,
            tab === 'settings' ? h(SettingsPanel, { status: status, t: t, onRefresh: refresh }) : null,
            tab === 'audit' ? h(AuditPanel, { t: t }) : null,
            tab === 'diagnostics' ? h(DiagnosticsPanel, { t: t }) : null,
            h('div', { className: 'xx-footer' },
              h('span', { className: 'xx-muted' }, '星弦 · dsh-xingxian ' + (META.version || '')),
              h('span', { className: 'xx-muted' }, status && status.lastUpdatedAt ? (t.status.lastUpdated + ' ' + new Date(status.lastUpdatedAt).toLocaleTimeString()) : '')
            )
          );
        }
        
        // ---------------------------------------------------------------------------
        // DSH 入口
        // ---------------------------------------------------------------------------
        function apply(ctx) {
          try { installStyles(); } catch (e) { /* ignore */ }
          var makeInjected = function () { return { __ctx: ctx }; };
          try {
            if (ctx && ctx.slots && typeof ctx.slots.inject === 'function') {
              ctx.slots.inject('settings.section', function () {
                return ctx.slots.register({
                  name: 'settings.section', id: 'xingxian', order: 16,
                  label: function () { return getStrings().nav; },
                  locale: 'xingxian.settings', inject: makeInjected,
                }, MainPage);
              });
              ctx.slots.inject('plugins.item', function () {
                return ctx.slots.register({
                  name: 'plugins.item', id: 'xingxian', order: 30,
                  label: function () { return getStrings().nav; },
                  locale: 'xingxian.settings', inject: makeInjected,
                }, MainPage);
              });
              ctx.slots.inject('sidebar.footer.action', function () {
                return ctx.slots.register({
                  name: 'sidebar.footer.action', id: 'xingxian-mode', order: 11,
                  label: function () { return getStrings().nav; },
                }, SidebarModeButton);
              });
            }
          } catch (e) {
            try { ctx && ctx.logger && ctx.logger.warn && ctx.logger.warn('dsh-xingxian client: slot registration skipped: ' + (e && e.message || e)); } catch (e2) { /* ignore */ }
          }
        }
        
        function inject() {
          try {
            if (typeof window !== 'undefined' && typeof navigator !== 'undefined' && navigator.language) {
              return navigator.language.indexOf('zh') === 0 ? ['locale:zh-CN'] : ['locale:en-US'];
            }
          } catch (e) { /* ignore */ }
          return [];
        }
        
        var __xxClientExports = { apply: apply, inject: ['slots', 'locale'] };
        return __xxClientExports;
      })();
      return __exports;
    }
  });
})();
