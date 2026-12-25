// 星弦迭代四 · 长跑 / 并发 / 崩溃重启 / 浏览器断线 / 审计并发 稳定性测试
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createSuite, runSuiteMain, ROOT, createTempDataDir, cleanupTempDir, sleep } from './helpers.mjs';
import { DesktopBackend } from '../mcp/desktop-backend.mjs';
import { BrowserChannel } from '../mcp/browser/browser-channel.mjs';
import { createAuditLogger } from '../mcp/audit.mjs';
import { resetDataRootCache } from '../mcp/paths.mjs';

const suite = createSuite('round4-resilience');
const tempDirs = [];
process.on('exit', () => { for (const d of tempDirs) cleanupTempDir(d); });

function tempDir(tag) {
  const dir = createTempDataDir(tag);
  tempDirs.push(dir);
  return dir;
}

function workerWorkingSet(pid) {
  try {
    const out = execFileSync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Id ${Number(pid)} -ErrorAction Stop).WorkingSet64`], { encoding: 'utf8', timeout: 8000 }).trim();
    const n = Number(out);
    return Number.isFinite(n) ? n : 0;
  } catch { return 0; }
}

function killTree(pid) {
  try { execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', timeout: 8000 }); } catch { /* ignore */ }
}

async function waitFor(pred, timeoutMs = 6000, stepMs = 100) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await pred()) return true;
    await sleep(stepMs);
  }
  return false;
}

suite.test('长跑：真实 worker 1000 次热 health 调用复用同一进程，40 路并发全部成功，内存无异常膨胀', async () => {
  const dir = tempDir('xx-res-longrun');
  const backend = new DesktopBackend({ env: { ...process.env, XX_DATA_DIR: dir, XX_HOST_PIDS: '1111' } });
  try {
    const first = await backend.action('health', {}, { timeoutMs: 20000 });
    assert.equal(first.ok, true, JSON.stringify(first).slice(0, 300));
    const pid0 = backend.worker.pid;
    assert.ok(pid0 > 0, 'worker pid recorded');
    const mem0 = workerWorkingSet(pid0);
    const heap0 = process.memoryUsage().heapUsed;
    const started = Date.now();
    for (let i = 0; i < 1000; i++) {
      const r = await backend.action('health', {}, { timeoutMs: 8000 });
      if (r.ok !== true) assert.fail(`hot call ${i} failed: ${JSON.stringify(r).slice(0, 200)}`);
    }
    const elapsed = Date.now() - started;
    assert.equal(backend.worker.pid, pid0, '1000 hot calls must reuse the same worker process');
    assert.equal(backend.worker.crashCount, 0, 'no crash during long run');
    const concurrent = await Promise.all(Array.from({ length: 40 }, () => backend.action('health', {}, { timeoutMs: 8000 })));
    assert.ok(concurrent.every((r) => r && r.ok === true), 'all 40 concurrent calls must succeed');
    assert.equal(backend.worker.pid, pid0, 'concurrent calls reuse same worker');
    const mem1 = workerWorkingSet(pid0);
    const heap1 = process.memoryUsage().heapUsed;
    if (mem0 > 0 && mem1 > 0) {
      const growth = mem1 - mem0;
      assert.ok(growth < 160 * 1024 * 1024, `worker memory growth too large: ${growth} bytes`);
    }
    assert.ok(heap1 - heap0 < 100 * 1024 * 1024, `parent heap growth too large: ${heap1 - heap0}`);
    assert.ok(elapsed < 120000, `long run too slow: ${elapsed}ms`);
  } finally {
    await backend.stop().catch(() => {});
  }
});

suite.test('worker 崩溃重启：真实 worker 被杀后下一次调用自动重启新进程并恢复', async () => {
  const dir = tempDir('xx-res-crash');
  const backend = new DesktopBackend({ env: { ...process.env, XX_DATA_DIR: dir, XX_HOST_PIDS: '1111' } });
  try {
    const first = await backend.action('health', {}, { timeoutMs: 20000 });
    assert.equal(first.ok, true);
    const pid0 = backend.worker.pid;
    assert.ok(pid0 > 0);
    killTree(pid0);
    const gone = await waitFor(() => backend.worker.pid !== pid0 || backend.worker.ready === false, 5000);
    assert.equal(gone, true, 'killed worker should be observed as exited/unready');
    const recovered = await backend.action('health', {}, { timeoutMs: 20000 });
    assert.equal(recovered.ok, true, JSON.stringify(recovered).slice(0, 300));
    const pid1 = backend.worker.pid;
    assert.ok(pid1 > 0 && pid1 !== pid0, `worker must restart with a new pid (old=${pid0}, new=${pid1})`);
    assert.ok(backend.worker.startCount >= 2, 'startCount incremented after restart');
    assert.ok(backend.worker.crashCount >= 1, 'crashCount incremented');
    const again = await backend.action('list_windows', {}, { timeoutMs: 15000 });
    assert.ok(Array.isArray(again.windows), `list_windows after restart returns windows: ${JSON.stringify(again).slice(0, 200)}`);
  } finally {
    await backend.stop().catch(() => {});
  }
});

suite.test('浏览器断线：真实隔离浏览器启动后强制结束浏览器进程，后续动作快速失败不挂起，close 幂等清理', async () => {
  const dir = tempDir('xx-res-browser');
  const prevDataDir = process.env.XX_DATA_DIR;
  process.env.XX_DATA_DIR = dir;
  resetDataRootCache();
  const channel = new BrowserChannel({ env: { ...process.env, XX_DATA_DIR: dir }, settings: { browserHeadless: true, browserIdleSeconds: 120 } });
  try {
    const st = await channel.launch({ headless: true });
    assert.equal(st.ok, true, JSON.stringify(st).slice(0, 300));
    await channel.open({ url: 'about:blank' });
    const snap = await channel.snapshot({ maxNodes: 20 });
    assert.ok(snap && typeof snap === 'object');
    const pid = channel.ownedBrowserPid || channel.process?.pid;
    assert.ok(pid > 0, 'browser pid known');
    killTree(pid);
    await sleep(500);
    const t0 = Date.now();
    let recoveredOrFailed = false;
    try {
      const snap2 = await channel.snapshot({ maxNodes: 10 });
      recoveredOrFailed = true;
      assert.ok(snap2 && typeof snap2 === 'object', 'snapshot result object');
      assert.ok((channel.ownedBrowserPid || channel.process?.pid || 0) !== pid || (channel.launchCount || 0) >= 2, 'after disconnect next action must reject or transparently relaunch a new browser');
    } catch (error) {
      recoveredOrFailed = true;
      assert.ok(error && typeof error.message === 'string');
    }
    assert.equal(recoveredOrFailed, true, 'snapshot after browser death must either fail cleanly or transparently relaunch');
    assert.ok(Date.now() - t0 < 15000, 'disconnect handling must return promptly');
    await channel.closeOwned({ reason: 'test-after-disconnect' }).catch(() => {});
    await channel.close().catch(() => {});
  } finally {
    await channel.closeOwned({ reason: 'test-cleanup' }).catch(() => {});
    await channel.close().catch(() => {});
    if (prevDataDir === undefined) delete process.env.XX_DATA_DIR; else process.env.XX_DATA_DIR = prevDataDir;
    resetDataRootCache();
  }
});

suite.test('审计并发：40 路并发 record + toolStart/toolEnd 不丢行、不产生损坏 JSON、WAL 行数一致', async () => {
  const dir = tempDir('xx-res-audit');
  const audit = createAuditLogger({ file: path.join(dir, 'audit.jsonl'), walFile: path.join(dir, 'audit-wal.jsonl') });
  const tasks = [];
  for (let i = 0; i < 40; i++) {
    tasks.push((async () => {
      const receipt = audit.toolStart('file', { action: 'write', path: `C:\\tmp\\f${i}.txt`, content: 'x' }, { sideEffects: true, mode: 'safe', quota: 'standard' });
      assert.equal(receipt.walOk, true);
      audit.toolEnd({ tool: 'file', args: { action: 'write', path: `C:\\tmp\\f${i}.txt`, content: 'x' }, ok: true, durationMs: 3, meta: { callId: `con-${i}` }, receipt });
      audit.record('concurrent', { i });
    })());
  }
  await Promise.all(tasks);
  const auditLines = fs.readFileSync(path.join(dir, 'audit.jsonl'), 'utf8').trim().split(/\r?\n/);
  const walLines = fs.readFileSync(path.join(dir, 'audit-wal.jsonl'), 'utf8').trim().split(/\r?\n/);
  assert.equal(walLines.length, 40, 'one WAL receipt per side-effect call');
  assert.equal(auditLines.length, 40 + 40, 'toolEnd + record lines all present in audit.jsonl');
  for (const line of auditLines) assert.doesNotThrow(() => JSON.parse(line), `corrupt audit line: ${line.slice(0, 80)}`);
  for (const line of walLines) assert.doesNotThrow(() => JSON.parse(line), `corrupt wal line: ${line.slice(0, 80)}`);
  const events = auditLines.map((l) => JSON.parse(l)).filter((e) => e.kind === 'concurrent');
  assert.equal(events.length, 40, 'all concurrent records persisted');
  assert.equal(new Set(events.map((e) => e.i)).size, 40, 'no duplicate/lost index');
});

await runSuiteMain(suite);