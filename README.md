# ConexyChat

Аналог [bitchat](https://github.com/permissionlesstech/bitchat) для веба: чат без аккаунтов и без телефонных номеров.

Репозиторий: https://github.com/rem1xzov/ConexyChat

Локальный канал `mesh` и каналы по геохешу (geohash), личные сообщения по peerId, история каналов в памяти.

Оригинальный bitchat — нативный Swift-клиент (iOS/macOS) с BLE-mesh и Nostr. ConexyChat повторяет его
**модель**: каналы по геохешу, ник вместо аккаунта, DM по идентификатору пира, presence — но транспорт
здесь WebSocket-релей (аналог Nostr-релея), поэтому работает в браузере и на любом ПК.

## Запуск

```bash
cd ConexyChat
npm install
npm start          # http://localhost:8080
```

Порт меняется переменной окружения `PORT`.

## Тесты

```bash
npm test           # node --test tests/*.test.js
```

Покрыто: geohash (encode/decode/валидация), join + история, доставка и изоляция каналов, DM и `peer_offline`,
presence, `bad_request`, rate limit, HTTP-статика и path traversal.

## Структура

| Путь | Назначение |
|---|---|
| `server/index.js` | HTTP-статика + WebSocket-релей `/ws`, лимиты, история каналов |
| `server/geohash.js` | geohash: `encodeGeohash`, `decodeGeohash`, `isValidGeohash`, `PRECISION_LABELS` |
| `public/index.html` | экран входа и основной экран |
| `public/app.js` | клиент: WebSocket, каналы, DM, presence, авто-reconnect |
| `public/styles.css` | тёмная тема, адаптив |
| `public/manifest.webmanifest`, `public/sw.js` | PWA: установка на телефон, офлайн-оболочка |
| `android/` | нативное Android-приложение (WebView-обёртка), сборка APK |
| `tests/` | тесты на `node:test` |

## Протокол (WebSocket `/ws`, JSON)

Клиент → сервер:

| Тип | Поля | Описание |
|---|---|---|
| `join` | `nickname` (1–24), `channel` (`mesh` или geohash) | вход в канал |
| `message` | `text` (1–1000) | публичное сообщение в текущий канал |
| `dm` | `to` (peerId), `text` | личное сообщение |
| `typing` | — | «печатает» |
| `presence` | — | запросить список участников |

Сервер → клиент: `welcome` (peerId, история 50 сообщений), `message`, `dm` (получателю и отправителю с `self:true`),
`typing`, `presence`, `error` (`bad_request` / `rate_limited` / `peer_offline`; причина отказа join — в `reason`).

Лимиты: 2000 байт на кадр, 10 событий / 5 с на соединение, история — 200 сообщений на канал в памяти.

## Уровни каналов по точности geohash

| Точность | Уровень | Пример радиуса |
|---|---|---|
| 2 | страна | ~1250 км |
| 4 | город | ~20 км |
| 5 | район | ~5 км |
| 6 | квартал | ~1.2 км |
| 7 | улица | ~150 м |
| 8 | дом | ~38 м |

## Мобильное приложение (Android)

Готовый APK: [`releases/ConexyChat-1.0.0-debug.apk`](releases/ConexyChat-1.0.0-debug.apk) (debug-подпись, ~3 МБ).

Приложение — WebView-обёртка над этим же веб-клиентом: тот же UI, адаптированный под телефон
(safe-area, тач-таргеты 44 px, drawer, клавиатура через `visualViewport`).

```bash
cd android
./gradlew assembleDebug        # → app/build/outputs/apk/debug/app-debug.apk
```

Адрес сервера задаётся на экране «Нет связи с сервером» и сохраняется; по умолчанию `http://10.0.2.2:8080/`
(localhost хост-машины из эмулятора). Подробности — в [`android/README.md`](android/README.md).

## Ограничения

- История и presence живут в памяти процесса: перезапуск сервера очищает каналы.
- Нет E2E-шифрования DM (в bitchat — Noise Protocol); трафик идёт по WebSocket, для продакшена нужен TLS (`wss://`).
- Нет BLE-mesh: «mesh» здесь — общий локальный канал релея, а не радио-сеть.
