// 星弦 · 注册表工具（get / set / delete / list）
// 直接调用 reg.exe（execFile argv，不经过 shell）；键路径做严格校验，防注入与越界键名。
// 机器级写/删由策略层 ask（确认 grant）。

import { execFile } from 'node:child_process';
import { ERROR_CODES, XxError } from '../errors.mjs';

const REG = 'reg.exe';
export const HIVES = Object.freeze({
  hkcu: 'HKCU', hkey_current_user: 'HKCU',
  hklm: 'HKLM', hkey_local_machine: 'HKLM',
  hkcr: 'HKCR', hkey_classes_root: 'HKCR',
  hku: 'HKU', hkey_users: 'HKU',
  hkcc: 'HKCC', hkey_current_config: 'HKCC',
});

function runReg(args, timeoutMs = 15_000) {
  return new Promise((resolve) => {
    execFile(REG, args, { windowsHide: true, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8' }, (error, stdout, stderr) => {
      resolve({ ok: !error, exitCode: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
    });
  });
}

export function normalizeRegistryKey(raw) {
  const text = String(raw ?? '').trim().replace(/\//g, '\\');
  if (!text) throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, 'registry: key is empty');
  if (/[\u0000-\u001f"']/.test(text)) throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, 'registry: key contains forbidden control/quote characters');
  const parts = text.split('\\');
  const rootRaw = parts.shift().toLowerCase();
  const hive = HIVES[rootRaw];
  if (!hive) throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, `registry: unsupported hive "${rootRaw}"`, { hint: '支持 HKCU/HKLM/HKCR/HKU/HKCC 及其全称' });
  const remaining = parts.filter((p) => p.length > 0);
  if (remaining.some((p) => p.length > 255 || /[<>|?*]/.test(p))) {
    throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, 'registry: invalid subkey segment');
  }
  const sub = remaining.join('\\');
  if (sub.length > 1024) throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, 'registry: key path too long');
  return { hive, sub, full: sub ? `${hive}\\${sub}` : hive, root: hive, rootName: rootRaw, machineLevel: hive !== 'HKCU' && hive !== 'HKCC' };
}

function normalizeValueName(raw) {
  const name = raw === undefined || raw === null ? '' : String(raw);
  if (name.length > 255 || /[\u0000\r\n]/.test(name)) throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, 'registry: invalid value name');
  return name;
}

export function parseRegQueryOutput(stdout) {
  const values = [];
  const lines = String(stdout ?? '').split(/\r?\n/);
  let inValues = false;
  for (const line of lines) {
    if (/^\s*$/.test(line)) continue;
    if (/^\s*Name\s+Type\s+Data/i.test(line)) continue;
    if (/^HKEY_/i.test(line.trim())) { inValues = true; continue; }
    if (/^\s*-+\s*$/.test(line)) continue;
    if (inValues) {
      const m = /^\s{2,}(.+?)\s{4,}(REG_[A-Z_]+)(?:\s{4,}(.*))?$/.exec(line);
      if (m) {
        values.push({ name: m[1].trim(), type: m[2], data: (m[3] ?? '').trim() });
      }
    }
  }
  return values;
}

function parseRegListOutput(stdout) {
  const keys = [];
  for (const line of String(stdout ?? '').split(/\r?\n/)) {
    const t = line.trim();
    if (/^HKEY_/i.test(t)) keys.push(t);
  }
  return keys;
}

export async function registryAction(args) {
  const action = String(args.action || 'get').toLowerCase();
  const key = normalizeRegistryKey(args.key);
  switch (action) {
    case 'get': {
      const valueName = args.value !== undefined && args.value !== null ? normalizeValueName(args.value) : null;
      const regArgs = ['query', key.full];
      if (valueName !== null && valueName !== '') regArgs.push('/v', valueName);
      else if (valueName === '') regArgs.push('/ve');
      regArgs.push('/reg:64');
      const res = await runReg(regArgs);
      if (!res.ok) {
        const notFound = /unable to find|找不到|系统找不到/i.test(res.stderr + res.stdout);
        return { ok: false, action: 'get', key: key.full, ...(notFound ? { code: ERROR_CODES.SYSTEM_ERROR, error: 'registry key or value not found' } : { code: ERROR_CODES.SYSTEM_ERROR, error: res.stderr.trim().slice(0, 500) }) };
      }
      const values = parseRegQueryOutput(res.stdout);
      const filtered = (valueName === null || valueName === '') ? values.filter((v) => valueName === null || v.name === '(Default)' || v.name === '') : values.filter((v) => v.name.toLowerCase() === valueName.toLowerCase());
      return { ok: true, action: 'get', key: key.full, value: valueName, values: filtered, raw: values.length === 0 ? res.stdout.slice(0, 1000) : undefined };
    }
    case 'list': {
      const limit = Math.min(2000, Math.max(1, Number(args.limit) || 200));
      const res = await runReg(['query', key.full, '/reg:64']);
      if (!res.ok) return { ok: false, action: 'list', key: key.full, code: ERROR_CODES.SYSTEM_ERROR, error: res.stderr.trim().slice(0, 500) };
      const keys = parseRegListOutput(res.stdout);
      const values = parseRegQueryOutput(res.stdout);
      return { ok: true, action: 'list', key: key.full, subkeys: keys.slice(0, limit), subkeyCount: keys.length, values: values.slice(0, limit), valueCount: values.length, truncated: keys.length > limit || values.length > limit };
    }
    case 'set': {
      const valueName = normalizeValueName(args.value);
      const rawType = String(args.type || 'string');
      const type = rawType.replace(/^REG[_ ]?/i, '').replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
      const data = args.data === undefined || args.data === null ? '' : String(args.data);
      if (data.length > 65536) throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, 'registry.set: data too long');
      const map = {
        string: 'REG_SZ', sz: 'REG_SZ',
        expandstring: 'REG_EXPAND_SZ', expandsz: 'REG_EXPAND_SZ', expand: 'REG_EXPAND_SZ',
        dword: 'REG_DWORD',
        qword: 'REG_QWORD',
        multistring: 'REG_MULTI_SZ', multisz: 'REG_MULTI_SZ', multi: 'REG_MULTI_SZ',
        binary: 'REG_BINARY',
      };
      const regType = map[type];
      if (!regType) throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, `registry.set: unsupported type "${args.type}"`);
      if (regType === 'REG_DWORD' && !/^\d+$/.test(data.trim())) throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, 'registry.set: REG_DWORD data must be an unsigned integer');
      const regArgs = valueName
        ? ['add', key.full, '/v', valueName, '/t', regType, '/d', data, '/f', '/reg:64']
        : ['add', key.full, '/ve', '/t', regType, '/d', data, '/f', '/reg:64'];
      const res = await runReg(regArgs);
      return { ok: res.ok, action: 'set', key: key.full, value: valueName, type: regType, data, ...(res.ok ? {} : { code: ERROR_CODES.SYSTEM_ERROR, error: res.stderr.trim().slice(0, 500) }) };
    }
    case 'delete': {
      const hasValue = args.value !== undefined && args.value !== null;
      const valueName = hasValue ? normalizeValueName(args.value) : null;
      // undefined/null = 删除整个键；'' = 仅删除默认值 (/ve)；其他 = 指定值名 (/v)。
      let regArgs;
      if (!hasValue) regArgs = ['delete', key.full, '/f', '/reg:64'];
      else if (valueName === '') regArgs = ['delete', key.full, '/ve', '/f', '/reg:64'];
      else regArgs = ['delete', key.full, '/v', valueName, '/f', '/reg:64'];
      const res = await runReg(regArgs);
      return { ok: res.ok, action: 'delete', key: key.full, value: valueName, deletedWholeKey: !hasValue, ...(res.ok ? {} : { code: ERROR_CODES.SYSTEM_ERROR, error: res.stderr.trim().slice(0, 500) }) };
    }
    default:
      throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, `registry: unknown action "${action}"`);
  }
}

export function describeRegistryPolicy() {
  return {
    hives: Object.keys(HIVES),
    writesRequiringApproval: ['HKLM', 'HKCR', 'HKU', 'Run/RunOnce keys', 'Policies keys'],
    transport: 'reg.exe via execFile argv (no shell)',
  };
}