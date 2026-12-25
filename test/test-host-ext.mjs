// 星弦 · Host 扩展路由集成测试（真实 createApiHandler + 可注入 runtime）
import assert from 'node:assert/strict';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import net from 'node:net';
import { createSuite, runSuiteMain, createTempDataDir, cleanupTempDir } from './helpers.mjs';
import { createApiHandler, API_PREFIX } from '../mcp/dsh-plugin.mjs';
import { normalizeSettings } from '../mcp/settings.mjs';
import { RecordingStore, RecorderManager } from '../mcp/recording.mjs';
import { ExperienceStore } from '../mcp/experience.mjs';
import { OverlayManager } from '../mcp/overlay.mjs';
import { SessionManager } from '../mcp/sessions.mjs';
import { UpdateChecker } from '../mcp/update-check.mjs';
import { VmBackendManager } from '../mcp/backends/vm.mjs';
import { PolicyEngine } from '../mcp/policy.mjs';
import { ExtensionBridge } from '../mcp/browser/extension-bridge.mjs';
import { EXTENSION_ID } from '../mcp/browser/extension.mjs';
import { browserToolHandler } from '../mcp/tools/browser-tool.mjs';

const suite = createSuite('host-ext');
const tempDir = createTempDataDir('xx-host-ext');
process.on('exit', () => cleanupTempDir(tempDir));

suite.test('Host 路由：鉴权/确认/更新/视觉/release_input/浮窗/会话/经验/VM/问题报告', async () => {
  const auditEvents = [];
  const audit = {
    record(kind, payload) { auditEvents.push({ kind, payload }); return { ok: true }; },
    recordPolicy() {},
    query() { return { entries: [] }; },
    status() { return { ok: true }; },
    summarize() { return { total: 0 }; },
  };
  const settings = normalizeSettings({});
  const policy = new PolicyEngine({ env: {}, settings, modeProvider: () => 'safe', secret: 'host-ext-test-secret' });
  const releaseCalls = [];
  const gradient = Buffer.alloc(64 * 64 * 4);
  for (let i = 0; i < 64 * 64; i++) {
    gradient[i * 4] = i % 255;
    gradient[i * 4 + 1] = 255 - (i % 255);
    gradient[i * 4 + 2] = (i * 3) % 255;
    gradient[i * 4 + 3] = 255;
  }
  const fakeBackend = {
    async action(tool, args) {
      if (tool === 'release_input') { releaseCalls.push(args); return { ok: true, released: true }; }
      if (tool === 'screenshot') return { ok: true, width: 64, height: 64, base64: gradient.toString('base64') };
      if (tool === 'health') return { ok: true, status: 'ok' };
      return { ok: true };
    },
    status() { return { worker: { state: 'stopped' } }; },
  };
  const runtime = {
    audit,
    approvalSecret: 'host-ext-approval-secret-123456',
    policy,
    backend: fakeBackend,
    desktop: fakeBackend,
    recorder: new RecorderManager({ store: new RecordingStore({ dir: path.join(tempDir, 'rec') }) }),
    experiences: new ExperienceStore({ dir: path.join(tempDir, 'exp') }),
    overlay: new OverlayManager({ dir: path.join(tempDir, 'ov') }),
    sessions: new SessionManager({ dir: path.join(tempDir, 'ses') }),
    updateChecker: new UpdateChecker({
      dir: path.join(tempDir, 'upd'),
      currentVersion: '0.1.0',
      fetchImpl: async () => ({ ok: true, text: async () => JSON.stringify({ 'dist-tags': { latest: '9.9.9' } }) }),
    }),
    vmBackends: new VmBackendManager({ runner: async () => ({ ok: true, code: 0, stdout: 'False', stderr: '' }) }),
    extensionBridge: new ExtensionBridge({ port: 0, extensionId: EXTENSION_ID }),
    dataRoot: tempDir,
  };
  const handler = createApiHandler({
    getSettings: () => settings,
    updateSettings: async () => {},
    runtime,
    policy,
    audit,
    logger: { error() {}, warn() {} },
    getBridgeInfo: () => null,
    getConnection: () => null,
  });
  async function call(method, sub, body, headers = {}) {
    const req = new EventEmitter();
    req.url = `${API_PREFIX}${sub}`;
    req.method = method;
    req.headers = { host: '127.0.0.1:8080', ...headers };
    req.socket = { remoteAddress: '127.0.0.1' };
    req.destroy = () => {};
    const res = { statusCode: 200, headersSent: false, writableEnded: false, body: '', headers: {}, setHeader() {}, writeHead(c) { this.statusCode = c; this.headersSent = true; }, end(c = '') { this.body += c; this.writableEnded = true; } };
    const p = handler(req, res);
    if (body !== undefined) queueMicrotask(() => { req.emit('data', Buffer.from(JSON.stringify(body))); req.emit('end'); });
    else queueMicrotask(() => req.emit('end'));
    await p;
    return { status: res.statusCode, json: JSON.parse(res.body || 'null') };
  }
  const W = { 'x-xx-request': '1', 'content-type': 'application/json' };

  // 写入鉴权：缺 x-xx-request 头必须 403
  assert.equal((await call('POST', '/sessions', { name: 's' })).status, 403);
  assert.equal((await call('POST', '/release-input', { confirm: true })).status, 403);

  // 更新：GET ready + POST check（mock registry，绝不安装）
  const ready0 = await call('GET', '/update-ready');
  assert.equal(ready0.status, 200);
  assert.equal(ready0.json.autoInstall, false);
  const chkNo = await call('POST', '/update-check', { force: true, currentVersion: '0.1.0' }, W);
  assert.equal(chkNo.status, 400);
  assert.equal(chkNo.json.error, 'XX_CONFIRM_REQUIRED');
  const chk = await call('POST', '/update-check', { force: true, currentVersion: '0.1.0', confirm: true }, W);
  assert.equal(chk.status, 200);
  assert.equal(chk.json.result.latestVersion, '9.9.9');
  assert.equal(chk.json.status.updateAvailable, true);

  // 视觉检查：真实像素统计 + fake backend
  const vc = await call('GET', '/vision-check');
  assert.equal(vc.status, 200);
  assert.equal(vc.json.ok, true, JSON.stringify(vc.json.checks));

  // release_input：必须 confirm=true；不允许省略
  const relNo = await call('POST', '/release-input', {}, W);
  assert.equal(relNo.status, 400);
  assert.equal(relNo.json.error, 'XX_CONFIRM_REQUIRED');
  const relOk = await call('POST', '/release-input', { confirm: true }, W);
  assert.equal(relOk.status, 200);
  assert.equal(relOk.json.released, true);
  assert.equal(releaseCalls.length, 1);
  assert.ok(auditEvents.some((e) => e.kind === 'event' && e.payload?.kind === 'release-input'));

  // 浮窗：真实脚本 -SelfTest + 任务状态
  const ov = await call('GET', '/overlay/selftest');
  assert.equal(ov.status, 200);
  assert.equal(ov.json.ok, true, JSON.stringify(ov.json));
  const ovNo = await call('POST', '/overlay/task', { title: '巡检', totalSteps: 2 }, W);
  assert.equal(ovNo.status, 400);
  assert.equal(ovNo.json.error, 'XX_CONFIRM_REQUIRED');
  const task = await call('POST', '/overlay/task', { title: '巡检', totalSteps: 2, confirm: true }, W);
  assert.equal(task.status, 200);
  assert.equal(task.json.snapshot.runningCount, 1);

  // 会话：创建/摘要/关闭
  const sessNo = await call('POST', '/sessions', { name: 'browser-one', preset: 'browser' }, W);
  assert.equal(sessNo.status, 400);
  assert.equal(sessNo.json.error, 'XX_CONFIRM_REQUIRED');
  const created = await call('POST', '/sessions', { name: 'browser-one', preset: 'browser', confirm: true }, W);
  assert.equal(created.status, 200);
  assert.ok(created.json.session?.id || created.json.id);
  const summary = await call('GET', '/sessions');
  assert.equal(summary.status, 200);
  assert.equal(summary.json.total >= 1, true);

  // 经验：配置必须 confirm；开启后可搜索/反馈
  const expNo = await call('POST', '/experience/config', { enabled: true }, W);
  assert.equal(expNo.status, 400);
  assert.equal(expNo.json.error, 'XX_CONFIRM_REQUIRED');
  const expYes = await call('POST', '/experience/config', { enabled: true, confirm: true }, W);
  assert.equal(expYes.status, 200);
  assert.equal(expYes.json.enabled, true);
  runtime.experiences.add({ task: '关闭通知', summary: '点击通知开关', tags: ['通知'] });
  const search = await call('POST', '/experience/search', { query: '通知' });
  assert.equal(search.status, 200);
  assert.equal(search.json.results.length >= 1, true);
  const fbNo = await call('POST', '/experience/feedback', { id: search.json.results[0].id, delta: 1 }, W);
  assert.equal(fbNo.status, 400);
  assert.equal(fbNo.json.error, 'XX_CONFIRM_REQUIRED');
  const fb = await call('POST', '/experience/feedback', { id: search.json.results[0].id, delta: 1, confirm: true }, W);
  assert.equal(fb.status, 200);
  assert.equal(fb.json.ok, true);

  // VM：适配器清单 + 未确认的 exec/lifecycle 拒绝
  const adapters = await call('GET', '/vm/adapters');
  assert.equal(adapters.status, 200);
  assert.equal(adapters.json.adapters.length, 5);
  const lifeNo = await call('POST', '/vm/lifecycle', { adapter: 'hyperv', action: 'start', name: 'vm1' }, W);
  assert.equal(lifeNo.status, 400);
  assert.equal(lifeNo.json.error, 'XX_CONFIRM_REQUIRED');
  const execNo = await call('POST', '/vm/exec', { adapter: 'winrm', target: 'h', command: 'hostname' }, W);
  assert.equal(execNo.status, 400);
  assert.equal(execNo.json.error, 'XX_CONFIRM_REQUIRED');

  // 诊断：GET /diagnostics 必须合并 collectDiagnostics 检查项
  const dg = await call('GET', '/diagnostics');
  assert.equal(dg.status, 200);
  assert.equal(Array.isArray(dg.json.diagnostics.checks), true);
  assert.equal(dg.json.diagnostics.checks.some((c) => c.id === 'ps1-parse' && c.ok), true, JSON.stringify(dg.json.diagnostics.checks));
  assert.equal(dg.json.diagnostics.diagOk, true, JSON.stringify(dg.json.diagnostics.checks));

  // 问题报告 + host-compat
  const pr = await call('GET', '/problem-report?notes=host-test');
  assert.equal(pr.status, 200);
  assert.equal(pr.json.ok, true);
  assert.equal(typeof pr.json.report.text, 'string');
  assert.ok(pr.json.report.text.includes('xingxian-problem-report/1'));
  assert.ok(pr.json.report.text.includes('host-test'));
  assert.equal(pr.json.report.filename.endsWith('.json'), true);
  const hc = await call('GET', '/host-compat');
  assert.equal(hc.status, 200);
  assert.ok(hc.json);

  // 扩展桥：启动写 native config（不写注册表）、真实 TCP 注册与命令转发、写命令需 confirm、停止
  const extStartNo = await call('POST', '/extension/start', {}, W);
  assert.equal(extStartNo.status, 400);
  assert.equal(extStartNo.json.error, 'XX_CONFIRM_REQUIRED');
  const extStart = await call('POST', '/extension/start', { confirm: true }, W);
  assert.equal(extStart.status, 200, JSON.stringify(extStart.json));
  assert.ok(extStart.json.port > 0);
  assert.ok(extStart.json.configPath.endsWith('native-host.json'));
  assert.equal(extStart.json.status.running, true);
  const extStatus = await call('GET', '/extension/status');
  assert.equal(extStatus.status, 200);
  assert.equal(extStatus.json.bridge.port, extStart.json.port);
  assert.equal(extStatus.json.manager.protocol, 'xingxian-extension/2');
  assert.equal(extStatus.json.manager.source.ok, true);
  assert.equal(extStatus.json.nativeConfigExists, true);
  const nm = await call('GET', '/extension/native-manifest?hostPath=C%3A%5Cx%5Chost.cmd');
  assert.equal(nm.status, 200);
  assert.equal(nm.json.manifest.allowed_origins[0], `chrome-extension://${EXTENSION_ID}/`);
  // 模拟 native host 通过真实回环 TCP 注册并响应 extension rpc
  const sock = net.connect({ host: '127.0.0.1', port: extStart.json.port });
  const gotRequests = [];
  await new Promise((resolve, reject) => {
    let buf = '';
    sock.on('connect', () => sock.write(JSON.stringify({ type: 'register', token: runtime.extensionBridge.token, extensionId: EXTENSION_ID, version: '0.1.0' }) + '\n'));
    sock.on('error', reject);
    sock.on('data', (chunk) => {
      buf += chunk.toString();
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx); buf = buf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.type === 'registered') { assert.equal(msg.ok, true); resolve(); }
        if (msg.type === 'request') { gotRequests.push(msg); sock.write(JSON.stringify({ type: 'response', id: msg.id, ok: true, result: { extensionId: EXTENSION_ID, echo: msg.command, params: msg.params } }) + '\n'); }
      }
    });
  });
  const extPing = await call('POST', '/extension/command', { command: 'ping', params: { x: 1 } }, W);
  assert.equal(extPing.status, 200, JSON.stringify(extPing.json));
  assert.equal(extPing.json.result.echo, 'ping');
  assert.equal(gotRequests.length, 1);
  const extMutNo = await call('POST', '/extension/command', { command: 'authorize', params: { origin: 'https://example.com' } }, W);
  assert.equal(extMutNo.status, 400);
  assert.equal(extMutNo.json.error, 'XX_CONFIRM_REQUIRED');
  // 补充要求：扩展更新/重载命令也必须经 Host confirm 门
  const updNo = await call('POST', '/extension/command', { command: 'check_update' }, W);
  assert.equal(updNo.status, 400);
  assert.equal(updNo.json.error, 'XX_CONFIRM_REQUIRED');
  const updOk = await call('POST', '/extension/command', { command: 'check_update', confirm: true }, W);
  assert.equal(updOk.status, 200, JSON.stringify(updOk.json));
  assert.equal(updOk.json.result.echo, 'check_update');
  const extRelNo = await call('POST', '/extension/command', { command: 'reload_extension' }, W);
  assert.equal(extRelNo.status, 400);
  const extRelOk = await call('POST', '/extension/command', { command: 'reload_extension', confirm: true }, W);
  assert.equal(extRelOk.status, 200);
  assert.equal(extRelOk.json.result.echo, 'reload_extension');
  sock.end();
  const extStopNo = await call('POST', '/extension/stop', {}, W);
  assert.equal(extStopNo.status, 400);
  assert.equal(extStopNo.json.error, 'XX_CONFIRM_REQUIRED');
  const extStop = await call('POST', '/extension/stop', { confirm: true }, W);
  assert.equal(extStop.status, 200);
  assert.equal(extStop.json.status.running, false);

  // 个人浏览器回放：Host 生产签发路由 + browser 工具校验的端到端流程
  const replayWf = {
    kind: 'xingxian-extension-demo-workflow', version: 1, origin: 'https://example.com',
    steps: [{ op: 'click', selector: '#go', documentVersion: 'v1' }], params: [],
  };
  const replayBinding = {
    personalReplay: true, browserSource: 'edge-extension', tabKey: '9', browserKey: 'bk-9',
    connectionId: 'c-9', tabOrigin: 'https://example.com',
  };
  // 1) 无鉴权/无确认被拒
  const replayNoAuth = await call('POST', '/workflow/extension-replay/confirm', { workflow: replayWf, binding: replayBinding, confirm: true });
  assert.equal(replayNoAuth.status, 403);
  const replayNoConfirm = await call('POST', '/workflow/extension-replay/confirm', { workflow: replayWf, binding: replayBinding }, W);
  assert.equal(replayNoConfirm.status, 400);
  assert.equal(replayNoConfirm.json.error, 'XX_CONFIRM_REQUIRED');
  // 2) 确认后由 Host 用真实 runtime.approvalSecret 签发 approval
  const replayConfirmed = await call('POST', '/workflow/extension-replay/confirm', { workflow: replayWf, binding: replayBinding, confirm: true, confirmedBy: 'host-ui' }, W);
  assert.equal(replayConfirmed.status, 200, JSON.stringify(replayConfirmed.json));
  assert.equal(replayConfirmed.json.ok, true);
  assert.ok(replayConfirmed.json.approval && replayConfirmed.json.approval.confirmationDigest, 'host route returns signed approval');
  assert.equal(replayConfirmed.json.approval.confirmedBy, 'host-ui');
  assert.ok(auditEvents.some((e) => e.kind === 'event' && e.payload?.kind === 'extension-workflow-replay-confirm'));
  // 3) 未确认直接 replay 被拒
  const wfCtx = {
    settings: { browserEnabled: true }, browser: {}, approvalSecret: runtime.approvalSecret,
    extensionBridge: { connected: () => true, call: async (command, params) => ({ ok: true, result: { steps: params.workflow.steps.length, command } }) },
  };
  await assert.rejects(() => browserToolHandler({ action: 'extension_workflow_replay', workflow: replayWf, binding: replayBinding, tabId: '9', approval: null }, wfCtx), (e) => e.code === 'WORKFLOW_REPLAY_CONFIRMATION_REQUIRED');
  // 4) 篡改 approval 被拒
  const tampered = { ...replayConfirmed.json.approval, confirmationDigest: '0'.repeat(replayConfirmed.json.approval.confirmationDigest.length) };
  await assert.rejects(() => browserToolHandler({ action: 'extension_workflow_replay', workflow: replayWf, binding: replayBinding, tabId: '9', approval: tampered }, wfCtx), (e) => ['WORKFLOW_REPLAY_CONFIRMATION_REQUIRED', 'WORKFLOW_REPLAY_BINDING_MISMATCH', 'WORKFLOW_REPLAY_APPROVAL_INVALID'].includes(e.code));
  // 5) Host 签发的 approval 通过校验并真实调用扩展桥回放
  const replayed = await browserToolHandler({ action: 'extension_workflow_replay', workflow: replayWf, binding: replayBinding, tabId: '9', approval: replayConfirmed.json.approval }, wfCtx);
  assert.equal(replayed.ok, true);
  assert.equal(replayed.steps, 1);
  assert.equal(replayed.command, 'workflow_replay_execute');

  // 浏览器检查（真实候选探测，不启动浏览器）
  const bc = await call('GET', '/browser-check');
  assert.equal(bc.status, 200);
  assert.equal(typeof bc.json.ok, 'boolean');
});

await runSuiteMain(suite);