#!/usr/bin/env node
// 星弦 · 性能基准（无第三方依赖）
// 覆盖：schema 校验、stableStringify、审计脱敏、策略评估、grant 签发/校验、软上限、工具目录、页面脚本生成/大纲格式化。

import { performance } from 'node:perf_hooks';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { validateValue, stableStringify } from '../mcp/protocol.mjs';
import { DesktopBackend } from '../mcp/desktop-backend.mjs';
import { BrowserChannel } from '../mcp/browser/browser-channel.mjs';
import { normalizeSettings } from '../mcp/settings.mjs';
import { resetDataRootCache } from '../mcp/paths.mjs';
import { redactArgs, redactText } from '../mcp/audit.mjs';
import { evaluatePolicy, mintGrant, verifyGrant } from '../mcp/policy.mjs';
import { createSoftLimiter, resolveQuota } from '../mcp/soft-limits.mjs';
import { toolsForPreset } from '../mcp/catalog.mjs';
import { buildSnapshotScript, formatOutline, findInSnapshot, outlineStats } from '../mcp/browser/ax-outline.mjs';
import { buildClickScript, buildTypeScript, validateSelector } from '../mcp/browser/selectors.mjs';
import { checkPath } from '../mcp/sys/path-guard.mjs';
import { psq } from '../mcp/sys/ps-quote.mjs';
import { summarizeAudit } from '../mcp/audit.mjs';

const args = process.argv.slice(2);
const QUICK = args.includes('--quick');
const JSON_OUT = args.includes('--json');
const iterArg = args.find((a) => a.startsWith('--iterations='));
const SCALE = iterArg ? Math.max(0.05, Number(iterArg.split('=')[1]) || 1) : 1;

const SETTINGS = { computerUseEnabled: true, desktopEnabled: true, browserEnabled: true, browserAttachUser: false, browserWhitelist: [] };
const HOST = { pids: [1111], ports: ['8080'], exe: 'C:\\Apps\\dsh.exe', selfPid: 2222, dataRoot: 'C:\\data' };
const SAMPLE_SNAPSHOT = {
  title: 'Benchmark Page', url: 'https://example.com/', viewport: { width: 1920, height: 1080, scrollX: 0, scrollY: 0, scrollHeight: 8000 },
  nodes: Array.from({ length: 120 }, (_, i) => ({ id: `b${i + 1}`, role: i % 3 ? 'link' : 'button', name: `Item ${i}`, type: i % 5 ? '' : 'search', href: `https://example.com/${i}`, rect: { x: i, y: i * 2, width: 80, height: 24 } })),
  headings: Array.from({ length: 30 }, (_, i) => ({ tag: i % 2 ? 'h2' : 'p', text: `Heading text block ${i}` })),
  truncated: false,
};
const ARGS_OBJ = {
  action: 'run', steps: [{ tool: 'screenshot', args: { maxWidth: 1280 } }, { tool: 'click', args: { x: 100, y: 200 } }],
  meta: { user: 'alice', token: 'abcdef123456', nested: { depth: 1, depth2: { depth3: [1, 2, 3, 4, 5] } } },
};
const SCHEMA = {
  type: 'object', additionalProperties: false,
  properties: {
    action: { type: 'string', enum: ['run', 'stop'] },
    steps: { type: 'array', items: { type: 'object', properties: { tool: { type: 'string' }, args: { type: 'object' } }, required: ['tool'] } },
    meta: { type: 'object' },
  },
  required: ['action'],
};

function stats(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const pick = (q) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor(q * sorted.length)))] ?? 0;
  const sum = samples.reduce((a, b) => a + b, 0);
  const meanMs = samples.length ? sum / samples.length : 0;
  const variance = samples.length > 1 ? samples.reduce((a, b) => a + (b - meanMs) ** 2, 0) / (samples.length - 1) : 0;
  const stdevMs = Math.sqrt(variance);
  return { meanMs, p50Ms: pick(0.5), p95Ms: pick(0.95), minMs: sorted[0] ?? 0, varianceMs2: variance, stdevMs, cv: meanMs > 0 ? stdevMs / meanMs : 0 };
}

function runBench(name, fn, { iterations, warmup = 20 } = {}) {
  const iters = Math.max(1, Math.round((iterations ?? (QUICK ? 200 : 2000)) * SCALE));
  for (let i = 0; i < Math.min(warmup, iters); i++) fn(i);
  const samples = [];
  let checksum = 0;
  for (let i = 0; i < iters; i++) {
    const t0 = performance.now();
    const out = fn(i);
    const t1 = performance.now();
    samples.push(t1 - t0);
    if (typeof out === 'number') checksum += out;
    else if (out && typeof out === 'object') checksum += 1;
  }
  const s = stats(samples);
  return { name, iterations: iters, opsPerSec: iters / ((s.meanMs * iters) / 1000), ...s, checksum };
}

const grantSecret = 'bench-secret-0123456789';
const grantArgs = { action: 'file.delete', path: 'C:\\Temp\\bench.txt' };
const preGrant = mintGrant(grantSecret, 'file', grantArgs);
const limiter = createSoftLimiter({ quota: resolveQuota({ name: 'standard', env: {} }) });
limiter.recordCall('screenshot');
const policies = evaluatePolicy('file', { action: 'read', path: 'C:\\Users\\me\\doc.txt' }, { settings: SETTINGS, host: HOST, mode: 'safe' });

const benches = [
  runBench('schema.validateValue', () => validateValue(SCHEMA, ARGS_OBJ), { iterations: 3000 }),
  runBench('protocol.stableStringify', () => stableStringify(ARGS_OBJ), { iterations: 6000 }),
  runBench('audit.redactArgs', () => redactArgs(ARGS_OBJ), { iterations: 3000 }),
  runBench('audit.redactText', () => redactText('Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123456789 ' + 'x'.repeat(200)), { iterations: 6000 }),
  runBench('policy.evaluatePolicy(allow)', () => evaluatePolicy('file', { action: 'read', path: 'C:\\Users\\me\\doc.txt' }, { settings: SETTINGS, host: HOST, mode: 'safe' }), { iterations: 6000 }),
  runBench('policy.evaluatePolicy(batch)', () => evaluatePolicy('batch', { steps: [{ tool: 'screenshot' }, { tool: 'click', args: { x: 1, y: 1 } }, { tool: 'file', args: { action: 'write', path: 'C:\\Temp\\a.txt', content: 'x' } }] }, { settings: SETTINGS, host: HOST, mode: 'safe' }), { iterations: 1500 }),
  runBench('policy.mintGrant', () => mintGrant(grantSecret, 'file', grantArgs), { iterations: 2000 }),
  runBench('policy.verifyGrant', () => (verifyGrant(grantSecret, preGrant, 'file', grantArgs).ok ? 1 : 0), { iterations: 4000 }),
  runBench('soft-limits.checkInput', () => limiter.checkInput('input', {}), { iterations: 20000 }),
  runBench('catalog.toolsForPreset(lite)', () => toolsForPreset('lite').length, { iterations: 10000 }),
  runBench('path-guard.checkPath(ok)', () => (checkPath('C:\\Users\\me\\doc.txt').ok ? 1 : 0), { iterations: 3000 }),
  runBench('ps-quote.psq', () => psq('he said "it\'s"; $(rm)'), { iterations: 20000 }),
  runBench('browser.buildSnapshotScript', () => buildSnapshotScript({ maxNodes: 300 }), { iterations: 2000 }),
  runBench('browser.formatOutline(150 nodes)', () => formatOutline(SAMPLE_SNAPSHOT), { iterations: 1500 }),
  runBench('browser.findInSnapshot', () => findInSnapshot(SAMPLE_SNAPSHOT, { text: 'item 5' }).length, { iterations: 2000 }),
  runBench('browser.outlineStats', () => outlineStats(SAMPLE_SNAPSHOT).nodeCount, { iterations: 3000 }),
  runBench('browser.buildClickScript', () => buildClickScript({ selector: '#btn', tag: 'button', index: 0 }), { iterations: 3000 }),
  runBench('browser.buildTypeScript', () => buildTypeScript({ selector: '#q' }, 'hello "world"', { clear: true }), { iterations: 3000 }),
  runBench('browser.validateSelector', () => (validateSelector('div > button[type="submit"]:nth-of-type(2)').ok ? 1 : 0), { iterations: 20000 }),
  runBench('audit.summarizeAudit(60)', () => summarizeAudit(SAMPLE_SNAPSHOT.nodes.slice(0, 60).map((n, i) => ({ kind: 'tool', tool: n.role, ok: i % 4 !== 0, durationMs: i }))).calls, { iterations: 1000 }),
];

const results = benches.map((b) => ({ name: b.name, iterations: b.iterations, opsPerSec: Math.round(b.opsPerSec), p50Ms: Number(b.p50Ms.toFixed(4)), p95Ms: Number(b.p95Ms.toFixed(4)), meanMs: Number(b.meanMs.toFixed(4)), varianceMs2: Number(b.varianceMs2.toFixed(6)), stdevMs: Number(b.stdevMs.toFixed(4)), cv: Number(b.cv.toFixed(3)) }));

async function runE2E() {
  const out = { worker: [], browser: [], workerStartMs: null, browserLaunchMs: null, notes: [], failures: [], assertions: [], ok: false };
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xx-bench-e2e-'));
  process.env.XX_DATA_DIR = tempDir;
  resetDataRootCache();
  // ---- 真实 PowerShell worker ----
  const backend = new DesktopBackend({ env: { ...process.env, XX_DATA_DIR: tempDir }, idleMs: 600000 });
  try {
    const t0 = performance.now();
    const workerHealth = await backend.action('health', {}, { timeoutMs: 60000 });
    const healthOk = !!(workerHealth && workerHealth.ok === true && workerHealth.pid !== undefined && workerHealth.virtualScreen);
    out.assertions.push({ id: 'worker.health', ok: healthOk, detail: `ok=${workerHealth?.ok} pid=${workerHealth?.pid ?? '-'}` });
    if (!healthOk) out.failures.push('worker.health: health result missing ok=true/pid/virtualScreen');
    out.workerStartMs = Number((performance.now() - t0).toFixed(1));
    const reps = QUICK ? 1 : 5;
    const tasks = [];
    const assertResult = (label, res, ok, detail) => {
      out.assertions.push({ id: label, ok, detail: typeof detail === 'string' ? detail : JSON.stringify(detail) });
      if (!ok) throw new Error(`${label}: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`);
    };
    for (let i = 0; i < reps; i++) {
      tasks.push({ label: 'worker.health', fn: () => backend.action('health', {}, { timeoutMs: 20000 }), validate: (r) => assertResult('worker.health', r, !!(r && r.ok === true), `ok=${r?.ok}`) });
      tasks.push({ label: 'worker.list_windows', fn: () => backend.action('list_windows', {}, { timeoutMs: 20000 }), validate: (r) => assertResult('worker.list_windows', r, !!(r && (r.ok === true || Array.isArray(r.windows))), { windows: r?.windows?.length ?? r?.count ?? 0 }) });
      tasks.push({ label: 'worker.accessibility_tree(maxNodes=40)', fn: () => backend.action('accessibility_tree', { mode: 'summary', maxNodes: 40, maxDepth: 6 }, { timeoutMs: 30000 }), validate: (r) => assertResult('worker.accessibility_tree(maxNodes=40)', r, !!(r && Array.isArray(r.nodes) && r.nodes.length > 0 && r.stats), { nodes: r?.nodes?.length ?? 0, returned: r?.stats?.returned ?? 0 }) });
      tasks.push({ label: 'worker.snapshot(maxNodes=40)', fn: () => backend.action('snapshot', { mode: 'summary', maxNodes: 40, maxDepth: 6, includeScreenshot: false }, { timeoutMs: 30000 }), validate: (r) => assertResult('worker.snapshot(maxNodes=40)', r, !!(r && Array.isArray(r.nodes) && r.nodes.length > 0 && r.stats && r.stats.timedOut !== true), { nodes: r?.nodes?.length ?? 0, returned: r?.stats?.returned ?? 0 }) });
      tasks.push({ label: 'worker.find(text=x)', fn: () => backend.action('find', { text: 'x', maxResults: 3, mode: 'uia', timeoutMs: 3000 }, { timeoutMs: 20000 }), validate: (r) => assertResult('worker.find(text=x)', r, !!(r && r.channel === 'uia' && typeof r.count === 'number' && Array.isArray(r.results) && !r.error), { count: r?.count, channel: r?.channel }) });
      tasks.push({ label: 'worker.screenshot', fn: () => backend.action('screenshot', {}, { timeoutMs: 20000 }), validate: (r) => assertResult('worker.screenshot', r, !!(r && (r.path || r.base64 || (Number(r.width) > 0 && Number(r.height) > 0)) && !r.error), { width: r?.width, height: r?.height, path: r?.path ? 'saved' : undefined }) });
      tasks.push({ label: 'worker.ocr', fn: () => backend.action('ocr', { maxLines: 20 }, { timeoutMs: 45000 }), validate: (r) => assertResult('worker.ocr', r, !!(r && Array.isArray(r.lines) && !r.error), { lines: r?.lines?.length ?? 0, language: r?.language ?? r?.lang ?? undefined }) });
    }
    // 分组统计：单项失败记 FAIL 且不把失败耗时计入性能
    const perLabel = new Map();
    for (const task of tasks) {
      if (!perLabel.has(task.label)) perLabel.set(task.label, []);
      const t0m = performance.now();
      try {
        const res = await task.fn();
        task.validate(res);
        perLabel.get(task.label).push(performance.now() - t0m);
      } catch (error) {
        const msg = `${task.label} FAIL: ${error?.message ?? error}`;
        if (!out.failures.includes(msg)) out.failures.push(msg);
      }
    }
    for (const [label, samples] of perLabel.entries()) {
      if (!samples.length) continue;
      const s = stats(samples);
      out.worker.push({ name: label, iterations: samples.length, p50Ms: Number(s.p50Ms.toFixed(1)), p95Ms: Number(s.p95Ms.toFixed(1)), meanMs: Number(s.meanMs.toFixed(1)), stdevMs: Number(s.stdevMs.toFixed(1)), varianceMs2: Number(s.varianceMs2.toFixed(1)), cv: Number(s.cv.toFixed(3)) });
    }
  } catch (error) {
    out.failures.push(`worker e2e fatal FAIL: ${error?.message ?? error}`);
  } finally {
    try { await backend.stop(); } catch { /* ignore */ }
  }
  // ---- 真实 CDP（隔离 profile，自带 headless 浏览器） ----
  const channel = new BrowserChannel({ settings: normalizeSettings({ browserEnabled: true, browserHeadless: true }), env: { ...process.env } });
  try {
    const t0 = performance.now();
    const launched = await channel.launch({ headless: true, attachUser: false });
    out.browserLaunchMs = Number((performance.now() - t0).toFixed(1));
    const launchOk = !!launched && launched.ok !== false;
    out.assertions.push({ id: 'browser.launch', ok: launchOk, detail: `ok=${launched?.ok}` });
    if (!launchOk) out.failures.push('browser.launch FAIL: launch returned no ok result');
    else {
      const dataUrl = 'data:text/html;charset=utf-8,' + encodeURIComponent('<title>xx-bench</title><h1>Bench</h1><button id="b">Click me</button><input id="q" aria-label="Query">');
      await channel.navigate({ url: dataUrl, newTab: true });
      const reps = QUICK ? 1 : 3;
      const browserTasks = [];
      for (let i = 0; i < reps; i++) {
        browserTasks.push({ label: 'browser.navigate(data:)', fn: () => channel.navigate({ url: dataUrl }), validate: (r) => { if (!r || r.ok === false) throw new Error(`navigate failed: ${r?.error || r?.url || 'no result'}`); else out.assertions.push({ id: 'browser.navigate', ok: true, detail: r.url || 'ok' }); } });
        browserTasks.push({ label: 'browser.snapshot(ax)', fn: () => channel.snapshot({ maxNodes: 120 }), validate: (r) => { if (!r || !Array.isArray(r.nodes) || r.nodes.length === 0) throw new Error('empty snapshot nodes'); else out.assertions.push({ id: 'browser.snapshot', ok: true, detail: `nodes=${r.nodes.length}` }); } });
        browserTasks.push({ label: 'browser.find(ax)', fn: () => channel.find({ text: 'Click', maxResults: 3, method: 'ax' }), validate: (r) => { if (!r || !Array.isArray(r.matches) || r.matches.length === 0) throw new Error('find returned no matches'); else out.assertions.push({ id: 'browser.find', ok: true, detail: `matches=${r.matches.length}` }); } });
        browserTasks.push({ label: 'browser.screenshot', fn: () => channel.screenshot({ format: 'png', includeData: true }), validate: (r) => { if (!r || !(r.base64 || r.path || Number(r.width) > 0)) throw new Error('empty screenshot'); else out.assertions.push({ id: 'browser.screenshot', ok: true, detail: `bytes=${r.base64 ? Buffer.byteLength(r.base64, 'base64') : 0}` }); } });
      }
      // targetDestroyed：外部关闭 target，等待事件驱动清理 tabs 映射，测量 p50/p95
      const repsDestory = QUICK ? 1 : 3;
      const destroySamples = [];
      for (let i = 0; i < repsDestory; i++) {
        try {
          const opened = await channel.open({ url: 'about:blank' });
          if (!opened?.targetId || !opened?.tabId) throw new Error('open returned no targetId/tabId');
          const tDel = performance.now();
          await channel.browser.conn.send('Target.closeTarget', { targetId: opened.targetId });
          const deadline = Date.now() + 2000;
          while (channel.tabs.has(opened.tabId) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
          if (channel.tabs.has(opened.tabId)) throw new Error('tab mapping not cleaned after targetDestroyed');
          destroySamples.push(performance.now() - tDel);
          out.assertions.push({ id: 'browser.targetDestroyed', ok: true, detail: 'tabs map cleaned by Target.targetDestroyed' });
        } catch (error) {
          out.failures.push(`browser.targetDestroyed FAIL: ${error?.message ?? error}`);
        }
      }
      if (destroySamples.length) {
        const s = stats(destroySamples);
        out.browser.push({ name: 'browser.targetDestroyed', iterations: destroySamples.length, p50Ms: Number(s.p50Ms.toFixed(1)), p95Ms: Number(s.p95Ms.toFixed(1)), meanMs: Number(s.meanMs.toFixed(1)) });
      }
      const browserPerLabel = new Map();
      for (const task of browserTasks) {
        if (!browserPerLabel.has(task.label)) browserPerLabel.set(task.label, []);
        const t0m = performance.now();
        try {
          const res = await task.fn();
          task.validate(res);
          browserPerLabel.get(task.label).push(performance.now() - t0m);
        } catch (error) {
          const msg = `${task.label} FAIL: ${error?.message ?? error}`;
          if (!out.failures.includes(msg)) out.failures.push(msg);
        }
      }
      for (const [label, samples] of browserPerLabel.entries()) {
        if (!samples.length) continue;
        const s = stats(samples);
        out.browser.push({ name: label, iterations: samples.length, p50Ms: Number(s.p50Ms.toFixed(1)), p95Ms: Number(s.p95Ms.toFixed(1)), meanMs: Number(s.meanMs.toFixed(1)), stdevMs: Number(s.stdevMs.toFixed(1)), varianceMs2: Number(s.varianceMs2.toFixed(1)), cv: Number(s.cv.toFixed(3)) });
      }
    }
  } catch (error) {
    out.failures.push(`browser e2e fatal FAIL: ${error?.message ?? error}`);
  } finally {
    try { await channel.closeOwned({ reason: 'bench' }); } catch { /* ignore */ }
    try { await channel.close(); } catch { /* ignore */ }
    try { fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch { /* ignore */ }
  }
  out.ok = out.failures.length === 0 && out.assertions.length > 0 && out.assertions.every((a) => a.ok === true);
  if (!out.ok && out.failures.length === 0) out.failures.push('e2e assertions failed or missing');
  return out;
}

let e2e = null;
if (!args.includes('--no-e2e')) {
  try { e2e = await runE2E(); } catch (error) { e2e = { worker: [], browser: [], failures: [`e2e fatal FAIL: ${error.message}`], assertions: [], ok: false, notes: [] }; }
}

if (JSON_OUT) {
  console.log(JSON.stringify({ plugin: 'dsh-xingxian', bench: 'core', node: process.version, platform: process.platform, quick: QUICK, results, e2e }, null, 2));
} else {
  console.log(`星弦核心基准 · Node ${process.version} · ${process.platform} · ${QUICK ? 'quick' : 'full'}${SCALE !== 1 ? ` ×${SCALE}` : ''}`);
  console.log('─'.repeat(82));
  console.log('benchmark'.padEnd(34), 'iters'.padStart(8), 'ops/s'.padStart(10), 'p50(ms)'.padStart(9), 'p95(ms)'.padStart(9));
  console.log('─'.repeat(82));
  for (const r of results) {
    console.log(r.name.padEnd(34), String(r.iterations).padStart(8), String(r.opsPerSec).padStart(10), String(r.p50Ms).padStart(9), String(r.p95Ms).padStart(9));
  }
  console.log('─'.repeat(82));
  console.log(`总计 ${results.length} 项基准；policies sample verdict: ${policies.kind}`);
  if (e2e) {
    console.log(`\n端到端：worker 启动 ${e2e.workerStartMs ?? '-'} ms；浏览器启动 ${e2e.browserLaunchMs ?? '-'} ms`);
    console.log('─'.repeat(82));
    for (const group of [['worker', e2e.worker], ['browser', e2e.browser]]) {
      for (const r of group[1]) console.log(String(r.name).padEnd(34), String(r.iterations).padStart(8), String(r.stdevMs ?? '-').padStart(10), String(r.p50Ms).padStart(9), String(r.p95Ms).padStart(9));
    }
    for (const n of e2e.notes ?? []) console.log(`note: ${n}`);
    if (e2e.failures?.length) {
      for (const f of e2e.failures) console.log(`FAIL ${f}`);
      console.log(`端到端断言：FAIL（${e2e.failures.length} 项失败，失败耗时未计入性能统计）`);
    } else {
      console.log(`端到端断言：PASS（${e2e.assertions?.length ?? 0} 项断言全部 ok）`);
    }
  }
  if (e2e && e2e.ok !== true) process.exitCode = 1;
}