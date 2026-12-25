#!/usr/bin/env node
// 星弦自建浏览器扩展构建脚本：生成自创图标、校验 manifest.key 派生扩展 ID、打包 Edge 商店 zip。
// 不发布、不上传，只产出本地可检查文件。
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(scriptDir, '..');
const extDir = path.join(root, 'extension');
const manifestPath = path.join(extDir, 'manifest.json');
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

const EXT_ID_CHARS = 'abcdefghijklmnop';
function extensionIdFromKey(keyB64) {
  const der = Buffer.from(keyB64, 'base64');
  const hash = crypto.createHash('sha256').update(der).digest();
  let id = '';
  for (let i = 0; i < 16; i++) id += EXT_ID_CHARS[hash[i] >> 4] + EXT_ID_CHARS[hash[i] & 15];
  return id;
}
const extensionId = extensionIdFromKey(manifest.key);
const expectedId = 'imfpbfoondjdpaejgeepilmmkijgjgkn';
if (extensionId !== expectedId) throw new Error(`extension key ID mismatch: got ${extensionId}, expected ${expectedId}`);

// ---- PNG 工具 ----
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c >>> 0;
  }
  return table;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}
function encodePng(width, height, rgba) {
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width * 4 + 1)] = 0;
    rgba.copy(raw, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}
function makeCanvas(width, height) {
  return { width, height, data: Buffer.alloc(width * height * 4) };
}
function setPixel(canvas, x, y, r, g, b, a = 255) {
  if (x < 0 || y < 0 || x >= canvas.width || y >= canvas.height) return;
  const i = (Math.floor(y) * canvas.width + Math.floor(x)) * 4;
  const alpha = a / 255;
  canvas.data[i] = Math.round(canvas.data[i] * (1 - alpha) + r * alpha);
  canvas.data[i + 1] = Math.round(canvas.data[i + 1] * (1 - alpha) + g * alpha);
  canvas.data[i + 2] = Math.round(canvas.data[i + 2] * (1 - alpha) + b * alpha);
  canvas.data[i + 3] = Math.max(canvas.data[i + 3], Math.round(255 * alpha));
}
function fillRect(canvas, x, y, w, h, color) {
  const [r, g, b, a = 255] = color;
  const x0 = Math.max(0, Math.floor(x));
  const y0 = Math.max(0, Math.floor(y));
  const x1 = Math.min(canvas.width, Math.ceil(x + w));
  const y1 = Math.min(canvas.height, Math.ceil(y + h));
  for (let yy = y0; yy < y1; yy++) for (let xx = x0; xx < x1; xx++) setPixel(canvas, xx, yy, r, g, b, a);
}
function roundedRectMask(x, y, x0, y0, w, h, radius) {
  if (x < x0 || y < y0 || x >= x0 + w || y >= y0 + h) return false;
  const cx = x < x0 + radius ? x0 + radius : x >= x0 + w - radius ? x0 + w - radius - 1 : x;
  const cy = y < y0 + radius ? y0 + radius : y >= y0 + h - radius ? y0 + h - radius - 1 : y;
  const dx = x - cx;
  const dy = y - cy;
  return dx * dx + dy * dy <= radius * radius;
}
function makeIcon(size) {
  const c = makeCanvas(size, size);
  const pad = Math.round(size * 0.06);
  const radius = Math.round(size * 0.24);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if (!roundedRectMask(x + 0.5, y + 0.5, pad, pad, size - pad * 2, size - pad * 2, radius)) continue;
      const t = (x + y) / (size * 1.6);
      const r = Math.round(52 + t * 55);
      const g = Math.round(78 + t * 55);
      const b = Math.round(216 - t * 20);
      setPixel(c, x, y, r, g, b, 255);
    }
  }
  // 白色四角星（星弦标志）
  const cx = size / 2;
  const cy = size / 2;
  const R = size * 0.33;
  const r2 = size * 0.085;
  const pts = [];
  for (let i = 0; i < 8; i++) {
    const ang = -Math.PI / 2 + (i * Math.PI) / 4;
    const rad = i % 2 === 0 ? R : r2;
    pts.push([cx + Math.cos(ang) * rad, cy + Math.sin(ang) * rad]);
  }
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const px = x + 0.5;
      const py = y + 0.5;
      let inside = false;
      for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
        const [xi, yi] = pts[i];
        const [xj, yj] = pts[j];
        if ((yi > py) !== (yj > py) && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) inside = !inside;
      }
      if (inside) setPixel(c, x, y, 255, 255, 255, 240);
    }
  }
  return encodePng(size, size, c.data);
}
const iconsDir = path.join(extDir, 'icons');
fs.mkdirSync(iconsDir, { recursive: true });
for (const size of [16, 32, 48, 128]) fs.writeFileSync(path.join(iconsDir, `icon${size}.png`), makeIcon(size));

// 商店宣传图（自创简洁几何示意，不冒充真实运行截图）
function makeStoreShot(width, height) {
  const c = makeCanvas(width, height);
  // 背景渐变
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const t = (x * 0.6 + y * 0.4) / width;
    fillRect(c, x, y, 1, 1, [Math.round(20 + t * 30), Math.round(32 + t * 32), Math.round(68 + t * 64), 255]);
  }
  // 侧栏/弹窗卡片示意
  fillRect(c, 70, 90, 360, 620, [245, 247, 252, 255]);
  fillRect(c, 470, 90, 740, 620, [245, 247, 252, 255]);
  fillRect(c, 90, 120, 320, 520, [255, 255, 255, 255]);
  fillRect(c, 110, 140, 280, 46, [79, 110, 247, 255]);
  fillRect(c, 110, 210, 280, 92, [232, 238, 255, 255]);
  fillRect(c, 110, 320, 130, 36, [79, 110, 247, 255]);
  fillRect(c, 250, 320, 140, 36, [216, 222, 228, 255]);
  fillRect(c, 110, 380, 130, 36, [216, 222, 228, 255]);
  fillRect(c, 250, 380, 140, 36, [214, 69, 69, 255]);
  fillRect(c, 500, 120, 680, 70, [255, 255, 255, 255]);
  fillRect(c, 520, 138, 260, 34, [79, 110, 247, 255]);
  for (let row = 0; row < 6; row++) {
    fillRect(c, 500, 220 + row * 72, 680, 56, [255, 255, 255, 255]);
    fillRect(c, 520, 236 + row * 72, 420, 12, [200, 208, 220, 255]);
    fillRect(c, 520, 254 + row * 72, 280, 9, [222, 228, 236, 255]);
  }
  // 星形徽标
  const cx = 440; const cy = 600; const R = 80; const r2 = 20;
  const pts = [];
  for (let i = 0; i < 8; i++) { const a = -Math.PI / 2 + (i * Math.PI) / 4; const rad = i % 2 === 0 ? R : r2; pts.push([cx + Math.cos(a) * rad, cy + Math.sin(a) * rad]); }
  for (let y = cy - R - 2; y <= cy + R + 2; y++) for (let x = cx - R - 2; x <= cx + R + 2; x++) {
    const px = x + 0.5; const py = y + 0.5; let inside = false;
    for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
      const [xi, yi] = pts[i]; const [xj, yj] = pts[j];
      if ((yi > py) !== (yj > py) && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) inside = !inside;
    }
    if (inside) setPixel(c, x, y, 255, 255, 255, 230);
  }
  return encodePng(width, height, c.data);
}
const storeDir = path.join(extDir, 'store', 'edge');
fs.mkdirSync(storeDir, { recursive: true });
fs.writeFileSync(path.join(storeDir, 'screenshot-1.png'), makeStoreShot(1280, 800));

// ---- ZIP（store 方式，无依赖） ----
function dosDateTime(date = new Date()) {
  const time = ((date.getHours() & 0x1f) << 11) | ((date.getMinutes() & 0x3f) << 5) | ((Math.floor(date.getSeconds() / 2)) & 0x1f);
  const day = (((date.getFullYear() - 1980) & 0x7f) << 9) | (((date.getMonth() + 1) & 0x0f) << 5) | (date.getDate() & 0x1f);
  return { time, day };
}
function makeZip(entries) {
  const parts = [];
  const central = [];
  let offset = 0;
  const { time, day } = dosDateTime();
  for (const ent of entries) {
    const nameBuf = Buffer.from(ent.name.replace(/\\/g, '/'), 'utf8');
    const raw = Buffer.from(ent.data);
    const crc = crc32(raw);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(day, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(raw.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    parts.push(local, nameBuf, raw);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0);
    c.writeUInt16LE(20, 4);
    c.writeUInt16LE(20, 6);
    c.writeUInt16LE(0x0800, 8);
    c.writeUInt16LE(0, 10);
    c.writeUInt16LE(time, 12);
    c.writeUInt16LE(day, 14);
    c.writeUInt32LE(crc, 16);
    c.writeUInt32LE(raw.length, 20);
    c.writeUInt32LE(raw.length, 24);
    c.writeUInt16LE(nameBuf.length, 28);
    c.writeUInt16LE(0, 30);
    c.writeUInt16LE(0, 32);
    c.writeUInt16LE(0, 34);
    c.writeUInt16LE(0, 36);
    c.writeUInt32LE(0, 38);
    c.writeUInt32LE(offset, 42);
    central.push(c, nameBuf);
    offset += local.length + nameBuf.length + raw.length;
  }
  const centralBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);
  return Buffer.concat([...parts, centralBuf, end]);
}
function collectStoreEntries(dir, rel = '', out = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (['dist', 'store', 'native-host'].includes(ent.name)) continue;
    const full = path.join(dir, ent.name);
    const childRel = rel ? path.join(rel, ent.name) : ent.name;
    if (ent.isDirectory()) collectStoreEntries(full, childRel, out);
    else if (['manifest.json', 'sw.js', 'debug-policy.json'].includes(childRel) || /^(popup|sidepanel|icons|src|page)[\\/]/.test(childRel)) {
      out.push({ name: childRel.replace(/\\/g, '/'), data: fs.readFileSync(full) });
    }
  }
  return out;
}
const entries = collectStoreEntries(extDir);
const distDir = path.join(extDir, 'dist');
fs.mkdirSync(distDir, { recursive: true });
const zipName = `xingxian-edge-${manifest.version}.zip`;
const zipPath = path.join(distDir, zipName);
fs.writeFileSync(zipPath, makeZip(entries));
const summary = {
  ok: true,
  extensionId,
  version: manifest.version,
  icons: [16, 32, 48, 128].map((s) => `extension/icons/icon${s}.png`),
  storeScreenshot: 'extension/store/edge/screenshot-1.png',
  zip: `extension/dist/${zipName}`,
  zipBytes: fs.statSync(zipPath).size,
  files: entries.map((e) => e.name),
  published: false,
};
console.log(JSON.stringify(summary, null, 2));