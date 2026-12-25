// 星弦 · 工具路由（工具名 → 处理器）
// 所有工具调用最终落到这里；server.mjs 负责策略、审计、软上限外层，这里只做分组转发。

import { TOOL_NAMES, isToolName, TOOL_BY_NAME } from '../catalog.mjs';
import { ERROR_CODES, XxError } from '../errors.mjs';
import {
  healthHandler, snapshotHandler, accessibilityTreeHandler, listWindowsHandler, findHandler,
  elementInfoHandler, ocrHandler, screenshotHandler, waitForHandler,
} from './observe.mjs';
import { inputToolHandler } from './input.mjs';
import { windowToolHandler } from './window.mjs';
import { systemToolHandler } from './system.mjs';
import { browserToolHandler } from './browser-tool.mjs';
import { batchHandler } from './batch.mjs';
import { toolsAction, auditAction, safetyModeAction, userGuideAction, waitAction } from './governance.mjs';

export const OBSERVE_HANDLERS = Object.freeze({
  health: healthHandler,
  snapshot: snapshotHandler,
  accessibility_tree: accessibilityTreeHandler,
  list_windows: listWindowsHandler,
  find: findHandler,
  element_info: elementInfoHandler,
  ocr: ocrHandler,
  screenshot: screenshotHandler,
  wait_for: waitForHandler,
});

const INPUT_TOOLS = new Set(['click', 'double_click', 'move', 'drag', 'scroll', 'type_text', 'keypress', 'focus', 'invoke', 'set_value']);
const WINDOW_TOOLS = new Set(['activate_window', 'move_window', 'close_window', 'launch_app']);
const SYSTEM_TOOLS = new Set(['terminal', 'file', 'process', 'clipboard', 'registry', 'service', 'notify']);

export async function dispatchTool(tool, args, ctx) {
  if (!isToolName(tool)) {
    throw new XxError(ERROR_CODES.UNKNOWN_TOOL, `unknown tool: ${tool}`, { hint: '调用 tools(action="list") 查看可用工具。' });
  }
  const a = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
  if (Object.hasOwn(OBSERVE_HANDLERS, tool)) {
    return OBSERVE_HANDLERS[tool](a, ctx);
  }
  if (INPUT_TOOLS.has(tool)) return inputToolHandler(tool, a, ctx);
  if (WINDOW_TOOLS.has(tool)) return windowToolHandler(tool, a, ctx);
  if (SYSTEM_TOOLS.has(tool)) return systemToolHandler(tool, a, ctx);
  if (tool === 'browser') return browserToolHandler(a, ctx);
  if (tool === 'batch') return batchHandler(a, ctx);
  if (tool === 'tools') return toolsAction(a, ctx);
  if (tool === 'audit') return auditAction(a, ctx);
  if (tool === 'safety_mode') return safetyModeAction(a, ctx);
  if (tool === 'user_guide') return userGuideAction(a, ctx);
  if (tool === 'wait') return waitAction(a);
  throw new XxError(ERROR_CODES.UNKNOWN_TOOL, `tool "${tool}" has no handler`);
}

export function handlerGroups() {
  return {
    observe: Object.keys(OBSERVE_HANDLERS),
    input: [...INPUT_TOOLS],
    window: [...WINDOW_TOOLS],
    system: [...SYSTEM_TOOLS],
    browser: ['browser'],
    compose: ['batch', 'wait'],
    govern: ['tools', 'audit', 'safety_mode', 'user_guide'],
  };
}

export function assertAllToolsHaveHandlers() {
  const groups = handlerGroups();
  const handled = new Set(Object.values(groups).flat());
  const missing = TOOL_NAMES.filter((n) => !handled.has(n));
  const extra = [...handled].filter((n) => !TOOL_NAMES.includes(n));
  return { ok: missing.length === 0 && extra.length === 0, missing, extra };
}

export function toolMetadata(name) {
  return TOOL_BY_NAME[name] ?? null;
}

export { TOOL_NAMES };