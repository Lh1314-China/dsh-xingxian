// 星弦浏览器扩展 · 网页工作流回放闸门（0.1.2/0.1.3 对齐）
// 纯函数：扩展版本门、静态受控回放步骤校验、documentVersion TOCTOU 守卫、个人浏览器回放不可跳过确认绑定。
// 浏览器扩展与 Node 测试/宿主共用；不接收、不生成、不传输任意 JS。

import { parseOrigin } from './protocol.mjs';

export const MIN_WORKFLOW_EXTENSION_VERSION = '0.1.2';
export const EXTENSION_WORKFLOW_UPDATE_REQUIRED = 'WORKFLOW_EXTENSION_UPDATE_REQUIRED';
export const PERSONAL_REPLAY_BINDING_FIELDS = Object.freeze([
  'personalReplay', 'browserSource', 'tabKey', 'browserKey', 'connectionId', 'tabOrigin', 'digest',
]);
export const EXT_WORKFLOW_LIMITS = Object.freeze({
  maxSteps: 200,
  maxSelectorLength: 500,
  maxParams: 100,
  maxValueLength: 2000,
  maxUrlLength: 1000,
});

const ALLOWED_OPS = new Set(['click', 'submit', 'input', 'select', 'key', 'navigate', 'scroll_item', 'scroll_into_view']);

export function parseSemverParts(version) {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(String(version ?? '').trim());
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

export function compareExtensionVersions(a, b) {
  const pa = parseSemverParts(a);
  const pb = parseSemverParts(b);
  if (!pa || !pb) return null;
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
  }
  return 0;
}

// 0.1.1 及更早扩展不支持工作流原语：返回稳定错误码，而不是静默降级或假装成功。
export function ensureWorkflowCapable(extensionVersion, { minVersion = MIN_WORKFLOW_EXTENSION_VERSION } = {}) {
  const cmp = compareExtensionVersions(extensionVersion, minVersion);
  if (cmp === null) {
    return {
      ok: false,
      code: EXTENSION_WORKFLOW_UPDATE_REQUIRED,
      extensionVersion: String(extensionVersion ?? ''),
      minVersion,
      message: `browser extension version "${extensionVersion ?? 'unknown'}" is unknown; workflow recording/replay requires extension ${minVersion}+`,
    };
  }
  if (cmp < 0) {
    return {
      ok: false,
      code: EXTENSION_WORKFLOW_UPDATE_REQUIRED,
      extensionVersion: String(extensionVersion),
      minVersion,
      message: `browser extension ${extensionVersion} is too old for workflow recording/replay; update to ${minVersion}+`,
    };
  }
  return { ok: true, extensionVersion: String(extensionVersion), minVersion };
}

function isNonEmptyString(v, max = 500) {
  return typeof v === 'string' && v.trim().length > 0 && v.length <= max;
}

function normalizeTabKey(v) {
  if (typeof v === 'number' && Number.isInteger(v) && v > 0) return String(v);
  if (typeof v === 'string' && v.trim().length > 0 && v.length <= 200) return v.trim();
  return null;
}

// 个人浏览器回放必须绑定上下文：personalReplay/browserSource/tabKey/browserKey/connectionId/tabOrigin/digest。
export function buildPersonalReplayBinding(input = {}) {
  const src = input && typeof input === 'object' ? input : {};
  if (src.personalReplay !== true) {
    return { ok: false, code: 'WORKFLOW_REPLAY_CONFIRMATION_REQUIRED', field: 'personalReplay', message: 'personal browser replay requires personalReplay=true' };
  }
  const browserSource = String(src.browserSource ?? '').trim();
  if (!isNonEmptyString(browserSource, 80)) {
    return { ok: false, code: 'WORKFLOW_REPLAY_BINDING_INVALID', field: 'browserSource', message: 'browserSource is required' };
  }
  const tabKey = normalizeTabKey(src.tabKey);
  if (!tabKey) return { ok: false, code: 'WORKFLOW_REPLAY_BINDING_INVALID', field: 'tabKey', message: 'tabKey is required' };
  const browserKey = String(src.browserKey ?? '').trim();
  if (!isNonEmptyString(browserKey, 200)) return { ok: false, code: 'WORKFLOW_REPLAY_BINDING_INVALID', field: 'browserKey', message: 'browserKey is required' };
  const connectionId = String(src.connectionId ?? '').trim();
  if (!isNonEmptyString(connectionId, 200)) return { ok: false, code: 'WORKFLOW_REPLAY_BINDING_INVALID', field: 'connectionId', message: 'connectionId is required' };
  const originInfo = parseOrigin(src.tabOrigin);
  if (!originInfo || (originInfo.protocol !== 'http:' && originInfo.protocol !== 'https:')) {
    return { ok: false, code: 'WORKFLOW_REPLAY_BINDING_INVALID', field: 'tabOrigin', message: 'tabOrigin must be an http/https origin' };
  }
  const digest = String(src.digest ?? '').trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(digest)) {
    return { ok: false, code: 'WORKFLOW_REPLAY_BINDING_INVALID', field: 'digest', message: 'digest must be a 64-char sha256 hex string' };
  }
  const binding = Object.freeze({
    personalReplay: true,
    browserSource,
    tabKey,
    browserKey,
    connectionId,
    tabOrigin: originInfo.origin,
    digest,
  });
  return { ok: true, binding, canonical: canonicalBindingString(binding), fields: [...PERSONAL_REPLAY_BINDING_FIELDS] };
}

export function canonicalBindingString(binding) {
  const b = binding && typeof binding === 'object' ? binding : {};
  return PERSONAL_REPLAY_BINDING_FIELDS.map((f) => `${f}=${String(b[f] ?? '')}`).join('\n');
}

export function bindingMatches(a, b) {
  for (const f of PERSONAL_REPLAY_BINDING_FIELDS) {
    if (String(a?.[f] ?? '') !== String(b?.[f] ?? '')) return false;
  }
  return true;
}

// 不可跳过确认闸门：零风险步骤也必须确认；任何 skip/bypass 字段直接拒绝；绑定任一字段变化即失效。
export function evaluatePersonalReplayConfirmation({ binding, approval = null } = {}) {
  const built = binding && binding.personalReplay === true && binding.tabOrigin && binding.digest
    ? buildPersonalReplayBinding(binding)
    : buildPersonalReplayBinding(binding || {});
  if (!built.ok) return built;
  const b = built.binding;
  if (!approval || typeof approval !== 'object' || Array.isArray(approval)) {
    return { ok: false, code: 'WORKFLOW_REPLAY_CONFIRMATION_REQUIRED', message: 'personal browser workflow replay requires an explicit user confirmation', binding: b };
  }
  if (approval.skip === true || approval.bypass === true || approval.auto === true || approval.nonSkippable === false) {
    return { ok: false, code: 'WORKFLOW_REPLAY_CONFIRMATION_REQUIRED', message: 'replay confirmation gate is non-skippable', binding: b };
  }
  if (approval.confirmed !== true) {
    return { ok: false, code: 'WORKFLOW_REPLAY_CONFIRMATION_REQUIRED', message: 'approval.confirmed must be true', binding: b };
  }
  if (approval.zeroRisk !== true) {
    return { ok: false, code: 'WORKFLOW_REPLAY_CONFIRMATION_REQUIRED', message: 'confirmation must acknowledge that even zero-risk steps require confirmation', binding: b };
  }
  const approvedBinding = approval.binding && typeof approval.binding === 'object' ? approval.binding : approval;
  if (!bindingMatches(b, approvedBinding)) {
    return { ok: false, code: 'WORKFLOW_REPLAY_BINDING_MISMATCH', message: 'approval binding does not match current replay context', binding: b };
  }
  const extraDigest = String(approval.confirmationDigest ?? approval.bindingDigest ?? '').trim();
  if (!extraDigest) {
    return { ok: false, code: 'WORKFLOW_REPLAY_CONFIRMATION_REQUIRED', message: 'approval must include a confirmation digest of the binding', binding: b };
  }
  return {
    ok: true,
    binding: b,
    canonical: built.canonical,
    confirmedAt: Number.isFinite(Number(approval.confirmedAt)) ? Number(approval.confirmedAt) : null,
    confirmedBy: String(approval.confirmedBy ?? 'user').slice(0, 60),
    nonSkippable: true,
    zeroRiskAcknowledged: true,
  };
}

function validateStep(step, i) {
  if (!step || typeof step !== 'object' || Array.isArray(step)) return { ok: false, reason: `step ${i} must be an object` };
  if (step.script !== undefined || step.expression !== undefined || step.code !== undefined || step.eval !== undefined || step.js !== undefined) {
    return { ok: false, reason: `step ${i} contains arbitrary script field`, code: 'EXT_WORKFLOW_ARBITRARY_JS_BLOCKED' };
  }
  const op = String(step.op || '').toLowerCase();
  if (!ALLOWED_OPS.has(op)) return { ok: false, reason: `step ${i} has unsupported op "${op}"`, code: 'EXT_WORKFLOW_INVALID_STEP' };
  const selector = String(step.selector ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (op !== 'navigate' && op !== 'key' && !selector) return { ok: false, reason: `step ${i} (${op}) requires selector` };
  if (selector.length > EXT_WORKFLOW_LIMITS.maxSelectorLength) return { ok: false, reason: `step ${i} selector too long` };
  if (op === 'navigate') {
    if (!step.sameOrigin) return { ok: false, reason: `step ${i} navigate must stay same-origin`, code: 'EXT_WORKFLOW_CROSS_ORIGIN' };
    const u = String(step.url ?? '');
    if (!u || u.length > EXT_WORKFLOW_LIMITS.maxUrlLength) return { ok: false, reason: `step ${i} navigate url invalid` };
  }
  if (step.documentVersion !== undefined && (typeof step.documentVersion !== 'string' || step.documentVersion.length > 160)) {
    return { ok: false, reason: `step ${i} documentVersion invalid` };
  }
  if (op === 'key' && String(step.key ?? '').length > 32) return { ok: false, reason: `step ${i} key too long` };
  return { ok: true, op, selector };
}

export function validateExtensionWorkflow(doc) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return { ok: false, code: 'EXT_WORKFLOW_INVALID', reason: 'workflow must be an object' };
  if (doc.kind && doc.kind !== 'xingxian-extension-demo-workflow' && doc.kind !== 'xingxian-extension-workflow') {
    return { ok: false, code: 'EXT_WORKFLOW_INVALID', reason: `unsupported workflow kind: ${doc.kind}` };
  }
  const originInfo = parseOrigin(doc.origin);
  if (!originInfo || (originInfo.protocol !== 'http:' && originInfo.protocol !== 'https:')) {
    return { ok: false, code: 'EXT_WORKFLOW_INVALID', reason: 'workflow origin must be http/https' };
  }
  if (!Array.isArray(doc.steps) || doc.steps.length === 0) return { ok: false, code: 'EXT_WORKFLOW_INVALID', reason: 'workflow.steps must be a non-empty array' };
  if (doc.steps.length > EXT_WORKFLOW_LIMITS.maxSteps) return { ok: false, code: 'EXT_WORKFLOW_INVALID', reason: 'workflow has too many steps' };
  const steps = [];
  for (let i = 0; i < doc.steps.length; i++) {
    const v = validateStep(doc.steps[i], i);
    if (!v.ok) return v;
    steps.push({ ...doc.steps[i], op: v.op, selector: v.selector });
  }
  const params = [];
  const seen = new Set();
  for (const p of Array.isArray(doc.params) ? doc.params : []) {
    if (!p || typeof p !== 'object') continue;
    const key = String(p.key || '');
    if (!/^field_\d{1,4}$/.test(key) || seen.has(key)) continue;
    seen.add(key);
    params.push({
      key,
      selector: String(p.selector || '').slice(0, EXT_WORKFLOW_LIMITS.maxSelectorLength),
      inputType: String(p.inputType || '').slice(0, 24),
      sensitive: p.sensitive === true,
      manualBarrier: p.manualBarrier === true || p.sensitive === true,
      valueLength: Math.max(0, Math.min(10000, Number(p.valueLength) || 0)),
    });
    if (params.length >= EXT_WORKFLOW_LIMITS.maxParams) break;
  }
  return {
    ok: true,
    origin: originInfo.origin,
    steps,
    params,
    stepCount: steps.length,
    manualBarrierRequired: params.some((p) => p.manualBarrier) || steps.some((s) => s.manualBarrier === true || s.sensitive === true),
  };
}

// 用参数替换 {{field_N}}；敏感/人工停步字段必须显式 manualConfirmed=true，缺失返回 WORKFLOW_MANUAL_BARRIER。
export function materializeReplaySteps(workflow, values = {}, { manualConfirmed = false } = {}) {
  const valid = validateExtensionWorkflow(workflow);
  if (!valid.ok) return valid;
  const safeValues = values && typeof values === 'object' && !Array.isArray(values) ? values : {};
  const barrierFields = valid.params.filter((p) => p.manualBarrier);
  if (barrierFields.length > 0 && manualConfirmed !== true) {
    return {
      ok: false,
      code: 'WORKFLOW_MANUAL_BARRIER',
      message: `manual confirmation required for barrier field(s): ${barrierFields.map((p) => p.selector || p.key).join(', ')}`,
      barrierFields: barrierFields.map((p) => ({ key: p.key, selector: p.selector, inputType: p.inputType, sensitive: p.sensitive })),
    };
  }
  const materialized = [];
  for (let i = 0; i < valid.steps.length; i++) {
    const step = { ...valid.steps[i] };
    if (step.op === 'input' || step.op === 'select') {
      const key = String(step.fieldKey || '');
      const raw = safeValues[key];
      const text = raw === undefined || raw === null ? '' : String(raw);
      if (step.manualBarrier === true && text.length === 0) {
        return { ok: false, code: 'WORKFLOW_MANUAL_BARRIER', message: `manual value required for ${key} at step ${i}`, step: i, fieldKey: key };
      }
      if (text.length > EXT_WORKFLOW_LIMITS.maxValueLength) {
        return { ok: false, code: 'EXT_WORKFLOW_INVALID_VALUE', message: `value for ${key} exceeds ${EXT_WORKFLOW_LIMITS.maxValueLength} chars`, step: i };
      }
      if (text.length === 0 && step.parameter) {
        return { ok: false, code: 'EXT_WORKFLOW_PARAM_MISSING', message: `missing replay parameter ${key} at step ${i}`, step: i, fieldKey: key };
      }
      step.value = text;
      delete step.parameter;
    }
    if (step.op === 'key' && Array.isArray(step.modifiers)) step.modifiers = step.modifiers.slice(0, 4);
    materialized.push(step);
  }
  return { ok: true, steps: materialized, manualConfirmed: manualConfirmed === true, barrierFields: barrierFields.map((p) => p.key) };
}

// documentVersion 防 TOCTOU：解析结果与动作前复核必须同版本且元素仍连接。
export function assertDocumentVersion(resolved, latest) {
  if (!resolved || typeof resolved !== 'object') return { ok: false, code: 'WORKFLOW_DOCUMENT_CHANGED', message: 'no resolved element' };
  if (resolved.elementConnected !== true) return { ok: false, code: 'WORKFLOW_DOCUMENT_CHANGED', message: 'resolved element is no longer connected' };
  if (!resolved.documentVersion) return { ok: false, code: 'WORKFLOW_DOCUMENT_CHANGED', message: 'missing resolved documentVersion' };
  const latestVersion = latest && typeof latest === 'object' ? latest.documentVersion : latest;
  if (!latestVersion || latestVersion !== resolved.documentVersion) {
    return { ok: false, code: 'WORKFLOW_DOCUMENT_CHANGED', message: 'documentVersion changed between resolve and action (TOCTOU guard)' };
  }
  return { ok: true, documentVersion: resolved.documentVersion };
}