// 星弦 · 错误模型
// 所有面向模型的错误都用 { code, message, details, hint, retryable } 表达，
// 由 MCP server 转成 isError 结果文本（"XX_CODE: message (hint)"），绝不伪造成功。

export const ERROR_CODES = Object.freeze({
  INVALID_ARGUMENTS: 'XX_INVALID_ARGUMENTS',
  UNKNOWN_TOOL: 'XX_UNKNOWN_TOOL',
  TOOL_DISABLED: 'XX_TOOL_DISABLED',
  DESKTOP_DISABLED: 'XX_DESKTOP_DISABLED',
  BACKEND_START_FAILED: 'XX_BACKEND_START_FAILED',
  BACKEND_TIMEOUT: 'XX_BACKEND_TIMEOUT',
  BACKEND_CRASHED: 'XX_BACKEND_CRASHED',
  BACKEND_BUSY: 'XX_BACKEND_BUSY',
  BACKEND_ERROR: 'XX_BACKEND_ERROR',
  ELEMENT_NOT_FOUND: 'XX_ELEMENT_NOT_FOUND',
  ELEMENT_STALE: 'XX_ELEMENT_STALE',
  WINDOW_NOT_FOUND: 'XX_WINDOW_NOT_FOUND',
  POLICY_DENIED: 'XX_POLICY_DENIED',
  APPROVAL_REQUIRED: 'XX_APPROVAL_REQUIRED',
  APPROVAL_INVALID: 'XX_APPROVAL_INVALID',
  PATH_DENIED: 'XX_PATH_DENIED',
  CONFIRM_REQUIRED: 'XX_CONFIRM_REQUIRED',
  SELF_PROTECTED: 'XX_SELF_PROTECTED',
  EMERGENCY_STOP: 'XX_EMERGENCY_STOP',
  INPUT_OCCLUDED: 'XX_INPUT_OCCLUDED',
  BROWSER_UNAVAILABLE: 'XX_BROWSER_UNAVAILABLE',
  BROWSER_NOT_ATTACHED: 'XX_BROWSER_NOT_ATTACHED',
  BROWSER_ERROR: 'XX_BROWSER_ERROR',
  BROWSER_TIMEOUT: 'XX_BROWSER_TIMEOUT',
  SYSTEM_ERROR: 'XX_SYSTEM_ERROR',
  SYSTEM_TIMEOUT: 'XX_SYSTEM_TIMEOUT',
  SOFT_PAUSED: 'XX_SOFT_PAUSED',
  CANCELLED: 'XX_CANCELLED',
  BATCH_ABORTED: 'XX_BATCH_ABORTED',
  WORKFLOW_ERROR: 'XX_WORKFLOW_ERROR',
  OCR_UNAVAILABLE: 'XX_OCR_UNAVAILABLE',
  INTERNAL: 'XX_INTERNAL',
});

export class XxError extends Error {
  constructor(code, message, options = {}) {
    super(message);
    this.name = 'XxError';
    this.code = code;
    this.details = options.details;
    this.hint = options.hint;
    this.retryable = Boolean(options.retryable);
    this.payload = options.payload;
    if (options.cause) this.cause = options.cause;
  }

  toObject() {
    const out = { code: this.code, message: this.message };
    if (this.hint) out.hint = this.hint;
    if (this.details !== undefined) out.details = this.details;
    if (this.payload !== undefined) out.payload = this.payload;
    if (this.retryable) out.retryable = true;
    return out;
  }

  format() {
    const base = `${this.code}: ${this.message}`;
    const parts = [base];
    if (this.hint) parts.push(`hint: ${this.hint}`);
    if (this.details !== undefined) {
      let detailText;
      try {
        detailText = typeof this.details === 'string' ? this.details : JSON.stringify(this.details);
      } catch {
        detailText = String(this.details);
      }
      if (detailText && detailText.length > 1200) detailText = detailText.slice(0, 1200) + '…';
      parts.push(`details: ${detailText}`);
    }
    return parts.join(' | ');
  }
}

export function xxError(code, message, options) {
  return new XxError(code, message, options);
}

export function isXxError(error) {
  return error instanceof XxError || (error && typeof error === 'object' && typeof error.code === 'string' && error.code.startsWith('XX_'));
}

export function normalizeError(error) {
  if (isXxError(error)) {
    if (error instanceof XxError) return error;
    return new XxError(error.code, error.message ?? String(error), {
      details: error.details, hint: error.hint, retryable: error.retryable, payload: error.payload,
    });
  }
  if (error instanceof Error) {
    const wrapped = new XxError(ERROR_CODES.INTERNAL, error.message || String(error));
    wrapped.stack = error.stack;
    return wrapped;
  }
  return new XxError(ERROR_CODES.INTERNAL, String(error));
}

export function errorResult(error) {
  const normalized = normalizeError(error);
  return {
    isError: true,
    content: [{ type: 'text', text: normalized.format() }],
    structuredContent: { ok: false, error: normalized.toObject() },
  };
}

export function textResult(text, extra = {}) {
  const result = { content: [{ type: 'text', text: String(text ?? '') }] };
  if (extra.structured !== undefined) result.structuredContent = extra.structured;
  if (extra.isError) result.isError = true;
  return result;
}

export function jsonResult(value, extra = {}) {
  const text = extra.text ?? JSON.stringify(value, null, 2);
  const result = { content: [{ type: 'text', text }] };
  result.structuredContent = { ok: extra.isError ? false : true, ...(typeof value === 'object' && value !== null && !Array.isArray(value) ? value : { value }) };
  if (extra.isError) result.isError = true;
  return result;
}

export const SENSITIVE_PATTERNS = Object.freeze([
  { name: 'authorization-header', re: /(authorization\s*[:=]\s*)(?:bearer\s+)?[^\s,;"']+/gi, replace: '$1[redacted]' },
  { name: 'bearer', re: /\b(bearer)\s+[A-Za-z0-9._~+/=-]{8,}/gi, replace: '$1 [redacted]' },
  { name: 'github-token', re: /\b(ghp_[A-Za-z0-9]{12,}|gho_[A-Za-z0-9]{12,}|github_pat_[A-Za-z0-9_]{20,})/g, replace: '[redacted]' },
  { name: 'gitlab-token', re: /\bglpat-[A-Za-z0-9_-]{12,}/g, replace: '[redacted]' },
  { name: 'npm-token', re: /\bnpm_[A-Za-z0-9]{20,}/g, replace: '[redacted]' },
  { name: 'openai-like-key', re: /\bsk-[A-Za-z0-9_-]{12,}/g, replace: '[redacted]' },
  { name: 'slack-token', re: /\bxox[baprs]-[A-Za-z0-9-]{10,}/g, replace: '[redacted]' },
  { name: 'aws-access-key', re: /\bAKIA[0-9A-Z]{16}\b/g, replace: '[redacted]' },
  { name: 'google-api-key', re: /\bAIza[0-9A-Za-z_-]{35}\b/g, replace: '[redacted]' },
  { name: 'jwt', re: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, replace: '[redacted]' },
  { name: 'private-key-block', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, replace: '[redacted-private-key]' },
  { name: 'url-credential', re: /([a-z][a-z0-9+.-]*:\/\/[^:/\s@]+:)([^@\s/]+)(@)/gi, replace: '$1[redacted]$3' },
  { name: 'query-secret', re: /([?&](?:token|key|secret|password|passwd|sig|signature|auth|access_token|api_key)=)[^&\s#]+/gi, replace: '$1[redacted]' },
  { name: 'connection-string', re: /\b(Password|Pwd)=([^;\s"']+)/gi, replace: '$1=[redacted]' },
]);

export function redactText(input, { maxLength = 4096 } = {}) {
  let text = String(input ?? '');
  text = text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
  for (const rule of SENSITIVE_PATTERNS) text = text.replace(rule.re, rule.replace);
  if (maxLength > 0 && text.length > maxLength) text = text.slice(0, maxLength) + `… [truncated ${text.length - maxLength} chars]`;
  return text;
}

// 错误文本统一走同一套脱敏规则（与 audit.mjs 共享，避免两处正则漂移）。
export function redactErrorMessage(message) {
  return redactText(message, { maxLength: 1200 });
}