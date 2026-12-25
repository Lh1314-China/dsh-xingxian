// 星弦 · 测试：审计（脱敏/写入/WAL/查询/裁剪/摘要/状态）
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createSuite, runSuiteMain, createTempDataDir, cleanupTempDir } from './helpers.mjs';
import {
  AUDIT_SCHEMA_VERSION, SENSITIVE_KEYS, SENSITIVE_PATTERNS, redactText, redactArgs, truncateEntry,
  AuditLogger, createAuditLogger, summarizeAudit,
} from '../mcp/audit.mjs';
import { paths, resetDataRootCache } from '../mcp/paths.mjs';

const suite = createSuite('audit');
let tempDir;

suite.test('准备临时数据目录', () => {
  tempDir = createTempDataDir('xx-audit');
});

suite.test('redactText：脱敏 bearer/sk-/ghp_/query/password/连接串/JWT/私钥', () => {
  const samples = [
    ['Authorization: Bearer abcdefghijklmnop', 'abcdefghijklmnop'],
    ['token sk-1234567890abcdef', 'sk-1234567890abcdef'],
    ['github ghp_abcdefghijklmnopqrstuvwxyz012345', 'ghp_abcdefghijklmnopqrstuvwxyz012345'],
    ['url https://x.test/?token=supersecret&a=1', 'supersecret'],
    ['DB Password=hunter2;Server=x', 'hunter2'],
    ['conn mysql://user:pass1234@db.test/app', 'pass1234'],
    ['jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c', 'eyJhbGciOiJIUzI1NiJ9'],
    ['-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----', 'MIIEowIBAAKCAQEA'],
    ['AIza' + 'A'.repeat(35), 'AIza' + 'A'.repeat(35)],
  ];
  for (const [input, secret] of samples) {
    const out = redactText(input);
    assert.ok(!out.includes(secret), `should redact ${secret} from ${input}`);
    assert.match(out, /redacted/i, input);
  }
});

suite.test('redactText：控制字符清理与 maxLength 截断', () => {
  assert.equal(redactText('a\u0000b\u0007c\n\t d'), 'abc\n\t d');
  const long = redactText('x'.repeat(50), { maxLength: 10 });
  assert.ok(long.startsWith('x'.repeat(10)));
  assert.match(long, /truncated 40 chars/);
  assert.equal(redactText(null), '');
  assert.equal(redactText(undefined), '');
});

suite.test('SENSITIVE_KEYS / SENSITIVE_PATTERNS 非空且结构合法', () => {
  assert.ok(SENSITIVE_KEYS.includes('password'));
  assert.ok(SENSITIVE_KEYS.includes('token'));
  assert.ok(SENSITIVE_PATTERNS.every((p) => p.re instanceof RegExp && typeof p.replace === 'string'));
});

suite.test('redactArgs：敏感键脱敏、循环引用、深层截断、数组限长', () => {
  const cyclic = { ok: 'yes', password: 'p@ss', token: 'abc', nested: { password: { deep: 1 } } };
  cyclic.self = cyclic;
  const out = redactArgs(cyclic, { maxDepth: 3, maxString: 20, maxArray: 2, maxKeys: 10 });
  assert.equal(out.ok, 'yes');
  assert.equal(out.password, '[redacted]');
  assert.equal(out.token, '[redacted]');
  assert.equal(out.nested.password, '[redacted-object]');
  assert.equal(out.self, '[circular]');
  const arr = redactArgs({ list: [1, 2, 3, 4] }, { maxArray: 2 });
  assert.deepEqual(arr.list, [1, 2, '[+2 more items]']);
  const deep = redactArgs({ a: { b: { c: { d: { e: 'x' } } } } }, { maxDepth: 2 });
  assert.equal(deep.a.b, '[max-depth]');
  const longStr = redactArgs({ s: 'y'.repeat(100) }, { maxString: 12 });
  assert.ok(longStr.s.startsWith('y'.repeat(12)));
  assert.match(longStr.s, /truncated/);
  const manyKeys = {};
  for (let i = 0; i < 15; i++) manyKeys['k' + i] = i;
  const mk = redactArgs(manyKeys, { maxKeys: 5 });
  assert.equal(Object.keys(mk).length, 6);
  assert.equal(mk.__truncatedKeys, 10);
  const err = redactArgs({ error: new Error('boom') });
  assert.equal(err.error.name, 'Error');
  assert.equal(err.error.message, 'boom');
  assert.deepEqual(redactArgs(null), {});
});

suite.test('truncateEntry：超限时截断并附 __truncated 标记', () => {
  const small = truncateEntry({ a: 1 }, 1000);
  assert.equal(small.__truncated, undefined);
  const mid = truncateEntry({ kind: 'x', label: 'kept', args: { big: 'z'.repeat(1000) }, error: 'boom' }, 300);
  assert.equal(mid.truncated, true);
  assert.equal(mid.kind, 'x');
  assert.equal(mid.label, 'kept');
  assert.equal(mid.args, '[truncated-entry-args]');
  assert.equal(mid.error, 'boom');
  const big = { kind: 'x', data: 'z'.repeat(1000) };
  const cut = truncateEntry(big, 200);
  assert.equal(cut.truncated, true);
  assert.equal(cut.kind, 'x');
  assert.ok(JSON.stringify(cut).length <= 300);
  assert.equal(cut.data, undefined);
});

suite.test('AuditLogger.record 写入 JSONL，字段含 v/ts/iso/seq/pid', () => {
  const logger = new AuditLogger();
  const res = logger.record('event', { message: 'hello', token: 'secret' });
  assert.equal(res.ok, true);
  assert.equal(logger.writes, 1);
  const lines = fs.readFileSync(paths.auditFile(), 'utf8').trim().split('\n');
  assert.equal(lines.length, 1);
  const entry = JSON.parse(lines[0]);
  assert.equal(entry.v, AUDIT_SCHEMA_VERSION);
  assert.equal(entry.kind, 'event');
  assert.equal(entry.message, 'hello');
  assert.equal(entry.token, '[redacted]');
  assert.equal(typeof entry.ts, 'number');
  assert.equal(typeof entry.iso, 'string');
  assert.equal(entry.pid, process.pid);
  assert.ok(entry.seq >= 1);
});

suite.test('toolStart 只对有副作用调用写 WAL；toolEnd 写 tool 记录', () => {
  const logger = new AuditLogger({ file: path.join(tempDir, 'audit-tool.jsonl'), walFile: path.join(tempDir, 'audit-tool-wal.jsonl') });
  const readStart = logger.toolStart('screenshot', { maxWidth: 800 }, { sideEffects: false });
  assert.equal(readStart.walOk, true);
  assert.equal(fs.existsSync(path.join(tempDir, 'audit-tool-wal.jsonl')), false);
  const writeStart = logger.toolStart('click', { x: 1, y: 2 }, { sideEffects: true, argsDigest: 'abc', mode: 'safe', quota: 'standard' });
  assert.equal(writeStart.walOk, true);
  const wal = fs.readFileSync(path.join(tempDir, 'audit-tool-wal.jsonl'), 'utf8').trim().split('\n');
  assert.equal(wal.length, 1);
  const walEntry = JSON.parse(wal[0]);
  assert.equal(walEntry.kind, 'tool-start');
  assert.equal(walEntry.tool, 'click');
  assert.equal(walEntry.argsDigest, 'abc');
  const end = logger.toolEnd({ tool: 'click', args: { x: 1, y: 2, password: 'p' }, ok: true, durationMs: 12.34, meta: { mode: 'safe', quota: 'standard', extra: { callId: 'c1' } }, receipt: writeStart, resultBytes: 42 });
  assert.equal(end.ok, true);
  const all = fs.readFileSync(path.join(tempDir, 'audit-tool.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const toolEntry = all.find((e) => e.kind === 'tool');
  assert.equal(toolEntry.tool, 'click');
  assert.equal(toolEntry.ok, true);
  assert.equal(toolEntry.durationMs, 12.3);
  assert.equal(toolEntry.args.password, '[redacted]');
  assert.equal(toolEntry.resultBytes, 42);
  assert.equal(toolEntry.callId, 'c1');
  assert.equal(toolEntry.receipt, writeStart.seq);
});

suite.test('toolEnd 错误字段脱敏与 auditWarning 传播', () => {
  const dirAsWal = path.join(tempDir, 'wal-is-directory');
  fs.mkdirSync(dirAsWal, { recursive: true });
  const logger = new AuditLogger({ file: path.join(tempDir, 'audit-fail.jsonl'), walFile: dirAsWal });
  const receipt = logger.toolStart('file', { action: 'write' }, { sideEffects: true });
  assert.equal(receipt.walOk, false);
  assert.match(receipt.walWarning, /audit write failed/);
  const end = logger.toolEnd({ tool: 'file', args: {}, ok: false, durationMs: 5, code: 'XX_POLICY_DENIED', error: 'denied Authorization: Bearer topsecretvalue', meta: {}, receipt });
  assert.equal(end.ok, true);
  const entry = JSON.parse(fs.readFileSync(path.join(tempDir, 'audit-fail.jsonl'), 'utf8').trim().split('\n')[0]);
  assert.equal(entry.code, 'XX_POLICY_DENIED');
  assert.ok(!entry.error.includes('topsecretvalue'));
});

suite.test('审计写入失败不抛异常，只记录 failures 与一次性 warning', () => {
  const badFile = path.join(tempDir, 'a-directory-not-file');
  fs.mkdirSync(badFile, { recursive: true });
  let stderrText = '';
  const fakeStderr = { write(chunk) { stderrText += String(chunk); return true; } };
  const logger = new AuditLogger({ file: badFile, stderr: fakeStderr });
  const r1 = logger.record('event', { a: 1 });
  const r2 = logger.record('event', { a: 2 });
  assert.equal(r1.ok, false);
  assert.equal(r2.ok, false);
  assert.match(r1.warning, /audit write failed/);
  assert.equal(logger.failures, 2);
  assert.equal(logger.writeFailureWarned, true);
  assert.equal(stderrText.split('\n').filter(Boolean).length, 1, '只告警一次');
  assert.match(logger.status().lastWarning, /audit write failed/);
});

suite.test('recordModeChange / recordQuotaChange / recordPolicy 写入对应 kind', () => {
  const logger = new AuditLogger({ file: path.join(tempDir, 'audit-events.jsonl') });
  logger.recordModeChange('safe', 'free', { reason: 'user toggled' });
  logger.recordQuotaChange('unlimited', 'standard', {});
  logger.recordPolicy('file', { kind: 'deny', rule: 'unc-path', reason: 'UNC blocked' }, { action: 'read', path: '\\\\srv\\x' });
  const entries = fs.readFileSync(path.join(tempDir, 'audit-events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(entries.length, 3);
  assert.equal(entries[0].kind, 'mode');
  assert.equal(entries[0].previous, 'safe');
  assert.equal(entries[0].next, 'free');
  assert.equal(entries[0].reason, 'user toggled');
  assert.equal(entries[1].kind, 'quota');
  assert.equal(entries[1].previous, 'unlimited');
  assert.equal(entries[1].next, 'standard');
  assert.equal(entries[2].kind, 'policy-block');
  assert.equal(entries[2].verdict, 'deny');
  assert.equal(entries[2].tool, 'file');
  assert.equal(entries[2].rule, 'unc-path');
  assert.deepEqual(entries[2].args, { action: 'read', path: '\\\\srv\\x' });
});

suite.test('query：倒序扫描、limit/kind/tool 过滤、跳过 tool-start、截断标记', () => {
  const file = path.join(tempDir, 'audit-query.jsonl');
  fs.writeFileSync(file, '', 'utf8');
  const logger = new AuditLogger({ file, walFile: path.join(tempDir, 'q-wal.jsonl') });
  for (let i = 0; i < 12; i++) {
    logger.record('tool', { tool: i % 2 ? 'click' : 'file', ok: i % 3 !== 0, durationMs: i + 0.5, seqInTest: i });
  }
  logger.record('mode', { previous: 'safe', next: 'free' });
  fs.appendFileSync(file, JSON.stringify({ kind: 'tool-start', tool: 'click' }) + '\n');
  const all = logger.query({ limit: 100 });
  assert.equal(all.exists, true);
  assert.equal(all.entries.length, 13);
  assert.ok(!all.entries.some((e) => e.kind === 'tool-start'));
  assert.equal(all.entries[all.entries.length - 1].kind, 'mode');
  assert.equal(all.entries[0].seqInTest, 0, '返回按时间正序');
  const clicks = logger.query({ limit: 100, tool: 'click' });
  assert.equal(clicks.entries.length, 6);
  assert.ok(clicks.entries.every((e) => e.tool === 'click'));
  const limit2 = logger.query({ limit: 2 });
  assert.equal(limit2.entries.length, 2);
  assert.equal(limit2.truncated, true);
  const modes = logger.query({ kind: 'mode' });
  assert.equal(modes.entries.length, 1);
  const tail = logger.tail(3);
  assert.equal(tail.length, 3);
});

suite.test('query：文件不存在返回空结果', () => {
  const logger = new AuditLogger({ file: path.join(tempDir, 'no-such-audit.jsonl') });
  const res = logger.query({ limit: 5 });
  assert.deepEqual(res.entries, []);
  assert.equal(res.exists, false);
  assert.equal(res.total, 0);
});

suite.test('pruneOlderThan 删除超期记录、保留新记录与不可解析行', () => {
  const file = path.join(tempDir, 'audit-prune.jsonl');
  const now = Date.now();
  const oldTs = now - 40 * 86_400_000;
  const newTs = now - 1 * 86_400_000;
  const lines = [
    JSON.stringify({ kind: 'tool', ts: oldTs, tool: 'old' }),
    '{broken-line',
    JSON.stringify({ kind: 'tool', ts: newTs, tool: 'new' }),
  ];
  fs.writeFileSync(file, lines.join('\n') + '\n', 'utf8');
  const logger = new AuditLogger({ file });
  const res = logger.pruneOlderThan(30, { now });
  assert.equal(res.removed, 1);
  assert.equal(res.kept, 2);
  const after = fs.readFileSync(file, 'utf8').trim().split('\n');
  assert.equal(after.length, 2);
  assert.ok(after.some((l) => l === '{broken-line'));
  assert.ok(after.some((l) => l.includes('"new"')));
});

suite.test('status 报告文件体积/写入计数/查询上限', () => {
  const file = path.join(tempDir, 'audit-status.jsonl');
  const logger = new AuditLogger({ file, maxBytes: 123456 });
  logger.record('event', { a: 1 });
  const st = logger.status();
  assert.equal(st.file, file);
  assert.equal(st.exists, true);
  assert.ok(st.sizeBytes > 0);
  assert.equal(st.writes, 1);
  assert.equal(st.failures, 0);
  assert.equal(st.queryCapBytes, 123456);
});

suite.test('createAuditLogger 返回可用实例且默认写入 dataRoot/audit.jsonl', () => {
  const logger = createAuditLogger({ maxBytes: 999999 });
  assert.equal(logger.file, paths.auditFile());
  assert.equal(logger.maxQueryBytes, 999999);
  logger.record('event', { source: 'createAuditLogger' });
  const q = logger.query({ limit: 1 });
  assert.ok(q.entries.length >= 1);
});

suite.test('summarizeAudit 统计调用次数/成功失败/平均耗时', () => {
  const entries = [
    { kind: 'tool', tool: 'click', ok: true, durationMs: 10 },
    { kind: 'tool', tool: 'click', ok: false, durationMs: 20 },
    { kind: 'tool', tool: 'health', ok: true, durationMs: 5 },
    { kind: 'mode', previous: 'safe', next: 'free' },
    { kind: 'tool', tool: 'file', ok: true, durationMs: 15.5 },
    { kind: 'tool', tool: 'file', ok: true, durationMs: 7 },
  ];
  const summary = summarizeAudit(entries);
  assert.equal(summary.calls, 5);
  assert.equal(summary.ok, 4);
  assert.equal(summary.failed, 1);
  assert.equal(summary.byTool.click.calls, 2);
  assert.equal(summary.byTool.click.ok, 1);
  assert.equal(summary.byTool.click.failed, 1);
  assert.equal(summary.byTool.click.avgMs, 15);
  assert.equal(summary.byTool.health.avgMs, 5);
  assert.equal(summary.byTool.file.avgMs, 11.3);
  assert.equal(summary.avgMs, Math.round(((10 + 20 + 5 + 15.5 + 7) / 5) * 10) / 10);
  assert.deepEqual(summarizeAudit([]), { calls: 0, ok: 0, failed: 0, avgMs: 0, byTool: {} });
});

suite.test('收尾清理', () => {
  cleanupTempDir(tempDir);
  resetDataRootCache();
});

runSuiteMain(suite);