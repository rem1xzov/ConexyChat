// Проверка DM на живом сервере: A пишет B, смотрим, что получил каждый.
// Запуск: node tools/check-dm.js  (сервер должен слушать localhost:8080)
import { WebSocket } from 'ws';

const URL = process.env.WS_URL || 'ws://localhost:8080/ws';
const a = new WebSocket(URL);
const b = new WebSocket(URL);
const log = [];
let idB = null;
let sent = false;

function join(ws, nickname) {
  ws.on('open', () => ws.send(JSON.stringify({ type: 'join', nickname, channel: 'mesh' })));
}

join(a, 'rem1x');
join(b, 'conexy');

b.on('message', (raw) => {
  const m = JSON.parse(raw);
  if (m.type === 'welcome') idB = m.peerId;
  if (m.type === 'dm') log.push('B (получатель) получил: ' + JSON.stringify(m));
});

a.on('message', (raw) => {
  const m = JSON.parse(raw);
  if (m.type === 'presence' && idB && !sent) {
    // presence приходит и до того, как B успел войти в канал — ждём, пока он
    // появится в списке, иначе сервер ответит peer_offline.
    const online = (m.peers || []).some((p) => p.peerId === idB);
    if (!online) return;
    sent = true;
    a.send(JSON.stringify({ type: 'dm', to: idB, text: 'привет' }));
  }
  if (m.type === 'dm') log.push('A (отправитель) получил: ' + JSON.stringify(m));
});

setTimeout(() => {
  console.log(log.join('\n') || 'нет DM-сообщений');
  process.exit(0);
}, 1500);
