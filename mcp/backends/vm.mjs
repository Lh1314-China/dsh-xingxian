// 星弦 · VM / 远程 / 多桌面后端适配层
// 统一探测与适配：Hyper-V、Windows Sandbox (wsb)、VirtualBox、WinRM；以及 Windows 多桌面窗口站探测。
// 所有外部命令通过可注入 runner 调用（测试注入 mock），探测类命令只读；启动/停止/执行需显式 confirm 与 Host 写鉴权。
// 不可用时返回 { available:false, reason } 并可降级到远程桌面/本地 worker，不假装成功。

import path from 'node:path';
import fs from 'node:fs';
import { execFile } from 'node:child_process';
import { ERROR_CODES, XxError } from './../errors.mjs';

export const VM_LIMITS = Object.freeze({ commandTimeoutMs: 8000, maxOutputChars: 4000, maxVmsListed: 50 });

export function defaultRunner(file, args, { timeoutMs = VM_LIMITS.commandTimeoutMs } = {}) {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: timeoutMs, windowsHide: true, encoding: 'utf8', maxBuffer: 2 * 1024 * 1024 }, (error, stdout, stderr) => {
      resolve({ ok: !error, code: error?.code ?? 0, stdout: String(stdout ?? ''), stderr: String(stderr ?? ''), error: error ? String(error.message || error) : null });
    });
  });
}

const PS = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

// 真实窗口站/桌面枚举脚本：通过 Win32 EnumDesktopsW 列举当前窗口站桌面（不是可启停的虚拟机清单）。
const DESKTOP_ENUM_SCRIPT = [
  "$ErrorActionPreference='Stop'",
  "$code=@'",
  'using System;',
  'using System.Collections.Generic;',
  'using System.Runtime.InteropServices;',
  'using System.Text;',
  'public static class XxWindowStationProbe {',
  '  private delegate bool EnumDesktopProc(string name, IntPtr lParam);',
  '  [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)] private static extern IntPtr GetProcessWindowStation();',
  '  [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)] private static extern bool EnumDesktops(IntPtr hwinsta, EnumDesktopProc callback, IntPtr lParam);',
  '  [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)] private static extern bool GetUserObjectInformation(IntPtr hObj, int nIndex, StringBuilder info, int nLength, out int needed);',
  '  public static string Describe() {',
  '    var names = new List<string>();',
  '    IntPtr sta = GetProcessWindowStation();',
  '    var sb = new StringBuilder(256); int needed;',
  '    string station = GetUserObjectInformation(sta, 2, sb, 512, out needed) ? sb.ToString() : "";',
  '    EnumDesktops(sta, delegate(string name, IntPtr p) { if (!string.IsNullOrEmpty(name)) names.Add(name); return true; }, IntPtr.Zero);',
  '    return station + "|" + string.Join(",", names.ToArray());',
  '  }',
  '}',
  "'@",
  'Add-Type -TypeDefinition $code -ErrorAction Stop',
  '$sid=[System.Diagnostics.Process]::GetCurrentProcess().SessionId',
  "[Console]::Out.WriteLine([string]$sid + '|' + [XxWindowStationProbe]::Describe())",
].join('\n');

function parseDesktopProbeOutput(stdout) {
  const line = String(stdout || '').trim().split(/\r?\n/).filter(Boolean).pop() || '';
  const parts = line.split('|');
  if (parts.length < 3) return null;
  const sessionId = Number(parts[0]);
  const windowStation = parts[1] || '';
  const desktops = parts.slice(2).join('|').split(',').map((s) => s.trim()).filter(Boolean).slice(0, 64);
  if (!windowStation) return null;
  return { sessionId: Number.isFinite(sessionId) ? sessionId : null, windowStation, desktops };
}

export async function describeWindowStation(runner, { timeoutMs = 8000, platform = process.platform } = {}) {
  if (platform !== 'win32') return { ok: false, error: 'Windows window station enumeration requires win32' };
  try {
    const r = await runner(PS, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', DESKTOP_ENUM_SCRIPT], { timeoutMs });
    if (!r || !r.ok) return { ok: false, error: String(r?.stderr || r?.error || 'window station probe failed').slice(0, 200) };
    const parsed = parseDesktopProbeOutput(r.stdout);
    if (!parsed) return { ok: false, error: 'window station probe returned unexpected output' };
    return { ok: true, ...parsed };
  } catch (error) {
    return { ok: false, error: String(error?.message || error).slice(0, 200) };
  }
}

export function buildAdapterDescriptors({ platform = process.platform, env = process.env } = {}) {
  return [
    { id: 'hyperv', name: 'Hyper-V', kind: 'local-vm', windowsOnly: true, requires: ['powershell Get-VM'] },
    { id: 'wsb', name: 'Windows Sandbox', kind: 'ephemeral-vm', windowsOnly: true, requires: ['wsb.exe'] },
    { id: 'virtualbox', name: 'VirtualBox', kind: 'local-vm', windowsOnly: false, requires: ['VBoxManage'] },
    { id: 'winrm', name: 'WinRM', kind: 'remote', windowsOnly: true, requires: ['WinRM service + target host'] },
    { id: 'multi-desktop', name: 'Windows 多桌面/窗口站', kind: 'desktop', windowsOnly: true, requires: ['EnumDesktopsW'] },
  ].map((d) => ({ ...d, platformSupported: d.windowsOnly ? platform === 'win32' : true }));
}

export class VmBackendManager {
  constructor({ runner = defaultRunner, platform = process.platform, env = process.env } = {}) {
    this.runner = runner;
    this.platform = platform;
    this.env = env;
    this.descriptors = buildAdapterDescriptors({ platform, env });
  }

  listAdapters() {
    return this.descriptors.map((d) => ({ ...d }));
  }

  async detect({ only = null } = {}) {
    const results = [];
    for (const d of this.descriptors) {
      if (only && d.id !== String(only)) continue;
      if (!d.platformSupported) { results.push({ id: d.id, available: false, reason: `platform ${this.platform} unsupported` }); continue; }
      if (d.id === 'hyperv') {
        const r = await this.runner(PS, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', "(Get-Command Get-VM -ErrorAction SilentlyContinue | Select-Object -First 1) -ne $null"], { timeoutMs: 6000 });
        results.push({ id: d.id, available: r.ok && /true/i.test(r.stdout), reason: r.ok ? '' : String(r.stderr || r.error || 'probe failed').slice(0, 160) });
      } else if (d.id === 'wsb') {
        const exe = path.join(this.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsSandbox.exe');
        const exists = fs.existsSync(exe);
        let r = null;
        if (exists) r = await this.runner('where.exe', ['WindowsSandbox.exe'], { timeoutMs: 4000 });
        results.push({ id: d.id, available: exists && (!r || r.ok), reason: exists ? '' : 'WindowsSandbox.exe not installed', exe });
      } else if (d.id === 'virtualbox') {
        const r = await this.runner('where.exe', ['VBoxManage.exe'], { timeoutMs: 4000 });
        results.push({ id: d.id, available: r.ok, reason: r.ok ? '' : 'VBoxManage.exe not found in PATH' });
      } else if (d.id === 'winrm') {
        const target = this.env.XX_WINRM_TARGET || '';
        if (!target) { results.push({ id: d.id, available: false, reason: 'XX_WINRM_TARGET not configured' }); continue; }
        const r = await this.runner('winrs.exe', ['-r:' + target, 'hostname'], { timeoutMs: 7000 });
        results.push({ id: d.id, available: r.ok, reason: r.ok ? '' : String(r.stderr || r.error || 'winrs failed').slice(0, 160) });
      } else if (d.id === 'multi-desktop') {
        const probe = await describeWindowStation(this.runner, { platform: this.platform });
        results.push({
          id: d.id,
          available: probe.ok,
          reason: probe.ok ? '' : probe.error,
          kind: 'desktop-discovery',
          windowStation: probe.windowStation || null,
          desktops: probe.desktops || [],
          desktopsCount: Array.isArray(probe.desktops) ? probe.desktops.length : 0,
          sessionId: probe.sessionId ?? null,
          // 说明：这是当前窗口站的真实桌面枚举（Win32 EnumDesktopsW），不等同于可远程控制的虚拟机后端。
          virtualMachine: false,
          controlSupported: false,
          note: probe.ok ? 'current window station desktop enumeration only; lifecycle control is not supported' : 'desktop enumeration unavailable',
        });
      }
    }
    return { ok: true, adapters: results, anyAvailable: results.some((r) => r.available) };
  }

  async listVms({ adapter } = {}) {
    const id = String(adapter || '');
    if (id === 'hyperv') {
      const r = await this.runner(PS, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', "Get-VM | Select-Object Name,State,@{n='Cpu';e={$_.CPUUsage}},@{n='Mem';e={$_.MemoryAssigned}} | ConvertTo-Json -Compress"], { timeoutMs: 10000 });
      if (!r.ok) throw new XxError(ERROR_CODES.SYSTEM_ERROR, `hyperv list failed: ${String(r.stderr || r.error || '').slice(0, 200)}`);
      let parsed = [];
      try { parsed = JSON.parse(r.stdout.trim() || '[]'); } catch { parsed = []; }
      if (!Array.isArray(parsed)) parsed = [parsed];
      return { ok: true, adapter: 'hyperv', vms: parsed.slice(0, VM_LIMITS.maxVmsListed) };
    }
    if (id === 'virtualbox') {
      const r = await this.runner('VBoxManage.exe', ['list', 'vms'], { timeoutMs: 8000 });
      if (!r.ok) throw new XxError(ERROR_CODES.SYSTEM_ERROR, `virtualbox list failed: ${String(r.stderr || r.error || '').slice(0, 200)}`);
      const vms = r.stdout.split(/\r?\n/).map((l) => /^"([^"]+)"\s+\{([^}]+)\}/.exec(l)).filter(Boolean).slice(0, VM_LIMITS.maxVmsListed).map((m) => ({ name: m[1], uuid: m[2] }));
      return { ok: true, adapter: 'virtualbox', vms };
    }
    if (id === 'winrm') {
      const target = this.env.XX_WINRM_TARGET;
      if (!target) throw new XxError(ERROR_CODES.SYSTEM_ERROR, 'XX_WINRM_TARGET not configured');
      const r = await this.runner('winrs.exe', ['-r:' + target, 'hostname'], { timeoutMs: 7000 });
      if (!r.ok) throw new XxError(ERROR_CODES.SYSTEM_ERROR, `winrm probe failed: ${String(r.stderr || r.error || '').slice(0, 200)}`);
      return { ok: true, adapter: 'winrm', target, hostname: r.stdout.trim().slice(0, 120), inventorySupported: false, note: 'WinRM target reachable; VM inventory/lifecycle is not provided by this adapter' };
    }
    if (id === 'wsb') {
      // Windows Sandbox 没有持久的 VM 清单接口：不能伪造 "ephemeral-sandbox" 条目。
      throw new XxError(ERROR_CODES.SYSTEM_ERROR, 'wsb does not support listVms: Windows Sandbox is launched on demand from a .wsb configuration file and exposes no VM inventory');
    }
    if (id === 'multi-desktop') {
      const det = await this.detect({ only: 'multi-desktop' });
      const info = det.adapters[0] ?? null;
      if (!info || !info.available) {
        throw new XxError(ERROR_CODES.SYSTEM_ERROR, `multi-desktop enumeration unavailable: ${info?.reason || 'probe failed'}`);
      }
      return {
        ok: true,
        adapter: 'multi-desktop',
        info,
        windowStation: info.windowStation,
        desktops: info.desktops,
        desktopsCount: info.desktopsCount,
        // 该适配器只做真实窗口站桌面枚举，不冒充可启动/停止的 VM 清单。
        vms: [],
        virtualMachine: false,
        lifecycleSupported: false,
      };
    }
    throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, `unsupported vm adapter: ${adapter}`);
  }

  async lifecycle({ adapter, action, name, confirm = false, timeoutMs = 30000 } = {}) {
    const id = String(adapter || '');
    const act = String(action || '').toLowerCase();
    if (!['start', 'stop'].includes(act)) throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, 'vm lifecycle action must be start or stop');
    if (confirm !== true) throw new XxError(ERROR_CODES.CONFIRM_REQUIRED, `vm ${act} requires confirm=true`);
    const vmName = String(name ?? '').trim();
    if (!/^[A-Za-z0-9 ._\-()]{1,80}$/.test(vmName)) throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, 'invalid vm name');
    let r;
    if (id === 'hyperv') {
      const cmd = act === 'start' ? `Start-VM -Name '${vmName.replace(/'/g, "''")}'` : `Stop-VM -Name '${vmName.replace(/'/g, "''")}' -Force`;
      r = await this.runner(PS, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', cmd], { timeoutMs });
    } else if (id === 'virtualbox') {
      const args = act === 'start' ? ['startvm', vmName, '--type', 'headless'] : ['controlvm', vmName, 'poweroff'];
      r = await this.runner('VBoxManage.exe', args, { timeoutMs });
    } else if (id === 'winrm') {
      // WinRM/winrs 只能执行远程命令，不能启停远端主机/虚拟机；明确报不支持，绝不 echo 冒充成功。
      throw new XxError(ERROR_CODES.SYSTEM_ERROR, 'winrm adapter does not support lifecycle start/stop; use Hyper-V or VirtualBox for VM power control');
    } else {
      throw new XxError(ERROR_CODES.SYSTEM_ERROR, `adapter ${id} does not support lifecycle control`);
    }
    return { ok: r.ok, adapter: id, action: act, name: vmName, stdout: r.stdout.slice(0, VM_LIMITS.maxOutputChars), stderr: r.stderr.slice(0, 500), error: r.ok ? undefined : 'command failed' };
  }

  async remoteExec({ adapter, target = null, command, confirm = false, timeoutMs = 20000 } = {}) {
    if (String(adapter) !== 'winrm') throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, 'remoteExec currently supports winrm adapter');
    if (confirm !== true) throw new XxError(ERROR_CODES.CONFIRM_REQUIRED, 'remoteExec requires confirm=true');
    const t = String(target || this.env.XX_WINRM_TARGET || '').trim();
    if (!t) throw new XxError(ERROR_CODES.SYSTEM_ERROR, 'XX_WINRM_TARGET/Target not configured');
    const cmd = String(command ?? '');
    if (!cmd || cmd.length > 2000) throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, 'remote command length invalid');
    const r = await this.runner('winrs.exe', ['-r:' + t, cmd], { timeoutMs });
    return { ok: r.ok, adapter: 'winrm', target: t, stdout: r.stdout.slice(0, VM_LIMITS.maxOutputChars), stderr: r.stderr.slice(0, 1000), exitCode: r.code ?? 0 };
  }
}