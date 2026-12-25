// 星弦 · 录制 / 回放（录制工具调用为可参数化工作流，回放仍走完整策略/审批/审计链路）
// 设计原则：
//  1. 录制只记录“已成功执行”的工具步骤，不记录 grant 字段；敏感参数默认脱敏为 {{param:key}}。
//  2. 录制有事件数/时长上限，达到上限自动停止并标记 truncated，防止无限增长。
//  3. 回放不绕过 server 策略：由 server 注入 executeStep 回调逐条调用 handleToolCall。
//  4. 失败恢复：单步失败返回 failedStep 与已完成步骤，可选 continueOnError 继续并汇总。
//  5. 录制保存为 WorkflowStore 可读的模板（保留 {{param}} 占位符），并可再次编辑参数集。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { ERROR_CODES, XxError } from './errors.mjs';
import { paths, readJsonSafe, atomicWriteJson } from './paths.mjs';
import { WorkflowStore, validateWorkflowName, substituteParams } from './workflow/store.mjs';

export const RECORDING_LIMITS = Object.freeze({
  maxEvents: 500,
  maxDurationMs: 30 * 60_000,
  maxRecordings: 100,
  maxArgsBytes: 64 * 1024,
  maxReplaySteps: 500,
  maxRetriesPerStep: 3,
});

const SECRET_KEY_RE = /(password|passwd|secret|token|api[-_]?key|authorization|cookie|credential|clipboard|text|value)/i;
const SENSITIVE_TOOLS = new Set(['terminal', 'clipboard', 'type_text', 'set_value', 'registry', 'service']);

export function redactArgValue(key, value, { redactText = true } = {}) {
  if (value == null) return value;
  if (typeof value === 'string') {
    if (SECRET_KEY_RE.test(key) && redactText) return '{{param:secret}}';
    if (value.length > 2000) return `{{large:${value.length}}}`;
    return value;
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) return value.slice(0, 200).map((v) => redactArgValue(key, v, { redactText }));
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (k === 'grant' || k === '__xx_grant') continue;
      out[k] = redactArgValue(k, v, { redactText });
    }
    return out;
  }
  return String(value);
}

export function sanitizeRecordedArgs(tool, args, options = {}) {
  const clean = redactArgValue('args', args && typeof args === 'object' ? args : {}, options);
  if (!clean || typeof clean !== 'object' || Array.isArray(clean)) return {};
  delete clean.grant;
  delete clean[`__xx_grant`];
  if (SENSITIVE_TOOLS.has(tool) && options.redactSensitiveTools !== false) {
    if (tool === 'terminal' && typeof clean.command === 'string') clean.command = '{{param:command}}';
    if (tool === 'clipboard' && clean.action === 'set') clean.text = '{{param:clipboardText}}';
  }
  return clean;
}

export function validateRecordingName(name) {
  return validateWorkflowName(name);
}

export function validateTimeline(timeline, { maxSteps = RECORDING_LIMITS.maxSteps } = {}) {
  if (!Array.isArray(timeline)) throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, 'timeline must be an array');
  if (timeline.length === 0) throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, 'timeline is empty');
  if (timeline.length > maxSteps) throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, `timeline exceeds ${maxSteps} steps`);
  const seenRefs = new Set();
  for (let i = 0; i < timeline.length; i++) {
    const step = timeline[i];
    if (!step || typeof step !== 'object') throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, `step ${i} must be an object`);
    if (typeof step.tool !== 'string' || !/^[a-z_]+$/.test(step.tool)) throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, `step ${i} invalid tool`);
    if (step.ref !== undefined) {
      if (typeof step.ref !== 'string' || !/^[A-Za-z][A-Za-z0-9_-]{0,64}$/.test(step.ref)) throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, `step ${i} invalid ref`);
      if (seenRefs.has(step.ref)) throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, `duplicate step ref: ${step.ref}`);
      seenRefs.add(step.ref);
    }
    if (step.args !== undefined && (typeof step.args !== 'object' || Array.isArray(step.args))) throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, `step ${i} args must be an object`);
  }
  return true;
}

export function extractParamNames(timeline) {
  const names = new Set();
  const walk = (v) => {
    if (typeof v === 'string') {
      const re = /\{\{\s*param:([A-Za-z0-9_.-]+)\s*\}\}/g;
      let m;
      while ((m = re.exec(v))) names.add(m[1]);
      return;
    }
    if (Array.isArray(v)) { for (const x of v) walk(x); return; }
    if (v && typeof v === 'object') for (const x of Object.values(v)) walk(x);
  };
  walk(timeline);
  return [...names].sort();
}

export function parameterizeTimeline(timeline, { pathParams = true } = {}) {
  const names = extractParamNames(timeline);
  for (const n of names) {
    if (!/^[A-Za-z0-9_.-]+$/.test(n)) throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, `invalid param name ${n}`);
  }
  const used = new Set(names);
  const nextName = (base) => {
    let name = base;
    let i = 2;
    while (used.has(name)) name = `${base}${i++}`;
    used.add(name);
    return name;
  };
  const clone = JSON.parse(JSON.stringify(timeline));
  if (pathParams) {
    const walk = (obj) => {
      for (const [k, v] of Object.entries(obj)) {
        if (typeof v === 'string' && /[\\/]/.test(v) && k !== 'tool' && !v.includes('{{')) {
          const param = nextName(k === 'path' ? 'path' : k);
          obj[k] = `{{param:${param}}}`;
        } else if (v && typeof v === 'object') walk(v);
      }
    };
    for (const step of clone) if (step.args && typeof step.args === 'object') walk(step.args);
  }
  return { timeline: clone, params: extractParamNames(clone) };
}

export function materializeTimeline(timeline, params = {}) {
  const expanded = JSON.parse(JSON.stringify(timeline));
  const missing = [];
  const walk = (obj) => {
    for (const [k, v] of Object.entries(obj)) {
      if (typeof v === 'string') {
        const m = /^\{\{\s*param:([A-Za-z0-9_.-]+)\s*\}\}$/.exec(v.trim());
        if (m) {
          if (params[m[1]] === undefined || params[m[1]] === null) missing.push(m[1]);
          else obj[k] = params[m[1]];
          continue;
        }
        obj[k] = v.replace(/\{\{\s*param:([A-Za-z0-9_.-]+)\s*\}\}/g, (all, name) => {
          if (params[name] === undefined || params[name] === null) { missing.push(name); return all; }
          return String(params[name]);
        });
      } else if (v && typeof v === 'object') walk(v);
    }
  };
  for (const step of expanded) if (step.args && typeof step.args === 'object') walk(step.args);
  if (missing.length) throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, `missing recording params: ${[...new Set(missing)].join(', ')}`, { hint: '传入 params 补齐占位符。' });
  return expanded;
}

export class RecordingStore {
  constructor({ dir = paths.recordingsDir() } = {}) {
    this.dir = dir;
  }
  ensure() { fs.mkdirSync(this.dir, { recursive: true }); }
  file(name) {
    const safe = validateRecordingName(name);
    const p = path.join(this.dir, `${safe}.json`);
    const rel = path.relative(this.dir, p);
    if (rel.startsWith('..') || path.isAbsolute(rel)) throw new XxError(ERROR_CODES.PATH_DENIED, 'recording path escapes store');
    return p;
  }
  save(doc) {
    this.ensure();
    const p = this.file(doc.name);
    const payload = { ...doc, updatedAt: Date.now() };
    atomicWriteJson(p, payload);
    return payload;
  }
  get(name) {
    const p = this.file(name);
    const doc = readJsonSafe(p, null);
    if (!doc) throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, `recording not found: ${name}`);
    return doc;
  }
  delete(name) {
    const p = this.file(name);
    if (!fs.existsSync(p)) return { deleted: false };
    fs.unlinkSync(p);
    return { deleted: true };
  }
  list() {
    let files = [];
    try { files = fs.readdirSync(this.dir).filter((f) => f.endsWith('.json')).sort(); } catch { return []; }
    const out = [];
    for (const f of files.slice(0, RECORDING_LIMITS.maxRecordings)) {
      const doc = readJsonSafe(path.join(this.dir, f), null);
      if (!doc || !doc.name) continue;
      out.push({
        name: doc.name,
        description: doc.description ?? '',
        stepCount: Array.isArray(doc.timeline) ? doc.timeline.length : 0,
        params: Array.isArray(doc.params) ? doc.params : extractParamNames(doc.timeline ?? []),
        createdAt: doc.createdAt ?? null,
        updatedAt: doc.updatedAt ?? null,
        durationMs: doc.durationMs ?? null,
        truncated: doc.truncated === true,
        tags: Array.isArray(doc.tags) ? doc.tags : [],
      });
    }
    return out;
  }
}

export class RecorderManager {
  constructor({ store = new RecordingStore(), now = () => Date.now(), hooks = {} } = {}) {
    this.store = store;
    this.now = now;
    this.hooks = hooks;
    this.session = null;
    this.lastFinished = null;
  }

  start({ name, description = '', tags = [], maxEvents = RECORDING_LIMITS.maxEvents, maxDurationMs = RECORDING_LIMITS.maxDurationMs, includeObserve = false, redactText = true } = {}) {
    if (this.session) throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, `recording already active: ${this.session.id}`, { hint: '先 batch(recording.action="stop")。' });
    const safeMaxEvents = Math.max(1, Math.min(RECORDING_LIMITS.maxEvents, Number(maxEvents) || RECORDING_LIMITS.maxEvents));
    const safeMaxDuration = Math.max(1000, Math.min(RECORDING_LIMITS.maxDurationMs, Number(maxDurationMs) || RECORDING_LIMITS.maxDurationMs));
    this.session = {
      id: `rec-${crypto.randomBytes(5).toString('hex')}`,
      name: name ? validateRecordingName(name) : '',
      description: String(description ?? '').slice(0, 300),
      tags: Array.isArray(tags) ? tags.slice(0, 12).map(String) : [],
      startedAt: this.now(),
      lastEventAt: this.now(),
      maxEvents: safeMaxEvents,
      maxDurationMs: safeMaxDuration,
      includeObserve: includeObserve === true,
      redactText: redactText !== false,
      events: [],
      truncated: false,
      truncatedReason: null,
    };
    return this.status();
  }

  status() {
    const s = this.session;
    return {
      ok: true,
      recording: !!s,
      active: !!s,
      session: s ? {
        id: s.id,
        name: s.name,
        startedAt: s.startedAt,
        durationMs: this.now() - s.startedAt,
        eventCount: s.events.length,
        maxEvents: s.maxEvents,
        maxDurationMs: s.maxDurationMs,
        truncated: s.truncated,
        truncatedReason: s.truncatedReason,
      } : null,
      lastFinished: this.lastFinished,
      recordings: this.store.list(),
    };
  }

  _expireIfNeeded() {
    const s = this.session;
    if (!s) return false;
    if (this.now() - s.startedAt > s.maxDurationMs && !s.truncated) {
      s.truncated = true;
      s.truncatedReason = 'max-duration';
    }
    if (s.events.length >= s.maxEvents && !s.truncated) {
      s.truncated = true;
      s.truncatedReason = 'max-events';
    }
    return s.truncated;
  }

  record(tool, args, resultMeta = {}) {
    const s = this.session;
    if (!s) return { recorded: false, reason: 'not-recording' };
    if (this._expireIfNeeded()) return { recorded: false, reason: s.truncatedReason };
    if (!s.includeObserve && ['health', 'snapshot', 'accessibility_tree', 'list_windows', 'find', 'element_info', 'ocr', 'screenshot', 'wait_for', 'wait', 'tools', 'audit', 'safety_mode'].includes(tool)) {
      return { recorded: false, reason: 'observe-skipped' };
    }
    if (typeof tool !== 'string' || !tool) return { recorded: false, reason: 'no-tool' };
    const cleanArgs = sanitizeRecordedArgs(tool, args, { redactText: s.redactText });
    const size = Buffer.byteLength(JSON.stringify(cleanArgs));
    if (size > RECORDING_LIMITS.maxArgsBytes) {
      s.truncated = true;
      s.truncatedReason = 'args-too-large';
      return { recorded: false, reason: 'args-too-large' };
    }
    const step = { index: s.events.length, tool, args: cleanArgs, at: this.now() - s.startedAt };
    if (resultMeta && resultMeta.ok === true) step.ok = true;
    s.events.push(step);
    s.lastEventAt = this.now();
    if (s.events.length >= s.maxEvents) {
      s.truncated = true;
      s.truncatedReason = 'max-events';
    }
    return { recorded: true, eventCount: s.events.length };
  }

  stop({ name = '', save = false, parameterize = false, description = '', tags = [] } = {}) {
    const s = this.session;
    if (!s) throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, 'no active recording');
    this.session = null;
    const title = validateRecordingName(name || s.name || `rec-${new Date(this.now()).toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)}`);
    let timeline = s.events.map((e) => ({ tool: e.tool, args: e.args }));
    let params = [];
    if (parameterize) {
      const res = parameterizeTimeline(timeline);
      timeline = res.timeline;
      params = res.params;
    }
    const doc = {
      format: 'xingxian-recording/1',
      name: title,
      description: description || s.description,
      tags: Array.isArray(tags) && tags.length ? tags.slice(0, 12) : s.tags,
      createdAt: s.startedAt,
      durationMs: this.now() - s.startedAt,
      eventCount: timeline.length,
      truncated: s.truncated,
      truncatedReason: s.truncatedReason,
      params,
      timeline,
    };
    if (timeline.length > 0) validateTimeline(timeline);
    if (save && timeline.length > 0) this.store.save(doc);
    this.lastFinished = { name: title, eventCount: timeline.length, truncated: s.truncated, saved: save === true };
    return { ok: true, stopped: true, saved: save === true, recording: doc, params };
  }

  load(name) {
    return this.store.get(name);
  }

  edit(name, { addStep = null, removeIndex = null, updateStep = null, description = null, tags = null } = {}) {
    const doc = this.store.get(name);
    let timeline = Array.isArray(doc.timeline) ? JSON.parse(JSON.stringify(doc.timeline)) : [];
    if (removeIndex !== null && Number.isInteger(Number(removeIndex))) {
      const idx = Number(removeIndex);
      if (idx < 0 || idx >= timeline.length) throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, `removeIndex out of range: ${idx}`);
      timeline.splice(idx, 1);
    }
    if (addStep) {
      if (!addStep.tool) throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, 'addStep.tool required');
      timeline.push({ tool: addStep.tool, args: addStep.args && typeof addStep.args === 'object' ? addStep.args : {} });
    }
    if (updateStep && Number.isInteger(Number(updateStep.index))) {
      const idx = Number(updateStep.index);
      if (idx < 0 || idx >= timeline.length) throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, `updateStep.index out of range: ${idx}`);
      timeline[idx] = { tool: updateStep.tool || timeline[idx].tool, args: updateStep.args && typeof updateStep.args === 'object' ? updateStep.args : timeline[idx].args };
    }
    validateTimeline(timeline);
    const next = { ...doc, timeline, params: extractParamNames(timeline), description: description ?? doc.description ?? '', tags: tags ?? doc.tags ?? [] };
    return this.store.save(next);
  }

  async replay({ name, params = {}, continueOnError = false, retries = 0, dryRun = false, executeStep }) {
    if (typeof executeStep !== 'function' && !dryRun) throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, 'replay requires executeStep callback');
    const doc = this.store.get(name);
    const timeline = materializeTimeline(doc.timeline, params);
    validateTimeline(timeline);
    const maxRetries = Math.max(0, Math.min(RECORDING_LIMITS.maxRetriesPerStep, Number(retries) || 0));
    const started = this.now();
    const results = [];
    let failedStep = null;
    for (let i = 0; i < timeline.length; i++) {
      if (i >= RECORDING_LIMITS.maxReplaySteps) { failedStep = { index: i, error: 'max replay steps exceeded' }; break; }
      const step = timeline[i];
      if (dryRun) { results.push({ index: i, tool: step.tool, ok: true, dryRun: true }); continue; }
      let lastErr = null;
      let ok = false;
      let attemptsUsed = 0;
      let response = null;
      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        attemptsUsed = attempt + 1;
        try {
          response = await executeStep(step.tool, step.args, { index: i, replayName: doc.name, attempt });
          ok = !(response && response.isError === true);
          if (ok) break;
          lastErr = response?.error || response?.message || 'step returned isError';
        } catch (error) {
          lastErr = error?.message || String(error);
        }
      }
      results.push({ index: i, tool: step.tool, ok, attempts: attemptsUsed, error: ok ? undefined : lastErr });
      if (!ok) {
        failedStep = { index: i, tool: step.tool, error: lastErr };
        if (!continueOnError) break;
      }
    }
    return {
      ok: failedStep === null,
      tool: 'batch',
      action: 'recording.replay',
      name: doc.name,
      dryRun: dryRun === true,
      totalSteps: timeline.length,
      completed: results.filter((r) => r.ok).length,
      failed: results.filter((r) => !r.ok).length,
      failedStep,
      results,
      durationMs: this.now() - started,
    };
  }

  async saveAsWorkflow(name, workflowName, { description = '', params = {}, overwrite = false } = {}) {
    const doc = this.store.get(name);
    const timeline = materializeTimeline(doc.timeline, params);
    const store = new WorkflowStore({ dir: paths.workflowsDir() });
    const saved = store.save(workflowName, {
      description: description || doc.description || `录制工作流：${doc.name}`,
      steps: timeline.map((s) => ({ tool: s.tool, args: s.args })),
      overwrite: overwrite === true,
    });
    return { ok: true, workflow: saved };
  }
}