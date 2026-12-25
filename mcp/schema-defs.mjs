// 星弦 · 工具 schema 与描述（与 catalog.mjs 同源组装）
// 描述文字中的所有数字上限都引用 LIMITS 常量；测试断言 prose 数字 == schema 上限。

import { TOOL_DEFS, TOOL_BY_NAME, annotationsFor } from './catalog.mjs';
import { QUOTA_PROFILES } from './soft-limits.mjs';

export const LIMITS = Object.freeze({
  MAX_NODES: 20000,
  DEFAULT_NODES: 1000,
  MAX_DEPTH: 32,
  DEFAULT_DEPTH: 8,
  TREE_TIMEOUT_MAX: 30000,
  TREE_TIMEOUT_DEFAULT: 5000,
  MAX_BYTES_MAX: 2_000_000,
  MAX_BYTES_DEFAULT: 2000,
  SCREENSHOT_WIDTH_MAX: 7680,
  SCREENSHOT_WIDTH_DEFAULT: 1600,
  OCR_WIDTH_MAX: 7680,
  OCR_SCALE_MAX: 3,
  WINDOW_LIST_MAX: 500,
  WINDOW_LIST_DEFAULT: 50,
  FIND_RESULTS_MAX: 100,
  FIND_RESULTS_DEFAULT: 10,
  FIND_TIMEOUT_MAX: 15000,
  WAIT_MAX_MS: 120000,
  WAIT_FOR_MAX_MS: 60000,
  WAIT_FOR_DEFAULT_MS: 10000,
  SCROLL_AMOUNT_MAX: 50,
  DRAG_STEPS_MAX: 200,
  MOVE_STEPS_MAX: 100,
  KEY_HOLD_MAX: 10000,
  KEY_REPEAT_MAX: 50,
  TEXT_MAX: 20000,
  TYPE_INTERVAL_MAX: 1000,
  TERMINAL_TIMEOUT_DEFAULT: 30000,
  TERMINAL_TIMEOUT_MAX: 600000,
  TERMINAL_OUTPUT_MAX: 4_000_000,
  TERMINAL_OUTPUT_DEFAULT: 262144,
  FILE_READ_MAX: 2_000_000,
  FILE_CONTENT_MAX: 4_000_000,
  BATCH_STEPS_MAX: 500,
  BATCH_TIMEOUT_DEFAULT: 30000,
  BATCH_TIMEOUT_MAX: 600000,
  BATCH_OBSERVE_BYTES_DEFAULT: 65536,
  AUDIT_LIMIT_MAX: 500,
  AUDIT_LIMIT_DEFAULT: 50,
  AUDIT_BYTES_MAX: 400_000,
  GUIDE_SECONDS_MAX: 60,
  GUIDE_SECONDS_DEFAULT: 15,
  BROWSER_TEXT_MAX: 200000,
  BROWSER_WAIT_MAX: 60000,
  BROWSER_TABS_MAX: 100,
  PROCESS_LIST_MAX: 1000,
  REGISTRY_LIST_MAX: 2000,
  SERVICE_LIST_MAX: 500,
  NOTIFY_LEN_MAX: 500,
});

const S = (description, extra = {}) => ({ type: 'string', description, ...extra });
const I = (description, extra = {}) => ({ type: 'integer', description, ...extra });
const N = (description, extra = {}) => ({ type: 'number', description, ...extra });
const B = (description, extra = {}) => ({ type: 'boolean', description, ...extra });
const E = (values, description, extra = {}) => ({ type: 'string', enum: [...values], description, ...extra });
const ARR = (items, description, extra = {}) => ({ type: 'array', items, description, ...extra });
const OBJ = (description, properties = {}, extra = {}) => ({ type: 'object', description, properties, ...extra });

const COORD = (description = '屏幕物理像素坐标（per-monitor-v2 DPI aware；原点为虚拟桌面左上角）') => OBJ(description, {
  x: N('X 物理像素'),
  y: N('Y 物理像素'),
}, { required: ['x', 'y'], additionalProperties: false });

const ELEMENT_OR_POINT = (what) => ({
  anyOf: [
    { type: 'object', required: ['elementId'], properties: { elementId: S('UIA 元素 id（来自 snapshot/accessibility_tree/find）') }, additionalProperties: false },
    { type: 'object', required: ['x', 'y'], properties: { x: N('X 物理像素'), y: N('Y 物理像素') }, additionalProperties: false },
  ],
  description: what,
});

const WINDOW_SELECTOR = {
  windowId: I('窗口句柄（HWND，来自 list_windows/snapshot）', { minimum: 1, maximum: 4294967295 }),
  title: S('窗口标题（精确或包含匹配，配合 titleMatch）', { maxLength: 512 }),
  titleContains: S('窗口标题包含的文本（不区分大小写）', { maxLength: 512 }),
  processName: S('进程名（如 notepad.exe）', { maxLength: 260 }),
  titleMatch: E(['contains', 'exact', 'prefix'], '标题匹配方式，默认 contains'),
};

const WINDOW_TARGET = {
  anyOf: [
    { type: 'object', required: ['windowId'], properties: { windowId: { type: 'integer', minimum: 1 } } },
    { type: 'object', required: ['title'], properties: { title: { type: 'string', minLength: 1 } } },
    { type: 'object', required: ['titleContains'], properties: { titleContains: { type: 'string', minLength: 1 } } },
    { type: 'object', required: ['processName'], properties: { processName: { type: 'string', minLength: 1 } } },
  ],
};

const MODIFIERS = ARR(E(['ctrl', 'shift', 'alt', 'win'], '修饰键'), '点击时按住的修饰键', { uniqueItems: true });

const TOOL_INPUTS = {
  health: OBJ('无参数；返回后端、DPI、显示器、模式、配额、OCR、浏览器与 worker 状态。', {}, { additionalProperties: false }),

  snapshot: OBJ(
    `界面快照：截图（若 includeScreenshot 且后端支持）+ 有界 UIA 树。mode=summary 精简节点，actionable 仅可交互节点，full 完整；` +
    `maxNodes<=${LIMITS.MAX_NODES}，maxDepth<=${LIMITS.MAX_DEPTH}，treeTimeoutMs<=${LIMITS.TREE_TIMEOUT_MAX}；` +
    `默认同时受当前软配额档位整形（超限只整形并返回 softLimit）。`,
    {
      mode: E(['summary', 'actionable', 'full'], '树输出档位，默认 summary'),
      maxNodes: I(`UIA 最大节点数（1-${LIMITS.MAX_NODES}）`, { minimum: 1, maximum: LIMITS.MAX_NODES }),
      maxDepth: I(`UIA 最大深度（1-${LIMITS.MAX_DEPTH}）`, { minimum: 1, maximum: LIMITS.MAX_DEPTH }),
      treeTimeoutMs: I(`UIA 遍历超时毫秒（100-${LIMITS.TREE_TIMEOUT_MAX}）`, { minimum: 100, maximum: LIMITS.TREE_TIMEOUT_MAX }),
      maxBytes: I(`观察文本字节预算（${LIMITS.MAX_BYTES_DEFAULT}-${LIMITS.MAX_BYTES_MAX}；0 不整形）`, { minimum: 0, maximum: LIMITS.MAX_BYTES_MAX }),
      includeScreenshot: B('是否附带截图，默认 true'),
      windowId: I('只截取/观察该窗口（HWND）', { minimum: 1, maximum: 4294967295 }),
      maxWidth: I(`截图缩放后最大宽度（0=原图，<=${LIMITS.SCREENSHOT_WIDTH_MAX}）`, { minimum: 0, maximum: LIMITS.SCREENSHOT_WIDTH_MAX }),
      delta: B('是否只返回相对上次快照的变化节点（增量），默认 false'),
      annotate: B('是否在截图上标注可交互元素序号与框，默认 false'),
      foregroundOnly: B('只遍历前台窗口的 UIA 树，默认 false（整桌面）'),
      refresh: B('忽略缓存重新抓取（默认抓取后更新缓存）'),
    },
    { additionalProperties: false },
  ),

  accessibility_tree: OBJ(
    `只读 UIA 树（无截图）。maxNodes<=${LIMITS.MAX_NODES}，maxDepth<=${LIMITS.MAX_DEPTH}，treeTimeoutMs<=${LIMITS.TREE_TIMEOUT_MAX}；` +
    `支持 delta 增量与缓存复用。`,
    {
      mode: E(['summary', 'actionable', 'full'], '输出档位，默认 summary'),
      maxNodes: I(`最大节点数（1-${LIMITS.MAX_NODES}）`, { minimum: 1, maximum: LIMITS.MAX_NODES }),
      maxDepth: I(`最大深度（1-${LIMITS.MAX_DEPTH}）`, { minimum: 1, maximum: LIMITS.MAX_DEPTH }),
      treeTimeoutMs: I(`遍历超时毫秒（100-${LIMITS.TREE_TIMEOUT_MAX}）`, { minimum: 100, maximum: LIMITS.TREE_TIMEOUT_MAX }),
      maxBytes: I(`文本字节预算（0=不整形，<=${LIMITS.MAX_BYTES_MAX}）`, { minimum: 0, maximum: LIMITS.MAX_BYTES_MAX }),
      windowId: I('只遍历该窗口（HWND）', { minimum: 1, maximum: 4294967295 }),
      foregroundOnly: B('只遍历前台窗口，默认 false'),
      delta: B('只返回与上次缓存的变化节点，默认 false'),
      refresh: B('强制刷新缓存，默认 false'),
    },
    { additionalProperties: false },
  ),

  list_windows: OBJ(
    `枚举顶层窗口（按 z-order）。limit 默认 ${LIMITS.WINDOW_LIST_DEFAULT}，最大 ${LIMITS.WINDOW_LIST_MAX}。`,
    {
      limit: I(`最多返回窗口数（1-${LIMITS.WINDOW_LIST_MAX}）`, { minimum: 1, maximum: LIMITS.WINDOW_LIST_MAX }),
      includeHidden: B('包含不可见/工具窗口，默认 false'),
      includeMinimized: B('包含最小化窗口，默认 true'),
      filter: S('按标题/进程名子串过滤（不区分大小写）', { maxLength: 260 }),
    },
    { additionalProperties: false },
  ),

  find: OBJ(
    `按文本/角色/条件在 UI 中查找控件。先查 UIA；UIA 无命中且 mode 允许时回退 OCR（OCR 命中返回屏幕物理坐标，无 elementId）。` +
    `maxResults 默认 ${LIMITS.FIND_RESULTS_DEFAULT}，最大 ${LIMITS.FIND_RESULTS_MAX}；timeoutMs<=${LIMITS.FIND_TIMEOUT_MAX}。`,
    {
      text: S('要匹配的文本（名称/值/OCR 文本，子串，不区分大小写）', { maxLength: 512 }),
      name: S('控件 Name 精确/子串匹配', { maxLength: 512 }),
      nameMatch: E(['contains', 'exact', 'regex'], 'name 匹配方式，默认 contains'),
      role: S('UIA 控件类型（如 Button、Edit、ListItem、Hyperlink、MenuItem、TabItem）', { maxLength: 64 }),
      automationId: S('AutomationId', { maxLength: 256 }),
      className: S('ClassName', { maxLength: 256 }),
      processName: S('限定进程名', { maxLength: 260 }),
      windowId: I('限定窗口（HWND）', { minimum: 1, maximum: 4294967295 }),
      maxResults: I(`最大结果数（1-${LIMITS.FIND_RESULTS_MAX}）`, { minimum: 1, maximum: LIMITS.FIND_RESULTS_MAX }),
      mode: E(['auto', 'uia', 'ocr'], '查找通道，默认 auto（UIA 无命中回退 OCR）'),
      includeOffscreen: B('包含屏幕外元素，默认 false'),
      timeoutMs: I(`查找超时毫秒（100-${LIMITS.FIND_TIMEOUT_MAX}）`, { minimum: 100, maximum: LIMITS.FIND_TIMEOUT_MAX }),
      foregroundOnly: B('只查前台窗口，默认 false'),
      maxNodes: I(`遍历节点上限（1-${LIMITS.MAX_NODES}）`, { minimum: 1, maximum: LIMITS.MAX_NODES }),
    },
    { additionalProperties: false },
  ),

  element_info: OBJ(
    '查看某个元素（elementId 或坐标命中）的详情：角色、名称、值、可用 Pattern、中心点、遮挡窗口。',
    {
      elementId: S('元素 id（来自最近一次树快照）', { maxLength: 64 }),
      x: N('或：屏幕物理 X 坐标'),
      y: N('或：屏幕物理 Y 坐标'),
      includeChildren: B('包含直接子节点摘要，默认 false'),
    },
    { additionalProperties: false },
  ),

  ocr: OBJ(
    `对屏幕区域/窗口/整屏做 Windows.Media.Ocr 识别，返回带屏幕物理坐标的文本行与词盒。` +
    `maxWidth<=${LIMITS.OCR_WIDTH_MAX}（0=原图缩放策略），scale 1-${LIMITS.OCR_SCALE_MAX} 用于小字放大识别。`,
    {
      windowId: I('识别指定窗口区域（HWND）', { minimum: 1, maximum: 4294967295 }),
      x: N('区域左上 X（物理像素）'),
      y: N('区域左上 Y（物理像素）'),
      width: N('区域宽（物理像素）', { exclusiveMinimum: 0, maximum: 32768 }),
      height: N('区域高（物理像素）', { exclusiveMinimum: 0, maximum: 32768 }),
      monitor: I('指定显示器序号（0 起，来自 health），默认全部/主屏'),
      maxWidth: I(`缩放后最大宽度（0=不缩放，<=${LIMITS.OCR_WIDTH_MAX}）`, { minimum: 0, maximum: LIMITS.OCR_WIDTH_MAX }),
      scale: N(`额外放大倍数（1-${LIMITS.OCR_SCALE_MAX}）`, { minimum: 1, maximum: LIMITS.OCR_SCALE_MAX }),
      language: S('OCR 语言 BCP-47（如 zh-Hans-CN、en-US）；默认用户配置', { maxLength: 32 }),
      maxLines: I('最多返回行数（1-500），默认 200', { minimum: 1, maximum: 500 }),
    },
    { additionalProperties: false },
  ),

  screenshot: OBJ(
    `截图（PNG/JPEG）。可指定窗口、区域、显示器、区域放大（zoom 1-6）与 maxWidth<=${LIMITS.SCREENSHOT_WIDTH_MAX}。` +
    `返回图像内容块 + 尺寸/落盘路径/黑帧检测/遮挡提示。`,
    {
      windowId: I('截取指定窗口（HWND；PrintWindow 优先，失败回退屏幕裁剪）', { minimum: 1, maximum: 4294967295 }),
      x: N('区域左上 X（物理像素）'),
      y: N('区域左上 Y（物理像素）'),
      width: N('区域宽（物理像素）', { exclusiveMinimum: 0, maximum: 32768 }),
      height: N('区域高（物理像素）', { exclusiveMinimum: 0, maximum: 32768 }),
      monitor: I('显示器序号（0 起）', { minimum: 0, maximum: 16 }),
      maxWidth: I(`缩放后最大宽度（0=原图，<=${LIMITS.SCREENSHOT_WIDTH_MAX}）`, { minimum: 0, maximum: LIMITS.SCREENSHOT_WIDTH_MAX }),
      format: E(['png', 'jpeg'], '输出格式，默认 png'),
      quality: I('JPEG 质量（1-100），默认 85', { minimum: 1, maximum: 100 }),
      zoom: N('区域放大倍数（1-6；与 x/y/width/height 或 monitor 同用）', { minimum: 1, maximum: 6 }),
      annotate: B('标注可交互元素，默认 false'),
      includeData: B('是否内联 base64 图像内容块，默认 true'),
    },
    { additionalProperties: false },
  ),

  wait_for: OBJ(
    `等待条件成立：window/element/text/stable/process。timeoutMs 默认 ${LIMITS.WAIT_FOR_DEFAULT_MS}，最大 ${LIMITS.WAIT_FOR_MAX_MS}；` +
    `轮询间隔 intervalMs 100-2000。`,
    {
      condition: E(['window', 'element', 'text', 'stable', 'process'], '等待条件类型'),
      timeoutMs: I(`超时毫秒（100-${LIMITS.WAIT_FOR_MAX_MS}）`, { minimum: 100, maximum: LIMITS.WAIT_FOR_MAX_MS }),
      intervalMs: I('轮询间隔毫秒（100-2000，默认 250）', { minimum: 100, maximum: 2000 }),
      title: S('window 条件：窗口标题（配合 titleContains）', { maxLength: 512 }),
      processName: S('window/process 条件：进程名', { maxLength: 260 }),
      text: S('element/text 条件：要等待出现的文本', { maxLength: 512 }),
      role: S('element 条件：控件角色', { maxLength: 64 }),
      windowId: I('限定窗口（HWND）', { minimum: 1, maximum: 4294967295 }),
      stableMs: I('stable 条件：画面保持不变的时长毫秒（200-10000，默认 800）', { minimum: 200, maximum: 10000 }),
      visible: B('true=等待出现（默认），false=等待消失'),
      foregroundOnly: B('只查前台窗口，默认 false'),
    },
    { required: ['condition'], additionalProperties: false },
  ),

  click: OBJ(
    `点击。传 elementId 时优先 UIA 默认动作或元素中心物理点击；传 x/y 为屏幕物理像素坐标。` +
    `method=physical 走 SendInput（safe 模式下被遮挡会拒绝；free 模式放宽）；background 走 UIA/PostMessage 不移动真实光标。` +
    `button 支持 left/right/middle；double=true 等价双击；count 1-3。`,
    {
      elementId: S('目标元素 id', { maxLength: 64 }),
      x: N('屏幕物理 X'),
      y: N('屏幕物理 Y'),
      button: E(['left', 'right', 'middle'], '鼠标键，默认 left'),
      method: E(['auto', 'uia', 'physical', 'background'], '点击方式，默认 auto'),
      double: B('是否双击，默认 false'),
      count: I('点击次数（1-3），默认 1', { minimum: 1, maximum: 3 }),
      modifiers: MODIFIERS,
      windowId: I('限定目标窗口（HWND，用于坐标转窗口/后台消息）', { minimum: 1, maximum: 4294967295 }),
      allowOccluded: B('显式允许点被其他窗口遮挡（仍受 safe 模式约束），默认 false'),
    },
    { additionalProperties: false },
  ),

  double_click: OBJ(
    '双击元素或坐标（等价 click double=true）。',
    {
      elementId: S('目标元素 id', { maxLength: 64 }),
      x: N('屏幕物理 X'),
      y: N('屏幕物理 Y'),
      button: E(['left', 'right', 'middle'], '鼠标键，默认 left'),
      method: E(['auto', 'uia', 'physical', 'background'], '双击方式，默认 auto'),
      modifiers: MODIFIERS,
      windowId: I('限定窗口（HWND）', { minimum: 1, maximum: 4294967295 }),
    },
    { additionalProperties: false },
  ),

  move: OBJ(
    `移动鼠标到元素中心或坐标。steps 0-${LIMITS.MOVE_STEPS_MAX}（0=直接跳转）。`,
    {
      elementId: S('目标元素 id', { maxLength: 64 }),
      x: N('屏幕物理 X'),
      y: N('屏幕物理 Y'),
      steps: I(`插值步数（0-${LIMITS.MOVE_STEPS_MAX}）`, { minimum: 0, maximum: LIMITS.MOVE_STEPS_MAX }),
      durationMs: I('移动总时长毫秒（0-10000，默认 0）', { minimum: 0, maximum: 10000 }),
    },
    { additionalProperties: false },
  ),

  drag: OBJ(
    `按住鼠标从 from 拖到 to（元素或坐标）。steps 1-${LIMITS.DRAG_STEPS_MAX}。`,
    {
      from: ELEMENT_OR_POINT('起点（elementId 或 x/y）'),
      to: ELEMENT_OR_POINT('终点（elementId 或 x/y）'),
      button: E(['left', 'right', 'middle'], '鼠标键，默认 left'),
      steps: I(`插值步数（1-${LIMITS.DRAG_STEPS_MAX}，默认 16）`, { minimum: 1, maximum: LIMITS.DRAG_STEPS_MAX }),
      durationMs: I('拖拽总时长毫秒（50-30000，默认 500）', { minimum: 50, maximum: 30000 }),
    },
    { required: ['from', 'to'], additionalProperties: false },
  ),

  scroll: OBJ(
    `滚轮滚动。amount 1-${LIMITS.SCROLL_AMOUNT_MAX} 个刻度（默认 3）；可指向 elementId、坐标或当前光标处；page=true 按页滚动。`,
    {
      elementId: S('滚动目标元素 id', { maxLength: 64 }),
      x: N('屏幕物理 X（可选）'),
      y: N('屏幕物理 Y（可选）'),
      direction: E(['up', 'down', 'left', 'right'], '方向，默认 down'),
      amount: I(`刻度数（1-${LIMITS.SCROLL_AMOUNT_MAX}），默认 3`, { minimum: 1, maximum: LIMITS.SCROLL_AMOUNT_MAX }),
      page: B('按页滚动（约一屏），默认 false'),
      method: E(['auto', 'uia', 'physical'], '滚动方式，默认 auto'),
    },
    { additionalProperties: false },
  ),

  type_text: OBJ(
    `输入文本（长度<=${LIMITS.TEXT_MAX}）。method: uia-value（写 ValuePattern）、sendinput（Unicode 键入）、clipboard（粘贴后恢复剪贴板）、` +
    `background（PostMessage WM_CHAR）、auto（有 elementId 且可 Value 则 uia-value，否则 sendinput）。`,
    {
      elementId: S('目标输入控件 id（可选）', { maxLength: 64 }),
      text: S(`要输入的文本（<=${LIMITS.TEXT_MAX} 字符）`, { maxLength: LIMITS.TEXT_MAX }),
      method: E(['auto', 'uia-value', 'sendinput', 'clipboard', 'background'], '输入方式，默认 auto'),
      clear: B('输入前清空现有内容（Ctrl+A/Delete 或 Value 置空），默认 false'),
      pressEnter: B('输入后按回车，默认 false'),
      append: B('uia-value 时追加而非覆盖，默认 false'),
      intervalMs: I(`逐字符间隔毫秒（0-${LIMITS.TYPE_INTERVAL_MAX}，默认 0）`, { minimum: 0, maximum: LIMITS.TYPE_INTERVAL_MAX }),
      windowId: I('限定目标窗口（HWND，background 模式）', { minimum: 1, maximum: 4294967295 }),
    },
    { required: ['text'], additionalProperties: false },
  ),

  keypress: OBJ(
    `按键/组合键，如 "Ctrl+Shift+Esc"、"Alt+F4"、"Enter"；holdMs 0-${LIMITS.KEY_HOLD_MAX}；repeat 1-${LIMITS.KEY_REPEAT_MAX}；` +
    `thenKeys 可跟一串依次按下的键（每项一个和弦）。`,
    {
      keys: S('键或和弦（+ 连接，如 Ctrl+C）', { maxLength: 128 }),
      holdMs: I(`按住时长毫秒（0-${LIMITS.KEY_HOLD_MAX}），默认 30`, { minimum: 0, maximum: LIMITS.KEY_HOLD_MAX }),
      repeat: I(`重复次数（1-${LIMITS.KEY_REPEAT_MAX}），默认 1`, { minimum: 1, maximum: LIMITS.KEY_REPEAT_MAX }),
      thenKeys: ARR(S('后续按键/和弦'), '依次按下的后续键', { maxItems: 50 }),
      method: E(['sendinput', 'postmessage'], '发送方式，默认 sendinput'),
      windowId: I('postmessage 时的目标窗口（HWND）', { minimum: 1, maximum: 4294967295 }),
    },
    { anyOf: [{ required: ['keys'] }, { required: ['thenKeys'] }], additionalProperties: false },
  ),

  focus: OBJ(
    '聚焦元素（UIA SetFocus 或点击中心）或激活窗口。',
    {
      elementId: S('要聚焦的元素 id', { maxLength: 64 }),
      windowId: I('要激活的窗口（HWND）', { minimum: 1, maximum: 4294967295 }),
      title: S('要激活的窗口标题', { maxLength: 512 }),
    },
    { additionalProperties: false },
  ),

  invoke: OBJ(
    '通过 UIA Pattern 操作控件：invoke（默认动作）/toggle/select/expand/collapse/range/set_range/scroll_item/scroll_into_view。range/set_range 需 value 或 rangeValue（数值，按控件 min/max 截断并回读）。',
    {
      elementId: S('元素 id', { maxLength: 64 }),
      action: E(['invoke', 'toggle', 'select', 'expand', 'collapse', 'range', 'set_range', 'scroll_item', 'scroll_into_view'], 'Pattern 动作，默认 invoke'),
      value: S('range/set_range：目标数值（字符串形式，C# 按 InvariantCulture 解析）', { maxLength: 64 }),
      rangeValue: N('range/set_range：目标数值（数字形式，优先于 value）'),
    },
    { required: ['elementId'], additionalProperties: false },
  ),

  set_value: OBJ(
    '通过 UIA ValuePattern 写入控件值，并回读校验（verify 默认 true）。',
    {
      elementId: S('元素 id', { maxLength: 64 }),
      value: S(`要写入的值（<=${LIMITS.TEXT_MAX}）`, { maxLength: LIMITS.TEXT_MAX }),
      verify: B('写入后回读校验，默认 true'),
    },
    { required: ['elementId', 'value'], additionalProperties: false },
  ),

  activate_window: OBJ(
    '激活窗口（还原最小化 + 置前台）。按 windowId / title / titleContains / processName 选取。',
    { ...WINDOW_SELECTOR },
    { additionalProperties: false },
  ),

  move_window: OBJ(
    '移动/缩放/最大化/最小化/还原窗口。action=move 需 x/y；resize 需 width/height；setRect 需 x/y/width/height。',
    {
      ...WINDOW_SELECTOR,
      action: E(['move', 'resize', 'setRect', 'maximize', 'minimize', 'restore'], '窗口动作'),
      x: I('新 X（虚拟桌面坐标）', { minimum: -32768, maximum: 32768 }),
      y: I('新 Y（虚拟桌面坐标）', { minimum: -32768, maximum: 32768 }),
      width: I('新宽度（>=100）', { minimum: 100, maximum: 16384 }),
      height: I('新高度（>=100）', { minimum: 100, maximum: 16384 }),
    },
    { required: ['action'], additionalProperties: false },
  ),

  close_window: OBJ(
    '关闭窗口（发送 WM_CLOSE；force=true 时 TerminateProcess 前需用户确认）。',
    { ...WINDOW_SELECTOR, force: B('强制结束进程（需审批/确认），默认 false') },
    { additionalProperties: false },
  ),

  launch_app: OBJ(
    '启动程序/文档/快捷方式。path 可为 exe/bat/lnk/文档；带参数、脚本宿主或 .lnk 属于安全审批项（DSH 确认）。',
    {
      path: S('可执行文件或文档路径（支持绝对路径或 PATH 中的命令名）', { maxLength: 1024 }),
      args: ARR(S('单个参数'), '参数列表', { maxItems: 100 }),
      cwd: S('工作目录', { maxLength: 1024 }),
      waitForWindow: B('是否等待新窗口出现（最多 timeoutMs），默认 false'),
      timeoutMs: I(`等待窗口超时（1000-60000，默认 10000）`, { minimum: 1000, maximum: 60000 }),
      showWindow: E(['normal', 'maximized', 'minimized', 'hidden'], '窗口显示方式，默认 normal'),
    },
    { required: ['path'], additionalProperties: false },
  ),

  terminal: OBJ(
    `在 PowerShell/cmd 中执行一条命令。timeoutMs 默认 ${LIMITS.TERMINAL_TIMEOUT_DEFAULT}，最大 ${LIMITS.TERMINAL_TIMEOUT_MAX}；` +
    `超时会终止整个进程树；maxOutputBytes 默认 ${LIMITS.TERMINAL_OUTPUT_DEFAULT}，最大 ${LIMITS.TERMINAL_OUTPUT_MAX}。`,
    {
      command: S('要执行的命令文本', { minLength: 1, maxLength: 65536 }),
      shell: E(['powershell', 'pwsh', 'cmd'], 'shell 类型，默认 powershell（Windows PowerShell 5.1）'),
      cwd: S('工作目录', { maxLength: 1024 }),
      timeoutMs: I(`超时毫秒（100-${LIMITS.TERMINAL_TIMEOUT_MAX}）`, { minimum: 100, maximum: LIMITS.TERMINAL_TIMEOUT_MAX }),
      maxOutputBytes: I(`stdout+stderr 最大捕获字节（1024-${LIMITS.TERMINAL_OUTPUT_MAX}）`, { minimum: 1024, maximum: LIMITS.TERMINAL_OUTPUT_MAX }),
      env: OBJ('附加环境变量', {}, { additionalProperties: { type: 'string' } }),
      stdin: S('可选：写入标准输入的文本', { maxLength: 65536 }),
    },
    { required: ['command'], additionalProperties: false },
  ),

  file: OBJ(
    `文件操作：read/write/append/list/stat/hash/mkdir/copy/move/delete/exists。` +
    `系统路径（Windows/Program Files/ProgramData 等）写/删/移动需 confirm=true 并经审批；delete 一律需要 confirm=true。` +
    `read 最多 ${LIMITS.FILE_READ_MAX} 字节；write/append 内容最多 ${LIMITS.FILE_CONTENT_MAX} 字符。路径经过 realpath/UNC/8.3 短名检查。`,
    {
      action: E(['read', 'write', 'append', 'list', 'stat', 'hash', 'mkdir', 'copy', 'move', 'delete', 'exists'], '文件动作'),
      path: S('目标路径（绝对路径；或相对 cwd）', { minLength: 1, maxLength: 32767 }),
      target: S('copy/move 的目标路径', { maxLength: 32767 }),
      content: S(`write/append 内容（<=${LIMITS.FILE_CONTENT_MAX} 字符）`, { maxLength: LIMITS.FILE_CONTENT_MAX }),
      encoding: E(['utf8', 'utf16le', 'latin1', 'base64', 'hex'], '编码，默认 utf8'),
      offset: I('read 起始字节偏移（>=0，默认 0）', { minimum: 0 }),
      limit: I(`read 最大字节（1-${LIMITS.FILE_READ_MAX}）`, { minimum: 1, maximum: LIMITS.FILE_READ_MAX }),
      recursive: B('list/delete 递归，默认 false'),
      pattern: S('list 过滤通配符（如 *.log）', { maxLength: 260 }),
      confirm: B('危险动作确认（delete 必须 true；系统路径写/删也需 true）'),
      createParents: B('write/mkdir 自动建父目录，默认 false'),
      overwrite: B('copy/move 覆盖已存在目标，默认 false'),
    },
    { required: ['action', 'path'], additionalProperties: false },
  ),

  process: OBJ(
    `进程操作：list（pattern 过滤，最多 ${LIMITS.PROCESS_LIST_MAX}）/start/kill/tree（pid）。` +
    `拒绝结束自身、DSH 宿主与关键系统进程；start 带参数属于确认项。`,
    {
      action: E(['list', 'start', 'kill', 'tree'], '进程动作'),
      pattern: S('list 过滤（进程名子串，不区分大小写）', { maxLength: 260 }),
      pid: I('目标 PID（kill/tree）', { minimum: 1, maximum: 4294967295 }),
      command: S('start：可执行路径或命令', { maxLength: 1024 }),
      args: ARR(S('参数'), 'start：参数列表', { maxItems: 100 }),
      cwd: S('start：工作目录', { maxLength: 1024 }),
      force: B('kill：强制结束（TerminateProcess），默认 false'),
      confirm: B('确认危险动作'),
    },
    { required: ['action'], additionalProperties: false },
  ),

  clipboard: OBJ(
    '读取/设置/清空剪贴板文本。结果自动脱敏敏感值；set 写入后回读即可用。',
    {
      action: E(['get', 'set', 'clear'], '剪贴板动作'),
      text: S('set：要写入的文本', { maxLength: 1000000 }),
      allowSensitive: B('get：允许返回疑似凭据文本（默认脱敏），会记审计'),
    },
    { required: ['action'], additionalProperties: false },
  ),

  registry: OBJ(
    `注册表操作：get/set/delete/list。仅接受 HKLM/HKCU/HKCR/HKU/HKCC/HKEY_* 前缀；机器级根（HKLM/HKCR/HKU/HKCC）写/删需 confirm=true 并审批。` +
    `type 支持 String/ExpandString/DWord/QWord/Binary/MultiString。list 最多 ${LIMITS.REGISTRY_LIST_MAX} 项。`,
    {
      action: E(['get', 'set', 'delete', 'list'], '注册表动作'),
      key: S('注册表键路径（如 HKCU\\Software\\...）', { minLength: 3, maxLength: 512 }),
      name: S('值名称（get/set/delete；空或 "(Default)" 表示默认值）', { maxLength: 256 }),
      value: S('set：值内容（按 type 解析）', { maxLength: 65536 }),
      type: E(['String', 'ExpandString', 'DWord', 'QWord', 'Binary', 'MultiString'], '值类型，默认 String'),
      recursive: B('delete：递归删除子键，默认 false'),
      confirm: B('确认机器级写/删除'),
      maxItems: I(`list 最大项数（1-${LIMITS.REGISTRY_LIST_MAX}）`, { minimum: 1, maximum: LIMITS.REGISTRY_LIST_MAX }),
    },
    { required: ['action', 'key'], additionalProperties: false },
  ),

  service: OBJ(
    `Windows 服务：list/query/start/stop/restart。start/stop/restart 需要 confirm=true 并经 DSH 审批；list 最多 ${LIMITS.SERVICE_LIST_MAX} 条。`,
    {
      action: E(['list', 'query', 'start', 'stop', 'restart'], '服务动作'),
      name: S('服务名（query/start/stop/restart）', { maxLength: 256 }),
      pattern: S('list 过滤（服务名/显示名子串）', { maxLength: 256 }),
      timeoutMs: I('start/stop 等待超时毫秒（1000-60000，默认 15000）', { minimum: 1000, maximum: 60000 }),
      confirm: B('确认启停服务'),
    },
    { required: ['action'], additionalProperties: false },
  ),

  notify: OBJ(
    `弹出 Windows Toast 通知（标题/正文各 <=${LIMITS.NOTIFY_LEN_MAX} 字符）。`,
    {
      title: S('通知标题', { minLength: 1, maxLength: LIMITS.NOTIFY_LEN_MAX }),
      message: S('通知正文', { maxLength: LIMITS.NOTIFY_LEN_MAX }),
      silent: B('静默（无声音），默认 false'),
    },
    { required: ['title'], additionalProperties: false },
  ),

  browser: OBJ(
    `浏览器通道（CDP）：action=status/launch/tabs/open/close/navigate/snapshot/find/click/type/press/text/screenshot/wait/back/forward/reload/select/hover/scroll。` +
    `默认使用隔离 profile（<data>/profiles/browser），不触碰用户浏览器；attachUser=true 连接用户已开浏览器需审批且域名须在白名单。` +
    `页面 text 返回会加数据围栏。`
    ,
    {
      action: E(['status', 'launch', 'tabs', 'open', 'close', 'navigate', 'snapshot', 'find', 'click', 'type', 'press', 'text', 'screenshot', 'wait', 'back', 'forward', 'reload', 'select', 'hover', 'scroll', 'frames', 'frame_eval', 'extension_status', 'extension_install', 'extension_list', 'extension_remove', 'native_manifest', 'login_status', 'login_allow', 'login_clear', 'psl_describe', 'bidi_status', 'bidi_start', 'bidi_tree', 'bidi_navigate', 'bidi_eval', 'bidi_end', 'extension_workflow_status', 'extension_workflow_plan', 'extension_workflow_replay'], '浏览器动作'),
      tabId: S('标签页 id（默认上次活动标签）', { maxLength: 64 }),
      url: S('navigate/open：URL（仅 http/https/about:blank；file: 需审批）', { maxLength: 4096 }),
      method: E(['ax', 'selector', 'text', 'xy'], 'click/find 定位方式，默认 ax'),
      ref: S('AX 节点引用（来自 snapshot，如 ax12）或 CSS 选择器', { maxLength: 512 }),
      text: S('文本匹配/输入文本', { maxLength: LIMITS.TEXT_MAX }),
      key: S('按键（如 Enter、Tab、Ctrl+L）', { maxLength: 128 }),
      timeoutMs: I(`等待超时毫秒（100-${LIMITS.BROWSER_WAIT_MAX}）`, { minimum: 100, maximum: LIMITS.BROWSER_WAIT_MAX }),
      maxChars: I(`text 返回最大字符数（100-${LIMITS.BROWSER_TEXT_MAX}）`, { minimum: 100, maximum: LIMITS.BROWSER_TEXT_MAX }),
      headless: B('launch 时无头启动，默认 false'),
      loginDomain: S('launch：使用受 browserWhitelist 约束的站点登录保持 profile（如 github.com，先 login_allow）', { maxLength: 253 }),
      newTab: B('open/navigate 时新开标签，默认 false'),
      attachUser: B('launch 时连接用户已开浏览器（需审批 + 非空白名单），默认 false'),
      port: I('attachUser：用户浏览器远程调试端口（1024-65535，默认取设置）', { minimum: 1024, maximum: 65535 }),
      confirm: B('确认连接用户浏览器'),
      x: N('click(method=xy)/scroll 视口 X'),
      y: N('click(method=xy)/scroll 视口 Y'),
      button: E(['left', 'right', 'middle'], 'click 鼠标键，默认 left'),
      count: I('click 连击次数（1-3）', { minimum: 1, maximum: 3 }),
      clear: B('type 前清空，默认 false'),
      pressEnter: B('type 后按 Enter，默认 false'),
      format: E(['png', 'jpeg'], 'screenshot 图片格式，默认 png'),
      quality: I('screenshot jpeg 质量（1-100，默认 80）', { minimum: 1, maximum: 100 }),
      includeData: B('screenshot 是否附带 base64 图片数据，默认 true'),
      maxResults: I('find 最大结果数（1-100，默认 10）', { minimum: 1, maximum: 100 }),
      selector: S('wait：CSS 选择器条件', { maxLength: 512 }),
      deltaX: N('scroll 水平滚动量'),
      deltaY: N('scroll 垂直滚动量（默认 600）'),
      role: S('find：角色过滤（如 button/link）', { maxLength: 64 }),
      full: B('snapshot：包含全部节点（默认只含可交互与文本节点），默认 false'),
      maxNodes: I(`snapshot/find 节点上限（1-2000）`, { minimum: 1, maximum: 2000 }),
      expression: S('frame_eval：在指定 frame 执行的表达式（只读建议）', { maxLength: 4000 }),
      frameId: S('frames/frame_eval：目标 frame id', { maxLength: 128 }),
      frameUrl: S('frames/frame_eval：目标 frame URL 子串', { maxLength: 512 }),
      frameName: S('frames/frame_eval：目标 frame name', { maxLength: 256 }),
      frameIndex: I('frames/frame_eval：目标 frame 扁平索引（0 为主 frame 优先排序后）', { minimum: 0, maximum: 199 }),
      extensionName: S('extension_*：本地扩展目录名（默认 xingxian-bridge）', { maxLength: 48 }),
      extensionVersion: S('extension_install：扩展版本号', { maxLength: 20 }),
      overwrite: B('extension_install：覆盖同名扩展，默认 false'),
      hostPath: S('native_manifest：native messaging host 可执行路径', { maxLength: 512 }),
      domain: S('login_*：站点域名/host', { maxLength: 253 }),
      persist: B('login_allow：是否写入持久登录目录（默认按白名单自动）'),
      bidiPort: I('bidi_*：Firefox WebDriver BiDi 端口（1024-65535，默认 9223）', { minimum: 1024, maximum: 65535 }),
      bidiContext: S('bidi_navigate/bidi_eval：browsingContext id（来自 bidi_tree）', { maxLength: 200 }),
      bidiFirefox: OBJ('bidi_start：可选的 Firefox 启动选项（moz:firefoxOptions，如 headless）', {}, { additionalProperties: true }),
      workflow: OBJ('extension_workflow_*：静态受控网页工作流文档（steps/params/origin，禁止任意 JS 字段）', {}, { additionalProperties: true }),
      binding: OBJ('extension_workflow_*：个人浏览器回放绑定（personalReplay/browserSource/tabKey/browserKey/connectionId/tabOrigin/digest）', {}, { additionalProperties: true }),
      approval: OBJ('extension_workflow_replay：宿主签名/用户确认的 approval（模型无法自签）', {}, { additionalProperties: true }),
      params: OBJ('extension_workflow_replay：回放参数字典（field_N → 值）', {}, { additionalProperties: true }),
      manualConfirmed: B('extension_workflow_replay：敏感/人工停步字段已由用户人工确认，默认 false'),
    },
    { required: ['action'], additionalProperties: false },
  ),

  batch: OBJ(
    `顺序执行多步（steps 最多 ${LIMITS.BATCH_STEPS_MAX} 步，实际软上限按配额档位 standard/relaxed/unlimited 整形），每步是一个工具调用 {tool, args, target?, expect?}。` +
    `timeoutMs 默认 ${LIMITS.BATCH_TIMEOUT_DEFAULT}，最大 ${LIMITS.BATCH_TIMEOUT_MAX}；默认在结束（或失败）后附带一次 summary 观察。` +
    `工作流：workflow.saveAs 保存步骤，workflow.run 按名称回放并可传 params 替换 {{param}}。`,
    {
      steps: ARR(
        OBJ('单步', {
          tool: S('工具名（不含前缀）', { minLength: 1, maxLength: 64 }),
          args: OBJ('该工具参数', {}, { additionalProperties: true }),
          target: S('语义目标（可覆盖 args 中的 elementId/text 等，见文档）', { maxLength: 512 }),
          expect: S('期望文本/角色（在执行后短查找到即通过，否则标 warning）', { maxLength: 512 }),
          label: S('步骤标签（用于结果与审计）', { maxLength: 128 }),
        }, { required: ['tool'], additionalProperties: true }),
        '按顺序执行的步骤列表',
        { minItems: 1, maxItems: LIMITS.BATCH_STEPS_MAX },
      ),
      stopOnError: B('遇错停止，默认 true'),
      timeoutMs: I(`总墙钟预算毫秒（100-${LIMITS.BATCH_TIMEOUT_MAX}，默认 ${LIMITS.BATCH_TIMEOUT_DEFAULT}）`, { minimum: 100, maximum: LIMITS.BATCH_TIMEOUT_MAX }),
      observe: E(['none', 'summary', 'full'], '结束后观察档位，默认 summary'),
      maxBytes: I(`观察字节预算（0=不整形，<=${LIMITS.MAX_BYTES_MAX}）`, { minimum: 0, maximum: LIMITS.MAX_BYTES_MAX }),
      maxSteps: I(`本次请求声明步数上限（受软配额整形）`, { minimum: 1, maximum: LIMITS.BATCH_STEPS_MAX }),
      workflow: OBJ('工作流保存/回放', {
        saveAs: S('保存为工作流名', { maxLength: 64 }),
        run: S('按名称回放已保存工作流', { maxLength: 64 }),
        params: OBJ('回放参数（替换步骤中的 {{key}}）', {}, { additionalProperties: true }),
        overwrite: B('覆盖同名工作流，默认 false'),
      }, { additionalProperties: false }),
      recording: OBJ('录制/回放：action=start/stop/status/list/get/edit/delete/replay/save_workflow', {
        action: E(['start', 'stop', 'status', 'list', 'get', 'edit', 'delete', 'replay', 'save_workflow'], '录制动作'),
        name: S('录制名称（保存/回放/编辑/删除时）', { maxLength: 64 }),
        workflowName: S('save_workflow：目标工作流名', { maxLength: 64 }),
        description: S('描述', { maxLength: 300 }),
        tags: ARR(S('标签', { maxLength: 32 }), '标签列表', { maxItems: 12 }),
        params: OBJ('回放/保存工作流参数（替换 {{param:x}}）', {}, { additionalProperties: true }),
        maxEvents: I('录制事件数上限（1-500）', { minimum: 1, maximum: 500 }),
        maxDurationMs: I('录制时长上限毫秒（1000-1800000）', { minimum: 1000, maximum: 1800000 }),
        includeObserve: B('是否也录制观察类工具（默认 false）'),
        parameterize: B('停止时自动把路径/敏感值参数化为 {{param:x}}'),
        save: B('停止时顺便保存录制'),
        continueOnError: B('回放遇错继续'),
        retries: I('回放单步重试次数（0-3）', { minimum: 0, maximum: 3 }),
        dryRun: B('回放只做展开/校验不执行'),
        overwrite: B('save_workflow 覆盖已有工作流'),
        edit: OBJ('edit：addStep/removeIndex/updateStep', {}, { additionalProperties: true }),
      }, { additionalProperties: false }),
    },
    { additionalProperties: false },
  ),

  wait: OBJ(
    `等待指定毫秒（0-${LIMITS.WAIT_MAX_MS}）。`,
    { ms: I(`等待毫秒（0-${LIMITS.WAIT_MAX_MS}）`, { minimum: 0, maximum: LIMITS.WAIT_MAX_MS }) },
    { required: ['ms'], additionalProperties: false },
  ),

  tools: OBJ(
    '工具发现与管理：list/describe/enable/disable/reset；action=experience 管理自学习经验库（默认关闭，需显式 opt-in：status/search/add/feedback/delete/clear/enable/disable/import/export/build_index/prompt）。',
    {
      action: E(['list', 'describe', 'enable', 'disable', 'reset', 'experience'], '动作'),
      names: ARR(S('工具名'), 'enable/disable/describe 的工具名列表', { maxItems: 64 }),
      experience: OBJ('experience 子命令', {
        action: E(['status', 'search', 'add', 'feedback', 'delete', 'clear', 'enable', 'disable', 'import', 'export', 'build_index', 'prompt'], '经验动作'),
        query: S('search/prompt 关键词', { maxLength: 300 }),
        id: S('feedback/delete 经验 id', { maxLength: 64 }),
        delta: N('feedback 加减权（-2..2）'),
        task: S('add：任务标题', { maxLength: 160 }),
        summary: S('add：摘要', { maxLength: 800 }),
        tips: S('add：提示', { maxLength: 400 }),
        tools: ARR(S('工具名'), 'add：涉及工具', { maxItems: 40 }),
        tags: ARR(S('标签', { maxLength: 32 }), 'add：标签', { maxItems: 12 }),
        entries: ARR(OBJ('导入条目', {}, { additionalProperties: true }), 'import：经验数组', { maxItems: 500 }),
        limit: I('search/list 数量上限（1-500）', { minimum: 1, maximum: 500 }),
        toolName: S('prompt：给某个工具描述追加经验提示', { maxLength: 64 }),
        baseDescription: S('prompt：工具基础描述', { maxLength: 1800 }),
      }, { additionalProperties: true }),
    },
    { required: ['action'], additionalProperties: false },
  ),

  audit: OBJ(
    `查询最近审计（只读）。limit 默认 ${LIMITS.AUDIT_LIMIT_DEFAULT}，最大 ${LIMITS.AUDIT_LIMIT_MAX}；返回体量受 ${LIMITS.AUDIT_BYTES_MAX} 字节整形。`,
    {
      limit: I(`最多条数（1-${LIMITS.AUDIT_LIMIT_MAX}）`, { minimum: 1, maximum: LIMITS.AUDIT_LIMIT_MAX }),
      kind: S('按事件类型过滤（call/soft_limit/deny/approval/mode/quota/receipt/…）', { maxLength: 64 }),
      tool: S('按工具名过滤', { maxLength: 64 }),
      sinceMs: I('只看最近 N 毫秒内的记录', { minimum: 1, maximum: 30 * 24 * 3600 * 1000 }),
    },
    { additionalProperties: false },
  ),

  safety_mode: OBJ(
    '返回当前 safe/free 模式与软配额档位；action=release_input 在用户审批后复位急停锁存（调用 worker release_input 清 _stopRequested），需 confirm=true。模式与配额切换仍只能由用户在星弦设置页完成。',
    {
      action: E(['status', 'release_input'], '默认 status 只读；release_input 经审批复位急停锁存'),
      confirm: B('release_input 时须为 true（仍会经 Host 一次性审批 grant）'),
    },
    { additionalProperties: false },
  ),

  user_guide: OBJ(
    `请真人用真实鼠标在屏幕上指向或点击目标（复用常驻 worker，不每次冷启动）。seconds 默认 ${LIMITS.GUIDE_SECONDS_DEFAULT}，最大 ${LIMITS.GUIDE_SECONDS_MAX}。`,
    {
      mode: E(['point', 'click', 'drag'], '引导类型，默认 point'),
      prompt: S('显示给用户的提示文案（<=200 字符）', { maxLength: 200 }),
      seconds: I(`等待秒数（1-${LIMITS.GUIDE_SECONDS_MAX}）`, { minimum: 1, maximum: LIMITS.GUIDE_SECONDS_MAX }),
      timeoutMs: I(`总超时毫秒（1000-${LIMITS.GUIDE_SECONDS_MAX * 1000 + 5000}）`, { minimum: 1000, maximum: LIMITS.GUIDE_SECONDS_MAX * 1000 + 5000 }),
    },
    { additionalProperties: false },
  ),
};

// 每个工具的完整描述（catalog summary + 详细用词与数字），数字从 LIMITS/QUOTA 生成
const LONG_DESCRIPTIONS = {
  health: '健康检查：返回 Worker 后端状态/PID/版本、DPI 上下文与缩放、显示器列表（物理像素虚拟桌面）、当前安全模式 safe/free、软配额档位与用量、OCR 可用性与语言、浏览器通道状态、审计写入状态。',
  snapshot: '界面快照：抓取有界 UIA 树与截图，返回带 elementId 的节点（summary/actionable/full）、截图（image 内容块）与尺寸/落盘路径、遮挡与黑帧提示、budget 信息。观察文本超过 maxBytes 时按 summary→actionable→cut+spill 整形。',
  accessibility_tree: '只读 UIA 无障碍树，不截图。适合快速确认控件；返回节点 elementId 可用于 click/invoke/set_value。支持 delta 增量与 worker 缓存。',
  list_windows: '按 z-order 列出顶层窗口：hwnd、title、className、processName、pid、rect、最小化/最大化/可见、前台标记、响应状态。',
  find: '在 UI 中按文本/角色/AutomationId/类名/进程条件查找；UIA 无命中且 mode=auto 时回退 OCR（结果带屏幕物理坐标与置信度，无 elementId）。',
  element_info: '返回单个元素（elementId 或坐标命中）的详细属性、可用 UIA Pattern 列表、边界矩形、中心点、可点击性与当前遮挡窗口。',
  ocr: '对区域/窗口/整屏做 Windows.Media.Ocr 识别，返回每行文本及词的屏幕物理坐标盒；支持放大（scale）改善小字识别。',
  screenshot: '截图：整屏虚拟桌面、指定显示器、窗口（PrintWindow 优先）、区域或 zoom 放大区域。返回图像内容块（默认内联 base64）与元数据；黑帧会被检出并标记。',
  wait_for: '等待窗口出现/消失、元素出现、屏幕 OCR 文本出现、进程出现或画面稳定；返回是否满足、耗时与命中信息。',
  click: '点击元素或坐标。auto：有 elementId 且可 UIA 默认动作且 method=auto 时直接 UIA/Pattern（后台、不动鼠标）；否则物理 SendInput 点击元素中心或坐标。safe 模式会校验目标窗口未被遮挡且不是 DSH 宿主/自身；free 模式放宽遮挡校验。',
  double_click: '双击元素或坐标，语义同 click(double=true)。',
  move: '移动真实鼠标光标到元素中心或坐标，可插值 steps/durationMs 产生近似人类轨迹。',
  drag: '按住鼠标键从 from 拖到 to，中间按 steps 插值；适用于滑块、选择文本、拖放。',
  scroll: '在元素/坐标/当前光标处滚动鼠标滚轮；direction 支持上下左右；method=uia 时优先 ScrollPattern。',
  type_text: '向当前焦点或 elementId 输入文本；支持 UIA ValuePattern、SendInput Unicode、剪贴板粘贴（租约结束后恢复原剪贴板）、PostMessage 后台字符。',
  keypress: '发送组合键/单键/键序列；修饰键 Ctrl/Alt/Shift/Win；支持 holdMs 长按、repeat 重复、thenKeys 序列。',
  focus: '把焦点放到元素（UIA SetFocus 或安全点击）或激活指定窗口。',
  invoke: '通过 UIA Pattern 触发控件默认动作（Invoke/Toggle/Select/ExpandCollapse），不移动物理鼠标。',
  set_value: '通过 ValuePattern 写值并回读校验；不支持 ValuePattern 的元素请用 type_text。',
  activate_window: '根据窗口句柄/标题/进程名找到窗口，还原最小化并切换到前台（SetForegroundWindow + AttachThreadInput 兜底）。',
  move_window: '移动/缩放/最大化/最小化/还原窗口；返回操作后的窗口矩形。',
  close_window: '向窗口发送 WM_CLOSE（礼貌关闭，触发保存提示）；force=true 结束进程属于确认项。',
  launch_app: '启动程序或打开文档；支持 args/cwd/窗口显示方式与 waitForWindow。带参数、脚本宿主（powershell/cmd/wscript 等）或 .lnk 需要用户在 DSH 审批。',
  terminal: '执行一条命令并捕获 stdout/stderr/exitCode/durationMs；超时用 taskkill /T /F 终止进程树；输出超限截断并标记 truncated。',
  file: '文件操作；所有路径经解析（realpath、8.3 短名、UNC、符号链接）后判定。删除/系统路径变更属于确认项；写操作附回执（大小/哈希/前后存在性）。',
  process: '列出进程（pid、name、cpu、memory、path）、启动进程、结束进程或查看进程树；禁止结束自身、宿主与关键系统进程。',
  clipboard: '读写清空剪贴板文本；get 结果对疑似凭据做脱敏（token/password/私钥/银行卡等模式）。',
  registry: '读取/写入/删除/枚举注册表；机器级根（HKLM/HKCR/HKU/HKCC）写删需 confirm=true 并经 DSH 审批。',
  service: '列出/查询/启动/停止/重启 Windows 服务；启停需 confirm=true 并经 DSH 审批；返回状态与服务启动类型。',
  notify: '弹出 Windows Toast 通知（WinRT ToastNotification 或 BurntToast 等价 PowerShell 实现）。',
  browser: 'Chromium CDP 浏览器通道：默认隔离 profile（独立 user-data-dir，不接触用户浏览器与 Cookie）。action 覆盖状态、启动、标签管理、导航、AX 快照、查找、点击（AX ref/CSS/文本/坐标）、输入、按键、读页面文本（带数据围栏）、截图、等待与前进后退。连接用户浏览器需要 attachUser+confirm 并经审批且受域名白名单约束。',
  batch: '批量执行：多步顺序调用同一套工具处理器，支持每步 target 语义定位与 expect 验证；受软配额档位整形（步数与墙钟）；结束后可附带一次观察。支持把步骤保存为工作流并按参数回放。',
  wait: '等待指定毫秒（不占用桌面 worker）。',
  tools: '工具发现与开关注册：list 列出全部工具/启用状态/预设；describe 查看完整 schema 与描述；enable/disable 动态调整本会话可用工具（发 notifications/tools/list_changed）；reset 回到启动预设。',
  audit: '查询最近审计记录（JSONL）：kind（call/soft_limit/deny/approval/mode/quota/receipt/cancel 等）、tool、耗时、结果、softLimit。',
  safety_mode: '只读返回当前安全模式（safe/free）、配额档位与说明；action=release_input + confirm=true 可经用户审批复位急停锁存。safe/free 与配额切换只能由用户在星弦设置页点击完成。',
  user_guide: '人工引导：在桌面显示提示条（不拦截点击），等待用户用真实鼠标指向/点击/拖拽目标，返回屏幕物理坐标。复用常驻 worker 执行。',
};

export const TOOL_SCHEMAS = Object.freeze(Object.fromEntries(TOOL_DEFS.map((def) => {
  const input = TOOL_INPUTS[def.name];
  if (!input) throw new Error(`missing input schema for tool: ${def.name}`);
  return [def.name, input];
})));

export function toolDescription(def) {
  const long = LONG_DESCRIPTIONS[def.name] ?? def.summary;
  return `星弦·${def.title}（${def.summary}）。${long}`;
}

export function buildToolDefinitions({ names = null } = {}) {
  const list = names ? TOOL_DEFS.filter((d) => names.includes(d.name)) : TOOL_DEFS;
  return list.map((def) => ({
    name: def.name,
    description: toolDescription(def),
    inputSchema: TOOL_SCHEMAS[def.name],
    annotations: annotationsFor(TOOL_BY_NAME[def.name]),
    group: def.group,
    readOnly: Boolean(def.readOnly),
  }));
}

export function quotaSummaryForDescription(profile = 'standard') {
  const q = QUOTA_PROFILES[profile] ?? QUOTA_PROFILES.standard;
  return `batchSteps=${q.batchSteps ?? '无'} wallMs=${q.batchWallMs ?? '无'} maxBytes=${q.maxBytes} screenshotWidth=${q.screenshotWidth || '原图'} maxNodes=${q.maxNodes} maxDepth=${q.maxDepth} inputRate=${q.inputRate ?? '无'}`;
}

// 一致性检查（测试与 self-test 调用）：描述中出现的关键上限必须等于 schema
export function checkDescriptionConsistency() {
  const issues = [];
  const mustMatch = [
    ['snapshot', 'maxNodes', LIMITS.MAX_NODES],
    ['snapshot', 'maxDepth', LIMITS.MAX_DEPTH],
    ['snapshot', 'maxBytes', LIMITS.MAX_BYTES_MAX],
    ['accessibility_tree', 'maxNodes', LIMITS.MAX_NODES],
    ['find', 'maxResults', LIMITS.FIND_RESULTS_MAX],
    ['wait_for', 'timeoutMs', LIMITS.WAIT_FOR_MAX_MS],
    ['terminal', 'timeoutMs', LIMITS.TERMINAL_TIMEOUT_MAX],
    ['wait', 'ms', LIMITS.WAIT_MAX_MS],
    ['audit', 'limit', LIMITS.AUDIT_LIMIT_MAX],
  ];
  for (const [tool, field, expected] of mustMatch) {
    const schema = TOOL_SCHEMAS[tool]?.properties?.[field];
    if (!schema) { issues.push(`${tool}.${field}: missing`); continue; }
    if (schema.maximum !== expected) issues.push(`${tool}.${field}: schema max ${schema.maximum} != ${expected}`);
    if (!String(schema.description).includes(String(expected))) issues.push(`${tool}.${field}: description lacks ${expected}`);
  }
  for (const def of TOOL_DEFS) {
    if (!TOOL_SCHEMAS[def.name]) issues.push(`${def.name}: missing schema`);
    if (!LONG_DESCRIPTIONS[def.name]) issues.push(`${def.name}: missing long description`);
    const s = TOOL_SCHEMAS[def.name];
    if (s.type !== 'object') issues.push(`${def.name}: top-level schema must be object`);
  }
  return issues;
}