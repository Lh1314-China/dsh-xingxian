// 星弦浏览器扩展 0.1.2/0.1.3 能力测试：演示录制、输入写围栏、红色 REC 徽标、静态辅助原语、个人浏览器回放确认闸门
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createSuite, runSuiteMain, ROOT } from './helpers.mjs';
import { DemoRecordingController, RECORDING_INPUT_BLOCKED, RECORD_ACCESS_ALLOW, RECORDING_AI_ALLOWED_COMMANDS, summarizeDemoStatus, isSensitiveField } from '../extension/src/demo.mjs';
import {
  ensureWorkflowCapable, buildPersonalReplayBinding, evaluatePersonalReplayConfirmation, canonicalBindingString,
  validateExtensionWorkflow, materializeReplaySteps, assertDocumentVersion, EXTENSION_WORKFLOW_UPDATE_REQUIRED, MIN_WORKFLOW_EXTENSION_VERSION,
} from '../extension/src/workflow-ext.mjs';
import {
  computeExtensionWorkflowDigest, prepareHostExtensionReplayBinding, signReplayApproval, verifyHostExtensionReplay, hostExtensionWorkflowStatus,
} from '../mcp/workflow/extension-replay.mjs';
import { validateExtensionDir } from '../mcp/browser/extension.mjs';

const suite = createSuite('extension-demo');
const DIGEST = 'a'.repeat(64);

function makeClock(start = 1_000_000) {
  let t = start;
  return { now: () => t, advance: (ms) => { t += ms; }, set: (v) => { t = v; } };
}

function makeController() {
  const clock = makeClock();
  const events = [];
  const ctl = new DemoRecordingController({ now: clock.now, onChange: (e) => events.push(e) });
  return { ctl, clock, events };
}

function recordConsentAndStart(ctl, url = 'https://example.com/demo', tabId = 7) {
  const allow = ctl.allowRecordAccess(tabId, url, { source: 'extension-ui' });
  assert.equal(allow.ok, true, JSON.stringify(allow));
  const started = ctl.start({ tabId, url, title: 'Demo Page' });
  assert.equal(started.ok, true, JSON.stringify(started));
  return started;
}

suite.test('演示录制独立授权：单标签 record-access-allow，非 http(s) 拒绝且不建立普通授权', () => {
  const { ctl } = makeController();
  assert.equal(ctl.allowRecordAccess(0, 'https://example.com').ok, false);
  assert.equal(ctl.allowRecordAccess(7, 'chrome://settings').code, 'EXT_UNSUPPORTED_SCHEME');
  assert.equal(ctl.allowRecordAccess(7, 'file:///C:/a.html').ok, false);
  assert.equal(ctl.allowRecordAccess(7, 'not a url').code, 'EXT_INVALID_URL');
  const allow = ctl.allowRecordAccess(7, 'https://example.com/path?q=1', { source: 'extension-ui' });
  assert.equal(allow.ok, true);
  assert.equal(allow.consent.kind, RECORD_ACCESS_ALLOW);
  assert.equal(allow.consent.origin, 'https://example.com');
  assert.equal(allow.consent.tabId, 7);
  // 授权记录里不包含 debugger/普通站点 grant 结构
  assert.equal('grants' in ctl, false);
  assert.equal('policy' in ctl, false);
  // 未授权标签不能启动
  const noConsent = ctl.start({ tabId: 8, url: 'https://example.com', title: 'x' });
  assert.equal(noConsent.ok, false);
  assert.equal(noConsent.code, 'EXT_RECORD_NOT_AUTHORIZED');
  // 同意后跨源校验失败
  const wrongOrigin = ctl.start({ tabId: 7, url: 'https://other.example.net/', title: 'x' });
  assert.equal(wrongOrigin.ok, false);
  assert.equal(wrongOrigin.code, 'EXT_ORIGIN_CHANGED');
  // 同源路径变化仍有效
  assert.equal(ctl.hasValidConsent(7, 'https://example.com/another').ok, true);
  assert.equal(ctl.listConsents().length, 1);
  assert.equal(ctl.revokeRecordAccess(7, 'test').removed, true);
  assert.equal(ctl.listConsents().length, 0);
});

suite.test('演示录制开始/事件：中性 field_N、敏感字段人工停步、不落原始输入值、跨域/跨标签跳过', () => {
  const { ctl, clock } = makeController();
  const started = recordConsentAndStart(ctl, 'https://example.com/form', 7);
  assert.equal(started.hardCapMs, 15 * 60 * 1000);
  assert.equal(ctl.isRecording(7), true);
  assert.equal(ctl.isRecording(8), false);
  assert.equal(ctl.isExemptFromIdle(7), true, '录制标签豁免 60 秒空闲断连');
  assert.equal(ctl.isExemptFromIdle(8), false);

  clock.advance(10);
  const r1 = ctl.recordEvent({ type: 'click', selector: '#submit', tag: 'button', textPreview: '提交订单', documentVersion: 'doc-1' }, { tabId: 7, url: 'https://example.com/form' });
  assert.equal(r1.ok, true, JSON.stringify(r1));
  clock.advance(10);
  const r2 = ctl.recordEvent({ type: 'input', selector: '#name', tag: 'input', inputType: 'text', name: 'displayName', label: '昵称', valueLength: 3, value: '维护者' }, { tabId: 7, url: 'https://example.com/form' });
  assert.equal(r2.ok, true);
  assert.equal(r2.fieldKey, 'field_1');
  clock.advance(10);
  const r3 = ctl.recordEvent({ type: 'input', selector: '#password', tag: 'input', inputType: 'password', name: 'password', label: '密码', valueLength: 12, value: 'super-secret' }, { tabId: 7, url: 'https://example.com/form' });
  assert.equal(r3.ok, true);
  assert.equal(r3.fieldKey, 'field_2');
  clock.advance(10);
  const r4 = ctl.recordEvent({ type: 'input', selector: '#otp', tag: 'input', inputType: 'text', name: 'verificationCode', label: '验证码', valueLength: 6 }, { tabId: 7, url: 'https://example.com/form' });
  assert.equal(r4.ok, true);
  assert.equal(r4.fieldKey, 'field_3');
  clock.advance(10);
  const r5 = ctl.recordEvent({ type: 'change', selector: '#city', tag: 'select', inputType: 'select-one', name: 'city', valueLength: 3, value: '示例市' }, { tabId: 7, url: 'https://example.com/form' });
  assert.equal(r5.ok, true);
  assert.equal(r5.fieldKey, 'field_4');
  clock.advance(10);
  const r6 = ctl.recordEvent({ type: 'input', selector: '#city', tag: 'select', inputType: 'select-one', name: 'city', valueLength: 2 }, { tabId: 7, url: 'https://example.com/form' });
  assert.equal(r6.fieldKey, 'field_4', '同一 selector 复用中性字段键');

  // 跨标签、跨源、任意脚本字段一律跳过
  assert.equal(ctl.recordEvent({ type: 'click', selector: '#x' }, { tabId: 8, url: 'https://example.com/form' }).ok, false);
  assert.equal(ctl.recordEvent({ type: 'click', selector: '#x' }, { tabId: 7, url: 'https://evil.example.net/form' }).ok, false);
  assert.equal(ctl.recordEvent({ type: 'click', selector: '#x', script: 'alert(1)' }, { tabId: 7, url: 'https://example.com/form' }).ok, false);
  assert.equal(ctl.recordEvent({ type: 'input', selector: '#x', valueLength: 1 }, {}).skipped, true, '缺少 tabId 过滤时跨标签事件默认跳过');
  const crossNav = ctl.recordEvent({ type: 'navigate', selector: 'html', url: 'https://evil.example.net/' }, { tabId: 7, url: 'https://example.com/form' });
  assert.equal(crossNav.ok, false);
  clock.advance(10);
  const sameNav = ctl.recordEvent({ type: 'navigate', selector: 'html', url: 'https://example.com/next' }, { tabId: 7, url: 'https://example.com/form' });
  assert.equal(sameNav.ok, true);

  const st = ctl.status();
  assert.equal(st.active, true);
  assert.equal(st.events, 7);
  assert.equal(st.exemptFromIdleDetach, true);
  assert.equal(st.documentVersion, 'doc-1');
});

suite.test('演示录制工作流草稿：参数中性键、敏感人工停步、零动态 JS、无原始值字段', () => {
  const { ctl, clock } = makeController();
  recordConsentAndStart(ctl, 'https://example.com/form', 7);
  const feed = (ev) => { clock.advance(10); const r = ctl.recordEvent(ev, { tabId: 7, url: 'https://example.com/form' }); assert.equal(r.ok, true, JSON.stringify(r)); };
  feed({ type: 'input', selector: '#email', tag: 'input', inputType: 'email', name: 'email', label: '邮箱', valueLength: 10, value: 'a@b.com', documentVersion: 'v1' });
  feed({ type: 'click', selector: '#next', tag: 'button', textPreview: '下一步', documentVersion: 'v1' });
  feed({ type: 'input', selector: '#password', tag: 'input', inputType: 'password', name: 'password', valueLength: 8, value: 'secret!!', documentVersion: 'v1' });
  feed({ type: 'key', selector: '#search', key: 'Enter', modifiers: ['ctrl'], documentVersion: 'v1' });
  const stopped = ctl.stop({ save: true, reason: 'manual' });
  assert.equal(stopped.ok, true);
  assert.equal(stopped.consentRevoked, false);
  assert.equal(stopped.count, 4);
  const wf = stopped.workflow;
  assert.equal(wf.kind, 'xingxian-extension-demo-workflow');
  assert.equal(wf.zeroDynamicJs, true);
  assert.equal(wf.origin, 'https://example.com');
  assert.equal(wf.steps.length, 4);
  assert.equal(wf.steps[0].fieldKey, 'field_1');
  assert.equal(wf.steps[0].parameter, '{{field_1}}');
  assert.equal(wf.steps[0].manualBarrier, true, 'email 属于敏感字段');
  assert.equal(wf.steps[2].manualBarrier, true, 'password 属于敏感字段');
  assert.equal(wf.manualBarrierRequired, true);
  assert.equal(wf.params.length, 2);
  assert.ok(wf.params.every((p) => p.key.startsWith('field_') && p.manualBarrier === true));
  const serialized = JSON.stringify(wf);
  for (const forbidden of ['a@b.com', 'secret!!', 'super-secret']) assert.equal(serialized.includes(forbidden), false, '不得泄露原始输入值');
  for (const step of wf.steps) {
    assert.equal('script' in step, false);
    assert.equal('expression' in step, false);
    assert.equal('code' in step, false);
  }
  assert.equal(ctl.list().length, 1);
  const saved = ctl.get(wf.recordingId);
  assert.equal(saved.kind, 'demo');
  assert.equal(saved.workflow.steps.length, 4);
  assert.equal(ctl.remove(saved.id), true);
  assert.equal(ctl.get(saved.id), null);
});

suite.test('演示录制写围栏：RECORDING_INPUT_BLOCKED 正向白名单，拦截 AI 命令并暴露于 status', () => {
  const { ctl } = makeController();
  assert.equal(ctl.checkAiCommand('cdp').blocked, false, '未录制时不拦截');
  recordConsentAndStart(ctl, 'https://example.com/form', 7);
  for (const cmd of ['attach', 'cdp', 'action', 'read_text', 'click', 'type_text', 'navigate', 'recording_replay', 'workflow_replay_execute', 'recording_start']) {
    const f = ctl.checkAiCommand(cmd);
    assert.equal(f.blocked, true, cmd);
    assert.equal(f.code, RECORDING_INPUT_BLOCKED);
    assert.equal(f.tabId, 7);
  }
  for (const cmd of ['ping', 'status', 'list_tabs', 'recording_demo_status', 'recording_demo_stop', 'recording_demo_workflow']) {
    assert.equal(ctl.checkAiCommand(cmd).blocked, false, cmd);
  }
  assert.ok(RECORDING_AI_ALLOWED_COMMANDS.includes('recording_demo_stop'));
  assert.equal(ctl.checkWriteFence(7, { source: 'ai' }).blocked, true);
  assert.equal(ctl.checkWriteFence(7, { source: 'native' }).blocked, true);
  assert.equal(ctl.checkWriteFence(8, { source: 'ai' }).blocked, false, '其他标签页不受影响');
  assert.equal(ctl.checkWriteFence(null, { source: 'ai' }).blocked, true, '全局命令同样受围栏');
  assert.equal(ctl.checkWriteFence(7, { source: 'extension-ui' }).blocked, false, 'UI 停止按钮不被拦截');
  const summary = summarizeDemoStatus(ctl);
  assert.equal(summary.active, true);
  assert.equal(summary.writeFence.code, RECORDING_INPUT_BLOCKED);
  assert.equal(summary.writeFence.mode, 'positive-allowlist');
  assert.deepEqual(summary.consentTabs.map((c) => c.tabId), [7]);
});

suite.test('演示录制 teardown stop-first：先撤权再停录，onChange 顺序可验证，文档落盘', () => {
  const { ctl, events } = makeController();
  recordConsentAndStart(ctl, 'https://example.com/form', 7);
  ctl.recordEvent({ type: 'click', selector: '#ok', tag: 'button' }, { tabId: 7, url: 'https://example.com/form' });
  const r = ctl.teardown(7, 'origin-changed');
  assert.equal(r.ok, true);
  assert.equal(r.consentRevoked, true);
  assert.equal(r.stopped, true);
  assert.equal(ctl.getConsent(7), null);
  assert.equal(ctl.status().active, false);
  assert.ok(events.some((e) => e.revokeReason === 'teardown:origin-changed'), JSON.stringify(events));
  const idxRevoked = events.findIndex((e) => e.reason === 'consent-revoked');
  const idxStopped = events.findIndex((e) => e.reason === 'stopped');
  assert.ok(idxRevoked >= 0 && idxStopped > idxRevoked, `expected consent-revoked before stopped: ${JSON.stringify(events.map((e) => e.reason))}`);
  assert.equal(ctl.get(r.recording.id).stopReason, 'origin-changed');
  // 无活动的 consent-only teardown 也撤权
  ctl.allowRecordAccess(9, 'https://example.org');
  const r2 = ctl.teardown(9, 'tab-removed');
  assert.equal(r2.consentRevoked, true);
  assert.equal(r2.stopped, false);
  assert.equal(ctl.listConsents().length, 0);
});

suite.test('演示录制硬上限 15 分钟：录制标签豁免 60s 空闲但不能越过硬上限；限制事件/频率/时长', () => {
  const { ctl, clock } = makeController();
  recordConsentAndStart(ctl, 'https://example.com/form', 7);
  clock.advance(14 * 60 * 1000);
  assert.equal(ctl.checkHardLimit().stopped, false);
  assert.equal(ctl.isExemptFromIdle(7), true, '超过 60s 仍豁免空闲断连');
  clock.advance(60 * 1000 + 1);
  const cap = ctl.checkHardLimit();
  assert.equal(cap.stopped, true);
  assert.equal(cap.recording.stopReason, 'hard-cap');
  assert.equal(ctl.getConsent(7), null, '硬上限触发时同时撤权');
  assert.equal(ctl.status().active, false);

  // maxEvents 截断
  const { ctl: c2, clock: k2 } = makeController();
  const ctlLim = new DemoRecordingController({ now: k2.now, limits: { maxEvents: 50 } });
  ctlLim.allowRecordAccess(3, 'https://example.com/', { source: 'extension-ui' });
  ctlLim.start({ tabId: 3, url: 'https://example.com/', title: 't' });
  assert.equal(ctlLim.limits.maxEvents, 50);
  for (let i = 0; i < 55; i++) { k2.advance(30); ctlLim.recordEvent({ type: 'click', selector: `#b${i}`, documentVersion: 'v' }, { tabId: 3, url: 'https://example.com/' }); }
  assert.equal(ctlLim.status().events, 50);
  assert.equal(ctlLim.status().truncated, true);
  assert.equal(ctlLim.status().truncatedReason, 'max-events');

  // minIntervalMs 与每秒命令上限
  k2.advance(100);
  const fast = ctlLim.recordEvent({ type: 'click', selector: '#fast' }, { tabId: 3, url: 'https://example.com/' });
  assert.equal(fast.ok, false);
  assert.equal(fast.reason, 'max events reached');
  const intervalCtl = new DemoRecordingController({ now: k2.now, limits: { minIntervalMs: 5 } });
  intervalCtl.allowRecordAccess(6, 'https://example.com/', { source: 'extension-ui' });
  intervalCtl.start({ tabId: 6, url: 'https://example.com/', title: 'i' });
  assert.equal(intervalCtl.recordEvent({ type: 'click', selector: '#one' }, { tabId: 6, url: 'https://example.com/' }).ok, true);
  k2.advance(1);
  const fast2 = intervalCtl.recordEvent({ type: 'click', selector: '#two' }, { tabId: 6, url: 'https://example.com/' });
  assert.equal(fast2.ok, false);
  assert.equal(fast2.reason, 'rate-limited-min-interval');
  const rateLimited = new DemoRecordingController({ now: k2.now, limits: { maxCommandsPerSecond: 2, minIntervalMs: 0 } });
  rateLimited.allowRecordAccess(4, 'https://example.com/', { source: 'extension-ui' });
  rateLimited.start({ tabId: 4, url: 'https://example.com/', title: 'r' });
  assert.equal(rateLimited.recordEvent({ type: 'click', selector: '#a' }, { tabId: 4, url: 'https://example.com/' }).ok, true);
  k2.advance(10);
  assert.equal(rateLimited.recordEvent({ type: 'click', selector: '#b' }, { tabId: 4, url: 'https://example.com/' }).ok, true);
  k2.advance(10);
  const third = rateLimited.recordEvent({ type: 'click', selector: '#c' }, { tabId: 4, url: 'https://example.com/' });
  assert.equal(third.ok, false);
  assert.equal(third.reason, 'max commands per second reached');

  // 时长上限：用较小时长验证事件拒绝 + checkHardLimit
  const shortCtl = new DemoRecordingController({ now: k2.now, limits: { maxDurationMs: 1000, hardCapMs: 1000 } });
  shortCtl.allowRecordAccess(5, 'https://example.com/', { source: 'extension-ui' });
  shortCtl.start({ tabId: 5, url: 'https://example.com/', title: 's' });
  k2.advance(1001);
  const late = shortCtl.recordEvent({ type: 'click', selector: '#late' }, { tabId: 5, url: 'https://example.com/' });
  assert.equal(late.ok, false);
  assert.equal(late.code, 'EXT_RECORDING_LIMIT');
});

suite.test('敏感字段分类与事件校验边界', () => {
  for (const meta of [{ inputType: 'password' }, { inputType: 'email' }, { inputType: 'tel' }, { name: 'api_key' }, { autocomplete: 'cc-number' }, { label: '银行卡号' }, { placeholder: '验证码' }, { ariaLabel: '身份证' }]) {
    assert.equal(isSensitiveField(meta), true, JSON.stringify(meta));
  }
  for (const meta of [{ inputType: 'text', name: 'displayName', label: '昵称' }, { inputType: 'search', placeholder: '搜索' }, { inputType: 'text', name: 'city' }]) {
    assert.equal(isSensitiveField(meta), false, JSON.stringify(meta));
  }
  const { ctl, clock } = makeController();
  recordConsentAndStart(ctl, 'https://example.com/', 7);
  clock.advance(10);
  assert.equal(ctl.recordEvent({ type: 'eval', selector: '#x' }, { tabId: 7, url: 'https://example.com/' }).ok, false);
  assert.equal(ctl.recordEvent({ type: 'click', selector: '' }, { tabId: 7, url: 'https://example.com/' }).ok, false);
  assert.equal(ctl.recordEvent({ type: 'click', selector: 'x'.repeat(600) }, { tabId: 7, url: 'https://example.com/' }).ok, false);
  assert.equal(ctl.recordEvent({ type: 'click', selector: '#ok', expression: '1+1' }, { tabId: 7, url: 'https://example.com/' }).ok, false);
  // 极端 selector 长度限制截断到 500 内则合法（但这里原长 501 直接拒）
  clock.advance(10);
  const longOk = ctl.recordEvent({ type: 'click', selector: 'y'.repeat(500) }, { tabId: 7, url: 'https://example.com/' });
  assert.equal(longOk.ok, true);
});

suite.test('扩展版本门与个人浏览器回放绑定/不可跳过确认（扩展纯函数）', () => {
  assert.equal(MIN_WORKFLOW_EXTENSION_VERSION, '0.1.2');
  const tooOld = ensureWorkflowCapable('0.1.1');
  assert.equal(tooOld.ok, false);
  assert.equal(tooOld.code, EXTENSION_WORKFLOW_UPDATE_REQUIRED);
  assert.match(tooOld.message, /0\.1\.2\+/);
  assert.equal(ensureWorkflowCapable('0.1.0').code, EXTENSION_WORKFLOW_UPDATE_REQUIRED);
  assert.equal(ensureWorkflowCapable('garbage').code, EXTENSION_WORKFLOW_UPDATE_REQUIRED);
  assert.equal(ensureWorkflowCapable('0.1.2').ok, true);
  assert.equal(ensureWorkflowCapable('0.2.0').ok, true);
  assert.equal(ensureWorkflowCapable('1.0.0').ok, true);

  const base = { personalReplay: true, browserSource: 'edge-extension', tabKey: '17', browserKey: 'browser-key-1', connectionId: 'conn-1', tabOrigin: 'https://example.com/login', digest: DIGEST };
  assert.equal(buildPersonalReplayBinding({ ...base, personalReplay: false }).code, 'WORKFLOW_REPLAY_CONFIRMATION_REQUIRED');
  for (const field of ['browserSource', 'tabKey', 'browserKey', 'connectionId', 'tabOrigin', 'digest']) {
    const r = buildPersonalReplayBinding({ ...base, [field]: '' });
    assert.equal(r.ok, false, field);
    assert.equal(r.code, 'WORKFLOW_REPLAY_BINDING_INVALID');
  }
  assert.equal(buildPersonalReplayBinding({ ...base, digest: 'xyz' }).ok, false);
  assert.equal(buildPersonalReplayBinding({ ...base, tabOrigin: 'file:///c:/x' }).ok, false);
  const built = buildPersonalReplayBinding(base);
  assert.equal(built.ok, true);
  assert.equal(built.binding.tabOrigin, 'https://example.com');
  assert.match(built.canonical, /personalReplay=true/);
  assert.ok(canonicalBindingString(built.binding).includes('digest=' + DIGEST));

  // 无确认/跳过/零风险字段缺失都拒绝
  assert.equal(evaluatePersonalReplayConfirmation({ binding: built.binding, approval: null }).code, 'WORKFLOW_REPLAY_CONFIRMATION_REQUIRED');
  const flatApproval = { ...built.binding, confirmed: true, zeroRisk: true, nonSkippable: true, confirmedAt: Date.now(), confirmedBy: 'user', confirmationDigest: 'sig' };
  assert.equal(evaluatePersonalReplayConfirmation({ binding: built.binding, approval: { ...flatApproval, confirmed: false } }).code, 'WORKFLOW_REPLAY_CONFIRMATION_REQUIRED');
  assert.equal(evaluatePersonalReplayConfirmation({ binding: built.binding, approval: { ...flatApproval, skip: true } }).code, 'WORKFLOW_REPLAY_CONFIRMATION_REQUIRED');
  assert.equal(evaluatePersonalReplayConfirmation({ binding: built.binding, approval: { ...flatApproval, bypass: true } }).code, 'WORKFLOW_REPLAY_CONFIRMATION_REQUIRED');
  assert.equal(evaluatePersonalReplayConfirmation({ binding: built.binding, approval: { ...flatApproval, auto: true } }).code, 'WORKFLOW_REPLAY_CONFIRMATION_REQUIRED');
  assert.equal(evaluatePersonalReplayConfirmation({ binding: built.binding, approval: { ...flatApproval, nonSkippable: false } }).code, 'WORKFLOW_REPLAY_CONFIRMATION_REQUIRED');
  assert.equal(evaluatePersonalReplayConfirmation({ binding: built.binding, approval: { ...flatApproval, zeroRisk: false } }).code, 'WORKFLOW_REPLAY_CONFIRMATION_REQUIRED');
  assert.equal(evaluatePersonalReplayConfirmation({ binding: built.binding, approval: { ...flatApproval, confirmationDigest: '' } }).code, 'WORKFLOW_REPLAY_CONFIRMATION_REQUIRED');
  assert.equal(evaluatePersonalReplayConfirmation({ binding: built.binding, approval: { ...flatApproval, tabKey: '18' } }).code, 'WORKFLOW_REPLAY_BINDING_MISMATCH');
  assert.equal(evaluatePersonalReplayConfirmation({ binding: built.binding, approval: { ...flatApproval, connectionId: 'conn-2' } }).code, 'WORKFLOW_REPLAY_BINDING_MISMATCH');
  assert.equal(evaluatePersonalReplayConfirmation({ binding: built.binding, approval: { ...flatApproval, digest: 'b'.repeat(64) } }).code, 'WORKFLOW_REPLAY_BINDING_MISMATCH');
  const ok = evaluatePersonalReplayConfirmation({ binding: built.binding, approval: flatApproval });
  assert.equal(ok.ok, true);
  assert.equal(ok.nonSkippable, true);
});

suite.test('扩展工作流校验与回放参数：拒绝任意 JS、敏感人工停步、documentVersion TOCTOU', () => {
  const wf = {
    kind: 'xingxian-extension-demo-workflow', version: 1, origin: 'https://example.com',
    steps: [
      { op: 'input', selector: '#user', fieldKey: 'field_1', parameter: '{{field_1}}', manualBarrier: true, documentVersion: 'v1' },
      { op: 'click', selector: '#go', documentVersion: 'v1' },
      { op: 'select', selector: '#city', fieldKey: 'field_2', parameter: '{{field_2}}', manualBarrier: false, documentVersion: 'v1' },
      { op: 'navigate', url: 'https://example.com/next', sameOrigin: true, documentVersion: 'v1' },
    ],
    params: [
      { key: 'field_1', selector: '#user', sensitive: false, manualBarrier: true, inputType: 'text', valueLength: 4 },
      { key: 'field_2', selector: '#city', sensitive: false, manualBarrier: false, inputType: 'select-one', valueLength: 2 },
    ],
  };
  const valid = validateExtensionWorkflow(wf);
  assert.equal(valid.ok, true, JSON.stringify(valid));
  assert.equal(valid.manualBarrierRequired, true);
  assert.equal(validateExtensionWorkflow({ ...wf, steps: [{ op: 'click', selector: '#a', script: 'fetch()' }] }).code, 'EXT_WORKFLOW_ARBITRARY_JS_BLOCKED');
  assert.equal(validateExtensionWorkflow({ ...wf, steps: [{ op: 'click', selector: '#a', expression: '1' }] }).code, 'EXT_WORKFLOW_ARBITRARY_JS_BLOCKED');
  assert.equal(validateExtensionWorkflow({ ...wf, steps: [{ op: 'eval', selector: '#a' }] }).code, 'EXT_WORKFLOW_INVALID_STEP');
  assert.equal(validateExtensionWorkflow({ ...wf, steps: [] }).ok, false);
  assert.equal(validateExtensionWorkflow({ ...wf, origin: 'file:///x' }).ok, false);
  assert.equal(validateExtensionWorkflow({ ...wf, steps: [{ op: 'navigate', url: 'https://evil.test/', sameOrigin: false }] }).code, 'EXT_WORKFLOW_CROSS_ORIGIN');
  assert.equal(validateExtensionWorkflow({ ...wf, steps: [{ op: 'click', selector: 'x'.repeat(600) }] }).ok, false);

  const barrier = materializeReplaySteps(wf, { field_1: '维护者', field_2: '示例市' });
  assert.equal(barrier.ok, false);
  assert.equal(barrier.code, 'WORKFLOW_MANUAL_BARRIER');
  assert.equal(barrier.barrierFields[0].key, 'field_1');
  const missing = materializeReplaySteps(wf, { field_1: '维护者' }, { manualConfirmed: true });
  assert.equal(missing.ok, false);
  assert.equal(missing.code, 'EXT_WORKFLOW_PARAM_MISSING');
  const ok = materializeReplaySteps(wf, { field_1: '维护者', field_2: '示例市' }, { manualConfirmed: true });
  assert.equal(ok.ok, true);
  assert.equal(ok.steps[0].value, '维护者');
  assert.equal(ok.steps[0].parameter, undefined);
  assert.equal(ok.steps[2].value, '示例市');
  assert.equal(materializeReplaySteps(wf, { field_1: 'x'.repeat(2001), field_2: '示例市' }, { manualConfirmed: true }).code, 'EXT_WORKFLOW_INVALID_VALUE');

  const resolved = { documentVersion: 'doc-9', elementConnected: true };
  assert.equal(assertDocumentVersion(resolved, { documentVersion: 'doc-9' }).ok, true);
  assert.equal(assertDocumentVersion(resolved, { documentVersion: 'doc-10' }).code, 'WORKFLOW_DOCUMENT_CHANGED');
  assert.equal(assertDocumentVersion({ ...resolved, elementConnected: false }, { documentVersion: 'doc-9' }).code, 'WORKFLOW_DOCUMENT_CHANGED');
  assert.equal(assertDocumentVersion({ elementConnected: true }, { documentVersion: 'doc-9' }).code, 'WORKFLOW_DOCUMENT_CHANGED');
});

suite.test('宿主个人浏览器回放闸门：HMAC 签名校验、零风险仍须确认、绑定字段变更/过期拒绝、旧扩展明确要求更新', () => {
  const secret = 'test-approval-secret-0123456789';
  const wf = {
    kind: 'xingxian-extension-demo-workflow', version: 1, origin: 'https://example.com',
    steps: [{ op: 'click', selector: '#simple', documentVersion: 'v1' }], params: [],
  };
  const bindingInput = { personalReplay: true, browserSource: 'edge-extension', tabKey: '42', browserKey: 'bk-42', connectionId: 'conn-42', tabOrigin: 'https://example.com' };
  const status = hostExtensionWorkflowStatus('0.2.0');
  assert.equal(status.ok, true);
  assert.equal(status.capable, true);
  assert.equal(status.personalReplayGate.nonSkippable, true);
  assert.equal(status.personalReplayGate.zeroRiskStillRequiresConfirmation, true);
  assert.deepEqual(status.personalReplayGate.bindingFields, ['personalReplay', 'browserSource', 'tabKey', 'browserKey', 'connectionId', 'tabOrigin', 'digest']);
  assert.equal(hostExtensionWorkflowStatus('0.1.1').capable, false);
  assert.equal(hostExtensionWorkflowStatus('0.1.1').codeIfTooOld, EXTENSION_WORKFLOW_UPDATE_REQUIRED);

  const prep = prepareHostExtensionReplayBinding({ workflow: wf, binding: bindingInput, extensionVersion: '0.2.0' });
  assert.equal(prep.ok, true, JSON.stringify(prep));
  assert.equal(prep.requiresConfirmation, true);
  assert.equal(prep.nonSkippable, true);
  assert.equal(prep.zeroRiskStillRequiresConfirmation, true);
  assert.equal(prep.workflowDigest, computeExtensionWorkflowDigest(wf));
  assert.equal(prep.binding.digest, prep.workflowDigest);
  assert.equal(prepareHostExtensionReplayBinding({ workflow: wf, binding: bindingInput, extensionVersion: '0.1.1' }).code, EXTENSION_WORKFLOW_UPDATE_REQUIRED);
  assert.equal(prepareHostExtensionReplayBinding({ workflow: wf, binding: { ...bindingInput, tabOrigin: 'https://other.com' } }).code, 'WORKFLOW_REPLAY_BINDING_MISMATCH');

  // 零风险单步（或空风险）依然不能绕过确认
  const noApproval = verifyHostExtensionReplay({ workflow: wf, binding: bindingInput, approval: null, secret, extensionVersion: '0.2.0' });
  assert.equal(noApproval.ok, false);
  assert.equal(noApproval.code, 'WORKFLOW_REPLAY_CONFIRMATION_REQUIRED');
  const selfFake = { ...prep.binding, confirmed: true, zeroRisk: true, nonSkippable: true, confirmedAt: Date.now(), confirmedBy: 'user', confirmationDigest: 'f'.repeat(64) };
  assert.equal(verifyHostExtensionReplay({ workflow: wf, binding: bindingInput, approval: selfFake, secret, extensionVersion: '0.2.0' }).code, 'WORKFLOW_REPLAY_BINDING_MISMATCH');
  assert.equal(verifyHostExtensionReplay({ workflow: wf, binding: bindingInput, approval: selfFake, secret: null, extensionVersion: '0.2.0' }).code, 'WORKFLOW_REPLAY_CONFIRMATION_REQUIRED');

  const signed = signReplayApproval(secret, prep.binding, { confirmedBy: 'user' });
  assert.equal(signed.ok, true);
  const good = verifyHostExtensionReplay({ workflow: wf, binding: bindingInput, approval: signed.approval, secret, extensionVersion: '0.2.0' });
  assert.equal(good.ok, true, JSON.stringify(good));
  assert.equal(good.steps.length, 1);
  // P2-F1 测试缺口：HMAC 必须覆盖 confirmedAt / confirmedBy / confirmationNonce；只改任一字段都应签名不匹配。
  for (const patch of [
    { confirmationNonce: '0'.repeat(24) },
    { confirmedAt: signed.approval.confirmedAt + 1 },
    { confirmedBy: 'host-ui' },
  ]) {
    assert.equal(
      verifyHostExtensionReplay({ workflow: wf, binding: bindingInput, approval: { ...signed.approval, ...patch }, secret, extensionVersion: '0.2.0' }).code,
      'WORKFLOW_REPLAY_BINDING_MISMATCH',
      `tampering ${Object.keys(patch)[0]} must invalidate signature`,
    );
  }
  // 错误密钥/换绑定/换工作流/过期/非用户确认都拒绝
  assert.equal(verifyHostExtensionReplay({ workflow: wf, binding: bindingInput, approval: signed.approval, secret: 'another-secret-9999', extensionVersion: '0.2.0' }).code, 'WORKFLOW_REPLAY_BINDING_MISMATCH');
  assert.equal(verifyHostExtensionReplay({ workflow: wf, binding: { ...bindingInput, tabKey: '43' }, approval: signed.approval, secret, extensionVersion: '0.2.0' }).code, 'WORKFLOW_REPLAY_BINDING_MISMATCH');
  const wf2 = { ...wf, steps: [{ op: 'click', selector: '#different', documentVersion: 'v1' }] };
  assert.equal(verifyHostExtensionReplay({ workflow: wf2, binding: bindingInput, approval: signed.approval, secret, extensionVersion: '0.2.0' }).code, 'WORKFLOW_REPLAY_BINDING_MISMATCH');
  const oldSigned = signReplayApproval(secret, prep.binding, { confirmedAt: Date.now() - 11 * 60 * 1000 });
  assert.equal(verifyHostExtensionReplay({ workflow: wf, binding: bindingInput, approval: oldSigned.approval, secret, extensionVersion: '0.2.0' }).code, 'WORKFLOW_REPLAY_CONFIRMATION_REQUIRED');
  const botSigned = signReplayApproval(secret, prep.binding, { confirmedBy: 'model' });
  assert.equal(verifyHostExtensionReplay({ workflow: wf, binding: bindingInput, approval: botSigned.approval, secret, extensionVersion: '0.2.0' }).code, 'WORKFLOW_REPLAY_CONFIRMATION_REQUIRED');
  assert.equal(verifyHostExtensionReplay({ workflow: wf, binding: bindingInput, approval: { ...signed.approval, skip: true }, secret, extensionVersion: '0.2.0' }).code, 'WORKFLOW_REPLAY_CONFIRMATION_REQUIRED');
});

suite.test('扩展静态辅助与 UI 接线：原生管道零动态 JS、页面原语齐全、红色 REC 徽标/停止录制按钮/写围栏命令', () => {
  const v = validateExtensionDir(path.join(ROOT, 'extension'));
  assert.equal(v.ok, true, JSON.stringify(v.errors));
  const pageJs = fs.readFileSync(path.join(ROOT, 'extension', 'page', 'dsh-demo.js'), 'utf8');
  for (const api of ['recordStart', 'recordStop', 'workflowResolveSelector', 'InspectInput', 'InspectClick', 'documentVersion', '__xingxianWorkflow']) {
    assert.ok(pageJs.includes(api), `page helper missing ${api}`);
  }
  assert.ok(!/\beval\s*\(|new\s+Function\s*\(/.test(pageJs), 'page helper must not eval arbitrary JS');
  assert.ok(pageJs.includes('WORKFLOW_DOCUMENT_CHANGED'), 'page helper enforces documentVersion');
  assert.ok(pageJs.includes('valueLength') && !pageJs.includes('.value = el.value'), 'page helper must not upload raw input values');
  const bridgeJs = fs.readFileSync(path.join(ROOT, 'extension', 'page', 'dsh-demo-bridge.js'), 'utf8');
  assert.ok(bridgeJs.includes("kind: 'xx:demo'"));
  assert.ok(!/\beval\s*\(|new\s+Function\s*\(/.test(bridgeJs));
  const sw = fs.readFileSync(path.join(ROOT, 'extension', 'sw.js'), 'utf8');
  for (const needle of [
    "recording_demo_allow", "recording_demo_start", "recording_demo_stop", "recording_demo_status",
    "workflow_replay_plan", "workflow_replay_execute", "page/dsh-demo.js", "page/dsh-demo-bridge.js",
    "setBadgeText", "REC", "#d32f2f", "isExemptFromIdle", "checkHardLimit", "teardownDemoRecording",
    "origin-changed", "native-disconnected", "tab-removed", "RECORDING_INPUT_BLOCKED", "checkAiCommand", "checkWriteFence",
  ]) assert.ok(sw.includes(needle), `sw.js missing ${needle}`);
  // UI 只能通过 extension-ui 授权；native 侧不能自行 allow
  assert.ok(/context\.source !== 'extension-ui'[\s\S]{0,220}EXT_CONSENT_REQUIRED/.test(sw), 'native must not self-grant recording consent');
  const popupHtml = fs.readFileSync(path.join(ROOT, 'extension', 'popup', 'popup.html'), 'utf8');
  assert.ok(popupHtml.includes('停止录制'));
  assert.ok(popupHtml.includes('id="demo-rec-pill"') && popupHtml.includes('>REC<'));
  const popupJs = fs.readFileSync(path.join(ROOT, 'extension', 'popup', 'popup.js'), 'utf8');
  assert.ok(popupJs.includes("bind('btn-demo-start', 'demo_record_allow_start')"));
  assert.ok(popupJs.includes("bind('btn-demo-stop', 'demo_record_stop')"));
  const popupCss = fs.readFileSync(path.join(ROOT, 'extension', 'popup', 'popup.css'), 'utf8');
  assert.ok(popupCss.includes('.pill.rec') && popupCss.includes('#d32f2f'));
  // 0.1.3 对齐：版本检查在 manifest/protocol 为 0.2.0，且带更新检查 UI/接口
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'extension', 'manifest.json'), 'utf8'));
  assert.equal(manifest.version, '0.2.0');
  const protocol = fs.readFileSync(path.join(ROOT, 'extension', 'src', 'protocol.mjs'), 'utf8');
  assert.ok(protocol.includes("EXTENSION_VERSION = '0.2.0'"));
  const swHasUpdate = sw.includes('check_update') && sw.includes('update_status') && sw.includes('reload_extension');
  assert.equal(swHasUpdate, true);
});

runSuiteMain(suite);