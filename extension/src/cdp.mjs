// 星弦浏览器扩展 · chrome.debugger 逐标签页 CDP 引擎
import { fencePageText } from './fence.mjs';
import { parseOrigin } from './protocol.mjs';

export const DEBUGGER_PROTOCOL_VERSION = '1.3';

export function normalizeAxNodes(axNodes, { maxNodes = 200 } = {}) {
  const limit = Math.max(1, Math.min(1000, Number(maxNodes) || 200));
  const out = [];
  for (const raw of Array.isArray(axNodes) ? axNodes : []) {
    if (!raw || raw.ignored === true) continue;
    const role = String(raw.role?.value ?? '');
    const name = String(raw.name?.value ?? '').trim();
    if (!role && !name) continue;
    const props = {};
    for (const p of Array.isArray(raw.properties) ? raw.properties : []) {
      if (p?.name) props[p.name] = p.value?.value;
    }
    const backendDOMNodeId = raw.backendDOMNodeId ?? null;
    out.push({ nodeId: raw.nodeId ?? null, role, name: name.slice(0, 300), value: raw.value?.value != null ? String(raw.value.value).slice(0, 300) : undefined, backendDOMNodeId, focusable: props.focusable === true, disabled: props.disabled === true, expanded: props.expanded, selected: props.selected });
    if (out.length >= limit) break;
  }
  return out;
}

export function summarizeTabs(tabs) {
  return (Array.isArray(tabs) ? tabs : []).map((t) => ({
    tabId: t.id,
    windowId: t.windowId,
    active: t.active === true,
    pinned: t.pinned === true,
    groupId: t.groupId ?? -1,
    title: String(t.title ?? '').slice(0, 200),
    url: String(t.url ?? '').slice(0, 1000),
    status: t.status || '',
    origin: (() => { const i = parseOrigin(t.url); return i ? i.origin : null; })(),
  }));
}

export class ChromeDebuggerEngine {
  constructor({ chromeApi, policy, now = () => Date.now(), onEvent = null, writeFence = null } = {}) {
    if (!chromeApi?.debugger) throw new Error('ChromeDebuggerEngine requires chrome.debugger API');
    this.chrome = chromeApi;
    this.policy = policy;
    this.now = now;
    this.writeFence = typeof writeFence === 'function' ? writeFence : null;
    this.onEventCallback = onEvent;
    this.attached = new Map(); // tabId -> {origin, attachedAt, target}
    this.commandCount = 0;
    this.lastError = null;
  }

  _tabKey(tabId) {
    if (tabId && typeof tabId === 'object') return Number(tabId.tabId ?? tabId.id);
    return Number(tabId);
  }

  setWriteFence(fn) {
    this.writeFence = typeof fn === 'function' ? fn : null;
  }

  _fenceBlock(tabId) {
    if (typeof this.writeFence !== 'function') return null;
    try {
      const res = this.writeFence(Number(tabId));
      if (res && res.blocked) {
        return { ok: false, error: { code: res.code || 'RECORDING_INPUT_BLOCKED', message: res.reason || 'blocked by recording write fence', rule: 'recording-write-fence' } };
      }
    } catch { /* 围栏查询异常按未拦截处理由 policy 兜底 */ }
    return null;
  }

  async getTab(tabId) {
    const key = this._tabKey(tabId);
    const tabs = await this.chrome.tabs.query({});
    return tabs.find((t) => Number(t.id) === key) || null;
  }

  async listTabs() {
    const tabs = await this.chrome.tabs.query({});
    return summarizeTabs(tabs);
  }

  async attach(tabId) {
    const key = this._tabKey(tabId);
    const fence = this._fenceBlock(key);
    if (fence) return fence;
    if (this.attached.has(key)) return { ok: true, alreadyAttached: true, tabId: key, origin: this.attached.get(key).origin };
    const tab = await this.getTab(key);
    if (!tab) return { ok: false, error: { code: 'EXT_TAB_NOT_FOUND', message: `tab not found: ${key}` } };
    const url = String(tab.url ?? '');
    const verdict = this.policy.evaluateAttach(url, { tabId: key });
    if (!verdict.allowed) return { ok: false, error: { code: verdict.code || 'EXT_POLICY_DENIED', message: verdict.reason, rule: verdict.rule, origin: verdict.origin, hint: verdict.hint } };
    try {
      await this.chrome.debugger.attach({ tabId: key }, DEBUGGER_PROTOCOL_VERSION);
    } catch (error) {
      this.lastError = String(error?.message ?? error);
      return { ok: false, error: { code: 'EXT_ATTACH_FAILED', message: `debugger.attach failed: ${this.lastError}` } };
    }
    const target = { tabId: key };
    this.attached.set(key, { origin: verdict.origin, attachedAt: this.now(), url, target });
    this.policy.onAttached(key, verdict.origin);
    for (const method of ['Page.enable', 'Runtime.enable', 'DOM.enable']) {
      try { await this.chrome.debugger.sendCommand(target, method, {}); } catch { /* some pages may not support Domain enable */ }
    }
    return { ok: true, tabId: key, origin: verdict.origin, rule: verdict.rule, title: tab.title || '' };
  }

  async detach(tabId, { reason = 'manual' } = {}) {
    const key = this._tabKey(tabId);
    if (!this.attached.has(key)) return { ok: true, attached: false, tabId: key };
    try { await this.chrome.debugger.detach({ tabId: key }); } catch (error) { /* target may already be gone */ this.lastError = String(error?.message ?? error); }
    this.attached.delete(key);
    this.policy.onDetached(key);
    return { ok: true, tabId: key, detached: true, reason };
  }

  async detachAll(reason = 'detach-all') {
    const ids = [...this.attached.keys()];
    const out = [];
    for (const id of ids) out.push(await this.detach(id, { reason }));
    return { ok: true, detached: out.length, tabs: ids };
  }

  onDetachEvent(source, reason) {
    const key = Number(source?.tabId);
    if (!this.attached.has(key)) return false;
    this.attached.delete(key);
    this.policy.onDetached(key);
    return true;
  }

  handleEvent(source, method, params) {
    const key = Number(source?.tabId);
    const known = this.attached.has(key);
    if (known) this.policy.touchTab(key);
    if (typeof this.onEventCallback === 'function') {
      try { this.onEventCallback({ tabId: key, known, method, params }); } catch { /* callback errors ignored */ }
    }
  }

  async sendRaw(tabId, method, params = {}) {
    const key = this._tabKey(tabId);
    const fence = this._fenceBlock(key);
    if (fence) return fence;
    if (!this.attached.has(key)) return { ok: false, error: { code: 'EXT_NOT_ATTACHED', message: `tab ${key} is not attached` } };
    const tab = await this.getTab(key);
    const currentUrl = tab ? String(tab.url ?? '') : null;
    const verdict = this.policy.evaluateCommand(key, method, currentUrl, params);
    if (!verdict.ok) return { ok: false, error: { code: verdict.code || 'EXT_POLICY_DENIED', message: verdict.reason, rule: verdict.rule } };
    this.policy.touchTab(key);
    const target = { tabId: key };
    try {
      const out = await this.chrome.debugger.sendCommand(target, method, params && typeof params === 'object' ? params : {});
      this.commandCount++;
      const entry = this.attached.get(key);
      if (entry) entry.lastCommandAt = this.now();
      return { ok: true, result: out };
    } catch (error) {
      this.lastError = String(error?.message ?? error);
      return { ok: false, error: { code: 'EXT_CDP_ERROR', message: this.lastError } };
    }
  }

  async action(tabId, action, params = {}) {
    const key = this._tabKey(tabId);
    const op = String(action || '').toLowerCase();
    if (op === 'navigate') {
      const dest = parseOrigin(params.url);
      if (!dest) return { ok: false, error: { code: 'EXT_INVALID_URL', message: 'invalid navigate URL' } };
      const res = await this.sendRaw(key, 'Page.navigate', { url: String(params.url) });
      return res.ok ? { ok: true, action: 'navigate', url: params.url, frameId: res.result?.frameId ?? null } : res;
    }
    if (op === 'reload') {
      const res = await this.sendRaw(key, 'Page.reload', { ignoreCache: params.ignoreCache === true });
      return res.ok ? { ok: true, action: 'reload' } : res;
    }
    if (op === 'evaluate' || op === 'eval') {
      const res = await this.sendRaw(key, 'Runtime.evaluate', { expression: String(params.expression ?? ''), returnByValue: params.returnByValue !== false, awaitPromise: params.awaitPromise !== false });
      if (!res.ok) return res;
      const ex = res.result?.exceptionDetails;
      if (ex) return { ok: false, error: { code: 'EXT_EVAL_ERROR', message: String(ex.text || ex.exception?.description || 'evaluation failed').slice(0, 500) } };
      return { ok: true, action: 'evaluate', value: res.result?.result?.value, type: res.result?.result?.type };
    }
    if (op === 'screenshot') {
      const res = await this.sendRaw(key, 'Page.captureScreenshot', { format: params.format === 'jpeg' ? 'jpeg' : 'png', captureBeyondViewport: params.fullPage === true });
      if (!res.ok) return res;
      const b64 = res.result?.data;
      const pad = b64 ? (b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0) : 0;
      return { ok: true, action: 'screenshot', format: params.format === 'jpeg' ? 'jpeg' : 'png', base64: b64, bytes: b64 ? Math.floor(b64.length * 3 / 4) - pad : 0 };
    }
    if (op === 'snapshot' || op === 'ax') {
      const res = await this.sendRaw(key, 'Accessibility.getFullAXTree', {});
      if (!res.ok) return res;
      const nodes = normalizeAxNodes(res.result?.nodes, { maxNodes: params.maxNodes });
      return { ok: true, action: 'snapshot', nodes, count: nodes.length };
    }
    if (op === 'frames') {
      const res = await this.sendRaw(key, 'Page.getFrameTree', {});
      return res.ok ? { ok: true, action: 'frames', tree: res.result?.frameTree ?? null } : res;
    }
    if (op === 'click') {
      const x = Number(params.x ?? 0);
      const y = Number(params.y ?? 0);
      if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0) return { ok: false, error: { code: 'EXT_INVALID_ARGUMENTS', message: 'click requires non-negative x/y' } };
      const button = params.button === 'right' ? 'right' : params.button === 'middle' ? 'middle' : 'left';
      const down = await this.sendRaw(key, 'Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button, clickCount: 1 });
      if (!down.ok) return down;
      const up = await this.sendRaw(key, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button, clickCount: 1 });
      return up.ok ? { ok: true, action: 'click', x, y, button } : up;
    }
    if (op === 'type') {
      const res = await this.sendRaw(key, 'Input.insertText', { text: String(params.text ?? '') });
      return res.ok ? { ok: true, action: 'type', length: String(params.text ?? '').length } : res;
    }
    if (op === 'key') {
      const keyName = String(params.key || '');
      if (!keyName) return { ok: false, error: { code: 'EXT_INVALID_ARGUMENTS', message: 'key action requires key' } };
      const res = await this.sendRaw(key, 'Input.dispatchKeyEvent', { type: 'keyDown', key: keyName, code: params.code || keyName, windowsVirtualKeyCode: Number(params.virtualKeyCode) || 0 });
      if (!res.ok) return res;
      await this.sendRaw(key, 'Input.dispatchKeyEvent', { type: 'keyUp', key: keyName, code: params.code || keyName, windowsVirtualKeyCode: Number(params.virtualKeyCode) || 0 });
      return { ok: true, action: 'key', key: keyName };
    }
    if (op === 'read_text' || op === 'text') {
      const res = await this.sendRaw(key, 'Runtime.evaluate', { expression: 'document.body ? document.body.innerText : ""', returnByValue: true, awaitPromise: false });
      if (!res.ok) return res;
      const tab = await this.getTab(key);
      return { ok: true, action: 'read_text', fenced: fencePageText(res.result?.result?.value ?? '', { url: tab?.url || '', title: tab?.title || '' }), untrusted: true };
    }
    if (op === 'cookies') {
      const res = await this.sendRaw(key, 'Network.getCookies', {});
      if (!res.ok) return res;
      return { ok: true, action: 'cookies', count: Array.isArray(res.result?.cookies) ? res.result.cookies.length : 0, cookies: (res.result?.cookies ?? []).map((c) => ({ name: c.name, domain: c.domain, path: c.path, secure: c.secure === true, httpOnly: c.httpOnly === true, session: c.session === true })) };
    }
    return { ok: false, error: { code: 'EXT_UNKNOWN_ACTION', message: `unknown debugger action: ${op}` } };
  }

  status() {
    return {
      attached: [...this.attached.entries()].map(([tabId, e]) => ({ tabId, origin: e.origin, attachedAt: e.attachedAt, lastCommandAt: e.lastCommandAt ?? null })),
      attachedCount: this.attached.size,
      commandCount: this.commandCount,
      lastError: this.lastError,
      policy: this.policy.summary(),
    };
  }
}