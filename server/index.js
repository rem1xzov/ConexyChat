/**
 * ConexyChat — сервер.
 *
 * Node.js >= 20, ESM. Зависимости: только `ws` + встроенные модули node:*.
 *
 * Что делает:
 *  - HTTP: раздаёт статику из ../public (index.html, app.js, styles.css) с MIME
 *    и защитой от path traversal;
 *  - HTTP: служебные endpoint'ы /healthz и /api/info — проверка доступности узла
 *    (имя, версия, число онлайн-пиров, список активных каналов);
 *  - WebSocket на том же порту по пути /ws: каналы ('mesh' или geohash),
 *    публичные сообщения, личные сообщения (DM) по peerId, typing, presence;
 *  - лимиты: 2000 байт на кадр, 10 сообщений / 5 секунд на соединение;
 *  - история каналов в памяти: последние 200 сообщений, при join отдаём 50.
 *
 * Узел слушает 0.0.0.0 (все интерфейсы), поэтому к нему можно подключиться
 * с другого устройства в той же сети: http://<LAN-IP>:8080. Переопределяется
 * переменными окружения PORT и HOST.
 *
 * Протокол (JSON, клиент → сервер):
 *   {type:'join', nickname, channel}   → {type:'welcome', peerId, nickname, channel, history[]}
 *   {type:'message', text}             → {type:'message', id, channel, peerId, nickname, text, ts}
 *   {type:'dm', to, text}              → получателю {type:'dm', id, from, fromNickname, text, ts}
 *                                        отправителю {type:'dm', id, to, text, ts, self:true}
 *   {type:'typing'}                    → {type:'typing', peerId, nickname} остальным в канале
 *   {type:'presence'}                  → {type:'presence', channel, peers:[{peerId, nickname}]}
 *   любая ошибка                       → {type:'error', code, message?, reason?}
 * Коды ошибок: bad_request | rate_limited | peer_offline.
 * Для join в reason лежит точная причина: invalid_nickname | invalid_channel.
 *
 * Экспорт: createServer({ port, host, publicDir }) -> Promise<{ server, wss, port, url, lanUrls, close }>
 */

import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { randomUUID, randomBytes } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { WebSocketServer, WebSocket } from 'ws';
import { encodeGeohash, decodeGeohash, isValidGeohash, PRECISION_LABELS } from './geohash.js';

// ---------------------------------------------------------------------------
// Константы протокола и лимитов
// ---------------------------------------------------------------------------

const SERVER_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PUBLIC_DIR = path.resolve(SERVER_DIR, '..', 'public');

const SERVER_NAME = 'ConexyChat';
const SERVER_VERSION = '0.1.0';

const WS_PATH = '/ws';
const DEFAULT_PORT = 8080;
const DEFAULT_HOST = '0.0.0.0';

const MAX_PAYLOAD_BYTES = 2000; // ws maxPayload
const MAX_NICKNAME_LEN = 24;
const MAX_TEXT_LEN = 1000;
const MAX_PEER_ID_LEN = 64;
const MAX_CHANNEL_LEN = 32;

const RATE_LIMIT_MAX = 10; // сообщений
const RATE_LIMIT_WINDOW_MS = 5000; // за 5 секунд

const HISTORY_MAX = 200; // храним на канал
const HISTORY_ON_JOIN = 50; // отдаём при join

const LOCAL_CHANNEL = 'mesh';

// ---------------------------------------------------------------------------
// Валидация входящих данных (никакого доверия к полям)
// ---------------------------------------------------------------------------

/** @returns {string|null} нормализованный ник или null */
function normalizeNickname(value) {
  if (typeof value !== 'string') return null;
  const nick = value.trim();
  if (nick.length < 1 || nick.length > MAX_NICKNAME_LEN) return null;
  // Управляющие символы (включая переводы строк) в нике не нужны.
  if (/[\u0000-\u001f\u007f]/.test(nick)) return null;
  return nick;
}

/** @returns {string|null} нормализованный канал ('mesh' | geohash в lower-case) или null */
function normalizeChannel(value) {
  if (typeof value !== 'string') return null;
  const raw = value.trim();
  if (raw.length < 1 || raw.length > MAX_CHANNEL_LEN) return null;
  const channel = raw.toLowerCase();
  if (channel === LOCAL_CHANNEL) return LOCAL_CHANNEL;
  if (!isValidGeohash(channel)) return null;
  return channel;
}

/** @returns {string|null} текст сообщения 1..1000 после trim или null */
function normalizeText(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (text.length < 1 || text.length > MAX_TEXT_LEN) return null;
  return text;
}

/** @returns {string|null} peerId или null */
function normalizePeerId(value) {
  if (typeof value !== 'string') return null;
  const id = value.trim();
  if (id.length < 1 || id.length > MAX_PEER_ID_LEN) return null;
  if (!/^[A-Za-z0-9_-]+$/.test(id)) return null;
  return id;
}

// ---------------------------------------------------------------------------
// Статика
// ---------------------------------------------------------------------------

const MIME_TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.wasm': 'application/wasm',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
});

const SECURITY_HEADERS = Object.freeze({
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'SAMEORIGIN',
});

function mimeFor(filePath) {
  return MIME_TYPES[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
}

function sendText(res, status, body, extraHeaders = {}) {
  const payload = Buffer.from(body, 'utf8');
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': payload.length,
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(payload);
}

function sendJson(res, status, data) {
  const payload = Buffer.from(JSON.stringify(data), 'utf8');
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': payload.length,
    'Cache-Control': 'no-store',
  });
  res.end(payload);
}

/**
 * Преобразует URL-путь в безопасный абсолютный путь внутри publicDir.
 * Возвращает null, если путь выходит за пределы каталога (path traversal).
 */
function resolveStaticPath(publicDir, urlPath) {
  let decoded;
  try {
    decoded = decodeURIComponent(urlPath);
  } catch {
    return null; // битая percent-кодировка
  }
  if (decoded.includes('\0')) return null;

  const relative = decoded.replace(/^\/+/, '');
  const candidate = path.resolve(publicDir, relative === '' ? 'index.html' : relative);
  const root = path.resolve(publicDir);

  if (candidate !== root && !candidate.startsWith(root + path.sep)) return null;
  return candidate;
}

async function serveStatic(req, res, publicDir) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    sendText(res, 405, 'Method Not Allowed', { Allow: 'GET, HEAD' });
    return;
  }

  const rawUrl = req.url || '/';
  const queryIndex = rawUrl.indexOf('?');
  const pathname = queryIndex === -1 ? rawUrl : rawUrl.slice(0, queryIndex);

  let filePath = resolveStaticPath(publicDir, pathname);
  if (!filePath) {
    sendText(res, 403, 'Forbidden');
    return;
  }

  let stat;
  try {
    stat = await fsp.stat(filePath);
    if (stat.isDirectory()) {
      filePath = path.join(filePath, 'index.html');
      stat = await fsp.stat(filePath);
    }
  } catch {
    sendText(res, 404, 'Not Found');
    return;
  }

  if (!stat.isFile()) {
    sendText(res, 404, 'Not Found');
    return;
  }

  const headers = {
    ...SECURITY_HEADERS,
    'Content-Type': mimeFor(filePath),
    'Content-Length': stat.size,
    'Cache-Control': 'no-cache',
    'Last-Modified': stat.mtime.toUTCString(),
  };

  if (req.method === 'HEAD') {
    res.writeHead(200, headers);
    res.end();
    return;
  }

  res.writeHead(200, headers);
  const stream = fs.createReadStream(filePath);
  stream.on('error', () => {
    res.destroy();
  });
  stream.pipe(res);
}

// ---------------------------------------------------------------------------
// Сервер
// ---------------------------------------------------------------------------

/**
 * IPv4-адреса этой машины в локальной сети (для подсказки «открой с телефона»).
 * @param {number} port
 * @returns {string[]} например ['http://192.168.1.42:8080']
 */
function lanAddresses(port) {
  const urls = [];
  const interfaces = os.networkInterfaces();
  for (const name of Object.keys(interfaces)) {
    for (const info of interfaces[name] || []) {
      if (!info || info.internal) continue;
      const family = typeof info.family === 'string' ? info.family : '';
      if (family !== 'IPv4') continue;
      urls.push(`http://${info.address}:${port}`);
    }
  }
  return urls;
}

/**
 * Поднимает HTTP + WebSocket сервер.
 * @param {{port?: number, host?: string, publicDir?: string, logger?: {log:Function, error:Function}|null}} [options]
 * @returns {Promise<{server: import('node:http').Server, wss: WebSocketServer, port: number, host: string, url: string, close: () => Promise<void>}>}
 */
export async function createServer(options = {}) {
  const {
    port = Number(process.env.PORT) || DEFAULT_PORT,
    host = DEFAULT_HOST,
    publicDir = DEFAULT_PUBLIC_DIR,
    logger = console,
  } = options;

  /** @type {Map<string, {peerId:string, nickname:string, channel:string|null, ws:WebSocket, alive:boolean, rate:{count:number, windowStart:number}}>} */
  const peers = new Map();
  /** @type {Map<string, Array<object>>} */
  const history = new Map();

  const log = (msg) => {
    if (logger && typeof logger.log === 'function') logger.log(`[conexychat] ${msg}`);
  };
  const logError = (msg) => {
    if (logger && typeof logger.error === 'function') logger.error(`[conexychat] ${msg}`);
  };

  // --- helpers -------------------------------------------------------------

  function send(ws, payload) {
    if (ws.readyState !== WebSocket.OPEN) return;
    try {
      ws.send(JSON.stringify(payload));
    } catch (err) {
      logError(`send failed: ${err && err.message}`);
    }
  }

  function sendError(ws, code, message) {
    send(ws, { type: 'error', code, ...(message ? { message } : {}) });
  }

  /**
   * Ошибка валидации join. Отдаём и общий код (bad_request, как в спецификации
   * протокола), и точный (invalid_nickname / invalid_channel) — клиент показывает
   * понятный текст и возвращает пользователя на экран входа.
   */
  function sendJoinError(ws, code, message) {
    send(ws, { type: 'error', code: 'bad_request', reason: code, message });
  }

  function peersInChannel(channel) {
    const list = [];
    for (const peer of peers.values()) {
      if (peer.channel === channel) list.push({ peerId: peer.peerId, nickname: peer.nickname });
    }
    return list;
  }

  function broadcastToChannel(channel, payload, exceptPeerId = null) {
    for (const peer of peers.values()) {
      if (peer.channel !== channel) continue;
      if (exceptPeerId && peer.peerId === exceptPeerId) continue;
      send(peer.ws, payload);
    }
  }

  function broadcastPresence(channel) {
    if (!channel) return;
    broadcastToChannel(channel, { type: 'presence', channel, peers: peersInChannel(channel) });
  }

  function pushHistory(channel, entry) {
    let list = history.get(channel);
    if (!list) {
      list = [];
      history.set(channel, list);
    }
    list.push(entry);
    if (list.length > HISTORY_MAX) list.splice(0, list.length - HISTORY_MAX);
  }

  function getHistory(channel, limit = HISTORY_ON_JOIN) {
    const list = history.get(channel);
    if (!list || list.length === 0) return [];
    return list.slice(-limit);
  }

  /** Rate limit: не более RATE_LIMIT_MAX событий за RATE_LIMIT_WINDOW_MS. */
  function allowRate(peer) {
    const now = Date.now();
    if (now - peer.rate.windowStart >= RATE_LIMIT_WINDOW_MS) {
      peer.rate.windowStart = now;
      peer.rate.count = 0;
    }
    peer.rate.count += 1;
    return peer.rate.count <= RATE_LIMIT_MAX;
  }

  function newPeerId() {
    let id;
    do {
      id = randomBytes(8).toString('hex');
    } while (peers.has(id));
    return id;
  }

  // --- обработчики протокола ----------------------------------------------

  function handleJoin(peer, msg) {
    const nickname = normalizeNickname(msg.nickname);
    if (!nickname) {
      sendJoinError(peer.ws, 'invalid_nickname', `nickname: строка 1..${MAX_NICKNAME_LEN} символов`);
      return;
    }
    const channel = normalizeChannel(msg.channel);
    if (!channel) {
      sendJoinError(peer.ws, 'invalid_channel', 'channel: "mesh" или валидный geohash');
      return;
    }

    const previousChannel = peer.channel;
    peer.nickname = nickname;
    peer.channel = channel;

    send(peer.ws, {
      type: 'welcome',
      peerId: peer.peerId,
      nickname: peer.nickname,
      channel: peer.channel,
      history: getHistory(peer.channel, HISTORY_ON_JOIN),
    });

    if (previousChannel && previousChannel !== channel) {
      broadcastPresence(previousChannel);
    }
    broadcastPresence(channel);
  }

  function handleMessage(peer, msg) {
    if (!peer.channel) {
      sendError(peer.ws, 'bad_request', 'сначала отправьте join');
      return;
    }
    const text = normalizeText(msg.text);
    if (!text) {
      sendError(peer.ws, 'bad_request', `text: строка 1..${MAX_TEXT_LEN} символов`);
      return;
    }

    const entry = {
      type: 'message',
      id: randomUUID(),
      channel: peer.channel,
      peerId: peer.peerId,
      nickname: peer.nickname,
      text,
      ts: Date.now(),
    };
    pushHistory(peer.channel, entry);
    broadcastToChannel(peer.channel, entry);
  }

  function handleDm(peer, msg) {
    const to = normalizePeerId(msg.to);
    if (!to) {
      sendError(peer.ws, 'bad_request', 'to: некорректный peerId');
      return;
    }
    const text = normalizeText(msg.text);
    if (!text) {
      sendError(peer.ws, 'bad_request', `text: строка 1..${MAX_TEXT_LEN} символов`);
      return;
    }

    const target = peers.get(to);
    if (!target) {
      sendError(peer.ws, 'peer_offline', 'получатель не в сети');
      return;
    }

    const id = randomUUID();
    const ts = Date.now();

    send(target.ws, {
      type: 'dm',
      id,
      from: peer.peerId,
      fromNickname: peer.nickname,
      text,
      ts,
    });
    send(peer.ws, { type: 'dm', id, to, text, ts, self: true });
  }

  function handleTyping(peer) {
    if (!peer.channel) return;
    broadcastToChannel(
      peer.channel,
      { type: 'typing', peerId: peer.peerId, nickname: peer.nickname },
      peer.peerId,
    );
  }

  function handlePresence(peer) {
    if (!peer.channel) return;
    send(peer.ws, { type: 'presence', channel: peer.channel, peers: peersInChannel(peer.channel) });
  }

  function handleRaw(peer, raw) {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      sendError(peer.ws, 'bad_request', 'ожидается JSON');
      return;
    }
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
      sendError(peer.ws, 'bad_request', 'ожидается JSON-объект');
      return;
    }

    // Rate limit считаем только по содержательным событиям (join/message/dm/typing),
    // чтобы presence-опросы не съедали квоту.
    const isContentEvent =
      msg.type === 'join' || msg.type === 'message' || msg.type === 'dm' || msg.type === 'typing';
    if (isContentEvent && !allowRate(peer)) {
      sendError(
        peer.ws,
        'rate_limited',
        `не более ${RATE_LIMIT_MAX} сообщений за ${RATE_LIMIT_WINDOW_MS / 1000} с`,
      );
      return;
    }

    switch (msg.type) {
      case 'join':
        handleJoin(peer, msg);
        return;
      case 'message':
        handleMessage(peer, msg);
        return;
      case 'dm':
        handleDm(peer, msg);
        return;
      case 'typing':
        handleTyping(peer);
        return;
      case 'presence':
        handlePresence(peer);
        return;
      default:
        sendError(peer.ws, 'bad_request', 'неизвестный type');
    }
  }

  function handleClose(peer) {
    if (!peers.has(peer.peerId)) return;
    peers.delete(peer.peerId);
    if (peer.channel) broadcastPresence(peer.channel);
  }

  /** Каналы, в которых сейчас есть хотя бы один участник (отсортированы). */
  function activeChannels() {
    const set = new Set();
    for (const peer of peers.values()) {
      if (peer.channel) set.add(peer.channel);
    }
    return [...set].sort();
  }

  // --- HTTP ----------------------------------------------------------------

  const server = http.createServer((req, res) => {
    const rawUrl = req.url || '/';
    const pathname = rawUrl.split('?')[0];

    if (pathname === '/healthz') {
      sendJson(res, 200, { ok: true, peers: peers.size, channels: history.size });
      return;
    }

    // Проверка доступности узла: клиент может убедиться, что это ConexyChat,
    // и узнать, сколько пиров онлайн и какие каналы сейчас живые.
    if (pathname === '/api/info') {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        sendText(res, 405, 'Method Not Allowed', { Allow: 'GET, HEAD' });
        return;
      }
      sendJson(res, 200, {
        name: SERVER_NAME,
        version: SERVER_VERSION,
        peers: peers.size,
        channels: activeChannels(),
      });
      return;
    }

    serveStatic(req, res, publicDir).catch((err) => {
      logError(`static error: ${err && err.message}`);
      if (!res.headersSent) sendText(res, 500, 'Internal Server Error');
      else res.destroy();
    });
  });

  server.on('clientError', (err, socket) => {
    if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
  });

  // --- WebSocket -----------------------------------------------------------

  const wss = new WebSocketServer({
    server,
    path: WS_PATH,
    maxPayload: MAX_PAYLOAD_BYTES,
    perMessageDeflate: false,
  });

  wss.on('connection', (ws) => {
    const peer = {
      peerId: newPeerId(),
      nickname: '',
      channel: null,
      ws,
      alive: true,
      rate: { count: 0, windowStart: Date.now() },
    };
    peers.set(peer.peerId, peer);

    ws.on('pong', () => {
      peer.alive = true;
    });

    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        sendError(ws, 'bad_request', 'поддерживается только текст (JSON)');
        return;
      }
      handleRaw(peer, data.toString('utf8'));
    });

    ws.on('close', () => handleClose(peer));

    ws.on('error', (err) => {
      logError(`ws error (${peer.peerId}): ${err && err.message}`);
      handleClose(peer);
    });
  });

  wss.on('error', (err) => {
    logError(`wss error: ${err && err.message}`);
  });

  // Heartbeat: отключаем мёртвые соединения.
  const heartbeat = setInterval(() => {
    for (const peer of peers.values()) {
      if (!peer.alive) {
        peer.ws.terminate();
        continue;
      }
      peer.alive = false;
      try {
        peer.ws.ping();
      } catch {
        /* соединение уже закрыто */
      }
    }
  }, 30_000);
  heartbeat.unref?.();

  // --- старт ---------------------------------------------------------------

  await new Promise((resolve, reject) => {
    const onError = (err) => {
      server.removeListener('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.removeListener('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });

  const address = server.address();
  const actualPort = typeof address === 'object' && address ? address.port : port;
  const displayHost = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;

  log(`listening on http://${displayHost}:${actualPort} (ws: ${WS_PATH})`);

  // Если слушаем на всех интерфейсах — подсказываем LAN-адреса, чтобы можно было
  // открыть узел с телефона в той же сети.
  const lanUrls = host === '0.0.0.0' || host === '::' ? lanAddresses(actualPort) : [];
  for (const lanUrl of lanUrls) {
    log(`в локальной сети: ${lanUrl}`);
  }

  async function close() {
    clearInterval(heartbeat);
    for (const peer of peers.values()) {
      try {
        peer.ws.close(1001, 'server shutting down');
      } catch {
        /* ignore */
      }
    }
    peers.clear();
    await new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve();
      };
      wss.close(finish);
      // ws.close() ждёт закрытия всех клиентов — добиваем оставшиеся.
      for (const client of wss.clients) {
        try {
          client.terminate();
        } catch {
          /* ignore */
        }
      }
      setTimeout(finish, 1000).unref?.();
    });
    await new Promise((resolve) => server.close(() => resolve()));
  }

  return {
    server,
    wss,
    port: actualPort,
    host,
    url: `http://${displayHost}:${actualPort}`,
    wsUrl: `ws://${displayHost}:${actualPort}${WS_PATH}`,
    lanUrls,
    close,
  };
}

// ---------------------------------------------------------------------------
// Прямой запуск: node server/index.js
// ---------------------------------------------------------------------------

const isMain = (() => {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return import.meta.url === pathToFileURL(entry).href;
  } catch {
    return false;
  }
})();

if (isMain) {
  const port = Number(process.env.PORT) || DEFAULT_PORT;
  const host = process.env.HOST || DEFAULT_HOST;

  createServer({ port, host })
    .then((instance) => {
      const shutdown = (signal) => {
        console.log(`[conexychat] ${signal}: останавливаюсь…`);
        instance
          .close()
          .then(() => process.exit(0))
          .catch(() => process.exit(1));
      };
      process.on('SIGINT', () => shutdown('SIGINT'));
      process.on('SIGTERM', () => shutdown('SIGTERM'));
    })
    .catch((err) => {
      console.error(`[conexychat] не удалось запустить сервер: ${err && err.message}`);
      process.exit(1);
    });
}

export { encodeGeohash, decodeGeohash, isValidGeohash, PRECISION_LABELS };
export default createServer;
