// 星弦 · 统一路径与数据根
// 单一真相源：所有进程（Host / MCP server / PS1 worker / 浏览器通道）使用同一数据根。
// 解析顺序：XX_DATA_DIR → DSH_HOME/dsh-xingxian → LOCALAPPDATA/dsh-xingxian → os.homedir()/.dsh/dsh-xingxian

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PLUGIN_ID = 'dsh-xingxian';
export const SERVER_NAME = 'xingxian';
export const DATA_DIR_NAME = 'dsh-xingxian';
export const ROUTE_PREFIX = '/dsh-xingxian/api';
export const TOOL_PREFIX = 'mcp__xingxian__';
export const RAW_TOOL_PREFIX = 'xingxian_';
export const PIPE_PREFIX = 'dsh-xingxian';

export const MCP_DIR = path.dirname(fileURLToPath(import.meta.url));
export const PLUGIN_ROOT = path.resolve(MCP_DIR, '..');
export const SCRIPTS_DIR = path.join(PLUGIN_ROOT, 'scripts');
export const DESKTOP_SCRIPT = path.join(SCRIPTS_DIR, 'xingxian-desktop.ps1');
export const CS_DIR = path.join(SCRIPTS_DIR, 'cs');

function safeRealpath(target) {
  try { return fs.realpathSync.native(target); } catch { return target; }
}

function isDirWritable(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.accessSync(dir, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolveDataRoot(env = process.env) {
  const explicit = env.XX_DATA_DIR && String(env.XX_DATA_DIR).trim();
  if (explicit) return path.resolve(safeRealpath(path.resolve(explicit)));
  const dshHome = env.DSH_HOME && String(env.DSH_HOME).trim();
  if (dshHome) return path.join(path.resolve(dshHome), DATA_DIR_NAME);
  const local = env.LOCALAPPDATA && String(env.LOCALAPPDATA).trim();
  if (local) return path.join(path.resolve(local), DATA_DIR_NAME);
  return path.join(os.homedir(), '.dsh', DATA_DIR_NAME);
}

let cachedRoot = null;
export function dataRoot(env = process.env) {
  if (env === process.env && cachedRoot) return cachedRoot;
  const root = resolveDataRoot(env);
  if (env === process.env) cachedRoot = root;
  return root;
}

export function resetDataRootCache() { cachedRoot = null; }

export function dataPath(...parts) {
  const root = dataRoot();
  const joined = path.resolve(root, ...parts);
  const rel = path.relative(root, joined);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`data path escapes data root: ${parts.join('/')}`);
  }
  return joined;
}

export const paths = {
  root: () => dataRoot(),
  modeFile: () => dataPath('mode.json'),
  quotaFile: () => dataPath('quota.json'),
  settingsFile: () => dataPath('settings.json'),
  auditFile: () => dataPath('audit.jsonl'),
  auditWalFile: () => dataPath('audit-wal.jsonl'),
  shotsDir: () => dataPath('shots'),
  spillDir: () => dataPath('spill'),
  workflowsDir: () => dataPath('workflows'),
  recordingsDir: () => dataPath('recordings'),
  experiencesDir: () => dataPath('experiences'),
  sessionsDir: () => dataPath('sessions'),
  overlaysDir: () => dataPath('overlays'),
  browserExtDir: () => dataPath('browser-ext'),
  updatesDir: () => dataPath('updates'),
  vmDir: () => dataPath('vm'),
  cronsDir: () => dataPath('crons'),
  profilesDir: () => dataPath('profiles'),
  browserProfileDir: () => dataPath('profiles', 'browser'),
  runtimeDir: () => dataPath('runtime'),
  logsDir: () => dataPath('logs'),
  locksDir: () => dataPath('locks'),
  grantLedger: () => dataPath('grants.jsonl'),
};

export function ensureDataDirs() {
  for (const dir of [paths.root(), paths.shotsDir(), paths.spillDir(), paths.workflowsDir(), paths.profilesDir(), paths.runtimeDir(), paths.logsDir(), paths.locksDir()]) {
    try { fs.mkdirSync(dir, { recursive: true }); } catch { /* 权限问题在写审计/截图时报错 */ }
  }
  return paths.root();
}

// 原子写 JSON（临时文件 + rename；Windows 上 rename 覆盖可能短暂 EPERM，重试）
export function atomicWriteJson(file, value, { pretty = true } = {}) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  const body = JSON.stringify(value, null, pretty ? 2 : 0);
  fs.writeFileSync(tmp, body, 'utf8');
  let lastError;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      fs.renameSync(tmp, file);
      return true;
    } catch (error) {
      lastError = error;
      if (!['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) break;
      const until = Date.now() + 15 + attempt * 20;
      while (Date.now() < until) { /* 短暂自旋等待锁释放 */ }
    }
  }
  try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
  throw lastError;
}

export function readJsonSafe(file, fallback = undefined) {
  try {
    const raw = fs.readFileSync(file, 'utf8');
    if (!raw.trim()) return fallback;
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export function fileExists(file) {
  try { fs.accessSync(file, fs.constants.F_OK); return true; } catch { return false; }
}

// 清理目录内超过 TTL 的旧文件（截图/spill）；返回删除数量
export function sweepDirectory(dir, ttlMs, { now = Date.now(), keepExtensions = null } = {}) {
  let removed = 0;
  let names;
  try { names = fs.readdirSync(dir); } catch { return 0; }
  for (const name of names) {
    if (keepExtensions && !keepExtensions.some((ext) => name.toLowerCase().endsWith(ext))) continue;
    const file = path.join(dir, name);
    try {
      const st = fs.statSync(file);
      if (!st.isFile()) continue;
      if (now - st.mtimeMs > ttlMs) { fs.rmSync(file, { force: true }); removed++; }
    } catch { /* 被占用/并发删除时跳过 */ }
  }
  return removed;
}

export function uniqueName(prefix, ext = '') {
  const stamp = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
  const rand = Math.random().toString(36).slice(2, 8);
  return `${prefix}-${stamp}-${rand}${ext}`;
}

export function shortHash(text) {
  // FNV-1a 32 位，足够做缓存键/管道名，不用于安全用途
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

export function pluginVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'package.json'), 'utf8'));
    return pkg.version || '0.0.0';
  } catch {
    return '0.0.0';
  }
}

export function whichPowerShell(env = process.env) {
  const explicit = env.XX_POWERSHELL || env.XX_PS51;
  if (explicit && fileExists(explicit)) return explicit;
  const systemRoot = env.SystemRoot || env.WINDIR || 'C:\\Windows';
  const ps51 = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  if (fileExists(ps51)) return ps51;
  return 'powershell.exe';
}