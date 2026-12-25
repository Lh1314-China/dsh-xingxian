// 星弦 · 更新检查（只检查、不自动下载/安装/重启）
// 访问 npm registry 的包元数据，比较语义化版本；支持自定义 registry、超时、缓存、离线降级与注入 fetch 测试。

import fs from 'node:fs';
import path from 'node:path';
import https from 'node:https';
import http from 'node:http';
import { paths, readJsonSafe, atomicWriteJson } from './paths.mjs';
import { pluginVersion } from './paths.mjs';

export const UPDATE_LIMITS = Object.freeze({
  timeoutMs: 6000,
  cacheTtlMs: 6 * 60 * 60_000,
  maxBodyBytes: 2 * 1024 * 1024,
  defaultRegistry: 'https://registry.npmjs.org/',
  defaultPackage: 'dsh-xingxian',
});

export function parseSemver(v) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(String(v ?? '').trim());
  if (!m) return null;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), prerelease: m[4] ? m[4].split('.') : [] };
}

export function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) throw new Error(`invalid semver: ${!pa ? a : b}`);
  for (const k of ['major', 'minor', 'patch']) {
    if (pa[k] !== pb[k]) return pa[k] > pb[k] ? 1 : -1;
  }
  if (pa.prerelease.length === 0 && pb.prerelease.length === 0) return 0;
  if (pa.prerelease.length === 0) return 1;
  if (pb.prerelease.length === 0) return -1;
  const len = Math.max(pa.prerelease.length, pb.prerelease.length);
  for (let i = 0; i < len; i++) {
    const x = pa.prerelease[i];
    const y = pb.prerelease[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const nx = /^\d+$/.test(x) ? Number(x) : null;
    const ny = /^\d+$/.test(y) ? Number(y) : null;
    if (nx !== null && ny !== null) { if (nx !== ny) return nx > ny ? 1 : -1; }
    else if (nx !== null) return -1;
    else if (ny !== null) return 1;
    else if (x !== y) return x > y ? 1 : -1;
  }
  return 0;
}

function defaultHttpFetch(url, timeoutMs = UPDATE_LIMITS.timeoutMs, maxBytes = UPDATE_LIMITS.maxBodyBytes) {
  return new Promise((resolve, reject) => {
    let parsed;
    try { parsed = new URL(url); } catch (error) { reject(new Error(`invalid registry url: ${error.message}`)); return; }
    if (!['http:', 'https:'].includes(parsed.protocol)) { reject(new Error('registry url must be http(s)')); return; }
    const mod = parsed.protocol === 'https:' ? https : http;
    const req = mod.get(parsed, { headers: { accept: 'application/json', 'user-agent': 'xingxian-update-check' }, timeout: timeoutMs }, (res) => {
      if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        defaultHttpFetch(new URL(res.headers.location, parsed).toString(), timeoutMs, maxBytes).then(resolve, reject);
        return;
      }
      if (res.statusCode !== 200) { res.resume(); reject(new Error(`registry HTTP ${res.statusCode}`)); return; }
      let size = 0;
      const chunks = [];
      res.on('data', (c) => {
        size += c.length;
        if (size > maxBytes) { req.destroy(new Error('registry response too large')); return; }
        chunks.push(c);
      });
      res.on('end', () => resolve({ status: 200, body: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('registry request timeout')));
    req.on('error', reject);
  });
}

export class UpdateChecker {
  constructor({ dir = paths.updatesDir(), packageName = UPDATE_LIMITS.defaultPackage, registryUrl = UPDATE_LIMITS.defaultRegistry, fetchImpl = null, now = () => Date.now(), currentVersion = null, timeoutMs = UPDATE_LIMITS.timeoutMs, cacheTtlMs = UPDATE_LIMITS.cacheTtlMs } = {}) {
    this.dir = dir;
    this.cacheFile = path.join(dir, 'update-cache.json');
    this.packageName = packageName;
    this.registryUrl = registryUrl.endsWith('/') ? registryUrl : `${registryUrl}/`;
    this.fetchImpl = fetchImpl;
    this.now = now;
    this.currentVersion = currentVersion || pluginVersion();
    this.timeoutMs = Math.max(500, Math.min(30000, Number(timeoutMs) || UPDATE_LIMITS.timeoutMs));
    this.cacheTtlMs = Math.max(0, Number(cacheTtlMs) || 0);
    this.state = { checkedAt: 0, latestVersion: null, updateAvailable: false, lastError: null, readyHint: null };
  }

  _url() {
    return `${this.registryUrl}${encodeURIComponent(this.packageName)}`;
  }

  _loadCache() {
    const doc = readJsonSafe(this.cacheFile, null);
    if (doc && typeof doc === 'object' && doc.packageName === this.packageName) return doc;
    return null;
  }

  _saveCache(doc) {
    try { fs.mkdirSync(this.dir, { recursive: true }); atomicWriteJson(this.cacheFile, doc); } catch { /* 缓存失败忽略 */ }
  }

  async _fetchMeta() {
    const url = this._url();
    if (typeof this.fetchImpl === 'function') {
      const res = await this.fetchImpl(url, { timeoutMs: this.timeoutMs, headers: { accept: 'application/json' } });
      if (!res || res.ok === false) throw new Error(`fetch failed: ${res?.status ?? 'unknown'}`);
      if (typeof res.text === 'function') return JSON.parse(await res.text());
      if (typeof res.json === 'function') return await res.json();
      if (res.body) return JSON.parse(String(res.body));
      return res;
    }
    const res = await defaultHttpFetch(url, this.timeoutMs);
    return JSON.parse(res.body);
  }

  async check({ force = false, currentVersion = null } = {}) {
    const cur = currentVersion || this.currentVersion;
    const cached = this._loadCache();
    if (!force && cached && cached.checkedAt && this.now() - cached.checkedAt < this.cacheTtlMs) {
      this.state = { ...this.state, checkedAt: cached.checkedAt, latestVersion: cached.latestVersion, updateAvailable: cached.updateAvailable, lastError: null, readyHint: cached.updateAvailable ? `发现新版本 ${cached.latestVersion}（当前 ${cur}）` : '已是最新版本', cached: true };
      return this.result(cur, cached.latestVersion, cached.updateAvailable, true);
    }
    try {
      const meta = await this._fetchMeta();
      const latest = meta?.['dist-tags']?.latest || meta?.latest || meta?.version || null;
      if (!latest || !parseSemver(latest)) throw new Error('registry response missing valid latest version');
      let updateAvailable = false;
      try { updateAvailable = compareSemver(latest, cur) > 0; } catch { updateAvailable = false; }
      const doc = { packageName: this.packageName, checkedAt: this.now(), currentVersion: cur, latestVersion: latest, updateAvailable, registryUrl: this.registryUrl };
      this._saveCache(doc);
      this.state = { checkedAt: doc.checkedAt, latestVersion: latest, updateAvailable, lastError: null, readyHint: updateAvailable ? `发现新版本 ${latest}（当前 ${cur}）` : '已是最新版本', cached: false };
      return this.result(cur, latest, updateAvailable, false);
    } catch (error) {
      const message = String(error?.message || error).slice(0, 300);
      const fallbackLatest = cached?.latestVersion ?? null;
      const fallbackAvailable = cached && currentVersion ? (() => { try { return compareSemver(cached.latestVersion, cur) > 0; } catch { return false; } })() : false;
      this.state = { checkedAt: cached?.checkedAt ?? 0, latestVersion: fallbackLatest, updateAvailable: fallbackAvailable, lastError: message, readyHint: fallbackAvailable ? `发现新版本 ${fallbackLatest}（缓存结果）` : '检查更新失败（离线或 registry 不可用）', cached: !!cached, offline: true };
      return { ...this.result(cur, fallbackLatest, fallbackAvailable, !!cached), ok: false, offline: true, error: message };
    }
  }

  result(currentVersion, latestVersion, updateAvailable, cached) {
    return {
      ok: true,
      tool: 'update-check',
      packageName: this.packageName,
      currentVersion,
      latestVersion,
      updateAvailable: updateAvailable === true,
      cached: cached === true,
      checkedAt: this.state.checkedAt,
      registryUrl: this.registryUrl,
      installMode: 'manual-only',
      message: updateAvailable ? `发现新版本 ${latestVersion}；星弦不会自动安装，请在方便时手动 npm install -g ${this.packageName}@${latestVersion}。` : '当前已是最新版本（或无法确认更新）。',
    };
  }

  readyInfo() {
    return {
      ok: true,
      ready: this.state.updateAvailable === true,
      updateAvailable: this.state.updateAvailable === true,
      currentVersion: this.currentVersion,
      latestVersion: this.state.latestVersion,
      hint: this.state.readyHint,
      lastError: this.state.lastError,
      checkedAt: this.state.checkedAt,
      autoInstall: false,
    };
  }
}