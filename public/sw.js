/* ConexyChat — service worker.
 *
 * Задача минимальная: приложение должно открываться с домашнего экрана телефона
 * даже при плохой сети. Кэшируем только статику (app shell), WebSocket (/ws)
 * и любые не-GET запросы не трогаем вообще.
 *
 * Стратегии:
 *  - навигация (HTML): сеть → кэш → офлайн-заглушка (index.html из кэша);
 *  - статика своего origin (GET): stale-while-revalidate;
 *  - всё остальное (WS, /healthz, чужие origin): как есть, мимо кэша.
 */

'use strict';

var CACHE = 'conexychat-v1';

var PRECACHE = [
  './',
  'index.html',
  'styles.css',
  'app.js',
  'manifest.webmanifest',
  'icons/icon-192.png',
  'icons/icon-512.png'
];

self.addEventListener('install', function (event) {
  event.waitUntil(
    caches.open(CACHE).then(function (cache) {
      // addAll падает целиком, если хотя бы один файл недоступен — кэшируем по одному.
      return Promise.all(
        PRECACHE.map(function (url) {
          return cache.add(new Request(url, { cache: 'reload' })).catch(function () {});
        })
      );
    }).then(function () {
      return self.skipWaiting();
    })
  );
});

self.addEventListener('activate', function (event) {
  event.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(
        keys.map(function (key) {
          return key === CACHE ? null : caches.delete(key);
        })
      );
    }).then(function () {
      return self.clients.claim();
    })
  );
});

self.addEventListener('fetch', function (event) {
  var request = event.request;

  // WebSocket-апгрейды и любые не-GET запросы не кэшируем и не перехватываем.
  if (request.method !== 'GET') return;

  var url;
  try {
    url = new URL(request.url);
  } catch (err) {
    return;
  }
  if (url.origin !== self.location.origin) return;
  if (url.pathname === '/ws' || url.pathname === '/healthz') return;

  // Навигация: сначала сеть, при обрыве — кэш (офлайн-заглушка).
  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request).then(function (response) {
        var copy = response.clone();
        caches.open(CACHE).then(function (cache) {
          cache.put('index.html', copy).catch(function () {});
        });
        return response;
      }).catch(function () {
        return caches.match('index.html').then(function (cached) {
          return cached || caches.match('./');
        }).then(function (cached) {
          return cached || new Response('Офлайн: ConexyChat недоступен без сети.', {
            status: 503,
            headers: { 'Content-Type': 'text/plain; charset=utf-8' }
          });
        });
      })
    );
    return;
  }

  // Статика: отдаём из кэша сразу, в фоне обновляем.
  event.respondWith(
    caches.match(request).then(function (cached) {
      var network = fetch(request).then(function (response) {
        if (response && response.ok && response.type === 'basic') {
          var copy = response.clone();
          caches.open(CACHE).then(function (cache) {
            cache.put(request, copy).catch(function () {});
          });
        }
        return response;
      }).catch(function () {
        return cached;
      });
      return cached || network;
    })
  );
});
