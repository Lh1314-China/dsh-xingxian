// 星弦 · 观察预算整形（summary → actionable → cut/spill）与 UIA 树增量
// 目标：任何观察类返回都有字节上限；超限时先压缩再裁切，仍超限则落盘 spill 并返回文件引用。
// 不丢关键坐标：被裁掉的节点计数会写明，模型可用 refresh/full 或 spill 文件继续。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { paths } from './paths.mjs';
import { stableStringify } from './protocol.mjs';

export const OBSERVATION_MODES = Object.freeze(['summary', 'actionable', 'full']);
export const INTERACTIVE_ROLES = Object.freeze([
  'Button', 'Hyperlink', 'Edit', 'ComboBox', 'CheckBox', 'RadioButton', 'ListItem', 'MenuItem',
  'TabItem', 'TreeItem', 'Slider', 'Spinner', 'SplitButton', 'DataItem', 'Document', 'Image',
  'Custom', 'Toggle', 'Thumb', 'ScrollBar', 'Window', 'Pane', 'Group', 'ToolBar', 'MenuBar',
  'ListView', 'DataGrid', 'Table', 'Header', 'HeaderItem', 'Text', 'ToolTip', 'TitleBar', 'Menu',
]);
export const ACTIONABLE_ROLES = Object.freeze(new Set([
  'Button', 'Hyperlink', 'Edit', 'ComboBox', 'CheckBox', 'RadioButton', 'ListItem', 'MenuItem',
  'TabItem', 'TreeItem', 'Slider', 'Spinner', 'SplitButton', 'DataItem', 'Toggle', 'Thumb',
  'ScrollBar', 'ListView', 'DataGrid', 'Table', 'Document',
]));

export const MAX_SPILL_BYTES = 16 * 1024 * 1024;

function byteLength(value) {
  return Buffer.byteLength(typeof value === 'string' ? value : JSON.stringify(value), 'utf8');
}

export function nodeIsActionable(node) {
  if (!node) return false;
  if (Array.isArray(node.patterns) && node.patterns.some((p) => ['invoke', 'toggle', 'selectionitem', 'expandcollapse', 'value', 'rangevalue', 'scroll', 'text'].includes(String(p).toLowerCase()))) return true;
  if (node.focused) return true;
  return ACTIONABLE_ROLES.has(node.role);
}

export function nodeIsMeaningful(node) {
  if (!node) return false;
  if (node.name || node.value || node.aid || node.role === 'Button' || node.role === 'Edit' || node.focused) return true;
  if (Array.isArray(node.patterns) && node.patterns.length > 0) return true;
  return false;
}

// 把 worker 返回的节点压缩成 summary 形态（保留 id/role/name/rect/patterns 关键字段）
export function compactNode(node, level = 'summary') {
  if (!node) return node;
  const base = { id: node.id, depth: node.depth, role: node.role };
  if (node.name) base.name = node.name;
  if (level === 'full') {
    return { ...node };
  }
  if (node.aid) base.aid = node.aid;
  if (node.value) base.value = node.value;
  if (Array.isArray(node.rect)) base.rect = node.rect;
  if (Array.isArray(node.patterns) && node.patterns.length) base.patterns = node.patterns;
  if (node.focused) base.focused = true;
  if (node.enabled === false) base.enabled = false;
  if (node.offscreen) base.offscreen = true;
  if (node.hwnd) base.hwnd = node.hwnd;
  if (node.proc) base.proc = node.proc;
  if (node.sig && level === 'full') base.sig = node.sig;
  if (node.children) base.children = node.children;
  if (node.help) base.help = node.help;
  return base;
}

export function selectTreeMode(nodes, mode) {
  const list = Array.isArray(nodes) ? nodes : [];
  if (mode === 'full') return { nodes: list.map((n) => compactNode(n, 'full')), dropped: 0, mode: 'full' };
  if (mode === 'actionable') {
    const kept = list.filter(nodeIsActionable).map((n) => compactNode(n, 'summary'));
    return { nodes: kept, dropped: list.length - kept.length, mode: 'actionable' };
  }
  const kept = list.filter((n) => nodeIsMeaningful(n) || (n.depth ?? 0) === 0).map((n) => compactNode(n, 'summary'));
  return { nodes: kept, dropped: list.length - kept.length, mode: 'summary' };
}

function makeSignature(node) {
  if (node.sig) return node.sig;
  return [node.role, node.name ?? '', node.aid ?? '', node.depth ?? '', (node.rect ?? []).join(',')].join('|');
}

// 第一次返回全量；之后只返回新增/变化节点与消失的 sig 列表
export class TreeDeltaTracker {
  constructor({ maxGenerations = 8 } = {}) {
    this.sessions = new Map();
    this.maxGenerations = maxGenerations;
    this.generation = 0;
  }

  compute(sessionKey, nodes, { delta = false } = {}) {
    this.generation++;
    const prev = this.sessions.get(sessionKey) ?? null;
    const current = new Map();
    for (const node of nodes) {
      const sig = makeSignature(node);
      current.set(node.id, { sig, node });
    }
    if (!prev || !delta) {
      const result = { delta: false, added: nodes, changed: [], removed: [], unchangedCount: 0, generation: this.generation };
      this._store(sessionKey, current, nodes);
      return result;
    }
    const added = [];
    const changed = [];
    let unchangedCount = 0;
    for (const [id, item] of current) {
      const old = prev.byId.get(id);
      if (!old) added.push(item.node);
      else if (old.sig !== item.sig) changed.push(item.node);
      else unchangedCount++;
    }
    const removed = [];
    for (const [id] of prev.byId) {
      if (!current.has(id)) removed.push(id);
    }
    this._store(sessionKey, current, nodes);
    return { delta: true, added, changed, removed, unchangedCount, generation: this.generation };
  }

  _store(sessionKey, byId, nodes) {
    this.sessions.set(sessionKey, { byId, sigs: new Set(nodes.map(makeSignature)), at: Date.now(), generation: this.generation });
    if (this.sessions.size > this.maxGenerations) {
      const oldest = [...this.sessions.entries()].sort((a, b) => a[1].at - b[1].at)[0];
      if (oldest) this.sessions.delete(oldest[0]);
    }
  }

  reset(sessionKey = null) {
    if (sessionKey == null) this.sessions.clear();
    else this.sessions.delete(sessionKey);
  }

  stats() {
    return { sessions: this.sessions.size, generation: this.generation };
  }
}

// 把任意可 JSON 化的结果整形到 maxBytes 内；不可压缩时返回 spill 引用
export function fitObservation(result, { maxBytes = 0, tools = [], sessionKey = 'default' } = {}) {
  if (!maxBytes || maxBytes <= 0) return { value: result, truncated: false, spilled: null, originalBytes: byteLength(result) };
  const originalBytes = byteLength(result);
  if (originalBytes <= maxBytes) return { value: result, truncated: false, spilled: null, originalBytes };

  // 阶段 1：如果带 nodes 数组，逐步降低节点数与字段
  const candidate = structuredCloneSafe(result);
  if (candidate && typeof candidate === 'object' && Array.isArray(candidate.nodes)) {
    const totalNodes = candidate.nodes.length;
    candidate.__truncatedNodes = true;
    candidate.__originalNodeCount = totalNodes;
    // 用「骨架字节 + 节点平均字节」估算一次应删多少，避免每删一个节点都全量 stringify 的 O(n²)。
    let guard = 0;
    while (candidate.nodes.length > 0 && guard++ < 8) {
      const remaining = byteLength(candidate);
      if (remaining <= maxBytes) break;
      const overhead = byteLength({ ...candidate, nodes: [] });
      const nodeBytes = Math.max(1, remaining - overhead);
      const avg = Math.max(32, nodeBytes / Math.max(1, candidate.nodes.length));
      const over = remaining - maxBytes;
      const drop = Math.max(1, Math.min(candidate.nodes.length, Math.ceil(over / (avg * 0.98))));
      const removed = candidate.nodes.splice(candidate.nodes.length - drop, drop);
      candidate.__droppedNodes = (candidate.__droppedNodes ?? 0) + removed.length;
      if (candidate.nodes.length > 0 && byteLength(candidate) > maxBytes * 2) {
        candidate.nodes = candidate.nodes.map((n) => compactNode(n, 'summary'));
      }
    }
    candidate.__truncatedNodes = true;
    if (byteLength(candidate) <= maxBytes) {
      const finalBytes = byteLength(candidate);
      candidate.__observationBudget = { profile: 'cut', originalBytes, bytes: finalBytes, maxBytes };
      return { value: candidate, truncated: true, spilled: null, originalBytes };
    }
  }

  // 阶段 2：通用裁剪（字符串缩短、数组截断）
  const shrunk = shrinkValue(candidate, maxBytes);
  if (byteLength(shrunk) <= maxBytes) {
    if (shrunk && typeof shrunk === 'object') shrunk.__observationBudget = { profile: 'shrunk', originalBytes, bytes: byteLength(shrunk), maxBytes };
    return { value: shrunk, truncated: true, spilled: null, originalBytes };
  }

  // 阶段 3：落盘 spill，返回摘要 + 引用
  const spilled = writeSpill(result, { tools, sessionKey });
  const envelope = {
    spilled: true,
    spill: spilled.reference,
    originalBytes,
    maxBytes,
    note: '观察结果超过 maxBytes，已完整落盘到 spill 文件；可用更小窗口/更少节点重新观察。',
    summary: summarizeForModel(result),
  };
  return { value: envelope, truncated: true, spilled: spilled.reference, originalBytes };
}

function structuredCloneSafe(value) {
  try { return structuredClone(value); } catch { return JSON.parse(JSON.stringify(value)); }
}

function shrinkValue(value, maxBytes) {
  const total = byteLength(value);
  const ratio = maxBytes / Math.max(1, total);
  if (ratio >= 1) return value;
  const strCap = Math.max(120, Math.floor(4000 * ratio));
  const arrCap = Math.max(2, Math.floor(200 * ratio));
  const walk = (v, depth) => {
    if (depth > 10) return v;
    if (typeof v === 'string') return v.length > strCap ? v.slice(0, strCap) + '…' : v;
    if (Array.isArray(v)) {
      const sliced = v.slice(0, arrCap).map((x) => walk(x, depth + 1));
      if (v.length > arrCap) sliced.push(`[+${v.length - arrCap} items cut]`);
      return sliced;
    }
    if (v && typeof v === 'object') {
      const out = {};
      let count = 0;
      for (const [k, item] of Object.entries(v)) {
        if (count++ > 240) { out.__keysCut = true; break; }
        out[k] = walk(item, depth + 1);
      }
      return out;
    }
    return v;
  };
  return walk(value, 0);
}

export function writeSpill(result, { tools = [], sessionKey = 'default' } = {}) {
  const dir = paths.spillDir();
  fs.mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
  const hash = crypto.createHash('sha1').update(stableStringify({ sessionKey, tool: tools[0] ?? 'obs', t: Date.now() })).digest('hex').slice(0, 8);
  const fileName = `spill-${stamp}-${hash}.json`;
  const file = `${dir}\\${fileName}`;
  const body = JSON.stringify({ meta: { sessionKey, tools, createdAt: new Date().toISOString() }, result }, null, 1);
  if (Buffer.byteLength(body, 'utf8') > MAX_SPILL_BYTES) {
    const cut = body.slice(0, MAX_SPILL_BYTES);
    fs.writeFileSync(file, cut + '\n…[spill truncated at MAX_SPILL_BYTES]', 'utf8');
  } else {
    fs.writeFileSync(file, body, 'utf8');
  }
  return {
    file,
    bytes: Buffer.byteLength(body, 'utf8'),
    reference: { kind: 'spill', file, bytes: Math.min(Buffer.byteLength(body, 'utf8'), MAX_SPILL_BYTES), createdAt: Date.now() },
  };
}

export function summarizeForModel(result) {
  if (!result || typeof result !== 'object') return { type: typeof result };
  const out = {};
  if (Array.isArray(result.nodes)) out.nodeCount = result.nodes.length;
  if (Array.isArray(result.windows)) out.windowCount = result.windows.length;
  if (Array.isArray(result.matches)) out.matchCount = result.matches.length;
  if (Array.isArray(result.lines)) out.lineCount = result.lines.length;
  if (result.stats && typeof result.stats === 'object') out.stats = result.stats;
  if (typeof result.text === 'string') out.textPreview = result.text.slice(0, 400);
  return out;
}

export function observationStatus(limiter, tracker) {
  return {
    treeDelta: tracker.stats(),
    quota: limiter.status().quota,
  };
}

export function readSpill(reference) {
  const file = typeof reference === 'string' ? reference : reference?.file;
  if (!file) return { ok: false, error: 'spill path is required' };
  const spillRoot = path.resolve(paths.spillDir());
  const resolved = path.resolve(file);
  const rel = path.relative(spillRoot, resolved);
  // 先用 path.relative 判断真实包含关系，避免 startsWith 被 ../ 或同前缀目录绕过。
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    return { ok: false, error: 'spill path must be under data spill directory' };
  }
  try {
    const raw = fs.readFileSync(resolved, 'utf8');
    return { ok: true, file, bytes: Buffer.byteLength(raw, 'utf8'), content: raw };
  } catch (error) {
    return { ok: false, error: error.message };
  }
}

export function sweepSpill(retentionMs, now = Date.now()) {
  let removed = 0;
  let names;
  try { names = fs.readdirSync(paths.spillDir()); } catch { return 0; }
  for (const name of names) {
    if (!name.startsWith('spill-')) continue;
    const file = `${paths.spillDir()}\\${name}`;
    try {
      const st = fs.statSync(file);
      if (st.isFile() && now - st.mtimeMs > retentionMs) { fs.rmSync(file, { force: true }); removed++; }
    } catch { /* 并发删除 */ }
  }
  return removed;
}