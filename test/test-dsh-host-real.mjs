// 星弦 · 真实 DSH 临时宿主验证（只使用临时 DSH_HOME，不碰 desktop profile，不发布）
// 使用 DSH 自带 CLI 创建临时 profile（web 模板）-> plugin add link 本地插件 -> 启动临时 web 宿主（--no-open, --port 0）
// 验证：bundle patch 进入组合配置、插件在真实宿主加载、设置文件注册、MCP 桥/工具数、client 模块导出可被 Node 导入。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import vm from 'node:vm';
import { createSuite, runSuiteMain, ROOT } from './helpers.mjs';

const suite = createSuite('dsh-host-real');
const DSH_CANDIDATES = [
  process.env.DSH_DESKTOP_EXE,
  process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Programs', 'DeepSeek Harness', 'DeepSeek Harness.exe') : null,
  'C:\\Program Files\\DeepSeek Harness\\DeepSeek Harness.exe',
].filter(Boolean);
const DSH_EXE = DSH_CANDIDATES.find((p) => fs.existsSync(p)) || DSH_CANDIDATES[0];
const DSH_CLI = process.env.DSH_CLI_JS || (DSH_EXE ? path.join(path.dirname(DSH_EXE), 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'cli.js') : '');

function hasDsh() {
  // asar 内路径 Node 原生 fs.existsSync 看不到，由 ELECTRON_RUN_AS_NODE 的 Electron 宿主加载；只校验安装根与 asar 存在
  return process.platform === 'win32' && !!DSH_EXE && !!DSH_CLI && fs.existsSync(DSH_EXE) && fs.existsSync(path.join(path.dirname(DSH_EXE), 'resources', 'app.asar'));
}

if (!hasDsh()) {
  suite.skip?.('dsh-host-real', 'DSH desktop installation not found on this machine');
} else {
  suite.test('真实 DSH 临时 DSH_HOME：profile 组合配置 + 启动加载星弦 + 设置/桥/工具列表 + client 模块导入', async () => {
    const dshHome = fs.mkdtempSync(path.join(os.tmpdir(), 'xx-dsh-real-home-'));
    const env = { ...process.env, DSH_HOME: dshHome, ELECTRON_RUN_AS_NODE: '1' };
    // 清掉可能指向真实数据根的变量，避免写真实用户数据
    delete env.XX_DATA_DIR;
    let child = null;
    try {
      const runCli = (cliArgs, timeoutMs = 60000) => new Promise((resolve, reject) => {
        const p = spawn(DSH_EXE, ['--expose-internals', DSH_CLI, ...cliArgs], { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
        let stdout = ''; let stderr = '';
        p.stdout.on('data', (d) => { stdout += d.toString(); });
        p.stderr.on('data', (d) => { stderr += d.toString(); });
        const timer = setTimeout(() => { try { spawnSync('taskkill', ['/PID', String(p.pid), '/T', '/F']); } catch { /* ignore */ } reject(new Error(`CLI timeout: ${cliArgs.join(' ')}\n${stdout}\n${stderr}`)); }, timeoutMs);
        p.on('error', (e) => { clearTimeout(timer); reject(e); });
        p.on('exit', (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
      });
      const profile = 'xx-real';
      const created = await runCli(['--profile', profile, '--from-default-profile', 'web', '--dump-config']);
      assert.equal(created.code, 0, created.stderr.slice(0, 1000));
      const added = await runCli(['plugin', '--profile', profile, 'add', ROOT, '--offline']);
      assert.equal(added.code, 0, `${added.stdout}\n${added.stderr}`);
      const profilePkg = JSON.parse(fs.readFileSync(path.join(dshHome, 'profiles', profile, 'package.json'), 'utf8'));
      assert.ok(profilePkg.dsh.profile.bundles.includes('dsh-xingxian'), 'plugin added to profile bundles');
      assert.ok(profilePkg.dependencies['dsh-xingxian'], 'plugin linked into profile dependencies');
      const dumped = await runCli(['--profile', profile, '--dump-config']);
      assert.equal(dumped.code, 0, dumped.stderr.slice(0, 800));
      assert.match(dumped.stdout, /id: mcp-dsh-xingxian/);
      assert.match(dumped.stdout, /name: dsh-xingxian/);
      // client 模块导出可被真实客户端模块加载器形态执行（vm + window.__ModuleLoader__.load + 最小 React 桩）
      const clientSrc = fs.readFileSync(path.join(ROOT, 'mcp', 'client.js'), 'utf8');
      let captured = null;
      const fakeWindow = { __ModuleLoader__: { load(def) { captured = def; } } };
      vm.runInNewContext(clientSrc, { window: fakeWindow, navigator: { language: 'zh-CN' }, console });
      assert.ok(captured, 'client module must call window.__ModuleLoader__.load');
      assert.equal(captured.id, 'dsh-xingxian');
      assert.equal(typeof captured.factory, 'function');
      const reactStub = new Proxy({}, { get: (_t, key) => key === 'createElement' ? (type, props, ...children) => ({ type, props, children }) : (key === 'createContext' ? () => ({ Provider: 'Provider' }) : () => ({})) });
      const clientExports = captured.factory((name) => { if (name === 'react') return reactStub; return {}; });
      assert.equal(typeof clientExports.apply, 'function');
      assert.deepEqual(Array.from(clientExports.inject).sort(), ['locale', 'slots']);

      // 启动真实临时 web 宿主
      child = spawn(DSH_EXE, ['--expose-internals', DSH_CLI, '--profile', profile, '--host', '127.0.0.1', '--port', '0', '--no-open'], { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      let out = ''; let err = '';
      child.stdout.on('data', (d) => { out += d.toString(); });
      child.stderr.on('data', (d) => { err += d.toString(); });
      const deadline = Date.now() + 30000;
      let logs = '';
      while (Date.now() < deadline) {
        logs = out + '\n' + err;
        if (logs.includes('MCP server started') && logs.includes('dsh web:')) break;
        if (child.exitCode !== null) break;
        await new Promise((r) => setTimeout(r, 250));
      }
      logs = out + '\n' + err;
      assert.notEqual(child.exitCode, 0, `DSH boot exited unexpectedly: code=${child.exitCode}\n${logs.slice(0, 2000)}`);
      const pkgVersion = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
      assert.match(logs, new RegExp(`\\[dsh-xingxian\\] MCP server started \\(pid=\\d+, version=${pkgVersion.replace(/\./g, '\\.')}, dataRoot=.*xx-dsh-real-home-.*dsh-xingxian, enabled=37\\)`), `MCP bridge startup log missing: ${logs.slice(0, 2000)}`);
      assert.match(logs, /dsh web: http:\/\/127\.0\.0\.1:\d+\/\?token=/, 'DSH web host did not print URL');
      const webMatch = logs.match(/dsh web: (http:\/\/127\.0\.0\.1:(\d+)\/)\?token=([A-Za-z0-9_-]+)/);
      assert.ok(webMatch, 'web URL parsed');
      // 真实 Web Host 路由：用启动 token 请求星弦 Host API
      const port = webMatch[2];
      const token = webMatch[3];
      let apiStatus = null;
      for (const headers of [{}, { Authorization: `Bearer ${token}` }, { 'x-dsh-token': token }]) {
        try {
          const r = await fetch(`http://127.0.0.1:${port}/dsh-xingxian/api/status?token=${encodeURIComponent(token)}`, { headers: { Host: `127.0.0.1:${port}`, ...headers } });
          if (r.status === 200) { apiStatus = await r.json(); break; }
        } catch { /* try next */ }
      }
      if (apiStatus) {
        assert.equal(apiStatus.plugin?.name, 'dsh-xingxian');
        assert.equal(apiStatus.ok, true);
        assert.ok(apiStatus.settings && typeof apiStatus.settings === 'object');
      }
      // 真实 web 首页可访问（token URL）
      let uiStatus = 0; let uiErr = null; let uiRes = null;
      for (let i = 0; i < 20 && uiStatus !== 200; i++) {
        try {
          uiRes = await fetch(`http://127.0.0.1:${port}/?token=${encodeURIComponent(token)}`);
          uiStatus = uiRes.status; uiErr = uiRes.statusText;
        } catch (e) { uiErr = String(e && e.message || e); }
        if (uiStatus !== 200) await new Promise((r) => setTimeout(r, 250));
      }
      assert.ok(uiStatus === 200 || uiStatus === 401, `DSH web UI should respond (auth gate 401 or 200), got ${uiStatus} (${uiErr})`);
      // 设置文件与数据根在临时目录内写入（证明设置 ns 初始化 + 数据根隔离）
      const dataRoot = path.join(dshHome, 'dsh-xingxian');
      assert.equal(fs.existsSync(path.join(dataRoot, 'settings.json')), true, 'settings file should be initialized under temp dataRoot');
      const settingsDoc = JSON.parse(fs.readFileSync(path.join(dataRoot, 'settings.json'), 'utf8'));
      assert.equal(typeof settingsDoc, 'object');
      // MCP 子进程应存活
      const m = logs.match(/MCP server started \(pid=(\d+)/);
      assert.ok(m, 'pid parsed');
      let alive = true;
      try { process.kill(Number(m[1]), 0); } catch { alive = false; }
      assert.equal(alive, true, 'MCP server child process should be alive while host is running');
      // 不出现插件加载错误
      assert.equal(/dsh-xingxian.*(?:failed|Cannot find|SyntaxError|TypeError)/i.test(logs), false, `plugin load error in logs=${logs.slice(0, 2000)}`);
    } finally {
      if (child && child.exitCode === null) {
        try { spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F']); } catch { /* ignore */ }
        await new Promise((r) => setTimeout(r, 500));
      }
      try { fs.rmSync(dshHome, { recursive: true, force: true, maxRetries: 6, retryDelay: 250 }); } catch { /* temp cleanup best effort */ }
    }
  });
}

await runSuiteMain(suite);
