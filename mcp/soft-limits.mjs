// 星弦 · 资源软配额与运行期限流器（第二轮独立重写）
// 设计：用「维度定义表 + 三档策略规格表」生成冻结配额对象；超限只告警/整形/软停，永不拒绝普通调用。
// 硬性安全闸门（宿主保护、危险动作审批、急停、审计）位于 policy.mjs / worker，与本模块无关。

import fs from 'node:fs';
import { paths, atomicWriteJson, readJsonSafe } from './paths.mjs';

// 每个维度：说明、单位、硬 schema 上限（若有）、三档取值 [standard, relaxed, unlimited]
const DIMENSION_SPECS = Object.freeze([
  ['batchSteps', 'batch 单次执行步数软上限', 'step', 500, [64, 180, null]],
  ['batchStepsWarn', 'batch 步数告警线', 'step', 500, [48, 150, null]],
  ['batchWallMs', 'batch 墙钟预算', 'ms', 3_600_000, [75_000, 240_000, null]],
  ['callsPerTurn', '会话累计调用告警线（自启动/重置起累计）', 'call', null, [240, 900, null]],
  ['takeoverMs', '连续输入接管软上限', 'ms', null, [12 * 60_000, 60 * 60_000, null]],
  ['maxBytes', '观察结果字节整形预算', 'byte', null, [96 * 1024, 384 * 1024, 1536 * 1024]],
  ['screenshotWidth', '截图默认缩放宽度（0=原图）', 'px', null, [1440, 2880, 0]],
  ['ocrMaxWidth', 'OCR 前缩放宽度（0=原图）', 'px', null, [2560, 4096, 0]],
  ['maxNodes', 'UIA 树节点软上限', 'node', null, [1200, 6000, 24_000]],
  ['maxDepth', 'UIA 树深度软上限', 'level', null, [10, 18, 40]],
  ['treeTimeoutMs', 'UIA 遍历超时', 'ms', null, [6000, 12_000, 20_000]],
  ['inputRate', '输入频率告警阈值（每窗口）', 'op', null, [36, 150, null]],
  ['inputRateWindowMs', '输入频率统计窗口', 'ms', null, [12_000, 12_000, 12_000]],
  ['retentionMs', '截图保留时长', 'ms', null, [45 * 60_000, 4 * 60 * 60_000, 24 * 60 * 60_000]],
  ['spillRetentionMs', '大结果 spill 保留时长', 'ms', null, [45 * 60_000, 4 * 60 * 60_000, 48 * 60 * 60_000]],
  ['softPauseMultiplier', '软暂停倍数（相对 takeoverMs）', 'x', null, [3, 3, null]],
  ['backendIdleMs', '桌面 worker 空闲回收时长', 'ms', null, [5 * 60_000, 15 * 60_000, 20 * 60_000]],
  ['browserIdleMs', '浏览器通道空闲回收时长', 'ms', null, [90_000, 180_000, 300_000]],
  ['watchdogPerStepMs', '单步看门狗预算', 'ms', null, [40_000, 75_000, 120_000]],
]);

const TIER_META = Object.freeze([
  { id: 'standard', label: '标准（省资源）', blurb: '适合日常轻量操控，主动收缩观察窗口与输入频率。' },
  { id: 'relaxed', label: '放宽', blurb: '适合长时间连续操控，放宽步数、节点和输入频率。' },
  { id: 'unlimited', label: '不限（仅看门狗与审计）', blurb: '默认档；不做步数/频率软停，仅保留体积整形与看门狗。' },
]);

function buildTierTable() {
  const table = {};
  TIER_META.forEach((meta, tierIndex) => {
    const fields = { name: meta.id, label: meta.label, description: meta.blurb };
    for (const [dim, , , , values] of DIMENSION_SPECS) fields[dim] = values[tierIndex];
    table[meta.id] = Object.freeze(fields);
  });
  return Object.freeze(table);
}

export const QUOTA_PROFILES = buildTierTable();
export const QUOTA_PROFILE_NAMES = Object.freeze(TIER_META.map((m) => m.id));
export const DEFAULT_QUOTA_PROFILE = 'unlimited';

export const QUOTA_DIMENSIONS = Object.freeze(Object.fromEntries(
  DIMENSION_SPECS.map(([dim, label, unit, hardSchemaMax]) => [dim, Object.freeze({ label, unit, ...(hardSchemaMax != null ? { hardSchemaMax } : {}) })]),
));

export function getQuotaProfile(name) {
  return QUOTA_PROFILES[name] ?? QUOTA_PROFILES[DEFAULT_QUOTA_PROFILE];
}

export function parseQuotaDocument(doc) {
  if (!doc || typeof doc !== 'object') {
    return { profile: DEFAULT_QUOTA_PROFILE, valid: false, warning: 'quota file missing; using default unlimited' };
  }
  if (!QUOTA_PROFILE_NAMES.includes(doc.profile)) {
    return { profile: DEFAULT_QUOTA_PROFILE, valid: false, warning: 'unknown quota profile; using default unlimited' };
  }
  return { profile: doc.profile, valid: true, warning: null };
}

let quotaDocumentCache = { stamp: null, value: null };

export function readQuotaDocument({ noCache = false } = {}) {
  const file = paths.quotaFile();
  let stamp = 'absent';
  try {
    const st = fs.statSync(file);
    stamp = `${st.mtimeMs}:${st.size}`;
  } catch { /* absent */ }
  if (!noCache && quotaDocumentCache.stamp === stamp && quotaDocumentCache.value) return quotaDocumentCache.value;
  const parsed = parseQuotaDocument(readJsonSafe(file, undefined));
  parsed.file = file;
  quotaDocumentCache = { stamp, value: parsed };
  return parsed;
}

export function readQuotaProfile() {
  return readQuotaDocument().profile;
}

export function writeQuotaProfile(nextProfile, meta = {}) {
  if (!QUOTA_PROFILE_NAMES.includes(nextProfile)) {
    const err = new Error(`invalid quota profile: ${String(nextProfile)}`);
    err.code = 'INVALID_QUOTA_PROFILE';
    throw err;
  }
  const previous = readQuotaProfile();
  const document = {
    profile: nextProfile,
    changedAt: Date.now(),
    changedBy: String(meta.changedBy ?? 'ui').slice(0, 64),
    ...(meta.reason ? { reason: String(meta.reason).slice(0, 240) } : {}),
  };
  atomicWriteJson(paths.quotaFile(), document);
  quotaDocumentCache = { stamp: null, value: null };
  return { profile: readQuotaProfile(), previous, document, file: paths.quotaFile() };
}

export function effectiveQuotaProfileName(env = process.env) {
  const fromEnv = env.XX_QUOTA_PROFILE && String(env.XX_QUOTA_PROFILE).trim();
  if (fromEnv && QUOTA_PROFILE_NAMES.includes(fromEnv)) return fromEnv;
  return readQuotaProfile();
}

export function resolveQuota({ name, env = process.env, overrides = null } = {}) {
  const profileName = name && QUOTA_PROFILE_NAMES.includes(name) ? name : effectiveQuotaProfileName(env);
  const base = { ...getQuotaProfile(profileName), profile: profileName };
  if (overrides && typeof overrides === 'object') {
    for (const dim of Object.keys(QUOTA_DIMENSIONS)) {
      const v = overrides[dim];
      if (typeof v === 'number' && Number.isFinite(v) && v >= 0) base[dim] = v;
    }
    const pauseMinutes = overrides.softPauseTakeoverMinutes;
    if (typeof pauseMinutes === 'number' && Number.isFinite(pauseMinutes) && pauseMinutes >= 1 && pauseMinutes <= 240 && base.takeoverMs != null) {
      base.takeoverMs = Math.round(pauseMinutes * 60_000);
    }
  }
  return Object.freeze(base);
}

const IDLE_RESET_GAP_MS = 120_000;
const DEFAULT_SOFT_PAUSE_MS = 15 * 60_000;

export function createSoftLimiter({ quota, now = () => Date.now(), resumeFile = '' } = {}) {
  const state = {
    quota,
    calls: 0,
    inputTimestamps: [],
    lastInputAt: null,
    takeoverStartedAt: null,
    pausedUntil: null,
    pausedAt: null,
    pauseReason: null,
    softLimitEvents: 0,
    lastEventAt: 0,
  };

  const pushEvent = (kind, used, limit, action, advice) => {
    const at = now();
    state.softLimitEvents++;
    state.lastEventAt = at;
    return { kind, used, limit, action, advice, profile: state.quota.profile, at };
  };

  function setQuota(nextQuota) { state.quota = nextQuota; }

  function beginTakeover() {
    const t = now();
    if (state.takeoverStartedAt == null) state.takeoverStartedAt = t;
    state.lastInputAt = t;
  }

  function endTakeoverIfIdle(idleGapMs = IDLE_RESET_GAP_MS) {
    const t = now();
    const last = state.lastInputAt ?? state.takeoverStartedAt;
    if (state.takeoverStartedAt == null) return false;
    if (last != null && t - last < idleGapMs) return false;
    state.takeoverStartedAt = null;
    state.lastInputAt = null;
    return true;
  }

  function recordCall() {
    state.calls++;
    const limits = [];
    const q = state.quota;
    if (q.callsPerTurn != null && state.calls > q.callsPerTurn) {
      limits.push(pushEvent('callsPerTurn', state.calls, q.callsPerTurn, 'warn', '会话累计工具调用超过软告警线；不影响执行，仅记录提示。'));
    }
    return limits;
  }

  function checkInput() {
    const q = state.quota;
    const limits = [];
    const t = now();
    state.lastInputAt = t;
    if (q.inputRate == null) return { limits, throttleMs: 0, softPaused: false };
    const windowMs = q.inputRateWindowMs || 10_000;
    state.inputTimestamps = state.inputTimestamps.filter((ts) => t - ts < windowMs);
    state.inputTimestamps.push(t);
    const used = state.inputTimestamps.length;
    if (used > q.inputRate) {
      limits.push(pushEvent('inputRate', used, q.inputRate, 'warn', '输入频率超过软阈值；动作仍会执行。'));
    }
    const factor = q.softPauseMultiplier;
    if (factor && used > q.inputRate * factor) {
      const oldest = state.inputTimestamps[0];
      const throttleMs = Math.max(0, Math.min(windowMs, windowMs - (t - oldest)));
      limits.push(pushEvent('inputRate', used, q.inputRate * factor, 'throttled', `输入过密：本次动作前自动降速约 ${throttleMs} ms（软整形，不拒绝）。`));
      return { limits, throttleMs, softPaused: false };
    }
    return { limits, throttleMs: 0, softPaused: false };
  }

  function checkTakeover() {
    const q = state.quota;
    const limits = [];
    const t = now();
    if (state.takeoverStartedAt == null) state.takeoverStartedAt = t;
    // 空闲后回来：重新起算连续接管窗口，避免合盖/长时间停留后一上来就暂停。
    const last = state.lastInputAt ?? state.takeoverStartedAt;
    if (t - last > IDLE_RESET_GAP_MS) state.takeoverStartedAt = t;
    if (q.takeoverMs != null) {
      const elapsed = t - state.takeoverStartedAt;
      if (elapsed > q.takeoverMs) {
        limits.push(pushEvent('takeoverMs', elapsed, q.takeoverMs, 'warn', '连续接管时间超过软阈值；可在 UI 收紧档位或稍作休息。'));
      }
      const factor = q.softPauseMultiplier;
      if (factor && elapsed > q.takeoverMs * factor) {
        state.pausedUntil = t + DEFAULT_SOFT_PAUSE_MS;
        state.pausedAt = t;
        state.pauseReason = 'takeoverMs';
        limits.push(pushEvent('takeoverMs', elapsed, q.takeoverMs * factor, 'softPaused', '连续接管超过软暂停阈值：已软暂停，需用户在星弦设置页点击「继续」恢复。'));
      }
    }
    return limits;
  }

  function consumeResumeSignal() {
    if (!resumeFile || !state.pausedUntil) return false;
    try {
      const st = fs.statSync(resumeFile);
      if (state.pausedAt != null && st.mtimeMs >= state.pausedAt - 1000) {
        try { fs.rmSync(resumeFile, { force: true }); } catch { /* ignore */ }
        resumeSoftPause();
        return true;
      }
    } catch { /* 无恢复信号文件 */ }
    return false;
  }

  function isSoftPaused() {
    if (!state.pausedUntil) return false;
    consumeResumeSignal();
    if (!state.pausedUntil) return false;
    if (now() >= state.pausedUntil) {
      state.pausedUntil = null;
      state.pausedAt = null;
      state.pauseReason = null;
      // 到期后清空接管起点，重新开始计时；否则下一次检查会立即再次暂停。
      state.takeoverStartedAt = null;
      state.lastInputAt = null;
      return false;
    }
    return state.pauseReason === 'takeoverMs';
  }

  function resumeSoftPause() {
    state.pausedUntil = null;
    state.pausedAt = null;
    state.pauseReason = null;
    state.takeoverStartedAt = null;
    state.lastInputAt = null;
    return true;
  }

  function pauseInfo() {
    return {
      paused: isSoftPaused(),
      reason: state.pauseReason,
      pausedUntil: state.pausedUntil,
      takeoverStartedAt: state.takeoverStartedAt,
    };
  }

  function status() {
    const q = state.quota;
    const t = now();
    const windowMs = q.inputRateWindowMs || 10_000;
    return {
      profile: q.profile,
      calls: state.calls,
      callsPerTurn: q.callsPerTurn,
      callsSemantics: 'session-cumulative-since-start-or-reset',
      recentInputs: state.inputTimestamps.filter((ts) => t - ts < windowMs).length,
      inputRate: q.inputRate,
      softPause: pauseInfo(),
      takeoverStartedAt: state.takeoverStartedAt,
      lastInputAt: state.lastInputAt,
      softLimitEvents: state.softLimitEvents,
      quota: { ...q },
    };
  }

  function batchBudget(args = {}) {
    const q = state.quota;
    const limits = [];
    const asked = typeof args.maxSteps === 'number' ? args.maxSteps : undefined;
    let maxSteps = q.batchSteps;
    if (maxSteps == null) maxSteps = asked != null ? asked : 500;
    if (q.batchSteps != null && asked != null && asked > q.batchSteps) {
      limits.push(pushEvent('batchSteps', asked, q.batchSteps, 'clamped', `单次 batch 超过 ${q.profile} 档软上限 ${q.batchSteps} 步，已按软上限整形执行。`));
      maxSteps = q.batchSteps;
    }
    let wallMs = q.batchWallMs;
    if (wallMs == null) {
      wallMs = typeof args.timeoutMs === 'number' && args.timeoutMs > 0 ? Math.min(args.timeoutMs, 3_600_000) : 600_000;
    } else if (typeof args.timeoutMs === 'number' && args.timeoutMs > 0) {
      wallMs = Math.min(wallMs, args.timeoutMs);
    }
    const warnSteps = q.batchStepsWarn != null ? Math.min(q.batchStepsWarn, maxSteps) : null;
    return { maxSteps, warnSteps, wallMs, softLimitEntries: limits };
  }

  function observationLimits(args = {}, kind = 'snapshot') {
    const q = state.quota;
    const limits = [];
    const clamp = (argName, quotaValue, fallbackIfUnset) => {
      const asked = args[argName];
      const hasAsked = typeof asked === 'number' && Number.isFinite(asked) && asked > 0;
      if (quotaValue === 0) return hasAsked ? asked : (fallbackIfUnset ?? null);
      const value = hasAsked ? asked : (quotaValue ?? fallbackIfUnset ?? null);
      if (quotaValue != null && value != null && value > quotaValue) {
        limits.push(pushEvent(argName, value, quotaValue, 'clamped', `${kind}.${argName} 超过 ${q.profile} 档软上限 ${quotaValue}，已按软上限整形。`));
        return quotaValue;
      }
      return value;
    };
    const maxBytes = clamp('maxBytes', q.maxBytes, null);
    const maxNodes = clamp('maxNodes', q.maxNodes, null);
    const maxDepth = clamp('maxDepth', q.maxDepth, null);
    const treeTimeoutMs = clamp('treeTimeoutMs', q.treeTimeoutMs, null);
    const maxWidth = clamp('maxWidth', q.screenshotWidth, null);
    return { maxBytes, maxNodes, maxDepth, treeTimeoutMs, maxWidth, softLimitEntries: limits };
  }

  function retentionMs(kind = 'shots') {
    return kind === 'spill' ? state.quota.spillRetentionMs : state.quota.retentionMs;
  }

  function recordExternalSoftLimit(entry) {
    const at = now();
    state.softLimitEvents++;
    state.lastEventAt = at;
    return { ...entry, profile: state.quota.profile, at };
  }

  return {
    state, setQuota, recordCall, checkInput, checkTakeover,
    beginTakeover, endTakeoverIfIdle, isSoftPaused, resumeSoftPause, pauseInfo,
    status, batchBudget, observationLimits, retentionMs, recordExternalSoftLimit,
  };
}

export function summarizeSoftLimits(entries) {
  if (!entries || entries.length === 0) return null;
  const merged = [];
  for (const item of entries) {
    if (!item) continue;
    const hit = merged.find((m) => m.kind === item.kind && m.limit === item.limit);
    if (hit) hit.used = Math.max(hit.used, item.used);
    else merged.push({ ...item });
  }
  return merged;
}

export function describeQuotaProfiles() {
  const out = {};
  for (const [name, q] of Object.entries(QUOTA_PROFILES)) out[name] = { label: q.label, ...q };
  return out;
}