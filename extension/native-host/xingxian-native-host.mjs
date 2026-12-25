#!/usr/bin/env node
// 星弦浏览器桥 · Native Messaging 宿主（Node）
// 浏览器通过 stdio（4 字节小端长度 + UTF-8 JSON）启动本进程；本进程完成 HMAC 挑战握手后，
// 以带令牌的 127.0.0.1 TCP 连接桥接插件，双向转发 RPC 与事件。日志只能写 stderr。
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { NATIVE_PROTOCOL, EXTENSION_ID_PLACEHOLDER, EXTENSION_VERSION, timingSafeEqualStrings } from '../src/protocol.mjs';
import { HostHandshake } from '../src/handshake.mjs';

export function encodeFrame(obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length, 0);
  return Buffer.concat([header, body]);
}

export function createFrameDecoder(onMessage, { maxLength = 8 * 1024 * 1024 } = {}) {
  let buffer = Buffer.alloc(0);
  return function push(chunk) {
    buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
    const messages = [];
    while (buffer.length >= 4) {
      const len = buffer.readUInt32LE(0);
      if (len > maxLength) throw new Error(`native message too large: ${len}`);
      if (buffer.length < 4 + len) break;
      const body = buffer.subarray(4, 4 + len);
      buffer = buffer.subarray(4 + len);
      messages.push(JSON.parse(body.toString('utf8')));
    }
    for (const msg of messages) onMessage(msg);
  };
}

export function defaultConfigPath(env = process.env) {
  const dataRoot = env.XX_DATA_DIR || path.join(env.LOCALAPPDATA || env.HOME || process.cwd(), 'dsh-xingxian');
  return path.join(dataRoot, 'browser-ext', 'native-host.json');
}

export function loadConfig(argv = process.argv.slice(2), env = process.env) {
  let file = env.XX_EXT_HOST_CONFIG || defaultConfigPath(env);
  for (const arg of argv) {
    if (arg.startsWith('--config=')) file = arg.slice('--config='.length);
    else if (arg === '--config') { /* next arg handled by caller if provided */ }
  }
  const idx = argv.indexOf('--config');
  if (idx >= 0 && argv[idx + 1]) file = argv[idx + 1];
  let cfg = {};
  try { cfg = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { cfg = {}; }
  const baseDir = path.dirname(file);
  return {
    configFile: file,
    extensionId: String(cfg.extensionId || EXTENSION_ID_PLACEHOLDER),
    bridgeHost: String(cfg.bridgeHost || '127.0.0.1'),
    bridgePort: Number(cfg.bridgePort) || 0,
    bridgeToken: String(cfg.bridgeToken || ''),
    secretFile: cfg.secretFile ? path.resolve(baseDir, cfg.secretFile) : path.join(baseDir, 'native-secret.txt'),
    extensionVersion: String(cfg.extensionVersion || EXTENSION_VERSION),
    logFile: cfg.logFile || null,
  };
}

function logLine(stream, text) {
  try { stream.write(`[xingxian-native-host] ${text}\n`); } catch { /* ignore */ }
}

export function startNativeHost({ input = process.stdin, output = process.stdout, stderr = process.stderr, argv = process.argv.slice(2), env = process.env } = {}) {
  const cfg = loadConfig(argv, env);
  let savedSecret = null;
  try { savedSecret = fs.readFileSync(cfg.secretFile, 'utf8').trim() || null; } catch { savedSecret = null; }

  const handshake = new HostHandshake({
    extensionId: cfg.extensionId,
    secret: savedSecret,
    onSecret: async (secret) => {
      try {
        fs.mkdirSync(path.dirname(cfg.secretFile), { recursive: true });
        fs.writeFileSync(cfg.secretFile, secret, { encoding: 'utf8', mode: 0o600 });
      } catch (error) { logLine(stderr, `save secret failed: ${error.message}`); }
    },
  });

  let bridgeSocket = null;
  let bridgeRegistered = false;
  let bridgeBuffer = '';
  let closing = false;
  const pendingResponses = new Map();

  const writeFrame = (msg) => {
    try { output.write(encodeFrame(msg)); } catch (error) { logLine(stderr, `write frame failed: ${error.message}`); }
  };

  function connectBridge() {
    if (bridgeSocket || closing) return;
    if (!cfg.bridgePort || !cfg.bridgeToken) { logLine(stderr, 'bridge port/token not configured; waiting in native-only mode'); return; }
    const socket = net.connect({ host: cfg.bridgeHost, port: cfg.bridgePort });
    bridgeSocket = socket;
    bridgeRegistered = false;
    socket.setNoDelay(true);
    socket.on('connect', () => {
      socket.write(JSON.stringify({ type: 'register', token: cfg.bridgeToken, extensionId: cfg.extensionId, version: handshake.extensionVersion, protocol: NATIVE_PROTOCOL }) + '\n');
    });
    socket.on('data', (chunk) => {
      bridgeBuffer += chunk.toString('utf8');
      let idx;
      while ((idx = bridgeBuffer.indexOf('\n')) >= 0) {
        const line = bridgeBuffer.slice(0, idx).trim();
        bridgeBuffer = bridgeBuffer.slice(idx + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        handleBridgeMessage(msg);
      }
    });
    socket.on('error', (error) => { logLine(stderr, `bridge socket error: ${error.message}`); });
    socket.on('close', () => {
      bridgeSocket = null;
      bridgeRegistered = false;
      for (const [id, waiter] of pendingResponses.entries()) {
        try { writeFrame({ type: 'rpc-result', id, ok: false, error: { code: 'EXT_BRIDGE_DISCONNECTED', message: 'bridge connection closed' } }); } catch { /* ignore */ }
        pendingResponses.delete(id);
      }
      if (!closing) setTimeout(connectBridge, 1000).unref?.();
    });
  }

  function handleBridgeMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'registered') { if (msg.ok === false) { logLine(stderr, `bridge register rejected: ${msg.error || 'unknown'}`); bridgeSocket?.destroy(); return; } bridgeRegistered = true; writeFrame({ type: 'event', event: 'bridge-ready', bridge: true }); return; }
    if (msg.type === 'request') {
      writeFrame({ type: 'rpc', id: msg.id, command: msg.command, params: msg.params && typeof msg.params === 'object' ? msg.params : {} });
      return;
    }
    if (msg.type === 'ping') { try { bridgeSocket?.write(JSON.stringify({ type: 'pong', at: Date.now() }) + '\n'); } catch { /* ignore */ } return; }
  }

  function forwardToBridge(msg) {
    if (!bridgeSocket || !bridgeSocket.writable || !bridgeRegistered) return false;
    try { bridgeSocket.write(JSON.stringify(msg) + '\n'); return true; } catch { return false; }
  }

  const onNativeMessage = async (msg) => {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'hello') {
      // 重新加载握手状态（每次 hello 开启新会话）
      handshake.authenticated = false;
      handshake.pending = null;
    }
    if (!handshake.authenticated) {
      try {
        const res = await handshake.onMessage(msg);
        if (res.ok && res.reply) writeFrame(res.reply);
        else if (!res.ok) {
          writeFrame({ type: 'auth-error', protocol: NATIVE_PROTOCOL, code: res.error?.code || 'EXT_AUTH_FAILED', error: res.error?.message || 'auth failed' });
          if (res.fatal) { setTimeout(() => shutdown(0), 20); }
        }
        if (res.authenticated) connectBridge();
      } catch (error) {
        writeFrame({ type: 'auth-error', protocol: NATIVE_PROTOCOL, code: 'EXT_HOST_ERROR', error: String(error.message || error) });
      }
      return;
    }
    if (msg.type === 'rpc-result') {
      const id = msg.id;
      const pending = pendingResponses.get(id);
      if (pending) { pendingResponses.delete(id); clearTimeout(pending.timer); }
      const forward = { type: 'response', id, ok: msg.ok === true, ...(msg.ok === true ? { result: msg.result } : { error: msg.error || { code: 'EXT_ERROR', message: 'failed' } }), command: msg.command || pending?.command };
      if (!forwardToBridge(forward)) logLine(stderr, `no bridge connection to deliver response id=${id}`);
      return;
    }
    if (msg.type === 'event') {
      forwardToBridge({ type: 'event', name: msg.event || 'event', ...msg });
      return;
    }
    if (msg.type === 'ping') { writeFrame({ type: 'pong', at: Date.now() }); return; }
  };

  const decoder = createFrameDecoder((msg) => { void onNativeMessage(msg); });
  const onData = (chunk) => {
    try { decoder(chunk); } catch (error) { logLine(stderr, `decode error: ${error.message}`); }
  };
  input.on('data', onData);
  input.on('error', (error) => logLine(stderr, `stdin error: ${error.message}`));

  function shutdown(code = 0) {
    if (closing) return;
    closing = true;
    try { bridgeSocket?.end(); } catch { /* ignore */ }
    try { process.exitCode = code; if (input === process.stdin) setTimeout(() => process.exit(code), 50).unref?.(); } catch { /* ignore */ }
  }
  input.on('end', () => shutdown(0));
  input.on('close', () => shutdown(0));
  return { cfg, handshake, shutdown };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const host = startNativeHost({});
  process.on('SIGTERM', () => host.shutdown(0));
}