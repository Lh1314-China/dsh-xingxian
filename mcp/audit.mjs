// 星弦 · 审计（JSONL，不可关闭，参数脱敏 + 长度截断 + 失败可见）
// 文件：<dataRoot>/audit.jsonl；有副作用操作另写 <dataRoot>/audit-wal.jsonl（执行前回执）
// 语义：
//   - 写失败不静默：第一次在 stderr 告警一次，并在结果中带 auditWarning
//   - 参数脱敏：敏感键名整值替换 + 常见 token/凭据前缀正则 + 控制字符清理
//   - 长度截断：单字段、数组、整条记录都有上限；可配置

import fs from 'node:fs';
import path from 'node:path';
import { paths, ensureDataDirs } from './paths.mjs';
import { SENSITIVE_PATTERNS, redactText } from './errors.mjs';

export { SENSITIVE_PATTERNS, redactText };

export const AUDIT_SCHEMA_VERSION = 1;

export const SENSITIVE_KEYS = Object.freeze([
  'password', 'passwd', 'pwd', 'passphrase', 'secret', 'token', 'accesstoken', 'refreshtoken',
  'apikey', 'api_key', 'authorization', 'auth', 'cookie', 'set-cookie', 'credential', 'credentials',
  'privatekey', 'private_key', 'sessionid', 'session_id', 'clientsecret', 'client_secret',
  'bearer', 'x-api-key', 'x-auth-token', 'otp', 'pin', 'cvv', 'cardnumber', 'card_number',
]);

// 敏感键名：按单词边界（camelCase/下划线/连字符）判断，避免 oauth/author 等误伤。
const SENSITIVE_WORD_SET = new Set(['password', 'passwd', 'pwd', 'passphrase', 'secret', 'token', 'apikey', 'authorization', 'auth', 'cookie', 'credential', 'credentials', 'privatekey', 'sessionid', 'clientsecret', 'bearer', 'otp', 'pin', 'cvv', 'cardnumber']);
const SENSITIVE_EXACT_SET = new Set(SENSITIVE_KEYS.map((s) => s.replace(/[-_]/g, '')));

function isSensitiveKey(key) {
  const original = String(key);
  const compact = original.toLowerCase().replace(/[-_\s]/g, '');
  if (SENSITIVE_EXACT_SET.has(compact)) return true;
  const words = original
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  return words.some((w) => SENSITIVE_WORD_SET.has(w));
}

function redactValue(value, { depth, maxDepth, maxString, maxArray, maxKeys, seen }) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'boolean' || typeof value === 'number') return value;
  if (typeof value === 'string') return redactText(value, { maxLength: maxString });
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'function' || typeof value === 'symbol') return String(value);
  if (depth >= maxDepth) return '[max-depth]';
  if (seen.has(value)) return '[circular]';
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const out = value.slice(0, maxArray).map((item) => redactValue(item, { depth: depth + 1, maxDepth, maxString, maxArray, maxKeys, seen }));
      if (value.length > maxArray) out.push(`[+${value.length - maxArray} more items]`);
      return out;
    }
    if (value instanceof Error) {
      return redactValue({ name: value.name, message: value.message, code: value.code }, { depth, maxDepth, maxString, maxArray, maxKeys, seen });
    }
    const out = {};
    const keys = Object.keys(value);
    for (let i = 0; i < keys.length && i < maxKeys; i++) {
      const key = keys[i];
      const item = value[key];
      if (isSensitiveKey(key) && item !== undefined && item !== null && typeof item !== 'object') {
        out[key] = item === '' ? '' : '[redacted]';
      } else if (isSensitiveKey(key) && item && typeof item === 'object') {
        out[key] = '[redacted-object]';
      } else {
        out[key] = redactValue(item, { depth: depth + 1, maxDepth, maxString, maxArray, maxKeys, seen });
      }
    }
    if (keys.length > maxKeys) out.__truncatedKeys = keys.length - maxKeys;
    return out;
  } finally {
    seen.delete(value);
  }
}

export function redactArgs(args, options = {}) {
  const cfg = {
    maxDepth: options.maxDepth ?? 6,
    maxString: options.maxString ?? 1024,
    maxArray: options.maxArray ?? 50,
    maxKeys: options.maxKeys ?? 60,
  };
  return redactValue(args ?? {}, { depth: 0, seen: new Set(), ...cfg });
}

export function truncateEntry(entry, maxJsonBytes = 16384) {
  let text = JSON.stringify(entry);
  if (Buffer.byteLength(text, 'utf8') <= maxJsonBytes) return entry;
  const clone = { ...entry, truncated: true };
  clone.args = '[truncated-entry-args]';
  if (clone.error && String(clone.error).length > 512) clone.error = String(clone.error).slice(0, 512) + '…';
  text = JSON.stringify(clone);
  if (Buffer.byteLength(text, 'utf8') <= maxJsonBytes) return clone;
  return { ts: entry.ts, seq: entry.seq, kind: entry.kind, tool: entry.tool, ok: entry.ok, code: entry.code, truncated: true };
}

function finiteNumber(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

export class AuditLogger {
  constructor({ file = paths.auditFile(), walFile = paths.auditWalFile(), maxBytes = 4 * 1024 * 1024, stderr = process.stderr, clock = () => Date.now() } = {}) {
    this.file = file;
    this.walFile = walFile;
    this.maxQueryBytes = maxBytes;
    this.stderr = stderr;
    this.clock = clock;
    this.seq = 0;
    this.warnedFiles = new Set();
    this.lastWarning = null;
    this.writes = 0;
    this.failures = 0;
    this.lockFile = path.join(path.dirname(file), '.audit.lock');
  }

  get writeFailureWarned() { return this.warnedFiles.size > 0; }

  _warnOnce(file, message) {
    this.lastWarning = `audit write failed: ${message}`;
    if (this.warnedFiles.has(file)) return;
    this.warnedFiles.add(file);
    try { this.stderr.write(`[dsh-xingxian] audit write failed for ${path.basename(file)} (this warning appears once per file): ${message}\n`); } catch { /* stderr 不可用 */ }
  }

  _isPidAlive(pid) {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    if (pid === process.pid) return true;
    try { process.kill(pid, 0); return true; } catch (error) { return error?.code === 'EPERM'; }
  }

  _tryRemoveStaleLock({ staleMs = 30000 } = {}) {
    try {
      const st = fs.statSync(this.lockFile);
      const age = Date.now() - st.mtimeMs;
      let meta = null;
      try { meta = JSON.parse(fs.readFileSync(this.lockFile, 'utf8')); } catch { /* 半写/旧格式锁按 mtime 判断 */ }
      const pidDead = meta && Number.isInteger(meta.pid) ? !this._isPidAlive(meta.pid) : false;
      const stale = age > staleMs || (pidDead && age > 1000);
      if (!stale) return false;
      // 二次确认 mtime 未变，减少多进程同时抢占时误删新锁的概率。
      const st2 = fs.statSync(this.lockFile);
      if (st2.mtimeMs !== st.mtimeMs) return false;
      fs.rmSync(this.lockFile, { force: true });
      return true;
    } catch { return false; }
  }

  _withFileLock(fn, { retries = 40, waitMs = 10, require = false, staleMs = 30000 } = {}) {
    try { fs.mkdirSync(path.dirname(this.lockFile), { recursive: true }); } catch { /* ignore */ }
    let fd = null;
    for (let i = 0; i < retries; i++) {
      try {
        fd = fs.openSync(this.lockFile, 'wx');
        try { fs.writeFileSync(this.lockFile, JSON.stringify({ pid: process.pid, at: Date.now() }), 'utf8'); } catch { /* metadata 写失败仍持有锁 */ }
        break;
      } catch (error) {
        if (error?.code !== 'EEXIST') break;
        if (this._tryRemoveStaleLock({ staleMs })) continue;
        try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, waitMs); } catch { /* 非共享内存环境退化为忙等 */ }
      }
    }
    const locked = fd !== null;
    try {
      if (!locked && require) {
        const err = new Error('audit lock is busy');
        err.code = 'XX_AUDIT_LOCK_BUSY';
        throw err;
      }
      return fn(locked);
    } finally {
      if (fd !== null) {
        try { fs.closeSync(fd); } catch { /* ignore */ }
        try { fs.rmSync(this.lockFile, { force: true }); } catch { /* ignore */ }
      }
    }
  }

  _append(file, entry) {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const line = JSON.stringify(entry) + '\n';
      // 拿不到锁必须失败返回，绝不无锁并发写（WAL/审计完整性优先）。
      this._withFileLock(() => { fs.appendFileSync(file, line, { encoding: 'utf8' }); }, { require: true });
      this.writes++;
      return { ok: true };
    } catch (error) {
      this.failures++;
      const msg = error?.code === 'XX_AUDIT_LOCK_BUSY' ? 'audit lock is busy (another writer holds .audit.lock)' : `${error.code || 'ERROR'}: ${error.message}`;
      this._warnOnce(file, msg);
      return { ok: false, warning: `audit write failed: ${msg}` };
    }
  }

  record(kind, payload = {}) {
    this.seq++;
    const ts = finiteNumber(payload.ts, this.clock());
    const safePayload = redactArgs(payload);
    const entry = truncateEntry({
      v: AUDIT_SCHEMA_VERSION,
      ...safePayload,
      ts,
      iso: new Date(ts).toISOString(),
      seq: this.seq,
      pid: process.pid,
      kind: String(kind || 'event').slice(0, 64),
    });
    return this._append(this.file, entry);
  }

  toolStart(tool, args, meta = {}) {
    this.seq++;
    const ts = this.clock();
    const receipt = {
      v: AUDIT_SCHEMA_VERSION,
      ts,
      iso: new Date(ts).toISOString(),
      seq: this.seq,
      pid: process.pid,
      kind: 'tool-start',
      tool,
      argsDigest: meta.argsDigest,
      mode: meta.mode,
      quota: meta.quota,
      sideEffects: Boolean(meta.sideEffects),
    };
    if (meta.sideEffects) {
      const wal = this._append(this.walFile, receipt);
      return { seq: this.seq, walOk: wal.ok, walWarning: wal.warning };
    }
    return { seq: this.seq, walOk: true };
  }

  toolEnd({ tool, args, ok, durationMs, code, error, softLimit, meta = {}, receipt = null, resultBytes = 0 }) {
    const payload = {
      tool,
      ok: Boolean(ok),
      durationMs: Math.round(Math.max(0, finiteNumber(durationMs, 0)) * 10) / 10,
      args: redactArgs(args),
      mode: meta.mode,
      quota: meta.quota,
      receipt: receipt?.seq,
      resultBytes: Math.max(0, Math.round(finiteNumber(resultBytes, 0))),
      ...(code ? { code } : {}),
      ...(error ? { error: redactText(error, { maxLength: 1024 }) } : {}),
      ...(softLimit ? { softLimit } : {}),
      ...(meta.extra ? redactArgs(meta.extra) : {}),
    };
    const res = this.record('tool', payload);
    if (!res.ok) payload.auditWarning = res.warning;
    return res;
  }

  recordModeChange(previous, next, meta = {}) {
    return this.record('mode', {
      previous,
      next,
      changedBy: meta.changedBy || 'ui',
      reason: meta.reason ? redactText(meta.reason, { maxLength: 240 }) : undefined,
      reminder: 'safe/free 切换只能由用户 UI 发起',
    });
  }

  recordQuotaChange(previous, next, meta = {}) {
    return this.record('quota', {
      previous,
      next,
      changedBy: meta.changedBy || 'ui',
      reason: meta.reason ? redactText(meta.reason, { maxLength: 240 }) : undefined,
    });
  }

  recordSoftLimit(entry, tool = null) {
    return this.record('soft-limit', { tool, softLimit: entry });
  }

  recordPolicy(tool, verdict, args) {
    return this.record(verdict.kind === 'allow' ? 'policy-allow' : 'policy-block', {
      tool,
      verdict: verdict.kind,
      rule: verdict.rule,
      reason: verdict.reason,
      args: redactArgs(args, { maxString: 256 }),
    });
  }

  recordSettingsChange(changedKeys, meta = {}) {
    return this.record('settings', {
      keys: Array.isArray(changedKeys) ? changedKeys.slice(0, 64) : [],
      changedBy: meta.changedBy || 'ui',
    });
  }

  // 查询：从尾部按块读取，避免把整个大日志读进内存
  query({ limit = 50, kind = null, tool = null, ok = null, since = null } = {}) {
    const maxLimit = Math.min(500, Math.max(1, Number(limit) || 50));
    const capBytes = this.maxQueryBytes;
    let entries = [];
    let bytesRead = 0;
    let truncated = false;
    let stat = null;
    try { stat = fs.statSync(this.file); } catch { return { entries: [], total: 0, file: this.file, exists: false, truncated: false, bytesRead: 0 }; }
    let position = stat.size;
    const chunkSize = 64 * 1024;
    let remainder = '';
    const maxScan = Math.max(capBytes * 4, 2 * 1024 * 1024);
    const considerLine = (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let parsed;
      try { parsed = JSON.parse(trimmed); } catch { return; }
      if (parsed.kind === 'tool-start') return;
      if (kind && parsed.kind !== kind) return;
      if (tool && parsed.tool !== tool) return;
      if (ok !== null && Boolean(parsed.ok) !== Boolean(ok)) return;
      if (since != null && finiteNumber(parsed.ts, 0) < Number(since)) return;
      entries.push(parsed);
    };
    while (position > 0 && bytesRead < maxScan && entries.length < maxLimit * 4) {
      const size = Math.min(chunkSize, position);
      position -= size;
      const fd = fs.openSync(this.file, 'r');
      let chunk;
      try {
        chunk = Buffer.alloc(size);
        fs.readSync(fd, chunk, 0, size, position);
      } finally {
        fs.closeSync(fd);
      }
      bytesRead += size;
      const text = chunk.toString('utf8') + remainder;
      const lines = text.split('\n');
      remainder = lines.shift() ?? '';
      for (let i = lines.length - 1; i >= 0; i--) {
        considerLine(lines[i]);
      }
      if (bytesRead >= capBytes) { truncated = true; break; }
    }
    if (position <= 0 && remainder.trim()) considerLine(remainder);
    entries = entries.reverse();
    if (entries.length > maxLimit) { entries = entries.slice(entries.length - maxLimit); truncated = true; }
    return {
      entries,
      total: entries.length,
      file: this.file,
      exists: true,
      sizeBytes: stat.size,
      truncated,
      bytesRead,
    };
  }

  tail(limit = 20) {
    return this.query({ limit }).entries;
  }

  _pruneUnderLock(cutoff, now) {
    let raw;
    try { raw = fs.readFileSync(this.file, 'utf8'); } catch { return { removed: 0, kept: 0 }; }
    const lines = raw.split('\n');
    const kept = [];
    let removed = 0;
    for (const line of lines) {
      if (!line.trim()) continue;
      let parsed = null;
      try { parsed = JSON.parse(line); } catch { kept.push(line); continue; }
      if (finiteNumber(parsed.ts, now) < cutoff) removed++;
      else kept.push(line);
    }
    if (removed > 0) {
      const tmp = `${this.file}.${process.pid}.${Date.now()}.prune.tmp`;
      fs.writeFileSync(tmp, kept.join('\n') + (kept.length ? '\n' : ''), 'utf8');
      try { fs.renameSync(tmp, this.file); } catch { try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ } }
    }
    return { removed, kept: kept.length };
  }

  // 清理超过保留天数的旧行（重写文件；保留最近内容）；陈旧锁会在 _withFileLock 内被抢占清理。
  pruneOlderThan(days, { now = Date.now() } = {}) {
    const maxAgeMs = Math.max(1, Number(days) || 30) * 86_400_000;
    const cutoff = now - maxAgeMs;
    return this._withFileLock((locked) => {
      if (!locked) return { removed: 0, kept: 0, skipped: 'lock-busy' };
      return this._pruneUnderLock(cutoff, now);
    }, { retries: 20, staleMs: 30000 });
  }

  status() {
    let sizeBytes = 0;
    let exists = false;
    try { const st = fs.statSync(this.file); sizeBytes = st.size; exists = true; } catch { /* missing */ }
    return {
      file: this.file,
      walFile: this.walFile,
      exists,
      sizeBytes,
      writes: this.writes,
      failures: this.failures,
      writeFailureWarned: this.warnedFiles.size > 0,
      warnedFiles: [...this.warnedFiles],
      lastWarning: this.lastWarning,
      queryCapBytes: this.maxQueryBytes,
    };
  }
}

export function createAuditLogger(options = {}) {
  try { ensureDataDirs(); } catch { /* 写入时再报 */ }
  return new AuditLogger(options);
}

export function summarizeAudit(entries) {
  const byTool = {};
  let ok = 0;
  let failed = 0;
  let totalMs = 0;
  for (const e of entries) {
    if (e.kind !== 'tool') continue;
    const key = e.tool || 'unknown';
    byTool[key] = byTool[key] || { calls: 0, ok: 0, failed: 0, totalMs: 0 };
    byTool[key].calls++;
    if (e.ok) { byTool[key].ok++; ok++; } else { byTool[key].failed++; failed++; }
    const ms = finiteNumber(e.durationMs, 0);
    byTool[key].totalMs += ms;
    totalMs += ms;
  }
  for (const stat of Object.values(byTool)) {
    stat.avgMs = stat.calls ? Math.round((stat.totalMs / stat.calls) * 10) / 10 : 0;
    delete stat.totalMs;
  }
  return { calls: ok + failed, ok, failed, avgMs: ok + failed ? Math.round((totalMs / (ok + failed)) * 10) / 10 : 0, byTool };
}