// 星弦 · 多会话管理器
// 为同一 Host 下的多个任务会话提供隔离视图：工具范围、并发占位、活动指标、最近错误与事件摘要。
// 注意：不改变安全策略/审批/审计（这些仍全局生效）；会话只做工具范围收敛与可观测性。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { ERROR_CODES, XxError } from './errors.mjs';
import { paths, readJsonSafe, atomicWriteJson } from './paths.mjs';
import { TOOL_NAMES, toolsForPreset, isToolName } from './catalog.mjs';

export const SESSION_LIMITS = Object.freeze({
  maxSessions: 32,
  maxEventsPerSession: 200,
  idleTtlMs: 60 * 60_000,
  maxConcurrentBusy: 16,
});

export function normalizeToolScope(scope, preset = 'full') {
  if (!scope) {
    const list = toolsForPreset(preset);
    return { preset, allowed: list.filter(isToolName), restricted: preset !== 'full' };
  }
  const raw = Array.isArray(scope) ? scope : String(scope).split(/[,\s]+/);
  const allowed = [...new Set(raw.filter(isToolName))];
  return { preset: 'custom', allowed, restricted: true };
}

export class SessionManager {
  constructor({ dir = paths.sessionsDir(), now = () => Date.now(), loadedToolsProvider = null } = {}) {
    this.dir = dir;
    this.now = now;
    this.loadedToolsProvider = loadedToolsProvider;
    this.sessions = new Map();
    this._loadPersisted();
  }

  _file() { return path.join(this.dir, 'sessions.json'); }

  _loadPersisted() {
    const doc = readJsonSafe(this._file(), null);
    if (!doc || !Array.isArray(doc.sessions)) return;
    for (const s of doc.sessions.slice(0, SESSION_LIMITS.maxSessions)) {
      if (!s || typeof s.id !== 'string') continue;
      const stale = this.now() - (s.lastActiveAt || 0) > SESSION_LIMITS.idleTtlMs;
      if (stale || s.closed) continue;
      this.sessions.set(s.id, this._normalizeLoaded(s));
    }
  }

  _normalizeLoaded(s) {
    return {
      id: s.id,
      name: String(s.name ?? '').slice(0, 80),
      createdAt: s.createdAt || this.now(),
      lastActiveAt: s.lastActiveAt || this.now(),
      closed: false,
      toolScope: normalizeToolScope(s.toolScope?.allowed, s.toolScope?.preset),
      busy: false,
      busySince: null,
      callCount: 0,
      errorCount: 0,
      lastTool: null,
      lastError: null,
      events: Array.isArray(s.events) ? s.events.slice(-SESSION_LIMITS.maxEventsPerSession) : [],
      labels: Array.isArray(s.labels) ? s.labels.slice(0, 8).map(String) : [],
    };
  }

  _persist() {
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      const sessions = [...this.sessions.values()].map((s) => ({
        id: s.id, name: s.name, createdAt: s.createdAt, lastActiveAt: s.lastActiveAt, closed: false,
        toolScope: s.toolScope, labels: s.labels, callCount: s.callCount, errorCount: s.errorCount, lastTool: s.lastTool,
      }));
      atomicWriteJson(this._file(), { format: 'xingxian-sessions/1', updatedAt: this.now(), sessions });
    } catch { /* 持久化失败不影响内存会话 */ }
  }

  pruneIdle() {
    const now = this.now();
    let removed = 0;
    for (const [id, s] of this.sessions) {
      if (now - s.lastActiveAt > SESSION_LIMITS.idleTtlMs && !s.busy) {
        this.sessions.delete(id);
        removed++;
      }
    }
    return removed;
  }

  create({ name = '', toolScope = null, preset = 'full', labels = [], sessionId = null } = {}) {
    this.pruneIdle();
    if (this.sessions.size >= SESSION_LIMITS.maxSessions) {
      throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, `too many active sessions (max ${SESSION_LIMITS.maxSessions})`);
    }
    let id = sessionId;
    if (id !== null) {
      if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{3,48}$/.test(id)) throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, 'invalid sessionId');
      if (this.sessions.has(id)) throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, `session already exists: ${id}`);
    } else {
      id = `ses-${crypto.randomBytes(5).toString('hex')}`;
    }
    const scope = normalizeToolScope(toolScope, preset);
    if (scope.allowed.length === 0) throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, 'toolScope resolved to empty tool set');
    const s = {
      id,
      name: String(name || id).slice(0, 80),
      createdAt: this.now(),
      lastActiveAt: this.now(),
      closed: false,
      toolScope: scope,
      busy: false,
      busySince: null,
      callCount: 0,
      errorCount: 0,
      lastTool: null,
      lastError: null,
      events: [],
      labels: Array.isArray(labels) ? labels.slice(0, 8).map(String) : [],
    };
    this.sessions.set(id, s);
    this._persist();
    return this.view(s);
  }

  get(id) {
    if (!id) return null;
    const s = this.sessions.get(String(id));
    if (!s) return null;
    if (this.now() - s.lastActiveAt > SESSION_LIMITS.idleTtlMs && !s.busy) {
      this.sessions.delete(String(id));
      return null;
    }
    return s;
  }

  _event(s, type, data = {}) {
    s.events.push({ at: this.now(), type, ...data });
    if (s.events.length > SESSION_LIMITS.maxEventsPerSession) s.events.splice(0, s.events.length - SESSION_LIMITS.maxEventsPerSession);
  }

  touch(id) {
    const s = this.get(id);
    if (!s) return false;
    s.lastActiveAt = this.now();
    return true;
  }

  isToolAllowed(id, tool) {
    const s = this.get(id);
    if (!s) return { allowed: false, reason: 'session not found' };
    if (s.toolScope.preset === 'full' && !s.toolScope.restricted) return { allowed: true };
    return { allowed: s.toolScope.allowed.includes(tool), reason: s.toolScope.allowed.includes(tool) ? '' : `tool ${tool} not in session scope` };
  }

  beginCall(id, tool) {
    const s = this.get(id);
    if (!s) throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, `session not found: ${id}`);
    const check = this.isToolAllowed(id, tool);
    if (!check.allowed) throw new XxError(ERROR_CODES.POLICY_DENIED, check.reason, { hint: '该会话的工具范围不包含此工具。' });
    if (s.busy) throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, `session ${id} already has an in-flight call`);
    const busyCount = [...this.sessions.values()].filter((x) => x.busy).length;
    if (busyCount >= SESSION_LIMITS.maxConcurrentBusy) throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, 'too many concurrent session calls');
    s.busy = true;
    s.busySince = this.now();
    s.callCount++;
    s.lastTool = tool;
    s.lastActiveAt = this.now();
    this._event(s, 'call-begin', { tool });
    return s;
  }

  endCall(id, tool, { ok = true, error = null, durationMs = null } = {}) {
    const s = this.get(id);
    if (!s) return false;
    s.busy = false;
    s.busySince = null;
    s.lastActiveAt = this.now();
    if (!ok) {
      s.errorCount++;
      s.lastError = { tool, message: String(error ?? 'error').slice(0, 300), at: this.now() };
    }
    this._event(s, 'call-end', { tool, ok, durationMs: durationMs ?? null, ...(ok ? {} : { error: String(error ?? '').slice(0, 160) }) });
    return true;
  }

  recordObservation(id, observation) {
    const s = this.get(id);
    if (!s) return false;
    s.lastActiveAt = this.now();
    this._event(s, 'observation', { observation: String(observation ?? '').slice(0, 200) });
    return true;
  }

  close(id, { releaseBusy = false } = {}) {
    const s = this.get(id);
    if (!s) return { closed: false };
    if (s.busy && !releaseBusy) throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, `session ${id} is busy; pass releaseBusy=true to force close`);
    this.sessions.delete(id);
    this._persist();
    return { closed: true, id };
  }

  view(s) {
    return {
      id: s.id,
      name: s.name,
      createdAt: s.createdAt,
      lastActiveAt: s.lastActiveAt,
      busy: s.busy,
      busySince: s.busySince,
      callCount: s.callCount,
      errorCount: s.errorCount,
      lastTool: s.lastTool,
      lastError: s.lastError,
      toolScope: { preset: s.toolScope.preset, restricted: s.toolScope.restricted, allowedCount: s.toolScope.allowed.length, allowed: s.toolScope.allowed.slice(0, 40) },
      labels: s.labels,
      recentEvents: s.events.slice(-10),
    };
  }

  list({ includeClosed = false } = {}) {
    this.pruneIdle();
    const items = [...this.sessions.values()].map((s) => this.view(s));
    return { sessions: items, active: items.filter((s) => s.busy).length, total: items.length, includeClosed };
  }

  summary() {
    const all = [...this.sessions.values()];
    const byTool = {};
    for (const s of all) if (s.lastTool) byTool[s.lastTool] = (byTool[s.lastTool] || 0) + 1;
    return {
      ok: true,
      total: all.length,
      busy: all.filter((s) => s.busy).length,
      totalCalls: all.reduce((a, s) => a + s.callCount, 0),
      totalErrors: all.reduce((a, s) => a + s.errorCount, 0),
      byTool,
      sessions: all.map((s) => ({ id: s.id, name: s.name, busy: s.busy, calls: s.callCount, errors: s.errorCount, tools: s.toolScope.allowed.length })),
      limits: SESSION_LIMITS,
    };
  }

  toolsFor(id) {
    const s = this.get(id);
    if (!s) return [];
    if (!s.toolScope.restricted) return [...TOOL_NAMES];
    return s.toolScope.allowed.slice();
  }
}