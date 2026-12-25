// 星弦 · 窗口类工具处理器（activate_window / move_window / close_window / launch_app）
// 窗口目标解析与宿主窗口保护在 worker 内完成；此处做参数归一与软上限记录。

import { ERROR_CODES, XxError } from '../errors.mjs';

const WINDOW_SELECTOR_KEYS = ['windowId', 'title', 'titleContains', 'processName', 'titleMatch'];

function pickWindowSelector(args) {
  const out = {};
  let count = 0;
  for (const key of WINDOW_SELECTOR_KEYS) {
    if (args[key] !== undefined && args[key] !== null && args[key] !== '') {
      out[key] = args[key];
      if (key !== 'titleMatch') count++;
    }
  }
  if (count === 0) throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, 'window selector required: windowId / title / titleContains / processName');
  return out;
}

export async function windowToolHandler(tool, args, ctx) {
  if (tool === 'activate_window') {
    const selector = pickWindowSelector(args);
    const res = await ctx.worker.action('activate_window', selector, { timeoutMs: 15_000 });
    return { ok: true, tool, ...res };
  }
  if (tool === 'move_window') {
    const selector = pickWindowSelector(args);
    const action = String(args.action || 'move');
    if (!['move', 'resize', 'setRect', 'maximize', 'minimize', 'restore'].includes(action)) {
      throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, `move_window: unsupported action "${action}"`);
    }
    const payload = { ...selector, action };
    for (const key of ['x', 'y', 'width', 'height']) if (args[key] !== undefined) payload[key] = args[key];
    const res = await ctx.worker.action('move_window', payload, { timeoutMs: 15_000 });
    return { ok: true, tool, ...res };
  }
  if (tool === 'close_window') {
    const selector = pickWindowSelector(args);
    const payload = { ...selector };
    if (args.force) payload.force = true;
    const res = await ctx.worker.action('close_window', payload, { timeoutMs: 15_000 });
    return { ok: true, tool, ...res };
  }
  if (tool === 'launch_app') {
    const path = String(args.path ?? '').trim();
    if (!path) throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, 'launch_app requires path');
    const payload = { path };
    if (Array.isArray(args.args) && args.args.length) payload.args = args.args.map(String);
    if (args.cwd) payload.cwd = String(args.cwd);
    if (args.waitForWindow) payload.waitForWindow = true;
    if (args.timeoutMs !== undefined) payload.timeoutMs = Math.min(60000, Math.max(1000, Number(args.timeoutMs) || 10000));
    if (args.showWindow) payload.showWindow = String(args.showWindow);
    const timeout = (payload.waitForWindow ? Math.min(60000, payload.timeoutMs || 10000) : 10000) + 12_000;
    const res = await ctx.worker.action('launch_app', payload, { timeoutMs: timeout });
    return { ok: true, tool, ...res };
  }
  throw new XxError(ERROR_CODES.UNKNOWN_TOOL, `not a window tool: ${tool}`);
}

export function windowToolNames() {
  return ['activate_window', 'move_window', 'close_window', 'launch_app'];
}