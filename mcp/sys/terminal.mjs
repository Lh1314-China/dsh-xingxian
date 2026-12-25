// 星弦 · 终端执行（一次性命令，超时 + 进程树终止，不吞错误）
// 这是显式 shell 工具：命令本身由策略层评估、用户授权后执行；这里负责可靠执行与输出限幅。

import { spawn, execFile } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import { encodePowerShellCommand } from './ps-quote.mjs';
import { checkPath } from './path-guard.mjs';
import { ERROR_CODES, XxError } from '../errors.mjs';

export const DEFAULT_TIMEOUT_MS = 30_000;
export const MAX_TIMEOUT_MS = 600_000;
export const DEFAULT_OUTPUT_BYTES = 262_144;
export const MAX_OUTPUT_BYTES = 4_000_000;

function resolveShell(shellName) {
  const name = String(shellName || 'powershell').toLowerCase();
  if (name === 'pwsh') {
    const candidates = [
      process.env.XX_PWSH || '',
      'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
      'C:\\Program Files\\PowerShell\\7-preview\\pwsh.exe',
    ].filter(Boolean);
    for (const c of candidates) { try { if (fs.existsSync(c)) return { kind: 'pwsh', exe: c }; } catch { /* ignore */ } }
    return { kind: 'pwsh', exe: 'pwsh.exe' };
  }
  if (name === 'cmd') {
    return { kind: 'cmd', exe: process.env.ComSpec || 'C:\\Windows\\System32\\cmd.exe' };
  }
  const sysRoot = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
  return { kind: 'powershell', exe: path.join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe') };
}

export function buildShellInvocation(shell, command) {
  if (shell.kind === 'cmd') {
    return { args: ['/d', '/s', '/c', command], stdin: undefined };
  }
  const preamble = [
    "$ErrorActionPreference = 'Continue'",
    "$ProgressPreference = 'SilentlyContinue'",
    'try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }',
    'try { $OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }',
  ].join('; ');
  const script = `${preamble}; ${command}`;
  const encoded = encodePowerShellCommand(script);
  const args = ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded];
  return { args, stdin: undefined };
}

function killProcessTree(pid) {
  if (!pid) return;
  try {
    execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => {});
  } catch { /* ignore */ }
}

function appendBounded(current, chunk, maxBytes, counter) {
  if (counter.bytes >= maxBytes) { counter.dropped += chunk.length; return current; }
  const room = maxBytes - counter.bytes;
  if (chunk.length <= room) {
    counter.bytes += chunk.length;
    return current + chunk;
  }
  counter.dropped += chunk.length - room;
  counter.bytes += room;
  const sliced = chunk.slice(0, room);
  return current + sliced;
}

export function runTerminal({
  command,
  shell: shellName = 'powershell',
  cwd = '',
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxOutputBytes = DEFAULT_OUTPUT_BYTES,
  env = process.env,
  extraEnv = null,
  stdinText = null,
  onSpawn = null,
}) {
  return new Promise((resolve) => {
    const cmd = String(command ?? '');
    if (!cmd.trim()) {
      resolve({ ok: false, code: ERROR_CODES.INVALID_ARGUMENTS, error: 'command is empty' });
      return;
    }
    const effectiveTimeout = Math.min(MAX_TIMEOUT_MS, Math.max(50, Number(timeoutMs) || DEFAULT_TIMEOUT_MS));
    const cap = Math.min(MAX_OUTPUT_BYTES, Math.max(1024, Number(maxOutputBytes) || DEFAULT_OUTPUT_BYTES));
    let workDir = process.cwd();
    if (cwd) {
      const guard = checkPath(cwd, { allowSystem: true, allowSensitive: true, mustExist: true });
      if (!guard.ok) {
        resolve({ ok: false, code: ERROR_CODES.PATH_DENIED, error: `invalid cwd: ${guard.blocking.join('; ') || guard.code}` });
        return;
      }
      try {
        const st = fs.statSync(guard.real);
        if (!st.isDirectory()) { resolve({ ok: false, code: ERROR_CODES.INVALID_ARGUMENTS, error: 'cwd is not a directory' }); return; }
        workDir = guard.real;
      } catch (error) {
        resolve({ ok: false, code: ERROR_CODES.PATH_DENIED, error: `cwd is not accessible: ${error.message}` });
        return;
      }
    }
    const shell = resolveShell(shellName);
    const invocation = buildShellInvocation(shell, cmd);
    const started = Date.now();
    let child;
    try {
      child = spawn(shell.exe, invocation.args, {
        cwd: workDir,
        windowsHide: true,
        env: { ...env, ...(extraEnv && typeof extraEnv === 'object' ? extraEnv : {}), XX_XINGXIAN_TERMINAL: '1' },
        stdio: [stdinText != null ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      resolve({ ok: false, code: ERROR_CODES.SYSTEM_ERROR, error: `failed to spawn shell: ${error.message}` });
      return;
    }
    if (stdinText != null && child.stdin) {
      try { child.stdin.end(String(stdinText), 'utf8'); } catch { /* ignore */ }
    }
    if (typeof onSpawn === 'function') { try { onSpawn(child); } catch { /* ignore */ } }
    let stdout = '';
    let stderr = '';
    const outCounter = { bytes: 0, dropped: 0 };
    const errCounter = { bytes: 0, dropped: 0 };
    let timedOut = false;
    let killedByTimeout = false;
    let settled = false;
    let forceKillTimer = null;
    const timer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      killedByTimeout = true;
      if (child.pid) killProcessTree(child.pid);
      forceKillTimer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* ignore */ } }, 1500);
    }, effectiveTimeout);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout = appendBounded(stdout, chunk, cap, outCounter); });
    child.stderr.on('data', (chunk) => { stderr = appendBounded(stderr, chunk, cap, errCounter); });
    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (forceKillTimer) clearTimeout(forceKillTimer);
      resolve({
        ok: false,
        code: ERROR_CODES.SYSTEM_ERROR,
        error: `shell error: ${error.message}`,
        shell: shell.kind,
        cwd: workDir,
        durationMs: Date.now() - started,
      });
    });
    child.on('close', (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (forceKillTimer) clearTimeout(forceKillTimer);
      const durationMs = Date.now() - started;
      const result = {
        ok: !timedOut && code === 0,
        exitCode: code,
        signal: signal ?? null,
        timedOut: Boolean(timedOut),
        killedTree: Boolean(killedByTimeout),
        shell: shell.kind,
        cwd: workDir,
        durationMs,
        stdout,
        stderr,
        stdoutBytes: outCounter.bytes + outCounter.dropped,
        stderrBytes: errCounter.bytes + errCounter.dropped,
        stdoutTruncated: outCounter.dropped > 0,
        stderrTruncated: errCounter.dropped > 0,
      };
      if (timedOut) {
        result.code = ERROR_CODES.SYSTEM_TIMEOUT;
        result.hint = `命令超过 ${effectiveTimeout} ms 被终止（含进程树）。可提高 timeoutMs 或拆小命令。`;
      } else if (code !== 0) {
        result.code = ERROR_CODES.SYSTEM_ERROR;
        result.hint = '命令以非零退出码结束；stderr 保留原始错误输出。';
      }
      resolve(result);
    });
  });
}

export function describeTerminalPolicy() {
  return {
    shells: ['powershell', 'pwsh', 'cmd'],
    defaultTimeoutMs: DEFAULT_TIMEOUT_MS,
    maxTimeoutMs: MAX_TIMEOUT_MS,
    defaultOutputBytes: DEFAULT_OUTPUT_BYTES,
    maxOutputBytes: MAX_OUTPUT_BYTES,
    processTreeKill: 'taskkill /PID <pid> /T /F on timeout',
  };
}