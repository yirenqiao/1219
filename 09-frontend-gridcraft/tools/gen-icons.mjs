// 图标生成器：用代码绘制应用图标（SVG + PNG），不依赖任何下载的素材。用法：node tools/gen-icons.mjs
import zlib from 'node:zlib';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const out = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'icons');
fs.mkdirSync(out, { recursive: true });

const GREEN = [26, 127, 90], WHITE = [255, 255, 255], LIGHT = [211, 231, 222], DARK = [15, 90, 62];

/** 在 [0,1] 归一化坐标上返回像素颜色（圆角底板 + 3×3 网格 + 高亮单元格） */
function pixel(x, y, maskable) {
  const pad = maskable ? 0 : 0.04, r = maskable ? 0 : 0.2;
  const inRound = (px, py, a, b, rad) => {
    if (px < a || px > b || py < a || py > b) return false;
    const cx = Math.min(Math.max(px, a + rad), b - rad), cy = Math.min(Math.max(py, a + rad), b - rad);
    return (px - cx) ** 2 + (py - cy) ** 2 <= rad * rad;
  };
  if (!inRound(x, y, pad, 1 - pad, r)) return null;
  const a = maskable ? 0.26 : 0.2, b = 1 - a, cell = (b - a) / 3, line = 0.018;
  if (x >= a && x <= b && y >= a && y <= b) {
    const gx = (x - a) / cell, gy = (y - a) / cell;
    const onLine = Math.abs(gx - Math.round(gx)) * cell < line || Math.abs(gy - Math.round(gy)) * cell < line;
    if (onLine) return GREEN;
    const ci = Math.floor(gx), ri = Math.floor(gy);
    if (ri === 0) return LIGHT;
    if (ci === 1 && ri === 1) return DARK;
    return WHITE;
  }
  return GREEN;
}

function png(size, maskable) {
  const ss = 3; // 超采样抗锯齿
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0;
    for (let x = 0; x < size; x++) {
      let R = 0, G = 0, B = 0, A = 0;
      for (let sy = 0; sy < ss; sy++) for (let sx = 0; sx < ss; sx++) {
        const p = pixel((x + (sx + 0.5) / ss) / size, (y + (sy + 0.5) / ss) / size, maskable);
        if (p) { R += p[0]; G += p[1]; B += p[2]; A += 1; }
      }
      const o = y * (size * 4 + 1) + 1 + x * 4;
      if (A) { raw[o] = Math.round(R / A); raw[o + 1] = Math.round(G / A); raw[o + 2] = Math.round(B / A); }
      raw[o + 3] = Math.round(A / (ss * ss) * 255);
    }
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(zlib.crc32(td) >>> 0);
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect x="4" y="4" width="92" height="92" rx="20" fill="#1a7f5a"/><rect x="20" y="20" width="60" height="60" fill="#fff"/><rect x="20" y="20" width="60" height="20" fill="#d3e7de"/><rect x="40" y="40" width="20" height="20" fill="#0f5a3e"/><path d="M20 20h60v60H20zM40 20v60M60 20v60M20 40h60M20 60h60" fill="none" stroke="#1a7f5a" stroke-width="3.6"/></svg>\n`;
fs.writeFileSync(path.join(out, 'icon.svg'), svg);
fs.writeFileSync(path.join(out, 'icon-192.png'), png(192, false));
fs.writeFileSync(path.join(out, 'icon-512.png'), png(512, false));
fs.writeFileSync(path.join(out, 'icon-maskable-512.png'), png(512, true));
console.log('icons written to', out);
