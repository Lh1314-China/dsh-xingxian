// 星弦浏览器扩展 · popup 控制器（唯一通信入口：chrome.runtime.sendMessage kind=xx:ui）
const $ = (id) => document.getElementById(id);

async function ui(action, payload = {}) {
  const res = await chrome.runtime.sendMessage({ kind: 'xx:ui', action, ...payload });
  if (!res) throw new Error('后台没有响应');
  if (!res.ok) throw new Error(res.error?.message || res.error?.code || '操作失败');
  return res.data;
}

function setMsg(text, ok = null) {
  const el = $('msg');
  el.textContent = text || '';
  el.className = 'msg' + (ok === true ? ' ok' : ok === false ? ' err' : '');
}

let currentTabId = null;

function renderVerdict(verdict) {
  if (!verdict) return '—';
  if (verdict.allowed) return `允许调试（${verdict.rule || 'policy'}）`;
  return `未允许（${verdict.code || 'denied'}）：${verdict.reason || ''}`;
}

async function refresh() {
  try {
    const st = await ui('status');
    const cur = await ui('current_tab');
    if (cur && cur.tab) currentTabId = cur.tab.id;
    $('version').textContent = `${st.version} · ${st.native.host}`;
    $('native-state').textContent = st.native.connected ? (st.native.authenticated ? '已连接并认证' : '已连接，握手中') : '未连接';
    $('native-detail').textContent = st.native.lastError || (st.native.authenticated ? 'HMAC 挑战握手完成' : '等待 native host 启动');
    $('policy-stopped').textContent = st.policy.stopped ? '已停止' : '活跃';
    $('policy-stopped').className = 'pill' + (st.policy.stopped ? ' warn' : '');
    $('grants-count').textContent = String(st.policy.policy.grants.length);
    $('attached-count').textContent = String(st.debugger.attachedCount);
    $('rec-state').textContent = st.recording.active ? `录制中（${st.recording.events}/${st.recording.maxEvents}）` : `未录制（已存 ${st.recording.documents}）`;
    const demo = st.demoRecording || {};
    $('demo-rec-pill').hidden = demo.active !== true;
    if (demo.active) {
      $('demo-rec-state').textContent = `REC 录制中（${demo.events}/${demo.maxEvents}）`;
      $('demo-rec-detail').textContent = `标签 #${demo.tabId} · ${demo.origin || ''} · 剩余 ${Math.ceil((demo.remainingMs || 0) / 1000)}s · 写围栏${demo.writeFence ? '已启用（RECORDING_INPUT_BLOCKED）' : '未启用'}`;
      $('btn-demo-stop').hidden = false;
      $('btn-demo-start').disabled = true;
    } else {
      $('demo-rec-state').textContent = '未录制';
      $('demo-rec-detail').textContent = `当前标签录制授权：${(demo.consentTabs || []).some((c) => c.tabId === currentTabId) ? '已授权' : '未授权'} · 60 秒空闲断连豁免，硬上限 15 分钟。`;
      $('btn-demo-stop').hidden = true;
      $('btn-demo-start').disabled = false;
    }
    const update = st.update || {};
    $('update-state').textContent = update.description || `当前版本 ${st.version || '—'}`;
    const offerReload = update.offerReload === true || update.available === true || update.status === 'update_available';
    $('btn-reload').hidden = !offerReload;
    if (cur && cur.tab) {
      currentTabId = cur.tab.id;
      $('tab-title').textContent = cur.tab.title || '（无标题）';
      $('tab-origin').textContent = cur.tab.origin || cur.tab.url || '不可调试页面';
      $('tab-verdict').textContent = cur.attached ? (cur.attached.paused ? '已连接（已暂停）' : '已连接调试') : renderVerdict(cur.verdict);
      $('btn-pause').disabled = !cur.attached || cur.attached.paused;
      $('btn-resume').disabled = !cur.attached || !cur.attached.paused;
      $('btn-disconnect').disabled = !cur.attached;
    }
  } catch (error) {
    setMsg(String(error.message || error), false);
  }
}

function bind(id, action, payloadFn) {
  $(id).addEventListener('click', async () => {
    try {
      setMsg('处理中…');
      const data = await ui(action, payloadFn ? payloadFn() : {});
      setMsg('完成', true);
      await refresh();
      return data;
    } catch (error) {
      setMsg(String(error.message || error), false);
      await refresh();
    }
  });
}

bind('btn-authorize', 'authorize_tab', () => ({ tabId: currentTabId }));
bind('btn-revoke', 'revoke_tab', () => ({ tabId: currentTabId }));
bind('btn-attach', 'attach_tab', () => ({ tabId: currentTabId }));
bind('btn-pause', 'pause_tab', () => ({ tabId: currentTabId }));
bind('btn-resume', 'resume_tab', () => ({ tabId: currentTabId }));
bind('btn-disconnect', 'disconnect_tab', () => ({ tabId: currentTabId }));
bind('btn-stop', 'stop_all');
bind('btn-restart', 'restart');
bind('btn-reconnect', 'reconnect_native');
bind('btn-demo-start', 'demo_record_allow_start');
bind('btn-demo-stop', 'demo_record_stop');
bind('btn-panel', 'open_side_panel', () => ({ tabId: currentTabId }));
$('btn-check-update').addEventListener('click', async () => {
  const btn = $('btn-check-update');
  btn.disabled = true;
  try {
    setMsg('正在检查更新…');
    const data = await ui('check_update');
    $('update-state').textContent = data.update?.description || '检查完成';
    const offerReload = data.update?.offerReload === true || data.update?.available === true || data.update?.status === 'update_available';
    $('btn-reload').hidden = !offerReload;
    setMsg(data.update?.description || '检查完成', true);
  } catch (error) {
    setMsg(String(error.message || error), false);
  } finally {
    btn.disabled = false;
  }
});
$('btn-reload').addEventListener('click', async () => {
  try {
    setMsg('正在重载扩展…');
    await ui('reload_extension');
  } catch (error) {
    setMsg(String(error.message || error), false);
  }
});

refresh();