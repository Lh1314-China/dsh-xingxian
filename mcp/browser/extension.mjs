// 星弦 · 自建 MV3 浏览器扩展（完整能力级）：静态源在插件根 extension/ 下，
// 这里负责清单构造、静态校验、安装/列举/移除与 Native Messaging 清单生成。
// 自建扩展使用自生成 RSA 公钥（manifest.key）派生固定扩展 ID，不使用任何第三方扩展代码或密钥。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { paths, readJsonSafe, atomicWriteJson } from '../paths.mjs';
import { ERROR_CODES, XxError } from '../errors.mjs';

export const EXTENSION_ID = 'imfpbfoondjdpaejgeepilmmkijgjgkn';
export const EXTENSION_DIR_NAME = 'xingxian-bridge';
export const NATIVE_HOST_NAME = 'com.xingxian.bridge';
export const EXTENSION_SOURCE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'extension');
export const EXTENSION_PROTOCOL = 'xingxian-extension/2';
export const REQUIRED_CORE_PERMISSIONS = Object.freeze(['debugger', 'nativeMessaging', 'tabs', 'storage', 'tabGroups', 'sidePanel', 'alarms']);
export const ALLOWED_OPTIONAL_PERMISSIONS = Object.freeze(['bookmarks', 'history', 'sessions', 'topSites', 'downloads', 'contextMenus']);

export function readSourceManifest() {
  return readJsonSafe(path.join(EXTENSION_SOURCE_DIR, 'manifest.json'), null);
}

export function buildManifest({ name = null, version = null, permissions = null } = {}) {
  const source = readSourceManifest();
  const base = source && typeof source === 'object' ? source : {
    manifest_version: 3,
    name: '星弦浏览器桥',
    version: '0.2.0',
    permissions: [...REQUIRED_CORE_PERMISSIONS, 'activeTab', 'scripting'],
    optional_permissions: [...ALLOWED_OPTIONAL_PERMISSIONS],
    host_permissions: [],
    background: { service_worker: 'sw.js', type: 'module' },
    action: { default_title: '星弦浏览器桥', default_popup: 'popup/popup.html' },
    side_panel: { default_path: 'sidepanel/sidepanel.html' },
  };
  const manifest = JSON.parse(JSON.stringify(base));
  if (name) manifest.name = String(name).slice(0, 60);
  if (version) manifest.version = String(version).slice(0, 20);
  if (Array.isArray(permissions)) {
    const filtered = permissions.filter((p) => REQUIRED_CORE_PERMISSIONS.includes(p) || ['activeTab', 'scripting'].includes(p));
    manifest.permissions = [...new Set([...REQUIRED_CORE_PERMISSIONS, 'activeTab', ...filtered])];
  }
  manifest.permissions = [...new Set([...(manifest.permissions || []), ...REQUIRED_CORE_PERMISSIONS, 'activeTab'])]
    .filter((p) => REQUIRED_CORE_PERMISSIONS.includes(p) || ['activeTab', 'scripting'].includes(p));
  manifest.optional_permissions = (manifest.optional_permissions || []).filter((p) => ALLOWED_OPTIONAL_PERMISSIONS.includes(p));
  manifest.host_permissions = [];
  return manifest;
}

export function buildServiceWorker() {
  return fs.readFileSync(path.join(EXTENSION_SOURCE_DIR, 'sw.js'), 'utf8');
}

export function buildPopupHtml() {
  return fs.readFileSync(path.join(EXTENSION_SOURCE_DIR, 'popup', 'popup.html'), 'utf8');
}

export function buildPopupJs() {
  return fs.readFileSync(path.join(EXTENSION_SOURCE_DIR, 'popup', 'popup.js'), 'utf8');
}

export function buildNativeHostManifest({ hostPath, allowedOrigins = [] } = {}) {
  if (!hostPath || typeof hostPath !== 'string') throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, 'native host manifest requires hostPath');
  const origins = Array.isArray(allowedOrigins) && allowedOrigins.length
    ? allowedOrigins.map(String)
    : [`chrome-extension://${EXTENSION_ID}/`];
  return {
    name: NATIVE_HOST_NAME,
    description: 'Xingxian browser bridge native messaging host',
    path: hostPath,
    type: 'stdio',
    allowed_origins: origins,
  };
}

export function validateExtensionDir(dir) {
  const errors = [];
  const manifestFile = path.join(dir, 'manifest.json');
  const manifest = readJsonSafe(manifestFile, null);
  const requiredFiles = [
    'sw.js', 'debug-policy.json', 'popup/popup.html', 'popup/popup.js', 'popup/popup.css',
    'sidepanel/sidepanel.html', 'sidepanel/sidepanel.js', 'sidepanel/sidepanel.css',
    'src/protocol.mjs', 'src/policy.mjs', 'src/handshake.mjs', 'src/cdp.mjs', 'src/recording.mjs', 'src/demo.mjs', 'src/workflow-ext.mjs', 'src/library.mjs', 'src/fence.mjs', 'src/update.mjs', 'src/tabs.mjs',
    'page/dsh-demo.js', 'page/dsh-demo-bridge.js',
    'icons/icon16.png', 'icons/icon32.png', 'icons/icon48.png', 'icons/icon128.png',
  ];
  if (!manifest) errors.push('manifest.json missing or invalid JSON');
  else {
    if (manifest.manifest_version !== 3) errors.push('manifest_version must be 3');
    if (typeof manifest.name !== 'string' || !manifest.name) errors.push('name required');
    if (typeof manifest.version !== 'string' || !/^\d+(\.\d+){0,3}$/.test(manifest.version)) errors.push('version must be dotted numeric');
    if (manifest.background?.service_worker !== 'sw.js') errors.push('background.service_worker must be sw.js');
    if (manifest.background?.type !== 'module') errors.push('background.type must be module');
    if (!Array.isArray(manifest.permissions)) errors.push('permissions must be array');
    else {
      for (const p of REQUIRED_CORE_PERMISSIONS) if (!manifest.permissions.includes(p)) errors.push(`missing core permission: ${p}`);
      for (const p of manifest.permissions) if (!REQUIRED_CORE_PERMISSIONS.includes(p) && !['activeTab', 'scripting'].includes(p)) errors.push(`unexpected core permission: ${p}`);
    }
    if (!Array.isArray(manifest.optional_permissions)) errors.push('optional_permissions must be array');
    else {
      for (const p of ALLOWED_OPTIONAL_PERMISSIONS) if (!manifest.optional_permissions.includes(p)) errors.push(`missing optional permission: ${p}`);
      for (const p of manifest.optional_permissions) if (!ALLOWED_OPTIONAL_PERMISSIONS.includes(p)) errors.push(`unexpected optional permission: ${p}`);
    }
    if (Array.isArray(manifest.host_permissions) && manifest.host_permissions.length > 0) errors.push('host_permissions must stay empty');
    if (!manifest.key || typeof manifest.key !== 'string' || manifest.key.length < 200) errors.push('manifest.key (self-generated public key) missing');
    if (manifest.side_panel?.default_path !== 'sidepanel/sidepanel.html') errors.push('side_panel.default_path must point to sidepanel/sidepanel.html');
    if (manifest.action?.default_popup !== 'popup/popup.html') errors.push('action.default_popup must point to popup/popup.html');
  }
  for (const f of requiredFiles) if (!fs.existsSync(path.join(dir, f))) errors.push(`missing ${f}`);
  // 扫描所有脚本，禁止动态代码与远程代码加载
  const scripts = [];
  const walk = (d, depth = 0) => {
    if (depth > 6) return;
    let entries = [];
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      if (['node_modules', 'dist', 'store', 'native-host'].includes(ent.name)) continue;
      const full = path.join(d, ent.name);
      if (ent.isDirectory()) walk(full, depth + 1);
      else if (/\.(?:m?js)$/i.test(ent.name)) scripts.push(full);
    }
  };
  walk(dir);
  for (const file of scripts) {
    const src = fs.readFileSync(file, 'utf8');
    if (/\beval\s*\(|new\s+Function\s*\(/.test(src)) errors.push(`${path.relative(dir, file)} contains eval/new Function`);
    if (/importScripts\s*\(\s*['"]https?:/i.test(src)) errors.push(`${path.relative(dir, file)} imports remote script`);
    if (/\bimport\s*\(?\s*['"]https?:/i.test(src)) errors.push(`${path.relative(dir, file)} imports remote module`);
    if (/<script[^>]+src\s*=\s*['"]https?:/i.test(src)) errors.push(`${path.relative(dir, file)} loads remote script tag`);
  }
  if (/https?:\/\//i.test(JSON.stringify(manifest?.host_permissions ?? []))) errors.push('remote host permissions forbidden');
  return { ok: errors.length === 0, errors, manifest, scriptsScanned: scripts.length };
}

export class ExtensionManager {
  constructor({ dir = paths.browserExtDir(), sourceDir = EXTENSION_SOURCE_DIR } = {}) {
    this.dir = dir;
    this.sourceDir = sourceDir;
  }

  install({ name = EXTENSION_DIR_NAME, version = null, overwrite = false, sourceDir = null } = {}) {
    if (!/^[a-z0-9][a-z0-9-]{1,40}$/i.test(name)) throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, 'invalid extension name');
    const src = sourceDir || this.sourceDir;
    const sourceValidation = validateExtensionDir(src);
    if (!sourceValidation.ok) throw new XxError(ERROR_CODES.INTERNAL_ERROR, `extension source invalid: ${sourceValidation.errors.join('; ')}`);
    const target = path.join(this.dir, name);
    if (fs.existsSync(target) && !overwrite) throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, `extension already installed: ${name}`);
    fs.mkdirSync(this.dir, { recursive: true });
    if (fs.existsSync(target)) fs.rmSync(target, { recursive: true, force: true });
    fs.mkdirSync(target, { recursive: true });
    for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
      if (entry.name === 'dist') continue; // 发布 zip 不随安装目录复制
      fs.cpSync(path.join(src, entry.name), path.join(target, entry.name), { recursive: true });
    }
    const manifest = readJsonSafe(path.join(target, 'manifest.json'), null);
    if (manifest) {
      if (name !== EXTENSION_DIR_NAME) manifest.name = `星弦浏览器桥 (${name})`;
      if (version) manifest.version = String(version).slice(0, 20);
      atomicWriteJson(path.join(target, 'manifest.json'), manifest);
    }
    const validation = validateExtensionDir(target);
    if (!validation.ok) throw new XxError(ERROR_CODES.INTERNAL_ERROR, `installed extension invalid: ${validation.errors.join('; ')}`);
    return { ok: true, name, version: validation.manifest?.version ?? null, path: target, files: this._listFiles(target), validation };
  }

  _listFiles(root, rel = '', out = []) {
    let entries = [];
    try { entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true }); } catch { return out; }
    for (const ent of entries) {
      const child = rel ? path.join(rel, ent.name) : ent.name;
      if (ent.isDirectory()) this._listFiles(root, child, out);
      else out.push(child.replace(/\\/g, '/'));
    }
    return out.sort();
  }

  list() {
    let names = [];
    try { names = fs.readdirSync(this.dir, { withFileTypes: true }).filter((d) => d.isDirectory() && d.name !== 'NativeMessagingHosts').map((d) => d.name).sort(); } catch { return []; }
    return names.map((name) => {
      const dir = path.join(this.dir, name);
      const v = validateExtensionDir(dir);
      return { name, path: dir, valid: v.ok, errors: v.errors, version: v.manifest?.version ?? null, files: v.ok ? this._listFiles(dir).length : 0 };
    });
  }

  remove(name) {
    if (!/^[a-z0-9][a-z0-9-]{1,40}$/i.test(String(name ?? ''))) throw new XxError(ERROR_CODES.INVALID_ARGUMENTS, 'invalid extension name');
    const target = path.join(this.dir, name);
    if (!fs.existsSync(target)) return { removed: false };
    fs.rmSync(target, { recursive: true, force: true });
    return { removed: true, name };
  }

  nativeHostManifest({ hostPath, origins = [] } = {}) {
    return buildNativeHostManifest({ hostPath, allowedOrigins: origins });
  }

  sourceValidation() {
    return validateExtensionDir(this.sourceDir);
  }

  status() {
    return {
      ok: true,
      dir: this.dir,
      sourceDir: this.sourceDir,
      extensionId: EXTENSION_ID,
      nativeHost: NATIVE_HOST_NAME,
      installed: this.list(),
      source: this.sourceValidation(),
      protocol: EXTENSION_PROTOCOL,
      capabilities: ['debugger-per-tab-cdp', 'same-origin-authorization', 'native-messaging-hmac', 'side-panel-library', 'recording-replay', 'recording-idle-auto-stop', 'tab-groups', 'tab-group-ui', 'download-events', 'page-text-fence', 'popup-update-check'],
      autoInstall: false,
    };
  }
}