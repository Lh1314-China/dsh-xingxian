// 星弦 · 命令行参数转义（PowerShell / cmd）
// 规则：
//   - PowerShell 单引号字面量：所有 Unicode 引号变体归一成 ASCII '，再按 PS 规则翻倍为 ''
//   - 单引号字符串内不展开 $ / 反引号，所以不需要额外转义；NUL 与控制字符剥离（换行保留为字面量）
//   - cmd.exe 参数：拒绝/替换 cmd 元字符；能不经过 cmd 就不经过（统一使用 execFile argv）
//   - 绝不把未转义的用户文本拼进 -Command 的裸位置

export const UNICODE_QUOTES = Object.freeze({
  '\u2018': "'", '\u2019': "'", '\u201A': "'", '\u201B': "'", '\u2032': "'", '\u2035': "'", '\uFF07': "'",
  '\u201C': '"', '\u201D': '"', '\u201E': '"', '\u201F': '"', '\u2033': '"', '\u2036': '"', '\uFF02': '"',
  '\u00AB': '"', '\u00BB': '"', '\u300C': '"', '\u300D': '"', '\u300E': '"', '\u300F': '"', '\uFF08': '(', '\uFF09': ')',
});

export function normalizeUnicodeQuotes(text) {
  return String(text ?? '').replace(/[\u2018\u2019\u201A\u201B\u2032\u2035\uFF07\u201C\u201D\u201E\u201F\u2033\u2036\uFF02\u00AB\u00BB\u300C\u300D\u300E\u300F\uFF08\uFF09]/g, (ch) => UNICODE_QUOTES[ch] ?? ch);
}

export function stripControlChars(text, { keepNewlines = false } = {}) {
  const re = keepNewlines ? /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g : /[\u0000-\u001f\u007f]/g;
  return String(text ?? '').replace(re, '');
}

export function psq(value) {
  if (value === null || value === undefined) return "''";
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  const normalized = normalizeUnicodeQuotes(stripControlChars(String(value)));
  return "'" + normalized.replace(/'/g, "''") + "'";
}

// 用于 -Command 的字符串（先 psq 成字面量再包一层，避免任何展开）
export function psLiteral(value) {
  return psq(value);
}

export function psArray(values) {
  const list = Array.isArray(values) ? values : [values];
  return '@(' + list.map((v) => psq(v)).join(', ') + ')';
}

export function psCommand(raw) {
  // 供 terminal 工具把用户命令作为字面量脚本传入 -EncodedCommand 之外的可读路径时使用；
  // 本函数只做安全包装，不承担“命令本身是否危险”的判断（那是策略层的事）
  const script = stripControlChars(String(raw ?? ''), { keepNewlines: true });
  return Buffer.from(script, 'utf16le').toString('base64');
}

export function encodePowerShellCommand(raw) {
  const script = stripControlChars(String(raw ?? ''), { keepNewlines: true });
  return Buffer.from(script, 'utf16le').toString('base64');
}

const CMD_META = /([&|<>^()%!])/g;

export function cmdQuote(value) {
  const cleaned = stripControlChars(String(value ?? '')).replace(/"/g, '""');
  if (!CMD_META.test(cleaned)) {
    // 重置 lastIndex（带 g 的正则 test 有状态）
    CMD_META.lastIndex = 0;
    return `"${cleaned}"`;
  }
  return `"${cleaned.replace(CMD_META, '^$1')}"`;
}

export function looksLikeShellInjection(raw) {
  const text = stripControlChars(String(raw ?? ''), { keepNewlines: true });
  const hit = {
    unicodeQuote: /[\u2018\u2019\u201A\u201B\u201C\u201D\u201E\u201F\u2032\u2033\uFF07\uFF02]/.test(text),
    psEncodedCommand: /-(?:e|ec|enc|encodedcommand)\b/i.test(text),
    downloadCradle: /\b(?:iex|invoke-expression)\b[\s\S]*(?:downloadstring|invoke-webrequest|iwr|irm|net\.webclient)/i.test(text),
    forceDelete: /\bremove-item\b[\s\S]*-recurse[\s\S]*-force/i.test(text),
    policyBypass: /-executionpolicy\s+(?:bypass|unrestricted)/i.test(text),
  };
  return { ...hit, any: Object.values(hit).some(Boolean) };
}

export function describeEscaping() {
  return {
    powershell: 'single-quoted literal; Unicode quotes normalized; embedded single quote doubled',
    cmd: 'double-quoted with caret escaping of cmd metacharacters',
    transport: 'execFile argv (no shell) whenever possible',
  };
}