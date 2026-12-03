import test from 'node:test';  
import assert from 'node:assert/strict';  
  
import {  
  encodeGeohash,  
  decodeGeohash,  
  isValidGeohash,  
  PRECISION_LABELS,  
  GEOHASH_ALPHABET,  
} from '../server/geohash.js';  
  
test('encodeGeohash: known values', () => {  
  assert.equal(encodeGeohash(57.64911, 10.40744, 11), 'u4pruydqqvj');  
  assert.equal(encodeGeohash(0, 0, 6), 's00000');  
  assert.equal(encodeGeohash(-90, -180, 1), '0');  
});  
  
test('encodeGeohash: length equals precision', () => {  
  for (let p = 1; p <= 12; p += 1) {  
    assert.equal(encodeGeohash(55.75, 37.61, p).length, p);  
  }  
});  
  
test('encodeGeohash: rejects invalid input', () => {  
  assert.throws(() => encodeGeohash(NaN, 0, 6), TypeError);  
  assert.throws(() => encodeGeohash(0, Infinity, 6), TypeError);  
  assert.throws(() => encodeGeohash(91, 0, 6), RangeError);  
  assert.throws(() => encodeGeohash(0, 181, 6), RangeError);  
  assert.throws(() => encodeGeohash(0, 0, 0), RangeError);  
  assert.throws(() => encodeGeohash(0, 0, 13), RangeError);  
});  
  
test('decodeGeohash: round-trip stays inside cell', () => {  
  const lat = 55.7558;  
  const lon = 37.6173;  
  const hash = encodeGeohash(lat, lon, 9);  
  const cell = decodeGeohash(hash);  
  assert.equal(cell.precision, 9);  
  assert.ok(Math.abs(cell.lat - lat) <= cell.error.lat);  
  assert.ok(Math.abs(cell.lon - lon) <= cell.error.lon);  
});  
  
test('decodeGeohash: rejects invalid hash', () => {  
  assert.throws(() => decodeGeohash('abc'), TypeError);  
  assert.throws(() => decodeGeohash(''), TypeError);  
  assert.throws(() => decodeGeohash(null), TypeError);  
});  
  
test('isValidGeohash: accepts valid hashes', () => {  
  assert.equal(isValidGeohash('u4pruyd'), true);  
  assert.equal(isValidGeohash('U4PRUYD'), true);  
  assert.equal(isValidGeohash('0'), true);  
  assert.equal(isValidGeohash('0123456789bc'), true);  
});  
  
test('isValidGeohash: rejects invalid hashes', () => {  
  assert.equal(isValidGeohash(''), false);  
  assert.equal(isValidGeohash('abc'), false);  
  assert.equal(isValidGeohash('u4pruydqqvjz'), true); // ровно 12 символов — валидно
  assert.equal(isValidGeohash('u4pruydqqvjzz'), false); // 13 символов — слишком длинно

  assert.equal(isValidGeohash('u4pruy-'), false);  
  assert.equal(isValidGeohash(' u4pruy'), false);  
  assert.equal(isValidGeohash(123), false);  
  assert.equal(isValidGeohash(null), false);  
  assert.equal(isValidGeohash(undefined), false);  
});  
  
test('alphabet and precision labels are consistent', () => {  
  assert.equal(GEOHASH_ALPHABET.length, 32);  
  assert.equal(GEOHASH_ALPHABET, '0123456789bcdefghjkmnpqrstuvwxyz');  
  for (let p = 1; p <= 12; p += 1) {  
    assert.equal(typeof PRECISION_LABELS[p], 'string');  
    assert.ok(PRECISION_LABELS[p].length > 0);  
  }  
});  
  
test('encodeGeohash: every char is in alphabet', () => {  
  const hash = encodeGeohash(41.8781, -87.6298, 12);  
  for (const ch of hash) assert.ok(GEOHASH_ALPHABET.includes(ch));  
});  
