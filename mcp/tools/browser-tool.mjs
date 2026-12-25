// 星弦 · 浏览器工具处理器（转发到 BrowserChannel，处理截图内容块与参数校验）

import { ERROR_CODES, XxError } from '../errors.mjs';
import { browserAction } from '../browser/browser-channel.mjs';
import { LIMITS } from '../schema-defs.mjs';
import { ExtensionManager, buildNativeHostManifest } from '../browser/extension.mjs';
import { LoginProfileStore } from '../browser/login-profiles.mjs';
import { describeSuffix } from '../browser/psl.mjs';
import { parseBidiEndpoint, BidiClient } from '../browser/bidi-client.mjs';
import {
  hostExtensionWorkflowStatus, prepareHostExtensionReplayBinding, verifyHostExtensionReplay, consumeReplayApproval,
} from '../workflow/extension-replay.mjs';
import net from 'node:net';

const bidiClients = new Map();

async function probeTcp(port, timeoutMs = 1200) {
  return await new Promise((resolve) => {
    const sock = net.connect({ host: '127.0.0.1', port }, () => { sock.destroy(); resolve(true); });
    sock.setTimeout(timeoutMs, () => { sock.destroy(); resolve(false); });
    sock.on('error', () => resolve(false));
  });
}

async function extraBrowserAction(action, args, ctx) {
  const ext = new ExtensionManager();
  const login = new LoginProfileStore();
  if (action === 'frames' || action === 'frame_eval') return null;
  if (action === 'extension_status') return { ok: true, action, ...ext.status() };
  if (action === 'extension_list') return { ok: true, action, extensions: ext.list() };
  if (action === 'extension_install') return { ok: true, action, ...ext.install({ name: args.extensionName || 'xingxian-bridge', version: args.extensionVersion || '1.0.0', overwrite: args.overwrite === true }) };
  if (action === 'extension_remove') {
    if (!args.extensionName) throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, 'extension_remove requires extensionName');
    return { ok: true, action, ...ext.remove(args.extensionName) };
  }
  if (action === 'native_manifest') {
    if (!args.hostPath) throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, 'native_manifest requires hostPath');
    const manifest = buildNativeHostManifest({ hostPath: args.hostPath });
    return { ok: true, action, manifest, hint: '将 manifest 写入浏览器 NativeMessagingHosts 目录（需用户手动安装）。' };
  }
  if (action === 'login_status') {
    const whitelist = ctx.settings?.browserWhitelist ?? [];
    return { ok: true, action, status: login.status(), sites: login.list({ whitelist }), whitelist };
  }
  if (action === 'login_allow') {
    if (!args.domain) throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, 'login_allow requires domain');
    const whitelist = ctx.settings?.browserWhitelist ?? [];
    return { ok: true, action, ...login.ensureSite(args.domain, { whitelist, persist: args.persist ?? null }) };
  }
  if (action === 'login_clear') {
    if (args.confirm !== true) throw new XxError(ERROR_CODES.CONFIRM_REQUIRED, 'login_clear requires confirm=true');
    return { ok: true, action, ...login.clear({ domain: args.domain || null, confirm: true, all: !args.domain }) };
  }
  if (action === 'psl_describe') {
    const host = String(args.domain || args.url || '');
    if (!host) throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, 'psl_describe requires domain or url');
    return { ok: true, action, ...describeSuffix(host) };
  }
  if (action === 'bidi_status') {
    const port = Number(args.bidiPort || 9223);
    const endpoint = parseBidiEndpoint(port);
    const reachable = await probeTcp(port);
    return { ok: true, action, endpoint, port, reachable, supported: reachable, activeClient: bidiClients.has(port), note: reachable ? '检测到本地 BiDi 端口；可用 bidi_start 建立 WebDriver BiDi 会话。' : '未检测到本地 Firefox BiDi 端口（127.0.0.1:port 不可达）；不假装可用。' };
  }
  if (action === 'bidi_start') {
    const port = Number(args.bidiPort || 9223);
    const endpoint = parseBidiEndpoint(port);
    const client = typeof ctx.bidiClientFactory === 'function'
      ? ctx.bidiClientFactory(endpoint, port)
      : new BidiClient({ url: endpoint, timeoutMs: Math.min(15000, Math.max(500, Number(args.timeoutMs) || 10000)) });
    let started;
    try {
      started = await client.start(args.bidiFirefox && typeof args.bidiFirefox === 'object' ? args.bidiFirefox : null);
    } catch (error) {
      throw new XxError(ERROR_CODES.BROWSER_UNAVAILABLE, `BiDi start at ${endpoint} failed: ${String(error?.message || error).slice(0, 300)}`);
    }
    bidiClients.set(port, client);
    return { ok: true, action, endpoint, port, sessionId: started.sessionId || null, connected: true, provider: typeof ctx.bidiClientFactory === 'function' ? 'injected-client' : 'websocket' };
  }
  if (action === 'bidi_tree') {
    const port = Number(args.bidiPort || 9223);
    const client = bidiClients.get(port);
    if (!client) throw new XxError(ERROR_CODES.BROWSER_NOT_ATTACHED, `no active BiDi session on port ${port}; call bidi_start first`);
    const contexts = await client.getTree();
    return { ok: true, action, port, count: Array.isArray(contexts) ? contexts.length : 0, contexts: (Array.isArray(contexts) ? contexts : []).slice(0, 50).map((c) => ({ context: c.context || c.id || null, url: String(c.url || '').slice(0, 500), children: Array.isArray(c.children) ? c.children.length : 0 })) };
  }
  if (action === 'bidi_navigate') {
    const port = Number(args.bidiPort || 9223);
    const client = bidiClients.get(port);
    if (!client) throw new XxError(ERROR_CODES.BROWSER_NOT_ATTACHED, `no active BiDi session on port ${port}; call bidi_start first`);
    const bidiContext = String(args.bidiContext || '').trim();
    if (!bidiContext) throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, 'bidi_navigate requires bidiContext');
    const rawUrl = String(args.url || '').trim();
    if (!/^https?:\/\//i.test(rawUrl)) throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, 'bidi_navigate requires an http/https URL');
    const out = await client.navigate(bidiContext, rawUrl);
    return { ok: true, action, port, context: bidiContext, url: rawUrl, result: out && typeof out === 'object' ? { navigation: out.navigation ?? null, url: out.url ?? rawUrl } : null };
  }
  if (action === 'bidi_eval') {
    const port = Number(args.bidiPort || 9223);
    const client = bidiClients.get(port);
    if (!client) throw new XxError(ERROR_CODES.BROWSER_NOT_ATTACHED, `no active BiDi session on port ${port}; call bidi_start first`);
    const bidiContext = String(args.bidiContext || '').trim();
    if (!bidiContext) throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, 'bidi_eval requires bidiContext');
    const expression = String(args.expression || '').trim();
    if (!expression) throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, 'bidi_eval requires expression');
    const out = await client.evaluate(bidiContext, expression);
    const valuePreview = out && typeof out === 'object' ? JSON.stringify(out).slice(0, 4000) : String(out ?? '').slice(0, 4000);
    return { ok: true, action, port, context: bidiContext, result: out ?? null, preview: valuePreview };
  }
  if (action === 'bidi_end') {
    const port = Number(args.bidiPort || 9223);
    const client = bidiClients.get(port);
    if (!client) return { ok: true, action, port, ended: false, reason: 'no active BiDi session' };
    await client.end();
    bidiClients.delete(port);
    return { ok: true, action, port, ended: true };
  }
  if (action === 'extension_workflow_status') {
    return { ok: true, action, ...hostExtensionWorkflowStatus(args.extensionVersion || '0.2.0'), bridgeConnected: Boolean(await ctx.extensionBridge?.connected?.()) };
  }
  if (action === 'extension_workflow_plan') {
    const prepared = prepareHostExtensionReplayBinding({ workflow: args.workflow, binding: args.binding || {}, extensionVersion: args.extensionVersion || '0.2.0' });
    if (!prepared.ok) throw new XxError(prepared.code || 'WORKFLOW_REPLAY_BINDING_INVALID', prepared.message || 'workflow replay binding invalid');
    return { ok: true, action, ...prepared, digest: prepared.workflowDigest, confirmed: false, note: '方案仅计算绑定；回放必须另行取得用户确认并由宿主签发的 approval，模型不能自签。' };
  }
  if (action === 'extension_workflow_replay') {
    const verified = verifyHostExtensionReplay({
      workflow: args.workflow,
      binding: args.binding || {},
      approval: args.approval || null,
      secret: ctx.approvalSecret || null,
      extensionVersion: args.extensionVersion || '0.2.0',
      params: args.params || {},
      manualConfirmed: args.manualConfirmed === true,
    });
    if (!verified.ok) throw new XxError(verified.code || 'WORKFLOW_REPLAY_CONFIRMATION_REQUIRED', verified.message || 'personal replay confirmation required');
    const bridge = ctx.extensionBridge;
    if (!bridge || typeof bridge.call !== 'function') throw new XxError(ERROR_CODES.BROWSER_UNAVAILABLE, 'extension bridge is not available in this runtime');
    if (typeof bridge.connected === 'function' && !(await bridge.connected())) throw new XxError(ERROR_CODES.BROWSER_NOT_ATTACHED, 'browser extension native host is not connected');
    const tabId = Number(args.tabId);
    if (!Number.isInteger(tabId) || tabId <= 0) throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, 'extension_workflow_replay requires numeric tabId');
    // P1-F2：签名绑定的 tabKey 必须就是本次回放的真实 tabId，否则同源另一个已附着标签能复用 approval。
    if (String(verified.binding?.tabKey ?? '') !== String(tabId)) {
      throw new XxError('WORKFLOW_REPLAY_BINDING_MISMATCH', `approval binding tabKey "${verified.binding?.tabKey ?? ''}" does not match tabId "${tabId}"`);
    }
    // P2-F1：approval 单次使用（Host 持久化 claim；同一 approval 第二次回放拒绝，不触达扩展）。
    const consumed = consumeReplayApproval(args.approval, { dir: ctx.replayApprovalDir || null });
    if (!consumed.ok) throw new XxError(consumed.code, consumed.message);
    const res = await bridge.call('workflow_replay_execute', {
      tabId,
      workflow: args.workflow,
      params: args.params || {},
      manualConfirmed: args.manualConfirmed === true,
      binding: verified.binding,
      approval: args.approval,
    }, { timeoutMs: 60000 });
    if (!res.ok) throw new XxError(res.error?.code || 'WORKFLOW_REPLAY_FAILED', res.error?.message || 'extension workflow replay failed');
    return { ok: true, action, tabId, ...res.result };
  }
  return undefined;
}

export async function browserToolHandler(args, ctx) {
  if (!ctx.settings.browserEnabled) {
    throw new XxError(ERROR_CODES.BROWSER_UNAVAILABLE, 'browser channel is disabled in settings');
  }
  const action = String(args.action || '').toLowerCase();
  const norm = { ...args, action };
  if (action === 'navigate' || action === 'open') {
    if (args.url) {
      const u = String(args.url).trim();
      if (!u) throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, `browser.${action} requires a non-empty url`);
      if (u !== 'about:blank' && !/^[a-z][a-z0-9+.-]*:/i.test(u)) norm.url = `https://${u}`;
    } else if (action === 'navigate') {
      throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, 'browser.navigate requires url');
    }
  }
  if (norm.timeoutMs !== undefined) norm.timeoutMs = Math.min(LIMITS.BROWSER_WAIT_MAX, Math.max(100, Number(norm.timeoutMs) || 10000));
  if (norm.maxChars !== undefined) norm.maxChars = Math.min(LIMITS.BROWSER_TEXT_MAX, Math.max(100, Number(norm.maxChars) || 50000));
  if (norm.maxNodes !== undefined) norm.maxNodes = Math.min(2000, Math.max(1, Number(norm.maxNodes) || 300));
  if (action === 'launch' && args.loginDomain) {
    // 登录保持接线：只有 browserWhitelist 内的站点才能持久使用 login-profile 目录，PSL 防后缀混淆。
    const { domainMatchesWhitelist } = await import('../browser/psl.mjs');
    const login = ctx.loginStore || new LoginProfileStore();
    const whitelist = ctx.settings?.browserWhitelist ?? [];
    const site = login.ensureSite(args.loginDomain, { whitelist, persist: false });
    if (!site || site.ok === false) {
      throw new XxError(ERROR_CODES.POLICY_DENIED, site?.error || `loginDomain "${args.loginDomain}" is not permitted`);
    }
    if (!domainMatchesWhitelist(site.host || args.loginDomain, whitelist)) {
      throw new XxError(ERROR_CODES.POLICY_DENIED, `loginDomain "${args.loginDomain}" is not in browserWhitelist; persistent login profiles require whitelisting`);
    }
    const persistent = login.ensureSite(args.loginDomain, { whitelist, persist: true });
    if (!persistent || persistent.ok === false) throw new XxError(ERROR_CODES.POLICY_DENIED, persistent?.error || 'login profile denied');
    norm.profileDir = persistent.profileDir;
    norm.loginDomain = persistent.domain;
  }
  const extra = await extraBrowserAction(action, args, ctx);
  if (extra) return extra;
  const res = await browserAction(norm, ctx.browser);
  if (res && res.base64) {
    res.__image = { base64: res.base64, mimeType: res.mimeType, path: res.path };
    delete res.base64;
  }
  return res;
}

export function browserToolNames() {
  return ['browser'];
}