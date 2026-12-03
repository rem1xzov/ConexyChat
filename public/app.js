/* ConexyChat — веб-клиент.
 * Чистый JS, без сборщиков и внешних зависимостей.
 * Транспорт: WebSocket ws(s)://<host>/ws, JSON-сообщения.
 *
 * Клиент → сервер: {type:'join', nickname, channel} | {type:'message', text}
 *                  {type:'dm', to, text} | {type:'typing'}
 * Сервер → клиент: {type:'welcome', peerId, nickname, channel, history[]}
 *                  {type:'message', id, channel, peerId, nickname, text, ts}
 *                  {type:'dm', id, from, fromNickname, text, ts, self?}
 *                  {type:'presence', peers:[{peerId, nickname}]}
 *                  {type:'typing', peerId, nickname}
 *                  {type:'error', code, message?}
 */
(function () {
  'use strict';

  /* ==================== константы ==================== */

  var STORAGE_KEY = 'conexychat.v1';
  var NICK_MIN = 1;
  var NICK_MAX = 24;
  var MESH = 'mesh';
  var GEOHASH_RE = /^[0-9bcdefghjkmnpqrstuvwxyz]{1,12}$/;
  var BASE32 = '0123456789bcdefghjkmnpqrstuvwxyz';
  var PRECISION_LABELS = {
    2: 'region',
    4: 'province',
    5: 'city',
    6: 'neighborhood',
    7: 'block',
    8: 'building'
  };
  var PRECISION_HINTS = {
    2: '2 — region, тысячи км',
    4: '4 — province, ~40 км',
    5: '5 — city, ~5 км',
    6: '6 — neighborhood, ~1.2 км',
    7: '7 — block, ~150 м',
    8: '8 — building, ~38 м'
  };
  var RECONNECT_MIN = 800;
  var RECONNECT_MAX = 15000;
  var TYPING_SEND_EVERY = 2500;
  var TYPING_SHOW_FOR = 4000;
  var MAX_MESSAGES = 500;

  var ERROR_TEXT = {
    rate_limited: 'Слишком часто. Подождите пару секунд.',
    peer_offline: 'Собеседник не в сети.',
    bad_request: 'Сервер не принял запрос.',
    nickname_taken: 'Этот ник уже занят в канале.',
    invalid_nickname: 'Ник не подошёл: 1–24 символа.',
    invalid_channel: 'Неверный канал.',
    too_long: 'Сообщение слишком длинное.'
  };

  /* ==================== состояние ==================== */

  var state = {
    nickname: '',
    channel: MESH,
    channels: [MESH],
    precision: 6,
    peerId: null,
    peers: [],
    messages: [],          // сообщения текущего канала
    dm: null,              // { peerId, nickname, messages: [] } — открытый личный чат
    dmThreads: {},         // peerId -> { peerId, nickname, messages: [] }
    unread: {},            // peerId -> число непрочитанных
    connected: false,
    joined: false,
    typingPeers: {},       // peerId -> { nickname, until }
    lastTypingSent: 0
  };

  var socket = null;
  var reconnectAttempt = 0;
  var reconnectTimer = null;
  var manualClose = false;
  var typingRenderTimer = null;

  /* ==================== DOM ==================== */

  function $(id) { return document.getElementById(id); }

  var el = {
    loginScreen: $('login-screen'),
    appScreen: $('app-screen'),
    loginForm: $('login-form'),
    nickname: $('nickname'),
    nicknameCount: $('nickname-count'),
    loginError: $('login-error'),
    loginSubmit: $('login-submit'),
    pickMesh: $('pick-mesh'),
    pickGeo: $('pick-geo'),
    geoPanel: $('geo-panel'),
    geohash: $('geohash'),
    geoLocate: $('geo-locate'),
    geoStatus: $('geo-status'),
    precision: $('precision'),
    precisionHint: $('precision-hint'),

    sidebar: $('sidebar'),
    sidebarToggle: $('sidebar-toggle'),
    sidebarScrim: $('sidebar-scrim'),
    roomTitle: $('room-title'),
    roomSub: $('room-sub'),
    connStatus: $('conn-status'),
    connText: $('conn-text'),
    leaveBtn: $('leave-btn'),
    channelList: $('channel-list'),
    addChannelBtn: $('add-channel-btn'),
    addChannelForm: $('add-channel-form'),
    addChannelInput: $('add-channel-input'),
    peerList: $('peer-list'),
    peerCount: $('peer-count'),
    peerEmpty: $('peer-empty'),
    selfNick: $('self-nick'),
    dmBanner: $('dm-banner'),
    dmBannerText: $('dm-banner-text'),
    dmClose: $('dm-close'),
    messages: $('messages'),
    messagesEmpty: $('messages-empty'),
    composer: $('composer'),
    composerInput: $('composer-input'),
    composerSend: $('composer-send'),
    typingLine: $('typing-line'),
    toasts: $('toasts')
  };

  /* ==================== утилиты ==================== */

  function normalizeNickname(value) {
    return String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
  }

  function normalizeGeohash(value) {
    return String(value == null ? '' : value).trim().toLowerCase();
  }

  function isValidGeohash(value) {
    return GEOHASH_RE.test(normalizeGeohash(value));
  }

  function channelLabel(channel) {
    return channel === MESH ? MESH : channel;
  }

  function channelSubtitle(channel) {
    if (channel === MESH) return 'локальный канал';
    var level = PRECISION_LABELS[channel.length];
    return level ? 'geohash · ' + level : 'geohash · ' + channel.length + ' симв.';
  }

  function formatTime(ts) {
    var d = new Date(typeof ts === 'number' && isFinite(ts) ? ts : Date.now());
    if (isNaN(d.getTime())) d = new Date();
    var hh = String(d.getHours()).padStart(2, '0');
    var mm = String(d.getMinutes()).padStart(2, '0');
    return hh + ':' + mm;
  }

  function uid() {
    return 'm' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  }

  function loadPrefs() {
    try {
      var raw = window.localStorage.getItem(STORAGE_KEY);
      if (!raw) return;
      var data = JSON.parse(raw);
      if (!data || typeof data !== 'object') return;
      if (typeof data.nickname === 'string') {
        state.nickname = normalizeNickname(data.nickname).slice(0, NICK_MAX);
      }
      if (typeof data.channel === 'string') {
        var ch = data.channel === MESH ? MESH : normalizeGeohash(data.channel);
        if (ch === MESH || isValidGeohash(ch)) state.channel = ch;
      }
      if (Array.isArray(data.channels)) {
        var list = [MESH];
        data.channels.forEach(function (c) {
          if (typeof c !== 'string') return;
          var v = c === MESH ? MESH : normalizeGeohash(c);
          if ((v === MESH || isValidGeohash(v)) && list.indexOf(v) === -1) list.push(v);
        });
        state.channels = list;
      }
      if (state.channels.indexOf(state.channel) === -1) state.channels.push(state.channel);
      var p = parseInt(data.precision, 10);
      if (PRECISION_LABELS[p]) state.precision = p;
    } catch (err) {
      /* localStorage может быть недоступен — работаем без сохранения */
    }
  }

  function savePrefs() {
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify({
        nickname: state.nickname,
        channel: state.channel,
        channels: state.channels,
        precision: state.precision
      }));
    } catch (err) {
      /* приватный режим и т.п. — молча продолжаем */
    }
  }

  /* ==================== geohash ==================== */

  /**
   * Кодирует координаты в geohash (base32 '0123456789bcdefghjkmnpqrstuvwxyz').
   * @param {number} latitude  -90..90
   * @param {number} longitude -180..180
   * @param {number} precision длина результата (1..12)
   * @returns {string}
   */
  function encodeGeohash(latitude, longitude, precision) {
    var len = Math.floor(Number(precision));
    if (!isFinite(len) || len <= 0) return '';
    if (len > 12) len = 12;

    var lat = Number(latitude);
    var lon = Number(longitude);
    if (!isFinite(lat) || !isFinite(lon)) return '';
    lat = Math.max(-90, Math.min(90, lat));
    lon = Math.max(-180, Math.min(180, lon));

    var latMin = -90;
    var latMax = 90;
    var lonMin = -180;
    var lonMax = 180;
    var isEven = true;
    var bit = 0;
    var ch = 0;
    var out = '';

    while (out.length < len) {
      if (isEven) {
        var lonMid = (lonMin + lonMax) / 2;
        if (lon >= lonMid) {
          ch |= (1 << (4 - bit));
          lonMin = lonMid;
        } else {
          lonMax = lonMid;
        }
      } else {
        var latMid = (latMin + latMax) / 2;
        if (lat >= latMid) {
          ch |= (1 << (4 - bit));
          latMin = latMid;
        } else {
          latMax = latMid;
        }
      }
      isEven = !isEven;
      if (bit < 4) {
        bit += 1;
      } else {
        out += BASE32.charAt(ch);
        bit = 0;
        ch = 0;
      }
    }
    return out;
  }

  /* ==================== тосты ==================== */

  function toast(text, kind) {
    if (!text) return;
    var node = document.createElement('div');
    node.className = 'toast toast--' + (kind || 'info');
    node.textContent = text;
    el.toasts.appendChild(node);
    window.setTimeout(function () {
      node.classList.add('is-leaving');
      window.setTimeout(function () {
        if (node.parentNode) node.parentNode.removeChild(node);
      }, 220);
    }, 3600);
  }

  function errorText(code, message) {
    if (ERROR_TEXT[code]) return ERROR_TEXT[code];
    if (message) return String(message);
    return 'Ошибка: ' + String(code || 'unknown');
  }

  /* ==================== экран входа ==================== */

  function setLoginError(text) {
    if (!text) {
      el.loginError.hidden = true;
      el.loginError.textContent = '';
      return;
    }
    el.loginError.textContent = text;
    el.loginError.hidden = false;
  }

  function setGeoStatus(text, kind) {
    el.geoStatus.textContent = text || '';
    el.geoStatus.classList.toggle('is-error', kind === 'error');
    el.geoStatus.classList.toggle('is-ok', kind === 'ok');
  }

  function selectChannelMode(mode) {
    var isGeo = mode === 'geo';
    el.pickMesh.setAttribute('aria-pressed', String(!isGeo));
    el.pickGeo.setAttribute('aria-pressed', String(isGeo));
    el.geoPanel.hidden = !isGeo;
    if (isGeo) {
      el.geohash.focus();
    } else {
      setGeoStatus('');
    }
  }

  function currentLoginMode() {
    return el.pickGeo.getAttribute('aria-pressed') === 'true' ? 'geo' : 'mesh';
  }

  function updateNicknameCount() {
    el.nicknameCount.textContent = el.nickname.value.length + '/' + NICK_MAX;
  }

  function updatePrecisionHint() {
    var p = parseInt(el.precision.value, 10);
    el.precisionHint.textContent = PRECISION_HINTS[p] || '';
  }

  function locateMe() {
    if (!navigator.geolocation) {
      setGeoStatus('Браузер не поддерживает геолокацию. Введите geohash вручную.', 'error');
      return;
    }
    var precision = parseInt(el.precision.value, 10) || 6;
    el.geoLocate.disabled = true;
    setGeoStatus('Запрашиваю местоположение…');

    navigator.geolocation.getCurrentPosition(function (pos) {
      el.geoLocate.disabled = false;
      var hash = encodeGeohash(pos.coords.latitude, pos.coords.longitude, precision);
      if (!hash) {
        setGeoStatus('Не удалось вычислить geohash.', 'error');
        return;
      }
      el.geohash.value = hash;
      setGeoStatus('Готово: ' + hash + ' (' + (PRECISION_LABELS[precision] || precision) + ')', 'ok');
    }, function (err) {
      el.geoLocate.disabled = false;
      var reason = 'Не удалось получить координаты.';
      if (err && err.code === 1) reason = 'Доступ к геолокации запрещён. Введите geohash вручную.';
      else if (err && err.code === 2) reason = 'Местоположение недоступно. Введите geohash вручную.';
      else if (err && err.code === 3) reason = 'Истекло время ожидания геолокации.';
      setGeoStatus(reason, 'error');
    }, { enableHighAccuracy: false, timeout: 10000, maximumAge: 60000 });
  }

  function handleLoginSubmit(event) {
    event.preventDefault();
    setLoginError('');

    var nickname = normalizeNickname(el.nickname.value);
    if (nickname.length < NICK_MIN || nickname.length > NICK_MAX) {
      setLoginError('Ник должен быть от 1 до 24 символов.');
      el.nickname.focus();
      return;
    }

    var channel = MESH;
    if (currentLoginMode() === 'geo') {
      var hash = normalizeGeohash(el.geohash.value);
      if (!isValidGeohash(hash)) {
        setLoginError('Geohash: 1–12 символов из набора 0-9, b-z (без a, i, l, o).');
        el.geohash.focus();
        return;
      }
      channel = hash;
    }

    state.nickname = nickname;
    state.channel = channel;
    if (state.channels.indexOf(channel) === -1) state.channels.push(channel);
    savePrefs();
    enterApp();
  }

  /* ==================== переходы между экранами ==================== */

  function enterApp() {
    el.loginScreen.hidden = true;
    el.appScreen.hidden = false;
    el.selfNick.textContent = state.nickname;
    state.messages = [];
    state.dm = null;
    state.dmThreads = {};
    state.unread = {};
    state.peers = [];
    state.typingPeers = {};
    renderChannels();
    renderPeers();
    renderRoomHeader();
    renderMessages();
    renderTyping();
    connect();
    el.composerInput.focus();
  }

  function leaveApp() {
    manualClose = true;
    closeSocket();
    state.joined = false;
    state.connected = false;
    state.peerId = null;
    state.dm = null;
    state.dmThreads = {};
    state.unread = {};
    state.messages = [];
    state.peers = [];
    state.typingPeers = {};
    el.appScreen.hidden = true;
    el.loginScreen.hidden = false;
    el.nickname.value = state.nickname;
    updateNicknameCount();
    if (state.channel !== MESH) {
      selectChannelMode('geo');
      el.geohash.value = state.channel;
    } else {
      selectChannelMode('mesh');
    }
    setLoginError('');
    el.nickname.focus();
  }

  /* ==================== WebSocket ==================== */

  function wsUrl() {
    var proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    return proto + '//' + window.location.host + '/ws';
  }

  function setConnection(status, detail) {
    el.connStatus.className = 'conn conn--' + status;
    var text = status === 'online' ? 'online' : status === 'connecting' ? 'connecting' : 'offline';
    el.connText.textContent = detail ? text + ' · ' + detail : text;
    el.connStatus.title = detail ? text + ' — ' + detail : text;
  }

  function connect() {
    if (socket && (socket.readyState === 0 || socket.readyState === 1)) return;
    manualClose = false;
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
    setConnection('connecting', reconnectAttempt > 0 ? 'попытка ' + (reconnectAttempt + 1) : '');

    var ws;
    try {
      ws = new WebSocket(wsUrl());
    } catch (err) {
      scheduleReconnect();
      return;
    }
    socket = ws;

    ws.onopen = function () {
      if (socket !== ws) return;
      reconnectAttempt = 0;
      state.connected = true;
      setConnection('online');
      send({ type: 'join', nickname: state.nickname, channel: state.channel });
    };

    ws.onmessage = function (event) {
      if (socket !== ws) return;
      var data;
      try {
        data = JSON.parse(event.data);
      } catch (err) {
        return;
      }
      if (!data || typeof data !== 'object') return;
      handleServerMessage(data);
    };

    ws.onerror = function () {
      /* onclose придёт следом и запустит reconnect */
    };

    ws.onclose = function () {
      if (socket !== ws) return;
      socket = null;
      state.connected = false;
      state.joined = false;
      state.peerId = null;
      state.peers = [];
      state.typingPeers = {};
      renderPeers();
      renderTyping();
      if (manualClose) {
        setConnection('offline');
        return;
      }
      scheduleReconnect();
    };
  }

  function scheduleReconnect() {
    if (manualClose) return;
    var delay = Math.min(RECONNECT_MAX, RECONNECT_MIN * Math.pow(2, reconnectAttempt));
    delay = Math.round(delay * (0.85 + Math.random() * 0.3));
    reconnectAttempt += 1;
    setConnection('offline', 'переподключение через ' + Math.round(delay / 1000) + ' с');
    clearTimeout(reconnectTimer);
    reconnectTimer = window.setTimeout(function () {
      reconnectTimer = null;
      connect();
    }, delay);
  }

  function closeSocket() {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
    if (socket) {
      var ws = socket;
      socket = null;
      try {
        ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null;
        ws.close();
      } catch (err) {
        /* уже закрыт */
      }
    }
  }

  function send(payload) {
    if (!socket || socket.readyState !== 1) return false;
    try {
      socket.send(JSON.stringify(payload));
      return true;
    } catch (err) {
      return false;
    }
  }

  function handleServerMessage(msg) {
    switch (msg.type) {
      case 'welcome':
        handleWelcome(msg);
        break;
      case 'message':
        handleMessage(msg);
        break;
      case 'dm':
        handleDm(msg);
        break;
      case 'presence':
        handlePresence(msg);
        break;
      case 'typing':
        handleTyping(msg);
        break;
      case 'error':
        handleError(msg);
        break;
      default:
        break;
    }
  }

  function handleWelcome(msg) {
    state.joined = true;
    state.peerId = typeof msg.peerId === 'string' ? msg.peerId : null;
    if (typeof msg.nickname === 'string' && normalizeNickname(msg.nickname)) {
      state.nickname = normalizeNickname(msg.nickname).slice(0, NICK_MAX);
      el.selfNick.textContent = state.nickname;
      savePrefs();
    }
    if (typeof msg.channel === 'string' && msg.channel) {
      var ch = msg.channel === MESH ? MESH : normalizeGeohash(msg.channel);
      if (ch === MESH || isValidGeohash(ch)) {
        state.channel = ch;
        if (state.channels.indexOf(ch) === -1) state.channels.push(ch);
        savePrefs();
      }
    }
    state.messages = [];
    if (Array.isArray(msg.history)) {
      msg.history.forEach(function (item) {
        if (!item || typeof item !== 'object') return;
        state.messages.push({
          id: item.id != null ? String(item.id) : uid(),
          peerId: item.peerId != null ? String(item.peerId) : '',
          nickname: normalizeNickname(item.nickname) || 'аноним',
          text: String(item.text == null ? '' : item.text),
          ts: Number(item.ts) || Date.now()
        });
      });
    }
    renderChannels();
    renderRoomHeader();
    renderMessages();
    setConnection('online');
  }

  function handleMessage(msg) {
    var channel = typeof msg.channel === 'string' ? msg.channel : state.channel;
    var entry = {
      id: msg.id != null ? String(msg.id) : uid(),
      peerId: msg.peerId != null ? String(msg.peerId) : '',
      nickname: normalizeNickname(msg.nickname) || 'аноним',
      text: String(msg.text == null ? '' : msg.text),
      ts: Number(msg.ts) || Date.now()
    };
    if (channel !== state.channel) return; // чужой канал — не показываем
    if (entry.peerId && state.typingPeers[entry.peerId]) {
      delete state.typingPeers[entry.peerId];
      renderTyping();
    }
    appendMessage(entry);
  }

  function handleDm(msg) {
    // Эхо своего DM сервер присылает как {type:'dm', to, text, ts, self:true}:
    // собеседник лежит в msg.to, а не в state.peerId (это наш собственный id).
    var peerId = msg.self
      ? String(msg.to == null ? '' : msg.to).trim()
      : String(msg.from == null ? '' : msg.from).trim();
    if (!peerId) return;

    // Для своего сообщения ник собеседника берём из открытого диалога:
    // в presence его может ещё не быть.
    var nickname = msg.self
      ? (state.dm && state.dm.peerId === peerId ? state.dm.nickname : '')
      : (normalizeNickname(msg.fromNickname) || 'аноним');
    if (msg.self && !nickname) {
      var known = state.dmThreads[peerId];
      var online = state.peers.filter(function (p) { return p.peerId === peerId; })[0];
      nickname = (known && known.nickname) || (online && online.nickname) || 'аноним';
    }

    var thread = state.dmThreads[peerId];
    if (!thread) {
      thread = { peerId: peerId, nickname: nickname, messages: [] };
      state.dmThreads[peerId] = thread;
    } else if (nickname && nickname !== 'аноним') {
      thread.nickname = nickname;
    }

    var entry = {
      id: msg.id != null ? String(msg.id) : uid(),
      peerId: peerId,
      nickname: nickname,
      text: String(msg.text == null ? '' : msg.text),
      ts: Number(msg.ts) || Date.now(),
      self: !!msg.self
    };
    thread.messages.push(entry);
    if (thread.messages.length > MAX_MESSAGES) {
      thread.messages.splice(0, thread.messages.length - MAX_MESSAGES);
    }

    if (state.dm && state.dm.peerId === peerId) {
      state.dm = thread;
      renderRoomHeader(); // ник треда мог уточниться из presence
      renderMessages();
    } else if (!msg.self) {
      state.unread[peerId] = (state.unread[peerId] || 0) + 1;
      renderPeers();
      toast('Личное сообщение от ' + nickname, 'info');
    }
  }

  function handlePresence(msg) {
    var peers = Array.isArray(msg.peers) ? msg.peers : [];
    var seen = {};
    state.peers = peers
      .filter(function (p) { return p && typeof p === 'object' && p.peerId != null; })
      .map(function (p) {
        return {
          peerId: String(p.peerId),
          nickname: normalizeNickname(p.nickname) || 'аноним'
        };
      })
      .filter(function (p) {
        if (p.peerId === state.peerId) return false;
        if (seen[p.peerId]) return false;
        seen[p.peerId] = true;
        return true;
      })
      .sort(function (a, b) {
        return a.nickname.localeCompare(b.nickname, 'ru', { sensitivity: 'base' });
      });
    renderPeers();
  }

  function handleTyping(msg) {
    var peerId = msg.peerId != null ? String(msg.peerId) : '';
    if (!peerId || peerId === state.peerId) return;
    state.typingPeers[peerId] = {
      nickname: normalizeNickname(msg.nickname) || 'кто-то',
      until: Date.now() + TYPING_SHOW_FOR
    };
    renderTyping();
  }

  function handleError(msg) {
    var code = msg && msg.code ? String(msg.code) : 'unknown';
    // Сервер отдаёт причину отказа join в поле reason при code === 'bad_request'.
    var reason = msg && msg.reason ? String(msg.reason) : '';
    var effective = reason || code;
    var kind = code === 'rate_limited' || code === 'peer_offline' ? 'warn' : 'error';
    toast(errorText(effective, msg && msg.message), kind);
    if (effective === 'invalid_nickname' || effective === 'nickname_taken' || effective === 'invalid_channel') {
      // сервер не пустил в канал — возвращаемся на экран входа
      leaveApp();
      setLoginError(errorText(effective, msg && msg.message));
    }
  }

  /* ==================== рендер: каналы и пиры ==================== */

  function renderChannels() {
    el.channelList.textContent = '';
    state.channels.forEach(function (channel) {
      var li = document.createElement('li');
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'item' + (channel === state.channel ? ' is-active' : '');
      btn.dataset.channel = channel;
      btn.title = channelSubtitle(channel);

      var label = document.createElement('span');
      label.className = 'item__label' + (channel === MESH ? '' : ' item__label--mono');
      label.textContent = channelLabel(channel);
      btn.appendChild(label);

      if (channel !== MESH) {
        var meta = document.createElement('span');
        meta.className = 'item__meta';
        meta.textContent = PRECISION_LABELS[channel.length] || '';
        btn.appendChild(meta);

        var remove = document.createElement('button');
        remove.type = 'button';
        remove.className = 'item__remove';
        remove.dataset.removeChannel = channel;
        remove.setAttribute('aria-label', 'Убрать канал ' + channel);
        remove.title = 'Убрать канал';
        remove.textContent = '×';
        btn.appendChild(remove);
      }

      li.appendChild(btn);
      el.channelList.appendChild(li);
    });
  }

  function renderPeers() {
    el.peerList.textContent = '';
    el.peerCount.textContent = String(state.peers.length);
    el.peerEmpty.hidden = state.peers.length > 0;

    state.peers.forEach(function (peer) {
      var li = document.createElement('li');
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'item' + (state.dm && state.dm.peerId === peer.peerId ? ' is-active' : '');
      btn.dataset.peerId = peer.peerId;
      btn.title = 'Личный чат с ' + peer.nickname;

      var dot = document.createElement('span');
      dot.className = 'item__dot';
      btn.appendChild(dot);

      var label = document.createElement('span');
      label.className = 'item__label';
      label.textContent = peer.nickname;
      btn.appendChild(label);

      var unread = state.unread[peer.peerId] || 0;
      if (unread > 0) {
        var badge = document.createElement('span');
        badge.className = 'badge';
        badge.textContent = String(unread);
        btn.appendChild(badge);
      }

      li.appendChild(btn);
      el.peerList.appendChild(li);
    });
  }

  function renderRoomHeader() {
    if (state.dm) {
      el.roomTitle.textContent = state.dm.nickname;
      el.roomSub.textContent = 'личный чат';
      el.dmBanner.hidden = false;
      el.dmBannerText.textContent = 'Личный чат с ' + state.dm.nickname;
      el.composerInput.placeholder = 'Личное сообщение…';
    } else {
      el.roomTitle.textContent = channelLabel(state.channel);
      el.roomSub.textContent = channelSubtitle(state.channel);
      el.dmBanner.hidden = true;
      el.composerInput.placeholder = 'Сообщение в ' + channelLabel(state.channel) + '…';
    }
  }

  /* ==================== рендер: сообщения ==================== */

  function currentMessages() {
    return state.dm ? state.dm.messages : state.messages;
  }

  function appendMessage(entry) {
    state.messages.push(entry);
    if (state.messages.length > MAX_MESSAGES) {
      state.messages.splice(0, state.messages.length - MAX_MESSAGES);
      renderMessages();
      return;
    }
    if (state.dm) return; // в открытом DM лента канала не видна
    var nearBottom = isNearBottom();
    el.messages.appendChild(buildMessageNode(entry, false));
    if (nearBottom) scrollToBottom();
  }

  function buildMessageNode(entry, isDm) {
    var row = document.createElement('article');
    row.className = 'msg';
    if (isDm) row.classList.add('msg--dm');
    if (entry.self || (entry.peerId && entry.peerId === state.peerId)) row.classList.add('msg--self');

    var head = document.createElement('div');
    head.className = 'msg__head';

    var nick = document.createElement('span');
    nick.className = 'msg__nick';
    // В личном чате подпись — автор сообщения. Для своего DM entry.nickname
    // хранит ник СОБЕСЕДНИКА (он нужен заголовку треда), поэтому своё
    // сообщение подписываем собственным ником. В общем канале — как раньше.
    var isOwn = entry.self === true || (!!entry.peerId && entry.peerId === state.peerId);
    nick.textContent = isDm && isOwn
      ? (state.nickname || entry.nickname)
      : entry.nickname; // textContent — экранирование гарантировано
    head.appendChild(nick);

    var time = document.createElement('time');
    time.className = 'msg__time';
    time.dateTime = new Date(entry.ts).toISOString();
    time.textContent = formatTime(entry.ts);
    head.appendChild(time);

    var text = document.createElement('div');
    text.className = 'msg__text';
    text.textContent = entry.text;

    row.appendChild(head);
    row.appendChild(text);
    return row;
  }

  function renderMessages() {
    var list = currentMessages();
    el.messages.textContent = '';
    if (!list.length) {
      var empty = document.createElement('p');
      empty.className = 'empty empty--center';
      empty.textContent = state.dm
        ? 'Личных сообщений пока нет. Напишите первым.'
        : 'Сообщений пока нет.';
      el.messages.appendChild(empty);
      return;
    }
    var frag = document.createDocumentFragment();
    list.forEach(function (entry) {
      frag.appendChild(buildMessageNode(entry, !!state.dm));
    });
    el.messages.appendChild(frag);
    scrollToBottom();
  }

  function isNearBottom() {
    var box = el.messages;
    return box.scrollHeight - box.scrollTop - box.clientHeight < 120;
  }

  function scrollToBottom() {
    el.messages.scrollTop = el.messages.scrollHeight;
  }

  function renderTyping() {
    var now = Date.now();
    var names = [];
    Object.keys(state.typingPeers).forEach(function (peerId) {
      var item = state.typingPeers[peerId];
      if (!item || item.until <= now) {
        delete state.typingPeers[peerId];
        return;
      }
      names.push(item.nickname);
    });
    if (!names.length) {
      el.typingLine.textContent = '';
    } else if (names.length === 1) {
      el.typingLine.textContent = names[0] + ' печатает…';
    } else if (names.length === 2) {
      el.typingLine.textContent = names[0] + ' и ' + names[1] + ' печатают…';
    } else {
      el.typingLine.textContent = names.length + ' человека печатают…';
    }
    clearTimeout(typingRenderTimer);
    if (names.length) {
      typingRenderTimer = window.setTimeout(renderTyping, 1000);
    }
  }

  /* ==================== действия ==================== */

  function switchChannel(channel) {
    if (!channel || channel === state.channel) {
      closeSidebar();
      return;
    }
    state.channel = channel;
    state.dm = null;
    state.messages = [];
    state.typingPeers = {};
    if (state.channels.indexOf(channel) === -1) state.channels.push(channel);
    savePrefs();
    renderChannels();
    renderRoomHeader();
    renderMessages();
    renderTyping();
    renderPeers();
    closeSidebar();
    if (state.connected) {
      send({ type: 'join', nickname: state.nickname, channel: channel });
    } else {
      connect();
    }
    el.composerInput.focus();
  }

  function addChannel(raw) {
    var hash = normalizeGeohash(raw);
    if (!isValidGeohash(hash)) {
      toast('Geohash: 1–12 символов из набора 0-9, b-z (без a, i, l, o).', 'error');
      return false;
    }
    if (state.channels.indexOf(hash) === -1) state.channels.push(hash);
    savePrefs();
    switchChannel(hash);
    return true;
  }

  function removeChannel(channel) {
    if (channel === MESH) return;
    state.channels = state.channels.filter(function (c) { return c !== channel; });
    if (state.channel === channel) {
      state.channel = MESH;
      state.dm = null;
      state.messages = [];
      renderRoomHeader();
      renderMessages();
      if (state.connected) send({ type: 'join', nickname: state.nickname, channel: MESH });
    }
    savePrefs();
    renderChannels();
  }

  function openDm(peerId) {
    var peer = state.peers.filter(function (p) { return p.peerId === peerId; })[0];
    var thread = state.dmThreads[peerId];
    if (!thread) {
      thread = { peerId: peerId, nickname: peer ? peer.nickname : 'аноним', messages: [] };
      state.dmThreads[peerId] = thread;
    } else if (peer) {
      thread.nickname = peer.nickname;
    }
    state.dm = thread;
    state.unread[peerId] = 0;
    renderPeers();
    renderRoomHeader();
    renderMessages();
    closeSidebar();
    el.composerInput.focus();
  }

  function closeDm() {
    if (!state.dm) return;
    state.dm = null;
    renderPeers();
    renderRoomHeader();
    renderMessages();
    el.composerInput.focus();
  }

  function handleComposerSubmit(event) {
    event.preventDefault();
    var text = el.composerInput.value.trim();
    if (!text) return;

    if (!state.connected) {
      toast('Нет соединения. Сообщение не отправлено.', 'warn');
      return;
    }

    var ok;
    if (state.dm) {
      ok = send({ type: 'dm', to: state.dm.peerId, text: text });
    } else {
      ok = send({ type: 'message', text: text });
    }
    if (!ok) {
      toast('Нет соединения. Сообщение не отправлено.', 'warn');
      return;
    }
    el.composerInput.value = '';
    state.lastTypingSent = 0;
  }

  function handleComposerInput() {
    if (!state.connected) return;
    var now = Date.now();
    if (now - state.lastTypingSent < TYPING_SEND_EVERY) return;
    state.lastTypingSent = now;
    send({ type: 'typing' });
  }

  /* ==================== сайдбар (мобильный) ==================== */

  function openSidebar() {
    el.sidebar.classList.add('is-open');
    el.sidebarScrim.hidden = false;
    el.sidebarToggle.setAttribute('aria-expanded', 'true');
  }

  function closeSidebar() {
    el.sidebar.classList.remove('is-open');
    el.sidebarScrim.hidden = true;
    el.sidebarToggle.setAttribute('aria-expanded', 'false');
  }

  function toggleSidebar() {
    if (el.sidebar.classList.contains('is-open')) closeSidebar();
    else openSidebar();
  }

  /* ==================== события ==================== */

  function bindEvents() {
    el.loginForm.addEventListener('submit', handleLoginSubmit);
    el.nickname.addEventListener('input', updateNicknameCount);
    el.pickMesh.addEventListener('click', function () { selectChannelMode('mesh'); });
    el.pickGeo.addEventListener('click', function () { selectChannelMode('geo'); });
    el.geoLocate.addEventListener('click', locateMe);
    el.precision.addEventListener('change', function () {
      state.precision = parseInt(el.precision.value, 10) || 6;
      updatePrecisionHint();
      savePrefs();
    });
    el.geohash.addEventListener('input', function () {
      var clean = el.geohash.value.toLowerCase().replace(/[^0-9bcdefghjkmnpqrstuvwxyz]/g, '');
      if (clean !== el.geohash.value) el.geohash.value = clean;
    });

    el.leaveBtn.addEventListener('click', leaveApp);
    el.sidebarToggle.addEventListener('click', toggleSidebar);
    el.sidebarScrim.addEventListener('click', closeSidebar);

    el.channelList.addEventListener('click', function (event) {
      var removeBtn = event.target.closest('[data-remove-channel]');
      if (removeBtn) {
        event.stopPropagation();
        removeChannel(removeBtn.dataset.removeChannel);
        return;
      }
      var item = event.target.closest('[data-channel]');
      if (item) switchChannel(item.dataset.channel);
    });

    el.peerList.addEventListener('click', function (event) {
      var item = event.target.closest('[data-peer-id]');
      if (item) openDm(item.dataset.peerId);
    });

    el.addChannelBtn.addEventListener('click', function () {
      var willShow = el.addChannelForm.hidden;
      el.addChannelForm.hidden = !willShow;
      if (willShow) el.addChannelInput.focus();
    });

    el.addChannelForm.addEventListener('submit', function (event) {
      event.preventDefault();
      if (addChannel(el.addChannelInput.value)) {
        el.addChannelInput.value = '';
        el.addChannelForm.hidden = true;
      }
    });

    el.addChannelInput.addEventListener('keydown', function (event) {
      if (event.key === 'Escape') {
        el.addChannelForm.hidden = true;
        el.addChannelInput.value = '';
      }
    });

    el.dmClose.addEventListener('click', closeDm);
    el.composer.addEventListener('submit', handleComposerSubmit);
    el.composerInput.addEventListener('input', handleComposerInput);

    document.addEventListener('keydown', function (event) {
      if (event.key === 'Escape') {
        if (el.sidebar.classList.contains('is-open')) closeSidebar();
        else if (state.dm) closeDm();
      }
    });

    window.addEventListener('online', function () {
      if (!state.connected && !manualClose) connect();
    });
  }

  /* ==================== PWA: service worker и клавиатура ==================== */

  function registerServiceWorker() {
    // SW нужен только на http(s): на file:// регистрация бессмысленна и падает.
    if (!('serviceWorker' in navigator)) return;
    if (window.location.protocol === 'file:') return;
    window.addEventListener('load', function () {
      navigator.serviceWorker.register('sw.js').catch(function () {
        /* офлайн-режим просто не включится — на чат это не влияет */
      });
    });
  }

  /**
   * Мобильные браузеры не уменьшают layout viewport под экранную клавиатуру,
   * поэтому композер может оказаться под ней. По visualViewport держим
   * .app в пределах видимой области и помечаем body.is-keyboard.
   */
  function bindKeyboardViewport() {
    var vv = window.visualViewport;
    if (!vv) return;
    var apply = function () {
      var keyboard = window.innerHeight - vv.height > 120;
      document.body.classList.toggle('is-keyboard', keyboard);
      var app = el.appScreen;
      if (!app) return;
      if (keyboard) {
        app.style.height = Math.round(vv.height) + 'px';
        app.style.transform = 'translateY(' + Math.round(vv.offsetTop) + 'px)';
      } else {
        app.style.height = '';
        app.style.transform = '';
      }
    };
    vv.addEventListener('resize', apply);
    vv.addEventListener('scroll', apply);
    apply();
  }

  /* ==================== старт ==================== */

  function init() {
    loadPrefs();
    bindEvents();

    el.nickname.value = state.nickname;
    updateNicknameCount();
    el.precision.value = String(state.precision);
    updatePrecisionHint();

    if (state.channel !== MESH) {
      selectChannelMode('geo');
      el.geohash.value = state.channel;
    } else {
      selectChannelMode('mesh');
    }

    setConnection('offline');
    bindKeyboardViewport();
    registerServiceWorker();
    el.nickname.focus();
  }

  // encodeGeohash доступен для проверки из консоли/тестов
  window.encodeGeohash = encodeGeohash;

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
