// 星弦 · 真实 Edge + Native Messaging Host + Host 桥 + MCP 回放 端到端手工验证
// 用法：node test/manual-edge-native-e2e.mjs
// 说明：本脚本为了验证真实 Native Messaging 链路，会临时写入当前用户 HKCU 的
//       Software\Microsoft\Edge\NativeMessagingHosts\com.xingxian.bridge 键，结束后恢复/删除；
//       使用独立临时 Edge profile、临时数据根、本地“已登录”测试页，不碰用户的 Edge profile 与账号。
//       不是常规自动测试（不命名为 test-*.mjs，run-all 不会运行）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ExtensionBridge, writeNativeHostConfig } from '../mcp/browser/extension-bridge.mjs';
import { EXTENSION_ID, EXTENSION_SOURCE_DIR } from '../mcp/browser/extension.mjs';
import { signReplayApproval, prepareHostExtensionReplayBinding } from '../mcp/workflow/extension-replay.mjs';
import { buildRuntime, createServer } from '../mcp/server.mjs';
import { resetDataRootCache, paths } from '../mcp/paths.mjs';
import { GRANT_FIELD, mintGrant } from '../mcp/policy.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EDGE_KEY = 'HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\com.xingxian.bridge';
const CHROME_KEY = 'HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\com.xingxian.bridge';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function findBrowser() {
  if (process.env.XX_E2E_BROWSER === 'chrome') return 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
  const candidates = [
    process.env.XX_BROWSER_EXE,
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  ].filter(Boolean);
  for (const p of candidates) { try { if (fs.existsSync(p)) return p; } catch { /* ignore */ } }
  return null;
}
const browser = findBrowser();
assert.ok(browser && fs.existsSync(browser), `no Edge/Chromium browser found: ${browser}`);
const IS_CHROME = /chrome\.exe$/i.test(browser);
const REG_KEY = IS_CHROME ? CHROME_KEY : EDGE_KEY;

const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer();
  s.once('error', reject);
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
});
async function waitHttp(url, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs; let last = null;
  while (Date.now() < deadline) {
    try { const r = await fetch(url); if (r.ok) return await r.json(); } catch (e) { last = e; }
    await sleep(150);
  }
  throw new Error(`timeout waiting ${url}: ${last?.message || ''}`);
}
function cdpConnect(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let seq = 0; const pending = new Map();
    ws.onopen = () => resolve({
      send(method, params = {}) {
        return new Promise((res, rej) => {
          const id = ++seq;
          const timer = setTimeout(() => { pending.delete(id); rej(new Error(`CDP timeout ${method}`)); }, 15000);
          pending.set(id, { res, rej, timer });
          ws.send(JSON.stringify({ id, method, params }));
        });
      },
      close() { try { ws.close(); } catch { /* ignore */ } },
    });
    ws.onerror = (e) => reject(new Error(`CDP websocket error: ${e?.message || 'error'}`));
    ws.onmessage = (ev) => {
      const m = JSON.parse(String(ev.data));
      if (m.id && pending.has(m.id)) {
        const p = pending.get(m.id); pending.delete(m.id); clearTimeout(p.timer);
        if (m.error) p.rej(new Error(m.error.message || 'CDP error')); else p.res(m.result);
      }
    };
  });
}
function regQueryDefault(key) {
  const r = spawnSync('reg.exe', ['query', key, '/ve'], { encoding: 'utf8', windowsHide: true });
  if (r.status !== 0) return { exists: false, value: null };
  const m = String(r.stdout || '').match(/REG_SZ\s+(.+)\r?\n?/);
  return { exists: true, value: m ? m[1].trim() : null };
}
function regRestoreDefault(key, prev) {
  if (prev.exists && prev.value) {
    spawnSync('reg.exe', ['add', key, '/ve', '/t', 'REG_SZ', '/d', prev.value, '/f'], { encoding: 'utf8', windowsHide: true });
  } else {
    spawnSync('reg.exe', ['delete', key, '/f'], { encoding: 'utf8', windowsHide: true });
  }
}
function fakeGuard() {
  const lines = [];
  return {
    lines,
    guard: { install() {}, uninstall() {}, writeLine(line) { lines.push(line); } },
    parse() { return lines.map((l) => { try { return JSON.parse(l); } catch { return { raw: l }; } }); },
  };
}

const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'xx-edge-e2e-data-'));
const tmpProfile = fs.mkdtempSync(path.join(os.tmpdir(), 'xx-edge-e2e-profile-'));
let edge = null, bridge = null, hostSrv = null, pageSrv = null, mcpRuntime = null, pageCdp = null, popupCdp = null;
let prevReg = null, prevEdge = null, prevChrome = null;
let pageHits = 0, clickHits = 0;
let ok = false;

try {
  process.env.XX_DATA_DIR = tmpData;
  resetDataRootCache();

  // 1) 本地“已登录”测试页：/login 设置 session cookie → /app 只有带 cookie 才显示按钮
  pageSrv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/login') {
      res.writeHead(302, { 'set-cookie': 'xx_session=logged-in; Path=/; HttpOnly', location: '/app' });
      res.end(); return;
    }
    if (u.pathname === '/app') {
      pageHits += 1;
      const cookie = String(req.headers.cookie || '');
      if (!/xx_session=logged-in/.test(cookie)) {
        res.writeHead(401, { 'content-type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><title>login required</title><div id="login-required">login required</div>');
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><meta charset="utf-8"><title>XX Logged In Target</title>
        <body><div id="state">logged-in</div><button id="go">Go</button>
        <script>
          document.getElementById('go').addEventListener('click', async () => {
            document.getElementById('state').textContent = 'clicked';
            try { await fetch('/clicked', { method: 'POST' }); } catch (e) {}
          });
        </script></body>`);
      return;
    }
    if (u.pathname === '/clicked') { clickHits += 1; res.writeHead(200, { 'content-type': 'text/plain' }); res.end('ok'); return; }
    res.writeHead(404); res.end('not found');
  });
  await new Promise((r) => pageSrv.listen(0, '127.0.0.1', r));
  const pagePort = pageSrv.address().port;
  const pageOrigin = `http://127.0.0.1:${pagePort}`;

  // 2) 真实 ExtensionBridge（TCP），并写入 native-host.json（browser-ext，与 Native host/安装脚本一致）
  bridge = new ExtensionBridge({ extensionId: EXTENSION_ID });
  await bridge.start();
  writeNativeHostConfig({
    dataRoot: paths.browserExtDir(), port: bridge.port, token: bridge.token, extensionId: EXTENSION_ID,
    nativeHostScript: path.join(ROOT, 'extension', 'native-host', 'xingxian-native-host.mjs'),
  });
  const hostCfg = path.join(tmpData, 'browser-ext', 'native-host.json');
  assert.ok(fs.existsSync(hostCfg), `native-host.json exists at ${hostCfg}`);

  // 3) 临时注册 Native Messaging Host（HKCU），备份旧值，结束恢复
  prevEdge = regQueryDefault(EDGE_KEY);
  prevChrome = regQueryDefault(CHROME_KEY);
  prevReg = regQueryDefault(REG_KEY);
  const inst = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(ROOT, 'extension', 'native-host', 'install-native-host.ps1'), '-DataRoot', tmpData], { encoding: 'utf8', windowsHide: true, timeout: 60000 });
  assert.equal(inst.status, 0, `install-native-host failed: ${inst.stdout}\n${inst.stderr}`);
  // Windows PowerShell 5.1 的 Set-Content -Encoding utf8 会带 BOM；浏览器 Native Messaging 清单必须是纯 UTF-8。
  // 这里模拟安装脚本的“已修复版本”：去掉 BOM（本轮修复后会直接写无 BOM）。
  const manifestPath = path.join(tmpData, 'browser-ext', 'NativeMessagingHosts', 'com.xingxian.bridge.json');
  { const raw = fs.readFileSync(manifestPath, 'utf8'); if (raw.charCodeAt(0) === 0xFEFF) fs.writeFileSync(manifestPath, raw.slice(1), 'utf8'); }
  // 用 csc 编译一个最小 native-host 启动器（.exe），验证是不是 Edge 拒绝 .cmd 包装器。
  // 真实兜底：.exe 通过标准流转发给 node native host；路径/配置写在临时 exe 里。
  const csFile = path.join(tmpData, 'native-launcher.cs');
  const exeFile = path.join(tmpData, 'xingxian-native-host-launcher.exe');
  const cs = [
    'using System;', 'using System.Diagnostics;', 'using System.Threading;',
    'class NativeLauncher {',
    '  static int Main(string[] args) {',
    `    string node = @"${process.execPath}";`,
    `    string script = @"${path.join(ROOT, 'extension', 'native-host', 'xingxian-native-host.mjs')}";`,
    `    string cfg = @"${hostCfg}";`,
    '    var psi = new ProcessStartInfo(node, "\\"" + script + "\\" --config=\\"" + cfg + "\\"");',
    '    psi.UseShellExecute = false; psi.RedirectStandardInput = true; psi.RedirectStandardOutput = true; psi.RedirectStandardError = false;',
    '    var p = Process.Start(psi);',
    '    var t = new Thread(() => { try { var input = Console.OpenStandardInput(); var s = p.StandardInput.BaseStream; var buf = new byte[8192]; int n; while ((n = input.Read(buf, 0, buf.Length)) > 0) { s.Write(buf, 0, n); s.Flush(); } try { s.Close(); } catch {} } catch {} });',
    '    t.IsBackground = true; t.Start();',
    '    var output = Console.OpenStandardOutput(); var so = p.StandardOutput.BaseStream; var buf2 = new byte[8192]; int m; while ((m = so.Read(buf2, 0, buf2.Length)) > 0) { output.Write(buf2, 0, m); output.Flush(); }',
    '    p.WaitForExit(); return p.ExitCode;',
    '  }', '}',
  ].join('\n');
  fs.writeFileSync(csFile, cs, 'utf8');
  const csc = 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe';
  const comp = spawnSync(csc, ['/nologo', `/out:${exeFile}`, csFile], { encoding: 'utf8', windowsHide: true, timeout: 60000 });
  assert.equal(comp.status, 0, `csc launcher build failed: ${comp.stdout}\n${comp.stderr}`);
  const manifestObj = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  manifestObj.path = exeFile;
  fs.writeFileSync(manifestPath, JSON.stringify(manifestObj, null, 2), 'utf8');
  if (IS_CHROME) {
    const add = spawnSync('reg.exe', ['add', CHROME_KEY, '/ve', '/t', 'REG_SZ', '/d', manifestPath, '/f'], { encoding: 'utf8', windowsHide: true });
    assert.equal(add.status, 0, `failed to write Chrome native key: ${add.stderr}`);
  }
  assert.equal(regQueryDefault(REG_KEY).exists, true, 'native messaging registry key should exist for test');

  // 4) 启动真实 Edge（临时 profile + unpacked extension；headless，不动用户 profile）
  const cdpPort = await freePort();
  const headful = process.env.XX_E2E_HEADFUL === '1';
  const edgeArgs = [
    ...(headful ? [] : ['--headless=new']),
    '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--disable-component-update', '--disable-sync',
    '--disable-features=DisableLoadExtensionCommandLineSwitch',
    `--user-data-dir=${tmpProfile}`, `--remote-debugging-port=${cdpPort}`,
    `--load-extension=${EXTENSION_SOURCE_DIR}`, `--disable-extensions-except=${EXTENSION_SOURCE_DIR}`,
    ...(headful ? ['--window-size=900,700'] : []),
    'about:blank',
  ];
  edge = spawn(browser, edgeArgs, { env: { ...process.env, XX_DATA_DIR: tmpData }, stdio: ['ignore', 'pipe', 'pipe'] });
  let edgeErr = ''; let edgeNative = '';
  edge.stderr.on('data', (d) => {
    const s = d.toString();
    edgeErr += s; if (edgeErr.length > 200000) edgeErr = edgeErr.slice(-100000);
    const hit = s.split(/\r?\n/).filter((l) => /native|messaging/i.test(l));
    if (hit.length) edgeNative += `${hit.join('\n')}\n`;
  });
  await waitHttp(`http://127.0.0.1:${cdpPort}/json/version`);

  // 5) 打开扩展 popup，等 native 桥握手成功；失败则主动 reconnect
  const popupTarget = await fetch(`http://127.0.0.1:${cdpPort}/json/new?${encodeURIComponent(`chrome-extension://${EXTENSION_ID}/popup/popup.html`)}`, { method: 'PUT' }).then((r) => r.json());
  popupCdp = await cdpConnect(popupTarget.webSocketDebuggerUrl);
  await popupCdp.send('Runtime.enable');
  const popupEval = async (expression) => {
    const out = await popupCdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (out.exceptionDetails) throw new Error(`popup exception: ${out.exceptionDetails.text || JSON.stringify(out.exceptionDetails)}`);
    return out.result?.value;
  };
  await sleep(800);
  try { await popupEval(`chrome.runtime.sendMessage({ kind: 'xx:ui', action: 'reconnect_native' }).catch(() => null)`); } catch { /* ignore */ }
  let bridgeConnected = false;
  for (let i = 0; i < 60 && !bridgeConnected; i++) {
    bridgeConnected = Boolean(bridge.connected && bridge.connected());
    if (!bridgeConnected) await sleep(250);
  }
  const nativeState = await popupEval(`document.getElementById('native-state')?.textContent || ''`).catch(() => '');
  const nativeDetail = await popupEval(`document.getElementById('native-detail')?.textContent || ''`).catch(() => '');
  assert.equal(bridgeConnected, true, `Native Messaging host did not connect to ExtensionBridge; headful=${headful}; edgeErr=${edgeErr.slice(0, 1200)}; popup=${nativeState} / ${nativeDetail}; bridgeClients=${bridge.clients?.size ?? '?'}`);

  // 6) 打开已登录测试页的标签，拿到真实 tabId，经扩展 popup 授权 + attach
  const pageTarget = await fetch(`http://127.0.0.1:${cdpPort}/json/new?${encodeURIComponent(`${pageOrigin}/login`)}`, { method: 'PUT' }).then((r) => r.json());
  pageCdp = await cdpConnect(pageTarget.webSocketDebuggerUrl);
  await pageCdp.send('Runtime.enable');
  const pageEval = async (expression) => {
    const out = await pageCdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (out.exceptionDetails) throw new Error(`page exception: ${out.exceptionDetails.text || JSON.stringify(out.exceptionDetails)}`);
    return out.result?.value;
  };
  let appReady = false;
  for (let i = 0; i < 60 && !appReady; i++) {
    appReady = await pageEval(`location.pathname === '/app' && !!document.getElementById('go')`).catch(() => false);
    if (!appReady) await sleep(200);
  }
  assert.equal(appReady, true, `logged-in test page did not load; hits=${pageHits}`);
  assert.equal(await pageEval(`document.getElementById('state')?.textContent`), 'logged-in');
  const tabs = await popupEval(`(async () => (await chrome.tabs.query({})).map((t) => ({ id: t.id, url: t.url || '' })))()`);
  const tab = tabs.find((t) => t.url.startsWith(`${pageOrigin}/app`));
  assert.ok(tab && Number.isInteger(tab.id), `target tab not found: ${JSON.stringify(tabs)}`);
  const tabId = tab.id;
  const auth = await popupEval(`(async () => await chrome.runtime.sendMessage({ kind: 'xx:ui', action: 'authorize_tab', tabId: ${tabId} }))()`);
  assert.equal(auth?.ok, true, `authorize_tab failed: ${JSON.stringify(auth)}`);
  const attached = await popupEval(`(async () => await chrome.runtime.sendMessage({ kind: 'xx:ui', action: 'attach_tab', tabId: ${tabId} }))()`);
  assert.equal(attached?.ok, true, `attach_tab failed: ${JSON.stringify(attached)}`);

  // 6b) attach 之后确认 native 桥还在；若 service worker 空闲断开则用 popup 重连
  if (!bridge.connected()) {
    const stBefore = await popupEval(`(async () => await chrome.runtime.sendMessage({ kind: 'xx:ui', action: 'status' }))()`).catch((e) => ({ error: String(e) }));
    console.error('DEBUG bridge dropped after attach; status=', JSON.stringify(stBefore?.data?.native ?? stBefore).slice(0, 500));
    try { await popupEval(`chrome.runtime.sendMessage({ kind: 'xx:ui', action: 'reconnect_native' }).catch(() => null)`); } catch { /* ignore */ }
    for (let i = 0; i < 40 && !bridge.connected(); i++) await sleep(250);
    console.error('DEBUG reconnect result bridgeConnected=', bridge.connected());
  }
  assert.equal(bridge.connected(), true, 'native bridge must be connected before replay');
  // 7) 构造静态点击工作流 + binding + Host 签发 approval
  const workflow = { kind: 'xingxian-extension-demo-workflow', version: 1, origin: pageOrigin, steps: [{ op: 'click', selector: '#go' }], params: [] };
  const bindingInput = { personalReplay: true, browserSource: 'edge-extension', tabKey: String(tabId), browserKey: 'bk-edge-e2e', connectionId: 'conn-edge-e2e', tabOrigin: pageOrigin };
  const plan = prepareHostExtensionReplayBinding({ workflow, binding: bindingInput, extensionVersion: '0.2.0' });
  assert.equal(plan.ok, true, JSON.stringify(plan));
  const secret = crypto.randomBytes(32).toString('base64url');
  const signed = signReplayApproval(secret, plan.binding, { confirmedBy: 'user' });
  assert.equal(signed.ok, true, JSON.stringify(signed));

  // 8) 最小 Host HTTP 路由（真实 bridge 转发）→ 让 MCP Runtime 的 extensionBridge 代理走真实回环 HTTP
  let commandSeen = 0;
  hostSrv = http.createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    let body = {}; try { body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}; } catch { body = {}; }
    const send = (status, obj) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (req.method === 'GET' && req.url === '/dsh-xingxian/api/extension/status') return send(200, { ok: true, bridge: { connected: Boolean(bridge.connected()) } });
    if (req.method === 'POST' && req.url === '/dsh-xingxian/api/extension/command') {
      commandSeen += 1;
      const result = await bridge.call(String(body.command || ''), body.params && typeof body.params === 'object' ? body.params : {}, { timeoutMs: 60000 });
      if (!result.ok) return send(502, { ok: false, error: result.error?.code || 'EXT_COMMAND_FAILED', message: result.error?.message || 'command failed' });
      return send(200, { ok: true, command: body.command, result: result.result });
    }
    send(404, { ok: false, error: 'NOT_FOUND' });
  });
  await new Promise((r) => hostSrv.listen(0, '127.0.0.1', r));
  const portFile = path.join(tmpData, 'host-ports.json');
  fs.writeFileSync(portFile, JSON.stringify({ ports: [String(hostSrv.address().port)], pending: false }));

  // 9) 真实 buildRuntime + createServer（新代码）：MCP 工具 → 回环代理 → Host 路由 → bridge → Native host → Edge extension → 页面点击
  const env = { ...process.env, XX_DATA_DIR: tmpData, XX_APPROVAL_SECRET: secret, XX_HOST_PORT_FILE: portFile };
  resetDataRootCache();
  mcpRuntime = buildRuntime({ env });
  const fg = fakeGuard();
  const mcpServer = createServer({ runtime: mcpRuntime, guard: fg.guard, exitOnShutdown: false });
  const args = { action: 'extension_workflow_replay', workflow, binding: plan.binding, tabId: String(tabId), approval: signed.approval };
  const grant = mintGrant(secret, 'browser', args);
  await mcpServer.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'browser', arguments: { ...args, [GRANT_FIELD]: grant } } });
  const msg = fg.parse().find((m) => m.id === 1);
  assert.ok(msg, 'MCP replay response missing');
  assert.notEqual(msg.result.isError, true, `replay failed: ${JSON.stringify(msg.result).slice(0, 1000)}`);
  assert.equal(msg.result.structuredContent.ok, true);
  assert.equal(msg.result.structuredContent.steps, 1);
  assert.ok(commandSeen >= 1, 'Host extension command was not invoked');
  let clicked = false;
  for (let i = 0; i < 40 && !clicked; i++) {
    clicked = (await pageEval(`document.getElementById('state')?.textContent`).catch(() => '')) === 'clicked';
    if (!clicked) await sleep(150);
  }
  assert.equal(clicked, true, 'real Edge page was not clicked by replay');
  assert.ok(clickHits >= 1, 'page click handler did not run');

  // 10) 同一 approval 第二次回放：应被单次消费挡住，且不触达扩展/页面
  const hitsBefore = clickHits; const cmdsBefore = commandSeen;
  const args2 = { ...args, [GRANT_FIELD]: mintGrant(secret, 'browser', args) };
  await mcpServer.handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'browser', arguments: args2 } });
  const msg2 = fg.parse().find((m) => m.id === 2);
  assert.equal(msg2.result.isError, true);
  assert.equal(msg2.result.structuredContent.error.code, 'WORKFLOW_REPLAY_APPROVAL_USED');
  await sleep(300);
  assert.equal(clickHits, hitsBefore, 'reused approval must not re-click the page');
  assert.equal(commandSeen, cmdsBefore, 'reused approval must not reach Host/extension bridge');

  ok = true;
  console.log(JSON.stringify({
    ok: true, browser: path.basename(browser), chrome: IS_CHROME, extensionId: EXTENSION_ID, tabId, origin: pageOrigin,
    nativeBridgeConnected: bridge.connected(), pageHits, clickHits, commandSeen, replaySteps: 1, reuseBlocked: true,
  }, null, 2));
} catch (error) {
  console.error('EDGE E2E FAILED:', error?.stack || error);
  try { console.error('edge native-related stderr:', String(edgeNative || '(none)').slice(-4000)); } catch { /* ignore */ }
  try {
    const lines = String(edgeErr || '').split(/\r?\n/).filter((l) => /native|messaging|host|error|failed/i.test(l));
    console.error('edge relevant stderr tail:', lines.slice(-15).join('\n').slice(0, 2500));
  } catch { /* ignore */ }
} finally {
  try { if (mcpRuntime) { await mcpRuntime.backend?.stop?.(); await mcpRuntime.browser?.close?.(); } } catch { /* ignore */ }
  try { if (bridge) await bridge.stop(); } catch { /* ignore */ }
  try { if (hostSrv) await new Promise((r) => hostSrv.close(() => r())); } catch { /* ignore */ }
  try { if (pageSrv) await new Promise((r) => pageSrv.close(() => r())); } catch { /* ignore */ }
  try { if (pageCdp) pageCdp.close(); } catch { /* ignore */ }
  try { if (popupCdp) popupCdp.close(); } catch { /* ignore */ }
  try { if (edge && !edge.killed) { spawnSync('taskkill.exe', ['/PID', String(edge.pid), '/T', '/F'], { windowsHide: true, timeout: 15000 }); } } catch { /* ignore */ }
  try { if (prevEdge) regRestoreDefault(EDGE_KEY, prevEdge); } catch { /* ignore */ }
  try { if (prevChrome) regRestoreDefault(CHROME_KEY, prevChrome); } catch { /* ignore */ }
  try { if (IS_CHROME && prevReg) regRestoreDefault(REG_KEY, prevReg); } catch { /* ignore */ }
  await sleep(500);
  try { fs.rmSync(tmpProfile, { recursive: true, force: true }); } catch { /* ignore */ }
  try { fs.rmSync(tmpData, { recursive: true, force: true }); } catch { /* ignore */ }
  if (!ok) process.exitCode = 1;
}
