// 星弦浏览器扩展 · 调试正向白名单与每标签页状态机
import { normalizeDomainPattern, patternMatches, parseOrigin, originOfUrl } from './protocol.mjs';

export const DEFAULT_POLICY = Object.freeze({
  version: 1,
  defaultAction: 'deny',
  allowAllOrigins: false,
  allowLoopback: true,
  allowFileUrls: false,
  allowedOrigins: [],
  deniedOrigins: [],
  maxRecordingEvents: 2000,
  maxRecordingDurationMs: 300000,
  maxCommandsPerSecond: 40,
  idleDisconnectMs: 180000,
});

// 仅允许页面级/输入级 CDP 方法；浏览器级、系统级、跨目标方法一律拒绝。
export const ALLOWED_CDP_METHODS = Object.freeze([
  'Page.enable', 'Page.disable', 'Page.navigate', 'Page.reload', 'Page.getNavigationHistory',
  'Page.getLayoutMetrics', 'Page.getFrameTree', 'Page.captureScreenshot', 'Page.bringToFront',
  'Page.addScriptToEvaluateOnNewDocument', 'Page.removeScriptToEvaluateOnNewDocument',
  'Runtime.enable', 'Runtime.disable', 'Runtime.evaluate', 'Runtime.callFunctionOn', 'Runtime.getProperties',
  'DOM.enable', 'DOM.disable', 'DOM.getDocument', 'DOM.querySelector', 'DOM.querySelectorAll',
  'DOM.describeNode', 'DOM.getBoxModel', 'DOM.getOuterHTML', 'DOM.focus', 'DOM.scrollIntoViewIfNeeded',
  'Accessibility.enable', 'Accessibility.disable', 'Accessibility.getFullAXTree',
  'Input.dispatchMouseEvent', 'Input.dispatchKeyEvent', 'Input.insertText', 'Input.setIgnoreInputEvents',
  'Network.enable', 'Network.disable', 'Network.getCookies', 'Network.getAllCookies', 'Network.setCookie', 'Network.deleteCookies',
  'Emulation.setDeviceMetricsOverride', 'Emulation.clearDeviceMetricsOverride',
  'CSS.enable', 'CSS.disable', 'CSS.getComputedStyleForNode', 'CSS.getMatchedStylesForNode',
]);
const ALLOWED_CDP_SET = new Set(ALLOWED_CDP_METHODS);
const DENIED_CDP_PREFIXES = Object.freeze(['Browser.', 'SystemInfo.', 'Target.', 'Tethering.', 'Memory.', 'Security.', 'ServiceWorker.', 'Storage.', 'WebAudio.', 'WebAuthn.', 'Fetch.']);
export const FORBIDDEN_ORIGIN_METHOD_RULES = Object.freeze({
  'Runtime.evaluate': { requireExpression: true },
});

export function isCdpMethodAllowed(method) {
  const m = String(method ?? '');
  if (!m) return { ok: false, reason: 'CDP method is empty' };
  for (const prefix of DENIED_CDP_PREFIXES) {
    if (m.startsWith(prefix)) return { ok: false, reason: `CDP method denied by policy: ${m}` };
  }
  if (!ALLOWED_CDP_SET.has(m)) return { ok: false, reason: `CDP method not in positive allowlist: ${m}` };
  return { ok: true };
}

export function validateDebugPolicy(doc) {
  const input = doc && typeof doc === 'object' ? doc : {};
  const merged = { ...DEFAULT_POLICY, ...input };
  const allowed = [];
  for (const raw of Array.isArray(merged.allowedOrigins) ? merged.allowedOrigins : []) {
    const p = normalizeDomainPattern(raw);
    if (p && !p.allowAll) allowed.push(raw);
  }
  const denied = [];
  for (const raw of Array.isArray(merged.deniedOrigins) ? merged.deniedOrigins : []) {
    const p = normalizeDomainPattern(raw);
    if (p) denied.push(raw);
  }
  const allowAllOrigins = merged.allowAllOrigins === true && input.explicitAllowAll === true;
  return {
    version: 1,
    defaultAction: 'deny',
    allowAllOrigins,
    allowLoopback: merged.allowLoopback !== false,
    allowFileUrls: merged.allowFileUrls === true,
    allowedOrigins: allowed.slice(0, 500),
    deniedOrigins: denied.slice(0, 500),
    maxRecordingEvents: Math.max(50, Math.min(10000, Number(merged.maxRecordingEvents) || DEFAULT_POLICY.maxRecordingEvents)),
    maxRecordingDurationMs: Math.max(1000, Math.min(3600000, Number(merged.maxRecordingDurationMs) || DEFAULT_POLICY.maxRecordingDurationMs)),
    maxCommandsPerSecond: Math.max(1, Math.min(500, Number(merged.maxCommandsPerSecond) || DEFAULT_POLICY.maxCommandsPerSecond)),
    idleDisconnectMs: Math.max(5000, Math.min(3600000, Number(merged.idleDisconnectMs) || DEFAULT_POLICY.idleDisconnectMs)),
  };
}

export class DebugPolicy {
  constructor({ doc = null, grants = [], now = () => Date.now() } = {}) {
    this.now = now;
    this.policy = validateDebugPolicy(doc);
    this.grants = new Map(); // origin -> {origin, addedAt, source, tabId}
    for (const g of Array.isArray(grants) ? grants : []) this.grant(g.origin, { addedAt: g.addedAt, source: g.source || 'restore', tabId: g.tabId ?? null, silent: true });
    this.tabState = new Map(); // tabId -> {origin, attachedAt, lastActivityAt, paused, authorizedBy}
    this.stopped = false;
    this.stoppedReason = '';
  }

  applyPolicy(doc) {
    this.policy = validateDebugPolicy(doc);
    return this.snapshotPolicy();
  }

  snapshotPolicy() {
    return { ...this.policy, allowedOrigins: [...this.policy.allowedOrigins], deniedOrigins: [...this.policy.deniedOrigins], grants: this.listGrants() };
  }

  listGrants() {
    return [...this.grants.values()].map((g) => ({ ...g })).sort((a, b) => a.addedAt - b.addedAt);
  }

  grant(rawOrigin, { tabId = null, source = 'user', addedAt = this.now(), silent = false } = {}) {
    const info = parseOrigin(rawOrigin);
    if (!info) throw new Error(`invalid origin: ${rawOrigin}`);
    if (info.file && !this.policy.allowFileUrls) throw new Error('file:// origin requires allowFileUrls in debug policy');
    if (info.protocol !== 'http:' && info.protocol !== 'https:' && !info.file) throw new Error(`unsupported origin scheme: ${info.protocol}`);
    const existing = this.grants.get(info.origin);
    if (existing) {
      existing.lastSeenAt = silent ? existing.lastSeenAt : this.now();
      return { ...existing };
    }
    const grant = { origin: info.origin, addedAt, source, tabId: tabId === null ? null : Number(tabId), lastSeenAt: addedAt };
    this.grants.set(info.origin, grant);
    return { ...grant };
  }

  revoke(rawOrigin) {
    const info = parseOrigin(rawOrigin);
    if (!info) return false;
    return this.grants.delete(info.origin);
  }

  isDeniedByPolicy(info) {
    for (const raw of this.policy.deniedOrigins) {
      const p = normalizeDomainPattern(raw);
      if (p && patternMatches(p, info)) return true;
    }
    return false;
  }

  matchWhitelist(info) {
    if (this.policy.allowAllOrigins) return { matched: true, rule: 'allow-all-explicit' };
    for (const raw of this.policy.allowedOrigins) {
      const p = normalizeDomainPattern(raw);
      if (p && patternMatches(p, info)) return { matched: true, rule: `policy:${raw}` };
    }
    if (info.loopback && this.policy.allowLoopback) return { matched: true, rule: 'loopback' };
    return { matched: false, rule: '' };
  }

  evaluateAttach(url, { tabId = null } = {}) {
    if (this.stopped) return { allowed: false, code: 'EXT_STOPPED', reason: `extension debugging is stopped: ${this.stoppedReason || 'user stop'}`, rule: 'stopped' };
    const info = parseOrigin(url);
    if (!info) return { allowed: false, code: 'EXT_INVALID_URL', reason: 'tab has no debuggable http/https URL', rule: 'invalid-url' };
    if (info.file) {
      if (!this.policy.allowFileUrls) return { allowed: false, code: 'EXT_POLICY_DENIED', reason: 'file:// URLs are not enabled in debug policy', rule: 'file-url' };
    } else if (info.protocol !== 'http:' && info.protocol !== 'https:') {
      return { allowed: false, code: 'EXT_UNSUPPORTED_SCHEME', reason: `unsupported URL scheme: ${info.protocol}`, rule: 'scheme' };
    }
    if (this.isDeniedByPolicy(info)) return { allowed: false, code: 'EXT_POLICY_DENIED', reason: `origin explicitly denied: ${info.origin}`, rule: 'denied-origin' };
    if (info.file) return { allowed: true, origin: 'file://', rule: 'file-url-allowed' };
    const wl = this.matchWhitelist(info);
    if (!wl.matched) {
      const grant = this.grants.get(info.origin);
      if (!grant) {
        return {
          allowed: false,
          code: 'EXT_ORIGIN_NOT_AUTHORIZED',
          reason: `origin is not in positive whitelist: ${info.origin}`,
          rule: 'positive-whitelist',
          origin: info.origin,
          hint: '用户在扩展 popup 或侧栏对当前站点授权，或在 debug-policy.json 的 allowedOrigins 中加入该站点',
        };
      }
      return { allowed: true, origin: info.origin, rule: `grant:${grant.source}`, grant };
    }
    return { allowed: true, origin: info.origin, rule: wl.rule };
  }

  onAttached(tabId, origin) {
    this.tabState.set(Number(tabId), { origin, attachedAt: this.now(), lastActivityAt: this.now(), paused: false, authorizedBy: 'policy' });
  }

  touchTab(tabId) {
    const st = this.tabState.get(Number(tabId));
    if (st) st.lastActivityAt = this.now();
  }

  getTab(tabId) {
    return this.tabState.get(Number(tabId)) || null;
  }

  onDetached(tabId) {
    this.tabState.delete(Number(tabId));
  }

  pause(tabId) {
    const st = this.tabState.get(Number(tabId));
    if (!st) return { ok: false, error: 'tab is not attached' };
    st.paused = true;
    st.pausedAt = this.now();
    return { ok: true, tabId: Number(tabId), paused: true };
  }

  resume(tabId) {
    const st = this.tabState.get(Number(tabId));
    if (!st) return { ok: false, error: 'tab is not attached' };
    st.paused = false;
    st.pausedAt = null;
    st.lastActivityAt = this.now();
    return { ok: true, tabId: Number(tabId), paused: false };
  }

  stop(reason = 'user stop') {
    this.stopped = true;
    this.stoppedReason = reason;
    for (const st of this.tabState.values()) { st.paused = true; st.pausedAt = this.now(); }
    return { ok: true, stopped: true, reason: this.stoppedReason };
  }

  restart() {
    const wasStopped = this.stopped;
    this.stopped = false;
    this.stoppedReason = '';
    return { ok: true, restarted: wasStopped };
  }

  evaluateCommand(tabId, method, url = null, params = {}) {
    if (this.stopped) return { ok: false, code: 'EXT_STOPPED', reason: 'extension debugging is stopped' };
    const st = this.tabState.get(Number(tabId));
    if (!st) return { ok: false, code: 'EXT_NOT_ATTACHED', reason: 'tab is not attached' };
    if (st.paused) return { ok: false, code: 'EXT_PAUSED', reason: 'tab debugging is paused' };
    if (url) {
      const info = parseOrigin(url);
      if (!info || info.origin !== st.origin) {
        return { ok: false, code: 'EXT_ORIGIN_CHANGED', reason: `tab navigated to a different origin (${info ? info.origin : 'unknown'}); same-origin authorization does not carry over`, rule: 'same-origin' };
      }
    }
    const allowed = isCdpMethodAllowed(method);
    if (!allowed.ok) return { ok: false, code: 'EXT_POLICY_DENIED', reason: allowed.reason, rule: 'cdp-method' };
    if (method === 'Runtime.evaluate' && String(params?.expression ?? '').trim() === '') {
      return { ok: false, code: 'EXT_INVALID_ARGUMENTS', reason: 'Runtime.evaluate requires a non-empty expression' };
    }
    if (method === 'Page.navigate') {
      const dest = parseOrigin(params?.url);
      if (!dest || dest.origin !== st.origin) {
        return { ok: false, code: 'EXT_ORIGIN_NOT_AUTHORIZED', reason: `navigate target is not same-origin (${dest ? dest.origin : 'invalid'})`, rule: 'same-origin' };
      }
    }
    return { ok: true };
  }

  idleTabs() {
    const cutoff = this.now() - this.policy.idleDisconnectMs;
    const out = [];
    for (const [tabId, st] of this.tabState.entries()) {
      if (!st.paused && st.lastActivityAt <= cutoff) out.push(tabId);
    }
    return out;
  }

  summary() {
    return {
      policy: this.snapshotPolicy(),
      stopped: this.stopped,
      stoppedReason: this.stoppedReason,
      attachedTabs: [...this.tabState.entries()].map(([tabId, st]) => ({ tabId, ...st })),
    };
  }
}