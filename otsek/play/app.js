// «Отсек» онлайн (07.12.2026): стол и игроки в браузере, без сервера.
// Стол (?host=1) держит партию и считает станцию; игроки заходят по коду с телефонов.
// Связь — публичный MQTT-брокер по WSS: общий срез стола открытым текстом (в нём нет
// тайн), личное — только зашифрованным (ECDH P-256 → AES-GCM на пару «стол — игрок»).
// ?local=1 — связь между вкладками одного браузера (проверка без сети), ?dev=1 — боты.
(function () {
  'use strict';
  const E = window.OtsekEngine;
  const Q = new URLSearchParams(location.search);
  const LOCAL = Q.get('local') === '1', DEV = Q.get('dev') === '1';
  const BROKERS = ['wss://broker.emqx.io:8084/mqtt', 'wss://broker.hivemq.com:8884/mqtt'];
  const FEEDBACK = 'https://forms.gle/6MN7taz4SeeT9V6GA';
  const NIGHT_MS = 12000; // ночь не короче: по её длине нельзя понять, были ли следящие
  const $app = document.getElementById('app');

  // ---------------------------------------------------------------- язык
  const store = {
    get(k) { try { return JSON.parse(localStorage.getItem(k)); } catch (e) { return null; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* приватное окно */ } },
  };
  let LANG = store.get('otsek-lang') || ((navigator.language || 'en').startsWith('ru') ? 'ru' : 'en');
  const t = (ru, en) => (LANG === 'ru' ? ru : en);
  const ROOM = r => ({ reactor: t('Реактор', 'Reactor'), greenhouse: t('Оранжерея', 'Greenhouse'),
    airlock: t('Шлюз', 'Airlock'), armory: t('Оружейная', 'Armory') })[r];
  const CARD = c => ({ W: t('Работать', 'Work'), S: t('Следить', 'Watch'), B: t('Поломка', 'Breakdown') })[c];
  const ROLE = r => ({ crew: t('Экипаж', 'Crew'), traitor: t('Предатель', 'Traitor'), nav: t('Штурман', 'Navigator') })[r];
  const WORD = (w, gain) => ({ none: '—', zero: t('ноль', 'zero'), zero_witnessed: t('ноль при свидетеле', 'zero, witnessed'),
    gave: t(`дала +${gain}`, `gave +${gain}`) })[w];
  const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

  // ---------------------------------------------------------------- шифр
  const b64 = u8 => btoa(String.fromCharCode(...u8));
  const unb64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
  const ECDH = { name: 'ECDH', namedCurve: 'P-256' };
  async function newKeys() {
    const kp = await crypto.subtle.generateKey(ECDH, true, ['deriveKey']);
    return { priv: await crypto.subtle.exportKey('jwk', kp.privateKey), pub: await crypto.subtle.exportKey('jwk', kp.publicKey) };
  }
  async function shared(privJwk, pubJwk) {
    const priv = await crypto.subtle.importKey('jwk', privJwk, ECDH, false, ['deriveKey']);
    const pub = await crypto.subtle.importKey('jwk', pubJwk, ECDH, false, []);
    return crypto.subtle.deriveKey({ name: 'ECDH', public: pub }, priv, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  }
  async function seal(key, obj) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const json = JSON.stringify(obj);
    const padded = json.padEnd(Math.ceil((json.length + 1) / 1024) * 1024); // по длине не видно, кому пришли карты
    const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(padded));
    return { iv: b64(iv), ct: b64(new Uint8Array(ct)) };
  }
  async function open(key, m) {
    const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(m.iv) }, key, unb64(m.ct));
    return JSON.parse(new TextDecoder().decode(pt));
  }
  const rid = (n, abc) => Array.from(crypto.getRandomValues(new Uint8Array(n)), x => abc[x % abc.length]).join('');
  const ROOMABC = 'ABCDEFGHJKLMNPQRSTUVWXYZ';

  // ---------------------------------------------------------------- связь
  function Net(room, onMsg, onStatus) {
    const base = `otsek1/${room}/`;
    let client = null, chan = null, subs = [];
    const deliver = (topic, text) => {
      if (!topic.startsWith(base) || !text) return;
      let obj; try { obj = JSON.parse(text); } catch (e) { return; }
      onMsg(topic.slice(base.length), obj);
    };
    if (LOCAL) {
      chan = new BroadcastChannel('otsek-local-' + room);
      chan.onmessage = e => { if (subs.some(s => matches(s, e.data.topic))) deliver(e.data.topic, e.data.text); };
      setTimeout(() => onStatus('online'), 0);
    } else {
      let i = 0;
      const connect = () => {
        client = window.mqtt.connect(BROKERS[i % BROKERS.length], {
          clientId: 'otsek_' + rid(10, 'abcdefghijklmnopqrstuvwxyz0123456789'), clean: true,
          connectTimeout: 8000, reconnectPeriod: 3000, keepalive: 30,
        });
        client.on('connect', () => { onStatus('online'); subs.forEach(s => client.subscribe(base + s, { qos: 1 })); });
        client.on('message', (topic, payload) => deliver(topic, new TextDecoder().decode(payload)));
        client.on('offline', () => onStatus('offline'));
        client.on('error', () => onStatus('offline'));
        client.on('close', () => {
          onStatus('offline');
          if (!client.connected && ++i % 3 === 0) { client.end(true); connect(); } // три неудачи — другой брокер
        });
      };
      connect();
    }
    function matches(sub, topic) { return topic === base + sub; }
    return {
      sub(s) { subs.push(s); if (client && client.connected) client.subscribe(base + s, { qos: 1 }); },
      pub(s, obj, retain) {
        const text = obj == null ? '' : JSON.stringify(obj);
        if (chan) chan.postMessage({ topic: base + s, text });
        else if (client) client.publish(base + s, text, { qos: 1, retain: !!retain });
      },
    };
  }

  // ---------------------------------------------------------------- общие куски вёрстки
  function header(right) {
    return `<header class="top"><div class="brand"><span class="logo">ОТСЕК</span><span class="sub">${t('онлайн-стол', 'online table')}</span></div>
      <div class="top-r">${right || ''}<button class="ghost lang" data-act="lang">${LANG === 'ru' ? 'EN' : 'RU'}</button></div></header>`;
  }
  function airTrack(v) {
    const cells = [];
    for (let i = 1; i <= 15; i++) {
      cells.push(`<span class="cell${i <= v.air ? ' done' : ''}${i === v.goal ? ' goal' : ''}">${i}</span>`);
    }
    return `<div class="air"><span class="lbl">${t('Воздух', 'Air')} ${v.air} / ${v.goal}</span><div class="cells">${cells.join('')}</div></div>`;
  }
  const seatName = (v, s) => { const p = v.players[s - 1]; return p ? `${s} · ${esc(p.name)}` : String(s); };
  const chips = (v, seats) => seats.map(s => `<span class="chip">${seatName(v, s)}</span>`).join('') || '<span class="muted">—</span>';
  const cardChip = c => `<span class="card c${c}">${CARD(c)}</span>`;

  function roomsBoard(v, withFans) {
    if (!v.reveal && !(withFans && v.log.length)) return '';
    const last = withFans && v.log.length ? v.log[v.log.length - 1] : null;
    const rows = v.rooms.map(r => {
      const m = last && last.rooms.find(x => x.room === r);
      const seats = v.reveal && v.phase !== 'day' && v.phase !== 'end' ? v.reveal[r] : (m ? m.seats : []);
      const fan = m && m.fan ? `<div class="fan">${m.fan.map(cardChip).join('')}</div>` : '';
      const w = m ? `<span class="word ${m.word}">${WORD(m.word, m.gain)}</span>` : '';
      return `<div class="room r-${r}"><div class="room-h"><b>${ROOM(r)}</b> <span class="give">+${E.GIVE[r]}</span>${w}</div>
        <div class="chips">${chips(v, seats)}</div>${withFans ? fan : ''}</div>`;
    });
    const arm = v.reveal ? v.reveal.armory : (last ? last.armory : []);
    rows.push(`<div class="room r-armory"><div class="room-h"><b>${ROOM('armory')}</b></div><div class="chips">${chips(v, arm || [])}</div>${armoryLine(v)}</div>`);
    return `<div class="rooms">${rows.join('')}</div>`;
  }
  function armoryLine(v) {
    const a = v.armory;
    if (!a) return '';
    if (v.phase === 'armory') return `<p class="muted">${t('Голосуют', 'Voting')}: ${a.voted.length} / ${a.voters.length}</p>`;
    if (!a.votes) return '';
    const votes = Object.entries(a.votes).map(([f, to]) => `${f} → ${to}`).join(', ');
    const shot = a.shot ? `<b class="shot">${t('Расстрелян', 'Shot')}: ${seatName(v, a.shot)}</b>` : t('Никто не расстрелян', 'No one was shot');
    return votes ? `<p>${votes}. ${shot}</p>` : '';
  }
  function journal(v) {
    if (!v.log.length) return '';
    const head = v.rooms.map(r => `<th>${ROOM(r)}</th>`).join('');
    const rows = v.log.map(e => `<tr><td>${e.night}</td><td>${e.shot ? e.shot : '—'}</td>${v.rooms.map(r => {
      const m = e.rooms.find(x => x.room === r);
      return `<td>${m.seats.length ? m.seats.join(', ') + ' · ' : ''}${WORD(m.word, m.gain)}</td>`;
    }).join('')}<td><b>+${e.sum}</b></td></tr>`).join('');
    return `<details class="journal" open><summary>${t('Журнал', 'Log')}</summary><div class="scroll"><table>
      <tr><th>${t('ночь', 'night')}</th><th>${t('расстрел', 'shot')}</th>${head}<th>${t('за ночь', 'night total')}</th></tr>${rows}</table></div></details>`;
  }
  function piles(v) {
    return `<p class="muted small">${t('Запас «Работать»', 'Work supply')}: ${v.supply} · ${t('сброс', 'discard')}: ${CARD('S')} ${v.discard.S}, ${CARD('B')} ${v.discard.B} · ${t('колода станции', 'station deck')}: ${v.stationLeft}</p>`;
  }
  function phaseTitle(v) {
    switch (v.phase) {
      case 'zero': return t('Ночь ноль', 'Night zero');
      case 'day': return v.night === 0 ? t('Разговор перед первой ночью', 'Talk before night 1') : t(`Утро ${v.night}`, `Morning ${v.night}`);
      case 'choose': return t(`Ночь ${v.night}: выбор`, `Night ${v.night}: choose`);
      case 'armory': return t(`Ночь ${v.night}: Оружейная`, `Night ${v.night}: Armory`);
      case 'watch': return t(`Ночь ${v.night}: глаза закрыты`, `Night ${v.night}: eyes closed`);
      case 'end': return t('Партия окончена', 'Game over');
      default: return '';
    }
  }
  function endBlock(v) {
    const win = v.result === 'crew' ? t('Победил экипаж', 'The crew wins') : t('Победили предатели', 'The traitors win');
    const roles = v.players.map(p => `<li>${seatName(v, p.seat)}: <b class="role-${p.role}">${ROLE(p.role)}</b>${p.out ? ' ✕' : ''}</li>`).join('');
    return `<div class="panel end"><h2>${win}${v.early ? t(' досрочно', ' early') : ''}</h2><ul class="roles">${roles}</ul>
      <p>${t('Расскажите, как прошло: анкета на пять минут', 'Tell us how it went: a five-minute form')} — <a href="${FEEDBACK}" target="_blank" rel="noopener">${FEEDBACK.replace('https://', '')}</a></p></div>`;
  }

  // ================================================================ СТОЛ
  async function hostMain(room) {
    const KEY = 'otsek-host-' + room;
    let H = store.get(KEY);
    if (!H) H = { room, keys: await newKeys(), lobby: [], game: null, pidSeat: {}, watchStart: 0 };
    const keyCache = {};
    let status = 'connecting';
    const net = Net(room, onMsg, s => { status = s; if (s === 'online') publishAll(); render(); });
    net.sub('up');
    const save = () => store.set(KEY, H);

    async function keyFor(pid, pub) {
      const id = pid + ':' + pub.x;
      if (!keyCache[id]) keyCache[id] = await shared(H.keys.priv, pub);
      return keyCache[id];
    }
    async function onMsg(topic, m) {
      if (topic !== 'up' || !m.pid || !m.pub) return;
      let msg; try { msg = await open(await keyFor(m.pid, m.pub), m); } catch (e) { return; }
      const who = H.lobby.find(x => x.pid === m.pid);
      if (who) who.pub = m.pub;
      const seat = H.pidSeat[m.pid];
      const g = H.game;
      if (msg.type === 'join') {
        if (!who) {
          if (g) { await sendPrivate({ pid: m.pid, pub: m.pub }, { error: 'started' }); return; }
          if (H.lobby.length >= 10) { await sendPrivate({ pid: m.pid, pub: m.pub }, { error: 'full' }); return; }
          H.lobby.push({ pid: m.pid, pub: m.pub, name: String(msg.name || '').slice(0, 24) || '?' });
        } else if (!g) who.name = String(msg.name || who.name).slice(0, 24);
      } else if (msg.type === 'leave' && !g) {
        H.lobby = H.lobby.filter(x => x.pid !== m.pid);
      } else if (g && seat) {
        if (msg.type === 'shown') E.setShown(g, seat, +msg.target);
        if (msg.type === 'choose') E.choose(g, seat, msg.room, msg.card);
        if (msg.type === 'vote') E.vote(g, seat, +msg.target);
        if (msg.type === 'ack') E.ack(g, seat);
        advance();
      }
      changed();
    }

    function advance() {
      const g = H.game;
      if (!g) return;
      if (g.phase === 'choose' && !E.waitingChoose(g).length) E.closeChoose(g);
      if (g.phase === 'armory' && !E.waitingVote(g).length) E.resolveArmory(g);
      if (g.phase === 'watch' && !H.watchStart) H.watchStart = Date.now();
      if (g.phase !== 'watch') H.watchStart = 0;
    }
    setInterval(() => {
      const g = H.game;
      if (g && g.phase === 'watch' && !E.waitingAck(g).length && Date.now() - H.watchStart >= NIGHT_MS) {
        E.morning(g); H.watchStart = 0; changed();
      } else if (g && g.phase === 'watch') render();
    }, 1000);
    setInterval(publishAll, LOCAL ? 3000 : 10000);

    function botTurn() {
      const g = H.game;
      if (!g) return;
      const before = JSON.stringify([g.phase, g.choices, g.votes, g.acks, g.shown]);
      for (const x of H.lobby) if (x.bot && H.pidSeat[x.pid]) E.randomMove(g, H.pidSeat[x.pid]);
      advance();
      if (JSON.stringify([g.phase, g.choices, g.votes, g.acks, g.shown]) !== before) changed();
    }
    let botTimer = null;
    function changed() {
      save(); publishAll(); render();
      if (H.lobby.some(x => x.bot)) { clearTimeout(botTimer); botTimer = setTimeout(botTurn, 700); }
    }

    async function sendPrivate(who, obj) {
      if (!who.pub) return;
      net.pub('down/' + who.pid, await seal(await keyFor(who.pid, who.pub), obj), true);
    }
    async function publishAll() {
      const g = H.game;
      net.pub('hostkey', { pub: H.keys.pub }, true);
      net.pub('pub', { lobby: H.lobby.map(x => x.name), started: !!g, view: g ? E.publicView(g) : null }, true);
      for (const x of H.lobby) {
        if (x.bot) continue;
        const seat = H.pidSeat[x.pid];
        await sendPrivate(x, { me: g && seat ? E.privateView(g, seat) : { name: x.name }, lobbyIndex: H.lobby.indexOf(x) + 1 });
      }
    }

    function startGame() {
      if (H.lobby.length < 4 || H.lobby.length > 10) return;
      H.game = E.newGame(H.lobby.map(x => x.name), crypto.getRandomValues(new Uint32Array(1))[0]);
      H.pidSeat = {};
      H.lobby.forEach((x, i) => { H.pidSeat[x.pid] = i + 1; });
      changed();
    }

    $app.addEventListener('click', e => {
      const b = e.target.closest('[data-act]');
      if (!b) return;
      const g = H.game, act = b.dataset.act;
      if (act === 'lang') { LANG = LANG === 'ru' ? 'en' : 'ru'; store.set('otsek-lang', LANG); render(); return; }
      if (act === 'start') startGame();
      if (act === 'bot') H.lobby.push({ pid: 'bot-' + rid(6, 'abcdefgh'), name: t('Бот ', 'Bot ') + (H.lobby.length + 1), bot: true });
      if (act === 'kick') H.lobby = H.lobby.filter(x => x.pid !== b.dataset.pid);
      if (act === 'day' && g) E.startDay(g);
      if (act === 'night' && g) E.startNight(g);
      if (act === 'force' && g) { // за отошедших: законный случайный ход
        const w = g.phase === 'choose' ? E.waitingChoose(g) : g.phase === 'armory' ? E.waitingVote(g) : E.waitingAck(g);
        w.forEach(s => E.randomMove(g, s));
        if (g.phase === 'watch') H.watchStart = Date.now() - NIGHT_MS;
      }
      if (act === 'again' && g) { H.game = null; H.pidSeat = {}; }
      advance();
      changed();
    });

    function render() {
      const g = H.game;
      const link = location.origin + location.pathname + '?room=' + room + (LOCAL ? '&local=1' : '');
      const netb = `<span class="net ${status}">${status === 'online' ? t('на связи', 'online') : t('нет связи', 'offline')}</span>`;
      let body;
      if (!g) {
        const list = H.lobby.map(x => `<li>${esc(x.name)}${x.bot ? ' 🤖' : ''} <button class="ghost tiny" data-act="kick" data-pid="${esc(x.pid)}">✕</button></li>`).join('');
        const n = H.lobby.length;
        body = `<div class="panel lobby"><p class="muted">${t('Код стола', 'Table code')}</p><div class="code">${room}</div>
          <p>${t('Игроки открывают ссылку на своих телефонах и вводят код:', 'Players open this link on their phones and enter the code:')}<br><a href="${esc(link)}" target="_blank" rel="noopener">${esc(link)}</a></p>
          <p class="muted">${t('Этот экран — стол: покажите его всем, например через демонстрацию экрана. Разговор — голосом.', 'This screen is the table: show it to everyone, for example by screen sharing. Talk by voice.')}</p>
          <h3>${t('Игроки', 'Players')} · ${n}</h3><ol class="lobby-list">${list || `<li class="muted">${t('пока никого', 'no one yet')}</li>`}</ol>
          <div class="row"><button data-act="start" ${n >= 4 && n <= 10 ? '' : 'disabled'}>${t('Начать партию', 'Start the game')}</button>
          ${DEV ? `<button class="ghost" data-act="bot">+ ${t('бот', 'bot')}</button>` : ''}</div>
          <p class="muted small">${t('Нужно от 4 до 10 игроков. Места по порядку входа.', 'You need 4 to 10 players. Seats follow the order of joining.')}</p></div>`;
      } else {
        const v = E.publicView(g);
        let ctl = '', info = '';
        if (v.phase === 'zero') {
          info = v.nav ? t('Предатели узнали друг друга и выбирают, кого увидит Штурман.', 'The traitors have met and are choosing whom the Navigator will see.')
            : t('Предатели узнали друг друга.', 'The traitors have met.');
          ctl = `<button data-act="day">${t('Утро: разговор перед первой ночью', 'Morning: talk before night 1')}</button>`;
        } else if (v.phase === 'day') {
          info = v.night ? t('Обсуждайте, что показала станция.', 'Discuss what the station showed.') : t('Договоритесь, кто куда пойдёт. Говорить можно что угодно.', 'Agree who goes where. You may say anything.');
          ctl = `<button data-act="night">${t(`Начать ночь ${v.night + 1}`, `Start night ${v.night + 1}`)}</button>`;
        } else if (v.phase === 'choose' || v.phase === 'armory') {
          info = `${t('Ждём', 'Waiting for')}: ${v.waiting.map(s => seatName(v, s)).join(', ')}`;
          ctl = `<button class="ghost" data-act="force">${t('Сходить за отошедших', 'Move for absent players')}</button>`;
        } else if (v.phase === 'watch') {
          const left = Math.max(0, Math.ceil((NIGHT_MS - (Date.now() - H.watchStart)) / 1000));
          info = t(`Следящие смотрят карты соседей… ${left || ''}`, `Watchers are looking at their roommates’ cards… ${left || ''}`);
          ctl = `<button class="ghost" data-act="force">${t('Утро сейчас', 'Morning now')}</button>`;
        }
        const roster = v.players.map(p => `<span class="chip${p.out ? ' out' : ''}">${seatName(v, p.seat)}${p.role ? ' · ' + ROLE(p.role) : ''}</span>`).join('');
        body = `<div class="panel phase"><div class="phase-h"><h2>${phaseTitle(v)}</h2><span class="muted">${t('код', 'code')} ${room}</span></div>
            <p>${info}</p><div class="row">${ctl}</div></div>
          ${v.phase === 'end' ? endBlock(v) + `<div class="row"><button class="ghost" data-act="again">${t('Новая партия с теми же игроками', 'New game, same players')}</button></div>` : ''}
          ${airTrack(v)}<div class="chips roster">${roster}</div>
          ${roomsBoard(v, v.phase === 'day' || v.phase === 'end')}${journal(v)}${piles(v)}`;
      }
      $app.innerHTML = header(netb) + `<main class="host">${body}</main>`;
    }
    render();
    publishAll();
  }

  // ================================================================ ИГРОК
  async function playerMain(room) {
    const KEY = 'otsek-player-' + room;
    let me = store.get(KEY);
    let hostKey = null, hostPub = null, view = null, priv = null, lobby = [], started = false, error = null, status = 'connecting';
    let pick = { room: null, card: null }, showRole = false, ticked = '';
    const net = Net(room, onMsg, s => { status = s; if (s === 'online' && me && me.name) send({ type: 'join', name: me.name }); render(); });

    async function onMsg(topic, m) {
      if (topic === 'hostkey' && m.pub) {
        if (!hostPub || hostPub.x !== m.pub.x) {
          hostPub = m.pub; hostKey = me ? await shared(me.keys.priv, hostPub) : null;
          if (me && me.name) send({ type: 'join', name: me.name });
        }
      } else if (topic === 'pub') {
        lobby = m.lobby || []; started = !!m.started; view = m.view; render();
      } else if (me && topic === 'down/' + me.pid && hostKey) {
        try { const d = await open(hostKey, m); if (d.error) error = d.error; else { priv = d.me; error = null; } } catch (e) { return; }
        render();
      }
    }
    async function send(obj) {
      if (!hostKey || !me) return;
      net.pub('up', { pid: me.pid, pub: me.keys.pub, ...(await seal(hostKey, obj)) });
    }
    function subscribeAll() { net.sub('hostkey'); net.sub('pub'); if (me) net.sub('down/' + me.pid); }
    subscribeAll();

    $app.addEventListener('submit', async e => {
      if (e.target.id !== 'join') return;
      e.preventDefault();
      const name = document.getElementById('name').value.trim().slice(0, 24);
      if (!name) return;
      if (!me) { me = { pid: rid(12, 'abcdefghijklmnopqrstuvwxyz0123456789'), keys: await newKeys(), name }; net.sub('down/' + me.pid); }
      me.name = name; store.set(KEY, me);
      if (hostPub) hostKey = await shared(me.keys.priv, hostPub);
      send({ type: 'join', name });
      render();
    });
    $app.addEventListener('click', e => {
      const b = e.target.closest('[data-act]');
      if (!b) return;
      const act = b.dataset.act;
      if (act === 'lang') { LANG = LANG === 'ru' ? 'en' : 'ru'; store.set('otsek-lang', LANG); }
      if (act === 'role') showRole = !showRole;
      if (act === 'room') pick.room = b.dataset.v;
      if (act === 'card') pick.card = b.dataset.v;
      if (act === 'send' && pick.room && pick.card) send({ type: 'choose', room: pick.room, card: pick.card });
      if (act === 'vote') send({ type: 'vote', target: +b.dataset.v });
      if (act === 'shown') send({ type: 'shown', target: +b.dataset.v });
      if (act === 'ack') send({ type: 'ack' });
      if (act === 'leave') { send({ type: 'leave' }); store.set(KEY, null); me = null; priv = null; }
      render();
    });

    function render() {
      const netb = `<span class="net ${status}">${status === 'online' ? t('на связи', 'online') : t('нет связи', 'offline')}</span>`;
      let body;
      if (!me || !me.name) {
        body = `<form id="join" class="panel"><h2>${t('Стол', 'Table')} ${esc(room)}</h2>
          <label for="name">${t('Ваше имя', 'Your name')}</label><input id="name" maxlength="24" autocomplete="nickname" required>
          <button type="submit">${t('Сесть за стол', 'Take a seat')}</button>
          <p class="muted small">${hostPub ? t('Стол на связи.', 'The table is online.') : t('Ищем стол…', 'Looking for the table…')}</p></form>`;
      } else if (error === 'started' && !priv?.seat) {
        body = `<div class="panel"><p>${t('Партия уже идёт. Дождитесь следующей.', 'A game is already running. Wait for the next one.')}</p></div>`;
      } else if (error === 'full') {
        body = `<div class="panel"><p>${t('За столом уже десять игроков.', 'The table already has ten players.')}</p></div>`;
      } else if (!started || !view || !priv || !priv.seat) {
        body = `<div class="panel"><h2>${t('Ждём начала', 'Waiting for the start')}</h2><p>${esc(me.name)}</p>
          <ol class="lobby-list">${lobby.map(n => `<li>${esc(n)}</li>`).join('')}</ol>
          <button class="ghost" data-act="leave">${t('Выйти', 'Leave')}</button></div>`;
      } else {
        body = game();
      }
      $app.innerHTML = header(netb) + `<main class="player">${body}</main>`;
      const night = view && view.phase === 'watch' && priv && !priv.watch ? 'n' + view.night : '';
      if (night && ticked !== night) { ticked = night; setTimeout(() => send({ type: 'tick' }), 1000 + Math.random() * 7000); }
    }

    function game() {
      const v = view, p = priv;
      if (v.phase !== 'choose') pick = { room: null, card: null };
      const roleTxt = {
        crew: t('Соберите воздух до цели. Расстреляете всех предателей — победа сразу.', 'Bring the air to the goal. Shoot every traitor and you win at once.'),
        traitor: t('Не дайте воздуху дойти до цели.', 'Keep the air below the goal.') + (v.nav ? t(' Расстреляете Штурмана — победа сразу.', ' Shoot the Navigator and you win at once.') : ''),
        nav: t('Вы экипаж и знаете одного предателя. Вас расстреляют — предатели победили.', 'You are crew and know one traitor. If you are shot, the traitors win.'),
      }[p.role];
      let know = '';
      if (p.role === 'traitor') know = `<p>${t('Предатели', 'Traitors')}: ${[p.seat, ...p.mates].sort((a, b) => a - b).map(s => seatName(v, s)).join(', ')}</p>`
        + (v.nav && p.shown ? `<p>${t('Штурман видел', 'The Navigator saw')}: ${seatName(v, p.shown)}</p>` : '');
      if (p.role === 'nav' && p.shown) know = `<p>${t('Предатель', 'A traitor')}: <b>${seatName(v, p.shown)}</b></p>`;
      const role = `<div class="panel me"><div class="me-h"><b>${seatName(v, p.seat)}</b>
          <button class="ghost tiny" data-act="role">${showRole ? t('Скрыть роль', 'Hide role') : t('Показать роль', 'Show role')}</button></div>
        ${showRole ? `<div class="role role-${p.role}"><h3>${ROLE(p.role)}</h3><p>${roleTxt}</p>${know}</div>` : ''}
        <p class="hand">${t('Рука', 'Hand')}: ${['W', 'S', 'B'].map(c => `${cardChip(c)} ×${p.hand[c]}`).join(' ')}${p.owed ? ` · ${t('недобор', 'owed')} ${p.owed}` : ''}</p></div>`;
      let act = '';
      if (p.out) act = `<div class="panel"><p>${t('Вы выбыли: говорить можно, ходить и голосовать нельзя.', 'You are out: you may talk, but no longer play or vote.')}</p></div>`;
      else if (v.phase === 'zero') {
        if (p.role === 'traitor' && v.nav) {
          act = `<div class="panel"><h3>${t('Кого увидит Штурман?', 'Whom will the Navigator see?')}</h3><div class="row">${[p.seat, ...p.mates].sort((a, b) => a - b)
            .map(s => `<button class="${p.shown === s ? '' : 'ghost'}" data-act="shown" data-v="${s}">${seatName(v, s)}</button>`).join('')}</div>
            <p class="muted small">${t('Решает любой из предателей; видно всем предателям.', 'Any traitor may decide; every traitor sees the choice.')}</p></div>`;
        } else act = `<div class="panel"><p>${t('Ночь ноль. Откройте свою роль и ждите утра.', 'Night zero. Check your role and wait for the morning.')}</p></div>`;
      } else if (v.phase === 'choose') {
        const ch = p.choice;
        if (!pick.room && ch) pick = { room: ch.room, card: ch.card };
        const rooms = [...v.rooms, 'armory'].map(r => `<button class="opt ${pick.room === r ? 'on' : ''}" data-act="room" data-v="${r}">${ROOM(r)}${r !== 'armory' ? ` <span class="give">+${E.GIVE[r]}</span>` : ''}</button>`).join('');
        const hand = { ...p.hand }; if (ch) hand[ch.card] += 1;
        const cards = ['W', 'S', 'B'].map(c => `<button class="opt c${c} ${pick.card === c ? 'on' : ''}" data-act="card" data-v="${c}" ${hand[c] ? '' : 'disabled'}>${CARD(c)} ×${hand[c]}</button>`).join('');
        act = `<div class="panel"><h3>${t('Куда идёте ночью?', 'Where do you go tonight?')}</h3><div class="grid2">${rooms}</div>
          <h3>${t('Какую карту кладёте?', 'Which card do you play?')}</h3><div class="grid3">${cards}</div>
          <p class="muted small">${t('«Следить»: не работаете, ночью видите карты соседей. «Поломка»: комната даёт ноль. В Оружейной карта ничего не значит и вернётся.', 'Watch: you don’t work; at night you see your roommates’ cards. Breakdown: the room gives zero. In the Armory your card means nothing and comes back.')}</p>
          <button data-act="send" ${pick.room && pick.card ? '' : 'disabled'}>${ch ? t('Изменить выбор', 'Change my choice') : t('Готово', 'Done')}</button>
          ${ch ? `<p class="ok">${t('Выбрано', 'Chosen')}: ${ROOM(ch.room)} · ${CARD(ch.card)}. ${t('Можно передумать, пока не выбрали все.', 'You can change it until everyone has chosen.')}</p>` : ''}</div>`;
      } else if (v.phase === 'armory') {
        const inArm = v.reveal.armory.includes(p.seat);
        if (inArm && !p.vote) {
          act = `<div class="panel"><h3>${t('Оружейная: в кого стреляете?', 'Armory: whom do you shoot?')}</h3><div class="grid2">${v.players.filter(x => !x.out && x.seat !== p.seat)
            .map(x => `<button class="opt" data-act="vote" data-v="${x.seat}">${seatName(v, x.seat)}</button>`).join('')}</div>
            <p class="muted small">${t('Расстрел — минимум два голоса и больше, чем у любого другого. Голоса открытые.', 'A shot needs at least two votes and more than anyone else. Votes are open.')}</p></div>`;
        } else act = `<div class="panel"><p>${inArm ? t('Голос отдан. Ждём остальных.', 'Vote cast. Waiting for the others.') : t('Оружейная голосует.', 'The Armory is voting.')}</p></div>`;
      } else if (v.phase === 'watch') {
        if (p.watch) {
          act = `<div class="panel watch"><h3>${t('Вы следите', 'You are watching')}: ${ROOM(p.watch.room)}</h3>
            <ul>${p.watch.cards.map(x => `<li>${seatName(v, x.seat)}: ${cardChip(x.card)}</li>`).join('')}</ul>
            <p>${t('Глаза открыли ещё', 'Also watching')}: ${p.watch.others.length ? p.watch.others.map(s => seatName(v, s)).join(', ') : t('никто', 'no one')}</p>
            ${p.acked ? `<p class="ok">${t('Запомнили. Ждём утра.', 'Got it. Waiting for the morning.')}</p>` : `<button data-act="ack">${t('Запомнил', 'Got it')}</button>`}</div>`;
        } else act = `<div class="panel"><p>${t('Ночь. Глаза закрыты.', 'Night. Your eyes are closed.')}</p></div>`;
      } else if (v.phase === 'day') {
        act = `<div class="panel"><p>${v.night ? t('Утро. Обсуждайте, что показала станция.', 'Morning. Discuss what the station showed.') : t('Договоритесь, кто куда пойдёт.', 'Agree who goes where.')}</p></div>`;
      }
      return `<div class="panel phase"><h2>${phaseTitle(v)}</h2></div>${v.phase === 'end' ? endBlock(v) : ''}${role}${act}${airTrack(v)}
        ${roomsBoard(v, v.phase === 'day' || v.phase === 'end')}${journal(v)}`;
    }
    render();
  }

  // ================================================================ вход
  function home() {
    $app.innerHTML = header() + `<main class="home"><div class="panel hero"><h1>${t('Отсек', 'Otsek')}</h1>
      <p>${t('Тайная игра на 4–10 человек. Станция потеряла связь, спасатели прилетят через четыре ночи. Экипаж собирает воздух, предатели тихо ломают отсеки. Станция не лжёт, люди лгут.',
        'A hidden-role game for 4–10 people. The station has lost contact; rescue arrives in four nights. The crew collects air while traitors quietly break things. The station never lies. People do.')}</p>
      <div class="row"><button data-act="host">${t('Создать стол', 'Create a table')}</button></div>
      <form id="code" class="row"><input id="code-in" maxlength="5" placeholder="${t('КОД', 'CODE')}" autocapitalize="characters" aria-label="${t('Код стола', 'Table code')}"><button class="ghost" type="submit">${t('Войти по коду', 'Join with a code')}</button></form>
      <p class="muted small">${t('Один экран — стол, его видят все. Каждый игрок заходит со своего телефона. Разговор — голосом, вживую или в звонке.', 'One screen is the table and everyone sees it. Each player joins from their own phone. Talk by voice, in person or on a call.')}</p></div></main>`;
    $app.onclick = e => {
      const b = e.target.closest('[data-act]');
      if (!b) return;
      if (b.dataset.act === 'lang') { LANG = LANG === 'ru' ? 'en' : 'ru'; store.set('otsek-lang', LANG); home(); }
      if (b.dataset.act === 'host') go(rid(5, ROOMABC), true);
    };
    $app.onsubmit = e => { e.preventDefault(); const c = document.getElementById('code-in').value.trim().toUpperCase(); if (c) go(c, false); };
  }
  function go(room, host) {
    const q = new URLSearchParams(); q.set('room', room); if (host) q.set('host', '1'); if (LOCAL) q.set('local', '1'); if (DEV) q.set('dev', '1');
    location.search = q.toString();
  }

  const room = (Q.get('room') || '').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 5);
  if (!room) home();
  else if (Q.get('host') === '1') hostMain(room);
  else playerMain(room);
})();
