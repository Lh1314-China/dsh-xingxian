// 星弦 · 测试：安全模式（fail-closed、缓存、写入校验、摘要）
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createSuite, runSuiteMain, createTempDataDir, cleanupTempDir, withEnv } from './helpers.mjs';
import {
  MODES, DEFAULT_MODE, modeFile, parseModeDocument, readModeDocument, readMode, modeIsFree,
  writeMode, ensureModeFile, resetModeCache, modeSummary,
} from '../mcp/mode.mjs';
import { paths, resetDataRootCache } from '../mcp/paths.mjs';

const suite = createSuite('mode');
let tempDir;

suite.test('准备：独立临时数据目录', () => {
  tempDir = createTempDataDir('xx-mode');
  resetModeCache();
});

suite.test('常量：MODES=[safe,free]，默认 safe', () => {
  assert.deepEqual([...MODES], ['safe', 'free']);
  assert.equal(DEFAULT_MODE, 'safe');
});

suite.test('parseModeDocument：缺失/畸形/未知值 fail-closed 到 safe', () => {
  const missing = parseModeDocument(null);
  assert.equal(missing.mode, 'safe');
  assert.equal(missing.valid, false);
  assert.match(missing.warning, /missing or malformed/);
  const unknown = parseModeDocument({ mode: 'god' });
  assert.equal(unknown.mode, 'safe');
  assert.equal(unknown.valid, false);
  assert.match(unknown.warning, /unknown mode/);
  const nonString = parseModeDocument({ mode: 1 });
  assert.equal(nonString.mode, 'safe');
  assert.equal(nonString.valid, false);
});

suite.test('parseModeDocument：合法 safe/free 携带元数据', () => {
  const free = parseModeDocument({ mode: 'free', changedAt: 12345, changedBy: 'user', reason: 'testing' });
  assert.deepEqual(free, { mode: 'free', valid: true, warning: null, changedAt: 12345, changedBy: 'user', reason: 'testing' });
  const safe = parseModeDocument({ mode: 'safe', changedAt: 'bad', changedBy: 7 });
  assert.equal(safe.mode, 'safe');
  assert.equal(safe.changedAt, undefined);
  assert.equal(safe.changedBy, undefined);
});

suite.test('文件缺失时 readModeDocument 返回 safe + warning，readMode 为 safe', () => {
  const missingFile = path.join(tempDir, 'nonexistent-mode.json');
  assert.equal(modeFile(), paths.modeFile());
  const doc = readModeDocument({ noCache: true });
  assert.equal(doc.mode, 'safe');
  assert.equal(doc.valid, false);
  assert.match(doc.warning, /failing closed to safe/);
  assert.equal(readMode(), 'safe');
  assert.equal(modeIsFree(), false);
  assert.ok(!fs.existsSync(missingFile));
  assert.ok(!fs.existsSync(modeFile()));
});

suite.test('空文件/非法 JSON/未知字段模式都 fail-closed', () => {
  fs.writeFileSync(modeFile(), '', 'utf8');
  let doc = readModeDocument({ noCache: true });
  assert.equal(doc.mode, 'safe');
  assert.equal(doc.valid, false);
  assert.match(doc.warning, /empty|malformed/);

  fs.writeFileSync(modeFile(), '{not json', 'utf8');
  doc = readModeDocument({ noCache: true });
  assert.equal(doc.mode, 'safe');
  assert.equal(doc.valid, false);
  assert.equal(doc.readError, 'READ_ERROR');

  fs.writeFileSync(modeFile(), JSON.stringify({ mode: 'FREE' }), 'utf8');
  doc = readModeDocument({ noCache: true });
  assert.equal(doc.mode, 'safe');
  assert.equal(doc.valid, false);
});

suite.test('writeMode 写入 free 并返回 previous/mode/valid', () => {
  fs.rmSync(modeFile(), { force: true });
  const res = writeMode('free', { changedBy: 'ui', reason: 'user clicked' });
  assert.equal(res.mode, 'free');
  assert.equal(res.previous, 'safe');
  assert.equal(res.valid, true);
  assert.equal(res.document.mode, 'free');
  assert.equal(res.document.changedBy, 'ui');
  assert.equal(res.document.reason, 'user clicked');
  assert.equal(typeof res.document.changedAt, 'number');
  assert.equal(readMode(), 'free');
  assert.equal(modeIsFree(), true);
  const onDisk = JSON.parse(fs.readFileSync(modeFile(), 'utf8'));
  assert.equal(onDisk.mode, 'free');
});

suite.test('writeMode 拒绝非法模式并抛 INVALID_MODE', () => {
  assert.throws(() => writeMode('admin'), (error) => error.code === 'INVALID_MODE' && /invalid mode/.test(error.message));
  assert.throws(() => writeMode(undefined), (error) => error.code === 'INVALID_MODE');
  assert.equal(readMode(), 'free', '失败写入不得改动现有模式');
});

suite.test('writeMode 切回 safe 并记录 previous=free', () => {
  const res = writeMode('safe', { changedBy: 'ui' });
  assert.equal(res.mode, 'safe');
  assert.equal(res.previous, 'free');
  assert.equal(res.valid, true);
  assert.equal(modeIsFree(), false);
});

suite.test('读缓存按 mtime+size 失效：外部改文件后读到新值', () => {
  resetModeCache();
  assert.equal(readMode(), 'safe');
  // 用不同长度内容触发 size 变化（mtime 精度在部分文件系统较低）
  fs.writeFileSync(modeFile(), JSON.stringify({ mode: 'free', changedBy: 'external-test', reason: 'x'.repeat(64) }), 'utf8');
  const doc = readModeDocument();
  assert.equal(doc.mode, 'free');
  assert.equal(doc.valid, true);
  fs.writeFileSync(modeFile(), JSON.stringify({ mode: 'safe', changedBy: 'external-test', reason: 'y'.repeat(128) }), 'utf8');
  assert.equal(readModeDocument().mode, 'safe');
});

suite.test('noCache 强制跳过缓存', () => {
  fs.writeFileSync(modeFile(), JSON.stringify({ mode: 'free' }), 'utf8');
  const fixed = new Date(1700000000000);
  fs.utimesSync(modeFile(), fixed, fixed);
  const firstStat = fs.statSync(modeFile());
  const cached = readModeDocument();
  assert.equal(cached.mode, 'free');
  // 同 size（free→safe 等长）改写并恢复 mtime：statKey 不变，普通读命中旧缓存，noCache 必须读到新内容
  fs.writeFileSync(modeFile(), JSON.stringify({ mode: 'safe' }), 'utf8');
  fs.utimesSync(modeFile(), fixed, fixed);
  const secondStat = fs.statSync(modeFile());
  assert.equal(secondStat.size, firstStat.size);
  assert.equal(secondStat.mtimeMs, firstStat.mtimeMs);
  assert.equal(readModeDocument().mode, 'free', 'same statKey should hit cache');
  const fresh = readModeDocument({ noCache: true });
  assert.equal(fresh.mode, 'safe', 'noCache must bypass stale cache');
  assert.equal(typeof fresh.file, 'string');
});

suite.test('ensureModeFile 只在缺失时创建 safe，不覆盖已有选择', () => {
  fs.rmSync(modeFile(), { force: true });
  const created = ensureModeFile();
  assert.equal(created.mode, 'safe');
  assert.equal(created.valid, true);
  assert.equal(JSON.parse(fs.readFileSync(modeFile(), 'utf8')).changedBy, 'default');

  writeMode('free');
  const kept = ensureModeFile();
  assert.equal(kept.mode, 'free');
});

suite.test('modeSummary 返回语义说明与文件元数据', () => {
  writeMode('free', { changedBy: 'ui', reason: 'summary test' });
  const freeSummary = modeSummary();
  assert.equal(freeSummary.mode, 'free');
  assert.equal(freeSummary.valid, true);
  assert.equal(freeSummary.changedBy, 'ui');
  assert.equal(freeSummary.reason, 'summary test');
  assert.match(freeSummary.semantics, /^free:/);
  assert.equal(freeSummary.file, modeFile());

  writeMode('safe');
  const safeSummary = modeSummary();
  assert.equal(safeSummary.mode, 'safe');
  assert.match(safeSummary.semantics, /^safe:/);
});

suite.test('模式文件路径固定位于数据根 mode.json', () => {
  assert.equal(modeFile(), path.join(tempDir, 'mode.json'));
  assert.equal(paths.modeFile(), path.join(tempDir, 'mode.json'));
});

suite.test('不同 XX_DATA_DIR 切换后互相隔离', () => {
  const other = createTempDataDir('xx-mode-other');
  resetModeCache();
  const doc = readModeDocument({ noCache: true });
  assert.equal(doc.mode, 'safe');
  assert.equal(doc.file, path.join(other, 'mode.json'));
  writeMode('free');
  assert.equal(modeFile(), path.join(other, 'mode.json'));
  cleanupTempDir(other);
  // 恢复到第一个临时目录
  process.env.XX_DATA_DIR = tempDir;
  resetDataRootCache();
  resetModeCache();
});

suite.test('并发/重复写保持原子文件可读', () => {
  for (let i = 0; i < 25; i++) writeMode(i % 2 ? 'free' : 'safe');
  const doc = JSON.parse(fs.readFileSync(modeFile(), 'utf8'));
  assert.ok(['safe', 'free'].includes(doc.mode));
  assert.equal(readModeDocument({ noCache: true }).valid, true);
});

suite.test('收尾清理临时目录', () => {
  cleanupTempDir(tempDir);
  resetDataRootCache();
  assert.equal(fs.existsSync(tempDir), false);
});

// 防止 withEnv 未使用时被 tree-shaking 警告
void withEnv;

runSuiteMain(suite);