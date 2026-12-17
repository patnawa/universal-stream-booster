// Draws the extension icons (no dependencies):  node tools/make-icons.js
// A dark rounded tile, a gradient play triangle, and the HUD's buffer bar.
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const SS = 6; // supersampling per axis
const mix = (a, b, t) => a.map((x, i) => x + (b[i] - x) * t);
const clamp = (x) => Math.max(0, Math.min(1, x));
const CYAN = [34, 211, 238], VIOLET = [139, 92, 246];

function sdRoundRect(x, y, x0, y0, x1, y1, r) {
  const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
  const qx = Math.abs(x - cx) - (x1 - x0) / 2 + r, qy = Math.abs(y - cy) - (y1 - y0) / 2 + r;
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}

function sdTriangle(px, py, a, b, c) {
  const e = [[b[0] - a[0], b[1] - a[1]], [c[0] - b[0], c[1] - b[1]], [a[0] - c[0], a[1] - c[1]]];
  const v = [[px - a[0], py - a[1]], [px - b[0], py - b[1]], [px - c[0], py - c[1]]];
  const s = Math.sign(e[0][0] * e[2][1] - e[0][1] * e[2][0]);
  let d = Infinity, inside = Infinity;
  for (let i = 0; i < 3; i++) {
    const t = clamp((v[i][0] * e[i][0] + v[i][1] * e[i][1]) / (e[i][0] ** 2 + e[i][1] ** 2));
    d = Math.min(d, Math.hypot(v[i][0] - e[i][0] * t, v[i][1] - e[i][1] * t));
    inside = Math.min(inside, s * (v[i][0] * e[i][1] - v[i][1] * e[i][0]));
  }
  return inside > 0 ? -d : d;
}

// colour + alpha of one sample point, in 0..1 icon space
function shade(x, y) {
  if (sdRoundRect(x, y, 0.03, 0.03, 0.97, 0.97, 0.23) > 0) return null;
  const grad = mix(CYAN, VIOLET, clamp((x - 0.2) / 0.6));
  // play triangle, corners rounded by 0.045
  if (sdTriangle(x, y, [0.385, 0.235], [0.385, 0.585], [0.69, 0.41]) < 0.045) return grad;
  // buffer bar: track, with the left 70% filled
  if (sdRoundRect(x, y, 0.2, 0.745, 0.8, 0.835, 0.045) < 0) return x < 0.62 ? grad : [70, 74, 96];
  return mix([34, 37, 54], [12, 13, 20], y); // tile
}

function render(size) {
  const px = Buffer.alloc(size * size * 4);
  for (let j = 0; j < size; j++) for (let i = 0; i < size; i++) {
    let r = 0, g = 0, b = 0, a = 0;
    for (let sy = 0; sy < SS; sy++) for (let sx = 0; sx < SS; sx++) {
      const c = shade((i + (sx + 0.5) / SS) / size, (j + (sy + 0.5) / SS) / size);
      if (c) { r += c[0]; g += c[1]; b += c[2]; a++; }
    }
    const o = (j * size + i) * 4;
    if (a) { px[o] = Math.round(r / a); px[o + 1] = Math.round(g / a); px[o + 2] = Math.round(b / a); }
    px[o + 3] = Math.round(255 * a / (SS * SS));
  }
  return px;
}

function png(size, rgba) {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(zlib.crc32(body) >>> 0);
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 6; // 8-bit RGBA
  const raw = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0)),
  ]);
}

const out = path.join(__dirname, '..', 'extension', 'icons');
fs.mkdirSync(out, { recursive: true });
for (const size of [16, 32, 48, 128]) {
  fs.writeFileSync(path.join(out, 'icon' + size + '.png'), png(size, render(size)));
}
// large preview, not shipped
if (process.argv[2]) fs.writeFileSync(process.argv[2], png(512, render(512)));
