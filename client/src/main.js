/* 星弦（dsh-xingxian）· 客户端界面源文件
 * 由 scripts/build-client.mjs 打包为 mcp/client.js（window.__ModuleLoader__ 模块）。
 * 依赖：require('react')；由构建器注入常量 __XX_CLIENT_META。
 * 这里只通过同源 /dsh-xingxian/api 与 Host 通信；写操作携带 x-xx-request: 1。
 */

'use strict';

var React = require('react');
var h = React.createElement;
var useState = React.useState;
var useEffect = React.useEffect;
var useMemo = React.useMemo;
var useCallback = React.useCallback;
var useRef = React.useRef;

var META = __XX_CLIENT_META;
var API = META.apiPrefix || '/dsh-xingxian/api';
var STYLE_ID = 'dsh-xingxian-client-style';

function pickLocale() {
  try {
    var nav = typeof navigator !== 'undefined' && navigator.language ? navigator.language : 'zh-CN';
    return /^zh/i.test(nav) ? 'zh' : 'en';
  } catch (e) { return 'zh'; }
}

function getStrings(localeHint) {
  var key = localeHint || pickLocale();
  if (key && typeof key === 'string' && /^en/i.test(key)) return META.strings.en;
  return META.strings.zh;
}

function fmt(template) {
  var args = Array.prototype.slice.call(arguments, 1);
  return String(template).replace(/\{(\w+)\}/g, function (m, k) {
    return args[0] && Object.prototype.hasOwnProperty.call(args[0], k) ? String(args[0][k]) : m;
  });
}

function apiUrl(path) {
  return API + path;
}

function jsonFetch(path, options) {
  var opts = options || {};
  var headers = Object.assign({ 'accept': 'application/json' }, opts.headers || {});
  if (opts.body !== undefined) {
    headers['content-type'] = 'application/json';
    headers['x-xx-request'] = '1';
  }
  return fetch(apiUrl(path), {
    method: opts.method || 'GET',
    credentials: 'same-origin',
    cache: 'no-store',
    headers: headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  }).then(function (res) {
    return res.text().then(function (text) {
      var data = null;
      try { data = text ? JSON.parse(text) : {}; } catch (e) { data = { ok: false, error: 'XX_BAD_RESPONSE', message: text.slice(0, 200) }; }
      if (!res.ok && data && data.ok !== false) data.ok = false;
      if (!res.ok && data && !data.error) data.error = 'HTTP_' + res.status;
      return data;
    });
  });
}

function installStyles() {
  if (typeof document === 'undefined' || document.getElementById(STYLE_ID)) return;
  var css = [
    '.xx-root{font-family:system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif;color:var(--xx-fg,#1f2328);font-size:13px;line-height:1.55;display:flex;flex-direction:column;gap:12px}',
    '.xx-card{border:1px solid var(--xx-border,rgba(128,128,128,.28));border-radius:10px;padding:14px 16px;background:var(--xx-bg,transparent)}',
    '.xx-title{font-size:15px;font-weight:650;margin:0 0 8px;display:flex;align-items:center;gap:8px;justify-content:space-between}',
    '.xx-sub{opacity:.72;font-size:12px;margin:0 0 10px}',
    '.xx-tabs{display:flex;gap:6px;flex-wrap:wrap;border-bottom:1px solid var(--xx-border,rgba(128,128,128,.25));padding-bottom:8px}',
    '.xx-tab{border:0;background:transparent;color:inherit;padding:6px 12px;border-radius:8px;cursor:pointer;font-size:13px;opacity:.75}',
    '.xx-tab:hover{background:rgba(128,128,128,.12);opacity:1}',
    '.xx-tab[data-active="1"]{background:rgba(88,120,255,.16);opacity:1;font-weight:600}',
    '.xx-btn{border:1px solid var(--xx-border,rgba(128,128,128,.35));background:rgba(128,128,128,.08);color:inherit;border-radius:8px;padding:5px 12px;cursor:pointer;font-size:12.5px}',
    '.xx-btn:hover:not(:disabled){background:rgba(128,128,128,.18)}',
    '.xx-btn:disabled{opacity:.5;cursor:default}',
    '.xx-btn[data-kind="primary"]{background:rgba(60,110,255,.16);border-color:rgba(60,110,255,.45)}',
    '.xx-btn[data-kind="danger"]{background:rgba(220,60,60,.12);border-color:rgba(220,60,60,.4)}',
    '.xx-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:8px}',
    '.xx-kv{display:flex;flex-direction:column;gap:2px;padding:8px 10px;border-radius:8px;background:rgba(128,128,128,.07)}',
    '.xx-k{font-size:11.5px;opacity:.65}',
    '.xx-v{font-size:13px;word-break:break-all}',
    '.xx-pill{display:inline-flex;align-items:center;padding:1px 8px;border-radius:999px;font-size:11px;border:1px solid rgba(128,128,128,.35)}',
    '.xx-pill[data-tone="ok"]{color:#1a7f37;border-color:rgba(26,127,55,.45);background:rgba(26,127,55,.08)}',
    '.xx-pill[data-tone="warn"]{color:#9a6700;border-color:rgba(154,103,0,.45);background:rgba(154,103,0,.08)}',
    '.xx-pill[data-tone="bad"]{color:#c9312a;border-color:rgba(201,49,42,.45);background:rgba(201,49,42,.08)}',
    '.xx-row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}',
    '.xx-field{display:flex;flex-direction:column;gap:4px;margin:8px 0}',
    '.xx-field label{font-size:12.5px;font-weight:550}',
    '.xx-field input[type="text"],.xx-field input[type="number"],.xx-field select,.xx-field textarea{border:1px solid var(--xx-border,rgba(128,128,128,.35));background:var(--xx-input-bg,transparent);color:inherit;border-radius:7px;padding:5px 8px;font-size:12.5px;font-family:inherit;max-width:520px}',
    '.xx-field textarea{min-height:64px;resize:vertical}',
    '.xx-field input[type="text"],.xx-field input[type="number"],.xx-field select{height:30px}',
    '.xx-tools-table{width:100%;border-collapse:collapse;font-size:12px}',
    '.xx-tools-table th,.xx-tools-table td{text-align:left;padding:5px 8px;border-bottom:1px solid rgba(128,128,128,.16)}',
    '.xx-tools-table th{font-weight:600;opacity:.75;font-size:11.5px}',
    '.xx-mono{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:11.5px}',
    '.xx-audit{width:100%;border-collapse:collapse;font-size:12px}',
    '.xx-audit th,.xx-audit td{text-align:left;padding:4px 8px;border-bottom:1px solid rgba(128,128,128,.15);vertical-align:top}',
    '.xx-audit td.xx-err{color:#c9312a;max-width:280px;word-break:break-word}',
    '.xx-pre{max-height:360px;overflow:auto;background:rgba(128,128,128,.08);border-radius:8px;padding:10px;white-space:pre-wrap;word-break:break-word;margin:8px 0 0}',
    '.xx-banner{padding:8px 12px;border-radius:8px;background:rgba(201,49,42,.1);border:1px solid rgba(201,49,42,.35);color:#c9312a}',
    '.xx-ok{border-color:rgba(26,127,55,.4);background:rgba(26,127,55,.08);color:#1a7f37}',
    '.xx-muted{opacity:.68;font-size:12px}',
    '.xx-check{display:flex;align-items:center;gap:6px;font-size:12.5px}',
    '.xx-profile{border:1px solid var(--xx-border,rgba(128,128,128,.25));border-radius:8px;padding:10px 12px;display:flex;flex-direction:column;gap:4px;cursor:pointer;flex:1;min-width:180px}',
    '.xx-profile[data-active="1"]{border-color:rgba(60,110,255,.6);background:rgba(60,110,255,.08)}',
    '.xx-footer{display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-top:4px}',
  ].join('\n');
  var style = document.createElement('style');
  style.id = STYLE_ID;
  style.textContent = css;
  document.head.appendChild(style);
}

// ---------------------------------------------------------------------------
// 基础展示组件
// ---------------------------------------------------------------------------
function Card(props) {
  return h('section', { className: 'xx-card' }, props.children);
}

function Pill(props) {
  return h('span', { className: 'xx-pill', 'data-tone': props.tone || undefined }, props.children);
}

function KV(props) {
  return h('div', { className: 'xx-kv' }, h('div', { className: 'xx-k' }, props.label), h('div', { className: 'xx-v' }, props.children));
}

function Banner(props) {
  var cls = 'xx-banner' + (props.ok ? ' xx-ok' : '');
  return h('div', { className: cls, role: props.ok ? 'status' : 'alert' }, props.children);
}

function Spinner(props) {
  return h('span', { className: 'xx-muted' }, props.text || '…');
}

// ---------------------------------------------------------------------------
// 状态面板
// ---------------------------------------------------------------------------
function StatusPanel(props) {
  var s = props.status;
  var t = props.t;
  if (!s) return h(Card, null, h(Spinner, { text: t.loading }));
  var mode = s.mode || {};
  var quota = s.quota || {};
  var audit = s.audit || {};
  var policy = s.policy || {};
  var bridge = s.bridge || {};
  var auditStatus = audit.status || {};
  var modeOk = Boolean(mode.valid);
  var quotaOk = Boolean(quota.valid);
  return h(Card, null,
    h('h3', { className: 'xx-title' }, t.status.title,
      h(Pill, { tone: s.connection ? 'ok' : 'warn' }, s.connection ? t.status.connected : t.status.disconnected)),
    h('div', { className: 'xx-grid' },
      h(KV, { label: t.status.plugin }, (s.plugin && s.plugin.title ? s.plugin.title : '星弦') + ' · ' + (s.plugin && s.plugin.version ? s.plugin.version : '?')),
      h(KV, { label: t.status.mode }, h(Pill, { tone: mode.mode === 'free' ? 'warn' : 'ok' }, mode.mode === 'free' ? t.status.modeFree : t.status.modeSafe)),
      h(KV, { label: t.status.quota }, (quota.profile || 'unlimited')),
      h(KV, { label: t.status.enabledTools }, String(s.settings && s.settings.enabledToolCount != null ? s.settings.enabledToolCount : '?')),
      h(KV, { label: t.status.bridge }, bridge.error ? h(Pill, { tone: 'bad' }, String(bridge.error).slice(0, 60)) : h(Pill, { tone: bridge.moduleAvailable ? 'ok' : 'warn' }, bridge.moduleAvailable ? 'ready' : 'module missing')),
      h(KV, { label: t.status.secureGrants }, policy.secretBackedGrants ? t.common.yes : t.common.no),
      h(KV, { label: t.status.hostPorts }, (policy.hostPorts && policy.hostPorts.length ? policy.hostPorts.join(', ') : '—')),
      h(KV, { label: t.status.auditWrites }, String(auditStatus.writes != null ? auditStatus.writes : '0') + ' / ' + String(auditStatus.failures != null ? auditStatus.failures : '0')),
      h(KV, { label: t.status.browser }, (s.settings && s.settings.browserEnabled ? (s.settings.browserHeadless ? 'CDP headless' : 'CDP visible') : 'disabled')),
      h(KV, { label: t.status.desktop }, (s.settings && s.settings.desktopEnabled ? 'worker' : 'disabled')),
      h(KV, { label: t.status.dataRoot }, h('span', { className: 'xx-mono' }, s.dataRoot || '—'))
    ),
    mode.warning ? h('div', { className: 'xx-muted', style: { marginTop: '8px' } }, '⚠ ' + mode.warning) : null,
    quota.warning ? h('div', { className: 'xx-muted', style: { marginTop: '4px' } }, '⚠ ' + quota.warning) : null,
    s.lastUpdatedAt ? h('div', { className: 'xx-muted', style: { marginTop: '8px' } }, t.status.lastUpdated + ' ' + new Date(s.lastUpdatedAt).toLocaleString()) : null
  );
}

// ---------------------------------------------------------------------------
// 安全模式与配额面板
// ---------------------------------------------------------------------------
function SafetyPanel(props) {
  var s = props.status;
  var t = props.t;
  var [busy, setBusy] = useState('');
  var [message, setMessage] = useState(null);
  var selectedQuota = props.selectedQuota;
  var setSelectedQuota = props.setSelectedQuota;

  var doMode = function (nextMode) {
    if (nextMode === 'free') {
      try { if (typeof window !== 'undefined' && typeof window.confirm === 'function' && !window.confirm(t.safety.confirmFree)) return; } catch (e) { /* ignore */ }
    }
    setBusy('mode');
    setMessage(null);
    jsonFetch('/mode', { method: 'POST', body: { mode: nextMode, confirm: true } }).then(function (data) {
      if (data && data.ok) {
        setMessage({ ok: true, text: t.safety.modeChanged + ' → ' + data.mode });
        props.onRefresh();
      } else {
        setMessage({ ok: false, text: t.safety.actionFailed + ': ' + (data && (data.message || data.error) || 'unknown') });
      }
    }).catch(function (err) {
      setMessage({ ok: false, text: t.safety.actionFailed + ': ' + (err && err.message || err) });
    }).finally(function () { setBusy(''); });
  };

  var doQuota = function () {
    var profile = selectedQuota;
    if (!profile) return;
    try { if (typeof window !== 'undefined' && typeof window.confirm === 'function' && !window.confirm(t.safety.confirmQuota)) return; } catch (e) { /* ignore */ }
    setBusy('quota');
    setMessage(null);
    jsonFetch('/quota', { method: 'POST', body: { profile: profile, confirm: true } }).then(function (data) {
      if (data && data.ok) {
        setMessage({ ok: true, text: t.safety.quotaChanged + ' → ' + data.profile });
        props.onRefresh();
      } else {
        setMessage({ ok: false, text: t.safety.actionFailed + ': ' + (data && (data.message || data.error) || 'unknown') });
      }
    }).catch(function (err) {
      setMessage({ ok: false, text: t.safety.actionFailed + ': ' + (err && err.message || err) });
    }).finally(function () { setBusy(''); });
  };

  var doResume = function () {
    try { if (typeof window !== 'undefined' && typeof window.confirm === 'function' && !window.confirm(t.safety.confirmResume)) return; } catch (e) { /* ignore */ }
    setBusy('resume');
    setMessage(null);
    jsonFetch('/resume', { method: 'POST', body: { confirm: true } }).then(function (data) {
      if (data && data.ok) {
        setMessage({ ok: true, text: t.safety.resumed });
        props.onRefresh();
      } else {
        setMessage({ ok: false, text: t.safety.actionFailed + ': ' + (data && (data.message || data.error) || 'unknown') });
      }
    }).catch(function (err) {
      setMessage({ ok: false, text: t.safety.actionFailed + ': ' + (err && err.message || err) });
    }).finally(function () { setBusy(''); });
  };

  if (!s) return h(Card, null, h(Spinner, { text: t.loading }));
  var mode = (s.mode && s.mode.mode) || 'safe';
  var quota = (s.quota && s.quota.profile) || 'unlimited';
  var profiles = (s.quota && s.quota.profiles) || META.quotaProfiles || [];
  var profileKeys = ['standard', 'relaxed', 'unlimited'];
  return h(Card, null,
    h('h3', { className: 'xx-title' }, t.safety.title),
    h('p', { className: 'xx-sub' }, t.safety.hintMode),
    h('div', { className: 'xx-row', style: { marginBottom: '8px' } },
      h('strong', null, t.safety.currentMode),
      h(Pill, { tone: mode === 'free' ? 'warn' : 'ok' }, mode === 'free' ? t.status.modeFree : t.status.modeSafe)
    ),
    h('p', { className: 'xx-muted', style: { margin: '0 0 8px' } }, mode === 'free' ? t.safety.freeDesc : t.safety.safeDesc),
    h('div', { className: 'xx-row' },
      h('button', { className: 'xx-btn', 'data-kind': mode === 'safe' ? 'primary' : undefined, disabled: busy !== '' || mode === 'safe', onClick: function () { doMode('safe'); } }, t.safety.setSafe),
      h('button', { className: 'xx-btn', 'data-kind': mode === 'free' ? 'primary' : undefined, disabled: busy !== '' || mode === 'free', onClick: function () { doMode('free'); } }, t.safety.setFree)
    ),
    h('hr', { style: { border: 0, borderTop: '1px solid rgba(128,128,128,.2)', margin: '14px 0' } }),
    h('p', { className: 'xx-sub' }, t.safety.hintQuota),
    h('div', { className: 'xx-row', style: { marginBottom: '8px' } },
      h('strong', null, t.safety.currentQuota),
      h(Pill, { tone: 'ok' }, quota)
    ),
    h('div', { className: 'xx-grid' },
      profileKeys.map(function (key) {
        var info = (t.safety.profiles && t.safety.profiles[key]) || { label: key, desc: '' };
        return h('div', {
          key: key,
          className: 'xx-profile',
          'data-active': selectedQuota === key ? '1' : '0',
          role: 'button',
          tabIndex: 0,
          onClick: function () { setSelectedQuota(key); },
          onKeyDown: function (ev) { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); setSelectedQuota(key); } },
        },
          h('strong', null, info.label),
          h('span', { className: 'xx-muted' }, info.desc)
        );
      })
    ),
    h('div', { className: 'xx-row', style: { marginTop: '10px' } },
      h('button', { className: 'xx-btn', 'data-kind': 'primary', disabled: busy !== '' || !selectedQuota || selectedQuota === quota, onClick: doQuota }, busy === 'quota' ? t.refreshing : t.safety.changeQuota),
      h('button', { className: 'xx-btn', disabled: busy !== '', onClick: doResume }, busy === 'resume' ? t.refreshing : t.safety.resumeSoftPause)
    ),
    message ? h('div', { style: { marginTop: '10px' } }, h(Banner, { ok: message.ok }, message.text)) : null
  );
}

// ---------------------------------------------------------------------------
// 工具列表
// ---------------------------------------------------------------------------
function ToolsPanel(props) {
  var s = props.status;
  var t = props.t;
  var [query, setQuery] = useState('');
  var [group, setGroup] = useState('all');
  var defs = META.toolDefs || [];
  var enabledList = (s && s.settings && Array.isArray(s.settings.enabledTools)) ? s.settings.enabledTools : null;
  var enabledSet = useMemo(function () {
    var set = {};
    (enabledList || META.allToolNames || []).forEach(function (n) { set[n] = true; });
    return set;
  }, [enabledList]);
  var filtered = useMemo(function () {
    var q = query.trim().toLowerCase();
    return defs.filter(function (d) {
      if (group !== 'all' && d.group !== group) return false;
      if (!q) return true;
      return String(d.name).toLowerCase().indexOf(q) >= 0 || String(d.title || '').toLowerCase().indexOf(q) >= 0 || String(d.summary || '').toLowerCase().indexOf(q) >= 0;
    });
  }, [query, group, defs]);
  var groups = useMemo(function () {
    var seen = {};
    var out = [];
    defs.forEach(function (d) { if (!seen[d.group]) { seen[d.group] = true; out.push(d.group); } });
    return out;
  }, [defs]);
  var enabledCount = enabledList ? enabledList.length : (s && s.settings ? s.settings.enabledToolCount : 0);
  return h(Card, null,
    h('h3', { className: 'xx-title' }, t.tools.title),
    h('p', { className: 'xx-sub' }, fmt(t.tools.countLabel, { total: defs.length, enabled: enabledCount })),
    h('div', { className: 'xx-row', style: { marginBottom: '8px' } },
      h('input', {
        type: 'text',
        placeholder: t.tools.searchPlaceholder,
        value: query,
        onChange: function (ev) { setQuery(ev.target.value); },
        style: { minWidth: '220px', border: '1px solid rgba(128,128,128,.35)', borderRadius: '7px', padding: '5px 8px', background: 'transparent', color: 'inherit', fontSize: '12.5px' },
      }),
      h('select', {
        value: group,
        onChange: function (ev) { setGroup(ev.target.value); },
        style: { border: '1px solid rgba(128,128,128,.35)', borderRadius: '7px', padding: '5px 8px', background: 'transparent', color: 'inherit', fontSize: '12.5px' },
      }, h('option', { value: 'all' }, t.audit.filterAll),
        groups.map(function (g) {
          var label = (t.tools.groupLabels && t.tools.groupLabels[g]) || g;
          return h('option', { key: g, value: g }, label);
        }))
    ),
    h('div', { style: { maxHeight: '360px', overflow: 'auto' } },
      h('table', { className: 'xx-tools-table' },
        h('thead', null, h('tr', null,
          h('th', null, t.tools.group),
          h('th', null, 'name'),
          h('th', null, 'title'),
          h('th', null, t.tools.enabled),
          h('th', null, 'flags')
        )),
        h('tbody', null,
          filtered.map(function (d) {
            var groupLabel = (t.tools.groupLabels && t.tools.groupLabels[d.group]) || d.group;
            return h('tr', { key: d.name },
              h('td', null, groupLabel),
              h('td', { className: 'xx-mono' }, d.name),
              h('td', null, d.title || '—'),
              h('td', null, enabledSet[d.name] ? h(Pill, { tone: 'ok' }, t.tools.enabled) : h(Pill, { tone: 'warn' }, t.tools.disabled)),
              h('td', null,
                d.lite ? h(Pill, null, t.tools.lite) : null,
                ' ',
                d.readOnly ? h(Pill, { tone: 'ok' }, t.tools.readOnly) : h(Pill, { tone: 'warn' }, t.tools.sideEffect)
              )
            );
          })
        )
      ),
      filtered.length === 0 ? h('div', { className: 'xx-muted', style: { padding: '10px' } }, '—') : null
    )
  );
}

// ---------------------------------------------------------------------------
// 设置表单
// ---------------------------------------------------------------------------
function fieldLabel(t, key, fallback) {
  return (t.settings.fieldLabels && t.settings.fieldLabels[key]) || fallback || key;
}

function choiceLabel(t, value) {
  var map = t.settings.choiceLabels || {};
  if (value === 'custom' && map.custom && map.customApp) return map.customApp;
  return map[value] || value;
}

function clonePlain(obj) {
  var out = {};
  Object.keys(obj || {}).forEach(function (k) { out[k] = obj[k]; });
  return out;
}

function SettingsPanel(props) {
  var s = props.status;
  var t = props.t;
  var [serverSettings, setServerSettings] = useState(null);
  var [draft, setDraft] = useState(null);
  var [busy, setBusy] = useState(false);
  var [message, setMessage] = useState(null);
  var meta = META.settingsFields || [];
  var schema = META.settingsSchema || {};

  useEffect(function () {
    var alive = true;
    jsonFetch('/settings').then(function (data) {
      if (!alive) return;
      if (data && data.ok && data.settings) {
        setServerSettings(data.settings);
        setDraft(clonePlain(data.settings));
      } else if (s && s.settings) {
        setServerSettings(s.settings);
        setDraft(clonePlain(s.settings));
      }
    }).catch(function () {
      if (alive && s && s.settings) { setServerSettings(s.settings); setDraft(clonePlain(s.settings)); }
    });
    return function () { alive = false; };
  }, [s && s.lastUpdatedAt]);

  var updateField = function (key, value) {
    setDraft(function (prev) { var next = clonePlain(prev || {}); next[key] = value; return next; });
  };

  var save = function () {
    if (!draft) return;
    setBusy(true);
    setMessage(null);
    var patch = {};
    Object.keys(schema).forEach(function (key) {
      if (key === 'quotaProfile') return;
      if (serverSettings && JSON.stringify(draft[key]) !== JSON.stringify(serverSettings[key])) patch[key] = draft[key];
    });
    if (Object.keys(patch).length === 0) {
      setMessage({ ok: true, text: t.settings.saved });
      setBusy(false);
      return;
    }
    jsonFetch('/settings', { method: 'POST', body: { patch: patch, confirm: true } }).then(function (data) {
      if (data && data.ok) {
        setMessage({ ok: true, text: t.settings.saved });
        props.onRefresh();
      } else {
        setMessage({ ok: false, text: t.settings.saveFailed + ': ' + (data && (data.message || data.error) || 'unknown') });
      }
    }).catch(function (err) {
      setMessage({ ok: false, text: t.settings.saveFailed + ': ' + (err && err.message || err) });
    }).finally(function () { setBusy(false); });
  };

  var reset = function () {
    try { if (typeof window !== 'undefined' && typeof window.confirm === 'function' && !window.confirm(t.settings.confirmReset)) return; } catch (e) { /* ignore */ }
    var patch = {};
    Object.keys(schema).forEach(function (key) {
      if (key === 'quotaProfile') return;
      patch[key] = schema[key].default;
    });
    setBusy(true);
    jsonFetch('/settings', { method: 'POST', body: { patch: patch, confirm: true } }).then(function (data) {
      if (data && data.ok) {
        setServerSettings(data.settings);
        setDraft(clonePlain(data.settings));
        setMessage({ ok: true, text: t.settings.saved });
        props.onRefresh();
      } else {
        setMessage({ ok: false, text: t.settings.saveFailed });
      }
    }).catch(function (err) {
      setMessage({ ok: false, text: t.settings.saveFailed + ': ' + (err && err.message || err) });
    }).finally(function () { setBusy(false); });
  };

  if (!draft) return h(Card, null, h('h3', { className: 'xx-title' }, t.settings.title), h(Spinner, { text: t.loading }));
  return h(Card, null,
    h('h3', { className: 'xx-title' }, t.settings.title),
    h('p', { className: 'xx-sub' }, t.settings.hint),
    meta.map(function (field) {
      var key = field.key;
      var label = fieldLabel(t, key, key);
      var value = draft[key];
      if (field.key === 'quotaProfile') {
        return h('div', { className: 'xx-field', key: key },
          h('label', null, label),
          h('div', { className: 'xx-muted' }, t.settings.quotaLiveHint + '（' + String(value || '') + '）')
        );
      }
      if (field.type === 'boolean') {
        return h('div', { className: 'xx-field', key: key },
          h('label', { className: 'xx-check' },
            h('input', { type: 'checkbox', checked: Boolean(value), onChange: function (ev) { updateField(key, ev.target.checked); } }),
            label
          )
        );
      }
      if (field.type === 'enum') {
        var choices = field.choices || (META.choices && META.choices[key]) || [];
        return h('div', { className: 'xx-field', key: key },
          h('label', null, label),
          h('select', { value: value, onChange: function (ev) { updateField(key, ev.target.value); } },
            choices.map(function (c) { return h('option', { key: c, value: c }, choiceLabel(t, c)); })
          )
        );
      }
      if (field.type === 'integer') {
        return h('div', { className: 'xx-field', key: key },
          h('label', null, label + (field.min != null ? ' (' + field.min + '–' + field.max + ')' : '')),
          h('input', {
            type: 'number', min: field.min, max: field.max, step: 1, value: value != null ? value : '',
            onChange: function (ev) { var n = Number(ev.target.value); updateField(key, Number.isFinite(n) ? Math.round(n) : ev.target.value); }
          })
        );
      }
      if (field.type === 'domains') {
        var textValue = Array.isArray(value) ? value.join('\n') : '';
        return h('div', { className: 'xx-field', key: key },
          h('label', null, label),
          h('textarea', {
            value: textValue, placeholder: t.settings.whitelistPlaceholder,
            onChange: function (ev) { updateField(key, String(ev.target.value).split(/\r?\n/).map(function (x) { return x.trim(); }).filter(Boolean)); }
          })
        );
      }
      if (field.type === 'tools') {
        var selected = {};
        (Array.isArray(value) ? value : []).forEach(function (n) { selected[n] = true; });
        var toggleTool = function (name, on) {
          var set = {};
          Object.keys(selected).forEach(function (n) { if (selected[n]) set[n] = true; });
          if (on) set[name] = true; else delete set[name];
          var list = (META.allToolNames || []).filter(function (n) { return set[n]; });
          updateField(key, list);
        };
        return h('div', { className: 'xx-field', key: key },
          h('label', null, label + '（' + (Array.isArray(value) ? value.length : 0) + '）'),
          h('div', { className: 'xx-muted' }, t.settings.unsupportedField + ' · ' + t.settings.readOnlyHere),
          h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '6px 12px', marginTop: '4px' } },
            (META.allToolNames || []).map(function (name) {
              return h('label', { key: name, className: 'xx-check' },
                h('input', { type: 'checkbox', checked: Boolean(selected[name]), onChange: function (ev) { toggleTool(name, ev.target.checked); } }),
                h('span', { className: 'xx-mono' }, name)
              );
            })
          )
        );
      }
      // text
      return h('div', { className: 'xx-field', key: key },
        h('label', null, label + (field.maxLength ? ' (≤' + field.maxLength + ')' : '')),
        h('input', { type: 'text', value: value != null ? String(value) : '', maxLength: field.maxLength || undefined, onChange: function (ev) { updateField(key, ev.target.value); } })
      );
    }),
    h('div', { className: 'xx-row', style: { marginTop: '10px' } },
      h('button', { className: 'xx-btn', 'data-kind': 'primary', disabled: busy, onClick: save }, busy ? t.settings.saving : t.settings.save),
      h('button', { className: 'xx-btn', disabled: busy, onClick: reset }, t.settings.reset)
    ),
    message ? h('div', { style: { marginTop: '10px' } }, h(Banner, { ok: message.ok }, message.text)) : null
  );
}

// ---------------------------------------------------------------------------
// 审计面板
// ---------------------------------------------------------------------------
function AuditPanel(props) {
  var t = props.t;
  var [records, setRecords] = useState(null);
  var [error, setError] = useState(null);
  var [kind, setKind] = useState('');
  var load = useCallback(function () {
    var qs = '?limit=100' + (kind ? '&kind=' + encodeURIComponent(kind) : '');
    jsonFetch('/audit' + qs).then(function (data) {
      if (data && data.ok) { setRecords(data.records || []); setError(null); }
      else { setError((data && (data.message || data.error)) || 'failed'); }
    }).catch(function (err) { setError(String(err && err.message || err)); });
  }, [kind]);
  useEffect(function () { load(); }, [load]);
  return h(Card, null,
    h('h3', { className: 'xx-title' }, t.audit.title,
      h('span', { className: 'xx-row' },
        h('select', {
          value: kind, onChange: function (ev) { setKind(ev.target.value); },
          style: { border: '1px solid rgba(128,128,128,.35)', borderRadius: '7px', padding: '3px 6px', background: 'transparent', color: 'inherit', fontSize: '12px' }
        },
          h('option', { value: '' }, t.audit.filterAll),
          ['tool', 'soft_limit', 'approval', 'deny', 'mode', 'quota', 'event'].map(function (k) { return h('option', { key: k, value: k }, k); })
        ),
        h('button', { className: 'xx-btn', onClick: load }, t.refresh)
      )
    ),
    h('p', { className: 'xx-sub' }, t.audit.hint),
    error ? h(Banner, { ok: false }, error) : null,
    records === null ? h(Spinner, { text: t.loading }) :
      records.length === 0 ? h('div', { className: 'xx-muted' }, t.audit.empty) :
        h('div', { style: { maxHeight: '360px', overflow: 'auto' } },
          h('table', { className: 'xx-audit' },
            h('thead', null, h('tr', null,
              h('th', null, t.audit.time), h('th', null, t.audit.kind), h('th', null, t.audit.tool),
              h('th', null, t.audit.ok), h('th', null, t.audit.duration), h('th', null, t.audit.error)
            )),
            h('tbody', null, records.map(function (r, idx) {
              var ts = r.ts ? new Date(r.ts).toLocaleTimeString() : '—';
              var ok = r.ok;
              return h('tr', { key: String(r.seq || idx) + ':' + String(r.ts || idx) },
                h('td', { className: 'xx-mono' }, ts),
                h('td', null, String(r.kind || '—')),
                h('td', { className: 'xx-mono' }, String(r.tool || '—')),
                h('td', null, ok === undefined ? '—' : (ok ? t.audit.success : t.audit.failed)),
                h('td', null, r.durationMs != null ? Math.round(r.durationMs) + ' ms' : '—'),
                h('td', { className: 'xx-err' }, String(r.error || r.code || r.reason || '—').slice(0, 160))
              );
            }))
          )
        )
  );
}

// ---------------------------------------------------------------------------
// 诊断面板
// ---------------------------------------------------------------------------
function DiagnosticsPanel(props) {
  var t = props.t;
  var [diag, setDiag] = useState(null);
  var [error, setError] = useState(null);
  var [copied, setCopied] = useState(false);
  var [extra, setExtra] = useState(null);
  var [extraBusy, setExtraBusy] = useState('');
  var load = useCallback(function () {
    jsonFetch('/diagnostics').then(function (data) {
      if (data && data.ok) { setDiag(data.diagnostics || data); setError(null); }
      else setError((data && (data.message || data.error)) || 'failed');
    }).catch(function (err) { setError(String(err && err.message || err)); });
  }, []);
  useEffect(function () { load(); }, [load]);
  var runExtra = function (kind) {
    setExtraBusy(kind);
    setExtra(null);
    var p = kind === 'vision' ? jsonFetch('/vision-check', { method: 'POST' })
      : kind === 'browser' ? jsonFetch('/browser-check')
      : kind === 'report' ? jsonFetch('/problem-report')
      : kind === 'update' ? jsonFetch('/update-check', { method: 'POST', body: { force: true, confirm: true } })
      : jsonFetch('/host-compat');
    p.then(function (data) { setExtra({ kind: kind, data: data }); }).catch(function (err) { setExtra({ kind: kind, error: String(err && err.message || err) }); }).finally(function () { setExtraBusy(''); });
  };

  var copy = function () {
    var text = JSON.stringify(diag || {}, null, 2);
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(function () { setCopied(true); setTimeout(function () { setCopied(false); }, 1500); });
      }
    } catch (e) { /* ignore */ }
  };

  return h(Card, null,
    h('h3', { className: 'xx-title' }, t.diagnostics.title,
      h('span', { className: 'xx-row' },
        h('button', { className: 'xx-btn', onClick: copy, disabled: !diag }, copied ? t.diagnostics.copied : t.diagnostics.copy),
        h('button', { className: 'xx-btn', onClick: load }, t.refresh)
      )
    ),
    h('p', { className: 'xx-sub' }, t.diagnostics.hint),
    h('div', { className: 'xx-row', style: { marginBottom: '10px', flexWrap: 'wrap' } },
      h('button', { className: 'xx-btn', disabled: extraBusy !== '', onClick: function () { runExtra('vision'); } }, extraBusy === 'vision' ? '…' : (t.diagnostics.vision || '视觉检查')),
      h('button', { className: 'xx-btn', disabled: extraBusy !== '', onClick: function () { runExtra('browser'); } }, extraBusy === 'browser' ? '…' : (t.diagnostics.browser || '浏览器检查')),
      h('button', { className: 'xx-btn', disabled: extraBusy !== '', onClick: function () { runExtra('update'); } }, extraBusy === 'update' ? '…' : (t.diagnostics.update || '检查更新')),
      h('button', { className: 'xx-btn', disabled: extraBusy !== '', onClick: function () { runExtra('report'); } }, extraBusy === 'report' ? '…' : (t.diagnostics.report || '问题报告')),
      h('button', { className: 'xx-btn', disabled: extraBusy !== '', onClick: function () { runExtra('compat'); } }, extraBusy === 'compat' ? '…' : (t.diagnostics.compat || '宿主兼容'))
    ),
    error ? h(Banner, { ok: false }, error) : null,
    extra ? h(Card, null,
      h('h4', { className: 'xx-title' }, String(extra.kind)),
      extra.error ? h(Banner, { ok: false }, extra.error) : h('pre', { className: 'xx-pre xx-mono' }, JSON.stringify(extra.data, null, 2))
    ) : null,
    diag ? h('pre', { className: 'xx-pre xx-mono' }, JSON.stringify(diag, null, 2)) : h(Spinner, { text: t.loading })
  );
}

// ---------------------------------------------------------------------------
// 主页面
// ---------------------------------------------------------------------------
function SummaryCard(props) {
  var t = getStrings(pickLocale());
  return h('span', { 'data-xx-summary': true },
    t.pluginDescription + ' ',
    h('span', { style: { color: 'var(--dsw-alias-label-link,#71a7ff)' } }, t.openSettings)
  );
}

// 插件页条目：DSH 的 plugins.item 会分别用 view='summary' 和 view='page' 渲染；
// 之前星弦忽略 view 总是返回完整六页签面板，既和其他插件不一样，点开还会出现两份面板。
function MainPage(props) {
  var view = props && props.view;
  if (view === 'summary') return h(SummaryCard, props);
  return h(FullPage, props);
}

// 左侧栏底部模式按钮：显示星弦当前模式，点击切换 safe/free。
function SidebarModeButton(props) {
  var t = getStrings(pickLocale());
  var [mode, setMode] = useState(null);
  var [busy, setBusy] = useState(false);
  useEffect(function () {
    var alive = true;
    jsonFetch('/status').then(function (data) {
      if (!alive) return;
      if (data && data.ok && data.mode) setMode(data.mode.mode === 'free' ? 'free' : 'safe');
    }).catch(function () { /* ignore */ });
    return function () { alive = false; };
  }, []);
  var toggle = function () {
    if (busy) return;
    var next = mode === 'free' ? 'safe' : 'free';
    if (next === 'free') {
      try { if (typeof window !== 'undefined' && typeof window.confirm === 'function' && !window.confirm(t.safety.confirmFree)) return; } catch (e) { /* ignore */ }
    }
    setBusy(true);
    jsonFetch('/mode', { method: 'POST', body: { mode: next, confirm: true } }).then(function (data) {
      if (data && data.ok) setMode(data.mode === 'free' ? 'free' : 'safe');
    }).catch(function () { /* ignore */ }).finally(function () { setBusy(false); });
  };
  var modeText = mode === 'free' ? t.sidebar.free : t.sidebar.safe;
  var wide = !props || props.wide !== false;
  return h('button', {
    type: 'button', className: 'xx-side-mode', disabled: busy, onClick: toggle,
    title: t.sidebar.switchHint, 'aria-label': t.sidebar.label + ' · ' + modeText,
    style: {
      display: 'inline-flex', alignItems: 'center', gap: '6px',
      border: '1px solid var(--xx-border,rgba(128,128,128,.35))', background: 'rgba(128,128,128,.08)', color: 'inherit',
      borderRadius: '8px', padding: '4px 8px', cursor: busy ? 'default' : 'pointer', fontSize: '12px', lineHeight: 1.3,
      opacity: busy ? 0.5 : 1, whiteSpace: 'nowrap',
    },
  }, wide ? (t.sidebar.label + ' · ' + modeText) : '星');
}

function FullPage(props) {
  var [localeKey, setLocaleKey] = useState(pickLocale);
  var t = getStrings(localeKey);
  var [status, setStatus] = useState(null);
  var [error, setError] = useState(null);
  var [loading, setLoading] = useState(false);
  var [tab, setTab] = useState('status');
  var [selectedQuota, setSelectedQuota] = useState(null);
  var [updateReady, setUpdateReady] = useState(null);

  var checkUpdate = useCallback(function () {
    jsonFetch('/update-ready').then(function (data) {
      if (data && data.updateAvailable) setUpdateReady(data);
    }).catch(function () { /* ignore */ });
  }, []);
  useEffect(function () { checkUpdate(); }, [checkUpdate]);

  var refresh = useCallback(function () {
    setLoading(true);
    jsonFetch('/status').then(function (data) {
      if (data && data.ok) {
        var stamped = Object.assign({}, data, { lastUpdatedAt: Date.now() });
        setStatus(stamped);
        setError(null);
        setSelectedQuota(function (prev) { return prev || (data.quota && data.quota.profile) || 'unlimited'; });
      } else {
        setError((data && (data.message || data.error)) || t.loadFailed);
      }
    }).catch(function (err) {
      setError(String(err && err.message || err));
    }).finally(function () { setLoading(false); });
  }, [localeKey]);

  useEffect(function () { installStyles(); }, []);
  useEffect(function () { refresh(); }, [refresh]);

  // 尝试从 DSH 客户端上下文读取界面语言；失败不影响默认检测
  var ctx = props && props.__ctx;
  useEffect(function () {
    try {
      if (ctx && ctx.locale) {
        var cur = typeof ctx.locale.current === 'function' ? ctx.locale.current() : (ctx.locale.current || ctx.locale.value);
        if (typeof cur === 'string' && cur) setLocaleKey(/^en/i.test(cur) ? 'en' : 'zh');
      }
    } catch (e) { /* ignore */ }
  }, [ctx]);

  var tabs = [
    ['status', t.tabs.status],
    ['safety', t.tabs.safety],
    ['tools', t.tabs.tools],
    ['settings', t.tabs.settings],
    ['audit', t.tabs.audit],
    ['diagnostics', t.tabs.diagnostics],
  ];

  return h('div', { className: 'xx-root' },
    h('div', { className: 'xx-row', style: { justifyContent: 'space-between' } },
      h('div', null,
        h('strong', { style: { fontSize: '16px' } }, t.pluginName),
        h('span', { className: 'xx-muted', style: { marginLeft: '8px' } }, t.pluginSubtitle)
      ),
      h('button', { className: 'xx-btn', disabled: loading, onClick: refresh }, loading ? t.refreshing : t.refresh)
    ),
    error ? h(Banner, { ok: false }, t.loadFailed + ': ' + error) : null,
    updateReady ? h(Banner, { ok: true }, (t.status.updateAvailable || '发现新版本') + ': ' + updateReady.latestVersion + (updateReady.hint ? ' — ' + updateReady.hint : '')) : null,
    h('div', { className: 'xx-tabs', role: 'tablist' },
      tabs.map(function (pair) {
        return h('button', {
          key: pair[0], className: 'xx-tab', role: 'tab', 'data-active': tab === pair[0] ? '1' : '0',
          'aria-selected': tab === pair[0] ? 'true' : 'false',
          onClick: function () { setTab(pair[0]); },
        }, pair[1]);
      })
    ),
    tab === 'status' ? h(StatusPanel, { status: status, t: t }) : null,
    tab === 'safety' ? h(SafetyPanel, { status: status, t: t, onRefresh: refresh, selectedQuota: selectedQuota, setSelectedQuota: setSelectedQuota }) : null,
    tab === 'tools' ? h(ToolsPanel, { status: status, t: t }) : null,
    tab === 'settings' ? h(SettingsPanel, { status: status, t: t, onRefresh: refresh }) : null,
    tab === 'audit' ? h(AuditPanel, { t: t }) : null,
    tab === 'diagnostics' ? h(DiagnosticsPanel, { t: t }) : null,
    h('div', { className: 'xx-footer' },
      h('span', { className: 'xx-muted' }, '星弦 · dsh-xingxian ' + (META.version || '')),
      h('span', { className: 'xx-muted' }, status && status.lastUpdatedAt ? (t.status.lastUpdated + ' ' + new Date(status.lastUpdatedAt).toLocaleTimeString()) : '')
    )
  );
}

// ---------------------------------------------------------------------------
// DSH 入口
// ---------------------------------------------------------------------------
function apply(ctx) {
  try { installStyles(); } catch (e) { /* ignore */ }
  var makeInjected = function () { return { __ctx: ctx }; };
  try {
    if (ctx && ctx.slots && typeof ctx.slots.inject === 'function') {
      ctx.slots.inject('settings.section', function () {
        return ctx.slots.register({
          name: 'settings.section', id: 'xingxian', order: 16,
          label: function () { return getStrings().nav; },
          locale: 'xingxian.settings', inject: makeInjected,
        }, MainPage);
      });
      ctx.slots.inject('plugins.item', function () {
        return ctx.slots.register({
          name: 'plugins.item', id: 'xingxian', order: 30,
          label: function () { return getStrings().nav; },
          locale: 'xingxian.settings', inject: makeInjected,
        }, MainPage);
      });
      ctx.slots.inject('sidebar.footer.action', function () {
        return ctx.slots.register({
          name: 'sidebar.footer.action', id: 'xingxian-mode', order: 11,
          label: function () { return getStrings().nav; },
        }, SidebarModeButton);
      });
    }
  } catch (e) {
    try { ctx && ctx.logger && ctx.logger.warn && ctx.logger.warn('dsh-xingxian client: slot registration skipped: ' + (e && e.message || e)); } catch (e2) { /* ignore */ }
  }
}

function inject() {
  try {
    if (typeof window !== 'undefined' && typeof navigator !== 'undefined' && navigator.language) {
      return navigator.language.indexOf('zh') === 0 ? ['locale:zh-CN'] : ['locale:en-US'];
    }
  } catch (e) { /* ignore */ }
  return [];
}

var __xxClientExports = { apply: apply, inject: ['slots', 'locale'] };