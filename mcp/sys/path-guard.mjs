// 星弦 · 路径守卫
// 所有系统文件工具先经过这里：解析真实路径、拒绝 UNC / 设备路径 / 8.3 短名逃逸 / 指向敏感目录的符号链接与 junction。
// 说明：判定基于 realpath（已存在路径）或最近存在祖先目录；不修改文件系统。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const SYSTEM_PREFIXES = Object.freeze([
  'c:\\windows',
  'c:\\program files',
  'c:\\program files (x86)',
  'c:\\programdata',
  'c:\\$recycle.bin',
  'c:\\system volume information',
]);

export const SENSITIVE_PREFIXES = Object.freeze([
  ...SYSTEM_PREFIXES,
  'c:\\boot',
  'c:\\recovery',
  'c:\\perflogs',
]);

const WINDOWS_RESERVED = new Set([
  'con', 'prn', 'aux', 'nul',
  ...Array.from({ length: 9 }, (_, i) => `com${i + 1}`),
  ...Array.from({ length: 9 }, (_, i) => `lpt${i + 1}`),
]);

export function expandEnvVars(raw) {
  const text = String(raw ?? '');
  return text.replace(/%([^%]+)%/g, (m, name) => {
    const key = Object.keys(process.env).find((k) => k.toLowerCase() === name.toLowerCase());
    if (key) return process.env[key];
    const aliases = {
      windir: process.env.SystemRoot || 'C:\\Windows',
      systemroot: process.env.SystemRoot || 'C:\\Windows',
      programfiles: process.env.ProgramFiles || 'C:\\Program Files',
      'programfiles(x86)': process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)',
      programdata: process.env.ProgramData || 'C:\\ProgramData',
      localappdata: process.env.LOCALAPPDATA || '',
      appdata: process.env.APPDATA || '',
      temp: process.env.TEMP || '',
      tmp: process.env.TMP || '',
      userprofile: process.env.USERPROFILE || '',
      homepath: process.env.HOMEPATH || '',
    };
    return aliases[name.toLowerCase()] ?? m;
  });
}

export function normalizeSlashesForWin(p) {
  return String(p).replace(/\//g, '\\');
}

export function isUncLike(raw) {
  const text = normalizeSlashesForWin(String(raw ?? '').trim());
  if (!text) return false;
  return /^\\\\[^\\]+(?:\\|$)/.test(text) || /^\\\\\?\\/.test(text) || /^\\\\.\\/.test(text);
}

export function hasTrailingDotOrSpace(raw) {
  const parts = String(raw ?? '').split(/[\\/]/).filter((s) => s.length > 0);
  return parts.some((part) => /[. ]$/.test(part) && part !== '.' && part !== '..');
}

export function looksLikeShortName(raw) {
  const segments = String(raw ?? '').split(/[\\/]/).filter(Boolean);
  if (!segments.length) return false;
  // 8.3：任一组件主名 1-6 字符、~、数字（如 PROGRA~1.TXT）
  return segments.some((seg) => /^[^\\/:*?"<>|~]{1,6}~\d+(?:\.[^\\/:*?"<>|.]{1,3})?$/.test(seg));
}

export function isReservedDeviceName(raw) {
  const parts = String(raw ?? '').split(/[\\/]/);
  for (const part of parts) {
    const stem = part.split('.')[0].toLowerCase().trim();
    if (WINDOWS_RESERVED.has(stem)) return true;
  }
  return false;
}

export function isSystemPathLike(raw) {
  const text = normalizeSlashesForWin(expandEnvVars(raw)).toLowerCase().replace(/\\+$/, '');
  return SYSTEM_PREFIXES.some((p) => text === p || text.startsWith(p + '\\'));
}

export function isSensitivePathLike(raw) {
  const text = normalizeSlashesForWin(expandEnvVars(raw)).toLowerCase().replace(/\\+$/, '');
  return SENSITIVE_PREFIXES.some((p) => text === p || text.startsWith(p + '\\'));
}

const REAL_CACHE_TTL_MS = 400;
const REAL_CACHE_MAX = 512;
const realpathCache = new Map();

// 找到最近存在的祖先并 realpath；不存在的后代以规范化字符串拼接回去。
// fresh=true 时绕过短 TTL 缓存（写/删/移动等变更路径必须实时解析）。
export function resolveLooseRealpath(target, { fresh = false } = {}) {
  let current = path.resolve(target);
  const cacheKey = current.toLowerCase();
  if (!fresh) {
    const cached = realpathCache.get(cacheKey);
    if (cached && Date.now() - cached.at < REAL_CACHE_TTL_MS) return cached.value;
  }
  const finalize = (value) => {
    if (realpathCache.size >= REAL_CACHE_MAX) {
      const oldest = realpathCache.keys().next().value;
      if (oldest !== undefined) realpathCache.delete(oldest);
    }
    realpathCache.set(cacheKey, { at: Date.now(), value });
    return value;
  };
  const tail = [];
  for (let i = 0; i < 64; i++) {
    try {
      const real = fs.realpathSync.native(current);
      return finalize(tail.length ? path.join(real, ...tail.reverse()) : real);
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') {
        return finalize({ real: null, error: error.code || 'UNREADABLE' });
      }
      const parent = path.dirname(current);
      if (parent === current) break;
      tail.push(path.basename(current));
      current = parent;
    }
  }
  return finalize({ real: null, error: 'ROOT' });
}

export function lstatSafe(target) {
  try { return fs.lstatSync(target); } catch { return null; }
}

export function statSafe(target) {
  try { return fs.statSync(target); } catch { return null; }
}

export function isSymlinkOrJunction(target) {
  const st = lstatSafe(target);
  return Boolean(st && (st.isSymbolicLink() || (typeof st.isDirectory === 'function' && st.isDirectory() && /junction/i.test(String(st.ino ?? '')))));
}

export function checkPath(raw, { allowSystem = false, allowSensitive = false, mustExist = false, forWrite = false, fresh = false } = {}) {
  const reasons = [];
  if (typeof raw !== 'string' || !raw.trim()) {
    return { ok: false, code: 'EMPTY_PATH', reasons: ['path is empty'], blocking: ['path is empty'], raw };
  }
  if (raw.includes('\u0000')) return { ok: false, code: 'NUL_BYTE', reasons: ['path contains NUL byte'], blocking: ['path contains NUL byte'], raw };
  const expanded = expandEnvVars(raw.trim());
  if (isUncLike(expanded)) return { ok: false, code: 'UNC_BLOCKED', reasons: ['UNC / device paths are blocked'], blocking: ['UNC / device paths are blocked'], raw, expanded };
  if (looksLikeShortName(expanded)) {
    // 8.3 短名本身不直接拒绝读，但必须解析到真实长路径；无法解析时拒绝（防短名逃逸）
    reasons.push('8.3 short name detected');
  }
  if (hasTrailingDotOrSpace(expanded)) reasons.push('trailing dot/space component is ambiguous on Windows');
  if (isReservedDeviceName(expanded)) reasons.push('reserved device name');
  if (!/^[a-zA-Z]:\\/.test(normalizeSlashesForWin(expanded)) && !expanded.startsWith('\\\\')) {
    // 相对路径按当前进程 cwd 解析并标注
    reasons.push('relative path resolved against server working directory');
  }
  let absolute = path.resolve(normalizeSlashesForWin(expanded));
  if (path.parse(absolute).root.toLowerCase() !== 'c:\\') {
    // 允许其他固定盘，但需要明示
    if (!/^[a-z]:\\/i.test(absolute)) reasons.push('non-drive absolute path');
  }
  const resolved = resolveLooseRealpath(absolute, { fresh });
  if (resolved && typeof resolved === 'object' && resolved.error) {
    return { ok: false, code: 'RESOLVE_FAILED', reasons: [...reasons, `cannot resolve path: ${resolved.error}`], blocking: [...reasons, `cannot resolve path: ${resolved.error}`], raw, absolute };
  }
  const real = typeof resolved === 'string' ? resolved : absolute;
  const realNorm = normalizeSlashesForWin(real);
  const base = path.basename(absolute);
  if (looksLikeShortName(base) && realNorm.toLowerCase() === absolute.toLowerCase()) {
    return { ok: false, code: 'SHORT_NAME_UNRESOLVED', reasons: ['8.3 short name could not be resolved'], blocking: ['8.3 short name could not be resolved'], raw, absolute };
  }
  if (!allowSystem && isSystemPathLike(realNorm)) reasons.push('path points into a system directory');
  if (!allowSensitive && isSensitivePathLike(realNorm)) reasons.push('path points into a sensitive system directory');
  // 符号链接/junction 指向系统目录：解析后的 real 已包含检查；若链接本身在用户目录但目标是敏感目录也已覆盖
  const linkInfo = inspectLinkChain(absolute, realNorm);
  if (linkInfo.blocked) reasons.push(...linkInfo.reasons);
  if (mustExist) {
    const st = statSafe(realNorm);
    if (!st) {
      const blocking = [...reasons, 'path does not exist'].filter((r) => !r.includes('resolved against') && !r.includes('non-drive') && r !== '8.3 short name detected');
      return { ok: false, code: 'NOT_FOUND', reasons: [...reasons, 'path does not exist'], blocking, raw, absolute, real: realNorm };
    }
  }
  if (forWrite) {
    const parent = path.dirname(realNorm);
    const pst = statSafe(parent);
    if (mustExist && !pst) return { ok: false, code: 'PARENT_NOT_FOUND', reasons: [...reasons, 'parent directory does not exist'], raw, absolute, real: realNorm };
  }
  const blocking = reasons.filter((r) => !r.includes('resolved against') && !r.includes('non-drive') && r !== '8.3 short name detected');
  return {
    ok: blocking.length === 0,
    code: blocking.length ? 'PATH_DENIED' : 'OK',
    reasons,
    blocking,
    raw,
    expanded,
    absolute,
    real: realNorm,
    isSystem: isSystemPathLike(realNorm),
    isSensitive: isSensitivePathLike(realNorm),
    linkChain: linkInfo.links,
  };
}

// 链接链检查结果短 TTL 缓存：realpath 每次都实时校验，链缓存只用于避免对同一路径反复逐级 lstat。
// 若期间出现"链接→系统目录"，realpath 结果本身已进入敏感前缀并会在主流程被拦截，因此不依赖本缓存发现该逃逸。
const LINK_CACHE_TTL_MS = 1500;
const LINK_CACHE_MAX = 512;
const linkChainCache = new Map();

export function invalidatePathGuardCache(prefix = '') {
  if (!prefix) { linkChainCache.clear(); realpathCache.clear(); return; }
  const keyPrefix = String(prefix).toLowerCase();
  for (const key of linkChainCache.keys()) {
    if (key.startsWith(keyPrefix)) linkChainCache.delete(key);
  }
  for (const key of realpathCache.keys()) {
    if (key.startsWith(keyPrefix)) realpathCache.delete(key);
  }
}

export function inspectLinkChain(absolute, realTarget) {
  const cacheKey = `${String(absolute).toLowerCase()}|${String(realTarget).toLowerCase()}`;
  const cached = linkChainCache.get(cacheKey);
  const now = Date.now();
  if (cached && now - cached.at < LINK_CACHE_TTL_MS) return cached.value;
  const links = [];
  const parts = absolute.split('\\');
  let current = parts[0] + '\\';
  for (let i = 1; i < parts.length; i++) {
    current = path.join(current, parts[i]);
    const st = lstatSafe(current);
    if (!st) break;
    if (st.isSymbolicLink()) {
      const target = (() => { try { return fs.readlinkSync(current); } catch { return null; } })();
      links.push({ path: current, target });
    }
  }
  const realLower = String(realTarget).toLowerCase();
  const realIsSensitive = isSensitivePathLike(realLower);
  const linksPointSystem = links.length > 0 && realIsSensitive;
  const result = {
    blocked: linksPointSystem,
    reasons: linksPointSystem ? [`symlink/junction resolves into sensitive directory: ${realTarget}`] : [],
    links,
  };
  if (linkChainCache.size >= LINK_CACHE_MAX) {
    // 简单 FIFO 淘汰最旧条目（Map 保持插入顺序）
    const oldest = linkChainCache.keys().next().value;
    if (oldest !== undefined) linkChainCache.delete(oldest);
  }
  linkChainCache.set(cacheKey, { at: now, value: result });
  return result;
}

export function pathWithin(parent, child) {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

export function homeDir() {
  return os.homedir();
}

export function describePathPolicy() {
  return {
    systemPrefixes: [...SYSTEM_PREFIXES],
    sensitivePrefixes: [...SENSITIVE_PREFIXES],
    blocked: ['UNC', '\\\\?\\', '\\\\.\\', 'reserved device names', 'trailing dot/space', 'unresolved 8.3 short names', 'symlink into sensitive dirs'],
  };
}