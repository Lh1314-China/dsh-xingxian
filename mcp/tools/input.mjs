// 星弦 · 交互类工具处理器（click/double_click/move/drag/scroll/type_text/keypress/focus/invoke/set_value）
// 软上限：输入频率（超限只告警；超过倍数自动降速）、连续接管时长（3× 软暂停）、batch 预算由调用方接入。
// 硬闸（宿主保护、遮挡拒绝、急停）在 worker 内执行；模式实时读取。

import { ERROR_CODES, XxError } from '../errors.mjs';

const INPUT_ACTIONS = new Map([
  ['click', 'click'],
  ['double_click', 'double_click'],
  ['move', 'move'],
  ['drag', 'drag'],
  ['scroll', 'scroll'],
  ['type_text', 'type_text'],
  ['keypress', 'keypress'],
  ['focus', 'focus'],
  ['invoke', 'invoke'],
  ['set_value', 'set_value'],
]);

function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

function normalizeInputArgs(tool, args) {
  const out = { ...args };
  if (tool === 'click' || tool === 'double_click') {
    if (args.method === 'background') out.background = true;
    if (tool === 'double_click') out.double = true;
  }
  if (tool === 'type_text') {
    // worker 的 method 取值一致：uia-value / sendinput / clipboard / background / auto
    if (args.text === undefined) throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, 'type_text requires text');
  }
  if (tool === 'keypress') {
    if (!args.keys && Array.isArray(args.chords) && args.chords.length) out.keys = args.chords[0];
  }
  if (tool === 'invoke') {
    const a = String(args.action || 'invoke');
    if (!['invoke', 'toggle', 'select', 'expand', 'collapse', 'check', 'scroll', 'focus', 'range', 'set_range', 'scroll_item', 'scroll_into_view'].includes(a)) {
      throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, `invoke: unsupported action "${a}"`);
    }
    if (a === 'range' || a === 'set_range') {
      const hasNumericRange = args.rangeValue !== undefined && args.rangeValue !== null && Number.isFinite(Number(args.rangeValue));
      const hasStringValue = args.value !== undefined && args.value !== null && String(args.value).trim() !== '' && Number.isFinite(Number(args.value));
      if (!hasNumericRange && !hasStringValue) {
        throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, 'invoke range/set_range requires numeric rangeValue (or numeric value)');
      }
      if (hasNumericRange) out.rangeValue = Number(args.rangeValue);
    }
  }
  return out;
}

export async function inputToolHandler(tool, args, ctx) {
  const action = INPUT_ACTIONS.get(tool);
  if (!action) throw new XxError(ERROR_CODES.UNKNOWN_TOOL, `not an input tool: ${tool}`);
  // 软暂停检查（到 3× 接管时长才触发；不硬拒，返回可继续提示）
  if (ctx.limiter.isSoftPaused()) {
    const pause = ctx.limiter.pauseInfo();
    return {
      ok: true,
      paused: true,
      softPaused: true,
      executed: false,
      tool,
      reason: pause.reason,
      pausedUntil: pause.pausedUntil,
      advice: '连续接管时长超过软上限 3×，已软暂停；请在星弦设置页点击「继续」恢复，或等待窗口结束。',
      softLimit: ctx.limiter.recordExternalSoftLimit({ kind: 'takeoverMs', used: pause.pausedUntil ? pause.pausedUntil - Date.now() : 0, limit: 0, action: 'softPaused', advice: '软暂停期间未执行输入动作。' }),
    };
  }
  // 先按“上一次输入时间”判定是否空闲复位，再记录本次输入；顺序反过来会让 idle 判定恒假。
  const idleReset = ctx.limiter.endTakeoverIfIdle?.() === true;
  const inputCheck = ctx.limiter.checkInput(tool);
  const soft = [...(inputCheck.limits ?? [])];
  const take = ctx.limiter.checkTakeover();
  soft.push(...take);
  if (ctx.limiter.isSoftPaused()) {
    // 软暂停命中时阻止本次输入（之前只提示但仍执行），由用户 /resume 或窗口到期恢复。
    const pause = ctx.limiter.pauseInfo();
    return {
      ok: true, paused: true, softPaused: true, executed: false, tool,
      reason: pause.reason, pausedUntil: pause.pausedUntil,
      advice: '连续接管时长超过软暂停阈值，本次输入未执行；请在星弦设置页点击「继续」恢复，或等待暂停窗口结束。',
      softLimit: [...soft, ctx.limiter.recordExternalSoftLimit({ kind: 'takeoverMs', used: 0, limit: 0, action: 'softPaused', advice: '软暂停期间阻止输入动作。' })],
    };
  }
  if (inputCheck.throttleMs > 0) {
    await sleep(Math.min(2000, inputCheck.throttleMs));
  }
  ctx.limiter.beginTakeover();
  const workerArgs = normalizeInputArgs(tool, args);
  const timeoutMs = tool === 'drag' ? 45_000 : tool === 'type_text' ? 45_000 : tool === 'scroll' ? 20_000 : 25_000;
  let res;
  try {
    res = await ctx.worker.action(action, workerArgs, { timeoutMs });
  } catch (error) {
    const msg = String(error?.message || '');
    if (/emergency stop|急停|XX_EMERGENCY_STOP/i.test(msg)) {
      throw new XxError(ERROR_CODES.EMERGENCY_STOP || 'XX_EMERGENCY_STOP', msg, { hint: '输入急停锁存已激活：请调用 safety_mode(action="release_input", confirm=true) 经用户审批复位，或等待 worker 回收。' });
    }
    throw error;
  }
  const result = { ok: true, tool, ...res };
  if (soft.length) result.softLimit = soft;
  if (inputCheck.throttleMs > 0) result.throttledMs = Math.min(2000, inputCheck.throttleMs);
  if (idleReset) result.takeoverIdleReset = true;
  return result;
}

export function inputToolNames() {
  return [...INPUT_ACTIONS.keys()];
}

export function describeInputTools() {
  return {
    tools: [...INPUT_ACTIONS.entries()].map(([name, action]) => ({ name, workerAction: action })),
    softLimits: ['inputRate', 'takeoverMs', 'softPause'],
    hardGuards: ['host process/window protection', 'occlusion assertion in safe mode', 'failsafe Esc/corner stop', 'input lease single-flight'],
  };
}