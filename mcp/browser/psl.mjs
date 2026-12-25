// 星弦 · Public Suffix List 处理（离线内置常用多级后缀 + 正规算法）
// 目的：域名白名单/登录保持隔离以“可注册域（eTLD+1）”为边界，避免把 com.cn / github.io 整段放行或误当成独立站点。
// 规则来源为公开的通用后缀常识子集（非复制任何插件代码），支持精确规则、通配规则（*.foo）、例外规则（!bar.foo）。

const MULTI_LABEL_SUFFIXES = new Set([
  'com.cn', 'net.cn', 'org.cn', 'gov.cn', 'edu.cn', 'ac.cn', 'mil.cn',
  'com.hk', 'edu.hk', 'gov.hk', 'idv.hk', 'net.hk', 'org.hk',
  'com.tw', 'edu.tw', 'gov.tw', 'idv.tw', 'net.tw', 'org.tw',
  'co.jp', 'ne.jp', 'or.jp', 'ac.jp', 'go.jp', 'ed.jp', 'gr.jp', 'lg.jp',
  'co.uk', 'org.uk', 'me.uk', 'ac.uk', 'gov.uk', 'nhs.uk', 'police.uk', 'ltd.uk', 'plc.uk',
  'com.au', 'net.au', 'org.au', 'edu.au', 'gov.au', 'asn.au',
  'co.nz', 'net.nz', 'org.nz', 'govt.nz', 'ac.nz',
  'co.kr', 'or.kr', 'ne.kr', 'go.kr', 'ac.kr', 're.kr',
  'com.sg', 'net.sg', 'org.sg', 'gov.sg', 'edu.sg',
  'com.br', 'net.br', 'org.br', 'gov.br', 'edu.br',
  'com.mx', 'org.mx', 'gob.mx', 'edu.mx',
  'co.in', 'net.in', 'org.in', 'gov.in', 'ac.in', 'res.in',
  'com.tr', 'net.tr', 'org.tr', 'gov.tr', 'edu.tr',
  'co.za', 'org.za', 'gov.za', 'ac.za',
  'com.ar', 'net.ar', 'org.ar', 'gov.ar',
  'com.my', 'net.my', 'org.my', 'gov.my', 'edu.my',
  'co.th', 'or.th', 'ac.th', 'go.th', 'in.th',
  'com.vn', 'net.vn', 'org.vn', 'gov.vn', 'edu.vn',
  'com.ph', 'net.ph', 'org.ph', 'gov.ph', 'edu.ph',
  'com.id', 'net.id', 'org.id', 'go.id', 'ac.id',
  'com.ru', 'net.ru', 'org.ru', 'pp.ru',
  'com.ua', 'net.ua', 'org.ua', 'gov.ua', 'edu.ua',
  'com.pl', 'net.pl', 'org.pl', 'gov.pl', 'edu.pl',
  'com.es', 'nom.es', 'org.es', 'gob.es', 'edu.es',
  'com.fr', 'asso.fr', 'nom.fr', 'gouv.fr',
  'co.it', 'gov.it', 'edu.it',
  'com.de', 'com.nl', 'co.il', 'org.il', 'ac.il', 'gov.il',
  'github.io', 'gitlab.io', 'pages.dev', 'workers.dev', 'appspot.com', 'blogspot.com',
  'herokuapp.com', 'vercel.app', 'netlify.app', 'cloudfront.net', 'azurewebsites.net',
  's3.amazonaws.com', 'firebaseapp.com', 'web.app', 'fly.dev', 'onrender.com',
  'co.id', 'biz.id', 'or.id', 'web.id',
]);

const WILDCARD_BASES = new Set(['ck', 'jp', 'uk', 'au', 'nz', 'br', 'cn', 'hk', 'tw', 'kr', 'in', 'za', 'il']);
const EXCEPTION_SUFFIXES = new Set(['www.ck', 'city.kawasaki.jp', 'city.yokohama.jp', 'city.nagoya.jp', 'city.sapporo.jp', 'city.fukuoka.jp', 'city.kobe.jp', 'city.kyoto.jp', 'city.sendai.jp', 'city.hiroshima.jp']);

export function normalizeHostname(input) {
  let s = String(input ?? '').trim().toLowerCase();
  if (!s) return '';
  if (/^[a-z][a-z0-9+.-]*:\/\//.test(s)) {
    try { s = new URL(s).hostname.toLowerCase(); } catch { return ''; }
  }
  s = s.replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!s || s.length > 253) return '';
  if (!/^[a-z0-9\u00a1-\uffff.-]+$/.test(s)) return '';
  if (s.split('.').some((label) => label.length === 0 || label.length > 63)) return '';
  return s;
}

export function isIpHost(host) {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(':');
}

function suffixLabelsFor(labels) {
  const n = labels.length;
  for (let i = n - 1; i >= 0; i--) {
    const candidate = labels.slice(i).join('.');
    if (EXCEPTION_SUFFIXES.has(candidate)) return n - i - 1;
    if (i < n - 1 && MULTI_LABEL_SUFFIXES.has(candidate)) return n - i;
  }
  const last = labels[n - 1];
  if (WILDCARD_BASES.has(last) && n >= 2) {
    const two = labels.slice(n - 2).join('.');
    if (!EXCEPTION_SUFFIXES.has(two)) return 2;
  }
  return 1;
}

export function publicSuffix(hostname) {
  const host = normalizeHostname(hostname);
  if (!host) return '';
  if (isIpHost(host)) return host;
  const labels = host.split('.');
  const count = suffixLabelsFor(labels);
  return labels.slice(Math.max(0, labels.length - count)).join('.');
}

export function registrableDomain(input) {
  const host = normalizeHostname(input);
  if (!host || isIpHost(host)) return host;
  const labels = host.split('.');
  const suffixCount = suffixLabelsFor(labels);
  if (labels.length <= suffixCount) return host;
  return labels.slice(labels.length - suffixCount - 1).join('.');
}

export function sameSite(a, b) {
  const da = registrableDomain(a);
  const db = registrableDomain(b);
  return !!da && da === db;
}

export function domainMatchesWhitelist(host, whitelist = []) {
  const h = normalizeHostname(host);
  if (!h) return false;
  const site = registrableDomain(h);
  for (const raw of Array.isArray(whitelist) ? whitelist : []) {
    const entry = normalizeHostname(String(raw).replace(/^\*\./, ''));
    if (!entry) continue;
    if (h === entry || h.endsWith(`.${entry}`)) return true;
    const entrySite = registrableDomain(entry);
    if (entrySite && entrySite === site) return true;
  }
  return false;
}

export function describeSuffix(hostname) {
  const host = normalizeHostname(hostname);
  return { host, suffix: publicSuffix(host), registrable: registrableDomain(host), isIp: isIpHost(host), multiLabel: MULTI_LABEL_SUFFIXES.size };
}