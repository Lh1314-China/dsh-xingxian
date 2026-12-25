// 星弦浏览器扩展 · MV3 service worker（逐标签页 CDP、同源授权、Native Messaging 桥、录制与资料库）
import {
  PROTOCOL, NATIVE_HOST, EXTENSION_VERSION, EXTENSION_ID_PLACEHOLDER,
  parseOrigin, originOfUrl, redactSecrets, makeErrorPayload, okPayload, timingSafeEqualStrings,
} from './src/protocol.mjs';
import { DebugPolicy, validateDebugPolicy } from './src/policy.mjs';
import { ExtensionHandshake } from './src/handshake.mjs';
import { ChromeDebuggerEngine, summarizeTabs } from './src/cdp.mjs';
import { ExtRecorder } from './src/recording.mjs';
import { DemoRecordingController, summarizeDemoStatus, isSensitiveField, RECORDING_INPUT_BLOCKED } from './src/demo.mjs';
import {
  ensureWorkflowCapable, buildPersonalReplayBinding, evaluatePersonalReplayConfirmation,
  validateExtensionWorkflow, materializeReplaySteps, assertDocumentVersion,
} from './src/workflow-ext.mjs';
import { BrowserLibrary } from './src/library.mjs';
import { fencePageText } from './src/fence.mjs';
import { compareVersions, normalizeUpdateCheckResult, describeUpdateState, shouldOfferReload } from './src/update.mjs';
import { normalizeTabGroupSpec, normalizeGroupSummary } from './src/tabs.mjs';

const STORAGE_KEYS = Object.freeze({
  settings: 'xxSettings',
  policy: 'xxPolicyDoc',
  grants: 'xxGrants',
  secret: 'xxNativeSecret',
  recordings: 'xxRecordings',
  demoRecordings: 'xxDemoRecordings',
  groups: 'xxGroups',
  downloads: 'xxRecentDownloads',
});
const DEFAULT_SETTINGS = Object.freeze({
  enabled: true,
  autoConnectNative: true,
  idleDisconnectMs: 180000,
  uiLanguage: 'zh-CN',
});

const state = {
  settings: { ...DEFAULT_SETTINGS },
  policy: null,
  engine: null,
  recorder: new ExtRecorder(),
  demoRecorder: new DemoRecordingController({ now: () => Date.now() }),
  pageHelpersInjected: new Set(),
  consumedReplayDigests: new Set(),
  bootstrapPromise: null,
  library: null,
  nativePort: null,
  handshake: null,
  nativeAuth: false,
  nativeLastError: null,
  nativeReconnectPending: false,
  rpcTimes: [],
  downloadsPermissionReady: false,
  contextMenuReady: false,
  eventsForwarded: 0,
  startedAt: Date.now(),
  update: { status: 'idle', available: false, currentVersion: EXTENSION_VERSION, availableVersion: null, checkedAt: null, error: null },
};

async function storageGet(key, fallback = null) {
  try {
    const out = await chrome.storage.local.get([key]);
    return out && Object.prototype.hasOwnProperty.call(out, key) ? out[key] : fallback;
  } catch { return fallback; }
}

async function storageSet(key, value) {
  try { await chrome.storage.local.set({ [key]: value }); return true; } catch { return false; }
}

async function loadDefaultPolicyDoc() {
  try {
    const res = await fetch(chrome.runtime.getURL('debug-policy.json'));
    return await res.json();
  } catch { return { version: 1 }; }
}

async function persistGrants() {
  if (!state.policy) return;
  await storageSet(STORAGE_KEYS.grants, state.policy.listGrants());
}

async function persistRecordings() {
  const docs = [];
  for (const item of state.recorder.list()) {
    const full = state.recorder.get(item.id);
    if (full) docs.push(full);
  }
  await storageSet(STORAGE_KEYS.recordings, docs.slice(-50));
}

async function persistDemoRecordings() {
  const docs = [];
  for (const item of state.demoRecorder.list()) {
    const full = state.demoRecorder.get(item.id);
    if (full) docs.push(full);
  }
  await storageSet(STORAGE_KEYS.demoRecordings, docs.slice(-50));
}

// 单次初始化：onInstalled 与 bootAll 等可能并发调用；若无单例会创建两个 ExtensionHandshake，
// hello 用 A 的 pairSecret、proof 用 B 的 secret → HMAC mismatch。
async function bootstrap() {
  // 必须等 engine 与 handshake 都就绪才早退；若只判断 engine，在两者赋值的窗口里
  // connectNative() 会看到 engine 就绪但 handshake 未就绪并再次 bootstrap() → 立即返回的微任务死循环。
  if (state.engine && state.handshake) return;
  if (state.bootstrapPromise) return state.bootstrapPromise;
  const run = bootstrapInner().catch((error) => { state.bootstrapPromise = null; throw error; });
  state.bootstrapPromise = run;
  return run;
}

async function bootstrapInner() {
  if (state.engine) return;
  const savedSettings = await storageGet(STORAGE_KEYS.settings, null);
  state.settings = { ...DEFAULT_SETTINGS, ...(savedSettings && typeof savedSettings === 'object' ? savedSettings : {}) };
  const storedPolicy = await storageGet(STORAGE_KEYS.policy, null);
  const basePolicy = storedPolicy && typeof storedPolicy === 'object' ? storedPolicy : await loadDefaultPolicyDoc();
  const grants = await storageGet(STORAGE_KEYS.grants, []);
  state.policy = new DebugPolicy({ doc: { ...basePolicy, idleDisconnectMs: state.settings.idleDisconnectMs }, grants: Array.isArray(grants) ? grants : [] });
  state.engine = new ChromeDebuggerEngine({
    chromeApi: chrome,
    policy: state.policy,
    onEvent: (ev) => {
      if (!ev.known) return;
      state.eventsForwarded++;
      if (state.nativeAuth && (ev.method === 'Page.frameNavigated' || ev.method === 'Runtime.consoleAPICalled' || ev.method === 'Network.requestWillBeSent')) {
        sendNative({ type: 'event', event: 'debugger', tabId: ev.tabId, method: ev.method, params: redactSecrets(ev.params || {}) });
      }
    },
  });
  state.library = new BrowserLibrary({ chromeApi: chrome });
  state.engine.setWriteFence((tabId) => state.demoRecorder.checkWriteFence(tabId, { source: 'ai' }));
  state.library.downloadEvents = [];
  const savedRecordings = await storageGet(STORAGE_KEYS.recordings, []);
  for (const doc of Array.isArray(savedRecordings) ? savedRecordings : []) state.recorder.importDocument(doc);
  state.recorder.applyLimits = (limits) => {
    if (!state.recorder.active && limits) {
      state.recorder.limits.maxEvents = limits.maxRecordingEvents;
      state.recorder.limits.maxDurationMs = limits.maxRecordingDurationMs;
      state.recorder.limits.maxCommandsPerSecond = limits.maxCommandsPerSecond;
      state.recorder.limits.idleStopMs = limits.idleDisconnectMs || 180000;
    }
  };
  state.recorder.applyLimits(state.policy.policy);
  state.demoRecorder.applyLimits(state.policy.policy);
  state.demoRecorder.onChange = (info) => {
    if (!state.nativeAuth || !info) return;
    sendNative({ type: 'event', event: 'demo-recording-state', reason: String(info.reason || ''), tabId: info.tabId ?? info.consent?.tabId ?? null, id: info.id || info.activeId || null });
  };
  const savedDemo = await storageGet(STORAGE_KEYS.demoRecordings, []);
  for (const doc of Array.isArray(savedDemo) ? savedDemo : []) state.demoRecorder.importDocument(doc);
  state.handshake = new ExtensionHandshake({
    extensionId: chrome.runtime.id || EXTENSION_ID_PLACEHOLDER,
    version: EXTENSION_VERSION,
    secret: await storageGet(STORAGE_KEYS.secret, null),
    onSecret: async (secret) => { await storageSet(STORAGE_KEYS.secret, secret); },
  });
  if (state.settings.autoConnectNative) connectNative();
}

// ---------------------------------------------------------------------------
// Native Messaging 桥
// ---------------------------------------------------------------------------
function sendNative(msg) {
  try {
    if (!state.nativePort) return false;
    state.nativePort.postMessage(msg);
    return true;
  } catch (error) {
    state.nativeLastError = String(error?.message ?? error);
    return false;
  }
}

function connectNative() {
  if (state.nativePort) return;
  // onStartup 可能早于 bootstrap 完成：此时 state.handshake 还没建好，直接 connectNative 不会发 hello，
  // 端口会永远停在“已连接，握手中”。等初始化完成后再连。
  if (!state.handshake || !state.engine) {
    void bootstrap().then(() => { if (state.settings.autoConnectNative && !state.nativePort) connectNative(); }).catch(() => {});
    return;
  }
  try {
    const port = chrome.runtime.connectNative(NATIVE_HOST);
    state.nativePort = port;
    state.nativeAuth = false;
    state.nativeLastError = null;
    if (state.handshake) {
      state.handshake.authenticated = false;
      port.postMessage(state.handshake.createHello());
    }
    port.onMessage.addListener((msg) => { void handleNativeMessage(msg); });
    port.onDisconnect.addListener(() => {
      try { state.nativeLastError = chrome.runtime.lastError?.message || 'native port disconnected'; } catch { state.nativeLastError = 'native port disconnected'; }
      state.nativePort = null;
      state.nativeAuth = false;
      void (async () => {
        try {
          if (state.demoRecorder) {
            const active = state.demoRecorder.active;
            if (active) await teardownDemoRecording(active.tabId, 'native-disconnected', { notifyNative: false });
            for (const c of state.demoRecorder.listConsents()) state.demoRecorder.revokeRecordAccess(c.tabId, 'native-disconnected');
          }
          if (state.engine) await state.engine.detachAll('native-disconnected');
          await stopActiveRecording('native-disconnected', { notifyNative: false });
        } catch { /* disconnect cleanup must not throw */ }
      })();
      if (state.settings.autoConnectNative) {
        state.nativeReconnectPending = true;
        try { chrome.alarms.create('xx-native-reconnect', { delayInMinutes: 0.5 }); } catch { /* ignore */ }
      }
    });
  } catch (error) {
    state.nativeLastError = String(error?.message ?? error);
    state.nativePort = null;
    state.nativeAuth = false;
  }
}

function disconnectNative() {
  try { state.nativePort?.disconnect(); } catch { /* ignore */ }
  state.nativePort = null;
  state.nativeAuth = false;
}

// ---------------------------------------------------------------------------
// 更新检查（chrome.runtime.requestUpdateCheck / onUpdateAvailable）
// ---------------------------------------------------------------------------
function setUpdateState(raw, currentVersion = EXTENSION_VERSION) {
  const parsed = normalizeUpdateCheckResult({ ...raw, checkedAt: raw?.checkedAt || Date.now() }, currentVersion);
  state.update = { ...parsed, description: describeUpdateState(parsed, currentVersion), offerReload: shouldOfferReload(parsed) };
  return state.update;
}

async function performUpdateCheck() {
  const currentVersion = EXTENSION_VERSION;
  state.update = { ...state.update, status: 'checking', error: null, description: describeUpdateState({ status: 'checking' }, currentVersion) };
  if (typeof chrome.runtime?.requestUpdateCheck !== 'function') {
    return setUpdateState({ status: 'unsupported' }, currentVersion);
  }
  let raw = null;
  try {
    raw = await new Promise((resolve) => {
      let settled = false;
      const finish = (value) => { if (settled) return; settled = true; clearTimeout(timer); resolve(value); };
      const timer = setTimeout(() => finish({ status: 'throttled', reason: 'timeout' }), 5000);
      try {
        const maybePromise = chrome.runtime.requestUpdateCheck((res) => {
          if (chrome.runtime.lastError) finish({ status: 'error', error: chrome.runtime.lastError.message || 'update check failed' });
          else finish(res && typeof res === 'object' ? res : { status: 'unsupported' });
        });
        if (maybePromise && typeof maybePromise.then === 'function') {
          maybePromise.then((res) => finish(res && typeof res === 'object' ? res : { status: 'unsupported' }), (err) => finish({ status: 'error', error: String(err?.message ?? err) }));
        }
      } catch (error) {
        finish({ status: 'error', error: String(error?.message ?? error) });
      }
    });
  } catch (error) {
    raw = { status: 'error', error: String(error?.message ?? error) };
  }
  const normalized = setUpdateState(raw, currentVersion);
  if (normalized.available && state.nativeAuth) {
    sendNative({ type: 'event', event: 'update-available', currentVersion: normalized.currentVersion, availableVersion: normalized.availableVersion });
  }
  return normalized;
}

function handleUpdateAvailable(details) {
  const version = String(details?.version || '').slice(0, 40) || null;
  if (version && compareVersions(version, EXTENSION_VERSION) <= 0) {
    return setUpdateState({ status: 'no_update' }, EXTENSION_VERSION);
  }
  const out = setUpdateState({ status: 'update_available', version }, EXTENSION_VERSION);
  if (state.nativeAuth) sendNative({ type: 'event', event: 'update-available', currentVersion: out.currentVersion, availableVersion: out.availableVersion });
  return out;
}

// ---------------------------------------------------------------------------
// 录制生命周期：空闲/标签关闭/跨源/断开时自动停录并落盘
// ---------------------------------------------------------------------------
async function stopActiveRecording(reason, { notifyNative = true } = {}) {
  if (!state.recorder.status().active) return { ok: true, stopped: false, reason: 'no-active-recording' };
  const stopped = state.recorder.stop({ save: true, reason });
  if (stopped.ok) {
    await persistRecordings();
    if (notifyNative && state.nativeAuth) {
      sendNative({ type: 'event', event: 'recording-auto-stopped', reason: String(reason || 'auto'), recordingId: stopped.recording?.id || null, count: stopped.count || 0 });
    }
  }
  return { ...stopped, autoStopReason: reason };
}

// ---------------------------------------------------------------------------
// 演示录制（0.1.2）：静态页面辅助注入、红色 REC 徽标、独立授权、写围栏、stop-first 撤权停录
// ---------------------------------------------------------------------------
const DEMO_PAGE_FILES = Object.freeze(['page/dsh-demo.js', 'page/dsh-demo-bridge.js']);

async function setRecBadge(tabId, on) {
  try {
    if (!chrome.action?.setBadgeText) return;
    await chrome.action.setBadgeText({ tabId: Number(tabId), text: on ? 'REC' : '' });
    if (on) {
      if (chrome.action.setBadgeBackgroundColor) await chrome.action.setBadgeBackgroundColor({ tabId: Number(tabId), color: '#d32f2f' });
      if (chrome.action.setBadgeTextColor) await chrome.action.setBadgeTextColor({ tabId: Number(tabId), color: '#ffffff' });
      if (chrome.action.setTitle) await chrome.action.setTitle({ tabId: Number(tabId), title: '星弦演示录制中（点击扩展图标可停止录制）' });
    } else if (chrome.action.setTitle) {
      await chrome.action.setTitle({ tabId: Number(tabId), title: '星弦浏览器桥' });
    }
  } catch { /* 标签页可能已关闭；徽标失败不影响停录状态机 */ }
}

async function debuggerEvaluateScript(tabId, expression) {
  if (!chrome.debugger?.attach) throw new Error('chrome.debugger API unavailable');
  const target = { tabId: Number(tabId) };
  let attachedByUs = false;
  try {
    attachedByUs = await new Promise((resolve) => {
      try { chrome.debugger.attach(target, '1.3', () => resolve(!chrome.runtime.lastError)); } catch { resolve(false); }
    });
  } catch { attachedByUs = false; }
  try {
    return await new Promise((resolve, reject) => {
      chrome.debugger.sendCommand(target, 'Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, (res) => {
        const err = chrome.runtime.lastError;
        if (err) reject(new Error(err.message || String(err)));
        else resolve(res);
      });
    });
  } finally {
    if (attachedByUs) {
      try { await new Promise((resolve) => chrome.debugger.detach(target, () => resolve())); } catch { /* ignore */ }
    }
  }
}

async function injectDemoPageHelpers(tabId) {
  if (!chrome.scripting?.executeScript) throw Object.assign(new Error('chrome.scripting API unavailable'), { code: 'EXT_SCRIPTING_UNAVAILABLE' });
  try {
    await chrome.scripting.executeScript({ target: { tabId: Number(tabId), allFrames: false }, files: ['page/dsh-demo.js'] , world: 'MAIN' });
    try {
      await chrome.scripting.executeScript({ target: { tabId: Number(tabId), allFrames: false }, files: ['page/dsh-demo-bridge.js'], world: 'ISOLATED' });
    } catch { /* activeTab 过期时桥脚本可能不可注入；页面助手与 REC 浮层仍由 debugger 兜底 */ }
    state.pageHelpersInjected.add(Number(tabId));
    return true;
  } catch (error) {
    // activeTab 临时授权过期/测试自动化无用户手势时，scripting 无 host 权限；改用已获授权的 debugger
    // 在页面 MAIN world 注入同一静态 dsh-demo.js（不 eval 动态字符串，不绕过同源授权与演示录制状态机）。
    try {
      const src = await fetch(chrome.runtime.getURL('page/dsh-demo.js')).then((r) => r.text());
      await debuggerEvaluateScript(tabId, src);
      state.pageHelpersInjected.add(Number(tabId));
      return true;
    } catch (fallbackError) {
      state.pageHelpersInjected.delete(Number(tabId));
      throw Object.assign(new Error(`failed to inject static demo helper: ${error?.message || error}; debugger fallback: ${fallbackError?.message || fallbackError}`), { code: 'EXT_HELPER_INJECT_FAILED' });
    }
  }
}

async function callPageHelper(tabId, method, args = []) {
  if (!chrome.scripting?.executeScript) throw Object.assign(new Error('chrome.scripting API unavailable'), { code: 'EXT_SCRIPTING_UNAVAILABLE' });
  await injectDemoPageHelpers(tabId);
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId: Number(tabId), allFrames: false },
      world: 'MAIN',
      func: (m, a) => {
        try {
          if (!window.DSH || window.DSH.__xingxianWorkflow !== true) return { ok: false, code: 'WORKFLOW_EXTENSION_UPDATE_REQUIRED', message: 'static page helper missing' };
          if (typeof window.DSH[m] !== 'function') return { ok: false, code: 'WORKFLOW_UNSUPPORTED_HELPER', message: `helper not available: ${m}` };
          return window.DSH[m].apply(window.DSH, Array.isArray(a) ? a : []);
        } catch (error) {
          return { ok: false, code: 'WORKFLOW_HELPER_ERROR', message: String(error && error.message ? error.message : error) };
        }
      },
      args: [String(method), Array.isArray(args) ? args : []],
    });
    const first = Array.isArray(results) ? results[0] : null;
    return first && first.result && typeof first.result === 'object' ? first.result : { ok: false, code: 'WORKFLOW_HELPER_EMPTY', message: 'empty page helper result' };
  } catch (error) {
    // 无 host 权限时的同语义兜底：通过 debugger 在页面内调用 window.DSH[method]。
    const expr = `(function(){try{if(!window.DSH||window.DSH.__xingxianWorkflow!==true)return {ok:false,code:'WORKFLOW_EXTENSION_UPDATE_REQUIRED',message:'static page helper missing'};var m=${JSON.stringify(String(method))};if(typeof window.DSH[m]!=='function')return {ok:false,code:'WORKFLOW_UNSUPPORTED_HELPER',message:'helper not available: '+m};return window.DSH[m].apply(window.DSH,${JSON.stringify(Array.isArray(args) ? args : [])});}catch(e){return {ok:false,code:'WORKFLOW_HELPER_ERROR',message:String(e&&e.message?e.message:e)};}})()`;
    try {
      const res = await debuggerEvaluateScript(tabId, expr);
      const value = res && res.result ? res.result.value : null;
      if (value && typeof value === 'object') return value;
      return { ok: false, code: 'WORKFLOW_HELPER_EMPTY', message: `empty page helper result (${error?.message || error})` };
    } catch (fallbackError) {
      return { ok: false, code: 'WORKFLOW_HELPER_ERROR', message: `page helper failed: ${error?.message || error}; debugger fallback: ${fallbackError?.message || fallbackError}` };
    }
  }
}

async function emitDemoEvent(event, data = {}) {
  if (state.nativeAuth) sendNative({ type: 'event', event, ...data });
}

async function startDemoRecording(tabId, { title = '', documentVersion = '' } = {}) {
  const id = Number(tabId);
  if (!Number.isInteger(id) || id <= 0) return makeErrorPayload('EXT_INVALID_ARGUMENTS', 'valid tabId required');
  if (state.demoRecorder.status().active) return makeErrorPayload('EXT_ALREADY_RECORDING', 'a demo recording is already active');
  const tab = await state.engine.getTab(id);
  if (!tab) return makeErrorPayload('EXT_TAB_NOT_FOUND', `tab not found: ${id}`);
  const consentCheck = state.demoRecorder.hasValidConsent(id, tab.url || '');
  if (!consentCheck.ok) return makeErrorPayload(consentCheck.code, consentCheck.reason);
  try {
    await injectDemoPageHelpers(id);
    const pageRes = await callPageHelper(id, 'recordStart', []);
    if (!pageRes || pageRes.ok !== true) return makeErrorPayload('EXT_DEMO_START_FAILED', pageRes?.message || 'page helper failed to start recording');
    const started = state.demoRecorder.start({ tabId: id, url: tab.url || '', title: title || tab.title || '', documentVersion: pageRes.documentVersion || documentVersion });
    if (!started.ok) return makeErrorPayload(started.code || 'EXT_DEMO_START_FAILED', started.error || 'failed to start demo recording');
    await setRecBadge(id, true);
    try { await chrome.tabs.update?.(id, { muted: false }); } catch { /* optional */ }
    await emitDemoEvent('demo-recording-started', { id: started.id, tabId: id, origin: started.origin, hardCapMs: started.hardCapMs, maxEvents: started.maxEvents, redBadge: 'REC' });
    return { ok: true, ...started, status: summarizeDemoStatus(state.demoRecorder) };
  } catch (error) {
    await setRecBadge(id, false);
    return makeErrorPayload(error?.code || 'EXT_DEMO_START_FAILED', String(error?.message || error));
  }
}

async function finalizeDemoStop(stopped, { reason = 'manual', notifyNative = true, clearPage = false } = {}) {
  if (!stopped || stopped.ok !== true) return stopped;
  const rec = stopped.recording || {};
  if (clearPage && rec.tabId) {
    try { await callPageHelper(rec.tabId, 'recordStop', []); } catch { /* 页面可能已关闭/跳转 */ }
  }
  if (rec.tabId) await setRecBadge(rec.tabId, false);
  await persistDemoRecordings();
  if (notifyNative) {
    await emitDemoEvent('demo-recording-stopped', { id: rec.id || null, reason: String(reason || rec.stopReason || 'manual'), count: stopped.count || 0, consentRevoked: stopped.consentRevoked === true, workflowSteps: Array.isArray(stopped.workflow?.steps) ? stopped.workflow.steps.length : 0, truncated: stopped.truncated === true });
  }
  return { ...stopped, redBadge: 'cleared', status: summarizeDemoStatus(state.demoRecorder) };
}

async function stopDemoRecording({ reason = 'manual', revokeFirst = true, notifyNative = true } = {}) {
  if (!state.demoRecorder.status().active) return { ok: true, stopped: false, reason: 'no-active-demo-recording' };
  const activeTabId = state.demoRecorder.active.tabId;
  let stopped;
  if (revokeFirst) {
    // stop-first：先撤录制授权，再停录；停录过程中不依赖授权是否还存在。
    state.demoRecorder.revokeRecordAccess(activeTabId, `stop-first:${reason}`);
    stopped = state.demoRecorder.stop({ save: true, reason });
    stopped = { ...stopped, consentRevoked: true };
  } else {
    stopped = state.demoRecorder.stop({ save: true, reason });
  }
  return finalizeDemoStop(stopped, { reason, notifyNative, clearPage: true });
}

// 跨域/关页/断连自动停录：先撤权再停录，失败也保持撤权结果。
async function teardownDemoRecording(tabId, reason = 'teardown', { notifyNative = true } = {}) {
  const id = Number(tabId);
  const result = state.demoRecorder.teardown(id, reason);
  if (!result.stopped) {
    if (result.consentRevoked) await setRecBadge(id, false);
    return result;
  }
  const finalized = await finalizeDemoStop({ ...result, ok: true }, { reason, notifyNative, clearPage: false });
  return { ...result, ...finalized };
}

async function finalizeDemoAutoStop(reason = 'hard-cap') {
  const res = await stopDemoRecording({ reason, revokeFirst: true, notifyNative: true });
  return res;
}

async function handleNativeMessage(msg) {
  if (!state.handshake) return;
  if (!state.nativeAuth) {
    try {
      if (msg && msg.type === 'challenge') {
        const step = await state.handshake.handleMessage(msg);
        if (step.ok && step.reply) sendNative(step.reply);
        return;
      }
      if (msg && (msg.type === 'auth-ok' || msg.type === 'auth-error')) {
        const step = await state.handshake.handleMessage(msg);
        if (step.ok && step.authenticated) {
          state.nativeAuth = true;
          state.nativeLastError = null;
          sendNative({ type: 'event', event: 'ready', version: EXTENSION_VERSION, extensionId: chrome.runtime.id, policy: state.policy.snapshotPolicy() });
        } else {
          state.nativeLastError = step.error?.message || 'native auth failed';
          disconnectNative();
        }
        return;
      }
    } catch (error) {
      state.nativeLastError = String(error?.message ?? error);
    }
    return;
  }
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'rpc' && typeof msg.command === 'string') {
    await handleRpcSafe(msg);
    return;
  }
  if (msg.type === 'ping') { sendNative({ type: 'pong', at: Date.now() }); return; }
  if (msg.type === 'event') return;
}

function rateLimitOk() {
  const now = Date.now();
  state.rpcTimes = state.rpcTimes.filter((t) => now - t < 1000);
  const limit = state.policy?.policy?.maxCommandsPerSecond || 40;
  if (state.rpcTimes.length >= limit) return false;
  state.rpcTimes.push(now);
  return true;
}

async function handleRpcSafe(msg) {
  const id = msg.id ?? null;
  if (!rateLimitOk()) {
    sendNative({ type: 'rpc-result', id, ...makeErrorPayload('EXT_RATE_LIMITED', 'command rate limit exceeded') });
    return;
  }
  try {
    const result = await dispatchCommand(msg.command, msg.params && typeof msg.params === 'object' ? msg.params : {}, { source: 'native' });
    sendNative({ type: 'rpc-result', id, ...(result && result.ok === false ? { ok: false, error: result.error } : { ok: true, result }) });
  } catch (error) {
    sendNative({ type: 'rpc-result', id, ...makeErrorPayload(error?.code || 'EXT_COMMAND_FAILED', error?.message || String(error)) });
  }
}

// ---------------------------------------------------------------------------
// 命令分发（native RPC / popup / sidepanel 共用）
// ---------------------------------------------------------------------------
function requireEnabled() {
  if (!state.settings.enabled) { const e = new Error('extension channel is disabled in extension settings'); e.code = 'EXT_DISABLED'; throw e; }
}

function pickTabId(params) {
  const n = Number(params.tabId);
  if (!Number.isInteger(n) || n <= 0) { const e = new Error('valid tabId is required'); e.code = 'EXT_INVALID_ARGUMENTS'; throw e; }
  return n;
}

async function recordInteraction(tabId, action, actionParams, url) {
  if (!state.recorder.status().active) return;
  state.recorder.record({ method: 'xx.action', params: { action: String(action), params: redactSecrets(actionParams || {}) }, tabId, url });
}

function workflowFail(code, message, extra = {}) {
  const c = String(code || 'WORKFLOW_ERROR');
  const m = String(message || code || 'workflow error');
  return { ok: false, code: c, message: m, ...extra, error: { code: c, message: m, ...extra } };
}

function modifiersMask(modifiers = []) {
  let mask = 0;
  for (const raw of Array.isArray(modifiers) ? modifiers : []) {
    const m = String(raw || '').toLowerCase();
    if (m === 'alt') mask |= 1;
    else if (m === 'ctrl' || m === 'control') mask |= 2;
    else if (m === 'meta' || m === 'cmd' || m === 'command') mask |= 4;
    else if (m === 'shift') mask |= 8;
  }
  return mask;
}

async function prepareWorkflowReplay(params = {}) {
  const capability = ensureWorkflowCapable(params.extensionVersion || EXTENSION_VERSION);
  if (!capability.ok) return workflowFail(capability.code, capability.message, { minVersion: capability.minVersion });
  const workflowDoc = params.workflow && typeof params.workflow === 'object'
    ? params.workflow
    : (params.id ? state.demoRecorder.get(params.id)?.workflow : null);
  if (!workflowDoc) return workflowFail('EXT_WORKFLOW_NOT_FOUND', 'workflow object or saved recording id is required');
  const valid = validateExtensionWorkflow(workflowDoc);
  if (!valid.ok) return workflowFail(valid.code || 'EXT_WORKFLOW_INVALID', valid.reason || 'workflow validation failed');
  const bindingInput = params.binding && typeof params.binding === 'object' ? params.binding : {};
  const built = buildPersonalReplayBinding(bindingInput);
  if (!built.ok) return workflowFail(built.code, built.message, built.field ? { field: built.field } : {});
  if (built.binding.tabOrigin !== valid.origin) {
    return workflowFail('WORKFLOW_REPLAY_BINDING_MISMATCH', 'binding.tabOrigin does not match workflow origin');
  }
  const gate = evaluatePersonalReplayConfirmation({ binding: built.binding, approval: params.approval });
  if (!gate.ok) return workflowFail(gate.code, gate.message);
  const materialized = materializeReplaySteps(workflowDoc, params.params || {}, { manualConfirmed: params.manualConfirmed === true });
  if (!materialized.ok) return workflowFail(materialized.code, materialized.message, { step: materialized.step ?? null, fieldKey: materialized.fieldKey || null, barrierFields: materialized.barrierFields || null });
  return {
    ok: true,
    workflow: { ...workflowDoc, steps: materialized.steps },
    steps: materialized.steps,
    binding: built.binding,
    canonical: built.canonical,
    confirmation: gate,
    manualConfirmed: materialized.manualConfirmed,
    capability,
  };
}

async function executeWorkflowReplay(params = {}) {
  const prepared = await prepareWorkflowReplay(params);
  if (!prepared.ok) return prepared;
  const tabId = pickTabId(params);
  // approval 绑定里的 tabKey 必须等于本次真实 tabId，防止同源另一标签复用确认。
  if (String(prepared.binding.tabKey) !== String(tabId)) {
    return workflowFail('WORKFLOW_REPLAY_BINDING_MISMATCH', `approval binding tabKey ${prepared.binding.tabKey} does not match tabId ${tabId}`);
  }
  // P2-F1（扩展侧纵深防御）：同一 confirmationDigest 在本次 service worker 生命周期内只允许执行一次。
  const replayDigest = String(params.approval?.confirmationDigest || '').toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(replayDigest)) return workflowFail('WORKFLOW_REPLAY_CONFIRMATION_REQUIRED', 'approval confirmationDigest is required');
  if (state.consumedReplayDigests.has(replayDigest)) return workflowFail('WORKFLOW_REPLAY_APPROVAL_USED', 'this replay approval has already been used');
  state.consumedReplayDigests.add(replayDigest);
  const fence = state.demoRecorder.checkWriteFence(tabId, { source: 'ai' });
  if (fence.blocked) return workflowFail(fence.code, fence.reason);
  const tab = await state.engine.getTab(tabId);
  if (!tab) return workflowFail('EXT_TAB_NOT_FOUND', `tab not found: ${tabId}`);
  const tabOrigin = originOfUrl(tab.url || '');
  if (tabOrigin !== prepared.binding.tabOrigin) return workflowFail('WORKFLOW_REPLAY_BINDING_MISMATCH', `current tab origin ${tabOrigin || 'unknown'} does not match approved binding`);
  if (!state.engine.attached.has(Number(tabId))) return workflowFail('EXT_NOT_ATTACHED', `tab ${tabId} is not attached for trusted replay`);
  const results = [];
  const pageFail = (step, res) => workflowFail(res.code || 'WORKFLOW_REPLAY_FAILED', res.message || 'page helper failed', { step, results });
  for (let i = 0; i < prepared.steps.length; i++) {
    const step = prepared.steps[i];
    try {
      const currentTab = await state.engine.getTab(tabId);
      if (!currentTab || originOfUrl(currentTab.url || '') !== prepared.binding.tabOrigin) return workflowFail('WORKFLOW_ORIGIN_CHANGED', 'tab left the approved origin during replay', { step: i, results });
      if (step.op === 'navigate') {
        const res = await state.engine.action(tabId, 'navigate', { url: step.url });
        if (!res.ok) return workflowFail(res.error?.code || 'WORKFLOW_NAVIGATE_FAILED', res.error?.message || 'navigate failed', { step: i, results });
        await new Promise((resolve) => setTimeout(resolve, 120));
        results.push({ index: i, op: step.op, ok: true });
        continue;
      }
      if (step.op === 'click' || step.op === 'submit') {
        const first = await callPageHelper(tabId, 'InspectClick', [step.selector, {}]);
        if (!first || first.ok !== true) return pageFail(i, first || {});
        const second = await callPageHelper(tabId, 'workflowResolveSelector', [step.selector, {}]);
        if (!second || second.ok !== true) return pageFail(i, second || {});
        const guard = assertDocumentVersion(first, second);
        if (!guard.ok) return workflowFail(guard.code, guard.message, { step: i, results });
        if (!first.rect || first.rect.width <= 0 || first.rect.height <= 0) return workflowFail('WORKFLOW_ELEMENT_NOT_VISIBLE', 'target has no clickable box', { step: i, results });
        const x = Number(first.rect.viewportX ?? first.rect.x) + Number(first.rect.width) / 2;
        const y = Number(first.rect.viewportY ?? first.rect.y) + Number(first.rect.height) / 2;
        const clickRes = await state.engine.action(tabId, 'click', { x, y });
        if (!clickRes.ok) return workflowFail(clickRes.error?.code || 'WORKFLOW_CLICK_FAILED', clickRes.error?.message || 'click failed', { step: i, results });
        await new Promise((resolve) => setTimeout(resolve, 120));
        results.push({ index: i, op: step.op, ok: true, guarded: true });
        continue;
      }
      if (step.op === 'input') {
        const first = await callPageHelper(tabId, 'InspectInput', [step.selector, {}]);
        if (!first || first.ok !== true) return pageFail(i, first || {});
        if (first.disabled === true) return workflowFail('WORKFLOW_ELEMENT_DISABLED', 'target input is disabled', { step: i, results });
        const second = await callPageHelper(tabId, 'workflowResolveSelector', [step.selector, {}]);
        if (!second || second.ok !== true) return pageFail(i, second || {});
        const guard = assertDocumentVersion(first, second);
        if (!guard.ok) return workflowFail(guard.code, guard.message, { step: i, results });
        const x = Number(first.rect?.viewportX ?? first.rect?.x ?? 0) + Number(first.rect?.width || 0) / 2;
        const y = Number(first.rect?.viewportY ?? first.rect?.y ?? 0) + Number(first.rect?.height || 0) / 2;
        const clickRes = await state.engine.action(tabId, 'click', { x, y });
        if (!clickRes.ok) return workflowFail(clickRes.error?.code || 'WORKFLOW_CLICK_FAILED', clickRes.error?.message || 'focus click failed', { step: i, results });
        // 受控清空（Ctrl+A）后插入参数值；不向页面传任意 JS。
        await state.engine.sendRaw(tabId, 'Input.dispatchKeyEvent', { type: 'keyDown', key: 'a', code: 'KeyA', modifiers: 2, windowsVirtualKeyCode: 65 });
        await state.engine.sendRaw(tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA', modifiers: 2, windowsVirtualKeyCode: 65 });
        const typeRes = await state.engine.action(tabId, 'type', { text: String(step.value || '') });
        if (!typeRes.ok) return workflowFail(typeRes.error?.code || 'WORKFLOW_INPUT_FAILED', typeRes.error?.message || 'input failed', { step: i, results });
        results.push({ index: i, op: step.op, ok: true, guarded: true, fieldKey: step.fieldKey || null, valueLength: String(step.value || '').length });
        continue;
      }
      if (step.op === 'select') {
        const first = await callPageHelper(tabId, 'workflowResolveSelector', [step.selector, {}]);
        if (!first || first.ok !== true) return pageFail(i, first || {});
        const setRes = await callPageHelper(tabId, 'workflowSetSelect', [step.selector, String(step.value || ''), { documentVersion: first.documentVersion }]);
        if (!setRes || setRes.ok !== true) return pageFail(i, setRes || {});
        results.push({ index: i, op: step.op, ok: true, guarded: true, fieldKey: step.fieldKey || null });
        continue;
      }
      if (step.op === 'key') {
        const mods = modifiersMask(step.modifiers || []);
        const key = String(step.key || '');
        const down = await state.engine.sendRaw(tabId, 'Input.dispatchKeyEvent', { type: 'keyDown', key, code: key, modifiers: mods, windowsVirtualKeyCode: 0 });
        if (!down.ok) return workflowFail(down.error?.code || 'WORKFLOW_KEY_FAILED', down.error?.message || 'keyDown failed', { step: i, results });
        const up = await state.engine.sendRaw(tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', key, code: key, modifiers: mods, windowsVirtualKeyCode: 0 });
        if (!up.ok) return workflowFail(up.error?.code || 'WORKFLOW_KEY_FAILED', up.error?.message || 'keyUp failed', { step: i, results });
        results.push({ index: i, op: step.op, ok: true });
        continue;
      }
      if (step.op === 'scroll_item' || step.op === 'scroll_into_view') {
        const first = await callPageHelper(tabId, 'workflowResolveSelector', [step.selector, {}]);
        if (!first || first.ok !== true) return pageFail(i, first || {});
        const scrolled = await callPageHelper(tabId, 'workflowScrollIntoView', [step.selector, { documentVersion: first.documentVersion }]);
        if (!scrolled || scrolled.ok !== true) return pageFail(i, scrolled || {});
        results.push({ index: i, op: step.op, ok: true, guarded: true });
        continue;
      }
      return workflowFail('EXT_WORKFLOW_INVALID_STEP', `unsupported step op: ${step.op}`, { step: i, results });
    } catch (error) {
      return workflowFail(error?.code || 'WORKFLOW_REPLAY_FAILED', String(error?.message || error), { step: i, results });
    }
  }
  return { ok: true, steps: results.length, results, binding: prepared.binding, confirmationDigestPresent: true, manualConfirmed: prepared.manualConfirmed };
}

async function dispatchCommand(command, params = {}, context = {}) {
  await bootstrap();
  requireEnabled();
  const cmd = String(command || '').toLowerCase();
  // 录制期间写围栏：AI/native 侧只放行正向白名单命令；其它命令一律 RECORDING_INPUT_BLOCKED。
  if (context.source !== 'extension-ui' && state.demoRecorder.status().active) {
    const fence = state.demoRecorder.checkAiCommand(cmd);
    if (fence.blocked) return makeErrorPayload(fence.code, fence.reason, { activeId: fence.activeId, tabId: fence.tabId });
  }
  if (cmd === 'ping') return { ok: true, protocol: PROTOCOL, version: EXTENSION_VERSION, extensionId: chrome.runtime.id, at: Date.now() };
  if (cmd === 'status') return statusSnapshot();
  if (cmd === 'list_tabs') return { ok: true, tabs: await state.engine.listTabs() };
  if (cmd === 'list_grants') return { ok: true, grants: state.policy.listGrants() };
  if (cmd === 'policy_get') return state.policy.snapshotPolicy();
  if (cmd === 'policy_set') {
    if (!params.confirm) return makeErrorPayload('EXT_CONFIRM_REQUIRED', 'policy_set requires confirm=true');
    await storageSet(STORAGE_KEYS.policy, params.policy || {});
    state.policy.applyPolicy(params.policy || {});
    state.recorder.applyLimits(state.policy.policy);
    state.demoRecorder.applyLimits(state.policy.policy);
    return state.policy.snapshotPolicy();
  }
  if (cmd === 'authorize') {
    const origin = params.origin || (params.tabId ? (await state.engine.getTab(params.tabId))?.url : '');
    if (!origin) return makeErrorPayload('EXT_INVALID_ARGUMENTS', 'authorize requires origin or tabId');
    try {
      const grant = state.policy.grant(origin, { tabId: params.tabId ?? null, source: context.source || 'user' });
      await persistGrants();
      return { ok: true, grant };
    } catch (error) { return makeErrorPayload('EXT_POLICY_DENIED', error.message); }
  }
  if (cmd === 'revoke') {
    const target = params.origin || (params.tabId ? (await state.engine.getTab(params.tabId))?.url : '');
    const info = parseOrigin(target);
    if (!info) return makeErrorPayload('EXT_INVALID_ARGUMENTS', 'revoke requires origin or tabId');
    const removed = state.policy.revoke(info.origin);
    await persistGrants();
    for (const st of state.policy.summary().attachedTabs) {
      if (st.origin === info.origin) await state.engine.detach(st.tabId, { reason: 'origin-revoked' });
    }
    if (state.recorder.active && state.recorder.active.origin === info.origin) await stopActiveRecording('origin-revoked');
    return { ok: true, origin: info.origin, removed };
  }
  if (cmd === 'attach') {
    const tabId = pickTabId(params);
    const fence = state.demoRecorder.checkWriteFence(tabId, { source: 'ai' });
    if (fence.blocked) return makeErrorPayload(fence.code, fence.reason);
    const res = await state.engine.attach(tabId);
    if (!res.ok) return res;
    return res;
  }
  if (cmd === 'detach' || cmd === 'disconnect') {
    const tabId = pickTabId(params);
    if (state.demoRecorder.isRecording(tabId)) await teardownDemoRecording(tabId, 'tab-detached');
    const res = await state.engine.detach(tabId, { reason: cmd });
    if (state.recorder.active && Number(state.recorder.active.tabId) === tabId) await stopActiveRecording('tab-detached');
    return res;
  }
  if (cmd === 'pause') {
    const tabId = pickTabId(params);
    return state.policy.pause(tabId);
  }
  if (cmd === 'resume') {
    const tabId = pickTabId(params);
    return state.policy.resume(tabId);
  }
  if (cmd === 'stop') {
    if (state.demoRecorder.status().active) await stopDemoRecording({ reason: 'stop', revokeFirst: true });
    await stopActiveRecording('stop');
    const r = state.policy.stop(String(params.reason || 'user stop'));
    await state.engine.detachAll('stop');
    return r;
  }
  if (cmd === 'restart') {
    return state.policy.restart();
  }
  if (cmd === 'cdp') {
    const tabId = pickTabId(params);
    const fence = state.demoRecorder.checkWriteFence(tabId, { source: 'ai' });
    if (fence.blocked) return makeErrorPayload(fence.code, fence.reason);
    const method = String(params.method || '');
    const res = await state.engine.sendRaw(tabId, method, params.params || {});
    if (res.ok) {
      const tab = await state.engine.getTab(tabId);
      await recordInteraction(tabId, 'cdp', { method, params: params.params || {} }, tab?.url || '');
    }
    return res;
  }
  if (cmd === 'action') {
    const tabId = pickTabId(params);
    const fence = state.demoRecorder.checkWriteFence(tabId, { source: 'ai' });
    if (fence.blocked) return makeErrorPayload(fence.code, fence.reason);
    const res = await state.engine.action(tabId, params.action, params.params || {});
    if (res.ok) {
      const tab = await state.engine.getTab(tabId);
      await recordInteraction(tabId, params.action, params.params || {}, tab?.url || '');
    }
    return res;
  }
  if (cmd === 'read_text') {
    const tabId = pickTabId(params);
    const fence = state.demoRecorder.checkWriteFence(tabId, { source: 'ai' });
    if (fence.blocked) return makeErrorPayload(fence.code, fence.reason);
    return state.engine.action(tabId, 'read_text', {});
  }
  if (cmd === 'recording_start') {
    if (!state.policy.stopped) { /* recording allowed even if debugger stopped? require not stopped */ }
    const started = state.recorder.start({ tabId: params.tabId ?? null, origin: params.origin || '', title: params.title || '' });
    return started;
  }
  if (cmd === 'recording_stop') {
    const stopped = state.recorder.stop({ save: params.save !== false, reason: params.reason || 'manual' });
    if (stopped.ok) await persistRecordings();
    return stopped;
  }
  if (cmd === 'recording_list') return { ok: true, active: state.recorder.status(), recordings: state.recorder.list() };
  if (cmd === 'recording_delete') return { ok: state.recorder.remove(params.id), id: params.id };
  if (cmd === 'recording_replay') {
    const tabId = pickTabId(params);
    const fence = state.demoRecorder.checkWriteFence(tabId, { source: 'ai' });
    if (fence.blocked) return makeErrorPayload(fence.code, fence.reason);
    const tab = await state.engine.getTab(tabId);
    if (!tab) return makeErrorPayload('EXT_TAB_NOT_FOUND', `tab not found: ${tabId}`);
    const res = await state.recorder.replay(params.id, {
      tabId,
      url: tab.url || '',
      maxDelayMs: Number.isFinite(Number(params.maxDelayMs)) ? Number(params.maxDelayMs) : 2000,
      send: async (method, stepParams, meta) => {
        const origin = meta?.origin || '';
        if (origin && originOfUrl(tab.url || '') !== origin) throw new Error('origin changed during replay');
        if (method === 'xx.action') return state.engine.action(tabId, stepParams.action, stepParams.params || {});
        const r = await state.engine.sendRaw(tabId, method, stepParams);
        if (!r.ok) throw new Error(r.error?.message || 'replay cdp failed');
        return r.result;
      },
    });
    return res;
  }
  // ---- 验证演示录制（0.1.2）：独立 record-access-allow 授权 + 静态页面辅助 + 红色 REC 徽标 + 写围栏 ----
  if (cmd === 'recording_demo_allow') {
    if (context.source !== 'extension-ui') {
      return makeErrorPayload('EXT_CONSENT_REQUIRED', 'record-access-allow must be granted explicitly from the extension UI, not over native messaging');
    }
    const tabId = pickTabId(params);
    const tab = await state.engine.getTab(tabId);
    if (!tab) return makeErrorPayload('EXT_TAB_NOT_FOUND', `tab not found: ${tabId}`);
    const res = state.demoRecorder.allowRecordAccess(tabId, tab.url || '', { source: 'extension-ui' });
    if (!res.ok) return makeErrorPayload(res.code || 'EXT_RECORD_NOT_AUTHORIZED', res.error || 'record consent failed');
    return { ok: true, consent: res.consent, tabId, origin: res.consent.origin };
  }
  if (cmd === 'recording_demo_start') {
    const tabId = pickTabId(params);
    return startDemoRecording(tabId, { title: params.title || '', documentVersion: params.documentVersion || '' });
  }
  if (cmd === 'recording_demo_stop') {
    const stopped = await stopDemoRecording({ reason: params.reason || (context.source === 'extension-ui' ? 'ui-stop' : 'native-stop'), revokeFirst: params.revokeFirst !== false });
    return stopped;
  }
  if (cmd === 'recording_demo_status') {
    return { ok: true, ...summarizeDemoStatus(state.demoRecorder), workflowCapability: ensureWorkflowCapable(EXTENSION_VERSION) };
  }
  if (cmd === 'recording_demo_workflow') {
    const id = params.id || state.demoRecorder.lastSavedId || state.demoRecorder.list().slice(-1)[0]?.id || null;
    if (!id) return makeErrorPayload('EXT_WORKFLOW_NOT_FOUND', 'no saved demo recording');
    const doc = state.demoRecorder.get(id);
    if (!doc) return makeErrorPayload('EXT_WORKFLOW_NOT_FOUND', `demo recording not found: ${id}`);
    const valid = validateExtensionWorkflow(doc.workflow);
    if (!valid.ok) return makeErrorPayload(valid.code || 'EXT_WORKFLOW_INVALID', valid.reason || 'workflow invalid');
    return { ok: true, id: doc.id, workflow: doc.workflow, validation: valid, capability: ensureWorkflowCapable(EXTENSION_VERSION) };
  }
  if (cmd === 'workflow_capability') {
    const check = ensureWorkflowCapable(params.extensionVersion || EXTENSION_VERSION);
    return { ...check, ok: true, capable: check.ok, currentVersion: EXTENSION_VERSION };
  }
  if (cmd === 'workflow_replay_plan') return prepareWorkflowReplay(params);
  if (cmd === 'workflow_replay_execute') return executeWorkflowReplay(params);
  if (cmd === 'library_snapshot') return state.library.sidePanelSnapshot(params.sections ? { sections: params.sections } : {});
  if (cmd === 'library_search') return state.library.search(params.query || '', { limit: params.limit || 30 });
  if (cmd === 'permissions_overview') return { ok: true, permissions: await state.library.permissionOverview() };
  if (cmd === 'tab_group_create') {
    const attachedTabIds = state.policy.summary().attachedTabs.map((t) => t.tabId);
    const spec = normalizeTabGroupSpec({
      tabIds: params.tabIds,
      attachedTabIds,
      tabId: params.tabId,
      attached: params.attached === true,
      title: params.title,
      color: params.color,
    });
    if (!spec.tabIds.length) return makeErrorPayload('EXT_INVALID_ARGUMENTS', 'tabIds is required (or pass attached=true / tabId)');
    const groupId = await chrome.tabs.group({ tabIds: spec.tabIds });
    try { await chrome.tabGroups.update(groupId, { title: spec.title, color: spec.color }); } catch { /* older browsers */ }
    return { ok: true, groupId, title: spec.title, color: spec.color, tabIds: spec.tabIds };
  }
  if (cmd === 'tab_group_list') {
    const groups = await chrome.tabGroups.query({});
    return { ok: true, groups: normalizeGroupSummary(groups) };
  }
  if (cmd === 'check_update' || cmd === 'update_status') {
    const update = cmd === 'check_update' ? await performUpdateCheck() : { ...state.update, description: describeUpdateState(state.update, EXTENSION_VERSION), offerReload: shouldOfferReload(state.update) };
    return { ok: true, update };
  }
  if (cmd === 'reload_extension') {
    setTimeout(() => { try { chrome.runtime.reload(); } catch { /* ignore */ } }, 120);
    return { ok: true, reloading: true, version: EXTENSION_VERSION };
  }
  if (cmd === 'reconnect_native') { disconnectNative(); connectNative(); return { ok: true, connected: Boolean(state.nativePort) }; }
  return makeErrorPayload('EXT_UNKNOWN_COMMAND', `unknown extension command: ${cmd}`);
}

async function statusSnapshot() {
  await bootstrap();
  return {
    ok: true,
    protocol: PROTOCOL,
    version: EXTENSION_VERSION,
    extensionId: chrome.runtime.id || EXTENSION_ID_PLACEHOLDER,
    enabled: state.settings.enabled,
    native: { connected: Boolean(state.nativePort), authenticated: state.nativeAuth, lastError: state.nativeLastError, host: NATIVE_HOST },
    policy: state.policy.summary(),
    debugger: state.engine.status(),
    recording: state.recorder.status(),
    demoRecording: summarizeDemoStatus(state.demoRecorder),
    workflowCapability: ensureWorkflowCapable(EXTENSION_VERSION),
    libraryPermissions: await state.library.permissionOverview(),
    downloadsRecorded: state.library.downloadEvents.length,
    eventsForwarded: state.eventsForwarded,
    update: { ...state.update, description: describeUpdateState(state.update, EXTENSION_VERSION), offerReload: shouldOfferReload(state.update) },
    uptimeMs: Date.now() - state.startedAt,
  };
}

// ---------------------------------------------------------------------------
// 扩展 UI 消息（popup / sidepanel）
// ---------------------------------------------------------------------------
function installUiMessageHandler() {
  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg && msg.kind === 'xx:demo') {
      handleDemoPageMessage(msg, sender).then((data) => { try { sendResponse({ ok: true, data }); } catch { /* 页面可能已关闭 */ } }).catch((error) => { try { sendResponse({ ok: false, error: { code: error?.code || 'EXT_DEMO_EVENT_ERROR', message: String(error?.message ?? error) } }); } catch { /* ignore */ } });
      return true;
    }
    if (!msg || msg.kind !== 'xx:ui') return false;
    handleUiMessage(msg, sender).then((data) => sendResponse({ ok: true, data })).catch((error) => sendResponse({ ok: false, error: { code: error?.code || 'EXT_UI_ERROR', message: String(error?.message ?? error) } }));
    return true;
  });
}

async function handleDemoPageMessage(msg, sender) {
  await bootstrap();
  const tabId = Number(sender?.tab?.id);
  if (!Number.isInteger(tabId) || !state.demoRecorder.status().active) return { ok: false, ignored: true, reason: 'no active demo recording' };
  if (state.demoRecorder.active.tabId !== tabId) return { ok: false, ignored: true, reason: 'sender tab is not the recording tab' };
  const url = String(sender?.tab?.url || '');
  const demoKind = String(msg.demoKind || '');
  const payload = msg.payload && typeof msg.payload === 'object' ? msg.payload : {};
  if (demoKind === 'record-start') {
    if (payload.documentVersion && typeof payload.documentVersion === 'string') state.demoRecorder.active.documentVersion = payload.documentVersion.slice(0, 160);
    return { ok: true, type: 'record-start', id: state.demoRecorder.active.id };
  }
  if (demoKind === 'event') {
    const res = state.demoRecorder.recordEvent(payload, { tabId, url });
    if (res.ok) await emitDemoEvent('demo-recording-event', { id: state.demoRecorder.active?.id || null, tabId, count: res.count, eventType: res.type, fieldKey: res.fieldKey || null });
    return res;
  }
  if (demoKind === 'record-stop') {
    return { ok: true, type: 'record-stop', pageEventCount: Array.isArray(payload.events) ? payload.events.length : 0, documentVersion: String(payload.documentVersion || '').slice(0, 160) };
  }
  return { ok: false, ignored: true, reason: `unknown demo message kind: ${demoKind}` };
}

async function handleUiMessage(msg, sender) {
  await bootstrap();
  const action = String(msg.action || 'status');
  if (action === 'status') return statusSnapshot();
  if (action === 'current_tab') {
    const tab = sender?.tab && sender.tab.id ? sender.tab : (await chrome.tabs.query({ active: true, currentWindow: true }))[0];
    if (!tab) return { ok: false, error: 'no active tab' };
    const info = parseOrigin(tab.url || '');
    const attached = state.policy.getTab(tab.id);
    return {
      ok: true,
      tab: { id: tab.id, title: tab.title || '', url: String(tab.url || '').slice(0, 1000), origin: info ? info.origin : null },
      verdict: state.policy.evaluateAttach(tab.url || '', { tabId: tab.id }),
      attached: attached ? { ...attached, paused: attached.paused === true } : null,
    };
  }
  if (action === 'authorize_tab') {
    const tabId = Number(msg.tabId ?? sender?.tab?.id);
    if (!tabId) return makeErrorPayload('EXT_INVALID_ARGUMENTS', 'tabId required');
    return dispatchCommand('authorize', { tabId }, { source: 'extension-ui' });
  }
  if (action === 'revoke_tab') {
    const tabId = Number(msg.tabId ?? sender?.tab?.id);
    return dispatchCommand('revoke', { tabId }, { source: 'extension-ui' });
  }
  if (action === 'attach_tab') return dispatchCommand('attach', { tabId: Number(msg.tabId ?? sender?.tab?.id) }, { source: 'extension-ui' });
  if (action === 'pause_tab') return dispatchCommand('pause', { tabId: Number(msg.tabId ?? sender?.tab?.id) }, { source: 'extension-ui' });
  if (action === 'resume_tab') return dispatchCommand('resume', { tabId: Number(msg.tabId ?? sender?.tab?.id) }, { source: 'extension-ui' });
  if (action === 'disconnect_tab') return dispatchCommand('detach', { tabId: Number(msg.tabId ?? sender?.tab?.id) }, { source: 'extension-ui' });
  if (action === 'stop_all') return dispatchCommand('stop', { reason: 'extension-ui stop' }, { source: 'extension-ui' });
  if (action === 'restart') return dispatchCommand('restart', {}, { source: 'extension-ui' });
  if (action === 'toggle_enabled') {
    state.settings.enabled = msg.enabled !== false;
    await storageSet(STORAGE_KEYS.settings, state.settings);
    if (!state.settings.enabled) await state.engine.detachAll('disabled');
    return { ok: true, enabled: state.settings.enabled };
  }
  if (action === 'library') return dispatchCommand('library_snapshot', {}, { source: 'extension-ui' });
  if (action === 'library_search') return dispatchCommand('library_search', { query: msg.query || '', limit: msg.limit }, { source: 'extension-ui' });
  if (action === 'request_permission') {
    const permission = String(msg.permission || '');
    const allowed = ['bookmarks', 'history', 'sessions', 'topSites', 'downloads', 'contextMenus'];
    if (!allowed.includes(permission)) return makeErrorPayload('EXT_INVALID_ARGUMENTS', `unsupported optional permission: ${permission}`);
    const granted = await chrome.permissions.request({ permissions: [permission] });
    if (granted) await installOptionalListeners();
    return { ok: true, permission, granted: granted === true, permissions: await state.library.permissionOverview() };
  }
  if (action === 'open_side_panel') {
    const tabId = Number(msg.tabId ?? sender?.tab?.id);
    try { await chrome.sidePanel.open({ tabId }); return { ok: true }; } catch (error) { return makeErrorPayload('EXT_SIDE_PANEL_ERROR', String(error?.message ?? error)); }
  }
  if (action === 'reconnect_native') return dispatchCommand('reconnect_native', {}, { source: 'extension-ui' });
  if (action === 'recording_start') return dispatchCommand('recording_start', { tabId: msg.tabId ?? sender?.tab?.id ?? null, origin: msg.origin || '', title: msg.title || '' }, { source: 'extension-ui' });
  if (action === 'recording_stop') return dispatchCommand('recording_stop', { save: true, reason: msg.reason || 'ui-stop' }, { source: 'extension-ui' });
  if (action === 'recording_list') return dispatchCommand('recording_list', {}, { source: 'extension-ui' });
  if (action === 'recording_replay') return dispatchCommand('recording_replay', { id: msg.id, tabId: msg.tabId ?? sender?.tab?.id, maxDelayMs: msg.maxDelayMs }, { source: 'extension-ui' });
  if (action === 'demo_record_allow_start') {
    let tabId = Number(msg.tabId ?? sender?.tab?.id ?? 0);
    if (!tabId) {
      const cur = (await chrome.tabs.query({ active: true, currentWindow: true }))[0];
      tabId = Number(cur?.id || 0);
    }
    if (!tabId) return makeErrorPayload('EXT_INVALID_ARGUMENTS', 'active tab is required for demo recording');
    const allow = await dispatchCommand('recording_demo_allow', { tabId }, { source: 'extension-ui' });
    if (!allow || allow.ok === false) return allow;
    const started = await dispatchCommand('recording_demo_start', { tabId, title: msg.title || '' }, { source: 'extension-ui' });
    if (!started || started.ok === false) {
      state.demoRecorder.revokeRecordAccess(tabId, 'start-failed');
      return started || makeErrorPayload('EXT_DEMO_START_FAILED', 'failed to start demo recording');
    }
    return started;
  }
  if (action === 'demo_record_stop') return dispatchCommand('recording_demo_stop', { reason: msg.reason || 'ui-stop' }, { source: 'extension-ui' });
  if (action === 'demo_record_status') return dispatchCommand('recording_demo_status', {}, { source: 'extension-ui' });
  if (action === 'workflow_replay_plan') return dispatchCommand('workflow_replay_plan', msg.params && typeof msg.params === 'object' ? msg.params : {}, { source: 'extension-ui' });
  if (action === 'workflow_replay_execute') return dispatchCommand('workflow_replay_execute', msg.params && typeof msg.params === 'object' ? msg.params : {}, { source: 'extension-ui' });
  if (action === 'check_update') return dispatchCommand('check_update', {}, { source: 'extension-ui' });
  if (action === 'update_status') return dispatchCommand('update_status', {}, { source: 'extension-ui' });
  if (action === 'reload_extension') return dispatchCommand('reload_extension', {}, { source: 'extension-ui' });
  if (action === 'tab_group_create') {
    let tabId = msg.tabId ?? sender?.tab?.id ?? null;
    if (!msg.tabIds && !msg.attached && !tabId) {
      const cur = (await chrome.tabs.query({ active: true, currentWindow: true }))[0];
      tabId = cur?.id ?? null;
    }
    return dispatchCommand('tab_group_create', { tabIds: msg.tabIds, tabId, attached: msg.attached === true, title: msg.title, color: msg.color }, { source: 'extension-ui' });
  }
  if (action === 'tab_group_list') return dispatchCommand('tab_group_list', {}, { source: 'extension-ui' });
  return makeErrorPayload('EXT_UNKNOWN_ACTION', `unknown UI action: ${action}`);
}

// ---------------------------------------------------------------------------
// 可选权限：下载回报 + 右键菜单
// ---------------------------------------------------------------------------
async function installOptionalListeners() {
  if (!state.library) return;
  const perms = await state.library.permissionOverview();
  if (perms.downloads && !state.downloadsPermissionReady) {
    state.downloadsPermissionReady = true;
    try {
      chrome.downloads.onCreated.addListener((item) => {
        const rec = state.library.recordDownload(item);
        if (rec && state.nativeAuth) sendNative({ type: 'event', event: 'download', download: rec });
      });
      chrome.downloads.onChanged.addListener((delta) => {
        if (!delta?.id) return;
        chrome.downloads.search({ id: delta.id }, (rows) => {
          const item = Array.isArray(rows) ? rows[0] : null;
          if (!item) return;
          const rec = state.library.recordDownload(item);
          if (rec && state.nativeAuth) sendNative({ type: 'event', event: 'download-updated', download: rec });
        });
      });
    } catch { /* permission API unavailable */ }
  }
  if (perms.contextMenus && !state.contextMenuReady) {
    state.contextMenuReady = true;
    try {
      chrome.contextMenus.removeAll(() => {
        chrome.contextMenus.create({ id: 'xx-open-panel', title: '打开星弦侧栏', contexts: ['action'] });
        chrome.contextMenus.create({ id: 'xx-fence-selection', title: '把选中文本送入星弦', contexts: ['selection'] });
      });
    } catch { /* ignore */ }
  }
}

function installContextMenuHandler() {
  try {
    chrome.contextMenus?.onClicked?.addListener(async (info, tab) => {
      if (info.menuItemId === 'xx-open-panel') {
        try { await chrome.sidePanel.open({ tabId: tab?.id }); } catch { /* ignore */ }
      } else if (info.menuItemId === 'xx-fence-selection' && info.selectionText && state.nativeAuth) {
        sendNative({ type: 'event', event: 'selection', tabId: tab?.id ?? null, url: tab?.url || '', fenced: fencePageText(info.selectionText, { url: tab?.url || '', title: tab?.title || '' }) });
      }
    });
  } catch { /* ignore */ }
}

// ---------------------------------------------------------------------------
// 生命周期与事件
// ---------------------------------------------------------------------------
function installChromeListeners() {
  if (chrome.debugger?.onEvent) chrome.debugger.onEvent.addListener((source, method, params) => { state.engine?.handleEvent(source, method, params); });
  if (chrome.debugger?.onDetach) chrome.debugger.onDetach.addListener((source, reason) => { state.engine?.onDetachEvent(source, reason); });
  chrome.tabs.onRemoved.addListener((tabId) => {
    if (state.demoRecorder && (state.demoRecorder.isRecording(tabId) || state.demoRecorder.getConsent(tabId))) {
      void teardownDemoRecording(tabId, 'tab-removed').catch(() => {});
    }
    if (state.engine?.attached.has(Number(tabId))) state.engine.detach(tabId, { reason: 'tab-removed' }).catch(() => {});
    state.policy?.onDetached(tabId);
    if (state.recorder.active && Number(state.recorder.active.tabId) === Number(tabId)) void stopActiveRecording('tab-removed');
  });
  chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
    if (changeInfo.url) {
      state.pageHelpersInjected.delete(Number(tabId));
      const newOrigin = originOfUrl(changeInfo.url);
      if (state.demoRecorder && state.demoRecorder.active && state.demoRecorder.active.tabId === Number(tabId) && newOrigin !== state.demoRecorder.active.origin) {
        await teardownDemoRecording(tabId, 'origin-changed');
      } else if (state.demoRecorder && !state.demoRecorder.isRecording(tabId)) {
        const consent = state.demoRecorder.getConsent(tabId);
        if (consent && newOrigin !== consent.origin) state.demoRecorder.revokeRecordAccess(tabId, 'origin-changed');
      }
    }
    if (!changeInfo.url || !state.engine?.attached.has(Number(tabId))) return;
    const entry = state.engine.attached.get(Number(tabId));
    const info = parseOrigin(changeInfo.url);
    if (!info || info.origin !== entry.origin) {
      await state.engine.detach(tabId, { reason: 'origin-changed' });
      if (state.recorder.active && Number(state.recorder.active.tabId) === Number(tabId)) await stopActiveRecording('origin-changed');
      if (state.demoRecorder && state.demoRecorder.active && state.demoRecorder.active.tabId === Number(tabId)) await teardownDemoRecording(tabId, 'origin-changed');
      if (state.nativeAuth) sendNative({ type: 'event', event: 'origin-changed', tabId, origin: info ? info.origin : null });
    }
  });
  if (chrome.alarms) {
    chrome.alarms.onAlarm.addListener(async (alarm) => {
      if (!alarm) return;
      if (alarm.name === 'xx-native-reconnect' && state.settings.autoConnectNative && !state.nativePort) {
        state.nativeReconnectPending = false;
        connectNative();
      }
      if (alarm.name === 'xx-idle-sweep' && state.policy && state.engine) {
        // 演示录制中的标签豁免 60s 空闲断连；但 15 分钟硬上限不可豁免。
        for (const tabId of state.policy.idleTabs()) {
          if (state.demoRecorder.isExemptFromIdle(tabId)) continue;
          await state.engine.detach(tabId, { reason: 'idle' });
        }
        const cap = state.demoRecorder.checkHardLimit();
        if (cap.stopped) {
          await finalizeDemoStop(cap, { reason: 'hard-cap', notifyNative: true });
        }
        const idleResult = state.recorder.active && state.demoRecorder.isExemptFromIdle(state.recorder.active.tabId)
          ? { stopped: false }
          : state.recorder.autoStopIfIdle({ idleMs: state.policy.policy.idleDisconnectMs, save: true });
        if (idleResult.stopped) {
          await persistRecordings();
          if (state.nativeAuth) sendNative({ type: 'event', event: 'recording-auto-stopped', reason: 'idle', recordingId: idleResult.recording?.id || null, count: idleResult.count || 0 });
        }
      }
    });
    try {
      chrome.alarms.create('xx-idle-sweep', { periodInMinutes: 0.5 });
    } catch { /* ignore */ }
  }
  if (chrome.runtime.onInstalled) {
    chrome.runtime.onInstalled.addListener(() => { bootstrap().then(() => installOptionalListeners()).catch(() => {}); });
  }
  if (chrome.runtime.onStartup) {
    chrome.runtime.onStartup.addListener(() => {
      void bootstrap().then(() => { if (state.settings.autoConnectNative && !state.nativePort) connectNative(); }).catch(() => {});
    });
  }
  if (chrome.runtime.onUpdateAvailable) {
    chrome.runtime.onUpdateAvailable.addListener((details) => { handleUpdateAvailable(details); });
  }
  if (chrome.sidePanel?.setPanelBehavior) {
    try { chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: false }).catch(() => {}); } catch { /* ignore */ }
  }
  installContextMenuHandler();
}

async function bootAll() {
  await bootstrap();
  await installOptionalListeners();
}

installChromeListeners();
installUiMessageHandler();
bootAll().catch((error) => { state.nativeLastError = String(error?.message ?? error); });