// 星弦浏览器扩展 · 网页演示录制（0.1.2 能力）
// 与普通标签页调试授权完全独立：录制授权（record-access-allow）按单标签登记，不产生 debugger 授权，
// 不继承普通站点 grant。录制期间对 AI 操作启用正向白名单写围栏（RECORDING_INPUT_BLOCKED）。
// 本模块保持零依赖、纯状态机，可在 Node 测试与 service worker 中共用。

import { parseOrigin, originOfUrl, redactSecrets } from './protocol.mjs';

export const DEMO_RECORDING_LIMITS = Object.freeze({
  maxEvents: 2000,
  maxDurationMs: 15 * 60 * 1000,
  hardCapMs: 15 * 60 * 1000,
  minIntervalMs: 2,
  maxCommandsPerSecond: 40,
  maxWorkflowSteps: 200,
  maxSelectorLength: 500,
  maxPreviewLength: 80,
});

export const RECORDING_INPUT_BLOCKED = 'RECORDING_INPUT_BLOCKED';
export const RECORD_ACCESS_ALLOW = 'record-access-allow';

// 录制期间允许 AI 侧走正向白名单的命令（只读状态 / 停止录制 / 管理入口）；其余一律写围栏拦截。
export const RECORDING_AI_ALLOWED_COMMANDS = Object.freeze([
  'ping',
  'status',
  'list_tabs',
  'list_grants',
  'policy_get',
  'permissions_overview',
  'library_snapshot',
  'library_search',
  'tab_group_list',
  'recording_list',
  'recording_demo_status',
  'recording_demo_stop',
  'recording_stop',
  'recording_demo_workflow',
  'check_update',
  'update_status',
]);

const EVENT_TYPES = new Set(['click', 'input', 'change', 'select', 'submit', 'key', 'navigate']);

const SENSITIVE_RE = /(pass(?:word)?|passwd|pwd|secret|token|api[_-]?key|otp|one[-_ ]?time|verification|verify[-_ ]?code|security[-_ ]?code|cvv|cvc|cc[-_ ]?(?:num|number|name|exp|type)|card[-_ ]?number|credit[-_ ]?card|iban|ssn|密码|口令|验证码|校验码|银行卡|信用卡|身份证)/i;

export function isSensitiveField(meta = {}) {
  const m = meta && typeof meta === 'object' ? meta : {};
  const inputType = String(m.inputType || m.type || '').toLowerCase();
  if (inputType === 'password') return true;
  if (inputType === 'email' || inputType === 'tel') return true;
  const joined = [m.name, m.id, m.autocomplete, m.label, m.placeholder, m.ariaLabel].filter(Boolean).join(' ');
  return SENSITIVE_RE.test(joined);
}

export function sanitizeSelector(raw) {
  const s = String(raw ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim();
  return s.length > DEMO_RECORDING_LIMITS.maxSelectorLength ? s.slice(0, DEMO_RECORDING_LIMITS.maxSelectorLength) : s;
}

export function sanitizePreview(raw, max = DEMO_RECORDING_LIMITS.maxPreviewLength) {
  const s = String(raw ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

export function validateDemoEvent(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, reason: 'event must be an object' };
  const type = String(raw.type || '').toLowerCase();
  if (!EVENT_TYPES.has(type)) return { ok: false, reason: `unsupported demo event type: ${type}` };
  const rawSelector = String(raw.selector ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (!rawSelector) return { ok: false, reason: 'event selector is required' };
  if (rawSelector.length > DEMO_RECORDING_LIMITS.maxSelectorLength) return { ok: false, reason: 'selector too long' };
  const selector = sanitizeSelector(raw.selector);
  if (raw.documentVersion !== undefined && (typeof raw.documentVersion !== 'string' || raw.documentVersion.length > 160)) {
    return { ok: false, reason: 'documentVersion must be a short string' };
  }
  // 原生管道/页面消息都不接受任意脚本或选择器外代码字段。
  if (raw.script !== undefined || raw.expression !== undefined || raw.code !== undefined) return { ok: false, reason: 'arbitrary script fields are not allowed in demo events' };
  return { ok: true, type, selector };
}

function nextFieldKey(active) {
  active.fieldCounter += 1;
  return `field_${active.fieldCounter}`;
}

export class DemoRecordingController {
  constructor({ now = () => Date.now(), limits = {}, onChange = null } = {}) {
    this.now = now;
    this.limits = {
      maxEvents: Math.max(50, Math.min(10000, Number(limits.maxEvents) || DEMO_RECORDING_LIMITS.maxEvents)),
      maxDurationMs: Math.max(1000, Math.min(DEMO_RECORDING_LIMITS.hardCapMs, Number(limits.maxDurationMs) || DEMO_RECORDING_LIMITS.maxDurationMs)),
      hardCapMs: DEMO_RECORDING_LIMITS.hardCapMs,
      minIntervalMs: Math.max(0, Math.min(100, Number(limits.minIntervalMs) || DEMO_RECORDING_LIMITS.minIntervalMs)),
      maxCommandsPerSecond: Math.max(1, Math.min(500, Number(limits.maxCommandsPerSecond) || DEMO_RECORDING_LIMITS.maxCommandsPerSecond)),
      maxWorkflowSteps: Math.max(10, Math.min(1000, Number(limits.maxWorkflowSteps) || DEMO_RECORDING_LIMITS.maxWorkflowSteps)),
    };
    this.consents = new Map(); // tabId -> {tabId, origin, allowedAt, source, kind: RECORD_ACCESS_ALLOW}
    this.active = null;
    this.documents = new Map();
    this.lastSavedId = null;
    this.onChange = typeof onChange === 'function' ? onChange : null;
  }

  _emit(reason, detail = {}) {
    if (!this.onChange) return;
    try { this.onChange({ reason, ...detail }); } catch { /* 监听错误不影响状态机 */ }
  }

  // ---- 独立单标签录制授权（record-access-allow） ----
  allowRecordAccess(tabId, url, { source = 'extension-ui' } = {}) {
    const id = Number(tabId);
    if (!Number.isInteger(id) || id <= 0) return { ok: false, code: 'EXT_INVALID_ARGUMENTS', error: 'valid tabId required' };
    const info = parseOrigin(url);
    if (!info) return { ok: false, code: 'EXT_INVALID_URL', error: 'record consent requires a valid page URL' };
    if (info.protocol !== 'http:' && info.protocol !== 'https:') {
      return { ok: false, code: 'EXT_UNSUPPORTED_SCHEME', error: 'record consent supports http/https tabs only' };
    }
    const consent = { tabId: id, origin: info.origin, allowedAt: this.now(), source: String(source || 'extension-ui').slice(0, 60), kind: RECORD_ACCESS_ALLOW };
    this.consents.set(id, consent);
    this._emit('consent-allowed', { consent: { ...consent } });
    return { ok: true, consent: { ...consent } };
  }

  revokeRecordAccess(tabId, reason = 'manual') {
    const id = Number(tabId);
    const existed = this.consents.delete(id);
    if (existed) this._emit('consent-revoked', { tabId: id, revokeReason: reason });
    return { ok: true, tabId: id, removed: existed, reason };
  }

  getConsent(tabId) {
    const c = this.consents.get(Number(tabId));
    return c ? { ...c } : null;
  }

  listConsents() {
    return [...this.consents.values()].map((c) => ({ ...c })).sort((a, b) => a.allowedAt - b.allowedAt);
  }

  hasValidConsent(tabId, url) {
    const id = Number(tabId);
    const c = this.consents.get(id);
    if (!c) return { ok: false, code: 'EXT_RECORD_NOT_AUTHORIZED', reason: 'record-access-allow consent is required for this tab' };
    if (url) {
      const o = originOfUrl(url);
      if (!o || o !== c.origin) return { ok: false, code: 'EXT_ORIGIN_CHANGED', reason: `tab origin ${o || 'unknown'} does not match recording consent ${c.origin}` };
    }
    return { ok: true, consent: { ...c } };
  }

  // ---- 录制生命周期 ----
  status() {
    if (!this.active) {
      return { active: false, consents: this.consents.size, documents: this.documents.size, hardCapMs: this.limits.hardCapMs, exemptFromIdleDetach: false };
    }
    const a = this.active;
    const now = this.now();
    return {
      active: true,
      id: a.id,
      tabId: a.tabId,
      origin: a.origin,
      title: a.title,
      events: a.events.length,
      maxEvents: this.limits.maxEvents,
      startedAt: a.startedAt,
      durationMs: now - a.startedAt,
      maxDurationMs: this.limits.maxDurationMs,
      hardCapMs: this.limits.hardCapMs,
      remainingMs: Math.max(0, this.limits.hardCapMs - (now - a.startedAt)),
      lastEventAt: a.lastEventAt || null,
      truncated: a.truncated,
      truncatedReason: a.truncatedReason,
      documentVersion: a.documentVersion || '',
      exemptFromIdleDetach: true,
      consents: this.consents.size,
      documents: this.documents.size,
    };
  }

  start({ tabId, url, title = '', id = null, documentVersion = '' } = {}) {
    if (this.active) return { ok: false, code: 'EXT_ALREADY_RECORDING', error: 'a demo recording is already active', activeId: this.active.id };
    const consentCheck = this.hasValidConsent(tabId, url);
    if (!consentCheck.ok) return { ok: false, ...consentCheck };
    const idNum = Number(tabId);
    const origin = consentCheck.consent.origin;
    const startedAt = this.now();
    const recId = id || `ext-demo-${startedAt.toString(36)}-${this.documents.size + 1}`;
    this.active = {
      id: recId,
      tabId: idNum,
      origin,
      title: sanitizePreview(title, 120),
      startedAt,
      lastEventAt: 0,
      events: [],
      fields: new Map(), // selector -> neutral key
      fieldCounter: 0,
      recentTimestamps: [],
      truncated: false,
      truncatedReason: '',
      documentVersion: String(documentVersion || '').slice(0, 160),
      sequence: 0,
    };
    this._emit('started', { id: recId, tabId: idNum, origin });
    return { ok: true, id: recId, tabId: idNum, origin, startedAt, hardCapMs: this.limits.hardCapMs, maxEvents: this.limits.maxEvents };
  }

  isRecording(tabId = null) {
    if (!this.active) return false;
    if (tabId === null || tabId === undefined) return true;
    return this.active.tabId === Number(tabId);
  }

  isExemptFromIdle(tabId) {
    return Boolean(this.active && Number(tabId) === this.active.tabId);
  }

  // 写围栏：录制中的标签拒绝所有 AI 操作（含 CDP / 输入 / 回放）。
  checkWriteFence(tabId, { source = 'ai' } = {}) {
    if (!this.active) return { blocked: false };
    if (source !== 'ai' && source !== 'native') return { blocked: false };
    const target = tabId === null || tabId === undefined ? null : Number(tabId);
    if (target === null || target === this.active.tabId) {
      return {
        blocked: true,
        code: RECORDING_INPUT_BLOCKED,
        reason: `tab ${this.active.tabId} is being demonstration-recorded; AI control is blocked by the recording write fence`,
        activeId: this.active.id,
        tabId: this.active.tabId,
      };
    }
    return { blocked: false };
  }

  checkAiCommand(command) {
    if (!this.active) return { blocked: false };
    const cmd = String(command || '').toLowerCase();
    if (RECORDING_AI_ALLOWED_COMMANDS.includes(cmd)) return { blocked: false };
    return {
      blocked: true,
      code: RECORDING_INPUT_BLOCKED,
      reason: `demo recording ${this.active.id} is active on tab ${this.active.tabId}; command "${cmd}" is blocked by the positive-allowlist write fence`,
      activeId: this.active.id,
      tabId: this.active.tabId,
      allowedCommands: [...RECORDING_AI_ALLOWED_COMMANDS],
    };
  }

  _ensureFieldKey(active, selector, meta = {}) {
    const existing = active.fields.get(selector);
    if (existing) {
      if (meta.sensitive === true) existing.sensitive = true;
      return existing;
    }
    const key = nextFieldKey(active);
    const entry = {
      key,
      selector,
      tag: sanitizePreview(meta.tag || '', 24),
      inputType: sanitizePreview(meta.inputType || meta.type || '', 24),
      sensitive: meta.sensitive === true || isSensitiveField(meta),
      manualBarrier: meta.sensitive === true || isSensitiveField(meta),
      valueLength: Math.max(0, Math.min(10000, Number(meta.valueLength) || 0)),
    };
    active.fields.set(selector, entry);
    return entry;
  }

  recordEvent(raw, { tabId = null, url = '' } = {}) {
    if (!this.active) return { ok: false, skipped: true, reason: 'no active demo recording' };
    const valid = validateDemoEvent(raw);
    if (!valid.ok) return { ok: false, skipped: true, reason: valid.reason };
    const active = this.active;
    const now = this.now();
    if (tabId !== null && Number(tabId) !== active.tabId) return { ok: false, skipped: true, reason: 'event is from a different tab' };
    if (url) {
      const o = originOfUrl(url);
      if (o && o !== active.origin) {
        return { ok: false, skipped: true, reason: 'cross-origin event skipped', code: 'EXT_ORIGIN_CHANGED' };
      }
    }
    const elapsed = now - active.startedAt;
    if (elapsed >= this.limits.hardCapMs || elapsed >= this.limits.maxDurationMs) {
      active.truncated = true;
      active.truncatedReason = 'max-duration';
      this._emit('hard-cap', { id: active.id, tabId: active.tabId, elapsedMs: elapsed });
      return { ok: false, skipped: true, reason: 'recording duration limit reached', code: 'EXT_RECORDING_LIMIT' };
    }
    if (active.events.length >= this.limits.maxEvents) {
      active.truncated = true;
      active.truncatedReason = 'max-events';
      return { ok: false, skipped: true, reason: 'max events reached', code: 'EXT_RECORDING_LIMIT' };
    }
    if (now - active.lastEventAt < this.limits.minIntervalMs) return { ok: false, skipped: true, reason: 'rate-limited-min-interval' };
    active.recentTimestamps = active.recentTimestamps.filter((t) => now - t < 1000);
    if (active.recentTimestamps.length >= this.limits.maxCommandsPerSecond) {
      active.truncated = true;
      active.truncatedReason = 'frequency-limit';
      return { ok: false, skipped: true, reason: 'max commands per second reached', code: 'EXT_RATE_LIMITED' };
    }
    const type = valid.type;
    const selector = valid.selector;
    const event = {
      at: elapsed,
      seq: ++active.sequence,
      type,
      selector,
      tag: sanitizePreview(raw.tag || '', 24),
      documentVersion: raw.documentVersion ? String(raw.documentVersion).slice(0, 160) : active.documentVersion,
    };
    if (type === 'click' || type === 'submit') {
      event.textPreview = sanitizePreview(raw.textPreview || raw.label || '');
      event.hrefSameOrigin = raw.hrefSameOrigin === true;
    } else if (type === 'input' || type === 'change' || type === 'select') {
      const meta = {
        tag: raw.tag,
        inputType: raw.inputType || raw.fieldType || raw.type,
        name: raw.name,
        id: raw.id,
        autocomplete: raw.autocomplete,
        label: raw.label,
        placeholder: raw.placeholder,
        ariaLabel: raw.ariaLabel,
        valueLength: raw.valueLength,
        sensitive: raw.sensitive === true,
      };
      const field = this._ensureFieldKey(active, selector, meta);
      if (field.sensitive) {
        event.sensitive = true;
        event.manualBarrier = true;
        event.fieldKey = field.key;
      } else {
        event.fieldKey = field.key;
        event.sensitive = false;
        event.manualBarrier = field.manualBarrier === true;
      }
      event.inputType = field.inputType;
      event.valueLength = field.valueLength;
      // 页面文本/输入值绝不落入录制文档；只保留中性字段键与长度，回放时由用户参数或人工停步提供。
      event.valueStored = false;
    } else if (type === 'key') {
      const key = sanitizePreview(raw.key || '', 24);
      event.key = key;
      event.modifiers = Array.isArray(raw.modifiers) ? raw.modifiers.map((m) => sanitizePreview(m, 12)).slice(0, 4) : [];
      event.textPreview = '';
    } else if (type === 'navigate') {
      const dest = originOfUrl(raw.url || '');
      if (!dest || dest !== active.origin) return { ok: false, skipped: true, reason: 'cross-origin navigation is not recorded' };
      event.url = String(raw.url).slice(0, 500);
    }
    event.params = redactSecrets({ selector: event.selector, fieldKey: event.fieldKey || null, type: event.type });
    active.events.push(event);
    active.lastEventAt = now;
    active.recentTimestamps.push(now);
    if (raw.documentVersion) active.documentVersion = String(raw.documentVersion).slice(0, 160);
    this._emit('event', { id: active.id, tabId: active.tabId, count: active.events.length, type });
    return { ok: true, index: active.events.length - 1, count: active.events.length, type, fieldKey: event.fieldKey || null };
  }

  buildWorkflowDraft(active = this.active) {
    if (!active) return null;
    const params = [];
    const seen = new Set();
    const steps = [];
    for (const ev of active.events) {
      let step = null;
      if (ev.type === 'click' || ev.type === 'submit') {
        step = { op: ev.type, selector: ev.selector, tag: ev.tag, textPreview: ev.textPreview || '', documentVersion: ev.documentVersion || active.documentVersion, sourceEventSeq: ev.seq };
      } else if (ev.type === 'input' || ev.type === 'change' || ev.type === 'select') {
        const field = active.fields.get(ev.selector) || { key: ev.fieldKey || 'field_1', sensitive: ev.sensitive === true, manualBarrier: ev.manualBarrier === true, inputType: ev.inputType || '' };
        if (!seen.has(field.key)) {
          seen.add(field.key);
          params.push({ key: field.key, selector: field.selector, inputType: field.inputType || '', sensitive: field.sensitive === true, manualBarrier: field.manualBarrier === true || field.sensitive === true, valueLength: field.valueLength || 0 });
        }
        step = {
          op: ev.type === 'select' ? 'select' : 'input',
          selector: ev.selector,
          fieldKey: field.key,
          parameter: `{{${field.key}}}`,
          sensitive: field.sensitive === true,
          manualBarrier: field.sensitive === true || field.manualBarrier === true,
          inputType: field.inputType || '',
          documentVersion: ev.documentVersion || active.documentVersion,
          sourceEventSeq: ev.seq,
        };
      } else if (ev.type === 'key') {
        step = { op: 'key', key: ev.key || '', modifiers: ev.modifiers || [], selector: ev.selector, documentVersion: ev.documentVersion || active.documentVersion, sourceEventSeq: ev.seq };
      } else if (ev.type === 'navigate') {
        step = { op: 'navigate', url: ev.url, sameOrigin: true, documentVersion: ev.documentVersion || active.documentVersion, sourceEventSeq: ev.seq };
      }
      if (step) steps.push(step);
      if (steps.length >= this.limits.maxWorkflowSteps) break;
    }
    return {
      version: 1,
      kind: 'xingxian-extension-demo-workflow',
      id: `wf-${active.id}`,
      recordingId: active.id,
      origin: active.origin,
      title: active.title,
      createdAt: this.now(),
      eventCount: active.events.length,
      steps: steps.slice(0, this.limits.maxWorkflowSteps),
      params,
      truncated: active.truncated === true || steps.length > this.limits.maxWorkflowSteps,
      zeroDynamicJs: true,
      manualBarrierRequired: params.some((p) => p.manualBarrier === true),
    };
  }

  stop({ save = true, reason = 'manual', revokeFirst = false } = {}) {
    if (!this.active) return { ok: false, code: 'EXT_NOT_RECORDING', error: 'no active demo recording' };
    const a = this.active;
    if (revokeFirst) this.revokeRecordAccess(a.tabId, `stop:${reason}`);
    const durationMs = this.now() - a.startedAt;
    const workflow = this.buildWorkflowDraft(a);
    const doc = {
      id: a.id,
      kind: 'demo',
      version: 1,
      tabId: a.tabId,
      origin: a.origin,
      title: a.title,
      startedAt: a.startedAt,
      durationMs,
      documentVersion: a.documentVersion,
      events: a.events.map((e) => ({ ...e, params: e.params ? { ...e.params } : undefined })),
      workflow,
      truncated: a.truncated,
      truncatedReason: a.truncatedReason,
      stopReason: String(reason || 'manual'),
      savedAt: this.now(),
    };
    this.active = null;
    if (save) {
      this.documents.set(doc.id, doc);
      this.lastSavedId = doc.id;
    }
    this._emit('stopped', { id: doc.id, tabId: doc.tabId, stopReason: doc.stopReason, events: doc.events.length, revokeFirst });
    return { ok: true, recording: doc, workflow, count: doc.events.length, truncated: doc.truncated, reason: doc.stopReason, consentRevoked: revokeFirst };
  }

  // 跨域/关页/取消/断连：先撤权，再停录（顺序固定，任何一步失败都保持撤权结果）。
  teardown(tabId, reason = 'teardown') {
    const id = Number(tabId);
    const targetConsent = this.consents.get(id);
    const activeMatches = Boolean(this.active && this.active.tabId === id);
    if (!targetConsent && !activeMatches) return { ok: true, stopped: false, consentRevoked: false, reason: 'nothing-to-teardown' };
    this.revokeRecordAccess(id, `teardown:${reason}`);
    let stopped = null;
    if (activeMatches) stopped = this.stop({ save: true, reason, revokeFirst: false });
    return { ...(stopped || {}), ok: true, stopped: Boolean(stopped && stopped.ok), consentRevoked: true, reason };
  }

  // 15 分钟硬上限巡检（录制标签豁免 60 秒空闲断连，但不能超过 15 分钟硬上限）。
  checkHardLimit() {
    if (!this.active) return { ok: true, stopped: false, reason: 'no-active-demo-recording' };
    const elapsed = this.now() - this.active.startedAt;
    if (elapsed < this.limits.hardCapMs) return { ok: true, stopped: false, elapsedMs: elapsed, hardCapMs: this.limits.hardCapMs };
    const tabId = this.active.tabId;
    this.revokeRecordAccess(tabId, 'hard-cap');
    const stopped = this.stop({ save: true, reason: 'hard-cap' });
    return { ok: true, stopped: true, elapsedMs: elapsed, hardCapMs: this.limits.hardCapMs, ...stopped };
  }

  get(id) {
    const doc = this.documents.get(String(id));
    if (!doc) return null;
    return { ...doc, events: doc.events.map((e) => ({ ...e })), workflow: doc.workflow ? { ...doc.workflow, steps: doc.workflow.steps.map((s) => ({ ...s })), params: doc.workflow.params.map((p) => ({ ...p })) } : null };
  }

  list() {
    return [...this.documents.values()].map((d) => ({
      id: d.id,
      kind: d.kind || 'demo',
      origin: d.origin,
      title: d.title,
      eventCount: d.events.length,
      stepCount: Array.isArray(d.workflow?.steps) ? d.workflow.steps.length : 0,
      durationMs: d.durationMs,
      truncated: d.truncated,
      manualBarrierRequired: d.workflow?.manualBarrierRequired === true,
      savedAt: d.savedAt,
    }));
  }

  remove(id) {
    return this.documents.delete(String(id));
  }

  importDocument(doc) {
    if (!doc || typeof doc !== 'object' || !Array.isArray(doc.events)) return { ok: false, error: 'invalid demo recording document' };
    const id = String(doc.id || `ext-demo-import-${this.documents.size + 1}`);
    const copy = {
      id,
      kind: 'demo',
      version: 1,
      tabId: doc.tabId === null || doc.tabId === undefined ? null : Number(doc.tabId),
      origin: String(doc.origin || ''),
      title: String(doc.title || '').slice(0, 200),
      startedAt: Number(doc.startedAt) || 0,
      durationMs: Number(doc.durationMs) || 0,
      documentVersion: String(doc.documentVersion || ''),
      events: doc.events.filter((e) => e && typeof e === 'object').slice(0, this.limits.maxEvents).map((e) => ({ ...e })),
      workflow: doc.workflow && typeof doc.workflow === 'object' ? doc.workflow : null,
      truncated: doc.truncated === true,
      truncatedReason: String(doc.truncatedReason || ''),
      stopReason: String(doc.stopReason || 'imported'),
      savedAt: Number(doc.savedAt) || this.now(),
    };
    this.documents.set(id, copy);
    return { ok: true, id };
  }

  applyLimits(policyDoc = {}) {
    if (!policyDoc || typeof policyDoc !== 'object' || this.active) return false;
    if (Number(policyDoc.maxRecordingEvents) > 0) this.limits.maxEvents = Math.max(50, Math.min(10000, Number(policyDoc.maxRecordingEvents)));
    if (Number(policyDoc.maxRecordingDurationMs) > 0) this.limits.maxDurationMs = Math.min(DEMO_RECORDING_LIMITS.hardCapMs, Math.max(1000, Number(policyDoc.maxRecordingDurationMs)));
    if (Number(policyDoc.maxCommandsPerSecond) > 0) this.limits.maxCommandsPerSecond = Math.max(1, Math.min(500, Number(policyDoc.maxCommandsPerSecond)));
    return true;
  }
}

export function summarizeDemoStatus(controller) {
  const st = controller.status();
  const consents = controller.listConsents();
  return {
    ...st,
    consentTabs: consents.map((c) => ({ tabId: c.tabId, origin: c.origin, allowedAt: c.allowedAt })),
    writeFence: st.active ? { mode: 'positive-allowlist', code: RECORDING_INPUT_BLOCKED, allowedCommands: [...RECORDING_AI_ALLOWED_COMMANDS] } : null,
  };
}