// 星弦 · 第三轮广度功能测试（真实模块逻辑 + 可注入外部依赖；不触碰外部网络/系统设置）
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createSuite, runSuiteMain, createTempDataDir, cleanupTempDir, ROOT } from './helpers.mjs';
import { paths } from '../mcp/paths.mjs';
import { RecordingStore, RecorderManager, parameterizeTimeline, sanitizeRecordedArgs, validateTimeline, RECORDING_LIMITS } from '../mcp/recording.mjs';
import { ExperienceStore, sanitizeExperienceText, tokenizeExperience } from '../mcp/experience.mjs';
import { normalizeHostname, publicSuffix, registrableDomain, sameSite, domainMatchesWhitelist } from '../mcp/browser/psl.mjs';
import { ExtensionManager, buildManifest, validateExtensionDir } from '../mcp/browser/extension.mjs';
import { LoginProfileStore } from '../mcp/browser/login-profiles.mjs';
import { flattenFrameTree, findFrame, getFrameTreeViaCdp } from '../mcp/browser/frames.mjs';
import { BidiClient, parseBidiEndpoint } from '../mcp/browser/bidi-client.mjs';
import { OverlayManager, clampPercent, OVERLAY_SCRIPT } from '../mcp/overlay.mjs';
import { UpdateChecker, compareSemver, parseSemver } from '../mcp/update-check.mjs';
import { analyzeScreenshotQuality, imageStatsFromRgba, visionCheck, buildProblemReport, checkPs1Syntax, findBrowserCandidates } from '../mcp/diagnostics.mjs';
import { VmBackendManager } from '../mcp/backends/vm.mjs';
import { SessionManager } from '../mcp/sessions.mjs';
import { windowsToWslPath, wslToWindowsPath, normalizeHostPath, detectHostProfile, buildReloadChecklist, hostCompatSummary } from '../mcp/host-compat.mjs';
import { postProcessOcr, mergeOverlappingWords, groupWordsIntoLines, ocrReadback, diffOcrReadback } from '../mcp/ocr-post.mjs';
import { WorkflowStore } from '../mcp/workflow/store.mjs';

const suite = createSuite('features');
const tempDir = createTempDataDir('xx-features');
process.on('exit', () => cleanupTempDir(tempDir));

suite.test('recording：录制/脱敏/参数化/校验/事件上限/回放/失败恢复/保存工作流', async () => {
  const store = new RecordingStore({ dir: path.join(tempDir, 'rec1') });
  let now = 1_000_000;
  const mgr = new RecorderManager({ store, now: () => now });
  mgr.start({ name: 'demo-rec', description: '录制测试', maxEvents: 10 });
  const r1 = mgr.record('click', { x: 10, y: 20 });
  assert.equal(r1.recorded, true);
  const r2 = mgr.record('type_text', { text: 'super secret password', elementId: 'e1' });
  assert.equal(r2.recorded, true);
  const r3 = mgr.record('snapshot', {});
  assert.equal(r3.recorded, false, 'observe tools skipped by default');
  const stopped = mgr.stop({ save: true, parameterize: true });
  assert.equal(stopped.recording.eventCount, 2);
  assert.equal(stopped.recording.timeline[1].args.text, '{{param:secret}}');
  assert.ok(stopped.params.includes('secret'));
  assert.equal(store.list().length, 1);

  // 事件上限截断
  const mgr2 = new RecorderManager({ store: new RecordingStore({ dir: path.join(tempDir, 'rec2') }), now: () => now });
  mgr2.start({ name: 'cap', maxEvents: 2 });
  assert.equal(mgr2.record('click', { x: 1 }).recorded, true);
  assert.equal(mgr2.record('click', { x: 2 }).recorded, true);
  assert.equal(mgr2.record('click', { x: 3 }).recorded, false);
  const capStop = mgr2.stop({ save: false });
  assert.equal(capStop.recording.truncated, true);
  assert.equal(capStop.recording.eventCount, 2);

  // 时长上限
  const mgr3 = new RecorderManager({ store: new RecordingStore({ dir: path.join(tempDir, 'rec3') }), now: () => now });
  mgr3.start({ name: 'timecap', maxDurationMs: 1000 });
  now += 2000;
  assert.equal(mgr3.record('click', { x: 1 }).recorded, false);
  assert.equal(mgr3.stop({ save: false }).recording.truncatedReason, 'max-duration');

  // 参数化 + 回放 + 失败恢复
  const pt = parameterizeTimeline([{ tool: 'file', args: { action: 'read', path: 'C:\\tmp\\a.txt' } }]);
  assert.equal(pt.timeline[0].args.path, '{{param:path}}');
  assert.throws(() => validateTimeline([{ tool: 'bad tool', args: {} }]));
  assert.throws(() => validateTimeline([{ tool: 'click', ref: 'x', args: {} }, { tool: 'click', ref: 'x', args: {} }]));
  const pstore = new RecordingStore({ dir: path.join(tempDir, 'rec4') });
  pstore.save({ name: 'param', timeline: pt.timeline, params: pt.params, description: '参数化' });
  const pMgr = new RecorderManager({ store: pstore, now: () => now });
  const seen = [];
  const replayOk = await pMgr.replay({ name: 'param', params: { path: 'C:\\tmp\\b.txt' }, executeStep: async (tool, args) => { seen.push({ tool, args }); return { ok: true }; } });
  assert.equal(replayOk.ok, true);
  assert.equal(seen[0].args.path, 'C:\\tmp\\b.txt');
  let calls = 0;
  const replayContinue = await pMgr.replay({
    name: 'param', params: { path: 'x' }, continueOnError: true,
    executeStep: async () => { calls++; return { ok: true }; },
  });
  assert.equal(replayContinue.ok, true);
  assert.equal(calls, 1);
  const failReplay = await pMgr.replay({ name: 'param', params: { path: 'x' }, retries: 2, executeStep: async () => ({ isError: true, error: 'boom' }) });
  assert.equal(failReplay.ok, false);
  assert.equal(failReplay.results[0].attempts, 3);
  await assert.rejects(() => pMgr.replay({ name: 'param', params: {}, executeStep: async () => ({ ok: true }) }), /missing recording params/);

  // 保存为工作流
  const wf = await pMgr.saveAsWorkflow('param', 'rec-wf', { params: { path: 'C:\\tmp\\c.txt' }, overwrite: true });
  assert.equal(wf.ok, true);
  const wfDoc = new WorkflowStore({ dir: paths.workflowsDir() }).get('rec-wf');
  assert.equal(wfDoc.steps[0].args.path, 'C:\\tmp\\c.txt');

  // 脱敏
  const clean = sanitizeRecordedArgs('terminal', { action: 'run', command: 'echo hi', token: 'abc' });
  assert.equal(clean.command, '{{param:command}}');
  assert.equal(clean.token, '{{param:secret}}');
  assert.ok(RECORDING_LIMITS.maxEvents >= 100);
});

suite.test('experience：默认关闭拒绝写入；开启后记录/检索/反馈加权/prompt 注入/导出导入/脱敏', () => {
  const store = new ExperienceStore({ dir: path.join(tempDir, 'exp'), now: () => 1_700_000_000_000 });
  assert.equal(store.isEnabled(), false);
  assert.throws(() => store.add({ task: '打开设置' }), /disabled/);
  store.setEnabled(true, { source: 'test' });
  assert.equal(store.isEnabled(), true);
  const e1 = store.add({ task: '在设置中关闭通知', summary: 'click 通知开关', tips: '先确认设置窗口已激活', tools: ['click', 'snapshot'], tags: ['设置', '通知'], source: 'test' });
  const e2 = store.add({ task: '设置窗口切换深色主题', summary: '打开个性化', tools: ['click'], tags: ['主题'] });
  assert.ok(e1.id.startsWith('exp-'));
  assert.equal(sanitizeExperienceText('password=abc123 token: xyz').includes('abc123'), false);
  const hits = store.search('设置 通知', { limit: 5 });
  assert.ok(hits.length >= 1);
  assert.equal(hits[0].id, e1.id);
  store.feedback(e1.id, 2, '有效');
  assert.ok(store.get(e1.id).score >= 2);
  const prompt = store.buildPromptContext('通知 设置');
  assert.ok(prompt.includes('[星弦经验提示]'));
  assert.ok(prompt.includes('通知'));
  const aug = store.augmentToolDescription('click', '点击控件', '通知');
  assert.ok(aug.includes('点击控件'));
  const exported = store.export({ format: 'json' });
  const parsed = JSON.parse(exported);
  assert.equal(parsed.count, 2);
  const imp = store.import([{ task: '导入经验', tips: '导入提示' }], { merge: true });
  assert.equal(imp.added, 1);
  const idx = store.buildIndex();
  assert.equal(idx.ok, true);
  assert.ok(idx.count >= 3);
  store.setEnabled(false);
  assert.throws(() => store.add({ task: '关闭后拒绝' }), /disabled/);
  assert.ok(tokenizeExperience('测试 experience').length >= 2);
});

suite.test('PSL：多级后缀/通配/例外/IP/白名单与注册域边界', () => {
  assert.equal(normalizeHostname('https://Sub.Example.COM:8443/x'), 'sub.example.com');
  assert.equal(publicSuffix('a.b.example.com.cn'), 'com.cn');
  assert.equal(registrableDomain('a.b.example.com.cn'), 'example.com.cn');
  assert.equal(registrableDomain('user.github.io'), 'user.github.io');
  assert.equal(registrableDomain('deep.user.github.io'), 'user.github.io');
  assert.equal(registrableDomain('www.ck'), 'www.ck', 'exception rule');
  assert.equal(publicSuffix('x.www.ck'), 'ck');
  assert.equal(registrableDomain('127.0.0.1'), '127.0.0.1');
  assert.equal(sameSite('a.example.com', 'b.example.com'), true);
  assert.equal(sameSite('a.example.com', 'evil-example.com'), false);
  assert.equal(domainMatchesWhitelist('login.example.com', ['example.com']), true);
  assert.equal(domainMatchesWhitelist('evil.com', ['example.com']), false);
  assert.equal(domainMatchesWhitelist('a.com.cn', ['b.com.cn']), false);
});

suite.test('浏览器扩展：生成 MV3 扩展（空 host_permissions、无远程代码）并校验/安装/移除/native manifest', () => {
  const mgr = new ExtensionManager({ dir: path.join(tempDir, 'ext') });
  const installed = mgr.install({ name: 'xingxian-bridge', version: '1.2.3' });
  assert.equal(installed.ok, true);
  const manifest = JSON.parse(fs.readFileSync(path.join(installed.path, 'manifest.json'), 'utf8'));
  assert.equal(manifest.manifest_version, 3);
  assert.deepEqual(manifest.host_permissions, []);
  assert.equal(manifest.background.service_worker, 'sw.js');
  assert.ok(manifest.permissions.includes('activeTab'));
  const sw = fs.readFileSync(path.join(installed.path, 'sw.js'), 'utf8');
  assert.ok(!/eval\(|new Function|https?:\/\//i.test(sw));
  assert.equal(validateExtensionDir(installed.path).ok, true);
  assert.throws(() => mgr.install({ name: 'xingxian-bridge' }), /already installed/);
  const nm = mgr.nativeHostManifest({ hostPath: 'C:\\x\\host.exe' });
  assert.equal(nm.type, 'stdio');
  assert.equal(nm.name, 'com.xingxian.bridge');
  assert.ok(nm.allowed_origins[0].startsWith('chrome-extension://'));
  assert.equal(mgr.list().length, 1);
  assert.equal(mgr.remove('xingxian-bridge').removed, true);
  assert.equal(mgr.list().length, 0);
  assert.equal(buildManifest({ version: '2.0' }).version, '2.0');
});

suite.test('登录保持：白名单决定可持久化；非白名单拒绝；清除需 confirm；按注册域隔离', () => {
  const store = new LoginProfileStore({ dir: path.join(tempDir, 'loginprof') });
  assert.throws(() => store.ensureSite('login.example.com', { whitelist: ['example.org'], persist: true }), /not in browserWhitelist/);
  const ok = store.ensureSite('login.example.com', { whitelist: ['example.com'], persist: true });
  assert.equal(ok.domain, 'example.com');
  assert.equal(ok.persistent, true);
  assert.equal(fs.existsSync(ok.profileDir), true);
  const listed = store.list({ whitelist: ['example.com'] });
  assert.equal(listed.length, 1);
  assert.equal(listed[0].domain, 'example.com');
  assert.equal(JSON.stringify(listed).includes('cookie'), false);
  assert.throws(() => store.clear({ domain: 'example.com' }), /confirm/);
  const cleared = store.clear({ domain: 'example.com', confirm: true });
  assert.equal(cleared.cleared, 1);
  assert.equal(fs.existsSync(ok.profileDir), false);
});

suite.test('iframe/frame：扁平化/查找/frame_eval CDP 辅助与错误可解释', async () => {
  const tree = {
    frame: { id: 'main', url: 'https://example.com/', name: '' },
    childFrames: [
      { frame: { id: 'f1', url: 'https://embed.example.org/widget', name: 'widget' } },
      { frame: { id: 'f2', url: 'https://ads.example.net/', name: 'ad' }, childFrames: [{ frame: { id: 'f2a', url: 'https://deep.example.net/', name: 'deep' } }] },
    ],
  };
  const frames = flattenFrameTree(tree);
  assert.equal(frames.length, 4);
  assert.equal(frames[0].isMain, true);
  assert.equal(findFrame(frames, {}).id, 'main');
  assert.equal(findFrame(frames, { frameName: 'deep' }).id, 'f2a');
  assert.equal(findFrame(frames, { frameUrl: 'example.org/widget' }).id, 'f1');
  assert.equal(findFrame(frames, { frameIndex: 1 }).depth, 1);
  assert.throws(() => findFrame(frames, { frameId: 'nope' }), /frame not found/);
  const calls = [];
  const send = async (method, params) => {
    calls.push(method);
    if (method === 'Page.getFrameTree') return { frameTree: tree };
    if (method === 'Page.createIsolatedWorld') return { executionContextId: 77 };
    if (method === 'Runtime.evaluate') return { result: { value: 'ok:' + params.contextId, type: 'string' } };
    return {};
  };
  const fetched = await getFrameTreeViaCdp(send);
  assert.equal(fetched.length, 4);
  const { evaluateInFrameViaCdp } = await import('../mcp/browser/frames.mjs');
  const ev = await evaluateInFrameViaCdp(send, { expression: '1+1', frameSelector: { frameName: 'widget' } });
  assert.equal(ev.ok, true);
  assert.equal(ev.value, 'ok:77');
  assert.equal(ev.frame.id, 'f1');
  assert.ok(calls.includes('Runtime.evaluate'));
});

suite.test('BiDi 客户端：真实 WebSocket 帧协议（可注入实现）connect/start/getTree/navigate/evaluate/end 与错误', async () => {
  class FakeWs {
    constructor(url) { this.url = url; FakeWs.last = this; setTimeout(() => this.onopen?.(), 0); }
    addEventListener(type, fn) { this['on' + type] = fn; }
    send(text) {
      const msg = JSON.parse(text);
      const reply = (result) => setTimeout(() => this.onmessage?.({ data: JSON.stringify({ type: 'success', id: msg.id, result }) }), 0);
      if (msg.method === 'session.new') reply({ sessionId: 'sess-1' });
      else if (msg.method === 'browsingContext.getTree') reply({ contexts: [{ context: 'ctx-1', url: 'https://example.com' }] });
      else if (msg.method === 'browsingContext.navigate') reply({ navigation: 'nav-1', url: msg.params.url });
      else if (msg.method === 'script.evaluate') reply({ type: 'string', value: 'ev:' + msg.params.expression });
      else if (msg.method === 'session.end') reply({});
      else if (msg.method === 'bad.cmd') setTimeout(() => this.onmessage?.({ data: JSON.stringify({ type: 'error', id: msg.id, error: 'invalid argument', message: 'bad' }) }), 0);
    }
    close() { this.onclose?.({ code: 1000 }); }
  }
  const client = new BidiClient({ url: parseBidiEndpoint(9223), WebSocketImpl: FakeWs });
  const started = await client.start({ args: ['--headless'] });
  assert.equal(started.sessionId, 'sess-1');
  const tree = await client.getTree();
  assert.equal(tree[0].context, 'ctx-1');
  const nav = await client.navigate('ctx-1', 'https://example.com/a');
  assert.equal(nav.url, 'https://example.com/a');
  const ev = await client.evaluate('ctx-1', '1+1');
  assert.equal(ev.value, 'ev:1+1');
  await assert.rejects(() => client.send('bad.cmd'), /BiDi bad.cmd failed: invalid argument/);
  await client.end();
  assert.equal(client.closed, true);
  assert.throws(() => parseBidiEndpoint(0), /invalid BiDi port/);
});

suite.test('浮窗/进度：任务生命周期/百分比/提示/清理/持久化，脚本 BOM 与 -SelfTest 真实通过', async () => {
  const dir = path.join(tempDir, 'overlay');
  const ov = new OverlayManager({ dir, now: () => 5000 });
  const t = ov.startTask({ title: '测试任务', totalSteps: 4, steps: ['a', 'b', 'c', 'd'] });
  assert.equal(t.ok, true);
  assert.equal(ov.snapshot().runningCount, 1);
  assert.throws(() => ov.startTask({ id: t.task.id, title: 'dup' }), /already exists/);
  const up = ov.updateTask(t.task.id, { completedSteps: 2, currentStep: 'b' });
  assert.equal(up.task.percent, 50);
  assert.equal(up.task.steps[0].status, 'done');
  const fin = ov.finishTask(t.task.id, { ok: false, error: 'boom' });
  assert.equal(fin.task.status, 'failed');
  assert.equal(ov.snapshot().runningCount, 0);
  assert.equal(clampPercent(150), 100);
  assert.equal(clampPercent(-3), 0);
  ov.setHint({ mode: 'soft-paused', hint: '软暂停中' });
  assert.equal(ov.snapshot().mode, 'soft-paused');
  // 持久化恢复
  const ov2 = new OverlayManager({ dir, now: () => 6000 });
  assert.equal(ov2.snapshot().hint, '软暂停中');
  assert.equal(ov2.snapshot().tasks.length, 1);
  assert.equal(ov2.clearFinished().removed, 1);
  const head = fs.readFileSync(OVERLAY_SCRIPT).subarray(0, 3);
  assert.equal(head[0], 0xEF);
  assert.equal(head[1], 0xBB);
  assert.equal(head[2], 0xBF);
  const st = await ov.selfTestOverlayScript();
  assert.equal(st.ok, true, JSON.stringify(st));
});

suite.test('更新检查：semver 比较、mock registry 发现新版本/缓存/离线降级/ready 路由语义，只检查不安装', async () => {
  assert.equal(parseSemver('1.2.3').minor, 2);
  assert.equal(compareSemver('1.2.3', '1.2.2'), 1);
  assert.equal(compareSemver('1.2.3-beta.1', '1.2.3'), -1);
  assert.equal(compareSemver('1.0.0+a', '1.0.0+b'), 0);
  const calls = [];
  let clock = 100000;
  const checker = new UpdateChecker({ dir: path.join(tempDir, 'upd'), currentVersion: '1.0.0', registryUrl: 'https://mock.registry/', now: () => clock, fetchImpl: async (url) => { calls.push(url); return { ok: true, json: async () => ({ 'dist-tags': { latest: '1.2.0' } }) }; } });
  const r1 = await checker.check();
  assert.equal(r1.ok, true);
  assert.equal(r1.updateAvailable, true);
  assert.equal(r1.latestVersion, '1.2.0');
  assert.equal(r1.installMode, 'manual-only');
  assert.equal(checker.readyInfo().ready, true);
  const r2 = await checker.check();
  assert.equal(r2.cached, true);
  assert.equal(calls.length, 1, 'cache avoids second registry hit');
  const failChecker = new UpdateChecker({ dir: path.join(tempDir, 'upd2'), currentVersion: '1.0.0', fetchImpl: async () => { throw new Error('offline'); } });
  const rf = await failChecker.check();
  assert.equal(rf.ok, false);
  assert.equal(rf.offline, true);
  assert.ok(rf.error.includes('offline'));
  assert.equal(failChecker.readyInfo().autoInstall, false);
});

suite.test('诊断/视觉检查：像素统计黑帧/白帧识别、fake backend 视觉检查、PS1 语法/BOM 真解析、问题报告', async () => {
  const black = Buffer.alloc(16 * 16 * 4, 0); for (let i = 3; i < black.length; i += 4) black[i] = 255;
  const stats = imageStatsFromRgba(black);
  assert.equal(stats.ok, true);
  assert.equal(stats.darkRatio > 0.98, true);
  assert.equal(analyzeScreenshotQuality({ width: 16, height: 16, stats }).ok, false);
  const white = Buffer.alloc(16 * 16 * 4, 255);
  assert.equal(analyzeScreenshotQuality({ width: 16, height: 16, stats: imageStatsFromRgba(white) }).issues.includes('white-frame'), true);
  const gradient = Buffer.alloc(16 * 16 * 4);
  for (let i = 0; i < 256; i++) { gradient[i * 4] = i; gradient[i * 4 + 1] = 255 - i; gradient[i * 4 + 2] = i; gradient[i * 4 + 3] = 255; }
  assert.equal(analyzeScreenshotQuality({ width: 64, height: 64, stats: imageStatsFromRgba(gradient) }).ok, true);
  const fakeBackend = { action: async (tool) => tool === 'screenshot' ? { ok: true, width: 64, height: 64, base64: gradient.toString('base64') } : { ok: true, status: 'ok' } };
  const vc = await visionCheck({ backend: fakeBackend });
  assert.equal(vc.ok, true, JSON.stringify(vc.checks));
  assert.ok(vc.checks.some((c) => c.id === 'pixel-quality' && c.ok));
  const ps1 = await checkPs1Syntax();
  assert.equal(ps1.exists, true);
  assert.equal(ps1.bom, true);
  assert.equal(ps1.parseErrors, 0, JSON.stringify(ps1.parseErrorText));
  const rep = buildProblemReport({ diagnostics: { ok: true }, vision: vc, notes: '测试报告' });
  assert.ok(rep.bytes > 50);
  assert.ok(rep.filename.endsWith('.json'));
  assert.ok(Array.isArray(findBrowserCandidates()));
});

suite.test('VM/远程/多桌面：可注入 runner 探测/列表/生命周期 confirm/远程执行 confirm/未配置降级', async () => {
  const calls = [];
  const runner = async (file, args) => {
    calls.push([file, args]);
    const joined = args.map(String).join(' ');
    if (joined.includes('Get-Command Get-VM')) return { ok: true, code: 0, stdout: 'True', stderr: '' };
    if (joined.includes('Get-VM')) return { ok: true, code: 0, stdout: '[{"Name":"vm1","State":"Running"}]', stderr: '' };
    if (file === 'where.exe') return { ok: /WindowsSandbox/i.test(args[0]) ? false : true, code: 0, stdout: '', stderr: '' };
    if (file === 'VBoxManage.exe') return { ok: true, code: 0, stdout: '"vm-a" {uuid-1}\n', stderr: '' };
    if (file === 'winrs.exe') return { ok: true, code: 0, stdout: 'host1\n', stderr: '' };
    return { ok: true, code: 0, stdout: '0\n', stderr: '' };
  };
  const mgr = new VmBackendManager({ runner, platform: 'win32', env: { SystemRoot: 'C:\\Windows', XX_WINRM_TARGET: 'host1' } });
  const det = await mgr.detect();
  assert.equal(det.ok, true);
  assert.ok(det.adapters.some((a) => a.id === 'hyperv' && a.available === true));
  assert.ok(det.adapters.some((a) => a.id === 'wsb' && a.available === false));
  const hv = await mgr.listVms({ adapter: 'hyperv' });
  assert.equal(hv.vms[0].Name, 'vm1');
  const vb = await mgr.listVms({ adapter: 'virtualbox' });
  assert.equal(vb.vms[0].name, 'vm-a');
  await assert.rejects(() => mgr.lifecycle({ adapter: 'hyperv', action: 'stop', name: 'vm1' }), /confirm/);
  const life = await mgr.lifecycle({ adapter: 'hyperv', action: 'start', name: 'vm1', confirm: true });
  assert.equal(life.ok, true);
  await assert.rejects(() => mgr.remoteExec({ adapter: 'winrm', command: 'hostname' }), /confirm/);
  const re = await mgr.remoteExec({ adapter: 'winrm', command: 'hostname', confirm: true });
  assert.equal(re.stdout.includes('host1'), true);
  const mgrNo = new VmBackendManager({ runner, platform: 'linux' });
  const d2 = await mgrNo.detect();
  assert.equal(d2.adapters.find((a) => a.id === 'hyperv').available, false);
  assert.equal(mgr.listAdapters().length, 5);
});

suite.test('多 session：工具范围隔离/并发占位/指标/关闭需处理忙碌/持久化', () => {
  const dir = path.join(tempDir, 'sessions');
  const now = () => 100000;
  const mgr = new SessionManager({ dir, now });
  const s1 = mgr.create({ name: 'task-a', toolScope: ['snapshot', 'click'], labels: ['a'] });
  assert.equal(s1.toolScope.allowedCount, 2);
  const s2 = mgr.create({ name: 'task-b', preset: 'lite' });
  assert.ok(s2.toolScope.allowedCount >= 5);
  assert.equal(mgr.isToolAllowed(s1.id, 'click').allowed, true);
  assert.equal(mgr.isToolAllowed(s1.id, 'terminal').allowed, false);
  mgr.beginCall(s1.id, 'click');
  assert.throws(() => mgr.beginCall(s1.id, 'snapshot'), /in-flight/);
  assert.throws(() => mgr.beginCall(s1.id, 'terminal'), /not in session scope/);
  mgr.endCall(s1.id, 'click', { ok: false, error: 'x' });
  assert.equal(mgr.view(mgr.get(s1.id)).errorCount, 1);
  assert.equal(mgr.summary().totalCalls >= 1, true);
  assert.throws(() => mgr.beginCall(s1.id, 'terminal'), /not in session scope/);
  const mgr2 = new SessionManager({ dir, now });
  assert.ok(mgr2.get(s1.id), 'sessions persisted');
  mgr.beginCall(s1.id, 'click');
  assert.throws(() => mgr.close(s1.id), /busy/);
  assert.equal(mgr.close(s1.id, { releaseBusy: true }).closed, true);
  assert.equal(mgr.get(s1.id), null);
});

suite.test('host-compat：WSL 路径互转/UNC/规范化/多桌面探测/重载清单', () => {
  const w = windowsToWslPath('C:\\Users\\Me\\My File.txt');
  assert.equal(w.path, '/mnt/c/Users/Me/My File.txt');
  assert.equal(wslToWindowsPath('/mnt/d/data/x'), 'D:\\data\\x');
  assert.equal(windowsToWslPath('\\\\wsl$\\Ubuntu\\home\\u').path, '/home/u');
  assert.equal(wslToWindowsPath('/home/u', { distro: 'Ubuntu' }), '\\\\wsl$\\Ubuntu\\home\\u');
  assert.throws(() => windowsToWslPath('not-a-path'));
  assert.equal(normalizeHostPath('C:\\a\\..\\b', { platform: 'win32' }).path, 'C:\\b');
  assert.equal(normalizeHostPath('/mnt/c/tmp/x', { platform: 'linux' }).form, 'windows-from-wsl');
  assert.equal(normalizeHostPath('', { platform: 'linux' }).ok, false);
  const prof = detectHostProfile({ env: {}, platform: 'win32', homedir: 'C:\\Users\\X' });
  assert.equal(prof.isWindows, true);
  assert.equal(prof.workerShell, 'powershell.exe');
  const wsl = detectHostProfile({ env: { WSL_DISTRO_NAME: 'Ubuntu' }, platform: 'linux' });
  assert.equal(wsl.desktopKind, 'wsl');
  const chk = buildReloadChecklist({ env: {} });
  assert.ok(chk.steps.length >= 5);
  assert.equal(chk.checks.some((c) => c.id === 'nonce-dir'), true);
  assert.equal(hostCompatSummary().capabilities.wslPathMapping, true);
});

suite.test('OCR 后处理：词框合并去重/按行分组/段落/回读比对', () => {
  const words = [
    { text: 'Hello', x: 10, y: 10, w: 40, h: 16 },
    { text: 'Hello', x: 11, y: 10, w: 40, h: 16 },
    { text: 'World', x: 56, y: 10, w: 44, h: 16 },
    { text: 'Second', x: 10, y: 34, w: 50, h: 16 },
    { text: 'Line', x: 64, y: 34, w: 30, h: 16 },
  ];
  const merged = mergeOverlappingWords(words);
  assert.equal(merged.length, 4);
  assert.equal(merged[0].duplicates, 2);
  const lines = groupWordsIntoLines(merged);
  assert.equal(lines.length, 2);
  assert.equal(lines[0].text, 'Hello World');
  assert.equal(lines[1].text, 'Second Line');
  const pp = postProcessOcr({ origin: { x: 0, y: 0 }, words });
  assert.equal(pp.wordCount, 4);
  assert.equal(pp.duplicateWordsMerged, 1);
  assert.equal(pp.lines.length, 2);
  assert.ok(pp.paragraphs.length >= 1);
  const rb = ocrReadback(pp);
  assert.equal(rb.text.includes('Hello World'), true);
  const diff = diffOcrReadback('Hello World Second Line', pp);
  assert.equal(diff.ok, true);
  assert.equal(diffOcrReadback('Hello Missing', pp).ok, false);
});

runSuiteMain(suite);