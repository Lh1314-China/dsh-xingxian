// 星弦浏览器扩展 · 标签分组参数归一（sw 与测试共用）
export const TAB_GROUP_COLORS = Object.freeze(['grey', 'blue', 'red', 'yellow', 'green', 'pink', 'purple', 'cyan', 'orange']);
export const DEFAULT_GROUP_TITLE = '星弦调试';
export const DEFAULT_GROUP_COLOR = 'blue';

export function toPositiveIntList(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const v of raw) {
    const n = Number(v);
    if (!Number.isInteger(n) || n <= 0 || seen.has(n)) continue;
    seen.add(n);
    out.push(n);
  }
  return out;
}

export function normalizeTabGroupSpec({ tabIds, attachedTabIds, tabId, attached, title, color } = {}) {
  let ids = toPositiveIntList(tabIds);
  if (ids.length === 0 && attached === true) ids = toPositiveIntList(attachedTabIds);
  if (ids.length === 0) ids = toPositiveIntList([tabId]);
  const cleanTitle = String(title ?? DEFAULT_GROUP_TITLE).trim().replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 64) || DEFAULT_GROUP_TITLE;
  const cleanColor = TAB_GROUP_COLORS.includes(color) ? color : DEFAULT_GROUP_COLOR;
  return { tabIds: ids, title: cleanTitle, color: cleanColor };
}

export function normalizeGroupSummary(groups) {
  return (Array.isArray(groups) ? groups : []).map((g) => ({
    id: g?.id ?? null,
    title: String(g?.title ?? '').slice(0, 64),
    color: TAB_GROUP_COLORS.includes(g?.color) ? g.color : String(g?.color ?? ''),
    collapsed: g?.collapsed === true,
    windowId: g?.windowId ?? null,
  }));
}