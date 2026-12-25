// 星弦 · WebDriver BiDi 轻量客户端（用于 Firefox 等支持 BiDi 的浏览器）
// 协议按 W3C WebDriver BiDi 的 JSON 消息帧最小实现：session.new / browsingContext.getTree / browsingContext.navigate / script.evaluate / session.end。
// 设计为可注入 WebSocket 实现以便单测；连接/命令都有超时，错误包含 remote error code。

import { ERROR_CODES, XxError } from '../errors.mjs';

export class BidiClient {
  constructor({ url, WebSocketImpl = globalThis.WebSocket, timeoutMs = 10_000, clientCapabilities = {} } = {}) {
    if (!url) throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, 'BiDi url is required');
    if (typeof WebSocketImpl !== 'function') throw new XxError(ERROR_CODES.BROWSER_UNAVAILABLE, 'WebSocket implementation unavailable');
    this.url = url;
    this.WebSocketImpl = WebSocketImpl;
    this.timeoutMs = timeoutMs;
    this.clientCapabilities = clientCapabilities;
    this.ws = null;
    this.nextId = 0;
    this.pending = new Map();
    this.closed = false;
    this.events = [];
    this.session = null;
  }

  connect() {
    if (this.ws) return Promise.resolve(this);
    if (this.closed) return Promise.reject(new XxError(ERROR_CODES.BROWSER_NOT_ATTACHED, 'BiDi client closed'));
    return new Promise((resolve, reject) => {
      let settled = false;
      let ws;
      try { ws = new this.WebSocketImpl(this.url); } catch (error) { reject(new XxError(ERROR_CODES.BROWSER_ERROR, `BiDi connect failed: ${error.message}`)); return; }
      this.ws = ws;
      const timer = setTimeout(() => { if (!settled) { settled = true; try { ws.close(); } catch { /* ignore */ } this.ws = null; reject(new XxError(ERROR_CODES.BROWSER_TIMEOUT, `BiDi open timeout (${this.url})`)); } }, this.timeoutMs);
      const onOpen = () => { if (settled) return; settled = true; clearTimeout(timer); resolve(this); };
      const onError = (ev) => { if (settled) return; settled = true; clearTimeout(timer); this.ws = null; try { ws.close(); } catch { /* ignore */ } reject(new XxError(ERROR_CODES.BROWSER_ERROR, `BiDi websocket error: ${ev?.message || 'connect failed'}`)); };
      const onClose = (ev) => {
        const wasSettled = settled;
        settled = true;
        clearTimeout(timer);
        this.ws = null;
        const err = new XxError(ERROR_CODES.BROWSER_NOT_ATTACHED, `BiDi closed (code=${ev?.code ?? '?'})`);
        for (const [, p] of this.pending) { clearTimeout(p.timer); p.reject(err); }
        this.pending.clear();
        if (!wasSettled) reject(err);
      };
      const onMessage = (ev) => this._onMessage(typeof ev?.data === 'string' ? ev.data : Buffer.from(ev?.data ?? '').toString('utf8'));
      if (typeof ws.addEventListener === 'function') {
        ws.addEventListener('open', onOpen); ws.addEventListener('error', onError); ws.addEventListener('close', onClose); ws.addEventListener('message', onMessage);
      } else {
        ws.onopen = onOpen; ws.onerror = onError; ws.onclose = onClose; ws.onmessage = onMessage;
      }
    });
  }

  _onMessage(text) {
    let msg;
    try { msg = JSON.parse(text); } catch { return; }
    if (msg.id != null && this.pending.has(msg.id)) {
      const p = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.type === 'error') {
        p.reject(new XxError(ERROR_CODES.BROWSER_ERROR, `BiDi ${p.method} failed: ${msg.error} ${msg.message || ''}`.trim(), { details: { error: msg.error } }));
      } else p.resolve(msg.result ?? {});
      return;
    }
    if (msg.type === 'event') {
      this.events.push({ method: msg.method, params: msg.params ?? {}, at: Date.now() });
      if (this.events.length > 100) this.events.shift();
    }
  }

  send(method, params = {}, { timeoutMs = this.timeoutMs } = {}) {
    if (!this.ws || this.closed) return Promise.reject(new XxError(ERROR_CODES.BROWSER_NOT_ATTACHED, 'BiDi is not connected'));
    return new Promise((resolve, reject) => {
      const id = ++this.nextId;
      const timer = setTimeout(() => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        reject(new XxError(ERROR_CODES.BROWSER_TIMEOUT, `BiDi ${method} timed out after ${timeoutMs} ms`));
      }, Math.max(100, timeoutMs));
      this.pending.set(id, { resolve, reject, timer, method });
      try { this.ws.send(JSON.stringify({ id, method, params })); }
      catch (error) { clearTimeout(timer); this.pending.delete(id); reject(new XxError(ERROR_CODES.BROWSER_ERROR, `BiDi send failed: ${error.message}`)); }
    });
  }

  async start(firefox = null) {
    await this.connect();
    const caps = firefox
      ? { alwaysMatch: { ...this.clientCapabilities, browserName: 'firefox', ...(firefox ? { 'moz:firefoxOptions': firefox } : {}) } }
      : { alwaysMatch: { ...this.clientCapabilities } };
    const res = await this.send('session.new', { capabilities: caps });
    this.session = res?.sessionId || res?.result?.sessionId || null;
    return { ok: true, sessionId: this.session };
  }

  async getTree() {
    const res = await this.send('browsingContext.getTree', {});
    return res?.contexts ?? [];
  }

  async navigate(context, url, { wait = 'complete' } = {}) {
    return this.send('browsingContext.navigate', { context, url: String(url), wait });
  }

  async evaluate(context, expression, { awaitPromise = true, resultOwnership = 'none' } = {}) {
    return this.send('script.evaluate', { expression: String(expression), target: { context }, awaitPromise, resultOwnership });
  }

  async end() {
    try { if (this.session) await this.send('session.end', {}); } catch { /* 忽略结束错误 */ }
    try { this.ws?.close?.(); } catch { /* ignore */ }
    this.closed = true;
    this.ws = null;
    return { ok: true };
  }
}

export function parseBidiEndpoint(port = 9223) {
  const n = Number(port);
  if (!Number.isInteger(n) || n < 1 || n > 65535) throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, `invalid BiDi port: ${port}`);
  return `ws://127.0.0.1:${n}/session`;
}