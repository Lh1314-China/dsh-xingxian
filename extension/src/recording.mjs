// 星弦浏览器扩展 · 录制/回放（时长、事件上限、频率限制、空闲自动断开）
import { redactSecrets, originOfUrl, parseOrigin } from './protocol.mjs';

export const EXT_RECORDING_LIMITS = Object.freeze({
  maxEvents: 2000,
  maxDurationMs: 300000,
  minIntervalMs: 2,
  maxCommandsPerSecond: 40,
  idleStopMs: 180000,
  maxReplaySteps: 2000,
});

export function validateRecordingDoc(doc) {
  if (!doc || typeof doc !== 'object') return { ok: false, reason: 'recording must be an object' };
  if (!Array.isArray(doc.events)) return { ok: false, reason: 'recording.events must be an array' };
  if (doc.events.length > EXT_RECORDING_LIMITS.maxReplaySteps) return { ok: false, reason: 'recording exceeds replay step limit' };
  let previousAt = -Infinity;
  for (let i = 0; i < doc.events.length; i++) {
    const e = doc.events[i];
    if (!e || typeof e !== 'object') return { ok: false, reason: `event ${i} is not an object` };
    if (typeof e.method !== 'string' || !e.method) return { ok: false, reason: `event ${i} missing method` };
    const at = Number(e.at ?? 0);
    if (!Number.isFinite(at) || at < previousAt) return { ok: false, reason: `event ${i} has non-monotonic timestamp` };
    previousAt = at;
    if (e.params !== undefined && (typeof e.params !== 'object' || Array.isArray(e.params))) return { ok: false, reason: `event ${i} params must be object` };
  }
  return { ok: true, count: doc.events.length };
}

export class ExtRecorder {
  constructor({ now = () => Date.now(), limits = {} } = {}) {
    this.now = now;
    this.limits = {
      maxEvents: Math.max(50, Math.min(10000, Number(limits.maxEvents) || EXT_RECORDING_LIMITS.maxEvents)),
      maxDurationMs: Math.max(1000, Math.min(3600000, Number(limits.maxDurationMs) || EXT_RECORDING_LIMITS.maxDurationMs)),
      minIntervalMs: Math.max(0, Math.min(100, Number(limits.minIntervalMs) || EXT_RECORDING_LIMITS.minIntervalMs)),
      maxCommandsPerSecond: Math.max(1, Math.min(500, Number(limits.maxCommandsPerSecond) || EXT_RECORDING_LIMITS.maxCommandsPerSecond)),
      idleStopMs: Math.max(1000, Math.min(3600000, Number(limits.idleStopMs) || EXT_RECORDING_LIMITS.idleStopMs)),
    };
    this.active = null;
    this.documents = new Map();
    this.lastSavedId = null;
  }

  status() {
    if (!this.active) return { active: false, documents: this.documents.size };
    return {
      active: true,
      id: this.active.id,
      tabId: this.active.tabId,
      origin: this.active.origin,
      title: this.active.title,
      events: this.active.events.length,
      maxEvents: this.limits.maxEvents,
      startedAt: this.active.startedAt,
      durationMs: this.now() - this.active.startedAt,
      maxDurationMs: this.limits.maxDurationMs,
      idleMs: this.now() - (this.active.lastEventAt || this.active.startedAt),
      idleStopMs: this.limits.idleStopMs,
      truncated: this.active.truncated,
    };
  }

  start({ tabId = null, origin = '', title = '', id = null } = {}) {
    if (this.active) return { ok: false, error: 'recording already active', activeId: this.active.id };
    const info = parseOrigin(origin);
    const recId = id || `ext-rec-${this.now().toString(36)}-${this.documents.size + 1}`;
    this.active = {
      id: recId,
      tabId: tabId === null ? null : Number(tabId),
      origin: info ? info.origin : String(origin || ''),
      title: String(title || '').slice(0, 200),
      startedAt: this.now(),
      lastEventAt: 0,
      events: [],
      truncated: false,
      truncatedReason: '',
      recentTimestamps: [],
    };
    return { ok: true, id: recId, startedAt: this.active.startedAt };
  }

  record({ method, params = {}, tabId = null, url = '' } = {}) {
    if (!this.active) return { ok: false, skipped: true, reason: 'no active recording' };
    const now = this.now();
    const a = this.active;
    if (this.limits.maxDurationMs > 0 && now - a.startedAt >= this.limits.maxDurationMs) {
      a.truncated = true;
      a.truncatedReason = 'max-duration';
      return { ok: false, skipped: true, reason: 'max duration reached; stop recording' };
    }
    if (a.events.length >= this.limits.maxEvents) {
      a.truncated = true;
      a.truncatedReason = 'max-events';
      return { ok: false, skipped: true, reason: 'max events reached' };
    }
    if (now - a.lastEventAt < this.limits.minIntervalMs) return { ok: false, skipped: true, reason: 'rate-limited-min-interval' };
    a.recentTimestamps = a.recentTimestamps.filter((t) => now - t < 1000);
    if (a.recentTimestamps.length >= this.limits.maxCommandsPerSecond) {
      a.truncated = true;
      a.truncatedReason = 'frequency-limit';
      return { ok: false, skipped: true, reason: 'max commands per second reached' };
    }
    if (a.tabId !== null && tabId !== null && Number(tabId) !== a.tabId) return { ok: false, skipped: true, reason: 'different tab' };
    if (a.origin && url) {
      const o = originOfUrl(url);
      if (o && o !== a.origin) return { ok: false, skipped: true, reason: 'cross-origin navigation skipped' };
    }
    const event = { at: now - a.startedAt, method: String(method), params: redactSecrets(params && typeof params === 'object' ? params : {}), ...(url ? { url: String(url).slice(0, 500) } : {}) };
    a.events.push(event);
    a.lastEventAt = now;
    a.recentTimestamps.push(now);
    return { ok: true, index: a.events.length - 1, count: a.events.length };
  }

  stop({ save = true, reason = 'manual' } = {}) {
    if (!this.active) return { ok: false, error: 'no active recording' };
    const a = this.active;
    const durationMs = this.now() - a.startedAt;
    const doc = {
      id: a.id,
      version: 1,
      tabId: a.tabId,
      origin: a.origin,
      title: a.title,
      startedAt: a.startedAt,
      durationMs,
      events: a.events,
      truncated: a.truncated,
      truncatedReason: a.truncatedReason,
      stopReason: String(reason || 'manual'),
      savedAt: this.now(),
    };
    this.active = null;
    if (save) { this.documents.set(doc.id, doc); this.lastSavedId = doc.id; }
    return { ok: true, recording: doc, count: doc.events.length, truncated: doc.truncated, reason: doc.stopReason };
  }

  autoStopIfIdle({ idleMs = null, save = true } = {}) {
    if (!this.active) return { ok: true, stopped: false, reason: 'no-active-recording' };
    const threshold = Math.max(1000, Number.isFinite(Number(idleMs)) && Number(idleMs) > 0 ? Number(idleMs) : this.limits.idleStopMs);
    const lastActivity = this.active.lastEventAt || this.active.startedAt;
    const idle = this.now() - lastActivity;
    if (idle < threshold) return { ok: true, stopped: false, idleMs: idle, idleStopMs: threshold };
    const stopped = this.stop({ save, reason: 'idle' });
    return { ok: true, stopped: true, idleMs: idle, idleStopMs: threshold, ...stopped };
  }

  get(id) {
    const doc = this.documents.get(String(id));
    return doc ? { ...doc, events: doc.events.map((e) => ({ ...e })) } : null;
  }

  list() {
    return [...this.documents.values()].map((d) => ({ id: d.id, origin: d.origin, title: d.title, eventCount: d.events.length, durationMs: d.durationMs, truncated: d.truncated, savedAt: d.savedAt }));
  }

  remove(id) {
    return this.documents.delete(String(id));
  }

  importDocument(doc) {
    const v = validateRecordingDoc(doc);
    if (!v.ok) return { ok: false, error: v.reason };
    const copy = { id: doc.id || `ext-rec-${this.now().toString(36)}`, version: 1, tabId: doc.tabId ?? null, origin: doc.origin || '', title: doc.title || '', startedAt: doc.startedAt || 0, durationMs: doc.durationMs || 0, events: doc.events.map((e) => ({ ...e })), truncated: doc.truncated === true, truncatedReason: doc.truncatedReason || '', stopReason: doc.stopReason || 'imported', savedAt: doc.savedAt || this.now() };
    this.documents.set(copy.id, copy);
    return { ok: true, id: copy.id };
  }

  async replay(id, { send, tabId = null, url = null, maxDelayMs = 2000, onEvent = null } = {}) {
    const doc = this.documents.get(String(id));
    if (!doc) return { ok: false, error: `recording not found: ${id}` };
    const v = validateRecordingDoc(doc);
    if (!v.ok) return { ok: false, error: v.reason };
    if (typeof send !== 'function') return { ok: false, error: 'replay requires send(method, params, meta)' };
    const results = [];
    let previousAt = 0;
    for (let i = 0; i < doc.events.length; i++) {
      const e = doc.events[i];
      if (doc.origin && url) {
        const cur = originOfUrl(url);
        if (cur && cur !== doc.origin) return { ok: false, error: `replay aborted: origin changed from ${doc.origin} to ${cur}`, step: i, results };
      }
      if (tabId !== null && doc.tabId !== null && Number(tabId) !== doc.tabId) {
        return { ok: false, error: 'replay tabId differs from recorded tabId', step: i, results };
      }
      const delay = Math.min(maxDelayMs, Math.max(0, Number(e.at) - previousAt));
      if (delay > 0 && maxDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, delay));
      previousAt = Number(e.at) || 0;
      try {
        const out = await send(e.method, { ...(e.params || {}) }, { step: i, origin: doc.origin });
        results.push({ index: i, method: e.method, ok: true, result: out });
        if (typeof onEvent === 'function') onEvent({ step: i, method: e.method, ok: true });
      } catch (error) {
        results.push({ index: i, method: e.method, ok: false, error: String(error?.message ?? error) });
        if (typeof onEvent === 'function') onEvent({ step: i, method: e.method, ok: false });
        return { ok: false, error: `replay failed at step ${i}: ${error?.message ?? error}`, step: i, results };
      }
    }
    return { ok: true, steps: results.length, results };
  }
}