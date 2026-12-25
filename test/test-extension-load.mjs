// 星弦浏览器扩展 · 真实 Chromium/Edge 解压加载验证（不注册商店、不装 profile）
// 用独立临时 user-data-dir 与无头模式加载 extension/，通过 CDP 打开 popup/sidepanel 并验证扩展 ID、页面渲染、service worker 消息链路。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { createSuite, runSuiteMain, ROOT } from './helpers.mjs';
import { EXTENSION_ID, EXTENSION_SOURCE_DIR } from '../mcp/browser/extension.mjs';

const suite = createSuite('extension-load');

function findBrowser() {
  const candidates = [
    process.env.XX_BROWSER_EXE,
    // 分发目标先 Edge：Edge 保留 --load-extension 解压加载，Chrome 品牌版较新版本已限制该开关
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    path.join(process.env.LOCALAPPDATA || '', 'Google\\Chrome\\Application\\chrome.exe'),
    '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ].filter(Boolean);
  for (const p of candidates) { try { if (fs.existsSync(p)) return p; } catch { /* ignore */ } }
  return null;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => { const p = srv.address().port; srv.close(() => resolve(p)); });
  });
}

async function waitHttp(url, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try { const res = await fetch(url); if (res.ok) return await res.json(); } catch (e) { lastErr = e; }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`timeout waiting ${url}: ${lastErr?.message || ''}`);
}

function cdpConnect(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let seq = 0;
    const pending = new Map();
    ws.onopen = () => resolve({
      send(method, params = {}) {
        return new Promise((res, rej) => {
          const id = ++seq;
          const timer = setTimeout(() => { pending.delete(id); rej(new Error(`CDP timeout ${method}`)); }, 10000);
          pending.set(id, { res, rej, timer });
          ws.send(JSON.stringify({ id, method, params }));
        });
      },
      close() { try { ws.close(); } catch { /* ignore */ } },
    });
    ws.onerror = (e) => reject(new Error(`CDP websocket error: ${e?.message || 'error'}`));
    ws.onmessage = (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && pending.has(msg.id)) {
        const p = pending.get(msg.id); pending.delete(msg.id); clearTimeout(p.timer);
        if (msg.error) p.rej(new Error(`${msg.error.message || 'CDP error'}`)); else p.res(msg.result);
      }
    };
  });
}

const browser = findBrowser();
if (!browser) {
  suite.skip?.('extension-load', 'no Chromium/Edge browser found');
} else {
  suite.test(`真实浏览器解压加载扩展（${path.basename(browser)}，临时 user-data-dir，无头、不安装 profile）`, async () => {
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'xx-ext-load-'));
    const port = await freePort();
    const args = [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
      '--disable-component-update',
      '--disable-sync',
      '--disable-features=DisableLoadExtensionCommandLineSwitch',
      `--user-data-dir=${profile}`,
      `--remote-debugging-port=${port}`,
      `--load-extension=${EXTENSION_SOURCE_DIR}`,
      `--disable-extensions-except=${EXTENSION_SOURCE_DIR}`,
      'about:blank',
    ];
    const child = spawn(browser, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (d) => { stderr += d.toString().slice(0, 4000); });
    let cdp = null;
    try {
      await waitHttp(`http://127.0.0.1:${port}/json/version`);
      const popupUrl = `chrome-extension://${EXTENSION_ID}/popup/popup.html`;
      const created = await fetch(`http://127.0.0.1:${port}/json/new?${encodeURIComponent(popupUrl)}`, { method: 'PUT' }).then((r) => r.json());
      assert.equal(created.type, 'page');
      cdp = await cdpConnect(created.webSocketDebuggerUrl);
      await cdp.send('Runtime.enable');
      await cdp.send('Page.enable');
      const evalValue = async (expression) => {
        const out = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
        if (out.exceptionDetails) throw new Error(`page exception: ${out.exceptionDetails.text || JSON.stringify(out.exceptionDetails)}`);
        return out.result?.value;
      };
      // 等待 popup.js 模块执行并向 service worker 查询状态
      let state = null;
      const manifestVersion = JSON.parse(fs.readFileSync(path.join(ROOT, 'extension', 'manifest.json'), 'utf8')).version;
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline) {
        state = await evalValue(`(() => ({ title: document.title, runtimeId: chrome.runtime && chrome.runtime.id, version: document.getElementById('version')?.textContent || '', nativeState: document.getElementById('native-state')?.textContent || '', origin: document.getElementById('tab-origin')?.textContent || '' }))()`);
        if (state.version && state.version.includes(manifestVersion) && state.nativeState && state.nativeState !== '—') break;
        await new Promise((r) => setTimeout(r, 200));
      }
      assert.equal(state.title, '星弦浏览器桥', `state=${JSON.stringify(state)}; stderr=${stderr.slice(0, 1500)}`);
      assert.equal(state.runtimeId, EXTENSION_ID, 'unpacked extension ID must match self-generated manifest.key');
      assert.match(state.version, new RegExp(manifestVersion.replace(/\./g, '\\.')));
      assert.match(state.nativeState, /未连接|握手中|已连接/, `popup status not rendered: ${JSON.stringify(state)}; stderr=${stderr.slice(0, 600)}`);
      // 验证 HTML 结构确实来自自建 popup
      const buttons = await evalValue(`Array.from(document.querySelectorAll('button')).map((b) => b.id)`);
      assert.ok(buttons.includes('btn-authorize'));
      assert.ok(buttons.includes('btn-stop'));
      assert.ok(buttons.includes('btn-check-update'));
      assert.ok(buttons.includes('btn-reload'));
      // 扩展 0.1.2 演示录制 UI：红色 REC 徽标容器、授权并开始/停止录制按钮
      assert.ok(buttons.includes('btn-demo-start'), 'demo start button missing');
      assert.ok(buttons.includes('btn-demo-stop'), 'demo stop button missing');
      const demoDom = await evalValue(`(() => ({ pill: document.getElementById('demo-rec-pill')?.textContent || '', recState: document.getElementById('demo-rec-state')?.textContent || '', detail: document.getElementById('demo-rec-detail')?.textContent || '' }))()`);
      assert.equal(demoDom.pill, 'REC');
      assert.ok(demoDom.recState && demoDom.recState !== '—', `demo state rendered: ${JSON.stringify(demoDom)}`);
      assert.match(demoDom.detail, /写围栏|15 分钟/);
      // 真实点击“检查更新”，验证 service worker 的 chrome.runtime.requestUpdateCheck 封装与 popup 渲染
      const updateBefore = await evalValue(`document.getElementById('update-state')?.textContent || ''`);
      assert.ok(updateBefore && updateBefore !== '—', `update status should render: ${updateBefore}`);
      await evalValue(`document.getElementById('btn-check-update').click(); true`);
      let updateAfter = updateBefore;
      const updDeadline = Date.now() + 8000;
      while (Date.now() < updDeadline) {
        updateAfter = await evalValue(`document.getElementById('update-state')?.textContent || ''`);
        if (updateAfter && updateAfter !== updateBefore && !updateAfter.includes('正在检查')) break;
        await new Promise((r) => setTimeout(r, 200));
      }
      assert.ok(updateAfter && updateAfter !== '—', `update state rendered after check: ${updateAfter}`);
      assert.match(updateAfter, /已是最新|发现新版本|当前版本|限流|更新检查接口|检查失败|检查完成/, `unexpected update result: ${updateAfter}`);
      // 真实页内红 REC overlay：本地 HTTP 页 + sw 开始演示录制 → 页面出现红底 REC 浮层 + 徽标 REC；停止后移除
      const demoPage = await new Promise((resolve, reject) => {
        const srv = http.createServer((req, res) => {
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
          res.end('<!doctype html><html><head><title>XX Demo Target</title></head><body><h1>Demo Target Page</h1><button id="go">Go</button></body></html>');
        });
        srv.once('error', reject);
        srv.listen(0, '127.0.0.1', () => resolve(srv));
      });
      let pageCdp = null;
      try {
        const pagePort = demoPage.address().port;
        const pageUrl = `http://127.0.0.1:${pagePort}/demo`;
        const pageTarget = await fetch(`http://127.0.0.1:${port}/json/new?${encodeURIComponent(pageUrl)}`, { method: 'PUT' }).then((r) => r.json());
        pageCdp = await cdpConnect(pageTarget.webSocketDebuggerUrl);
        await pageCdp.send('Runtime.enable');
        const pageEval = async (expression) => {
          const out = await pageCdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
          if (out.exceptionDetails) throw new Error(`demo page exception: ${out.exceptionDetails.text || JSON.stringify(out.exceptionDetails)}`);
          return out.result?.value;
        };
        let loaded = false;
        for (let i = 0; i < 40 && !loaded; i++) {
          loaded = await pageEval(`document.readyState === 'complete' && !!document.getElementById('go')`);
          if (!loaded) await new Promise((r) => setTimeout(r, 150));
        }
        assert.equal(loaded, true, 'demo target page loaded');
        const started = await evalValue(`(async () => {
          const tabs = await chrome.tabs.query({ url: 'http://127.0.0.1:${pagePort}/*' });
          const tabId = tabs && tabs[0] ? tabs[0].id : 0;
          const res = await chrome.runtime.sendMessage({ kind: 'xx:ui', action: 'demo_record_allow_start', tabId });
          return { tabId, res };
        })()`);
        assert.ok(started.tabId > 0, `demo tab resolved: ${JSON.stringify(started)}`);
        assert.equal(started.res?.ok, true, `demo recording start via sw failed: ${JSON.stringify(started.res)}`);
        let overlay = null;
        const ovDeadline = Date.now() + 6000;
        while (Date.now() < ovDeadline) {
          overlay = await pageEval(`(() => { const e = document.getElementById('xx-demo-rec-overlay'); if (!e) return null; const cs = getComputedStyle(e); return { text: e.textContent, bg: cs.backgroundColor, pos: cs.position, z: cs.zIndex, pe: cs.pointerEvents, role: e.getAttribute('role') }; })()`);
          if (overlay) break;
          await new Promise((r) => setTimeout(r, 150));
        }
        const debugPage = await pageEval(`({ dsh: !!(window.DSH && window.DSH.__xingxianWorkflow), overlay: !!document.getElementById('xx-demo-rec-overlay'), url: location.href, ready: document.readyState, body: (document.body && document.body.innerHTML || '').slice(0, 160) })`);
        assert.ok(overlay, `in-page red REC overlay must be injected by demo recording start; debug=${JSON.stringify({ started, debugPage })}`);
        assert.match(overlay.text, /REC/);
        assert.equal(overlay.bg, 'rgb(198, 40, 40)');
        assert.equal(overlay.pos, 'fixed');
        assert.equal(overlay.pe, 'none');
        assert.equal(overlay.role, 'status');
        const badgeOn = await evalValue(`chrome.action.getBadgeText({ tabId: ${Number(started.tabId)} })`);
        assert.equal(badgeOn, 'REC', 'tab badge must show REC while demo recording');
        const stopped = await evalValue(`chrome.runtime.sendMessage({ kind: 'xx:ui', action: 'demo_record_stop' })`);
        assert.equal(stopped?.ok, true, `demo stop failed: ${JSON.stringify(stopped)}`);
        let gone = false;
        const goneDeadline = Date.now() + 4000;
        while (Date.now() < goneDeadline && !gone) {
          gone = await pageEval(`!document.getElementById('xx-demo-rec-overlay')`);
          if (!gone) await new Promise((r) => setTimeout(r, 150));
        }
        assert.equal(gone, true, 'in-page REC overlay must be removed after demo recording stops');
      } finally {
        try { pageCdp?.close(); } catch { /* ignore */ }
        try { await new Promise((resolve) => demoPage.close(() => resolve())); } catch { /* ignore */ }
      }
      // 打开侧栏页面（验证模块脚本与 chrome API 可用）
      const sideUrl = `chrome-extension://${EXTENSION_ID}/sidepanel/sidepanel.html`;
      const sideTarget = await fetch(`http://127.0.0.1:${port}/json/new?${encodeURIComponent(sideUrl)}`, { method: 'PUT' }).then((r) => r.json());
      const sideCdp = await cdpConnect(sideTarget.webSocketDebuggerUrl);
      try {
        await sideCdp.send('Runtime.enable');
        const sideEval = async (expression) => {
          const out = await sideCdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
          if (out.exceptionDetails) throw new Error(`side exception: ${out.exceptionDetails.text || JSON.stringify(out.exceptionDetails)}`);
          return out.result?.value;
        };
        let sideState = null;
        const d2 = Date.now() + 6000;
        while (Date.now() < d2) {
          sideState = await sideEval(`({ title: document.title, badge: document.getElementById('status-badge')?.textContent || '', tabs: document.querySelectorAll('#tabs button').length })`);
          if (sideState.badge && sideState.badge !== '加载中') break;
          await new Promise((r) => setTimeout(r, 200));
        }
        assert.equal(sideState.title, '星弦侧栏资料库');
        assert.equal(sideState.tabs, 6);
        assert.match(sideState.badge, /Native|握手/);
        const sideButtons = await sideEval(`Array.from(document.querySelectorAll('button')).map((b) => b.id)`);
        assert.ok(sideButtons.includes('btn-group-current'));
        assert.ok(sideButtons.includes('btn-group-attached'));
        assert.ok(sideButtons.includes('btn-list-groups'));
        // 真实查询标签分组（tabGroups 权限可用时返回 0 个分组而非报错）
        await sideEval(`document.getElementById('btn-list-groups').click(); true`);
        let groupText = '';
        const gDeadline = Date.now() + 4000;
        while (Date.now() < gDeadline) {
          groupText = await sideEval(`document.getElementById('gl-list')?.textContent || ''`);
          if (groupText && groupText !== '尚未刷新') break;
          await new Promise((r) => setTimeout(r, 150));
        }
        assert.match(groupText, /个分组|星弦调试/, `sidepanel group list: ${groupText}`);
      } finally { sideCdp.close(); }
    } finally {
      try { cdp?.close(); } catch { /* ignore */ }
      // Windows 上 child.kill() 只结束启动器主进程，Edge/Chromium 的子进程会残留；用 taskkill /T 清进程树。
      try {
        if (process.platform === 'win32' && child.pid) spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 15000 });
        else child.kill();
      } catch { /* ignore */ }
      await new Promise((r) => setTimeout(r, 500));
      try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* Chromium may hold files */ }
    }
  });
}

await runSuiteMain(suite);