// 星弦 · 文件工具（全部经 path-guard 路径校验）
// 支持 read / write / append / list / stat / hash / mkdir / copy / move / delete / exists

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { checkPath, pathWithin } from './path-guard.mjs';
import { ERROR_CODES, XxError } from '../errors.mjs';

export const READ_DEFAULT_BYTES = 262_144;
export const READ_MAX_BYTES = 2_000_000;
export const WRITE_MAX_BYTES = 4_000_000;
export const LIST_LIMIT_DEFAULT = 200;
export const LIST_LIMIT_MAX = 2000;

function encodeText(text, encoding = 'utf8') {
  if (encoding === 'base64') return Buffer.from(String(text), 'base64');
  if (encoding === 'hex') return Buffer.from(String(text), 'hex');
  return Buffer.from(String(text), 'utf8');
}

function decodeBuffer(buf, encoding = 'utf8') {
  if (encoding === 'latin1') return buf.toString('latin1');
  return buf.toString('utf8');
}

function statToJson(file, st) {
  return {
    path: file,
    size: st.size,
    isFile: st.isFile(),
    isDirectory: st.isDirectory(),
    isSymbolicLink: st.isSymbolicLink(),
    createdAt: st.birthtimeMs,
    modifiedAt: st.mtimeMs,
    accessedAt: st.atimeMs,
    readonly: Boolean(st.mode & 0o200 ? false : true),
  };
}

const READ_ONLY_ACTIONS = new Set(['read', 'list', 'stat', 'hash', 'exists']);
function requireGuard(raw, options, action) {
  const fresh = Object.prototype.hasOwnProperty.call(options ?? {}, 'fresh') ? options.fresh : !READ_ONLY_ACTIONS.has(action);
  const guard = checkPath(raw, { ...(options ?? {}), fresh });
  if (!guard.ok) {
    throw new XxError(ERROR_CODES.PATH_DENIED, `file.${action}: ${guard.blocking?.join('; ') || guard.code}`, {
      details: { path: raw, reasons: guard.reasons, code: guard.code },
      hint: '星弦拒绝 UNC、设备路径、8.3 短名逃逸与指向系统目录的链接；请改用普通本地路径。',
    });
  }
  return guard;
}

export async function fileAction(args) {
  const action = String(args.action || 'read').toLowerCase();
  switch (action) {
    case 'read': return readFileAction(args);
    case 'write': return writeFileAction(args, 'write');
    case 'append': return writeFileAction(args, 'append');
    case 'list': return listAction(args);
    case 'stat': return statAction(args);
    case 'hash': return hashAction(args);
    case 'mkdir': return mkdirAction(args);
    case 'copy': return copyMoveAction(args, 'copy');
    case 'move': return copyMoveAction(args, 'move');
    case 'delete': return deleteAction(args);
    case 'exists': return existsAction(args);
    default:
      throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, `file: unknown action "${action}"`, { hint: '支持 read/write/append/list/stat/hash/mkdir/copy/move/delete/exists' });
  }
}

function readFileAction(args) {
  const guard = requireGuard(args.path, { mustExist: true }, 'read');
  const real = guard.real;
  const st = fs.statSync(real);
  if (st.isDirectory()) {
    throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, 'file.read: path is a directory (use action=list)');
  }
  const requested = Number(args.maxBytes) > 0 ? Number(args.maxBytes) : READ_DEFAULT_BYTES;
  const maxBytes = Math.min(READ_MAX_BYTES, Math.max(1, requested));
  const encoding = String(args.encoding || 'utf8');
  const offset = Math.max(0, Number(args.offset) || 0);
  const length = Math.min(maxBytes, Math.max(0, Number(args.length) || (st.size - offset), 0));
  const fd = fs.openSync(real, 'r');
  let buffer;
  let actualRead = 0;
  try {
    buffer = Buffer.alloc(Math.min(length, Math.max(0, st.size - offset)));
    if (buffer.length > 0) actualRead = fs.readSync(fd, buffer, 0, buffer.length, offset);
  } finally {
    fs.closeSync(fd);
  }
  if (actualRead < buffer.length) buffer = buffer.subarray(0, actualRead);
  let text = encoding === 'base64' ? buffer.toString('base64') : decodeBuffer(buffer, encoding);
  if (Number.isInteger(args.startLine) || Number.isInteger(args.endLine)) {
    const lines = text.split(/\r?\n/);
    const start = Math.max(1, args.startLine || 1) - 1;
    const end = Math.min(lines.length, args.endLine || lines.length);
    text = lines.slice(start, end).join('\n');
  }
  return {
    ok: true,
    action: 'read',
    path: args.path,
    resolvedPath: real,
    size: st.size,
    offset,
    bytesRead: buffer.length,
    truncated: offset + buffer.length < st.size,
    encoding,
    modifiedAt: st.mtimeMs,
    text,
  };
}

function writeFileAction(args, mode) {
  const guard = requireGuard(args.path, { forWrite: true, allowSystem: Boolean(args.allowSystem) }, mode);
  const real = guard.real;
  if (guard.isSensitive && !args.allowSystem) {
    throw new XxError(ERROR_CODES.PATH_DENIED, `file.${mode}: refusing to write sensitive system path`, { details: { path: real } });
  }
  const encoding = String(args.encoding || 'utf8');
  const buffer = encodeText(args.content ?? '', encoding);
  if (buffer.length > WRITE_MAX_BYTES) {
    throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, `file.${mode}: content exceeds ${WRITE_MAX_BYTES} bytes`, { details: { bytes: buffer.length } });
  }
  if (args.createParents === true) fs.mkdirSync(path.dirname(real), { recursive: true });
  if (!fs.existsSync(path.dirname(real))) {
    throw new XxError(ERROR_CODES.SYSTEM_ERROR, `file.${mode}: parent directory does not exist (set createParents=true)`, { details: { parent: path.dirname(real) } });
  }
  if (mode === 'append') fs.appendFileSync(real, buffer);
  else fs.writeFileSync(real, buffer);
  const st = fs.statSync(real);
  return { ok: true, action: mode, path: args.path, resolvedPath: real, bytesWritten: buffer.length, size: st.size, modifiedAt: st.mtimeMs };
}

function listAction(args) {
  const guard = requireGuard(args.path, { allowSystem: true, allowSensitive: true, mustExist: true }, 'list');
  const real = guard.real;
  const st = fs.statSync(real);
  if (!st.isDirectory()) throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, 'file.list: path is not a directory');
  const limit = Math.min(LIST_LIMIT_MAX, Math.max(1, Number(args.limit) || LIST_LIMIT_DEFAULT));
  const recursive = Boolean(args.recursive);
  const includeHidden = args.includeHidden !== false;
  const pattern = args.pattern ? new RegExp(String(args.pattern), 'i') : null;
  const entries = [];
  let truncated = false;
  const walk = (dir, depth) => {
    if (entries.length >= limit) { truncated = true; return; }
    let names;
    try { names = fs.readdirSync(dir, { withFileTypes: true }); } catch (error) {
      entries.push({ name: path.basename(dir), path: path.join(dir, '*'), error: error.code || error.message });
      return;
    }
    names.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
    for (const item of names) {
      if (entries.length >= limit) { truncated = true; break; }
      if (!includeHidden && item.name.startsWith('.')) continue;
      const full = path.join(dir, item.name);
      const rel = path.relative(real, full);
      if (pattern && !pattern.test(item.name) && !pattern.test(rel)) continue;
      let entry = { name: item.name, path: full, relative: rel, isDirectory: item.isDirectory(), isFile: item.isFile(), isSymbolicLink: item.isSymbolicLink() };
      try {
        const s = fs.statSync(full);
        entry.size = s.size;
        entry.modifiedAt = s.mtimeMs;
      } catch { entry.unreadable = true; }
      entries.push(entry);
      if (recursive && item.isDirectory() && depth < 8) walk(full, depth + 1);
    }
  };
  walk(real, 0);
  return { ok: true, action: 'list', path: args.path, resolvedPath: real, count: entries.length, truncated, recursive, entries };
}

function statAction(args) {
  const guard = requireGuard(args.path, { allowSystem: true, allowSensitive: true }, 'stat');
  let st;
  try { st = fs.lstatSync(guard.real); } catch (error) {
    const guard2 = checkPath(args.path, { allowSystem: true, allowSensitive: true, mustExist: true }, 'stat');
    st = fs.statSync(guard2.real);
    return { ok: true, action: 'stat', path: args.path, resolvedPath: guard2.real, exists: true, ...statToJson(guard2.real, st) };
  }
  return { ok: true, action: 'stat', path: args.path, resolvedPath: guard.real, exists: true, ...statToJson(guard.real, st) };
}

function hashAction(args) {
  const guard = requireGuard(args.path, { mustExist: true }, 'hash');
  const real = guard.real;
  const st = fs.statSync(real);
  if (!st.isFile()) throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, 'file.hash: path is not a file');
  const algorithm = String(args.algorithm || 'sha256').toLowerCase();
  if (!['sha256', 'sha1', 'md5', 'sha512'].includes(algorithm)) {
    throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, `unsupported hash algorithm: ${algorithm}`);
  }
  const hash = crypto.createHash(algorithm);
  const fd = fs.openSync(real, 'r');
  try {
    const chunk = Buffer.alloc(1024 * 1024);
    let pos = 0;
    for (;;) {
      const n = fs.readSync(fd, chunk, 0, chunk.length, pos);
      if (n <= 0) break;
      hash.update(chunk.subarray(0, n));
      pos += n;
    }
  } finally {
    fs.closeSync(fd);
  }
  return { ok: true, action: 'hash', path: args.path, resolvedPath: real, algorithm, digest: hash.digest('hex'), size: st.size };
}

function mkdirAction(args) {
  const guard = requireGuard(args.path, { forWrite: true }, 'mkdir');
  fs.mkdirSync(guard.real, { recursive: args.recursive !== false });
  return { ok: true, action: 'mkdir', path: args.path, resolvedPath: guard.real, created: true };
}

function copyMoveAction(args, mode) {
  const source = requireGuard(args.path || args.source, { mustExist: true }, mode);
  const destRaw = args.destination || args.to;
  const dest = requireGuard(destRaw, { forWrite: true }, mode);
  if (path.resolve(source.real).toLowerCase() === path.resolve(dest.real).toLowerCase()) {
    throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, `file.${mode}: source and destination are the same`);
  }
  const sst = fs.statSync(source.real);
  let target = dest.real;
  if (sst.isDirectory() && fs.existsSync(target) && fs.statSync(target).isDirectory()) {
    target = path.join(target, path.basename(source.real));
  } else if (sst.isDirectory()) {
    target = path.join(target, path.basename(source.real));
  }
  if (path.resolve(target).toLowerCase().startsWith(path.resolve(source.real).toLowerCase() + '\\')) {
    throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, `file.${mode}: cannot copy/move a directory into itself`);
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const overwrite = Boolean(args.overwrite);
  if (fs.existsSync(target) && !overwrite) {
    throw new XxError(ERROR_CODES.SYSTEM_ERROR, `file.${mode}: destination already exists (set overwrite=true)`, { details: { destination: target } });
  }
  if (mode === 'copy') {
    fs.cpSync(source.real, target, { recursive: sst.isDirectory(), force: overwrite, errorOnExist: !overwrite });
  } else {
    try {
      fs.renameSync(source.real, target);
    } catch (error) {
      if (error.code !== 'EXDEV') throw error;
      fs.cpSync(source.real, target, { recursive: sst.isDirectory(), force: overwrite });
      fs.rmSync(source.real, { recursive: true, force: true });
    }
  }
  const dst = fs.statSync(target);
  return { ok: true, action: mode, source: source.real, destination: target, bytes: dst.size, isDirectory: dst.isDirectory() };
}

function deleteAction(args) {
  const guard = requireGuard(args.path, { allowSystem: Boolean(args.allowSystem) }, 'delete');
  const real = guard.real;
  let st;
  try { st = fs.lstatSync(real); } catch (error) {
    if (error.code === 'ENOENT') return { ok: true, action: 'delete', path: args.path, resolvedPath: real, existed: false, deleted: false };
    throw error;
  }
  const recursive = Boolean(args.recursive) || st.isDirectory();
  if (st.isDirectory() && !args.recursive) {
    throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, 'file.delete: directory requires recursive=true');
  }
  fs.rmSync(real, { recursive, force: false });
  return { ok: true, action: 'delete', path: args.path, resolvedPath: real, existed: true, deleted: true, wasDirectory: st.isDirectory(), recursive };
}

function existsAction(args) {
  const guard = checkPath(args.path, { allowSystem: true, allowSensitive: true });
  if (!guard.ok) return { ok: true, action: 'exists', path: args.path, exists: false, denied: true, reasons: guard.blocking };
  try {
    const st = fs.statSync(guard.real);
    return { ok: true, action: 'exists', path: args.path, resolvedPath: guard.real, exists: true, isFile: st.isFile(), isDirectory: st.isDirectory(), size: st.size };
  } catch {
    return { ok: true, action: 'exists', path: args.path, resolvedPath: guard.real, exists: false };
  }
}