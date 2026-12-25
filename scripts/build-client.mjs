// 星弦 · 客户端构建脚本
// 将 client/src/main.js、字符串表、工具目录与设置元数据打包为 mcp/client.js。
// 用法：node scripts/build-client.mjs [--check]
// 产物形态：window.__ModuleLoader__.load({ id: 'dsh-xingxian', factory: (require) => { ... } })

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fileURLToPath as toPath } from 'node:url';

import { zh } from '../client/src/strings/zh.mjs';
import { en } from '../client/src/strings/en.mjs';
import { TOOL_DEFS, TOOL_NAMES, LITE_TOOLS } from '../mcp/catalog.mjs';
import { SETTINGS_SCHEMA, SETTING_CHOICES, DEFAULT_SETTINGS, settingsUiMetadata } from '../mcp/settings-schema.mjs';
import { pluginVersion, ROUTE_PREFIX } from '../mcp/paths.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(SCRIPT_DIR, '..');
const SOURCE_MAIN = path.join(ROOT, 'client', 'src', 'main.js');
const OUTPUT = path.join(ROOT, 'mcp', 'client.js');
const HEADER_NOTE = '// 星弦（dsh-xingxian）客户端模块 · 由 scripts/build-client.mjs 生成，请勿手改；请修改 client/src。';

export function buildClientMeta() {
  const defs = TOOL_DEFS.map((def) => ({
    name: def.name,
    title: def.title,
    group: def.group,
    summary: def.summary,
    readOnly: Boolean(def.readOnly),
    lite: LITE_TOOLS.includes(def.name),
  }));
  const schema = {};
  for (const [key, field] of Object.entries(SETTINGS_SCHEMA)) {
    schema[key] = {
      type: field.type,
      default: Array.isArray(field.default) ? [...field.default] : field.default,
      description: field.description,
      ...(field.values ? { choices: [...field.values] } : {}),
      ...(field.min !== undefined ? { min: field.min } : {}),
      ...(field.max !== undefined ? { max: field.max } : {}),
      ...(field.maxItems !== undefined ? { maxItems: field.maxItems } : {}),
      ...(field.maxLength !== undefined ? { maxLength: field.maxLength } : {}),
    };
  }
  return {
    version: pluginVersion(),
    apiPrefix: ROUTE_PREFIX,
    pluginId: 'dsh-xingxian',
    allToolNames: [...TOOL_NAMES],
    liteTools: [...LITE_TOOLS],
    toolDefs: defs,
    settingsSchema: schema,
    settingsFields: settingsUiMetadata(),
    choices: SETTING_CHOICES,
    defaults: DEFAULT_SETTINGS,
    quotaProfiles: ['standard', 'relaxed', 'unlimited'],
    strings: { zh, en },
  };
}

function jsonSafe(value) {
  // 防止字符串中出现 </script> 之类的 HTML 结束序列影响宿主注入
  return JSON.stringify(value).replace(/<\//g, '<\\/').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}

export function buildClientSource() {
  const meta = buildClientMeta();
  const body = fs.readFileSync(SOURCE_MAIN, 'utf8');
  if (body.includes('__XX_CLIENT_META__TERMINATOR__')) throw new Error('reserved marker found in client source');
  const lines = [];
  lines.push(HEADER_NOTE);
  lines.push('(function () {');
  lines.push("  if (typeof window === 'undefined' || !window.__ModuleLoader__ || typeof window.__ModuleLoader__.load !== 'function') return;");
  lines.push('  var META = ' + jsonSafe(meta) + ';');
  lines.push('  window.__ModuleLoader__.load({');
  lines.push("    id: 'dsh-xingxian',");
  lines.push('    factory: function (require) {');
  lines.push("      'use strict';");
  lines.push('      var __XX_CLIENT_META = META;');
  lines.push('      var __exports = (function () {');
  lines.push(body.split(/\r?\n/).map((line) => '        ' + line).join('\n'));
  lines.push('        return __xxClientExports;');
  lines.push('      })();');
  lines.push('      return __exports;');
  lines.push('    }');
  lines.push('  });');
  lines.push('})();');
  lines.push('');
  return lines.join('\n');
}

export function checkClient({ quiet = false } = {}) {
  const expected = buildClientSource();
  let actual = null;
  try { actual = fs.readFileSync(OUTPUT, 'utf8'); } catch { /* missing */ }
  const ok = actual === expected;
  if (!quiet) {
    if (ok) process.stdout.write(`client bundle is up to date (${Buffer.byteLength(expected, 'utf8')} bytes)\n`);
    else if (actual === null) process.stdout.write('client bundle is missing; run node scripts/build-client.mjs\n');
    else process.stdout.write('client bundle is stale; run node scripts/build-client.mjs\n');
  }
  return { ok, expected, actual };
}

export function writeClient({ quiet = false } = {}) {
  const source = buildClientSource();
  fs.writeFileSync(OUTPUT, source, 'utf8');
  if (!quiet) process.stdout.write(`built ${path.relative(ROOT, OUTPUT)} (${Buffer.byteLength(source, 'utf8')} bytes, ${source.split('\n').length} lines)\n`);
  return source;
}

export function validateClientBundle() {
  const issues = [];
  const source = fs.readFileSync(OUTPUT, 'utf8');
  if (!source.includes("id: 'dsh-xingxian'")) issues.push('missing module id');
  if (!source.includes('factory: function (require)')) issues.push('missing factory');
  if (!source.includes('require(\'react\')')) issues.push('missing react require');
  if (!source.includes(ROUTE_PREFIX)) issues.push('missing API prefix');
  for (const name of TOOL_NAMES) {
    if (!source.includes(`"name":"${name}"`)) issues.push(`missing tool definition: ${name}`);
  }
  return { ok: issues.length === 0, issues };
}

function main(argv = process.argv.slice(2)) {
  if (argv.includes('--check')) {
    const res = checkClient();
    return res.ok ? 0 : 1;
  }
  if (argv.includes('--validate')) {
    const res = validateClientBundle();
    process.stdout.write(JSON.stringify(res, null, 2) + '\n');
    return res.ok ? 0 : 1;
  }
  writeClient();
  const check = validateClientBundle();
  if (!check.ok) {
    process.stderr.write('client validation failed:\n' + check.issues.join('\n') + '\n');
    return 1;
  }
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === toPath(import.meta.url)) {
  process.exitCode = main();
}