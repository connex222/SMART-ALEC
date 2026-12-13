'use strict';
/**
 * Smart Alec game engine. Pure game rules: no sockets, no timers of its own.
 * rooms.js calls these functions; gateway.js broadcasts the result. Every step
 * has a deadline, and tick() applies the default action when one passes, so a
 * slow or offline phone can never stall the game.
 */
const crypto = require('node:crypto');
const L = require('./board-layout');
const Q = require('./questions');
const stats = require('./stats');
const phase3 = require('./games/phase3');
const phase4 = require('./games/phase4');
const phase5 = require('./games/phase5');
const {SHOWDOWN_KINDS} = require('./layout');
const FUN_FACTS = require('../data/fib-facts.json')
  .filter(f => f.familyFriendly !== false && /___/.test(f.question) && f.answer)
  // Skip the sums ("48 groups of 7 objects contain ___ objects"): not much to talk about.
  .filter(f => (String(f.question).match(/\d+/g) || []).length < 2 && !/\b(groups? of|multipl|divided|plus|minus|times|sum of|squared)\b/i.test(f.question))
  .filter(f => !/\bcontains? this many\b|-sided shape/i.test(f.question))
  // A number worked out from another number ("___ seconds in 6 minutes") is a sum, not a fact.
  .filter(f => !(/^\d[\d,.]*$/.test(String(f.answer).trim()) && /\d/.test(f.question)))
  .map(f => {
    const q = String(f.question).trim();
    // Fill the blank: "...has ___ squares" -> "...has 64 squares". "...this many sections ___" -> "...this many sections: 20".
    const filled = /\bthis\b[^_]*___\W*$/i.test(q) ? q.replace(/\s*___(\W*)$/, `: ${f.answer}$1`) : q.replace('___', f.answer);
    return /[.!?]$/.test(filled) ? filled : filled + '.';
  });

/* ---------- timings (ms) ---------- */
const T = Object.freeze({
  INTRO: 3500, ROLL: 25000, DIRECTION: 10000, HOP: 220, MOVE_BASE: 700, LANDED: 1400,
  RISK: 10000, ANSWER_CHOICE: 20000, ANSWER_TYPED: 30000, REVEAL: 3800,
  STEAL: 10000, GROUP: 15000, GROUP_REVEAL: 4200, CHOOSE: 15000, CARD: 2600,
  PREDICT: 12000, FINAL_FULL: 60000, FINAL_QUICK: 40000, FINAL_RESULT: 5500, TURN_END: 1800,
  // Everyone else's last chance to play along once the active player has answered.
  ALONG_LAST: 12000,
  // A first-time briefing waits for the host, but starts by itself after this long
  // (scaled by the pace) so a game never sits idle when nobody presses Start.
  BRIEFING: 120000,
  // Reading time before the options and the clock appear: a base plus a little per word.
  READ_BASE: 2000, READ_PER_WORD: 300, READ_MIN: 3000, READ_MAX: 12000,
  // "Allow it?" vote on a typed answer that was marked wrong.
  APPEAL: 15000,
  // Ask a mate: extra time to confer out loud.
  MATE_EXTRA: 10000,
  // Pub mode: a water reminder this often.
  WATER_EVERY: 20 * 60_000,
});
const BRAINS = Object.freeze({
  PASS_GO: 1, SAFE_OWNED: 1, SMART_NEW_BONUS: 2, SMART_OWNED: 3, STEAL_FIRST: 2, STEAL_SECOND: 1,
  LIGHTNING: [3, 2, 1], FREE_FOR_ALL: 3, SHOWDOWN: 4, SHOWDOWN_FLOOR: 2, JACKPOT: 2,
  TOKEN_PRICE: 10, BET_MAX: 10, PREDICT_EXACT: 2, NO_STEAL_TARGET: 2, MINIGAME_WIN: 3, SPOTLIGHT_PICK: 1,
  // Lightning and Free-for-All: everyone who is right scores at least this, the fastest score more.
  GROUP_RIGHT: 1,
  // "Will they get it?" bets on Double or Nothing, and Ask a mate.
  BET_RIGHT: 1, MATE: 1,
});
// Pub mode (adults only): a forfeit is always "Sip or Skip", and no one takes more than this per turn.
const SIP_CAP = 3;
const FINAL_FORFEITS = [
  'sings their next answer, whatever it is',
  'talks in an accent of the table’s choosing until their next turn',
  'does their best Alec impression: “Ooh, so close!”',
  'raises a toast to the leader',
  'must start every sentence with “Well, actually…” until their next turn',
  'gives a 10-second victory speech… for losing',
];

/* ---------- small helpers ---------- */
function fail(code, message) { const e = new Error(message); e.code = code; throw e; }
const b = room => room.board;
const player = (room, id) => room.players.find(p => p.id === id);
const nameOf = (room, id) => player(room, id)?.name || 'Someone';
const catName = id => L.CATEGORIES.find(c => c.id === id)?.name || id;
const seats = room => [...room.players].sort((x, y) => x.seat - y.seat);
const required = room => (room.settings.quickGame ? 4 : 6);
/*
 * Three paces, chosen in the lobby:
 *   normal   (Brisk)     the original timings, no chat pauses
 *   sociable (default)   a little more thinking time, results held long enough to react,
 *                        and a short chat pause only after big moments
 *   relaxed  (Leisurely) lots of time, and a chat pause after every turn
 * Measured with tools/check-pacing.js: a 6-player Sociable game must average under an hour.
 */
const PACE = {
  normal:   {slow: 1,    intro: T.INTRO, landed: T.LANDED, reveal: T.REVEAL, group: T.GROUP_REVEAL, mini: T.GROUP_REVEAL, chat: 0,     chatEveryTurn: false},
  sociable: {slow: 1.25, intro: 5500,    landed: 2000,     reveal: 8000,     group: 8000,           mini: 8000,           chat: 5000,  bigChat: 15000, chatEveryTurn: true},
  relaxed:  {slow: 1.8,  intro: 6500,    landed: 2400,     reveal: 10000,    group: 10000,          mini: 10000,          chat: 20000, chatEveryTurn: true},
};
const pace = room => PACE[room.settings.timerSpeed] || PACE.sociable;
const slow = room => pace(room).slow;
/** Something worth talking about happened this turn (earns a chat pause at Sociable pace). */
const bigMoment = room => { if (room.board) room.board.bigMoment = true; };
function setStep(room, step, now, ms) {
  const g = b(room);
  g.step = step; g.stepStartedAt = now;
  g.deadline = ms == null ? null : now + ms;
  g.version = (g.version || 0) + 1;
}
function banner(room, text, tone = 'info') { b(room).banner = {text, tone, at: b(room).version || 0}; }
function log(room, text) { const g = b(room); g.log = [text, ...(g.log || [])].slice(0, 6); }
function requireStep(room, ...steps) { if (!steps.includes(b(room).step)) fail('STEP', 'That is not available right now.'); }
function requireActive(room, id) { if (b(room).activeId !== id) fail('TURN', 'It is not your turn.'); }
function addBrains(room, id, n) { const p = player(room, id); if (p) p.brains = Math.max(0, (p.brains || 0) + n); }
function giveToken(room, id, cat) { const p = player(room, id); if (p && !p.tokens.includes(cat)) { p.tokens.push(cat); bigMoment(room); return true; } return false; }
function randomCategory(rng) { return L.CATEGORY_IDS[rng(L.CATEGORY_IDS.length)]; }
const online = room => room.players.filter(p => p.socketId);

/* ---------- Pub mode: "Sip or Skip" forfeits (adults only, off by default) ----------
 * Forfeits are only ever shown, never enforced: any drink counts, and anyone can skip.
 * `who` is a player id, or null for the whole table. No one is given more than SIP_CAP
 * sips in one turn. */
function forfeit(room, who, sips, text, tag = null) {
  if (!room.settings.pubMode) return;
  const g = b(room);
  g.forfeits = g.forfeits || [];
  g.sipCount = g.sipCount || {};
  if (who && sips) {
    const had = g.sipCount[who] || 0;
    sips = Math.max(0, Math.min(sips, SIP_CAP - had));
    if (!sips) return;
    g.sipCount[who] = had + sips;
  }
  g.forfeits.push({who: who || null, sips: sips || 0, text, ...(tag ? {tag} : {})});
}
const sipText = n => `${n} sip${n === 1 ? '' : 's'}`;

/* ---------- start ---------- */
function start(room, now = Date.now(), rng = crypto.randomInt) {
  if (room.players.length < 2) fail('PLAYERS', 'You need at least two players.');
  for (const p of room.players) { p.position = 0; p.brains = 0; p.sparks = 0; p.tokens = []; p.mateUsed = false; }
  const order = seats(room);
  room.phase = 'board';
  room.board = {
    step: 'intro', version: 0, turnNo: 0, startedAt: now,
    timeLimitAt: room.settings.timeLimit ? now + room.settings.timeLimit * 60_000 : null,
    activeId: order[0].id, usedQuestions: [], log: [], banner: null,
    dice: null, moveOptions: null, move: null, question: null, special: null, final: null,
    winnerId: null, standings: null, pausedAt: null,
  };
  banner(room, `Welcome to Smart Alec! ${order[0].name} goes first.`, 'big');
  setStep(room, 'intro', now, pace(room).intro);
}

function beginTurn(room, now) {
  const g = b(room);
  g.turnNo += 1;
  g.miniResult = null;
  g.dice = null; g.moveOptions = null; g.move = null; g.question = null; g.special = null; g.final = null;
  g.forfeits = []; g.sipCount = {}; g.fact = null; g.water = false;
  const p = player(room, g.activeId);
  const canFinal = p.tokens.length >= required(room);
  banner(room, canFinal ? `${p.name} has every token they need. Roll, or go for Smart Alec?` : `${p.name}'s turn. Roll the die!`);
  setStep(room, 'turn', now, Math.round(T.ROLL * slow(room)));
}

function nextPlayer(room) {
  const order = seats(room);
  const i = order.findIndex(p => p.id === b(room).activeId);
  return order[(i + 1) % order.length].id;
}

function endTurn(room, now, text) {
  if (text) { banner(room, text); log(room, text); }
  // A chat pause after big moments (every turn at Leisurely pace). Phones can vote
  // "We're ready" and the TV host can continue early; otherwise it moves on by itself.
  const g = b(room), pc = pace(room);
  const moment = Boolean(g.bigMoment);
  const chat = pc.chat > 0 && (pc.chatEveryTurn || moment);
  g.bigMoment = false;
  g.chat = chat ? {ready: []} : null;
  // Something to talk about while the table catches its breath.
  g.fact = chat && FUN_FACTS.length ? FUN_FACTS[crypto.randomInt(FUN_FACTS.length)] : null;
  // Pub mode: Alec reminds everyone to drink some water now and then.
  if (room.settings.pubMode) {
    g.lastWaterAt = g.lastWaterAt ?? g.startedAt;
    if (now - g.lastWaterAt >= T.WATER_EVERY) { g.water = true; g.lastWaterAt = now; }
  }
  setStep(room, 'turnEnd', now, chat ? (moment ? (pc.bigChat || pc.chat) : pc.chat) : T.TURN_END);
}

function afterTurnEnd(room, now) {
  const g = b(room);
  g.chat = null;
  if (g.timeLimitAt && now >= g.timeLimitAt) return finishGame(room, now, null, 'time');
  g.activeId = nextPlayer(room);
  beginTurn(room, now);
}

/* ---------- rolling and moving ---------- */
function catchUp(room, p) {
  const leader = Math.max(...room.players.map(x => x.tokens.length));
  return room.settings.quickGame ? (p.tokens.length <= 1 && leader >= 3) : (p.tokens.length <= 2 && leader >= 5);
}

function roll(room, id, now, rng = crypto.randomInt) {
  requireStep(room, 'turn'); requireActive(room, id);
  doRoll(room, now, rng);
}
function doRoll(room, now, rng) {
  const g = b(room), p = player(room, g.activeId);
  const dice = catchUp(room, p) ? [rng(6) + 1, rng(6) + 1] : [rng(6) + 1];
  g.dice = dice;
  const seen = new Set();
  g.moveOptions = [];
  for (const steps of [...new Set(dice)].sort((x, y) => x - y)) {
    for (const dir of [1, -1]) {
      const to = L.target(p.position, steps, dir);
      const key = to;
      if (seen.has(key)) continue;
      seen.add(key);
      g.moveOptions.push({steps, dir, target: to, type: L.SPACES[to].type});
    }
  }
  banner(room, dice.length > 1 ? `${p.name} rolls ${dice[0]} and ${dice[1]} (catch-up dice). Pick one!` : `${p.name} rolls a ${dice[0]}. Which way?`);
  setStep(room, 'direction', now, Math.round(T.DIRECTION * slow(room)));
}

function pickMove(room, index, now) {
  const g = b(room), p = player(room, g.activeId);
  // Only a real list position counts: names like "length" or "constructor"
  // would otherwise resolve to array properties and corrupt the board.
  const opt = Number.isInteger(index) && Array.isArray(g.moveOptions) && Object.hasOwn(g.moveOptions, index) ? g.moveOptions[index] : null;
  if (!opt) fail('OPTION', 'Pick one of the spaces shown.');
  const path = [];
  for (let s = 1; s <= opt.steps; s++) path.push(L.target(p.position, s, opt.dir));
  const passed = L.passesGo(p.position, opt.steps, opt.dir);
  g.move = {playerId: p.id, from: p.position, to: opt.target, dir: opt.dir, steps: opt.steps, path};
  p.position = opt.target;
  if (passed) addBrains(room, p.id, BRAINS.PASS_GO);
  g.passedGo = passed;
  setStep(room, 'moving', now, T.MOVE_BASE + T.HOP * opt.steps);
}

function land(room, now, rng) {
  const g = b(room), p = player(room, g.activeId);
  const space = L.SPACES[p.position];
  g.landed = {index: space.index, type: space.type, kind: space.kind};
  const goNote = g.passedGo && space.type !== 'go' ? ' (+1 Brain for passing GO)' : '';
  if (space.kind === 'category') {
    banner(room, `${p.name} lands on ${catName(space.type)}${goNote}.`);
  } else if (space.kind === 'minigame') {
    banner(room, `${p.name} lands on a Mini-game${goNote}. Everyone plays!`);
  } else {
    banner(room, `${p.name} lands on ${space.name}!${goNote}`, 'big');
  }
  setStep(room, 'landed', now, pace(room).landed);
}

function resolveLanding(room, now, rng) {
  const g = b(room), p = player(room, g.activeId);
  const space = L.SPACES[p.position];
  if (space.kind === 'category') return askRisk(room, space.type, now);
  if (space.kind === 'minigame') return startMinigame(room, now, rng);
  return startSpecial(room, space.type, now, rng);
}

/* ---------- the active player's question ---------- */
function askRisk(room, category, now) {
  const g = b(room), p = player(room, g.activeId);
  g.question = {kind: 'turn', category, id: null, mode: null, forId: p.id, answers: {}, revealed: false};
  const owned = p.tokens.includes(category);
  banner(room, owned
    ? `${p.name} already has ${catName(category)}. Play Safe for 1 Brain, or Go Smart for 3?`
    : `${catName(category)} token up for grabs. Play Safe (A–D) or Go Smart (type it, +2 Brains)?`);
  setStep(room, 'risk', now, Math.round(T.RISK * slow(room)));
}

function chooseRisk(room, option, now, rng) {
  const g = b(room);
  if (!['safe', 'smart'].includes(option)) fail('OPTION', 'Choose Play Safe or Go Smart.');
  g.question.mode = option === 'smart' ? 'typed' : 'choice';
  g.question.id = Q.pick(room, g.question.category, rng);
  openQuestion(room, now);
  banner(room, option === 'smart' ? `${nameOf(room, g.activeId)} goes SMART. No options!` : `${nameOf(room, g.activeId)} plays it safe.`);
}

function askDirect(room, kind, category, mode, now, rng) {
  const g = b(room);
  g.question = {kind, category, id: Q.pick(room, category, rng), mode, forId: g.activeId, answers: {}, revealed: false};
  openQuestion(room, now);
}

/** How long everyone gets to read a question (shown alone, no options, no clock). */
function readingMs(item) {
  const words = String(item.q || '').trim().split(/\s+/).length;
  return Math.max(T.READ_MIN, Math.min(T.READ_MAX, T.READ_BASE + words * T.READ_PER_WORD));
}
/**
 * At Sociable and Leisurely pace every question is first read together: the TV shows
 * the question alone (and Alec reads it out), then the options and the clock appear.
 * Brisk pace keeps the original quick-fire start.
 */
function openQuestion(room, now, read = true) {
  const q = room.board.question;
  const item = Q.get(q.id);
  if (read && room.settings.timerSpeed !== 'normal') return setStep(room, 'reading', now, readingMs(item));
  if (q.participants) {
    // Lightning, Free-for-All and question Showdowns: everyone answers at once.
    return setStep(room, 'group', now, Math.round(T.GROUP * slow(room)));
  }
  setStep(room, 'question', now, Math.round((q.mode === 'typed' ? T.ANSWER_TYPED : T.ANSWER_CHOICE) * slow(room)));
}

function awaitingPlayAlong(room, q) {
  return room.players.some(p => p.socketId && p.id !== q.forId && !q.along?.[p.id]);
}

function answerQuestion(room, id, payload, now) {
  const g = b(room), q = g.question;
  if (q.forId !== id) fail('TURN', 'This question is for the player whose turn it is.');
  if (q.answers[id]) fail('DONE', 'You have already answered.');
  let correct;
  if (q.mode === 'typed') {
    const text = typeof payload.text === 'string' ? payload.text.trim().slice(0, 80) : '';
    if (!text) fail('INPUT', 'Type an answer first.');
    correct = Q.markTyped(q.id, text);
    q.answers[id] = {text, correct, at: now};
  } else {
    const choice = payload.choice;
    const view = Q.get(q.id);
    if (!Number.isInteger(choice) || choice < 0 || choice >= view.opts.length) fail('INPUT', 'Pick A, B, C or D.');
    correct = choice === view.correct;
    q.answers[id] = {choice, correct, at: now};
  }
  if (room.settings.timerSpeed !== 'normal' && ['turn', 'jackpot'].includes(q.kind) && awaitingPlayAlong(room, q)) {
    g.deadline = Math.min(g.deadline, now + T.ALONG_LAST);
    g.version++;
    return;
  }
  revealQuestion(room, now);
}

/**
 * Everyone else can lock in an A-D answer while the active player is thinking.
 * Nothing is won for it unless the active player gets it wrong; then those answers
 * count straight away for the Bonus Steal, fastest first.
 */
function answerAlong(room, id, payload, now) {
  const q = b(room).question;
  if (!['turn', 'jackpot'].includes(q.kind)) fail('TURN', 'This question is for the player whose turn it is.');
  if (!player(room, id)) fail('TURN', 'You are not in this game.');
  if (q.mate === id) fail('TURN', 'You are helping out loud on this one.');
  q.along = q.along || {};
  if (q.along[id]) fail('DONE', 'You have already locked in.');
  const view = Q.get(q.id), choice = payload.choice;
  if (!Number.isInteger(choice) || choice < 0 || choice >= view.opts.length) fail('INPUT', 'Pick A, B, C or D.');
  q.along[id] = {choice, correct: choice === view.correct, at: now};
  b(room).version += 1;
  if (q.answers[q.forId] && !awaitingPlayAlong(room, q)) revealQuestion(room, now);
}

function revealQuestion(room, now) {
  const g = b(room), q = g.question, p = player(room, q.forId);
  const a = q.answers[p.id];
  const correct = Boolean(a && a.correct);
  q.revealed = correct || !['turn', 'jackpot'].includes(q.kind);
  q.result = correct ? 'right' : (a ? 'wrong' : 'timeout');
  // Learn the question's real difficulty: the active player's answer (a timeout
  // counts as wrong) and everyone's play-along answers.
  stats.record(q.id, correct);
  for (const al of Object.values(q.along || {})) stats.record(q.id, al.correct);
  let text;
  if (q.kind === 'turn') {
    if (correct) {
      const isNew = giveToken(room, p.id, q.category);
      if (q.mode === 'typed') addBrains(room, p.id, isNew ? BRAINS.SMART_NEW_BONUS : BRAINS.SMART_OWNED);
      else if (!isNew) addBrains(room, p.id, BRAINS.SAFE_OWNED);
      text = isNew
        ? `Correct! ${p.name} wins the ${catName(q.category)} token${q.mode === 'typed' ? ' and 2 Brains' : ''}.`
        : `Correct! ${p.name} earns ${q.mode === 'typed' ? BRAINS.SMART_OWNED : BRAINS.SAFE_OWNED} Brain${q.mode === 'typed' ? 's' : ''}.`;
    }
  } else if (q.kind === 'jackpot') {
    if (correct) {
      const isNew = giveToken(room, p.id, q.category);
      addBrains(room, p.id, BRAINS.JACKPOT);
      text = `Jackpot! ${p.name} gets ${isNew ? `the ${catName(q.category)} token and ` : ''}2 Brains.`;
    }
  } else if (q.kind === 'double') {
    const bet = g.special?.bet || 0;
    addBrains(room, p.id, correct ? bet : -bet);
    if (bet) bigMoment(room);
    text = correct ? `Doubled! ${p.name} wins ${bet} Brains.` : `Nothing! ${p.name} loses ${bet} Brains.`;
    if (!correct && bet) forfeit(room, p.id, 2, `${p.name}: ${sipText(2)} for losing the bet`, 'wrong');
    // "Will they get it?" bets from everyone watching.
    const backers = Object.entries(q.bets || {}).filter(([, yes]) => yes === correct).map(([pid]) => pid);
    for (const pid of backers) addBrains(room, pid, BRAINS.BET_RIGHT);
    q.betWinners = backers;
    for (const [pid, yes] of Object.entries(q.bets || {})) if (yes !== correct) forfeit(room, pid, 1, `${nameOf(room, pid)}: ${sipText(1)} for a bad bet`);
  }
  if (correct && q.mate) {
    addBrains(room, q.mate, BRAINS.MATE);
    text = `${text || 'Correct!'} ${nameOf(room, q.mate)} helped: +${BRAINS.MATE} Brain.`;
  }
  if (!correct && ['turn', 'jackpot'].includes(q.kind)) forfeit(room, p.id, 1, `${p.name}: ${sipText(1)}`, 'wrong');
  q.resultText = text || (q.result === 'timeout' ? `Time's up, ${p.name}!` : `Wrong, ${p.name}!`);
  banner(room, q.resultText, correct ? 'good' : 'bad');
  // The long hold is for seeing the answer. A miss that goes on to the Bonus Steal keeps the
  // answer secret, so that screen is short; the steal's own reveal gets the full hold.
  setStep(room, 'reveal', now, q.revealed ? pace(room).reveal : Math.min(pace(room).reveal, T.REVEAL + 700));
}

function afterReveal(room, now, rng) {
  const g = b(room), q = g.question;
  const stealable = (q.kind === 'turn' || q.kind === 'jackpot') && q.result !== 'right';
  // The mate who helped can't then steal the same question.
  const others = room.players.filter(p => p.id !== q.forId && p.id !== q.mate);
  if (stealable && others.length) {
    // Answers locked in while playing along count first, so they beat anyone who answers now.
    const answers = {};
    for (const [pid, a] of Object.entries(q.along || {})) if (others.some(p => p.id === pid)) answers[pid] = {...a};
    const mine = q.answers[q.forId];
    g.question = {kind: 'steal', category: q.category, id: q.id, mode: 'choice', forId: null, participants: others.map(p => p.id), answers, revealed: false, fromId: q.forId, fromAlong: Object.keys(answers),
      // Kept for the reveal ("who picked what") and for the "Allow it?" vote on a typed answer.
      fromChoice: mine?.choice ?? null, fromTyped: q.mode === 'typed' && mine?.text ? {text: mine.text, kind: q.kind} : null};
    banner(room, 'Up for grabs! Fastest correct answer steals 2 Brains.', 'big');
    setStep(room, 'steal', now, Math.round(T.STEAL * slow(room)));
    const waiting = others.filter(p => !answers[p.id] && p.socketId);
    if (!waiting.length) settleGroup(room, now);
    return;
  }
  if (q.kind === 'double' && q.result === 'wrong' && q.answers[q.forId]?.text && startAppeal(room, now, {text: q.answers[q.forId].text, kind: 'double'}, q.forId)) return;
  endTurn(room, now, q.resultText);
}

/* ---------- "Allow it?": the table votes on a typed answer that was marked wrong ---------- */
function startAppeal(room, now, typed, forId) {
  const g = b(room), q = g.question;
  const voters = online(room).filter(p => p.id !== forId);
  if (!voters.length) return false;
  q.revealed = true;
  q.appeal = {forId, text: typed.text, kind: typed.kind, votes: {}, outcome: null, resultBefore: q.resultText || ''};
  banner(room, `${nameOf(room, forId)} said “${typed.text}”. Allow it? Vote on your phones!`, 'big');
  setStep(room, 'appeal', now, T.APPEAL);
  return true;
}
function voteAppeal(room, id, allow, now) {
  const g = b(room), a = g.question?.appeal;
  if (!a || a.outcome) fail('STEP', 'There is nothing to vote on.');
  if (id === a.forId) fail('TURN', 'You cannot vote on your own answer.');
  if (!player(room, id)) fail('TURN', 'You are not in this game.');
  if (typeof allow !== 'boolean') fail('INPUT', 'Vote yes or no.');
  a.votes[id] = allow;
  g.version += 1;
  const voters = online(room).filter(p => p.id !== a.forId);
  if (voters.every(p => typeof a.votes[p.id] === 'boolean')) settleAppeal(room, now);
}
function settleAppeal(room, now) {
  const g = b(room), q = g.question, a = q.appeal, p = player(room, a.forId);
  const votes = Object.values(a.votes);
  const yes = votes.filter(Boolean).length, no = votes.length - yes;
  a.yes = yes; a.no = no;
  a.outcome = yes > no ? 'allowed' : 'denied';
  let text;
  if (a.outcome === 'allowed') {
    bigMoment(room);
    // The answer counts after all, so its "wrong answer" forfeit is cancelled.
    const cancelled = (g.forfeits || []).filter(f => f.tag === 'wrong' && f.who === a.forId);
    g.forfeits = (g.forfeits || []).filter(f => !cancelled.includes(f));
    for (const f of cancelled) if (g.sipCount?.[f.who]) g.sipCount[f.who] -= f.sips;
    if (a.kind === 'double') {
      const bet = g.special?.bet || 0;
      addBrains(room, p.id, bet * 2);   // give back the lost bet, then pay out
      text = `Allowed ${yes}–${no}! ${p.name} wins ${bet} Brains after all.`;
    } else {
      const isNew = giveToken(room, p.id, q.category);
      addBrains(room, p.id, isNew ? BRAINS.SMART_NEW_BONUS : BRAINS.SMART_OWNED);
      text = isNew ? `Allowed ${yes}–${no}! ${p.name} wins the ${catName(q.category)} token and 2 Brains.` : `Allowed ${yes}–${no}! ${p.name} earns ${BRAINS.SMART_OWNED} Brains.`;
    }
  } else {
    text = votes.length ? `Not allowed, ${no}–${yes}. Hard luck, ${p.name}!` : `Nobody voted, so it stands. Hard luck, ${p.name}!`;
  }
  q.resultText = text;
  banner(room, text, a.outcome === 'allowed' ? 'good' : 'bad');
  setStep(room, 'appealResult', now, pace(room).reveal);
}

/* ---------- group questions: Bonus Steal, Lightning, Free-for-All, Showdown ---------- */
function startGroup(room, kind, category, participants, now, rng) {
  const g = b(room);
  g.question = {kind, category, id: Q.pick(room, category, rng), mode: 'choice', forId: null, participants, answers: {}, revealed: false};
  const labels = {
    lightning: 'Lightning Round! Everyone who is right scores. Fastest three get 3, 2 and 1 Brains.',
    freeforall: 'Free-for-All! Fastest right answer wins 3 Brains, everyone else who is right gets 1.',
    showdown: `Showdown: ${participants.map(id => nameOf(room, id)).join(' v ')}. Fastest correct takes 4 Brains!`,
  };
  banner(room, labels[kind] || 'Everyone answers!', 'big');
  openQuestion(room, now);
}

function answerGroup(room, id, payload, now) {
  const q = b(room).question;
  if (!q.participants.includes(id)) fail('TURN', 'You are not in this one.');
  if (q.answers[id]) fail('DONE', 'You have already answered.');
  const view = Q.get(q.id);
  const choice = payload.choice;
  if (!Number.isInteger(choice) || choice < 0 || choice >= view.opts.length) fail('INPUT', 'Pick A, B, C or D.');
  q.answers[id] = {choice, correct: choice === view.correct, at: now};
  const online = q.participants.filter(pid => player(room, pid)?.socketId || q.answers[pid]);
  if (q.participants.every(pid => q.answers[pid]) || online.every(pid => q.answers[pid])) settleGroup(room, now);
}

function rankCorrect(q) {
  return Object.entries(q.answers).filter(([, a]) => a.correct).sort((x, y) => x[1].at - y[1].at).map(([id]) => id);
}

function settleGroup(room, now) {
  const g = b(room), q = g.question;
  q.revealed = true;
  const ranked = rankCorrect(q);
  // Record group answers. In a steal, play-along answers were already counted.
  for (const [pid, a] of Object.entries(q.answers)) if (!(q.kind === 'steal' && q.fromAlong && q.fromAlong.includes(pid))) stats.record(q.id, a.correct);
  const awards = {};
  const give = (id, n) => { if (id && n) { addBrains(room, id, n); awards[id] = (awards[id] || 0) + n; } };
  let text;
  const rest = ranked.length > 3 ? ` Everyone else who got it: +${BRAINS.GROUP_RIGHT}.` : '';
  if (q.kind === 'steal') {
    give(ranked[0], BRAINS.STEAL_FIRST); give(ranked[1], BRAINS.STEAL_SECOND);
    text = ranked.length ? `${nameOf(room, ranked[0])} steals 2 Brains${ranked[1] ? `, ${nameOf(room, ranked[1])} gets 1` : ''}.` : 'Nobody got it!';
    if (ranked.length) forfeit(room, null, 0, `${nameOf(room, ranked[0])} hands out ${sipText(2)}`);
  } else if (q.kind === 'lightning') {
    // Everyone who is right scores; the fastest three score more. Slow readers still get something.
    ranked.forEach((id, i) => give(id, BRAINS.LIGHTNING[i] ?? BRAINS.GROUP_RIGHT));
    text = ranked.length ? ranked.slice(0, 3).map((id, i) => `${nameOf(room, id)} +${BRAINS.LIGHTNING[i]}`).join(', ') + '.' + rest : 'Nobody got it!';
  } else if (q.kind === 'freeforall') {
    ranked.forEach((id, i) => give(id, i === 0 ? BRAINS.FREE_FOR_ALL : BRAINS.GROUP_RIGHT));
    text = ranked.length ? `${nameOf(room, ranked[0])} wins 3 Brains!${ranked.length > 1 ? ` Everyone else who got it: +${BRAINS.GROUP_RIGHT}.` : ''}` : 'Nobody got it!';
  } else if (q.kind === 'showdown') {
    const [winner] = ranked;
    if (winner) {
      const loser = q.participants.find(id => id !== winner);
      const lp = player(room, loser);
      const take = Math.min(BRAINS.SHOWDOWN, lp.brains || 0);
      addBrains(room, loser, -take);
      give(winner, Math.max(take, take === 0 ? BRAINS.SHOWDOWN_FLOOR : take));
      text = take ? `${nameOf(room, winner)} wins the Showdown and takes ${take} Brains from ${lp.name}!` : `${nameOf(room, winner)} wins the Showdown! +${BRAINS.SHOWDOWN_FLOOR} Brains.`;
    } else text = 'Showdown ends level. Nobody got it!';
  }
  if (!ranked.length) forfeit(room, null, 1, `Nobody got it: everyone takes ${sipText(1)}`);
  q.awards = awards;
  q.resultText = text;
  banner(room, text, ranked.length ? 'good' : 'bad');
  if (ranked.length) bigMoment(room);
  setStep(room, 'groupReveal', now, pace(room).group);
}

/* ---------- special spaces ---------- */
function startSpecial(room, type, now, rng) {
  const g = b(room), p = player(room, g.activeId);
  g.special = {type};
  const others = room.players.filter(x => x.id !== p.id);
  switch (type) {
    case 'go': {
      const missing = L.CATEGORY_IDS.filter(c => !p.tokens.includes(c));
      if (p.brains >= BRAINS.TOKEN_PRICE && missing.length && p.tokens.length < required(room)) {
        g.special.options = missing.map(c => ({category: c, label: `Buy ${catName(c)}`})).concat([{skip: true, label: 'Keep my Brains'}]);
        banner(room, `${p.name} can buy a token for 10 Brains.`);
        return setStep(room, 'special', now, Math.round(T.CHOOSE * slow(room)));
      }
      return endTurn(room, now, `${p.name} lands on GO. +1 Brain.`);
    }
    case 'smartalec': {
      const options = [];
      for (const o of others) for (const c of o.tokens) if (!p.tokens.includes(c)) options.push({targetId: o.id, category: c, label: `${catName(c)} from ${o.name}`});
      if (!options.length) { addBrains(room, p.id, BRAINS.NO_STEAL_TARGET); return endTurn(room, now, `Nothing to steal! ${p.name} gets 2 Brains instead.`); }
      g.special.options = options;
      banner(room, `Smart Alec! ${p.name} steals a token.`, 'big');
      return setStep(room, 'special', now, Math.round(T.CHOOSE * slow(room)));
    }
    case 'double': {
      if (!p.brains) return endTurn(room, now, `${p.name} has no Brains to bet. Next!`);
      const max = Math.min(BRAINS.BET_MAX, p.brains);
      g.special.options = [{bet: 0, label: 'No bet'}].concat(Array.from({length: max}, (_, i) => ({bet: i + 1, label: `Bet ${i + 1}`})));
      banner(room, `Double or Nothing! How many Brains will ${p.name} bet?`, 'big');
      return setStep(room, 'special', now, Math.round(T.CHOOSE * slow(room)));
    }
    case 'freeforall':
      return startGroup(room, 'freeforall', randomCategory(rng), room.players.map(x => x.id), now, rng);
    case 'shortcut': {
      g.special.options = L.SPECIALS.filter(s => s.id !== 'shortcut').map(s => ({index: s.index, label: s.name}));
      banner(room, `Shortcut! ${p.name} jumps to any special space.`, 'big');
      return setStep(room, 'special', now, Math.round(T.CHOOSE * slow(room)));
    }
    case 'swap': {
      g.special.options = others.map(o => ({targetId: o.id, label: `Swap with ${o.name}`})).concat([{skip: true, label: 'Stay put'}]);
      banner(room, `Swap! ${p.name} can swap places with anyone.`, 'big');
      return setStep(room, 'special', now, Math.round(T.CHOOSE * slow(room)));
    }
    case 'jackpot': {
      const category = randomCategory(rng);
      banner(room, `Pot Luck Jackpot: ${catName(category)}! Right answer wins the token and 2 Brains.`, 'big');
      return askDirect(room, 'jackpot', category, 'choice', now, rng);
    }
    case 'showdown': {
      g.special.options = others.map(o => ({targetId: o.id, label: `Challenge ${o.name}`}));
      banner(room, `Showdown! ${p.name} picks an opponent.`, 'big');
      return setStep(room, 'special', now, Math.round(T.CHOOSE * slow(room)));
    }
    default:
      return endTurn(room, now);
  }
}

function chooseSpecial(room, index, now, rng) {
  const g = b(room), sp = g.special, p = player(room, g.activeId);
  const opt = Number.isInteger(index) && Array.isArray(sp.options) && Object.hasOwn(sp.options, index) ? sp.options[index] : null;
  if (!opt) fail('OPTION', 'Pick one of the options.');
  sp.chosen = index;
  switch (sp.type) {
    case 'go':
      if (opt.skip) return endTurn(room, now, `${p.name} keeps their Brains.`);
      addBrains(room, p.id, -BRAINS.TOKEN_PRICE);
      giveToken(room, p.id, opt.category);
      return endTurn(room, now, `${p.name} buys the ${catName(opt.category)} token!`);
    case 'smartalec': {
      const victim = player(room, opt.targetId);
      victim.tokens = victim.tokens.filter(c => c !== opt.category);
      giveToken(room, p.id, opt.category);
      bigMoment(room);
      return endTurn(room, now, `${p.name} steals ${catName(opt.category)} from ${victim.name}!`);
    }
    case 'double':
      if (!opt.bet) return endTurn(room, now, `${p.name} plays it cool. No bet.`);
      sp.bet = opt.bet;
      banner(room, `${p.name} bets ${opt.bet}. Type the answer!`, 'big');
      return askDirect(room, 'double', randomCategory(rng), 'typed', now, rng);
    case 'shortcut': {
      g.move = {playerId: p.id, from: p.position, to: opt.index, dir: 0, steps: 0, path: [opt.index], jump: true};
      p.position = opt.index;
      g.passedGo = false;
      if (opt.index === 0) addBrains(room, p.id, BRAINS.PASS_GO);
      return setStep(room, 'moving', now, T.MOVE_BASE + 500);
    }
    case 'swap': {
      if (opt.skip) return endTurn(room, now, `${p.name} stays put.`);
      const other = player(room, opt.targetId);
      [p.position, other.position] = [other.position, p.position];
      g.move = {playerId: p.id, swapWith: other.id, jump: true, path: [], steps: 0, dir: 0, from: other.position, to: p.position};
      return endTurn(room, now, `${p.name} swaps places with ${other.name}!`);
    }
    case 'showdown':
      return startShowdown(room, opt.targetId, now, rng);
    default:
      return endTurn(room, now);
  }
}

/* ---------- NOGGIN mini-games and Showdowns ----------
 * The NOGGIN engines run unchanged. They keep their state in room.board.minigame
 * or room.board.showdown and call finishTurn() when they end. NOGGIN pays out
 * "Sparks"; Smart Alec ignores those and pays Brains by its own rules instead. */
// Weighted towards the games that get people talking and laughing (create: drawing,
// captions, fibs; together: mind-meld, majority rules...) over pure reflex games.
const MINI_CATEGORIES = ['speed', 'brain', 'create', 'create', 'together', 'together'];
const NOGGIN_KINDS = Object.keys(SHOWDOWN_KINDS).map(Number);   // corner indexes 6, 10, 18, 22
function gameTitle(room, game) { return game.title || (phase3.SPECS[game.id] ? phase3.titleFor(room, game.id) : phase4.SPECS[game.id]?.name) || 'Mini-game'; }
function syncSparks(room) { for (const p of room.players) p.sparks = p.brains || 0; }
function startMinigame(room, now, rng) {
  const g = b(room);
  syncSparks(room);
  const category = MINI_CATEGORIES[rng(MINI_CATEGORIES.length)];
  g.seenGames = g.seenGames || [];
  (category === 'speed' || category === 'brain' ? phase3 : phase4).start(room, category, now, rng);
  holdFirstBriefing(room, g.minigame.id, now);
  g.seenGames.push(g.minigame.id); g.lastGame = g.minigame.id;
  g.question = null;
  g.version += 1;
  banner(room, `Mini-game: ${gameTitle(room, g.minigame)}!`, 'big');
}
function startShowdown(room, opponentId, now, rng) {
  const g = b(room);
  syncSparks(room);
  g.landing = NOGGIN_KINDS[rng(NOGGIN_KINDS.length)];
  phase5.start(room, 'corner', now, opponentId, rng);
  holdFirstBriefing(room, g.showdown.kind, now);
  g.version += 1;
  banner(room, `Showdown: ${g.showdown.title}! ${nameOf(room, g.activeId)} v ${nameOf(room, opponentId)}.`, 'big');
}
/** Called by a NOGGIN engine when its game ends. `game` is the game state captured just before. */
function finishNoggin(room, now, winners, game, kind) {
  const g = b(room);
  g.minigame = null; g.showdown = null;
  game = {...game, title: gameTitle(room, game)};
  const won = [...new Set(winners || [])].filter(id => room.players.some(p => p.id === id));
  const awards = {};
  const give = (id, n) => { if (id && n) { addBrains(room, id, n); awards[id] = (awards[id] || 0) + n; } };
  let text;
  if (kind === 'showdown') {
    const [winner] = won.length === 1 ? won : [];
    if (winner) {
      const loser = game.participants.find(id => id !== winner);
      const take = Math.min(BRAINS.SHOWDOWN, player(room, loser)?.brains || 0);
      addBrains(room, loser, -take);
      give(winner, take || BRAINS.SHOWDOWN_FLOOR);
      if (take) awards[loser] = -take;
      forfeit(room, loser, 2, `${nameOf(room, loser)}: ${sipText(2)} for losing the Showdown`);
      for (const [pid, pick] of Object.entries(game.cheers || {})) if (pick === winner) give(pid, BRAINS.SPOTLIGHT_PICK);
      text = `${nameOf(room, winner)} wins ${game.title}${take ? ` and takes ${take} Brains from ${nameOf(room, loser)}` : ` and gets ${BRAINS.SHOWDOWN_FLOOR} Brains`}!`;
    } else text = `${game.title} ends in a draw. Nobody loses Brains.`;
  } else {
    for (const id of won) give(id, BRAINS.MINIGAME_WIN);
    text = won.length ? `${game.title}: ${won.map(id => nameOf(room, id)).join(' & ')} win${won.length === 1 ? 's' : ''} ${BRAINS.MINIGAME_WIN} Brains!` : `${game.title}: no winner this time.`;
  }
  g.miniResult = {kind, title: game.title, text, awards, highlights: game.highlights || []};
  banner(room, text, won.length ? 'good' : 'bad');
  bigMoment(room);
  setStep(room, 'miniResult', now, pace(room).mini);
}
const finishMinigameFor = game => (room, now, text, winners) => finishNoggin(room, now, winners, game, 'minigame');
const finishShowdownFor = game => (room, now, text, winners) => finishNoggin(room, now, winners, game, 'showdown');
function holdFirstBriefing(room, id, now) {
  const g = room.board;
  g.briefedGames ||= [];
  if (!room.settings.guidedIntros || g.briefedGames.includes(id)) return;
  g.briefedGames.push(id);
  g.awaitingStart = true;
  g.briefingUntil = now + Math.round(T.BRIEFING * pace(room).slow);
}

function startActivity(room, now) {
  const g = room.board;
  if (!g.awaitingStart) fail('STEP', 'This activity has already started.');
  const m = g.minigame || g.showdown;
  const delta = now - (m.introUntil || m.openAt);
  for (const key of ['deadline', 'openAt', 'introUntil', 'hardStop', 'stageStarted', 'startedAt']) {
    if (Number.isFinite(m[key])) m[key] += delta;
  }
  for (const key of ['readyAt', 'flashEndsAt', 'revealAt']) {
    if (Number.isFinite(m.display?.[key])) m.display[key] += delta;
  }
  g.deadline = m.deadline;
  g.awaitingStart = false;
  g.briefingUntil = null;
  nogginTick(room, now, crypto.randomInt);
  g.version++;
}

function nogginTick(room, now, rng) {
  if (room.board.awaitingStart) {
    if (!Number.isFinite(room.board.briefingUntil) || now < room.board.briefingUntil) return false;
    startActivity(room, now);
    return true;
  }
  const g = b(room);
  if (g.step === 'showdown' && g.showdown) return phase5.tick(room, now, finishShowdownFor(g.showdown)) || false;
  if (g.step === 'minigame' && g.minigame) {
    const m = g.minigame;
    return (phase4.SPECS[m.id] ? phase4.tick(room, now, finishMinigameFor(m), rng) : phase3.tick(room, now, finishMinigameFor(m), rng)) || false;
  }
  return false;
}
function minigameInput(room, id, value, roundKey, now = Date.now()) {
  const g = b(room);
  if (g.step === 'showdown' && g.showdown) return phase5.submit(room, id, value, roundKey, now, finishShowdownFor(g.showdown));
  if (g.step !== 'minigame' || !g.minigame) fail('STEP', 'No mini-game is running.');
  const m = g.minigame;
  return phase4.SPECS[m.id] ? phase4.submit(room, id, value, roundKey, now, finishMinigameFor(m)) : phase3.submit(room, id, value, roundKey, now);
}
function minigameDraw(room, id, points, roundKey, now = Date.now()) {
  if (b(room).step !== 'minigame') fail('STEP', 'No drawing game is running.');
  return phase4.draw(room, id, points, roundKey, now);
}
/** Testing only: start a named NOGGIN game for the active player straight away. */
function debugStart(room, what, now = Date.now(), rng = crypto.randomInt) {
  const g = b(room);
  g.question = null; g.special = null; g.final = null;
  syncSparks(room);
  const kinds = {buzzer: 6, tug: 10, bid: 18, nerve: 22};
  if (kinds[what]) {
    g.landing = kinds[what];
    const other = room.players.find(p => p.id !== g.activeId);
    phase5.start(room, 'corner', now, other.id, rng);
    holdFirstBriefing(room, what, now);
    return;
  }
  const spec = phase3.SPECS[what] || phase4.SPECS[what];
  if (!spec) fail('GAME', 'Unknown game.');
  (phase4.SPECS[what] ? phase4 : phase3).start(room, spec.category, now, rng, what);
  holdFirstBriefing(room, what, now);
}
function cheer(room, id, targetId) { return phase5.cheer(room, id, targetId); }
function decideBid(room, accept, now = Date.now()) {
  const g = b(room);
  if (!g.showdown) fail('STEP', 'Nothing to judge.');
  return phase5.decideBid(room, accept, now, finishShowdownFor(g.showdown));
}

function defaultSpecial(room) {
  const sp = b(room).special;
  const opts = sp.options || [];
  if (sp.type === 'go' || sp.type === 'swap' || sp.type === 'double') return opts.findIndex(o => o.skip || o.bet === 0);
  return 0;
}

/* ---------- the Final Round ---------- */
function goFinal(room, id, now, rng) {
  requireStep(room, 'turn'); requireActive(room, id);
  const g = b(room), p = player(room, id);
  if (p.tokens.length < required(room)) fail('FINAL', 'Collect every token first.');
  const cats = room.settings.quickGame ? shuffle(p.tokens.slice(), rng).slice(0, 4) : shuffle(L.CATEGORY_IDS.slice(), rng);
  // Win with all but one right: 5 of 6 (Quick Game: 3 of 4). Missing two ends it early.
  g.final = {playerId: id, categories: cats, ids: cats.map(c => Q.pick(room, c, rng, {finalRound: true})), index: 0, results: [], predictions: {}, outcome: null, need: cats.length - 1};
  banner(room, `${p.name} goes for SMART ALEC! Everyone else: how many will they get right?`, 'big');
  setStep(room, 'predict', now, T.PREDICT);
}

function shuffle(list, rng) { for (let i = list.length - 1; i > 0; i--) { const j = rng(i + 1); [list[i], list[j]] = [list[j], list[i]]; } return list; }

function predict(room, id, n, now) {
  const f = b(room).final;
  if (id === f.playerId) fail('TURN', 'You cannot predict your own Final Round.');
  if (!Number.isInteger(n) || n < 0 || n > f.ids.length) fail('INPUT', 'Pick a number.');
  f.predictions[id] = n;
  const others = room.players.filter(p => p.id !== f.playerId && p.socketId);
  if (others.every(p => Number.isInteger(f.predictions[p.id]))) startFinal(room, now);
}

function startFinal(room, now) {
  const f = b(room).final;
  const total = room.settings.quickGame ? T.FINAL_QUICK : T.FINAL_FULL;
  f.startedAt = now;
  banner(room, `${nameOf(room, f.playerId)}: ${f.ids.length} questions, ${total / 1000} seconds. Get ${f.need} right. GO!`, 'big');
  setStep(room, 'final', now, Math.round(total * slow(room)));
}

function answerFinal(room, id, payload, now) {
  const f = b(room).final;
  if (id !== f.playerId) fail('TURN', 'This is not your Final Round.');
  const q = Q.get(f.ids[f.index]);
  const choice = payload.choice;
  if (!Number.isInteger(choice) || choice < 0 || choice >= q.opts.length) fail('INPUT', 'Pick A, B, C or D.');
  const correct = choice === q.correct;
  f.results.push({choice, correct});
  stats.record(f.ids[f.index], correct);
  f.index += 1;
  const misses = f.results.filter(r => !r.correct).length;
  if (misses > f.ids.length - f.need) return finishFinal(room, now);   // can no longer reach the target
  if (f.index >= f.ids.length) return finishFinal(room, now);
  b(room).version += 1;
}

/** Ends the Final Round: a win needs f.need right. A failed attempt costs nothing but the turn. */
function finishFinal(room, now) {
  const g = b(room), f = g.final, p = player(room, f.playerId);
  const score = f.results.filter(r => r.correct).length;
  f.outcome = score >= f.need ? 'win' : 'lose';
  f.score = score;
  f.missed = null;
  for (const [pid, n] of Object.entries(f.predictions)) if (n === score) addBrains(room, pid, BRAINS.PREDICT_EXACT);
  if (f.outcome === 'lose') {
    bigMoment(room);
    forfeit(room, p.id, 0, `Alec’s forfeit: ${p.name} ${FINAL_FORFEITS[crypto.randomInt(FINAL_FORFEITS.length)]}`);
    banner(room, `So close! ${p.name} got ${score} of ${f.ids.length} and needed ${f.need}. Try again next turn!`, 'bad');
  } else {
    banner(room, score === f.ids.length ? `${score} out of ${score}! ${p.name} is SMART ALEC!` : `${score} out of ${f.ids.length}! ${p.name} is SMART ALEC!`, 'big');
  }
  setStep(room, 'finalResult', now, T.FINAL_RESULT);
}

/* ---------- end of game ---------- */
function standings(room) {
  return [...room.players].sort((x, y) => y.tokens.length - x.tokens.length || y.brains - x.brains || x.seat - y.seat)
    .map((p, i) => ({id: p.id, place: i + 1, tokens: p.tokens.length, brains: p.brains}));
}
function finishGame(room, now, winnerId, reason) {
  const g = b(room);
  g.standings = standings(room);
  g.winnerId = winnerId || g.standings[0].id;
  g.endReason = reason;
  g.endedAt = now;
  room.phase = 'over';
  g.forfeits = [];
  if (room.settings.pubMode) forfeit(room, null, 0, `${nameOf(room, g.winnerId)} hands out a sip to everyone. Cheers!`);
  banner(room, reason === 'time' ? `Time's up! ${nameOf(room, g.winnerId)} wins on tokens.` : `${nameOf(room, g.winnerId)} is crowned SMART ALEC!`, 'big');
  setStep(room, 'over', now, null);
}

/* ---------- player actions ---------- */
function choose(room, id, payload = {}, now = Date.now(), rng = crypto.randomInt) {
  const g = b(room);
  const step = g.step;
  if (payload.action === 'final') return goFinal(room, id, now, rng);
  if (step === 'appeal') return voteAppeal(room, id, payload.option === 'yes' ? true : payload.option === 'no' ? false : null, now);
  if (payload.action === 'bet') return placeBet(room, id, payload.option, now);
  if (payload.action === 'mate') return askMate(room, id, payload.option, now);
  if (step === 'direction') { requireActive(room, id); return pickMove(room, payload.option, now); }
  if (step === 'risk') { requireActive(room, id); return chooseRisk(room, payload.option, now, rng); }
  if (step === 'special') { requireActive(room, id); return chooseSpecial(room, payload.option, now, rng); }
  if (step === 'predict') return predict(room, id, payload.option, now);
  fail('STEP', 'That is not available right now.');
}

function answer(room, id, payload = {}, now = Date.now()) {
  const step = b(room).step;
  if (step === 'reading') fail('STEP', 'Read it first: the options appear in a moment.');
  if (['question','steal','group'].includes(step) && now > b(room).deadline) fail('LATE', 'Time is up.');
  if (step === 'question') return b(room).question.forId === id ? answerQuestion(room, id, payload, now) : answerAlong(room, id, payload, now);
  if (step === 'steal' || step === 'group') return answerGroup(room, id, payload, now);
  if (step === 'final') return answerFinal(room, id, payload, now);
  fail('STEP', 'There is no question to answer right now.');
}

/** "Will they get it?": on Double or Nothing, everyone watching bets yes or no before the answer. */
function placeBet(room, id, option, now) {
  const g = b(room), q = g.question;
  if (!q || q.kind !== 'double' || !['reading', 'question'].includes(g.step)) fail('STEP', 'Betting is closed.');
  if (id === q.forId) fail('TURN', 'You cannot bet on yourself.');
  if (!player(room, id)) fail('TURN', 'You are not in this game.');
  if (!['yes', 'no'].includes(option)) fail('INPUT', 'Bet yes or no.');
  q.bets = q.bets || {};
  if (q.bets[id] !== undefined) fail('DONE', 'You have already bet.');
  q.bets[id] = option === 'yes';
  g.version += 1;
}
/**
 * Ask a mate: once per game, the player answering can pick someone to confer with out loud.
 * The clock gets a little longer, and if the answer is right the mate gets a Brain too.
 * `option` is the mate's seat number.
 */
function askMate(room, id, option, now) {
  const g = b(room), q = g.question, p = player(room, id);
  if (!q || !['turn', 'jackpot', 'double'].includes(q.kind) || !['reading', 'question'].includes(g.step)) fail('STEP', 'You can only ask a mate during your own question.');
  if (q.forId !== id) fail('TURN', 'Only the player answering can ask a mate.');
  if (q.answers[id]) fail('DONE', 'You have already answered.');
  if (p.mateUsed) fail('DONE', 'You have already used Ask a mate this game.');
  if (q.mate) fail('DONE', 'You already have a mate on this one.');
  const mate = room.players.find(x => x.seat === option && x.id !== id);
  if (!mate) fail('OPTION', 'Pick someone to ask.');
  p.mateUsed = true;
  q.mate = mate.id;
  if (q.along?.[mate.id]) delete q.along[mate.id];   // they confer now instead of playing along
  if (g.step === 'question') g.deadline += T.MATE_EXTRA;
  banner(room, `${p.name} asks ${mate.name} for help. Confer out loud!`, 'big');
  g.version += 1;
}

/* ---------- the clock ---------- */
function onDeadline(room, now, rng) {
  const g = b(room);
  switch (g.step) {
    case 'intro': return beginTurn(room, now);
    case 'turn': return doRoll(room, now, rng);
    case 'direction': return pickMove(room, 0, now);
    case 'moving': return g.special?.type === 'shortcut' ? startSpecialAfterJump(room, now, rng) : land(room, now, rng);
    case 'landed': return resolveLanding(room, now, rng);
    case 'risk': return chooseRisk(room, 'safe', now, rng);
    case 'reading': return openQuestion(room, now, false);
    case 'appeal': return settleAppeal(room, now);
    case 'appealResult': return endTurn(room, now, g.question?.resultText);
    case 'question': return revealQuestion(room, now);
    case 'reveal': return afterReveal(room, now, rng);
    case 'steal': case 'group': return settleGroup(room, now);
    case 'groupReveal': {
      // A typed answer marked wrong: once the steal is over and the answer is shown, the table can overrule the marking.
      const ft = g.question?.kind === 'steal' && g.question.fromTyped;
      if (ft && startAppeal(room, now, ft, g.question.fromId)) return undefined;
      return endTurn(room, now, g.question?.resultText);
    }
    case 'miniResult': return endTurn(room, now, g.miniResult?.text);
    case 'special': return chooseSpecial(room, Math.max(0, defaultSpecial(room)), now, rng);
    case 'predict': return startFinal(room, now);
    case 'final': return finishFinal(room, now);
    case 'finalResult': return g.final.outcome === 'win' ? finishGame(room, now, g.final.playerId, 'final') : endTurn(room, now);
    case 'turnEnd': return afterTurnEnd(room, now);
    default: return undefined;
  }
}

function startSpecialAfterJump(room, now, rng) {
  const g = b(room), p = player(room, g.activeId);
  const space = L.SPACES[p.position];
  g.special = null;
  banner(room, `${p.name} takes the Shortcut to ${space.name}!`, 'big');
  if (space.type === 'go') return startSpecial(room, 'go', now, rng);
  setStep(room, 'landed', now, pace(room).landed);
}

function tick(room, now = Date.now(), rng = crypto.randomInt) {
  if (room.phase !== 'board' || !room.board) return false;
  const g = b(room);
  if (Number.isFinite(g.pausedAt)) return false;
  if (g.step === 'minigame' || g.step === 'showdown') return nogginTick(room, now, rng);
  let changed = false;
  for (let guard = 0; guard < 4 && g.deadline && now >= g.deadline; guard++) {
    onDeadline(room, now, rng);
    changed = true;
    if (room.phase !== 'board' || g.step === 'minigame' || g.step === 'showdown') break;
  }
  return changed;
}

/**
 * A phone votes "We're ready" during a chat pause. When more than half of the
 * connected players are ready, the next turn starts.
 */
function playerReady(room, id, now) {
  const g = b(room);
  if (!g || room.phase !== 'board') fail('PHASE', 'There is no running game.');
  if (Number.isFinite(g.pausedAt)) fail('PAUSED', 'The game is paused.');
  requireStep(room, 'turnEnd');
  if (!g.chat) fail('STEP', 'The next turn is already starting.');
  if (!player(room, id)) fail('TURN', 'You are not in this game.');
  if (!g.chat.ready.includes(id)) g.chat.ready.push(id);
  g.version += 1;
  if (g.chat.ready.length >= readyNeeded(room)) afterTurnEnd(room, now);
}
const readyNeeded = room => Math.floor(Math.max(1, room.players.filter(p => p.socketId).length) / 2) + 1;

/** Advance only from the safe between-turn conversation screen. */
function hostNextTurn(room, now) {
  if (!room.board || room.phase !== 'board') fail('PHASE', 'There is no running game.');
  if (Number.isFinite(room.board.pausedAt)) fail('PAUSED', 'Resume before starting the next turn.');
  requireStep(room, 'turnEnd');
  afterTurnEnd(room, now);
}

function hostPause(room, now) {
  const g = b(room);
  if (!g || room.phase !== 'board') fail('PHASE', 'Nothing to pause.');
  if (Number.isFinite(g.pausedAt)) return;
  g.pausedAt = now; g.pauseKind = 'host'; g.remaining = g.deadline ? Math.max(0, g.deadline - now) : null;
  g.version += 1;
}
function hostResume(room, now) {
  const g = b(room);
  if (!g || !Number.isFinite(g.pausedAt)) return;
  const delta = Math.max(0, now - g.pausedAt);
  if (g.remaining != null) g.deadline = now + g.remaining;
  if (g.timeLimitAt) g.timeLimitAt += delta;
  if (Number.isFinite(g.briefingUntil)) g.briefingUntil += delta;
  // NOGGIN games keep their own clocks: move every one of them on by the pause.
  const move = (obj, key) => { if (obj && Number.isFinite(obj[key])) obj[key] += delta; };
  for (const key of ['deadline', 'hardStop', 'openAt', 'startedAt', 'buzzWindowUntil']) move(g.showdown, key);
  for (const key of ['deadline', 'openAt', 'introUntil', 'stageStarted']) move(g.minigame, key);
  for (const key of ['readyAt', 'flashEndsAt', 'revealAt']) move(g.minigame?.display, key);
  if (g.minigame || g.showdown) g.deadline = (g.showdown || g.minigame).deadline;
  g.pausedAt = null; g.pauseKind = null; g.pauseReason = null; g.remaining = null;
  g.version += 1;
}
/** Host button: end whatever step is waiting on an offline phone right now. */
function skipDisconnected(room, now, rng = crypto.randomInt) {
  const g = b(room);
  if (Number.isFinite(g.pausedAt)) hostResume(room, now);
  if (g.step === 'minigame' || g.step === 'showdown') {
    const game = g.minigame || g.showdown;
    return finishNoggin(room, now, [], game, g.step === 'showdown' ? 'showdown' : 'minigame');
  }
  if (g.deadline) { g.deadline = now; tick(room, now, rng); }
}

/* ---------- what each screen may see ---------- */
function publicQuestion(room, viewerId) {
  const g = b(room), q = g.question;
  if (!q || !q.id) return q ? {kind: q.kind, category: q.category, mode: q.mode, forId: q.forId} : null;
  const playingAlong = g.step === 'question' && viewerId && viewerId !== q.forId && ['turn', 'jackpot'].includes(q.kind);
  // While reading together, nobody sees the options yet.
  const showOptions = g.step !== 'reading' && (q.mode === 'choice' || q.revealed || g.step === 'steal' || playingAlong);
  const view = Q.publicView(q.id, {options: showOptions, reveal: q.revealed});
  const answers = {};
  for (const [pid, a] of Object.entries(q.answers)) {
    answers[pid] = q.revealed || pid === viewerId
      ? {choice: a.choice ?? null, text: a.text ?? null, correct: q.revealed ? a.correct : undefined, ms: a.at - g.stepStartedAt}
      : {answered: true};
  }
  return {
    kind: q.kind, category: q.category, mode: q.mode, forId: q.forId, participants: q.participants || null,
    along: Object.keys(q.along || {}), myAlong: viewerId && q.along?.[viewerId] ? q.along[viewerId].choice : null,
    ...view, answers, revealed: q.revealed, result: q.result || null, resultText: q.resultText || null, awards: q.awards || null,
    mate: q.mate || null, fromId: q.fromId || null,
    // The original A-D pick of the player whose question was stolen, once the answer is out.
    fromChoice: q.revealed ? (q.fromChoice ?? null) : null,
    bets: q.kind === 'double' ? Object.fromEntries(Object.entries(q.bets || {}).map(([pid, yes]) => [pid, q.revealed || pid === viewerId ? yes : true])) : null,
    betWinners: q.betWinners || null,
    appeal: q.appeal ? {forId: q.appeal.forId, text: q.appeal.text, outcome: q.appeal.outcome, yes: q.appeal.yes ?? null, no: q.appeal.no ?? null,
      voted: Object.keys(q.appeal.votes).length, voters: online(room).filter(p => p.id !== q.appeal.forId).length,
      mine: viewerId && viewerId in q.appeal.votes ? q.appeal.votes[viewerId] : null} : null,
  };
}

function publicFinal(room, viewerId) {
  const g = b(room), f = g.final;
  if (!f) return null;
  const done = g.step === 'finalResult' || g.step === 'over';
  const current = g.step === 'final' && f.index < f.ids.length ? Q.publicView(f.ids[f.index]) : null;
  const predictions = {};
  for (const [pid, n] of Object.entries(f.predictions)) predictions[pid] = done || pid === viewerId ? n : true;
  return {
    playerId: f.playerId, categories: f.categories, index: f.index, total: f.ids.length, need: f.need, current,
    results: f.results.map(r => r.correct), predictions, outcome: f.outcome, missed: f.missed || null, score: f.score ?? null,
    // On a loss, show the last question they missed and its answer.
    lastAnswer: done && f.results.some(r => !r.correct) ? Q.publicView(f.ids[f.results.map(r => r.correct).lastIndexOf(false)], {reveal: true}) : null,
  };
}

function publicBoard(room, forTv = false, viewerId = null) {
  const g = room.board;
  if (!g) return null;
  const active = player(room, g.activeId);
  return {
    step: g.step, version: g.version, turnNo: g.turnNo, startedAt: g.startedAt, activeId: g.activeId,
    chat: g.step === 'turnEnd' && g.chat ? {ready: g.chat.ready.length, needed: readyNeeded(room), mine: Boolean(viewerId && g.chat.ready.includes(viewerId))} : null,
    deadline: g.deadline, stepStartedAt: g.stepStartedAt, paused: Number.isFinite(g.pausedAt), pauseKind: g.pauseKind || null, remaining: g.remaining ?? null,
    awaitingStart: Boolean(g.awaitingStart), briefingUntil: g.awaitingStart ? g.briefingUntil ?? null : null, timeLimitAt: g.timeLimitAt, required: required(room),
    canFinal: g.step === 'turn' && active && active.tokens.length >= required(room),
    dice: g.dice, moveOptions: g.moveOptions, move: g.move, landed: g.landed || null,
    question: publicQuestion(room, viewerId),
    special: g.special ? {type: g.special.type, options: g.special.options || null, chosen: g.special.chosen ?? null, bet: g.special.bet || 0} : null,
    final: publicFinal(room, viewerId),
    minigame: g.minigame ? (phase4.SPECS[g.minigame.id] ? phase4.publicState(room, forTv, viewerId) : phase3.publicState(room, forTv)) : null,
    showdown: g.showdown ? phase5.publicState(room, forTv, viewerId) : null,
    miniResult: (g.step === 'miniResult' || g.step === 'turnEnd') ? g.miniResult : null,
    banner: g.banner, log: g.log,
    forfeits: room.settings.pubMode ? (g.forfeits || []) : [], fact: g.step === 'turnEnd' ? g.fact || null : null, water: Boolean(g.water && g.step === 'turnEnd'),
    mateUsed: viewerId ? Boolean(player(room, viewerId)?.mateUsed) : null,
    winnerId: g.winnerId, standings: g.standings, endReason: g.endReason || null,
  };
}

module.exports = {
  T, BRAINS, PACE, start, startActivity, roll, choose, answer, tick, hostPause, hostResume, hostNextTurn, playerReady, skipDisconnected, publicBoard, standings, required,
  minigameInput, minigameDraw, cheer, decideBid, debugStart,
};
