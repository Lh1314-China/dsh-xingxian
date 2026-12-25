// 星弦 · 第二轮 P2 回归测试（真实链路，能失败）
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createSuite, runSuiteMain, createTempDataDir, cleanupTempDir, ROOT } from './helpers.mjs';
import { paths, dataRoot, resetDataRootCache } from '../mcp/paths.mjs';
import { createAuditLogger } from '../mcp/audit.mjs';
import { registryAction } from '../mcp/sys/registry.mjs';
import { processAction, isCriticalProcess } from '../mcp/sys/process.mjs';
import { waitAction } from '../mcp/tools/governance.mjs';

const suite = createSuite('p2');
const tempDir = createTempDataDir('xx-p2');
process.on('exit', () => cleanupTempDir(tempDir));

suite.test('registry：ExpandString 类型往返 + 默认值名删除不删整键', async () => {
  const key = `HKCU\\Software\\XxSelfTest-${process.pid}-${Date.now()}`;
  try {
    const s1 = await registryAction({ action: 'set', key, value: '', data: 'default-val', type: 'string' });
    assert.equal(s1.ok, true, JSON.stringify(s1));
    const s2 = await registryAction({ action: 'set', key, value: 'exp', data: '%TEMP%\\xx-test', type: 'REG_EXPAND_SZ' });
    assert.equal(s2.ok, true, JSON.stringify(s2));
    assert.equal(s2.type, 'REG_EXPAND_SZ');
    const g = await registryAction({ action: 'get', key, value: 'exp' });
    assert.equal(g.ok, true, JSON.stringify(g));
    assert.equal(g.values.length, 1);
    assert.equal(g.values[0].type, 'REG_EXPAND_SZ');
    assert.match(g.values[0].data, /%TEMP%\\xx-test/);
    // 删除默认值（value:''）只删 /ve，不应删掉整个键和 exp 值
    const delDefault = await registryAction({ action: 'delete', key, value: '' });
    assert.equal(delDefault.ok, true, JSON.stringify(delDefault));
    assert.equal(delDefault.deletedWholeKey, false);
    const after = await registryAction({ action: 'list', key });
    assert.equal(after.ok, true, 'key must still exist after deleting default value');
    const names = after.values.map((v) => v.name.toLowerCase());
    assert.equal(names.includes('exp'), true, `exp value must survive: ${JSON.stringify(after.values)}`);
    // 未给 value 才删整个键
    const delKey = await registryAction({ action: 'delete', key });
    assert.equal(delKey.ok, true, JSON.stringify(delKey));
    assert.equal(delKey.deletedWholeKey, true);
    const gone = await registryAction({ action: 'get', key });
    assert.equal(gone.ok, false);
  } finally {
    await registryAction({ action: 'delete', key }).catch(() => {});
  }
});

suite.test('wait：ms:0 合法且不睡眠，负数钳到 0', async () => {
  const t0 = Date.now();
  const r0 = await waitAction({ ms: 0 });
  const elapsed0 = Date.now() - t0;
  assert.equal(r0.ok, true);
  assert.equal(r0.requestedMs, 0);
  assert.ok(elapsed0 < 200, `ms:0 should not sleep, elapsed=${elapsed0}`);
  const rNeg = await waitAction({ ms: -50 });
  assert.equal(rNeg.requestedMs, 0);
});

suite.test('process.kill：按 pid 解析临界进程名（pid 4 System）拒绝且不真杀；pattern 同护', async () => {
  assert.equal(isCriticalProcess('System'), true);
  assert.equal(isCriticalProcess('System.exe'), true);
  assert.equal(isCriticalProcess('System Idle Process'), true);
  assert.equal(isCriticalProcess('notepad.exe'), false);
  await assert.rejects(() => processAction({ action: 'kill', pid: 4 }), (err) => err.code === 'XX_SELF_PROTECTED' && /critical/i.test(err.message));
  await assert.rejects(() => processAction({ action: 'kill', pattern: 'System' }), (err) => err.code === 'XX_SELF_PROTECTED');
});

suite.test('audit 锁：陈旧死锁可抢占并清理；活锁占位时拒绝写入并告警，绝不无锁写', async () => {
  const dir = path.join(tempDir, 'audit-lock');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'audit.jsonl');
  const lockFile = path.join(dir, '.audit.lock');
  const warnings = [];
  const logger = createAuditLogger({ file, walFile: path.join(dir, 'audit.wal'), stderr: { write: (s) => warnings.push(String(s)) } });
  // 1) 陈旧锁：死 pid + 旧 mtime
  fs.writeFileSync(lockFile, JSON.stringify({ pid: 999999, at: 0 }), 'utf8');
  const old = new Date(Date.now() - 120_000);
  fs.utimesSync(lockFile, old, old);
  const res = logger.record('test', { hello: 'stale' });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(fs.existsSync(lockFile), false, 'stale lock must be removed after success');
  assert.match(fs.readFileSync(file, 'utf8'), /stale/);
  // 2) 活锁：当前进程持有锁，等待超时后必须失败返回，文件不新增行
  const before = fs.readFileSync(file, 'utf8');
  const started = Date.now();
  fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, at: Date.now() }), 'utf8');
  const busy = logger.record('test', { hello: 'busy' });
  const waited = Date.now() - started;
  assert.equal(busy.ok, false);
  assert.match(busy.warning || '', /audit lock is busy/);
  assert.ok(waited >= 300, `busy lock should retry briefly, waited=${waited}`);
  assert.equal(fs.readFileSync(file, 'utf8'), before, 'busy lock must not append without lock');
  assert.equal(logger.failures >= 1, true);
  assert.equal(fs.existsSync(lockFile), true, 'foreign live lock must not be deleted');
  fs.rmSync(lockFile, { force: true });
});

suite.test('paths：测试模式 noCache 生效（XX_DATA_DIR 切换立刻可见）', () => {
  const original = process.env.XX_DATA_DIR;
  const a = path.join(tempDir, 'root-a');
  const b = path.join(tempDir, 'root-b');
  try {
    process.env.XX_DATA_DIR = a;
    resetDataRootCache();
    const pa = dataRoot();
    process.env.XX_DATA_DIR = b;
    resetDataRootCache();
    const pb = dataRoot();
    assert.equal(path.resolve(pa), path.resolve(a));
    assert.equal(path.resolve(pb), path.resolve(b), 'data root must follow XX_DATA_DIR after cache reset');
    assert.equal(path.resolve(paths.root()), path.resolve(b));
  } finally {
    if (original === undefined) delete process.env.XX_DATA_DIR; else process.env.XX_DATA_DIR = original;
    resetDataRootCache();
  }
});

await runSuiteMain(suite);