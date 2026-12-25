// 星弦 · Windows 服务管理（list / query / start / stop / restart）
// 使用 sc.exe（execFile argv，不经 shell）。启停/重启先由策略层 ask 拿一次性 grant。

import { execFile } from 'node:child_process';
import { ERROR_CODES, XxError } from '../errors.mjs';

const SC = 'sc.exe';

function runSc(args, timeoutMs = 20_000) {
  return new Promise((resolve) => {
    execFile(SC, args, { windowsHide: true, timeout: timeoutMs, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) => {
      resolve({ ok: !error, exitCode: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
    });
  });
}

export function validateServiceName(raw) {
  const name = String(raw ?? '').trim();
  if (!name || name.length > 256) throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, 'service: name is empty or too long');
  if (/[\s"'/\\]/.test(name) || /[\u0000-\u001f]/.test(name)) {
    throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, 'service: invalid characters in service name');
  }
  return name;
}

function parseServiceConfig(stdout) {
  const info = {};
  for (const line of String(stdout ?? '').split(/\r?\n/)) {
    const m = /^([A-Z_]+)\s*:\s*(.*)$/.exec(line.trim());
    if (m) info[m[1].toLowerCase()] = m[2].trim();
  }
  return {
    serviceName: info.service_name ?? '',
    displayName: info.display_name ?? '',
    state: info.state ?? '',
    startType: info.start_type ?? '',
    binaryPath: info.binary_path_name ?? '',
    raw: Object.keys(info).length ? undefined : String(stdout).slice(0, 1000),
  };
}

function parseState(stdout) {
  const m = /STATE\s*:\s*\d+\s+([A-Z_]+)/i.exec(stdout);
  return m ? m[1].toLowerCase() : '';
}

function scFailure(res) {
  const text = (res.stderr || res.stdout || '').trim();
  const lower = text.toLowerCase();
  if (lower.includes('1060') || text.includes('指定的服务未安装') || lower.includes('does not exist as an installed service')) {
    return { code: 'NOT_FOUND', message: 'service not installed' };
  }
  if (lower.includes('5') && (lower.includes('access is denied') || text.includes('拒绝访问'))) {
    return { code: 'ACCESS_DENIED', message: 'access denied (administrator privileges required)' };
  }
  return { code: 'SC_FAILED', message: text.slice(0, 500) || `exit code ${res.exitCode}` };
}

async function waitForState(name, target, timeoutMs) {
  const deadline = Date.now() + Math.max(1000, Number(timeoutMs) || 15_000);
  let state = '';
  do {
    const q = await runSc(['query', name], Math.min(5000, Math.max(1000, deadline - Date.now())));
    state = parseState(q.stdout);
    if (state === target) return { ok: true, state };
    await new Promise((r) => setTimeout(r, 350));
  } while (Date.now() < deadline);
  return { ok: false, state };
}

export async function serviceAction(args) {
  const action = String(args.action || 'list').toLowerCase();
  const timeoutMs = Math.min(60000, Math.max(1000, Number(args.timeoutMs) || 15_000));
  if (action === 'list') {
    const limit = Math.min(500, Math.max(1, Number(args.limit) || 200));
    const res = await runSc(['query', 'type=', 'service', 'state=', 'all']);
    if (!res.ok) return { ok: false, action: 'list', code: ERROR_CODES.SYSTEM_ERROR, error: scFailure(res).message };
    const entries = [];
    let current = null;
    for (const line of res.stdout.split(/\r?\n/)) {
      const sm = /^SERVICE_NAME:\s*(.+)$/i.exec(line.trim());
      if (sm) { current = { name: sm[1].trim(), displayName: '', state: '' }; entries.push(current); continue; }
      if (current) {
        const dm = /^DISPLAY_NAME:\s*(.+)$/i.exec(line.trim());
        if (dm) current.displayName = dm[1].trim();
        const st = /^STATE\s*:\s*\d+\s+([A-Z_]+)/i.exec(line.trim());
        if (st) current.state = st[1].toLowerCase();
      }
    }
    const filter = args.filter ? String(args.filter).toLowerCase() : '';
    const filtered = filter ? entries.filter((e) => e.name.toLowerCase().includes(filter) || e.displayName.toLowerCase().includes(filter)) : entries;
    return { ok: true, action: 'list', total: filtered.length, returned: Math.min(limit, filtered.length), truncated: filtered.length > limit, services: filtered.slice(0, limit) };
  }
  const name = validateServiceName(args.name);
  if (action === 'query') {
    const res = await runSc(['qc', name]);
    if (!res.ok) { const f = scFailure(res); return { ok: false, action: 'query', name, code: f.code === 'NOT_FOUND' ? ERROR_CODES.SYSTEM_ERROR : ERROR_CODES.SYSTEM_ERROR, error: f.message }; }
    const cfg = parseServiceConfig(res.stdout);
    const q = await runSc(['query', name]);
    return { ok: true, action: 'query', name, ...cfg, state: parseState(q.stdout) || cfg.state };
  }
  if (action === 'start' || action === 'stop' || action === 'restart') {
    if (action === 'restart') {
      const stop = await runSc(['stop', name], timeoutMs);
      if (!stop.ok && !/1072|1062|not started|未启动/i.test(stop.stdout + stop.stderr)) {
        const f = scFailure(stop);
        return { ok: false, action, name, stage: 'stop', code: ERROR_CODES.SYSTEM_ERROR, error: f.message };
      }
      const stopped = await waitForState(name, 'stopped', timeoutMs);
      if (!stopped.ok) return { ok: false, action, name, stage: 'stop-wait', code: ERROR_CODES.SYSTEM_ERROR, error: `service did not reach stopped state within ${timeoutMs} ms`, state: stopped.state };
      const started = await runSc(['start', name], timeoutMs);
      if (!started.ok) {
        const f = scFailure(started);
        return { ok: false, action, name, stage: 'start', code: ERROR_CODES.SYSTEM_ERROR, error: f.message };
      }
      const running = await waitForState(name, 'running', timeoutMs);
      return { ok: true, action, name, state: running.state || 'running', running: running.ok, output: (started.stdout + started.stderr).trim().slice(0, 1000) };
    }
    const res = await runSc([action, name], timeoutMs);
    const q = await runSc(['query', name], Math.min(5000, timeoutMs));
    if (!res.ok) {
      const f = scFailure(res);
      // 服务已处于目标状态：视为成功（幂等）
      const state = parseState(q.stdout);
      const already = (action === 'start' && state === 'running') || (action === 'stop' && state === 'stopped');
      if (already) return { ok: true, action, name, state, alreadyInState: true };
      return { ok: false, action, name, code: ERROR_CODES.SYSTEM_ERROR, error: f.message, state };
    }
    return { ok: true, action, name, state: parseState(q.stdout), output: (res.stdout + res.stderr).trim().slice(0, 1000) };
  }
  throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, `service: unknown action "${action}"`);
}

export function describeServicePolicy() {
  return {
    actions: ['list', 'query', 'start', 'stop', 'restart'],
    approvalRequired: ['start', 'stop', 'restart', 'delete'],
    transport: 'sc.exe via execFile argv',
  };
}