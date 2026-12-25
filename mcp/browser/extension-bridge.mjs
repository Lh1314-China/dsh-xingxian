// 星弦 · 扩展 Native 桥（127.0.0.1 TCP，令牌注册 + 请求/响应/事件转发）
// 浏览器 native host 以注册令牌连接；本模块只监听回环地址，校验令牌后允许命令转发。
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { paths, atomicWriteJson, readJsonSafe } from '../paths.mjs';
import { EXTENSION_ID, NATIVE_HOST_NAME } from './extension.mjs';

const MAX_LINE_BYTES = 4 * 1024 * 1024;

export class ExtensionBridgeError extends Error {
  constructor(code, message, extra = {}) {
    super(message || code);
    this.name = 'ExtensionBridgeError';
    this.code = code;
    Object.assign(this, extra);
  }
}

export function createBridgeToken() {
  return crypto.randomBytes(32).toString('base64');
}

export function timingSafeTokenEqual(a, b) {
  const ba = Buffer.from(String(a ?? ''), 'utf8');
  const bb = Buffer.from(String(b ?? ''), 'utf8');
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

export function nativeHostConfigPath(dataRoot = paths.browserExtDir()) {
  return path.join(dataRoot, 'native-host.json');
}

export function writeNativeHostConfig({ dataRoot = paths.browserExtDir(), port, token, extensionId = EXTENSION_ID, nativeHostScript = null, bridgeHost = '127.0.0.1' } = {}) {
  if (!Number.isInteger(port) || port <= 0) throw new ExtensionBridgeError('EXT_INVALID_ARGUMENTS', 'valid bridge port required');
  if (!token || String(token).length < 16) throw new ExtensionBridgeError('EXT_INVALID_ARGUMENTS', 'bridge token required');
  const file = nativeHostConfigPath(dataRoot);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const cfg = {
    extensionId,
    bridgeHost,
    bridgePort: port,
    bridgeToken: String(token),
    secretFile: 'native-secret.txt',
    nativeHostScript: nativeHostScript || undefined,
    updatedAt: new Date().toISOString(),
  };
  atomicWriteJson(file, cfg);
  try { fs.chmodSync(file, 0o600); } catch { /* Windows 忽略 */ }
  return file;
}

export class ExtensionBridge {
  constructor({ host = '127.0.0.1', port = 0, token = null, extensionId = EXTENSION_ID, now = () => Date.now(), onEvent = null, logger = null } = {}) {
    if (host !== '127.0.0.1' && host !== '::1' && host !== 'localhost') throw new ExtensionBridgeError('EXT_INVALID_ARGUMENTS', 'extension bridge must bind loopback only');
    this.host = host;
    this.requestedPort = port;
    this.port = null;
    this.token = token || createBridgeToken();
    this.extensionId = extensionId;
    this.now = now;
    this.onEvent = onEvent;
    this.logger = logger;
    this.server = null;
    this.clients = new Set();
    this.pending = new Map();
    this.nextId = 1;
    this.lastError = null;
    this.startedAt = null;
    this.commandsHandled = 0;
    this.eventsReceived = 0;
    this.registeredClient = null;
  }

  async start() {
    if (this.server) return this.status();
    await new Promise((resolve, reject) => {
      const server = net.createServer((socket) => this._onConnection(socket));
      this.server = server;
      const onError = (error) => { this.server = null; this.lastError = String(error?.message ?? error); reject(new ExtensionBridgeError('EXT_BRIDGE_LISTEN_FAILED', this.lastError)); };
      server.once('error', onError);
      server.listen(this.requestedPort, this.host, () => {
        server.removeListener('error', onError);
        server.on('error', (error) => { this.lastError = String(error?.message ?? error); });
        this.port = server.address().port;
        this.startedAt = this.now();
        resolve();
      });
    });
    return this.status();
  }

  _onConnection(socket) {
    const client = { socket, authenticated: false, extensionId: null, version: '', connectedAt: this.now(), buffer: '', pending: new Set() };
    this.clients.add(client);
    socket.setNoDelay(true);
    socket.on('data', (chunk) => this._onClientData(client, chunk));
    socket.on('error', (error) => { this.lastError = String(error?.message ?? error); });
    socket.on('close', () => this._onClientClose(client));
  }

  _onClientData(client, chunk) {
    client.buffer += chunk.toString('utf8');
    if (Buffer.byteLength(client.buffer) > MAX_LINE_BYTES) {
      this._sendRaw(client, { type: 'error', code: 'EXT_BRIDGE_MESSAGE_TOO_LARGE', message: 'line exceeds limit' });
      client.socket.destroy();
      return;
    }
    let idx;
    while ((idx = client.buffer.indexOf('\n')) >= 0) {
      const line = client.buffer.slice(0, idx).trim();
      client.buffer = client.buffer.slice(idx + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { this._sendRaw(client, { type: 'error', code: 'EXT_BRIDGE_BAD_JSON', message: 'invalid json line' }); continue; }
      this._onClientMessage(client, msg);
    }
  }

  _onClientMessage(client, msg) {
    if (!msg || typeof msg !== 'object') return;
    if (!client.authenticated) {
      if (msg.type !== 'register') { this._sendRaw(client, { type: 'error', code: 'EXT_BRIDGE_NOT_REGISTERED', message: 'register first' }); return; }
      if (!timingSafeTokenEqual(msg.token, this.token)) {
        this.lastError = 'bridge register rejected: invalid token';
        this._sendRaw(client, { type: 'registered', ok: false, error: 'invalid token' });
        client.socket.destroy();
        return;
      }
      if (this.extensionId && msg.extensionId && msg.extensionId !== this.extensionId) {
        this.lastError = `bridge register rejected: extensionId mismatch (${msg.extensionId})`;
        this._sendRaw(client, { type: 'registered', ok: false, error: 'extensionId mismatch' });
        client.socket.destroy();
        return;
      }
      client.authenticated = true;
      client.extensionId = msg.extensionId || this.extensionId;
      client.version = String(msg.version || '');
      this.registeredClient = client;
      this._sendRaw(client, { type: 'registered', ok: true, extensionId: client.extensionId, version: client.version, port: this.port });
      return;
    }
    if (msg.type === 'response') {
      const pending = this.pending.get(msg.id);
      if (!pending) return;
      this.pending.delete(msg.id);
      client.pending.delete(msg.id);
      clearTimeout(pending.timer);
      this.commandsHandled++;
      if (msg.ok === true) pending.resolve(msg.result);
      else pending.reject(new ExtensionBridgeError(msg.error?.code || 'EXT_COMMAND_FAILED', msg.error?.message || 'extension command failed', { remote: msg.error || null }));
      return;
    }
    if (msg.type === 'event') {
      this.eventsReceived++;
      if (typeof this.onEvent === 'function') { try { this.onEvent(msg); } catch { /* ignore */ } }
      return;
    }
    if (msg.type === 'pong') return;
    if (msg.type === 'ping') this._sendRaw(client, { type: 'pong', at: this.now() });
  }

  _onClientClose(client) {
    this.clients.delete(client);
    if (this.registeredClient === client) this.registeredClient = null;
    for (const id of client.pending) {
      const pending = this.pending.get(id);
      if (!pending) continue;
      this.pending.delete(id);
      clearTimeout(pending.timer);
      pending.reject(new ExtensionBridgeError('EXT_BRIDGE_DISCONNECTED', 'extension bridge connection closed'));
    }
    client.pending.clear();
  }

  _sendRaw(client, obj) {
    try { client.socket.write(`${JSON.stringify(obj)}\n`); return true; } catch { return false; }
  }

  connected() {
    return Boolean(this.registeredClient && this.registeredClient.authenticated);
  }

  async request(command, params = {}, { timeoutMs = 15000, requireConnected = true } = {}) {
    if (!this.server) throw new ExtensionBridgeError('EXT_BRIDGE_NOT_STARTED', 'extension bridge is not started');
    const client = this.registeredClient;
    if (!client) {
      if (requireConnected) throw new ExtensionBridgeError('EXT_NOT_CONNECTED', 'no browser extension native host is connected');
      return null;
    }
    const id = this.nextId++;
    const timeout = Math.max(100, Math.min(120000, Number(timeoutMs) || 15000));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        client.pending.delete(id);
        reject(new ExtensionBridgeError('EXT_TIMEOUT', `extension command timed out after ${timeout}ms: ${command}`));
      }, timeout);
      this.pending.set(id, { resolve, reject, timer, command });
      client.pending.add(id);
      const ok = this._sendRaw(client, { type: 'request', id, command: String(command), params: params && typeof params === 'object' ? params : {} });
      if (!ok) {
        this.pending.delete(id);
        client.pending.delete(id);
        clearTimeout(timer);
        reject(new ExtensionBridgeError('EXT_WRITE_FAILED', 'failed to write request to extension bridge'));
      }
    });
  }

  async call(command, params = {}, options = {}) {
    try {
      const result = await this.request(command, params, options);
      return { ok: true, result };
    } catch (error) {
      return { ok: false, error: { code: error?.code || 'EXT_COMMAND_FAILED', message: String(error?.message ?? error), ...(error?.remote ? { remote: error.remote } : {}) } };
    }
  }

  status() {
    const cfgExists = fs.existsSync(nativeHostConfigPath());
    return {
      ok: true,
      running: Boolean(this.server),
      host: this.host,
      port: this.port,
      extensionId: this.extensionId,
      connected: this.connected(),
      clients: this.clients.size,
      authenticatedClients: [...this.clients].filter((c) => c.authenticated).length,
      pendingRequests: this.pending.size,
      commandsHandled: this.commandsHandled,
      eventsReceived: this.eventsReceived,
      startedAt: this.startedAt,
      lastError: this.lastError,
      nativeConfigExists: cfgExists,
      nativeHost: NATIVE_HOST_NAME,
      tokenConfigured: Boolean(this.token),
      protocol: 'xingxian-native/1',
    };
  }

  async stop() {
    for (const [id, pending] of this.pending.entries()) {
      clearTimeout(pending.timer);
      pending.reject(new ExtensionBridgeError('EXT_BRIDGE_STOPPED', 'extension bridge stopped'));
      this.pending.delete(id);
    }
    for (const client of this.clients) {
      try { client.socket.end(); client.socket.destroy(); } catch { /* ignore */ }
    }
    this.clients.clear();
    this.registeredClient = null;
    const server = this.server;
    this.server = null;
    this.port = null;
    if (server) await new Promise((resolve) => server.close(() => resolve()));
    return { ok: true, stopped: true };
  }
}