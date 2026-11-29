// Generates icons/icon{16,32,48,128}.png: a cream rounded square with a dark brown
// pull-request glyph. Pure Node, no dependencies. Run: node scripts/make-icons.mjs
import { writeFileSync, mkdirSync } from 'node:fs';
import { deflateSync } from 'node:zlib';

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = (buf) => {
  let c = 0xffffffff;
  for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}

function draw(size) {
  const S = 128; // design grid
  const px = Buffer.alloc(size * size * 4);
  const bg = [242, 226, 196], fg = [91, 58, 26]; // cream background, dark brown glyph
  const inRounded = (x, y) => {
    const r = 26, m = 4;
    const cx = Math.min(Math.max(x, m + r), S - m - r);
    const cy = Math.min(Math.max(y, m + r), S - m - r);
    return (x - cx) ** 2 + (y - cy) ** 2 <= r * r && x >= m && x <= S - m && y >= m && y <= S - m;
  };
  const ring = (x, y, cx, cy, ro, ri) => { const d = (x - cx) ** 2 + (y - cy) ** 2; return d <= ro * ro && d >= ri * ri; };
  const glyph = (x, y) =>
    ring(x, y, 42, 34, 12, 6) || ring(x, y, 42, 94, 12, 6) || ring(x, y, 88, 94, 12, 6) ||
    (Math.abs(x - 42) <= 4 && y >= 44 && y <= 84) ||                 // left stem
    (Math.abs(x - 88) <= 4 && y >= 50 && y <= 84) ||                 // right stem
    (y >= 30 && y <= 38 && x >= 62 && x <= 88) ||                    // top arm
    (Math.abs(x - 88) <= 4 && y >= 30 && y <= 52) ||
    (x >= 56 && x <= 66 && Math.abs(y - 34) <= 10 - Math.abs(x - 56)); // arrow head
  const ss = 4; // supersampling
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    let a = 0, w = 0;
    for (let sy = 0; sy < ss; sy++) for (let sx = 0; sx < ss; sx++) {
      const gx = ((x + (sx + 0.5) / ss) / size) * S, gy = ((y + (sy + 0.5) / ss) / size) * S;
      if (inRounded(gx, gy)) { a++; if (glyph(gx, gy)) w++; }
    }
    const n = ss * ss, i = (y * size + x) * 4, t = a ? w / a : 0;
    for (let c = 0; c < 3; c++) px[i + c] = Math.round(bg[c] * (1 - t) + fg[c] * t);
    px[i + 3] = Math.round((a / n) * 255);
  }
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) px.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0)),
  ]);
}

mkdirSync(new URL('../icons/', import.meta.url), { recursive: true });
for (const size of [16, 32, 48, 128]) {
  writeFileSync(new URL(`../icons/icon${size}.png`, import.meta.url), draw(size));
}
console.log('icons written');
