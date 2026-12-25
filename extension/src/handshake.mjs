// 星弦浏览器扩展 · Native Messaging HMAC 挑战握手（扩展侧与 native host 共用）
import { NATIVE_PROTOCOL, hmacHex, randomBytesBase64, randomHex, timingSafeEqualStrings, base64ToBytes } from './protocol.mjs';

export const HANDSHAKE_ALG = 'HMAC-SHA256';

export function challengeMessage(extensionId, nonce) {
  return `${NATIVE_PROTOCOL}:${extensionId}:${nonce}`;
}

export async function computeProof(secretB64, extensionId, nonce) {
  return hmacHex(secretB64, challengeMessage(extensionId, nonce));
}

export function hasUsableSecret(secretB64) {
  try {
    const bytes = base64ToBytes(String(secretB64 ?? ''));
    return bytes.length >= 32;
  } catch { return false; }
}

// native host 侧：验证扩展 hello 与 proof；首次连接通过本地受 allowed_origins 限制的通道配对随机密钥。
export class HostHandshake {
  constructor({ extensionId, secret = null, now = () => Date.now(), challengeTtlMs = 15000, onSecret = null } = {}) {
    this.extensionId = String(extensionId || '');
    this.secret = secret || null;
    this.now = now;
    this.challengeTtlMs = challengeTtlMs;
    this.onSecret = onSecret;
    this.pending = null;
    this.authenticated = false;
    this.extensionVersion = '';
    this._newlyPaired = false;
  }

  _issueChallenge() {
    const nonce = randomHex(16);
    this.pending = { nonce, issuedAt: this.now() };
    return { type: 'challenge', protocol: NATIVE_PROTOCOL, nonce, alg: HANDSHAKE_ALG };
  }

  async onMessage(msg) {
    if (!msg || typeof msg !== 'object') return { ok: false, error: { code: 'EXT_BAD_MESSAGE', message: 'message must be an object' } };
    if (msg.type === 'hello') {
      if (msg.protocol !== NATIVE_PROTOCOL) return { ok: false, error: { code: 'EXT_BAD_PROTOCOL', message: `expected ${NATIVE_PROTOCOL}` }, fatal: true };
      if (this.extensionId && msg.extensionId !== this.extensionId) return { ok: false, error: { code: 'EXT_BAD_EXTENSION_ID', message: 'extensionId mismatch' }, fatal: true };
      this.extensionVersion = String(msg.version || '');
      if (!this.secret) {
        if (!hasUsableSecret(msg.pairSecret)) return { ok: false, error: { code: 'EXT_PAIRING_REQUIRED', message: 'first connection must include a 32-byte pairSecret' }, fatal: true };
        this.secret = String(msg.pairSecret);
        this._newlyPaired = true;
        // 不在这里持久化：pairSecret 尚未通过 proof 验证，提前写盘会污染 native-secret.txt
        // （另一个并发握手或计算方用错 secret 时，下一次连接永久 EXT_ALREADY_PAIRED）。等 proof 成功再写。
      } else if (msg.pairSecret && !timingSafeEqualStrings(msg.pairSecret, this.secret)) {
        return { ok: false, error: { code: 'EXT_ALREADY_PAIRED', message: 'host is already paired with a different secret' }, fatal: true };
      }
      return { ok: true, reply: this._issueChallenge(), authenticated: false };
    }
    if (msg.type === 'proof') {
      if (!this.pending) return { ok: false, error: { code: 'EXT_NO_CHALLENGE', message: 'no pending challenge' }, fatal: true };
      if (this.now() - this.pending.issuedAt > this.challengeTtlMs) { this.pending = null; return { ok: false, error: { code: 'EXT_CHALLENGE_EXPIRED', message: 'challenge expired' }, fatal: true }; }
      const { nonce } = this.pending;
      this.pending = null;
      const expected = await computeProof(this.secret, this.extensionId, nonce);
      if (!timingSafeEqualStrings(String(msg.proof || ''), expected)) {
        this.authenticated = false;
        // 失败的首次配对不能留下未验证的 secret（否则下次连接会被当成已配对）。
        if (this._newlyPaired) { this.secret = null; this._newlyPaired = false; }
        return { ok: false, error: { code: 'EXT_AUTH_FAILED', message: 'HMAC proof mismatch' }, fatal: true };
      }
      this.authenticated = true;
      if (this._newlyPaired) {
        this._newlyPaired = false;
        if (typeof this.onSecret === 'function') { try { await this.onSecret(this.secret); } catch { /* persist best effort */ } }
      }
      return { ok: true, reply: { type: 'auth-ok', protocol: NATIVE_PROTOCOL, extensionId: this.extensionId, version: this.extensionVersion }, authenticated: true };
    }
    if (!this.authenticated) return { ok: false, error: { code: 'EXT_NOT_AUTHENTICATED', message: 'handshake not completed' }, fatal: false };
    return { ok: true, passthrough: true, authenticated: true };
  }
}

// 扩展侧：生成 hello、处理 challenge、计算 proof、确认 auth-ok 后持久化密钥。
export class ExtensionHandshake {
  constructor({ extensionId, version = '', secret = null, onSecret = null } = {}) {
    this.extensionId = String(extensionId || '');
    this.version = String(version || '');
    this.secret = hasUsableSecret(secret) ? String(secret) : null;
    this._wasPaired = Boolean(this.secret);
    this.onSecret = onSecret;
    this.authenticated = false;
    this.lastNonce = null;
    this.lastError = null;
  }

  createHello() {
    if (!this.secret) this.secret = randomBytesBase64(32);
    const msg = { type: 'hello', protocol: NATIVE_PROTOCOL, extensionId: this.extensionId, version: this.version };
    if (!this._wasPaired) msg.pairSecret = this.secret;
    return msg;
  }

  markPaired() {
    this._wasPaired = true;
  }

  async handleMessage(msg) {
    if (!msg || typeof msg !== 'object') return { ok: false, error: { code: 'EXT_BAD_MESSAGE', message: 'invalid message' } };
    if (msg.type === 'challenge') {
      if (msg.protocol !== NATIVE_PROTOCOL) return { ok: false, error: { code: 'EXT_BAD_PROTOCOL', message: 'challenge protocol mismatch' } };
      if (msg.alg && msg.alg !== HANDSHAKE_ALG) return { ok: false, error: { code: 'EXT_BAD_ALG', message: 'unsupported challenge algorithm' } };
      if (!hasUsableSecret(msg.nonce) && !msg.nonce) return { ok: false, error: { code: 'EXT_BAD_CHALLENGE', message: 'missing nonce' } };
      this.lastNonce = String(msg.nonce);
      const proof = await computeProof(this.secret, this.extensionId, this.lastNonce);
      return { ok: true, reply: { type: 'proof', protocol: NATIVE_PROTOCOL, extensionId: this.extensionId, proof } };
    }
    if (msg.type === 'auth-ok') {
      this.authenticated = true;
      this._wasPaired = true;
      if (typeof this.onSecret === 'function') { try { await this.onSecret(this.secret); } catch { /* ignore */ } }
      return { ok: true, authenticated: true };
    }
    if (msg.type === 'auth-error') {
      this.authenticated = false;
      this.lastError = msg.error || 'auth-error';
      return { ok: false, error: { code: msg.code || 'EXT_AUTH_FAILED', message: String(this.lastError) } };
    }
    if (!this.authenticated) return { ok: false, error: { code: 'EXT_NOT_AUTHENTICATED', message: 'handshake not completed' } };
    return { ok: true, passthrough: true };
  }
}