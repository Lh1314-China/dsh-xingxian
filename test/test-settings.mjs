// 星弦 · 测试：设置规范化 / 修复 / 预设 / 桥环境
import assert from 'node:assert/strict';
import { createSuite, runSuiteMain } from './helpers.mjs';
import {
  DEFAULT_SETTINGS_SNAPSHOT, normalizeSettings, repairStaleSettings, enabledToolsForSettings,
  toolSelectionKey, bridgeEnv, readSettingsFromEnv,
} from '../mcp/settings.mjs';
import { DEFAULT_SETTINGS, SETTINGS_SCHEMA, CLIENT_DEFAULT_SETTINGS } from '../mcp/settings-schema.mjs';
import { TOOL_NAMES, LITE_TOOLS } from '../mcp/catalog.mjs';

const suite = createSuite('settings');

suite.test('normalizeSettings 空对象产出全部默认值', () => {
  const s = normalizeSettings({});
  assert.equal(Object.keys(s).length, Object.keys(SETTINGS_SCHEMA).length);
  for (const key of Object.keys(SETTINGS_SCHEMA)) {
    if (Array.isArray(DEFAULT_SETTINGS[key])) assert.deepEqual(s[key], DEFAULT_SETTINGS[key], key);
    else assert.equal(s[key], DEFAULT_SETTINGS[key], key);
  }
  assert.equal(DEFAULT_SETTINGS_SNAPSHOT, DEFAULT_SETTINGS);
});

suite.test('normalizeSettings 解包 volatile 引用（.get()）', () => {
  const s = normalizeSettings({
    quotaProfile: { get: () => 'standard' },
    computerUseEnabled: { get: () => false },
    browserIdleSeconds: { get: () => 45 },
    browserWhitelist: { get: () => ['Example.com', 'https://a.test/x'] },
  });
  assert.equal(s.quotaProfile, 'standard');
  assert.equal(s.computerUseEnabled, false);
  assert.equal(s.browserIdleSeconds, 45);
  assert.deepEqual(s.browserWhitelist, ['example.com', 'a.test']);
});

suite.test('normalizeSettings 非法值与越界钳制/回退', () => {
  const s = normalizeSettings({
    quotaProfile: 'turbo',
    toolMode: 'hyper',
    toolPreset: 'nope',
    browserApp: 'firefox',
    terminalShell: 'bash',
    browserIdleSeconds: 1,
    terminalTimeoutMs: 99999999,
    auditRetentionDays: 0,
    auditMaxBytes: 1,
    ocrLanguage: 'x'.repeat(100),
    browserWhitelist: ['not a domain', 'ok.test', 'ok.test', 'x'.repeat(300) + '.com'],
    browserPath: 'p'.repeat(2000),
  });
  assert.equal(s.quotaProfile, 'unlimited');
  assert.equal(s.toolMode, 'full');
  assert.equal(s.toolPreset, 'auto');
  assert.equal(s.browserApp, 'auto');
  assert.equal(s.terminalShell, 'powershell');
  assert.equal(s.browserIdleSeconds, 15);
  assert.equal(s.terminalTimeoutMs, 600000);
  assert.equal(s.auditRetentionDays, 1);
  assert.equal(s.auditMaxBytes, 65536);
  assert.equal(s.ocrLanguage.length, 32);
  assert.deepEqual(s.browserWhitelist, ['ok.test']);
  assert.equal(s.browserPath.length, 1024);
});

suite.test('normalizeSettings 处理 enabledTools：过滤未知、去重、保证含 tools', () => {
  const s1 = normalizeSettings({ enabledTools: ['screenshot', 'nope', 'screenshot'] });
  assert.deepEqual(s1.enabledTools, ['tools', 'screenshot']);
  const s2 = normalizeSettings({ enabledTools: [] });
  assert.deepEqual(s2.enabledTools, DEFAULT_SETTINGS.enabledTools);
  const s3 = normalizeSettings({ enabledTools: ['file', 'tools'] });
  assert.deepEqual(s3.enabledTools, ['file', 'tools']);
});

suite.test('normalizeSettings 布尔字段强制布尔化', () => {
  const s = normalizeSettings({ computerUseEnabled: 0, browserHeadless: 'yes', notifyOnSoftLimit: null });
  assert.equal(s.computerUseEnabled, false);
  assert.equal(s.browserHeadless, true);
  assert.equal(s.notifyOnSoftLimit, true); // null/undefined → default true
});

suite.test('normalizeSettings 容忍非对象输入', () => {
  assert.equal(normalizeSettings(null).quotaProfile, 'unlimited');
  assert.equal(normalizeSettings('abc').quotaProfile, 'unlimited');
  assert.equal(normalizeSettings(42).browserIdleSeconds, 120);
});

suite.test('repairStaleSettings 修复旧工具名与坏字段并报告清单', () => {
  const input = {
    enabledTools: ['health', 'removed_tool', 'click'],
    quotaProfile: 'old-profile',
    browserIdleSeconds: 'fast',
    browserWhitelist: ['https://Example.com/', 'bad domain'],
    computerUseEnabled: false,
  };
  const { value, repaired } = repairStaleSettings(input);
  assert.deepEqual(value.enabledTools, ['tools', 'health', 'click']);
  assert.deepEqual(value.browserWhitelist, ['example.com']);
  assert.equal(value.quotaProfile, 'unlimited');
  assert.equal(value.browserIdleSeconds, 120);
  assert.equal(value.computerUseEnabled, false);
  assert.ok(repaired.includes('enabledTools'));
  assert.ok(repaired.includes('quotaProfile'));
  assert.ok(repaired.includes('browserIdleSeconds'));
  assert.ok(repaired.includes('browserWhitelist'));
  assert.ok(!repaired.includes('computerUseEnabled'));
});

suite.test('repairStaleSettings 不添加未提供的字段到 repaired 列表', () => {
  const { repaired, value } = repairStaleSettings({ browserIdleSeconds: 120 });
  assert.deepEqual(repaired, []);
  assert.equal(value.browserIdleSeconds, 120);
});

suite.test('enabledToolsForSettings：auto 按 toolMode，显式预设按预设', () => {
  assert.deepEqual(enabledToolsForSettings({ toolPreset: 'auto', toolMode: 'full' }), [...TOOL_NAMES]);
  assert.deepEqual(enabledToolsForSettings({ toolPreset: 'auto', toolMode: 'lite' }), [...LITE_TOOLS]);
  assert.deepEqual(enabledToolsForSettings({ toolPreset: 'auto', toolMode: 'lazy' }), ['tools']);
  assert.deepEqual(enabledToolsForSettings({ toolPreset: 'lite', toolMode: 'full' }), [...LITE_TOOLS]);
  assert.deepEqual(enabledToolsForSettings({ toolPreset: 'lazy', toolMode: 'full' }), ['tools']);
  assert.deepEqual(enabledToolsForSettings({ toolPreset: 'full', toolMode: 'lazy' }), [...TOOL_NAMES]);
  assert.deepEqual(enabledToolsForSettings({ toolPreset: 'custom', enabledTools: ['ocr', 'nope'] }), ['tools', 'ocr']);
});

suite.test('toolSelectionKey 对无关字段不敏感、对选择字段敏感', () => {
  const base = normalizeSettings({ toolPreset: 'lite', quotaProfile: 'standard' });
  const key1 = toolSelectionKey(base);
  const same = { ...base, auditRetentionDays: 90, notifyOnSoftLimit: !base.notifyOnSoftLimit, browserIdleSeconds: 500 };
  assert.equal(toolSelectionKey(same), key1, '非选择字段不应改变桥重建 key');
  assert.notEqual(toolSelectionKey({ ...base, quotaProfile: 'relaxed' }), key1);
  assert.notEqual(toolSelectionKey({ ...base, toolPreset: 'full' }), key1);
  assert.notEqual(toolSelectionKey({ ...base, browserApp: 'chrome' }), key1);
  assert.notEqual(toolSelectionKey({ ...base, ocrLanguage: 'en-US' }), key1);
  assert.notEqual(toolSelectionKey({ ...base, terminalShell: 'cmd' }), key1);
  const customA = toolSelectionKey({ toolPreset: 'custom', enabledTools: ['b', 'a'] });
  const customB = toolSelectionKey({ toolPreset: 'custom', enabledTools: ['a', 'b'] });
  assert.equal(customA, customB, 'custom 工具集合应排序后比较');
});

suite.test('bridgeEnv 输出 XX_ 前缀环境变量与 settings JSON', () => {
  const env = bridgeEnv({
    quotaProfile: 'relaxed', toolPreset: 'custom', enabledTools: ['ocr', 'health'], computerUseEnabled: true,
    desktopEnabled: false, browserEnabled: true, browserApp: 'edge', browserHeadless: false,
    browserAttachUser: true, browserWhitelist: ['example.com'], browserIdleSeconds: 90,
    ocrLanguage: 'zh-Hans-CN', terminalShell: 'cmd', terminalTimeoutMs: 12345,
    auditMaxBytes: 131072, auditRetentionDays: 7, notifyOnSoftLimit: false,
  }, {
    dataRoot: 'C:\\data\\xx', approvalSecret: 'secret-test', hostPids: [11, 22], hostExe: 'C:\\node.exe',
    hostPorts: ['5173', '8080'], hostPortFile: 'C:\\data\\ports.json', configFile: 'C:\\data\\config.json',
    powershell: 'C:\\ps.exe',
  });
  assert.equal(env.ELECTRON_RUN_AS_NODE, '1');
  assert.equal(env.XX_DATA_DIR, 'C:\\data\\xx');
  assert.equal(env.XX_QUOTA_PROFILE, 'relaxed');
  assert.equal(env.XX_TOOL_PRESET, 'custom');
  assert.deepEqual(JSON.parse(env.XX_ENABLED_TOOLS), ['tools', 'ocr', 'health']);
  assert.equal(env.XX_COMPUTER_USE_ENABLED, '1');
  assert.equal(env.XX_DESKTOP_ENABLED, '0');
  assert.equal(env.XX_BROWSER_ENABLED, '1');
  assert.equal(env.XX_BROWSER_HEADLESS, '0');
  assert.equal(env.XX_BROWSER_ATTACH_USER, '1');
  assert.deepEqual(JSON.parse(env.XX_BROWSER_WHITELIST), ['example.com']);
  assert.equal(env.XX_BROWSER_IDLE_SECONDS, '90');
  assert.equal(env.XX_OCR_LANGUAGE, 'zh-Hans-CN');
  assert.equal(env.XX_TERMINAL_SHELL, 'cmd');
  assert.equal(env.XX_TERMINAL_TIMEOUT_MS, '12345');
  assert.equal(env.XX_AUDIT_MAX_BYTES, '131072');
  assert.equal(env.XX_AUDIT_RETENTION_DAYS, '7');
  assert.equal(env.XX_NOTIFY_SOFT_LIMIT, '0');
  assert.equal(env.XX_APPROVAL_SECRET, 'secret-test');
  assert.equal(env.XX_HOST_PIDS, '11,22');
  assert.equal(env.XX_HOST_EXE, 'C:\\node.exe');
  assert.equal(env.XX_HOST_PORTS, '5173|8080');
  assert.equal(env.XX_HOST_PORT_FILE, 'C:\\data\\ports.json');
  assert.equal(env.XX_CONFIG_FILE, 'C:\\data\\config.json');
  assert.equal(env.XX_POWERSHELL, 'C:\\ps.exe');
  assert.equal(JSON.parse(env.XX_SETTINGS_JSON).quotaProfile, 'relaxed');
});

suite.test('bridgeEnv 对 auto 预设展开为 full/lite/lazy', () => {
  assert.equal(bridgeEnv({ toolPreset: 'auto', toolMode: 'lite' }).XX_TOOL_PRESET, 'lite');
  assert.equal(bridgeEnv({ toolPreset: 'auto', toolMode: 'lazy' }).XX_TOOL_PRESET, 'lazy');
  assert.equal(bridgeEnv({ toolPreset: 'auto', toolMode: 'full' }).XX_TOOL_PRESET, 'full');
  assert.equal(bridgeEnv({ toolPreset: 'custom', enabledTools: ['health'] }).XX_TOOL_PRESET, 'custom');
});

suite.test('readSettingsFromEnv 优先读 XX_SETTINGS_JSON', () => {
  const s = readSettingsFromEnv({
    XX_SETTINGS_JSON: JSON.stringify({ quotaProfile: 'standard', browserApp: 'chrome', browserIdleSeconds: 77 }),
    XX_QUOTA_PROFILE: 'unlimited',
  });
  assert.equal(s.quotaProfile, 'standard');
  assert.equal(s.browserApp, 'chrome');
  assert.equal(s.browserIdleSeconds, 77);
});

suite.test('readSettingsFromEnv 坏 JSON 回退到离散字段', () => {
  const s = readSettingsFromEnv({
    XX_SETTINGS_JSON: '{broken',
    XX_QUOTA_PROFILE: 'relaxed',
    XX_BROWSER_APP: 'edge',
    XX_BROWSER_PATH: 'C:\\Edge\\msedge.exe',
    XX_BROWSER_HEADLESS: '1',
    XX_BROWSER_ATTACH_USER: '1',
    XX_BROWSER_WHITELIST: '["a.test"]',
    XX_OCR_LANGUAGE: 'en-US',
    XX_TERMINAL_SHELL: 'pwsh',
    XX_TERMINAL_TIMEOUT_MS: '9000',
    XX_AUDIT_MAX_BYTES: '200000',
    XX_AUDIT_RETENTION_DAYS: '5',
    XX_NOTIFY_SOFT_LIMIT: '0',
  });
  assert.equal(s.quotaProfile, 'relaxed');
  assert.equal(s.browserApp, 'edge');
  assert.equal(s.browserPath, 'C:\\Edge\\msedge.exe');
  assert.equal(s.browserHeadless, true);
  assert.equal(s.browserAttachUser, true);
  assert.deepEqual(s.browserWhitelist, ['a.test']);
  assert.equal(s.ocrLanguage, 'en-US');
  assert.equal(s.terminalShell, 'pwsh');
  assert.equal(s.terminalTimeoutMs, 9000);
  assert.equal(s.auditMaxBytes, 200000);
  assert.equal(s.auditRetentionDays, 5);
  assert.equal(s.notifyOnSoftLimit, false);
});

suite.test('readSettingsFromEnv 空环境返回默认设置', () => {
  const s = readSettingsFromEnv({});
  assert.deepEqual(s, normalizeSettings({}));
  assert.equal(s.computerUseEnabled, true);
  assert.equal(s.quotaProfile, 'unlimited');
});

suite.test('工具预设与 lite 列表契约稳定', () => {
  assert.equal(LITE_TOOLS.length, 16);
  assert.ok(TOOL_NAMES.includes('browser'));
  assert.ok(TOOL_NAMES.includes('registry'));
  assert.equal(CLIENT_DEFAULT_SETTINGS.toolPreset, 'full');
  assert.equal(CLIENT_DEFAULT_SETTINGS.toolMode, 'full');
});

runSuiteMain(suite);