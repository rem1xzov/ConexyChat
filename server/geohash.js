/**
 * Геохеш-утилиты ConexyChat.
 *
 * Чистые функции без зависимостей: кодирование/декодирование geohash,
 * валидация строки и человекочитаемые подписи точности.
 *
 * Алфавит geohash: 0123456789bcdefghjkmnpqrstuvwxyz (без a, i, l, o).
 */

export const GEOHASH_ALPHABET = '0123456789bcdefghjkmnpqrstuvwxyz';
export const GEOHASH_MAX_PRECISION = 12;
// Внимание: в классе символов диапазон 'b-e' включает 'c' и 'd', но НЕ 'a';
// 'h-k' включает 'i' и 'j', а 'k-m' — 'l'. Поэтому алфавит перечислен явно.
const GEOHASH_RE = /^[0123456789bcdefghjkmnpqrstuvwxyz]+$/;

/** Подписи уровней точности (1 — континент … 12 — точка). */
export const PRECISION_LABELS = Object.freeze({
  1: 'континент',
  2: 'страна',
  3: 'регион',
  4: 'город',
  5: 'район',
  6: 'квартал',
  7: 'улица',
  8: 'дом',
  9: 'подъезд',
  10: 'комната',
  11: 'точка',
  12: 'точка',
});

/**
 * Кодирует координаты в geohash-строку.
 * @param {number} lat широта [-90, 90]
 * @param {number} lon долгота [-180, 180]
 * @param {number} [precision=6] длина строки, 1..12
 * @returns {string}
 */
export function encodeGeohash(lat, lon, precision = 6) {
  const p = Math.trunc(Number(precision));
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
    throw new TypeError('encodeGeohash: lat/lon должны быть числами');
  }
  if (lat < -90 || lat > 90) throw new RangeError('encodeGeohash: lat вне [-90, 90]');
  if (lon < -180 || lon > 180) throw new RangeError('encodeGeohash: lon вне [-180, 180]');
  if (!Number.isFinite(p) || p < 1 || p > GEOHASH_MAX_PRECISION) {
    throw new RangeError(`encodeGeohash: precision вне 1..${GEOHASH_MAX_PRECISION}`);
  }

  let latMin = -90;
  let latMax = 90;
  let lonMin = -180;
  let lonMax = 180;
  let hash = '';
  let bit = 0;
  let ch = 0;
  let even = true;

  while (hash.length < p) {
    if (even) {
      const mid = (lonMin + lonMax) / 2;
      if (lon >= mid) {
        ch = (ch << 1) | 1;
        lonMin = mid;
      } else {
        ch <<= 1;
        lonMax = mid;
      }
    } else {
      const mid = (latMin + latMax) / 2;
      if (lat >= mid) {
        ch = (ch << 1) | 1;
        latMin = mid;
      } else {
        ch <<= 1;
        latMax = mid;
      }
    }
    even = !even;
    bit += 1;
    if (bit === 5) {
      hash += GEOHASH_ALPHABET[ch];
      bit = 0;
      ch = 0;
    }
  }

  return hash;
}

/**
 * Декодирует geohash в центр ячейки.
 * @param {string} gh
 * @returns {{lat:number, lon:number, error:{lat:number, lon:number}, precision:number}}
 */
export function decodeGeohash(gh) {
  if (!isValidGeohash(gh)) throw new TypeError('decodeGeohash: невалидный geohash');
  const hash = gh.toLowerCase();

  let latMin = -90;
  let latMax = 90;
  let lonMin = -180;
  let lonMax = 180;
  let even = true;

  for (const char of hash) {
    const idx = GEOHASH_ALPHABET.indexOf(char);
    for (let mask = 16; mask > 0; mask >>= 1) {
      const on = (idx & mask) !== 0;
      if (even) {
        const mid = (lonMin + lonMax) / 2;
        if (on) lonMin = mid;
        else lonMax = mid;
      } else {
        const mid = (latMin + latMax) / 2;
        if (on) latMin = mid;
        else latMax = mid;
      }
      even = !even;
    }
  }

  return {
    lat: (latMin + latMax) / 2,
    lon: (lonMin + lonMax) / 2,
    error: { lat: (latMax - latMin) / 2, lon: (lonMax - lonMin) / 2 },
    precision: hash.length,
  };
}

/**
 * Проверяет, что значение — валидный geohash (алфавит geohash, длина 1..12).
 * Регистр не важен.
 * @param {unknown} s
 * @returns {boolean}
 */
export function isValidGeohash(s) {
  if (typeof s !== 'string') return false;
  if (s.length < 1 || s.length > GEOHASH_MAX_PRECISION) return false;
  return GEOHASH_RE.test(s.toLowerCase());
}

export default { encodeGeohash, decodeGeohash, isValidGeohash, PRECISION_LABELS };
