// 星弦 · 工作流存储（batch save/run）
// 文件位于 <dataRoot>/workflows/<name>.json；名字白名单字符；不可覆盖保留名；steps 只允许已知工具。

import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { paths, atomicWriteJson, readJsonSafe } from '../paths.mjs';
import { TOOL_NAMES } from '../catalog.mjs';
import { ERROR_CODES, XxError } from '../errors.mjs';
import { stableStringify } from '../protocol.mjs';

export const WORKFLOW_NAME_RE = /^[A-Za-z0-9\u4e00-\u9fff][A-Za-z0-9_\-\u4e00-\u9fff]{0,63}$/;
export const MAX_WORKFLOW_STEPS = 200;
export const MAX_WORKFLOWS = 200;

export function validateWorkflowName(name) {
  const n = String(name ?? '').trim();
  if (!WORKFLOW_NAME_RE.test(n)) {
    throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, `invalid workflow name "${name}": use 1-64 letters/digits/underscore/hyphen/CJK`, { hint: '名字不能包含路径分隔符或 ..' });
  }
  return n;
}

export function validateWorkflowSteps(steps) {
  if (!Array.isArray(steps) || steps.length === 0) throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, 'workflow steps must be a non-empty array');
  if (steps.length > MAX_WORKFLOW_STEPS) throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, `workflow exceeds ${MAX_WORKFLOW_STEPS} steps`);
  const out = [];
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    if (!step || typeof step !== 'object') throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, `workflow step ${i} is not an object`);
    const tool = String(step.tool ?? step.name ?? '');
    if (!TOOL_NAMES.includes(tool)) throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, `workflow step ${i}: unknown tool "${tool}"`);
    if (tool === 'batch') throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, 'workflow cannot nest batch steps');
    if (Object.hasOwn(step, '__xxGrant') || Object.hasOwn(step.args ?? {}, '__xxGrant')) {
      throw new XxError(ERROR_CODES.POLICY_DENIED, 'workflow step contains reserved grant field');
    }
    const args = step.args && typeof step.args === 'object' ? step.args : {};
    const entry = { tool, args };
    if (typeof step.expect === 'string') entry.expect = step.expect.slice(0, 500);
    if (typeof step.target === 'string') entry.target = step.target.slice(0, 500);
    if (typeof step.delayMs === 'number') entry.delayMs = Math.min(10_000, Math.max(0, Math.round(step.delayMs)));
    if (typeof step.optional === 'boolean') entry.optional = step.optional;
    out.push(entry);
  }
  return out;
}

// 展开 workflow.run 并生成审批绑定摘要：绑定 workflow 名、版本(updatedAt)、定义 digest 与展开后步骤 digest。
// Host 审批与 MCP server 执行前各自计算同一 bindingDigest；任一文件被替换/步骤变化都会导致摘要不一致。
export function buildWorkflowApprovalBinding(args, store) {
  const run = args?.workflow?.run;
  if (!run) return null;
  const name = validateWorkflowName(run);
  const doc = store.get(name);
  const expanded = substituteParams(doc.steps ?? [], args.workflow.params ?? {});
  if (!Array.isArray(expanded) || expanded.length === 0) {
    throw new XxError(ERROR_CODES.WORKFLOW_ERROR, `workflow "${name}" expands to zero steps`);
  }
  const stepsDigest = workflowDigest(expanded);
  const bindingDigest = crypto.createHash('sha256').update(stableStringify({
    workflow: doc.name ?? name,
    workflowDigest: doc.digest ?? workflowDigest(doc.steps ?? []),
    version: doc.updatedAt ?? null,
    stepsDigest,
    steps: expanded,
  })).digest('hex');
  return { name: doc.name ?? name, doc, expanded, stepsDigest, bindingDigest };
}

const PLACEHOLDER_RE = /\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g;

export function substituteParams(value, params = {}) {
  if (typeof value === 'string') {
    const exact = /^\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}$/.exec(value);
    if (exact) {
      const key = exact[1];
      if (!Object.prototype.hasOwnProperty.call(params, key)) {
        throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, `workflow parameter "${key}" is missing`);
      }
      return params[key];
    }
    return value.replace(PLACEHOLDER_RE, (_, key) => {
      if (!Object.prototype.hasOwnProperty.call(params, key)) {
        throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, `workflow parameter "${key}" is missing`);
      }
      const v = params[key];
      return typeof v === 'string' ? v : stableStringify(v);
    });
  }
  if (Array.isArray(value)) return value.map((item) => substituteParams(item, params));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = substituteParams(v, params);
    return out;
  }
  return value;
}

export function workflowDigest(steps) {
  return crypto.createHash('sha256').update(stableStringify(steps)).digest('hex');
}

export function hasTemplatePlaceholders(value) {
  if (typeof value === 'string') return /\{\{\s*[A-Za-z0-9_.-]+\s*\}\}/.test(value);
  if (Array.isArray(value)) return value.some((item) => hasTemplatePlaceholders(item));
  if (value && typeof value === 'object') return Object.values(value).some((item) => hasTemplatePlaceholders(item));
  return false;
}

export class WorkflowStore {
  constructor({ dir = paths.workflowsDir() } = {}) {
    this.dir = dir;
  }

  _file(name) {
    const safe = validateWorkflowName(name);
    const file = path.join(this.dir, `${safe}.json`);
    const rel = path.relative(this.dir, file);
    if (rel.startsWith('..') || path.isAbsolute(rel)) throw new XxError(ERROR_CODES.PATH_DENIED, 'workflow path escapes store');
    return { safe, file };
  }

  list() {
    let names = [];
    try { names = fs.readdirSync(this.dir).filter((n) => n.endsWith('.json')); } catch { return []; }
    const items = [];
    for (const n of names.sort().slice(0, MAX_WORKFLOWS)) {
      const doc = readJsonSafe(path.join(this.dir, n), null);
      if (!doc || typeof doc !== 'object') continue;
      items.push({ name: doc.name ?? n.replace(/\.json$/, ''), description: doc.description ?? '', stepCount: Array.isArray(doc.steps) ? doc.steps.length : 0, updatedAt: doc.updatedAt ?? null, createdAt: doc.createdAt ?? null, tags: Array.isArray(doc.tags) ? doc.tags : [] });
    }
    return items;
  }

  get(name) {
    const { safe, file } = this._file(name);
    const doc = readJsonSafe(file, null);
    if (!doc || typeof doc !== 'object') throw new XxError(ERROR_CODES.WORKFLOW_ERROR, `workflow not found: ${safe}`);
    return doc;
  }

  exists(name) {
    try { const { file } = this._file(name); return fs.existsSync(file); } catch { return false; }
  }

  save(name, { steps, description = '', tags = [], overwrite = true } = {}) {
    const { safe, file } = this._file(name);
    const normalized = validateWorkflowSteps(steps);
    fs.mkdirSync(this.dir, { recursive: true });
    const existing = readJsonSafe(file, null);
    if (existing && !overwrite) throw new XxError(ERROR_CODES.WORKFLOW_ERROR, `workflow already exists: ${safe}`, { hint: '传入 overwrite=true 覆盖' });
    const now = Date.now();
    const doc = {
      v: 1,
      name: safe,
      description: String(description ?? '').slice(0, 500),
      tags: Array.isArray(tags) ? tags.map((t) => String(t).slice(0, 32)).slice(0, 12) : [],
      steps: normalized,
      template: hasTemplatePlaceholders(normalized),
      digest: workflowDigest(normalized),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    atomicWriteJson(file, doc);
    return { ok: true, name: safe, file, stepCount: normalized.length, overwritten: Boolean(existing) };
  }

  delete(name) {
    const { safe, file } = this._file(name);
    if (!fs.existsSync(file)) return { ok: true, name: safe, deleted: false, existed: false };
    fs.rmSync(file, { force: true });
    return { ok: true, name: safe, deleted: true, existed: true };
  }

  stats() {
    const items = this.list();
    let totalSteps = 0;
    for (const item of items) totalSteps += item.stepCount;
    return { count: items.length, totalSteps, dir: this.dir, maxWorkflows: MAX_WORKFLOWS };
  }
}