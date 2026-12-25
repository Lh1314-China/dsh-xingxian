// 星弦 · 测试：浏览器层（选择器/大纲/CDP 客户端/通道壳）
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createSuite, runSuiteMain, rejectsRegex, createTempDataDir, cleanupTempDir, waitFor } from './helpers.mjs';
import {
  cssEscape, buildSelectorFromParts, validateSelector, jsLiteral, buildHoverScript,
  buildClickScript, buildTypeScript, buildPressScript, buildLocateScript,
} from '../mcp/browser/selectors.mjs';
import {
  INTERACTIVE_SELECTOR, TEXT_BLOCK_SELECTOR, buildSnapshotScript, formatOutline, findInSnapshot, outlineStats,
} from '../mcp/browser/ax-outline.mjs';
import {
  httpJson, normalizeWsUrl, CdpConnection, CdpBrowser, fetchVersion, fetchTargetList, readDevToolsActivePort,
  CDP_DEFAULT_TIMEOUT_MS,
} from '../mcp/browser/cdp-client.mjs';
import { detectBrowserExecutable, BrowserChannel, browserAction } from '../mcp/browser/browser-channel.mjs';

const suite = createSuite('browser');

function assertScriptParses(script, label) {
  assert.equal(typeof script, 'string', label);
  new Function(`return (${script});`);
}

suite.test('cssEscape：数字开头/短横线/控制字符/特殊字符', () => {
  assert.equal(cssEscape('abc'), 'abc');
  assert.equal(cssEscape('1abc'), '\\31 abc');
  assert.equal(cssEscape('-'), '\\-');
  assert.equal(cssEscape('-5x'), '-\\35 x');
  assert.equal(cssEscape('a b'), 'a\\ b');
  assert.equal(cssEscape('a.b#c'), 'a\\.b\\#c');
  assert.equal(cssEscape('a\u0000b'), 'a\uFFFDb');
  assert.equal(cssEscape('-'), '\\-');
  assert.equal(cssEscape(''), '');
  assert.equal(cssEscape(null), '');
});

suite.test('buildSelectorFromParts：id 优先，否则 tag[name][.classes][:nth-of-type]', () => {
  assert.equal(buildSelectorFromParts({ tag: 'div', id: 'main', name: 'x' }), '#main');
  assert.equal(buildSelectorFromParts({ tag: 'DIV', name: 'user', classes: ['a', 'b', 'c', 'd', 'e'], index: 0 }), 'div[name="user"].a.b.c.d:nth-of-type(1)');
  assert.equal(buildSelectorFromParts({ tag: 'input', name: 'q"uote' }), 'input[name="q\\"uote"]');
  assert.equal(buildSelectorFromParts({ tag: 'span', index: 2 }), 'span:nth-of-type(3)');
  assert.equal(buildSelectorFromParts({ tag: 'span' }), 'span');
  assert.equal(buildSelectorFromParts({}), '*');
});

suite.test('validateSelector：合法放行、非法拒绝', () => {
  assert.equal(validateSelector('#id .cls > a[href="x"]').ok, true);
  assert.equal(validateSelector('  button[type=submit]  ').ok, true);
  assert.equal(validateSelector('').ok, false);
  assert.equal(validateSelector('   ').ok, false);
  assert.equal(validateSelector('a'.repeat(1025)).ok, false);
  assert.equal(validateSelector('div<script>').ok, false);
  assert.equal(validateSelector('a[href=javascript:alert(1)]').ok, false, 'javascript: 字样被禁');
  assert.equal(validateSelector('div;body').ok, false);
  assert.equal(validateSelector('#中文').ok, false);
});

suite.test('jsLiteral 转义；buildHoverScript 只派发 hover 事件、绝不点击；eval 死代码已移除', () => {
  assert.equal(jsLiteral('a"b'), '"a\\"b"');
  const hover = buildHoverScript({ selector: '#btn', tag: 'button', index: 0 });
  assert.ok(hover.includes('mouseover') && hover.includes('mouseenter') && hover.includes('mousemove'));
  assert.ok(!hover.includes('mousedown') && !hover.includes('mouseup') && !hover.includes('click('));
  assert.ok(!hover.includes('.click()'));
  assertScriptParses(hover, 'buildHoverScript');
  // buildClickScript 仍然有完整按下/抬起/点击；hover 不得再复用点击脚本
  const click = buildClickScript({ selector: '#btn', tag: 'button', index: 0 });
  assert.ok(click.includes('mousedown') && click.includes('mouseup'));
});

suite.test('点击/输入/按键/定位脚本均为合法 JS 且字符串安全转义', () => {
  const click = buildClickScript({ selector: '#btn', tag: 'button', index: 1, button: 'right', clickCount: 2 });
  assertScriptParses(click, 'click');
  assert.ok(click.includes('"selector":"#btn"'));
  assert.ok(click.includes('dblclick'));
  const type = buildTypeScript({ selector: '#q' }, 'hello "</script>" `x`', { clear: true, pressEnter: true });
  assertScriptParses(type, 'type');
  assert.ok(type.includes('requestSubmit'));
  assert.ok(type.includes('clear') || type.includes('true'));
  assert.ok(type.includes('</script>'.slice(1, 4)));
  const press = buildPressScript(['Enter', 'a', 'Tab']);
  assertScriptParses(press, 'press');
  assert.ok(press.includes('"Enter"'));
  const locate = buildLocateScript({ text: '登录', role: 'button', tag: 'button', maxResults: 5 });
  assertScriptParses(locate, 'locate');
  assert.ok(locate.includes('登录'));
});

suite.test('snapshot 脚本与大纲格式化/检索/统计', () => {
  const script = buildSnapshotScript({ maxNodes: 50, maxTextLength: 80 });
  assertScriptParses(script, 'snapshot');
  assert.ok(script.includes('var maxNodes = 50'));
  assert.ok(INTERACTIVE_SELECTOR.includes('button'));
  assert.ok(TEXT_BLOCK_SELECTOR.includes('h1'));
  const snapshot = {
    title: 'Example',
    url: 'https://example.com/',
    viewport: { width: 1280, height: 720, scrollX: 0, scrollY: 100, scrollHeight: 3000 },
    nodes: [
      { id: 'b1', role: 'link', name: 'Docs', type: '', href: 'https://example.com/docs', rect: { x: 1, y: 2, width: 30, height: 10 } },
      { id: 'b2', role: 'button', name: '提交', disabled: true, rect: { x: 5, y: 6, width: 20, height: 10 } },
      { id: 'b3', role: 'textbox', name: 'Search', type: 'search', checked: false, rect: { x: 0, y: 0, width: 100, height: 20 } },
      { id: 'b4', role: 'checkbox', name: 'Agree', checked: true, rect: { x: 0, y: 30, width: 10, height: 10 } },
    ],
    headings: [{ tag: 'h1', text: 'Hello world' }, { tag: 'p', text: 'Intro paragraph' }],
    truncated: true,
  };
  const outline = formatOutline(snapshot);
  assert.match(outline, /^Page: Example — https:\/\/example\.com\//);
  assert.match(outline, /Viewport: 1280x720 @ \(0,100\) scrollHeight=3000/);
  assert.match(outline, /\[b1\] link "Docs" \(href=https:\/\/example\.com\/docs\) \[1,2 30x10\]/);
  assert.match(outline, /\[b2\] button "提交" \(disabled\)/);
  assert.match(outline, /\[b3\] textbox "Search" \(type=search\)/);
  assert.match(outline, /\[b4\] checkbox "Agree" \(checked\)/);
  assert.match(outline, /--- text blocks ---/);
  assert.match(outline, /<h1> Hello world/);
  assert.match(outline, /outline truncated by maxNodes/);
  assert.equal(formatOutline(null), '');
  const short = formatOutline(snapshot, { maxLines: 3 });
  assert.ok(short.split('\n').length <= 35);
  assert.match(formatOutline({ nodes: [{ id: 'b1', role: 'link', name: 'He said "hi"' }] }), /"He said 'hi'"/);

  assert.equal(findInSnapshot(snapshot, { text: 'doc' }).length, 1);
  assert.equal(findInSnapshot(snapshot, { role: 'button' })[0].id, 'b2');
  assert.equal(findInSnapshot(snapshot, { text: 'e', limit: 2 }).length, 2);
  assert.equal(findInSnapshot(snapshot, {}).length, 4);
  const stats = outlineStats(snapshot);
  assert.equal(stats.nodeCount, 4);
  assert.equal(stats.headingCount, 2);
  assert.equal(stats.byRole.link, 1);
  assert.equal(stats.byRole.textbox, 1);
  assert.deepEqual(outlineStats(null), { nodeCount: 0, headingCount: 0, byRole: {} });
});

suite.test('normalizeWsUrl 与 httpJson（本地 HTTP 服务）', async () => {
  assert.equal(normalizeWsUrl('http://127.0.0.1:9222/devtools'), 'ws://127.0.0.1:9222/devtools');
  assert.equal(normalizeWsUrl('https://x/dev'), 'wss://x/dev');
  assert.equal(normalizeWsUrl('ws://x'), 'ws://x');
  const server = http.createServer((req, res) => {
    if (req.url === '/ok') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ hello: 'world' })); return; }
    if (req.url === '/bad') { res.writeHead(200); res.end('not json'); return; }
    if (req.url === '/slow') { setTimeout(() => { try { res.end('{}'); } catch { /* ignore */ } }, 500); return; }
    res.writeHead(404); res.end('{}');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  try {
    assert.deepEqual(await httpJson(`http://127.0.0.1:${port}/ok`), { hello: 'world' });
    await rejectsRegex(() => httpJson(`http://127.0.0.1:${port}/bad`), /invalid JSON/);
    await rejectsRegex(() => httpJson(`http://127.0.0.1:${port}/missing`), /HTTP 404/);
    await rejectsRegex(() => httpJson(`http://127.0.0.1:${port}/slow`, { timeoutMs: 50 }), /timeout fetching/);
    server.close();
    await rejectsRegex(() => httpJson(`http://127.0.0.1:${port}/ok`, { timeoutMs: 200 }), /cannot reach CDP endpoint/);
  } finally { try { server.close(); } catch { /* ignore */ } }
});

suite.test('readDevToolsActivePort：解析端口与 wsPath，超时拒绝', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xx-cdp-'));
  try {
    fs.writeFileSync(path.join(dir, 'DevToolsActivePort'), '9333\n/devtools/browser/abc\n', 'utf8');
    const res = await readDevToolsActivePort(dir, 1000);
    assert.equal(res.port, 9333);
    assert.equal(res.wsPath, '/devtools/browser/abc');
    const emptyDir = path.join(dir, 'empty');
    fs.mkdirSync(emptyDir);
    await rejectsRegex(() => readDevToolsActivePort(emptyDir, 50), /did not expose DevToolsActivePort/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

function makeFakeWebSocketClass(handler) {
  return class FakeWebSocket {
    constructor(url) {
      this.url = url;
      this.listeners = {};
      this.sent = [];
      this.closed = false;
      queueMicrotask(() => this.listeners.open?.forEach((fn) => fn({})));
    }
    addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
    emit(type, ev = {}) { for (const fn of this.listeners[type] || []) fn(ev); }
    send(text) {
      const msg = JSON.parse(text);
      this.sent.push(msg);
      if (handler) handler(this, msg);
    }
    close() {
      if (this.closed) return;
      this.closed = true;
      queueMicrotask(() => this.emit('close', { code: 1000, reason: 'normal' }));
    }
    reply(obj) { this.emit('message', { data: JSON.stringify(obj) }); }
  };
}

suite.test('CdpConnection：请求/响应、错误、事件、超时、关闭', async () => {
  let lastSocket = null;
  class TestWS extends makeFakeWebSocketClass((ws, msg) => {
    if (msg.method === 'Echo') queueMicrotask(() => ws.reply({ id: msg.id, result: { params: msg.params, sid: msg.sessionId } }));
    else if (msg.method === 'Fail') queueMicrotask(() => ws.reply({ id: msg.id, error: { message: 'boom', data: { code: 7 } } }));
    else if (msg.method === 'Silent') { /* 永不回复 */ }
    else if (msg.method === 'Ping') queueMicrotask(() => ws.reply({ id: msg.id, result: {} }));
  }) {
    constructor(url) { super(url); lastSocket = this; }
  }
  const conn = new CdpConnection('http://127.0.0.1:9999/devtools', { WebSocketImpl: TestWS, timeoutMs: 300 });
  assert.equal(conn.url, 'ws://127.0.0.1:9999/devtools');
  assert.equal(CDP_DEFAULT_TIMEOUT_MS, 20000);
  const events = [];
  conn.on('event:Page.loadEventFired', (params) => events.push(params));
  await conn.connect();
  const echoed = await conn.send('Echo', { a: 1 }, { sessionId: 'S1' });
  assert.deepEqual(echoed, { params: { a: 1 }, sid: 'S1' });
  await rejectsRegex(() => conn.send('Fail', {}), /CDP Fail failed: boom/);
  await rejectsRegex(() => conn.send('Silent', {}, { timeoutMs: 200 }), /timed out after 200 ms/);
  lastSocket.reply({ method: 'Page.loadEventFired', params: { timestamp: 1 }, sessionId: 'S1' });
  assert.deepEqual(events, [{ timestamp: 1 }]);
  assert.equal(conn.eventCount, 1);
  const noise = [];
  conn.on('protocol-noise', (t) => noise.push(t));
  lastSocket.emit('message', { data: '{{{not json' });
  assert.equal(noise.length, 1);
  const pending = conn.send('Silent', {}, { timeoutMs: 5000 });
  assert.equal(conn.pendingCount, 1);
  conn.close();
  await rejectsRegex(() => pending, /CDP connection closed/);
  assert.equal(conn.closed, true);
  assert.equal(conn.pendingCount, 0);
  await rejectsRegex(() => conn.send('Echo', {}), /CDP connection is closed/);
});

suite.test('CdpBrowser：attachToTarget 建会话并启用域、list/create/close/detach', async () => {
  const calls = [];
  class TestWS extends makeFakeWebSocketClass((ws, msg) => {
    calls.push(msg);
    let result = {};
    if (msg.method === 'Target.attachToTarget') result = { sessionId: 'SESS-1' };
    else if (msg.method === 'Target.getTargets') result = { targetInfos: [{ type: 'page', targetId: 'T1', url: 'https://a' }, { type: 'service_worker', targetId: 'W1' }, { type: 'page', targetId: 'T2', url: 'about:blank' }] };
    else if (msg.method === 'Target.createTarget') result = { targetId: 'T3' };
    else if (msg.method === 'Target.closeTarget') result = { success: true };
    queueMicrotask(() => ws.reply({ id: msg.id, result }));
  }) {}
  const browser = new CdpBrowser('ws://127.0.0.1:1/devtools/browser/x', { WebSocketImpl: TestWS });
  await browser.connect();
  const sessionId = await browser.attachToTarget('T1');
  assert.equal(sessionId, 'SESS-1');
  assert.ok(browser.sessions.has('SESS-1'));
  for (const domain of ['Page.enable', 'Runtime.enable', 'DOM.enable', 'Accessibility.enable']) {
    assert.ok(calls.some((c) => c.method === domain && c.sessionId === 'SESS-1'), domain);
  }
  const pages = await browser.listPageTargets();
  assert.deepEqual(pages.map((p) => p.targetId), ['T1', 'T2']);
  const created = await browser.createTarget('https://new');
  assert.deepEqual(created, { targetId: 'T3', sessionId: 'SESS-1' });
  assert.deepEqual(await browser.closeTarget('T1'), { success: true });
  await browser.detach('SESS-1');
  assert.equal(browser.sessions.size, 0);
  await browser.detach('not-there');
  browser.close();
  assert.equal(browser.sessions.size, 0);
});

suite.test('detectBrowserExecutable：custom 缺路径报错，合法 browserPath 直接返回', () => {
  assert.throws(() => detectBrowserExecutable({ browserApp: 'custom', browserPath: '' }), /browserApp=custom requires a valid browserPath/);
  const exe = process.execPath;
  const res = detectBrowserExecutable({ browserApp: 'auto', browserPath: exe });
  assert.equal(res.exe, exe);
  assert.equal(res.app, path.basename(exe));
  const res2 = detectBrowserExecutable({ browserApp: 'chrome', browserPath: exe });
  assert.equal(res2.app, 'chrome');
  assert.throws(() => detectBrowserExecutable({ browserApp: 'nonexistent-browser-app' }), /no Chromium browser found/);
});

suite.test('BrowserChannel：status 无连接时安全返回、configure 调整 idleMs、browserAction 分发与未知动作', async () => {
  const temp = createTempDataDir('xx-browser');
  const channel = new BrowserChannel({ settings: { browserIdleSeconds: 30 } });
  try {
    assert.equal(channel.idleMs, 30000);
    channel.configure({ browserIdleSeconds: 5 });
    assert.equal(channel.idleMs, 15000, 'idleMs 下限 15s');
    const st = await channel.status();
    assert.equal(st.ok, true);
    assert.equal(st.attached, false);
    assert.equal(st.owned, false);
    assert.equal(st.tabs, 0);
    assert.ok(st.profileDir.startsWith(temp));
    const viaAction = await browserAction({ action: 'status' }, channel);
    assert.equal(viaAction.action, 'status');
    await rejectsRegex(() => browserAction({ action: 'bogus-action' }, channel), /browser: unknown action "bogus-action"/);
    await rejectsRegex(() => browserAction({ action: 'launch', attachUser: true }, channel), /requires confirm=true/);
    // 空闲回收：无进程/浏览器时是空操作
    channel.lastActivityAt = channel.clock() - 999999;
    await channel._maybeReap();
    assert.equal(channel.reapCount, 0);
    assert.equal(channel.process, null);
  } finally {
    clearInterval(channel.idleTimer);
    await channel.close().catch(() => {});
    cleanupTempDir(temp);
  }
});

runSuiteMain(suite);