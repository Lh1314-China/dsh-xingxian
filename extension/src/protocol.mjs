// 星弦浏览器扩展 · 共享协议与基础工具（供扩展 service worker 与 Node 测试/宿主复用）
export const PROTOCOL = 'xingxian-extension/2';
export const NATIVE_PROTOCOL = 'xingxian-native/1';
export const NATIVE_HOST = 'com.xingxian.bridge';
export const EXTENSION_ID_PLACEHOLDER = 'imfpbfoondjdpaejgeepilmmkijgjgkn';
export const EXTENSION_VERSION = '0.2.0';

export const PERMISSIONS_CORE = Object.freeze(['debugger', 'nativeMessaging', 'tabs', 'storage', 'tabGroups', 'sidePanel', 'alarms']);
export const PERMISSIONS_OPTIONAL = Object.freeze(['bookmarks', 'history', 'sessions', 'topSites', 'downloads', 'contextMenus']);

export function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function parseOrigin(raw) {
  let text = String(raw ?? '').trim();
  if (!text) return null;
  if (!/^[a-z][a-z0-9+.-]*:/i.test(text)) text = `https://${text}`;
  try {
    const u = new URL(text);
    if (u.protocol === 'file:') return { origin: 'file://', protocol: 'file:', hostname: '', loopback: false, file: true };
    if (!['http:', 'https:'].includes(u.protocol)) return { origin: `${u.protocol}//${u.host}`, protocol: u.protocol, hostname: u.hostname.toLowerCase(), loopback: false, file: false };
    const host = u.hostname.toLowerCase();
    const loopback = host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
    return { origin: `${u.protocol}//${u.host.toLowerCase()}`, protocol: u.protocol, hostname: host, loopback, file: false };
  } catch {
    return null;
  }
}

export function originOfUrl(url) {
  const info = parseOrigin(url);
  return info ? info.origin : null;
}

export function normalizeDomainPattern(raw) {
  let text = String(raw ?? '').trim().toLowerCase();
  if (!text) return null;
  if (text === '*') return { raw: '*', wildcard: true, allowAll: true };
  if (/^[a-z][a-z0-9+.-]*:/i.test(text)) {
    const info = parseOrigin(text);
    if (!info) return null;
    return { raw: info.origin, origin: info.origin, protocol: info.protocol, hostname: info.hostname, wildcard: false, allowAll: false };
  }
  if (text.startsWith('*.')) {
    const domain = text.slice(2);
    if (!/^[a-z0-9.-]+$/.test(domain)) return null;
    return { raw: `*.${domain}`, hostname: domain, protocol: null, wildcard: true, allowAll: false };
  }
  if (text.startsWith('.')) text = text.slice(1);
  if (!/^[a-z0-9.-]+$/.test(text)) return null;
  return { raw: text, hostname: text, protocol: null, wildcard: false, allowAll: false };
}

export function patternMatches(pattern, info) {
  if (!info) return false;
  if (pattern.allowAll) return true;
  if (info.file) return false;
  if (pattern.origin) {
    if (pattern.origin !== info.origin) return false;
    return true;
  }
  const host = info.hostname;
  if (pattern.wildcard) {
    if (pattern.protocol && pattern.protocol !== info.protocol) return false;
    return host === pattern.hostname || host.endsWith(`.${pattern.hostname}`);
  }
  return host === pattern.hostname;
}

export function sameOrigin(a, b) {
  const ia = parseOrigin(a);
  const ib = parseOrigin(b);
  return !!ia && !!ib && ia.origin === ib.origin;
}

export function redactSecrets(value, depth = 0) {
  if (depth > 6) return '[depth-limit]';
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    let s = value;
    s = s.replace(/(Authorization\s*:\s*(?:Bearer|Basic)\s+)[^\s"']+/gi, '$1[redacted]');
    s = s.replace(/((?:password|passwd|pwd|token|secret|api[_-]?key|cookie)\s*[=:]\s*)[^\s&"';]+/gi, '$1[redacted]');
    return s.length > 2000 ? `${s.slice(0, 2000)}…` : s;
  }
  if (Array.isArray(value)) return value.slice(0, 100).map((v) => redactSecrets(v, depth + 1));
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value).slice(0, 100)) {
      if (/^(password|passwd|token|secret|cookie|authorization|apikey|api_key)$/i.test(k)) out[k] = '[redacted]';
      else out[k] = redactSecrets(v, depth + 1);
    }
    return out;
  }
  return value;
}

export function toHex(bytes) {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let out = '';
  for (let i = 0; i < arr.length; i++) out += arr[i].toString(16).padStart(2, '0');
  return out;
}

export function fromHex(hex) {
  const s = String(hex ?? '');
  if (s.length % 2 !== 0 || !/^[0-9a-f]*$/i.test(s)) return null;
  const out = new Uint8Array(s.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(s.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export function bytesToBase64(bytes) {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let bin = '';
  for (let i = 0; i < arr.length; i++) bin += String.fromCharCode(arr[i]);
  if (typeof btoa === 'function') return btoa(bin);
  return Buffer.from(arr).toString('base64');
}

export function base64ToBytes(b64) {
  const text = String(b64 ?? '');
  if (typeof atob === 'function') {
    const bin = atob(text);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  return new Uint8Array(Buffer.from(text, 'base64'));
}

export function timingSafeEqualStrings(a, b) {
  const sa = String(a ?? '');
  const sb = String(b ?? '');
  let diff = sa.length ^ sb.length;
  const n = Math.max(sa.length, sb.length);
  for (let i = 0; i < n; i++) diff |= (sa.charCodeAt(i) || 0) ^ (sb.charCodeAt(i) || 0);
  return diff === 0;
}

export async function hmacHex(secretText, message) {
  const enc = new TextEncoder();
  const key = await globalThis.crypto.subtle.importKey('raw', enc.encode(String(secretText)), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await globalThis.crypto.subtle.sign('HMAC', key, enc.encode(String(message)));
  return toHex(new Uint8Array(sig));
}

export function randomBytesBase64(length = 32) {
  const arr = new Uint8Array(length);
  globalThis.crypto.getRandomValues(arr);
  return bytesToBase64(arr);
}

export function randomHex(bytes = 16) {
  const arr = new Uint8Array(bytes);
  globalThis.crypto.getRandomValues(arr);
  return toHex(arr);
}

export function makeErrorPayload(code, message, extra = {}) {
  return { ok: false, error: { code: String(code || 'EXT_ERROR'), message: String(message || code || 'error'), ...extra } };
}

export function okPayload(result) {
  return { ok: true, result };
}