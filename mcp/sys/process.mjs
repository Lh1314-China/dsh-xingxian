// 星弦 · 进程工具（list / start / kill / tree）
// 说明：进程信息经 PowerShell Get-CimInstance 读取（UTF-8 JSON）；启动/终止均先过策略层（confirm/deny）。

import { execFile, spawn } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import { psq } from './ps-quote.mjs';
import { checkPath } from './path-guard.mjs';
import { ERROR_CODES, XxError } from '../errors.mjs';

const SYSTEM32 = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
const POWERSHELL = path.join(SYSTEM32, 'WindowsPowerShell', 'v1.0', 'powershell.exe');

export const CRITICAL_NAMES = new Set([
  'system', 'system idle process', 'registry', 'smss.exe', 'csrss.exe', 'wininit.exe', 'winlogon.exe',
  'services.exe', 'lsass.exe', 'lsaiso.exe', 'svchost.exe', 'dwm.exe', 'fontdrvhost.exe',
  'memory compression', 'secure system', 'sihost.exe', 'ctfmon.exe',
]);

function runPsJson(script, timeoutMs = 15_000) {
  return new Promise((resolve, reject) => {
    execFile(POWERSHELL, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], {
      windowsHide: true,
      timeout: timeoutMs,
      maxBuffer: 32 * 1024 * 1024,
      encoding: 'utf8',
    }, (error, stdout, stderr) => {
      if (error) {
        reject(new XxError(ERROR_CODES.SYSTEM_ERROR, `process query failed: ${(stderr || error.message).trim().slice(0, 500)}`));
        return;
      }
      const text = stdout.trim();
      if (!text) { resolve(null); return; }
      try { resolve(JSON.parse(text)); } catch (parseError) {
        reject(new XxError(ERROR_CODES.SYSTEM_ERROR, `process query returned non-JSON: ${parseError.message}`));
      }
    });
  });
}

function normalizeName(name) {
  const base = String(name ?? '').trim().split(/[\\/]/).pop().toLowerCase();
  return base.endsWith('.exe') ? base : `${base}.exe`;
}

export function isCriticalProcess(name) {
  const n = normalizeName(name);
  const base = n.replace(/\.exe$/i, '');
  return CRITICAL_NAMES.has(n) || CRITICAL_NAMES.has(base) || CRITICAL_NAMES.has(`${base}.exe`) || CRITICAL_NAMES.has(`${base} idle process`);
}

function queryPidName(pid) {
  return new Promise((resolve) => {
    execFile('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { windowsHide: true, timeout: 10_000 }, (error, stdout) => {
      if (error) return resolve('');
      const line = String(stdout ?? '').split(/\r?\n/).find((l) => l.trim().length > 0) || '';
      const m = /^"([^"]+)"/.exec(line);
      resolve(m ? m[1] : '');
    });
  });
}

export async function processAction(args) {
  const action = String(args.action || 'list').toLowerCase();
  switch (action) {
    case 'list': return listProcesses(args);
    case 'tree': return processTree(args);
    case 'start': return startProcess(args);
    case 'kill': return killProcess(args);
    case 'info': return processInfo(args);
    default:
      throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, `process: unknown action "${action}"`);
  }
}

async function listProcesses(args) {
  const limit = Math.min(1000, Math.max(1, Number(args.limit) || 100));
  const filter = args.filter ? String(args.filter).toLowerCase() : '';
  const script = [
    "$ErrorActionPreference='Stop'",
    "$items = @(Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,ExecutablePath,CommandLine,WorkingSetSize | Sort-Object ProcessId)",
    "$items | ConvertTo-Json -Depth 4 -Compress",
  ].join('; ');
  let rows = await runPsJson(script);
  if (!Array.isArray(rows)) rows = rows ? [rows] : [];
  let list = rows.map((r) => ({
    pid: Number(r.ProcessId),
    parentPid: Number(r.ParentProcessId),
    name: String(r.Name ?? ''),
    path: r.ExecutablePath ? String(r.ExecutablePath) : '',
    commandLine: r.CommandLine ? String(r.CommandLine).slice(0, 512) : '',
    workingSet: Number(r.WorkingSetSize) || 0,
    critical: isCriticalProcess(r.Name ?? ''),
  }));
  if (filter) list = list.filter((p) => p.name.toLowerCase().includes(filter) || String(p.pid) === filter || p.path.toLowerCase().includes(filter));
  const total = list.length;
  if (list.length > limit) list = list.slice(0, limit);
  return { ok: true, action: 'list', total, returned: list.length, truncated: total > limit, processes: list };
}

async function processInfo(args) {
  const pid = Number(args.pid);
  if (!Number.isInteger(pid) || pid <= 0) throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, 'process.info requires integer pid');
  const script = [
    "$ErrorActionPreference='Stop'",
    "$items = @(Get-CimInstance Win32_Process -Filter " + psq(`ProcessId=${pid}`) + " | Select-Object ProcessId,ParentProcessId,Name,ExecutablePath,CommandLine,WorkingSetSize,CreationDate)",
    "@{ items = $items } | ConvertTo-Json -Depth 5 -Compress",
  ].join('; ');
  const data = await runPsJson(script);
  const items = data && Array.isArray(data.items) ? data.items : [];
  if (items.length === 0) return { ok: false, code: ERROR_CODES.SYSTEM_ERROR, error: `no such process: ${pid}` };
  const r = items[0];
  return {
    ok: true,
    action: 'info',
    process: {
      pid: Number(r.ProcessId), parentPid: Number(r.ParentProcessId), name: String(r.Name ?? ''),
      path: r.ExecutablePath ? String(r.ExecutablePath) : '', commandLine: r.CommandLine ? String(r.CommandLine) : '',
      workingSet: Number(r.WorkingSetSize) || 0, critical: isCriticalProcess(r.Name ?? ''),
    },
  };
}

async function processTree(args) {
  const rootPid = Number(args.pid);
  if (!Number.isInteger(rootPid) || rootPid <= 0) throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, 'process.tree requires integer pid');
  const script = [
    "$ErrorActionPreference='Stop'",
    "@(Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,ExecutablePath) | ConvertTo-Json -Depth 4 -Compress",
  ].join('; ');
  let rows = await runPsJson(script);
  if (!Array.isArray(rows)) rows = rows ? [rows] : [];
  const byParent = new Map();
  for (const r of rows) {
    const pp = Number(r.ParentProcessId);
    if (!byParent.has(pp)) byParent.set(pp, []);
    byParent.get(pp).push({ pid: Number(r.ProcessId), name: String(r.Name ?? ''), path: r.ExecutablePath ? String(r.ExecutablePath) : '' });
  }
  const build = (pid, depth, seen) => {
    if (depth > 12 || seen.has(pid)) return { pid, truncated: true, children: [] };
    seen.add(pid);
    const node = (rows.find((r) => Number(r.ProcessId) === pid));
    const children = (byParent.get(pid) ?? []).map((c) => build(c.pid, depth + 1, seen));
    return {
      pid,
      name: node ? String(node.Name ?? '') : '',
      path: node && node.ExecutablePath ? String(node.ExecutablePath) : '',
      children,
    };
  };
  if (!rows.some((r) => Number(r.ProcessId) === rootPid)) {
    return { ok: false, code: ERROR_CODES.SYSTEM_ERROR, error: `no such process: ${rootPid}` };
  }
  return { ok: true, action: 'tree', root: build(rootPid, 0, new Set()) };
}

async function startProcess(args) {
  const rawPath = String(args.path ?? '');
  if (!rawPath) throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, 'process.start requires path');
  const guard = checkPath(rawPath, { allowSystem: true, allowSensitive: true });
  if (!guard.ok) throw new XxError(ERROR_CODES.PATH_DENIED, `process.start: ${guard.blocking.join('; ')}`);
  const executable = guard.real;
  if (!fs.existsSync(executable)) throw new XxError(ERROR_CODES.SYSTEM_ERROR, `executable not found: ${executable}`);
  const argList = Array.isArray(args.args) ? args.args.map(String) : [];
  const cwdGuard = args.cwd ? checkPath(args.cwd, { allowSystem: true, allowSensitive: true, mustExist: true }) : null;
  if (cwdGuard && !cwdGuard.ok) throw new XxError(ERROR_CODES.PATH_DENIED, 'invalid cwd');
  const cwd = cwdGuard ? cwdGuard.real : path.dirname(executable);
  let child;
  try {
    child = spawn(executable, argList, { cwd, detached: true, stdio: 'ignore', windowsHide: false });
  } catch (error) {
    throw new XxError(ERROR_CODES.SYSTEM_ERROR, `failed to start process: ${error.message}`);
  }
  if (!child.pid) throw new XxError(ERROR_CODES.SYSTEM_ERROR, 'process did not start (no pid)');
  try { child.unref(); } catch { /* ignore */ }
  return { ok: true, action: 'start', pid: child.pid, path: executable, args: argList, cwd };
}

export const PROCESS_PATTERN_RE = /^[A-Za-z0-9_.\-]+(\.exe)?$/;

function validateProcessPattern(raw) {
  const s = String(raw ?? '').trim();
  if (!PROCESS_PATTERN_RE.test(s)) {
    throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, `invalid process pattern "${String(raw).slice(0, 80)}": only letters, digits, underscore, dot and hyphen are allowed (no shell metacharacters or wildcards)`);
  }
  return /\.exe$/i.test(s) ? s : `${s}.exe`;
}

async function killProcess(args) {
  const pid = Number(args.pid);
  const rawPattern = args.pattern ?? args.name ?? '';
  const pattern = rawPattern ? String(rawPattern) : '';
  if ((!Number.isInteger(pid) || pid <= 0) && !pattern) {
    throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, 'process.kill requires pid or pattern');
  }
  if (Number.isInteger(pid) && pid === process.pid) {
    throw new XxError(ERROR_CODES.SELF_PROTECTED, 'refusing to kill the Xingxian MCP server process');
  }
  if (pattern && isCriticalProcess(pattern)) {
    throw new XxError(ERROR_CODES.SELF_PROTECTED, `refusing to kill critical process: ${pattern}`);
  }
  if (Number.isInteger(pid) && pid > 0) {
    const resolvedName = await queryPidName(pid);
    if (resolvedName && isCriticalProcess(resolvedName)) {
      throw new XxError(ERROR_CODES.SELF_PROTECTED, `refusing to kill critical process by pid: ${resolvedName} (pid ${pid})`);
    }
    const result = await new Promise((resolve) => {
      execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, (error, stdout, stderr) => {
        resolve({ ok: !error, exitCode: error ? error.code : 0, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
      });
    });
    return {
      ok: result.ok,
      action: 'kill',
      pid,
      exitCode: result.exitCode,
      output: (result.stdout + result.stderr).trim().slice(0, 1000),
      ...(result.ok ? {} : { code: ERROR_CODES.SYSTEM_ERROR }),
    };
  }
  const safeName = validateProcessPattern(pattern);
  const result = await new Promise((resolve) => {
    // 直接 execFile 传 argv，绝不经过 cmd.exe/shell，杜绝 metacharacter 注入。
    execFile('taskkill', ['/IM', safeName, '/T', '/F'], { windowsHide: true }, (error, stdout, stderr) => {
      resolve({ ok: !error, exitCode: error ? error.code : 0, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
    });
  });
  return {
    ok: result.ok,
    action: 'kill',
    name: normalizeName(safeName),
    exitCode: result.exitCode,
    output: (result.stdout + result.stderr).trim().slice(0, 1000),
    ...(result.ok ? {} : { code: ERROR_CODES.SYSTEM_ERROR }),
  };
}