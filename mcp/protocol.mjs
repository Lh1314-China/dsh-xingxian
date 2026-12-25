// 星弦 · MCP stdio 帧协议 与 JSON Schema 参数校验
// - 输入同时接受 NDJSON（每行一个 JSON）与 LSP 风格 Content-Length 头（兼容旧客户端）
// - 输出统一 NDJSON（MCP stdio 规范），并在写入前做 stdout 守卫
// - 校验器支持本插件 schema 用到的全部关键字，纯函数、可单测

import { StringDecoder } from 'node:string_decoder';

export const PROTOCOL_VERSION = '2025-06-18';
export const SUPPORTED_PROTOCOL_VERSIONS = Object.freeze([
  '2025-06-18', '2025-03-26', '2024-11-05', '2026-07-28',
]);
export const MAX_LINE_BYTES = 64 * 1024 * 1024;

// ---------------------------------------------------------------------------
// 入站解析：按字节流切出完整 JSON 文本帧
// ---------------------------------------------------------------------------
export class MessageReader {
  constructor({ maxBytes = MAX_LINE_BYTES } = {}) {
    this.maxBytes = maxBytes;
    this.buffer = Buffer.alloc(0);
    this.mode = 'detect'; // detect | ndjson | lsp
    this.lspRemaining = -1;
  }

  // 返回 { messages: [obj], errors: [string] }
  push(chunk) {
    const messages = [];
    const errors = [];
    if (!chunk || chunk.length === 0) return { messages, errors };
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : Buffer.from(chunk);
    if (this.buffer.length > this.maxBytes * 2) {
      errors.push('inbound buffer exceeded safety cap; reset');
      this.buffer = Buffer.alloc(0);
      return { messages, errors };
    }
    let guard = 0;
    while (guard++ < 100000) {
      if (this.mode === 'detect') {
        const text = this.buffer.toString('utf8', 0, Math.min(this.buffer.length, 32));
        const trimmed = text.replace(/^\uFEFF/, '').trimStart();
        if (trimmed.length === 0) break;
        if (trimmed.startsWith('{') || trimmed.startsWith('[')) { this.mode = 'ndjson'; continue; }
        if (/^Content-Length\s*:/i.test(trimmed)) { this.mode = 'lsp'; continue; }
        // 可能是尚未读全的头部
        if (this.buffer.length < 32 && !text.includes('\n')) break;
        // 非法起始：按行丢弃并记错
        const nl = this.buffer.indexOf(0x0a);
        if (nl < 0) break;
        const bad = this.buffer.subarray(0, nl).toString('utf8').trim();
        this.buffer = this.buffer.subarray(nl + 1);
        if (bad) errors.push(`ignored non-JSON line: ${bad.slice(0, 80)}`);
        continue;
      }
      if (this.mode === 'ndjson') {
        const nl = this.buffer.indexOf(0x0a);
        if (nl < 0) break;
        let line = this.buffer.subarray(0, nl).toString('utf8');
        this.buffer = this.buffer.subarray(nl + 1);
        if (line.endsWith('\r')) line = line.slice(0, -1);
        const trimmed = line.replace(/^\uFEFF/, '').trim();
        if (!trimmed) continue;
        try {
          const parsed = JSON.parse(trimmed);
          if (Array.isArray(parsed)) messages.push(...parsed);
          else messages.push(parsed);
        } catch (error) {
          errors.push(`invalid JSON frame: ${error.message}`);
        }
        continue;
      }
      // lsp: headers + \r\n\r\n + body
      if (this.lspRemaining < 0) {
        const sep = this.buffer.indexOf('\r\n\r\n');
        const sep2 = sep < 0 ? this.buffer.indexOf('\n\n') : -1;
        const at = sep >= 0 ? sep : sep2;
        if (at < 0) break;
        const sepLen = sep >= 0 ? 4 : 2;
        const headerText = this.buffer.subarray(0, at).toString('utf8');
        const lenMatch = /Content-Length\s*:\s*(\d+)/i.exec(headerText);
        this.buffer = this.buffer.subarray(at + sepLen);
        if (!lenMatch) { errors.push('LSP frame without Content-Length'); continue; }
        const len = Number(lenMatch[1]);
        if (!Number.isFinite(len) || len < 0 || len > this.maxBytes) { errors.push('LSP frame length out of range'); continue; }
        this.lspRemaining = len;
      }
      if (this.buffer.length < this.lspRemaining) break;
      const body = this.buffer.subarray(0, this.lspRemaining).toString('utf8');
      this.buffer = this.buffer.subarray(this.lspRemaining);
      this.lspRemaining = -1;
      try {
        const parsed = JSON.parse(body);
        if (Array.isArray(parsed)) messages.push(...parsed);
        else messages.push(parsed);
      } catch (error) {
        errors.push(`invalid LSP JSON body: ${error.message}`);
      }
    }
    return { messages, errors };
  }
}

export function encodeMessage(message) {
  return JSON.stringify(message) + '\n';
}

// ---------------------------------------------------------------------------
// JSON Schema 子集校验
// ---------------------------------------------------------------------------
function typeOfValue(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number';
  return typeof value;
}

function matchesType(value, expected) {
  const actual = typeOfValue(value);
  if (expected === 'number') return actual === 'number' || actual === 'integer';
  if (expected === 'integer') return actual === 'integer' || (typeof value === 'number' && Number.isInteger(value));
  return actual === expected;
}

function deepEqual(a, b) {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (typeof a !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!deepEqual(a[i], b[i])) return false;
    return true;
  }
  const ka = Object.keys(a), kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  for (const k of ka) if (!deepEqual(a[k], b[k])) return false;
  return true;
}

export function validateValue(schema, value, path = '$', errors = [], depth = 0) {
  if (depth > 24) { errors.push(`${path}: schema nesting too deep`); return errors; }
  if (!schema || typeof schema !== 'object') return errors;
  if (schema.nullable === true && value === null) return errors;
  if (schema.const !== undefined && !deepEqual(value, schema.const)) {
    errors.push(`${path}: must equal ${JSON.stringify(schema.const)}`);
    return errors;
  }
  if (Array.isArray(schema.enum) && !schema.enum.some((item) => deepEqual(item, value))) {
    errors.push(`${path}: must be one of ${schema.enum.map((v) => JSON.stringify(v)).join(', ')}`);
    return errors;
  }
  if (schema.type) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((t) => matchesType(value, t))) {
      const printable = types.join(' or ');
      errors.push(`${path}: expected ${printable}, got ${typeOfValue(value)}`);
      return errors;
    }
  }
  if (typeof value === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength) errors.push(`${path}: length must be >= ${schema.minLength}`);
    if (schema.maxLength !== undefined && value.length > schema.maxLength) errors.push(`${path}: length must be <= ${schema.maxLength}`);
    if (schema.pattern !== undefined) {
      let re;
      try { re = new RegExp(schema.pattern, schema.patternFlags ?? 'u'); } catch { re = undefined; }
      if (re && !re.test(value)) errors.push(`${path}: does not match pattern ${schema.pattern}`);
    }
    if (Array.isArray(schema.format)) {
      const fails = {
        integer: (v) => !/^-?\d+$/.test(v),
        number: (v) => !/^-?(?:\d+\.?\d*|\.\d+)$/.test(v),
        hex: (v) => !/^[0-9a-fA-F]*$/.test(v),
        base64: (v) => !/^[A-Za-z0-9+/=\s]*$/.test(v),
      };
      for (const fmt of schema.format) if (fails[fmt] && fails[fmt](value)) errors.push(`${path}: invalid ${fmt}`);
    }
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) { errors.push(`${path}: must be a finite number`); return errors; }
    if (schema.minimum !== undefined && value < schema.minimum) errors.push(`${path}: must be >= ${schema.minimum}`);
    if (schema.maximum !== undefined && value > schema.maximum) errors.push(`${path}: must be <= ${schema.maximum}`);
    if (schema.exclusiveMinimum !== undefined && value <= schema.exclusiveMinimum) errors.push(`${path}: must be > ${schema.exclusiveMinimum}`);
    if (schema.exclusiveMaximum !== undefined && value >= schema.exclusiveMaximum) errors.push(`${path}: must be < ${schema.exclusiveMaximum}`);
    if (schema.multipleOf !== undefined && Math.abs(value / schema.multipleOf - Math.round(value / schema.multipleOf)) > 1e-9) {
      errors.push(`${path}: must be a multiple of ${schema.multipleOf}`);
    }
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) errors.push(`${path}: needs at least ${schema.minItems} items`);
    if (schema.maxItems !== undefined && value.length > schema.maxItems) errors.push(`${path}: allows at most ${schema.maxItems} items`);
    if (schema.uniqueItems) {
      for (let i = 0; i < value.length; i++) for (let j = i + 1; j < value.length; j++) {
        if (deepEqual(value[i], value[j])) { errors.push(`${path}[${j}]: duplicate item`); i = value.length; break; }
      }
    }
    if (schema.items && typeof schema.items === 'object' && !Array.isArray(schema.items)) {
      for (let i = 0; i < value.length; i++) validateValue(schema.items, value[i], `${path}[${i}]`, errors, depth + 1);
    } else if (Array.isArray(schema.items)) {
      for (let i = 0; i < value.length && i < schema.items.length; i++) validateValue(schema.items[i], value[i], `${path}[${i}]`, errors, depth + 1);
      if (schema.additionalItems === false && value.length > schema.items.length) errors.push(`${path}: too many tuple items`);
    }
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const props = schema.properties ?? {};
    if (Array.isArray(schema.required)) {
      for (const key of schema.required) {
        if (!Object.hasOwn(value, key) || value[key] === undefined) errors.push(`${path}: missing required property "${key}"`);
      }
    }
    if (schema.minProperties !== undefined && Object.keys(value).length < schema.minProperties) errors.push(`${path}: needs at least ${schema.minProperties} properties`);
    if (schema.maxProperties !== undefined && Object.keys(value).length > schema.maxProperties) errors.push(`${path}: allows at most ${schema.maxProperties} properties`);
    for (const [key, item] of Object.entries(value)) {
      if (item === undefined) continue;
      if (Object.hasOwn(props, key)) {
        validateValue(props[key], item, `${path}.${key}`, errors, depth + 1);
      } else if (schema.additionalProperties === false) {
        errors.push(`${path}: unknown property "${key}"`);
      } else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
        validateValue(schema.additionalProperties, item, `${path}.${key}`, errors, depth + 1);
      }
    }
  }
  if (Array.isArray(schema.anyOf)) {
    const ok = schema.anyOf.some((sub) => {
      const subErrors = [];
      validateValue(sub, value, path, subErrors, depth + 1);
      return subErrors.length === 0;
    });
    if (!ok) errors.push(`${path}: does not match any allowed shape`);
  }
  if (Array.isArray(schema.oneOf)) {
    let count = 0;
    for (const sub of schema.oneOf) {
      const subErrors = [];
      validateValue(sub, value, path, subErrors, depth + 1);
      if (subErrors.length === 0) count++;
    }
    if (count !== 1) errors.push(`${path}: must match exactly one allowed shape (matched ${count})`);
  }
  if (schema.not) {
    const subErrors = [];
    validateValue(schema.not, value, path, subErrors, depth + 1);
    if (subErrors.length === 0) errors.push(`${path}: matches a forbidden shape`);
  }
  if (Array.isArray(schema.allOf)) {
    for (const sub of schema.allOf) validateValue(sub, value, path, errors, depth + 1);
  }
  return errors;
}

// 参数校验：未传的带 default 属性不在此填充（保持入参原样做审计与 grant 摘要），
// 由处理器自己用 schemaDefault 读取缺省值。
export function validateArguments(schema, args) {
  const errors = [];
  if (args === undefined || args === null) args = {};
  if (typeof args !== 'object' || Array.isArray(args)) {
    return { ok: false, errors: ['$: arguments must be a JSON object'] };
  }
  validateValue(schema, args, '$', errors);
  return { ok: errors.length === 0, errors };
}

export function schemaDefault(schema, key, fallback) {
  const prop = schema?.properties?.[key];
  if (prop && Object.hasOwn(prop, 'default')) return prop.default;
  return fallback;
}

export function withDefaults(schema, args) {
  const out = { ...(args ?? {}) };
  const props = schema?.properties ?? {};
  for (const [key, prop] of Object.entries(props)) {
    if (out[key] === undefined && prop && Object.hasOwn(prop, 'default')) out[key] = prop.default;
  }
  return out;
}

// 把服务端 tool 定义整理为 MCP tools/list 条目（去掉内部元数据）
export function toMcpTool(def) {
  const tool = { name: def.name, description: def.description, inputSchema: stripInternal(def.inputSchema ?? { type: 'object', properties: {} }) };
  if (def.annotations) tool.annotations = def.annotations;
  if (def.outputSchema) tool.outputSchema = stripInternal(def.outputSchema);
  return tool;
}

function stripInternal(schema) {
  if (Array.isArray(schema)) return schema.map(stripInternal);
  if (!schema || typeof schema !== 'object') return schema;
  const out = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key.startsWith('x-xx') || key === 'x-internal') continue;
    out[key] = stripInternal(value);
  }
  return out;
}

// 稳定 JSON（键排序）用于 grant 摘要与去重
export function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']';
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + stableStringify(value[k])).join(',') + '}';
}

export class StdoutGuard {
  constructor(stream = process.stdout, onViolation = () => {}) {
    this.stream = stream;
    this.onViolation = onViolation;
    this.originals = null;
    this.allowed = false;
  }
  install() {
    if (this.originals) return;
    const stream = this.stream;
    this.originals = { write: stream.write.bind(stream), log: console.log, info: console.info };
    stream.write = (chunk, encoding, cb) => {
      if (this.allowed) return this.originals.write(chunk, encoding, cb);
      this.onViolation(typeof chunk === 'string' ? chunk.slice(0, 200) : '<buffer>');
      return true;
    };
  }
  writeLine(line) {
    if (!this.originals) return this.stream.write(line);
    this.allowed = true;
    try { return this.originals.write(line); } finally { this.allowed = false; }
  }
  uninstall() {
    if (!this.originals) return;
    this.stream.write = this.originals.write;
    console.log = this.originals.log;
    console.info = this.originals.info;
    this.originals = null;
  }
}