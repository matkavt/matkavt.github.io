// «Отсек» онлайн (07.12.2026): правила стола без ведущего — tool/paper_rules.txt
// (редакция 01.11 + цель шестерых 03.11) — как чистые функции над состоянием.
// Станцию считает страница стола, поэтому зовущего, тасовки и подглядывания нет;
// всё остальное как на бумаге: рука 1/2/2, колода станции 14+2, запас «Работать»,
// три слова утра, Оружейная «минимум два голоса и больше всех», Штурман от семи.
// Состояние — простой JSON: стол хранит его в localStorage и шлёт игрокам срезы.
(function (root) {
  'use strict';
  const W = 'W', S = 'S', B = 'B', ARMORY = 'armory';
  const TABLE = {
    4: { traitors: 1, nav: false, rooms: ['reactor', 'greenhouse'], goal: 8 },
    5: { traitors: 1, nav: false, rooms: ['reactor', 'greenhouse'], goal: 10 },
    6: { traitors: 2, nav: false, rooms: ['reactor', 'greenhouse'], goal: 5 },
    7: { traitors: 2, nav: true, rooms: ['reactor', 'greenhouse', 'airlock'], goal: 12 },
    8: { traitors: 2, nav: true, rooms: ['reactor', 'greenhouse', 'airlock'], goal: 12 },
    9: { traitors: 3, nav: true, rooms: ['reactor', 'greenhouse', 'airlock'], goal: 9 },
    10: { traitors: 3, nav: true, rooms: ['reactor', 'greenhouse', 'airlock'], goal: 9 },
  };
  const GIVE = { reactor: 2, greenhouse: 1, airlock: 3 };
  const NIGHTS = 4;

  // mulberry32: состояние генератора лежит в g.rng, чтобы партия переживала перезагрузку стола
  function rand(g) {
    let a = (g.rng = (g.rng + 0x6D2B79F5) | 0);
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  function shuffle(g, arr) {
    for (let i = arr.length - 1; i > 0; i--) {
      const j = Math.floor(rand(g) * (i + 1));
      [arr[i], arr[j]] = [arr[j], arr[i]];
    }
    return arr;
  }

  function newGame(names, seed) {
    const n = names.length, tb = TABLE[n];
    if (!tb) throw new Error('players must be 4–10');
    const g = {
      v: 1, n, rng: (seed >>> 0) || 1, table: tb,
      players: names.map((name, i) => ({ seat: i + 1, name, role: 'crew', hand: { W: 1, S: 2, B: 2 }, out: false, owed: 0 })),
      station: [], supply: Math.max(n, 20 - n), discard: { S: 0, B: 0 },
      air: 0, night: 0, phase: 'zero', shown: null,
      choices: {}, votes: {}, acks: {}, reveal: null, armory: null, watch: null,
      log: [], result: null, early: false, revealed: [],
    };
    const roles = Array(n).fill('crew');
    for (let i = 0; i < tb.traitors; i++) roles[i] = 'traitor';
    if (tb.nav) roles[tb.traitors] = 'nav';
    shuffle(g, roles).forEach((r, i) => { g.players[i].role = r; });
    g.station = shuffle(g, [...Array(14).fill(W), B, B]);
    return g;
  }

  const P = (g, seat) => g.players[seat - 1];
  const alive = g => g.players.filter(p => !p.out);
  const traitors = g => g.players.filter(p => p.role === 'traitor');

  // Ночь ноль: предатели решают, кого увидит Штурман (выбор, а не «меньший номер»: тот выдавал бы номера остальных).
  function setShown(g, seat, target) {
    if (g.phase !== 'zero' || !g.table.nav) return 'not now';
    if (P(g, seat).role !== 'traitor' || P(g, target).role !== 'traitor') return 'traitors only';
    g.shown = target;
    return null;
  }

  function startDay(g) {
    if (g.phase !== 'zero') return 'not now';
    if (g.table.nav && !g.shown) g.shown = traitors(g)[0].seat;
    g.phase = 'day';
    return null;
  }

  function startNight(g) {
    if (g.phase !== 'day' || g.night >= NIGHTS) return 'not now';
    g.night += 1;
    g.phase = 'choose';
    g.choices = {}; g.votes = {}; g.acks = {};
    g.reveal = null; g.armory = null; g.watch = null;
    return null;
  }

  function choose(g, seat, room, card) {
    const p = P(g, seat);
    if (g.phase !== 'choose' || !p || p.out) return 'not now';
    if (room !== ARMORY && !g.table.rooms.includes(room)) return 'no such room';
    if (![W, S, B].includes(card)) return 'no such card';
    const prev = g.choices[seat];
    if (prev) p.hand[prev.card] += 1; // передумал до вскрытия: карта вернулась в руку
    if (p.hand[card] < 1) { if (prev) p.hand[prev.card] -= 1; return 'no such card in hand'; }
    p.hand[card] -= 1;
    g.choices[seat] = { room, card };
    return null;
  }

  const waitingChoose = g => alive(g).filter(p => !g.choices[p.seat]).map(p => p.seat);

  function occupants(g, room) {
    return alive(g).filter(p => g.choices[p.seat] && g.choices[p.seat].room === room).map(p => p.seat);
  }

  function closeChoose(g) {
    if (g.phase !== 'choose' || waitingChoose(g).length) return 'not everyone chose';
    g.reveal = {};
    for (const r of [...g.table.rooms, ARMORY]) g.reveal[r] = occupants(g, r);
    const inArmory = g.reveal[ARMORY];
    if (inArmory.length >= 2) { g.phase = 'armory'; g.votes = {}; return null; }
    g.armory = { voters: inArmory, votes: {}, shot: null };
    return setupWatch(g);
  }

  function vote(g, seat, target) {
    if (g.phase !== 'armory' || !g.reveal[ARMORY].includes(seat)) return 'not now';
    const t = P(g, target);
    if (!t || t.out || target === seat) return 'pick another living player';
    g.votes[seat] = target;
    return null;
  }

  const waitingVote = g => (g.phase === 'armory' ? g.reveal[ARMORY].filter(s => !g.votes[s]) : []);

  function resolveArmory(g) {
    if (g.phase !== 'armory') return 'not now';
    const tally = {};
    for (const t of Object.values(g.votes)) tally[t] = (tally[t] || 0) + 1;
    const counts = Object.entries(tally).sort((a, b) => b[1] - a[1]);
    let shot = null;
    if (counts.length && counts[0][1] >= 2 && (counts.length === 1 || counts[0][1] > counts[1][1])) shot = +counts[0][0];
    g.armory = { voters: g.reveal[ARMORY], votes: { ...g.votes }, shot, tally };
    if (shot) {
      const p = P(g, shot);
      p.out = true;
      delete g.choices[shot]; // пару забирает с собой: в эту ночь он нигде не считается
      for (const r of Object.keys(g.reveal)) g.reveal[r] = g.reveal[r].filter(s => s !== shot);
      if (p.role === 'nav') return finish(g, 'traitors', true, shot);
      if (p.role === 'traitor' && traitors(g).every(t => t.out)) return finish(g, 'crew', true, shot);
    }
    return setupWatch(g);
  }

  function finish(g, winner, early, revealSeat) {
    g.result = winner; g.early = early; g.phase = 'end';
    if (revealSeat) g.revealed.push(revealSeat);
    return null;
  }

  // Следящий — «Следить» в комнате, где после Оружейной есть ещё кто-то; видит карты соседей и других следящих.
  function setupWatch(g) {
    const watchers = [];
    for (const r of g.table.rooms) {
      const occ = g.reveal[r];
      if (occ.length < 2) continue;
      for (const s of occ) if (g.choices[s].card === S) watchers.push(s);
    }
    const views = {};
    for (const s of watchers) {
      const room = g.choices[s].room;
      views[s] = {
        room,
        cards: g.reveal[room].filter(x => x !== s).map(x => ({ seat: x, card: g.choices[x].card })),
        others: watchers.filter(x => x !== s),
      };
    }
    g.watch = { watchers, views };
    g.acks = {};
    g.phase = 'watch';
    return null;
  }

  function ack(g, seat) {
    if (g.phase !== 'watch' || !g.watch.watchers.includes(seat)) return 'not now';
    g.acks[seat] = true;
    return null;
  }
  const waitingAck = g => (g.phase === 'watch' ? g.watch.watchers.filter(s => !g.acks[s]) : []);

  function word(fan, people) {
    const hasB = fan.includes(B), hasS = fan.includes(S);
    if (hasB) return hasS ? 'zero_witnessed' : 'zero';
    const watchers = fan.filter(c => c === S).length;
    return people - watchers < 2 ? 'zero' : 'gave';
  }

  function morning(g) {
    if (g.phase !== 'watch') return 'not now';
    const rooms = [], drawers = [];
    for (const r of g.table.rooms) {
      const occ = g.reveal[r];
      if (occ.length === 0) { rooms.push({ room: r, seats: [], word: 'none', gain: 0, fan: null }); continue; }
      if (occ.length === 1) {
        const s = occ[0];
        P(g, s).hand[g.choices[s].card] += 1;
        rooms.push({ room: r, seats: occ, word: 'zero', gain: 0, fan: null, alone: true });
        continue;
      }
      const fan = occ.map(s => g.choices[s].card);
      if (g.station.length) fan.push(g.station.pop());
      shuffle(g, fan);
      const w = word(fan, occ.length);
      const gain = w === 'gave' ? GIVE[r] : 0;
      for (const c of fan) { if (c === W) g.supply += 1; else g.discard[c] += 1; }
      drawers.push(...occ);
      rooms.push({ room: r, seats: occ, word: w, gain, fan });
    }
    for (const s of g.reveal[ARMORY]) P(g, s).hand[g.choices[s].card] += 1;
    // кто не добрал прошлым утром — первым, сверх обычной карты
    for (const p of alive(g)) while (p.owed > 0 && g.supply > 0) { p.owed -= 1; g.supply -= 1; p.hand.W += 1; }
    for (const s of drawers.sort((a, b) => a - b)) {
      if (g.supply > 0) { g.supply -= 1; P(g, s).hand.W += 1; } else P(g, s).owed += 1;
    }
    const sum = rooms.reduce((a, r) => a + r.gain, 0);
    g.air += sum;
    g.log.push({ night: g.night, rooms, sum, air: g.air, shot: g.armory ? g.armory.shot : null, armory: g.reveal[ARMORY] });
    if (g.night >= NIGHTS) return finish(g, g.air >= g.table.goal ? 'crew' : 'traitors', false, null);
    g.phase = 'day';
    return null;
  }

  // ---- срезы: общий (на экран стола и всем) и личный (только своему игроку)
  function publicView(g) {
    const end = g.phase === 'end';
    return {
      v: g.v, n: g.n, phase: g.phase, night: g.night, air: g.air, goal: g.table.goal, rooms: g.table.rooms,
      nav: g.table.nav, traitorsCount: g.table.traitors,
      players: g.players.map(p => ({ seat: p.seat, name: p.name, out: p.out,
        role: end || g.revealed.includes(p.seat) ? p.role : null })),
      waiting: g.phase === 'choose' ? waitingChoose(g) : g.phase === 'armory' ? waitingVote(g) : [],
      reveal: g.reveal,
      armory: g.phase === 'armory' ? { voters: g.reveal[ARMORY], voted: Object.keys(g.votes).map(Number) } : g.armory,
      log: g.log, supply: g.supply, discard: g.discard, stationLeft: g.station.length,
      result: g.result, early: g.early,
    };
  }

  function privateView(g, seat) {
    const p = P(g, seat);
    if (!p) return null;
    const v = { seat, name: p.name, role: p.role, out: p.out, hand: { ...p.hand }, owed: p.owed,
      choice: g.choices[seat] || null, vote: g.votes[seat] || null };
    if (p.role === 'traitor') {
      v.mates = traitors(g).filter(t => t.seat !== seat).map(t => t.seat);
      if (g.table.nav) v.shown = g.shown;
    }
    if (p.role === 'nav' && g.phase !== 'zero') v.shown = g.shown;
    if (g.phase === 'watch' && g.watch.views[seat]) v.watch = g.watch.views[seat];
    if (g.phase === 'watch') v.acked = !!g.acks[seat];
    return v;
  }

  // ---- случайный, но законный ход: боты для проверки и «выбрать за отошедшего»
  function randomMove(g, seat) {
    const p = P(g, seat);
    if (!p || p.out) return;
    if (g.phase === 'zero' && p.role === 'traitor' && g.table.nav && !g.shown) setShown(g, seat, seat);
    if (g.phase === 'choose' && !g.choices[seat]) {
      const rooms = [...g.table.rooms, ARMORY];
      const room = rooms[Math.floor(rand(g) * rooms.length)];
      const cards = [W, S, B].filter(c => p.hand[c] > 0 && (c !== B || p.role === 'traitor'));
      choose(g, seat, room, cards[Math.floor(rand(g) * cards.length)] || W);
    }
    if (g.phase === 'armory' && g.reveal[ARMORY].includes(seat) && !g.votes[seat]) {
      const opts = alive(g).filter(x => x.seat !== seat);
      vote(g, seat, opts[Math.floor(rand(g) * opts.length)].seat);
    }
    if (g.phase === 'watch' && g.watch.watchers.includes(seat)) ack(g, seat);
  }

  const api = { W, S, B, ARMORY, TABLE, GIVE, NIGHTS, newGame, setShown, startDay, startNight, choose, closeChoose,
    vote, resolveArmory, ack, morning, waitingChoose, waitingVote, waitingAck, publicView, privateView, randomMove, word };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.OtsekEngine = api;
})(typeof window !== 'undefined' ? window : globalThis);
