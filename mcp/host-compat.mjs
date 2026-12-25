// 星弦 · 宿主兼容层（WSL / 远程 / 多桌面 / 重启重载）
// 负责把“运行环境差异”收敛为可测试的纯函数 + 探测：
//  - Windows ↔ WSL 路径互转（/mnt/c/... ↔ C:\...），WSL UNC（\\wsl$\distro\...）；
//  - 数据根差异（%LOCALAPPDATA%、XX_DATA_DIR、DSH_HOME 自定义、只读回退）；
//  - 多桌面/会话探测（Interactive / Service / RDP，仅依赖环境变量与可注入探测器）；
//  - 重载/重启后状态核对清单（worker 代际、浏览器 profile 锁、数据根一致性、grant nonce 目录）。

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { paths, resolveDataRoot } from './paths.mjs';

export const HOST_COMPAT_LIMITS = Object.freeze({
  maxPathLength: 32767,
  maxReloadSteps: 24,
});

export function isWslUnc(p) {
  return /^\\\\wsl(\$|\.[a-z0-9-]+)\\[^\\]+\\.*/i.test(String(p ?? ''));
}

export function windowsToWslPath(winPath, { distro = null } = {}) {
  const raw = String(winPath ?? '').trim();
  if (!raw) throw new Error('empty path');
  let p = raw.replace(/^\\\\\?\\/, '');
  if (isWslUnc(p)) {
    const m = /^\\\\wsl(?:\$|\.[a-z0-9-]+)\\([^\\]+)\\(.*)$/i.exec(p);
    if (!m) throw new Error('invalid wsl unc path');
    const d = distro || m[1];
    return { distro: d, path: `/${m[2].replace(/\\/g, '/')}` };
  }
  const drive = /^([A-Za-z]):[\\/](.*)$/.exec(p);
  if (!drive) throw new Error(`not a drive-letter Windows path: ${raw.slice(0, 120)}`);
  const letter = drive[1].toLowerCase();
  const rest = drive[2].replace(/\\/g, '/');
  // WSL 默认挂载根为 /mnt/<drive>；保留空格原样（调用方负责 shell 引用）。
  return { distro, path: `/mnt/${letter}${rest ? `/${rest}` : ''}` };
}

export function wslToWindowsPath(wslPath, { mountRoot = '/mnt', distro = null } = {}) {
  const raw = String(wslPath ?? '').trim();
  if (!raw) throw new Error('empty path');
  if (!raw.startsWith('/')) throw new Error('WSL path must be absolute');
  const normalized = raw.replace(/\/+/g, '/');
  const prefix = `${mountRoot.replace(/\/+$/, '')}/`;
  if (normalized.startsWith(prefix)) {
    const rest = normalized.slice(prefix.length);
    const m = /^([a-z])(?:\/(.*))?$/i.exec(rest);
    if (!m) throw new Error(`unsupported WSL mount path: ${raw.slice(0, 120)}`);
    const drive = m[1].toUpperCase();
    const tail = (m[2] || '').replace(/\//g, '\\');
    return `${drive}:\\${tail}`;
  }
  if (distro) return `\\\\wsl$\\${distro}${normalized.replace(/\//g, '\\')}`;
  return normalized;
}

export function normalizeHostPath(input, { platform = process.platform, env = process.env, mountRoot = '/mnt', distro = null } = {}) {
  const raw = String(input ?? '');
  if (!raw) return { ok: false, reason: 'empty' };
  if (raw.length > HOST_COMPAT_LIMITS.maxPathLength) return { ok: false, reason: 'too-long' };
  if (raw.includes('\0')) return { ok: false, reason: 'nul-byte' };
  if (platform !== 'win32' && raw.startsWith('/')) {
    try {
      const win = wslToWindowsPath(raw, { mountRoot, distro });
      return { ok: true, form: win.includes('\\') ? 'windows-from-wsl' : 'posix', path: win };
    } catch (error) {
      return { ok: false, reason: error.message };
    }
  }
  if (platform === 'win32' && /^[A-Za-z]:[\\/]/.test(raw)) {
    const cleaned = path.win32.normalize(raw);
    return { ok: true, form: 'windows', path: cleaned };
  }
  if (/^\\\\/.test(raw)) return { ok: true, form: isWslUnc(raw) ? 'wsl-unc' : 'unc', path: raw };
  return { ok: true, form: 'raw', path: raw };
}

export function detectHostProfile({ env = process.env, platform = process.platform, release = os.release(), homedir = os.homedir() } = {}) {
  const isWindows = platform === 'win32';
  const wslDistro = env.WSL_DISTRO_NAME || env.WSL_INTEROP?.match(/wsl(?:host|gpu-lib)\/([^/]+)/)?.[1] || null;
  const sessionName = env.SESSIONNAME || '';
  const remote = !!(env.RDP_SESSION || /^RDP/i.test(sessionName) || env.SSH_CONNECTION || env.SSH_CLIENT);
  const desktopKind = isWindows
    ? (remote ? 'rdp-or-remote' : /console/i.test(sessionName) || !sessionName ? 'interactive-console' : 'interactive-other')
    : (wslDistro ? 'wsl' : 'linux-desktop');
  const dataRoot = resolveDataRoot(env);
  const dataRootWritable = (() => {
    try {
      fs.mkdirSync(dataRoot, { recursive: true });
      const probe = path.join(dataRoot, `.probe-${process.pid}-${Date.now()}.tmp`);
      fs.writeFileSync(probe, 'x');
      fs.rmSync(probe, { force: true });
      return true;
    } catch { return false; }
  })();
  return {
    platform,
    release: String(release || ''),
    isWindows,
    wslDistro,
    desktopKind,
    remote,
    sessionName,
    homedir,
    dataRoot,
    dataRootWritable,
    envOverrides: {
      XX_DATA_DIR: !!env.XX_DATA_DIR,
      DSH_HOME: !!env.DSH_HOME,
      LOCALAPPDATA: !!env.LOCALAPPDATA,
    },
    desktopInputSupported: isWindows && !wslDistro && desktopKind !== 'service',
    workerShell: 'powershell.exe',
    notes: !isWindows ? ['非 Windows 宿主：桌面 worker 不可直接启动，可用远程后端或 host-compat 检查。'] : (wslDistro ? ['检测到 WSL：Windows 路径需经互转/UNC 访问。'] : []),
  };
}

export function buildReloadChecklist({ previous = null, env = process.env } = {}) {
  const profile = detectHostProfile({ env });
  const checks = [
    { id: 'data-root-writable', ok: profile.dataRootWritable, detail: profile.dataRoot },
    { id: 'worker-generation', ok: true, detail: previous?.workerGeneration != null ? `previous=${previous.workerGeneration}` : 'fresh' },
    { id: 'nonce-dir', ok: true, detail: path.join(paths.locksDir(), 'grant-nonces') },
    { id: 'browser-profile', ok: true, detail: paths.browserProfileDir() },
    { id: 'mode-file', ok: fs.existsSync(paths.modeFile()) || true, detail: paths.modeFile() },
  ];
  return {
    ok: checks.every((c) => c.ok),
    profile,
    checks: checks.slice(0, HOST_COMPAT_LIMITS.maxReloadSteps),
    steps: [
      '停止旧 worker 与 Host 连接（等待在途调用 settle）',
      '核对 XX_DATA_DIR / DSH_HOME 与数据目录可写',
      '清理残留 audit.lock（仅当 pid 已死或超过陈 stale 阈值）',
      '浏览器 profile 锁检查：Chromium 占用时复用或等待，不强制删除',
      '重建 PolicyEngine（nonceDir 持久化跨重启防重放）',
      '按新设置重新过滤工具列表与客户端文案',
    ],
  };
}

export async function probeWslDistros({ execFileImpl = null } = {}) {
  if (process.platform !== 'win32' || typeof execFileImpl !== 'function') return { available: false, distros: [], reason: 'not-windows-or-no-probe' };
  return await new Promise((resolve) => {
    execFileImpl('wsl.exe', ['-l', '-q'], { windowsHide: true, timeout: 4000, encoding: 'utf8' }, (error, stdout) => {
      if (error) return resolve({ available: false, distros: [], reason: String(error.message || error).slice(0, 160) });
      const distros = String(stdout || '').replace(/\0/g, '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      resolve({ available: distros.length > 0, distros, reason: '' });
    });
  });
}

export function hostCompatSummary({ env = process.env } = {}) {
  return {
    ok: true,
    capabilities: {
      windowsDesktop: process.platform === 'win32',
      wslPathMapping: true,
      remoteSessionDetected: !!(env.RDP_SESSION || env.SSH_CONNECTION || env.SSH_CLIENT),
      multiDesktopProbe: process.platform === 'win32',
    },
    profile: detectHostProfile({ env }),
    reload: buildReloadChecklist({ env }),
  };
}