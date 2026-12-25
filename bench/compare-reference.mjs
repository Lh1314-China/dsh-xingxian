#!/usr/bin/env node
// 星弦 · 同机同条件性能对照基准：dsh-xingxian vs 本地只读参考 plugins/reference-implementation
// 纪律：
//  - 不修改参考插件任何文件；参考仅通过其公开 MCP/worker 行协议调用（行为级对照）
//  - 同机、同临时数据根策略、同操作序列、同安全模式（safe / failsafe=false）、同冷暖状态
//  - 失败显式记 FAIL 且不计入统计；任何失败或门槛不达标默认退出码 1
//  - --quick：桌面每项 2 次、浏览器每项 1~2 次；默认：桌面 ≥5 次、浏览器 ≥3 次
//  - --no-gate：只输出对照表，不因性能门槛失败（失败项仍会让退出码非 0）
//  - --json / --out=<file>：机器可读报告；--ref=<path> 覆盖参考目录

import { performance } from 'node:perf_hooks';
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BrowserChannel } from '../mcp/browser/browser-channel.mjs';
import { normalizeSettings } from '../mcp/settings.mjs';
import { resetDataRootCache } from '../mcp/paths.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(HERE, '..');
const WS_ROOT = path.resolve(PLUGIN_ROOT, '..', '..');
const REF_ROOT = process.env.XX_COMPARE_REF || path.join(WS_ROOT, 'plugins', 'reference-implementation');
const STAR_WORKER = path.join(PLUGIN_ROOT, 'scripts', 'xingxian-desktop.ps1');
const REF_WORKER = path.join(REF_ROOT, 'scripts', 'windows-uia.ps1');
const REF_MCP = path.join(REF_ROOT, 'mcp', 'server.mjs');
const POWERSHELL = process.env.XX_POWERSHELL || 'powershell.exe';

const argv = process.argv.slice(2);
const QUICK = argv.includes('--quick');
const JSON_OUT = argv.includes('--json');
const NO_GATE = argv.includes('--no-gate');
const REF_ARG = argv.find((a) => a.startsWith('--ref='));
const REF_DIR = REF_ARG ? path.resolve(REF_ARG.slice(6)) : REF_ROOT;
const OUT_ARG = argv.find((a) => a.startsWith('--out='));
const OUT_FILE = OUT_ARG ? path.resolve(OUT_ARG.slice(6)) : null;
const ITER_DESKTOP = QUICK ? 2 : 7;
const ITER_BROWSER = QUICK ? 2 : 5;
const ITER_STARTUP = QUICK ? 2 : 5;
const WARMUP = 1;
const CALL_TIMEOUT_MS = 60_000;

const BENCH_HTML = '<!doctype html><html><head><title>Bench</title></head><body><h1>Bench</h1><button id="b">Click me</button><input id="q" aria-label="Query"></body></html>';
let DATA_URL = '';

async function startDataServer() {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(BENCH_HTML);
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const addr = server.address();
  DATA_URL = `http://127.0.0.1:${addr.port}/bench`;
  return { url: DATA_URL, close: () => new Promise((resolve) => server.close(() => resolve())) };
}

function stats(samples) {
  if (!samples.length) return { n: 0, p50: 0, p95: 0, mean: 0, min: 0, max: 0, variance: 0, stdev: 0, cv: 0 };
  const sorted = [...samples].sort((a, b) => a - b);
  const pick = (q) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor(q * sorted.length)))];
  const sum = samples.reduce((a, b) => a + b, 0);
  const mean = sum / samples.length;
  const variance = samples.length > 1 ? samples.reduce((a, b) => a + (b - mean) ** 2, 0) / (samples.length - 1) : 0;
  const stdev = Math.sqrt(variance);
  return { n: samples.length, p50: pick(0.5), p95: pick(0.95), mean, min: sorted[0], max: sorted[sorted.length - 1], variance, stdev, cv: mean > 0 ? stdev / mean : 0 };
}

function round1(n) { return Number.isFinite(n) ? Number(n.toFixed(1)) : null; }

function killTree(pid) {
  if (!pid) return;
  try { execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 5000 }); } catch { /* ignore */ }
}

function listDerivedBrowserPids() {
  // 只识别本对照派生出的临时浏览器（星弦 xx-compare 临时 profile 或参考专用 agent-browser），不触碰其他人浏览器/reference-baseline
  const ps = "$ErrorActionPreference='SilentlyContinue'; Get-CimInstance Win32_Process | Where-Object { ($_.Name -eq 'chrome.exe' -or $_.Name -eq 'msedge.exe') -and $_.CommandLine -match 'xx-compare-|reference-desktop[\\\\/]+agent-browser' } | ForEach-Object { $_.ProcessId }";
  try {
    const out = execFileSync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', ps], { encoding: 'utf8', windowsHide: true, timeout: 8000 });
    return out.split(/\s+/).map((x) => Number(x)).filter((n) => Number.isInteger(n) && n > 0);
  } catch { return []; }
}

function cleanupDerivedBrowsers(baselinePids) {
  const keep = new Set(baselinePids || []);
  for (const pid of listDerivedBrowserPids()) {
    if (!keep.has(pid)) { try { killTree(pid); } catch { /* ignore */ } }
  }
}

function rmQuiet(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 120 }); } catch { /* ignore */ }
}

// 受控目标窗口：同一 WPF 窗口提供确定性的 UIA 节点（> maxNodes）、匹配查询与 OCR 文本，
// 桌面两侧都通过显式 windowId/nativeWindowHandle 指向该窗口，避免前台窗口漂移与结果数量不对等。
function launchDesktopTarget() {
  const ps = [
    "Add-Type -AssemblyName PresentationFramework",
    "$w = New-Object System.Windows.Window",
    "$w.Title = 'Xingxian Benchmark Target'",
    "$w.Width = 780; $w.Height = 820; $w.Left = 60; $w.Top = 20; $w.Topmost = $true; $w.ShowInTaskbar = $false",
    "$panel = New-Object System.Windows.Controls.StackPanel",
    "$panel.Background = [System.Windows.Media.Brushes]::White",
    "for ($i = 1; $i -le 22; $i++) {",
    "  $tb = New-Object System.Windows.Controls.TextBlock",
    "  $tb.Text = ('Xingxian benchmark sample line {0:D2} alpha beta gamma delta' -f $i)",
    "  $tb.FontSize = 15; $tb.Foreground = [System.Windows.Media.Brushes]::Black; $tb.Margin = New-Object System.Windows.Thickness(8,2,8,2)",
    "  $panel.Children.Add($tb) | Out-Null",
    "}",
    "for ($j = 1; $j -le 8; $j++) {",
    "  $btn = New-Object System.Windows.Controls.Button",
    "  if ($j -eq 1) { $btn.Content = 'BenchFindTarget' } else { $btn.Content = ('BenchAction{0}' -f $j) }",
    "  $btn.Height = 26; $btn.Margin = New-Object System.Windows.Thickness(8,2,8,2)",
    "  $panel.Children.Add($btn) | Out-Null",
    "}",
    "$w.Content = $panel",
    "$w.Add_Loaded({ $helper = New-Object System.Windows.Interop.WindowInteropHelper($w); [Console]::Out.WriteLine('HWND=' + $helper.Handle.ToInt64()); [Console]::Out.Flush(); $w.Activate() })",
    "[void]$w.ShowDialog()",
  ].join('\n');
  const encoded = Buffer.from(ps, 'utf16le').toString('base64');
  const child = spawn(POWERSHELL, ['-NoLogo', '-NoProfile', '-STA', '-EncodedCommand', encoded], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: false });
  return new Promise((resolve, reject) => {
    let out = '';
    let err = '';
    const timer = setTimeout(() => { try { killTree(child.pid); } catch { /* ignore */ } reject(new Error(`target window timeout: ${err.slice(-300)}`)); }, 15_000);
    child.stdout.on('data', (chunk) => {
      out += chunk.toString();
      const m = out.match(/HWND=(\d+)/);
      if (m) {
        clearTimeout(timer);
        resolve({
          hwnd: Number(m[1]),
          child,
          async close() { try { killTree(child.pid); } catch { /* ignore */ } await new Promise((r) => setTimeout(r, 250)); },
        });
      }
    });
    child.stderr.on('data', (chunk) => { err += chunk.toString().slice(0, 2000); });
    child.on('exit', (code) => { clearTimeout(timer); reject(new Error(`target window exited early code=${code}: ${err.slice(-300)}`)); });
  });
}

function errorText(err) {
  if (!err) return 'unknown error';
  if (typeof err === 'string') return err;
  if (err.error) return `${err.error.code || err.error.codeName || 'ERROR'}: ${err.error.message || JSON.stringify(err.error)}`;
  return err.message || JSON.stringify(err);
}

function machineInfo() {
  let psVersion = 'unknown';
  try {
    psVersion = execFileSync(POWERSHELL, ['-NoLogo', '-NoProfile', '-Command', '$PSVersionTable.PSVersion.ToString()'], { encoding: 'utf8', timeout: 8000, windowsHide: true }).trim();
  } catch { /* ignore */ }
  return {
    platform: process.platform,
    release: os.release(),
    arch: os.arch(),
    cpu: os.cpus()?.[0]?.model || 'unknown',
    cores: os.cpus()?.length ?? null,
    totalMemGB: Number((os.totalmem() / 1024 ** 3).toFixed(1)),
    node: process.version,
    powershell: psVersion,
    date: new Date().toISOString(),
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  };
}

// ---------------------------------------------------------------------------
// 行协议 worker 客户端
// ---------------------------------------------------------------------------

class WorkerClient {
  constructor({ label, kind, script, dataRoot, envExtra = {} }) {
    this.label = label;
    this.kind = kind;
    this.script = script;
    this.dataRoot = dataRoot;
    this.pending = new Map();
    this.seq = 0;
    this.buf = '';
    this.stderr = '';
    this.exited = false;
    this.readyResolve = null;
    this.readyReject = null;
    this.readyPromise = new Promise((resolve, reject) => { this.readyResolve = resolve; this.readyReject = reject; });
    this.spawnAt = performance.now();
    const env = { ...process.env, ...envExtra };
    // 两个实现分别使用自己的数据环境变量；都指向各自独立的临时根
    if (kind === 'star') env.XX_DATA_DIR = dataRoot;
    else { env.WCU_DATA_DIR = dataRoot; }
    env.WCU_NO_CORNER_FAILSAFE = '1';
    this.child = spawn(POWERSHELL, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '-Persistent'], {
      stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env,
    });
    this.child.on('error', (error) => {
      this._failAll(`worker spawn error: ${error.message}`);
      try { this.readyReject(error); } catch { /* ignore */ }
    });
    this.child.on('exit', (code) => {
      this.exited = true;
      this._failAll(`worker exited during request (code=${code})`);
      try { this.readyReject(new Error(`worker exited before ready (code=${code}) ${this.stderr.slice(-300)}`)); } catch { /* ignore */ }
    });
    this.child.stderr.on('data', (chunk) => { this.stderr += chunk.toString(); if (this.stderr.length > 16_000) this.stderr = this.stderr.slice(-8000); });
    this.child.stdout.on('data', (chunk) => this._onData(chunk));
  }

  _onData(chunk) {
    this.buf += chunk.toString('utf8');
    let idx;
    while ((idx = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, idx).replace(/^\uFEFF/, '').trim();
      this.buf = this.buf.slice(idx + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if ((msg.event === 'ready') || (msg.type === 'ready')) {
        this.readyMs = performance.now() - this.spawnAt;
        try { this.readyResolve({ ready: msg, ms: this.readyMs }); } catch { /* ignore */ }
        continue;
      }
      if (msg.id !== undefined && msg.id !== null && this.pending.has(msg.id)) {
        const entry = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.ok === false || msg.error) entry.reject(new Error(errorText(msg)));
        else entry.resolve(msg);
      }
    }
  }

  _failAll(reason) {
    const err = new Error(reason);
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    this.pending.clear();
  }

  waitReady(timeoutMs = 30_000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`worker ready timeout (${timeoutMs}ms) ${this.stderr.slice(-300)}`)), timeoutMs);
      this.readyPromise.then((v) => { clearTimeout(timer); resolve(v); }, (e) => { clearTimeout(timer); reject(e); });
    });
  }

  request(action, args = {}, timeoutMs = CALL_TIMEOUT_MS) {
    return new Promise((resolve, reject) => {
      if (this.exited || !this.child || this.child.killed) { reject(new Error(`${this.label} worker is not running`)); return; }
      const id = ++this.seq;
      const ctx = this.kind === 'star'
        ? { mode: 'safe', failsafe: false, dataDir: this.dataRoot }
        : { mode: 'safe', failsafe: false };
      const timer = setTimeout(() => {
        if (this.pending.has(id)) this.pending.delete(id);
        reject(new Error(`${this.label} ${action} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.child.stdin.write(JSON.stringify({ id, action, args, ctx }) + '\n');
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  async call(action, args, timeoutMs) {
    const msg = await this.request(action, args, timeoutMs);
    if (this.kind === 'star') {
      if (msg.ok !== true) throw new Error(`${this.label} ${action} returned ok!=true`);
      return msg.result ?? {};
    }
    // 参考 worker 是扁平响应：{id, ok, ...fields}；去掉协议字段后作为结果
    const { id: _id, ok: _ok, event: _ev, type: _ty, ...rest } = msg;
    return rest;
  }

  async stop() {
    try {
      if (!this.exited && this.child && !this.child.killed) {
        try { this.child.stdin.write(JSON.stringify({ id: ++this.seq, action: 'shutdown', args: {}, ctx: { mode: 'safe', failsafe: false } }) + '\n'); } catch { /* ignore */ }
        await new Promise((resolve) => {
          const done = () => resolve();
          this.child.once('exit', done);
          setTimeout(done, 800);
        });
      }
    } catch { /* ignore */ }
    try { killTree(this.child?.pid); } catch { /* ignore */ }
  }
}

// ---------------------------------------------------------------------------
// 参考 MCP stdio 客户端（仅行为调用）
// ---------------------------------------------------------------------------

class RefMcpClient {
  constructor({ dataRoot }) {
    this.dataRoot = dataRoot;
    this.buf = '';
    this.seq = 0;
    this.pending = new Map();
    this.stderr = '';
    this.exited = false;
    this.child = spawn(process.execPath, [path.join(REF_DIR, 'mcp', 'server.mjs')], {
      stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
      env: { ...process.env, WCU_DATA_DIR: dataRoot, WCU_NO_CORNER_FAILSAFE: '1' },
    });
    this.child.on('error', (error) => this._failAll(`ref MCP spawn error: ${error.message}`));
    this.child.on('exit', (code) => { this.exited = true; this._failAll(`ref MCP exited (code=${code})`); });
    this.child.stderr.on('data', (chunk) => { this.stderr += chunk.toString(); if (this.stderr.length > 16_000) this.stderr = this.stderr.slice(-8000); });
    this.child.stdout.on('data', (chunk) => {
      this.buf += chunk.toString('utf8');
      let idx;
      while ((idx = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, idx).replace(/^\uFEFF/, '').trim();
        this.buf = this.buf.slice(idx + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.id !== undefined && msg.id !== null && this.pending.has(msg.id)) {
          const entry = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          clearTimeout(entry.timer);
          if (msg.error) entry.reject(new Error(`JSON-RPC ${entry.method}: ${msg.error.message || JSON.stringify(msg.error)}`));
          else entry.resolve(msg.result);
        }
      }
    });
  }

  _failAll(reason) {
    const err = new Error(reason);
    for (const [, entry] of this.pending) { clearTimeout(entry.timer); entry.reject(err); }
    this.pending.clear();
  }

  request(method, params, timeoutMs = 30_000) {
    return new Promise((resolve, reject) => {
      if (this.exited || !this.child || this.child.killed) { reject(new Error('ref MCP client is not running')); return; }
      const id = ++this.seq;
      const timer = setTimeout(() => {
        if (this.pending.has(id)) this.pending.delete(id);
        reject(new Error(`ref MCP ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, method });
      try {
        this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  notify(method, params = {}) {
    try { this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n'); } catch { /* ignore */ }
  }

  async initialize() {
    const res = await this.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'xingxian-compare', version: '0.2.0' },
    }, 20_000);
    this.notify('notifications/initialized', {});
    return res;
  }

  async callTool(name, args = {}, timeoutMs = CALL_TIMEOUT_MS) {
    const tool = name.startsWith('windows_computer_use_') ? name : `windows_computer_use_${name}`;
    const result = await this.request('tools/call', { name: tool, arguments: args }, timeoutMs);
    const text = result?.content?.find((c) => c?.type === 'text')?.text ?? '';
    let obj;
    try { obj = JSON.parse(text); } catch { obj = text; }
    if (result?.isError) throw new Error(`ref tool ${tool} isError: ${String(text).slice(0, 300)}`);
    if (obj && typeof obj === 'object' && obj.ok === false) {
      throw new Error(`ref tool ${tool} ok=false: ${obj.error?.message || obj.message || String(text).slice(0, 300)}`);
    }
    return obj;
  }

  async stop() {
    try {
      if (!this.exited && this.child && !this.child.killed) {
        try { this.child.stdin.end(); } catch { /* ignore */ }
        await new Promise((resolve) => {
          let done = false;
          const fin = () => { if (!done) { done = true; resolve(); } };
          this.child.once('exit', fin);
          setTimeout(fin, 600);
        });
      }
    } catch { /* ignore */ }
    try { this.child.kill(); } catch { /* ignore */ }
    try { killTree(this.child?.pid); } catch { /* ignore */ }
  }
}

// ---------------------------------------------------------------------------
// 星弦 MCP stdio 客户端：与参考走完全相同的公开 MCP 工具接口（不直连内部 BrowserChannel）
// ---------------------------------------------------------------------------

class StarMcpClient {
  constructor({ dataRoot }) {
    this.dataRoot = dataRoot;
    this.buf = '';
    this.seq = 0;
    this.pending = new Map();
    this.stderr = '';
    this.exited = false;
    this.child = spawn(process.execPath, [path.join(PLUGIN_ROOT, 'mcp', 'server.mjs')], {
      stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
      env: {
        ...process.env,
        XX_DATA_DIR: dataRoot,
        XX_APPROVAL_SECRET: 'compare-mcp-secret-123456',
        XX_BROWSER_HEADLESS: '1',
        XX_BROWSER_ATTACH_USER: '0',
        XX_NOTIFY_SOFT_LIMIT: '0',
      },
    });
    this.child.on('error', (error) => this._failAll(`star MCP spawn error: ${error.message}`));
    this.child.on('exit', (code) => { this.exited = true; this._failAll(`star MCP exited (code=${code})`); });
    this.child.stderr.on('data', (chunk) => { this.stderr += chunk.toString(); if (this.stderr.length > 16_000) this.stderr = this.stderr.slice(-8000); });
    this.child.stdout.on('data', (chunk) => {
      this.buf += chunk.toString('utf8');
      let idx;
      while ((idx = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, idx).replace(/^\uFEFF/, '').trim();
        this.buf = this.buf.slice(idx + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.id !== undefined && msg.id !== null && this.pending.has(msg.id)) {
          const entry = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          clearTimeout(entry.timer);
          if (msg.error) entry.reject(new Error(`JSON-RPC ${entry.method}: ${msg.error.message || JSON.stringify(msg.error)}`));
          else entry.resolve(msg.result);
        }
      }
    });
  }

  _failAll(reason) {
    const err = new Error(reason);
    for (const [, entry] of this.pending) { clearTimeout(entry.timer); entry.reject(err); }
    this.pending.clear();
  }

  request(method, params, timeoutMs = 30_000) {
    return new Promise((resolve, reject) => {
      if (this.exited || !this.child || this.child.killed) { reject(new Error('star MCP client is not running')); return; }
      const id = ++this.seq;
      const timer = setTimeout(() => {
        if (this.pending.has(id)) this.pending.delete(id);
        reject(new Error(`star MCP ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, method });
      try {
        this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  notify(method, params = {}) {
    try { this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n'); } catch { /* ignore */ }
  }

  async initialize() {
    const res = await this.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'xingxian-compare', version: '0.2.0' },
    }, 20_000);
    this.notify('notifications/initialized', {});
    return res;
  }

  async callTool(name, args = {}, timeoutMs = CALL_TIMEOUT_MS) {
    const result = await this.request('tools/call', { name, arguments: args }, timeoutMs);
    const sc = result?.structuredContent;
    if (result?.isError || (sc && sc.ok === false)) {
      const code = sc?.error?.code || sc?.code || 'TOOL_ERROR';
      const msg = sc?.error?.message || sc?.message || result?.content?.find((c) => c?.type === 'text')?.text || `star tool ${name} failed`;
      const error = new Error(`${code}: ${msg}`);
      error.code = code;
      throw error;
    }
    if (sc && typeof sc === 'object') return sc;
    const text = result?.content?.find((c) => c?.type === 'text')?.text ?? '';
    try { return JSON.parse(text); } catch { return text; }
  }

  async stop() {
    try {
      if (!this.exited && this.child && !this.child.killed) {
        try { this.child.stdin.end(); } catch { /* ignore */ }
        await new Promise((resolve) => {
          let done = false;
          const fin = () => { if (!done) { done = true; resolve(); } };
          this.child.once('exit', fin);
          setTimeout(fin, 1500);
        });
      }
    } catch { /* ignore */ }
    try { this.child.kill(); } catch { /* ignore */ }
    try { killTree(this.child?.pid); } catch { /* ignore */ }
  }
}

// ---------------------------------------------------------------------------
// 结果校验：不做“吞错式”校验；形状不完整或明显错误直接抛错 -> FAIL
// ---------------------------------------------------------------------------

const VALIDATORS = {
  health(r) {
    if (!r || typeof r !== 'object') throw new Error('health returned non-object');
    if (r.error) throw new Error(errorText(r));
    if (r.ok !== true && r.ok !== undefined) throw new Error(`health ok=${r.ok}`);
    const hasVersion = r.version || r.pid !== undefined || r.platform || r.monitor || r.virtualScreen || r.screen;
    if (!hasVersion) throw new Error('health result lacks identity/screen fields');
    return `pid=${r.pid ?? '-'}`;
  },
  list_windows(r) {
    if (!r || typeof r !== 'object') throw new Error('list_windows returned non-object');
    const wins = r.windows ?? r.items;
    if (!Array.isArray(wins)) throw new Error('list_windows missing windows[]');
    return `windows=${wins.length}`;
  },
  tree(r) {
    if (!r || typeof r !== 'object') throw new Error('tree returned non-object');
    const nodes = r.nodes ?? r.tree ?? r.elements;
    const hasShape = Array.isArray(nodes) || Number(r.nodeCount) > 0 || typeof r.text === 'string'
      || (typeof r.lines === 'number' && r.lines > 0) || (typeof r.lines === 'string' && r.lines.length > 0)
      || (r.pageContentBoundary && r.tab);
    if (!hasShape) throw new Error('tree result has no nodes/tree/nodeCount/lines');
    const n = Array.isArray(nodes) ? nodes.length : (r.nodeCount ?? r.lines ?? 0);
    if (r.stats?.timedOut === true) throw new Error('tree timedOut=true');
    return `nodes=${n}`;
  },
  treeStar(r) {
    if (!r || typeof r !== 'object') throw new Error('tree returned non-object');
    if (!Array.isArray(r.nodes) || r.nodes.length === 0) throw new Error('star tree result missing non-empty nodes[]');
    if (r.stats?.timedOut === true) throw new Error('tree timedOut=true');
    return `nodes=${r.nodes.length}`;
  },
  treeRef(r) {
    if (!r || typeof r !== 'object') throw new Error('tree returned non-object');
    const nodes = r.nodes ?? r.tree ?? r.elements;
    const hasShape = Array.isArray(nodes) || Number(r.nodeCount) > 0
      || (typeof r.lines === 'number' && r.lines > 0) || (typeof r.lines === 'string' && r.lines.length > 0)
      || Boolean(r.pageContentBoundary && r.tab) || typeof r.text === 'string';
    if (!hasShape) throw new Error('ref tree result has no nodes/tree/nodeCount/lines');
    const n = Array.isArray(nodes) ? nodes.length : (r.nodeCount ?? r.lines ?? 0);
    return `nodes=${n}`;
  },
  find(r) {
    if (!r || typeof r !== 'object') throw new Error('find returned non-object');
    const list = r.results ?? r.matches ?? r.items;
    if (!Array.isArray(list)) throw new Error('find missing results[]/matches[]');
    if (list.length > 100) throw new Error(`find result count ${list.length} exceeds upper bound 100`);
    list.forEach((item, i) => {
      if (item === null || item === undefined) throw new Error(`find item[${i}] is null`);
      if (typeof item === 'string') { if (!item.trim()) throw new Error(`find item[${i}] is empty string`); return; }
      if (typeof item !== 'object') throw new Error(`find item[${i}] has invalid type ${typeof item}`);
      const hasIdentity = item.name || item.text || item.role || item.ref || item.elementId || item.id || item.automationId || item.label;
      if (!hasIdentity) throw new Error(`find item[${i}] lacks name/text/role/ref identity`);
    });
    return `matches=${list.length}`;
  },
  screenshot(r) {
    if (!r || typeof r !== 'object') throw new Error('screenshot returned non-object');
    const s = (r.screenshot && typeof r.screenshot === 'object') ? r.screenshot : r;
    const ok = s.base64 || s.image || s.path || s.bytes > 0 || (Number(s.width) > 0 && Number(s.height) > 0) || s.imageBase64 || s.data;
    if (!ok) throw new Error('screenshot result has no image/path/width/bytes');
    const w = s.width ?? s.bounds?.width ?? r.width ?? '?';
    const h = s.height ?? s.bounds?.height ?? r.height ?? '?';
    return `w=${w} h=${h}`;
  },
  screenshotStar(r) {
    if (!r || typeof r !== 'object') throw new Error('screenshot returned non-object');
    const meta = (r.meta && typeof r.meta === 'object') ? r.meta : {};
    const ok = r.base64 || r.path || (Number(meta.width) > 0 && Number(meta.height) > 0) || (Number(r.width) > 0 && Number(r.height) > 0);
    if (!ok) throw new Error('star screenshot result has no image/path/width');
    return `w=${meta.width ?? r.width ?? '?'} h=${meta.height ?? r.height ?? '?'}`;
  },
  screenshotRef(r) {
    if (!r || typeof r !== 'object') throw new Error('screenshot returned non-object');
    const s = (r.screenshot && typeof r.screenshot === 'object') ? r.screenshot : r;
    const ok = s.base64 || s.image || s.path || s.bytes > 0 || (Number(s.width) > 0 && Number(s.height) > 0) || s.imageBase64 || s.data;
    if (!ok) throw new Error('ref screenshot result has no image/path/width/bytes');
    const w = s.width ?? s.bounds?.width ?? r.width ?? '?';
    const h = s.height ?? s.bounds?.height ?? r.height ?? '?';
    return `w=${w} h=${h}`;
  },
  ocr(r) {
    if (!r || typeof r !== 'object') throw new Error('ocr returned non-object');
    const lines = r.lines ?? r.items;
    const text = r.text ?? r.ocrText;
    if (!Array.isArray(lines) && typeof text !== 'string') throw new Error('ocr result has no lines[]/text');
    return `lines=${Array.isArray(lines) ? lines.length : String(text).split('\n').length}`;
  },
};

// ---------------------------------------------------------------------------
// 桌面 worker 对照
// ---------------------------------------------------------------------------

const FIND_QUERY = 'BenchFindTarget';
const DESKTOP_OPS = [
  { id: 'health', label: 'health', star: () => ['health', {}], ref: () => ['health', {}], validate: VALIDATORS.health },
  { id: 'list_windows', label: 'list_windows', star: () => ['list_windows', {}], ref: () => ['list_windows', {}], validate: VALIDATORS.list_windows },
  // 公平对照：双方都指向同一个受控 WPF 目标窗口（hwnd），同 maxNodes=40/maxDepth=6；
  // 星弦树/查找传 refresh:true 绕过 600ms 树缓存，测真实 BuildTree/查找成本。
  { id: 'accessibility_tree', label: 'accessibility_tree(hwnd,maxNodes=40)', star: (hwnd) => ['accessibility_tree', { maxNodes: 40, maxDepth: 6, windowId: hwnd, refresh: true }], ref: (hwnd) => ['snapshot', { nativeWindowHandle: hwnd, scope: 'active_window', maxNodes: 40, maxDepth: 6, includeScreenshot: false }], validate: VALIDATORS.tree, validateStar: VALIDATORS.treeStar, validateRef: VALIDATORS.treeRef },
  { id: 'snapshot', label: 'snapshot(hwnd,maxNodes=40)', star: (hwnd) => ['snapshot', { maxNodes: 40, maxDepth: 6, includeScreenshot: false, windowId: hwnd, refresh: true }], ref: (hwnd) => ['snapshot', { nativeWindowHandle: hwnd, scope: 'active_window', maxNodes: 40, maxDepth: 6, includeScreenshot: false }], validate: VALIDATORS.tree, validateStar: VALIDATORS.treeStar, validateRef: VALIDATORS.treeRef },
  { id: 'find', label: `find(text=${FIND_QUERY},hwnd)`, star: (hwnd) => ['find', { text: FIND_QUERY, maxResults: 5, mode: 'uia', maxNodes: 40, maxDepth: 6, timeoutMs: 3000, windowId: hwnd, refresh: true }], ref: (hwnd) => ['find', { query: FIND_QUERY, nativeWindowHandle: hwnd, maxResults: 5, maxNodes: 40, maxDepth: 6, timeoutMs: 3000 }], validate: VALIDATORS.find },
  { id: 'screenshot', label: 'screenshot(hwnd)', star: (hwnd) => ['screenshot', { windowId: hwnd, maxWidth: 0 }], ref: (hwnd) => ['screenshot', { nativeWindowHandle: hwnd, scope: 'active_window', maxWidth: 0 }], validate: VALIDATORS.screenshot, validateStar: VALIDATORS.screenshotStar, validateRef: VALIDATORS.screenshotRef },
  { id: 'ocr', label: 'ocr(hwnd)', star: (hwnd) => ['ocr', { windowId: hwnd, maxLines: 100 }], ref: (hwnd) => ['ocr', { nativeWindowHandle: hwnd, scope: 'active_window', maxLines: 100 }], validate: VALIDATORS.ocr },
];

async function runDesktopSide(kind, dataRoot, hwnd) {
  const out = { readyMs: null, startupSamples: [], coldHealthMs: null, coldOps: {}, ops: {}, failures: [], notes: [] };
  const worker = new WorkerClient({
    label: kind,
    kind,
    script: kind === 'star' ? STAR_WORKER : path.join(REF_DIR, 'scripts', 'windows-uia.ps1'),
    dataRoot,
  });
  try {
    let readyInfo;
    try {
      // 首个 worker 作为预热：双方都借此写好各自磁盘上的 C# 编译缓存（两侧都缓存），不计入启动样本。
      readyInfo = await worker.waitReady(30_000); out.readyMs = readyInfo.ms;
    } catch (error) {
      out.failures.push(`${kind} worker ready FAIL: ${error.message}`);
      return out;
    }
    const validatorFor = (op) => (kind === 'star' ? op.validateStar : op.validateRef) || op.validate;
    const samples = new Map(DESKTOP_OPS.map((o) => [o.id, []]));
    // 冷 health 单独记录（不计入性能表）
    try {
      const [action, args] = kind === 'star' ? DESKTOP_OPS[0].star(hwnd) : DESKTOP_OPS[0].ref(hwnd);
      const t0 = performance.now();
      const res = await worker.call(action, args, 30_000);
      out.coldHealthMs = performance.now() - t0;
      VALIDATORS.health(res);
    } catch (error) {
      out.failures.push(`${kind} cold health FAIL: ${error.message}`);
    }
    // 预热一遍所有操作（与正式循环同顺序），同时记录各操作冷态首调耗时
    for (const op of DESKTOP_OPS) {
      try {
        const [action, args] = kind === 'star' ? op.star(hwnd) : op.ref(hwnd);
        const t0 = performance.now();
        const res = await worker.call(action, args, CALL_TIMEOUT_MS);
        const coldMs = performance.now() - t0;
        validatorFor(op)(res);
        out.coldOps[op.id] = coldMs;
      } catch (error) {
        out.failures.push(`${kind} ${op.id} warmup FAIL: ${error.message}`);
      }
    }
    // 正式统计
    for (let i = 0; i < ITER_DESKTOP; i++) {
      for (const op of DESKTOP_OPS) {
        const [action, args] = kind === 'star' ? op.star(hwnd) : op.ref(hwnd);
        const t0 = performance.now();
        try {
          const res = await worker.call(action, args, CALL_TIMEOUT_MS);
          const detail = validatorFor(op)(res);
          const ms = performance.now() - t0;
          samples.get(op.id).push({ ms, detail });
        } catch (error) {
          const msg = `${kind} ${op.id} FAIL (iteration ${i + 1}): ${error.message}`;
          if (!out.failures.includes(msg)) out.failures.push(msg);
        }
      }
    }
    for (const op of DESKTOP_OPS) {
      const rows = samples.get(op.id) || [];
      const s = stats(rows.map((r) => r.ms));
      out.ops[op.id] = {
        n: s.n, p50: round1(s.p50), p95: round1(s.p95), mean: round1(s.mean), min: round1(s.min), max: round1(s.max),
        variance: round1(s.variance), stdev: round1(s.stdev), cv: Number(s.cv.toFixed(3)),
        coldMs: round1(out.coldOps[op.id]), detail: rows[0]?.detail ?? null,
      };
    }
    // 额外 startup 样本：全新 worker 进程到 ready（不跑业务；双方磁盘编译缓存均已由首个 worker 预热）
    for (let i = 0; i < ITER_STARTUP; i++) {
      const extra = new WorkerClient({
        label: `${kind}-start-${i}`, kind,
        script: kind === 'star' ? STAR_WORKER : path.join(REF_DIR, 'scripts', 'windows-uia.ps1'),
        dataRoot,
      });
      try {
        const info = await extra.waitReady(30_000);
        out.startupSamples.push(info.ms);
      } catch (error) {
        out.failures.push(`${kind} workerStart FAIL (sample ${i + 1}): ${error.message}`);
      } finally {
        try { await extra.stop(); } catch { /* ignore */ }
      }
    }
  } finally {
    await worker.stop();
  }
  return out;
}

// ---------------------------------------------------------------------------
// 浏览器对照
// ---------------------------------------------------------------------------

async function runStarBrowser(dataRoot, dataUrl) {
  const out = { startupSamples: [], coldOps: {}, ops: {}, failures: [], notes: [
    '星弦浏览器与参考走完全相同的公开 MCP stdio 工具接口（mcp/server.mjs 的 browser 工具，JSON-RPC 传入 base64 截图），不再直连内部 BrowserChannel；navigate 双方都用 new-tab 同口径打开同一本地 HTTP 页面，后续 snapshot/find/screenshot/close 都指定同一个新标签。',
  ] };
  for (let i = 0; i < ITER_STARTUP; i++) {
    const client = new StarMcpClient({ dataRoot });
    try {
      await client.initialize();
      const t0 = performance.now();
      const res = await client.callTool('browser', { action: 'navigate', url: dataUrl, newTab: true }, 60_000);
      const ms = performance.now() - t0;
      if (!res || res.ok === false || !res.tabId) throw new Error(`navigate(newTab) returned no tabId: ${JSON.stringify(res).slice(0, 200)}`);
      out.startupSamples.push(ms);
    } catch (error) {
      out.failures.push(`star browserStart FAIL (sample ${i + 1}): ${error.message}`);
      await client.stop();
      break;
    } finally {
      await client.stop().catch(() => {});
    }
  }
  const client = new StarMcpClient({ dataRoot });
  const samples = new Map(['navigate', 'snapshot', 'find', 'screenshot', 'targetDestroyed'].map((k) => [k, []]));
  try {
    await client.initialize();
    let tab = null;
    const stepNavigate = async () => {
      const t0 = performance.now();
      const res = await client.callTool('browser', { action: 'navigate', url: dataUrl, newTab: true }, 60_000);
      const ms = performance.now() - t0;
      if (!res || res.ok === false || !res.tabId) throw new Error('browser navigate(newTab) returned no tabId');
      tab = res.tabId;
      return { ms, detail: 'tab=set' };
    };
    const stepSnapshot = async () => {
      if (!tab) throw new Error('no active browser tab');
      const t0 = performance.now();
      const res = await client.callTool('browser', { action: 'snapshot', tabId: tab, maxNodes: 120 }, 60_000);
      const ms = performance.now() - t0;
      const detail = VALIDATORS.treeStar(res);
      return { ms, detail };
    };
    const stepFind = async () => {
      if (!tab) throw new Error('no active browser tab');
      const t0 = performance.now();
      const res = await client.callTool('browser', { action: 'find', tabId: tab, text: 'Click', maxResults: 3, method: 'ax' }, 60_000);
      const ms = performance.now() - t0;
      const detail = VALIDATORS.find(res);
      if (!/matches=[1-9]/.test(detail)) throw new Error(`browser find returned no matches (${detail})`);
      return { ms, detail };
    };
    const stepScreenshot = async () => {
      if (!tab) throw new Error('no active browser tab');
      const t0 = performance.now();
      const res = await client.callTool('browser', { action: 'screenshot', tabId: tab, format: 'png', includeData: true }, 60_000);
      const ms = performance.now() - t0;
      if (!res || (!res.base64 && !(Number(res.bytes) > 0))) throw new Error('empty browser screenshot');
      const bytes = Number(res.bytes) || (res.base64 ? Buffer.byteLength(res.base64, 'base64') : 0);
      return { ms, detail: `bytes=${bytes}` };
    };
    const stepDestroy = async () => {
      if (!tab) throw new Error('no active browser tab');
      const t0 = performance.now();
      const res = await client.callTool('browser', { action: 'close', tabId: tab }, 60_000);
      const ms = performance.now() - t0;
      if (!res || res.ok !== true) throw new Error('browser close did not return ok');
      tab = null;
      return { ms, detail: 'closed' };
    };
    const steps = [['navigate', stepNavigate], ['snapshot', stepSnapshot], ['find', stepFind], ['screenshot', stepScreenshot], ['targetDestroyed', stepDestroy]];
    // 预热一次（记录冷态首调耗时）
    for (const [name, fn] of steps) {
      try { const r = await fn(); out.coldOps[name] = r.ms; }
      catch (error) { out.failures.push(`star browser ${name} warmup FAIL: ${error.message}`); try { if (!tab) await stepNavigate(); } catch { /* ignore */ } }
    }
    for (let i = 0; i < ITER_BROWSER; i++) {
      for (const [name, fn] of steps) {
        try {
          const r = await fn();
          samples.get(name).push(r);
        } catch (error) {
          out.failures.push(`star browser ${name} FAIL (iteration ${i + 1}): ${error.message}`);
          if (!tab && name !== 'navigate') { try { await stepNavigate(); } catch { /* ignore */ } }
        }
      }
    }
  } catch (error) {
    out.failures.push(`star browser fatal FAIL: ${error.message}`);
  } finally {
    await client.stop().catch(() => {});
  }
  for (const name of ['navigate', 'snapshot', 'find', 'screenshot', 'targetDestroyed']) {
    const rows = samples.get(name) || [];
    const s = stats(rows.map((r) => r.ms));
    out.ops[name] = { n: s.n, p50: round1(s.p50), p95: round1(s.p95), mean: round1(s.mean), min: round1(s.min), max: round1(s.max), variance: round1(s.variance), stdev: round1(s.stdev), cv: Number(s.cv.toFixed(3)), coldMs: round1(out.coldOps[name]), detail: rows[0]?.detail ?? null };
  }
  return out;
}

async function runRefBrowser(dataRoot, dataUrl) {
  const out = { startupSamples: [], coldOps: {}, ops: {}, failures: [], notes: [
    '参考浏览器通道通过其公开 MCP stdio 接口调用：浏览器启动与 navigate 等价于 set_value(new-tab) 打开同一本地 HTTP 页面；snapshot/find/screenshot 传同一新标签 browserTab；targetDestroyed 以 close_window(browserTab) 调用耗时对照。',
  ] };
  for (let i = 0; i < ITER_STARTUP; i++) {
    const client = new RefMcpClient({ dataRoot });
    try {
      await client.initialize();
      const t0 = performance.now();
      const res = await client.callTool('set_value', { elementId: 'new-tab', value: dataUrl }, 60_000);
      const ms = performance.now() - t0;
      if (!res?.opened?.id) throw new Error('set_value(new-tab) returned no opened.id');
      out.startupSamples.push(ms);
    } catch (error) {
      out.failures.push(`ref browserStart FAIL (sample ${i + 1}): ${error.message}`);
      await client.stop();
      break;
    } finally {
      await client.stop().catch(() => {});
    }
  }
  const client = new RefMcpClient({ dataRoot });
  const samples = new Map(['navigate', 'snapshot', 'find', 'screenshot', 'targetDestroyed'].map((k) => [k, []]));
  try {
    await client.initialize();
    let tab = null;
    const stepNavigate = async () => {
      const t0 = performance.now();
      const res = await client.callTool('set_value', { elementId: 'new-tab', value: dataUrl }, 60_000);
      const ms = performance.now() - t0;
      tab = res?.opened?.id;
      if (!tab) throw new Error('set_value(new-tab) returned no opened.id');
      return { ms, detail: 'tab=set' };
    };
    const stepSnapshot = async () => {
      if (!tab) throw new Error('no active browserTab');
      const t0 = performance.now();
      const res = await client.callTool('snapshot', { browserTab: tab, maxNodes: 120 }, 60_000);
      const ms = performance.now() - t0;
      const detail = VALIDATORS.tree(res);
      return { ms, detail };
    };
    const stepFind = async () => {
      if (!tab) throw new Error('no active browserTab');
      const t0 = performance.now();
      const res = await client.callTool('find', { browserTab: tab, query: 'Click', maxResults: 3, maxNodes: 120 }, 60_000);
      const ms = performance.now() - t0;
      const detail = VALIDATORS.find(res);
      if (!/matches=[1-9]/.test(detail)) throw new Error(`ref browser find returned no matches (${detail})`);
      return { ms, detail };
    };
    const stepScreenshot = async () => {
      if (!tab) throw new Error('no active browserTab');
      const t0 = performance.now();
      const res = await client.callTool('screenshot', { browserTab: tab }, 60_000);
      const ms = performance.now() - t0;
      const detail = VALIDATORS.screenshotRef(res);
      return { ms, detail };
    };
    const stepDestroy = async () => {
      if (!tab) throw new Error('no active browserTab');
      const t0 = performance.now();
      const res = await client.callTool('close_window', { browserTab: tab }, 60_000);
      const ms = performance.now() - t0;
      if (!res || typeof res !== 'object') throw new Error('close_window returned non-object');
      tab = null;
      return { ms, detail: 'closed' };
    };
    const steps = [['navigate', stepNavigate], ['snapshot', stepSnapshot], ['find', stepFind], ['screenshot', stepScreenshot], ['targetDestroyed', stepDestroy]];
    for (const [name, fn] of steps) {
      try { const r = await fn(); out.coldOps[name] = r.ms; }
      catch (error) { out.failures.push(`ref browser ${name} warmup FAIL: ${error.message}`); try { if (!tab) await stepNavigate(); } catch { /* ignore */ } }
    }
    for (let i = 0; i < ITER_BROWSER; i++) {
      for (const [name, fn] of steps) {
        try {
          const r = await fn();
          samples.get(name).push(r);
        } catch (error) {
          out.failures.push(`ref browser ${name} FAIL (iteration ${i + 1}): ${error.message}`);
          if (!tab && name !== 'navigate') { try { await stepNavigate(); } catch { /* ignore */ } }
        }
      }
    }
  } catch (error) {
    out.failures.push(`ref browser fatal FAIL: ${error.message}`);
  } finally {
    await client.stop().catch(() => {});
  }
  for (const name of ['navigate', 'snapshot', 'find', 'screenshot', 'targetDestroyed']) {
    const rows = samples.get(name) || [];
    const s = stats(rows.map((r) => r.ms));
    out.ops[name] = { n: s.n, p50: round1(s.p50), p95: round1(s.p95), mean: round1(s.mean), min: round1(s.min), max: round1(s.max), variance: round1(s.variance), stdev: round1(s.stdev), cv: Number(s.cv.toFixed(3)), coldMs: round1(out.coldOps[name]), detail: rows[0]?.detail ?? null };
  }
  return out;
}

// ---------------------------------------------------------------------------
// 汇总与门槛
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------

function ratioOf(starP50, refP50) {
  if (!(refP50 > 0) || !(starP50 > 0)) return null;
  return Number((starP50 / refP50).toFixed(3));
}

function detailNumber(detail, key) {
  const m = String(detail || '').match(new RegExp(`${key}=([0-9]+(?:\\.[0-9]+)?)`));
  return m ? Number(m[1]) : null;
}

function checkDesktopEquivalence(starDesktop, refDesktop, failures) {
  const checks = [];
  for (const id of ['accessibility_tree', 'snapshot']) {
    const a = detailNumber(starDesktop.ops?.[id]?.detail, 'nodes');
    const b = detailNumber(refDesktop.ops?.[id]?.detail, 'nodes');
    const ok = a !== null && b !== null && a >= 30 && b >= 30 && Math.abs(a - b) <= 2;
    checks.push({ item: id, star: starDesktop.ops?.[id]?.detail, ref: refDesktop.ops?.[id]?.detail, ok });
    if (!ok) failures.push(`desktop equivalence FAIL ${id}: star=${starDesktop.ops?.[id]?.detail} ref=${refDesktop.ops?.[id]?.detail} (same hwnd/maxNodes=40 expected ~equal >=30)`);
  }
  {
    const id = 'find';
    const a = detailNumber(starDesktop.ops?.[id]?.detail, 'matches');
    const b = detailNumber(refDesktop.ops?.[id]?.detail, 'matches');
    const ok = a !== null && b !== null && a >= 1 && b >= 1 && Math.abs(a - b) <= 1;
    checks.push({ item: id, star: starDesktop.ops?.[id]?.detail, ref: refDesktop.ops?.[id]?.detail, ok });
    if (!ok) failures.push(`desktop equivalence FAIL find: star=${starDesktop.ops?.[id]?.detail} ref=${refDesktop.ops?.[id]?.detail} (same query must match both)`);
  }
  {
    const id = 'screenshot';
    const sw = detailNumber(starDesktop.ops?.[id]?.detail, 'w'); const sh = detailNumber(starDesktop.ops?.[id]?.detail, 'h');
    const rw = detailNumber(refDesktop.ops?.[id]?.detail, 'w'); const rh = detailNumber(refDesktop.ops?.[id]?.detail, 'h');
    let ok = sw && sh && rw && rh && sw > 0 && sh > 0;
    let relNote = '';
    if (ok) {
      const relW = Math.abs(sw - rw) / Math.max(sw, rw);
      const relH = Math.abs(sh - rh) / Math.max(sh, rh);
      relNote = ` relW=${relW.toFixed(3)} relH=${relH.toFixed(3)}`;
      ok = relW <= 0.05 && relH <= 0.05;
    }
    checks.push({ item: id, star: starDesktop.ops?.[id]?.detail, ref: refDesktop.ops?.[id]?.detail, ok: Boolean(ok), rel: relNote });
    if (!ok) failures.push(`desktop equivalence FAIL screenshot: star=${starDesktop.ops?.[id]?.detail} ref=${refDesktop.ops?.[id]?.detail}${relNote} (same hwnd/region expected <=5% size diff)`);
  }
  {
    const id = 'ocr';
    const a = detailNumber(starDesktop.ops?.[id]?.detail, 'lines');
    const b = detailNumber(refDesktop.ops?.[id]?.detail, 'lines');
    const ok = a !== null && b !== null && a > 0 && b > 0 && Math.abs(a - b) <= Math.max(3, Math.ceil(0.12 * Math.max(a, b)));
    checks.push({ item: id, star: starDesktop.ops?.[id]?.detail, ref: refDesktop.ops?.[id]?.detail, ok });
    if (!ok) failures.push(`desktop equivalence FAIL ocr: star=${starDesktop.ops?.[id]?.detail} ref=${refDesktop.ops?.[id]?.detail} (same hwnd/region expected similar line count)`);
  }
  return checks;
}

async function main() {
  const info = machineInfo();
  logLine(`星弦 vs 参考 同机性能对照 · Node ${info.node} · ${info.platform} ${info.release} · PS ${info.powershell} · ${QUICK ? 'quick' : 'full'}（桌面 ×${ITER_DESKTOP}，浏览器 ×${ITER_BROWSER}，启动 ×${ITER_STARTUP}）`);
  logLine(`星弦 worker：${path.relative(WS_ROOT, STAR_WORKER)}`);
  logLine(`参考目录（只读）：${REF_DIR}`);
  if (!fs.existsSync(STAR_WORKER)) throw new Error(`missing star worker: ${STAR_WORKER}`);
  if (!fs.existsSync(REF_WORKER)) throw new Error(`missing reference worker: ${path.join(REF_DIR, 'scripts', 'windows-uia.ps1')}`);
  if (!fs.existsSync(REF_MCP)) throw new Error(`missing reference MCP: ${path.join(REF_DIR, 'mcp', 'server.mjs')}`);

  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'xx-compare-'));
  const starRoot = path.join(tmpBase, 'star');
  const refRoot = path.join(tmpBase, 'ref');
  fs.mkdirSync(starRoot, { recursive: true });
  fs.mkdirSync(refRoot, { recursive: true });
  const baselineDerivedBrowsers = listDerivedBrowserPids();
  const failures = [];
  let starDesktop; let refDesktop; let starBrowser; let refBrowser; let target = null; let equivalence = []; let benchServer = null;
  try {
    benchServer = await startDataServer();
    logLine(`浏览器对照页面：${benchServer.url}（本地临时 HTTP，双方 new-tab 打开同一页面）`);
    target = await launchDesktopTarget();
    logLine(`受控目标窗口：hwnd=${target.hwnd}（同一 WPF 窗口供两侧 desktop 树/查找/截图/OCR 使用）`);
    // 桌面：两边均使用各自独立临时数据根与同一受控 hwnd；首个 worker 预热编译缓存不计样本，随后测全新进程启动 ×N
    starDesktop = await runDesktopSide('star', starRoot, target.hwnd);
    refDesktop = await runDesktopSide('ref', refRoot, target.hwnd);
    failures.push(...starDesktop.failures, ...refDesktop.failures);
    if (starDesktop.ops && refDesktop.ops) equivalence = checkDesktopEquivalence(starDesktop, refDesktop, failures);
    // 浏览器：各自独立数据根（不互相污染 profile），双方都走公开 MCP stdio，均以 new-tab 打开同一本地 HTTP 页面
    starBrowser = await runStarBrowser(starRoot, benchServer.url);
    refBrowser = await runRefBrowser(refRoot, benchServer.url);
    failures.push(...starBrowser.failures, ...refBrowser.failures);
  } finally {
    try { if (benchServer) await benchServer.close(); } catch { /* ignore */ }
    try { if (target) await target.close(); } catch { /* ignore */ }
    // 保留报告前清理临时目录（若需调试可设 XX_COMPARE_KEEP=1）
    if (process.env.XX_COMPARE_KEEP !== '1') rmQuiet(tmpBase);
    else logLine(`临时目录保留：${tmpBase}`);
    // 回收本次对照派生、但未被后端子进程退出带走的外部浏览器进程（参考专用 agent-browser 等）
    try { cleanupDerivedBrowsers(baselineDerivedBrowsers); } catch { /* ignore */ }
  }

  const rows = [];
  const desktopFailures = [...(starDesktop.failures || []), ...(refDesktop.failures || [])];
  const pushDesktop = (id, label) => {
    const s = starDesktop.ops[id];
    const r = refDesktop.ops[id];
    rows.push({
      key: id, group: 'desktop', label,
      star: s, ref: r,
      ratio: ratioOf(s?.p50, r?.p50),
      failed: !(s && r && s.n > 0 && r.n > 0) || desktopFailures.some((f) => f.includes(` ${id} `) || f.includes(` ${id}:`) || f.includes(` ${id} FAIL`) || f.includes(`desktop equivalence FAIL ${id}`)),
    });
  };
  pushDesktop('health', 'health');
  pushDesktop('list_windows', 'list_windows');
  pushDesktop('accessibility_tree', 'accessibility_tree(hwnd,maxNodes=40)');
  pushDesktop('snapshot', 'snapshot(hwnd,maxNodes=40)');
  pushDesktop('find', `find(text=${FIND_QUERY},hwnd)`);
  pushDesktop('screenshot', 'screenshot(hwnd)');
  pushDesktop('ocr', 'ocr(hwnd)');

  const startupRow = (key, label, starSamples, refSamples) => {
    const s = stats(starSamples);
    const r = stats(refSamples);
    return {
      key, group: key === 'browserStart' ? 'browser' : 'desktop', label,
      star: { n: s.n, p50: round1(s.p50), p95: round1(s.p95), mean: round1(s.mean), min: round1(s.min), max: round1(s.max), variance: round1(s.variance), stdev: round1(s.stdev), cv: Number(s.cv.toFixed(3)), coldMs: round1(s.min) },
      ref: { n: r.n, p50: round1(r.p50), p95: round1(r.p95), mean: round1(r.mean), min: round1(r.min), max: round1(r.max), variance: round1(r.variance), stdev: round1(r.stdev), cv: Number(r.cv.toFixed(3)), coldMs: round1(r.min) },
      ratio: ratioOf(s.p50, r.p50),
      failed: !(s.n > 0 && r.n > 0),
    };
  };
  const workerStartRow = startupRow('workerStart', 'worker 启动', starDesktop.startupSamples?.length ? starDesktop.startupSamples : [starDesktop.readyMs].filter(Number.isFinite), refDesktop.startupSamples?.length ? refDesktop.startupSamples : [refDesktop.readyMs].filter(Number.isFinite));
  const browserStartRow = startupRow('browserStart', 'browser 启动', starBrowser.startupSamples, refBrowser.startupSamples);
  const browserRows = [];
  for (const [id, label] of [['navigate', 'browser navigate(local-http)'], ['snapshot', 'browser snapshot(ax)'], ['find', 'browser find(ax)'], ['screenshot', 'browser screenshot'], ['targetDestroyed', 'browser targetDestroyed']]) {
    const s = starBrowser.ops[id];
    const r = refBrowser.ops[id];
    browserRows.push({
      key: id, group: 'browser', label,
      star: s, ref: r,
      ratio: ratioOf(s?.p50, r?.p50),
      failed: !(s && r && s.n > 0 && r.n > 0),
    });
  }

  // 10 个代表项（需求说明判据）：worker启动、health、list_windows、accessibility_tree、snapshot、find、screenshot、ocr、browser启动、browser snapshot
  const representativeKeys = ['workerStart', 'health', 'list_windows', 'accessibility_tree', 'snapshot', 'find', 'screenshot', 'ocr', 'browserStart', 'snapshot:browser'];
  const allRows = [workerStartRow, ...rows, browserStartRow, ...browserRows];
  const findRow = (key) => {
    if (key === 'workerStart') return workerStartRow;
    if (key === 'browserStart') return browserStartRow;
    if (key === 'snapshot:browser') return browserRows.find((r) => r.key === 'snapshot');
    return rows.find((r) => r.key === key);
  };
  const repRows = representativeKeys.map(findRow).filter(Boolean);
  const validRatios = allRows.filter((r) => r.ratio !== null && !r.failed).map((r) => r.ratio);
  const geoMean = validRatios.length ? Math.exp(validRatios.reduce((a, b) => a + Math.log(b), 0) / validRatios.length) : null;
  const totalStar = allRows.reduce((a, r) => a + (r.star?.p50 ?? 0), 0);
  const totalRef = allRows.reduce((a, r) => a + (r.ref?.p50 ?? 0), 0);
  const better08 = repRows.filter((r) => r.ratio !== null && r.ratio <= 0.8).length;
  const over15 = allRows.filter((r) => r.ratio !== null && r.ratio > 1.5);
  const startupOk = [workerStartRow, browserStartRow].every((r) => r.ratio !== null && r.ratio <= 1.0 && !r.failed);
  const goals = {
    representativeCount: repRows.length,
    betterThan080Count: better08,
    requireBetter080: 6,
    noItemOver150: over15.length === 0,
    over150Items: over15.map((r) => r.key),
    startupNotSlower: startupOk,
    geoMeanRatio: geoMean === null ? null : Number(geoMean.toFixed(3)),
    geoMeanBelow1: geoMean !== null && geoMean < 1,
    totalRatio: totalRef > 0 ? Number((totalStar / totalRef).toFixed(3)) : null,
    totalBelow1: totalStar < totalRef,
    allMeasured: allRows.every((r) => !r.failed && r.star?.n > 0 && r.ref?.n > 0),
    failuresCount: failures.length,
  };
  goals.passed = !NO_GATE && goals.allMeasured && goals.failuresCount === 0 && better08 >= 6 && goals.noItemOver150 && startupOk && goals.geoMeanBelow1;
  const gatePassed = goals.passed;

  const report = {
    tool: 'compare-reference',
    version: 1,
    plugin: 'dsh-xingxian',
    quick: QUICK,
    iterations: { desktop: ITER_DESKTOP, browser: ITER_BROWSER, startup: ITER_STARTUP, warmup: WARMUP },
    machine: info,
    referenceDir: REF_DIR,
    rows: allRows.map((r) => ({ key: r.key, group: r.group, label: r.label, star: r.star, ref: r.ref, ratio: r.ratio, failed: r.failed })),
    representativeKeys,
    desktopEquivalence: equivalence,
    goals,
    gatePassed: NO_GATE ? null : gatePassed,
    noGate: NO_GATE,
    notes: [
      ...(starBrowser.notes || []),
      ...(refBrowser.notes || []),
      '公平性：桌面两侧使用同一受控 WPF 目标窗口 hwnd，同 maxNodes=40/maxDepth=6/同查询(BenchFindTarget)/同截图与 OCR 窗口区域；星弦树/查找传 refresh:true 显式绕过 600ms 树缓存，测真实 BuildTree/查找成本；两侧首个 worker 均预热各自磁盘 C# 编译缓存，启动样本为全新进程；数量对等检查见 desktopEquivalence（不等对即计 FAIL）。',
      '浏览器两侧均通过公开 MCP stdio 工具接口调用，JSON-RPC 传输含截图 base64；双方都以 new-tab 打开同一本地 HTTP 页面（星弦策略禁止 data: 危险 scheme，参考也同页对照）并对同一新标签执行 snapshot/find/screenshot/close。',
    ],
    failures,
  };

  // 输出表
  logLine('─'.repeat(138));
  logLine('项目'.padEnd(30) + '星弦 p50'.padStart(10) + '星弦 p95'.padStart(10) + '星弦 σ'.padStart(9) + '参考 p50'.padStart(10) + '参考 p95'.padStart(10) + '参考 σ'.padStart(9) + '比值'.padStart(8) + '判定'.padStart(12));
  logLine('─'.repeat(138));
  for (const r of allRows) {
    const sp = r.star?.p50 !== undefined && r.star?.p50 !== null ? String(r.star.p50) : 'FAIL';
    const sp95 = r.star?.p95 !== undefined && r.star?.p95 !== null ? String(r.star.p95) : 'FAIL';
    const ssd = r.star?.stdev !== undefined && r.star?.stdev !== null ? String(r.star.stdev) : '-';
    const rp = r.ref?.p50 !== undefined && r.ref?.p50 !== null ? String(r.ref.p50) : 'FAIL';
    const rp95 = r.ref?.p95 !== undefined && r.ref?.p95 !== null ? String(r.ref.p95) : 'FAIL';
    const rsd = r.ref?.stdev !== undefined && r.ref?.stdev !== null ? String(r.ref.stdev) : '-';
    const ratio = r.ratio === null ? 'FAIL' : String(r.ratio);
    let verdict;
    if (r.failed || ratio === 'FAIL') verdict = 'FAIL';
    else if (r.ratio <= 0.8) verdict = 'FAST(≤0.8)';
    else if (r.ratio <= 1.0) verdict = 'OK(≤1.0)';
    else if (r.ratio <= 1.5) verdict = 'SLOW(≤1.5)';
    else verdict = 'OVER(>1.5)';
    logLine(r.label.padEnd(30) + sp.padStart(10) + sp95.padStart(10) + ssd.padStart(9) + rp.padStart(10) + rp95.padStart(10) + rsd.padStart(9) + ratio.padStart(8) + (' ' + verdict).padStart(12));
  }
  logLine('─'.repeat(138));
  logLine('冷/热（冷=进程就绪后首次预热调用；热=正式样本 p50；启动项冷=最小值，热=p50）：');
  for (const r of allRows) {
    const sc = r.star?.coldMs; const rc = r.ref?.coldMs;
    if (sc === undefined && rc === undefined) continue;
    logLine(`  ${r.label.padEnd(30)} 星弦 冷 ${String(sc ?? '-').padStart(8)} / 热 ${String(r.star?.p50 ?? '-').padStart(8)} ms；参考 冷 ${String(rc ?? '-').padStart(8)} / 热 ${String(r.ref?.p50 ?? '-').padStart(8)} ms；n=${r.star?.n}/${r.ref?.n}`);
  }
  logLine(`代表项达标 p50 ≤ 参考×0.8：${better08}/${repRows.length}（要求 ≥6/10）`);
  logLine(`全项检查：无一项 > 参考×1.5：${goals.noItemOver150 ? 'PASS' : 'FAIL ' + over15.map((r) => `${r.key}=${r.ratio}`).join(', ')}`);
  logLine(`启动项：worker 启动 ${workerStartRow.ratio ?? 'FAIL'}，browser 启动 ${browserStartRow.ratio ?? 'FAIL'}（要求均 ≤1.0）→ ${startupOk ? 'PASS' : 'FAIL'}`);
  logLine(`几何均值比：${goals.geoMeanRatio ?? 'FAIL'}（要求 <1）；总耗时比：${goals.totalRatio ?? 'FAIL'}（星弦 ${round1(totalStar)}ms / 参考 ${round1(totalRef)}ms）`);
  logLine(`桌面健康首调：星弦 ${round1(starDesktop.coldHealthMs)}ms / 参考 ${round1(refDesktop.coldHealthMs)}ms`);
  for (const n of report.notes) logLine(`note: ${n}`);
  if (failures.length) {
    for (const f of failures) logLine(`FAIL ${f}`);
    logLine(`对照失败项：${failures.length}（失败耗时未计入统计）`);
  } else {
    logLine('对照失败项：0');
  }
  if (NO_GATE) logLine('门槛：--no-gate，仅报告不判定');
  else logLine(`门槛判定：${gatePassed ? 'PASS' : 'FAIL'}`);
  if (JSON_OUT) console.log(JSON.stringify(report, null, 2));
  if (OUT_FILE) fs.writeFileSync(OUT_FILE, JSON.stringify(report, null, 2), 'utf8');
  const ok = failures.length === 0 && (NO_GATE || gatePassed);
  process.exitCode = ok ? 0 : 1;
  return report;
}

function logLine(line) {
  console.log(line);
}

main().catch((error) => {
  console.error(`compare-reference fatal FAIL: ${error?.stack || error}`);
  process.exitCode = 1;
});
