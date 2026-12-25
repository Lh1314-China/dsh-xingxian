// 星弦 · 维护者接手修复回归：P1-F1（Runtime approvalSecret + Host 扩展桥代理）与 P1-F2（tabKey 绑定）
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createSuite, runSuiteMain, ROOT, createTempDataDir, cleanupTempDir } from './helpers.mjs';
import { buildRuntime, createServer } from '../mcp/server.mjs';
import { resetDataRootCache } from '../mcp/paths.mjs';
import { browserToolHandler } from '../mcp/tools/browser-tool.mjs';
import { signReplayApproval, prepareHostExtensionReplayBinding } from '../mcp/workflow/extension-replay.mjs';
import { GRANT_FIELD, mintGrant } from '../mcp/policy.mjs';

const suite = createSuite('extension-replay-wiring');
const tempDirs = [];
process.on('exit', () => { for (const d of tempDirs) cleanupTempDir(d); });

function fakeGuard() {
  const lines = [];
  return {
    lines,
    guard: { install() {}, uninstall() {}, writeLine(line) { lines.push(line); } },
    parse() { return lines.map((l) => { try { return JSON.parse(l); } catch { return { raw: l }; } }); },
  };
}

const SECRET = 'host-secret-wiring-0123456789';
const WORKFLOW = {
  kind: 'xingxian-extension-demo-workflow', version: 1, origin: 'https://example.com',
  steps: [{ op: 'click', selector: '#go', documentVersion: 'v1' }], params: [],
};
const BINDING_INPUT = {
  personalReplay: true, browserSource: 'edge-extension', tabKey: '9',
  browserKey: 'bk-9', connectionId: 'c-9', tabOrigin: 'https://example.com',
};

suite.test('P1-F1 真实 buildRuntime+server：XX_APPROVAL_SECRET 接线 + Host /extension/command 代理完成 extension_workflow_replay', async () => {
  const tmp = createTempDataDir('xx-replay-wire');
  tempDirs.push(tmp);
  const seen = [];
  const host = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    let body = {};
    try { body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}; } catch { body = {}; }
    if (req.method === 'GET' && req.url === '/dsh-xingxian/api/extension/status') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, bridge: { connected: true } }));
      return;
    }
    if (req.method === 'POST' && req.url === '/dsh-xingxian/api/extension/command') {
      seen.push({ headers: req.headers, body });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, command: body.command, result: { steps: 1, results: [{ index: 0, op: 'click', ok: true }] } }));
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'NOT_FOUND' }));
  });
  await new Promise((resolve) => host.listen(0, '127.0.0.1', resolve));
  const port = host.address().port;
  const prevData = process.env.XX_DATA_DIR;
  process.env.XX_DATA_DIR = tmp;
  resetDataRootCache();
  // 真实场景：Host 启动桥时 XX_HOST_PORTS 可能还是空串，端口由 host-ports.json 在稍后写入；
  // MCP 子进程必须每次从 XX_HOST_PORT_FILE 读取最新端口，而不是只认启动时的 env。
  const portFile = path.join(tmp, 'host-ports.json');
  fs.writeFileSync(portFile, JSON.stringify({ ports: [String(port)], pending: false }));
  const hostEnv = { ...process.env, XX_DATA_DIR: tmp, XX_APPROVAL_SECRET: SECRET, XX_HOST_PORT_FILE: portFile };
  delete hostEnv.XX_HOST_PORTS;
  const runtime = buildRuntime({ env: hostEnv });
  const fg = fakeGuard();
  const server = createServer({ runtime, guard: fg.guard, exitOnShutdown: false });
  try {
    assert.equal(runtime.approvalSecret, SECRET, 'buildRuntime must read XX_APPROVAL_SECRET');
    assert.equal(typeof runtime.extensionBridge?.call, 'function', 'buildRuntime must expose host extension bridge proxy');
    assert.equal(await runtime.extensionBridge.connected(), true, 'proxy connected() must query Host /extension/status');
    const plan = prepareHostExtensionReplayBinding({ workflow: WORKFLOW, binding: BINDING_INPUT, extensionVersion: '0.2.0' });
    assert.equal(plan.ok, true);
    const signed = signReplayApproval(SECRET, plan.binding, { confirmedBy: 'user' });
    assert.equal(signed.ok, true);
    const args = { action: 'extension_workflow_replay', workflow: WORKFLOW, binding: plan.binding, tabId: '9', approval: signed.approval };
    await server.handleMessage({
      jsonrpc: '2.0', id: 101, method: 'tools/call',
      params: { name: 'browser', arguments: { ...args, [GRANT_FIELD]: mintGrant(SECRET, 'browser', args) } },
    });
    const msg = fg.parse().find((m) => m.id === 101);
    assert.ok(msg, 'server answered');
    assert.notEqual(msg.result.isError, true, JSON.stringify(msg.result).slice(0, 600));
    assert.equal(msg.result.structuredContent.ok, true);
    assert.equal(msg.result.structuredContent.steps, 1);
    const cmd = seen.find((x) => x.body.command === 'workflow_replay_execute');
    assert.ok(cmd, 'host /extension/command must receive workflow_replay_execute');
    assert.equal(cmd.headers['x-xx-request'], '1');
    assert.equal(cmd.body.params.tabId, 9);
    assert.equal(cmd.body.params.binding.tabKey, '9');
    // 没配 secret 时不能在 Runtime 里"有默认密钥"：应为空，verify 会明确拒绝
    const noSecretEnv = { ...process.env, XX_DATA_DIR: tmp, XX_HOST_PORT_FILE: portFile };
    delete noSecretEnv.XX_APPROVAL_SECRET;
    delete noSecretEnv.XX_HOST_PORTS;
    const noSecret = buildRuntime({ env: noSecretEnv });
    try { assert.equal(noSecret.approvalSecret, ''); } finally {
      try { await noSecret.backend.stop(); } catch { /* ignore */ }
      try { await noSecret.browser.close(); } catch { /* ignore */ }
    }
  } finally {
    await new Promise((resolve) => host.close(() => resolve()));
    try { await runtime.backend.stop(); } catch { /* ignore */ }
    try { await runtime.browser.close(); } catch { /* ignore */ }
    if (prevData === undefined) delete process.env.XX_DATA_DIR; else process.env.XX_DATA_DIR = prevData;
    resetDataRootCache();
  }
});

suite.test('P1-F2 绑定 tabKey 必须等于真实 tabId：Host 拒绝且不触达扩展；sw.js 同样校验', async () => {
  const plan = prepareHostExtensionReplayBinding({ workflow: WORKFLOW, binding: BINDING_INPUT, extensionVersion: '0.2.0' });
  assert.equal(plan.ok, true);
  const signed = signReplayApproval(SECRET, plan.binding, { confirmedBy: 'user' });
  assert.equal(signed.ok, true);
  const calls = [];
  const claimsDir = createTempDataDir('xx-replay-claims');
  tempDirs.push(claimsDir);
  const ctx = {
    settings: { browserEnabled: true },
    browser: {},
    approvalSecret: SECRET,
    replayApprovalDir: claimsDir,
    extensionBridge: {
      connected: () => true,
      call: async (command, params) => { calls.push({ command, params }); return { ok: true, result: { steps: 1, results: [] } }; },
    },
  };
  await assert.rejects(
    () => browserToolHandler({ action: 'extension_workflow_replay', workflow: WORKFLOW, binding: plan.binding, tabId: '10', approval: signed.approval }, ctx),
    (e) => e.code === 'WORKFLOW_REPLAY_BINDING_MISMATCH',
  );
  assert.equal(calls.length, 0, 'tabKey mismatch must not reach extension bridge');
  const ok = await browserToolHandler({ action: 'extension_workflow_replay', workflow: WORKFLOW, binding: plan.binding, tabId: '9', approval: signed.approval }, ctx);
  assert.equal(ok.ok, true);
  assert.equal(calls.length, 1);
  // P2-F1：同一 approval 第二次回放必须被拒，即使仍在 10 分钟有效期内、同一 tab。
  await assert.rejects(
    () => browserToolHandler({ action: 'extension_workflow_replay', workflow: WORKFLOW, binding: plan.binding, tabId: '9', approval: signed.approval }, ctx),
    (e) => e.code === 'WORKFLOW_REPLAY_APPROVAL_USED',
  );
  assert.equal(calls.length, 1, 'reused approval must not reach extension bridge');
  // 新签发的新 approval 仍可执行一次（单次性不误伤正常确认）。
  const signed2 = signReplayApproval(SECRET, plan.binding, { confirmedBy: 'user', confirmedAt: Date.now() + 1 });
  assert.equal(signed2.ok, true);
  assert.notEqual(signed2.approval.confirmationDigest, signed.approval.confirmationDigest);
  const ok2 = await browserToolHandler({ action: 'extension_workflow_replay', workflow: WORKFLOW, binding: plan.binding, tabId: '9', approval: signed2.approval }, ctx);
  assert.equal(ok2.ok, true);
  assert.equal(calls.length, 2);
  // P2-F7：扩展桥的 connected() 在真实代理里是 async；不能再把 Promise 当同步布尔。
  const offlineCtx = {
    settings: { browserEnabled: true },
    browser: {},
    approvalSecret: SECRET,
    extensionBridge: {
      connected: async () => false,
      call: async () => { throw new Error('must not call bridge when disconnected'); },
    },
  };
  const statusOffline = await browserToolHandler({ action: 'extension_workflow_status' }, offlineCtx);
  assert.equal(statusOffline.bridgeConnected, false, 'async connected()=false must report bridgeConnected=false');
  await assert.rejects(
    () => browserToolHandler({ action: 'extension_workflow_replay', workflow: WORKFLOW, binding: plan.binding, tabId: '9', approval: signed.approval }, offlineCtx),
    (e) => e.code === 'XX_BROWSER_NOT_ATTACHED',
  );
  const sw = fs.readFileSync(path.join(ROOT, 'extension', 'sw.js'), 'utf8');
  assert.ok(/prepared\.binding\.tabKey[\s\S]{0,180}tabId/.test(sw), 'extension sw.js must enforce binding.tabKey === tabId');
  assert.ok(/WORKFLOW_REPLAY_BINDING_MISMATCH[\s\S]{0,120}tabKey/.test(sw), 'extension sw.js must report tabKey mismatch explicitly');
});

runSuiteMain(suite);
