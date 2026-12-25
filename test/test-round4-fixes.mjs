// 星弦迭代四 · 外部复审 第三轮遗留 P1/P2 真链路回归测试
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import http from 'node:http';
import { createSuite, runSuiteMain, ROOT, createTempDataDir, cleanupTempDir, sleep } from './helpers.mjs';
import { DesktopBackend } from '../mcp/desktop-backend.mjs';
import { BrowserChannel, browserAction } from '../mcp/browser/browser-channel.mjs';
import { ERROR_CODES, XxError } from '../mcp/errors.mjs';
import { safetyModeAction } from '../mcp/tools/governance.mjs';
import { validateArguments } from '../mcp/protocol.mjs';
import { TOOL_SCHEMAS } from '../mcp/schema-defs.mjs';
import { buildRuntime, createServer } from '../mcp/server.mjs';
import { resetDataRootCache } from '../mcp/paths.mjs';
import { VmBackendManager, describeWindowStation, defaultRunner } from '../mcp/backends/vm.mjs';
import { visionCheck, checkDataDirectories } from '../mcp/diagnostics.mjs';
import { browserToolHandler } from '../mcp/tools/browser-tool.mjs';
import { signReplayApproval } from '../mcp/workflow/extension-replay.mjs';
import { GRANT_FIELD, evaluatePolicy, mintGrant } from '../mcp/policy.mjs';

const suite = createSuite('round4-fixes');
const tempDirs = [];
process.on('exit', () => { for (const d of tempDirs) cleanupTempDir(d); });

function fakeGuard() {
  const lines = [];
  return {
    lines,
    guard: { install() {}, uninstall() {}, writeLine(line) { lines.push(line); } },
    parse() {
      return lines.map((l) => { try { return JSON.parse(l); } catch { return { raw: l }; } });
    },
  };
}

function withTempDataDir(tag) {
  const dir = createTempDataDir(tag);
  tempDirs.push(dir);
  const prev = process.env.XX_DATA_DIR;
  process.env.XX_DATA_DIR = dir;
  resetDataRootCache();
  return { dir, restore() { if (prev === undefined) delete process.env.XX_DATA_DIR; else process.env.XX_DATA_DIR = prev; resetDataRootCache(); } };
}

suite.test('P1-R3-1 governance safety_mode release_input：真实 MCP 路径 await 拒绝并记录失败审计，不产生未处理 rejection', async () => {
  const tmp = withTempDataDir('xx-r4-gov');
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  const runtime = buildRuntime({ env: { ...process.env, XX_DATA_DIR: tmp.dir } });
  const calls = [];
  const originalAction = runtime.backend.action.bind(runtime.backend);
  let failNext = true;
  runtime.backend.action = async (action, args, opts) => {
    calls.push(action);
    if (action === 'release_input' && failNext) throw new XxError(ERROR_CODES.SYSTEM_ERROR, 'injected release_input failure');
    if (action === 'release_input') return { ok: true, released: true };
    return originalAction(action, args, opts);
  };
  const fg = fakeGuard();
  const server = createServer({ runtime, guard: fg.guard, exitOnShutdown: false });
  try {
    const baseArgs = { action: 'release_input', confirm: true };
    const grant1 = runtime.policy.mintGrant('safety_mode', baseArgs);
    await server.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'safety_mode', arguments: { ...baseArgs, [GRANT_FIELD]: grant1 } } });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(unhandled.length, 0, 'must not emit unhandledRejection');
    const responses = fg.parse();
    const r1 = responses.find((m) => m.id === 1);
    assert.ok(r1, JSON.stringify(responses));
    assert.equal(r1.result.isError, true, 'rejected release_input must be isError, not fake success');
    assert.equal(r1.result.structuredContent.ok, false);
    assert.equal(r1.result.structuredContent.error.code, 'XX_SYSTEM_ERROR');
    assert.match(String(r1.result.structuredContent.error.message || ''), /injected release_input failure/);
    assert.deepEqual(calls.filter((c) => c === 'release_input').length, 1);
    const auditText = fs.readFileSync(path.join(tmp.dir, 'audit.jsonl'), 'utf8');
    assert.ok(auditText.includes('"kind":"release-input"'), 'failure audit entry must be recorded');
    assert.ok(auditText.includes('"released":false'), 'audit must state released:false');

    // 成功路径：真实 await 完成后返回 released:true 与 ok 审计
    failNext = false;
    const grant2 = runtime.policy.mintGrant('safety_mode', baseArgs);
    await server.handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'safety_mode', arguments: { ...baseArgs, [GRANT_FIELD]: grant2 } } });
    await new Promise((r) => setTimeout(r, 30));
    const r2 = fg.parse().find((m) => m.id === 2);
    assert.ok(r2.result && r2.result.isError !== true, JSON.stringify(r2));
    assert.match(r2.result.content[0].text, /"released":\s*true/);
    const auditText2 = fs.readFileSync(path.join(tmp.dir, 'audit.jsonl'), 'utf8');
    assert.ok(auditText2.includes('"released":true'));
  } finally {
    process.removeListener('unhandledRejection', onUnhandled);
    runtime.backend.action = originalAction;
    try { await runtime.backend.stop(); } catch { /* ignore */ }
    try { await runtime.browser.close(); } catch { /* ignore */ }
    tmp.restore();
  }
  // 直接调用也拒绝（防回归）
  const auditEvents = [];
  const ctx = { worker: { action: async () => { throw new Error('direct-boom'); } }, audit: { record: (type, data) => auditEvents.push({ type, data }) } };
  await assert.rejects(() => safetyModeAction({ action: 'release_input', confirm: true }, ctx), /release_input failed: direct-boom/);
  assert.equal(auditEvents[0].type, 'release-input');
  assert.equal(auditEvents[0].data.ok, false);
  assert.equal(auditEvents[0].data.released, false);
});

suite.test('P1-R3-2 VM/远程/多桌面后端：wsb 不再伪造 ephemeral-sandbox、winrm lifecycle 明确不支持、VirtualBox 真命令、多桌面真实枚举', async () => {
  const calls = [];
  const runner = async (file, args, opts) => {
    calls.push({ file, args, opts });
    if (String(file).toLowerCase().includes('powershell')) return { ok: true, code: 0, stdout: '2|WinSta0|Default,Disconnect\n', stderr: '' };
    if (String(file).toLowerCase().includes('winrs')) return { ok: true, code: 0, stdout: 'host-remote\r\n', stderr: '' };
    return { ok: true, code: 0, stdout: 'ok', stderr: '' };
  };
  const vm = new VmBackendManager({ runner, platform: 'win32', env: { SystemRoot: 'C:\\Windows', XX_WINRM_TARGET: 'remote.example' } });
  await assert.rejects(() => vm.listVms({ adapter: 'wsb' }), /no VM inventory|does not support listVms/i);
  await assert.rejects(() => vm.lifecycle({ adapter: 'winrm', action: 'start', name: 'host1', confirm: true }), /does not support lifecycle/i);
  await assert.rejects(() => vm.lifecycle({ adapter: 'wsb', action: 'start', name: 'x', confirm: true }), /does not support lifecycle/i);
  await assert.rejects(() => vm.lifecycle({ adapter: 'winrm', action: 'stop', name: 'host1' }), /confirm=true/i);
  assert.equal(calls.some((c) => c.args.some((a) => String(a).includes('echo start-requested'))), false, 'must never echo fake lifecycle');
  const vboxStart = await vm.lifecycle({ adapter: 'virtualbox', action: 'start', name: 'win11-test', confirm: true });
  assert.equal(vboxStart.ok, true);
  const vboxCall = calls.find((c) => c.file === 'VBoxManage.exe' && c.args[0] === 'startvm');
  assert.ok(vboxCall, 'VirtualBox start must use startvm');
  assert.deepEqual(vboxCall.args, ['startvm', 'win11-test', '--type', 'headless']);
  const vboxStop = await vm.lifecycle({ adapter: 'virtualbox', action: 'stop', name: 'win11-test', confirm: true });
  assert.equal(vboxStop.ok, true);
  assert.ok(calls.some((c) => c.file === 'VBoxManage.exe' && c.args[0] === 'controlvm' && c.args[2] === 'poweroff'));

  const winrmVms = await vm.listVms({ adapter: 'winrm' });
  assert.equal(winrmVms.ok, true);
  assert.equal(winrmVms.inventorySupported, false);
  assert.equal(winrmVms.vms, undefined, 'winrm must not claim a VM inventory');
  assert.match(winrmVms.hostname, /host-remote/);

  const mdDetect = await vm.detect({ only: 'multi-desktop' });
  const md = mdDetect.adapters[0];
  assert.equal(md.available, true);
  assert.equal(md.windowStation, 'WinSta0');
  assert.deepEqual(md.desktops, ['Default', 'Disconnect']);
  assert.equal(md.kind, 'desktop-discovery');
  assert.equal(md.virtualMachine, false);
  const mdList = await vm.listVms({ adapter: 'multi-desktop' });
  assert.equal(mdList.ok, true);
  assert.deepEqual(mdList.vms, []);
  assert.equal(mdList.virtualMachine, false);
  assert.deepEqual(mdList.desktops, ['Default', 'Disconnect']);

  // 本机真实窗口站枚举（不是 mock；Windows 上应可用）
  if (process.platform === 'win32') {
    const real = await describeWindowStation(defaultRunner, { timeoutMs: 15000 });
    assert.equal(real.ok, true, JSON.stringify(real));
    assert.ok(typeof real.windowStation === 'string' && real.windowStation.length > 0);
    assert.ok(Array.isArray(real.desktops) && real.desktops.length >= 1, JSON.stringify(real.desktops));
    assert.ok(real.desktops.includes('Default') || real.desktops.length >= 1);
  }
});

suite.test('P1-R3-3 UIA range/set_range/scroll_item/scroll_into_view/rangeValue：MCP schema 可达 + 参数校验 + browser 新动作 schema', () => {
  const invokeSchema = TOOL_SCHEMAS.invoke;
  for (const action of ['invoke', 'toggle', 'select', 'expand', 'collapse', 'range', 'set_range', 'scroll_item', 'scroll_into_view']) {
    const v = validateArguments(invokeSchema, { elementId: 'el_1', action, ...(action === 'range' || action === 'set_range' ? { rangeValue: 42 } : {}) });
    assert.equal(v.ok, true, `${action}: ${JSON.stringify(v.errors)}`);
  }
  assert.equal(validateArguments(invokeSchema, { elementId: 'el_1', action: 'range', value: '12.5' }).ok, true);
  assert.equal(validateArguments(invokeSchema, { elementId: 'el_1', action: 'set_range', rangeValue: 0 }).ok, true);
  assert.equal(validateArguments(invokeSchema, { elementId: 'el_1', action: 'bogus' }).ok, false);
  assert.equal(validateArguments(invokeSchema, { elementId: 'el_1', action: 'range', unknownField: 1 }).ok, false);
  assert.ok(invokeSchema.properties.rangeValue, 'rangeValue must be exposed in MCP schema');
  assert.ok(invokeSchema.properties.action.enum.includes('scroll_item'));
  assert.ok(invokeSchema.properties.action.enum.includes('scroll_into_view'));
  const browserSchema = TOOL_SCHEMAS.browser;
  for (const action of ['bidi_start', 'bidi_tree', 'bidi_navigate', 'bidi_eval', 'bidi_end', 'extension_workflow_status', 'extension_workflow_plan', 'extension_workflow_replay']) {
    assert.ok(browserSchema.properties.action.enum.includes(action), `browser schema missing ${action}`);
  }
  for (const field of ['bidiContext', 'workflow', 'binding', 'approval', 'params', 'manualConfirmed', 'loginDomain']) assert.ok(browserSchema.properties[field], `browser schema missing ${field}`);
  // input handler 拒绝非数值 range
  const inputSrc = fs.readFileSync(path.join(ROOT, 'mcp', 'tools', 'input.mjs'), 'utf8');
  assert.ok(inputSrc.includes('rangeValue') && inputSrc.includes('numeric rangeValue'));
  assert.ok(inputSrc.includes("'scroll_item'") && inputSrc.includes("'scroll_into_view'"));
});

suite.test('P1-R3-4 信用修正：真跑 test-pipeline 的 P0-N1/P2-4 真实 MCP server + 真实 worker 链路并断言通过', () => {
  const child = spawnSync(process.execPath, [path.join(ROOT, 'test', 'test-pipeline.mjs')], {
    cwd: ROOT,
    env: { ...process.env, XX_TEST_FILTER: 'P0-N1/P2-4', XX_TEST_QUIET: '1' },
    encoding: 'utf8',
    timeout: 60000,
    windowsHide: true,
  });
  const out = `${child.stdout || ''}\n${child.stderr || ''}`;
  assert.equal(child.status, 0, `test-pipeline filtered run failed: ${out.slice(-800)}`);
  assert.match(out, /\[PASS\]\s+suite=pipeline pass=1 fail=0 skip=0/, 'filtered pipeline summary records exactly one passed case and no skipped substitute');
});

suite.test('P2 诊断：GET /diagnostics 只读不写盘；visionCheck 拒绝假阳性并校验真实文件/像素', async () => {
  const tmp = withTempDataDir('xx-r4-diag');
  try {
    const missing = path.join(tmp.dir, 'never-created', 'deep', 'shots');
    const before = fs.existsSync(path.join(tmp.dir, 'never-created'));
    const dirs = await checkDataDirectories();
    assert.equal(before, false);
    assert.equal(fs.existsSync(path.join(tmp.dir, 'never-created')), false, 'diagnostics must not create directories');
    assert.ok(dirs.root && dirs.root.path);
    for (const v of Object.values(dirs)) {
      assert.equal('created' in v ? v.created : false, false, 'read-only diagnostics must not report created:true');
    }
    assert.equal(fs.existsSync(missing), false);

    // fake backend 返回空对象：不得判 vision ok
    const emptyBackend = { action: async (tool) => tool === 'screenshot' ? { ok: true } : { ok: true, pid: 1, status: 'ok' } };
    const vEmpty = await visionCheck({ backend: emptyBackend });
    assert.equal(vEmpty.ok, false);
    assert.equal(vEmpty.checks.some((c) => c.id === 'screenshot' && c.ok === false), true);

    // backend 明确失败：不得假阳性
    const failBackend = { action: async () => ({ ok: false, error: 'capture failed' }) };
    const vFail = await visionCheck({ backend: failBackend });
    assert.equal(vFail.ok, false);

    // 真实 PNG 路径：写一个合法头 + 足够字节的 PNG 样本到临时目录，检查格式/大小/宽高
    const png = Buffer.alloc(256);
    Buffer.from('89504e470d0a1a0a', 'hex').copy(png, 0);
    png.writeUInt32BE(13, 8);
    Buffer.from('IHDR', 'ascii').copy(png, 12);
    png.writeUInt32BE(2, 16); png.writeUInt32BE(2, 20);
    const shotPath = path.join(tmp.dir, 'sample.png');
    fs.writeFileSync(shotPath, png);
    const fileBackend = { action: async (tool) => tool === 'screenshot' ? { path: shotPath, meta: { width: 2, height: 2 } } : { ok: true, pid: 1234, version: '0.2.0', status: 'ok' } };
    const vFile = await visionCheck({ backend: fileBackend });
    assert.equal(vFile.ok, true, JSON.stringify(vFile));
    assert.equal(vFile.imageFormat, 'png');
    assert.equal(vFile.dimensions.width, 2);
    assert.ok(vFile.checks.some((c) => c.id === 'screenshot-file' && c.ok));
    // 指向非图片垃圾文件：必须判失败
    const badPath = path.join(tmp.dir, 'bad.png');
    fs.writeFileSync(badPath, Buffer.alloc(512, 0x41));
    const badBackend = { action: async (tool) => tool === 'screenshot' ? { path: badPath } : { ok: true, status: 'ok' } };
    const vBad = await visionCheck({ backend: badBackend });
    assert.equal(vBad.ok, false, 'non-image file must fail vision check');
    // 路径缺失：必须失败
    const goneBackend = { action: async (tool) => tool === 'screenshot' ? { path: path.join(tmp.dir, 'missing.png') } : { ok: true, status: 'ok' } };
    const vGone = await visionCheck({ backend: goneBackend });
    assert.equal(vGone.ok, false);
  } finally { tmp.restore(); }
});

suite.test('P2 接线：SessionManager 接入 MCP server（范围限制/单飞/调用统计）；BiDi 工具真实客户端调用；个人回放浏览器工具闸门', async () => {
  const tmp = withTempDataDir('xx-r4-sess');
  const runtime = buildRuntime({ env: { ...process.env, XX_DATA_DIR: tmp.dir } });
  const fg = fakeGuard();
  const server = createServer({ runtime, guard: fg.guard, exitOnShutdown: false, sessionId: 'sess-a', sessionScope: 'tools,safety_mode', sessionName: 'session A' });
  try {
    // 范围内工具可调用并计入会话统计
    await server.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'tools', arguments: { action: 'list' } } });
    // 范围外工具被 session 拦截为 POLICY_DENIED
    await server.handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'health', arguments: {} } });
    await new Promise((r) => setTimeout(r, 20));
    const resps = fg.parse();
    const r1 = resps.find((m) => m.id === 1);
    assert.ok(r1 && r1.result && r1.result.isError !== true, JSON.stringify(r1));
    const r2 = resps.find((m) => m.id === 2);
    assert.equal(r2.result.isError, true);
    assert.equal(r2.result.structuredContent.error.code, 'XX_POLICY_DENIED');
    const sum = runtime.sessions.summary();
    assert.equal(sum.total, 1);
    assert.equal(sum.totalCalls, 1);
    assert.equal(sum.sessions[0].id, 'sess-a');
    const events = runtime.sessions.get('sess-a').events;
    assert.ok(events.some((e) => e.type === 'call-begin' && e.tool === 'tools'));
    assert.ok(events.some((e) => e.type === 'call-end' && e.tool === 'tools' && e.ok === true));
    assert.equal(runtime.sessions.get('sess-a').busy, false);
  } finally {
    try { await runtime.backend.stop(); } catch { /* ignore */ }
    try { await runtime.browser.close(); } catch { /* ignore */ }
    tmp.restore();
  }

  // BiDi 工具接线（注入协议级 fake client，不冒充 Firefox 真机）
  const calls = [];
  const fakeBidi = {
    start: async (opts) => { calls.push(['start', opts]); return { sessionId: 'bidi-session-1' }; },
    getTree: async () => [{ context: 'ctx-1', url: 'https://example.com/page' }, { context: 'ctx-2', url: 'https://example.org/' }],
    navigate: async (context, url) => { calls.push(['navigate', context, url]); return { navigation: 'nav-1', url }; },
    evaluate: async (context, expression) => { calls.push(['evaluate', context, expression]); return { value: 42 }; },
    end: async () => { calls.push(['end']); return { ok: true }; },
  };
  const bCtx = { settings: { browserEnabled: true }, browser: {}, bidiClientFactory: () => fakeBidi };
  try {
    const started = await browserToolHandler({ action: 'bidi_start', bidiPort: 9333, bidiFirefox: { headless: true } }, bCtx);
    assert.equal(started.ok, true);
    assert.equal(started.sessionId, 'bidi-session-1');
    const tree = await browserToolHandler({ action: 'bidi_tree', bidiPort: 9333 }, bCtx);
    assert.equal(tree.count, 2);
    assert.equal(tree.contexts[0].context, 'ctx-1');
    const nav = await browserToolHandler({ action: 'bidi_navigate', bidiPort: 9333, bidiContext: 'ctx-1', url: 'https://example.com/next' }, bCtx);
    assert.equal(nav.ok, true);
    const ev = await browserToolHandler({ action: 'bidi_eval', bidiPort: 9333, bidiContext: 'ctx-1', expression: '1+41' }, bCtx);
    assert.equal(ev.result.value, 42);
    const ended = await browserToolHandler({ action: 'bidi_end', bidiPort: 9333 }, bCtx);
    assert.equal(ended.ended, true);
    await assert.rejects(() => browserToolHandler({ action: 'bidi_tree', bidiPort: 9333 }, bCtx), /no active BiDi session/);
    await assert.rejects(() => browserToolHandler({ action: 'bidi_navigate', bidiPort: 9333, bidiContext: 'ctx-1', url: 'file:///etc/passwd' }, bCtx), /no active BiDi session|http\/https/);
    assert.ok(calls.some((c) => c[0] === 'navigate' && c[1] === 'ctx-1'));
    assert.ok(calls.some((c) => c[0] === 'evaluate' && c[2] === '1+41'));
    assert.ok(calls.some((c) => c[0] === 'end'));
  } finally {
    try { await browserToolHandler({ action: 'bidi_end', bidiPort: 9333 }, bCtx); } catch { /* ignore */ }
  }

  // 个人浏览器回放：browser 工具 host 闸门（无 approval 拒绝 / 旧扩展拒绝 / 签发后执行）
  const secret = 'host-secret-for-test-0123456789';
  const wf = { kind: 'xingxian-extension-demo-workflow', version: 1, origin: 'https://example.com', steps: [{ op: 'click', selector: '#go', documentVersion: 'v1' }], params: [] };
  const binding = { personalReplay: true, browserSource: 'edge-extension', tabKey: '9', browserKey: 'bk-9', connectionId: 'c-9', tabOrigin: 'https://example.com' };
  const bridgeCalls = [];
  const wfCtx = {
    settings: { browserEnabled: true }, browser: {}, approvalSecret: secret,
    extensionBridge: { connected: () => true, call: async (command, params) => { bridgeCalls.push({ command, params }); return { ok: true, result: { steps: 1, results: [{ index: 0, op: 'click', ok: true }] } }; } },
  };
  const status = await browserToolHandler({ action: 'extension_workflow_status' }, wfCtx);
  assert.equal(status.capable, true);
  assert.equal(status.personalReplayGate.nonSkippable, true);
  const old = await browserToolHandler({ action: 'extension_workflow_plan', workflow: wf, binding, extensionVersion: '0.1.1' }, wfCtx).catch((e) => e);
  assert.equal(old.code, 'WORKFLOW_EXTENSION_UPDATE_REQUIRED');
  const plan = await browserToolHandler({ action: 'extension_workflow_plan', workflow: wf, binding }, wfCtx);
  assert.equal(plan.ok, true);
  assert.equal(plan.requiresConfirmation, true);
  assert.equal(plan.nonSkippable, true);
  await assert.rejects(() => browserToolHandler({ action: 'extension_workflow_replay', workflow: wf, binding, tabId: '9', approval: null }, wfCtx), (e) => e.code === 'WORKFLOW_REPLAY_CONFIRMATION_REQUIRED');
  const signed = signReplayApproval(secret, plan.binding, { confirmedBy: 'user' });
  assert.equal(signed.ok, true);
  const replay = await browserToolHandler({ action: 'extension_workflow_replay', workflow: wf, binding, tabId: '9', approval: signed.approval }, wfCtx);
  assert.equal(replay.ok, true);
  assert.equal(replay.steps, 1);
  assert.equal(bridgeCalls.length, 1);
  assert.equal(bridgeCalls[0].command, 'workflow_replay_execute');
  assert.equal(bridgeCalls[0].params.tabId, 9);
  assert.equal(bridgeCalls[0].params.binding.digest, plan.digest);
});

suite.test('P1-R4-1/2 浏览器：loginDomain 真接线（白名单内给 profileDir/非白名单拒绝）与高风险动作策略 ask/deny', async () => {
  const tmp = withTempDataDir('xx-r4-login-policy');
  try {
    // loginDomain：browserToolHandler 真实读取参数并调用 LoginProfileStore，白名单外拒绝、白名单内把持久 profileDir 传给 launch
    const seen = [];
    const fakeCtx = {
      settings: { browserEnabled: true, browserWhitelist: ['example.com'] },
      browser: { launch: async (opts) => { seen.push(opts); return { ok: true, launched: true, ...opts }; } },
    };
    await assert.rejects(() => browserToolHandler({ action: 'launch', loginDomain: 'evil.example.org' }, fakeCtx), (e) => e.code === 'XX_POLICY_DENIED');
    const launched = await browserToolHandler({ action: 'launch', loginDomain: 'sub.example.com' }, fakeCtx);
    assert.equal(launched.ok, true);
    assert.equal(seen.length, 1);
    assert.match(String(seen[0].profileDir), /[\\/]sites[\\/]example\.com$/, 'persistent whitelisted login profile dir is passed to launch');
  } finally { tmp.restore(); }

  const settings = { computerUseEnabled: true, desktopEnabled: true, browserEnabled: true, browserAttachUser: false, browserWhitelist: ['example.com'] };
  const host = { pids: [], ports: [], exe: '', selfPid: 9999, dataRoot: 'C:\\data' };
  const pv = (args, extra = {}) => evaluatePolicy('browser', args, { settings, host, mode: 'safe', ...extra });
  // 任意 JS 执行：ask；空表达式/超长表达式 deny
  assert.equal(pv({ action: 'bidi_eval', expression: '1+1' }).kind, 'ask');
  assert.equal(pv({ action: 'frame_eval', expression: 'document.title' }).kind, 'ask');
  assert.equal(pv({ action: 'bidi_eval', expression: '   ' }).kind, 'deny');
  assert.equal(pv({ action: 'bidi_eval', expression: 'x'.repeat(4001) }).kind, 'deny');
  // BiDi 导航：http/https 白名单内 allow；file/javascript deny；白名单外 ask
  assert.equal(pv({ action: 'bidi_navigate', url: 'https://example.com/a' }).kind, 'allow');
  assert.equal(pv({ action: 'bidi_navigate', url: 'file:///C:/Windows/win.ini' }).kind, 'deny');
  assert.equal(pv({ action: 'bidi_navigate', url: 'javascript:alert(1)' }).kind, 'deny');
  assert.equal(pv({ action: 'bidi_navigate', url: 'https://evil.example.org/a' }).kind, 'ask');
  assert.equal(pv({ action: 'bidi_navigate' }).kind, 'deny');
  // 回放/连接/集成写动作必须 ask
  assert.equal(pv({ action: 'extension_workflow_replay', workflow: { steps: [] }, binding: {} }).kind, 'ask');
  assert.equal(pv({ action: 'bidi_start' }).kind, 'ask');
  assert.equal(pv({ action: 'login_allow', domain: 'example.com' }).kind, 'ask');
  // 真 MCP server 审批/拒绝链路：bidi_eval 无 grant 直接 XX_APPROVAL_REQUIRED；带 grant 才进 handler（无会话报未连接）
  const env = { ...process.env, XX_DATA_DIR: tmp.dir, XX_APPROVAL_SECRET: 'r4-policy-secret-123456' };
  resetDataRootCache();
  process.env.XX_DATA_DIR = tmp.dir;
  const runtime = buildRuntime({ env });
  const fg = fakeGuard();
  const server = createServer({ runtime, guard: fg.guard, exitOnShutdown: false });
  try {
    const evalArgs = { action: 'bidi_eval', bidiPort: 9223, bidiContext: 'ctx-1', expression: '1+1' };
    await server.handleMessage({ jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'browser', arguments: evalArgs } });
    const denied = fg.parse().find((m) => m.id === 10);
    assert.equal(denied.result.isError, true);
    assert.equal(denied.result.structuredContent.error.code, 'XX_APPROVAL_REQUIRED');
    await server.handleMessage({ jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'browser', arguments: { ...evalArgs, [GRANT_FIELD]: mintGrant('r4-policy-secret-123456', 'browser', evalArgs) } } });
    const granted = fg.parse().find((m) => m.id === 11);
    assert.equal(granted.result.isError, true);
    assert.notEqual(granted.result.structuredContent.error.code, 'XX_APPROVAL_REQUIRED', 'valid grant must pass policy ask gate and reach handler');
    assert.equal(granted.result.structuredContent.error.code, 'XX_BROWSER_NOT_ATTACHED');
    const replayArgs = { action: 'extension_workflow_replay', workflow: { kind: 'xingxian-extension-demo-workflow', version: 1, origin: 'https://example.com', steps: [{ op: 'click', selector: '#go', documentVersion: 'v1' }], params: [] }, binding: { personalReplay: true, browserSource: 'edge-extension', tabKey: '9', browserKey: 'bk-9', connectionId: 'c-9', tabOrigin: 'https://example.com' }, tabId: '9' };
    await server.handleMessage({ jsonrpc: '2.0', id: 12, method: 'tools/call', params: { name: 'browser', arguments: replayArgs } });
    const replayDenied = fg.parse().find((m) => m.id === 12);
    assert.equal(replayDenied.result.structuredContent.error.code, 'XX_APPROVAL_REQUIRED');
    await server.handleMessage({ jsonrpc: '2.0', id: 13, method: 'tools/call', params: { name: 'browser', arguments: { ...replayArgs, [GRANT_FIELD]: mintGrant('r4-policy-secret-123456', 'browser', replayArgs) } } });
    const replayGranted = fg.parse().find((m) => m.id === 13);
    assert.equal(replayGranted.result.isError, true);
    assert.notEqual(replayGranted.result.structuredContent.error.code, 'XX_APPROVAL_REQUIRED');
    assert.ok(!String(replayGranted.result.structuredContent.error.code).includes('APPROVAL_REQUIRED'), 'grant reaches tool-level signed replay gate');
  } finally {
    try { await runtime.backend.stop(); } catch { /* ignore */ }
    try { await runtime.browser.close(); } catch { /* ignore */ }
    tmp.restore();
  }
});

suite.test('P2 缓存真链路：worker 树缓存 TTL/写动作清缓存/窗口关闭不复用；ProcessNameCache 创建时间校验', async () => {
  const POWERSHELL = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const tmp = createTempDataDir('xx-r4-cache');
  const readyFile = path.join(tmp, 'ready.txt');
  const scriptFile = path.join(tmp, 'target.ps1');
  fs.writeFileSync(scriptFile, [
    'Add-Type -AssemblyName PresentationFramework',
    'Add-Type -AssemblyName PresentationCore',
    'Add-Type -AssemblyName WindowsBase',
    '$w = New-Object System.Windows.Window',
    "$w.Title = 'xx-cache-target'",
    '$w.Width = 300; $w.Height = 160; $w.Left = 90; $w.Top = 90',
    '$p = New-Object System.Windows.Controls.StackPanel',
    '$b = New-Object System.Windows.Controls.Button',
    "$b.Content = 'Cache Button'",
    "[System.Windows.Automation.AutomationProperties]::SetAutomationId($b, 'xxCacheBtn')",
    "[System.Windows.Automation.AutomationProperties]::SetName($b, 'xxCacheBtn')",
    '$p.Children.Add($b) | Out-Null',
    '$w.Content = $p',
    '$w.Show()',
    '$h = (New-Object System.Windows.Interop.WindowInteropHelper($w)).Handle',
    `Set-Content -LiteralPath '${readyFile.replace(/'/g, "''")}' -Value ([string][int64]$h) -Encoding ASCII`,
    '$timer = New-Object System.Windows.Threading.DispatcherTimer',
    '$timer.Interval = [TimeSpan]::FromSeconds(30)',
    '$timer.Add_Tick({ $timer.Stop(); $w.Close() })',
    '$timer.Start()',
    '[System.Windows.Threading.Dispatcher]::Run()',
  ].join('\r\n'), 'utf8');
  const win = spawn(POWERSHELL, ['-NoLogo', '-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', scriptFile], { stdio: 'ignore', windowsHide: false });
  const backend = new DesktopBackend({ env: { ...process.env, XX_DATA_DIR: tmp, XX_HOST_PIDS: '1111' } });
  try {
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline && !fs.existsSync(readyFile)) await sleep(100);
    assert.equal(fs.existsSync(readyFile), true, 'cache test WPF window did not become ready');
    const hwnd = Number(fs.readFileSync(readyFile, 'utf8').trim());
    assert.ok(hwnd > 0, `invalid hwnd: ${hwnd}`);
    await sleep(300);
    const snapArgs = { windowId: hwnd, maxNodes: 20, maxDepth: 4, timeoutMs: 4000, refresh: false };
    const s1 = await backend.action('snapshot', snapArgs, { timeoutMs: 15000 });
    assert.equal(s1.cacheHit, false, `first snapshot must miss cache: ${JSON.stringify(s1).slice(0, 300)}`);
    assert.equal(Number(s1.stats.rootHwnd), hwnd, 'snapshot rootHwnd matches target window');
    const s2 = await backend.action('snapshot', snapArgs, { timeoutMs: 15000 });
    assert.equal(s2.cacheHit, true, 'immediate second snapshot should hit 600ms cache');
    // TTL 过期（>600ms）必须重建
    await sleep(720);
    const s3 = await backend.action('snapshot', snapArgs, { timeoutMs: 15000 });
    assert.equal(s3.cacheHit, false, 'snapshot after TTL must rebuild');
    const s4 = await backend.action('snapshot', snapArgs, { timeoutMs: 15000 });
    assert.equal(s4.cacheHit, true, 'cache should be warm before write action');
    // 非只读动作 invoke(focus) 后必须清缓存
    const found = await backend.action('find', { automationId: 'xxCacheBtn', windowId: hwnd, mode: 'uia', maxResults: 3, refresh: true, timeoutMs: 5000 }, { timeoutMs: 15000 });
    const matches = found.matches || found.results || [];
    assert.ok(matches.length >= 1, `cache test button not found: ${JSON.stringify(found).slice(0, 300)}`);
    const elementId = matches[0].elementId || matches[0].id;
    const focused = await backend.action('focus', { elementId }, { timeoutMs: 15000 });
    assert.equal(focused.ok, true, JSON.stringify(focused).slice(0, 300));
    const s5 = await backend.action('snapshot', snapArgs, { timeoutMs: 15000 });
    assert.equal(s5.cacheHit, false, 'non-read-only action must invalidate tree cache');
    const s6 = await backend.action('snapshot', snapArgs, { timeoutMs: 15000 });
    assert.equal(s6.cacheHit, true, 'warm cache before window close');
    // 窗口关闭后即使仍在 600ms 内，也不得返回缓存中的死窗口树
    try { win.kill(); } catch { /* ignore */ }
    await sleep(250);
    let afterClose = null;
    let afterCloseError = null;
    try { afterClose = await backend.action('snapshot', snapArgs, { timeoutMs: 12000 }); } catch (e) { afterCloseError = e; }
    assert.ok(afterCloseError || (afterClose && afterClose.cacheHit !== true), `closed window must not be served from cache: ${JSON.stringify(afterClose).slice(0, 300)}`);

    // ProcessNameCache 防 pid 复用：静态断言 C# 已按进程创建时间双校验、TTL 缩短到 1s
    const cs = fs.readFileSync(path.join(ROOT, 'scripts', 'cs', 'XxNative.cs'), 'utf8');
    assert.ok(cs.includes('GetProcessTimes') && cs.includes('GetProcessCreationTime'), 'ProcessNameCache must verify process creation time');
    assert.match(cs, /ProcessNameCacheTtlMs\s*=\s*1000\b/, 'ProcessNameCache TTL must be 1s');
    assert.ok(cs.includes('CreationTime') && cs.includes('currentCreation == entry.CreationTime'), 'cache hit must compare cached creation time');
    const actionsPs1 = fs.readFileSync(path.join(ROOT, 'scripts', 'xingxian-desktop-actions.ps1'), 'utf8');
    assert.ok(actionsPs1.includes('Clear-XxTreeCache') && actionsPs1.includes('LastTreeForeground') && actionsPs1.includes('ageMs -lt 600'));
  } finally {
    try { await backend.stop(); } catch { /* ignore */ }
    try { win.kill(); } catch { /* ignore */ }
    await sleep(150);
    cleanupTempDir(tmp);
  }
});

suite.test('P1-R4 补充回归：browser 工具 close({tabId}) 只关标签且浏览器保持、close() 才整体关闭；find 独立遍历返回 ref/selector', async () => {
  const tmp = createTempDataDir('xx-r4-browser-close');
  const srv = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html><head><title>Close Regression</title></head><body><button id="go">Click me</button></body></html>');
  });
  await new Promise((resolve, reject) => { srv.once('error', reject); srv.listen(0, '127.0.0.1', resolve); });
  const url = `http://127.0.0.1:${srv.address().port}/close-regression`;
  const channel = new BrowserChannel({ env: { ...process.env, XX_DATA_DIR: tmp, XX_BROWSER_HEADLESS: '1' }, settings: { browserHeadless: true, browserIdleSeconds: 120 } });
  try {
    await channel.launch({});
    const nav1 = await browserAction({ action: 'navigate', url, newTab: true }, channel);
    assert.equal(nav1.ok, true, JSON.stringify(nav1).slice(0, 300));
    const nav2 = await browserAction({ action: 'navigate', url, newTab: true }, channel);
    assert.equal(nav2.ok, true, JSON.stringify(nav2).slice(0, 300));
    const found = await browserAction({ action: 'find', tabId: nav2.tabId, text: 'Click', method: 'ax', maxResults: 3 }, channel);
    assert.ok(Array.isArray(found.matches) && found.matches.length >= 1, `find should return matches: ${JSON.stringify(found).slice(0, 300)}`);
    assert.ok(found.matches[0].ref && found.matches[0].selector, 'find match carries ref/selector for follow-up actions');
    const closed = await browserAction({ action: 'close', tabId: nav2.tabId }, channel);
    assert.equal(closed.ok, true, 'tab close must succeed');
    assert.equal(closed.action, 'close', 'close({tabId}) must invoke tab close path, not browser shutdown');
    assert.equal(closed.tabId, nav2.tabId);
    const st = await browserAction({ action: 'status' }, channel);
    assert.equal(st.attached, true, 'closing one tab must keep the browser attached');
    const nav3 = await browserAction({ action: 'navigate', url, newTab: true }, channel);
    assert.equal(nav3.ok, true, 'browser remains usable after closing a tab');
    await browserAction({ action: 'closeOwned' }, channel).catch(() => {});
    await channel.close();
    const st2 = await browserAction({ action: 'status' }, channel);
    assert.equal(st2.attached, false, 'close() shuts down the managed browser');
  } finally {
    try { await channel.close(); } catch { /* ignore */ }
    try { await new Promise((resolve) => srv.close(() => resolve())); } catch { /* ignore */ }
    cleanupTempDir(tmp);
  }
});

runSuiteMain(suite);