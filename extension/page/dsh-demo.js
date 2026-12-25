// 星弦浏览器扩展 · 静态 MV3 页面演示录制与受控回放辅助原语（MAIN world）
// 由 service worker 在用户授权当前标签页后通过 chrome.scripting.executeScript({files}) 注入；
// 原生管道全程不传输任意 JS。核心接口：window.DSH.recordStart / recordStop /
// workflowResolveSelector / InspectInput / InspectClick（附 documentVersion 防 TOCTOU）。
(function () {
  'use strict';
  if (window.DSH && window.DSH.__xingxianWorkflow === true) return;

  var MAX_EVENTS = 2000;
  var state = {
    recording: false,
    events: [],
    token: (Math.random().toString(36).slice(2) + Date.now().toString(36)),
    mutations: 0,
    listenersInstalled: false,
    onEvent: null,
  };

  try {
    if (typeof MutationObserver === 'function' && document.documentElement) {
      var mo = new MutationObserver(function (records) { state.mutations += records.length; });
      mo.observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });
    }
  } catch (e) { /* observer optional */ }

  function post(kind, payload) {
    try {
      window.postMessage({ source: 'xingxian-dsh-demo', kind: String(kind), payload: JSON.stringify(payload || {}) }, '*');
    } catch (e) { /* postMessage may fail on detached window */ }
  }

  function documentVersion() {
    var count = 0;
    try { count = document.getElementsByTagName('*').length; } catch (e) { count = 0; }
    return state.token + ':' + (location.origin || '') + ':' + (location.pathname || '') + ':' + state.mutations + ':' + count;
  }

  function cleanText(value, max) {
    var s = String(value == null ? '' : value).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
    return s.length > max ? s.slice(0, max) + '…' : s;
  }

  function cssEscape(value) {
    var s = String(value == null ? '' : value);
    if (typeof window.CSS !== 'undefined' && typeof window.CSS.escape === 'function') return window.CSS.escape(s);
    return s.replace(/[^a-zA-Z0-9_-]/g, function (ch) { return '\\' + ch; });
  }

  function simpleId(id) { return /^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(id) ? id : null; }

  function selectorFor(el) {
    if (!el || el.nodeType !== 1) return '';
    var doc = el.ownerDocument || document;
    var tag = String(el.tagName || '').toLowerCase();
    var id = el.getAttribute && el.getAttribute('id');
    if (id && simpleId(id)) {
      var byId = '#' + cssEscape(id);
      try { if (doc.querySelectorAll(byId).length === 1) return byId; } catch (e) { /* fall through */ }
    }
    var attrs = ['data-testid', 'data-test-id', 'data-test', 'name', 'aria-label', 'placeholder'];
    for (var i = 0; i < attrs.length; i++) {
      var val = el.getAttribute && el.getAttribute(attrs[i]);
      if (val && String(val).length <= 80) {
        var quoted = String(val).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
        var sel = tag + '[' + attrs[i] + '="' + quoted + '"]';
        try { if (doc.querySelectorAll(sel).length === 1) return sel; } catch (e2) { /* try next */ }
      }
    }
    var parts = [];
    var node = el;
    var depth = 0;
    while (node && node.nodeType === 1 && depth < 6 && node !== document.documentElement) {
      var ntag = String(node.tagName || '').toLowerCase();
      var nid = node.getAttribute && node.getAttribute('id');
      if (nid && simpleId(nid)) { parts.unshift('#' + cssEscape(nid)); break; }
      var sib = node;
      var index = 1;
      var total = 1;
      var parent = node.parentElement;
      if (parent) {
        var children = parent.children || [];
        for (var c = 0; c < children.length; c++) {
          if (children[c] === node) index = total + 1;
          if (String(children[c].tagName || '').toLowerCase() === ntag) total++;
        }
      }
      parts.unshift(ntag + ':nth-of-type(' + index + ')');
      node = parent;
      depth++;
    }
    return parts.join(' > ').slice(0, 500);
  }

  var SENSITIVE_RE = /(pass(word)?|passwd|pwd|secret|token|api[_-]?key|otp|one[-_ ]?time|verification|verify[-_ ]?code|security[-_ ]?code|cvv|cvc|cc[-_ ]?(num|number|name|exp|type)|card[-_ ]?number|credit[-_ ]?card|iban|ssn|密码|口令|验证码|校验码|银行卡|信用卡|身份证)/i;

  function isSensitiveMeta(meta) {
    if (meta.inputType === 'password' || meta.inputType === 'email' || meta.inputType === 'tel') return true;
    var joined = [meta.name, meta.id, meta.autocomplete, meta.label, meta.placeholder, meta.ariaLabel].filter(Boolean).join(' ');
    return SENSITIVE_RE.test(joined);
  }

  function labelText(el) {
    var text = '';
    try {
      if (el.getAttribute && el.getAttribute('aria-label')) text = el.getAttribute('aria-label');
      if (!text && el.labels && el.labels.length > 0) text = el.labels[0].innerText || el.labels[0].textContent || '';
      if (!text && el.closest) {
        var wrap = el.closest('label');
        if (wrap) text = wrap.innerText || wrap.textContent || '';
      }
      if (!text) text = el.innerText || el.textContent || '';
    } catch (e) { text = ''; }
    return cleanText(text, 80);
  }

  function formMeta(el) {
    var meta = {
      tag: String(el.tagName || '').toLowerCase(),
      inputType: String((el.getAttribute && el.getAttribute('type')) || el.type || el.tagName || '').toLowerCase(),
      name: el.getAttribute ? (el.getAttribute('name') || '') : '',
      id: el.getAttribute ? (el.getAttribute('id') || '') : '',
      autocomplete: el.getAttribute ? (el.getAttribute('autocomplete') || '') : '',
      placeholder: el.getAttribute ? (el.getAttribute('placeholder') || '') : '',
      ariaLabel: el.getAttribute ? (el.getAttribute('aria-label') || '') : '',
      label: labelText(el),
      valueLength: 0,
    };
    try { meta.valueLength = typeof el.value === 'string' ? el.value.length : 0; } catch (e) { meta.valueLength = 0; }
    meta.sensitive = isSensitiveMeta(meta);
    return meta;
  }

  function rectOf(el) {
    try {
      var r = el.getBoundingClientRect();
      return {
        x: Math.round(r.left + (window.scrollX || 0)),
        y: Math.round(r.top + (window.scrollY || 0)),
        viewportX: Math.round(r.left),
        viewportY: Math.round(r.top),
        width: Math.round(r.width),
        height: Math.round(r.height),
      };
    } catch (e) { return { x: 0, y: 0, viewportX: 0, viewportY: 0, width: 0, height: 0 }; }
  }

  function isConnected(el) {
    try { return Boolean(el && el.isConnected !== false && document.documentElement.contains(el)); } catch (e) { return false; }
  }

  function recordFromEvent(ev) {
    if (!state.recording) return;
    var target = ev.target && ev.target.nodeType === 1 ? ev.target : null;
    if (!target) return;
    var type = ev.type;
    var el = target;
    if (type === 'click') {
      try { el = target.closest('a,button,input,select,textarea,label,[role="button"],[role="link"],[role="checkbox"],[role="menuitem"]') || target; } catch (e) { el = target; }
    }
    var selector = selectorFor(el);
    if (!selector) return;
    var item = { type: type, selector: selector, tag: String(el.tagName || '').toLowerCase(), documentVersion: documentVersion(), url: location.href };
    if (type === 'click') {
      item.textPreview = labelText(el);
      var href = el.getAttribute ? el.getAttribute('href') : null;
      item.hrefSameOrigin = Boolean(href && href !== '#' && href.indexOf('javascript:') !== 0 && href.indexOf('http') !== 0);
    } else if (type === 'input' || type === 'change' || type === 'select') {
      item.type = type === 'change' && String(el.tagName || '').toUpperCase() === 'SELECT' ? 'select' : type;
      var meta = formMeta(el);
      item.tag = meta.tag;
      item.inputType = meta.inputType;
      item.name = meta.name;
      item.id = meta.id;
      item.autocomplete = meta.autocomplete;
      item.placeholder = meta.placeholder;
      item.ariaLabel = meta.ariaLabel;
      item.label = meta.label;
      item.valueLength = meta.valueLength;
      item.sensitive = meta.sensitive;
      // 绝不上传原始输入值；只上报长度与敏感标记。
    } else if (type === 'submit') {
      item.textPreview = labelText(el);
    } else if (type === 'key') {
      if (ev.key !== 'Enter' && ev.key !== 'Tab') return;
      item.key = ev.key;
    } else if (type === 'navigate') {
      item.url = location.href;
    }
    if (state.events.length >= MAX_EVENTS) return;
    state.events.push(item);
    post('event', item);
  }

  function installListeners() {
    if (state.listenersInstalled) return;
    state.listenersInstalled = true;
    state.onEvent = recordFromEvent;
    document.addEventListener('click', state.onEvent, true);
    document.addEventListener('input', state.onEvent, true);
    document.addEventListener('change', state.onEvent, true);
    document.addEventListener('submit', state.onEvent, true);
    document.addEventListener('keydown', state.onEvent, true);
  }

  function removeListeners() {
    if (!state.listenersInstalled) return;
    state.listenersInstalled = false;
    if (state.onEvent) {
      document.removeEventListener('click', state.onEvent, true);
      document.removeEventListener('input', state.onEvent, true);
      document.removeEventListener('change', state.onEvent, true);
      document.removeEventListener('submit', state.onEvent, true);
      document.removeEventListener('keydown', state.onEvent, true);
    }
  }

  function resolveElement(selector, options) {
    var opts = options && typeof options === 'object' ? options : {};
    if (opts.documentVersion && opts.documentVersion !== documentVersion()) {
      return { ok: false, code: 'WORKFLOW_DOCUMENT_CHANGED', message: 'documentVersion mismatch', documentVersion: documentVersion() };
    }
    var list;
    try { list = document.querySelectorAll(String(selector || '')); } catch (e) { return { ok: false, code: 'WORKFLOW_INVALID_SELECTOR', message: 'invalid selector', documentVersion: documentVersion() }; }
    if (!list || list.length === 0) return { ok: false, code: 'WORKFLOW_ELEMENT_NOT_FOUND', message: 'selector matched no element', documentVersion: documentVersion(), matched: 0 };
    var idx = Math.max(0, Math.min(list.length - 1, Number(opts.index || 0) || 0));
    var el = list[idx];
    return { ok: true, el: el, matched: list.length, index: idx, documentVersion: documentVersion() };
  }

  function InspectInput(target, options) {
    var opts = options && typeof options === 'object' ? options : {};
    var el = null;
    var resolved;
    if (typeof target === 'string') {
      resolved = resolveElement(target, opts);
      if (!resolved.ok) return resolved;
      el = resolved.el;
    } else if (target && target.nodeType === 1) {
      if (opts.documentVersion && opts.documentVersion !== documentVersion()) {
        return { ok: false, code: 'WORKFLOW_DOCUMENT_CHANGED', message: 'documentVersion mismatch', documentVersion: documentVersion() };
      }
      el = target;
      resolved = { ok: true, matched: 1, index: 0, documentVersion: documentVersion() };
    } else {
      return { ok: false, code: 'WORKFLOW_ELEMENT_NOT_FOUND', message: 'element or selector required', documentVersion: documentVersion() };
    }
    var meta = formMeta(el);
    var selector = selectorFor(el);
    var editable = false;
    try { editable = Boolean(el.isContentEditable) || ['INPUT', 'TEXTAREA', 'SELECT'].indexOf(String(el.tagName || '').toUpperCase()) >= 0; } catch (e) { editable = false; }
    return {
      ok: true,
      selector: selector,
      tag: meta.tag,
      inputType: meta.inputType,
      sensitive: meta.sensitive,
      manualBarrier: meta.sensitive,
      valueLength: meta.valueLength,
      editable: editable,
      disabled: el.disabled === true,
      rect: rectOf(el),
      documentVersion: resolved.documentVersion,
      matched: resolved.matched,
      elementConnected: isConnected(el),
    };
  }

  function InspectClick(target, options) {
    var opts = options && typeof options === 'object' ? options : {};
    var el = null;
    var resolved;
    if (typeof target === 'string') {
      resolved = resolveElement(target, opts);
      if (!resolved.ok) return resolved;
      el = resolved.el;
    } else if (target && target.nodeType === 1) {
      if (opts.documentVersion && opts.documentVersion !== documentVersion()) {
        return { ok: false, code: 'WORKFLOW_DOCUMENT_CHANGED', message: 'documentVersion mismatch', documentVersion: documentVersion() };
      }
      el = target;
      resolved = { ok: true, matched: 1, index: 0, documentVersion: documentVersion() };
    } else {
      return { ok: false, code: 'WORKFLOW_ELEMENT_NOT_FOUND', message: 'element or selector required', documentVersion: documentVersion() };
    }
    var href = el.getAttribute ? el.getAttribute('href') : null;
    var sameOrigin = false;
    if (href) {
      try { sameOrigin = new URL(href, location.href).origin === location.origin; } catch (e) { sameOrigin = false; }
    }
    return {
      ok: true,
      selector: selectorFor(el),
      tag: String(el.tagName || '').toLowerCase(),
      textPreview: labelText(el),
      disabled: el.disabled === true,
      hrefSameOrigin: sameOrigin && href !== '#',
      rect: rectOf(el),
      documentVersion: resolved.documentVersion,
      matched: resolved.matched,
      elementConnected: isConnected(el),
    };
  }

  function workflowResolveSelector(selector, options) {
    var resolved = resolveElement(selector, options && typeof options === 'object' ? options : {});
    if (!resolved.ok) return resolved;
    var el = resolved.el;
    return {
      ok: true,
      selector: selectorFor(el),
      requestedSelector: String(selector || ''),
      tag: String(el.tagName || '').toLowerCase(),
      textPreview: labelText(el),
      rect: rectOf(el),
      matched: resolved.matched,
      index: resolved.index,
      elementConnected: isConnected(el),
      documentVersion: resolved.documentVersion,
    };
  }

  function workflowScrollIntoView(selector, options) {
    var resolved = resolveElement(selector, options && typeof options === 'object' ? options : {});
    if (!resolved.ok) return resolved;
    var el = resolved.el;
    try { el.scrollIntoView({ block: 'center', inline: 'center' }); } catch (e) { return { ok: false, code: 'WORKFLOW_SCROLL_FAILED', message: 'scrollIntoView failed', documentVersion: documentVersion() }; }
    return { ok: true, selector: selectorFor(el), rect: rectOf(el), documentVersion: documentVersion(), elementConnected: isConnected(el) };
  }

  function workflowSetSelect(selector, value, options) {
    var opts = options && typeof options === 'object' ? options : {};
    var resolved = resolveElement(selector, opts);
    if (!resolved.ok) return resolved;
    var el = resolved.el;
    if (String(el.tagName || '').toUpperCase() !== 'SELECT') {
      return { ok: false, code: 'WORKFLOW_INVALID_TARGET', message: 'element is not a select', documentVersion: documentVersion() };
    }
    var wanted = String(value == null ? '' : value);
    var matched = null;
    try {
      for (var i = 0; i < el.options.length; i++) {
        if (el.options[i].value === wanted || el.options[i].text === wanted) { matched = el.options[i]; break; }
      }
      if (!matched) return { ok: false, code: 'WORKFLOW_OPTION_NOT_FOUND', message: 'select option not found', documentVersion: documentVersion() };
      el.value = matched.value;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    } catch (e) {
      return { ok: false, code: 'WORKFLOW_SELECT_FAILED', message: 'failed to set select option', documentVersion: documentVersion() };
    }
    return { ok: true, selector: selectorFor(el), valueLength: String(matched.value).length, documentVersion: documentVersion(), elementConnected: isConnected(el) };
  }

  function showRecOverlay() {
    try {
      var old = document.getElementById('xx-demo-rec-overlay');
      if (old && old.parentNode) old.parentNode.removeChild(old);
      var el = document.createElement('div');
      el.id = 'xx-demo-rec-overlay';
      el.setAttribute('data-xingxian-rec', '1');
      el.setAttribute('role', 'status');
      el.setAttribute('aria-label', 'xingxian demo recording active');
      el.textContent = '\u25cf REC';
      el.style.cssText = 'position:fixed!important;top:10px!important;right:10px!important;z-index:2147483647!important;display:flex!important;align-items:center!important;gap:6px!important;padding:6px 10px!important;margin:0!important;border:1px solid #ffffff!important;border-radius:4px!important;background:#c62828!important;color:#ffffff!important;font:700 13px/1.2 Arial,sans-serif!important;letter-spacing:0.5px!important;box-shadow:0 2px 8px rgba(0,0,0,0.45)!important;pointer-events:none!important;opacity:1!important;visibility:visible!important;';
      (document.documentElement || document.body).appendChild(el);
      return true;
    } catch (e) { return false; }
  }

  function hideRecOverlay() {
    try {
      var el = document.getElementById('xx-demo-rec-overlay');
      if (el && el.parentNode) el.parentNode.removeChild(el);
    } catch (e) { }
  }

  window.DSH = {
    __xingxianWorkflow: true,
    recordStart: function () {
      if (state.recording) { showRecOverlay(); return { ok: true, alreadyRecording: true, documentVersion: documentVersion() }; }
      state.recording = true;
      state.events = [];
      installListeners();
      var overlay = showRecOverlay();
      var info = { startedAt: Date.now(), documentVersion: documentVersion(), url: location.href, title: document.title || '', overlay: overlay };
      post('record-start', info);
      return { ok: true, started: true, overlay: overlay, documentVersion: info.documentVersion };
    },
    recordStop: function () {
      if (!state.recording) { hideRecOverlay(); return { ok: true, alreadyStopped: true, count: 0, documentVersion: documentVersion() }; }
      state.recording = false;
      hideRecOverlay();
      removeListeners();
      var events = state.events.slice();
      state.events = [];
      var info = { stoppedAt: Date.now(), documentVersion: documentVersion(), url: location.href, events: events };
      post('record-stop', info);
      return { ok: true, stopped: true, count: events.length, documentVersion: info.documentVersion };
    },
    workflowResolveSelector: workflowResolveSelector,
    workflowScrollIntoView: workflowScrollIntoView,
    InspectInput: InspectInput,
    InspectClick: InspectClick,
    workflowSetSelect: workflowSetSelect,
    workflowVersion: documentVersion,
  };
})();