// 星弦 · 测试：全维度软上限（档位/限速/软暂停/batch 预算/观察整形/摘要）
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createSuite, runSuiteMain, createTempDataDir, cleanupTempDir, throwsRegex } from './helpers.mjs';
import {
  QUOTA_PROFILES, QUOTA_PROFILE_NAMES, DEFAULT_QUOTA_PROFILE, QUOTA_DIMENSIONS,
  getQuotaProfile, parseQuotaDocument, readQuotaDocument, readQuotaProfile, writeQuotaProfile,
  effectiveQuotaProfileName, resolveQuota, createSoftLimiter, summarizeSoftLimits, describeQuotaProfiles,
} from '../mcp/soft-limits.mjs';
import { paths, resetDataRootCache } from '../mcp/paths.mjs';
import { DEFAULT_SETTINGS } from '../mcp/settings-schema.mjs';

const suite = createSuite('soft-limits');
let tempDir;

suite.test('准备临时数据目录', () => {
  tempDir = createTempDataDir('xx-quota');
});

suite.test('档位表：standard/relaxed/unlimited 维度齐全且单调递增', () => {
  assert.deepEqual([...QUOTA_PROFILE_NAMES], ['standard', 'relaxed', 'unlimited']);
  assert.equal(DEFAULT_QUOTA_PROFILE, 'unlimited');
  assert.equal(DEFAULT_SETTINGS.quotaProfile, 'unlimited');
  for (const name of QUOTA_PROFILE_NAMES) {
    const q = QUOTA_PROFILES[name];
    assert.equal(q.name, name);
    assert.ok(q.label.length > 0);
    assert.ok(q.batchSteps === null || q.batchSteps > 0);
    assert.ok(q.maxNodes > 0 && q.maxDepth > 0);
    assert.ok(q.maxBytes > 0);
    assert.ok(q.retentionMs > 0 && q.spillRetentionMs > 0);
  }
  assert.ok(QUOTA_PROFILES.standard.batchSteps < QUOTA_PROFILES.relaxed.batchSteps);
  assert.equal(QUOTA_PROFILES.unlimited.batchSteps, null);
  assert.ok(QUOTA_PROFILES.standard.maxBytes < QUOTA_PROFILES.relaxed.maxBytes);
  assert.ok(QUOTA_PROFILES.relaxed.maxBytes < QUOTA_PROFILES.unlimited.maxBytes);
  assert.ok(QUOTA_PROFILES.standard.maxNodes < QUOTA_PROFILES.relaxed.maxNodes);
  assert.ok(QUOTA_PROFILES.relaxed.maxNodes < QUOTA_PROFILES.unlimited.maxNodes);
  assert.ok(QUOTA_PROFILES.standard.takeoverMs < QUOTA_PROFILES.relaxed.takeoverMs);
});

suite.test('QUOTA_DIMENSIONS 覆盖所有配额数值字段（除名称/标签/倍数）', () => {
  const expected = ['batchSteps', 'batchStepsWarn', 'batchWallMs', 'callsPerTurn', 'softPauseMultiplier', 'takeoverMs', 'maxBytes', 'screenshotWidth', 'ocrMaxWidth', 'maxNodes', 'maxDepth', 'treeTimeoutMs', 'inputRate', 'inputRateWindowMs', 'retentionMs', 'spillRetentionMs', 'backendIdleMs', 'browserIdleMs', 'watchdogPerStepMs'];
  assert.deepEqual(Object.keys(QUOTA_DIMENSIONS).sort(), expected.sort());
  for (const name of QUOTA_PROFILE_NAMES) {
    for (const dim of Object.keys(QUOTA_DIMENSIONS)) {
      assert.ok(Object.hasOwn(QUOTA_PROFILES[name], dim), `${name} missing ${dim}`);
    }
  }
  assert.equal(QUOTA_DIMENSIONS.batchSteps.hardSchemaMax, 500);
});

suite.test('getQuotaProfile 未知名称回退 unlimited', () => {
  assert.equal(getQuotaProfile('standard').name, 'standard');
  assert.equal(getQuotaProfile('nope').name, 'unlimited');
  assert.equal(getQuotaProfile(undefined).name, 'unlimited');
});

suite.test('parseQuotaDocument 缺失/未知档位回退并告警，合法档位 valid', () => {
  const missing = parseQuotaDocument(null);
  assert.equal(missing.profile, 'unlimited');
  assert.equal(missing.valid, false);
  assert.match(missing.warning, /missing/);
  const unknown = parseQuotaDocument({ profile: 'turbo' });
  assert.equal(unknown.profile, 'unlimited');
  assert.equal(unknown.valid, false);
  assert.match(unknown.warning, /unknown quota profile/);
  for (const name of QUOTA_PROFILE_NAMES) {
    assert.deepEqual(parseQuotaDocument({ profile: name }), { profile: name, valid: true, warning: null });
  }
});

suite.test('readQuotaDocument 文件缺失时为 unlimited+warning', () => {
  const doc = readQuotaDocument({ noCache: true });
  assert.equal(doc.profile, 'unlimited');
  assert.equal(doc.valid, false);
  assert.equal(doc.file, paths.quotaFile());
});

suite.test('writeQuotaProfile 原子写入并校验非法档位', () => {
  const res = writeQuotaProfile('standard', { changedBy: 'ui', reason: 'test' });
  assert.equal(res.profile, 'standard');
  assert.equal(res.previous, 'unlimited');
  assert.equal(res.document.changedBy, 'ui');
  assert.equal(res.document.reason, 'test');
  assert.equal(readQuotaProfile(), 'standard');
  const onDisk = JSON.parse(fs.readFileSync(paths.quotaFile(), 'utf8'));
  assert.equal(onDisk.profile, 'standard');
  assert.equal(typeof onDisk.changedAt, 'number');
  throwsRegex(() => writeQuotaProfile('bogus'), /invalid quota profile/, 'bogus');
  assert.equal(readQuotaProfile(), 'standard', '失败写入不改现有档位');
});

suite.test('writeQuotaProfile 连续切换并记录 previous', () => {
  assert.equal(writeQuotaProfile('relaxed').previous, 'standard');
  assert.equal(writeQuotaProfile('unlimited').previous, 'relaxed');
  assert.equal(readQuotaProfile(), 'unlimited');
});

suite.test('effectiveQuotaProfileName：env 优先于文件，非法 env 忽略', () => {
  writeQuotaProfile('standard');
  assert.equal(effectiveQuotaProfileName({ XX_QUOTA_PROFILE: 'relaxed' }), 'relaxed');
  assert.equal(effectiveQuotaProfileName({ XX_QUOTA_PROFILE: 'nope' }), 'standard');
  assert.equal(effectiveQuotaProfileName({}), 'standard');
});

suite.test('resolveQuota：名称优先、overrides 只接受已知非负数值维度', () => {
  const q = resolveQuota({ name: 'standard', env: {} });
  assert.equal(q.profile, 'standard');
  assert.equal(q.batchSteps, QUOTA_PROFILES.standard.batchSteps);
  assert.equal(Object.isFrozen(q), true);
  const o = resolveQuota({ name: 'standard', env: {}, overrides: { maxNodes: 123, unknownDim: 999, maxBytes: -5, maxDepth: 'x' } });
  assert.equal(o.maxNodes, 123);
  assert.equal(o.unknownDim, undefined);
  assert.equal(o.maxBytes, QUOTA_PROFILES.standard.maxBytes);
  assert.equal(o.maxDepth, QUOTA_PROFILES.standard.maxDepth);
});

suite.test('createSoftLimiter：recordCall 超过 callsPerTurn 只告警不拒绝', () => {
  let fakeNow = 1000;
  const stdQ = resolveQuota({ name: 'standard', env: {} });
  const limiter = createSoftLimiter({ quota: stdQ, now: () => fakeNow });
  let limits = [];
  for (let i = 0; i < stdQ.callsPerTurn; i++) limits = limiter.recordCall('health');
  assert.equal(limits.length, 0);
  limits = limiter.recordCall('health');
  assert.equal(limits.length, 1);
  assert.equal(limits[0].kind, 'callsPerTurn');
  assert.equal(limits[0].used, stdQ.callsPerTurn + 1);
  assert.equal(limits[0].limit, stdQ.callsPerTurn);
  assert.equal(limits[0].action, 'warn');
  assert.equal(limiter.status().calls, stdQ.callsPerTurn + 1);
  assert.equal(limiter.status().softLimitEvents, 1);
});

suite.test('createSoftLimiter：unlimited 无调用上限警告', () => {
  const limiter = createSoftLimiter({ quota: resolveQuota({ name: 'unlimited', env: {} }) });
  for (let i = 0; i < 300; i++) assert.deepEqual(limiter.recordCall('health'), []);
  assert.equal(limiter.status().calls, 300);
});

suite.test('checkInput：频率超过软限告警，超过 3× 降速（throttleMs）而不拒绝', () => {
  let fakeNow = 100_000;
  const q = resolveQuota({ name: 'standard', env: {} });
  const limiter = createSoftLimiter({ quota: q, now: () => fakeNow });
  const rate = q.inputRate;
  let warning = null;
  for (let i = 0; i < rate + 1; i++) {
    const res = limiter.checkInput('click');
    assert.equal(res.softPaused, false);
    assert.equal(res.throttleMs, 0);
    if (i < rate) assert.equal(res.limits.length, 0);
    else warning = res.limits[0];
  }
  assert.equal(warning.kind, 'inputRate');
  assert.equal(warning.limit, rate);
  assert.equal(warning.action, 'warn');
  let throttled = null;
  for (let i = 0; i < rate * (q.softPauseMultiplier + 1); i++) {
    const res = limiter.checkInput('click');
    if (res.throttleMs > 0) { throttled = res; break; }
  }
  assert.ok(throttled, 'should throttle after multiplier threshold');
  assert.ok(throttled.throttleMs > 0 && throttled.throttleMs <= q.inputRateWindowMs);
  assert.ok(throttled.limits.some((l) => l.action === 'throttled'));
  // 窗口滑过后恢复
  fakeNow += q.inputRateWindowMs + 1;
  const after = limiter.checkInput('click');
  assert.equal(after.throttleMs, 0);
  assert.equal(limiter.status().recentInputs, 1);
});

suite.test('checkInput：unlimited 不限速不告警', () => {
  const limiter = createSoftLimiter({ quota: resolveQuota({ name: 'unlimited', env: {} }) });
  for (let i = 0; i < 500; i++) {
    const res = limiter.checkInput('click');
    assert.equal(res.throttleMs, 0);
    assert.equal(res.limits.length, 0);
  }
});

suite.test('checkTakeover：超过软阈值告警，超过 3× 软暂停并可通过 resumeSoftPause 恢复', () => {
  let fakeNow = 1_000_000;
  const q = resolveQuota({ name: 'standard', env: {} });
  const limiter = createSoftLimiter({ quota: q, now: () => fakeNow });
  limiter.beginTakeover();
  fakeNow += q.takeoverMs + 1;
  limiter.beginTakeover(); // 模拟连续操作：刷新 lastInputAt，避免被判为空闲重置
  let limits = limiter.checkTakeover();
  assert.equal(limits.length, 1);
  assert.equal(limits[0].action, 'warn');
  assert.equal(limiter.isSoftPaused(), false);
  fakeNow += q.takeoverMs * (q.softPauseMultiplier - 1) + 2;
  limiter.beginTakeover();
  limits = limiter.checkTakeover();
  assert.ok(limits.some((l) => l.action === 'softPaused'));
  assert.equal(limiter.isSoftPaused(), true);
  fakeNow += 3 * 60_000;
  assert.equal(limiter.isSoftPaused(), true, 'within default 15-minute pause window');
  const info = limiter.pauseInfo();
  assert.equal(info.paused, true);
  assert.equal(info.reason, 'takeoverMs');
  assert.ok(info.pausedUntil > fakeNow);
  limiter.resumeSoftPause();
  assert.equal(limiter.isSoftPaused(), false);
  assert.equal(limiter.pauseInfo().pausedUntil, null);
  // 恢复后计时重置
  fakeNow += 60_000;
  assert.equal(limiter.checkTakeover().length, 0);
});

suite.test('软暂停到期自动解除', () => {
  let fakeNow = 5_000_000;
  const q = resolveQuota({ name: 'standard', env: {} });
  const limiter = createSoftLimiter({ quota: q, now: () => fakeNow });
  limiter.beginTakeover();
  fakeNow += q.takeoverMs * q.softPauseMultiplier + 1;
  limiter.beginTakeover(); // 保持活跃，不触发空闲重置
  limiter.checkTakeover();
  assert.equal(limiter.isSoftPaused(), true);
  fakeNow += 16 * 60_000;
  assert.equal(limiter.isSoftPaused(), false);
  assert.equal(limiter.pauseInfo().reason, null);
  // 到期后接管起点被清空，下一次 checkTakeover 不会立刻再次暂停
  const after = limiter.checkTakeover();
  assert.equal(after.length, 0);
  assert.equal(limiter.isSoftPaused(), false);
});

suite.test('endTakeoverIfIdle 空闲后清除接管起点，活跃时不误清', () => {
  let fakeNow = 50_000;
  const limiter = createSoftLimiter({ quota: resolveQuota({ name: 'relaxed', env: {} }), now: () => fakeNow });
  limiter.beginTakeover();
  assert.equal(typeof limiter.pauseInfo().takeoverStartedAt, 'number');
  assert.equal(limiter.endTakeoverIfIdle(), false);
  fakeNow += 3 * 60_000;
  assert.equal(limiter.endTakeoverIfIdle(), true);
  assert.equal(limiter.pauseInfo().takeoverStartedAt, null);
});

suite.test('batchBudget：standard 整形步数与墙钟', () => {
  const limiter = createSoftLimiter({ quota: resolveQuota({ name: 'standard', env: {} }) });
  const std = QUOTA_PROFILES.standard;
  const b = limiter.batchBudget({ maxSteps: 500, timeoutMs: 600000 });
  assert.equal(b.maxSteps, std.batchSteps);
  assert.equal(b.warnSteps, std.batchStepsWarn);
  assert.equal(b.wallMs, std.batchWallMs);
  assert.equal(b.softLimitEntries.length, 1);
  assert.equal(b.softLimitEntries[0].kind, 'batchSteps');
  assert.equal(b.softLimitEntries[0].action, 'clamped');
  const small = limiter.batchBudget({ maxSteps: 10, timeoutMs: 5000 });
  assert.equal(small.maxSteps, std.batchSteps);
  assert.equal(small.wallMs, 5000);
  assert.equal(small.softLimitEntries.length, 0);
});

suite.test('batchBudget：unlimited 保留请求值并上限钳到 500/3600000', () => {
  const limiter = createSoftLimiter({ quota: resolveQuota({ name: 'unlimited', env: {} }) });
  assert.deepEqual(limiter.batchBudget({}), { maxSteps: 500, warnSteps: null, wallMs: 600000, softLimitEntries: [] });
  assert.equal(limiter.batchBudget({ maxSteps: 80, timeoutMs: 5000 }).maxSteps, 80);
  const extreme = limiter.batchBudget({ maxSteps: 999, timeoutMs: 9_999_999 });
  assert.equal(extreme.maxSteps, 999);
  assert.equal(extreme.wallMs, 3_600_000);
});

suite.test('observationLimits：standard 钳制 maxBytes/maxNodes/maxDepth/timeout/maxWidth 并记录', () => {
  const limiter = createSoftLimiter({ quota: resolveQuota({ name: 'standard', env: {} }) });
  const std = QUOTA_PROFILES.standard;
  const r = limiter.observationLimits({ maxBytes: 500000, maxNodes: 30000, maxDepth: 60, treeTimeoutMs: 60000, maxWidth: 7680 }, 'snapshot');
  assert.equal(r.maxBytes, std.maxBytes);
  assert.equal(r.maxNodes, std.maxNodes);
  assert.equal(r.maxDepth, std.maxDepth);
  assert.equal(r.treeTimeoutMs, std.treeTimeoutMs);
  assert.equal(r.maxWidth, std.screenshotWidth);
  assert.equal(r.softLimitEntries.length, 5);
  assert.ok(r.softLimitEntries.every((e) => e.action === 'clamped' && e.kind !== undefined));
  assert.ok(r.softLimitEntries.some((e) => /snapshot\.maxNodes/.test(e.advice)));
});

suite.test('observationLimits：参数小于软上限时保留原值不告警', () => {
  const limiter = createSoftLimiter({ quota: resolveQuota({ name: 'standard', env: {} }) });
  const r = limiter.observationLimits({ maxBytes: 1000, maxNodes: 50, maxDepth: 3, treeTimeoutMs: 2000, maxWidth: 800 }, 'snapshot');
  assert.equal(r.maxBytes, 1000);
  assert.equal(r.maxNodes, 50);
  assert.equal(r.maxDepth, 3);
  assert.equal(r.treeTimeoutMs, 2000);
  assert.equal(r.maxWidth, 800);
  assert.equal(r.softLimitEntries.length, 0);
});

suite.test('observationLimits：unlimited 宽度为 0 不钳制，未传值返回 null/请求值', () => {
  const limiter = createSoftLimiter({ quota: resolveQuota({ name: 'unlimited', env: {} }) });
  const r = limiter.observationLimits({ maxWidth: 5000 }, 'screenshot');
  assert.equal(r.maxWidth, 5000);
  assert.equal(r.softLimitEntries.length, 0);
  const r2 = limiter.observationLimits({}, 'screenshot');
  assert.equal(r2.maxWidth, null);
  assert.equal(r2.maxNodes, QUOTA_PROFILES.unlimited.maxNodes);
});

suite.test('retentionMs 区分 shots 与 spill', () => {
  const q = resolveQuota({ name: 'standard', env: {}, overrides: { retentionMs: 111, spillRetentionMs: 222 } });
  const limiter = createSoftLimiter({ quota: q });
  assert.equal(limiter.retentionMs('shots'), 111);
  assert.equal(limiter.retentionMs('spill'), 222);
  assert.equal(limiter.retentionMs('unknown'), 111);
});

suite.test('setQuota 动态切换档位并记录 external soft limit', () => {
  let fakeNow = 100;
  const limiter = createSoftLimiter({ quota: resolveQuota({ name: 'standard', env: {} }), now: () => fakeNow });
  limiter.setQuota(resolveQuota({ name: 'relaxed', env: {} }));
  assert.equal(limiter.status().profile, 'relaxed');
  assert.equal(limiter.batchBudget({}).maxSteps, QUOTA_PROFILES.relaxed.batchSteps);
  const ext = limiter.recordExternalSoftLimit({ kind: 'custom', action: 'warn', used: 1, limit: 0 });
  assert.equal(ext.profile, 'relaxed');
  assert.equal(ext.at, 100);
  assert.equal(limiter.status().softLimitEvents, 1);
});

suite.test('summarizeSoftLimits 合并同 kind+limit，保留最大 used 与顺序', () => {
  assert.equal(summarizeSoftLimits([]), null);
  assert.equal(summarizeSoftLimits(null), null);
  const summary = summarizeSoftLimits([
    { kind: 'maxNodes', used: 5000, limit: 1000, action: 'clamped', advice: 'a' },
    { kind: 'maxBytes', used: 90000, limit: 65536, action: 'clamped', advice: 'b' },
    { kind: 'maxNodes', used: 9000, limit: 1000, action: 'clamped', advice: 'c' },
    null,
  ]);
  assert.equal(summary.length, 2);
  assert.equal(summary[0].kind, 'maxNodes');
  assert.equal(summary[0].used, 9000);
  assert.equal(summary[1].kind, 'maxBytes');
  assert.equal(summary[1].used, 90000);
});

suite.test('describeQuotaProfiles 返回三档描述', () => {
  const desc = describeQuotaProfiles();
  assert.deepEqual(Object.keys(desc).sort(), ['relaxed', 'standard', 'unlimited']);
  assert.ok(desc.standard.label && desc.unlimited.batchSteps === null);
});

suite.test('收尾清理', () => {
  cleanupTempDir(tempDir);
  resetDataRootCache();
});

runSuiteMain(suite);