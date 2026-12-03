/**
 * Тесты сервера ConexyChat: WebSocket-протокол и HTTP-статика.
 *
 * Каждый тест поднимает сервер на случайном порту (port 0) и закрывает его.
 * Запуск: npm test
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { WebSocket } from 'ws';

import { createServer } from '../server/index.js';

const silentLogger = { log() {}, error() {} };

/** Поднимает сервер на свободном порту. */
async function startServer() {
  const srv = await createServer({ port: 0, host: '127.0.0.1', logger: silentLogger });
  return srv;
}

/** Открывает WS-клиент и собирает входящие сообщения в очередь. */
function connect(srv) {
  const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/ws`);
  const queue = [];
  const waiters = [];

  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }
    const waiterIndex = waiters.findIndex((w) => w.predicate(msg));
    if (waiterIndex >= 0) {
      const [waiter] = waiters.splice(waiterIndex, 1);
      clearTimeout(waiter.timer);
      waiter.resolve(msg);
      return;
    }
    queue.push(msg);
  });

  const opened = new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });

  /** Ждёт первое сообщение, подходящее под predicate (или уже пришедшее). */
  function next(predicate = () => true, timeoutMs = 3000) {
    const index = queue.findIndex(predicate);
    if (index >= 0) return Promise.resolve(queue.splice(index, 1)[0]);
    return new Promise((resolve, reject) => {
      const waiter = { predicate, resolve, timer: null };
      waiter.timer = setTimeout(() => {
        const i = waiters.indexOf(waiter);
        if (i >= 0) waiters.splice(i, 1);
        reject(new Error('timeout waiting for message'));
      }, timeoutMs);
      waiters.push(waiter);
    });
  }

  function send(obj) {
    ws.send(JSON.stringify(obj));
  }

  function close() {
    return new Promise((resolve) => {
      if (ws.readyState === WebSocket.CLOSED) return resolve();
      ws.once('close', resolve);
      ws.close();
    });
  }

  return { ws, opened, next, send, close };
}

/** Подключается и входит в канал, возвращает клиента и welcome. */
async function join(srv, nickname, channel) {
  const client = connect(srv);
  await client.opened;
  client.send({ type: 'join', nickname, channel });
  const welcome = await client.next((m) => m.type === 'welcome');
  return { client, welcome };
}

test('join: welcome с peerId, ником, каналом и историей', async () => {
  const srv = await startServer();
  try {
    const { client, welcome } = await join(srv, '  Алиса  ', 'mesh');
    assert.equal(welcome.nickname, 'Алиса');
    assert.equal(welcome.channel, 'mesh');
    assert.equal(typeof welcome.peerId, 'string');
    assert.ok(welcome.peerId.length > 0);
    assert.ok(Array.isArray(welcome.history));
    await client.close();
  } finally {
    await srv.close();
  }
});

test('join: geohash приводится к lower-case', async () => {
  const srv = await startServer();
  try {
    const { client, welcome } = await join(srv, 'Боб', 'U4PRUYD');
    assert.equal(welcome.channel, 'u4pruyd');
    await client.close();
  } finally {
    await srv.close();
  }
});

test('join: невалидный geohash и пустой ник отклоняются', async () => {
  const srv = await startServer();
  try {
    const a = connect(srv);
    await a.opened;
    a.send({ type: 'join', nickname: 'Кто-то', channel: 'not-a-geohash!' });
    const errA = await a.next((m) => m.type === 'error');
    assert.equal(errA.code, 'bad_request');
    assert.equal(errA.reason, 'invalid_channel');
    await a.close();

    const b = connect(srv);
    await b.opened;
    b.send({ type: 'join', nickname: '   ', channel: 'mesh' });
    const errB = await b.next((m) => m.type === 'error');
    assert.equal(errB.code, 'bad_request');
    assert.equal(errB.reason, 'invalid_nickname');
    await b.close();
  } finally {
    await srv.close();
  }
});

test('message: доставка всем в канале и изоляция каналов', async () => {
  const srv = await startServer();
  try {
    const { client: alice } = await join(srv, 'Алиса', 'mesh');
    const { client: bob } = await join(srv, 'Боб', 'mesh');
    const { client: carol } = await join(srv, 'Кэрол', 'u4pruy');

    alice.send({ type: 'message', text: 'привет mesh' });

    const toAlice = await alice.next((m) => m.type === 'message');
    const toBob = await bob.next((m) => m.type === 'message');
    assert.equal(toAlice.text, 'привет mesh');
    assert.equal(toBob.text, 'привет mesh');
    assert.equal(toBob.nickname, 'Алиса');
    assert.equal(toBob.channel, 'mesh');

    // Кэрол в другом канале — сообщения не получает.
    await assert.rejects(carol.next((m) => m.type === 'message', 300), /timeout/);

    await alice.close();
    await bob.close();
    await carol.close();
  } finally {
    await srv.close();
  }
});

test('message: история отдаётся новому участнику канала', async () => {
  const srv = await startServer();
  try {
    const { client: alice } = await join(srv, 'Алиса', 'mesh');
    alice.send({ type: 'message', text: 'первое' });
    await alice.next((m) => m.type === 'message');

    const { client: bob, welcome } = await join(srv, 'Боб', 'mesh');
    assert.equal(welcome.history.length, 1);
    assert.equal(welcome.history[0].text, 'первое');

    await alice.close();
    await bob.close();
  } finally {
    await srv.close();
  }
});

test('dm: доставка получателю и подтверждение отправителю', async () => {
  const srv = await startServer();
  try {
    const { client: alice } = await join(srv, 'Алиса', 'mesh');
    const { client: bob, welcome: bobWelcome } = await join(srv, 'Боб', 'mesh');

    alice.send({ type: 'dm', to: bobWelcome.peerId, text: 'секрет' });

    const toBob = await bob.next((m) => m.type === 'dm');
    assert.equal(toBob.text, 'секрет');
    assert.equal(toBob.fromNickname, 'Алиса');

    const toAlice = await alice.next((m) => m.type === 'dm');
    assert.equal(toAlice.self, true);
    assert.equal(toAlice.text, 'секрет');
    assert.equal(toAlice.id, toBob.id);

    await alice.close();
    await bob.close();
  } finally {
    await srv.close();
  }
});

test('dm: офлайн-получатель даёт peer_offline', async () => {
  const srv = await startServer();
  try {
    const { client: alice } = await join(srv, 'Алиса', 'mesh');
    alice.send({ type: 'dm', to: 'nonexistent-peer', text: 'ау' });
    const err = await alice.next((m) => m.type === 'error');
    assert.equal(err.code, 'peer_offline');
    await alice.close();
  } finally {
    await srv.close();
  }
});

test('presence: список участников канала', async () => {
  const srv = await startServer();
  try {
    const { client: alice } = await join(srv, 'Алиса', 'mesh');
    const { client: bob } = await join(srv, 'Боб', 'mesh');

    const presence = await alice.next((m) => m.type === 'presence' && m.peers.length === 2);
    const nicknames = presence.peers.map((p) => p.nickname).sort();
    assert.deepEqual(nicknames, ['Алиса', 'Боб']);

    await alice.close();
    await bob.close();
  } finally {
    await srv.close();
  }
});

test('ошибки: битый JSON и неизвестный тип → bad_request', async () => {
  const srv = await startServer();
  try {
    const client = connect(srv);
    await client.opened;

    client.ws.send('{не json');
    const err1 = await client.next((m) => m.type === 'error');
    assert.equal(err1.code, 'bad_request');

    client.send({ type: 'unknown-type' });
    const err2 = await client.next((m) => m.type === 'error');
    assert.equal(err2.code, 'bad_request');

    await client.close();
  } finally {
    await srv.close();
  }
});

test('rate limit: больше 10 событий за 5 секунд → rate_limited', async () => {
  const srv = await startServer();
  try {
    const { client } = await join(srv, 'Спамер', 'mesh');
    for (let i = 0; i < 10; i += 1) {
      client.send({ type: 'message', text: `msg ${i}` });
    }
    const err = await client.next((m) => m.type === 'error');
    assert.equal(err.code, 'rate_limited');
    await client.close();
  } finally {
    await srv.close();
  }
});

test('http: отдаёт index.html и healthz', async () => {
  const srv = await startServer();
  try {
    const indexRes = await fetch(`http://127.0.0.1:${srv.port}/`);
    assert.equal(indexRes.status, 200);
    assert.match(indexRes.headers.get('content-type') || '', /text\/html/);
    const html = await indexRes.text();
    assert.match(html, /ConexyChat/);

    const healthRes = await fetch(`http://127.0.0.1:${srv.port}/healthz`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.ok, true);
  } finally {
    await srv.close();
  }
});

test('http: path traversal и отсутствующий файл', async () => {
  const srv = await startServer();
  try {
    const traversal = await fetch(`http://127.0.0.1:${srv.port}/../package.json`);
    assert.ok([403, 404].includes(traversal.status), `unexpected ${traversal.status}`);

    const missing = await fetch(`http://127.0.0.1:${srv.port}/no-such-file.js`);
    assert.equal(missing.status, 404);
  } finally {
    await srv.close();
  }
});
