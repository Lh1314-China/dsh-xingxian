// 星弦 · 测试：DSH Host 插件适配（信任边界 / API 路由 / 策略钩子 / apply 生命周期）
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { createSuite, runSuiteMain, createTempDataDir, cleanupTempDir, rejectsRegex } from './helpers.mjs';
import {
  API_PREFIX, TOOL_PREFIX, shortToolName, isLoopbackRemote, trustedRequest, limitedErrorLog,
  bridgeConfig, installHostPolicy, createApiHandler, apply, SettingsConfig, Config,
} from '../mcp/dsh-plugin.mjs';
import { PolicyEngine, GRANT_FIELD } from '../mcp/policy.mjs';
import { createAuditLogger } from '../mcp/audit.mjs';
import { paths, resetDataRootCache } from '../mcp/paths.mjs';
import { normalizeSettings } from '../mcp/settings.mjs';

const suite = createSuite('dsh-plugin');
let tempDir;

function makeReq({ url = '/', method = 'GET', headers = {}, remote = '127.0.0.1', body = null } = {}) {
  const req = new EventEmitter();
  req.url = url;
  req.method = method;
  req.headers = { host: '127.0.0.1:8080', ...headers };
  req.socket = { remoteAddress: remote };
  req.destroy = () => {};
  if (body !== null) {
    const text = typeof body === 'string' ? body : JSON.stringify(body);
    queueMicrotask(() => { req.emit('data', Buffer.from(text)); req.emit('end'); });
  } else {
    queueMicrotask(() => req.emit('end'));
  }
  return req;
}

function makeRes() {
  const res = {
    statusCode: 200, headersSent: false, writableEnded: false, destroyed: false, body: '', headers: {},
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
    writeHead(code, headers) { this.statusCode = code; this.headersSent = true; Object.assign(this.headers, headers || {}); return this; },
    end(chunk = '') { this.body += chunk; this.writableEnded = true; },
  };
  return res;
}

async function invoke(handler, reqOptions) {
  const req = makeReq(reqOptions);
  const res = makeRes();
  await handler(req, res);
  let json = null;
  try { json = JSON.parse(res.body); } catch { /* ignore */ }
  return { status: res.statusCode, json, res };
}

suite.test('信任边界工具：isLoopbackRemote / trustedRequest / shortToolName / limitedErrorLog', () => {
  assert.equal(isLoopbackRemote('127.0.0.1'), true);
  assert.equal(isLoopbackRemote('::ffff:127.0.0.1'), true);
  assert.equal(isLoopbackRemote('::1'), true);
  assert.equal(isLoopbackRemote('192.168.1.5'), false);
  assert.equal(isLoopbackRemote(''), false);
  assert.equal(isLoopbackRemote(undefined), false);
  assert.equal(shortToolName(`${TOOL_PREFIX}file`), 'file');
  assert.equal(shortToolName('mcp__other__file'), null);
  assert.equal(shortToolName('file'), null);
  assert.equal(TOOL_PREFIX, 'mcp__xingxian__');
  assert.equal(API_PREFIX, '/dsh-xingxian/api');

  const base = { socket: { remoteAddress: '127.0.0.1' }, headers: { host: '127.0.0.1:8080' } };
  assert.equal(trustedRequest(base).ok, true);
  assert.equal(trustedRequest({ ...base, socket: { remoteAddress: '10.0.0.2' } }).ok, false);
  assert.equal(trustedRequest({ ...base, headers: { host: 'evil.com' } }).ok, false);
  assert.equal(trustedRequest({ ...base, headers: { host: '127.0.0.1:8080', 'sec-fetch-site': 'cross-site' } }).ok, false);
  assert.equal(trustedRequest({ ...base, headers: { host: '127.0.0.1:8080', origin: 'http://127.0.0.1:8080' } }).ok, true);
  assert.equal(trustedRequest({ ...base, headers: { host: '127.0.0.1:8080', origin: 'http://evil.com' } }).ok, false);
  assert.equal(trustedRequest({ ...base, headers: { host: '127.0.0.1:8080', origin: 'file:///x' } }).ok, false);
  assert.equal(trustedRequest(base, { requireWrite: true }).ok, false);
  assert.equal(trustedRequest({ ...base, headers: { host: '127.0.0.1:8080', 'x-xx-request': '1', 'content-type': 'application/json; charset=utf-8' } }, { requireWrite: true }).ok, true);
  assert.equal(trustedRequest({ ...base, headers: { host: '127.0.0.1:8080', 'x-xx-request': '1', 'content-type': 'text/plain' } }, { requireWrite: true }).ok, false);

  const logs = [];
  const logger = { error: (e) => logs.push(String(e?.message ?? e)) };
  let now = 1000;
  const limited = limitedErrorLog(logger, 60000, () => now);
  for (let i = 0; i < 10; i++) limited(new Error('same-error'));
  assert.equal(logs.length, 1);
  now += 60001;
  limited(new Error('same-error'));
  assert.equal(logs.length, 2);
  limited(new Error('other-error'));
  assert.equal(logs.length, 3);
});

suite.test('bridgeConfig 输出 XX_* 环境变量与超时', () => {
  const s = normalizeSettings({ toolPreset: 'lite', quotaProfile: 'standard', browserHeadless: true });
  const runtime = { dataRoot: 'C:\\data', configFile: 'C:\\data\\cfg.json', hostPortFile: 'C:\\data\\ports.json', approvalSecret: 'secret', hostPids: [1, 2], hostExe: 'node.exe', hostPorts: ['8080'] };
  const cfg = bridgeConfig(s, runtime);
  assert.equal(cfg.env.XX_DATA_DIR, 'C:\\data');
  assert.equal(cfg.env.XX_APPROVAL_SECRET, 'secret');
  assert.equal(cfg.env.XX_HOST_PIDS, '1,2');
  assert.equal(cfg.env.XX_HOST_PORTS, '8080');
  assert.equal(cfg.env.XX_QUOTA_PROFILE, 'standard');
  assert.equal(cfg.env.XX_TOOL_PRESET, 'lite');
  assert.equal(cfg.env.XX_BROWSER_HEADLESS, '1');
  assert.equal(cfg.command, process.execPath);
  assert.ok(cfg.args?.some((a) => String(a).endsWith('server.mjs')));
  assert.equal(cfg.serverName, 'xingxian');
  assert.ok(cfg.toolCallTimeoutMs >= 1000);
});

suite.test('createApiHandler：只读路由/写路由信任校验/参数校验/审计', async () => {
  let settings = normalizeSettings({ toolMode: 'full' });
  const audit = createAuditLogger();
  const policy = new PolicyEngine({ env: {}, settings, modeProvider: () => 'safe', secret: 'sec' });
  const calls = [];
  const handler = createApiHandler({
    getSettings: () => settings,
    updateSettings: async (next) => { calls.push(next); settings = next; },
    runtime: { audit, policy },
    policy, audit, logger: { error() {}, warn() {} },
    getBridgeInfo: () => ({ runningKey: 'k' }),
    getConnection: () => null,
  });
  const status = await invoke(handler, { url: `${API_PREFIX}/status` });
  assert.equal(status.status, 200);
  assert.equal(status.json.ok, true);
  assert.equal(status.json.plugin.name, 'dsh-xingxian');
  assert.equal(status.json.plugin.title, '星弦');
  assert.equal(status.json.settings.toolMode, 'full');
  assert.ok(status.json.settings.enabledToolCount >= 37);

  const forbidden = await invoke(handler, { url: `${API_PREFIX}/status`, remote: '8.8.8.8' });
  assert.equal(forbidden.status, 403);
  assert.equal(forbidden.json.error, 'XX_HOST_REQUEST_FORBIDDEN');

  const settingsGet = await invoke(handler, { url: `${API_PREFIX}/settings` });
  assert.equal(settingsGet.status, 200);
  assert.equal(settingsGet.json.ok, true);
  assert.ok(settingsGet.json.metadata);

  const diag = await invoke(handler, { url: `${API_PREFIX}/diagnostics` });
  assert.equal(diag.status, 200);
  assert.equal(diag.json.diagnostics.platform, process.platform);
  assert.equal(diag.json.diagnostics.hostPid, process.pid);

  // 写路由缺头 403
  const noHeader = await invoke(handler, { url: `${API_PREFIX}/mode`, method: 'POST', body: { mode: 'free' } });
  assert.equal(noHeader.status, 403);
  const writeHeaders = { 'x-xx-request': '1', 'content-type': 'application/json' };
  const noConfirm = await invoke(handler, { url: `${API_PREFIX}/mode`, method: 'POST', headers: writeHeaders, body: { mode: 'free' } });
  assert.equal(noConfirm.status, 400);
  assert.equal(noConfirm.json.error, 'XX_CONFIRM_REQUIRED');
  const tooBig = await invoke(handler, { url: `${API_PREFIX}/mode`, method: 'POST', headers: writeHeaders, body: JSON.stringify({ mode: 'safe', confirm: true, pad: 'x'.repeat(5000) }) });
  assert.equal(tooBig.status, 413);
  const badMode = await invoke(handler, { url: `${API_PREFIX}/mode`, method: 'POST', headers: writeHeaders, body: { mode: 'turbo', confirm: true } });
  assert.equal(badMode.status, 400);
  assert.equal(badMode.json.error, 'XX_INVALID_ARGUMENTS');
  const badJson = await invoke(handler, { url: `${API_PREFIX}/mode`, method: 'POST', headers: writeHeaders, body: '{bad' });
  assert.equal(badJson.status, 400);
  assert.equal(badJson.json.error, 'XX_BAD_REQUEST');

  const quotaBad = await invoke(handler, { url: `${API_PREFIX}/quota`, method: 'POST', headers: writeHeaders, body: { profile: 'bogus', confirm: true } });
  assert.equal(quotaBad.status, 400);

  // 写 settings：quotaProfile 被剥离
  const patch = await invoke(handler, { url: `${API_PREFIX}/settings`, method: 'POST', headers: writeHeaders, body: { patch: { toolPreset: 'lite', quotaProfile: 'standard' }, confirm: true } });
  assert.equal(patch.status, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].toolPreset, 'lite');
  assert.notEqual(calls[0].quotaProfile, 'standard');

  // /resume：confirm 必须，写入恢复信号文件
  const resumeNoConfirm = await invoke(handler, { url: `${API_PREFIX}/resume`, method: 'POST', headers: writeHeaders, body: {} });
  assert.equal(resumeNoConfirm.status, 400);
  assert.equal(resumeNoConfirm.json.error, 'XX_CONFIRM_REQUIRED');
  const resumeOk = await invoke(handler, { url: `${API_PREFIX}/resume`, method: 'POST', headers: writeHeaders, body: { confirm: true } });
  assert.equal(resumeOk.status, 200);
  assert.equal(resumeOk.json.resumed, true);
  assert.ok(fs.existsSync(resumeOk.json.signalFile));

  const notFound = await invoke(handler, { url: `${API_PREFIX}/nope` });
  assert.equal(notFound.status, 404);
  assert.equal(notFound.json.error, 'XX_NOT_FOUND');

  const auditRes = await invoke(handler, { url: `${API_PREFIX}/audit?limit=5` });
  assert.equal(auditRes.status, 200);
  assert.equal(auditRes.json.ok, true);
  assert.ok(Array.isArray(auditRes.json.records));
});

suite.test('installHostPolicy：deny / ask+grant 注入 / 参数篡改拒绝 / 非星弦工具透传', async () => {
  const hooks = {};
  const ctx = {
    on(name, fn) { hooks[name] = fn; return () => { hooks[name] = null; }; },
  };
  const settings = normalizeSettings({});
  const policy = new PolicyEngine({ env: {}, settings, modeProvider: () => 'safe', secret: 'approval-secret' });
  const audit = createAuditLogger();
  const hostPolicy = installHostPolicy(ctx, { policy, settingsProvider: () => settings, runtime: { audit, approvalSecret: 'approval-secret' } });
  const pre = hooks['tools/pre-execute'];
  const execHook = hooks['tools/execute'];
  assert.equal(typeof pre, 'function');
  assert.equal(typeof execHook, 'function');

  // 非星弦工具透传
  const passthrough = await pre({ name: 'mcp__other__x', arguments: {} }, async () => ({ kind: 'allow' }));
  assert.deepEqual(passthrough, { kind: 'allow' });

  // deny
  const denied = await pre({ name: `${TOOL_PREFIX}file`, arguments: { action: 'read', path: '\\\\server\\share\\x' } }, async () => ({ kind: 'allow' }));
  assert.equal(denied.kind, 'deny');
  assert.match(denied.reason, /XX_POLICY_DENIED/);
  assert.match(denied.reason, /unc-path/);
  assert.ok(denied.displayReason.includes('星弦拒绝'));

  // forgery deny
  const forged = await pre({ name: `${TOOL_PREFIX}file`, arguments: { action: 'read', path: 'C:\\Temp\\x', [GRANT_FIELD]: 'fake' } }, async () => ({ kind: 'allow' }));
  assert.equal(forged.kind, 'deny');
  assert.match(forged.reason, /grant-forged/);

  // allow 透传
  let called = 0;
  const allowed = await pre({ name: `${TOOL_PREFIX}tools`, arguments: {} }, async () => { called++; return { kind: 'allow' }; });
  assert.equal(allowed.kind, 'allow');
  assert.equal(called, 1);

  // ask -> 下游允许 -> 返回 ask；execute 注入 grant 并恢复参数
  const deleteArgs = { action: 'delete', path: 'C:\\Temp\\del.txt' };
  const exec = { name: `${TOOL_PREFIX}file`, arguments: deleteArgs };
  const asked = await pre(exec, async () => ({ kind: 'allow' }));
  assert.equal(asked.kind, 'ask');
  assert.match(asked.reason, /XX_APPROVAL_REQUIRED/);
  assert.match(asked.reason, /file-delete/);
  let seenArgs = null;
  const result = await execHook(exec, async () => { seenArgs = { ...exec.arguments }; return { kind: 'allow' }; });
  assert.deepEqual(result, { kind: 'allow' });
  assert.ok(seenArgs[GRANT_FIELD], 'grant token injected');
  assert.ok(String(seenArgs[GRANT_FIELD]).includes('.'));
  assert.equal(Object.hasOwn(exec.arguments, GRANT_FIELD), false, '参数在 execute 后恢复');
  const verified = policy.verifyGrant(seenArgs[GRANT_FIELD], 'file', { ...deleteArgs, [GRANT_FIELD]: seenArgs[GRANT_FIELD] });
  assert.equal(verified.ok, true, JSON.stringify(verified));

  // 审批后篡改参数
  const exec2 = { name: `${TOOL_PREFIX}file`, arguments: { action: 'delete', path: 'C:\\Temp\\a.txt' } };
  await pre(exec2, async () => ({ kind: 'allow' }));
  exec2.arguments = { action: 'delete', path: 'C:\\Temp\\b.txt' };
  await rejectsRegex(() => execHook(exec2, async () => ({ kind: 'allow' })), /arguments changed after approval/);

  // 下游 deny：ask 被覆盖为 deny
  const exec3 = { name: `${TOOL_PREFIX}file`, arguments: { action: 'delete', path: 'C:\\Temp\\c.txt' } };
  const downstreamDeny = await pre(exec3, async () => ({ kind: 'deny', reason: 'host says no' }));
  assert.deepEqual(downstreamDeny, { kind: 'deny', reason: 'host says no' });

  hostPolicy.dispose();
  assert.equal(hooks['tools/pre-execute'], null);
  assert.equal(hooks['tools/execute'], null);
});

suite.test('apply：假 Cordis ctx 端到端（设置命名空间 / 路由注册 / 钩子 / 首次数据文件 / 清理）', async () => {
  tempDir = createTempDataDir('xx-host');
  const disposers = [];
  const routes = new Map();
  const hooks = {};
  let registeredScope = null;
  const settingsService = {
    get: () => ({}),
    register: (ns, schema, opts) => {
      const watchers = [];
      const scope = {
        ns, schema, opts,
        value: opts.base,
        get() { return this.value; },
        async update(next) { this.value = normalizeSettings(next); for (const w of watchers) w(this.value); },
        watch(fn) { watchers.push(fn); return () => { const i = watchers.indexOf(fn); if (i >= 0) watchers.splice(i, 1); }; },
      };
      registeredScope = scope;
      return scope;
    },
  };
  const webServer = {
    port: 43210,
    register(route) { routes.set(route.path, route.handler); return () => routes.delete(route.path); },
  };
  const logs = [];
  const logger = { info: (...a) => logs.push(['info', a.join(' ')]), warn: (...a) => logs.push(['warn', a.join(' ')]), error: (e) => logs.push(['error', String(e?.message ?? e)]) };
  const ctx = {
    logger,
    fiber: { entry: { options: { config: {} } }, value: {} },
    on(name, fn) { hooks[name] = fn; return () => { hooks[name] = null; }; },
    effect(fn) {
      try {
        const dispose = fn();
        if (typeof dispose === 'function') disposers.push(dispose);
      } catch (error) { logs.push(['effect-error', String(error?.message ?? error)]); }
    },
    inject(names, cb) {
      const services = {};
      for (const n of names) {
        if (n === 'settings') services.settings = settingsService;
        if (n === 'webServer') services.webServer = webServer;
      }
      cb({ ...ctx, settings: services.settings, webServer: services.webServer });
    },
  };
  try {
    await apply(ctx, { toolPreset: 'lite', computerUseEnabled: true, desktopEnabled: true, browserEnabled: true });
    assert.ok(registeredScope, '注册了 settings 命名空间');
    assert.equal(registeredScope.ns, 'xingxian');
    const routePaths = [...routes.keys()].sort();
    assert.ok(routePaths.includes(API_PREFIX));
    assert.ok(routePaths.includes(`${API_PREFIX}/status`));
    assert.ok(routePaths.includes(`${API_PREFIX}/settings`));
    assert.ok(routePaths.includes(`${API_PREFIX}/mode`));
    assert.ok(routePaths.includes(`${API_PREFIX}/quota`));
    assert.ok(routePaths.includes(`${API_PREFIX}/audit`));
    assert.ok(routePaths.includes(`${API_PREFIX}/diagnostics`));
    assert.equal(typeof hooks['tools/pre-execute'], 'function');
    assert.equal(typeof hooks['tools/execute'], 'function');
    assert.ok(fs.existsSync(paths.modeFile()), '首次创建了 mode 文件');
    assert.ok(fs.existsSync(paths.quotaFile()), '首次创建了 quota 文件');
    assert.ok(fs.existsSync(paths.settingsFile()), '写入 settings 文件');
    const modeDoc = fs.readFileSync(paths.modeFile(), 'utf8');
    assert.match(modeDoc, /safe/);

    // 路由可用（经注册表拿到的 handler）
    const statusHandler = routes.get(`${API_PREFIX}/status`);
    const res = await invoke(statusHandler, { url: `${API_PREFIX}/status` });
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);
    assert.equal(res.json.plugin.title, '星弦');
    assert.ok(res.json.paths.modeFile);
    const forb = await invoke(statusHandler, { url: `${API_PREFIX}/status`, headers: { host: 'evil.com' } });
    assert.equal(forb.status, 403);

    // 钩子走真实 policy：删除文件需审批
    const exec = { name: `${TOOL_PREFIX}file`, arguments: { action: 'delete', path: path.join(tempDir, 'x.txt') } };
    const verdict = await hooks['tools/pre-execute'](exec, async () => ({ kind: 'allow' }));
    assert.equal(verdict.kind, 'ask');

    // 修改设置：经 scope.update -> watcher -> applySettings（无桥模块会记录错误但不崩）
    await registeredScope.update({ ...registeredScope.get(), toolPreset: 'full' });
    await new Promise((resolve) => setTimeout(resolve, 60));
    const resAfter = await invoke(statusHandler, { url: `${API_PREFIX}/status` });
    assert.equal(resAfter.json.settings.toolPreset, 'full');
    const errorLogs = logs.filter((l) => l[0] === 'error').map((l) => l[1]).join('\n');
    assert.match(errorLogs, /dsh-mcp-client|Cannot find package|ERR_MODULE_NOT_FOUND/i);

    // 触发清理
    for (const d of disposers.reverse()) { try { d(); } catch { /* ignore */ } }
    assert.equal(hooks['tools/pre-execute'], null);
    assert.equal(routes.size, 0, '路由随清理注销');
  } finally {
    cleanupTempDir(tempDir);
    resetDataRootCache();
  }
});

runSuiteMain(suite);