// 星弦 · 工具目录（元数据单一真相源）
// 每个工具的名称、分组、只读/破坏性/幂等/开放世界标注、lite 归属、UI 顺序都从这里取。
// schema-defs.mjs 用这里的分组与元数据组装 MCP 工具定义；预设与描述一致性由测试断言。

export const TOOL_GROUPS = Object.freeze({
  observe: { label: '观察', description: '读取界面/窗口/画面/OCR，不产生副作用' },
  input: { label: '交互', description: '鼠标、键盘、UIA 控件动作' },
  window: { label: '窗口', description: '窗口激活/移动/关闭与程序启动' },
  system: { label: '系统', description: '终端/文件/进程/剪贴板/注册表/服务/通知' },
  browser: { label: '浏览器', description: '隔离 profile 的 Chromium CDP 通道' },
  compose: { label: '组合', description: '批量与等待' },
  govern: { label: '治理', description: '工具发现、审计查询、安全模式只读、人工引导' },
});

// lite 预设工具表（必须与 README 一致，测试断言）
export const LITE_TOOLS = Object.freeze([
  'health', 'snapshot', 'list_windows', 'find', 'ocr', 'screenshot', 'wait_for',
  'click', 'scroll', 'type_text', 'keypress', 'launch_app',
  'batch', 'wait', 'tools', 'user_guide',
]);

export const TOOL_DEFS = Object.freeze([
  // ---------------- 观察 ----------------
  { name: 'health', group: 'observe', title: '健康检查', readOnly: true, idempotent: true, summary: '后端/DPI/多屏/模式/配额/OCR/浏览器状态' },
  { name: 'snapshot', group: 'observe', title: '界面快照', readOnly: true, idempotent: true, summary: '截图 + 有界 UIA 树（summary/full、增量 delta、标注）' },
  { name: 'accessibility_tree', group: 'observe', title: '无障碍树', readOnly: true, idempotent: true, summary: '仅 UIA 树（有界/缓存/增量）' },
  { name: 'list_windows', group: 'observe', title: '窗口列表', readOnly: true, idempotent: true, summary: '顶层窗口枚举（z-order、PID、矩形、最小化）' },
  { name: 'find', group: 'observe', title: '查找控件', readOnly: true, idempotent: true, summary: '按文本/角色/条件查找控件，UIA 稀疏时回退 OCR' },
  { name: 'element_info', group: 'observe', title: '元素详情', readOnly: true, idempotent: true, summary: '元素模式、可操作点、遮挡信息' },
  { name: 'ocr', group: 'observe', title: '屏幕 OCR', readOnly: true, idempotent: true, summary: 'Windows.Media.Ocr 识别（带屏幕物理坐标）' },
  { name: 'screenshot', group: 'observe', title: '截图', readOnly: true, idempotent: true, summary: '多屏/窗口裁剪/zoom 区域放大/黑帧检测' },
  { name: 'wait_for', group: 'observe', title: '等待条件', readOnly: true, idempotent: true, summary: '等待窗口/元素/文本出现或消失' },

  // ---------------- 交互 ----------------
  { name: 'click', group: 'input', title: '点击', readOnly: false, destructive: false, idempotent: false, summary: 'elementId 或坐标点击（左右中键、双击、物理/后台）' },
  { name: 'double_click', group: 'input', title: '双击', readOnly: false, destructive: false, idempotent: false, summary: '元素或坐标双击' },
  { name: 'move', group: 'input', title: '移动鼠标', readOnly: false, destructive: false, idempotent: true, summary: '移动鼠标到元素或坐标（可设步数）' },
  { name: 'drag', group: 'input', title: '拖拽', readOnly: false, destructive: false, idempotent: false, summary: '从 from 拖到 to（元素或坐标）' },
  { name: 'scroll', group: 'input', title: '滚轮', readOnly: false, destructive: false, idempotent: false, summary: '元素/坐标/当前光标处滚轮（垂直/水平）' },
  { name: 'type_text', group: 'input', title: '输入文本', readOnly: false, destructive: false, idempotent: false, summary: '文本输入（uia-value/sendinput/clipboard/background）' },
  { name: 'keypress', group: 'input', title: '按键', readOnly: false, destructive: false, idempotent: false, summary: '组合键、长按、键序列' },
  { name: 'focus', group: 'input', title: '聚焦', readOnly: false, destructive: false, idempotent: true, summary: '聚焦元素或激活窗口' },
  { name: 'invoke', group: 'input', title: '调用控件', readOnly: false, destructive: false, idempotent: false, summary: 'UIA Invoke/Toggle/Select/Expand 模式动作' },
  { name: 'set_value', group: 'input', title: '写控件值', readOnly: false, destructive: false, idempotent: true, summary: 'UIA ValuePattern 写值并回读' },

  // ---------------- 窗口 ----------------
  { name: 'activate_window', group: 'window', title: '激活窗口', readOnly: false, destructive: false, idempotent: true, summary: '按标题/进程/句柄激活窗口' },
  { name: 'move_window', group: 'window', title: '移动窗口', readOnly: false, destructive: false, idempotent: true, summary: '移动/缩放/最大化/最小化/还原窗口' },
  { name: 'close_window', group: 'window', title: '关闭窗口', readOnly: false, destructive: true, idempotent: false, summary: '向窗口发送关闭（WM_CLOSE）' },
  { name: 'launch_app', group: 'window', title: '启动程序', readOnly: false, destructive: false, idempotent: false, openWorld: true, summary: '启动程序（带参数或 .lnk 需确认）' },

  // ---------------- 系统 ----------------
  { name: 'terminal', group: 'system', title: '终端命令', readOnly: false, destructive: true, idempotent: false, openWorld: true, summary: 'PowerShell/cmd 执行一次命令（超时 + 进程树终止）' },
  { name: 'file', group: 'system', title: '文件操作', readOnly: false, destructive: true, idempotent: false, summary: 'read/write/append/list/stat/hash/mkdir/copy/move/delete/exists' },
  { name: 'process', group: 'system', title: '进程', readOnly: false, destructive: true, idempotent: false, summary: 'list/start/kill/tree' },
  { name: 'clipboard', group: 'system', title: '剪贴板', readOnly: false, destructive: false, idempotent: true, summary: 'get/set/clear' },
  { name: 'registry', group: 'system', title: '注册表', readOnly: false, destructive: true, idempotent: false, summary: 'get/set/delete/list（机器级写需确认）' },
  { name: 'service', group: 'system', title: '服务', readOnly: false, destructive: true, idempotent: false, summary: 'list/query/start/stop/restart（启停需确认）' },
  { name: 'notify', group: 'system', title: '系统通知', readOnly: false, destructive: false, idempotent: false, summary: 'Windows Toast 通知' },

  // ---------------- 浏览器 ----------------
  { name: 'browser', group: 'browser', title: '浏览器', readOnly: false, destructive: false, idempotent: false, openWorld: true, summary: 'CDP：status/launch/tabs/open/close/navigate/snapshot/find/click/type/press/text/screenshot/wait/back/forward/reload/select/hover' },

  // ---------------- 组合 ----------------
  { name: 'batch', group: 'compose', title: '批量执行', readOnly: false, destructive: false, idempotent: false, summary: '多步顺序执行 + 一次观察（支持 target/expect/工作流）' },
  { name: 'wait', group: 'compose', title: '等待', readOnly: true, idempotent: true, summary: '等待指定毫秒（受软上限整形）' },

  // ---------------- 治理 ----------------
  { name: 'tools', group: 'govern', title: '工具管理', readOnly: true, idempotent: true, summary: 'list/describe/enable/disable/reset 工具发现' },
  { name: 'audit', group: 'govern', title: '审计查询', readOnly: true, idempotent: true, summary: '查询最近审计记录（limit/kind/tool）' },
  { name: 'safety_mode', group: 'govern', title: '安全模式（只读）', readOnly: true, idempotent: true, summary: '只读当前 safe/free 模式与软配额；切换只能由用户在设置页完成' },
  { name: 'user_guide', group: 'govern', title: '人工引导', readOnly: false, destructive: false, idempotent: false, summary: '请用户用真实鼠标指向/点击目标，返回屏幕物理坐标' },
]);

export const TOOL_NAMES = Object.freeze(TOOL_DEFS.map((t) => t.name));
export const TOOL_BY_NAME = Object.freeze(Object.fromEntries(TOOL_DEFS.map((t) => [t.name, Object.freeze({ ...t, lite: LITE_TOOLS.includes(t.name) })])));

export const TOOL_PRESETS = Object.freeze({
  full: TOOL_NAMES,
  lite: LITE_TOOLS,
  lazy: Object.freeze(['tools']),
});

export const DESKTOP_ONLY_TOOLS = Object.freeze(new Set(TOOL_DEFS.filter((t) => t.group === 'observe' || t.group === 'input' || t.group === 'window').map((t) => t.name)));
export const MANAGEMENT_TOOLS = Object.freeze(new Set(['health', 'tools', 'audit', 'safety_mode', 'wait']));

// 桌面通道工具（走 worker）；其余由 Node 直接处理或转发
export const WORKER_TOOLS = Object.freeze(new Set([
  'health', 'snapshot', 'accessibility_tree', 'list_windows', 'find', 'element_info', 'ocr', 'screenshot', 'wait_for',
  'click', 'double_click', 'move', 'drag', 'scroll', 'type_text', 'keypress', 'focus', 'invoke', 'set_value',
  'activate_window', 'move_window', 'close_window', 'launch_app', 'user_guide', 'clipboard',
]));

export const INPUT_TOOLS = Object.freeze(new Set([
  'click', 'double_click', 'move', 'drag', 'scroll', 'type_text', 'keypress', 'focus', 'invoke', 'set_value', 'activate_window', 'move_window', 'close_window', 'launch_app',
]));

export function isToolName(name) {
  return Object.hasOwn(TOOL_BY_NAME, name);
}

export function toolsForPreset(preset, customList = null) {
  if (preset === 'custom') {
    const picked = Array.isArray(customList) ? [...new Set(customList.filter((n) => isToolName(n)))] : [];
    return picked.includes('tools') ? picked : ['tools', ...picked];
  }
  const list = TOOL_PRESETS[preset] ?? TOOL_PRESETS.full;
  return [...list];
}

export function annotationsFor(def) {
  return {
    title: def.title,
    readOnlyHint: Boolean(def.readOnly),
    destructiveHint: Boolean(def.destructive),
    idempotentHint: Boolean(def.idempotent),
    openWorldHint: Boolean(def.openWorld),
  };
}

export function catalogSummary() {
  const groups = {};
  for (const def of TOOL_DEFS) {
    groups[def.group] = (groups[def.group] ?? 0) + 1;
  }
  return {
    total: TOOL_DEFS.length,
    lite: LITE_TOOLS.length,
    groups,
    names: [...TOOL_NAMES],
  };
}