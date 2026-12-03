/**
 * Интеграционный тест личных сообщений (DM) на реальном сервере.
 *
 * Проверяем контракт, на который опирается клиент (public/app.js, handleDm):
 *  - получателю приходит {type:'dm', from, fromNickname, text, ts} — без self;
 *  - отправителю приходит эхо {type:'dm', self:true, to, text, ts}, где to —
 *    peerId СОБЕСЕДНИКА (именно по этому полю клиент кладёт сообщение в тред
 *    собеседника, а не в свой собственный).
 *
 * Сервер поднимается на свободном порту (port 0), сокеты и сервер закрываются
 * в finally. Запуск: node --test tests/*.test.js
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { WebSocket } from 'ws';

import { createServer } from '../server/index.js';

const silentLogger = { log() {}, error() {} };
const TIMEOUT_MS = 3000;

/** Поднимает сервер на свободном порту. */
function startServer() {
  return createServer({ port: 0, host: '127.0.0.1', logger: silentLogger });
}

/**
 * WS-клиент с очередью входящих сообщений и ожиданием по предикату.
 * Все ожидания ограничены таймаутом, чтобы тест не завис.
 */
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
    const index = waiters.findIndex((w) => w.predicate(msg));
    if (index >= 0) {
      const [waiter] = waiters.splice(index, 1);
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

  /** Ждёт первое подходящее сообщение (или уже пришедшее ранее). */
  function next(predicate = () => true, timeoutMs = TIMEOUT_MS) {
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
      // Страховка: не ждём вечно, если close-кадр потерялся.
      setTimeout(() => {
        try {
          ws.terminate();
        } catch {
          /* ignore */
        }
        resolve();
      }, 1000).unref?.();
    });
  }

  return { ws, opened, next, send, close };
}

/** Подключается, входит в канал и возвращает клиента вместе с welcome. */
async function join(srv, nickname, channel = 'mesh') {
  const client = connect(srv);
  await client.opened;
  client.send({ type: 'join', nickname, channel });
  const welcome = await client.next((m) => m.type === 'welcome');
  return { client, welcome };
}

test('dm: получатель видит from, отправитель — self-эхо с to = peerId собеседника', async () => {
  const srv = await startServer();
  const clients = [];
  try {
    const { client: alice, welcome: aliceWelcome } = await join(srv, 'Алиса', 'mesh');
    clients.push(alice);
    const { client: bob, welcome: bobWelcome } = await join(srv, 'Боб', 'mesh');
    clients.push(bob);

    const peerIdA = aliceWelcome.peerId;
    const peerIdB = bobWelcome.peerId;
    assert.equal(typeof peerIdA, 'string');
    assert.equal(typeof peerIdB, 'string');
    assert.notEqual(peerIdA, peerIdB);

    alice.send({ type: 'dm', to: peerIdB, text: 'привет' });

    // --- получатель B ---
    const toBob = await bob.next((m) => m.type === 'dm');
    assert.equal(toBob.text, 'привет');
    assert.equal(toBob.from, peerIdA, 'B должен видеть отправителя в поле from');
    assert.equal(toBob.fromNickname, 'Алиса');
    assert.equal(toBob.self, undefined, 'у получателя не должно быть флага self');
    assert.equal(typeof toBob.id, 'string');
    assert.equal(typeof toBob.ts, 'number');

    // --- отправитель A: self-эхо ---
    const toAlice = await alice.next((m) => m.type === 'dm');
    assert.equal(toAlice.self, true, 'эхо отправителю помечено self:true');
    assert.equal(toAlice.text, 'привет');
    assert.ok(
      Object.prototype.hasOwnProperty.call(toAlice, 'to'),
      'в self-эхе обязательно есть поле to — на него опирается клиент',
    );
    assert.equal(toAlice.to, peerIdB, 'to в self-эхе — peerId собеседника, а не свой');
    assert.notEqual(toAlice.to, peerIdA, 'to не должен быть собственным peerId отправителя');
    assert.equal(toAlice.from, undefined, 'в self-эхе нет поля from');
    assert.equal(toAlice.id, toBob.id, 'id сообщения одинаков у обеих сторон');
    assert.equal(toAlice.ts, toBob.ts, 'ts сообщения одинаков у обеих сторон');

    // Ничего лишнего: у A не появилось второго dm-сообщения.
    await assert.rejects(alice.next((m) => m.type === 'dm', 300), /timeout/);
  } finally {
    for (const client of clients) {
      await client.close().catch(() => {});
    }
    await srv.close();
  }
});

test('dm: self-эхо не путает треды при двух собеседниках', async () => {
  const srv = await startServer();
  const clients = [];
  try {
    const { client: alice, welcome: aliceWelcome } = await join(srv, 'Алиса', 'mesh');
    clients.push(alice);
    const { client: bob, welcome: bobWelcome } = await join(srv, 'Боб', 'mesh');
    clients.push(bob);
    const { client: carol, welcome: carolWelcome } = await join(srv, 'Кэрол', 'mesh');
    clients.push(carol);

    alice.send({ type: 'dm', to: bobWelcome.peerId, text: 'бобу' });
    alice.send({ type: 'dm', to: carolWelcome.peerId, text: 'кэрол' });

    const echo1 = await alice.next((m) => m.type === 'dm' && m.text === 'бобу');
    const echo2 = await alice.next((m) => m.type === 'dm' && m.text === 'кэрол');

    assert.equal(echo1.self, true);
    assert.equal(echo1.to, bobWelcome.peerId);
    assert.equal(echo2.self, true);
    assert.equal(echo2.to, carolWelcome.peerId);
    assert.notEqual(echo1.to, echo2.to, 'разные собеседники — разные треды');
    assert.notEqual(echo1.to, aliceWelcome.peerId);

    // Получатели получили каждый своё.
    const toBob = await bob.next((m) => m.type === 'dm');
    assert.equal(toBob.text, 'бобу');
    assert.equal(toBob.from, aliceWelcome.peerId);
    const toCarol = await carol.next((m) => m.type === 'dm');
    assert.equal(toCarol.text, 'кэрол');
    assert.equal(toCarol.from, aliceWelcome.peerId);
  } finally {
    for (const client of clients) {
      await client.close().catch(() => {});
    }
    await srv.close();
  }
});
