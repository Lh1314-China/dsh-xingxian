// 星弦浏览器扩展 · 更新检查与版本比较（popup 状态/更新卡片与 service worker 共用）
export const UPDATE_STATUSES = Object.freeze(['idle', 'checking', 'no_update', 'update_available', 'throttled', 'unsupported', 'error']);

export function parseVersion(raw) {
  const text = String(raw ?? '').trim().replace(/^v/i, '');
  if (!text || !/^\d/.test(text)) return null;
  const parts = text.split('.').slice(0, 4).map((p) => {
    const m = /^(\d+)/.exec(p);
    return m ? Number(m[1]) : 0;
  });
  if (!parts.length || parts.some((n) => !Number.isFinite(n) || n < 0)) return null;
  while (parts.length < 4) parts.push(0);
  return parts;
}

export function compareVersions(a, b) {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (!pa || !pb) return 0;
  for (let i = 0; i < 4; i++) {
    if (pa[i] !== pb[i]) return pa[i] > pb[i] ? 1 : -1;
  }
  return 0;
}

export function normalizeUpdateCheckResult(raw, currentVersion = '0.0.0') {
  const input = raw && typeof raw === 'object' ? raw : {};
  let status = String(input.status || '').toLowerCase();
  if (!UPDATE_STATUSES.includes(status)) status = status ? 'error' : 'unsupported';
  const availableVersion = input.version ? String(input.version).slice(0, 40) : null;
  let available = status === 'update_available';
  if (available && availableVersion && compareVersions(availableVersion, currentVersion) <= 0) {
    // 商店/开发版可能回报同版本或回退版本，视为无更新，避免误提示
    status = 'no_update';
    available = false;
  }
  return {
    status,
    available,
    currentVersion: String(currentVersion),
    availableVersion: available ? availableVersion : null,
    checkedAt: Number(input.checkedAt) || Date.now(),
    error: status === 'error' ? String(input.error || input.reason || 'update check failed').slice(0, 300) : null,
  };
}

export function describeUpdateState(state, currentVersion = '') {
  const s = state && typeof state === 'object' ? state : {};
  const status = UPDATE_STATUSES.includes(s.status) ? s.status : 'idle';
  if (status === 'idle') return `当前版本 ${s.currentVersion || currentVersion || '0.0.0'}（尚未检查更新）`;
  if (status === 'checking') return '正在检查更新…';
  if (status === 'update_available') return `发现新版本 ${s.availableVersion || '未知'}（当前 ${s.currentVersion || currentVersion}）`;
  if (status === 'no_update') return `已是最新版本（${s.currentVersion || currentVersion}）`;
  if (status === 'throttled') return '更新检查被浏览器限流，稍后重试';
  if (status === 'unsupported') return '当前浏览器未提供更新检查接口（开发版可用“重载扩展”手动刷新）';
  if (status === 'error') return `检查失败：${s.error || '未知错误'}`;
  return status;
}

export function shouldOfferReload(state) {
  const s = state && typeof state === 'object' ? state : {};
  return s.available === true || s.status === 'update_available';
}