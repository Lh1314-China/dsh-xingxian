// 星弦 · 测试辅助（零依赖，node:assert + 自建用例收集器）
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { resetDataRootCache } from '../mcp/paths.mjs';

export const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');

let caseCounter = 0;
let suiteCounter = 0;

export function createTempDataDir(label = 'xx-test') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${label}-`));
  process.env.XX_DATA_DIR = dir;
  resetDataRootCache();
  return dir;
}

export function cleanupTempDir(dir) {
  if (!dir) return;
  try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 60 }); } catch { /* Windows 短暂占用 */ }
}

export function createSuite(name) {
  const results = [];
  const suiteId = ++suiteCounter;

  function test(title, fn) {
    const id = ++caseCounter;
    results.push({ id, title, fn });
  }

  test.skip = function (title, _fn, reason = 'skipped') {
    const id = ++caseCounter;
    results.push({ id, title, skip: true, reason });
  };

  async function run({ filter = null, quiet = false } = {}) {
    const startedAt = Date.now();
    const passed = [];
    const failed = [];
    const skipped = [];
    for (const item of results) {
      if (filter && !String(item.title).toLowerCase().includes(String(filter).toLowerCase())) continue;
      if (item.skip) {
        skipped.push(item);
        if (!quiet) process.stdout.write(`  [SKIP] ${item.title} (${item.reason})\n`);
        continue;
      }
      const t0 = Date.now();
      try {
        await item.fn();
        passed.push(item);
        if (!quiet) process.stdout.write(`  [PASS] ${item.title} (${Date.now() - t0} ms)\n`);
      } catch (error) {
        failed.push({ item, error });
        if (!quiet) {
          process.stdout.write(`  [FAIL] ${item.title}\n`);
          const text = error && error.stack ? error.stack : String(error);
          process.stdout.write(text.split('\n').map((l) => `      ${l}`).join('\n') + '\n');
        }
      }
    }
    const durationMs = Date.now() - startedAt;
    const summary = { suite: name, id: suiteId, total: results.length, passed: passed.length, failed: failed.length, skipped: skipped.length, durationMs };
    if (!quiet) {
      process.stdout.write(`\n[${name}] passed=${passed.length} failed=${failed.length} skipped=${skipped.length} total=${summary.total} (${durationMs} ms)\n\n`);
    }
    return { ...summary, failedCases: failed };
  }

  return { name, id: suiteId, test, run, results };
}

export async function critical(actual, expected, message = '') {
  const assert = await import('node:assert/strict');
  assert.deepStrictEqual(actual, expected, message);
}

export function throwsRegex(fn, regex, message = '') {
  let threw = null;
  try { fn(); } catch (error) { threw = error; }
  if (!threw) throw new Error(`expected function to throw (${message || regex})`);
  if (regex && !regex.test(String(threw.message ?? threw))) {
    throw new Error(`expected error message to match ${regex}, got: ${threw.message ?? threw}`);
  }
  return threw;
}

export async function rejectsRegex(fn, regex, message = '') {
  let threw = null;
  try { await fn(); } catch (error) { threw = error; }
  if (!threw) throw new Error(`expected promise to reject (${message || regex})`);
  if (regex && !regex.test(String(threw.message ?? threw))) {
    throw new Error(`expected rejection message to match ${regex}, got: ${threw.message ?? threw}`);
  }
  return threw;
}

export function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

export function readPluginFile(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

export function listPluginFiles(dirRel, extensions) {
  const base = path.join(ROOT, dirRel);
  const out = [];
  if (!fs.existsSync(base)) return out;
  const stack = [base];
  while (stack.length) {
    const dir = stack.pop();
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === '.git') continue;
        stack.push(full);
      } else if (!extensions || extensions.some((ext) => entry.name.endsWith(ext))) {
        out.push(full);
      }
    }
  }
  return out;
}

export function countLines(file) {
  const text = fs.readFileSync(file, 'utf8');
  if (!text) return 0;
  return text.split(/\r?\n/).length - (text.endsWith('\n') ? 1 : 0);
}

export function totalCodeLines(extensions = ['.mjs', '.js', '.cs', '.ps1']) {
  let total = 0;
  const perFile = [];
  for (const file of listPluginFiles('.', extensions)) {
    if (path.basename(file) === 'client.js') continue; // 生成文件，不重复计数
    const lines = countLines(file);
    total += lines;
    perFile.push({ file: path.relative(ROOT, file), lines });
  }
  perFile.sort((a, b) => b.lines - a.lines);
  return { total, perFile };
}

export function importFresh(moduleRel, query = '') {
  const full = path.join(ROOT, moduleRel);
  const url = pathToFileURL(full).href + (query ? `?v=${query}` : '');
  return import(url);
}

export async function waitFor(predicate, { timeoutMs = 5000, intervalMs = 25, message = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = await predicate();
      if (value) return value;
    } catch (error) { lastError = error; }
    await sleep(intervalMs);
  }
  throw new Error(`waitFor timed out waiting for ${message}${lastError ? `: ${lastError.message}` : ''}`);
}

export function withEnv(overrides, fn) {
  const saved = {};
  for (const key of Object.keys(overrides)) {
    saved[key] = Object.prototype.hasOwnProperty.call(process.env, key) ? process.env[key] : undefined;
    if (overrides[key] === undefined) delete process.env[key];
    else process.env[key] = String(overrides[key]);
  }
  resetDataRootCache();
  const restore = () => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    resetDataRootCache();
  };
  let result;
  try { result = fn(); } catch (error) { restore(); throw error; }
  if (result && typeof result.then === 'function') {
    return result.finally(restore);
  }
  restore();
  return result;
}

export function makeFakeExec(overrides = {}) {
  return {
    name: 'mcp__xingxian__screenshot',
    arguments: {},
    agent: { id: 'agent-test', session: { id: 'session-test' } },
    ...overrides,
  };
}

export async function finish(suite) {
  const quiet = process.env.XX_TEST_QUIET === '1';
  const filter = process.env.XX_TEST_FILTER || null;
  const summary = await suite.run({ filter, quiet });
  if (quiet) {
    if (summary.failed) {
      for (const { item, error } of summary.failedCases) {
        process.stdout.write(`[FAIL] ${item.title}\n${error && error.stack ? error.stack : error}\n`);
      }
    }
    process.stdout.write(`[${summary.failed ? 'FAIL' : 'PASS'}] suite=${summary.suite} pass=${summary.passed} fail=${summary.failed} skip=${summary.skipped}\n`);
  } else {
    process.stdout.write(`${JSON.stringify(summary)} [${summary.failed ? 'FAIL' : 'PASS'}]\n`);
  }
  process.exitCode = summary.failed ? 1 : 0;
  return summary;
}

export function runSuiteMain(suite) {
  return finish(suite).catch((error) => {
    process.stdout.write(`[FAIL] suite crashed: ${error && error.stack ? error.stack : error}\n`);
    process.exitCode = 2;
  });
}

export const COLORS = Object.freeze({
  red: (s) => `\x1b[31m${s}\x1b[0m`,
  green: (s) => `\x1b[32m${s}\x1b[0m`,
  yellow: (s) => `\x1b[33m${s}\x1b[0m`,
  dim: (s) => `\x1b[2m${s}\x1b[0m`,
});