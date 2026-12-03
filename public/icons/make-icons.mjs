/* Генератор иконок ConexyChat без внешних зависимостей.
 * Рисует градиентный квадрат с буквой «C» и пишет PNG (RGBA, 8 бит) вручную:
 * zlib из node:zlib + CRC32 + чанки IHDR/IDAT/IEND.
 *
 * Запуск: node public/icons/make-icons.mjs
 * Результат: public/icons/icon-192.png, public/icons/icon-512.png
 */
import { deflateSync } from 'node:zlib';
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const OUT_DIR = dirname(fileURLToPath(import.meta.url));

/* ---------- PNG ---------- */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}

function encodePng(width, height, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type: RGBA
  ihdr[10] = 0; // deflate
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // no interlace

  // каждая строка: байт фильтра (0 = none) + пиксели
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * (stride + 1)] = 0;
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/* ---------- геометрия ---------- */

const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
const mix = (a, b, t) => a + (b - a) * t;

/** Сглаженная маска: 1 внутри фигуры, 0 снаружи, плавный край шириной ~1px. */
function coverage(distance, feather) {
  return clamp01(0.5 - distance / feather);
}

/** Расстояние до кольца (окружность радиуса r) в точке (x, y). */
function ringDistance(x, y, cx, cy, r) {
  return Math.abs(Math.hypot(x - cx, y - cy) - r);
}

/** Буква «C»: дуга окружности с вырезом справа (торцы срезаны ровно). */
function letterC(x, y, size) {
  const cx = size / 2;
  const cy = size / 2;
  const r = size * 0.225;
  const stroke = size * 0.125;
  const d = ringDistance(x, y, cx, cy, r);
  const mask = coverage(d - stroke / 2, 1.2);
  if (mask <= 0) return 0;
  // вырез справа: угол от -40° до +40°
  const angle = Math.atan2(y - cy, x - cx);
  const gap = (40 * Math.PI) / 180;
  if (Math.abs(angle) < gap) return 0;
  return mask;
}

function renderIcon(size) {
  const rgba = Buffer.alloc(size * size * 4);
  const radius = size * 0.22; // скругление квадрата
  const feather = Math.max(1, size / 192);

  // палитра в тон тёмной темы: #0f1113 → #4f9d8b
  const from = [15, 17, 19];
  const to = [79, 157, 139];

  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const px = x + 0.5;
      const py = y + 0.5;

      // маска скруглённого квадрата
      const qx = Math.abs(px - size / 2) - (size / 2 - radius);
      const qy = Math.abs(py - size / 2) - (size / 2 - radius);
      const outside =
        Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - radius;
      const shape = coverage(outside, feather);
      if (shape <= 0) continue;

      // диагональный градиент
      const t = clamp01((px / size) * 0.55 + (py / size) * 0.45);
      let r = mix(from[0], to[0], t);
      let g = mix(from[1], to[1], t);
      let b = mix(from[2], to[2], t);

      // лёгкая подсветка сверху-слева
      const glow = clamp01(1 - Math.hypot(px - size * 0.28, py - size * 0.22) / (size * 0.75)) * 0.18;
      r = mix(r, 230, glow);
      g = mix(g, 240, glow);
      b = mix(b, 235, glow);

      // буква C светлым
      const c = letterC(px, py, size);
      if (c > 0) {
        r = mix(r, 236, c);
        g = mix(g, 242, c);
        b = mix(b, 239, c);
      }

      const i = (y * size + x) * 4;
      rgba[i] = Math.round(r);
      rgba[i + 1] = Math.round(g);
      rgba[i + 2] = Math.round(b);
      rgba[i + 3] = Math.round(shape * 255);
    }
  }

  return encodePng(size, size, rgba);
}

mkdirSync(OUT_DIR, { recursive: true });
for (const size of [192, 512]) {
  const file = join(OUT_DIR, `icon-${size}.png`);
  writeFileSync(file, renderIcon(size));
  console.log(`written ${file}`);
}
