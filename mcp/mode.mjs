// 星弦 · 安全模式（safe / free）
// 规则：
//   - 模式文件只有一个：<dataRoot>/mode.json = { "mode": "safe" | "free", "changedAt", "changedBy", "reason" }
//   - 文件缺失 / 损坏 / 不可读 / 未知值 → fail-closed：按 safe 处理，并给出告警（不是静默 free）
//   - 只有用户 UI（Host 回环路由）能写；模型工具 `safety_mode` 只读
//   - 读路径按 mtime+size 缓存，避免热路径重复同步读盘

import fs from 'node:fs';
import { paths, atomicWriteJson, readJsonSafe } from './paths.mjs';

export const MODES = Object.freeze(['safe', 'free']);
export const DEFAULT_MODE = 'safe';

export function modeFile() {
  return paths.modeFile();
}

export function parseModeDocument(doc) {
  if (!doc || typeof doc !== 'object') return { mode: DEFAULT_MODE, valid: false, warning: 'mode file missing or malformed; failing closed to safe' };
  if (doc.mode !== 'safe' && doc.mode !== 'free') return { mode: DEFAULT_MODE, valid: false, warning: `unknown mode value; failing closed to safe` };
  return {
    mode: doc.mode,
    valid: true,
    warning: null,
    changedAt: typeof doc.changedAt === 'number' ? doc.changedAt : undefined,
    changedBy: typeof doc.changedBy === 'string' ? doc.changedBy : undefined,
    reason: typeof doc.reason === 'string' ? doc.reason : undefined,
  };
}

let cache = { key: null, doc: null, result: null };

function statKey(file) {
  try {
    const st = fs.statSync(file);
    return `${st.mtimeMs}:${st.size}`;
  } catch (error) {
    return `err:${error.code || 'unknown'}`;
  }
}

export function readModeDocument({ noCache = false } = {}) {
  const file = modeFile();
  const key = statKey(file);
  if (!noCache && cache.key === key && cache.result) return cache.result;
  let doc = null;
  let readError = null;
  try {
    const raw = fs.readFileSync(file, 'utf8');
    doc = raw.trim() ? JSON.parse(raw) : null;
    if (doc === null) readError = 'EMPTY';
  } catch (error) {
    if (error.code !== 'ENOENT') readError = error.code || 'READ_ERROR';
  }
  const result = parseModeDocument(doc);
  if (readError === 'EMPTY') result.warning = 'mode file is empty; failing closed to safe';
  else if (readError && readError !== 'ENOENT') result.warning = `mode file unreadable (${readError}); failing closed to safe`;
  result.file = file;
  result.readError = readError;
  cache = { key, doc, result };
  return result;
}

export function readMode(options) {
  return readModeDocument(options).mode;
}

export function modeIsFree() {
  return readMode() === 'free';
}

// 仅 Host UI 路由调用。changedBy: 'ui' | 'cli' | 'default' ...
export function writeMode(nextMode, meta = {}) {
  if (nextMode !== 'safe' && nextMode !== 'free') {
    const err = new Error(`invalid mode: ${String(nextMode)}`);
    err.code = 'INVALID_MODE';
    throw err;
  }
  const previous = readModeDocument({ noCache: true }).mode;
  const document = {
    mode: nextMode,
    changedAt: Date.now(),
    changedBy: String(meta.changedBy ?? 'ui').slice(0, 64),
    ...(meta.reason ? { reason: String(meta.reason).slice(0, 240) } : {}),
  };
  atomicWriteJson(modeFile(), document);
  cache = { key: null, doc: null, result: null };
  const after = readModeDocument({ noCache: true });
  return { mode: after.mode, previous, document, file: modeFile(), valid: after.valid };
}

export function ensureModeFile() {
  const file = modeFile();
  if (!fs.existsSync(file)) {
    try { atomicWriteJson(file, { mode: DEFAULT_MODE, changedAt: Date.now(), changedBy: 'default', reason: 'initial safe default' }); } catch { /* ignore */ }
  }
  return readModeDocument({ noCache: true });
}

export function resetModeCache() {
  cache = { key: null, doc: null, result: null };
}

// 给策略引擎与健康检查用的模式摘要
export function modeSummary() {
  const doc = readModeDocument();
  return {
    mode: doc.mode,
    valid: doc.valid,
    warning: doc.warning,
    file: doc.file,
    changedAt: doc.changedAt,
    changedBy: doc.changedBy,
    reason: doc.reason,
    semantics: doc.mode === 'free'
      ? 'free: 仅放宽物理输入遮挡校验（被遮挡点也可发送输入）；宿主保护、审批与策略底线与 safe 相同'
      : 'safe: 默认档；被遮挡点拒绝物理输入；宿主保护、审批与策略底线始终开启',
  };
}