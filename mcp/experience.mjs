// 星弦 · 自学习 / 经验库（默认关闭，opt-in 后才记录与注入）
// 经验是“可解释、可删除、可导出”的轻量 JSONL：
//  - 只保存成功/失败任务摘要、使用过的工具序列、可复用提示（tips）与标签，不保存 screenshot 数据与凭据。
//  - 记录前做敏感字段脱敏与长度截断；单条记录有字符上限；总条数超限按权重+新旧淘汰。
//  - 召回用关键词倒排索引 + 时间衰减 + 反馈加减权，输出简洁的“经验提示”注入 system prompt 或工具描述。
//  - 所有写入/清理需要 opt-in 开启；关闭状态下只允许只读查询与显式删除。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { ERROR_CODES, XxError } from './errors.mjs';
import { paths, readJsonSafe, atomicWriteJson } from './paths.mjs';

export const EXPERIENCE_LIMITS = Object.freeze({
  maxEntries: 500,
  maxQueryResults: 8,
  maxPromptChars: 2400,
  maxTextChars: 800,
  maxTags: 12,
  halfLifeDays: 30,
});

const SECRET_PATTERNS = [
  /(password|passwd|pwd)\s*[:=]\s*\S+/gi,
  /(token|secret|api[-_]?key|authorization)\s*[:=]\s*\S+/gi,
  /Bearer\s+[A-Za-z0-9._~+/=-]{8,}/g,
  /\b[A-Za-z0-9+/]{32,}={0,2}\b/g,
];

export function sanitizeExperienceText(text, maxLen = EXPERIENCE_LIMITS.maxTextChars) {
  let s = String(text ?? '');
  for (const re of SECRET_PATTERNS) s = s.replace(re, '[已脱敏]');
  s = s.replace(/\s+/g, ' ').trim();
  if (s.length > maxLen) s = `${s.slice(0, maxLen - 1)}…`;
  return s;
}

export function tokenizeExperience(text) {
  const out = new Set();
  const s = String(text ?? '').toLowerCase();
  for (const m of s.matchAll(/[a-z0-9_.-]{2,}/g)) out.add(m[0]);
  for (const m of s.matchAll(/[\u4e00-\u9fff]{1,4}/g)) {
    const seg = m[0];
    out.add(seg);
    for (let i = 0; i < seg.length - 1; i++) out.add(seg.slice(i, i + 2));
  }
  return [...out].slice(0, 80);
}

export function scoreExperience(entry, queryTokens, now, { halfLifeDays = EXPERIENCE_LIMITS.halfLifeDays } = {}) {
  if (!queryTokens || queryTokens.length === 0) return 0;
  const hay = new Set(tokenizeExperience(`${entry.task} ${entry.summary || ''} ${(entry.tags || []).join(' ')} ${(entry.tools || []).join(' ')} ${entry.tips || ''}`));
  let overlap = 0;
  for (const t of queryTokens) if (hay.has(t)) overlap += t.length >= 4 ? 2 : 1;
  if (overlap === 0) return 0;
  const ageDays = Math.max(0, (now - (entry.updatedAt || entry.createdAt || now)) / 86400000);
  const recency = Math.pow(0.5, ageDays / Math.max(1, halfLifeDays));
  const feedbackWeight = 1 + Math.max(-0.8, Math.min(1.2, (entry.score || 0) * 0.25));
  const successWeight = entry.success === false ? 0.65 : 1;
  return overlap * recency * feedbackWeight * successWeight;
}

export class ExperienceStore {
  constructor({ dir = paths.experiencesDir(), enabled = false, now = () => Date.now() } = {}) {
    this.dir = dir;
    this.file = path.join(dir, 'experiences.jsonl');
    this.configFile = path.join(dir, 'config.json');
    this.indexFile = path.join(dir, 'index.json');
    this.now = now;
    this._enabled = enabled === true;
    this._cache = null;
    this._index = null;
  }

  _loadConfig() {
    const cfg = readJsonSafe(this.configFile, {});
    if (cfg && typeof cfg.enabled === 'boolean') this._enabled = cfg.enabled;
    return { enabled: this._enabled };
  }

  isEnabled() { return this._enabled; }

  setEnabled(enabled, { source = 'api' } = {}) {
    this._enabled = enabled === true;
    fs.mkdirSync(this.dir, { recursive: true });
    atomicWriteJson(this.configFile, { enabled: this._enabled, updatedAt: this.now(), source });
    return { ok: true, enabled: this._enabled };
  }

  _readAll() {
    if (this._cache) return this._cache;
    let raw = '';
    try { raw = fs.readFileSync(this.file, 'utf8'); } catch { this._cache = []; return this._cache; }
    const entries = [];
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const entry = JSON.parse(line);
        if (entry && typeof entry.id === 'string' && typeof entry.task === 'string') entries.push(entry);
      } catch { /* 损坏行跳过，保留其余经验 */ }
    }
    this._cache = entries;
    return entries;
  }

  _writeAll(entries) {
    fs.mkdirSync(this.dir, { recursive: true });
    const body = entries.map((e) => JSON.stringify(e)).join('\n') + (entries.length ? '\n' : '');
    const tmp = `${this.file}.${process.pid}.${Math.random().toString(36).slice(2, 6)}.tmp`;
    fs.writeFileSync(tmp, body, 'utf8');
    try { fs.renameSync(tmp, this.file); } catch (error) {
      try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
      throw error;
    }
    this._cache = entries;
    this._index = null;
  }

  _rebuildIndex(entries) {
    const inv = new Map();
    for (const entry of entries) {
      const toks = tokenizeExperience(`${entry.task} ${entry.summary || ''} ${(entry.tags || []).join(' ')} ${(entry.tools || []).join(' ')} ${entry.tips || ''}`);
      for (const t of toks) {
        if (!inv.has(t)) inv.set(t, new Set());
        inv.get(t).add(entry.id);
      }
    }
    const index = { builtAt: this.now(), count: entries.length, terms: {} };
    for (const [term, ids] of inv) if (ids.size <= 200) index.terms[term] = [...ids];
    this._index = index;
    return index;
  }

  _candidateIds(queryTokens) {
    const entries = this._readAll();
    const index = this._index || this._rebuildIndex(entries);
    const ids = new Set();
    for (const t of queryTokens) {
      const list = index.terms?.[t];
      if (list) for (const id of list) ids.add(id);
    }
    if (ids.size === 0) return entries.map((e) => e.id);
    return [...ids];
  }

  add({ task, summary = '', tools = [], success = true, durationMs = null, tags = [], tips = '', source = 'manual', score = 0 } = {}) {
    if (!this._enabled) throw new XxError(ERROR_CODES.POLICY_DENIED, 'experience learning is disabled (opt-in required)', { hint: '由用户在设置/API /experience 中显式开启 learning 后再记录。' });
    const cleanTask = sanitizeExperienceText(task, 160);
    if (!cleanTask) throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, 'experience task is required');
    const entry = {
      id: `exp-${crypto.randomBytes(6).toString('hex')}`,
      task: cleanTask,
      summary: sanitizeExperienceText(summary, EXPERIENCE_LIMITS.maxTextChars),
      tools: Array.isArray(tools) ? tools.filter((t) => typeof t === 'string').slice(0, 40).map((t) => t.slice(0, 40)) : [],
      success: success !== false,
      durationMs: Number.isFinite(Number(durationMs)) ? Math.max(0, Math.round(Number(durationMs))) : null,
      tags: Array.isArray(tags) ? tags.map((t) => sanitizeExperienceText(t, 32)).filter(Boolean).slice(0, EXPERIENCE_LIMITS.maxTags) : tokenizeExperience(task).slice(0, 6),
      tips: sanitizeExperienceText(tips, 400),
      source: sanitizeExperienceText(source, 40),
      score: Number.isFinite(Number(score)) ? Math.max(-5, Math.min(5, Number(score))) : 0,
      createdAt: this.now(),
      updatedAt: this.now(),
    };
    const entries = [...this._readAll(), entry];
    this._writeAll(this._prune(entries));
    return entry;
  }

  _prune(entries) {
    if (entries.length <= EXPERIENCE_LIMITS.maxEntries) return entries;
    const sorted = [...entries].sort((a, b) => {
      const wa = (1 + Math.max(-0.8, Math.min(1.2, (a.score || 0) * 0.25))) * (a.updatedAt || 0);
      const wb = (1 + Math.max(-0.8, Math.min(1.2, (b.score || 0) * 0.25))) * (b.updatedAt || 0);
      return wb - wa;
    });
    return sorted.slice(0, EXPERIENCE_LIMITS.maxEntries).map((e) => ({ ...e }));
  }

  get(id) {
    return this._readAll().find((e) => e.id === id) || null;
  }

  feedback(id, delta = 1, note = '') {
    const entries = this._readAll();
    const idx = entries.findIndex((e) => e.id === id);
    if (idx < 0) throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, `experience not found: ${id}`);
    const d = Number(delta);
    if (!Number.isFinite(d)) throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, 'feedback delta must be numeric');
    const entry = { ...entries[idx] };
    entry.score = Math.max(-5, Math.min(5, (entry.score || 0) + Math.max(-2, Math.min(2, d))));
    entry.updatedAt = this.now();
    if (note) entry.lastFeedback = sanitizeExperienceText(note, 200);
    entries[idx] = entry;
    if (this._enabled) this._writeAll(entries); else throw new XxError(ERROR_CODES.POLICY_DENIED, 'experience learning is disabled');
    return entry;
  }

  delete(id) {
    const entries = this._readAll();
    const next = entries.filter((e) => e.id !== id);
    if (next.length === entries.length) return { deleted: false };
    this._writeAll(next);
    return { deleted: true };
  }

  clear() {
    const before = this._readAll().length;
    this._writeAll([]);
    return { cleared: before };
  }

  list({ limit = 50 } = {}) {
    const max = Math.max(1, Math.min(EXPERIENCE_LIMITS.maxEntries, Number(limit) || 50));
    return [...this._readAll()].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)).slice(0, max);
  }

  search(query, { limit = EXPERIENCE_LIMITS.maxQueryResults } = {}) {
    const q = String(query ?? '').trim();
    const now = this.now();
    const tokens = tokenizeExperience(q);
    const entries = this._readAll();
    const max = Math.max(1, Math.min(EXPERIENCE_LIMITS.maxQueryResults, Number(limit) || EXPERIENCE_LIMITS.maxQueryResults));
    if (!q) return [...entries].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)).slice(0, max).map((e) => ({ ...e, relevance: 0 }));
    const byId = new Map(entries.map((e) => [e.id, e]));
    const ids = this._candidateIds(tokens);
    const scored = [];
    for (const id of ids) {
      const e = byId.get(id);
      if (!e) continue;
      const s = scoreExperience(e, tokens, now);
      if (s > 0) scored.push({ ...e, relevance: Number(s.toFixed(4)) });
    }
    scored.sort((a, b) => b.relevance - a.relevance || (b.updatedAt || 0) - (a.updatedAt || 0));
    return scored.slice(0, max);
  }

  buildPromptContext(query, { maxChars = EXPERIENCE_LIMITS.maxPromptChars, limit = 5 } = {}) {
    const hits = this.search(query, { limit });
    if (hits.length === 0) return '';
    const lines = ['[星弦经验提示] 以下历史经验仅供参考，执行前请用当前界面/工具结果重新确认：'];
    let used = lines[0].length;
    for (const h of hits) {
      const tag = h.tags?.length ? `#${h.tags.slice(0, 3).join(' #')}` : '';
      const line = `- (${h.success ? '成功' : '失败教训'}) ${h.task}${h.tips ? ` → ${h.tips}` : h.summary ? ` → ${h.summary}` : ''} ${tag}`.trim();
      if (used + line.length + 1 > maxChars) break;
      lines.push(line);
      used += line.length + 1;
    }
    if (lines.length === 1) return '';
    return lines.join('\n');
  }

  augmentToolDescription(toolName, baseDescription, query = '') {
    if (!this._enabled) return baseDescription;
    const hits = this.search(query || toolName, { limit: 3 }).filter((h) => (h.tools || []).includes(toolName) || !query);
    if (hits.length === 0) return baseDescription;
    const tips = hits.map((h) => h.tips || h.summary).filter(Boolean).slice(0, 2);
    if (!tips.length) return baseDescription;
    return `${baseDescription}\n经验提示：${tips.join('；')}`.slice(0, 1800);
  }

  buildIndex() {
    const entries = this._readAll();
    const index = this._rebuildIndex(entries);
    fs.mkdirSync(this.dir, { recursive: true });
    atomicWriteJson(this.indexFile, { builtAt: index.builtAt, count: index.count, termCount: Object.keys(index.terms).length });
    return { ok: true, count: index.count, termCount: Object.keys(index.terms).length };
  }

  export({ format = 'json' } = {}) {
    const entries = this._readAll();
    if (format === 'jsonl') return entries.map((e) => JSON.stringify(e)).join('\n');
    return JSON.stringify({ format: 'xingxian-experience/1', exportedAt: this.now(), count: entries.length, entries }, null, 2);
  }

  import(entries, { merge = true } = {}) {
    if (!this._enabled) throw new XxError(ERROR_CODES.POLICY_DENIED, 'experience learning is disabled');
    if (!Array.isArray(entries)) throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, 'import expects an array');
    const existing = merge ? this._readAll() : [];
    const ids = new Set(existing.map((e) => e.id));
    const added = [];
    for (const raw of entries.slice(0, EXPERIENCE_LIMITS.maxEntries)) {
      if (!raw || typeof raw.task !== 'string') continue;
      const entry = {
        id: typeof raw.id === 'string' && /^exp-[a-z0-9]{6,24}$/i.test(raw.id) && !ids.has(raw.id) ? raw.id : `exp-${crypto.randomBytes(6).toString('hex')}`,
        task: sanitizeExperienceText(raw.task, 160),
        summary: sanitizeExperienceText(raw.summary || '', EXPERIENCE_LIMITS.maxTextChars),
        tools: Array.isArray(raw.tools) ? raw.tools.slice(0, 40).map((t) => String(t).slice(0, 40)) : [],
        success: raw.success !== false,
        durationMs: Number.isFinite(Number(raw.durationMs)) ? Number(raw.durationMs) : null,
        tags: Array.isArray(raw.tags) ? raw.tags.slice(0, EXPERIENCE_LIMITS.maxTags).map((t) => sanitizeExperienceText(t, 32)) : [],
        tips: sanitizeExperienceText(raw.tips || '', 400),
        source: 'import',
        score: Number.isFinite(Number(raw.score)) ? Number(raw.score) : 0,
        createdAt: Number(raw.createdAt) || this.now(),
        updatedAt: this.now(),
      };
      if (!entry.task) continue;
      ids.add(entry.id);
      added.push(entry);
    }
    this._writeAll(this._prune([...existing, ...added]));
    return { ok: true, added: added.length, total: this._readAll().length };
  }

  recordFromRun({ task, steps = [], success = true, durationMs = null, tips = '', tags = [] } = {}) {
    if (!this._enabled) return null;
    const tools = [...new Set((steps || []).map((s) => s?.tool).filter((t) => typeof t === 'string'))];
    const summary = (steps || []).slice(0, 6).map((s) => `${s.tool}(${Object.keys(s.args || {}).slice(0, 3).join(',')})`).join(' → ');
    return this.add({ task, summary, tools, success, durationMs, tags, tips, source: 'run' });
  }
}