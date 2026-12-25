// 星弦 · 单一策略引擎（Host 钩子与 MCP server 共用同一套判定）
// 设计目标：
//   - 硬闸只留安全底线：宿主保护、云 metadata / UNC / 危险 scheme、破坏性动作一次性 grant
//   - 普通调用一律 allow；软上限由 soft-limits.mjs 负责，不在这里拒绝
//   - 纯函数式判定 evaluatePolicy(tool, args, context) → verdict
//   - Host 铸 grant（HMAC-SHA256 + 参数摘要 + 过期时间），MCP server 验证；无共享密钥时退化为本地内存账本
//   - 工具参数中夹带 "__xxGrant" 一律视为伪造并拒绝（只有 Host 钩子可以注入）

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { stableStringify } from './protocol.mjs';
import { ERROR_CODES } from './errors.mjs';
import { domainMatchesWhitelist } from './browser/psl.mjs';

export const GRANT_FIELD = '__xxGrant';
export const GRANT_TTL_MS = 90_000;

export const METADATA_HOSTS = Object.freeze([
  '169.254.169.254',
  '169.254.170.2',
  'metadata.google.internal',
  'metadata.goog',
  '100.100.100.200',
  'fd00:ec2::254',
]);

export const CRITICAL_PROCESS_NAMES = Object.freeze([
  'system', 'idle', 'registry', 'smss.exe', 'csrss.exe', 'wininit.exe', 'winlogon.exe',
  'services.exe', 'lsass.exe', 'lsaiso.exe', 'svchost.exe', 'dwm.exe', 'fontdrvhost.exe',
  'memory compression', 'secure system', 'sihost.exe', 'ctfmon.exe',
]);

export const SYSTEM_PATH_PREFIXES = Object.freeze([
  'c:\\windows', 'c:\\program files', 'c:\\program files (x86)', 'c:\\programdata',
  '%windir%', '%systemroot%', '%programfiles%', '\\windows\\system32',
]);

const DANGEROUS_SCHEMES = Object.freeze(['javascript:', 'data:', 'vbscript:', 'blob:']);

function lower(value) {
  return String(value ?? '').trim().toLowerCase();
}

function normalizeProcessName(name) {
  const base = String(name ?? '').trim().split(/[\\/]/).pop() ?? '';
  const l = base.toLowerCase();
  return l.endsWith('.exe') ? l : `${l}.exe`;
}

export function parseHostEnv(env = process.env) {
  const pids = [];
  for (const part of String(env.XX_HOST_PIDS ?? '').split(/[,;\s]+/)) {
    const n = Number(part);
    if (Number.isInteger(n) && n > 0) pids.push(n);
  }
  for (const key of ['XX_HOST_PID', 'XX_HOST_UI_PID']) {
    const n = Number(env[key]);
    if (Number.isInteger(n) && n > 0 && !pids.includes(n)) pids.push(n);
  }
  const ports = [];
  for (const part of String(env.XX_HOST_PORTS ?? '').split(/[|,;\s]+/)) {
    const n = Number(part);
    if (Number.isInteger(n) && n > 0 && n < 65536) ports.push(n);
  }
  return {
    pids,
    ports,
    exe: env.XX_HOST_EXE ? String(env.XX_HOST_EXE) : '',
    selfPid: process.pid,
    dataRoot: env.XX_DATA_DIR ? String(env.XX_DATA_DIR) : '',
  };
}

export function isUncPath(value) {
  const text = String(value ?? '').trim();
  if (!text) return false;
  if (text.startsWith('\\\\') || text.startsWith('//')) return true;
  return /^[a-z]:\\\\/i.test(text) === false && /^(?:\\\\|\/\/)[^\\/]/.test(text);
}

export function isCloudMetadataHost(host) {
  const h = lower(host).replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!h) return false;
  return METADATA_HOSTS.includes(h) || METADATA_HOSTS.includes(h.replace(/:\d+$/, ''));
}

export function urlHost(raw) {
  try {
    const u = new URL(String(raw));
    return { protocol: u.protocol, hostname: u.hostname, href: u.href };
  } catch {
    return null;
  }
}

function textContainsMetadataLiteral(text) {
  const s = lower(text);
  return METADATA_HOSTS.some((h) => s.includes(h));
}

function collectStrings(value, depth = 0, out = []) {
  if (depth > 8 || value == null) return out;
  if (typeof value === 'string') { out.push(value); return out; }
  if (typeof value === 'number' || typeof value === 'boolean') return out;
  if (Array.isArray(value)) { for (const item of value) collectStrings(item, depth + 1, out); return out; }
  if (typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      if (k === GRANT_FIELD) continue;
      out.push(k);
      collectStrings(v, depth + 1, out);
    }
  }
  return out;
}

function looksLikeSystemPath(raw) {
  const text = lower(String(raw ?? '').replace(/\//g, '\\'));
  if (!text) return false;
  const expanded = text
    .replace(/^%windir%/g, 'c:\\windows')
    .replace(/^%systemroot%/g, 'c:\\windows')
    .replace(/^%programfiles%/g, 'c:\\program files')
    .replace(/^%programfiles\(x86\)%/g, 'c:\\program files (x86)')
    .replace(/^%programdata%/g, 'c:\\programdata');
  return SYSTEM_PATH_PREFIXES.some((p) => {
    const prefix = p.replace(/\//g, '\\');
    if (prefix.startsWith('%')) return false;
    return expanded === prefix || expanded.startsWith(prefix + '\\');
  });
}

export function looksLikeLnk(raw) {
  return lower(raw).endsWith('.lnk');
}

function makeVerdict(kind, tool, reason, extra = {}) {
  return {
    kind,
    tool,
    reason,
    code: extra.code ?? (kind === 'deny' ? ERROR_CODES.POLICY_DENIED : kind === 'ask' ? ERROR_CODES.APPROVAL_REQUIRED : undefined),
    rule: extra.rule ?? '',
    severity: extra.severity ?? (kind === 'deny' ? 'hard' : kind === 'ask' ? 'confirm' : 'none'),
    details: extra.details,
    hint: extra.hint,
  };
}

export function evaluatePolicy(tool, rawArgs, context = {}) {
  const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};
  const mode = context.mode === 'free' ? 'free' : 'safe';
  const host = context.host ?? parseHostEnv(context.env ?? process.env);
  const hostPorts = (host.ports ?? []).map(String);
  const settings = context.settings ?? {};
  const strings = collectStrings(args);

  if (Object.hasOwn(args, GRANT_FIELD)) {
    return makeVerdict('deny', tool, 'arguments contain reserved grant field; grants may only be injected by the DSH host hook', {
      rule: 'grant-forged', code: ERROR_CODES.APPROVAL_INVALID,
    });
  }

  if (settings.computerUseEnabled === false) {
    return makeVerdict('deny', tool, 'computer use is disabled in Xingxian settings', { rule: 'settings-disabled' });
  }
  if (String(tool).match(/^(health|snapshot|accessibility_tree|list_windows|find|element_info|ocr|screenshot|wait_for|click|double_click|move|drag|scroll|type_text|keypress|focus|invoke|set_value|activate_window|move_window|close_window|launch_app|user_guide)$/) && settings.desktopEnabled === false) {
    return makeVerdict('deny', tool, 'desktop channel is disabled in Xingxian settings', { rule: 'desktop-disabled' });
  }
  if (tool === 'browser' && settings.browserEnabled === false) {
    return makeVerdict('deny', tool, 'browser channel is disabled in Xingxian settings', { rule: 'browser-disabled' });
  }

  // ---- 通用拒绝：云 metadata / 危险 scheme（仅 URL 字段或 scheme 起始字符串，避免误伤普通文本） ----
  for (const s of strings) {
    if (textContainsMetadataLiteral(s)) {
      return makeVerdict('deny', tool, 'cloud metadata endpoint is blocked by policy', { rule: 'metadata-host', details: { sample: s.slice(0, 120) } });
    }
  }
  const urlCandidates = [];
  for (const key of ['url', 'urlContains', 'href', 'src']) {
    if (typeof args[key] === 'string' && args[key]) urlCandidates.push(args[key]);
  }
  for (const s of strings) {
    const trimmed = String(s).trim();
    if (/^(?:file|javascript|vbscript|data):/i.test(trimmed)) urlCandidates.push(trimmed);
  }
  for (const candidate of urlCandidates) {
    const m = /^(file|javascript|vbscript|data):/i.exec(String(candidate).trim());
    if (!m) continue;
    const scheme = `${m[1].toLowerCase()}:`;
    if (DANGEROUS_SCHEMES.includes(scheme)) {
      return makeVerdict('deny', tool, `dangerous URL scheme blocked: ${scheme}`, { rule: 'dangerous-scheme' });
    }
    if (scheme === 'file:') {
      if (tool === 'browser' && lower(args.action || '') === 'bidi_navigate') {
        return makeVerdict('deny', tool, 'file: URL is not allowed for bidi_navigate (http/https only)', { rule: 'bidi-scheme' });
      }
      if (tool === 'browser') {
        return makeVerdict('ask', tool, 'navigating to a file: URL requires approval', { rule: 'file-scheme' });
      }
      return makeVerdict('deny', tool, 'file: URL is not allowed for this tool', { rule: 'file-scheme' });
    }
  }

  // ---- 宿主保护：任何进程/命令/启动/关闭动作指向宿主 ----
  if (host.pids.length && ['process', 'terminal', 'launch_app'].includes(tool)) {
    const text = strings.join(' ');
    for (const pid of host.pids) {
      if (new RegExp(`(^|\\D)${pid}(\\D|$)`).test(text) && tool === 'process' && args.action === 'kill' && Number(args.pid) === pid) {
        return makeVerdict('deny', tool, `refusing to kill DSH host process (pid ${pid})`, { rule: 'host-process' });
      }
      if (tool === 'terminal' && new RegExp(`(?:taskkill|stop-process|kill)\\b[^\\n]*\\b${pid}\\b`, 'i').test(text)) {
        return makeVerdict('deny', tool, 'command targets the DSH host process', { rule: 'host-process' });
      }
    }
  }
  if (hostPorts.length) {
    if (tool === 'browser') {
      for (const candidate of [args.url, args.urlContains].filter((v) => typeof v === 'string' && v)) {
        const info = urlHost(candidate);
        if (info && ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(info.hostname.toLowerCase())) {
          try {
            const port = new URL(String(candidate)).port || (info.protocol === 'https:' ? '443' : '80');
            if (hostPorts.includes(String(Number(port)))) {
              return makeVerdict('deny', tool, 'navigating to the DSH host internal port is blocked', { rule: 'host-port' });
            }
          } catch { /* ignore */ }
        }
      }
    }
    if (['browser', 'terminal', 'launch_app', 'process'].includes(tool)) {
      for (const s of strings) {
        const m = /(?:127\.0\.0\.1|localhost|\[::1\]):(\d+)/i.exec(s);
        if (m && hostPorts.includes(String(Number(m[1])))) {
          return makeVerdict('deny', tool, `access to DSH host internal port ${m[1]} is blocked`, { rule: 'host-port' });
        }
      }
    }
  }

  // ---- 逐工具规则 ----
  switch (tool) {
    case 'terminal': {
      const cmd = String(args.command ?? '');
      if (/\b(?:invoke-webrequest|iwr|curl|wget|irm)\b[^\n]*(?:169\.254|metadata\.google)/i.test(cmd)) {
        return makeVerdict('deny', tool, 'command probes cloud metadata service', { rule: 'metadata-host' });
      }
      if (cmd.length > 0 && /```|<\s*script/i.test(cmd)) {
        return makeVerdict('deny', tool, 'command contains script-injection markup', { rule: 'injection' });
      }
      return makeVerdict('allow', tool, 'terminal is an explicit shell tool');
    }

    case 'file': {
      const action = lower(args.action || 'read');
      const paths = [args.path, args.destination, args.source, args.to].filter((p) => typeof p === 'string');
      for (const p of paths) {
        if (/^\\\\\?\\/.test(p)) {
          return makeVerdict('deny', tool, 'extended-length \\\\?\\ paths are not allowed', { rule: 'device-path' });
        }
        if (isUncPath(p)) {
          return makeVerdict('deny', tool, `UNC / network paths are not allowed: ${p.slice(0, 80)}`, { rule: 'unc-path' });
        }
      }
      if (['delete', 'move', 'copy', 'write', 'append'].includes(action)) {
        const risky = paths.filter((p) => looksLikeSystemPath(p));
        if (risky.length && (action === 'delete' || action === 'move')) {
          return makeVerdict('ask', tool, `modifying system path requires approval: ${risky[0]}`, { rule: 'system-path' });
        }
        if (action === 'delete') {
          return makeVerdict('ask', tool, 'deleting files requires approval', { rule: 'file-delete' });
        }
      }
      return makeVerdict('allow', tool, '');
    }

    case 'process': {
      const action = lower(args.action || 'list');
      if (action === 'kill') {
        const rawName = args.pattern ?? args.name ?? '';
        if (rawName && !/^[A-Za-z0-9_.\-]+(\.exe)?$/i.test(String(rawName).trim())) {
          return makeVerdict('deny', tool, 'process kill pattern contains unsafe characters', { rule: 'process-pattern-invalid' });
        }
        const rawRef = rawName ?? args.pid ?? '';
        const patternBase = normalizeProcessName(String(rawName).trim().replace(/\.exe$/i, ''));
        const name = normalizeProcessName(rawName);
        const pid = Number(args.pid);
        if (name && CRITICAL_PROCESS_NAMES.includes(name)) {
          return makeVerdict('deny', tool, `refusing to kill critical process: ${name}`, { rule: 'critical-process' });
        }
        if (rawName && (/[*?]/.test(String(rawName)) || CRITICAL_PROCESS_NAMES.some((c) => patternBase === c.replace(/\.exe$/, '')))) {
          if (CRITICAL_PROCESS_NAMES.some((c) => c.startsWith(patternBase.replace(/[*?].*$/, '')) && patternBase.replace(/[*?].*$/, '').length >= 3)) {
            return makeVerdict('deny', tool, `refusing to kill critical process pattern: ${args.pattern}`, { rule: 'critical-process' });
          }
        }
        if (pid === process.pid || pid === host.selfPid) {
          return makeVerdict('deny', tool, 'refusing to kill the Xingxian MCP server process', { rule: 'self-process' });
        }
        if (host.pids.includes(pid)) {
          return makeVerdict('deny', tool, 'refusing to kill the DSH host process', { rule: 'host-process' });
        }
        if (host.exe) {
          const hostBase = normalizeProcessName(host.exe);
          if (rawName && name === hostBase) {
            return makeVerdict('deny', tool, 'refusing to kill the DSH host executable', { rule: 'host-process' });
          }
          if (args.path && lower(args.path) === lower(host.exe)) {
            return makeVerdict('deny', tool, 'refusing to kill the DSH host executable', { rule: 'host-process' });
          }
        }
        return makeVerdict('ask', tool, `killing process ${rawRef} requires approval`, { rule: 'process-kill' });
      }
      if (action === 'start') {
        const cmdRaw = String(args.command ?? args.path ?? '');
        const cmdLower = lower(cmdRaw);
        if (args.args && Array.isArray(args.args) && args.args.length > 0) {
          return makeVerdict('ask', tool, 'starting a process with arguments requires approval', { rule: 'launch-args' });
        }
        if (looksLikeLnk(args.command) || looksLikeLnk(args.path)) {
          return makeVerdict('ask', tool, 'launching a shortcut (.lnk) requires approval', { rule: 'launch-lnk' });
        }
        const base = lower(cmdRaw.replace(/^["']|["']$/g, '').split(/[\\/]/).pop() || '');
        if (['cmd.exe', 'cmd', 'powershell.exe', 'powershell', 'pwsh.exe', 'pwsh', 'wscript.exe', 'cscript.exe', 'mshta.exe', 'rundll32.exe', 'regsvr32.exe', 'schtasks.exe', 'reg.exe', 'wmic.exe'].includes(base)) {
          return makeVerdict('ask', tool, `launching interpreter/tool ${base} requires approval`, { rule: 'launch-interpreter' });
        }
        if (/^(\\\\\?\\|\\\\)/.test(cmdRaw) || /(^|[\\/])windows[\\/](system32|syswow64|winsxs)([\\/]|$)/i.test(cmdLower) || /(^|[\\/])(start menu|startup)([\\/]|$)/i.test(cmdLower)) {
          return makeVerdict('ask', tool, 'launching from a sensitive or remote path requires approval', { rule: 'launch-sensitive-path' });
        }
        return makeVerdict('allow', tool, '');
      }
      return makeVerdict('allow', tool, '');
    }

    case 'registry': {
      const action = lower(args.action || 'get');
      const key = lower(args.key ?? '');
      if (action === 'set' || action === 'delete') {
        if (key.startsWith('hklm') || key.startsWith('hkcr') || key.startsWith('hku') || key.startsWith('hkey_local_machine') || key.startsWith('hkey_classes_root') || key.startsWith('hkey_users')) {
          return makeVerdict('ask', tool, `machine/user registry ${action} requires approval`, { rule: 'registry-machine' });
        }
        if (key.includes('\\run') || key.includes('\\runonce') || key.includes('\\policies\\')) {
          return makeVerdict('ask', tool, 'registry autorun/policy modification requires approval', { rule: 'registry-autorun' });
        }
      }
      if (action === 'delete' && (args.name === undefined || args.name === null)) {
        return makeVerdict('ask', tool, 'deleting an entire registry key requires approval', { rule: 'registry-delete-key' });
      }
      if (action === 'delete' && (args.name === '(Default)' || args.name === '')) {
        // 删除默认值本身属于值级删除；HKCU 普通键允许，但若整键语义被误传仍由 system 层 requireConfirm。
        return makeVerdict('allow', tool, '');
      }
      return makeVerdict('allow', tool, '');
    }

    case 'service': {
      const action = lower(args.action || 'list');
      if (['start', 'stop', 'restart'].includes(action)) {
        const name = lower(args.name ?? '');
        if (['lsass', 'wininit', 'csrss', 'smss', 'services', 'rpcss', 'dcomlaunch', 'winlogon', 'eventlog', 'sense'].includes(name)) {
          return makeVerdict('deny', tool, `refusing to ${action} critical service: ${name}`, { rule: 'critical-service' });
        }
        return makeVerdict('ask', tool, `service ${action} requires approval`, { rule: 'service-control' });
      }
      if (action === 'delete') {
        return makeVerdict('ask', tool, 'deleting a service requires approval', { rule: 'service-delete' });
      }
      return makeVerdict('allow', tool, '');
    }

    case 'launch_app': {
      const path = String(args.path ?? '');
      const argList = Array.isArray(args.args) ? args.args : [];
      if (looksLikeLnk(path)) return makeVerdict('ask', tool, 'launching a .lnk shortcut requires approval', { rule: 'launch-lnk' });
      if (argList.length > 0) return makeVerdict('ask', tool, 'launching an executable with arguments requires approval', { rule: 'launch-args' });
      if (host.exe && lower(path) === lower(host.exe)) return makeVerdict('deny', tool, 'refusing to launch another DSH host instance', { rule: 'host-process' });
      if (['cmd.exe', 'powershell.exe', 'pwsh.exe', 'wscript.exe', 'cscript.exe', 'mshta.exe'].includes(normalizeProcessName(path))) {
        return makeVerdict('ask', tool, 'launching an interpreter/shell requires approval', { rule: 'launch-interpreter' });
      }
      return makeVerdict('allow', tool, '');
    }

    case 'notify':
      return makeVerdict('allow', tool, '');

    case 'browser': {
      const action = lower(args.action || 'status');
      const url = args.url ? String(args.url) : '';
      const wantsAttach = action === 'attach' || (action === 'launch' && args.attachUser === true);
      if (wantsAttach) {
        if (!settings.browserAttachUser) {
          return makeVerdict('deny', tool, 'attaching to the user browser is disabled; enable browserAttachUser in settings', { rule: 'browser-attach-disabled' });
        }
        const allow = Array.isArray(settings.browserWhitelist) ? settings.browserWhitelist.filter(Boolean) : [];
        if (allow.length === 0) {
          return makeVerdict('deny', tool, 'attaching to the user browser requires a non-empty browserWhitelist', { rule: 'browser-attach-whitelist-empty' });
        }
        return makeVerdict('ask', tool, 'attaching to the user browser requires approval', { rule: 'browser-attach' });
      }
      const navigationAction = action === 'navigate' || action === 'open' || action === 'bidi_navigate';
      if (navigationAction && url) {
        const info = urlHost(url);
        if (!info) return makeVerdict('deny', tool, 'invalid URL', { rule: 'invalid-url' });
        if (action === 'bidi_navigate') {
          // BiDi 导航只允许 http/https；file:/javascript: 等一律拒绝，不能绕过 navigate 的 scheme 白名单。
          if (!['http:', 'https:'].includes(info.protocol)) {
            return makeVerdict('deny', tool, `unsupported BiDi navigation scheme: ${info.protocol}`, { rule: 'bidi-scheme' });
          }
        } else {
          if (info.protocol === 'file:') return makeVerdict('ask', tool, 'navigating to file: URL requires approval', { rule: 'file-scheme' });
          if (!['http:', 'https:', 'about:', 'chrome:', 'edge:'].includes(info.protocol)) {
            return makeVerdict('deny', tool, `unsupported URL scheme: ${info.protocol}`, { rule: 'scheme' });
          }
        }
        // 用户浏览器 / attachUser 与 BiDi 外部浏览器都复用同一份域名白名单判定。
        if (context.browserOwned === false || action === 'bidi_navigate') {
          const allow = Array.isArray(settings.browserWhitelist) ? settings.browserWhitelist.filter(Boolean) : [];
          if (allow.length === 0) {
            return makeVerdict('ask', tool, `navigating user browser without a whitelist (${info.hostname}) requires approval`, { rule: 'browser-whitelist-empty' });
          }
          if (!domainMatchesWhitelist(info.hostname, allow)) {
            return makeVerdict('ask', tool, `navigating user browser to non-whitelisted domain ${info.hostname} requires approval`, { rule: 'browser-whitelist' });
          }
        }
      }
      if (action === 'bidi_navigate' && !url) {
        return makeVerdict('deny', tool, 'bidi_navigate requires an http/https URL', { rule: 'bidi-url-required' });
      }
      if (action === 'bidi_eval' || action === 'frame_eval') {
        // 任意 JS 执行：必须先经用户审批（一次性 grant 绑定 expression/context/url），并限制表达式长度与空值。
        const expression = String(args.expression ?? '');
        if (!expression.trim()) return makeVerdict('deny', tool, `browser ${action} requires a non-empty expression`, { rule: 'browser-eval-empty' });
        if (expression.length > 4000) return makeVerdict('deny', tool, `browser ${action} expression exceeds 4000 characters`, { rule: 'browser-eval-limit' });
        return makeVerdict('ask', tool, `browser ${action} executes arbitrary page script and requires approval`, { rule: 'browser-script-eval' });
      }
      if (action === 'bidi_start') {
        return makeVerdict('ask', tool, 'starting a WebDriver BiDi browser session requires approval', { rule: 'browser-bidi-connect' });
      }
      if (action === 'extension_workflow_replay') {
        // 个人回放闸门：策略层先要求审批，工具层再校验宿主签名 approval（模型无法自签）。
        return makeVerdict('ask', tool, 'browser extension_workflow_replay requires user confirmation and host-signed approval', { rule: 'browser-workflow-replay' });
      }
      if (['extension_install', 'extension_remove', 'login_clear', 'login_allow'].includes(action)) {
        return makeVerdict('ask', tool, `browser ${action} modifies browser integration state and requires approval`, { rule: 'browser-integration-write' });
      }
      return makeVerdict('allow', tool, '');
    }

    case 'batch': {
      const steps = Array.isArray(args.steps) ? args.steps : [];
      if (args.workflow && args.workflow.run && steps.length === 0) {
        return makeVerdict('ask', tool, 'workflow run must be evaluated against expanded steps before execution', { rule: 'workflow-run-unexpanded' });
      }
      if (steps.length > 500) return makeVerdict('deny', tool, 'batch exceeds hard schema limit', { rule: 'batch-limit' });
      for (const step of steps) {
        if (!step || typeof step !== 'object') continue;
        const subTool = String(step.tool ?? step.name ?? '');
        if (subTool === GRANT_FIELD || Object.hasOwn(step, GRANT_FIELD)) {
          return makeVerdict('deny', tool, 'batch step carries reserved grant field', { rule: 'grant-forged' });
        }
        if (['terminal', 'file', 'process', 'registry', 'service', 'launch_app', 'browser'].includes(subTool)) {
          const sub = evaluatePolicy(subTool, step.args ?? step.arguments ?? step.params ?? {}, { ...context, mode });
          if (sub.kind === 'deny') return { ...sub, tool, rule: `batch:${sub.rule}`, reason: `batch step ${subTool}: ${sub.reason}` };
          if (sub.kind === 'ask') return { ...sub, tool, rule: `batch:${sub.rule}`, reason: `batch step ${subTool}: ${sub.reason}` };
        }
      }
      return makeVerdict('allow', tool, '');
    }

    case 'safety_mode':
      if (lower(args.action || 'status') === 'release_input') {
        return makeVerdict('ask', tool, 'resetting the emergency-stop input latch requires approval', { rule: 'release-input' });
      }
      return makeVerdict('allow', tool, '');

    case 'user_guide':
      return makeVerdict('allow', tool, '');

    case 'click':
    case 'double_click':
    case 'type_text':
    case 'keypress':
    case 'drag':
    case 'scroll': {
      // 宿主窗口自保护（物理输入）：elementId 由 worker 在解析元素后再次校验 pid；坐标无法在策略阶段判定
      return makeVerdict('allow', tool, '');
    }

    default:
      return makeVerdict('allow', tool, '');
  }
}

// ---------------------------------------------------------------------------
// 一次性 grant：HMAC 绑定 tool + 规范化参数 + 过期时间
// payload = base64url(JSON({t, d, e, n})) + "." + hex hmac
// ---------------------------------------------------------------------------
export function argsDigest(args) {
  const clean = { ...(args ?? {}) };
  delete clean[GRANT_FIELD];
  return crypto.createHash('sha256').update(stableStringify(clean)).digest('hex');
}

export function mintGrant(secret, tool, args, { now = Date.now(), ttlMs = GRANT_TTL_MS, extraDigest = '' } = {}) {
  if (!secret) throw new Error('mintGrant requires a non-empty secret');
  const nonce = crypto.randomBytes(9).toString('base64url');
  const payload = { t: String(tool), d: argsDigest(args), e: now + ttlMs, n: nonce, iat: now };
  if (extraDigest) payload.x = String(extraDigest);
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const mac = crypto.createHmac('sha256', Buffer.from(String(secret), 'utf8')).update(body).digest('hex');
  return `${body}.${mac}`;
}

// 文件系统一次性 nonce 消费：跨进程（Host 铸、MCP server 验）用 O_EXCL 创建 claim 文件保证仅成功一次。
function claimNonceInDir(dir, nonce, expiresAt, now) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    const key = crypto.createHash('sha256').update(String(nonce ?? '')).digest('hex').slice(0, 40);
    const file = path.join(dir, `${key}.used`);
    try {
      const fd = fs.openSync(file, 'wx');
      try { fs.writeSync(fd, String(expiresAt ?? now)); } finally { fs.closeSync(fd); }
    } catch (error) {
      if (error && error.code === 'EEXIST') return { ok: false, reason: 'grant already used' };
      throw error;
    }
    // 顺手清理过期 claim（最多每 64 次做一次，避免目录无限增长）
    if (Math.random() < 0.02) {
      try {
        for (const name of fs.readdirSync(dir)) {
          if (!name.endsWith('.used')) continue;
          const full = path.join(dir, name);
          try {
            const st = fs.statSync(full);
            if (now - st.mtimeMs > GRANT_TTL_MS * 4) fs.rmSync(full, { force: true });
          } catch { /* 忽略单个文件清理失败 */ }
        }
      } catch { /* 忽略清理失败 */ }
    }
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: `grant nonce store unavailable: ${error.message}` };
  }
}

export function verifyGrant(secret, grant, tool, args, { now = Date.now(), ledger = null, nonceDir = '', expectedExtra = '' } = {}) {
  if (typeof grant !== 'string' || !grant) return { ok: false, reason: 'missing grant token' };
  if (!secret && ledger) return ledger.consume(grant, tool, args, now, expectedExtra);
  const dot = grant.indexOf('.');
  if (dot <= 0) return { ok: false, reason: 'malformed grant token' };
  const body = grant.slice(0, dot);
  const mac = grant.slice(dot + 1);
  if (secret) {
    const expected = crypto.createHmac('sha256', Buffer.from(String(secret), 'utf8')).update(body).digest('hex');
    const a = Buffer.from(mac, 'hex');
    const b = Buffer.from(expected, 'hex');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return { ok: false, reason: 'grant signature mismatch' };
    let payload;
    try { payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); } catch { return { ok: false, reason: 'grant payload unreadable' }; }
    if (payload.t !== String(tool)) return { ok: false, reason: 'grant was issued for a different tool' };
    if (payload.d !== argsDigest(args)) return { ok: false, reason: 'grant does not match current arguments' };
    if (expectedExtra) {
      if (typeof payload.x !== 'string' || payload.x !== String(expectedExtra)) {
        return { ok: false, reason: 'grant does not match expanded workflow steps (workflow changed or grant not step-bound)' };
      }
    }
    if (typeof payload.e !== 'number' || payload.e < now) return { ok: false, reason: 'grant expired' };
    if (typeof payload.n !== 'string' || !payload.n) return { ok: false, reason: 'grant missing nonce' };
    if (nonceDir) {
      const claimed = claimNonceInDir(nonceDir, payload.n, payload.e, now);
      if (!claimed.ok) return { ok: false, reason: claimed.reason };
    }
    return { ok: true, nonce: payload.n, expiresAt: payload.e, mode: 'hmac' };
  }
  if (ledger) return ledger.consume(grant, tool, args, now, expectedExtra);
  return { ok: false, reason: 'no approval secret configured; approval grants are unavailable' };
}

export class LocalGrantLedger {
  constructor({ now = () => Date.now() } = {}) {
    this.now = now;
    this.entries = new Map();
  }

  mint(tool, args, { ttlMs = GRANT_TTL_MS, extraDigest = '' } = {}) {
    const token = crypto.randomBytes(18).toString('base64url');
    const digest = argsDigest(args);
    const expiresAt = this.now() + ttlMs;
    this.entries.set(token, { tool: String(tool), digest, extraDigest: extraDigest || '', expiresAt, usedAt: null });
    this.sweep();
    return token;
  }

  consume(token, tool, args, now = this.now(), expectedExtra = '') {
    const entry = this.entries.get(token);
    if (!entry) return { ok: false, reason: 'grant not found in local ledger' };
    if (entry.usedAt != null) return { ok: false, reason: 'grant already used' };
    if (entry.expiresAt < now) { this.entries.delete(token); return { ok: false, reason: 'grant expired' }; }
    if (entry.tool !== String(tool)) return { ok: false, reason: 'grant tool mismatch' };
    if (entry.digest !== argsDigest(args)) return { ok: false, reason: 'grant arguments mismatch' };
    if (expectedExtra && entry.extraDigest !== String(expectedExtra)) return { ok: false, reason: 'grant does not match expanded workflow steps' };
    entry.usedAt = now;
    this.entries.delete(token);
    return { ok: true, mode: 'local-ledger', expiresAt: entry.expiresAt };
  }

  sweep() {
    const now = this.now();
    for (const [token, entry] of this.entries) {
      if (entry.expiresAt < now || entry.usedAt != null) this.entries.delete(token);
    }
  }

  get size() { return this.entries.size; }
}

export class PolicyEngine {
  constructor({ env = process.env, settings = {}, modeProvider = () => 'safe', secret = env.XX_APPROVAL_SECRET || '', ledger = null, host = null, nonceDir = '' } = {}) {
    this.env = env;
    this.settings = settings;
    this.modeProvider = modeProvider;
    this.host = host ? { ...parseHostEnv(env), ...host, ports: (host.ports ?? parseHostEnv(env).ports).map(String) } : parseHostEnv(env);
    this.secret = secret || '';
    this.ledger = ledger ?? (this.secret ? null : new LocalGrantLedger());
    this.nonceDir = nonceDir || '';
  }

  updateSettings(settings) { this.settings = settings; }
  updateHost(host) { this.host = { ...(host ?? {}), ports: (host?.ports ?? []).map(String) }; }

  evaluate(tool, args, extra = {}) {
    const mode = extra.mode ?? this.modeProvider();
    return evaluatePolicy(tool, args, { env: this.env, settings: this.settings, host: this.host, mode, ...extra });
  }

  mintGrant(tool, args, options = {}) {
    if (this.secret) return mintGrant(this.secret, tool, args, options);
    return this.ledger.mint(tool, args, options);
  }

  verifyGrant(grant, tool, args, options = {}) {
    return verifyGrant(this.secret, grant, tool, args, { ledger: this.ledger, nonceDir: this.nonceDir, ...options });
  }

  // Host 钩子入口：返回 DSH 钩子可消费的判定
  hookDecision(tool, args) {
    const v = this.evaluate(tool, args);
    if (v.kind === 'allow') return { kind: 'allow' };
    return v;
  }
}

export function policySummary(engine) {
  return {
    hostPids: [...engine.host.pids],
    hostPorts: [...engine.host.ports],
    hostExe: engine.host.exe,
    secretBackedGrants: Boolean(engine.secret),
    localLedgerSize: engine.ledger ? engine.ledger.size : 0,
    metadataHosts: [...METADATA_HOSTS],
  };
}