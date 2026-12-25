// 星弦 · 系统类工具处理器（terminal/file/process/clipboard/registry/service/notify）
// 参数契约按 schema-defs.mjs 转换到各 sys 模块；危险动作的 confirm + 审批 grant 双重把关。

import { ERROR_CODES, XxError } from '../errors.mjs';
import { runTerminal } from '../sys/terminal.mjs';
import { fileAction } from '../sys/files.mjs';
import { processAction } from '../sys/process.mjs';
import { clipboardAction } from '../sys/clipboard.mjs';
import { registryAction, normalizeRegistryKey } from '../sys/registry.mjs';
import { serviceAction } from '../sys/service.mjs';
import { notifyAction } from '../sys/notify.mjs';
import { checkPath, isSystemPathLike, isSensitivePathLike } from '../sys/path-guard.mjs';
import { SENSITIVE_PATTERNS } from '../audit.mjs';

function requireConfirm(args, what) {
  if (args.confirm !== true) {
    throw new XxError(ERROR_CODES.CONFIRM_REQUIRED, `${what} requires confirm=true`, { hint: '确认这是有意操作后再调用（confirm=true）；Host 还会要求用户审批。' });
  }
}

function maybeRedactClipboard(text) {
  let out = String(text ?? '');
  let redacted = false;
  for (const rule of SENSITIVE_PATTERNS) {
    const before = out;
    out = out.replace(rule.re, rule.replace);
    if (out !== before) redacted = true;
  }
  return { text: out, redacted };
}

export async function systemToolHandler(tool, args, ctx) {
  switch (tool) {
    case 'terminal': {
      const res = await runTerminal({
        command: args.command,
        shell: args.shell || ctx.settings.terminalShell || 'powershell',
        cwd: args.cwd,
        timeoutMs: Math.min(600000, Math.max(100, Number(args.timeoutMs) || ctx.settings.terminalTimeoutMs || 30000)),
        maxOutputBytes: args.maxOutputBytes,
        extraEnv: args.env ?? null,
        stdinText: args.stdin ?? null,
      });
      return res;
    }

    case 'file': {
      const action = String(args.action || '').toLowerCase();
      const mapped = {
        action,
        path: args.path,
        destination: args.target,
        content: args.content ?? '',
        encoding: args.encoding || 'utf8',
        offset: args.offset,
        maxBytes: args.limit,
        recursive: args.recursive,
        pattern: args.pattern,
        overwrite: args.overwrite,
      };
      if (action === 'delete') {
        requireConfirm(args, 'file.delete');
      }
      if (action === 'write' || action === 'append' || action === 'mkdir' || action === 'copy' || action === 'move') {
        const targets = action === 'copy' || action === 'move' ? [args.path, args.target] : [args.path];
        const sys = targets.some((p) => isSensitivePathLike(p) || isSystemPathLike(p));
        if (sys) requireConfirm(args, `file.${action} on a system path`);
        if (args.createParents === true) mapped.createParents = true;
      }
      if (action === 'copy' || action === 'move') {
        if (!args.target) throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, `file.${action} requires target`);
        mapped.destination = args.target;
      }
      if (action === 'list' && args.pattern) {
        // 通配符转正则
        const escaped = String(args.pattern).replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
        mapped.pattern = `^${escaped}$`;
      }
      return await fileAction(mapped);
    }

    case 'process': {
      const action = String(args.action || '').toLowerCase();
      if (action === 'list') {
        return await processAction({ action: 'list', limit: 1000, filter: args.pattern || '' });
      }
      if (action === 'start') {
        if (!args.command) throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, 'process.start requires command');
        const hasArgs = Array.isArray(args.args) && args.args.length > 0;
        const isLnk = /\.lnk$/i.test(args.command);
        if (hasArgs || isLnk) requireConfirm(args, 'process.start with arguments or shortcut');
        return await processAction({ action: 'start', path: args.command, args: args.args || [], cwd: args.cwd });
      }
      if (action === 'kill') {
        if (args.pid === undefined && !args.pattern) throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, 'process.kill requires pid or pattern (as name)');
        requireConfirm(args, 'process.kill');
        return await processAction({ action: 'kill', pid: args.pid, pattern: args.pattern, force: args.force !== false });
      }
      if (action === 'tree') {
        return await processAction({ action: 'tree', pid: args.pid });
      }
      throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, `process: unknown action "${action}"`);
    }

    case 'clipboard': {
      const action = String(args.action || 'get').toLowerCase();
      const res = await clipboardAction({ action, text: args.text }, { backend: ctx.backend });
      if (action === 'get' && typeof res.text === 'string') {
        if (args.allowSensitive) {
          res.sensitiveDisclosed = true;
        } else {
          const { text, redacted } = maybeRedactClipboard(res.text);
          if (redacted) { res.text = text; res.redacted = true; res.notice = '疑似凭据已脱敏；如需原文请传 allowSensitive=true（会记审计）。'; }
        }
      }
      return res;
    }

    case 'registry': {
      const action = String(args.action || 'get').toLowerCase();
      const keyInfo = normalizeRegistryKey(args.key);
      const hasName = args.name !== undefined && args.name !== null;
      const isDefaultName = hasName && (args.name === '' || args.name === '(Default)');
      const explicitName = hasName ? (isDefaultName ? '' : String(args.name)) : undefined;
      if (action === 'get') {
        return await registryAction({ action: 'get', key: args.key, value: hasName ? explicitName : '' });
      }
      if (action === 'list') {
        return await registryAction({ action: 'list', key: args.key, limit: Math.min(2000, Math.max(1, Number(args.maxItems) || 200)) });
      }
      if (action === 'set') {
        if (keyInfo.machineLevel) requireConfirm(args, 'registry.set on machine-level hive');
        return await registryAction({ action: 'set', key: args.key, value: explicitName ?? '', data: args.value ?? '', type: args.type || 'String' });
      }
      if (action === 'delete') {
        // name 缺省 = 删除整个键（policy 会 ask）；显式空名/(Default) = 只删默认值 (/ve)，绝不删整键。
        if (!hasName) requireConfirm(args, 'registry.delete whole key');
        else if (keyInfo.machineLevel) requireConfirm(args, 'registry.delete on machine-level hive');
        return await registryAction({ action: 'delete', key: args.key, ...(hasName ? { value: explicitName } : {}) });
      }
      throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, `registry: unknown action "${action}"`);
    }

    case 'service': {
      const action = String(args.action || 'list').toLowerCase();
      if (action === 'list') return await serviceAction({ action: 'list', limit: 500, filter: args.pattern || '' });
      if (!args.name) throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, `service.${action} requires name`);
      if (['start', 'stop', 'restart'].includes(action)) requireConfirm(args, `service.${action}`);
      return await serviceAction({ action, name: args.name, timeoutMs: args.timeoutMs });
    }

    case 'notify': {
      return await notifyAction({ title: args.title, message: args.message ?? '', silent: args.silent === true });
    }

    default:
      throw new XxError(ERROR_CODES.UNKNOWN_TOOL, `not a system tool: ${tool}`);
  }
}

export function systemToolNames() {
  return ['terminal', 'file', 'process', 'clipboard', 'registry', 'service', 'notify'];
}