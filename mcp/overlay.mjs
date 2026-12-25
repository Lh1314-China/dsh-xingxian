// 星弦 · 活动进度 / 浮窗指示器
// Node 侧维护活动记录、任务进度与状态快照；可选启动 Windows 顶层浮窗脚本（scripts/xingxian-overlay.ps1）
// 显示当前任务、进度、急停/软暂停/接管提示。浮窗只读展示，不接受输入，不改变策略。

import fs from 'node:fs';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { paths, readJsonSafe, atomicWriteJson } from './paths.mjs';
import { ERROR_CODES, XxError } from './errors.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(HERE, '..');
export const OVERLAY_SCRIPT = path.join(PLUGIN_ROOT, 'scripts', 'xingxian-overlay.ps1');

export const OVERLAY_LIMITS = Object.freeze({
  maxActivities: 100,
  maxTasks: 24,
  maxTitleChars: 160,
  maxSteps: 500,
  refreshMs: 400,
});

export function clampPercent(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(100, Math.round(n)));
}

export class OverlayManager {
  constructor({ dir = paths.overlaysDir(), now = () => Date.now(), scriptPath = OVERLAY_SCRIPT } = {}) {
    this.dir = dir;
    this.stateFile = path.join(dir, 'overlay-state.json');
    this.procFile = path.join(dir, 'overlay-proc.json');
    this.now = now;
    this.scriptPath = scriptPath;
    this.activities = [];
    this.tasks = [];
    this.proc = null;
    this.visible = false;
    this.mode = 'idle';
    this.hint = '';
    this._restore();
  }

  _restore() {
    const doc = readJsonSafe(this.stateFile, null);
    if (!doc || typeof doc !== 'object') return;
    if (Array.isArray(doc.tasks)) this.tasks = doc.tasks.slice(0, OVERLAY_LIMITS.maxTasks);
    if (Array.isArray(doc.activities)) this.activities = doc.activities.slice(-OVERLAY_LIMITS.maxActivities);
    this.mode = typeof doc.mode === 'string' ? doc.mode : 'idle';
    this.hint = typeof doc.hint === 'string' ? doc.hint.slice(0, 300) : '';
  }

  _persist() {
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      atomicWriteJson(this.stateFile, this.snapshot());
    } catch { /* 状态持久化失败不阻塞主流程 */ }
  }

  recordActivity({ tool = '', summary = '', kind = 'tool', ok = true, durationMs = null, sessionId = null } = {}) {
    const item = {
      id: `act-${this.now().toString(36)}-${(this.activities.length % 1000).toString(36)}`,
      at: this.now(),
      kind: String(kind).slice(0, 24),
      tool: String(tool).slice(0, 48),
      summary: String(summary ?? '').replace(/\s+/g, ' ').slice(0, 200),
      ok: ok !== false,
      durationMs: Number.isFinite(Number(durationMs)) ? Math.max(0, Math.round(Number(durationMs))) : null,
      sessionId: sessionId ? String(sessionId) : null,
    };
    this.activities.push(item);
    if (this.activities.length > OVERLAY_LIMITS.maxActivities) this.activities.splice(0, this.activities.length - OVERLAY_LIMITS.maxActivities);
    this._persist();
    return item;
  }

  startTask({ id = null, title, totalSteps = null, steps = null } = {}) {
    const cleanTitle = String(title ?? '').replace(/\s+/g, ' ').trim().slice(0, OVERLAY_LIMITS.maxTitleChars);
    if (!cleanTitle) throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, 'task title required');
    if (this.tasks.length >= OVERLAY_LIMITS.maxTasks) {
      const done = this.tasks.findIndex((t) => t.status !== 'running');
      if (done >= 0) this.tasks.splice(done, 1);
      else throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, `too many active tasks (max ${OVERLAY_LIMITS.maxTasks})`);
    }
    const taskId = id ? String(id).slice(0, 64) : `task-${this.now().toString(36)}-${this.tasks.length}`;
    if (this.tasks.some((t) => t.id === taskId)) throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, `task already exists: ${taskId}`);
    const stepList = Array.isArray(steps) ? steps.slice(0, OVERLAY_LIMITS.maxSteps).map((s, i) => ({ index: i, title: String(typeof s === 'string' ? s : s?.title ?? `步骤 ${i + 1}`).slice(0, 120), status: 'pending' })) : [];
    const total = Math.max(0, Math.min(OVERLAY_LIMITS.maxSteps, Number(totalSteps) || stepList.length || 0));
    const task = { id: taskId, title: cleanTitle, status: 'running', totalSteps: total, completedSteps: 0, percent: 0, currentStep: '', startedAt: this.now(), updatedAt: this.now(), finishedAt: null, steps: stepList, error: null };
    this.tasks.push(task);
    this.mode = 'working';
    this.hint = cleanTitle;
    this._persist();
    return { ok: true, task: { ...task } };
  }

  updateTask(id, { completedSteps = null, percent = null, currentStep = null, title = null } = {}) {
    const task = this.tasks.find((t) => t.id === String(id));
    if (!task) throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, `task not found: ${id}`);
    if (task.status !== 'running') throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, `task is not running: ${id}`);
    if (title) task.title = String(title).replace(/\s+/g, ' ').slice(0, OVERLAY_LIMITS.maxTitleChars);
    if (currentStep !== null) task.currentStep = String(currentStep).slice(0, 160);
    if (completedSteps !== null) {
      const done = Math.max(0, Math.min(task.totalSteps || OVERLAY_LIMITS.maxSteps, Math.round(Number(completedSteps) || 0)));
      task.completedSteps = done;
      task.steps.forEach((s, i) => { if (i < done) s.status = 'done'; else if (i === done) s.status = 'active'; });
      if (task.totalSteps > 0) task.percent = clampPercent((done / task.totalSteps) * 100);
    }
    if (percent !== null) task.percent = clampPercent(percent);
    task.updatedAt = this.now();
    this._persist();
    return { ok: true, task: { ...task } };
  }

  finishTask(id, { ok = true, error = null } = {}) {
    const task = this.tasks.find((t) => t.id === String(id));
    if (!task) throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, `task not found: ${id}`);
    task.status = ok ? 'done' : 'failed';
    task.percent = ok ? 100 : task.percent;
    if (ok) task.completedSteps = task.totalSteps || task.completedSteps;
    task.error = ok ? null : String(error ?? 'failed').slice(0, 300);
    task.finishedAt = this.now();
    task.updatedAt = this.now();
    const running = this.tasks.filter((t) => t.status === 'running');
    if (running.length === 0) { this.mode = 'idle'; this.hint = ''; }
    else { this.hint = running[running.length - 1].title; }
    this._persist();
    return { ok: true, task: { ...task } };
  }

  setHint({ mode = null, hint = '', visible = null } = {}) {
    if (mode !== null) this.mode = String(mode).slice(0, 32);
    if (hint !== undefined && hint !== null) this.hint = String(hint).replace(/\s+/g, ' ').slice(0, 300);
    if (visible !== null) this.visible = visible === true;
    this._persist();
    return { ok: true, mode: this.mode, hint: this.hint, visible: this.visible };
  }

  clearFinished() {
    const before = this.tasks.length;
    this.tasks = this.tasks.filter((t) => t.status === 'running');
    this._persist();
    return { ok: true, removed: before - this.tasks.length };
  }

  snapshot() {
    const running = this.tasks.filter((t) => t.status === 'running');
    const last = this.activities[this.activities.length - 1] ?? null;
    return {
      ok: true,
      visible: this.visible,
      mode: this.mode,
      hint: this.hint,
      runningCount: running.length,
      currentTask: running.length ? { id: running[running.length - 1].id, title: running[running.length - 1].title, percent: running[running.length - 1].percent } : null,
      tasks: this.tasks.map((t) => ({ ...t })),
      recentActivities: this.activities.slice(-12),
      lastActivity: last,
      updatedAt: this.now(),
      overlayRunning: this._isProcAlive(),
      scriptPath: this.scriptPath,
    };
  }

  _isProcAlive() {
    if (!this.proc || !this.proc.pid) return false;
    try { process.kill(this.proc.pid, 0); return true; } catch { return false; }
  }

  async launchOverlay({ width = 340, height = 120 } = {}) {
    if (process.platform !== 'win32') return { ok: false, launched: false, reason: 'overlay requires Windows desktop' };
    if (!fs.existsSync(this.scriptPath)) return { ok: false, launched: false, reason: 'overlay script missing' };
    if (this._isProcAlive()) { this.visible = true; return { ok: true, launched: false, alreadyRunning: true, pid: this.proc.pid }; }
    this._persist();
    const ps = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const child = spawn(ps, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-STA', '-File', this.scriptPath, '-StateFile', this.stateFile, '-Width', String(Math.max(240, Math.min(800, Number(width) || 340))), '-Height', String(Math.max(80, Math.min(400, Number(height) || 120)))], { detached: true, stdio: 'ignore', windowsHide: true });
    child.unref();
    this.proc = { pid: child.pid, at: this.now() };
    this.visible = true;
    try { fs.mkdirSync(this.dir, { recursive: true }); atomicWriteJson(this.procFile, this.proc); } catch { /* ignore */ }
    return { ok: true, launched: true, pid: child.pid };
  }

  closeOverlay() {
    let stopped = false;
    if (this._isProcAlive()) {
      try { process.kill(this.proc.pid); stopped = true; } catch { /* ignore */ }
    }
    const saved = readJsonSafe(this.procFile, null);
    if (saved?.pid && saved.pid !== this.proc?.pid) {
      try { process.kill(saved.pid, 0); process.kill(saved.pid); stopped = true; } catch { /* ignore */ }
    }
    this.proc = null;
    this.visible = false;
    try { fs.rmSync(this.procFile, { force: true }); } catch { /* ignore */ }
    this._persist();
    return { ok: true, stopped, visible: false };
  }

  async selfTestOverlayScript() {
    if (!fs.existsSync(this.scriptPath)) return { ok: false, reason: 'script missing' };
    if (process.platform !== 'win32') return { ok: false, reason: 'windows only' };
    const ps = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    return await new Promise((resolve) => {
      execFile(ps, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', this.scriptPath, '-SelfTest'], { timeout: 15000, windowsHide: true }, (error, stdout, stderr) => {
        let parsed = null;
        try { parsed = JSON.parse(String(stdout || '').trim().split(/\r?\n/).pop() || 'null'); } catch { /* ignore */ }
        resolve({ ok: !error && parsed?.ok === true, error: error ? String(error.message || error) : undefined, result: parsed, stderr: String(stderr || '').slice(0, 300) });
      });
    });
  }
}