// 星弦 · 批量执行（batch）与工作流回放
// - 步骤顺序执行，每步经 schema 校验、策略前置（batch 级）与产物审计
// - 软上限：步数/墙钟来自配额档位（超限只整形/软停并附 softLimit，不硬拒）
// - target 语义：自动用 find 将文本目标解析为 elementId（或直接作为 find 的 text）
// - expect 校验：先看本步结果文本包含，否则短查一次 UI；不满足标 warning 不中断
// - workflow.saveAs / workflow.run：保存与按 {{param}} 参数化回放

import { ERROR_CODES, XxError, normalizeError } from '../errors.mjs';
import { validateArguments } from '../protocol.mjs';
import { TOOL_SCHEMAS } from '../schema-defs.mjs';
import { WorkflowStore, validateWorkflowName } from '../workflow/store.mjs';

const TARGETABLE_ELEMENT_TOOLS = new Set(['click', 'double_click', 'move', 'drag', 'scroll', 'type_text', 'focus', 'invoke', 'set_value', 'element_info']);
const NESTED_FORBIDDEN = new Set(['batch', 'user_guide']);

function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

export function substituteParams(value, params) {
  if (typeof value === 'string') {
    return value.replace(/\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g, (m, key) => {
      if (params && Object.hasOwn(params, key)) {
        const v = params[key];
        return typeof v === 'string' ? v : JSON.stringify(v);
      }
      return m;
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

function compactResult(result) {
  if (!result || typeof result !== 'object') return result;
  let size = 0;
  try { size = Buffer.byteLength(JSON.stringify(result), 'utf8'); } catch { size = 0; }
  if (size <= 6000) return result;
  const clone = { ...result };
  delete clone.__image;
  if (Array.isArray(clone.nodes)) { clone.nodes = clone.nodes.slice(0, 12); clone.nodesTruncated = true; }
  if (Array.isArray(clone.windows)) { clone.windows = clone.windows.slice(0, 12); clone.windowsTruncated = true; }
  if (Array.isArray(clone.matches)) { clone.matches = clone.matches.slice(0, 12); clone.matchesTruncated = true; }
  if (typeof clone.outline === 'string' && clone.outline.length > 1200) clone.outline = clone.outline.slice(0, 1200) + '…';
  if (typeof clone.text === 'string' && clone.text.length > 1200) clone.text = clone.text.slice(0, 1200) + '…';
  if (typeof clone.stdout === 'string' && clone.stdout.length > 1200) clone.stdout = clone.stdout.slice(0, 1200) + '…';
  if (typeof clone.stderr === 'string' && clone.stderr.length > 1200) clone.stderr = clone.stderr.slice(0, 1200) + '…';
  try { if (Buffer.byteLength(JSON.stringify(clone), 'utf8') <= 8000) { clone.compact = true; return clone; } } catch { /* fall through */ }
  return { compact: true, truncatedResultPreview: JSON.stringify(clone).slice(0, 1500), keys: Object.keys(result).slice(0, 20) };
}

async function resolveTarget(tool, args, target, ctx) {
  const merged = { ...(args ?? {}) };
  if (!target) return merged;
  const t = String(target);
  if (tool === 'find') {
    if (!merged.text && !merged.name) merged.text = t;
    return merged;
  }
  if (TARGETABLE_ELEMENT_TOOLS.has(tool)) {
    const needsElement = !merged.elementId && !(Number.isFinite(merged.x) && Number.isFinite(merged.y));
    if (tool === 'drag') {
      if (merged.from && typeof merged.from === 'object' && !merged.from.elementId && !Number.isFinite(merged.from.x)) {
        const hit = await ctx.runNested('find', { text: t, maxResults: 1, mode: 'auto', timeoutMs: 2000 });
        const m = (hit?.matches ?? []).find((x) => x && x.id);
        if (m) merged.from = { elementId: m.id };
      }
      return merged;
    }
    if (needsElement && ['click', 'double_click', 'move', 'scroll', 'type_text', 'focus', 'invoke', 'set_value', 'element_info'].includes(tool)) {
      const hit = await ctx.runNested('find', { text: t, maxResults: 1, mode: 'auto', timeoutMs: 2000 });
      const m = (hit?.matches ?? []).find((x) => x && x.id);
      if (m) merged.elementId = m.id;
      else if (!merged.windowId && hit?.matches?.[0]?.windowHwnd) merged.windowId = hit.matches[0].windowHwnd;
    }
  }
  return merged;
}

async function checkExpect(step, result, ctx) {
  if (!step.expect) return { checked: false };
  const expect = String(step.expect);
  let serialized = '';
  try { serialized = JSON.stringify(result); } catch { serialized = ''; }
  if (serialized.toLowerCase().includes(expect.toLowerCase())) return { checked: true, satisfied: true, via: 'step-result' };
  try {
    const found = await ctx.runNested('find', { text: expect, maxResults: 1, mode: 'auto', timeoutMs: 1500 });
    const hit = Array.isArray(found?.matches) && found.matches.length > 0;
    return { checked: true, satisfied: hit, via: hit ? 'ui-find' : 'short-find', expect };
  } catch (error) {
    return { checked: true, satisfied: false, via: 'error', error: error.message, expect };
  }
}

export async function recordingAction(rec, ctx) {
  const recMgr = ctx.recorder;
  if (!recMgr) throw new XxError(ERROR_CODES.INTERNAL_ERROR, 'recorder is not initialized in runtime');
  const action = String(rec.action || 'status').toLowerCase();
  switch (action) {
    case 'status': return { ok: true, tool: 'batch', ...recMgr.status() };
    case 'start': return { ok: true, tool: 'batch', ...recMgr.start({ name: rec.name, description: rec.description, tags: rec.tags, maxEvents: rec.maxEvents, maxDurationMs: rec.maxDurationMs, includeObserve: rec.includeObserve }) };
    case 'stop': {
      const res = recMgr.stop({ name: rec.name, save: rec.save === true, parameterize: rec.parameterize === true, description: rec.description, tags: rec.tags });
      return { ok: true, tool: 'batch', ...res };
    }
    case 'list': return { ok: true, tool: 'batch', recordings: recMgr.store.list() };
    case 'get': {
      if (!rec.name) throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, 'recording.get requires name');
      return { ok: true, tool: 'batch', recording: recMgr.load(rec.name) };
    }
    case 'edit': {
      if (!rec.name) throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, 'recording.edit requires name');
      const edit = rec.edit || {};
      const updated = recMgr.edit(rec.name, { addStep: edit.addStep ?? null, removeIndex: edit.removeIndex ?? null, updateStep: edit.updateStep ?? null, description: edit.description ?? rec.description ?? null, tags: edit.tags ?? rec.tags ?? null });
      return { ok: true, tool: 'batch', recording: updated };
    }
    case 'delete': {
      if (!rec.name) throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, 'recording.delete requires name');
      return { ok: true, tool: 'batch', ...recMgr.store.delete(rec.name), name: rec.name };
    }
    case 'replay': {
      if (!rec.name) throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, 'recording.replay requires name');
      if (!ctx.replayExecute) throw new XxError(ERROR_CODES.INTERNAL_ERROR, 'replayExecute is not available');
      const res = await recMgr.replay({ name: rec.name, params: rec.params || {}, continueOnError: rec.continueOnError === true, retries: rec.retries || 0, dryRun: rec.dryRun === true, executeStep: ctx.replayExecute });
      return { tool: 'batch', ...res };
    }
    case 'save_workflow': {
      if (!rec.name) throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, 'recording.save_workflow requires name');
      if (!rec.workflowName) throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, 'recording.save_workflow requires workflowName');
      const res = await recMgr.saveAsWorkflow(rec.name, rec.workflowName, { description: rec.description || '', params: rec.params || {}, overwrite: rec.overwrite === true });
      return { tool: 'batch', ...res };
    }
    default:
      throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, `recording: unknown action "${action}"`);
  }
}

export async function batchHandler(args, ctx) {
  if (args.recording) return recordingAction(args.recording, ctx);
  const budget = ctx.limiter.batchBudget(args);
  const soft = [...(budget.softLimitEntries ?? [])];
  const store = ctx.workflows ?? new WorkflowStore();
  const warnings = [];
  let steps = Array.isArray(args.steps) ? args.steps : [];
  let workflowLoaded = null;

  if (args.workflow?.run) {
    const wfName = validateWorkflowName(args.workflow.run);
    if (ctx.workflowResolved && ctx.workflowResolved.name === wfName && Array.isArray(ctx.workflowResolved.expanded)) {
      // 使用 server 在审批/策略阶段展开并绑定过的同一份步骤，避免审批后文件被替换造成 TOCTOU。
      steps = ctx.workflowResolved.expanded;
      workflowLoaded = { name: wfName, stepCount: steps.length, updatedAt: ctx.workflowResolved.updatedAt ?? null, resolvedByServer: true };
    } else {
      const doc = store.get(wfName);
      const loadedSteps = substituteParams(doc.steps ?? [], args.workflow.params ?? {});
      steps = loadedSteps;
      workflowLoaded = { name: doc.name, stepCount: loadedSteps.length, updatedAt: doc.updatedAt };
    }
  }
  if (!Array.isArray(steps) || steps.length === 0) {
    throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, 'batch requires non-empty steps[] or workflow.run');
  }
  if (args.workflow?.saveAs) {
    if (!Array.isArray(args.steps) || args.steps.length === 0) {
      throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, 'workflow.saveAs requires steps[]; a workflow.run cannot be re-saved as an expanded template');
    }
    const saved = store.save(args.workflow.saveAs, { steps: args.steps, overwrite: Boolean(args.workflow.overwrite) });
    workflowLoaded = { ...(workflowLoaded ?? {}), savedAs: saved.name, savedStepCount: saved.stepCount, overwritten: saved.overwritten };
    const savedDoc = store.get(saved.name);
    if (savedDoc.template) {
      // 模板工作流含 {{param}} 占位符，保存时不可执行；待 workflow.run + params 展开并通过策略审批后运行。
      return {
        ok: true,
        saved: true,
        template: true,
        executed: false,
        completed: 0,
        requested: args.steps.length,
        workflow: { ...workflowLoaded, template: true, digest: savedDoc.digest },
        ...(soft.length ? { softLimit: soft } : {}),
      };
    }
  }

  const totalRequested = steps.length;
  const maxSteps = Math.min(steps.length, budget.maxSteps ?? steps.length);
  if (totalRequested > maxSteps) {
    soft.push(ctx.limiter.recordExternalSoftLimit({
      kind: 'batchSteps', used: totalRequested, limit: maxSteps, action: 'clamped',
      advice: `本次 batch 共 ${totalRequested} 步，超过当前档位软上限 ${maxSteps}，已按软上限整形只执行前 ${maxSteps} 步；剩余步骤未执行。`,
    }));
    warnings.push(`batch clamped from ${totalRequested} to ${maxSteps} steps by soft limit`);
  }
  if (budget.warnSteps != null && maxSteps > budget.warnSteps) {
    soft.push(ctx.limiter.recordExternalSoftLimit({
      kind: 'batchStepsWarn', used: maxSteps, limit: budget.warnSteps, action: 'warn',
      advice: `batch 步数 ${maxSteps} 超过告警线 ${budget.warnSteps}，仍继续执行。`,
    }));
  }
  const started = Date.now();
  const deadline = started + (budget.wallMs ?? 600000);
  const results = [];
  let failed = false;
  let abortedAt = null;
  let completed = 0;

  for (let i = 0; i < maxSteps; i++) {
    const rawStep = steps[i];
    const step = rawStep && typeof rawStep === 'object' ? rawStep : {};
    const tool = String(step.tool ?? step.name ?? '');
    const label = step.label ? String(step.label).slice(0, 128) : undefined;
    if (Date.now() > deadline) {
      abortedAt = i;
      soft.push(ctx.limiter.recordExternalSoftLimit({
        kind: 'batchWallMs', used: Date.now() - started, limit: budget.wallMs, action: 'softStopped',
        advice: `batch 墙钟预算 ${budget.wallMs} ms 用尽，剩余 ${maxSteps - i} 步软停止未执行。`,
      }));
      warnings.push(`batch wall-clock budget exhausted before step ${i + 1}`);
      break;
    }
    if (!tool) {
      results.push({ index: i, label, tool: '(missing)', ok: false, code: ERROR_CODES.INVALID_ARGUMENTS, error: 'step is missing tool' });
      failed = true;
      if (args.stopOnError !== false) break;
      continue;
    }
    if (NESTED_FORBIDDEN.has(tool)) {
      results.push({ index: i, label, tool, ok: false, code: ERROR_CODES.INVALID_ARGUMENTS, error: `tool "${tool}" cannot be nested inside batch` });
      failed = true;
      if (args.stopOnError !== false) break;
      continue;
    }
    if (!ctx.isToolEnabled(tool)) {
      results.push({ index: i, label, tool, ok: false, code: ERROR_CODES.TOOL_DISABLED, error: `tool "${tool}" is disabled` });
      failed = true;
      if (args.stopOnError !== false) break;
      continue;
    }
    if (typeof step.delayMs === 'number' && step.delayMs > 0) await sleep(Math.min(5000, step.delayMs));
    const stepStarted = Date.now();
    let stepArgs = step.args && typeof step.args === 'object' ? { ...step.args } : {};
    try {
      stepArgs = await resolveTarget(tool, stepArgs, step.target, ctx);
      const schema = TOOL_SCHEMAS[tool];
      if (!schema) throw new XxError(ERROR_CODES.UNKNOWN_TOOL, `unknown tool: ${tool}`);
      const v = validateArguments(schema, stepArgs);
      if (!v.ok) throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, `step ${i + 1} (${tool}) arguments invalid: ${v.errors.slice(0, 6).join('; ')}`);
      const result = await (async () => {
        const perStepMs = Number.isFinite(ctx.quota?.watchdogPerStepMs) && ctx.quota.watchdogPerStepMs > 0 ? ctx.quota.watchdogPerStepMs : 60_000;
        let timer = null;
        try {
          return await Promise.race([
            ctx.runNested(tool, stepArgs),
            new Promise((_, reject) => {
              timer = setTimeout(() => reject(new XxError(ERROR_CODES.BACKEND_TIMEOUT, `step ${i + 1} (${tool}) exceeded watchdog ${perStepMs} ms`)), perStepMs);
              timer.unref?.();
            }),
          ]);
        } finally { if (timer) clearTimeout(timer); }
      })();
      const expectInfo = await checkExpect(step, result, ctx);
      if (expectInfo.checked && !expectInfo.satisfied) warnings.push(`step ${i + 1} (${tool}) expect "${step.expect}" not satisfied`);
      results.push({
        index: i,
        label,
        tool,
        ok: true,
        durationMs: Date.now() - stepStarted,
        target: step.target || undefined,
        expect: expectInfo.checked ? expectInfo : undefined,
        result: compactResult(result),
      });
      completed++;
    } catch (error) {
      const e = normalizeError(error);
      failed = true;
      results.push({
        index: i,
        label,
        tool,
        ok: false,
        durationMs: Date.now() - stepStarted,
        code: e.code,
        error: e.message,
        hint: e.hint,
        ...(step.expect ? { expect: { checked: false, expect: step.expect } } : {}),
      });
      if (args.stopOnError !== false) {
        abortedAt = i + 1;
        break;
      }
      continue;
    }
    if (Date.now() > deadline) {
      abortedAt = i + 1;
      soft.push(ctx.limiter.recordExternalSoftLimit({
        kind: 'batchWallMs', used: Date.now() - started, limit: budget.wallMs, action: 'softStopped',
        advice: `batch 墙钟预算 ${budget.wallMs} ms 用尽，剩余步骤软停止。`,
      }));
      break;
    }
  }

  let observation = null;
  const observeMode = args.observe ?? 'summary';
  if (observeMode !== 'none' && !failed) {
    try {
      const obsArgs = { mode: observeMode === 'full' ? 'full' : 'summary', includeScreenshot: false };
      if (args.maxBytes !== undefined) obsArgs.maxBytes = args.maxBytes;
      observation = await ctx.runNested('snapshot', obsArgs);
    } catch (error) {
      warnings.push(`post-batch observation failed: ${error.message}`);
    }
  }

  const executed = results.length;
  return {
    ok: !failed,
    tool: 'batch',
    completed,
    executed,
    requested: totalRequested,
    remaining: Math.max(0, totalRequested - executed),
    abortedAt: abortedAt ?? undefined,
    durationMs: Date.now() - started,
    wallBudgetMs: budget.wallMs,
    steps: results,
    observation: observation ? (observation.nodes ? { mode: observation.mode, stats: observation.stats, nodes: observation.nodes.slice(0, 60), truncated: observation.nodes.length > 60 } : observation) : undefined,
    workflow: workflowLoaded ?? undefined,
    warnings: warnings.length ? warnings : undefined,
    softLimit: soft.length ? soft : undefined,
    ...(failed ? { code: ERROR_CODES.BATCH_ABORTED, error: `batch stopped: step ${results.findIndex((r) => !r.ok) + 1} failed` } : {}),
  };
}

export function batchToolNames() {
  return ['batch'];
}