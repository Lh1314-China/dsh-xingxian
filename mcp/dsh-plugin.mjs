// 星弦（dsh-xingxian）· DSH Host 半身
// 职责：注册设置命名空间、注入 MCP 桥、Host 策略钩子（pre-execute/execute）、
// 暴露 /dsh-xingxian/api 路由（状态/模式/配额/审计/诊断），以及在设置变更时重建 MCP 桥。
// 说明：本文件不直接执行桌面/系统动作；所有动作经 MCP server 与单一策略引擎。

import process from 'node:process';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import path from 'node:path';

import {
  normalizeSettings, enabledToolsForSettings, toolSelectionKey,
  repairStaleSettings, bridgeEnv,
} from './settings.mjs';
import { createSettingsFields, settingsUiMetadata, SETTINGS_SCHEMA, SETTING_CHOICES, DEFAULT_SETTINGS } from './settings-schema.mjs';
import { paths, ensureDataDirs, atomicWriteJson, readJsonSafe, resolveDataRoot, pluginVersion } from './paths.mjs';
import { readModeDocument, writeMode, modeSummary } from './mode.mjs';
import { readQuotaDocument, writeQuotaProfile, summarizeSoftLimits, describeQuotaProfiles } from './soft-limits.mjs';
import { PolicyEngine, GRANT_FIELD, argsDigest, mintGrant, policySummary } from './policy.mjs';
import { createAuditLogger, summarizeAudit } from './audit.mjs';
import { WorkflowStore, buildWorkflowApprovalBinding } from './workflow/store.mjs';
import { prepareHostExtensionReplayBinding, signReplayApproval } from './workflow/extension-replay.mjs';
import { RecordingStore, RecorderManager } from './recording.mjs';
import { ExperienceStore } from './experience.mjs';
import { OverlayManager } from './overlay.mjs';
import { SessionManager } from './sessions.mjs';
import { UpdateChecker } from './update-check.mjs';
import { collectDiagnostics, visionCheck, browserCheck, buildProblemReport } from './diagnostics.mjs';
import { VmBackendManager } from './backends/vm.mjs';
import { hostCompatSummary } from './host-compat.mjs';
import { ExtensionManager, EXTENSION_ID } from './browser/extension.mjs';
import { ExtensionBridge, writeNativeHostConfig, nativeHostConfigPath } from './browser/extension-bridge.mjs';

export const name = 'xingxian';
export const inject = ['tools'];
export const API_PREFIX = '/dsh-xingxian/api';
export const TOOL_PREFIX = 'mcp__xingxian__';

// Schemastery 适配：Host 运行时提供真实包；本地无依赖时用等价链式壳。
function buildNoopZ() {
  const node = (tag, spec = {}) => {
    const self = {
      _tag: tag, _spec: spec,
      default(v) { return node(tag, { ...spec, fallback: v }); },
      description(text) { return node(tag, { ...spec, blurb: text }); },
      min(v) { return node(tag, { ...spec, lower: v }); },
      max(v) { return node(tag, { ...spec, upper: v }); },
      pattern(re) { return node(tag, { ...spec, regex: re }); },
      extra(k, v) { return node(tag, { ...spec, extras: { ...(spec.extras || {}), [k]: v } }); },
      volatile() { return node(tag, { ...spec, isVolatile: true }); },
      get defaultVaue() { return spec.fallback; },
    };
    return self;
  };
  return {
    boolean: () => node('boolean'), number: () => node('number'), string: () => node('string'),
    const: (value) => node('const', { literal: value }),
    union: (options) => node('union', { options }),
    array: (items) => node('array', { items }),
    object: (shape) => node('object', { shape }),
  };
}

async function loadSchemastery() {
  try {
    const mod = await import('@deepseek-ai/schemastery');
    const api = mod.default ?? mod;
    if (api && typeof api.object === 'function' && typeof api.const === 'function') return api;
  } catch { /* 无真实包时走本地壳 */ }
  return buildNoopZ();
}

const z = await loadSchemastery();
export const zSchemaAvailable = typeof z.object === 'function' && typeof z.const === 'function';

const settingFieldMap = createSettingsFields(z);
const volatileSettingShape = {};
for (const [fieldName, fieldSchema] of Object.entries(settingFieldMap)) {
  volatileSettingShape[fieldName] = typeof fieldSchema.volatile === 'function' ? fieldSchema.volatile() : fieldSchema;
}
export const SettingsConfig = z.object(settingFieldMap);
export const Config = z.object(Object.assign({}, volatileSettingShape, {
  toolCallTimeoutMs: z.number().min(1).default(90000).description('工具调用超时毫秒 / Tool timeout (ms)'),
  failOnStartupError: z.boolean().default(false).description('桥启动失败时是否让 DSH 报错 / Fail hard on bridge startup'),
}));

// 滑动时间窗错误限频：每个错误签名保留首次时间与后续抑制计数；窗口过期后输出一条补报。
export function limitedErrorLog(logger, windowMs = 60_000, now = () => Date.now()) {
  const buckets = new Map();
  const MAX_BUCKETS = 16;
  return (error) => {
    try {
      const signature = String(error?.message ?? error);
      const stamp = now();
      let bucket = buckets.get(signature);
      if (bucket && stamp - bucket.firstAt < windowMs) {
        bucket.suppressed += 1;
        return;
      }
      const previousSuppressed = bucket ? bucket.suppressed : 0;
      const previousAge = bucket ? Math.round((stamp - bucket.firstAt) / 1000) : 0;
      buckets.delete(signature);
      buckets.set(signature, { firstAt: stamp, suppressed: 0 });
      while (buckets.size > MAX_BUCKETS) buckets.delete(buckets.keys().next().value);
      logger?.error?.(error);
      if (previousSuppressed > 0) {
        logger?.warn?.(`dsh-xingxian: suppressed ${previousSuppressed} repeated error(s) over the previous ${previousAge}s window.`);
      }
    } catch { /* 日志故障不影响主流程 */ }
  };
}

function unwrapVolatile(value) {
  if (value && typeof value === 'object' && typeof value.get === 'function') {
    try { return value.get(); } catch { return undefined; }
  }
  return value;
}

function normalizeConfigInput(config = {}) {
  const plain = {};
  for (const key of Object.keys(config)) plain[key] = key in DEFAULT_SETTINGS || key === 'toolCallTimeoutMs' || key === 'failOnStartupError'
    ? unwrapVolatile(config[key]) : config[key];
  return plain;
}

export function shortToolName(fullName) {
  const s = String(fullName ?? '');
  return s.startsWith(TOOL_PREFIX) ? s.slice(TOOL_PREFIX.length) : null;
}

export function bridgeConfig(config = {}, runtime = {}) {
  const settings = normalizeSettings(normalizeConfigInput(config));
  const entry = fileURLToPath(new URL('./server.mjs', import.meta.url));
  const env = bridgeEnv(settings, {
    dataRoot: runtime.dataRoot || resolveDataRoot(),
    approvalSecret: runtime.approvalSecret,
    hostPids: runtime.hostPids,
    hostExe: runtime.hostExe,
    hostPorts: runtime.hostPorts,
    hostPortFile: runtime.hostPortFile,
    configFile: runtime.configFile,
    powershell: runtime.powershell,
  });
  return {
    serverName: 'xingxian',
    transport: 'stdio',
    command: process.execPath,
    args: [entry],
    env,
    toolCallTimeoutMs: Number(config.toolCallTimeoutMs) > 0 ? Number(config.toolCallTimeoutMs) : 90000,
    failOnStartupError: Boolean(config.failOnStartupError),
  };
}

// ---------------------------------------------------------------------------
// 路由工具：同源 + localhost + 自定义 header 校验，阻止跨站页面与模型侧发起的写操作
// ---------------------------------------------------------------------------
function sendJson(res, status, body, extraHeaders = {}) {
  if (res.destroyed || res.writableEnded) return;
  const text = JSON.stringify(body);
  try {
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      ...extraHeaders,
    });
    res.end(text);
  } catch { /* 客户端已断开 */ }
}

function headerValue(headers, name) {
  const raw = headers?.[name.toLowerCase()] ?? headers?.[name];
  if (Array.isArray(raw)) return raw.join(',');
  return raw == null ? '' : String(raw);
}

export function isLoopbackRemote(address) {
  const raw = String(address ?? '').trim();
  if (!raw) return false;
  const normalized = raw.replace(/^::ffff:/i, '');
  return normalized === '127.0.0.1' || normalized === '::1';
}

export function trustedRequest(req, { requireWrite = false } = {}) {
  const headers = req?.headers ?? {};
  if (!isLoopbackRemote(req?.socket?.remoteAddress)) return { ok: false, reason: 'remote address is not loopback' };
  const hostHeader = headerValue(headers, 'host').toLowerCase();
  const hostName = hostHeader.replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
  if (!['127.0.0.1', 'localhost', '::1'].includes(hostName)) return { ok: false, reason: 'Host header is not loopback' };
  const secFetchSite = headerValue(headers, 'sec-fetch-site').toLowerCase();
  if (secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'none') return { ok: false, reason: 'cross-site request blocked' };
  const origin = headerValue(headers, 'origin');
  if (origin) {
    try {
      const o = new URL(origin);
      const oh = o.host.toLowerCase();
      if (oh !== hostHeader) return { ok: false, reason: 'Origin host mismatch' };
      if (!['http:', 'https:'].includes(o.protocol)) return { ok: false, reason: 'Origin scheme not allowed' };
    } catch { return { ok: false, reason: 'Origin header malformed' }; }
  }
  if (requireWrite) {
    if (headerValue(headers, 'x-xx-request') !== '1') return { ok: false, reason: 'missing x-xx-request header' };
    const ct = headerValue(headers, 'content-type').toLowerCase();
    if (!ct.startsWith('application/json')) return { ok: false, reason: 'content-type must be application/json' };
  }
  return { ok: true };
}

const WRITE_BODY_LIMIT_BYTES = 4096;

function parseJsonBody(req, maxBytes = WRITE_BODY_LIMIT_BYTES) {
  return new Promise((resolve, reject) => {
    let received = 0;
    const parts = [];
    req.on('data', (chunk) => {
      received += chunk.length;
      if (received > maxBytes) {
        const err = new Error(`request body exceeds ${maxBytes} bytes`);
        err.statusCode = 413;
        reject(err);
        try { req.destroy(); } catch { /* ignore */ }
        return;
      }
      parts.push(chunk);
    });
    req.on('end', () => {
      if (!parts.length) { resolve({}); return; }
      try { resolve(JSON.parse(Buffer.concat(parts).toString('utf8'))); } catch (error) { reject(new Error(`invalid JSON body: ${error.message}`)); }
    });
    req.on('error', reject);
  });
}

function requireConfirmedWrite(body) {
  if (!body || body.confirm !== true) return 'write request requires confirm=true';
  return null;
}

// ---------------------------------------------------------------------------
// Host 策略钩子：审批态机（idle → pending → approved → executed），与 MCP server 共用策略。
// ---------------------------------------------------------------------------
export function installHostPolicy(ctx, { policy, settingsProvider, runtime }) {
  const pendingGate = new WeakMap();   // exec -> { digest, short, extraDigest }
  const approvedGate = new WeakMap();  // exec -> { digest, short, extraDigest }
  const workflowStore = runtime?.workflows ?? new WorkflowStore({ dir: path.join(runtime?.dataRoot || resolveDataRoot(), 'workflows') });

  const denyResult = (short, verdict, args) => {
    try { runtime.audit?.recordPolicy?.(short, verdict, args); } catch { /* ignore */ }
    return { kind: 'deny', reason: `XX_POLICY_DENIED: ${verdict.reason} [rule=${verdict.rule}]`, displayReason: `星弦拒绝：${verdict.reason}` };
  };

  const preHook = async (exec, next) => {
    const short = shortToolName(exec?.name);
    if (!short) return next();
    const args = exec?.arguments && typeof exec.arguments === 'object' ? exec.arguments : {};
    if (Object.hasOwn(args, GRANT_FIELD)) {
      return { kind: 'deny', reason: `XX_POLICY_DENIED: ${GRANT_FIELD} cannot be supplied by a tool caller [rule=grant-forged]`, displayReason: '星弦拒绝了伪造的审批凭据。' };
    }
    try { policy.updateSettings(settingsProvider()); } catch { /* ignore */ }
    let policyArgs = args;
    let workflowBinding = null;
    let expandedSummary = '';
    if (short === 'batch' && args.workflow && args.workflow.run) {
      if (Array.isArray(args.steps) && args.steps.length > 0) {
        return { kind: 'deny', reason: 'XX_POLICY_DENIED: batch accepts either steps[] or workflow.run, not both [rule=batch-run-steps-exclusive]', displayReason: '星弦拒绝了同时传入 steps 与 workflow.run 的批量调用。' };
      }
      try {
        workflowBinding = buildWorkflowApprovalBinding(args, workflowStore);
        policyArgs = { ...args, steps: workflowBinding.expanded };
        const summary = workflowBinding.expanded.slice(0, 12).map((st) => `${st.tool}${st.args?.action ? `.${st.args.action}` : ''}`).join(', ');
        expandedSummary = `；展开步骤 ${workflowBinding.expanded.length} 个：${summary}${workflowBinding.expanded.length > 12 ? '…' : ''}`;
      } catch (error) {
        return { kind: 'deny', reason: `XX_WORKFLOW_ERROR: ${error.message}`, displayReason: `星弦无法展开工作流，已拒绝：${error.message}` };
      }
    }
    const verdict = policy.evaluate(short, policyArgs);
    if (verdict.kind === 'deny') return denyResult(short, verdict, args);
    const downstream = await next();
    if (verdict.kind !== 'ask') return downstream;
    if (downstream?.kind === 'deny') return downstream;
    if (downstream?.kind === 'allow') {
      const digest = argsDigest(args);
      const gate = { digest, short, extraDigest: workflowBinding?.bindingDigest || '' };
      pendingGate.set(exec, gate);
      approvedGate.set(exec, gate);
      return {
        kind: 'ask',
        reason: `XX_APPROVAL_REQUIRED: ${verdict.reason} [rule=${verdict.rule}]`,
        displayReason: `星弦请求确认：${verdict.reason}（工具：${short}${expandedSummary}）。批准后仅对本次参数与展开步骤生效且一次性。`,
      };
    }
    return downstream;
  };

  const postHook = async (exec, next) => {
    const short = shortToolName(exec?.name);
    if (!short) return next();
    const gate = approvedGate.get(exec) ?? pendingGate.get(exec);
    pendingGate.delete(exec);
    approvedGate.delete(exec);
    if (!gate) return next();
    const args = exec?.arguments && typeof exec.arguments === 'object' ? exec.arguments : {};
    if (argsDigest(args) !== gate.digest) throw new Error('XX_APPROVAL_REQUIRED: arguments changed after approval; request approval again.');
    if (!runtime.approvalSecret) throw new Error('XX_APPROVAL_UNAVAILABLE: approval secret is not configured in this host session.');
    const token = mintGrant(runtime.approvalSecret, short, args, gate.extraDigest ? { extraDigest: gate.extraDigest } : {});
    const originalArgs = exec.arguments;
    exec.arguments = { ...args, [GRANT_FIELD]: token };
    try { return await next(); } finally { exec.arguments = originalArgs; }
  };

  const offPre = ctx.on('tools/pre-execute', preHook, { global: true });
  const offPost = ctx.on('tools/execute', postHook, { global: true });
  return {
    dispose() {
      for (const off of [offPre, offPost]) { try { off?.(); } catch { /* ignore */ } }
    },
    gated: pendingGate,
    approve: approvedGate,
  };
}

// ---------------------------------------------------------------------------
// Host 路由处理
// ---------------------------------------------------------------------------
export function createApiHandler(deps) {
  const {
    getSettings, updateSettings, runtime, policy, audit, logger,
    getBridgeInfo = () => ({}), getConnection = () => null,
  } = deps;

  const rt = runtime || {};
  const recMgr = rt.recorder ?? new RecorderManager();
  const expStore = rt.experiences ?? new ExperienceStore();
  const ovMgr = rt.overlay ?? new OverlayManager();
  const sesMgr = rt.sessions ?? new SessionManager();
  const updChecker = rt.updateChecker ?? new UpdateChecker();
  const vmMgr = rt.vmBackends ?? new VmBackendManager();
  const extMgr = rt.extensionManager ?? new ExtensionManager();
  const extBridge = rt.extensionBridge ?? new ExtensionBridge({ extensionId: EXTENSION_ID });

  async function handleStatus() {
    const settings = getSettings();
    const mode = readModeDocument({ noCache: true });
    const quota = readQuotaDocument({ noCache: true });
    const auditStatus = typeof audit?.status === 'function' ? audit.status() : null;
    let auditSummary = null;
    try { const recent = audit?.query ? audit.query({ limit: 500 }).entries ?? [] : []; auditSummary = summarizeAudit(recent); } catch { /* ignore */ }
    return {
      ok: true,
      plugin: { name: 'dsh-xingxian', title: '星弦', version: pluginVersion(), serverName: 'xingxian', toolPrefix: TOOL_PREFIX },
      settings: {
        computerUseEnabled: settings.computerUseEnabled,
        desktopEnabled: settings.desktopEnabled,
        browserEnabled: settings.browserEnabled,
        toolMode: settings.toolMode,
        toolPreset: settings.toolPreset,
        enabledToolCount: enabledToolsForSettings(settings).length,
        enabledTools: enabledToolsForSettings(settings),
        quotaProfile: settings.quotaProfile,
        browserApp: settings.browserApp,
        browserHeadless: settings.browserHeadless,
        browserAttachUser: settings.browserAttachUser,
      },
      mode: { mode: mode.mode, valid: mode.valid, warning: mode.warning, summary: modeSummary() },
      quota: { profile: quota.profile, valid: quota.valid, warning: quota.warning, profiles: describeQuotaProfiles() },
      audit: { status: auditStatus, summary: auditSummary },
      policy: policy ? policySummary(policy) : null,
      bridge: getBridgeInfo(),
      connection: Boolean(getConnection()),
      dataRoot: resolveDataRoot(),
      paths: {
        modeFile: paths.modeFile(),
        quotaFile: paths.quotaFile(),
        settingsFile: paths.settingsFile(),
        auditFile: paths.auditFile(),
      },
    };
  }

  return async function handleRequest(req, res) {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const sub = url.pathname.startsWith(API_PREFIX) ? url.pathname.slice(API_PREFIX.length) || '/' : url.pathname;
      const method = String(req.method ?? 'GET').toUpperCase();
      if (method === 'GET' && (sub === '/' || sub === '/status')) {
        const trust = trustedRequest(req);
        if (!trust.ok) return sendJson(res, 403, { ok: false, error: 'XX_HOST_REQUEST_FORBIDDEN', reason: trust.reason });
        return sendJson(res, 200, await handleStatus());
      }
      if (method === 'GET' && sub === '/settings') {
        const trust = trustedRequest(req);
        if (!trust.ok) return sendJson(res, 403, { ok: false, error: 'XX_HOST_REQUEST_FORBIDDEN', reason: trust.reason });
        return sendJson(res, 200, { ok: true, settings: getSettings(), metadata: settingsUiMetadata(), choices: SETTING_CHOICES, defaults: DEFAULT_SETTINGS });
      }
      if (method === 'GET' && sub === '/audit') {
        const trust = trustedRequest(req);
        if (!trust.ok) return sendJson(res, 403, { ok: false, error: 'XX_HOST_REQUEST_FORBIDDEN', reason: trust.reason });
        const limit = Math.min(500, Math.max(1, Number(url.searchParams.get('limit')) || 100));
        const kind = url.searchParams.get('kind') || undefined;
        const tool = url.searchParams.get('tool') || undefined;
        const q = audit && typeof audit.query === 'function' ? audit.query({ limit, kind, tool }) : { entries: [] };
        const records = q.entries ?? [];
        return sendJson(res, 200, { ok: true, count: records.length, records });
      }
      if (method === 'GET' && sub === '/diagnostics') {
        const trust = trustedRequest(req);
        if (!trust.ok) return sendJson(res, 403, { ok: false, error: 'XX_HOST_REQUEST_FORBIDDEN', reason: trust.reason });
        const status = await handleStatus();
        let checks = null;
        let diagOk = null;
        try {
          const diag = await collectDiagnostics({ runtime, policy, mode: readModeDocument({ noCache: true }), quota: readQuotaDocument({ noCache: true }) });
          checks = diag.checks;
          diagOk = diag.ok;
        } catch (error) { checks = [{ id: 'diagnostics', ok: false, detail: String(error?.message ?? error).slice(0, 200) }]; diagOk = false; }
        return sendJson(res, 200, {
          ok: true,
          diagnostics: {
            ...status,
            node: process.version,
            platform: process.platform,
            hostPid: process.pid,
            uiPid: process.ppid,
            electron: Boolean(process.versions.electron),
            checks,
            diagOk,
          },
        });
      }
      if (method === 'POST' && sub === '/mode') {
        const trust = trustedRequest(req, { requireWrite: true });
        if (!trust.ok) return sendJson(res, 403, { ok: false, error: 'XX_HOST_REQUEST_FORBIDDEN', reason: trust.reason });
        let body;
        try { body = await parseJsonBody(req); } catch (error) { return sendJson(res, error.statusCode || 400, { ok: false, error: 'XX_BAD_REQUEST', message: error.message }); }
        const confirmError = requireConfirmedWrite(body);
        if (confirmError) return sendJson(res, 400, { ok: false, error: 'XX_CONFIRM_REQUIRED', message: confirmError });
        const nextMode = body?.mode === 'free' ? 'free' : body?.mode === 'safe' ? 'safe' : null;
        if (!nextMode) return sendJson(res, 400, { ok: false, error: 'XX_INVALID_ARGUMENTS', message: 'mode must be "safe" or "free"' });
        const previous = readModeDocument({ noCache: true }).mode;
        writeMode(nextMode, { source: 'user-settings-page' });
        audit?.recordModeChange?.(previous, nextMode, { source: 'host-route' });
        return sendJson(res, 200, { ok: true, mode: nextMode, previous, summary: modeSummary() });
      }
      if (method === 'POST' && sub === '/quota') {
        const trust = trustedRequest(req, { requireWrite: true });
        if (!trust.ok) return sendJson(res, 403, { ok: false, error: 'XX_HOST_REQUEST_FORBIDDEN', reason: trust.reason });
        let body;
        try { body = await parseJsonBody(req); } catch (error) { return sendJson(res, error.statusCode || 400, { ok: false, error: 'XX_BAD_REQUEST', message: error.message }); }
        const confirmError = requireConfirmedWrite(body);
        if (confirmError) return sendJson(res, 400, { ok: false, error: 'XX_CONFIRM_REQUIRED', message: confirmError });
        const profile = String(body?.profile ?? '');
        if (!['standard', 'relaxed', 'unlimited'].includes(profile)) return sendJson(res, 400, { ok: false, error: 'XX_INVALID_ARGUMENTS', message: 'profile must be standard/relaxed/unlimited' });
        const previous = readQuotaDocument({ noCache: true }).profile;
        writeQuotaProfile(profile, { source: 'user-settings-page' });
        try {
          if (typeof updateSettings === 'function') await updateSettings({ ...getSettings(), quotaProfile: profile });
        } catch (error) { logger?.warn?.(`dsh-xingxian: failed to sync quota setting: ${error?.message ?? error}`); }
        audit?.recordQuotaChange?.(previous, profile, { source: 'host-route' });
        return sendJson(res, 200, { ok: true, profile, previous, profiles: describeQuotaProfiles() });
      }
      if (method === 'POST' && sub === '/settings') {
        const trust = trustedRequest(req, { requireWrite: true });
        if (!trust.ok) return sendJson(res, 403, { ok: false, error: 'XX_HOST_REQUEST_FORBIDDEN', reason: trust.reason });
        if (typeof updateSettings !== 'function') return sendJson(res, 405, { ok: false, error: 'XX_SETTINGS_UNAVAILABLE', message: 'settings namespace is not registered' });
        let body;
        try { body = await parseJsonBody(req); } catch (error) { return sendJson(res, error.statusCode || 400, { ok: false, error: 'XX_BAD_REQUEST', message: error.message }); }
        const confirmError = requireConfirmedWrite(body);
        if (confirmError) return sendJson(res, 400, { ok: false, error: 'XX_CONFIRM_REQUIRED', message: confirmError });
        const patch = body?.patch && typeof body.patch === 'object' ? { ...body.patch } : null;
        if (!patch) return sendJson(res, 400, { ok: false, error: 'XX_INVALID_ARGUMENTS', message: 'patch must be an object' });
        for (const key of ['quotaProfile']) {
          if (Object.hasOwn(patch, key)) delete patch[key];
        }
        const next = normalizeSettings({ ...getSettings(), ...patch });
        await updateSettings(next);
        audit?.recordSettingsChange?.(Object.keys(patch), { source: 'host-route' });
        return sendJson(res, 200, { ok: true, settings: getSettings() });
      }
      if (method === 'POST' && sub === '/resume') {
        const trust = trustedRequest(req, { requireWrite: true });
        if (!trust.ok) return sendJson(res, 403, { ok: false, error: 'XX_HOST_REQUEST_FORBIDDEN', reason: trust.reason });
        let body;
        try { body = await parseJsonBody(req); } catch (error) { return sendJson(res, error.statusCode || 400, { ok: false, error: 'XX_BAD_REQUEST', message: error.message }); }
        const confirmError = requireConfirmedWrite(body);
        if (confirmError) return sendJson(res, 400, { ok: false, error: 'XX_CONFIRM_REQUIRED', message: confirmError });
        const signalFile = path.join(paths.runtimeDir(), 'resume-softpause.json');
        try { fs.mkdirSync(path.dirname(signalFile), { recursive: true }); atomicWriteJson(signalFile, { resumedAt: Date.now(), source: 'host-route' }); }
        catch (error) { return sendJson(res, 500, { ok: false, error: 'XX_HOST_REQUEST_FAILED', message: String(error?.message ?? error) }); }
        audit?.record('soft_limit', { action: 'resume-requested', source: 'host-route' });
        return sendJson(res, 200, { ok: true, resumed: true, signalFile });
      }
      // ---------------- 第三轮扩展路由 ----------------
      if (method === 'GET' && sub === '/update-ready') {
        const trust = trustedRequest(req);
        if (!trust.ok) return sendJson(res, 403, { ok: false, error: 'XX_HOST_REQUEST_FORBIDDEN', reason: trust.reason });
        return sendJson(res, 200, updChecker.readyInfo());
      }
      if (method === 'POST' && sub === '/update-check') {
        const trust = trustedRequest(req, { requireWrite: true });
        if (!trust.ok) return sendJson(res, 403, { ok: false, error: 'XX_HOST_REQUEST_FORBIDDEN', reason: trust.reason });
        let body = {};
        try { body = await parseJsonBody(req); } catch (error) { return sendJson(res, error.statusCode || 400, { ok: false, error: 'XX_BAD_REQUEST', message: error.message }); }
        const confirmError = requireConfirmedWrite(body);
        if (confirmError) return sendJson(res, 400, { ok: false, error: 'XX_CONFIRM_REQUIRED', message: confirmError });
        const result = await updChecker.check({ force: body?.force === true, currentVersion: body?.currentVersion || null });
        return sendJson(res, 200, { status: updChecker.readyInfo(), result });
      }
      if (method === 'GET' && sub === '/browser-check') {
        const trust = trustedRequest(req);
        if (!trust.ok) return sendJson(res, 403, { ok: false, error: 'XX_HOST_REQUEST_FORBIDDEN', reason: trust.reason });
        const result = await browserCheck({ channel: runtime?.browser ?? null });
        return sendJson(res, 200, result);
      }
      if ((method === 'POST' || method === 'GET') && sub === '/vision-check') {
        const trust = trustedRequest(req, method === 'POST' ? { requireWrite: true } : undefined);
        if (!trust.ok) return sendJson(res, 403, { ok: false, error: 'XX_HOST_REQUEST_FORBIDDEN', reason: trust.reason });
        const backend = runtime?.backend ?? runtime?.desktop ?? null;
        if (!backend) return sendJson(res, 503, { ok: false, error: 'XX_BACKEND_UNAVAILABLE', message: 'desktop backend not available in this handler' });
        const result = await visionCheck({ backend });
        return sendJson(res, 200, result);
      }
      if (method === 'GET' && sub === '/problem-report') {
        const trust = trustedRequest(req);
        if (!trust.ok) return sendJson(res, 403, { ok: false, error: 'XX_HOST_REQUEST_FORBIDDEN', reason: trust.reason });
        const diagnostics = await collectDiagnostics({ runtime, policy, mode: readModeDocument({ noCache: true }), quota: readQuotaDocument({ noCache: true }) });
        const report = buildProblemReport({ diagnostics, notes: url.searchParams.get('notes') || '' });
        return sendJson(res, 200, { ok: true, filename: report.filename, bytes: report.bytes, report });
      }
      if (method === 'GET' && sub === '/host-compat') {
        const trust = trustedRequest(req);
        if (!trust.ok) return sendJson(res, 403, { ok: false, error: 'XX_HOST_REQUEST_FORBIDDEN', reason: trust.reason });
        return sendJson(res, 200, hostCompatSummary({ env: process.env }));
      }
      if (method === 'POST' && sub === '/release-input') {
        const trust = trustedRequest(req, { requireWrite: true });
        if (!trust.ok) return sendJson(res, 403, { ok: false, error: 'XX_HOST_REQUEST_FORBIDDEN', reason: trust.reason });
        let body;
        try { body = await parseJsonBody(req); } catch (error) { return sendJson(res, error.statusCode || 400, { ok: false, error: 'XX_BAD_REQUEST', message: error.message }); }
        const confirmError = requireConfirmedWrite(body);
        if (confirmError) return sendJson(res, 400, { ok: false, error: 'XX_CONFIRM_REQUIRED', message: confirmError });
        const backend = runtime?.backend ?? runtime?.desktop ?? null;
        if (!backend || typeof backend.action !== 'function') return sendJson(res, 503, { ok: false, error: 'XX_BACKEND_UNAVAILABLE', message: 'desktop backend not available' });
        try {
          const r = await backend.action('release_input', {}, { timeoutMs: 15000 });
          audit?.record?.('event', { kind: 'release-input', source: 'host-route', ok: true });
          return sendJson(res, 200, { ok: true, released: true, worker: r });
        } catch (error) {
          return sendJson(res, 500, { ok: false, error: 'XX_BACKEND_ERROR', message: String(error?.message ?? error) });
        }
      }
      if (method === 'GET' && sub === '/overlay') {
        const trust = trustedRequest(req);
        if (!trust.ok) return sendJson(res, 403, { ok: false, error: 'XX_HOST_REQUEST_FORBIDDEN', reason: trust.reason });
        return sendJson(res, 200, ovMgr.snapshot());
      }
      if (method === 'GET' && sub === '/overlay/selftest') {
        const trust = trustedRequest(req);
        if (!trust.ok) return sendJson(res, 403, { ok: false, error: 'XX_HOST_REQUEST_FORBIDDEN', reason: trust.reason });
        return sendJson(res, 200, await ovMgr.selfTestOverlayScript());
      }
      if (method === 'POST' && sub.startsWith('/overlay/')) {
        const trust = trustedRequest(req, { requireWrite: true });
        if (!trust.ok) return sendJson(res, 403, { ok: false, error: 'XX_HOST_REQUEST_FORBIDDEN', reason: trust.reason });
        let body;
        try { body = await parseJsonBody(req); } catch (error) { return sendJson(res, error.statusCode || 400, { ok: false, error: 'XX_BAD_REQUEST', message: error.message }); }
        const confirmError = requireConfirmedWrite(body);
        if (confirmError) return sendJson(res, 400, { ok: false, error: 'XX_CONFIRM_REQUIRED', message: confirmError });
        const op = sub.slice('/overlay/'.length);
        try {
          let out;
          if (op === 'task') out = ovMgr.startTask({ id: body?.id ?? null, title: body?.title, totalSteps: body?.totalSteps, steps: body?.steps });
          else if (op === 'task/update') out = ovMgr.updateTask(body?.id, { completedSteps: body?.completedSteps ?? null, percent: body?.percent ?? null, currentStep: body?.currentStep ?? null, title: body?.title ?? null });
          else if (op === 'task/finish') out = ovMgr.finishTask(body?.id, { ok: body?.ok !== false, error: body?.error ?? null });
          else if (op === 'hint') out = ovMgr.setHint({ mode: body?.mode ?? null, hint: body?.hint ?? '', visible: body?.visible ?? null });
          else if (op === 'show') out = await ovMgr.launchOverlay({ width: body?.width, height: body?.height });
          else if (op === 'hide') out = ovMgr.closeOverlay();
          else if (op === 'clear') out = ovMgr.clearFinished();
          else return sendJson(res, 404, { ok: false, error: 'XX_NOT_FOUND', path: sub });
          return sendJson(res, 200, { ...out, snapshot: ovMgr.snapshot() });
        } catch (error) {
          return sendJson(res, error?.code === 'XX_INVALID_ARGUMENTS' ? 400 : 500, { ok: false, error: error?.code || 'XX_HOST_REQUEST_FAILED', message: String(error?.message ?? error) });
        }
      }
      if (method === 'GET' && sub === '/sessions') {
        const trust = trustedRequest(req);
        if (!trust.ok) return sendJson(res, 403, { ok: false, error: 'XX_HOST_REQUEST_FORBIDDEN', reason: trust.reason });
        return sendJson(res, 200, sesMgr.summary());
      }
      if (method === 'POST' && sub === '/sessions') {
        const trust = trustedRequest(req, { requireWrite: true });
        if (!trust.ok) return sendJson(res, 403, { ok: false, error: 'XX_HOST_REQUEST_FORBIDDEN', reason: trust.reason });
        let body;
        try { body = await parseJsonBody(req); } catch (error) { return sendJson(res, error.statusCode || 400, { ok: false, error: 'XX_BAD_REQUEST', message: error.message }); }
        const confirmError = requireConfirmedWrite(body);
        if (confirmError) return sendJson(res, 400, { ok: false, error: 'XX_CONFIRM_REQUIRED', message: confirmError });
        try {
          if (body?.op === 'close') return sendJson(res, 200, sesMgr.close(body?.id, { releaseBusy: body?.releaseBusy === true }));
          return sendJson(res, 200, sesMgr.create({ name: body?.name, toolScope: body?.toolScope ?? null, preset: body?.preset || 'full', labels: body?.labels, sessionId: body?.id ?? null }));
        } catch (error) { return sendJson(res, 400, { ok: false, error: error?.code || 'XX_INVALID_ARGUMENTS', message: String(error?.message ?? error) }); }
      }
      if (method === 'GET' && sub === '/recordings') {
        const trust = trustedRequest(req);
        if (!trust.ok) return sendJson(res, 403, { ok: false, error: 'XX_HOST_REQUEST_FORBIDDEN', reason: trust.reason });
        return sendJson(res, 200, { ok: true, recordings: recMgr.store.list(), active: recMgr.session ? recMgr.status() : null });
      }
      if (method === 'GET' && sub === '/experience') {
        const trust = trustedRequest(req);
        if (!trust.ok) return sendJson(res, 403, { ok: false, error: 'XX_HOST_REQUEST_FORBIDDEN', reason: trust.reason });
        return sendJson(res, 200, { ok: true, enabled: expStore.isEnabled(), entries: expStore.list({ limit: 100 }) });
      }
      if (method === 'POST' && sub === '/experience/config') {
        const trust = trustedRequest(req, { requireWrite: true });
        if (!trust.ok) return sendJson(res, 403, { ok: false, error: 'XX_HOST_REQUEST_FORBIDDEN', reason: trust.reason });
        let body;
        try { body = await parseJsonBody(req); } catch (error) { return sendJson(res, error.statusCode || 400, { ok: false, error: 'XX_BAD_REQUEST', message: error.message }); }
        const confirmError = requireConfirmedWrite(body);
        if (confirmError) return sendJson(res, 400, { ok: false, error: 'XX_CONFIRM_REQUIRED', message: confirmError });
        const out = expStore.setEnabled(body?.enabled === true, { source: 'host-route' });
        audit?.record?.('settings', { keys: ['experience.enabled'], value: out.enabled, source: 'host-route' });
        return sendJson(res, 200, out);
      }
      if (method === 'POST' && sub === '/experience/search') {
        const trust = trustedRequest(req);
        if (!trust.ok) return sendJson(res, 403, { ok: false, error: 'XX_HOST_REQUEST_FORBIDDEN', reason: trust.reason });
        let body;
        try { body = await parseJsonBody(req); } catch (error) { return sendJson(res, error.statusCode || 400, { ok: false, error: 'XX_BAD_REQUEST', message: error.message }); }
        return sendJson(res, 200, { ok: true, results: expStore.search(String(body?.query || ''), { limit: body?.limit || 8 }) });
      }
      if (method === 'POST' && sub === '/experience/feedback') {
        const trust = trustedRequest(req, { requireWrite: true });
        if (!trust.ok) return sendJson(res, 403, { ok: false, error: 'XX_HOST_REQUEST_FORBIDDEN', reason: trust.reason });
        let body;
        try { body = await parseJsonBody(req); } catch (error) { return sendJson(res, error.statusCode || 400, { ok: false, error: 'XX_BAD_REQUEST', message: error.message }); }
        const confirmError = requireConfirmedWrite(body);
        if (confirmError) return sendJson(res, 400, { ok: false, error: 'XX_CONFIRM_REQUIRED', message: confirmError });
        try { return sendJson(res, 200, { ok: true, entry: expStore.feedback(String(body?.id || ''), body?.delta ?? 1, body?.note || '') }); }
        catch (error) { return sendJson(res, 400, { ok: false, error: error?.code || 'XX_INVALID_ARGUMENTS', message: String(error?.message ?? error) }); }
      }
      // ---------------- 浏览器扩展桥路由 ----------------
      if (method === 'GET' && sub === '/extension/status') {
        const trust = trustedRequest(req);
        if (!trust.ok) return sendJson(res, 403, { ok: false, error: 'XX_HOST_REQUEST_FORBIDDEN', reason: trust.reason });
        return sendJson(res, 200, {
          ok: true,
          protocol: 'xingxian-native/1',
          extensionId: EXTENSION_ID,
          bridge: extBridge.status(),
          manager: extMgr.status(),
          nativeConfigPath: nativeHostConfigPath(),
          nativeConfigExists: fs.existsSync(nativeHostConfigPath()),
        });
      }
      if (method === 'GET' && sub === '/extension/native-manifest') {
        const trust = trustedRequest(req);
        if (!trust.ok) return sendJson(res, 403, { ok: false, error: 'XX_HOST_REQUEST_FORBIDDEN', reason: trust.reason });
        const hostPath = String(url.searchParams.get('hostPath') || '');
        if (!hostPath) return sendJson(res, 400, { ok: false, error: 'XX_INVALID_ARGUMENTS', message: 'hostPath query parameter required' });
        try { return sendJson(res, 200, { ok: true, manifest: extMgr.nativeHostManifest({ hostPath }) }); }
        catch (error) { return sendJson(res, 400, { ok: false, error: error?.code || 'XX_INVALID_ARGUMENTS', message: String(error?.message ?? error) }); }
      }
      if (method === 'POST' && sub === '/extension/start') {
        const trust = trustedRequest(req, { requireWrite: true });
        if (!trust.ok) return sendJson(res, 403, { ok: false, error: 'XX_HOST_REQUEST_FORBIDDEN', reason: trust.reason });
        let body = {};
        try { body = await parseJsonBody(req); } catch (error) { return sendJson(res, error.statusCode || 400, { ok: false, error: 'XX_BAD_REQUEST', message: error.message }); }
        const confirmError = requireConfirmedWrite(body);
        if (confirmError) return sendJson(res, 400, { ok: false, error: 'XX_CONFIRM_REQUIRED', message: confirmError });
        try {
          const st = await extBridge.start();
          const hostScript = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'extension', 'native-host', 'xingxian-native-host.mjs');
          const configPath = writeNativeHostConfig({ dataRoot: paths.browserExtDir(), port: extBridge.port || st.port, token: extBridge.token, extensionId: EXTENSION_ID, nativeHostScript: hostScript });
          audit?.record?.('event', { kind: 'extension-bridge-start', source: 'host-route', port: extBridge.port || st.port, configPath });
          return sendJson(res, 200, { ok: true, started: true, port: extBridge.port || st.port, configPath, status: extBridge.status(), note: '运行 extension/native-host/install-native-host.ps1 可由用户手动注册 Native Messaging 宿主；星弦不会自动改注册表' });
        } catch (error) {
          return sendJson(res, 500, { ok: false, error: error?.code || 'XX_EXTENSION_BRIDGE_START_FAILED', message: String(error?.message ?? error) });
        }
      }
      if (method === 'POST' && sub === '/extension/stop') {
        const trust = trustedRequest(req, { requireWrite: true });
        if (!trust.ok) return sendJson(res, 403, { ok: false, error: 'XX_HOST_REQUEST_FORBIDDEN', reason: trust.reason });
        let body = {};
        try { body = await parseJsonBody(req); } catch (error) { return sendJson(res, error.statusCode || 400, { ok: false, error: 'XX_BAD_REQUEST', message: error.message }); }
        const confirmError = requireConfirmedWrite(body);
        if (confirmError) return sendJson(res, 400, { ok: false, error: 'XX_CONFIRM_REQUIRED', message: confirmError });
        try { await extBridge.stop(); audit?.record?.('event', { kind: 'extension-bridge-stop', source: 'host-route' }); return sendJson(res, 200, { ok: true, stopped: true, status: extBridge.status() }); }
        catch (error) { return sendJson(res, 500, { ok: false, error: error?.code || 'XX_EXTENSION_BRIDGE_STOP_FAILED', message: String(error?.message ?? error) }); }
      }
      if (method === 'POST' && sub === '/extension/command') {
        const trust = trustedRequest(req, { requireWrite: true });
        if (!trust.ok) return sendJson(res, 403, { ok: false, error: 'XX_HOST_REQUEST_FORBIDDEN', reason: trust.reason });
        let body;
        // 扩展命令（尤其 extension_workflow_replay）可携带工作流/绑定/approval，超过默认 4KiB 写请求上限；单独放宽到 256KiB。
        try { body = await parseJsonBody(req, 256 * 1024); } catch (error) { return sendJson(res, error.statusCode || 400, { ok: false, error: 'XX_BAD_REQUEST', message: error.message }); }
        const command = String(body?.command || '').trim();
        if (!/^[a-z][a-z0-9_]{1,63}$/.test(command)) return sendJson(res, 400, { ok: false, error: 'XX_INVALID_ARGUMENTS', message: 'valid command required' });
        const mutating = new Set(['authorize', 'revoke', 'attach', 'detach', 'disconnect', 'pause', 'resume', 'stop', 'restart', 'policy_set', 'cdp', 'action', 'tab_group_create', 'recording_start', 'recording_stop', 'recording_delete', 'recording_replay', 'reconnect_native', 'check_update', 'reload_extension']);
        if (mutating.has(command) && body?.confirm !== true) return sendJson(res, 400, { ok: false, error: 'XX_CONFIRM_REQUIRED', message: `extension command "${command}" requires confirm=true` });
        const params = body?.params && typeof body.params === 'object' ? body.params : {};
        const timeoutMs = Number(body?.timeoutMs) > 0 ? Number(body.timeoutMs) : 15000;
        const result = await extBridge.call(command, params, { timeoutMs });
        audit?.record?.('event', { kind: 'extension-command', command, ok: result.ok !== false, source: 'host-route' });
        if (!result.ok) return sendJson(res, 502, { ok: false, error: result.error?.code || 'XX_EXTENSION_COMMAND_FAILED', message: result.error?.message || 'extension command failed', remote: result.error?.remote ?? null });
        return sendJson(res, 200, { ok: true, command, result: result.result });
      }
      if (method === 'POST' && sub === '/workflow/extension-replay/confirm') {
        // 个人浏览器回放：仅 Host 侧用户在确认真实弹窗/页面确认后调用；需写鉴权 + confirm=true。
        // 签发 HMAC approval 供 MCP browser(extension_workflow_replay) 校验，模型自身无法伪造。
        const trust = trustedRequest(req, { requireWrite: true });
        if (!trust.ok) return sendJson(res, 403, { ok: false, error: 'XX_HOST_REQUEST_FORBIDDEN', reason: trust.reason });
        let body;
        try { body = await parseJsonBody(req); } catch (error) { return sendJson(res, error.statusCode || 400, { ok: false, error: 'XX_BAD_REQUEST', message: error.message }); }
        const confirmError = requireConfirmedWrite(body);
        if (confirmError) return sendJson(res, 400, { ok: false, error: 'XX_CONFIRM_REQUIRED', message: confirmError });
        const secret = rt.approvalSecret;
        if (!secret || String(secret).length < 8) return sendJson(res, 503, { ok: false, error: 'XX_APPROVAL_UNAVAILABLE', message: 'approval secret is not configured in this host session' });
        const prepared = prepareHostExtensionReplayBinding({
          workflow: body?.workflow,
          binding: body?.binding && typeof body.binding === 'object' ? body.binding : {},
          extensionVersion: body?.extensionVersion || '0.2.0',
        });
        if (!prepared.ok) return sendJson(res, 400, { ok: false, error: prepared.code || 'WORKFLOW_REPLAY_BINDING_INVALID', message: prepared.message || 'workflow replay binding invalid' });
        const confirmedBy = body?.confirmedBy === 'host-ui' ? 'host-ui' : 'user';
        let signed;
        try { signed = signReplayApproval(secret, prepared.binding, { confirmedBy }); }
        catch (error) { return sendJson(res, 500, { ok: false, error: 'XX_APPROVAL_SIGN_FAILED', message: String(error?.message ?? error).slice(0, 300) }); }
        if (!signed?.ok) return sendJson(res, 400, { ok: false, error: signed?.code || 'WORKFLOW_REPLAY_BINDING_INVALID', message: signed?.message || 'failed to sign replay approval' });
        const approval = signed.approval;
        audit?.record?.('event', { kind: 'extension-workflow-replay-confirm', source: 'host-route', digest: approval.digest, confirmedBy: approval.confirmedBy, confirmedAt: approval.confirmedAt, tabOrigin: approval.tabOrigin, nonSkippable: true });
        return sendJson(res, 200, {
          ok: true,
          approval,
          binding: prepared.binding,
          digest: prepared.workflowDigest,
          expiresAt: Number(approval.confirmedAt) + 10 * 60 * 1000,
          note: 'approval 由 Host 用户在确认真实弹窗后签发，绑定个人回放字段与工作流摘要；请交给 browser(extension_workflow_replay) 校验，不要转交模型自行签发或复用。',
        });
      }
      if (sub === '/vm/adapters' && method === 'GET') {
        const trust = trustedRequest(req);
        if (!trust.ok) return sendJson(res, 403, { ok: false, error: 'XX_HOST_REQUEST_FORBIDDEN', reason: trust.reason });
        return sendJson(res, 200, { ok: true, adapters: vmMgr.listAdapters() });
      }
      if (method === 'POST' && sub.startsWith('/vm/')) {
        const trust = trustedRequest(req, { requireWrite: true });
        if (!trust.ok) return sendJson(res, 403, { ok: false, error: 'XX_HOST_REQUEST_FORBIDDEN', reason: trust.reason });
        let body;
        try { body = await parseJsonBody(req); } catch (error) { return sendJson(res, error.statusCode || 400, { ok: false, error: 'XX_BAD_REQUEST', message: error.message }); }
        const op = sub.slice('/vm/'.length);
        try {
          if (op === 'detect') return sendJson(res, 200, await vmMgr.detect({ only: body?.adapter || null }));
          if (op === 'list') return sendJson(res, 200, await vmMgr.listVms({ adapter: body?.adapter }));
          if (op === 'lifecycle') return sendJson(res, 200, await vmMgr.lifecycle({ adapter: body?.adapter, action: body?.action, name: body?.name, confirm: body?.confirm === true }));
          if (op === 'exec') return sendJson(res, 200, await vmMgr.remoteExec({ adapter: body?.adapter, target: body?.target, command: body?.command, confirm: body?.confirm === true }));
          return sendJson(res, 404, { ok: false, error: 'XX_NOT_FOUND', path: sub });
        } catch (error) {
          const status = error?.code === 'XX_CONFIRM_REQUIRED' ? 400 : (error?.code === 'XX_INVALID_ARGUMENTS' ? 400 : 500);
          return sendJson(res, status, { ok: false, error: error?.code || 'XX_VM_ERROR', message: String(error?.message ?? error) });
        }
      }
      return sendJson(res, 404, { ok: false, error: 'XX_NOT_FOUND', path: url.pathname });
    } catch (error) {
      logger?.error?.(error);
      if (res.destroyed || res.writableEnded) return;
      if (res.headersSent) { try { res.end(); } catch { /* ignore */ } return; }
      sendJson(res, 500, { ok: false, error: 'XX_HOST_REQUEST_FAILED', message: String(error?.message ?? error).slice(0, 300) });
    }
  };
}

function readHostPortsFile(file) {
  try {
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Array.isArray(doc?.ports) ? doc.ports.map(String).slice(0, 16) : [];
  } catch { return []; }
}

// ---------------------------------------------------------------------------
// apply：DSH Cordis 插件入口
// ---------------------------------------------------------------------------
export async function apply(ctx, config = {}) {
  if (process.platform !== 'win32') {
    ctx.logger?.warn?.('dsh-xingxian: only Windows is supported; plugin tools are disabled on %s.', process.platform);
    return;
  }
  ensureDataDirs();
  const logError = limitedErrorLog(ctx.logger);
  const baseConfig = normalizeConfigInput({ ...(ctx.fiber?.entry?.options?.config ?? {}), ...config });
  let desired = normalizeSettings(baseConfig);
  let desiredJson = JSON.stringify(desired);
  let desiredKey = bridgeKey(desired);
  let stopped = false;
  let disposed = false;
  let connection;
  let runningKey;
  let bridgeStartedAt = 0;
  let bridgeError = null;

  const pluginRoot = fileURLToPath(new URL('..', import.meta.url));
  const dataRoot = resolveDataRoot();
  const runtimeDir = paths.runtimeDir();
  try { fs.mkdirSync(runtimeDir, { recursive: true }); } catch { /* ignore */ }
  const approvalSecret = randomBytes(32).toString('base64url');
  const configFile = path.join(runtimeDir, 'host-config.json');
  const hostPortFile = path.join(runtimeDir, 'host-ports.json');
  const recordingStore = new RecordingStore();
  const recorder = new RecorderManager({ store: recordingStore });
  const experiences = new ExperienceStore();
  const overlay = new OverlayManager();
  const sessions = new SessionManager();
  const updateChecker = new UpdateChecker();
  const vmBackends = new VmBackendManager();
  const extensionManager = new ExtensionManager();
  const extensionBridge = new ExtensionBridge({
    extensionId: EXTENSION_ID,
    onEvent: (ev) => {
      try { audit?.record?.('event', { kind: 'extension-event', event: String(ev.event || ev.name || 'event').slice(0, 80), tabId: ev.tabId ?? null }); } catch { /* ignore */ }
    },
  });
  const runtime = {
    recordingStore,
    recorder,
    experiences,
    overlay,
    sessions,
    updateChecker,
    vmBackends,
    extensionManager,
    extensionBridge,
    dataRoot,
    configFile,
    hostPortFile,
    approvalSecret,
    hostPids: [process.pid, process.ppid].filter((n) => Number.isInteger(n) && n > 0),
    hostExe: process.execPath,
    hostPorts: [],
    getLocale: () => {
      try {
        const pref = ctx.get?.('settings')?.describe?.().find((e) => String(e.ns) === 'locale')?.value?.preference;
        if (typeof pref === 'string' && pref.trim()) return pref.trim();
      } catch { /* ignore */ }
      return 'zh-CN';
    },
  };
  const audit = createAuditLogger();
  let hostWebPort = null;
  const hostEnvObject = () => ({
    ...process.env,
    XX_DATA_DIR: dataRoot,
    XX_HOST_PIDS: runtime.hostPids.join(','),
    XX_HOST_EXE: runtime.hostExe,
    XX_HOST_PORTS: runtime.hostPorts.join('|'),
    XX_HOST_PORT_FILE: hostPortFile,
    XX_APPROVAL_SECRET: approvalSecret,
    XX_CONFIG_FILE: configFile,
  });
  const policy = new PolicyEngine({
    env: hostEnvObject(),
    settings: desired,
    modeProvider: () => readModeDocument({ noCache: true }).mode,
    secret: approvalSecret,
    nonceDir: path.join(paths.locksDir(), 'grant-nonces'),
  });

  function updateHostPorts(port) {
    if (!port) return;
    hostWebPort = String(port);
    if (!runtime.hostPorts.includes(hostWebPort)) {
      runtime.hostPorts = [hostWebPort];
      try { atomicWriteJson(hostPortFile, { ports: runtime.hostPorts, pid: process.pid, at: Date.now() }); } catch { /* ignore */ }
      policy.updateHost({ pids: [...runtime.hostPids], ports: [...runtime.hostPorts], exe: runtime.hostExe, selfPid: process.pid, dataRoot });
    }
  }
  try { atomicWriteJson(hostPortFile, { ports: [], pending: true, pid: process.pid }); } catch { /* ignore */ }

  // 首次启动初始化模式/配额文件（不覆盖用户已有选择）
  if (!fs.existsSync(paths.modeFile())) {
    try { writeMode(desired.safeModeDefault === 'free' ? 'free' : 'safe', { source: 'first-run' }); } catch (error) { logError(error); }
  }
  if (!fs.existsSync(paths.quotaFile())) {
    try { writeQuotaProfile(desired.quotaProfile, { source: 'first-run' }); } catch (error) { logError(error); }
  }
  try { atomicWriteJson(paths.settingsFile(), { ...desired, updatedAt: Date.now(), source: 'host' }); } catch { /* ignore */ }

  function bridgeKey(s) {
    const normalized = normalizeSettings(s);
    return JSON.stringify({
      key: toolSelectionKey(normalized),
      desktopEnabled: normalized.desktopEnabled,
      browserIdleSeconds: normalized.browserIdleSeconds,
      safeModeDefault: normalized.safeModeDefault,
      softPauseTakeoverMinutes: normalized.softPauseTakeoverMinutes,
      notifyOnSoftLimit: normalized.notifyOnSoftLimit,
    });
  }

  let bridgeModule = null;
  async function loadBridgeModule() {
    if (bridgeModule) return bridgeModule;
    try {
      bridgeModule = await import('@deepseek-ai/dsh-mcp-client');
      return bridgeModule;
    } catch (error) {
      bridgeError = error;
      throw error;
    }
  }

  let webServerCtx = null;
  function registerRoute(owner, pathName, handler) {
    if (typeof owner.webServer?.register !== 'function') return () => {};
    try {
      return owner.webServer.register({ kind: 'exact', path: pathName, handler });
    } catch (error) {
      logError(error);
      return () => {};
    }
  }

  let settingsScope = null;
  async function updateSettingsFromUi(nextSettings) {
    if (settingsScope && typeof settingsScope.update === 'function') {
      await settingsScope.update(nextSettings);
      return; // scope.watch 会调用 applySettings
    }
    await applySettings(nextSettings);
  }

  let settingsSource = 'entry';
  function readSavedConfig() {
    if (settingsSource === 'namespace' && settingsScope) {
      try { return normalizeSettings(settingsScope.get()); } catch { /* ignore */ }
    }
    return desired;
  }

  // 桥生命周期：停止旧实例 → 增量 generation 防止迟到启动覆盖新实例 → 启动新实例。
  let mountGeneration = 0;
  async function mountBridge(options) {
    if (disposed || stopped) return;
    const mod = await loadBridgeModule();
    const generation = ++mountGeneration;
    const oldConnection = connection;
    connection = undefined;
    if (oldConnection) {
      try { await oldConnection.dispose(); } catch (error) { logError(error); }
      try { await oldConnection.await?.(); } catch { /* ignore */ }
    }
    if (stopped || disposed || generation !== mountGeneration) return;
    try {
      const handle = ctx.plugin(mod, options);
      connection = handle;
      await handle;
      if (generation !== mountGeneration) {
        try { await handle.dispose?.(); } catch { /* ignore */ }
        return;
      }
      runningKey = bridgeKey(desired);
      bridgeError = null;
    } catch (error) {
      bridgeError = error;
      throw error;
    }
  }

  let applying = Promise.resolve();
  function applySettings(nextInput) {
    applying = applying.then(async () => {
      const next = normalizeSettings(nextInput);
      const nextJson = JSON.stringify(next);
      if (nextJson === desiredJson && runningKey === bridgeKey(desired)) return;
      desired = next;
      desiredJson = nextJson;
      const key = bridgeKey(desired);
      policy.updateSettings(desired);
      try { atomicWriteJson(paths.settingsFile(), { ...desired, updatedAt: Date.now(), source: 'host' }); } catch { /* ignore */ }
      // 配额档位变化同步到文件（软上限是软约束，写失败不阻塞）
      try {
        const currentQuota = readQuotaDocument({ noCache: true }).profile;
        if (currentQuota !== desired.quotaProfile) writeQuotaProfile(desired.quotaProfile, { source: 'settings' });
      } catch (error) { logError(error); }
      if (key === desiredKey && runningKey === key && connection) return;
      desiredKey = key;
      if (disposed || stopped) return;
      try {
        await mountBridge(bridgeConfig(desired, runtime));
        bridgeStartedAt = Date.now();
      } catch (error) {
        bridgeError = error;
        logError(error);
      }
    }).catch(logError);
    return applying;
  }

  // ---- Host 策略钩子 ----
  const hostPolicy = installHostPolicy(ctx, { policy, settingsProvider: () => readSavedConfig(), runtime: { audit, approvalSecret, dataRoot } });
  ctx.effect?.(() => () => hostPolicy.dispose());

  // ---- 设置命名空间 ----
  ctx.inject(['settings'], (settingsContext) => {
    try {
      const svc = settingsContext.settings;
      if (!svc) return;
      const mode = typeof svc.get === 'function' && typeof svc.register === 'function' ? 'namespace' : 'entry';
      // DSH 0.2 使用 entry 配置模式：设置由 Loader 写入配置；星弦仍可展示只读状态
      if (mode === 'entry' && typeof svc.register !== 'function') {
        settingsContext.effect?.(() => () => { settingsSource = 'entry'; settingsScope = null; });
        if (typeof svc.configure === 'function') settingsContext.effect?.(() => svc.configure({ auto: false }, ctx.fiber));
        return;
      }
      const registerOptions = { base: normalizeSettings(baseConfig), applies: 'live', validate: (value) => normalizeSettings(value) };
      const scope = svc.register('xingxian', SettingsConfig, registerOptions);
      settingsScope = scope;
      settingsSource = 'namespace';
      settingsContext.effect?.(() => () => { settingsSource = 'entry'; settingsScope = null; });
      try {
        const initial = normalizeSettings(scope.get());
        desired = initial; desiredJson = JSON.stringify(initial); desiredKey = bridgeKey(initial);
        policy.updateSettings(desired);
      } catch (error) { logError(error); }
      settingsContext.effect?.(() => scope.watch?.((next) => {
        applySettings(next).catch(logError);
      }));
      if (connection) applySettings(desired).catch(logError);
    } catch (error) {
      logError(error);
    }
  });

  // ---- Web 路由 ----
  ctx.inject(['webServer'], (owner) => {
    webServerCtx = owner;
    const refreshPort = () => {
      try {
        const port = owner.webServer?.port;
        if (port) updateHostPorts(port);
      } catch (error) { logError(error); }
    };
    refreshPort();
    const timer = setInterval(refreshPort, 250);
    timer.unref?.();
    owner.effect?.(() => () => { clearInterval(timer); webServerCtx = null; });
    const handler = createApiHandler({
      getSettings: () => readSavedConfig(),
      updateSettings: updateSettingsFromUi,
      runtime: {
        audit, policy, dataRoot, approvalSecret, hostPids: runtime.hostPids, hostPorts: runtime.hostPorts, hostExe: runtime.hostExe,
        recorder: runtime.recorder, recordingStore: runtime.recordingStore, experiences: runtime.experiences,
        overlay: runtime.overlay, sessions: runtime.sessions, updateChecker: runtime.updateChecker,
        vmBackends: runtime.vmBackends, extensionManager, extensionBridge,
        approvals: { gated: hostPolicy.gated, approve: hostPolicy.approve },
      },
      policy,
      audit,
      logger: owner.logger ?? ctx.logger,
      getBridgeInfo: () => ({
        runningKey,
        desiredKey,
        startedAt: bridgeStartedAt,
        error: bridgeError ? String(bridgeError?.message ?? bridgeError).slice(0, 300) : null,
        moduleAvailable: Boolean(bridgeModule),
        toolCallTimeoutMs: Number(baseConfig.toolCallTimeoutMs) > 0 ? Number(baseConfig.toolCallTimeoutMs) : 90000,
      }),
      getConnection: () => connection,
    });
    for (const pathName of [
      API_PREFIX, `${API_PREFIX}/status`, `${API_PREFIX}/settings`, `${API_PREFIX}/mode`, `${API_PREFIX}/quota`,
      `${API_PREFIX}/resume`, `${API_PREFIX}/audit`, `${API_PREFIX}/diagnostics`,
      `${API_PREFIX}/update-ready`, `${API_PREFIX}/update-check`, `${API_PREFIX}/browser-check`, `${API_PREFIX}/vision-check`,
      `${API_PREFIX}/problem-report`, `${API_PREFIX}/host-compat`, `${API_PREFIX}/release-input`,
      `${API_PREFIX}/overlay`, `${API_PREFIX}/overlay/selftest`, `${API_PREFIX}/overlay/task`, `${API_PREFIX}/overlay/task/update`,
      `${API_PREFIX}/overlay/task/finish`, `${API_PREFIX}/overlay/hint`, `${API_PREFIX}/overlay/show`, `${API_PREFIX}/overlay/hide`, `${API_PREFIX}/overlay/clear`,
      `${API_PREFIX}/sessions`, `${API_PREFIX}/recordings`, `${API_PREFIX}/experience`, `${API_PREFIX}/experience/config`,
      `${API_PREFIX}/experience/search`, `${API_PREFIX}/experience/feedback`,
      `${API_PREFIX}/vm/adapters`, `${API_PREFIX}/vm/detect`, `${API_PREFIX}/vm/list`, `${API_PREFIX}/vm/lifecycle`, `${API_PREFIX}/vm/exec`,
      `${API_PREFIX}/extension/status`, `${API_PREFIX}/extension/native-manifest`, `${API_PREFIX}/extension/start`, `${API_PREFIX}/extension/stop`, `${API_PREFIX}/extension/command`,
      `${API_PREFIX}/workflow/extension-replay/confirm`,
    ]) {
      owner.effect?.(() => registerRoute(owner, pathName, handler));
    }
  });

  // 定期对账：设置可能由 Host 的 entry 配置或其他路径改动
  ctx.effect?.(() => {
    let lastConfigJson = JSON.stringify(readSavedConfig());
    const timer = setInterval(() => {
      if (disposed || stopped) return;
      try {
        const entryConfig = normalizeConfigInput(ctx.fiber?.entry?.options?.config ?? {});
        const candidate = normalizeSettings({ ...entryConfig, ...(settingsSource === 'namespace' ? desired : {}) });
        const json = JSON.stringify(candidate);
        if (json === lastConfigJson) return;
        lastConfigJson = json;
        if (json !== desiredJson) void applySettings(candidate).catch(logError);
      } catch (error) { logError(error); }
    }, 500);
    timer.unref?.();
    return () => clearInterval(timer);
  });

  ctx.effect?.(() => () => {
    stopped = true;
    try { hostPolicy.dispose(); } catch { /* ignore */ }
    try { void extensionBridge.stop(); } catch { /* ignore */ }
    const old = connection;
    connection = undefined;
    try { void old?.dispose?.(); } catch { /* ignore */ }
    disposed = true;
  });

  // 启动桥
  try {
    await applySettings(desired);
  } catch (error) {
    bridgeError = error;
    logError(error);
    if (baseConfig.failOnStartupError) throw error;
  }
  ctx.logger?.info?.('dsh-xingxian: 星弦 host ready (version %s, dataRoot %s)', pluginVersion(), dataRoot);
}

export default { name, inject, Config, SettingsConfig, apply, bridgeConfig, API_PREFIX, TOOL_PREFIX };