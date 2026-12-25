// 星弦迭代四 · UIA 新动作真实安全点验：在受控临时 WPF 窗口（Slider 0..10）上通过真实 worker 执行 range/set_range 并回读
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createSuite, runSuiteMain, createTempDataDir, cleanupTempDir, sleep } from './helpers.mjs';
import { DesktopBackend } from '../mcp/desktop-backend.mjs';

const suite = createSuite('round4-uia-live');
const POWERSHELL = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

suite.test('UIA 新动作：真实 worker 在受控 WPF Slider 上 find automationId + set_range/range 数值钳位回读', async () => {
  const dir = createTempDataDir('xx-uia-live');
  const readyFile = path.join(dir, 'ready.txt');
  const scriptFile = path.join(dir, 'slider.ps1');
  fs.writeFileSync(scriptFile, [
    'Add-Type -AssemblyName PresentationFramework',
    'Add-Type -AssemblyName PresentationCore',
    'Add-Type -AssemblyName WindowsBase',
    '$w = New-Object System.Windows.Window',
    "$w.Title = 'xingxian-uia-safe-probe'",
    '$w.Width = 360; $w.Height = 140; $w.Left = 80; $w.Top = 80; $w.Topmost = $true',
    '$s = New-Object System.Windows.Controls.Slider',
    '$s.Minimum = 0; $s.Maximum = 10; $s.Value = 2; $s.TickFrequency = 1; $s.IsSnapToTickEnabled = $true',
    "[System.Windows.Automation.AutomationProperties]::SetAutomationId($s, 'xxSafeSlider')",
    "[System.Windows.Automation.AutomationProperties]::SetName($s, 'xxSafeSlider')",
    '$w.Content = $s',
    '$w.Show()',
    `Set-Content -LiteralPath '${readyFile.replace(/'/g, "''")}' -Value 'ready' -Encoding ASCII`,
    '$timer = New-Object System.Windows.Threading.DispatcherTimer',
    '$timer.Interval = [TimeSpan]::FromSeconds(25)',
    '$timer.Add_Tick({ $timer.Stop(); $w.Close() })',
    '$timer.Start()',
    '[System.Windows.Threading.Dispatcher]::Run()',
  ].join('\r\n'), 'utf8');
  const win = spawn(POWERSHELL, ['-NoLogo', '-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', scriptFile], { stdio: 'ignore', windowsHide: false });
  const backend = new DesktopBackend({ env: { ...process.env, XX_DATA_DIR: dir, XX_HOST_PIDS: '1111' } });
  try {
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline && !fs.existsSync(readyFile)) await sleep(100);
    assert.equal(fs.existsSync(readyFile), true, 'controlled WPF slider window did not become ready');
    await sleep(600);
    const found = await backend.action('find', { automationId: 'xxSafeSlider', mode: 'uia', maxResults: 5, timeoutMs: 5000 }, { timeoutMs: 15000 });
    const matches = found.matches || found.results || [];
    assert.ok(matches.length >= 1, `slider not found: ${JSON.stringify(found).slice(0, 400)}`);
    const elementId = matches[0].elementId || matches[0].id;
    assert.ok(elementId, 'find returns elementId');
    const r1 = await backend.action('invoke', { elementId, action: 'set_range', rangeValue: 7 }, { timeoutMs: 15000 });
    assert.equal(r1.ok, true, JSON.stringify(r1).slice(0, 400));
    assert.equal(r1.action, 'set_range');
    assert.match(String(r1.detail), /range set 7.*readback 7/i);
    const r2 = await backend.action('invoke', { elementId, action: 'range', value: '3' }, { timeoutMs: 15000 });
    assert.equal(r2.ok, true, JSON.stringify(r2).slice(0, 400));
    assert.match(String(r2.detail), /range set 3.*readback 3/i);
    const r3 = await backend.action('invoke', { elementId, action: 'set_range', rangeValue: 999 }, { timeoutMs: 15000 });
    assert.equal(r3.ok, true, JSON.stringify(r3).slice(0, 400));
    assert.match(String(r3.detail), /range set 10.*readback 10/i, 'range value must clamp to maximum and read back');
  } finally {
    await backend.stop().catch(() => {});
    try { win.kill(); } catch { /* ignore */ }
    await sleep(200);
    cleanupTempDir(dir);
  }
});

await runSuiteMain(suite);