// 星弦 · Host 扩展桥 HTTP 代理（供 MCP stdio 子进程使用）
// 扩展的 Native 桥（TCP）由 Host 进程持有；MCP 子进程与 Host 之间通过本机回环 HTTP
// 调用 Host 已注册的 /extension/* 路由。这里不监听端口、不接触扩展原始协议，仅转发命令。
import http from 'node:http';
import fs from 'node:fs';

const API_PREFIX = '/dsh-xingxian/api';
const STATUS_TIMEOUT_MS = 5000;
const CALL_TIMEOUT_PAD_MS = 5000;
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

function validPort(value) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : null;
}

export function resolveHostPort(env = process.env) {
  const direct = String(env.XX_HOST_PORTS || '').split(/[|,;\s]+/).map(validPort).find(Boolean);
  if (direct) return direct;
  const file = env.XX_HOST_PORT_FILE ? String(env.XX_HOST_PORT_FILE) : '';
  if (!file) return null;
  try {
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    const ports = Array.isArray(doc?.ports) ? doc.ports : (doc?.port ? [doc.port] : []);
    return ports.map(validPort).find(Boolean) || null;
  } catch { return null; }
}

function requestJson({ port, method, path, headers = {}, body = undefined, timeoutMs = 15000 }) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body), 'utf8');
    const req = http.request({
      host: '127.0.0.1',
      port,
      method,
      path,
      headers: {
        ...(payload ? { 'content-type': 'application/json', 'content-length': String(payload.length) } : {}),
        ...headers,
      },
    }, (res) => {
      const chunks = [];
      let received = 0;
      res.on('data', (chunk) => {
        received += chunk.length;
        if (received > MAX_RESPONSE_BYTES) { try { req.destroy(new Error('response too large')); } catch { /* ignore */ } return; }
        chunks.push(chunk);
      });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* non-JSON response */ }
        resolve({ status: res.statusCode || 0, json });
      });
      res.on('error', reject);
    });
    const timer = setTimeout(() => { try { req.destroy(new Error('request timeout')); } catch { /* ignore */ } }, Math.max(1000, timeoutMs));
    req.on('error', (error) => { clearTimeout(timer); reject(error); });
    req.on('close', () => clearTimeout(timer));
    if (payload) req.write(payload);
    req.end();
  });
}

// 返回具备 .connected() / .call(command, params, options) 的桥对象，形状与 ExtensionBridge 对齐。
export function createHostExtensionBridgeProxy({ env = process.env } = {}) {
  return {
    async connected() {
      const port = resolveHostPort(env);
      if (!port) return false;
      try {
        const res = await requestJson({ port, method: 'GET', path: `${API_PREFIX}/extension/status`, headers: { 'x-xx-request': '1' }, timeoutMs: STATUS_TIMEOUT_MS });
        return Boolean(res.status === 200 && res.json?.ok === true && res.json?.bridge?.connected === true);
      } catch { return false; }
    },
    async call(command, params = {}, options = {}) {
      const port = resolveHostPort(env);
      if (!port) return { ok: false, error: { code: 'EXT_BRIDGE_NOT_AVAILABLE', message: 'host extension bridge is not reachable (no host web port)' } };
      const timeoutMs = Math.max(1000, Math.min(120000, Number(options.timeoutMs) || 60000));
      try {
        const res = await requestJson({
          port,
          method: 'POST',
          path: `${API_PREFIX}/extension/command`,
          headers: { 'x-xx-request': '1' },
          body: { command, params, confirm: true, timeoutMs },
          timeoutMs: timeoutMs + CALL_TIMEOUT_PAD_MS,
        });
        const j = res.json || {};
        if (res.status === 200 && j.ok === true) return { ok: true, result: j.result };
        return {
          ok: false,
          error: {
            code: j.error || 'EXT_COMMAND_FAILED',
            message: j.message || `extension command failed (HTTP ${res.status})`,
            remote: j.remote ?? null,
          },
        };
      } catch (error) {
        return { ok: false, error: { code: 'EXT_BRIDGE_UNAVAILABLE', message: String(error?.message ?? error).slice(0, 300) } };
      }
    },
  };
}
