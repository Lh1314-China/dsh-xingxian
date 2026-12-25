// 星弦浏览器扩展 · 侧栏控制器：资料库、权限、录制/回放、状态
const $ = (id) => document.getElementById(id);
let activeSection = 'tabs';
let lastRecordings = [];

async function ui(action, payload = {}) {
  const res = await chrome.runtime.sendMessage({ kind: 'xx:ui', action, ...payload });
  if (!res) throw new Error('后台没有响应');
  if (!res.ok) throw new Error(res.error?.message || res.error?.code || '操作失败');
  return res.data;
}

function setMsg(text, ok = null) {
  const el = $('msg');
  el.textContent = text || '';
  el.className = 'msg' + (ok === false ? ' err' : '');
}

function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (k === 'className') node.className = v;
    else if (k.startsWith('on')) node.addEventListener(k.slice(2).toLowerCase(), v);
    else node.setAttribute(k, String(v));
  }
  for (const child of Array.isArray(children) ? children : [children]) {
    if (child === null || child === undefined) continue;
    node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
  }
  return node;
}

function renderItems(items, emptyText = '暂无内容') {
  const host = $('section-list');
  host.textContent = '';
  if (!Array.isArray(items) || items.length === 0) { host.appendChild(el('div', { className: 'small' }, emptyText)); return; }
  for (const item of items.slice(0, 200)) {
    const title = item.title || item.name || item.filename || item.url || '(无标题)';
    const url = item.url || item.filename || '';
    const meta = [
      item.origin ? `origin=${item.origin}` : null,
      item.groupId >= 0 ? `group=${item.groupId}` : null,
      item.pinned ? 'pinned' : null,
      item.active ? 'active' : null,
      item.visitCount != null ? `visits=${item.visitCount}` : null,
      item.state ? `state=${item.state}` : null,
      item.tabCount != null ? `tabs=${item.tabCount}` : null,
      item.tabId ? `tabId=${item.tabId}` : null,
    ].filter(Boolean).join(' · ');
    host.appendChild(el('div', { className: 'item' }, [
      url ? el('a', { href: /^https?:/i.test(url) ? url : '#', target: '_blank', rel: 'noopener noreferrer' }, title) : el('strong', {}, title),
      url ? el('div', { className: 'meta' }, url) : null,
      meta ? el('div', { className: 'meta' }, meta) : null,
    ]));
  }
}

async function refreshStatus() {
  try {
    const st = await ui('status');
    const badge = $('status-badge');
    badge.textContent = st.native.authenticated ? 'Native 已认证' : st.native.connected ? '握手…' : 'Native 未连接';
    badge.className = 'pill' + (st.policy.stopped || !st.native.authenticated ? ' warn' : '');
    $('rec-text').textContent = st.recording.active ? `录制中 ${st.recording.events}/${st.recording.maxEvents}` : `已保存 ${st.recording.documents}`;
    const chips = $('perm-chips');
    chips.textContent = '';
    const permLabels = { bookmarks: '书签', history: '历史', sessions: '最近关闭', topSites: '常用站点', downloads: '下载', contextMenus: '右键菜单' };
    for (const [perm, granted] of Object.entries(st.libraryPermissions || {})) {
      chips.appendChild(el('span', {
        className: 'chip' + (granted ? ' granted' : ''),
        title: granted ? '已授权' : '点击授权',
        onclick: async () => {
          if (granted) return;
          try { await ui('request_permission', { permission: perm }); setMsg('权限已更新', true); await refreshStatus(); await loadLibrary(); }
          catch (error) { setMsg(String(error.message || error), false); }
        },
      }, `${permLabels[perm] || perm}${granted ? ' ✓' : ' +'}`));
    }
  } catch (error) { setMsg(String(error.message || error), false); }
}

async function refreshRecordings() {
  try {
    const data = await ui('recording_list');
    lastRecordings = data.recordings || [];
    const host = $('rec-list');
    host.textContent = lastRecordings.length ? '最近：' + lastRecordings.slice(-3).reverse().map((r) => `${r.id}(${r.eventCount})`).join(' · ') : '暂无录制';
    $('rec-replay').disabled = lastRecordings.length === 0 || !(await ui('current_tab')).tab;
  } catch { /* ignore */ }
}

async function loadSection(section) {
  activeSection = section;
  for (const btn of document.querySelectorAll('#tabs button')) btn.classList.toggle('active', btn.dataset.section === section);
  try {
    const data = await ui('library');
    const items = data[section] || [];
    const reason = data.unavailable?.[section];
    renderItems(items, reason ? `不可用：${reason}` : '暂无内容');
  } catch (error) { setMsg(String(error.message || error), false); }
}

async function refreshAll() {
  await refreshStatus();
  await refreshRecordings();
  await loadSection(activeSection);
}

for (const btn of document.querySelectorAll('#tabs button')) {
  btn.addEventListener('click', () => { loadSection(btn.dataset.section); });
}

$('btn-refresh').addEventListener('click', refreshAll);
$('btn-search').addEventListener('click', async () => {
  const q = $('search-input').value.trim();
  if (!q) return;
  try {
    const data = await ui('library_search', { query: q, limit: 40 });
    const host = $('search-results');
    host.textContent = '';
    if (!data.results.length) { host.appendChild(el('div', { className: 'small' }, '没有匹配项')); return; }
    for (const row of data.results.slice(0, 40)) {
      host.appendChild(el('div', { className: 'item' }, [
        el('a', { href: /^https?:/i.test(row.item.url || '') ? row.item.url : '#', target: '_blank', rel: 'noopener noreferrer' }, `[${row.section}] ${row.item.title || row.item.filename || row.item.url || '(无标题)'}`),
        el('div', { className: 'meta' }, row.item.url || row.item.filename || ''),
      ]));
    }
  } catch (error) { setMsg(String(error.message || error), false); }
});

$('rec-start').addEventListener('click', async () => {
  try {
    const cur = await ui('current_tab');
    if (!cur.tab) throw new Error('没有活动标签页');
    await ui('recording_start', { tabId: cur.tab.id, origin: cur.tab.origin || '', title: cur.tab.title || '' });
    setMsg('开始录制', true);
    await refreshAll();
  } catch (error) { setMsg(String(error.message || error), false); }
});
$('rec-stop').addEventListener('click', async () => {
  try { await ui('recording_stop'); setMsg('已停止并保存', true); await refreshAll(); }
  catch (error) { setMsg(String(error.message || error), false); }
});
$('rec-replay').addEventListener('click', async () => {
  try {
    const cur = await ui('current_tab');
    const rec = lastRecordings[lastRecordings.length - 1];
    if (!cur.tab || !rec) throw new Error('缺少标签页或录制');
    await ui('recording_replay', { id: rec.id, tabId: cur.tab.id });
    setMsg('回放完成', true);
  } catch (error) { setMsg(String(error.message || error), false); }
});

async function refreshGroups() {
  try {
    const data = await ui('tab_group_list');
    const groups = data.groups || [];
    $('gl-list').textContent = groups.length
      ? groups.map((g) => `${g.title || '(未命名)'}[${g.color || ''}]`).join(' · ').slice(0, 120)
      : '0 个分组';
  } catch (error) { setMsg(String(error.message || error), false); }
}

$('btn-group-current').addEventListener('click', async () => {
  try {
    const cur = await ui('current_tab');
    if (!cur.tab) throw new Error('没有活动标签页');
    await ui('tab_group_create', { tabId: cur.tab.id, title: '星弦调试', color: 'blue' });
    setMsg('当前标签页已归入星弦调试组', true);
    await refreshGroups();
  } catch (error) { setMsg(String(error.message || error), false); }
});
$('btn-group-attached').addEventListener('click', async () => {
  try {
    const data = await ui('tab_group_create', { attached: true, title: '星弦调试', color: 'blue' });
    setMsg(`已归组 ${data.tabIds?.length ?? 0} 个已授权标签页`, true);
    await refreshGroups();
  } catch (error) { setMsg(String(error.message || error), false); }
});
$('btn-list-groups').addEventListener('click', refreshGroups);

refreshAll();
refreshGroups();