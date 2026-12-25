// 星弦 · 个人浏览器扩展工作流回放闸门（宿主机侧，0.1.2/0.1.3 对齐）
// 不可跳过确认：即便工作流零风险步骤，也必须拿到由宿主签名/用户确认的 approval；
// approval 绑定 personalReplay / browserSource / tabKey / browserKey / connectionId / tabOrigin / digest。
// 扩展 0.1.1 及更早明确返回 WORKFLOW_EXTENSION_UPDATE_REQUIRED，不静默降级。

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  ensureWorkflowCapable, buildPersonalReplayBinding, evaluatePersonalReplayConfirmation,
  validateExtensionWorkflow, materializeReplaySteps, canonicalBindingString,
} from '../../extension/src/workflow-ext.mjs';
import { paths } from '../paths.mjs';

export const HOST_WORKFLOW_EXTENSION_MIN_VERSION = '0.1.2';

// P2-F1：approval 单次使用。跨进程/重启持久化：以 confirmationDigest 为键，O_EXCL 原子占用；
// 同一 approval 第二次回放一律拒绝（即使仍在 10 分钟有效期内）。文件只存摘要与时间，不存工作流/页面内容。
export function consumeReplayApproval(approval, { dir = null, now = Date.now() } = {}) {
  const digest = String(approval?.confirmationDigest || '').toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(digest)) {
    return { ok: false, code: 'WORKFLOW_REPLAY_CONFIRMATION_REQUIRED', message: 'approval confirmationDigest is missing or malformed' };
  }
  const base = dir ? String(dir) : path.join(paths.locksDir(), 'replay-approvals');
  try {
    fs.mkdirSync(base, { recursive: true });
    // 顺手清理很旧的 claim（> 24h），避免长期堆积；清理失败不影响主流程。
    try {
      const cutoff = now - 24 * 60 * 60 * 1000;
      for (const name of fs.readdirSync(base)) {
        const p = path.join(base, name);
        try { if (fs.statSync(p).mtimeMs < cutoff) fs.unlinkSync(p); } catch { /* ignore */ }
      }
    } catch { /* ignore */ }
    const file = path.join(base, `${digest}.claim`);
    let fd;
    try {
      fd = fs.openSync(file, 'wx');
    } catch (error) {
      if (error?.code === 'EEXIST') {
        return { ok: false, code: 'WORKFLOW_REPLAY_APPROVAL_USED', message: 'this replay approval has already been used; ask the user to confirm a new replay' };
      }
      throw error;
    }
    try {
      fs.writeSync(fd, JSON.stringify({ claimedAt: now, confirmedAt: Number(approval?.confirmedAt) || null, tabKey: String(approval?.tabKey ?? '') }));
    } finally { fs.closeSync(fd); }
    return { ok: true, digest };
  } catch (error) {
    return { ok: false, code: 'WORKFLOW_REPLAY_APPROVAL_STORE_FAILED', message: `replay approval store unavailable: ${String(error?.message ?? error).slice(0, 200)}` };
  }
}

function stableStringify(value) {
  if (value === null || value === undefined) return 'null';
  if (typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => stableStringify(v)).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
}

export function computeExtensionWorkflowDigest(workflowDoc) {
  if (!workflowDoc || typeof workflowDoc !== 'object') return null;
  const canonical = stableStringify({
    kind: workflowDoc.kind || 'xingxian-extension-workflow',
    version: workflowDoc.version || 1,
    origin: workflowDoc.origin || '',
    steps: Array.isArray(workflowDoc.steps) ? workflowDoc.steps : [],
    params: Array.isArray(workflowDoc.params) ? workflowDoc.params : [],
  });
  return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
}

// P2-F1：签名同时覆盖 confirmedAt / confirmedBy / 每次签发的随机 nonce，
// 使同一 binding 的每次用户确认都得到不同的 confirmationDigest（单次使用不会把后续正常确认也锁死）。
export function hmacReplayConfirmation(secret, binding, { confirmedAt = 0, confirmedBy = '', nonce = '' } = {}) {
  const built = buildPersonalReplayBinding(binding);
  if (!built.ok) return null;
  const material = `${built.canonical}\n${built.binding.digest}\n${Number(confirmedAt) || 0}\n${String(confirmedBy || '')}\n${String(nonce || '')}`;
  return crypto.createHmac('sha256', String(secret)).update(material).digest('hex');
}

// 宿主/UI 在用户点击确认后签发的 approval；模型侧拿不到 approvalSecret，不能自行伪造。
export function signReplayApproval(secret, bindingInput, { confirmedAt = Date.now(), confirmedBy = 'user' } = {}) {
  if (!secret || String(secret).length < 8) throw new Error('approval secret required to sign replay confirmation');
  const built = buildPersonalReplayBinding(bindingInput);
  if (!built.ok) return { ok: false, code: built.code, message: built.message, field: built.field };
  const by = String(confirmedBy || 'user').slice(0, 60);
  const confirmationNonce = crypto.randomBytes(12).toString('hex'); // 24 hex chars
  const sig = hmacReplayConfirmation(secret, built.binding, { confirmedAt, confirmedBy: by, nonce: confirmationNonce });
  return {
    ok: true,
    approval: {
      personalReplay: true,
      browserSource: built.binding.browserSource,
      tabKey: built.binding.tabKey,
      browserKey: built.binding.browserKey,
      connectionId: built.binding.connectionId,
      tabOrigin: built.binding.tabOrigin,
      digest: built.binding.digest,
      confirmed: true,
      zeroRisk: true,
      nonSkippable: true,
      confirmedAt,
      confirmedBy: by,
      confirmationNonce,
      confirmationDigest: sig,
    },
  };
}

export function prepareHostExtensionReplayBinding({ workflow, binding = {}, extensionVersion = '0.2.0' } = {}) {
  const cap = ensureWorkflowCapable(extensionVersion, { minVersion: HOST_WORKFLOW_EXTENSION_MIN_VERSION });
  if (!cap.ok) return { ok: false, code: cap.code, message: cap.message, extensionVersion: cap.extensionVersion };
  const valid = validateExtensionWorkflow(workflow);
  if (!valid.ok) return { ok: false, code: valid.code || 'EXT_WORKFLOW_INVALID', message: valid.reason || 'workflow invalid' };
  const workflowDigest = computeExtensionWorkflowDigest(workflow);
  const candidate = { ...(binding && typeof binding === 'object' ? binding : {}), digest: workflowDigest };
  const built = buildPersonalReplayBinding(candidate);
  if (!built.ok) return { ok: false, code: built.code, message: built.message, field: built.field };
  if (built.binding.tabOrigin !== valid.origin) return { ok: false, code: 'WORKFLOW_REPLAY_BINDING_MISMATCH', message: 'tabOrigin must match workflow origin' };
  return {
    ok: true,
    binding: built.binding,
    canonical: built.canonical,
    workflowDigest,
    workflow: { ...workflow, steps: valid.steps, params: valid.params },
    validation: valid,
    capability: cap,
    requiresConfirmation: true,
    nonSkippable: true,
    zeroRiskStillRequiresConfirmation: true,
    bindingFields: ['personalReplay', 'browserSource', 'tabKey', 'browserKey', 'connectionId', 'tabOrigin', 'digest'],
  };
}

function timingSafeHexEqual(a, b) {
  const ba = Buffer.from(String(a ?? ''), 'utf8');
  const bb = Buffer.from(String(b ?? ''), 'utf8');
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

export function verifyHostExtensionReplay({ workflow, binding = {}, approval = null, secret, extensionVersion = '0.2.0', params = {}, manualConfirmed = false } = {}) {
  if (!secret || String(secret).length < 8) {
    return { ok: false, code: 'WORKFLOW_REPLAY_CONFIRMATION_REQUIRED', message: 'host approval secret is not configured; personal replay cannot be confirmed' };
  }
  const prepared = prepareHostExtensionReplayBinding({ workflow, binding, extensionVersion });
  if (!prepared.ok) return prepared;
  const gate = evaluatePersonalReplayConfirmation({ binding: prepared.binding, approval });
  if (!gate.ok) return { ok: false, code: gate.code, message: gate.message, binding: prepared.binding };
  const by = String(approval?.confirmedBy || '');
  if (by !== 'user' && by !== 'host-ui') {
    return { ok: false, code: 'WORKFLOW_REPLAY_CONFIRMATION_REQUIRED', message: 'approval must be confirmed by the user in the host UI', binding: prepared.binding };
  }
  // 确认有效期：签名签发后 10 分钟内单次有效；单次消费由 consumeReplayApproval 持久化保证。
  const confirmedAt = Number(approval?.confirmedAt);
  if (!Number.isFinite(confirmedAt) || Math.abs(Date.now() - confirmedAt) > 10 * 60 * 1000) {
    return { ok: false, code: 'WORKFLOW_REPLAY_CONFIRMATION_REQUIRED', message: 'approval confirmation is expired or lacks confirmedAt', binding: prepared.binding };
  }
  const nonce = String(approval?.confirmationNonce || '');
  // 先做签名校验（自造 approval 没有合法 nonce 时也归到签名不匹配）；再要求 nonce 形状正确。
  const expected = hmacReplayConfirmation(secret, prepared.binding, { confirmedAt, confirmedBy: by, nonce });
  const provided = String(approval?.confirmationDigest || '');
  if (!expected || !timingSafeHexEqual(expected, provided)) {
    return { ok: false, code: 'WORKFLOW_REPLAY_BINDING_MISMATCH', message: 'approval confirmationDigest is not valid for this host/binding', binding: prepared.binding };
  }
  if (!/^[0-9a-f]{24}$/.test(nonce)) {
    return { ok: false, code: 'WORKFLOW_REPLAY_CONFIRMATION_REQUIRED', message: 'approval confirmationNonce is missing or malformed', binding: prepared.binding };
  }
  const materialized = materializeReplaySteps(prepared.workflow, params, { manualConfirmed: manualConfirmed === true });
  if (!materialized.ok) return { ok: false, code: materialized.code, message: materialized.message, barrierFields: materialized.barrierFields || null };
  return {
    ok: true,
    binding: prepared.binding,
    canonical: prepared.canonical,
    workflow: { ...prepared.workflow, steps: materialized.steps },
    steps: materialized.steps,
    manualConfirmed: materialized.manualConfirmed,
    confirmation: gate,
    extensionVersion: prepared.capability.extensionVersion,
  };
}

export function hostExtensionWorkflowStatus(extensionVersion = '0.2.0') {
  const cap = ensureWorkflowCapable(extensionVersion, { minVersion: HOST_WORKFLOW_EXTENSION_MIN_VERSION });
  return {
    ok: true,
    minVersion: HOST_WORKFLOW_EXTENSION_MIN_VERSION,
    testedVersion: String(extensionVersion),
    capable: cap.ok,
    codeIfTooOld: cap.ok ? null : cap.code,
    personalReplayGate: {
      nonSkippable: true,
      zeroRiskStillRequiresConfirmation: true,
      bindingFields: ['personalReplay', 'browserSource', 'tabKey', 'browserKey', 'connectionId', 'tabOrigin', 'digest'],
      approvalTtlMs: 10 * 60 * 1000,
      signedByHostSecret: true,
    },
    canonicalBindingFormat: canonicalBindingString({}),
  };
}