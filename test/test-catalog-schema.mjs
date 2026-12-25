// 星弦 · 测试：工具目录 / schema 定义 / 设置 schema
import assert from 'node:assert/strict';
import { createSuite, runSuiteMain } from './helpers.mjs';
import {
  TOOL_DEFS, TOOL_NAMES, TOOL_BY_NAME, TOOL_GROUPS, TOOL_PRESETS, LITE_TOOLS,
  DESKTOP_ONLY_TOOLS, MANAGEMENT_TOOLS, WORKER_TOOLS, INPUT_TOOLS,
  isToolName, toolsForPreset, annotationsFor, catalogSummary,
} from '../mcp/catalog.mjs';
import {
  TOOL_SCHEMAS, LIMITS, buildToolDefinitions, checkDescriptionConsistency, toolDescription,
} from '../mcp/schema-defs.mjs';
import {
  SETTINGS_SCHEMA, DEFAULT_SETTINGS, CLIENT_DEFAULT_SETTINGS, SETTING_CHOICES, SETTING_SWITCHES,
  settingsUiMetadata, validateSetting, normalizeDomainList, normalizeDomain, BROWSER_APPS, TOOL_PRESET_VALUES, QUOTA_VALUES, TERMINAL_SHELLS,
} from '../mcp/settings-schema.mjs';

const suite = createSuite('catalog-schema');

suite.test('目录共 37 个工具，名称唯一且非空', () => {
  assert.equal(TOOL_DEFS.length, 37);
  assert.equal(TOOL_NAMES.length, 37);
  assert.equal(new Set(TOOL_NAMES).size, 37);
  for (const n of TOOL_NAMES) assert.match(n, /^[a-z][a-z0-9_]*$/);
});

suite.test('LITE_TOOLS 为 16 个且全部属于目录', () => {
  assert.equal(LITE_TOOLS.length, 16);
  assert.equal(new Set(LITE_TOOLS).size, 16);
  for (const n of LITE_TOOLS) assert.equal(isToolName(n), true, n);
  for (const expected of ['health', 'snapshot', 'list_windows', 'find', 'ocr', 'screenshot', 'wait_for', 'click', 'scroll', 'type_text', 'keypress', 'launch_app', 'batch', 'wait', 'tools', 'user_guide']) {
    assert.ok(LITE_TOOLS.includes(expected), `lite 应含 ${expected}`);
  }
});

suite.test('目录分组统计与 TOOL_GROUPS 一致', () => {
  const summary = catalogSummary();
  assert.equal(summary.total, 37);
  assert.equal(summary.lite, 16);
  for (const group of Object.keys(TOOL_GROUPS)) {
    const inCatalog = TOOL_NAMES.filter((n) => TOOL_BY_NAME[n].group === group);
    assert.ok(inCatalog.length > 0, `group ${group}`);
  }
  for (const n of TOOL_NAMES) assert.ok(Object.hasOwn(TOOL_GROUPS, TOOL_BY_NAME[n].group), n);
  assert.equal(Object.values(summary.groups).reduce((a, b) => a + b, 0), 37);
});

suite.test('预设 full/lite/lazy/custom 行为', () => {
  assert.deepEqual(toolsForPreset('full'), [...TOOL_NAMES]);
  assert.deepEqual(toolsForPreset('lite'), [...LITE_TOOLS]);
  assert.deepEqual(toolsForPreset('lazy'), ['tools']);
  assert.deepEqual(TOOL_PRESETS.lazy, ['tools']);
  assert.deepEqual(toolsForPreset('custom', ['screenshot', 'nope', 'screenshot']), ['tools', 'screenshot']);
  assert.deepEqual(toolsForPreset('custom', ['tools', 'file']), ['tools', 'file']);
  assert.deepEqual(toolsForPreset('unknown-preset'), [...TOOL_NAMES]);
  assert.deepEqual(toolsForPreset('custom', null), ['tools']);
});

suite.test('工具集合（desktop/management/worker/input）成员合法', () => {
  for (const n of DESKTOP_ONLY_TOOLS) assert.equal(isToolName(n), true);
  assert.ok(DESKTOP_ONLY_TOOLS.has('snapshot') && DESKTOP_ONLY_TOOLS.has('click') && DESKTOP_ONLY_TOOLS.has('launch_app'));
  assert.ok(!DESKTOP_ONLY_TOOLS.has('browser') && !DESKTOP_ONLY_TOOLS.has('batch'));
  for (const n of MANAGEMENT_TOOLS) assert.equal(isToolName(n), true);
  for (const n of WORKER_TOOLS) assert.equal(isToolName(n), true);
  for (const n of INPUT_TOOLS) assert.equal(isToolName(n), true);
  assert.ok(INPUT_TOOLS.has('type_text') && INPUT_TOOLS.has('drag'));
  assert.ok(!INPUT_TOOLS.has('health'));
});

suite.test('annotationsFor 生成 MCP 工具注解', () => {
  const a = annotationsFor(TOOL_BY_NAME.snapshot);
  assert.equal(a.readOnlyHint, true);
  assert.equal(a.destructiveHint, false);
  const b = annotationsFor(TOOL_BY_NAME.file);
  assert.equal(typeof b.readOnlyHint, 'boolean');
  assert.equal(typeof b.idempotentHint, 'boolean');
  assert.equal(typeof b.openWorldHint, 'boolean');
});

suite.test('每个工具都有 input schema，根为 object 且描述非空', () => {
  assert.equal(Object.keys(TOOL_SCHEMAS).length, 37);
  for (const name of TOOL_NAMES) {
    const schema = TOOL_SCHEMAS[name];
    assert.ok(schema && typeof schema === 'object', name);
    assert.equal(schema.type, 'object', name);
    assert.ok(schema.properties && typeof schema.properties === 'object', name);
    const def = TOOL_BY_NAME[name];
    assert.ok(toolDescription(def).length > 15, name);
    assert.ok(toolDescription(def).includes(def.title), name);
  }
});

suite.test('buildToolDefinitions 支持子集与全量，并带 annotations', () => {
  const all = buildToolDefinitions();
  assert.equal(all.length, 37);
  const subset = buildToolDefinitions({ names: ['health', 'screenshot', 'nope'] });
  assert.deepEqual(subset.map((d) => d.name), ['health', 'screenshot']);
  for (const d of all) {
    assert.equal(d.inputSchema.type, 'object');
    assert.equal(d.annotations.title, TOOL_BY_NAME[d.name].title);
    assert.equal(typeof d.description, 'string');
  }
});

suite.test('checkDescriptionConsistency 无问题', () => {
  assert.deepEqual(checkDescriptionConsistency(), []);
});

suite.test('LIMITS 关键值在安全/性能合理区间', () => {
  assert.ok(LIMITS.MAX_NODES >= 100 && LIMITS.MAX_NODES <= 50000);
  assert.ok(LIMITS.BATCH_STEPS_MAX >= 50 && LIMITS.BATCH_STEPS_MAX <= 500);
  assert.ok(LIMITS.BATCH_TIMEOUT_MAX >= 60000);
  assert.ok(LIMITS.AUDIT_LIMIT_MAX >= 100 && LIMITS.AUDIT_LIMIT_MAX <= 1000);
  assert.ok(LIMITS.GUIDE_SECONDS_MAX >= 10 && LIMITS.GUIDE_SECONDS_MAX <= 300);
  assert.ok(LIMITS.TERMINAL_OUTPUT_MAX >= 1024 * 1024);
  assert.ok(LIMITS.MAX_BYTES_DEFAULT > 0 && LIMITS.MAX_BYTES_DEFAULT <= LIMITS.MAX_BYTES_MAX);
  const snap = TOOL_SCHEMAS.snapshot.properties;
  assert.equal(snap.maxNodes.maximum <= LIMITS.MAX_NODES, true);
  const batch = TOOL_SCHEMAS.batch.properties;
  assert.equal(batch.steps.maxItems <= LIMITS.BATCH_STEPS_MAX, true);
});

suite.test('batch schema 要求 steps（或 workflow.run 回放）且每步 tool/args 结构闭合', () => {
  const schema = TOOL_SCHEMAS.batch;
  // steps 可为空以便 workflow.run 回放；handler 必须拒绝既无 steps 又无 workflow.run 的调用
  assert.equal(schema.properties.steps.type, 'array');
  assert.ok(schema.properties.steps.minItems >= 1);
  assert.equal(schema.properties.steps.maxItems, 500);
  const item = schema.properties.steps.items;
  assert.equal(item.type, 'object');
  assert.deepEqual(item.required, ['tool']);
  assert.equal(item.properties.tool.type, 'string');
  assert.equal(item.properties.args.type, 'object');
  assert.equal(item.properties.args.additionalProperties, true);
  assert.equal(schema.properties.observe.enum.includes('none'), true);
  assert.equal(schema.properties.observe.enum.includes('summary'), true);
  assert.equal(schema.properties.observe.enum.includes('full'), true);
  assert.equal(schema.properties.timeoutMs.type, 'integer');
  assert.equal(schema.properties.workflow.type, 'object');
  assert.equal(schema.additionalProperties, false);
});

suite.test('设置 schema 字段数与默认值自洽', () => {
  const keys = Object.keys(SETTINGS_SCHEMA);
  assert.ok(keys.length >= 20);
  assert.equal(keys.length, Object.keys(DEFAULT_SETTINGS).length);
  for (const key of keys) {
    const field = SETTINGS_SCHEMA[key];
    assert.ok(['boolean', 'enum', 'integer', 'text', 'tools', 'domains'].includes(field.type), key);
    assert.ok(field.description && field.description.length > 2, key);
    if (!Array.isArray(DEFAULT_SETTINGS[key])) {
      assert.equal(DEFAULT_SETTINGS[key], field.default);
    }
    validateSetting(key, DEFAULT_SETTINGS[key]);
  }
  assert.equal(DEFAULT_SETTINGS.computerUseEnabled, true);
  assert.equal(DEFAULT_SETTINGS.quotaProfile, 'unlimited');
  assert.equal(DEFAULT_SETTINGS.safeModeDefault, 'safe');
  assert.equal(DEFAULT_SETTINGS.browserAttachUser, false);
  assert.equal(DEFAULT_SETTINGS.browserHeadless, false);
  assert.equal(DEFAULT_SETTINGS.toolPreset, 'auto');
});

suite.test('设置枚举常量与 schema 一致', () => {
  assert.deepEqual([...BROWSER_APPS], [...SETTINGS_SCHEMA.browserApp.values]);
  assert.deepEqual([...TOOL_PRESET_VALUES], [...SETTINGS_SCHEMA.toolPreset.values]);
  assert.deepEqual([...QUOTA_VALUES], [...SETTINGS_SCHEMA.quotaProfile.values]);
  assert.deepEqual([...TERMINAL_SHELLS], [...SETTINGS_SCHEMA.terminalShell.values]);
  assert.deepEqual(SETTING_CHOICES.quotaProfile, [...QUOTA_VALUES]);
  assert.ok(SETTING_SWITCHES.includes('computerUseEnabled'));
  assert.ok(SETTING_SWITCHES.includes('notifyOnSoftLimit'));
  assert.ok(!SETTING_SWITCHES.includes('quotaProfile'));
});

suite.test('CLIENT_DEFAULT_SETTINGS 覆盖全部设置且 preset 客户端默认 full', () => {
  assert.equal(CLIENT_DEFAULT_SETTINGS.toolPreset, 'full');
  assert.equal(CLIENT_DEFAULT_SETTINGS.quotaProfile, 'unlimited');
  assert.equal(Object.keys(CLIENT_DEFAULT_SETTINGS).length, Object.keys(SETTINGS_SCHEMA).length);
});

suite.test('settingsUiMetadata 输出可渲染元数据', () => {
  const meta = settingsUiMetadata();
  assert.equal(meta.length, Object.keys(SETTINGS_SCHEMA).length);
  const quota = meta.find((m) => m.key === 'quotaProfile');
  assert.deepEqual(quota.choices, [...QUOTA_VALUES]);
  const idle = meta.find((m) => m.key === 'browserIdleSeconds');
  assert.equal(idle.type, 'integer');
  assert.equal(idle.min, 15);
  assert.equal(idle.max, 3600);
});

suite.test('validateSetting 校验布尔/枚举/整数/文本/工具/域名', () => {
  assert.equal(validateSetting('computerUseEnabled', true), true);
  assert.throws(() => validateSetting('computerUseEnabled', 'yes'));
  assert.throws(() => validateSetting('quotaProfile', 'turbo'));
  assert.throws(() => validateSetting('browserIdleSeconds', 14));
  assert.throws(() => validateSetting('browserIdleSeconds', 3601));
  assert.throws(() => validateSetting('browserIdleSeconds', 15.5));
  assert.equal(validateSetting('browserIdleSeconds', 15), 15);
  assert.throws(() => validateSetting('ocrLanguage', 'x'.repeat(33)));
  assert.equal(validateSetting('ocrLanguage', 'zh-Hans-CN'), 'zh-Hans-CN');
  assert.throws(() => validateSetting('enabledTools', ['nope']));
  assert.equal(validateSetting('enabledTools', ['health', 'tools']).length, 2);
  assert.throws(() => validateSetting('browserWhitelist', Array.from({ length: 65 }, (_, i) => `d${i}.example`)));
  assert.throws(() => validateSetting('unknownKey', 1));
});

suite.test('normalizeDomain 规范化 URL/端口/尾点/通配/IDN并拒绝非法值', () => {
  assert.equal(normalizeDomain('Example.COM'), 'example.com');
  assert.equal(normalizeDomain('https://Sub.Example.com:8443/path?q=1'), 'sub.example.com');
  assert.equal(normalizeDomain('example.com.'), 'example.com');
  assert.equal(normalizeDomain('*.example.com'), 'example.com');
  assert.equal(normalizeDomain('  '), '');
  assert.equal(normalizeDomain('exa mple.com'), '');
  assert.equal(normalizeDomain('a..b.com'), '');
  assert.equal(normalizeDomain('-bad.com'), '');
  assert.equal(normalizeDomain('.bad.com'), '');
  assert.equal(normalizeDomain('例子.测试'), new URL('http://例子.测试').hostname.toLowerCase());
});

suite.test('normalizeDomainList 去重、去空、保持顺序', () => {
  const list = normalizeDomainList(['Example.com', 'EXAMPLE.com', 'x.test', 'https://x.test/', '', 'bad domain']);
  assert.deepEqual(list, ['example.com', 'x.test']);
  assert.deepEqual(normalizeDomainList('not-array'), []);
});

suite.test('所有工具 handler 已注册且与目录一致', async () => {
  const { assertAllToolsHaveHandlers } = await import('../mcp/tools/index.mjs');
  const res = assertAllToolsHaveHandlers();
  assert.equal(res.ok, true);
  assert.deepEqual(res.missing, []);
  assert.deepEqual(res.extra, []);
});

runSuiteMain(suite);