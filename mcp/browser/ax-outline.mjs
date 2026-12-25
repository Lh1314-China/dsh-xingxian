// 星弦 · 页面大纲（浏览器 snapshot）：不依赖浏览器扩展，用页面内脚本生成编号可交互大纲
// 同时保留每个编号的定位信息（selector/index/tag），供 browser click/type 使用。
// 大纲格式稳定、按区域去重，长页面可截断。

export const INTERACTIVE_SELECTOR = [
  'a[href]', 'button', 'input:not([type="hidden"])', 'select', 'textarea', '[role="button"]', '[role="link"]',
  '[role="textbox"]', '[role="checkbox"]', '[role="radio"]', '[role="tab"]', '[role="menuitem"]',
  '[role="combobox"]', '[role="switch"]', '[contenteditable="true"]', '[tabindex]:not([tabindex="-1"])',
  '[onclick]', 'summary', 'label', 'option',
].join(',');

export const TEXT_BLOCK_SELECTOR = 'h1,h2,h3,h4,h5,h6,p,li,td,th,[role="heading"],[role="paragraph"]';

export function buildSnapshotScript({ maxNodes = 300, includeText = true, maxTextLength = 160 } = {}) {
  const interactiveSel = INTERACTIVE_SELECTOR;
  const textSel = TEXT_BLOCK_SELECTOR;
  return `(function(){
    var maxNodes = ${Number(maxNodes) || 300};
    var maxText = ${Number(maxTextLength) || 160};
    var interSel = ${JSON.stringify(interactiveSel)};
    var textSel = ${JSON.stringify(textSel)};
    function norm(s) { return String(s == null ? '' : s).replace(/\\s+/g, ' ').trim(); }
    function isVisible(el) {
      if (!el || !el.getBoundingClientRect) return false;
      var r = el.getBoundingClientRect();
      if (r.width < 1 || r.height < 1) return false;
      if (r.bottom < 0 || r.right < 0 || r.top > window.innerHeight || r.left > window.innerWidth) return false;
      var st = window.getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
      return true;
    }
    function roleOf(el) {
      var r = el.getAttribute('role');
      if (r) return r;
      var tag = el.tagName.toLowerCase();
      if (tag === 'a') return 'link';
      if (tag === 'button' || tag === 'summary') return 'button';
      if (tag === 'select') return 'combobox';
      if (tag === 'textarea') return 'textbox';
      if (tag === 'input') {
        var t = (el.getAttribute('type') || 'text').toLowerCase();
        if (t === 'checkbox') return 'checkbox';
        if (t === 'radio') return 'radio';
        if (t === 'submit' || t === 'button' || t === 'reset') return 'button';
        if (t === 'search') return 'searchbox';
        return 'textbox';
      }
      if (el.isContentEditable) return 'textbox';
      if (/^h[1-6]$/.test(tag)) return 'heading';
      return tag;
    }
    function labelOf(el) {
      var t = norm(el.getAttribute('aria-label')) || norm(el.innerText) || norm(el.value) || norm(el.getAttribute('title')) || norm(el.getAttribute('placeholder')) || norm(el.getAttribute('name')) || norm(el.getAttribute('alt'));
      var tag = el.tagName.toLowerCase();
      if (tag === 'input' && el.type === 'password') t = t ? t : 'password';
      if (tag === 'input' || tag === 'textarea') {
        var ph = norm(el.getAttribute('placeholder'));
        if (ph && t !== ph) t = (t ? t + ' [' + ph + ']' : ph);
      }
      return t.slice(0, maxText);
    }
    function selectorFor(el) {
      if (el.id) return '#' + (window.CSS && CSS.escape ? CSS.escape(el.id) : el.id);
      var tag = el.tagName.toLowerCase();
      var name = el.getAttribute('name');
      if (name) return tag + '[name="' + name.replace(/"/g, '\\\\"') + '"]';
      var parent = el.parentElement;
      if (!parent) return tag;
      var same = Array.prototype.filter.call(parent.children, function(c){ return c.tagName === el.tagName; });
      var idx = same.indexOf(el);
      return tag + ':nth-of-type(' + (idx + 1) + ')';
    }
    var seen = new Set();
    var nodes = [];
    var inter = Array.from(document.querySelectorAll(interSel));
    for (var i = 0; i < inter.length && nodes.length < maxNodes; i++) {
      var el = inter[i];
      if (!isVisible(el)) continue;
      var label = labelOf(el);
      var role = roleOf(el);
      if (!label && role !== 'textbox' && role !== 'checkbox' && role !== 'radio') continue;
      var r = el.getBoundingClientRect();
      var key = role + '|' + label + '|' + Math.round(r.left) + ',' + Math.round(r.top);
      if (seen.has(key)) continue;
      seen.add(key);
      var id = 'b' + (nodes.length + 1);
      nodes.push({
        id: id,
        kind: 'interactive',
        role: role,
        name: label,
        tag: el.tagName.toLowerCase(),
        type: el.getAttribute('type') || '',
        href: el.tagName.toLowerCase() === 'a' ? String(el.getAttribute('href') || '').slice(0, 300) : '',
        disabled: Boolean(el.disabled),
        checked: (el.type === 'checkbox' || el.type === 'radio') ? Boolean(el.checked) : undefined,
        rect: { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) },
        selector: selectorFor(el),
        index: Array.prototype.indexOf.call(document.querySelectorAll(el.tagName.toLowerCase()), el),
      });
    }
    var headings = [];
    var blocks = Array.from(document.querySelectorAll(textSel));
    for (var j = 0; j < blocks.length && headings.length < 80; j++) {
      var b = blocks[j];
      if (!isVisible(b)) continue;
      if (b.querySelector && b.querySelector(interSel)) {
        // 段落里如果包含可交互子元素，仍保留纯文本（子元素另行编号）
      }
      var txt = norm(b.innerText);
      if (!txt) continue;
      var r2 = b.getBoundingClientRect();
      headings.push({ tag: b.tagName.toLowerCase(), text: txt.slice(0, 300), rect: { x: Math.round(r2.left), y: Math.round(r2.top), width: Math.round(r2.width), height: Math.round(r2.height) } });
    }
    return {
      ok: true,
      title: document.title || '',
      url: location.href,
      readyState: document.readyState,
      viewport: { width: window.innerWidth, height: window.innerHeight, scrollX: Math.round(window.scrollX), scrollY: Math.round(window.scrollY), scrollHeight: document.documentElement.scrollHeight },
      nodes: nodes,
      headings: headings,
      truncated: inter.length > nodes.length,
    };
  })()`;
}

export function buildFindScript({ text = '', role = '', maxResults = 10, maxNodes = 1200 } = {}) {
  const interactiveSel = INTERACTIVE_SELECTOR;
  return `(function(){
    var maxNodes = ${Number(maxNodes) || 1200};
    var limit = ${Math.max(1, Math.min(100, Number(maxResults) || 10))};
    var needle = ${JSON.stringify(String(text ?? '').toLowerCase())};
    var roleNeedle = ${JSON.stringify(String(role ?? '').toLowerCase())};
    var interSel = ${JSON.stringify(interactiveSel)};
    function norm(s) { return String(s == null ? '' : s).replace(/\\s+/g, ' ').trim(); }
    function isVisible(el) {
      if (!el || !el.getBoundingClientRect) return false;
      var r = el.getBoundingClientRect();
      if (r.width < 1 || r.height < 1) return false;
      if (r.bottom < 0 || r.right < 0 || r.top > window.innerHeight || r.left > window.innerWidth) return false;
      var st = window.getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
      return true;
    }
    function roleOf(el) {
      var r = el.getAttribute('role');
      if (r) return r;
      var tag = el.tagName.toLowerCase();
      if (tag === 'a') return 'link';
      if (tag === 'button' || tag === 'summary') return 'button';
      if (tag === 'select') return 'combobox';
      if (tag === 'textarea') return 'textbox';
      if (tag === 'input') {
        var t = (el.getAttribute('type') || 'text').toLowerCase();
        if (t === 'checkbox') return 'checkbox';
        if (t === 'radio') return 'radio';
        if (t === 'submit' || t === 'button' || t === 'reset') return 'button';
        if (t === 'search') return 'searchbox';
        return 'textbox';
      }
      if (el.isContentEditable) return 'textbox';
      if (/^h[1-6]$/.test(tag)) return 'heading';
      return tag;
    }
    function labelOf(el) {
      var t = norm(el.getAttribute('aria-label')) || norm(el.innerText) || norm(el.value) || norm(el.getAttribute('title')) || norm(el.getAttribute('placeholder')) || norm(el.getAttribute('name')) || norm(el.getAttribute('alt'));
      var tag = el.tagName.toLowerCase();
      if (tag === 'input' && el.type === 'password') t = t ? t : 'password';
      if (tag === 'input' || tag === 'textarea') {
        var ph = norm(el.getAttribute('placeholder'));
        if (ph && t !== ph) t = (t ? t + ' [' + ph + ']' : ph);
      }
      return t.slice(0, 160);
    }
    function selectorFor(el) {
      if (el.id) return '#' + (window.CSS && CSS.escape ? CSS.escape(el.id) : el.id);
      var tag = el.tagName.toLowerCase();
      var name = el.getAttribute('name');
      if (name) return tag + '[name="' + name.replace(/"/g, '\\\\"') + '"]';
      var parent = el.parentElement;
      if (!parent) return tag;
      var same = Array.prototype.filter.call(parent.children, function(c){ return c.tagName === el.tagName; });
      var idx = same.indexOf(el);
      return tag + ':nth-of-type(' + (idx + 1) + ')';
    }
    var inter = Array.from(document.querySelectorAll(interSel));
    var seen = new Set();
    var matches = [];
    for (var i = 0; i < inter.length && i < maxNodes && matches.length < limit; i++) {
      var el = inter[i];
      if (!isVisible(el)) continue;
      var label = labelOf(el);
      var role = roleOf(el);
      if (!label && role !== 'textbox' && role !== 'checkbox' && role !== 'radio') continue;
      var tag = el.tagName.toLowerCase();
      var type = el.getAttribute('type') || '';
      var href = tag === 'a' ? String(el.getAttribute('href') || '').slice(0, 300) : '';
      if (roleNeedle && String(role).toLowerCase() !== roleNeedle) continue;
      if (needle) {
        var hay = (label + ' ' + role + ' ' + href + ' ' + type).toLowerCase();
        if (hay.indexOf(needle) < 0) continue;
      }
      var r = el.getBoundingClientRect();
      var key = role + '|' + label + '|' + Math.round(r.left) + ',' + Math.round(r.top);
      if (seen.has(key)) continue;
      seen.add(key);
      var id = 'b' + (matches.length + 1);
      matches.push({
        id: id, ref: id, role: role, name: label, tag: tag, type: type, href: href,
        rect: { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) },
        selector: selectorFor(el),
        index: Array.prototype.indexOf.call(document.querySelectorAll(tag), el)
      });
    }
    return { ok: true, title: document.title || '', url: location.href, matches: matches };
  })()`;
}

export function formatOutline(snapshot, { maxLines = 180 } = {}) {
  if (!snapshot || typeof snapshot !== 'object') return '';
  const lines = [];
  lines.push(`Page: ${snapshot.title || '(untitled)'} — ${snapshot.url || ''}`);
  const vp = snapshot.viewport;
  if (vp) lines.push(`Viewport: ${vp.width}x${vp.height} @ (${vp.scrollX},${vp.scrollY}) scrollHeight=${vp.scrollHeight}`);
  const nodes = Array.isArray(snapshot.nodes) ? snapshot.nodes : [];
  for (const n of nodes) {
    if (lines.length >= maxLines) { lines.push(`… (${nodes.length - (lines.length - 3)} more nodes truncated)`); break; }
    const flags = [];
    if (n.disabled) flags.push('disabled');
    if (n.checked === true) flags.push('checked');
    if (n.type) flags.push(`type=${n.type}`);
    if (n.href) flags.push(`href=${n.href.slice(0, 80)}`);
    const rect = n.rect ? ` [${n.rect.x},${n.rect.y} ${n.rect.width}x${n.rect.height}]` : '';
    lines.push(`[${n.id}] ${n.role} "${String(n.name ?? '').replace(/"/g, "'")}"${flags.length ? ' (' + flags.join(', ') + ')' : ''}${rect}`);
  }
  const headings = Array.isArray(snapshot.headings) ? snapshot.headings : [];
  if (headings.length) {
    lines.push('--- text blocks ---');
    for (const h of headings.slice(0, 24)) {
      if (lines.length >= maxLines + 24) break;
      lines.push(`<${h.tag}> ${String(h.text ?? '').slice(0, 180)}`);
    }
  }
  if (snapshot.truncated) lines.push('(outline truncated by maxNodes)');
  return lines.join('\n');
}

export function findInSnapshot(snapshot, { text = '', role = '', limit = 10 } = {}) {
  const nodes = Array.isArray(snapshot?.nodes) ? snapshot.nodes : [];
  const needle = String(text ?? '').toLowerCase();
  const roleNeedle = String(role ?? '').toLowerCase();
  const hits = [];
  for (const n of nodes) {
    if (roleNeedle && String(n.role ?? '').toLowerCase() !== roleNeedle) continue;
    if (needle) {
      const hay = `${n.name ?? ''} ${n.role ?? ''} ${n.href ?? ''} ${n.type ?? ''}`.toLowerCase();
      if (!hay.includes(needle)) continue;
    }
    hits.push(n);
    if (hits.length >= limit) break;
  }
  return hits;
}

export function outlineStats(snapshot) {
  const nodes = Array.isArray(snapshot?.nodes) ? snapshot.nodes : [];
  const byRole = {};
  for (const n of nodes) byRole[n.role] = (byRole[n.role] ?? 0) + 1;
  return { nodeCount: nodes.length, headingCount: Array.isArray(snapshot?.headings) ? snapshot.headings.length : 0, byRole };
}