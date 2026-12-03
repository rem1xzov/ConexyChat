/**
 * Тесты логики автообновления Android-приложения.
 *
 * Спецификация — android/app/src/main/java/com/conexychat/app/Updater.java.
 * JUnit-инфраструктуры в проекте нет, поэтому те же чистые функции
 * (normalizeVersion, compareVersions, parseLatest) реализованы здесь на JS
 * и проверяются через node:test. Поведение повторяет Java-код, включая
 * optString-семантику org.json: отсутствующее поле -> "".
 */

import test from 'node:test';
import assert from 'node:assert/strict';

// --- JS-порт чистых функций Updater.java -----------------------------------

/**
 * Аналог JSONObject.optString(name, fallback): отсутствующее поле или JSON null
 * даёт fallback, остальные значения приводятся к строке.
 */
function optString(obj, name, fallback = '') {
  if (obj === null || obj === undefined) return fallback;
  const value = obj[name];
  if (value === undefined || value === null) return fallback;
  return String(value);
}

/** Аналог JSONObject.optJSONArray(name): нет поля / не массив -> null. */
function optArray(obj, name) {
  if (obj === null || obj === undefined) return null;
  const value = obj[name];
  return Array.isArray(value) ? value : null;
}

/** Аналог JSONObject.optJSONObject(name). */
function optObject(obj, name) {
  if (obj === null || obj === undefined) return null;
  const value = obj[name];
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

/**
 * normalizeVersion("v1.0.2") -> "1.0.2"; тег без цифр ("release") -> "".
 * В Java: trim, срезаем ведущие 'v'/'V', оставляем только цифры и точки.
 */
export function normalizeVersion(tag) {
  if (tag === null || tag === undefined) return '';
  let value = String(tag).trim();
  while (value.startsWith('v') || value.startsWith('V')) {
    value = value.slice(1);
  }
  let out = '';
  for (const ch of value) {
    if ((ch >= '0' && ch <= '9') || ch === '.') out += ch;
  }
  return out;
}

/**
 * Сравнение версий по числовым сегментам: "1.0.10" > "1.0.9", "1.0" == "1.0.0".
 * Возвращает -1 / 0 / 1.
 */
export function compareVersions(a, b) {
  const left = normalizeVersion(a).split('.');
  const right = normalizeVersion(b).split('.');
  const len = Math.max(left.length, right.length);
  for (let i = 0; i < len; i += 1) {
    const l = i < left.length ? parseInt(left[i], 10) : 0;
    const r = i < right.length ? parseInt(right[i], 10) : 0;
    const ln = Number.isNaN(l) ? 0 : l;
    const rn = Number.isNaN(r) ? 0 : r;
    if (ln > rn) return 1;
    if (ln < rn) return -1;
  }
  return 0;
}

/**
 * Разбор ответа GitHub API /releases/latest.
 * Возвращает { version, apkUrl, sha256 } либо null, если обновление не нужно
 * или релиз непригоден.
 */
export function parseLatest(json, currentVersion) {
  if (json === null || json === undefined) return null;

  const tag = optString(json, 'tag_name');
  const version = normalizeVersion(tag);
  if (version === '') return null;

  // Уже установлена эта или более новая версия — обновление не нужно.
  if (compareVersions(version, currentVersion) <= 0) return null;

  const assets = optArray(json, 'assets');
  if (assets === null || assets.length === 0) return null;

  let apkUrl = '';
  let sha256 = '';
  for (const asset of assets) {
    const name = optString(asset, 'name');
    if (!name.toLowerCase().endsWith('.apk')) continue;
    apkUrl = optString(asset, 'browser_download_url');
    if (apkUrl === '') continue;
    // digest приходит как "sha256:<hex>"; отсутствует -> пустая строка.
    const digest = optString(asset, 'digest');
    sha256 = digest.startsWith('sha256:') ? digest.slice('sha256:'.length) : '';
    break;
  }

  if (apkUrl === '') return null;
  return { version, apkUrl, sha256 };
}

// --- normalizeVersion ------------------------------------------------------

test('normalizeVersion: срезает ведущую v', () => {
  assert.equal(normalizeVersion('v1.0.2'), '1.0.2');
  assert.equal(normalizeVersion('V1.0.2'), '1.0.2');
  assert.equal(normalizeVersion('1.0.2'), '1.0.2');
  assert.equal(normalizeVersion('  v1.0.2  '), '1.0.2');
});

test('normalizeVersion: тег без цифр даёт пустую строку', () => {
  assert.equal(normalizeVersion('release'), '');
  assert.equal(normalizeVersion(''), '');
  assert.equal(normalizeVersion(null), '');
  assert.equal(normalizeVersion(undefined), '');
});

// --- compareVersions -------------------------------------------------------

test('compareVersions: числовое сравнение сегментов', () => {
  assert.ok(compareVersions('1.0.10', '1.0.9') > 0);
  assert.ok(compareVersions('1.0.9', '1.0.10') < 0);
  assert.equal(compareVersions('1.0.2', '1.0.2'), 0);
  assert.equal(compareVersions('1.0', '1.0.0'), 0);
  assert.equal(compareVersions('1.0.0', '1.0'), 0);
  assert.ok(compareVersions('2.0.0', '1.9.9') > 0);
  assert.ok(compareVersions('1.1', '1.0.9') > 0);
});

test('compareVersions: понимает теги с v', () => {
  assert.equal(compareVersions('v1.0.2', '1.0.2'), 0);
  assert.ok(compareVersions('v1.0.3', '1.0.2') > 0);
});

// --- parseLatest -----------------------------------------------------------

const CURRENT = '1.0.1';

function release(overrides = {}) {
  return {
    tag_name: 'v1.0.2',
    assets: [
      {
        name: 'ConexyChat-1.0.2-debug.apk',
        browser_download_url: 'https://example.com/ConexyChat-1.0.2-debug.apk',
        digest: 'sha256:abc123def456',
      },
    ],
    ...overrides,
  };
}

test('parseLatest: релиз с APK и digest sha256', () => {
  const result = parseLatest(release(), CURRENT);
  assert.deepEqual(result, {
    version: '1.0.2',
    apkUrl: 'https://example.com/ConexyChat-1.0.2-debug.apk',
    sha256: 'abc123def456',
  });
});

test('parseLatest: релиз без ассетов -> null', () => {
  assert.equal(parseLatest(release({ assets: [] }), CURRENT), null);
  assert.equal(parseLatest({ tag_name: 'v1.0.2' }, CURRENT), null);
  assert.equal(parseLatest({ tag_name: 'v1.0.2', assets: null }, CURRENT), null);
});

test('parseLatest: релиз без .apk -> null', () => {
  const json = release({
    assets: [
      {
        name: 'source.zip',
        browser_download_url: 'https://example.com/source.zip',
        digest: 'sha256:zzz',
      },
    ],
  });
  assert.equal(parseLatest(json, CURRENT), null);
});

test('parseLatest: версия равна текущей -> null', () => {
  assert.equal(parseLatest(release({ tag_name: 'v1.0.1' }), CURRENT), null);
});

test('parseLatest: версия старее текущей -> null', () => {
  assert.equal(parseLatest(release({ tag_name: 'v1.0.0' }), CURRENT), null);
  assert.equal(parseLatest(release({ tag_name: 'v0.9.9' }), CURRENT), null);
});

test('parseLatest: digest отсутствует -> sha256 пустая строка', () => {
  const json = release({
    assets: [
      {
        name: 'ConexyChat-1.0.2-debug.apk',
        browser_download_url: 'https://example.com/ConexyChat-1.0.2-debug.apk',
      },
    ],
  });
  const result = parseLatest(json, CURRENT);
  assert.equal(result.version, '1.0.2');
  assert.equal(result.sha256, '');
});

test('parseLatest: нечисловой тег -> null', () => {
  assert.equal(parseLatest(release({ tag_name: 'release' }), CURRENT), null);
  assert.equal(parseLatest(release({ tag_name: '' }), CURRENT), null);
  assert.equal(parseLatest({ assets: release().assets }, CURRENT), null);
});

test('parseLatest: пустой/битый ответ -> null', () => {
  assert.equal(parseLatest(null, CURRENT), null);
  assert.equal(parseLatest(undefined, CURRENT), null);
});
