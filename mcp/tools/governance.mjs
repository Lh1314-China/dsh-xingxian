// 星弦 · 治理类工具（tools / audit / safety_mode / user_guide）与 wait
// tools 的 enable/disable 仅影响当前 MCP 会话的工具列表，并通过回调触发 notifications/tools/list_changed。

import { TOOL_DEFS, TOOL_BY_NAME, TOOL_NAMES, LITE_TOOLS, TOOL_PRESETS, toolsForPreset, isToolName } from '../catalog.mjs';
import { buildToolDefinitions, TOOL_SCHEMAS, LIMITS } from '../schema-defs.mjs';
import { modeSummary } from '../mode.mjs';
import { readQuotaDocument, getQuotaProfile, QUOTA_PROFILES, describeQuotaProfiles } from '../soft-limits.mjs';
import { ERROR_CODES, XxError } from '../errors.mjs';

const KIND_ALIASES = Object.freeze({
  call: 'tool', tool: 'tool',
  soft_limit: 'soft-limit', softlimit: 'soft-limit', 'soft-limit': 'soft-limit',
  deny: 'policy-block', policy: 'policy-block', policy_block: 'policy-block', 'policy-block': 'policy-block',
  allow: 'policy-allow', 'policy-allow': 'policy-allow',
  approval: 'approval', 'tool-start': 'tool-start', receipt: 'tool-start', start: 'tool-start',
  mode: 'mode', quota: 'quota', settings: 'settings', event: 'event', error: 'error',
});

export function toolsAction(args, ctx) {
  const action = String(args.action || 'list').toLowerCase();
  const enabled = new Set(ctx.getEnabledTools());
  if (action === 'list') {
    return {
      ok: true,
      action: 'list',
      total: TOOL_DEFS.length,
      enabledCount: enabled.size,
      presets: { full: TOOL_PRESETS.full.length, lite: LITE_TOOLS.length, lazy: TOOL_PRESETS.lazy.length, custom: 'custom' },
      tools: TOOL_DEFS.map((def) => ({
        name: def.name,
        group: def.group,
        title: def.title,
        lite: def.lite,
        readOnly: Boolean(def.readOnly),
        destructive: Boolean(def.destructive),
        policyRelevant: Boolean(def.readOnly),
        enabled: enabled.has(def.name),
        summary: def.summary,
      })),
    };
  }
  if (action === 'experience') return experienceToolAction(args.experience || {}, ctx);
  const names = Array.isArray(args.names) ? args.names.map(String) : [];
  const unknown = names.filter((n) => !isToolName(n));
  if (action === 'describe') {
    const targets = names.length ? names : [...TOOL_NAMES];
    const defs = buildToolDefinitions({ names: targets });
    return {
      ok: true,
      action: 'describe',
      count: defs.length,
      tools: defs.map((d) => ({
        ...d,
        lite: Boolean(TOOL_BY_NAME[d.name]?.lite),
        enabled: enabled.has(d.name),
        schema: TOOL_SCHEMAS[d.name],
      })),
      ...(unknown.length ? { unknown } : {}),
    };
  }
  if (action === 'enable' || action === 'disable') {
    if (unknown.length) throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, `unknown tool names: ${unknown.join(', ')}`);
    if (!names.length) throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, `tools.${action} requires names`);
    if (action === 'enable') for (const n of names) enabled.add(n);
    else for (const n of names) enabled.delete(n);
    // 治理入口 tools 自身始终可用，避免把自己关掉后无法恢复
    enabled.add('tools');
    const next = TOOL_NAMES.filter((n) => enabled.has(n));
    ctx.setEnabledTools(next);
    return { ok: true, action, changed: names, enabledCount: next.length, enabled: next };
  }
  if (action === 'reset') {
    const preset = ctx.settings.toolPreset === 'auto' ? (ctx.settings.toolMode || 'full') : ctx.settings.toolPreset;
    let next;
    if (preset === 'custom') {
      const custom = Array.isArray(ctx.settings.enabledTools) ? ctx.settings.enabledTools : TOOL_NAMES;
      next = toolsForPreset('custom', custom);
    } else {
      next = toolsForPreset(preset, null);
    }
    if (!next.includes('tools')) next = ['tools', ...next];
    ctx.setEnabledTools(next);
    return { ok: true, action: 'reset', preset, enabledCount: next.length, enabled: next };
  }
  throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, `tools: unknown action "${action}"`);
}

export function experienceToolAction(expArgs, ctx) {
  const store = ctx.experiences;
  if (!store) throw new XxError(ERROR_CODES.INTERNAL_ERROR, 'experience store is not initialized');
  const a = String(expArgs.action || 'status').toLowerCase();
  switch (a) {
    case 'status':
      return { ok: true, tool: 'tools', action: 'experience.status', enabled: store.isEnabled(), count: store.list({ limit: 500 }).length, limits: { maxEntries: 500, maxQueryResults: 8 } };
    case 'enable':
      return { ok: true, tool: 'tools', action: 'experience.enable', ...store.setEnabled(true, { source: 'mcp-tool' }) };
    case 'disable':
      return { ok: true, tool: 'tools', action: 'experience.disable', ...store.setEnabled(false, { source: 'mcp-tool' }) };
    case 'search': {
      const results = store.search(String(expArgs.query || ''), { limit: expArgs.limit || 8 });
      return { ok: true, tool: 'tools', action: 'experience.search', query: String(expArgs.query || ''), count: results.length, results };
    }
    case 'add': {
      const entry = store.add({
        task: expArgs.task, summary: expArgs.summary || '', tips: expArgs.tips || '',
        tools: Array.isArray(expArgs.tools) ? expArgs.tools : [],
        tags: Array.isArray(expArgs.tags) ? expArgs.tags : [],
        source: 'mcp-tool',
      });
      return { ok: true, tool: 'tools', action: 'experience.add', entry };
    }
    case 'feedback': {
      if (!expArgs.id) throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, 'experience.feedback requires id');
      return { ok: true, tool: 'tools', action: 'experience.feedback', entry: store.feedback(expArgs.id, expArgs.delta ?? 1, expArgs.query || '') };
    }
    case 'delete': {
      if (!expArgs.id) throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, 'experience.delete requires id');
      return { ok: true, tool: 'tools', action: 'experience.delete', ...store.delete(expArgs.id), id: expArgs.id };
    }
    case 'clear':
      return { ok: true, tool: 'tools', action: 'experience.clear', ...store.clear() };
    case 'import':
      return { ok: true, tool: 'tools', action: 'experience.import', ...store.import(Array.isArray(expArgs.entries) ? expArgs.entries : [], { merge: true }) };
    case 'export':
      return { ok: true, tool: 'tools', action: 'experience.export', format: 'json', count: store.list({ limit: 500 }).length, data: store.export({ format: 'json' }) };
    case 'build_index':
      return { ok: true, tool: 'tools', action: 'experience.build_index', ...store.buildIndex() };
    case 'prompt': {
      const query = String(expArgs.query || '');
      const prompt = store.buildPromptContext(query, { limit: expArgs.limit || 5 });
      let augmented = null;
      if (expArgs.toolName) augmented = store.augmentToolDescription(String(expArgs.toolName), String(expArgs.baseDescription || ''), query);
      return { ok: true, tool: 'tools', action: 'experience.prompt', enabled: store.isEnabled(), prompt, augmentedDescription: augmented };
    }
    default:
      throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, `experience: unknown action "${a}"`);
  }
}

export function auditAction(args, ctx) {
  const limit = Math.min(LIMITS.AUDIT_LIMIT_MAX, Math.max(1, Number(args.limit) || LIMITS.AUDIT_LIMIT_DEFAULT));
  const rawKind = args.kind ? String(args.kind).toLowerCase() : null;
  const kind = rawKind ? (KIND_ALIASES[rawKind] ?? rawKind) : null;
  const tool = args.tool ? String(args.tool) : null;
  const since = args.sinceMs ? Date.now() - Math.max(1, Number(args.sinceMs)) : null;
  const q = ctx.audit.query({ limit, kind, tool, since });
  let entries = q.entries;
  let bytes = Buffer.byteLength(JSON.stringify(entries), 'utf8');
  let truncatedByBytes = false;
  const cap = LIMITS.AUDIT_BYTES_MAX;
  while (bytes > cap && entries.length > 0) {
    entries = entries.slice(Math.max(1, Math.ceil(entries.length / 4)));
    bytes = Buffer.byteLength(JSON.stringify(entries), 'utf8');
    truncatedByBytes = true;
  }
  return {
    ok: true,
    action: 'audit',
    file: q.file,
    exists: q.exists,
    limit,
    kind: kind ?? null,
    tool,
    sinceMs: args.sinceMs ?? null,
    total: entries.length,
    truncated: Boolean(q.truncated || truncatedByBytes),
    bytes,
    capBytes: cap,
    entries,
  };
}

export async function safetyModeAction(args, ctx) {
  const action = String(args.action || 'status').toLowerCase();
  if (action === 'release_input') {
    if (args.confirm !== true) throw new XxError(ERROR_CODES.CONFIRM_REQUIRED, 'safety_mode release_input requires confirm=true');
    let res;
    try {
      res = await ctx.worker.action('release_input', {}, { timeoutMs: 15000 });
    } catch (error) {
      try { ctx.audit.record('release-input', { ok: false, released: false, error: String(error?.message ?? error).slice(0, 300) }); } catch { /* audit 失败不覆盖原始错误 */ }
      if (error instanceof XxError) throw error;
      throw new XxError(ERROR_CODES.SYSTEM_ERROR, `release_input failed: ${String(error?.message ?? error).slice(0, 300)}`);
    }
    if (res && res.ok === false) {
      const msg = String(res.error || res.message || 'worker rejected release_input').slice(0, 300);
      try { ctx.audit.record('release-input', { ok: false, released: false, error: msg }); } catch { /* ignore */ }
      throw new XxError(ERROR_CODES.SYSTEM_ERROR, `release_input rejected by worker: ${msg}`);
    }
    try { ctx.audit.record('release-input', { ok: true, released: true }); } catch { /* audit 失败不改变复位结果 */ }
    return { ok: true, released: true, tool: 'safety_mode', action: 'release_input', worker: res };
  }
  const mode = modeSummary();
  const quotaDoc = readQuotaDocument();
  const quota = ctx.limiter.status().quota;
  return {
    ok: true,
    readOnly: true,
    mode: mode.mode,
    valid: mode.valid,
    warning: mode.warning,
    changedAt: mode.changedAt,
    changedBy: mode.changedBy,
    semantics: mode.semantics,
    quota: {
      profile: quota.profile,
      label: quota.label,
      valid: quotaDoc.valid,
      warning: quotaDoc.warning,
      dimensions: quota,
    },
    availableQuotaProfiles: describeQuotaProfiles(),
    switchPolicy: '安全模式与配额档位只能由用户在星弦设置页点击切换（回环 Host 路由 + 一次性确认）；本工具只读，任何参数都被忽略。',
    softPaused: ctx.limiter.pauseInfo(),
    hardGuards: ['host process/window protection', 'audit cannot be disabled', 'failsafe Esc/corner hotzone', 'one-time approval grants', 'metadata/UNC/dangerous-scheme blocklist'],
  };
}

export async function userGuideAction(args, ctx) {
  const mode = String(args.mode || 'point');
  if (!['point', 'click', 'drag'].includes(mode)) throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, `user_guide: unsupported mode "${mode}"`);
  const prompt = String(args.prompt || '请用真实鼠标指向目标位置（Esc 取消）').slice(0, 200);
  const seconds = Math.min(LIMITS.GUIDE_SECONDS_MAX, Math.max(1, Number(args.seconds) || LIMITS.GUIDE_SECONDS_DEFAULT));
  const timeoutMs = Math.min(70000, Math.max(3000, Number(args.timeoutMs) || (seconds * 1000 + 5000)));
  const res = await ctx.worker.action('user_guide', { mode, prompt, seconds }, { timeoutMs });
  return { ok: true, tool: 'user_guide', mode, seconds, ...res };
}

export async function waitAction(args) {
  const raw = args.ms === undefined || args.ms === null ? 1000 : Number(args.ms);
  const requested = Number.isFinite(raw) ? Math.min(LIMITS.WAIT_MAX_MS, Math.max(0, Math.round(raw))) : 1000;
  const started = Date.now();
  if (requested > 0) await new Promise((resolve) => setTimeout(resolve, requested));
  return { ok: true, tool: 'wait', requestedMs: requested, waitedMs: Date.now() - started };
}

export function governanceToolNames() {
  return ['tools', 'audit', 'safety_mode', 'user_guide', 'wait'];
}