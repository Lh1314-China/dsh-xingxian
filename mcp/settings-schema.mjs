// 星弦 · 设置描述表（纯数据；第二轮独立重写）
// 用声明式行表构造字段对象、默认值、校验器与 Schemastery 字段，避免与参考插件共享 helper 形态。

import { TOOL_NAMES } from './catalog.mjs';

export const BROWSER_APPS = Object.freeze(['auto', 'edge', 'chrome', 'custom']);
export const TOOL_PRESET_VALUES = Object.freeze(['auto', 'full', 'lite', 'lazy', 'custom']);
export const QUOTA_VALUES = Object.freeze(['standard', 'relaxed', 'unlimited']);
export const STARTUP_MODES = Object.freeze(['full', 'lite', 'lazy']);
export const TERMINAL_SHELLS = Object.freeze(['powershell', 'pwsh', 'cmd']);
const SAFE_MODE_CHOICES = Object.freeze(['safe', 'free']);
const TOOL_NAME_SET = new Set(TOOL_NAMES);

// 行格式：[键, 类型, 默认值, 描述, 规则对象]
// 规则对象字段：choices / min / max / maxLength / maxItems / draft
const SETTING_ROWS = Object.freeze([
  ['computerUseEnabled', 'boolean', true, '启用星弦电脑操控 / Enable Xingxian computer use', {}],
  ['desktopEnabled', 'boolean', true, '启用桌面通道（UIA/截图/输入） / Enable desktop channel', {}],
  ['browserEnabled', 'boolean', true, '启用浏览器通道（CDP） / Enable browser channel', {}],
  ['toolMode', 'enum', 'full', '启动工具模式 / Startup tool mode', { choices: STARTUP_MODES, draft: true }],
  ['toolPreset', 'enum', 'auto', '工具预设 / Tool preset', { choices: TOOL_PRESET_VALUES }],
  ['enabledTools', 'tools', TOOL_NAMES, '自定义启用的工具 / Enabled tools', {}],
  ['quotaProfile', 'enum', 'unlimited', '软上限档位 / Soft quota profile', { choices: QUOTA_VALUES }],
  ['safeModeDefault', 'enum', 'safe', '首次启动安全模式（写入 mode.json 的初始值） / Initial safety mode', { choices: SAFE_MODE_CHOICES }],
  ['ocrLanguage', 'text', '', 'OCR 语言（留空=用户语言，如 zh-Hans-CN） / OCR language', { maxLength: 32 }],
  ['browserApp', 'enum', 'auto', '浏览器 / Browser', { choices: BROWSER_APPS }],
  ['browserPath', 'text', '', '自定义浏览器路径 / Custom browser executable', { maxLength: 1024 }],
  ['browserHeadless', 'boolean', false, '无头启动浏览器 / Headless browser', {}],
  ['browserAttachUser', 'boolean', false, '允许连接用户浏览器（需白名单+审批） / Allow attaching to user browser', {}],
  ['browserWhitelist', 'domains', Object.freeze([]), '连接用户浏览器时允许的域名 / Domains allowed for user browser', { maxItems: 64, maxLength: 253 }],
  ['browserIdleSeconds', 'integer', 120, '浏览器空闲回收秒数 / Browser idle release (s)', { min: 15, max: 3600 }],
  ['terminalShell', 'enum', 'powershell', '终端默认 shell / Default terminal shell', { choices: TERMINAL_SHELLS }],
  ['terminalTimeoutMs', 'integer', 30000, '终端默认超时毫秒 / Default terminal timeout (ms)', { min: 1000, max: 600000 }],
  ['auditRetentionDays', 'integer', 30, '审计日志保留天数 / Audit retention (days)', { min: 1, max: 365 }],
  ['auditMaxBytes', 'integer', 4 * 1024 * 1024, '审计查询最大字节 / Audit query cap (bytes)', { min: 65536, max: 64 * 1024 * 1024 }],
  ['softPauseTakeoverMinutes', 'integer', 30, '软暂停接管阈值（分钟，standard/relaxed 档按档位倍数触发） / Soft pause takeover minutes', { min: 1, max: 600, draft: true }],
  ['notifyOnSoftLimit', 'boolean', true, '触发软上限时通知 / Notify on soft limit', {}],
]);

function materializeField(row) {
  const [key, type, initial, description, rule] = row;
  const field = { type, default: initial, description };
  if (rule.choices) field.values = Object.freeze([...rule.choices]);
  if (rule.min !== undefined) field.min = rule.min;
  if (rule.max !== undefined) field.max = rule.max;
  if (rule.maxLength !== undefined) field.maxLength = rule.maxLength;
  if (rule.maxItems !== undefined) field.maxItems = rule.maxItems;
  if (rule.draft) field.draft = true;
  return [key, Object.freeze(field)];
}

export const SETTINGS_SCHEMA = Object.freeze(Object.fromEntries(SETTING_ROWS.map(materializeField)));
export const SETTING_KEYS = Object.freeze(Object.keys(SETTINGS_SCHEMA));

const cloneDefault = (value) => (Array.isArray(value) ? [...value] : value);

export const DEFAULT_SETTINGS = Object.freeze(Object.fromEntries(
  SETTING_KEYS.map((key) => [key, cloneDefault(SETTINGS_SCHEMA[key].default)]),
));

// UI 草稿态默认值：默认配置用 auto，但客户端首次打开设置页希望显示 full。
const UI_BOOTSTRAP_OVERRIDES = Object.freeze({ toolPreset: 'full' });

export const CLIENT_DEFAULT_SETTINGS = Object.freeze(Object.fromEntries(
  SETTING_KEYS.map((key) => {
    const field = SETTINGS_SCHEMA[key];
    if (Object.hasOwn(UI_BOOTSTRAP_OVERRIDES, key)) return [key, UI_BOOTSTRAP_OVERRIDES[key]];
    return [key, cloneDefault(field.default)];
  }),
));

export const SETTING_CHOICES = Object.freeze(Object.fromEntries(
  SETTING_KEYS.filter((key) => Array.isArray(SETTINGS_SCHEMA[key].values)).map((key) => [key, [...SETTINGS_SCHEMA[key].values]]),
));

export const SETTING_SWITCHES = Object.freeze(SETTING_KEYS.filter((key) => SETTINGS_SCHEMA[key].type === 'boolean'));

export function settingsUiMetadata() {
  return SETTING_KEYS.map((key) => {
    const field = SETTINGS_SCHEMA[key];
    return {
      key,
      type: field.type,
      default: cloneDefault(field.default),
      choices: field.values ? [...field.values] : undefined,
      min: field.min,
      max: field.max,
      description: field.description,
    };
  });
}

// Schemastery 适配：按类型分别构建，不依赖通用 switch helper。
export function createSettingsFields(z) {
  const build = {
    boolean: (field) => z.boolean().default(field.default),
    enum: (field) => z.union(field.values.map((v) => z.const(v))).default(field.default),
    integer: (field) => z.number().min(field.min).max(field.max).default(field.default),
    text: (field) => z.string().default(field.default),
    tools: (field) => z.array(z.union(TOOL_NAMES.map((n) => z.const(n)))).max(TOOL_NAMES.length).default([...field.default]),
    domains: (field) => z.array(z.string()).max(field.maxItems).default([...field.default]),
  };
  const out = {};
  for (const key of SETTING_KEYS) {
    const field = SETTINGS_SCHEMA[key];
    const maker = build[field.type];
    if (!maker) throw new Error(`Unsupported setting type for ${key}: ${field.type}`);
    let schema = maker(field);
    if (field.description) schema = schema.description(field.description);
    out[key] = schema;
  }
  return out;
}

const VALIDATORS = Object.freeze({
  boolean(key, value) {
    if (typeof value !== 'boolean') throw new TypeError(`setting ${key} expects boolean, got ${typeof value}`);
    return value;
  },
  enum(key, value, field) {
    if (!field.values.includes(value)) throw new RangeError(`setting ${key} expects one of: ${field.values.join('|')}`);
    return value;
  },
  integer(key, value, field) {
    if (!Number.isSafeInteger(value) || value < field.min || value > field.max) {
      throw new RangeError(`setting ${key} expects integer within ${field.min}..${field.max}`);
    }
    return value;
  },
  text(key, value, field) {
    if (typeof value !== 'string') throw new TypeError(`setting ${key} expects text`);
    if (field.maxLength && value.length > field.maxLength) throw new RangeError(`setting ${key} exceeds max length ${field.maxLength}`);
    return value;
  },
  tools(key, value) {
    if (!Array.isArray(value) || value.some((item) => !TOOL_NAME_SET.has(item))) {
      throw new RangeError(`setting ${key} expects only known tool names`);
    }
    return value;
  },
  domains(key, value, field) {
    if (!Array.isArray(value) || value.length > field.maxItems) throw new RangeError(`setting ${key} expects at most ${field.maxItems} domains`);
    for (const item of value) {
      if (typeof item !== 'string' || item.length > field.maxLength) throw new RangeError(`setting ${key} contains invalid domain entry`);
    }
    return value;
  },
});

export function validateSetting(key, value) {
  const entry = Object.prototype.hasOwnProperty.call(SETTINGS_SCHEMA, key) ? SETTINGS_SCHEMA[key] : null;
  if (entry === null) throw new Error(`unknown setting key: ${key}`);
  const validator = VALIDATORS[entry.type];
  if (typeof validator !== 'function') throw new Error(`unsupported setting type: ${entry.type}`);
  return validator(key, value, entry);
}

export function normalizeDomain(raw) {
  let text = String(raw ?? '').trim().toLowerCase();
  if (!text) return '';
  if (text.includes('://')) {
    try { text = new URL(text).hostname; } catch { return ''; }
  }
  const portMatch = /^(.*):(\d+)$/.exec(text);
  if (portMatch && portMatch[1].includes('.') === false && portMatch[1].includes(':') === false && /^\d+$/.test(portMatch[2])) {
    // 形如 example.com:8080 或 [::1]:8080：仅剥离端口部分
    text = portMatch[1];
  } else if (portMatch) {
    text = portMatch[1];
  }
  text = text.replace(/\.+$/, '');
  if (text.startsWith('*.')) text = text.slice(2);
  if (!text || text.length > 253 || text.startsWith('.') || text.startsWith('-') || text.includes('..')) return '';
  const ascii = /^[a-z0-9.-]+$/.test(text);
  const unicode = /^[\u00a1-\uffff0-9.-]+$/u.test(text);
  if (!ascii && !unicode) return '';
  try { return new URL(`http://${text}`).hostname.toLowerCase(); } catch { return ''; }
}

export function normalizeDomainList(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const result = [];
  for (const entry of list) {
    const domain = normalizeDomain(entry);
    if (!domain || seen.has(domain)) continue;
    seen.add(domain);
    result.push(domain);
  }
  return result;
}