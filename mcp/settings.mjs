// 星弦 · 设置规范化（纯函数，无 Host 依赖）
import { DEFAULT_SETTINGS, SETTINGS_SCHEMA, TOOL_PRESET_VALUES, normalizeDomainList, validateSetting } from './settings-schema.mjs';
import { TOOL_NAMES, toolsForPreset, LITE_TOOLS } from './catalog.mjs';

export const DEFAULT_SETTINGS_SNAPSHOT = DEFAULT_SETTINGS;

const PLAIN_KEYS = Object.keys(SETTINGS_SCHEMA);

function unwrapVolatile(value) {
  // DSH Host 的设置字段可能是只读引用（带 get()）或普通标量
  if (value && typeof value === 'object' && typeof value.get === 'function') {
    try { return value.get(); } catch { return undefined; }
  }
  return value;
}

export function normalizeSettings(input = {}) {
  const source = input && typeof input === 'object' ? input : {};
  const out = {};
  for (const key of PLAIN_KEYS) {
    const field = SETTINGS_SCHEMA[key];
    let value = unwrapVolatile(Object.hasOwn(source, key) ? source[key] : undefined);
    if (value === undefined || value === null) value = Array.isArray(field.default) ? [...field.default] : field.default;
    try {
      if (field.type === 'tools') {
        const list = Array.isArray(value) ? value.filter((n) => TOOL_NAMES.includes(n)) : [...field.default];
        value = list.length ? [...new Set(list)] : [...field.default];
        if (!value.includes('tools')) value.unshift('tools');
      } else if (field.type === 'domains') {
        value = normalizeDomainList(value).slice(0, field.maxItems ?? 64);
      } else if (field.type === 'integer') {
        value = Number.isFinite(value) ? Math.min(field.max, Math.max(field.min, Math.round(value))) : field.default;
      } else if (field.type === 'text') {
        value = String(value ?? '').slice(0, field.maxLength ?? 1024);
      } else if (field.type === 'boolean') {
        value = Boolean(value);
      } else if (field.type === 'enum') {
        if (!field.values.includes(value)) value = field.default;
      }
      validateSetting(key, value);
    } catch {
      value = Array.isArray(field.default) ? [...field.default] : field.default;
    }
    out[key] = value;
  }
  return out;
}

export function repairStaleSettings(input = {}) {
  const source = input && typeof input === 'object' ? input : {};
  const repaired = [];
  const value = { ...source };
  for (const key of PLAIN_KEYS) {
    const field = SETTINGS_SCHEMA[key];
    if (!Object.hasOwn(value, key) || value[key] === undefined) continue;
    try {
      let candidate = unwrapVolatile(value[key]);
      if (field.type === 'tools' && Array.isArray(candidate)) {
        const kept = candidate.filter((n) => TOOL_NAMES.includes(n));
        if (kept.length !== candidate.length) { value[key] = kept; repaired.push(key); }
      } else if (field.type === 'domains') {
        const normalized = normalizeDomainList(candidate);
        if (JSON.stringify(normalized) !== JSON.stringify(candidate)) { value[key] = normalized; repaired.push(key); }
      } else {
        validateSetting(key, candidate);
      }
    } catch {
      value[key] = Array.isArray(field.default) ? [...field.default] : field.default;
      repaired.push(key);
    }
  }
  return { value: normalizeSettings(value), repaired };
}

// 实际生效的工具集：preset=auto 时按 toolMode（full/lite/lazy）；custom 用 enabledTools
export function enabledToolsForSettings(settings) {
  const s = normalizeSettings(settings);
  if (s.toolPreset === 'custom') return toolsForPreset('custom', s.enabledTools);
  if (s.toolPreset === 'auto') {
    if (s.toolMode === 'lite') return [...LITE_TOOLS];
    if (s.toolMode === 'lazy') return ['tools'];
    return [...TOOL_NAMES];
  }
  if (TOOL_PRESET_VALUES.includes(s.toolPreset)) return toolsForPreset(s.toolPreset, s.enabledTools);
  return [...TOOL_NAMES];
}

// 只要影响 MCP 桥启动参数的字段变化才需要重建桥
export function toolSelectionKey(settings) {
  const s = normalizeSettings(settings);
  const tools = s.toolPreset === 'custom' ? [...s.enabledTools].sort() : enabledToolsForSettings(s);
  return JSON.stringify({
    computerUseEnabled: s.computerUseEnabled,
    desktopEnabled: s.desktopEnabled,
    browserEnabled: s.browserEnabled,
    toolPreset: s.toolPreset,
    toolMode: s.toolMode,
    enabledTools: tools,
    quotaProfile: s.quotaProfile,
    browserApp: s.browserApp,
    browserPath: s.browserPath,
    browserHeadless: s.browserHeadless,
    browserAttachUser: s.browserAttachUser,
    browserWhitelist: s.browserWhitelist,
    ocrLanguage: s.ocrLanguage,
    terminalShell: s.terminalShell,
    terminalTimeoutMs: s.terminalTimeoutMs,
    auditMaxBytes: s.auditMaxBytes,
  });
}

export function bridgeEnv(settings, runtime = {}) {
  const s = normalizeSettings(settings);
  const env = {
    ELECTRON_RUN_AS_NODE: '1',
    XX_DATA_DIR: runtime.dataRoot ?? '',
    XX_QUOTA_PROFILE: s.quotaProfile,
    XX_TOOL_PRESET: s.toolPreset === 'auto' ? (s.toolMode === 'lite' ? 'lite' : s.toolMode === 'lazy' ? 'lazy' : 'full') : s.toolPreset,
    XX_ENABLED_TOOLS: JSON.stringify(enabledToolsForSettings(s)),
    XX_COMPUTER_USE_ENABLED: s.computerUseEnabled ? '1' : '0',
    XX_DESKTOP_ENABLED: s.desktopEnabled ? '1' : '0',
    XX_BROWSER_ENABLED: s.browserEnabled ? '1' : '0',
    XX_BROWSER_APP: s.browserApp,
    XX_BROWSER_PATH: s.browserPath,
    XX_BROWSER_HEADLESS: s.browserHeadless ? '1' : '0',
    XX_BROWSER_ATTACH_USER: s.browserAttachUser ? '1' : '0',
    XX_BROWSER_WHITELIST: JSON.stringify(s.browserWhitelist),
    XX_BROWSER_IDLE_SECONDS: String(s.browserIdleSeconds),
    XX_OCR_LANGUAGE: s.ocrLanguage,
    XX_TERMINAL_SHELL: s.terminalShell,
    XX_TERMINAL_TIMEOUT_MS: String(s.terminalTimeoutMs),
    XX_AUDIT_MAX_BYTES: String(s.auditMaxBytes),
    XX_AUDIT_RETENTION_DAYS: String(s.auditRetentionDays),
    XX_NOTIFY_SOFT_LIMIT: s.notifyOnSoftLimit ? '1' : '0',
    XX_SETTINGS_JSON: JSON.stringify(s),
  };
  if (runtime.approvalSecret) env.XX_APPROVAL_SECRET = runtime.approvalSecret;
  if (runtime.hostPids) env.XX_HOST_PIDS = runtime.hostPids.join(',');
  if (runtime.hostExe) env.XX_HOST_EXE = runtime.hostExe;
  if (runtime.hostPorts) env.XX_HOST_PORTS = runtime.hostPorts.join('|');
  if (runtime.hostPortFile) env.XX_HOST_PORT_FILE = runtime.hostPortFile;
  if (runtime.configFile) env.XX_CONFIG_FILE = runtime.configFile;
  if (runtime.powershell) env.XX_POWERSHELL = runtime.powershell;
  if (process.env.DSH_HOME) env.DSH_HOME = process.env.DSH_HOME;
  if (process.env.USERPROFILE) env.USERPROFILE = process.env.USERPROFILE;
  return env;
}

export function readSettingsFromEnv(env = process.env) {
  if (env.XX_SETTINGS_JSON) {
    try { return normalizeSettings(JSON.parse(env.XX_SETTINGS_JSON)); } catch { /* fallthrough */ }
  }
  const partial = {};
  if (env.XX_QUOTA_PROFILE) partial.quotaProfile = env.XX_QUOTA_PROFILE;
  if (env.XX_BROWSER_APP) partial.browserApp = env.XX_BROWSER_APP;
  if (env.XX_BROWSER_PATH) partial.browserPath = env.XX_BROWSER_PATH;
  if (env.XX_BROWSER_HEADLESS) partial.browserHeadless = env.XX_BROWSER_HEADLESS === '1';
  if (env.XX_BROWSER_ATTACH_USER) partial.browserAttachUser = env.XX_BROWSER_ATTACH_USER === '1';
  if (env.XX_BROWSER_WHITELIST) {
    try { partial.browserWhitelist = JSON.parse(env.XX_BROWSER_WHITELIST); } catch { /* ignore */ }
  }
  if (env.XX_OCR_LANGUAGE) partial.ocrLanguage = env.XX_OCR_LANGUAGE;
  if (env.XX_TERMINAL_SHELL) partial.terminalShell = env.XX_TERMINAL_SHELL;
  if (env.XX_TERMINAL_TIMEOUT_MS) partial.terminalTimeoutMs = Number(env.XX_TERMINAL_TIMEOUT_MS);
  if (env.XX_AUDIT_MAX_BYTES) partial.auditMaxBytes = Number(env.XX_AUDIT_MAX_BYTES);
  if (env.XX_AUDIT_RETENTION_DAYS) partial.auditRetentionDays = Number(env.XX_AUDIT_RETENTION_DAYS);
  if (env.XX_NOTIFY_SOFT_LIMIT) partial.notifyOnSoftLimit = env.XX_NOTIFY_SOFT_LIMIT === '1';
  return normalizeSettings(partial);
}