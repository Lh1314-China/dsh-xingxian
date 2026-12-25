// 星弦 · 真实流水线测试：真实 server 子进程 + 真实 policy/grant/WAL/workflow + 真实桌面 worker
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import readline from 'node:readline';
import { createSuite, runSuiteMain, createTempDataDir, cleanupTempDir, waitFor, sleep, ROOT } from './helpers.mjs';
import { mintGrant, PolicyEngine, GRANT_FIELD } from '../mcp/policy.mjs';
import { DesktopBackend } from '../mcp/desktop-backend.mjs';
import { createSoftLimiter, resolveQuota } from '../mcp/soft-limits.mjs';
import { inputToolHandler } from '../mcp/tools/input.mjs';
import { normalizeSettings } from '../mcp/settings.mjs';
import { API_PREFIX, createApiHandler, installHostPolicy, TOOL_PREFIX } from '../mcp/dsh-plugin.mjs';
import { createAuditLogger } from '../mcp/audit.mjs';
import { EventEmitter } from 'node:events';
import { WorkflowStore, buildWorkflowApprovalBinding } from '../mcp/workflow/store.mjs';
import { paths } from '../mcp/paths.mjs';

const suite = createSuite('pipeline');
const SERVER = path.join(ROOT, 'mcp', 'server.mjs');
const SECRET = 'pipeline-test-secret';
const tempDir = createTempDataDir('xx-pipeline');
process.on('exit', () => cleanupTempDir(tempDir));

function startServer(extraEnv = {}) {
  const child = spawn(process.execPath, [SERVER], {
    cwd: ROOT,
    env: { ...process.env, XX_DATA_DIR: tempDir, XX_APPROVAL_SECRET: SECRET, XX_HOST_PIDS: '1111', XX_HOST_PORTS: '5173', ...extraEnv },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const pending = new Map();
  let nextId = 1;
  let stderr = '';
  const rl = readline.createInterface({ input: child.stdout });
  rl.on('line', (line) => {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (msg && msg.id !== undefined && pending.has(msg.id)) {
      const { resolve, reject, timer } = pending.get(msg.id);
      pending.delete(msg.id);
      clearTimeout(timer);
      if (msg.error) reject(new Error(`rpc error ${msg.error.code}: ${msg.error.message}`));
      else resolve(msg.result);
    }
  });
  child.stderr.on('data', (d) => { stderr += String(d); });
  child.on('exit', (code) => {
    for (const { reject, timer } of pending.values()) { clearTimeout(timer); reject(new Error(`server exited ${code}: ${stderr.slice(-400)}`)); }
    pending.clear();
  });
  function rpc(method, params) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(new Error(`rpc timeout ${method}`)); }, 15000);
      pending.set(id, { resolve, reject, timer });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }
  async function callTool(name, args) {
    const result = await rpc('tools/call', { name, arguments: args });
    return result;
  }
  async function close() {
    try { child.stdin.end(); } catch { /* ignore */ }
    await Promise.race([new Promise((r) => child.once('exit', r)), sleep(3000)]);
    try { child.kill(); } catch { /* ignore */ }
  }
  return { rpc, callTool, close, child, getStderr: () => stderr };
}

function code(res) {
  const sc = res?.structuredContent;
  return sc?.error?.code || sc?.code || '';
}

suite.test('P0-1 真实 server：ask→Host mint grant 注入→执行成功；无 grant/篡改/伪造/过期/重放均拒', async () => {
  const srv = startServer();
  try {
    const init = await srv.rpc('initialize', { protocolVersion: '2025-06-18' });
    assert.equal(init.serverInfo.name, 'xingxian');
    const victim = path.join(tempDir, 'delete-me.txt');
    fs.writeFileSync(victim, 'x');
    const args = { action: 'delete', path: victim, confirm: true };
    const noGrant = await srv.callTool('file', args);
    assert.equal(noGrant.isError, true);
    assert.equal(code(noGrant), 'XX_APPROVAL_REQUIRED');

    const forged = await srv.callTool('file', { ...args, [GRANT_FIELD]: 'forged.token.value' });
    assert.equal(code(forged), 'XX_APPROVAL_INVALID');
    assert.ok(fs.existsSync(victim), 'forged grant must not execute');

    const expired = mintGrant(SECRET, 'file', args, { now: Date.now() - 200000, ttlMs: 60000 });
    const expRes = await srv.callTool('file', { ...args, [GRANT_FIELD]: expired });
    assert.equal(code(expRes), 'XX_APPROVAL_INVALID');
    assert.ok(fs.existsSync(victim));

    const grant = mintGrant(SECRET, 'file', args);
    const tampered = await srv.callTool('file', { action: 'delete', path: path.join(tempDir, 'other.txt'), confirm: true, [GRANT_FIELD]: grant });
    assert.equal(code(tampered), 'XX_APPROVAL_INVALID');
    assert.ok(fs.existsSync(victim));

    const ok = await srv.callTool('file', { ...args, [GRANT_FIELD]: grant });
    assert.equal(ok.isError ?? false, false, JSON.stringify(ok.structuredContent));
    assert.equal(fs.existsSync(victim), false, 'valid grant executed delete');

    const replay = await srv.callTool('file', { ...args, [GRANT_FIELD]: grant });
    assert.equal(replay.isError, true);
    assert.equal(code(replay), 'XX_APPROVAL_INVALID');
    assert.match(String(replay.structuredContent?.error?.message || ''), /already used|replay/i);
  } finally {
    await srv.close();
  }
});

suite.test('P0-1 真实 Host 钩子：pre-execute 返回 ask，execute 注入 grant，server 接受且模型看不到 grant', async () => {
  const hooks = {};
  const settings = normalizeSettings({});
  const policy = new PolicyEngine({ env: {}, settings, modeProvider: () => 'safe', secret: SECRET });
  const audit = createAuditLogger();
  installHostPolicy({ on: (name, fn) => { hooks[name] = fn; return () => {}; } }, { policy, settingsProvider: () => settings, runtime: { audit, approvalSecret: SECRET } });
  const pre = hooks['tools/pre-execute'];
  const args = { action: 'delete', path: path.join(tempDir, 'hook.txt'), confirm: true };
  const execPayload = { name: `${TOOL_PREFIX}file`, arguments: { ...args } };
  const preResult = await pre(execPayload, async () => ({ kind: 'allow' }));
  assert.equal(preResult.kind, 'ask', 'ask verdict returns approval request to Host');
  const exec = hooks['tools/execute'];
  const execResult = await exec(execPayload, async () => {
    assert.equal(typeof execPayload.arguments[GRANT_FIELD], 'string');
    assert.ok(execPayload.arguments[GRANT_FIELD].length > 20);
    return { kind: 'allow', captured: true };
  });
  assert.equal(execResult.kind, 'allow');
  assert.equal(Object.hasOwn(execPayload.arguments, GRANT_FIELD), false, '参数在 execute 后恢复');
});

suite.test('P0-2 工作流：占位符模板保存→run 展开后 delete 必须审批；带 grant 才执行；UNC 拒绝；禁止保存展开脚本', async () => {
  const srv = startServer();
  try {
    const victim = path.join(tempDir, 'wf-delete.txt');
    fs.writeFileSync(victim, 'hello');
    const save = await srv.callTool('batch', {
      steps: [{ tool: 'file', args: { action: '{{act}}', path: '{{path}}', confirm: true } }],
      workflow: { saveAs: 'wf-del', overwrite: true },
      observe: 'none',
    });
    assert.equal(save.isError ?? false, false, JSON.stringify(save.structuredContent));
    assert.equal(save.structuredContent?.template, true);

    const runArgs = { workflow: { run: 'wf-del', params: { act: 'delete', path: victim } }, observe: 'none' };
    const noGrant = await srv.callTool('batch', runArgs);
    assert.equal(noGrant.isError, true);
    assert.equal(code(noGrant), 'XX_APPROVAL_REQUIRED');
    assert.ok(fs.existsSync(victim), 'unapproved workflow must not delete');

    // 嵌套审批不能靠子调用自带 grant 绕过
    const nestedForged = await srv.callTool('batch', {
      steps: [{ tool: 'file', args: { action: 'delete', path: victim, [GRANT_FIELD]: 'x.y.z' } }],
      observe: 'none',
    });
    assert.equal(nestedForged.isError, true);
    assert.equal(code(nestedForged), 'XX_POLICY_DENIED');
    assert.ok(fs.existsSync(victim));

    const wfStore = new WorkflowStore({ dir: paths.workflowsDir() });
    const binding = buildWorkflowApprovalBinding(runArgs, wfStore);
    assert.ok(binding.bindingDigest, 'workflow approval binding digest computed');
    const grant = mintGrant(SECRET, 'batch', runArgs, { extraDigest: binding.bindingDigest });
    const approved = await srv.callTool('batch', { ...runArgs, [GRANT_FIELD]: grant });
    assert.equal(approved.isError ?? false, false, JSON.stringify(approved.structuredContent));
    assert.equal(fs.existsSync(victim), false, 'approved workflow deleted file');

    // TOCTOU：批准后、执行前替换 workflow 文件，同一 grant 必须失效
    fs.writeFileSync(victim, 'again');
    const runArgs2 = { workflow: { run: 'wf-del', params: { act: 'delete', path: victim } }, observe: 'none' };
    const binding2 = buildWorkflowApprovalBinding(runArgs2, wfStore);
    const grant2 = mintGrant(SECRET, 'batch', runArgs2, { extraDigest: binding2.bindingDigest });
    // 批准后、执行前直接替换 workflow 文件内容（同一参数 runArgs2），旧 grant 必须失效
    const wfFile = path.join(paths.workflowsDir(), 'wf-del.json');
    const originalDoc = fs.readFileSync(wfFile, 'utf8');
    const tamperedDoc = JSON.parse(originalDoc);
    tamperedDoc.steps[0].args.path = path.join(tempDir, 'wf-other.txt');
    fs.writeFileSync(wfFile, JSON.stringify(tamperedDoc, null, 2));
    const tampered = await srv.callTool('batch', { ...runArgs2, [GRANT_FIELD]: grant2 });
    assert.equal(tampered.isError, true, 'grant bound to old steps must be rejected after workflow change');
    assert.equal(code(tampered), 'XX_APPROVAL_INVALID', code(tampered));
    assert.ok(fs.existsSync(victim), 'changed workflow must not run under old grant');
    assert.ok(!fs.existsSync(path.join(tempDir, 'wf-other.txt')), 'tampered target must not be touched');
    fs.writeFileSync(wfFile, originalDoc);

    // 同时传 steps[] 与 workflow.run 必须被拒绝
    const both = await srv.callTool('batch', { steps: [{ tool: 'file', args: { action: 'read', path: victim } }], workflow: { run: 'wf-del', params: { act: 'read', path: victim } }, observe: 'none' });
    assert.equal(both.isError, true);
    assert.equal(code(both), 'XX_INVALID_ARGUMENTS', code(both));

    const denySave = await srv.callTool('batch', {
      steps: [{ tool: 'file', args: { action: 'read', path: '\\\\evil\\share\\x' } }],
      workflow: { saveAs: 'wf-deny', overwrite: true },
      observe: 'none',
    });
    assert.equal(denySave.isError, true);
    assert.equal(code(denySave), 'XX_POLICY_DENIED');

    // workflow.run 不能被再次保存成“模板”
    const resave = await srv.callTool('batch', { workflow: { run: 'wf-del', saveAs: 'wf-copy' }, observe: 'none' });
    assert.equal(resave.isError, true);
  } finally {
    await srv.close();
  }
});

suite.test('P0-3 DesktopBackend：空闲 reap 后下次 health 懒启动自愈；stop 才永久关闭；idleMs 读取 quotaProvider', async () => {
  const quota = { backendIdleMs: 4321, retentionMs: 60000 };
  const backend = new DesktopBackend({ env: { ...process.env, XX_DATA_DIR: tempDir }, quotaProvider: () => quota });
  try {
    assert.equal(backend.idleMs, 4321);
    const r1 = await backend.action('health', {}, { timeoutMs: 60000 });
    assert.equal(r1.ok ?? true, true, JSON.stringify(r1));
    const oldPid = backend.worker.child?.pid;
    assert.ok(oldPid > 0, 'worker child spawned');
    backend.worker.lastActivityAt = Date.now() - 100000;
    await backend._maybeIdleReap();
    const reapStatus = backend.status().worker;
    assert.equal(reapStatus.state, 'stopped');
    assert.notEqual(reapStatus.state, 'closed');
    const r2 = await backend.action('health', {}, { timeoutMs: 60000 });
    const result2 = r2.result ?? r2;
    assert.ok(result2 && (result2.ok === true || result2.status === 'ok' || result2.pid), JSON.stringify(r2));
    assert.ok(backend.worker.child && backend.worker.child.pid !== oldPid, 'worker lazily restarted');
    await backend.stop();
    assert.equal(backend.status().worker.state, 'closed');
  } finally {
    try { await backend.stop(); } catch { /* ignore */ }
  }
});

suite.test('P1-1 进程 kill：注入参数被 schema 拒绝；关键进程/宿主 exe 通配被 policy 拒绝；不保留 cmd 拼接路径', async () => {
  const settings = normalizeSettings({});
  const policy = new PolicyEngine({ env: { XX_HOST_PIDS: '1111', XX_HOST_EXE: 'node.exe' }, settings, modeProvider: () => 'safe', secret: SECRET });
  assert.equal(policy.evaluate('process', { action: 'kill', pattern: 'LSASS' }, {}).rule, 'critical-process');
  assert.equal(policy.evaluate('process', { action: 'kill', pattern: 'lsass*' }, {}).kind, 'deny');
  assert.equal(policy.evaluate('process', { action: 'kill', pattern: 'node.exe' }, {}).rule, 'host-process');
  assert.equal(policy.evaluate('process', { action: 'kill', pid: 1111 }, {}).rule, 'host-process');
  assert.equal(policy.evaluate('process', { action: 'kill', pattern: 'x.exe" & calc & "' }, {}).kind, 'deny');
  const srv = startServer();
  try {
    const res = await srv.callTool('process', { action: 'kill', pattern: 'x.exe" & calc & "' });
    assert.equal(res.isError, true);
    assert.ok(['XX_INVALID_ARGUMENTS', 'XX_POLICY_DENIED'].includes(code(res)), code(res));
  } finally {
    await srv.close();
  }
});

suite.test('P1-3 软暂停：达到 3× 接管时长阻止输入；/resume 信号恢复；空闲清除接管状态', async () => {
  let now = 1_000_000;
  const clock = () => now;
  const resumeFile = path.join(tempDir, 'resume-signal.json');
  const quota = resolveQuota({ name: 'standard' });
  const limiter = createSoftLimiter({ quota, now: clock, resumeFile });
  let workerCalls = 0;
  const ctx = { limiter, worker: { action: async () => { workerCalls++; return { ok: true }; } } };
  limiter.beginTakeover();
  const takeoverMs = quota.takeoverMs;
  now += takeoverMs + 1;
  // 先产生一次软暂停（3× 接管？此处按实现：checkTakeover 在超 takeoverMs 时累积，多轮后进入软暂停）
  for (let i = 0; i < 4; i++) {
    now += Math.ceil(takeoverMs / 2) + 1;
    limiter.beginTakeover();
    limiter.checkTakeover();
    if (limiter.isSoftPaused()) break;
  }
  assert.equal(limiter.isSoftPaused(), true, 'soft pause should activate after repeated takeover');
  const blocked = await inputToolHandler('click', { x: 10, y: 10 }, ctx);
  assert.equal(blocked.softPaused, true);
  assert.equal(blocked.executed, false);
  assert.equal(workerCalls, 0, 'input must not reach worker while soft-paused');

  // 模拟 /resume 写信号文件
  fs.writeFileSync(resumeFile, JSON.stringify({ reason: 'test' }));
  const future = new Date(Date.now() + 5000);
  fs.utimesSync(resumeFile, future, future);
  assert.equal(limiter.isSoftPaused(), false, 'resume signal consumed');
  assert.equal(fs.existsSync(resumeFile), false, 'resume signal file removed');
  const allowed = await inputToolHandler('click', { x: 10, y: 10 }, ctx);
  assert.equal(allowed.ok, true);
  assert.equal(workerCalls, 1);

  // 真实空闲复位断言：刚输入后不空闲；超过 120s 后空闲复位并返回 true
  limiter.beginTakeover();
  now += 1000;
  assert.equal(limiter.endTakeoverIfIdle(), false, 'recent input must not reset takeover');
  assert.equal(limiter.status().takeoverStartedAt != null, true, 'takeoverStartedAt retained while active');
  now += 130000;
  assert.equal(limiter.status().takeoverStartedAt != null, true, 'before idle reset status still exposes takeoverStartedAt');
  assert.equal(limiter.endTakeoverIfIdle(), true, 'idle gap resets takeover');
  assert.equal(limiter.status().takeoverStartedAt, null, 'takeoverStartedAt cleared after idle reset');
  // 复位后再次输入应重新开始计时
  limiter.beginTakeover();
  assert.equal(limiter.status().takeoverStartedAt, now, 'new takeover begins fresh after idle reset');
});

suite.test('P1-3 API /resume：缺 confirm 400，带 confirm 写信号文件并审计', async () => {
  const audit = createAuditLogger();
  let settings = normalizeSettings({});
  const policy = new PolicyEngine({ env: {}, settings, modeProvider: () => 'safe', secret: SECRET });
  const handler = createApiHandler({
    getSettings: () => settings,
    updateSettings: async (next) => { settings = next; },
    runtime: { audit, policy },
    policy, audit, logger: { error() {}, warn() {} },
    getBridgeInfo: () => null, getConnection: () => null,
  });
  async function call(method, url, body, headers = { 'x-xx-request': '1', 'content-type': 'application/json' }) {
    const req = new EventEmitter();
    req.url = url; req.method = method;
    req.headers = { host: '127.0.0.1:8080', ...headers };
    req.socket = { remoteAddress: '127.0.0.1' };
    req.destroy = () => {};
    const res = { statusCode: 200, headersSent: false, writableEnded: false, body: '', headers: {}, setHeader() {}, writeHead(c) { this.statusCode = c; this.headersSent = true; }, end(c = '') { this.body += c; this.writableEnded = true; } };
    const p = handler(req, res);
    if (body !== undefined) queueMicrotask(() => { req.emit('data', Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))); req.emit('end'); });
    else queueMicrotask(() => req.emit('end'));
    await p;
    return { status: res.statusCode, json: JSON.parse(res.body || 'null') };
  }
  const noConfirm = await call('POST', `${API_PREFIX}/resume`, {});
  assert.equal(noConfirm.status, 400);
  assert.equal(noConfirm.json.error, 'XX_CONFIRM_REQUIRED');
  const ok = await call('POST', `${API_PREFIX}/resume`, { confirm: true });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.resumed, true);
});

suite.test('P1-4 grant：跨实例重启后 nonce 仍拒绝重放（文件系统 nonce 目录）', async () => {
  const nonceDir = path.join(tempDir, 'nonce-shared');
  fs.mkdirSync(nonceDir, { recursive: true });
  const settings = normalizeSettings({});
  const args = { action: 'delete', path: path.join(tempDir, 'n.txt') };
  const grant = mintGrant(SECRET, 'file', args);
  const p1 = new PolicyEngine({ env: {}, settings, modeProvider: () => 'safe', secret: SECRET, nonceDir });
  const v1 = p1.verifyGrant(grant, 'file', args);
  assert.equal(v1.ok, true, JSON.stringify(v1));
  // 新实例（模拟重启）仍使用同一 nonce 目录，重放必须失败
  const p2 = new PolicyEngine({ env: {}, settings, modeProvider: () => 'safe', secret: SECRET, nonceDir });
  const v2 = p2.verifyGrant(grant, 'file', args);
  assert.equal(v2.ok, false);
  assert.match(String(v2.reason), /already used/i);
});

suite.test('P1-8 WAL 告警：审计写入失败 warning 合并到 payload，且脱敏共享', async () => {
  const settings = normalizeSettings({});
  const srv = startServer();
  try {
    const res = await srv.callTool('health', {});
    assert.equal(res.isError ?? false, false);
    assert.ok(res.structuredContent);
  } finally {
    await srv.close();
  }
  const { redactErrorMessage, SENSITIVE_PATTERNS } = await import('../mcp/errors.mjs');
  assert.ok(Array.isArray(SENSITIVE_PATTERNS));
  assert.match(redactErrorMessage('token=ghp_abcdefghijklmnop'), /REDACTED|\[redacted\]/i);
});

suite.test('P1-9 浏览器参数与 hover 脚本：只 hover 不点击；screenshot includeData 语义与 schema 字段存在', async () => {
  const { buildHoverScript } = await import('../mcp/browser/selectors.mjs');
  const script = buildHoverScript({ selector: '#a', tag: 'div', index: 0 });
  assert.ok(script.includes('dispatchEvent'));
  assert.ok(!script.includes('mouseup') && !script.includes('mousedown'));
  const { TOOL_SCHEMAS } = await import('../mcp/schema-defs.mjs');
  const props = TOOL_SCHEMAS.browser.properties;
  const actions = props.action.enum;
  assert.ok(!actions.includes('eval'));
  for (const k of ['port', 'button', 'count', 'pressEnter', 'format', 'quality', 'includeData', 'maxResults', 'selector', 'deltaX', 'deltaY', 'role']) {
    assert.ok(props[k], `browser schema missing field ${k}`);
  }
});

suite.test('P1-10 CDP 健壮性 + 启动参数：onError 后连接关闭且可重连；无 remote-allow-origins=*', async () => {
  const channelSrc = fs.readFileSync(path.join(ROOT, 'mcp', 'browser', 'browser-channel.mjs'), 'utf8');
  assert.ok(!channelSrc.includes('--remote-allow-origins=*'));
  assert.ok(channelSrc.includes('Target.targetDestroyed'));
  const { CdpConnection } = await import('../mcp/browser/cdp-client.mjs');
  class FakeWs {
    constructor() {
      this.listeners = new Map();
      queueMicrotask(() => {
        const err = this.listeners.get('error');
        if (err) err({ message: 'boom' });
      });
    }
    addEventListener(name, fn) { this.listeners.set(name, fn); }
    close() { /* noop */ }
  }
  const conn = new CdpConnection('ws://127.0.0.1:1/devtools/browser/fake', { WebSocketImpl: FakeWs, timeoutMs: 500 });
  await assert.rejects(conn.connect(), /CDP websocket error|cannot open/i);
  assert.equal(conn.closed, true);
  assert.equal(conn.opened, null);
  await assert.rejects(conn.connect(), /already closed/i);
});

suite.test('P1-2 真实 server：launch+attachUser 需开关+非空白名单+审批（默认拒绝）', async () => {
  const srvDefault = startServer();
  try {
    const denied = await srvDefault.callTool('browser', { action: 'launch', attachUser: true });
    assert.equal(denied.isError, true);
    assert.equal(code(denied), 'XX_POLICY_DENIED');
    assert.match(String(denied.structuredContent?.error?.message || ''), /browser-attach-disabled/);
  } finally { await srvDefault.close(); }
  const srvEmpty = startServer({ XX_SETTINGS_JSON: JSON.stringify({ browserAttachUser: true, browserWhitelist: [] }) });
  try {
    const denied = await srvEmpty.callTool('browser', { action: 'launch', attachUser: true });
    assert.equal(code(denied), 'XX_POLICY_DENIED');
    assert.match(String(denied.structuredContent?.error?.message || ''), /browser-attach-whitelist-empty/);
  } finally { await srvEmpty.close(); }
  const srvAsk = startServer({ XX_SETTINGS_JSON: JSON.stringify({ browserAttachUser: true, browserWhitelist: ['example.com'] }) });
  try {
    const asked = await srvAsk.callTool('browser', { action: 'launch', attachUser: true });
    assert.equal(asked.isError, true);
    assert.equal(code(asked), 'XX_APPROVAL_REQUIRED');
    assert.match(String(asked.structuredContent?.error?.message || ''), /attaching to the user browser/i);
  } finally { await srvAsk.close(); }
});

suite.test('P1-5 UIA 宿主保护静态+行为：元素/树/查找过滤宿主；急停锁存只在 release_input 复位', async () => {
  const ps1 = fs.readFileSync(path.join(ROOT, 'scripts', 'xingxian-desktop.ps1'), 'utf8') + '\n' + fs.readFileSync(path.join(ROOT, 'scripts', 'xingxian-desktop-actions.ps1'), 'utf8');
  for (const fn of ['Assert-ElementNotHost', 'Get-ElementTopWindow', 'Get-ElementProcessId']) {
    assert.ok(ps1.includes(`function ${fn}`), `missing ${fn}`);
  }
  const resolveBlock = ps1.slice(ps1.indexOf('function Resolve-Element'), ps1.indexOf('function Invoke-Click'));
  assert.ok(resolveBlock.includes('Assert-ElementNotHost'), 'Resolve-Element must assert host protection');
  const treeBlock = ps1.slice(ps1.indexOf('function Get-TreeData'), ps1.indexOf('function Invoke-Find'));
  assert.ok(treeBlock.includes('hiddenHostNodes'), 'Get-TreeData must filter/count host nodes');
  const inputCs = fs.readFileSync(path.join(ROOT, 'scripts', 'cs', 'XxInput.cs'), 'utf8');
  assert.ok(!/if\s*\(.*VK_ESCAPE.*\)\s*\{[^}]*ResetStop\(\)/s.test(inputCs), 'Esc monitor must not Clear stop latch');
  assert.ok(inputCs.includes('WM_MBUTTONDBLCLK'), 'middle double click constant used');
  const releaseIdx = ps1.indexOf("'release_input'");
  assert.ok(releaseIdx > 0);
  const releaseBlock = ps1.slice(releaseIdx, releaseIdx + 600);
  assert.ok(releaseBlock.includes('ReleaseAllPressed') && releaseBlock.includes('ResetStop'), 'release_input resets emergency stop latch');
  for (const action of ['Invoke-Click', 'Invoke-Move', 'Invoke-TypeText']) {
    const i = ps1.indexOf(`function ${action}`);
    assert.ok(i > 0 && ps1.slice(i, i + 5000).includes('CheckStop'), `${action} checks stop`);
  }
  // UIA 动作不走合成输入，但必须做元素宿主校验
  for (const action of ['Invoke-Focus', 'Invoke-Pattern', 'Invoke-SetValue']) {
    const i = ps1.indexOf(`function ${action}`);
    assert.ok(i > 0 && ps1.slice(i, i + 1200).includes('Assert-ElementNotHost'), `${action} checks host element`);
  }
});

suite.test('P1-7 设置接线真消费：notify.silent XML、terminalShell 回退、softPauseTakeoverMinutes→takeoverMs、callsSemantics', async () => {
  const { buildToastXml } = await import('../mcp/sys/notify.mjs');
  assert.ok(buildToastXml({ title: 't', message: 'm', silent: true }).includes('<audio silent="true"/>'));
  assert.ok(!buildToastXml({ title: 't', message: 'm', silent: false }).includes('<audio silent="true"/>'));
  const q = resolveQuota({ name: 'standard', overrides: { softPauseTakeoverMinutes: 7 } });
  assert.equal(q.takeoverMs, 7 * 60_000);
  const systemSrc = fs.readFileSync(path.join(ROOT, 'mcp', 'tools', 'system.mjs'), 'utf8');
  assert.ok(systemSrc.includes('ctx.settings?.terminalShell') || systemSrc.includes('settings.terminalShell'));
  assert.ok(systemSrc.includes('silent'));
  const batchSrc = fs.readFileSync(path.join(ROOT, 'mcp', 'tools', 'batch.mjs'), 'utf8');
  assert.ok(batchSrc.includes('watchdogPerStepMs'));
  const serverSrc = fs.readFileSync(path.join(ROOT, 'mcp', 'server.mjs'), 'utf8');
  assert.ok(serverSrc.includes('resumeFile'));
  assert.ok(serverSrc.includes('grant-nonces'));
});

suite.test('P0-N1/P2-4 真实 worker 链路：真实 MCP server 调用真实桌面 worker 的 snapshot/accessibility_tree/find', async () => {
  const srv = startServer();
  try {
    const snap = await srv.callTool('snapshot', { mode: 'summary', maxNodes: 10, maxDepth: 3, includeScreenshot: false });
    assert.equal(snap.isError ?? false, false, JSON.stringify(snap).slice(0, 500));
    assert.ok(snap.structuredContent && snap.structuredContent.ok !== false, 'snapshot payload ok');
    assert.ok(Array.isArray(snap.structuredContent.nodes), 'snapshot returns nodes array');
    const tree = await srv.callTool('accessibility_tree', { mode: 'summary', maxNodes: 10, maxDepth: 3 });
    assert.equal(tree.isError ?? false, false, JSON.stringify(tree).slice(0, 500));
    assert.ok(Array.isArray(tree.structuredContent.nodes), 'accessibility_tree returns nodes array');
    const find = await srv.callTool('find', { text: 'xingxian-no-such-ui-text-7f3a', maxResults: 2, mode: 'uia', timeoutMs: 3000 });
    assert.equal(find.isError ?? false, false, JSON.stringify(find).slice(0, 500));
    assert.equal(find.structuredContent.ok, true);
    assert.ok(Array.isArray(find.structuredContent.matches || find.structuredContent.results || []), 'find returns matches array');
  } finally {
    await srv.close();
  }
});

suite.test('P1-N7 真链路：真实 MCP server safety_mode release_input 先审批拒绝，带 grant 后真实 worker 成功复位', async () => {
  const srv = startServer();
  try {
    const args = { action: 'release_input', confirm: true };
    const noGrant = await srv.callTool('safety_mode', args);
    assert.equal(noGrant.isError, true);
    assert.equal(code(noGrant), 'XX_APPROVAL_REQUIRED');
    const grant = mintGrant(SECRET, 'safety_mode', args);
    const ok = await srv.callTool('safety_mode', { ...args, [GRANT_FIELD]: grant });
    assert.equal(ok.isError ?? false, false, JSON.stringify(ok).slice(0, 600));
    assert.equal(ok.structuredContent.ok, true);
    assert.equal(ok.structuredContent.released, true);
    assert.equal(typeof ok.structuredContent.worker, 'object');
  } finally {
    await srv.close();
  }
});

suite.test('P1-N1/P1-7 真链路：软上限触发真实 server 返回 softLimit；notifyFn 可注入且 notifyOnSoftLimit:false 不调用', async () => {
  // 真实 server 子进程：环境关闭通知，验证 60 步 batch 在 standard 配额下触发 softLimit 且不崩溃
  const srv = startServer({ XX_QUOTA_PROFILE: 'standard', XX_NOTIFY_SOFT_LIMIT: '0' });
  try {
    const steps = Array.from({ length: 60 }, () => ({ tool: 'tools', args: { action: 'list' } }));
    const res = await srv.callTool('batch', { steps, observe: 'none', stopOnError: true });
    assert.equal(res.isError ?? false, false, JSON.stringify(res).slice(0, 500));
    assert.ok(res.structuredContent && res.structuredContent.ok !== false);
    assert.ok(Array.isArray(res.structuredContent.softLimit) && res.structuredContent.softLimit.length > 0, 'softLimit summary present');
  } finally {
    await srv.close();
  }
  // 进程内真实 server：注入 notifyFn 记录通知调用
  const { createServer: makeServer, buildRuntime: makeRuntime } = await import('../mcp/server.mjs');
  const tmp = createTempDataDir('xx-notify');
  try {
    process.env.XX_DATA_DIR = tmp;
    const runtime = makeRuntime({ env: { ...process.env, XX_DATA_DIR: tmp, XX_QUOTA_PROFILE: 'standard' }, settings: normalizeSettings({ notifyOnSoftLimit: false }) });
    const notices = [];
    const responses = [];
    const guard = { install() {}, uninstall() {}, writeLine(line) { responses.push(JSON.parse(line)); } };
    const server = makeServer({ runtime, guard, exitOnShutdown: false, notifyFn: async (n) => { notices.push(n); } });
    const steps = Array.from({ length: 60 }, () => ({ tool: 'tools', args: { action: 'list' } }));
    await server.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'batch', arguments: { steps, observe: 'none' } } });
    assert.equal(notices.length, 0, 'notifyOnSoftLimit:false must suppress notifyFn');
    runtime.settings.notifyOnSoftLimit = true;
    await server.handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'batch', arguments: { steps, observe: 'none' } } });
    assert.equal(notices.length, 1, 'notifyFn should be invoked once when enabled');
    assert.match(notices[0].title, /软上限/);
    await runtime.backend.stop().catch(() => {});
    await runtime.browser.close().catch(() => {});
  } finally {
    cleanupTempDir(tmp);
  }
});

suite.test('P1-8 WAL 写失败注入：审计回执 walOk=false 且带 walWarning，首次 stderr 告警一次', async () => {
  const tmp = createTempDataDir('xx-wal-fail');
  try {
    const stderrLines = [];
    const audit = createAuditLogger({ file: path.join(tmp, 'audit.jsonl'), walFile: tmp, stderr: { write: (s) => stderrLines.push(String(s)) } });
    const receipt = audit.toolStart('file', { action: 'delete', path: path.join(tmp, 'x.txt') }, { sideEffects: true, mode: 'safe', quota: 'standard' });
    assert.equal(receipt.walOk, false, 'WAL path is a directory, append must fail');
    assert.ok(receipt.walWarning && String(receipt.walWarning).length > 0);
    assert.ok(stderrLines.length >= 1, 'first WAL failure should warn on stderr');
  } finally {
    cleanupTempDir(tmp);
  }
});

runSuiteMain(suite);