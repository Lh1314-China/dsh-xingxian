// 星弦 · 剪贴板（get / set / clear）
// 优先走常驻 worker（Win32 OpenClipboard 读写，支持 Unicode 文本），无 worker 时退回 PowerShell Get/Set-Clipboard。

import { execFile } from 'node:child_process';
import path from 'node:path';
import { encodePowerShellCommand } from './ps-quote.mjs';
import { ERROR_CODES, XxError } from '../errors.mjs';

const POWERSHELL = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
export const CLIPBOARD_TEXT_MAX = 200_000;

function runPs(script, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    execFile(POWERSHELL, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encodePowerShellCommand(script)], {
      windowsHide: true,
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
      encoding: 'utf8',
    }, (error, stdout, stderr) => {
      if (error) reject(new XxError(ERROR_CODES.SYSTEM_ERROR, `clipboard PowerShell failed: ${(stderr || error.message).trim().slice(0, 300)}`));
      else resolve(stdout);
    });
  });
}

export async function clipboardAction(args, { backend = null } = {}) {
  const action = String(args.action || 'get').toLowerCase();
  if (!['get', 'set', 'clear'].includes(action)) {
    throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, `clipboard: unknown action "${action}"`);
  }
  if (action === 'set') {
    const text = String(args.text ?? '');
    if (text.length > CLIPBOARD_TEXT_MAX) {
      throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, `clipboard.set: text exceeds ${CLIPBOARD_TEXT_MAX} chars`);
    }
    if (backend) {
      const res = await backend.action('clipboard', { action: 'set', text }, { timeoutMs: 8000 });
      return { ...res, action: 'set', length: text.length, backend: 'worker' };
    }
    const b64 = Buffer.from(text, 'utf8').toString('base64');
    const script = `$t=[System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64}')); Set-Clipboard -Value $t; Write-Output 'ok'`;
    await runPs(script);
    return { ok: true, action: 'set', length: text.length, backend: 'powershell' };
  }
  if (action === 'clear') {
    if (backend) {
      const res = await backend.action('clipboard', { action: 'clear' }, { timeoutMs: 8000 });
      return { ...res, action: 'clear', backend: 'worker' };
    }
    await runPs("Set-Clipboard -Value ''; Write-Output 'ok'");
    return { ok: true, action: 'clear', backend: 'powershell' };
  }
  if (backend) {
    const res = await backend.action('clipboard', { action: 'get' }, { timeoutMs: 8000 });
    if (res && typeof res.text === 'string' && res.text.length > CLIPBOARD_TEXT_MAX) {
      return { ...res, truncated: true, text: res.text.slice(0, CLIPBOARD_TEXT_MAX), originalLength: res.text.length, backend: 'worker' };
    }
    return { ...res, action: 'get', backend: 'worker' };
  }
  const out = await runPs("[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; $t = Get-Clipboard -Raw; if ($null -eq $t) { $t = '' }; [Console]::Out.Write($t)");
  const truncated = out.length > CLIPBOARD_TEXT_MAX;
  return { ok: true, action: 'get', text: truncated ? out.slice(0, CLIPBOARD_TEXT_MAX) : out, length: out.length, truncated, backend: 'powershell' };
}

export function describeClipboard() {
  return { actions: ['get', 'set', 'clear'], maxChars: CLIPBOARD_TEXT_MAX, transports: ['worker', 'powershell'] };
}