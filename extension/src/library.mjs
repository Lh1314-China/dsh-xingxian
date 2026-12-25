// 星弦浏览器扩展 · 侧栏资料库（书签/历史/最近关闭/常用站点/下载）+ 下载回报
import { redactSecrets } from './protocol.mjs';

export const LIBRARY_SECTIONS = Object.freeze(['tabs', 'bookmarks', 'history', 'recentlyClosed', 'topSites', 'downloads']);
const OPTIONAL_PERMISSION_BY_SECTION = Object.freeze({
  tabs: null,
  bookmarks: 'bookmarks',
  history: 'history',
  recentlyClosed: 'sessions',
  topSites: 'topSites',
  downloads: 'downloads',
});

export function flattenBookmarkTree(nodes, out = [], depth = 0) {
  if (!Array.isArray(nodes) || depth > 16) return out;
  for (const node of nodes) {
    if (!node) continue;
    if (node.url) out.push({ id: node.id, title: String(node.title ?? '').slice(0, 300), url: String(node.url).slice(0, 1000), folder: node.parentId != null ? String(node.parentId) : '', dateAdded: node.dateAdded ?? null });
    if (Array.isArray(node.children)) flattenBookmarkTree(node.children, out, depth + 1);
  }
  return out;
}

export function normalizeDownloadItem(item) {
  if (!item) return null;
  const stateMap = { 0: 'in_progress', 1: 'complete', 2: 'cancelled', 3: 'interrupted' };
  return {
    id: item.id ?? null,
    filename: redactSecrets(String(item.filename ?? '').slice(0, 500)),
    url: String(item.finalUrl || item.url || '').slice(0, 1000),
    state: stateMap[item.state] || String(item.state || 'unknown'),
    receivedBytes: Number(item.receivedBytes ?? item.bytesReceived ?? 0),
    totalBytes: Number(item.totalBytes ?? item.fileSize ?? 0),
    dangerous: item.danger === 'DANGEROUS_FILE' || item.danger === 'DANGEROUS_URL',
    startedAt: item.startTime ? Date.parse(item.startTime) || null : null,
    completedAt: item.endTime ? Date.parse(item.endTime) || null : null,
  };
}

export function scoreLibraryItem(queryTokens, fields) {
  if (!queryTokens.length) return 1;
  const haystack = fields.join(' ').toLowerCase();
  let score = 0;
  for (const token of queryTokens) if (haystack.includes(token)) score += token.length >= 3 ? 3 : 1;
  return score;
}

export class BrowserLibrary {
  constructor({ chromeApi = null, now = () => Date.now(), permissionCheck = null } = {}) {
    this.chrome = chromeApi;
    this.now = now;
    this.permissionCheck = permissionCheck;
    this.downloadEvents = [];
    this.maxDownloadEvents = 100;
    this.maxItemsPerSection = 200;
  }

  async hasPermission(permission) {
    if (!permission) return true;
    if (typeof this.permissionCheck === 'function') {
      try { return (await this.permissionCheck(permission)) === true; } catch { return false; }
    }
    try {
      if (!this.chrome?.permissions?.contains) return false;
      return await this.chrome.permissions.contains({ permissions: [permission] });
    } catch { return false; }
  }

  async permissionOverview() {
    const out = {};
    for (const p of ['bookmarks', 'history', 'sessions', 'topSites', 'downloads', 'contextMenus']) out[p] = await this.hasPermission(p);
    return out;
  }

  recordDownload(item) {
    const normalized = normalizeDownloadItem(item);
    if (!normalized) return null;
    const existingIdx = this.downloadEvents.findIndex((d) => d.id === normalized.id);
    if (existingIdx >= 0) this.downloadEvents[existingIdx] = normalized;
    else this.downloadEvents.push(normalized);
    if (this.downloadEvents.length > this.maxDownloadEvents) this.downloadEvents.splice(0, this.downloadEvents.length - this.maxDownloadEvents);
    return normalized;
  }

  async _tabs() {
    try {
      const tabs = await this.chrome.tabs.query({});
      return tabs.slice(0, 100).map((t) => ({ id: t.id, windowId: t.windowId, groupId: t.groupId ?? -1, active: t.active === true, pinned: t.pinned === true, title: String(t.title ?? '').slice(0, 200), url: String(t.url ?? '').slice(0, 1000), status: t.status || '', audible: t.audible === true }));
    } catch { return []; }
  }

  async getSection(section) {
    const name = String(section || '');
    if (!LIBRARY_SECTIONS.includes(name)) return { ok: false, section: name, error: `unknown library section: ${name}` };
    if (name === 'tabs') return { ok: true, section: name, items: await this._tabs(), permission: null };
    const perm = OPTIONAL_PERMISSION_BY_SECTION[name];
    if (!(await this.hasPermission(perm))) return { ok: false, section: name, permission: perm, available: false, error: `optional permission not granted: ${perm}`, items: [] };
    try {
      let items = [];
      if (name === 'bookmarks') {
        const tree = await this.chrome.bookmarks.getTree();
        items = flattenBookmarkTree(tree);
      } else if (name === 'history') {
        const rows = await this.chrome.history.search({ text: '', startTime: 0, maxResults: this.maxItemsPerSection });
        items = rows.map((r) => ({ id: r.id, title: String(r.title ?? '').slice(0, 200), url: String(r.url ?? '').slice(0, 1000), lastVisitTime: r.lastVisitTime ?? null, visitCount: r.visitCount ?? 0 }));
      } else if (name === 'recentlyClosed') {
        const rows = await this.chrome.sessions.getRecentlyClosed({ maxResults: 25 });
        items = rows.map((s) => ({ sessionId: s.tab?.sessionId || s.window?.sessionId || null, title: String(s.tab?.title || (s.window ? `Window (${s.window.tabs?.length ?? 0} tabs)` : '')), url: String(s.tab?.url || ''), tabCount: s.window?.tabs?.length ?? (s.tab ? 1 : 0), closedAt: s.lastModified ?? null }));
      } else if (name === 'topSites') {
        const rows = await this.chrome.topSites.get();
        items = rows.slice(0, 50).map((r) => ({ title: String(r.title ?? '').slice(0, 200), url: String(r.url ?? '').slice(0, 1000) }));
      } else if (name === 'downloads') {
        const rows = await this.chrome.downloads.search({ orderBy: ['-startTime'], limit: this.maxItemsPerSection });
        items = rows.map(normalizeDownloadItem).filter(Boolean);
      }
      return { ok: true, section: name, permission: perm, items: items.slice(0, this.maxItemsPerSection), total: items.length };
    } catch (error) {
      return { ok: false, section: name, permission: perm, error: String(error?.message ?? error).slice(0, 300), items: [] };
    }
  }

  async sidePanelSnapshot({ sections = LIBRARY_SECTIONS } = {}) {
    const out = { ok: true, generatedAt: this.now(), tabs: [], bookmarks: [], history: [], recentlyClosed: [], topSites: [], downloads: [], permissions: await this.permissionOverview(), unavailable: {} };
    for (const section of sections) {
      const res = await this.getSection(section);
      if (res.ok) out[section] = res.items;
      else out.unavailable[section] = res.error || 'unavailable';
    }
    out.counts = Object.fromEntries(LIBRARY_SECTIONS.map((s) => [s, Array.isArray(out[s]) ? out[s].length : 0]));
    return out;
  }

  async search(query, { limit = 30 } = {}) {
    const tokens = String(query ?? '').toLowerCase().trim().split(/\s+/).filter(Boolean).slice(0, 8);
    if (!tokens.length) return { ok: false, error: 'search query is empty', results: [] };
    const snap = await this.sidePanelSnapshot();
    const results = [];
    for (const section of LIBRARY_SECTIONS) {
      for (const item of Array.isArray(snap[section]) ? snap[section] : []) {
        const fields = [item.title, item.url, item.filename, item.folder, item.sessionId].filter(Boolean).map(String);
        const score = scoreLibraryItem(tokens, fields);
        if (score > 0) results.push({ section, score, item });
      }
    }
    results.sort((a, b) => b.score - a.score);
    return { ok: true, query: String(query), count: results.length, results: results.slice(0, Math.max(1, Math.min(200, Number(limit) || 30))) };
  }
}