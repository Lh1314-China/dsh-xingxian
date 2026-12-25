// 星弦 · 测试：错误模型 / 协议帧 / JSON Schema 子集校验 / StdoutGuard
import assert from 'node:assert/strict';
import { createSuite, runSuiteMain, throwsRegex } from './helpers.mjs';
import {
  ERROR_CODES, XxError, xxError, isXxError, normalizeError, errorResult, textResult, jsonResult, redactErrorMessage,
} from '../mcp/errors.mjs';
import {
  MessageReader, encodeMessage, validateValue, validateArguments, schemaDefault, withDefaults,
  toMcpTool, stableStringify, StdoutGuard, PROTOCOL_VERSION, MAX_LINE_BYTES,
} from '../mcp/protocol.mjs';

const suite = createSuite('protocol-errors');

suite.test('ERROR_CODES 均为 XX_ 前缀且互不重复', () => {
  const values = Object.values(ERROR_CODES);
  assert.ok(values.length >= 25);
  for (const v of values) assert.match(v, /^XX_[A-Z_]+$/);
  assert.equal(new Set(values).size, values.length);
});

suite.test('XxError.toObject / format 保留 hint/details/payload/retryable', () => {
  const err = new XxError(ERROR_CODES.PATH_DENIED, 'denied', { hint: 'use local path', details: { a: 1 }, retryable: true, payload: { x: 1 } });
  assert.equal(err.name, 'XxError');
  assert.deepEqual(err.toObject(), {
    code: 'XX_PATH_DENIED', message: 'denied', hint: 'use local path', details: { a: 1 }, payload: { x: 1 }, retryable: true,
  });
  assert.equal(err.format(), 'XX_PATH_DENIED: denied | hint: use local path | details: {"a":1}');
});

suite.test('XxError.format 截断超长 details 并容忍不可序列化对象', () => {
  const long = new XxError(ERROR_CODES.INTERNAL, 'x', { details: 'a'.repeat(1300) });
  assert.ok(long.format().endsWith('…'));
  const cyclic = {}; cyclic.self = cyclic;
  const err = new XxError(ERROR_CODES.INTERNAL, 'cyclic', { details: cyclic });
  assert.match(err.format(), /details: \[object Object\]/);
});

suite.test('isXxError 识别鸭子类型对象，normalizeError 包装普通 Error', () => {
  assert.equal(isXxError(new XxError('XX_A', 'a')), true);
  assert.equal(isXxError({ code: 'XX_B', message: 'b' }), true);
  assert.equal(isXxError({ code: 'E_B', message: 'b' }), false);
  const wrapped = normalizeError(new Error('boom'));
  assert.equal(wrapped.code, ERROR_CODES.INTERNAL);
  assert.equal(wrapped.message, 'boom');
  const raw = normalizeError('plain');
  assert.equal(raw.code, ERROR_CODES.INTERNAL);
  assert.equal(raw.message, 'plain');
});

suite.test('errorResult / textResult / jsonResult 输出 MCP 内容块', () => {
  const r = errorResult(new XxError(ERROR_CODES.INVALID_ARGUMENTS, 'bad arg', { hint: 'fix it' }));
  assert.equal(r.isError, true);
  assert.equal(r.content[0].type, 'text');
  assert.match(r.content[0].text, /^XX_INVALID_ARGUMENTS: bad arg \| hint: fix it/);
  assert.equal(r.structuredContent.ok, false);
  assert.equal(r.structuredContent.error.code, 'XX_INVALID_ARGUMENTS');

  const t = textResult('hello', { structured: { n: 1 } });
  assert.deepEqual(t, { content: [{ type: 'text', text: 'hello' }], structuredContent: { n: 1 } });

  const j = jsonResult({ a: 1 });
  assert.equal(j.structuredContent.ok, true);
  assert.equal(j.structuredContent.a, 1);
  const je = jsonResult({ ok: false, code: 'XX_X' }, { isError: true, text: 'err' });
  assert.equal(je.isError, true);
  assert.equal(je.content[0].text, 'err');
  assert.equal(je.structuredContent.ok, false);
});

suite.test('redactErrorMessage 脱敏 bearer/token/pat/query 参数', () => {
  const text = redactErrorMessage('Authorization: Bearer abcdef123456789 ghp_abcdefghijklmnop https://x.test/?token=secret123&sig=zzz');
  assert.ok(!text.includes('abcdef123456789'));
  assert.ok(!text.includes('ghp_abcdefghijklmnop'));
  assert.ok(!text.includes('secret123'));
  assert.ok(!text.includes('zzz'));
  assert.match(text, /\[redacted\]/);
});

suite.test('MessageReader：NDJSON 分块、CRLF、BOM、批量数组', () => {
  const reader = new MessageReader();
  const line1 = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' });
  const line2 = JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  let res = reader.push(Buffer.from('\uFEFF' + line1.slice(0, 5)));
  assert.equal(res.messages.length, 0);
  res = reader.push(Buffer.from(line1.slice(5) + '\r\n' + line2 + '\n'));
  assert.equal(res.messages.length, 2);
  assert.equal(res.messages[0].id, 1);
  assert.equal(res.messages[1].method, 'tools/list');
  res = reader.push(Buffer.from(JSON.stringify([{ id: 3 }, { id: 4 }]) + '\n'));
  assert.deepEqual(res.messages.map((m) => m.id), [3, 4]);
});

suite.test('MessageReader：坏 JSON 行报错但继续处理后续帧', () => {
  const reader = new MessageReader();
  const res = reader.push(Buffer.from('{bad json}\n{"ok":true}\nplain-garbage\n'));
  assert.equal(res.messages.length, 1);
  assert.equal(res.messages[0].ok, true);
  assert.equal(res.errors.length, 2);
});

suite.test('MessageReader：LSP Content-Length 帧与交错格式', () => {
  const reader = new MessageReader();
  const body = JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'initialize' });
  const frame = `Content-Length: ${Buffer.byteLength(body)}\r\nContent-Type: application/vscode-jsonrpc\r\n\r\n${body}`;
  const part1 = reader.push(Buffer.from(frame.slice(0, 30)));
  assert.equal(part1.messages.length, 0);
  const part2 = reader.push(Buffer.from(frame.slice(30)));
  assert.equal(part2.messages.length, 1);
  assert.equal(part2.messages[0].id, 9);
  const frame2 = `Content-Length: ${Buffer.byteLength('{"id":10}')}\r\n\r\n{"id":10}`;
  const part3 = reader.push(Buffer.from(frame2 + frame2));
  assert.deepEqual(part3.messages.map((m) => m.id), [10, 10]);
});

suite.test('MessageReader：超长缓冲区保护与无 Content-Length 错误', () => {
  const reader = new MessageReader({ maxBytes: 64 });
  const huge = reader.push(Buffer.from('{"x":"' + 'a'.repeat(200) + '"}\n'));
  assert.equal(huge.messages.length, 0);
  assert.match(huge.errors.join(';'), /safety cap/);
  const reader2 = new MessageReader();
  const bad = reader2.push(Buffer.from('Content-Length: abc\r\nX: 1\r\n\r\n{}'));
  assert.equal(bad.messages.length, 0);
  assert.match(bad.errors.join(';'), /without Content-Length|length out of range/);
});

suite.test('encodeMessage 输出单行 JSON + 换行', () => {
  const line = encodeMessage({ a: 1, b: '多行\n文本' });
  assert.ok(line.endsWith('\n'));
  assert.equal(line.split('\n').length, 2);
  assert.deepEqual(JSON.parse(line), { a: 1, b: '多行\n文本' });
});

suite.test('validateValue：基础类型/枚举/区间/长度/pattern/format', () => {
  assert.equal(validateValue({ type: 'string' }, 'x').length, 0);
  assert.ok(validateValue({ type: 'string' }, 1).length > 0);
  assert.ok(validateValue({ type: 'integer' }, 1.5).length > 0);
  assert.equal(validateValue({ type: 'number' }, 1.5).length, 0);
  assert.equal(validateValue({ type: 'boolean' }, false).length, 0);
  assert.ok(validateValue({ type: 'null' }, 0).length > 0);
  assert.ok(validateValue({ enum: ['a', 'b'] }, 'c').length > 0);
  assert.ok(validateValue({ const: 3 }, 4).length > 0);
  assert.ok(validateValue({ type: 'number', minimum: 1, maximum: 3 }, 4).length > 0);
  assert.ok(validateValue({ type: 'number', exclusiveMinimum: 1 }, 1).length > 0);
  assert.ok(validateValue({ type: 'number', multipleOf: 0.5 }, 0.7).length > 0);
  assert.ok(validateValue({ type: 'string', minLength: 2, maxLength: 3 }, 'a').length > 0);
  assert.ok(validateValue({ type: 'string', pattern: '^a' }, 'ba').length > 0);
  assert.ok(validateValue({ type: 'string', format: ['integer'] }, '1.5').length > 0);
  assert.equal(validateValue({ type: 'string', format: ['integer'] }, '123').length, 0);
  assert.equal(validateValue({ type: 'string', format: ['hex'] }, 'deadBEEF').length, 0);
  assert.ok(validateValue({ type: 'string', format: ['base64'] }, '***').length > 0);
  assert.ok(validateValue({ type: 'number' }, Number.NaN).length > 0);
});

suite.test('validateValue：数组 items/minItems/maxItems/uniqueItems/tuple', () => {
  assert.ok(validateValue({ type: 'array', minItems: 2 }, [1]).length > 0);
  assert.ok(validateValue({ type: 'array', maxItems: 1 }, [1, 2]).length > 0);
  assert.ok(validateValue({ type: 'array', items: { type: 'string' } }, [1]).length > 0);
  assert.ok(validateValue({ type: 'array', uniqueItems: true }, [1, 1]).length > 0);
  assert.ok(validateValue({ type: 'array', items: [{ type: 'string' }, { type: 'number' }], additionalItems: false }, ['a', 1, 2]).length > 0);
  assert.equal(validateValue({ type: 'array', items: [{ type: 'string' }, { type: 'number' }] }, ['a', 1]).length, 0);
});

suite.test('validateValue：对象 required/additionalProperties/minProperties/依赖', () => {
  const schema = { type: 'object', required: ['a'], properties: { a: { type: 'string' }, b: { type: 'number' } }, additionalProperties: false };
  assert.ok(validateValue(schema, {}).length > 0);
  assert.ok(validateValue(schema, { a: 'x', c: 1 }).length > 0);
  assert.equal(validateValue(schema, { a: 'x', b: 2 }).length, 0);
  const mapSchema = { type: 'object', additionalProperties: { type: 'number' }, minProperties: 1 };
  assert.ok(validateValue(mapSchema, {}).length > 0);
  assert.ok(validateValue(mapSchema, { any: 'x' }).length > 0);
  assert.equal(validateValue(mapSchema, { any: 1 }).length, 0);
  const tupleSchema = { type: 'array', items: [{ type: 'string' }], additionalItems: false };
  assert.ok(validateValue(tupleSchema, ['a', 'b']).length > 0);
});

suite.test('validateValue：anyOf/oneOf/allOf/not 组合器', () => {
  assert.equal(validateValue({ anyOf: [{ type: 'string' }, { type: 'number' }] }, 3).length, 0);
  assert.ok(validateValue({ oneOf: [{ type: 'number', minimum: 0 }, { type: 'number', maximum: 10 }] }, 5).length > 0);
  assert.equal(validateValue({ oneOf: [{ type: 'number', minimum: 0 }, { type: 'string' }] }, 5).length, 0);
  assert.equal(validateValue({ allOf: [{ type: 'number' }, { minimum: 2 }] }, 3).length, 0);
  assert.ok(validateValue({ not: { type: 'string' } }, 'x').length > 0);
});

suite.test('validateValue：嵌套深度保护', () => {
  let schema = { type: 'string' };
  for (let i = 0; i < 40; i++) schema = { type: 'object', properties: { a: schema } };
  let value = 'x';
  for (let i = 0; i < 40; i++) value = { a: value };
  const errors = validateValue(schema, value);
  assert.ok(errors.some((e) => /too deep/.test(e)));
});

suite.test('validateArguments：根必须是 object 并返回 errors 列表', () => {
  const schema = { type: 'object', properties: { n: { type: 'integer', minimum: 1 } }, required: ['n'], additionalProperties: false };
  assert.equal(validateArguments(schema, { n: 1 }).ok, true);
  assert.equal(validateArguments(schema, { n: 0 }).ok, false);
  assert.equal(validateArguments(schema, {}).ok, false);
  assert.equal(validateArguments(schema, null).ok, false);
  assert.equal(validateArguments(schema, []).ok, false);
  assert.ok(validateArguments(schema, { n: 1, extra: true }).errors.length >= 1);
});

suite.test('schemaDefault / withDefaults 生成默认对象并处理互斥默认', () => {
  const schema = {
    type: 'object',
    properties: {
      a: { type: 'string', default: 'x' },
      b: { type: 'number' },
      c: { type: 'boolean', default: true },
      d: { type: 'object', properties: { e: { type: 'integer', default: 2 } } },
    },
  };
  assert.equal(schemaDefault(schema, 'a'), 'x');
  assert.equal(schemaDefault(schema, 'b', 9), 9);
  assert.equal(schemaDefault({ type: 'string' }, 'a'), undefined);
  const merged = withDefaults(schema, { b: 5 });
  assert.deepEqual(merged, { b: 5, a: 'x', c: true });
  const oneOf = {
    oneOf: [
      { type: 'object', properties: { kind: { const: 'a', default: 'a' }, x: { type: 'number', default: 1 } } },
      { type: 'object', properties: { kind: { const: 'b', default: 'b' }, y: { type: 'number', default: 2 } } },
    ],
  };
  // schemaDefault 只读取顶层 properties；oneOf 分支不提供默认（需处理器显式处理）
  assert.equal(schemaDefault(oneOf, 'kind'), undefined);
  assert.equal(schemaDefault(oneOf, 'x', 7), 7);
});

suite.test('toMcpTool 复制 schema 并带 annotations', () => {
  const tool = toMcpTool({ name: 'demo', description: 'demo tool', inputSchema: { type: 'object', properties: { a: { type: 'string' } } }, annotations: { readOnlyHint: true } });
  assert.equal(tool.name, 'demo');
  assert.equal(tool.annotations.readOnlyHint, true);
  assert.equal(tool.inputSchema.type, 'object');
  assert.notEqual(tool.inputSchema, undefined);
});

suite.test('stableStringify 键排序且保留数组顺序', () => {
  assert.equal(stableStringify({ b: 1, a: { d: 2, c: [3, 1] } }), '{"a":{"c":[3,1],"d":2},"b":1}');
  assert.equal(stableStringify({ a: 1, b: undefined }), '{"a":1}');
  assert.equal(stableStringify({ a: { x: 1, y: 2 } }), stableStringify({ a: { y: 2, x: 1 } }));
});

suite.test('StdoutGuard 拦截杂散写，writeLine 放行并在 uninstall 恢复', () => {
  const writes = [];
  const fake = { write(chunk) { writes.push(String(chunk)); return true; } };
  const violations = [];
  const guard = new StdoutGuard(fake, (sample) => violations.push(sample));
  guard.install();
  fake.write('stray');
  assert.equal(violations.length, 1);
  assert.equal(violations[0], 'stray');
  assert.equal(writes.length, 0);
  guard.writeLine('{"ok":true}\n');
  assert.equal(writes.length, 1);
  assert.equal(writes[0], '{"ok":true}\n');
  guard.writeLine('{"ok":2}\n');
  fake.write('stray-again');
  assert.equal(violations.length, 2);
  guard.uninstall();
  fake.write('after');
  assert.equal(writes.length, 3);
});

suite.test('PROTOCOL_VERSION 与 MAX_LINE_BYTES 常量', () => {
  assert.equal(typeof PROTOCOL_VERSION, 'string');
  assert.equal(MAX_LINE_BYTES, 64 * 1024 * 1024);
});

runSuiteMain(suite);