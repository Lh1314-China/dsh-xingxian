// 星弦 · 观察类工具处理器（health / snapshot / accessibility_tree / list_windows / find / element_info / ocr / screenshot / wait_for）
// 负责：软上限整形、树档位选择（summary/actionable/full）、观察字节预算与 spill、worker 调用与结果归一。
// 返回对象可直接由 server.mjs 序列化成 MCP 结果；若含 screenshot.base64 / .base64 会被转成 image content block。

import { ERROR_CODES, XxError } from '../errors.mjs';
import { modeSummary } from '../mode.mjs';
import { selectTreeMode, fitObservation } from '../observation-budget.mjs';
import { LIMITS } from '../schema-defs.mjs';
import { postProcessOcr } from '../ocr-post.mjs';

function pickDefined(source, keys) {
  const out = {};
  for (const key of keys) if (source[key] !== undefined && source[key] !== null) out[key] = source[key];
  return out;
}

function limitsFromArgs(args, limiter, kind) {
  const eff = limiter.observationLimits(args, kind);
  const limits = [...(eff.softLimitEntries ?? [])];
  return { eff, limits };
}

function cleanScreenshot(shot) {
  if (!shot || typeof shot !== 'object') return shot;
  const out = { ...shot };
  delete out.base64;
  return out;
}

export async function healthHandler(args, ctx) {
  const quota = ctx.limiter.status().quota;
  let workerHealth = null;
  let workerError = null;
  if (ctx.settings.desktopEnabled) {
    try {
      workerHealth = await ctx.worker.action('health', {}, { timeoutMs: 12_000 });
    } catch (error) {
      workerError = { code: error.code || ERROR_CODES.BACKEND_ERROR, message: error.message };
    }
  }
  let browserStatus = null;
  try { browserStatus = await ctx.browser.status(); } catch (error) { browserStatus = { error: error.message }; }
  const mode = modeSummary();
  return {
    ok: !workerError,
    plugin: { name: 'dsh-xingxian', title: '星弦', version: ctx.version, pid: process.pid, serverName: 'xingxian' },
    backend: workerError ? { state: 'error', error: workerError } : { state: workerHealth ? 'ready' : 'disabled', ...ctx.backend.status().worker },
    desktop: workerHealth ? {
      ok: true,
      dpiAwareness: workerHealth.dpiAwareness,
      virtualScreen: workerHealth.virtualScreen,
      monitorCount: workerHealth.monitorCount,
      monitors: workerHealth.monitors,
      architecture: workerHealth.architecture,
      os: workerHealth.os,
      ocr: workerHealth.ocr,
      failsafe: workerHealth.failsafe,
      inputLease: workerHealth.inputLease,
      foregroundWindow: workerHealth.foregroundWindow,
      cursor: workerHealth.cursor,
      pid: workerHealth.pid,
    } : null,
    mode,
    quota: { profile: quota.profile, label: quota.label, dimensions: ctx.limiter.status().quota },
    limiter: { calls: ctx.limiter.status().calls, softPause: ctx.limiter.status().softPause, softLimitEvents: ctx.limiter.status().softLimitEvents },
    settings: {
      computerUseEnabled: ctx.settings.computerUseEnabled,
      desktopEnabled: ctx.settings.desktopEnabled,
      browserEnabled: ctx.settings.browserEnabled,
      toolPreset: ctx.settings.toolPreset,
      quotaProfile: ctx.settings.quotaProfile,
      ocrLanguage: ctx.settings.ocrLanguage,
    },
    browser: browserStatus,
    audit: ctx.audit.status(),
    treeDelta: ctx.tracker.stats(),
    coordinateContract: 'physical pixels, per-monitor-v2 DPI aware; origin = virtual desktop top-left',
  };
}

export async function treeHandler(args, ctx, { withShot = false } = {}) {
  const kind = withShot ? 'snapshot' : 'accessibility_tree';
  const { eff, limits } = limitsFromArgs(args, ctx.limiter, kind);
  const maxNodes = Number(eff.maxNodes) || LIMITS.DEFAULT_NODES;
  const maxDepth = Number(eff.maxDepth) || LIMITS.DEFAULT_DEPTH;
  const treeTimeoutMs = Number(eff.treeTimeoutMs) || LIMITS.TREE_TIMEOUT_DEFAULT;
  const mode = String(args.mode || 'summary');
  const workerArgs = {
    maxNodes,
    maxDepth,
    treeTimeoutMs,
    ...(args.windowId ? { windowId: args.windowId } : {}),
    ...(args.foregroundOnly ? { foregroundOnly: true } : {}),
    ...(args.refresh ? { refresh: true } : {}),
    ...(args.delta ? { delta: true } : {}),
  };
  if (withShot) {
    const includeScreenshot = args.includeScreenshot !== false;
    workerArgs.includeScreenshot = includeScreenshot;
    if (includeScreenshot) {
      if (args.maxWidth !== undefined) workerArgs.maxWidth = eff.maxWidth;
      else if (eff.maxWidth != null) workerArgs.maxWidth = eff.maxWidth;
      if (args.annotate) workerArgs.annotate = true;
    }
  }
  const started = Date.now();
  const raw = await ctx.worker.action(withShot ? 'snapshot' : 'accessibility_tree', workerArgs, { timeoutMs: Math.max(15_000, treeTimeoutMs + 12_000) });
  const nodes = Array.isArray(raw.nodes) ? raw.nodes : [];
  const selected = selectTreeMode(nodes, mode);
  // delta：服务端跟踪（与 worker sig 互补）
  let deltaInfo = null;
  if (args.delta) {
    const d = ctx.tracker.compute(kind, selected.nodes, { delta: true });
    deltaInfo = { added: d.added.length, changed: d.changed.length, removed: d.removed.length, unchanged: d.unchangedCount, generation: d.generation };
  }
  const payload = {
    ok: true,
    tool: kind,
    mode,
    cacheHit: Boolean(raw.cacheHit),
    delta: Boolean(args.delta),
    deltaInfo,
    stats: { ...(raw.stats ?? {}), selectedNodes: selected.nodes.length, droppedByMode: selected.dropped },
    nodes: selected.nodes,
    removedCount: raw.removedCount ?? 0,
    ...(limits.length ? { softLimit: limits } : {}),
  };
  let screenshot = null;
  if (withShot && raw.screenshot) {
    const shot = raw.screenshot;
    screenshot = {
      mimeType: shot.mimeType,
      meta: shot.meta,
      base64: shot.base64,
    };
    payload.screenshot = cleanScreenshot(shot);
  }
  const maxBytes = eff.maxBytes === null || eff.maxBytes === undefined ? 0 : Number(eff.maxBytes);
  const fitted = fitObservation(payload, { maxBytes, tools: [kind], sessionKey: `tree:${kind}` });
  const result = fitted.value;
  if (fitted.spilled) result.spill = fitted.spilled;
  if (fitted.truncated) result.truncatedByBudget = true;
  if (screenshot?.base64 && args.includeScreenshot !== false) {
    result.__image = { base64: screenshot.base64, mimeType: screenshot.mimeType || 'image/png', path: result.screenshot?.meta?.path };
  }
  return { result, softLimits: limits, durationMs: Date.now() - started };
}

export async function snapshotHandler(args, ctx) {
  return (await treeHandler(args, ctx, { withShot: true })).result;
}

export async function accessibilityTreeHandler(args, ctx) {
  return (await treeHandler(args, ctx, { withShot: false })).result;
}

export async function listWindowsHandler(args, ctx) {
  const workerArgs = {
    limit: Math.min(LIMITS.WINDOW_LIST_MAX, Math.max(1, Number(args.limit) || LIMITS.WINDOW_LIST_DEFAULT)),
    includeHidden: Boolean(args.includeHidden),
    includeMinimized: args.includeMinimized !== false,
    ...(args.filter ? { filter: args.filter } : {}),
  };
  const res = await ctx.worker.action('list_windows', workerArgs, { timeoutMs: 12_000 });
  return { ok: true, ...res };
}

export async function findHandler(args, ctx) {
  const { eff, limits } = limitsFromArgs(args, ctx.limiter, 'find');
  const workerArgs = {
    ...pickDefined(args, ['text', 'name', 'nameMatch', 'role', 'automationId', 'className', 'processName', 'windowId', 'mode', 'includeOffscreen', 'foregroundOnly']),
    maxResults: Math.min(LIMITS.FIND_RESULTS_MAX, Math.max(1, Number(args.maxResults) || LIMITS.FIND_RESULTS_DEFAULT)),
    timeoutMs: Math.min(LIMITS.FIND_TIMEOUT_MAX, Math.max(100, Number(args.timeoutMs) || 5000)),
    maxNodes: Number(eff.maxNodes) || 3000,
  };
  const res = await ctx.worker.action('find', workerArgs, { timeoutMs: workerArgs.timeoutMs + 12_000 });
  return { ok: true, ...res, softLimit: limits.length ? limits : undefined };
}

export async function elementInfoHandler(args, ctx) {
  const workerArgs = pickDefined(args, ['elementId', 'x', 'y', 'includeChildren']);
  if (!workerArgs.elementId && !(Number.isFinite(workerArgs.x) && Number.isFinite(workerArgs.y))) {
    throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, 'element_info requires elementId or x/y coordinates');
  }
  const res = await ctx.worker.action('element_info', workerArgs, { timeoutMs: 12_000 });
  return { ok: true, ...res };
}

export async function ocrHandler(args, ctx) {
  const quota = ctx.limiter.status().quota;
  let maxWidth = args.maxWidth;
  if (maxWidth === undefined && quota.ocrMaxWidth && quota.ocrMaxWidth > 0) maxWidth = quota.ocrMaxWidth;
  const soft = [];
  if (quota.ocrMaxWidth && maxWidth && maxWidth > quota.ocrMaxWidth) {
    soft.push(ctx.limiter.recordExternalSoftLimit({ kind: 'ocrMaxWidth', used: maxWidth, limit: quota.ocrMaxWidth, action: 'clamped', advice: `OCR maxWidth 超过 ${quota.profile} 档软上限，已钳制。` }));
    maxWidth = quota.ocrMaxWidth;
  }
  const workerArgs = pickDefined(args, ['windowId', 'x', 'y', 'width', 'height', 'monitor', 'scale', 'language', 'maxLines']);
  if (maxWidth !== undefined) workerArgs.maxWidth = maxWidth;
  const res = await ctx.worker.action('ocr', workerArgs, { timeoutMs: 45_000 });
  let postProcess = null;
  if (res && args.postProcess !== false) {
    try {
      const pp = postProcessOcr(res, { iouThreshold: Number(args.mergeIou) > 0 ? Number(args.mergeIou) : undefined });
      postProcess = {
        wordCount: pp.wordCount ?? 0,
        originalWordCount: pp.originalWordCount ?? 0,
        duplicateWordsMerged: pp.duplicateWordsMerged ?? 0,
        lineCount: Array.isArray(pp.lines) ? pp.lines.length : 0,
        paragraphCount: Array.isArray(pp.paragraphs) ? pp.paragraphs.length : 0,
        lines: Array.isArray(pp.lines) ? pp.lines.slice(0, 400) : [],
        paragraphs: Array.isArray(pp.paragraphs) ? pp.paragraphs.slice(0, 200) : [],
      };
    } catch (error) {
      postProcess = { error: String(error?.message ?? error).slice(0, 200) };
    }
  }
  return { ok: true, ...res, postProcess: postProcess || undefined, softLimit: soft.length ? soft : undefined };
}

export async function screenshotHandler(args, ctx) {
  const quota = ctx.limiter.status().quota;
  let maxWidth = args.maxWidth;
  if (maxWidth === undefined && quota.screenshotWidth) maxWidth = quota.screenshotWidth;
  const soft = [];
  if (quota.screenshotWidth && typeof maxWidth === 'number' && maxWidth > quota.screenshotWidth && quota.screenshotWidth > 0) {
    soft.push(ctx.limiter.recordExternalSoftLimit({ kind: 'screenshotWidth', used: maxWidth, limit: quota.screenshotWidth, action: 'clamped', advice: `截图宽度超过 ${quota.profile} 档软上限，已钳制。` }));
    maxWidth = quota.screenshotWidth;
  }
  const workerArgs = {
    ...pickDefined(args, ['windowId', 'x', 'y', 'width', 'height', 'monitor', 'format', 'quality', 'zoom', 'annotate']),
    includeData: args.includeData !== false,
  };
  if (maxWidth !== undefined) workerArgs.maxWidth = maxWidth;
  const res = await ctx.worker.action('screenshot', workerArgs, { timeoutMs: 30_000 });
  const result = { ok: true, ...res };
  if (res.base64) {
    result.__image = { base64: res.base64, mimeType: res.mimeType, path: res.meta?.path };
    delete result.base64;
  }
  if (soft.length) result.softLimit = soft;
  return result;
}

export async function waitForHandler(args, ctx) {
  const condition = String(args.condition || '');
  if (!['window', 'element', 'text', 'stable', 'process'].includes(condition)) {
    throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, `wait_for: unsupported condition "${condition}"`);
  }
  const timeoutMs = Math.min(LIMITS.WAIT_FOR_MAX_MS, Math.max(100, Number(args.timeoutMs) || LIMITS.WAIT_FOR_DEFAULT_MS));
  const workerArgs = {
    ...pickDefined(args, ['title', 'titleContains', 'processName', 'text', 'role', 'windowId', 'foregroundOnly']),
    condition,
    timeoutMs,
    intervalMs: Math.min(2000, Math.max(100, Number(args.intervalMs) || 250)),
    visible: args.visible !== false,
    stableMs: Math.min(10000, Math.max(200, Number(args.stableMs) || 800)),
  };
  const res = await ctx.worker.action('wait_for', workerArgs, { timeoutMs: timeoutMs + 8000 });
  return { ok: Boolean(res.ok !== false), ...res };
}