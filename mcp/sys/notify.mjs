// 星弦 · 系统通知（Windows Toast）
// 通过 Windows.UI.Notifications 发 Toast；失败时退化为无副作用的状态结果（不弹阻塞对话框）。
// 文本经 XML 转义并限制长度，PowerShell 脚本以 Base64(UTF-16LE) 传递，避免引号注入。

import { execFile } from 'node:child_process';
import path from 'node:path';
import { encodePowerShellCommand } from './ps-quote.mjs';
import { ERROR_CODES, XxError } from '../errors.mjs';

const POWERSHELL = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
export const TITLE_MAX = 120;
export const MESSAGE_MAX = 500;

export function escapeXml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '');
}

export function buildToastXml({ title, message, attribution = '星弦 · dsh-xingxian', silent = false }) {
  const t = escapeXml(String(title ?? '星弦').slice(0, TITLE_MAX)) || '星弦';
  const m = escapeXml(String(message ?? '').slice(0, MESSAGE_MAX));
  const a = escapeXml(String(attribution ?? '').slice(0, 64));
  const audio = silent ? '<audio silent="true"/>' : '';
  return `<toast>${audio}<visual><binding template="ToastGeneric"><text>${t}</text><text>${m}</text><text placement="attribution">${a}</text></binding></visual></toast>`;
}

function buildToastScript(xml) {
  const b64 = Buffer.from(xml, 'utf8').toString('base64');
  return [
    "$ErrorActionPreference='Stop'",
    "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null",
    "[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null",
    `$xmlText = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64}'))`,
    '$doc = New-Object Windows.Data.Xml.Dom.XmlDocument',
    '$doc.LoadXml($xmlText)',
    '$toast = New-Object Windows.UI.Notifications.ToastNotification $doc',
    "$appId = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe'",
    '[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($appId).Show($toast)',
    "Write-Output 'shown'",
  ].join('; ');
}

export function notifyAction(args) {
  return new Promise((resolve) => {
    const title = String(args.title ?? '星弦').slice(0, TITLE_MAX);
    const message = String(args.message ?? '').slice(0, MESSAGE_MAX);
    if (!message.trim()) {
      resolve({ ok: false, action: 'notify', code: ERROR_CODES.INVALID_ARGUMENTS, error: 'message is empty' });
      return;
    }
    const xml = buildToastXml({ title, message, silent: args.silent === true });
    const script = buildToastScript(xml);
    const encoded = encodePowerShellCommand(script);
    execFile(POWERSHELL, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], {
      windowsHide: true,
      timeout: 12_000,
      encoding: 'utf8',
    }, (error, stdout, stderr) => {
      if (error) {
        resolve({
          ok: false,
          action: 'notify',
          title,
          code: ERROR_CODES.SYSTEM_ERROR,
          error: `toast failed: ${(stderr || error.message).trim().slice(0, 400)}`,
          fallback: 'notification not shown; message was not displayed',
        });
        return;
      }
      resolve({ ok: true, action: 'notify', title, messageLength: message.length, shown: /shown/i.test(stdout) });
    });
  });
}

export function describeNotify() {
  return { transport: 'Windows.UI.Notifications ToastNotificationManager (Windows PowerShell 5.1)', titleMax: TITLE_MAX, messageMax: MESSAGE_MAX };
}

export { XxError };