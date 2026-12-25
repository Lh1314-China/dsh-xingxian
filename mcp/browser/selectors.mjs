// 星弦 · 浏览器选择器与页面脚本生成（供 CDP Runtime.evaluate 使用）
// 原则：不信任页面内容；所有插入值用 JSON.stringify 再 base64 传递，脚本内只做 DOM 查询与普通事件分发。

export function cssEscape(value) {
  const text = String(value ?? '');
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const code = text.charCodeAt(i);
    if (code === 0) { out += '\uFFFD'; continue; }
    if ((code >= 0x0001 && code <= 0x001F) || code === 0x007F || (i === 0 && code >= 0x0030 && code <= 0x0039) || (i === 1 && code >= 0x0030 && code <= 0x0039 && text.charCodeAt(0) === 0x002D)) {
      out += `\\${code.toString(16)} `;
      continue;
    }
    if (i === 0 && text.length === 1 && code === 0x002D) { out += '\\-'; continue; }
    if (code >= 0x0080 || code === 0x002D || code === 0x005F || (code >= 0x0030 && code <= 0x0039) || (code >= 0x0041 && code <= 0x005A) || (code >= 0x0061 && code <= 0x007A)) {
      out += ch;
    } else {
      out += `\\${ch}`;
    }
  }
  return out;
}

export function buildSelectorFromParts({ tag, id, name, classes, index }) {
  if (id) return `#${cssEscape(id)}`;
  let sel = tag ? cssEscape(String(tag).toLowerCase()) : '*';
  if (name) sel += `[name="${String(name).replace(/"/g, '\\"')}"]`;
  if (Array.isArray(classes) && classes.length) {
    sel += '.' + classes.filter(Boolean).slice(0, 4).map(cssEscape).join('.');
  }
  if (Number.isInteger(index) && index >= 0) sel += `:nth-of-type(${index + 1})`;
  return sel;
}

export function validateSelector(selector) {
  const sel = String(selector ?? '').trim();
  if (!sel) return { ok: false, reason: 'empty selector' };
  if (sel.length > 1024) return { ok: false, reason: 'selector too long' };
  if (/[\u0000-\u001f]/.test(sel)) return { ok: false, reason: 'selector contains control characters' };
  if (/[<`]/.test(sel) || /javascript:/i.test(sel)) return { ok: false, reason: 'selector contains forbidden characters' };
  if (!/^[a-zA-Z#.*\[:\]_\-0-9()="'\s,>+~^$|\\]+$/.test(sel)) return { ok: false, reason: 'selector contains unexpected characters' };
  return { ok: true, selector: sel };
}

export function jsLiteral(value) {
  return JSON.stringify(value);
}

export function buildHoverScript(node) {
  const literal = jsLiteral(node);
  return `(function(){
    var target = ${literal};
    var el = null;
    if (target.selector) { try { el = document.querySelector(target.selector); } catch (e) { el = null; } }
    if (!el && typeof target.index === 'number') {
      var all = document.querySelectorAll(target.tag || '*');
      el = all[target.index] || null;
    }
    if (!el) return { ok: false, error: 'element not found' };
    try { el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); } catch (e) { try { el.scrollIntoView(); } catch (e2) {} }
    var rect = el.getBoundingClientRect();
    var x = rect.left + rect.width / 2;
    var y = rect.top + rect.height / 2;
    var hit = document.elementFromPoint(x, y);
    var opts = { bubbles: true, cancelable: true, view: window, clientX: x, clientY: y };
    // hover 仅派发移动/进入事件，不触发按压或点击。
    el.dispatchEvent(new MouseEvent('mouseover', opts));
    el.dispatchEvent(new MouseEvent('mouseenter', { bubbles: false, cancelable: true, view: window, clientX: x, clientY: y }));
    el.dispatchEvent(new MouseEvent('mousemove', opts));
    return { ok: true, x: x, y: y, tag: el.tagName, id: el.id || '', text: (el.innerText || el.value || '').slice(0, 200), hitTag: hit ? hit.tagName : null, hovered: true };
  })()`;
}

export function buildClickScript(node) {
  const literal = jsLiteral(node);
  return `(function(){
    var target = ${literal};
    var el = null;
    if (target.selector) { try { el = document.querySelector(target.selector); } catch (e) { el = null; } }
    if (!el && typeof target.index === 'number') {
      var all = document.querySelectorAll(target.tag || '*');
      el = all[target.index] || null;
    }
    if (!el) return { ok: false, error: 'element not found' };
    try { el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); } catch (e) { try { el.scrollIntoView(); } catch (e2) {} }
    var rect = el.getBoundingClientRect();
    var x = rect.left + rect.width / 2;
    var y = rect.top + rect.height / 2;
    var hit = document.elementFromPoint(x, y);
    var opts = { bubbles: true, cancelable: true, view: window, clientX: x, clientY: y, button: 0 };
    if (target.button === 'right') opts.button = 2;
    if (target.button === 'middle') opts.button = 1;
    try { el.focus({ preventScroll: true }); } catch (e) {}
    el.dispatchEvent(new MouseEvent('mousemove', opts));
    el.dispatchEvent(new MouseEvent('mousedown', opts));
    el.dispatchEvent(new MouseEvent('mouseup', opts));
    if ((target.clickCount || 1) >= 2) { el.dispatchEvent(new MouseEvent('dblclick', opts)); }
    if (typeof el.click === 'function' && (target.button || 'left') === 'left') { try { el.click(); } catch (e) {} }
    return { ok: true, x: x, y: y, tag: el.tagName, id: el.id || '', text: (el.innerText || el.value || '').slice(0, 200), hitTag: hit ? hit.tagName : null };
  })()`;
}

export function buildTypeScript(node, text, { clear = false, pressEnter = false } = {}) {
  return `(function(){
    var target = ${jsLiteral(node)};
    var value = ${jsLiteral(String(text ?? ''))};
    var el = null;
    if (target && target.selector) { try { el = document.querySelector(target.selector); } catch (e) {} }
    if (!el) el = document.activeElement;
    if (!el) return { ok: false, error: 'no focusable element' };
    try { el.focus(); } catch (e) {}
    var tag = (el.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea' || el.isContentEditable) {
      if (${clear ? 'true' : 'false'}) { el.value = ''; if (el.isContentEditable) el.textContent = ''; }
      if (tag === 'input' || tag === 'textarea') {
        var proto = tag === 'input' ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
        var setter = Object.getOwnPropertyDescriptor(proto, 'value');
        var next = ${clear ? 'value' : '(el.value || "") + value'};
        if (setter && setter.set) setter.set.call(el, next); else el.value = next;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      } else {
        el.textContent = (${clear ? '""' : '(el.textContent || "")'}) + value;
        el.dispatchEvent(new InputEvent('input', { bubbles: true, data: value }));
      }
    } else {
      if (${clear ? 'true' : 'false'}) { try { document.execCommand('selectAll'); } catch (e) {} }
      try { document.execCommand('insertText', false, value); } catch (e) {}
    }
    if (${pressEnter ? 'true' : 'false'}) {
      el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }));
      el.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }));
      if (typeof el.form !== 'undefined' && el.form && typeof el.form.requestSubmit === 'function') { try { el.form.requestSubmit(); } catch (e) {} }
    }
    return { ok: true, tag: el.tagName, value: (tag === 'input' || tag === 'textarea') ? el.value : (el.textContent || '').slice(0, 400) };
  })()`;
}

export function buildPressScript(keys) {
  return `(function(){
    var keys = ${jsLiteral(keys)};
    var el = document.activeElement || document.body;
    for (var i = 0; i < keys.length; i++) {
      var key = keys[i];
      var code = key.length === 1 ? 'Key' + key.toUpperCase() : key;
      var kc = key === 'Enter' ? 13 : key === 'Escape' ? 27 : key === 'Tab' ? 9 : key === 'Backspace' ? 8 : 0;
      el.dispatchEvent(new KeyboardEvent('keydown', { key: key, code: code, keyCode: kc, which: kc, bubbles: true, cancelable: true }));
      el.dispatchEvent(new KeyboardEvent('keypress', { key: key, code: code, keyCode: kc, which: kc, bubbles: true, cancelable: true }));
      el.dispatchEvent(new KeyboardEvent('keyup', { key: key, code: code, keyCode: kc, which: kc, bubbles: true, cancelable: true }));
    }
    return { ok: true, dispatched: keys.length };
  })()`;
}

export function buildLocateScript(criteria) {
  return `(function(){
    var c = ${jsLiteral(criteria)};
    function norm(s) { return String(s || '').replace(/\\s+/g, ' ').trim(); }
    function visible(el) {
      if (!el || !el.getBoundingClientRect) return false;
      var r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return false;
      var st = window.getComputedStyle(el);
      return st.display !== 'none' && st.visibility !== 'hidden' && Number(st.opacity) !== 0;
    }
    var text = String(c.text || '').toLowerCase();
    var role = String(c.role || '').toLowerCase();
    var tagFilter = c.tag ? String(c.tag).toLowerCase() : '';
    var nodes = Array.from(document.querySelectorAll(c.ssel || 'body *')).slice(0, 8000);
    var out = [];
    for (var i = 0; i < nodes.length; i++) {
      var el = nodes[i];
      if (!visible(el)) continue;
      var tag = (el.tagName || '').toLowerCase();
      if (tagFilter && tag !== tagFilter) continue;
      var label = norm(el.innerText || el.value || el.getAttribute('aria-label') || el.title || el.getAttribute('placeholder') || '');
      var ariaRole = (el.getAttribute('role') || tag).toLowerCase();
      if (role && ariaRole !== role && tag !== role) continue;
      if (text && label.toLowerCase().indexOf(text) < 0) continue;
      var r = el.getBoundingClientRect();
      out.push({
        tag: tag,
        id: el.id || '',
        role: ariaRole,
        text: label.slice(0, 160),
        name: el.getAttribute('name') || '',
        rect: { x: r.left, y: r.top, width: r.width, height: r.height },
        selector: el.id ? ('#' + CSS.escape(el.id)) : null,
        index: Array.prototype.indexOf.call(document.querySelectorAll(tag), el),
      });
      if (out.length >= (c.maxResults || 10)) break;
    }
    return { ok: true, matches: out };
  })()`;
}