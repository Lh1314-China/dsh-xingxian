// 星弦 · 测试总入口
// 用法：node test/run-all.mjs [--filter <name>] [--group unit|integration|all] [--list] [--quiet]
// 每个 test-*.mjs 是独立子进程，互不污染环境变量/数据目录；汇总退出码。

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

export function discoverTestFiles(group = 'all') {
  const files = fs.readdirSync(HERE).filter((f) => /^test-.*\.mjs$/.test(f)).sort();
  if (group === 'all') return files;
  const integration = (name) => /^test-(integration|worker|mcp|host|browser-live|pipeline)-/.test(name);
  if (group === 'unit') return files.filter((f) => !integration(f));
  if (group === 'integration') return files.filter(integration);
  return files;
}

export function parseArgs(argv) {
  const out = { filter: null, group: 'all', list: false, quiet: false, timeoutMs: 180000 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--filter' || a === '-f') out.filter = argv[++i] ?? null;
    else if (a.startsWith('--filter=')) out.filter = a.slice('--filter='.length);
    else if (a === '--group' || a === '-g') out.group = argv[++i] ?? 'all';
    else if (a === '--list' || a === '-l') out.list = true;
    else if (a === '--quiet' || a === '-q') out.quiet = true;
    else if (a === '--timeout') out.timeoutMs = Number(argv[++i]) || out.timeoutMs;
  }
  return out;
}

function runFile(file, { quiet, timeoutMs, filter }) {
  const args = [path.join(HERE, file)];
  const t0 = Date.now();
  const res = spawnSync(process.execPath, args, {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: timeoutMs,
    env: { ...process.env, XX_TEST_QUIET: quiet ? '1' : '0', ...(filter ? { XX_TEST_FILTER: filter } : {}) },
    windowsHide: true,
    maxBuffer: 32 * 1024 * 1024,
  });
  const durationMs = Date.now() - t0;
  const output = `${res.stdout ?? ''}${res.stderr ?? ''}`;
  return { file, status: res.status ?? (res.error ? 1 : 0), signal: res.signal, durationMs, output, error: res.error };
}

function summarizeOutput(output) {
  // 优先读取 quiet 模式下的单行汇总 "[PASS] suite=xxx pass=N fail=M skip=K"
  const quietSummary = output.match(/^\[(PASS|FAIL)\] suite=\S+ pass=(\d+) fail=(\d+) skip=(\d+)\s*$/m);
  if (quietSummary) return { passed: Number(quietSummary[2]), failed: Number(quietSummary[3]), skip: Number(quietSummary[4]) };
  // 常规模式：只统计缩进两格的用例行，避免把文件末尾 JSON 汇总行里的 [PASS]/[FAIL] 重复计入
  const passed = (output.match(/^\s{2}\[PASS\] /gm) || []).length;
  const failed = (output.match(/^\s{2}\[FAIL\] /gm) || []).length;
  const skip = (output.match(/^\s{2}\[SKIP\] /gm) || []).length;
  const suiteLine = output.match(/^\[(\w+)\] passed=(\d+) failed=(\d+) skipped=(\d+) total=(\d+)/m);
  if (suiteLine) return { passed: Number(suiteLine[2]), failed: Number(suiteLine[3]), skip: Number(suiteLine[4]) };
  return { passed, failed, skip };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const files = discoverTestFiles(opts.group);
  if (opts.list) {
    for (const f of files) process.stdout.write(`${f}\n`);
    return 0;
  }
  if (files.length === 0) {
    process.stdout.write('no test files discovered\n');
    return 0;
  }
  const t0 = Date.now();
  const results = [];
  for (const file of files) {
    if (opts.filter && !file.toLowerCase().includes(opts.filter.toLowerCase())) continue;
    if (!opts.quiet) process.stdout.write(`\n=== ${file} ===\n`);
    const res = runFile(file, opts);
    results.push(res);
    const counts = summarizeOutput(res.output);
    if (!opts.quiet || res.status !== 0) {
      if (opts.quiet) {
        const tail = res.output.split(/\r?\n/).filter(Boolean).slice(-12).join('\n');
        if (tail) process.stdout.write(`\n=== ${file} (exit ${res.status}) ===\n${tail}\n`);
      } else {
        process.stdout.write(res.output);
        process.stdout.write(`--- ${file}: exit=${res.status} passed=${counts.passed} failed=${counts.failed} skip=${counts.skip} ${res.durationMs} ms\n`);
      }
    }
  }
  const failedFiles = results.filter((r) => r.status !== 0);
  const totalMs = Date.now() - t0;
  process.stdout.write('\n================ 星弦测试汇总 ================\n');
  for (const r of results) {
    const counts = summarizeOutput(r.output);
    process.stdout.write(`${r.status === 0 ? 'PASS' : 'FAIL'}  ${r.file.padEnd(40)} cases=${counts.passed + counts.failed + counts.skip} pass=${counts.passed} fail=${counts.failed} skip=${counts.skip} (${r.durationMs} ms)\n`);
  }
  const totalPassed = results.reduce((sum, r) => { const c = summarizeOutput(r.output); return sum + c.passed; }, 0);
  const totalFailed = results.reduce((sum, r) => { const c = summarizeOutput(r.output); return sum + c.failed; }, 0);
  const totalSkipped = results.reduce((sum, r) => { const c = summarizeOutput(r.output); return sum + c.skip; }, 0);
  const totalCases = totalPassed + totalFailed + totalSkipped;
  process.stdout.write(`\ntotal cases=${totalCases} pass=${totalPassed} fail=${totalFailed} skip=${totalSkipped}\n`);
  process.stdout.write(`files=${results.length} failedFiles=${failedFiles.length} elapsed=${totalMs} ms\n`);
  return failedFiles.length === 0 ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main().then((code) => { process.exitCode = code; }).catch((error) => {
    process.stderr.write(`run-all fatal: ${error.stack || error}\n`);
    process.exitCode = 2;
  });
}