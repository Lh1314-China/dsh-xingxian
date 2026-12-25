// 星弦 · Chrome DevTools Protocol 客户端（无第三方依赖，使用 Node 22 全局 WebSocket）
// 负责：HTTP 端点发现、浏览器级 WebSocket、flatten 会话、请求/响应匹配、事件订阅、超时与断线清理。

import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { ERROR_CODES, XxError } from '../errors.mjs';

export const CDP_DEFAULT_TIMEOUT_MS = 20_000;

export function httpJson(url, { timeoutMs = 10_000 } = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const req = http.get(url, { timeout: timeoutMs }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => {
        if (settled) return;
        settled = true;
        if (res.statusCode !== 200) { reject(new XxError(ERROR_CODES.BROWSER_ERROR, `HTTP ${res.statusCode} from ${url}`)); return; }
        try { resolve(JSON.parse(body)); } catch (error) { reject(new XxError(ERROR_CODES.BROWSER_ERROR, `invalid JSON from ${url}: ${error.message}`)); }
      });
    });
    req.on('timeout', () => {
      if (settled) return;
      settled = true;
      req.destroy();
      reject(new XxError(ERROR_CODES.BROWSER_TIMEOUT, `timeout fetching ${url}`));
    });
    req.on('error', (error) => {
      if (settled) return;
      settled = true;
      reject(new XxError(ERROR_CODES.BROWSER_UNAVAILABLE, `cannot reach CDP endpoint ${url}: ${error.message}`));
    });
  });
}

export function normalizeWsUrl(url) {
  let u = String(url ?? '');
  if (u.startsWith('http://')) u = 'ws://' + u.slice(7);
  if (u.startsWith('https://')) u = 'wss://' + u.slice(8);
  return u;
}

export class CdpConnection extends EventEmitter {
  constructor(wsUrl, { timeoutMs = CDP_DEFAULT_TIMEOUT_MS, WebSocketImpl = globalThis.WebSocket } = {}) {
    super();
    if (typeof WebSocketImpl !== 'function') {
      throw new XxError(ERROR_CODES.BROWSER_UNAVAILABLE, 'global WebSocket is unavailable in this Node runtime (requires Node >= 22)');
    }
    this.url = normalizeWsUrl(wsUrl);
    this.timeoutMs = timeoutMs;
    this.WebSocketImpl = WebSocketImpl;
    this.ws = null;
    this.nextId = 0;
    this.pending = new Map();
    this.closed = false;
    this.closeInfo = null;
    this.opened = null;
    this.eventCount = 0;
  }

  connect() {
    if (this.closed) {
      return Promise.reject(new XxError(ERROR_CODES.BROWSER_NOT_ATTACHED, 'CDP connection is already closed', { retryable: true }));
    }
    if (this.opened) return this.opened;
    this.opened = new Promise((resolve, reject) => {
      let openedSettled = false;
      let failed = false;
      let ws;
      try { ws = new this.WebSocketImpl(this.url); } catch (error) {
        failed = true;
        this.opened = null;
        reject(new XxError(ERROR_CODES.BROWSER_ERROR, `cannot open CDP websocket: ${error.message}`));
        return;
      }
      this.ws = ws;
      const failPending = (code, message, retryable = true) => {
        const err = new XxError(code, message, { retryable });
        for (const [, entry] of this.pending) { clearTimeout(entry.timer); entry.reject(err); }
        this.pending.clear();
      };
      const finishClose = (event, reasonMessage) => {
        const already = this.closed;
        this.closed = true;
        this.closeInfo = { code: event?.code, reason: event?.reason };
        if (!already) {
          failPending(ERROR_CODES.BROWSER_NOT_ATTACHED, reasonMessage || `CDP websocket closed (code=${event?.code ?? '?'})`, true);
          this.emit('close', this.closeInfo);
        }
        if (!openedSettled) reject(new XxError(ERROR_CODES.BROWSER_UNAVAILABLE, reasonMessage || 'CDP websocket closed before open'));
        this.opened = null;
      };
      const timer = setTimeout(() => {
        if (this.ws === ws && !this.closed) {
          failed = true;
          try { ws.close(); } catch { /* ignore */ }
          this.closed = true;
          this.opened = null;
          reject(new XxError(ERROR_CODES.BROWSER_TIMEOUT, `CDP websocket open timed out (${this.url})`));
        }
      }, 12_000);
      const onOpen = () => {
        clearTimeout(timer);
        openedSettled = true;
        resolve(this);
      };
      const onError = (event) => {
        clearTimeout(timer);
        if (failed) return;
        failed = true;
        try { ws.close(); } catch { /* ignore */ }
        finishClose(null, `CDP websocket error: ${event?.message || 'connection failed'}`);
      };
      const onClose = (event) => {
        clearTimeout(timer);
        if (!openedSettled) this.opened = null;
        finishClose(event, null);
      };
      const onMessage = (event) => {
        let text;
        if (typeof event.data === 'string') text = event.data;
        else if (event.data instanceof ArrayBuffer) text = Buffer.from(event.data).toString('utf8');
        else if (ArrayBuffer.isView(event.data)) text = Buffer.from(event.data.buffer, event.data.byteOffset, event.data.byteLength).toString('utf8');
        else text = String(event.data ?? '');
        this._handleMessage(text);
      };
      if (typeof ws.addEventListener === 'function') {
        ws.addEventListener('open', onOpen);
        ws.addEventListener('error', (ev) => onError(ev));
        ws.addEventListener('close', onClose);
        ws.addEventListener('message', onMessage);
      } else {
        ws.onopen = onOpen;
        ws.onerror = (ev) => onError(ev);
        ws.onclose = onClose;
        ws.onmessage = onMessage;
      }
    });
    this.opened.catch(() => {});
    return this.opened;
  }

  _handleMessage(text) {
    let msg;
    try { msg = JSON.parse(text); } catch { this.emit('protocol-noise', text.slice(0, 200)); return; }
    if (msg.id != null && this.pending.has(msg.id)) {
      const entry = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) {
        const err = new XxError(ERROR_CODES.BROWSER_ERROR, `CDP ${entry.method} failed: ${msg.error.message || JSON.stringify(msg.error)}`, { details: msg.error.data ?? msg.error });
        entry.reject(err);
      } else {
        entry.resolve(msg.result ?? {});
      }
      return;
    }
    if (msg.method) {
      this.eventCount++;
      this.emit('event', msg);
      this.emit(`event:${msg.method}`, msg.params ?? {}, msg.sessionId);
    }
  }

  send(method, params = {}, { sessionId = undefined, timeoutMs = this.timeoutMs } = {}) {
    if (this.closed || !this.ws) {
      return Promise.reject(new XxError(ERROR_CODES.BROWSER_NOT_ATTACHED, 'CDP connection is closed', { retryable: true }));
    }
    return new Promise((resolve, reject) => {
      const id = ++this.nextId;
      const payload = { id, method, params: params ?? {} };
      if (sessionId) payload.sessionId = sessionId;
      const timer = setTimeout(() => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        reject(new XxError(ERROR_CODES.BROWSER_TIMEOUT, `CDP ${method} timed out after ${timeoutMs} ms`));
      }, Math.max(200, timeoutMs));
      this.pending.set(id, { resolve, reject, timer, method });
      try {
        this.ws.send(JSON.stringify(payload));
      } catch (error) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(new XxError(ERROR_CODES.BROWSER_ERROR, `failed to send CDP ${method}: ${error.message}`));
      }
    });
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    try { this.ws?.close(); } catch { /* ignore */ }
    for (const [, entry] of this.pending) { clearTimeout(entry.timer); entry.reject(new XxError(ERROR_CODES.BROWSER_NOT_ATTACHED, 'CDP connection closed')); }
    this.pending.clear();
  }

  get pendingCount() { return this.pending.size; }
}

export class CdpBrowser {
  constructor(wsUrl, options = {}) {
    this.conn = new CdpConnection(wsUrl, options);
    this.sessions = new Map();
    this.defaultTimeoutMs = options.timeoutMs ?? CDP_DEFAULT_TIMEOUT_MS;
  }

  connect() { return this.conn.connect(); }

  async send(method, params = {}, options = {}) {
    await this.connect();
    return this.conn.send(method, params, { timeoutMs: options.timeoutMs ?? this.defaultTimeoutMs, sessionId: options.sessionId });
  }

  async attachToTarget(targetId) {
    const res = await this.send('Target.attachToTarget', { targetId, flatten: true });
    const sessionId = res.sessionId;
    if (!sessionId) throw new XxError(ERROR_CODES.BROWSER_ERROR, 'Target.attachToTarget returned no sessionId');
    this.sessions.set(sessionId, { targetId, createdAt: Date.now() });
    await this.send('Page.enable', {}, { sessionId }).catch(() => {});
    await this.send('Runtime.enable', {}, { sessionId }).catch(() => {});
    await this.send('DOM.enable', {}, { sessionId }).catch(() => {});
    await this.send('Accessibility.enable', {}, { sessionId }).catch(() => {});
    return sessionId;
  }

  async detach(sessionId) {
    if (!this.sessions.has(sessionId)) return;
    this.sessions.delete(sessionId);
    try { await this.send('Target.detachFromTarget', { sessionId }); } catch { /* ignore */ }
  }

  async listPageTargets() {
    const res = await this.send('Target.getTargets');
    return (res.targetInfos ?? []).filter((t) => t.type === 'page');
  }

  async createTarget(url = 'about:blank') {
    const res = await this.send('Target.createTarget', { url });
    const sessionId = await this.attachToTarget(res.targetId);
    return { targetId: res.targetId, sessionId };
  }

  async closeTarget(targetId) {
    return this.send('Target.closeTarget', { targetId });
  }

  close() {
    this.conn.close();
    this.sessions.clear();
  }
}

export async function fetchVersion(port, host = '127.0.0.1') {
  return httpJson(`http://${host}:${port}/json/version`);
}

export async function fetchTargetList(port, host = '127.0.0.1') {
  return httpJson(`http://${host}:${port}/json/list`);
}

export function readDevToolsActivePort(profileDir, timeoutMs = 15_000) {
  const file = path.join(profileDir, 'DevToolsActivePort');
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const poll = () => {
      try {
        const text = fs.readFileSync(file, 'utf8').trim().split(/\r?\n/);
        const port = Number(text[0]);
        const wsPath = text[1] || '';
        if (Number.isInteger(port) && port > 0) { resolve({ port, wsPath, file }); return; }
      } catch { /* 等待浏览器写入 */ }
      if (Date.now() - started >= timeoutMs) {
        reject(new XxError(ERROR_CODES.BROWSER_UNAVAILABLE, `browser did not expose DevToolsActivePort within ${timeoutMs} ms`, { details: { profileDir } }));
        return;
      }
      // 高频短轮询降低浏览器启动等待延迟（DevToolsActivePort 通常在 spawn 后数百毫秒内出现）
      const delay = Date.now() - started < 2000 ? 20 : 60;
      setTimeout(poll, delay);
    };
    poll();
  });
}