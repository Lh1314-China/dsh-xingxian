// 星弦 · 桌面后端管理（常驻 Windows PowerShell 5.1 worker）
// 职责：
//   - 懒启动 + 常驻 stdio NDJSON 协议；单飞排队（worker 是单线程，输入动作天然串行）
//   - 每个请求带 ctx（mode / hostPids / dataDir / shotTtlMs / failsafe / ocrLanguage），模式实时读文件
//   - 超时杀进程树（taskkill /T /F），下次请求懒重启，并在重启前 release_input 清扫按键
//   - 启动失败/崩溃/超时均转为结构化 XxError，绝不挂死
//   - 空闲回收（backendIdleMs），但默认保留足够长；shutdown 时优雅退出

import { spawn, execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { DESKTOP_SCRIPT, paths, whichPowerShell, pluginVersion } from './paths.mjs';
import { ERROR_CODES, XxError, normalizeError } from './errors.mjs';
import { parseHostEnv } from './policy.mjs';

const READY_TIMEOUT_MS = 20_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const MAX_RESTART_BACKOFF_MS = 15_000;

export class DesktopWorker extends EventEmitter {
  constructor(options = {}) {
    super();
    this.script = options.script ?? DESKTOP_SCRIPT;
    this.powershell = options.powershell ?? whichPowerShell();
    this.env = options.env ?? process.env;
    this.ctxProvider = options.ctxProvider ?? (() => ({}));
    this.timeoutDefaults = options.timeoutDefaults ?? {};
    this.spawnFn = options.spawnFn ?? spawn;
    this.execFileFn = options.execFileFn ?? execFile;
    this.clock = options.clock ?? (() => Date.now());

    this.child = null;
    this.ready = false;
    this.starting = null;
    this.pid = null;
    this.seq = 0;
    this.pending = new Map();
    this.stdoutBuffer = '';
    this.stderrTail = '';
    this.queue = Promise.resolve();
    this.outstanding = 0;
    this.startCount = 0;
    this.requestCount = 0;
    this.timeoutCount = 0;
    this.crashCount = 0;
    this.consecutiveFailures = 0;
    this.lastStartError = null;
    this.lastExit = null;
    this.lastActivityAt = 0;
    this.idleTimer = null;
    this.closed = false;
    this.needsInputSweep = false;
    this.version = 'unknown';
  }

  get idleMs() {
    return this.outstanding === 0 && this.ready && this.lastActivityAt > 0 ? this.clock() - this.lastActivityAt : 0;
  }

  status() {
    return {
      state: this.closed ? 'closed' : this.ready ? 'ready' : this.starting ? 'starting' : this.child ? 'starting' : 'stopped',
      pid: this.pid,
      script: this.script,
      powershell: this.powershell,
      version: this.version,
      startCount: this.startCount,
      requestCount: this.requestCount,
      timeoutCount: this.timeoutCount,
      crashCount: this.crashCount,
      pending: this.pending.size,
      queued: this.outstanding - this.pending.size,
      lastStartError: this.lastStartError,
      lastExit: this.lastExit,
      stderrTail: this.stderrTail.slice(-600),
      needsInputSweep: this.needsInputSweep,
    };
  }

  _buildCtx(extra = {}) {
    const ctx = typeof this.ctxProvider === 'function' ? this.ctxProvider() : {};
    return {
      mode: ctx.mode === 'free' ? 'free' : 'safe',
      hostPids: Array.isArray(ctx.hostPids) ? ctx.hostPids : [],
      hostExe: ctx.hostExe || '',
      dataDir: ctx.dataDir || paths.root(),
      shotTtlMs: Number.isFinite(ctx.shotTtlMs) ? ctx.shotTtlMs : 1_800_000,
      failsafe: ctx.failsafe !== false,
      cornerPx: Number.isFinite(ctx.cornerPx) ? ctx.cornerPx : 6,
      ocrLanguage: ctx.ocrLanguage || '',
      hostPorts: Array.isArray(ctx.hostPorts) ? ctx.hostPorts : [],
      ...extra,
    };
  }

  async _ensureStarted() {
    if (this.closed) throw new XxError(ERROR_CODES.BACKEND_CRASHED, 'desktop worker is closed');
    if (this.child && this.ready) return;
    if (this.starting) return this.starting;
    this.starting = this._start().finally(() => { this.starting = null; });
    return this.starting;
  }

  async _start() {
    this.startCount++;
    this.ready = false;
    this.stdoutBuffer = '';
    this.stderrTail = '';
    const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', this.script, '-Persistent'];
    let child;
    try {
      child = this.spawnFn(this.powershell, args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        env: { ...this.env, XX_DATA_DIR: paths.root() },
      });
    } catch (error) {
      this.lastStartError = error.message;
      throw new XxError(ERROR_CODES.BACKEND_START_FAILED, `failed to spawn desktop worker: ${error.message}`, { retryable: true });
    }
    this.child = child;
    this.pid = child.pid ?? null;
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => this._onStdout(chunk));
    child.stderr.on('data', (chunk) => { this.stderrTail = (this.stderrTail + chunk).slice(-4000); });
    child.on('error', (error) => {
      this.lastStartError = error.message;
      this._failAll(new XxError(ERROR_CODES.BACKEND_CRASHED, `desktop worker process error: ${error.message}`, { retryable: true }));
    });
    child.on('exit', (code, signal) => {
      const isCurrent = this.child === child;
      this.lastExit = { code, signal, at: this.clock() };
      if (isCurrent) {
        this.child = null;
        this.ready = false;
        this.pid = null;
        if (!this.closed) this.needsInputSweep = true;
      }
      if (isCurrent && !this.closed) {
        this.crashCount++;
        this._failAll(new XxError(ERROR_CODES.BACKEND_CRASHED, `desktop worker exited unexpectedly (code=${code}, signal=${signal ?? 'none'})`, { retryable: true, details: this.stderrTail.slice(-500) }));
      }
    });
    try {
      await this._waitReady(child);
      this.ready = true;
      this.consecutiveFailures = 0;
      this.emit('ready', { pid: this.pid });
    } catch (error) {
      this.lastStartError = error.message;
      this.consecutiveFailures++;
      try { this._killTree(child.pid); } catch { /* ignore */ }
      if (this.child === child) { this.child = null; this.ready = false; }
      throw error;
    }
  }

  _waitReady(child) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new XxError(ERROR_CODES.BACKEND_START_FAILED, `desktop worker did not become ready within ${READY_TIMEOUT_MS} ms`, { details: this.stderrTail.slice(-800), retryable: true }));
      }, READY_TIMEOUT_MS);
      const onReady = (info) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.off('_raw-ready', onReady);
        this.version = info.version ?? this.version;
        resolve(info);
      };
      this.on('_raw-ready', onReady);
      child.once('exit', (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.off('_raw-ready', onReady);
        reject(new XxError(ERROR_CODES.BACKEND_START_FAILED, `desktop worker exited before ready (code=${code})`, { details: this.stderrTail.slice(-800), retryable: true }));
      });
    });
  }

  _onStdout(chunk) {
    this.stdoutBuffer += chunk;
    let nl;
    while ((nl = this.stdoutBuffer.indexOf('\n')) >= 0) {
      let line = this.stdoutBuffer.slice(0, nl);
      this.stdoutBuffer = this.stdoutBuffer.slice(nl + 1);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      line = line.trim();
      if (!line) continue;
      let message;
      try { message = JSON.parse(line); } catch { this.emit('noise', line.slice(0, 300)); continue; }
      if (message.event === 'ready') { this.emit('_raw-ready', message); continue; }
      if (message.event) { this.emit('event', message); continue; }
      if (message.id != null && this.pending.has(message.id)) {
        const entry = this.pending.get(message.id);
        this.pending.delete(message.id);
        clearTimeout(entry.timer);
        if (message.ok) entry.resolve(message.result ?? {});
        else {
          const e = message.error ?? {};
          entry.reject(new XxError(e.code || ERROR_CODES.BACKEND_ERROR, e.message || 'desktop worker returned an error', { details: e.details, hint: e.hint }));
        }
      }
    }
  }

  _failAll(error) {
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    this.pending.clear();
  }

  _killTree(pid) {
    if (!pid) return;
    try {
      this.execFileFn('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => {});
    } catch { /* 进程可能已退出 */ }
    try { if (this.child && this.child.pid === pid) this.child.kill(); } catch { /* ignore */ }
  }

  // 串行执行；自动重试一次（仅当 worker 在请求前/请求中崩溃且未执行超时）
  request(action, args = {}, { timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS, ctx: ctxExtra = {}, retryOnCrash = true, preHook = null } = {}) {
    if (this.closed) return Promise.reject(new XxError(ERROR_CODES.BACKEND_CRASHED, 'desktop worker manager is closed'));
    if (this.consecutiveFailures > 0) {
      const backoff = Math.min(MAX_RESTART_BACKOFF_MS, 250 * 2 ** Math.min(6, this.consecutiveFailures - 1));
      if (backoff > 400) {
        // 退避不影响调用方太长：只在连续失败时短暂等待
        return new Promise((resolve) => setTimeout(resolve, Math.min(backoff, 2000))).then(() => this._enqueue(action, args, timeoutMs, ctxExtra, retryOnCrash, preHook));
      }
    }
    return this._enqueue(action, args, timeoutMs, ctxExtra, retryOnCrash, preHook);
  }

  _enqueue(action, args, timeoutMs, ctxExtra, retryOnCrash, preHook) {
    this.outstanding++;
    const run = this.queue.then(async () => {
      try {
        if (preHook) await preHook();
        return await this._requestOnce(action, args, timeoutMs, ctxExtra, retryOnCrash);
      } finally {
        this.outstanding--;
        this.lastActivityAt = this.clock();
      }
    });
    // 队列延续：上一次失败不阻塞后续请求
    this.queue = run.then(() => undefined, () => undefined);
    return run;
  }

  async _requestOnce(action, args, timeoutMs, ctxExtra, retryOnCrash) {
    await this._ensureStarted();
    if (this.needsInputSweep) {
      this.needsInputSweep = false;
      try { await this._send('release_input', {}, 5000, ctxExtra); } catch { /* 清扫失败不阻塞主请求 */ }
    }
    try {
      return await this._send(action, args, timeoutMs, ctxExtra);
    } catch (error) {
      const normalized = normalizeError(error);
      // 仅在“请求尚未送达/后端崩溃”时自动重启重试一次；超时与业务错误不重试
      if (retryOnCrash && normalized.code === ERROR_CODES.BACKEND_CRASHED) {
        await new Promise((r) => setTimeout(r, 120));
        await this._ensureStarted();
        return this._send(action, args, timeoutMs, ctxExtra);
      }
      throw normalized;
    }
  }

  _send(action, args, timeoutMs, ctxExtra) {
    return new Promise((resolve, reject) => {
      if (!this.child || !this.ready) {
        reject(new XxError(ERROR_CODES.BACKEND_CRASHED, 'desktop worker is not running', { retryable: true }));
        return;
      }
      const id = ++this.seq;
      this.requestCount++;
      const payload = { id, action, args: args ?? {}, ctx: this._buildCtx(ctxExtra) };
      let line;
      try { line = JSON.stringify(payload) + '\n'; } catch (error) {
        reject(new XxError(ERROR_CODES.INVALID_ARGUMENTS, `arguments are not JSON-serializable: ${error.message}`));
        return;
      }
      const effectiveTimeout = Math.max(250, Number(timeoutMs) || DEFAULT_REQUEST_TIMEOUT_MS);
      const timer = setTimeout(() => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        this.timeoutCount++;
        const pid = this.child?.pid;
        this.needsInputSweep = true;
        this.ready = false;
        if (pid) this._killTree(pid);
        if (this.child) { try { this.child = null; this.pid = null; } catch { /* ignore */ } }
        reject(new XxError(ERROR_CODES.BACKEND_TIMEOUT, `desktop action "${action}" timed out after ${effectiveTimeout} ms; worker was restarted on next call`, {
          retryable: true,
          hint: '可收紧观察范围（maxNodes/maxDepth/windowId）或提高 timeoutMs 后重试；输入按键已在下次调用前清扫。',
        }));
      }, effectiveTimeout);
      this.pending.set(id, { resolve, reject, timer, action });
      try {
        this.child.stdin.write(line, 'utf8', (error) => {
          if (error && this.pending.has(id)) {
            this.pending.delete(id);
            clearTimeout(timer);
            reject(new XxError(ERROR_CODES.BACKEND_CRASHED, `failed to write to desktop worker: ${error.message}`, { retryable: true }));
          }
        });
      } catch (error) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(new XxError(ERROR_CODES.BACKEND_CRASHED, `failed to write to desktop worker: ${error.message}`, { retryable: true }));
      }
    });
  }

  releaseInput() {
    return this.request('release_input', {}, { timeoutMs: 5000, retryOnCrash: false });
  }

  async _stopInternal({ graceful = true, shutdown = true } = {}) {
    if (shutdown) this.closed = true;
    if (this.idleTimer) { clearInterval(this.idleTimer); this.idleTimer = null; }
    const child = this.child;
    if (!child) return;
    if (graceful && this.ready) {
      try {
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, 800);
          const id = ++this.seq;
          this.pending.set(id, { resolve: () => { clearTimeout(timer); resolve(); }, reject: () => { clearTimeout(timer); resolve(); }, timer, action: 'shutdown' });
          try { child.stdin.write(JSON.stringify({ id, action: 'shutdown', args: {} }) + '\n'); } catch { clearTimeout(timer); resolve(); }
        });
      } catch { /* ignore */ }
    }
    try { this._killTree(child.pid); } catch { /* ignore */ }
    if (this.child === child) this.child = null;
    this.ready = false;
    this.pid = null;
    this._failAll(new XxError(ERROR_CODES.BACKEND_CRASHED, 'desktop worker stopped'));
  }

  // 空闲回收：只停止子进程，不把 worker 标记为永久关闭；下次请求会懒启动新实例。
  async reap() {
    await this._stopInternal({ graceful: true, shutdown: false });
    this.needsInputSweep = true;
  }

  // 真正关闭（DSH 退出/显式停止）：标记 closed，后续请求一律拒绝。
  async stop({ graceful = true } = {}) {
    await this._stopInternal({ graceful, shutdown: true });
  }
}

export class DesktopBackend {
  constructor(options = {}) {
    this.options = options;
    this.env = options.env ?? process.env;
    this.host = parseHostEnv(this.env);
    this.worker = new DesktopWorker({
      script: options.script,
      powershell: options.powershell,
      env: this.env,
      ctxProvider: () => this.buildCtx(),
      clock: options.clock,
      spawnFn: options.spawnFn,
      execFileFn: options.execFileFn,
    });
    this.modeProvider = options.modeProvider ?? (() => 'safe');
    this.quotaProvider = options.quotaProvider ?? (() => ({ retentionMs: 1_800_000 }));
    this.ocrLanguageProvider = options.ocrLanguageProvider ?? (() => '');
    this.idleMsOverride = options.idleMs;
    this.idleTimer = setInterval(() => this._maybeIdleReap(), 15_000).unref?.();
  }

  get idleMs() {
    if (Number.isFinite(this.idleMsOverride)) return this.idleMsOverride;
    const quota = this.quotaProvider() ?? {};
    return Number.isFinite(quota.backendIdleMs) ? quota.backendIdleMs : 10 * 60_000;
  }

  buildCtx() {
    const quota = this.quotaProvider() ?? {};
    return {
      mode: this.modeProvider(),
      hostPids: this.host.pids,
      hostExe: this.host.exe,
      dataDir: paths.root(),
      shotTtlMs: Number.isFinite(quota.retentionMs) ? quota.retentionMs : 1_800_000,
      failsafe: true,
      cornerPx: 6,
      ocrLanguage: this.ocrLanguageProvider() || '',
      hostPorts: this.host.ports,
    };
  }

  action(action, args = {}, options = {}) {
    return this.worker.request(action, args, options);
  }

  async _maybeIdleReap() {
    if (!this.worker.ready || this.worker.outstanding > 0) return;
    if (this.idleMs <= 0) return;
    if (this.worker.clock() - this.worker.lastActivityAt < this.idleMs) return;
    // 空闲回收：优雅关闭子进程但保持 backend 可再次懒启动（不是 shutdown.close）。
    try {
      await this.worker.releaseInput();
      await this.worker.reap();
    } catch { /* ignore */ }
  }

  status() {
    return {
      worker: this.worker.status(),
      hostPids: [...this.host.pids],
      hostPorts: [...this.host.ports],
      hostExe: this.host.exe,
      dataDir: paths.root(),
      pluginVersion: pluginVersion(),
    };
  }

  releaseInput() { return this.worker.releaseInput(); }
  stop() { clearInterval(this.idleTimer); return this.worker.stop(); }
}

export function createDesktopBackend(options = {}) {
  return new DesktopBackend(options);
}

export function resolvePowerShellPath(env = process.env) {
  return whichPowerShell(env);
}

export function workerScriptPath() {
  return path.resolve(DESKTOP_SCRIPT);
}

export function ensureWorkerScript() {
  return path.resolve(DESKTOP_SCRIPT);
}