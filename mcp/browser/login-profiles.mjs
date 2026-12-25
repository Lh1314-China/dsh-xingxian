// 星弦 · 浏览器登录保持与站点隔离
// 规则：默认保留隔离 profile 内登录态；白名单站点可分组持久化；非白名单域名不写入持久存储；
// 清除操作必须带 confirm；按可注册域分组，支持导出“有哪些站点保留登录态（不导出 cookie 值）”。

import fs from 'node:fs';
import path from 'node:path';
import { paths, readJsonSafe, atomicWriteJson } from '../paths.mjs';
import { ERROR_CODES, XxError } from '../errors.mjs';
import { normalizeHostname, registrableDomain, domainMatchesWhitelist, sameSite } from './psl.mjs';

export const LOGIN_LIMITS = Object.freeze({ maxProfiles: 24, maxSites: 200, lockStaleMs: 120000 });

export class LoginProfileStore {
  constructor({ dir = paths.browserProfileDir(), now = () => Date.now() } = {}) {
    this.root = path.join(dir, 'sites');
    this.indexFile = path.join(dir, 'login-index.json');
    this.now = now;
  }

  _load() {
    const doc = readJsonSafe(this.indexFile, null);
    if (!doc || typeof doc !== 'object' || !Array.isArray(doc.sites)) return { format: 'xingxian-login/1', sites: [], updatedAt: 0 };
    return { format: 'xingxian-login/1', sites: doc.sites.filter((s) => s && typeof s.domain === 'string'), updatedAt: doc.updatedAt || 0 };
  }

  _save(doc) {
    fs.mkdirSync(path.dirname(this.indexFile), { recursive: true });
    atomicWriteJson(this.indexFile, { ...doc, updatedAt: this.now() });
  }

  profileDirFor(domain) {
    const site = registrableDomain(domain);
    if (!site || !/^[a-z0-9.-]+$/.test(site)) throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, `invalid login domain: ${domain}`);
    const safe = site.replace(/[^a-z0-9.-]/g, '_');
    return path.join(this.root, safe);
  }

  ensureSite(domain, { whitelist = [], persist = null } = {}) {
    const host = normalizeHostname(domain);
    const site = registrableDomain(host);
    if (!site) throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, `invalid domain: ${String(domain).slice(0, 80)}`);
    const allowed = domainMatchesWhitelist(host, whitelist);
    if (persist === true && !allowed) throw new XxError(ERROR_CODES.POLICY_DENIED, `domain ${site} is not in browserWhitelist; persistent login storage is denied`, { hint: '先把站点加入设置 browserWhitelist。' });
    const doc = this._load();
    let entry = doc.sites.find((s) => sameSite(s.domain, site));
    if (!entry) {
      if (doc.sites.length >= LOGIN_LIMITS.maxSites) throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, `too many login sites (max ${LOGIN_LIMITS.maxSites})`);
      entry = {
        domain: site,
        registered: site,
        hosts: [],
        persistent: persist === null ? allowed : persist === true,
        createdAt: this.now(),
        lastUsedAt: this.now(),
        hits: 0,
      };
      doc.sites.push(entry);
    }
    entry.lastUsedAt = this.now();
    entry.hits = (entry.hits || 0) + 1;
    entry.persistent = persist === null ? (entry.persistent && allowed) : (persist === true && allowed);
    if (!entry.hosts.includes(host)) entry.hosts.push(host);
    const dir = this.profileDirFor(site);
    if (entry.persistent) fs.mkdirSync(dir, { recursive: true });
    this._save(doc);
    return { ok: true, domain: site, host, profileDir: dir, persistent: entry.persistent, whitelisted: allowed };
  }

  list({ whitelist = [] } = {}) {
    const doc = this._load();
    return doc.sites.map((s) => ({
      domain: s.domain,
      hosts: s.hosts,
      persistent: s.persistent === true && domainMatchesWhitelist(s.domain, whitelist),
      whitelisted: domainMatchesWhitelist(s.domain, whitelist),
      lastUsedAt: s.lastUsedAt,
      hits: s.hits,
      profileDir: this.profileDirFor(s.domain),
      profileExists: fs.existsSync(this.profileDirFor(s.domain)),
    }));
  }

  clear({ domain = null, confirm = false, all = false } = {}) {
    if (confirm !== true) throw new XxError(ERROR_CODES.CONFIRM_REQUIRED, 'clearing login state requires confirm=true');
    const doc = this._load();
    const removed = [];
    if (all || !domain) {
      for (const s of doc.sites) {
        const dir = this.profileDirFor(s.domain);
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
        removed.push(s.domain);
      }
      this._save({ format: 'xingxian-login/1', sites: [] });
      return { ok: true, cleared: removed.length, domains: removed };
    }
    const target = normalizeHostname(domain);
    const next = [];
    for (const s of doc.sites) {
      if (sameSite(s.domain, target)) {
        const dir = this.profileDirFor(s.domain);
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
        removed.push(s.domain);
      } else next.push(s);
    }
    this._save({ format: 'xingxian-login/1', sites: next });
    return { ok: true, cleared: removed.length, domains: removed };
  }

  status() {
    const doc = this._load();
    return { ok: true, siteCount: doc.sites.length, root: this.root, indexFile: this.indexFile, updatedAt: doc.updatedAt };
  }
}