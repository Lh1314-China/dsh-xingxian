// 星弦（dsh-xingxian）· MCP stdio server
// 职责：JSON-RPC/NDJSON 帧处理、tools/list、tools/call 全链路（schema 校验 → 策略/grant → 软上限 → 处理器 → 审计 → 内容块格式化）。
// 不在 stdout 打印任何日志；stdout 只允许 JSON-RPC 帧（StdoutGuard 守卫）。

import process from 'node:process';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import fs from 'node:fs';
import {
  MessageReader, encodeMessage, validateArguments, toMcpTool, StdoutGuard, stableStringify,
} from './protocol.mjs';
import {
  ERROR_CODES, XxError, errorResult, jsonResult, normalizeError, redactErrorMessage,
} from './errors.mjs';
import {
  paths, ensureDataDirs, pluginVersion, sweepDirectory, dataRoot, resetDataRootCache,
} from './paths.mjs';
import { readMode, readModeDocument, modeSummary } from './mode.mjs';
import { resolveQuota, createSoftLimiter, summarizeSoftLimits, readQuotaDocument, getQuotaProfile, QUOTA_PROFILE_NAMES } from './soft-limits.mjs';
import { readSettingsFromEnv, normalizeSettings, enabledToolsForSettings } from './settings.mjs';
import { buildToolDefinitions, TOOL_SCHEMAS, checkDescriptionConsistency, LIMITS } from './schema-defs.mjs';
import { TOOL_BY_NAME, TOOL_NAMES, toolsForPreset, isToolName } from './catalog.mjs';
import { PolicyEngine, argsDigest, GRANT_FIELD } from './policy.mjs';
import { createAuditLogger, summarizeAudit, redactText } from './audit.mjs';
import { TreeDeltaTracker, fitObservation } from './observation-budget.mjs';
import { createDesktopBackend } from './desktop-backend.mjs';
import { BrowserChannel } from './browser/browser-channel.mjs';
import { createHostExtensionBridgeProxy } from './browser/extension-proxy.mjs';
import { WorkflowStore, validateWorkflowName, buildWorkflowApprovalBinding } from './workflow/store.mjs';
import { dispatchTool, assertAllToolsHaveHandlers } from './tools/index.mjs';
import { RecordingStore, RecorderManager } from './recording.mjs';
import { ExperienceStore } from './experience.mjs';
import { OverlayManager } from './overlay.mjs';
import { SessionManager } from './sessions.mjs';

export const SERVER_INFO = Object.freeze({ name: 'xingxian', title: '星弦', version: pluginVersion() });
const SERVER_INSTRUCTIONS = [
  '星弦（dsh-xingxian）是原创的 Windows 电脑操控插件：桌面（UIA 无障碍树、截图、Windows OCR、输入注入、窗口管理）、',
  '浏览器（隔离 profile 的 CDP 通道）、系统管理面（终端/文件/进程/剪贴板/注册表/服务/通知）、批量与工作流。',
  '坐标契约：所有 x/y/rect 都是物理像素，per-monitor-v2 DPI 感知，原点为虚拟桌面左上角。',
  '安全：safe/free 模式与软配额档位只能由用户在星弦设置页切换（safety_mode 只读）；危险动作会请求用户审批。',
  '建议先调用 health 了解环境，再用 snapshot/find 观察，用 elementId 操作；批量用 batch 附带一次观察。',
  '软上限只会整形/告警/软停，不拒绝普通调用；返回中的 softLimit 字段说明触发情况。',
].join('\n');

function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

export function parseServerArgs(argv = process.argv.slice(2)) {
  const out = { selfTest: false, listTools: false, version: false, help: false, dataDir: null, sessionId: null, sessionScope: null, sessionPreset: 'full', sessionName: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--self-test' || a === '--selftest') out.selfTest = true;
    else if (a === '--list-tools') out.listTools = true;
    else if (a === '--version' || a === '-v') out.version = true;
    else if (a === '--help' || a === '-h') out.help = true;
    else if (a === '--data-dir' && argv[i + 1]) { out.dataDir = argv[++i]; }
    else if (a === '--session-id' && argv[i + 1]) { out.sessionId = argv[++i]; }
    else if (a === '--session-scope' && argv[i + 1]) { out.sessionScope = argv[++i]; }
    else if (a === '--session-preset' && argv[i + 1]) { out.sessionPreset = argv[++i]; }
    else if (a === '--session-name' && argv[i + 1]) { out.sessionName = argv[++i]; }
  }
  return out;
}

export function buildRuntime(options = {}) {
  const env = options.env ?? process.env;
  ensureDataDirs();
  const settings = normalizeSettings(options.settings ?? readSettingsFromEnv(env));
  const audit = createAuditLogger({ maxBytes: settings.auditMaxBytes });
  // 启动时做一次过期清理（截图/spill/旧审计行）
  try {
    const quota = resolveQuota({ env });
    sweepDirectory(paths.shotsDir(), quota.retentionMs);
    sweepDirectory(paths.spillDir(), quota.spillRetentionMs);
    if (settings.auditRetentionDays) audit.pruneOlderThan(settings.auditRetentionDays);
  } catch (error) {
    safeStderr(`startup sweep warning: ${error.message}`);
  }

  const quotaOverrides = () => (Number.isFinite(settings.softPauseTakeoverMinutes) ? { softPauseTakeoverMinutes: settings.softPauseTakeoverMinutes } : null);
  let quotaCache = resolveQuota({ name: readQuotaDocument().profile, env, overrides: quotaOverrides() });
  const limiter = createSoftLimiter({ quota: quotaCache, resumeFile: path.join(paths.runtimeDir(), 'resume-softpause.json') });
  const tracker = new TreeDeltaTracker();
  const workflows = new WorkflowStore();
  const recordingStore = new RecordingStore();
  const recorder = new RecorderManager({ store: recordingStore });
  const experiences = new ExperienceStore();
  const overlay = new OverlayManager();
  const sessions = new SessionManager();
  const browser = new BrowserChannel({ settings, env, quotaProvider: () => quotaCache });
  // 与 Host 共享的审批密钥；Host 通过 XX_APPROVAL_SECRET 下发给 MCP 子进程。
  const approvalSecret = String(options.approvalSecret ?? env.XX_APPROVAL_SECRET ?? '');
  // 扩展 Native 桥由 Host 持有；MCP 子进程经 Host 回环 HTTP 代理转发扩展命令。
  const extensionBridge = options.extensionBridge ?? createHostExtensionBridgeProxy({ env });
  const backend = createDesktopBackend({
    env,
    modeProvider: () => readMode(),
    quotaProvider: () => quotaCache,
    ocrLanguageProvider: () => settings.ocrLanguage,
  });
  const policy = new PolicyEngine({
    env, settings, modeProvider: () => readMode(),
    nonceDir: path.join(paths.locksDir(), 'grant-nonces'),
  });

  function refreshQuota() {
    try {
      const doc = readQuotaDocument();
      const name = doc.valid ? doc.profile : (env.XX_QUOTA_PROFILE && QUOTA_PROFILE_NAMES.includes(env.XX_QUOTA_PROFILE) ? env.XX_QUOTA_PROFILE : readQuotaDocument().profile);
      const next = resolveQuota({ name, env, overrides: quotaOverrides() });
      if (next.profile !== quotaCache.profile || JSON.stringify(next) !== JSON.stringify(quotaCache)) {
        quotaCache = next;
        limiter.setQuota(next);
      }
    } catch { /* 保持上一个配额 */ }
    return quotaCache;
  }

  const initialEnabled = (() => {
    if (env.XX_ENABLED_TOOLS) {
      try {
        const parsed = JSON.parse(env.XX_ENABLED_TOOLS);
        if (Array.isArray(parsed)) {
          const list = TOOL_NAMES.filter((n) => parsed.includes(n));
          if (!list.includes('tools')) list.unshift('tools');
          return list.length ? list : [...TOOL_NAMES];
        }
      } catch { /* fallthrough */ }
    }
    const preset = env.XX_TOOL_PRESET || (settings.toolPreset === 'auto' ? (settings.toolMode || 'full') : settings.toolPreset);
    if (preset === 'custom') return toolsForPreset('custom', settings.enabledTools);
    return toolsForPreset(preset, null);
  })();
  let enabledTools = new Set(initialEnabled);
  enabledTools.add('tools');
  let toolsListChanged = null;

  const runtime = {
    env,
    settings,
    audit,
    limiter,
    tracker,
    workflows,
    recordingStore,
    recorder,
    experiences,
    overlay,
    sessions,
    browser,
    approvalSecret,
    extensionBridge,
    backend,
    worker: backend,
    policy,
    version: SERVER_INFO.version,
    refreshQuota,
    getQuota: () => quotaCache,
    get mode() { return readMode(); },
    enabledTools: () => [...enabledTools],
    isEnabled: (n) => enabledTools.has(n),
    setEnabled: (list) => {
      enabledTools = new Set(list.filter((n) => isToolName(n)));
      enabledTools.add('tools');
      if (typeof toolsListChanged === 'function') toolsListChanged([...enabledTools]);
    },
    setToolsListChangedHandler: (fn) => { toolsListChanged = fn; },
  };
  return runtime;
}

function safeStderr(line) {
  try { process.stderr.write(`[dsh-xingxian] ${line}\n`); } catch { /* ignore */ }
}

function extractImages(payload) {
  const images = [];
  if (payload && typeof payload === 'object') {
    if (payload.__image && payload.__image.base64) {
      images.push({ data: payload.__image.base64, mimeType: payload.__image.mimeType || 'image/png', path: payload.__image.path });
      delete payload.__image;
    }
    if (payload.image && payload.image.base64 && !payload.__image) {
      images.push({ data: payload.image.base64, mimeType: payload.image.mimeType || 'image/png', path: payload.image.path });
      delete payload.image;
    }
  }
  return images;
}

function formatToolResult(payload, images) {
  let result;
  if (payload && typeof payload === 'object' && payload.ok === false && payload.code) {
    const text = `${payload.code}: ${payload.error || 'action failed'}${payload.hint ? ` | hint: ${payload.hint}` : ''}`;
    const structured = { ok: false, ...payload };
    result = { isError: true, content: [{ type: 'text', text }], structuredContent: structured };
  } else {
    const text = JSON.stringify(payload, null, 2);
    result = { content: [{ type: 'text', text }], structuredContent: payload && typeof payload === 'object' && !Array.isArray(payload) ? { ok: true, ...payload } : { ok: true, value: payload } };
  }
  for (const img of images) {
    result.content.push({ type: 'image', data: img.data, mimeType: img.mimeType });
  }
  return result;
}

function collectSoftLimits(result, initial = []) {
  const out = [...initial];
  if (result && typeof result === 'object') {
    const sl = result.softLimit;
    if (Array.isArray(sl)) out.push(...sl.filter(Boolean));
    else if (sl && typeof sl === 'object') out.push(sl);
  }
  return out;
}

export function createServer(options = {}) {
  const runtime = options.runtime ?? buildRuntime(options);
  const notifyFn = typeof options.notifyFn === 'function' ? options.notifyFn : null;
  const reader = options.reader ?? new MessageReader();
  const guard = options.guard ?? new StdoutGuard(process.stdout, (sample) => safeStderr(`stdout guard blocked stray write: ${sample}`));
  guard.install();
  // 可选多会话接线：--session-id 把本 server 实例绑定到一个 SessionManager 会话，
  // 真实执行工具范围检查、单会话单飞与调用统计（sessions.json 持久化）。
  let serverSession = null;
  if (options.sessionId) {
    serverSession = runtime.sessions.get(String(options.sessionId));
    if (!serverSession) {
      const sessionScope = options.sessionScope
        ? String(options.sessionScope).split(/[,\s]+/).filter(Boolean)
        : null;
      serverSession = runtime.sessions.create({
        sessionId: String(options.sessionId),
        name: String(options.sessionName || options.sessionId),
        toolScope: sessionScope,
        preset: String(options.sessionPreset || 'full'),
      });
    }
  }
  const write = (message) => guard.writeLine(encodeMessage(message));
  let initialized = false;
  let shuttingDown = false;
  let active = 0;
  const inFlight = new Set();

  runtime.setToolsListChangedHandler((list) => {
    if (!initialized) return;
    write({ jsonrpc: '2.0', method: 'notifications/tools/list_changed', params: { enabledCount: list.length } });
  });

  function respond(id, result) { if (id !== undefined && id !== null) write({ jsonrpc: '2.0', id, result }); }
  function respondError(id, code, message, data) {
    if (id !== undefined && id !== null) write({ jsonrpc: '2.0', id, error: { code, message, ...(data !== undefined ? { data } : {}) } });
  }

  async function handleToolCall(id, params) {
    const started = Date.now();
    const name = String(params?.name ?? '');
    const rawArgs = params?.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments) ? params.arguments : {};
    const callId = `c${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    if (!isToolName(name)) {
      const err = new XxError(ERROR_CODES.UNKNOWN_TOOL, `unknown tool: ${name}`);
      runtime.audit.record('tool', { tool: name || '(missing)', ok: false, code: err.code, error: err.message, durationMs: 0, args: {}, callId });
      respond(id, errorResult(err));
      return;
    }
    if (!runtime.isEnabled(name)) {
      const err = new XxError(ERROR_CODES.TOOL_DISABLED, `tool "${name}" is disabled in this session`, { hint: '调用 tools(action="enable", names=[...]) 或 tools(action="reset") 恢复。' });
      runtime.audit.record('tool', { tool: name, ok: false, code: err.code, error: err.message, durationMs: 0, args: {}, callId });
      respond(id, errorResult(err));
      return;
    }
    if (serverSession) {
      const scopeCheck = runtime.sessions.isToolAllowed(serverSession.id, name);
      if (!scopeCheck.allowed) {
        const err = new XxError(ERROR_CODES.POLICY_DENIED, `session ${serverSession.id}: ${scopeCheck.reason}`);
        runtime.audit.record('tool', { tool: name, ok: false, code: err.code, error: err.message, durationMs: 0, args: {}, callId });
        respond(id, errorResult(err));
        return;
      }
    }
    const schema = TOOL_SCHEMAS[name];
    // 先剥离 Host 注入的保留字段，再做 schema 校验（additionalProperties:false 拒不认识别 __xxGrant）。
    const grantToken = Object.hasOwn(rawArgs, GRANT_FIELD)
      ? (typeof rawArgs[GRANT_FIELD] === 'string' ? rawArgs[GRANT_FIELD] : '')
      : null;
    const cleanArgs = { ...rawArgs };
    delete cleanArgs[GRANT_FIELD];
    const validation = validateArguments(schema, cleanArgs);
    if (!validation.ok) {
      const err = new XxError(ERROR_CODES.INVALID_ARGUMENTS, `invalid arguments for ${name}: ${validation.errors.slice(0, 8).join('; ')}`, { details: validation.errors.slice(0, 20) });
      runtime.audit.record('tool', { tool: name, ok: false, code: err.code, error: err.message, durationMs: Date.now() - started, args: cleanArgs, callId });
      respond(id, errorResult(err));
      return;
    }
    if (name === 'batch' && cleanArgs.workflow && cleanArgs.workflow.run) {
      if (Array.isArray(cleanArgs.steps) && cleanArgs.steps.length > 0) {
        const err = new XxError(ERROR_CODES.INVALID_ARGUMENTS, 'batch accepts either steps[] or workflow.run, not both');
        runtime.audit.record('tool', { tool: name, ok: false, code: err.code, error: err.message, durationMs: Date.now() - started, args: cleanArgs, callId });
        respond(id, errorResult(err));
        return;
      }
    }
    runtime.refreshQuota();
    const mode = readMode();
    const policyContext = { mode, browserOwned: runtime.browser.attachedUser ? false : true };
    // workflow.run：展开后按真实步骤评估策略，并把展开内容摘要作为审批 grant 的附加绑定（防 TOCTOU）。
    let policyArgs = cleanArgs;
    let workflowBinding = null;
    if (name === 'batch' && cleanArgs.workflow && cleanArgs.workflow.run) {
      try {
        workflowBinding = buildWorkflowApprovalBinding(cleanArgs, runtime.workflows);
        policyArgs = { ...cleanArgs, steps: workflowBinding.expanded };
      } catch { /* 交给处理器报 workflow 错误；policy 对未展开的 workflow.run 仍会 ask */ }
    }
    let verdict = runtime.policy.evaluate(name, policyArgs, policyContext);
    let parentApproved = false;
    if (verdict.kind === 'deny') {
      runtime.audit.recordPolicy(name, verdict, cleanArgs);
      respond(id, errorResult(new XxError(ERROR_CODES.POLICY_DENIED, `${verdict.reason} [rule=${verdict.rule}]`, { details: verdict.details, hint: verdict.hint })));
      return;
    }
    if (verdict.kind === 'ask') {
      if (!grantToken) {
        runtime.audit.record('approval', { tool: name, ok: false, reason: verdict.reason, rule: verdict.rule, callId });
        respond(id, errorResult(new XxError(ERROR_CODES.APPROVAL_REQUIRED, `approval required: ${verdict.reason}`, {
          details: { rule: verdict.rule, tool: name, argsDigest: argsDigest(cleanArgs) },
          hint: '这是需要用户确认的动作；请在 DSH 中批准后重试（由 Host 钩子注入一次性 grant），或更改参数避开危险动作。',
        })));
        return;
      }
      const verify = workflowBinding
        ? runtime.policy.verifyGrant(grantToken, name, cleanArgs, { expectedExtra: workflowBinding.bindingDigest })
        : runtime.policy.verifyGrant(grantToken, name, cleanArgs);
      if (!verify.ok) {
        runtime.audit.record('approval', { tool: name, ok: false, reason: verify.reason, rule: verdict.rule, callId });
        respond(id, errorResult(new XxError(ERROR_CODES.APPROVAL_INVALID, `approval grant rejected: ${verify.reason}`, {
          hint: 'grant 必须与工具名、参数完全一致且未过期、未使用；请让用户重新批准。',
        })));
        return;
      }
      runtime.audit.record('approval', { tool: name, ok: true, rule: verdict.rule, reason: verdict.reason, grantMode: verify.mode, callId });
      parentApproved = true;
    }

    const callSoft = runtime.limiter.recordCall(name);
    const def = TOOL_BY_NAME[name];
    const sideEffects = def && !def.readOnly;
    const receipt = runtime.audit.toolStart(name, cleanArgs, {
      argsDigest: argsDigest(cleanArgs),
      mode,
      quota: runtime.getQuota().profile,
      sideEffects,
    });

    const ctx = {
      settings: runtime.settings,
      audit: runtime.audit,
      limiter: runtime.limiter,
      tracker: runtime.tracker,
      workflows: runtime.workflows,
      recordingStore: runtime.recordingStore,
      recorder: runtime.recorder,
      experiences: runtime.experiences,
      overlay: runtime.overlay,
      sessions: runtime.sessions,
      browser: runtime.browser,
      backend: runtime.backend,
      worker: runtime.backend,
      policy: runtime.policy,
      extensionBridge: runtime.extensionBridge ?? null,
      approvalSecret: runtime.approvalSecret ?? null,
      version: runtime.version,
      mode,
      quota: runtime.getQuota(),
      getEnabledTools: () => runtime.enabledTools(),
      setEnabledTools: (list) => runtime.setEnabled(list),
      isToolEnabled: (n) => runtime.isEnabled(n),
      validateToolArgs: (tool, args) => {
        const s = TOOL_SCHEMAS[tool];
        if (!s) throw new XxError(ERROR_CODES.UNKNOWN_TOOL, `unknown tool: ${tool}`);
        const v = validateArguments(s, args);
        if (!v.ok) throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, `invalid arguments for ${tool}: ${v.errors.slice(0, 6).join('; ')}`);
        return true;
      },
      replayExecute: async (tool, args) => runNestedTool(runtime, tool, args, callId, { parentApproved: false }),
      runNested: async (tool, args) => runNestedTool(runtime, tool, args, callId, { parentApproved }),
      workflowResolved: workflowBinding ? { name: workflowBinding.name, expanded: workflowBinding.expanded, bindingDigest: workflowBinding.bindingDigest, updatedAt: workflowBinding.doc?.updatedAt ?? null } : null,
    };

    let sessionBegun = false;
    let sessionOk = false;
    let sessionErr = null;
    if (serverSession) {
      try {
        runtime.sessions.beginCall(serverSession.id, name);
        sessionBegun = true;
      } catch (sessionError) {
        const err = normalizeError(sessionError);
        runtime.audit.record('tool', { tool: name, ok: false, code: err.code, error: err.message, durationMs: Date.now() - started, args: cleanArgs, callId });
        respond(id, errorResult(err));
        return;
      }
    }
    try {
      const rawResult = await dispatchTool(name, cleanArgs, ctx);
      let payload = rawResult && typeof rawResult === 'object' ? rawResult : { ok: true, value: rawResult };
      let softEntries = collectSoftLimits(payload, callSoft);
      // snapshot 的 softLimit 可能挂在嵌套 result 上
      const summary = summarizeSoftLimits(softEntries);
      if (summary) payload = { ...payload, softLimit: summary };
      const images = extractImages(payload);
      if (payload.__spill && !payload.spill) payload.spill = payload.__spill;
      const ok = payload.ok !== false;
      sessionOk = ok;
      if (!ok) sessionErr = typeof payload.error === 'string' ? payload.error : (typeof payload.message === 'string' ? payload.message : payload.code || 'action returned ok=false');
      try {
        if (ok) runtime.recorder?.record(name, cleanArgs, { ok: true, durationMs: Date.now() - started });
        runtime.overlay?.recordActivity({ tool: name, summary: ok ? 'ok' : (payload.error || 'failed'), ok, durationMs: Date.now() - started });
        if (ok && runtime.experiences?.isEnabled() && name === 'batch' && Array.isArray(cleanArgs.steps)) {
          runtime.experiences.recordFromRun({ task: String(cleanArgs.task || cleanArgs.workflow?.run || 'batch workflow'), steps: cleanArgs.steps, success: true, durationMs: Date.now() - started, source: 'batch' });
        }
      } catch { /* 录制/活动/经验旁路失败不影响主结果 */ }
      const code = typeof payload.code === 'string' ? payload.code : undefined;
      const errorText = !ok ? (payload.error || code || 'action returned ok=false') : undefined;
      const preview = (() => {
        try { return JSON.stringify(payload).length; } catch { return 0; }
      })();
      const endRes = runtime.audit.toolEnd({
        tool: name,
        args: cleanArgs,
        ok,
        durationMs: Date.now() - started,
        code,
        error: errorText,
        softLimit: summary ?? undefined,
        meta: { mode, quota: runtime.getQuota().profile, extra: { callId, previewBytes: preview } },
        receipt,
        resultBytes: preview,
      });
      if (summary) {
        for (const entry of summary) runtime.audit.recordSoftLimit(entry, name);
        if (runtime.settings?.notifyOnSoftLimit !== false) {
          try {
            const kinds = [...new Set(summary.map((e) => e.kind).filter(Boolean))].join(', ');
            const notice = { title: '星弦 · 软上限提示', message: `工具 ${name} 触发软上限：${kinds}`.slice(0, 400), silent: false };
            if (notifyFn) await notifyFn(notice);
            else {
              const { notifyAction } = await import('./sys/notify.mjs');
              notifyAction(notice).catch(() => {});
            }
          } catch { /* 通知失败不影响工具结果 */ }
        }
      }
      const auditWarnings = [];
      if (receipt && receipt.walOk === false && receipt.walWarning) auditWarnings.push(`wal: ${receipt.walWarning}`);
      if (endRes && endRes.ok === false && endRes.warning) auditWarnings.push(endRes.warning);
      if (auditWarnings.length) payload = { ...payload, auditWarning: auditWarnings.join('; ') };
      const result = formatToolResult(payload, images);
      if (payload.auditWarning) {
        result.content[0].text += `\n[auditWarning] ${payload.auditWarning}`;
      }
      respond(id, result);
    } catch (error) {
      const err = normalizeError(error);
      sessionOk = false;
      sessionErr = err.message;
      runtime.audit.toolEnd({
        tool: name,
        args: cleanArgs,
        ok: false,
        durationMs: Date.now() - started,
        code: err.code,
        error: redactErrorMessage(err.message),
        meta: { mode, quota: runtime.getQuota().profile, extra: { callId } },
        receipt,
      });
      respond(id, errorResult(err));
    } finally {
      if (serverSession && sessionBegun) {
        try { runtime.sessions.endCall(serverSession.id, name, { ok: sessionOk, error: sessionErr, durationMs: Date.now() - started }); } catch { /* session 统计失败不影响结果 */ }
      }
    }
  }

  async function runNestedTool(rt, tool, args, parentCallId, options = {}) {
    if (!isToolName(tool)) throw new XxError(ERROR_CODES.UNKNOWN_TOOL, `unknown tool: ${tool}`);
    if (!rt.isEnabled(tool)) throw new XxError(ERROR_CODES.TOOL_DISABLED, `tool "${tool}" is disabled`);
    const started = Date.now();
    if (args && typeof args === 'object' && Object.hasOwn(args, GRANT_FIELD)) {
      throw new XxError(ERROR_CODES.APPROVAL_INVALID, 'nested tool arguments must not carry reserved grant field');
    }
    const schema = TOOL_SCHEMAS[tool];
    const clean = { ...(args && typeof args === 'object' ? args : {}) };
    delete clean[GRANT_FIELD];
    const validation = validateArguments(schema, clean);
    if (!validation.ok) throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, `nested ${tool}: ${validation.errors.slice(0, 5).join('; ')}`);
    const nestedMode = readMode();
    const verdict = rt.policy.evaluate(tool, clean, { mode: nestedMode, browserOwned: rt.browser.attachedUser ? false : true });
    if (verdict.kind === 'deny') {
      rt.audit.recordPolicy(tool, verdict, clean);
      throw new XxError(ERROR_CODES.POLICY_DENIED, `${verdict.reason} [rule=${verdict.rule}]`, { details: verdict.details, hint: verdict.hint });
    }
    if (verdict.kind === 'ask' && !options.parentApproved) {
      rt.audit.record('approval', { tool, ok: false, reason: verdict.reason, rule: verdict.rule, nested: true, parentCallId });
      throw new XxError(ERROR_CODES.APPROVAL_REQUIRED, `nested ${tool} requires approval: ${verdict.reason} [rule=${verdict.rule}]`);
    }
    const nestedCtx = {
      settings: rt.settings,
      audit: rt.audit,
      limiter: rt.limiter,
      tracker: rt.tracker,
      workflows: rt.workflows,
      recordingStore: rt.recordingStore,
      recorder: rt.recorder,
      experiences: rt.experiences,
      overlay: rt.overlay,
      sessions: rt.sessions,
      replayExecute: async (t, a) => runNestedTool(rt, t, a, parentCallId, { parentApproved: false }),
      browser: rt.browser,
      backend: rt.backend,
      worker: rt.backend,
      policy: rt.policy,
      version: rt.version,
      mode: nestedMode,
      quota: rt.getQuota(),
      getEnabledTools: () => rt.enabledTools(),
      setEnabledTools: (list) => rt.setEnabled(list),
      isToolEnabled: (n) => rt.isEnabled(n),
      validateToolArgs: (t, a) => {
        const s = TOOL_SCHEMAS[t];
        const v = validateArguments(s, a ?? {});
        if (!v.ok) throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, `invalid arguments for ${t}: ${v.errors.slice(0, 5).join('; ')}`);
        return true;
      },
      runNested: async (t, a) => {
        if (t === 'batch') throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, 'nested batch is not allowed');
        return runNestedTool(rt, t, a, parentCallId, options);
      },
    };
    let payload;
    let ok = true;
    let code;
    let message;
    try {
      payload = await dispatchTool(tool, clean, nestedCtx);
      if (!payload || typeof payload !== 'object') payload = { ok: true, value: payload };
      if (payload.__image) delete payload.__image;
      ok = payload.ok !== false;
      code = payload.code;
      message = payload.error;
      return payload;
    } catch (error) {
      const err = normalizeError(error);
      ok = false;
      code = err.code;
      message = err.message;
      throw err;
    } finally {
      rt.audit.record('tool', {
        tool,
        ok,
        durationMs: Date.now() - started,
        code,
        error: message ? redactText(message, { maxLength: 400 }) : undefined,
        args: clean,
        nested: true,
        parentCallId,
      });
    }
  }

  async function handleMessage(message) {
    if (!message || typeof message !== 'object') return;
    const { id, method, params } = message;
    if (typeof method !== 'string') {
      if (id !== undefined) respondError(id, -32600, 'invalid request: method must be a string');
      return;
    }
    // 通知类（无 id）不应回复
    if (method === 'notifications/initialized' || method === 'notifications/cancelled' || method === 'initialized') {
      if (method === 'notifications/initialized') initialized = true;
      return;
    }
    if (method === 'initialize') {
      const requested = params?.protocolVersion;
      const protocolVersion = ['2025-06-18', '2025-03-26', '2025-02-05', '2024-11-05', '2026-07-28'].includes(requested) ? requested : '2025-06-18';
      respond(id, {
        protocolVersion,
        capabilities: { tools: { listChanged: true }, logging: {} },
        serverInfo: { name: SERVER_INFO.name, title: SERVER_INFO.title, version: runtime.version },
        instructions: SERVER_INSTRUCTIONS,
      });
      return;
    }
    if (method === 'ping') { respond(id, {}); return; }
    if (method === 'tools/list') {
      const defs = buildToolDefinitions({ names: runtime.enabledTools() });
      respond(id, { tools: defs.map(toMcpTool) });
      return;
    }
    if (method === 'tools/call') {
      await handleToolCall(id, params ?? {});
      return;
    }
    if (method === 'resources/list') { respond(id, { resources: [] }); return; }
    if (method === 'prompts/list') { respond(id, { prompts: [] }); return; }
    if (method === 'logging/setLevel') { respond(id, {}); return; }
    if (method === 'shutdown') { respond(id, {}); return; }
    if (method === 'exit' || method === 'notifications/exit') { scheduleShutdown(0); return; }
    if (id !== undefined) respondError(id, -32601, `method not found: ${method}`);
  }

  process.stdin.on('data', (chunk) => {
    const { messages, errors } = reader.push(chunk);
    for (const e of errors) safeStderr(`protocol warning: ${e}`);
    for (const msg of messages) {
      active++;
      const p = handleMessage(msg).catch((error) => {
        safeStderr(`unhandled message error: ${error.stack || error.message}`);
        if (msg && msg.id !== undefined) respondError(msg.id, -32603, `internal error: ${error.message}`);
      }).finally(() => { active--; inFlight.delete(p); });
      inFlight.add(p);
    }
  });

  process.stdin.on('end', () => {
    // 父进程关闭 stdin：等待在途请求（最多 2s）后收尾
    Promise.race([Promise.allSettled([...inFlight]), sleep(2000)]).finally(() => scheduleShutdown(0));
  });
  process.stdin.on('error', (error) => safeStderr(`stdin error: ${error.message}`));

  let shutdownPromise = null;
  function scheduleShutdown(code = 0) {
    if (shutdownPromise) return shutdownPromise;
    shuttingDown = true;
    shutdownPromise = (async () => {
      try { await Promise.race([runtime.backend.stop(), sleep(2500)]); } catch { /* ignore */ }
      try { await Promise.race([runtime.browser.close(), sleep(2500)]); } catch { /* ignore */ }
      guard.uninstall();
      if (options.exitOnShutdown !== false) process.exit(code);
    })();
    return shutdownPromise;
  }

  process.on('SIGINT', () => { scheduleShutdown(0); });
  process.on('SIGTERM', () => { scheduleShutdown(0); });
  process.on('uncaughtException', (error) => {
    safeStderr(`uncaughtException: ${error.stack || error.message}`);
  });
  process.on('unhandledRejection', (reason) => {
    safeStderr(`unhandledRejection: ${reason && reason.stack ? reason.stack : reason}`);
  });

  return { runtime, handleMessage, scheduleShutdown, write, guard, isInitialized: () => initialized };
}

// ---------------------------------------------------------------------------
// 自检（--self-test）：纯检查 + 可选 worker 健康检查；输出单行 JSON；返回退出码
// ---------------------------------------------------------------------------
export async function runSelfTest(options = {}) {
  const checks = [];
  const add = (name, ok, detail) => checks.push({ name, ok: Boolean(ok), ...(detail !== undefined ? { detail } : {}) });
  return { checks, add };
}

export async function selfTestMain() {
  const originalDataDir = process.env.XX_DATA_DIR;
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xx-selftest-'));
  process.env.XX_DATA_DIR = tempDir;
  resetDataRootCache();
  const results = [];
  const add = (name, fn) => {
    try {
      const value = fn();
      if (value && typeof value === 'object' && 'ok' in value) results.push({ name, ok: Boolean(value.ok), detail: value.detail });
      else results.push({ name, ok: Boolean(value) });
    } catch (error) {
      results.push({ name, ok: false, detail: error.message });
    }
  };
  add('catalog-tool-count', () => ({ ok: TOOL_NAMES.length === 37, detail: TOOL_NAMES.length }));
  add('handlers-coverage', () => assertAllToolsHaveHandlers());
  add('schema-description-consistency', () => {
    const issues = checkDescriptionConsistency();
    return { ok: issues.length === 0, detail: issues };
  });
  add('settings-normalize', () => {
    const s = normalizeSettings({ quotaProfile: 'bogus', toolPreset: 'lite', browserIdleSeconds: 1 });
    return { ok: s.quotaProfile === 'unlimited' && s.browserIdleSeconds === 15 && Array.isArray(enabledToolsForSettings(s)), detail: { quotaProfile: s.quotaProfile, browserIdleSeconds: s.browserIdleSeconds } };
  });
  add('policy-metadata-deny', () => {
    const engine = new PolicyEngine({ env: {}, settings: { computerUseEnabled: true, desktopEnabled: true, browserEnabled: true } });
    const v = engine.evaluate('browser', { action: 'navigate', url: 'http://169.254.169.254/latest/meta-data/' });
    return { ok: v.kind === 'deny' && v.rule === 'metadata-host', detail: v.rule };
  });
  add('policy-unc-deny', () => {
    const engine = new PolicyEngine({ env: {}, settings: { computerUseEnabled: true, desktopEnabled: true } });
    const v = engine.evaluate('file', { action: 'read', path: '\\\\evil\\share\\x' });
    return { ok: v.kind === 'deny' && v.rule === 'unc-path', detail: v.rule };
  });
  add('policy-grant-forged-deny', () => {
    const engine = new PolicyEngine({ env: {}, settings: { computerUseEnabled: true } });
    const v = engine.evaluate('screenshot', { __xxGrant: 'abc' });
    return { ok: v.kind === 'deny' && v.rule === 'grant-forged', detail: v.rule };
  });
  add('policy-grant-ask-verify', () => {
    const engine = new PolicyEngine({ env: {}, settings: { computerUseEnabled: true } });
    const args = { action: 'delete', path: 'C:\\Temp\\x.txt', confirm: true };
    const v = engine.evaluate('file', args);
    const token = engine.mintGrant('file', args);
    const ok = engine.verifyGrant(token, 'file', args);
    const replay = engine.verifyGrant(token, 'file', args);
    const wrong = engine.verifyGrant(engine.mintGrant('file', args), 'file', { ...args, path: 'C:\\Temp\\y.txt' });
    return { ok: v.kind === 'ask' && ok.ok && !replay.ok && !wrong.ok && ok.mode === 'local-ledger', detail: { verdict: v.kind, verified: ok.ok, replay: replay.reason, wrong: wrong.reason } };
  });
  add('mode-fail-closed', () => {
    ensureDataDirs();
    fs.writeFileSync(paths.modeFile(), JSON.stringify({ mode: 'free-but-invalid' }), 'utf8');
    const doc = readModeDocument({ noCache: true });
    return { ok: doc.mode === 'safe' && doc.valid === false && Boolean(doc.warning), detail: { mode: doc.mode, valid: doc.valid, warning: doc.warning } };
  });
  add('soft-limiter-profiles', () => {
    const s = resolveQuota({ name: 'standard', env: {} });
    const lim = createSoftLimiter({ quota: s });
    const budget = lim.batchBudget({ maxSteps: 500, timeoutMs: 600000 });
    const obs = lim.observationLimits({ maxNodes: 50000 }, 'snapshot');
    return { ok: budget.maxSteps === s.batchSteps && budget.wallMs === s.batchWallMs && obs.maxNodes === s.maxNodes && (obs.softLimitEntries ?? []).length >= 1 && budget.maxSteps > 0 && budget.wallMs > 0 && obs.maxNodes > 0, detail: { maxSteps: budget.maxSteps, wallMs: budget.wallMs, maxNodes: obs.maxNodes, expected: { maxSteps: s.batchSteps, wallMs: s.batchWallMs, maxNodes: s.maxNodes } } };
  });
  add('tool-schemas-valid', () => {
    const defs = buildToolDefinitions();
    return { ok: defs.length === TOOL_NAMES.length && defs.every((d) => d.inputSchema?.type === 'object' && d.description.length > 20), detail: defs.length };
  });

  // worker 健康检查（可选；--no-worker 可跳过）
  if (!process.argv.includes('--no-worker')) {
    const runtime = buildRuntime();
    try {
      runtime.refreshQuota();
      const res = await runtime.backend.action('health', {}, { timeoutMs: 15000 });
      results.push({ name: 'worker-health', ok: Boolean(res && res.ok), detail: { dpiAwareness: res?.dpiAwareness, monitorCount: res?.monitorCount, ocr: res?.ocr?.available, pid: res?.pid, mode: res?.mode } });
    } catch (error) {
      results.push({ name: 'worker-health', ok: false, detail: error.message });
    } finally {
      try { await runtime.backend.stop(); } catch { /* ignore */ }
      try { await runtime.browser.close(); } catch { /* ignore */ }
    }
  }

  try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* ignore */ }
  if (originalDataDir === undefined) delete process.env.XX_DATA_DIR;
  else process.env.XX_DATA_DIR = originalDataDir;
  resetDataRootCache();

  const failed = results.filter((r) => !r.ok);
  const summary = { ok: failed.length === 0, tool: 'xingxian self-test', version: SERVER_INFO.version, total: results.length, failed: failed.length, checks: results };
  process.stdout.write(JSON.stringify(summary, null, 2) + '\n');
  return failed.length === 0 ? 0 : 1;
}

export async function listToolsMain() {
  const defs = buildToolDefinitions();
  const payload = { name: SERVER_INFO.name, version: SERVER_INFO.version, count: defs.length, tools: defs.map(toMcpTool) };
  process.stdout.write(JSON.stringify(payload, null, 2) + '\n');
  return 0;
}

export async function main(argv = process.argv.slice(2)) {
  const args = parseServerArgs(argv);
  if (args.help) {
    process.stdout.write('Usage: node mcp/server.mjs [--self-test] [--list-tools] [--version] [--data-dir <dir>] [--session-id <id>] [--session-scope <tools>] [--session-preset <full|core|...>] [--session-name <name>]\n');
    return 0;
  }
  if (args.version) { process.stdout.write(`${SERVER_INFO.version}\n`); return 0; }
  if (args.dataDir) process.env.XX_DATA_DIR = args.dataDir;
  if (args.listTools) return listToolsMain();
  if (args.selfTest) return selfTestMain();
  let runtime;
  try {
    runtime = buildRuntime();
  } catch (error) {
    safeStderr(`failed to initialize runtime: ${error.stack || error.message}`);
    return 2;
  }
  createServer({ runtime, sessionId: args.sessionId, sessionScope: args.sessionScope, sessionPreset: args.sessionPreset, sessionName: args.sessionName });
  safeStderr(`MCP server started (pid=${process.pid}, version=${runtime.version}, dataRoot=${dataRoot()}, enabled=${runtime.enabledTools().length}${args.sessionId ? `, session=${args.sessionId}` : ''})`);
  return new Promise(() => { /* 保持进程存活，由 stdin end / signal 退出 */ });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then((code) => { if (typeof code === 'number' && code !== 0) process.exit(code); if (typeof code === 'number' && process.argv.includes('--version')) process.exit(0); if (typeof code === 'number' && (process.argv.includes('--list-tools') || process.argv.includes('--self-test') || process.argv.includes('--version') || process.argv.includes('--help'))) process.exit(code); }).catch((error) => {
    safeStderr(`fatal: ${error.stack || error.message}`);
    process.exit(1);
  });
}