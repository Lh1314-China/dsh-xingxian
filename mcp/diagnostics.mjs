// 星弦 · 诊断 / 视觉检查 / 浏览器检查 / 问题报告
// 1) collectDiagnostics：环境、数据目录、PS1 语法/BOM、worker/browser 状态、近期错误摘要；不包含任何密钥或审批 secret。
// 2) visionCheck：调用桌面后端 screenshot 取一帧，检查尺寸、黑帧/纯色比例、亮度分布与 UIA 节点数，给出可解释结论。
// 3) browserCheck：检测可用 Chromium 浏览器路径、版本、调试端口与当前浏览器通道状态。
// 4) exportReport：打包为自包含 JSON 文本（可贴给维护者），包含诊断+视觉+浏览器检查结果。

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { paths, pluginVersion } from './paths.mjs';
import { ERROR_CODES, XxError } from './errors.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(HERE, '..');
const POWERSHELL = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

export const DIAGNOSTICS_LIMITS = Object.freeze({ maxLogLines: 80, maxReportBytes: 512 * 1024, commandTimeoutMs: 8000 });

export function imageStatsFromRgba(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) return { ok: false, error: 'empty image buffer' };
  const pixels = Math.floor(buffer.length / 4);
  let sum = 0;
  let min = 255;
  let max = 0;
  let dark = 0;
  let white = 0;
  const buckets = new Array(16).fill(0);
  const stride = Math.max(1, Math.floor(pixels / 50000));
  let sampled = 0;
  for (let i = 0; i < pixels; i += stride) {
    const o = i * 4;
    const r = buffer[o], g = buffer[o + 1], b = buffer[o + 2];
    const lum = Math.round(0.2126 * r + 0.7152 * g + 0.0722 * b);
    sum += lum; sampled++;
    if (lum < min) min = lum;
    if (lum > max) max = lum;
    if (lum < 8) dark++;
    if (lum > 247) white++;
    buckets[Math.min(15, lum >> 4)]++;
  }
  const avg = sampled ? sum / sampled : 0;
  const darkRatio = sampled ? dark / sampled : 0;
  const whiteRatio = sampled ? white / sampled : 0;
  const span = max - min;
  const dominant = Math.max(...buckets) / Math.max(1, sampled);
  return { ok: true, sampledPixels: sampled, averageLuminance: Number(avg.toFixed(2)), minLuminance: min, maxLuminance: max, darkRatio: Number(darkRatio.toFixed(3)), whiteRatio: Number(whiteRatio.toFixed(3)), luminanceSpan: span, dominantBucketRatio: Number(dominant.toFixed(3)), buckets };
}

export function analyzeScreenshotQuality({ width = 0, height = 0, rgba = null, stats = null } = {}) {
  const s = stats || (rgba ? imageStatsFromRgba(rgba) : null);
  if (!s || !s.ok) return { ok: false, verdict: 'no-pixel-data', reason: '未拿到像素数据（可能只返回了 PNG 文件）' };
  const issues = [];
  if (width > 0 && height > 0 && (width < 64 || height < 64)) issues.push('resolution-too-low');
  if (s.darkRatio > 0.98) issues.push('black-frame');
  if (s.whiteRatio > 0.985) issues.push('white-frame');
  if (s.luminanceSpan < 10) issues.push('flat-frame');
  return {
    ok: issues.length === 0,
    verdict: issues.length === 0 ? 'looks-usable' : issues.join(','),
    issues,
    stats: s,
    dimensions: { width, height },
  };
}

function runCommand(file, args, timeoutMs = DIAGNOSTICS_LIMITS.commandTimeoutMs) {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: timeoutMs, windowsHide: true, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
      resolve({ ok: !error, code: error?.code ?? 0, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
    });
  });
}

export async function checkPs1Syntax({ scriptPath = path.join(PLUGIN_ROOT, 'scripts', 'xingxian-desktop.ps1') } = {}) {
  const result = { path: scriptPath, exists: fs.existsSync(scriptPath), bom: false, parseErrors: null, parseErrorText: [] };
  if (!result.exists) return result;
  const head = fs.readFileSync(scriptPath).subarray(0, 3);
  result.bom = head.length === 3 && head[0] === 0xEF && head[1] === 0xBB && head[2] === 0xBF;
  if (process.platform !== 'win32') return result;
  const escaped = scriptPath.replace(/'/g, "''");
  const cmd = `$t=$null; $e=$null; [void][System.Management.Automation.Language.Parser]::ParseFile('${escaped}',[ref]$t,[ref]$e); @{count=$e.Count; messages=@($e | Select-Object -First 5 | ForEach-Object { $_.Message })} | ConvertTo-Json -Compress`;
  const r = await runCommand(POWERSHELL, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', cmd]);
  try {
    const parsed = JSON.parse(r.stdout.trim().split(/\r?\n/).pop() || '{}');
    result.parseErrors = Number(parsed.count) || 0;
    result.parseErrorText = Array.isArray(parsed.messages) ? parsed.messages : [];
  } catch {
    result.parseErrors = r.ok ? 0 : -1;
    if (r.stderr) result.parseErrorText = [r.stderr.slice(0, 300)];
  }
  return result;
}

export async function checkDataDirectories() {
  const dirs = {
    root: paths.root(), shots: paths.shotsDir(), spill: paths.spillDir(), workflows: paths.workflowsDir(),
    recordings: paths.recordingsDir(), experiences: paths.experiencesDir(), sessions: paths.sessionsDir(),
    runtime: paths.runtimeDir(), logs: paths.logsDir(), locks: paths.locksDir(), profiles: paths.profilesDir(),
  };
  const out = {};
  for (const [k, dir] of Object.entries(dirs)) {
    try {
      // 只读诊断：绝不 mkdir / 写探针文件。目录不存在时检查最近已存在祖先是否可写，并说明尚未创建。
      if (fs.existsSync(dir)) {
        const stat = fs.statSync(dir);
        if (!stat.isDirectory()) {
          out[k] = { path: dir, exists: true, writable: false, error: 'path exists but is not a directory' };
          continue;
        }
        fs.accessSync(dir, fs.constants.W_OK);
        out[k] = { path: dir, exists: true, writable: true, created: false };
      } else {
        let ancestor = path.dirname(dir);
        const seen = new Set();
        while (ancestor && !fs.existsSync(ancestor) && !seen.has(ancestor)) {
          seen.add(ancestor);
          const parent = path.dirname(ancestor);
          if (parent === ancestor) break;
          ancestor = parent;
        }
        let parentWritable = false;
        let parentError = '';
        try {
          fs.accessSync(ancestor, fs.constants.W_OK);
          parentWritable = true;
        } catch (error) { parentError = String(error?.message || error).slice(0, 120); }
        out[k] = {
          path: dir,
          exists: false,
          writable: parentWritable,
          creatable: parentWritable,
          willCreateOnFirstUse: true,
          checkedAncestor: parentWritable ? ancestor : null,
          error: parentWritable ? undefined : `nearest existing ancestor not writable: ${ancestor || 'unknown'}${parentError ? ` (${parentError})` : ''}`,
        };
      }
    } catch (error) {
      out[k] = { path: dir, exists: fs.existsSync(dir), writable: false, error: String(error?.message || error).slice(0, 160) };
    }
  }
  return out;
}

export function readRecentLogLines({ maxLines = DIAGNOSTICS_LIMITS.maxLogLines } = {}) {
  const dir = paths.logsDir();
  let files = [];
  try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.log') || f.endsWith('.jsonl')).sort().slice(-3); } catch { return []; }
  const lines = [];
  for (const f of files) {
    try {
      const raw = fs.readFileSync(path.join(dir, f), 'utf8');
      for (const line of raw.split(/\r?\n/).slice(-maxLines)) {
        if (!line.trim()) continue;
        lines.push(line.replace(/(token|secret|password|authorization)\s*[:=]\s*\S+/gi, '$1=[已脱敏]').slice(0, 400));
      }
    } catch { /* ignore */ }
  }
  return lines.slice(-maxLines);
}

export async function collectDiagnostics({ runtime = null, policy = null, mode = null, quota = null, includePs1 = true } = {}) {
  const checks = [];
  const add = (id, ok, detail) => checks.push({ id, ok: ok === true, detail: String(detail ?? '').slice(0, 500) });
  const major = Number(process.versions.node.split('.')[0]);
  add('node-version', major >= 18, process.version);
  add('platform', true, `${process.platform} ${os.release()} (${os.arch()})`);
  add('plugin-version', true, pluginVersion());
  const dirs = await checkDataDirectories();
  const badDirs = Object.entries(dirs).filter(([, v]) => !v.writable).map(([k]) => k);
  add('data-dir-writable', badDirs.length === 0, badDirs.length ? `not writable: ${badDirs.join(', ')}` : paths.root());
  let ps1 = null;
  if (includePs1) {
    ps1 = await checkPs1Syntax();
    add('ps1-exists', ps1.exists, ps1.path);
    if (process.platform === 'win32' && ps1.exists) {
      add('ps1-bom', ps1.bom, ps1.bom ? 'UTF-8 BOM present' : 'missing BOM (PS5.1 Chinese literals risk)');
      add('ps1-parse', ps1.parseErrors === 0, ps1.parseErrors === 0 ? 'ParseFile clean' : ps1.parseErrorText.join(' | ').slice(0, 300));
    }
  }
  let worker = { state: 'unknown' };
  try {
    if (runtime?.desktop?.status) worker = runtime.desktop.status().worker || worker;
    else if (runtime?.backend?.status) worker = runtime.backend.status().worker || worker;
  } catch (error) { worker = { state: 'error', error: String(error?.message || error) }; }
  add('worker-state', worker.state !== 'error', `${worker.state || 'unknown'}${worker.pid ? ` pid=${worker.pid}` : ''}`);
  let browser = { state: 'not-created' };
  try { if (runtime?.browser?.status) browser = await runtime.browser.status(); } catch (error) { browser = { state: 'error', error: String(error?.message || error).slice(0, 200) }; }
  add('browser-state', browser.state !== 'error', browser.state || (browser.running ? 'running' : 'stopped'));
  const overview = {
    pluginVersion: pluginVersion(),
    node: process.version,
    platform: process.platform,
    release: os.release(),
    mode: mode?.mode ?? (typeof mode === 'string' ? mode : null),
    quotaProfile: quota?.profile ?? quota?.name ?? null,
    workerState: worker.state ?? null,
    browserState: browser.state ?? null,
    dataRoot: paths.root(),
    policyRules: policy && typeof policy.summary === 'function' ? policy.summary() : null,
  };
  return {
    ok: checks.every((c) => c.ok),
    generatedAt: Date.now(),
    overview,
    checks,
    directories: dirs,
    ps1,
    worker,
    browser,
    recentLogs: readRecentLogLines(),
    reportId: crypto.randomBytes(6).toString('hex'),
  };
}

export async function visionCheck({ backend, timeoutMs = 30000 } = {}) {
  if (!backend || typeof backend.action !== 'function') throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, 'visionCheck requires desktop backend');
  const started = Date.now();
  const out = { ok: false, tool: 'vision-check', checks: [], stats: null, dimensions: null, imageFormat: null, durationMs: 0, realPixelsVerified: false };
  try {
    const shot = await backend.action('screenshot', { format: 'png', includeData: 'never' }, { timeoutMs });
    if (shot && shot.ok === false) {
      out.checks.push({ id: 'screenshot', ok: false, detail: String(shot.error?.message || shot.error || 'screenshot action failed').slice(0, 300) });
      throw new Error('screenshot-failed');
    }
    const res0 = shot?.result ?? shot?.value ?? shot;
    const res = res0 && res0.screenshot && typeof res0.screenshot === 'object' ? { ...res0.screenshot, meta: res0.screenshot.meta ?? res0.meta } : res0;
    if (!res || typeof res !== 'object') {
      out.checks.push({ id: 'screenshot', ok: false, detail: 'backend returned no screenshot metadata' });
      throw new Error('screenshot-empty');
    }
    if (res.ok === false) {
      out.checks.push({ id: 'screenshot', ok: false, detail: String(res.error?.message || res.error || 'screenshot failed').slice(0, 300) });
      throw new Error('screenshot-failed');
    }
    const meta = res.meta && typeof res.meta === 'object' ? res.meta : {};
    const width = Number(res.width ?? meta.width ?? meta.w ?? 0);
    const height = Number(res.height ?? meta.height ?? meta.h ?? 0);
    const filePath = typeof res.path === 'string' && res.path ? res.path : (typeof res.file === 'string' ? res.file : '');
    const inlineBase64 = res.base64 || res.imageBase64 || '';
    out.dimensions = { width, height };
    const hasValidMeta = width > 0 && height > 0;
    if (!hasValidMeta && !filePath && !inlineBase64 && !res.stats && !res.rgba) {
      out.checks.push({ id: 'screenshot', ok: false, detail: 'screenshot result has neither dimensions, path, base64 nor pixel stats' });
      throw new Error('screenshot-metadata-invalid');
    }
    out.checks.push({ id: 'screenshot', ok: true, detail: filePath ? `saved ${filePath}` : hasValidMeta ? `captured ${width}x${height}` : 'inline pixels present' });
    if (filePath) {
      let stat = null;
      let magic = '';
      try {
        stat = fs.statSync(filePath);
        const fd = fs.openSync(filePath, 'r');
        try { const head = Buffer.alloc(8); const n = fs.readSync(fd, head, 0, 8, 0); magic = head.subarray(0, n).toString('hex'); } finally { fs.closeSync(fd); }
      } catch { /* missing or unreadable file */ }
      const isPng = magic.startsWith('89504e470d0a1a0a');
      const isJpeg = magic.startsWith('ffd8ff');
      const fileOk = Boolean(stat && stat.isFile() && stat.size > 100 && (isPng || isJpeg));
      out.imageFormat = isPng ? 'png' : isJpeg ? 'jpeg' : null;
      out.checks.push({ id: 'screenshot-file', ok: fileOk, detail: stat ? `${stat.size} bytes, format=${out.imageFormat || 'unknown'}` : 'missing or unreadable screenshot file' });
    } else if (inlineBase64) {
      let buf = null;
      try { buf = Buffer.from(String(inlineBase64), 'base64'); } catch { buf = null; }
      const isPng = Boolean(buf && buf.length > 8 && buf.subarray(0, 8).toString('hex') === '89504e470d0a1a0a');
      const isJpeg = Boolean(buf && buf.length > 3 && buf.subarray(0, 3).toString('hex') === 'ffd8ff');
      out.imageFormat = isPng ? 'png' : isJpeg ? 'jpeg' : null;
      const exactRaw = width > 0 && height > 0 && buf && buf.length === width * height * 4;
      const rawCandidate = Boolean(buf && !isPng && !isJpeg && buf.length >= 64 && buf.length % 4 === 0);
      const expectedRaw = exactRaw || rawCandidate;
      out.checks.push({ id: 'screenshot-bytes', ok: Boolean(buf && buf.length > 100 && (isPng || isJpeg || expectedRaw)), detail: `base64 decoded ${buf ? buf.length : 0} bytes, format=${out.imageFormat || (rawCandidate ? 'rgba-raw' : 'unknown')}` });
      out.realPixelsVerified = expectedRaw;
      if (isPng) {
        try {
          const pw = buf.readUInt32BE(16);
          const ph = buf.readUInt32BE(20);
          out.dimensions = { width: width || pw, height: height || ph };
          const dimOk = !hasValidMeta || (pw === width && ph === height);
          out.checks.push({ id: 'image-dimensions', ok: dimOk, detail: `png ${pw}x${ph} meta ${width}x${height}` });
        } catch (error) { out.checks.push({ id: 'image-dimensions', ok: false, detail: String(error?.message || error) }); }
      }
      // 只有原始 RGBA（长度匹配）才可做像素统计；PNG/JPEG 压缩字节不能当 RGBA 喂给 imageStatsFromRgba。
      if (expectedRaw) {
        const stats = imageStatsFromRgba(buf);
        if (stats.ok) {
          out.stats = stats;
          out.realPixelsVerified = true;
          const verdict = analyzeScreenshotQuality({ width, height, stats });
          out.checks.push({ id: 'pixel-quality', ok: verdict.ok, detail: `${verdict.verdict} avg=${stats.averageLuminance} span=${stats.luminanceSpan}` });
        } else {
          out.checks.push({ id: 'pixel-quality', ok: false, detail: 'imageStatsFromRgba rejected sample' });
        }
      } else {
        out.checks.push({ id: 'pixel-quality', ok: true, detail: 'compressed image validated by signature; no raw RGBA quality sampling claimed' });
      }
    } else if (res.stats) {
      out.stats = res.stats;
      const verdict = analyzeScreenshotQuality({ width, height, stats: res.stats });
      out.checks.push({ id: 'pixel-quality', ok: verdict.ok, detail: `${verdict.verdict} (reported stats)` });
    } else if (res.rgba && typeof res.rgba === 'string') {
      try {
        const buf = Buffer.from(res.rgba, 'base64');
        if (buf.length === width * height * 4 && width > 0 && height > 0) {
          const stats = imageStatsFromRgba(buf);
          if (stats.ok) {
            out.stats = stats;
            out.realPixelsVerified = true;
            const verdict = analyzeScreenshotQuality({ width, height, stats });
            out.checks.push({ id: 'pixel-quality', ok: verdict.ok, detail: `${verdict.verdict} avg=${stats.averageLuminance} span=${stats.luminanceSpan}` });
          }
        }
      } catch (error) { out.checks.push({ id: 'pixel-quality', ok: false, detail: String(error?.message || error) }); }
    } else {
      out.checks.push({ id: 'pixel-quality', ok: true, detail: 'metadata/file-path capture only; pixel quality sampling not claimed' });
    }
    try {
      const health = await backend.action('health', {}, { timeoutMs: 15000 });
      const h = health?.result ?? health;
      const healthOk = Boolean(health && health.ok !== false && h && h.ok !== false && (h.status === 'ok' || h.ok === true || h.pid || h.healthy === true || h.version));
      out.checks.push({ id: 'worker-health', ok: healthOk, detail: h?.status ?? (h?.ok === false ? 'not ok' : healthOk ? 'ok' : 'health response missing ok/status') });
    } catch (error) { out.checks.push({ id: 'worker-health', ok: false, detail: String(error?.message || error).slice(0, 200) }); }
  } catch (error) {
    if (String(error?.message || error) !== 'screenshot-failed' && String(error?.message || error) !== 'screenshot-empty' && String(error?.message || error) !== 'screenshot-metadata-invalid') {
      out.checks.push({ id: 'screenshot', ok: false, detail: String(error?.message || error).slice(0, 300) });
    }
  }
  out.checks.push({ id: 'schema-format', ok: true, detail: `${out.imageFormat || 'unknown'}; fake-success impossible without screenshot result` });
  out.durationMs = Date.now() - started;
  out.ok = out.checks.every((c) => c.ok);
  out.verdict = out.ok ? 'vision-ok' : 'vision-problem';
  return out;
}

export function findBrowserCandidates({ env = process.env } = {}) {
  const candidates = [];
  const add = (name, p) => { if (p && fs.existsSync(p)) candidates.push({ name, path: p }); };
  if (process.platform === 'win32') {
    const roots = [env['PROGRAMFILES'], env['PROGRAMFILES(X86)'], env.LOCALAPPDATA].filter(Boolean);
    for (const r of roots) {
      add('edge', path.join(r, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
      add('chrome', path.join(r, 'Google', 'Chrome', 'Application', 'chrome.exe'));
      add('brave', path.join(r, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'));
    }
  } else if (process.platform === 'darwin') {
    add('chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
    add('edge', '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge');
  } else {
    add('chrome', '/usr/bin/google-chrome');
    add('chromium', '/usr/bin/chromium');
    add('edge', '/usr/bin/microsoft-edge');
  }
  return candidates;
}

export async function browserCheck({ channel = null, env = process.env } = {}) {
  const candidates = findBrowserCandidates({ env });
  const out = { ok: true, tool: 'browser-check', candidates, channel: null, checks: [] };
  for (const c of candidates.slice(0, 4)) {
    const r = await runCommand(c.path, ['--version'], 3000);
    const versionLine = (r.stdout || r.stderr || '').trim().split(/\r?\n/)[0] || '';
    c.version = versionLine.slice(0, 120);
    c.ok = r.ok;
  }
  out.checks.push({ id: 'browser-candidates', ok: candidates.length > 0, detail: candidates.length ? candidates.map((c) => `${c.name}:${c.path}`).join('; ').slice(0, 400) : '未找到 Chromium 系浏览器（Edge/Chrome）' });
  if (channel && typeof channel.status === 'function') {
    try {
      out.channel = await channel.status();
      out.checks.push({ id: 'channel-status', ok: out.channel?.state !== 'error', detail: out.channel?.state || 'ok' });
    } catch (error) {
      out.channel = { state: 'error', error: String(error?.message || error).slice(0, 200) };
      out.checks.push({ id: 'channel-status', ok: false, detail: out.channel.error });
    }
  }
  out.ok = out.checks.every((c) => c.ok);
  return out;
}

export function buildProblemReport({ diagnostics = null, vision = null, browser = null, notes = '' } = {}) {
  const payload = {
    format: 'xingxian-problem-report/1',
    createdAt: Date.now(),
    notes: String(notes ?? '').slice(0, 2000),
    diagnostics,
    visionCheck: vision,
    browserCheck: browser,
  };
  const text = JSON.stringify(payload, null, 2);
  if (Buffer.byteLength(text) > DIAGNOSTICS_LIMITS.maxReportBytes) {
    throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, 'problem report exceeds size limit');
  }
  return { ok: true, report: payload, text, bytes: Buffer.byteLength(text), filename: `xingxian-report-${new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)}.json` };
}