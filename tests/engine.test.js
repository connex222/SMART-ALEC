'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const engine = require('../server/engine');
const L = require('../server/board-layout');
const Q = require('../server/questions');
const {playOne} = require('../tools/simulate');
const stats = require('../server/stats');
// Every test starts with no memory of earlier games.
test.beforeEach(() => stats.reset());

function room(n = 3, settings = {}) {
  return {
    code: 'TEST', phase: 'lobby',
    settings: {quickGame: false, timeLimit: 0, timerSpeed: 'normal', previewQuestions: true, ...settings},
    players: Array.from({length: n}, (_, i) => ({id: 'p' + i, name: 'P' + i, seat: i + 1, socketId: 's' + i})),
  };
}
// A fixed "random" source: returns the values given, then 0.
function seq(...values) { let i = 0; return n => Math.min(n - 1, values[i++] ?? 0); }
// Start a game and skip the welcome screen (its length depends on the pace).
function toTurn(r, now = 0) { engine.start(r, now, seq()); const t = r.board.deadline; engine.tick(r, t, seq()); return t; }

test('board has 40 spaces: eight specials, ten per side, all seven ordinary types', () => {
  assert.equal(L.SIZE, 40);
  assert.equal(L.SPACES.length, 40);
  const count = {};
  for (const s of L.SPACES) count[s.type] = (count[s.type] || 0) + 1;
  for (const t of ['potluck', 'screen', 'music', 'sport', 'timeplace', 'brainbox', 'minigame']) assert.ok(count[t] >= 3 && count[t] <= 6, t);
  assert.deepEqual(L.SPECIALS.map(s => s.index), [0, 5, 10, 15, 20, 25, 30, 35]);
  assert.equal(L.SPACES.filter(s => s.kind === 'special').length, 8);
});

test('leaving GO anticlockwise does not pay the GO bonus; passing it does', () => {
  assert.equal(L.passesGo(0, 3, -1), false);
  assert.equal(L.passesGo(2, 3, -1), true);
  assert.equal(L.passesGo(38, 3, 1), true);
  assert.equal(L.passesGo(10, 3, 1), false);
});

test('a roll offers clockwise and anticlockwise landings', () => {
  const r = room();
  const now = toTurn(r);
  engine.roll(r, 'p0', now, seq(2)); // die shows 3
  assert.equal(r.board.step, 'direction');
  assert.deepEqual(r.board.moveOptions.map(o => o.target).sort((a, b) => a - b), [3, 37]);
});

test('only the active player can roll', () => {
  const r = room();
  const now = toTurn(r);
  assert.throws(() => engine.roll(r, 'p1', now, seq()), {code: 'TURN'});
});

test('Play Safe right answer wins the token; wrong answer opens the Bonus Steal', () => {
  const r = room();
  let now = toTurn(r);
  engine.roll(r, 'p0', now, seq(0)); // a 1
  const opt = r.board.moveOptions.findIndex(o => o.target === 1); // space 1 is a category
  engine.choose(r, 'p0', {option: opt}, now);
  now += 5000; engine.tick(r, now, seq()); // moving -> landed
  now += 5000; engine.tick(r, now, seq()); // landed -> risk
  assert.equal(r.board.step, 'risk');
  const cat = r.board.question.category;
  engine.choose(r, 'p0', {option: 'safe'}, now, seq());
  const q = Q.get(r.board.question.id);
  engine.answer(r, 'p0', {choice: q.correct}, now + 1000);
  assert.ok(r.players[0].tokens.includes(cat));
  assert.equal(r.board.step, 'reveal');
});

test('a wrong answer goes up for grabs and the fastest correct steals 2 Brains', () => {
  const r = room();
  let now = toTurn(r);
  engine.roll(r, 'p0', now, seq(0));
  engine.choose(r, 'p0', {option: r.board.moveOptions.findIndex(o => o.target === 1)}, now);
  now += 5000; engine.tick(r, now, seq()); now += 5000; engine.tick(r, now, seq());
  engine.choose(r, 'p0', {option: 'safe'}, now, seq());
  const q = Q.get(r.board.question.id);
  engine.answer(r, 'p0', {choice: (q.correct + 1) % q.opts.length}, now + 500);
  now += 5000; engine.tick(r, now, seq());
  assert.equal(r.board.step, 'steal');
  assert.throws(() => engine.answer(r, 'p0', {choice: q.correct}, now), {code: 'TURN'});
  engine.answer(r, 'p2', {choice: q.correct}, now + 100);
  engine.answer(r, 'p1', {choice: q.correct}, now + 900);
  assert.equal(r.board.step, 'groupReveal');
  assert.equal(r.players[2].brains, 2);
  assert.equal(r.players[1].brains, 1);
  assert.equal(r.players[0].tokens.length, 0);
});

test('typed answers forgive small spelling slips', () => {
  const q = Q.ALL.find(x => x.answer.length >= 8 && /^[A-Za-z ]+$/.test(x.answer));
  assert.equal(Q.markTyped(q.id, q.answer.toLowerCase()), true);
  const slip = q.answer.slice(0, -1) + (q.answer.endsWith('x') ? 'y' : 'x');
  assert.equal(Q.markTyped(q.id, slip), true);
  assert.equal(Q.markTyped(q.id, 'completely different'), false);
});

test('the Final Round needs every token and wins with 5 of 6', () => {
  const r = room(2);
  let now = toTurn(r);
  assert.throws(() => engine.choose(r, 'p0', {action: 'final'}, now, seq()), {code: 'FINAL'});
  r.players[0].tokens = L.CATEGORY_IDS.slice();
  engine.choose(r, 'p0', {action: 'final'}, now, seq());
  assert.equal(r.board.step, 'predict');
  engine.choose(r, 'p1', {option: 6}, now);
  assert.equal(r.board.step, 'final');
  const q0 = Q.get(r.board.final.ids[0]);
  engine.answer(r, 'p0', {choice: (q0.correct + 1) % q0.opts.length}, now);   // one miss is allowed
  for (let i = 1; i < 6; i++) engine.answer(r, 'p0', {choice: Q.get(r.board.final.ids[i]).correct}, now + i * 100);
  assert.equal(r.board.step, 'finalResult');
  assert.equal(r.board.final.outcome, 'win');
  assert.equal(r.players[1].brains, 0); // predicted 6, got 5
  now += 10000; engine.tick(r, now, seq());
  assert.equal(r.phase, 'over');
  assert.equal(r.board.winnerId, 'p0');
});

test('two misses end the Final Round, and no token is lost', () => {
  const r = room(2);
  const now = toTurn(r);
  r.players[0].tokens = L.CATEGORY_IDS.slice();
  engine.choose(r, 'p0', {action: 'final'}, now, seq());
  engine.choose(r, 'p1', {option: 0}, now);
  for (let i = 0; i < 2; i++) { const q = Q.get(r.board.final.ids[i]); engine.answer(r, 'p0', {choice: (q.correct + 1) % q.opts.length}, now); }
  assert.equal(r.board.final.outcome, 'lose');
  assert.equal(r.board.step, 'finalResult');
  assert.equal(r.players[0].tokens.length, 6);
  assert.equal(r.players[1].brains, 2); // predicted 0, got 0
});

test('the answer is never sent before the reveal', () => {
  const r = room();
  let now = toTurn(r);
  engine.roll(r, 'p0', now, seq(0));
  engine.choose(r, 'p0', {option: r.board.moveOptions.findIndex(o => o.target === 1)}, now);
  now += 5000; engine.tick(r, now, seq()); now += 5000; engine.tick(r, now, seq());
  engine.choose(r, 'p0', {option: 'smart'}, now, seq());
  const tv = engine.publicBoard(r, true);
  assert.equal(tv.question.correct, undefined);
  assert.equal(tv.question.answer, undefined);
  assert.equal(tv.question.options, null);    // typed question: the TV shows no options
  const along = engine.publicBoard(r, false, 'p1');
  assert.equal(along.question.correct, undefined);
  assert.equal(along.question.answer, undefined);
  assert.equal(along.question.options.length >= 2, true);   // others get options privately to play along
  const active = engine.publicBoard(r, false, 'p0');
  assert.equal(active.question.options, null); // the player going Smart never sees options
});

test('pause freezes the clock', () => {
  const r = room();
  const now = toTurn(r);
  engine.hostPause(r, now + 1000);
  assert.equal(engine.tick(r, now + 999999, seq()), false);
  engine.hostResume(r, now + 999999);
  assert.ok(r.board.deadline > now + 999999);
});

test('bots finish full games without getting stuck', () => {
  for (const [n, s] of [[2, {}], [5, {}], [3, {quickGame: true}], [4, {timeLimit: 30}]]) {
    const result = playOne(n, s);
    assert.ok(result.turns > 0);
  }
});

test('a Mini-game space starts a NOGGIN mini-game and pays winners in Brains', () => {
  const r = room(3);
  let now = toTurn(r);
  r.players[0].position = 6;
  engine.roll(r, 'p0', now, seq(0)); // a 1
  engine.choose(r, 'p0', {option: r.board.moveOptions.findIndex(o => o.target === 7)}, now);
  now += 5000; engine.tick(r, now, seq()); now += 5000; engine.tick(r, now, seq());
  assert.equal(r.board.step, 'minigame');
  assert.ok(r.board.minigame.id);
  const pub = engine.publicBoard(r, true);
  assert.ok(pub.minigame && pub.minigame.title);
  for (let i = 0; i < 400 && r.board.step === 'minigame'; i++) { now += 1000; engine.tick(r, now, seq()); }
  assert.equal(r.board.step, 'miniResult');
  now += 10000; engine.tick(r, now, seq());
  assert.equal(r.board.step, 'turnEnd');
});

test('the Showdown space runs a NOGGIN Showdown between two players', () => {
  const r = room(3);
  let now = toTurn(r);
  r.players[0].position = 34;
  engine.roll(r, 'p0', now, seq(0));
  engine.choose(r, 'p0', {option: r.board.moveOptions.findIndex(o => o.target === 35)}, now);
  now += 5000; engine.tick(r, now, seq()); now += 5000; engine.tick(r, now, seq());
  assert.equal(r.board.step, 'special');
  engine.choose(r, 'p0', {option: 0}, now, seq(0));
  assert.equal(r.board.step, 'showdown');
  assert.deepEqual(r.board.showdown.participants, ['p0', r.board.special.options[0].targetId]);
  engine.cheer(r, 'p2', 'p0');
  for (let i = 0; i < 400 && r.board.step === 'showdown'; i++) { now += 1000; engine.tick(r, now, seq()); }
  assert.equal(r.board.step, 'miniResult');
});

test('pausing during a mini-game moves its clocks on', () => {
  const r = room(3);
  let now = toTurn(r);
  r.players[0].position = 6;
  engine.roll(r, 'p0', now, seq(0));
  engine.choose(r, 'p0', {option: r.board.moveOptions.findIndex(o => o.target === 7)}, now);
  now += 5000; engine.tick(r, now, seq()); now += 5000; engine.tick(r, now, seq());
  const before = r.board.minigame.deadline;
  engine.hostPause(r, now);
  engine.hostResume(r, now + 60000);
  assert.equal(r.board.minigame.deadline, before + 60000);
});

test('play-along answers count first in the Bonus Steal', () => {
  const r = room(3);
  let now = toTurn(r);
  engine.roll(r, 'p0', now, seq(0));
  engine.choose(r, 'p0', {option: r.board.moveOptions.findIndex(o => o.target === 1)}, now);
  now += 5000; engine.tick(r, now, seq()); now += 5000; engine.tick(r, now, seq());
  engine.choose(r, 'p0', {option: 'safe'}, now, seq());
  const q = Q.get(r.board.question.id);
  engine.answer(r, 'p2', {choice: q.correct}, now + 100);      // plays along, right
  engine.answer(r, 'p1', {choice: q.correct}, now + 300);      // plays along, right but slower
  assert.equal(r.board.step, 'question');                      // still the active player's question
  engine.answer(r, 'p0', {choice: (q.correct + 1) % q.opts.length}, now + 900);
  now += 5000; engine.tick(r, now, seq());                     // reveal -> steal, settled at once
  assert.equal(r.board.step, 'groupReveal');
  assert.equal(r.players[2].brains, 2);
  assert.equal(r.players[1].brains, 1);
});

test('play-along answers win nothing when the active player is right', () => {
  const r = room(3);
  let now = toTurn(r);
  engine.roll(r, 'p0', now, seq(0));
  engine.choose(r, 'p0', {option: r.board.moveOptions.findIndex(o => o.target === 1)}, now);
  now += 5000; engine.tick(r, now, seq()); now += 5000; engine.tick(r, now, seq());
  engine.choose(r, 'p0', {option: 'safe'}, now, seq());
  const q = Q.get(r.board.question.id);
  engine.answer(r, 'p1', {choice: q.correct}, now + 100);
  engine.answer(r, 'p0', {choice: q.correct}, now + 900);
  now += 5000; engine.tick(r, now, seq());
  assert.equal(r.board.step, 'turnEnd');
  assert.equal(r.players[1].brains, 0);
});

test('a saved game comes back paused with its clocks moved on', () => {
  const {GameRooms} = require('../server/rooms');
  const store = require('../server/state-store');
  const a = new GameRooms();
  const r = room(3);
  r.code = 'ABCD'; r.hostSocketId = 'tv'; r.players.forEach(p => { p.token = 't'.repeat(32); p.avatarId = 1; p.ready = true; });
  let now = toTurn(r);
  a.rooms.set('ABCD', r);
  const text = store.snapshot(a, now);
  assert.equal(text.includes('"socketId":"s0"'), false);         // live connections are not saved
  const b = new GameRooms();
  const later = now + 60_000;
  assert.equal(store.load(b, text, later), 1);
  const back = b.rooms.get('ABCD');
  assert.equal(back.board.paused === undefined, true);
  assert.ok(Number.isFinite(back.board.pausedAt));
  assert.equal(back.board.pauseKind, 'restored');
  assert.equal(back.board.remaining, r.board.deadline - now);     // no time lost while the server was down
  assert.equal(back.players[0].socketId, null);
  assert.equal(back.players[0].tokens.length, r.players[0].tokens.length);
});

test('Family games never pick hard questions, and the Final Round avoids them too', () => {
  const r = room(2, {level: 'family'});
  toTurn(r);
  for (let i = 0; i < 200; i++) {
    const id = Q.pick(r, L.CATEGORY_IDS[i % 6]);
    assert.notEqual(Q.get(id).level, 'hard');
  }
  const m = room(2, {level: 'mixed'});
  toTurn(m);
  for (let i = 0; i < 100; i++) assert.notEqual(Q.get(Q.pick(m, 'screen', undefined, {finalRound: true})).level, 'hard');
});

test('questions asked in one game are avoided in the next', () => {
  const first = room(2, {level: 'mixed'});
  toTurn(first);
  const asked = new Set();
  for (let i = 0; i < 60; i++) asked.add(Q.pick(first, 'potluck'));
  const second = room(2, {level: 'mixed'});
  toTurn(second);
  for (let i = 0; i < 60; i++) assert.equal(asked.has(Q.pick(second, 'potluck')), false);
});

test('when every question is recent, the ones asked longest ago come back first', () => {
  const r = room(2, {level: 'mixed'});
  toTurn(r);
  const pool = Q.ALL.filter(q => q.category === 'sport').map(q => q.id);
  pool.forEach(id => stats.markAsked(id));           // all asked, in this order
  // Each pick is also removed from this game, so allow the window to move on by the picks made.
  const oldest = new Set(pool.slice(0, Math.ceil(pool.length / 5) + 20));
  for (let i = 0; i < 20; i++) assert.ok(oldest.has(Q.pick(r, 'sport')));
  const newest = new Set(pool.slice(-Math.ceil(pool.length / 2)));
  assert.equal([...newest].some(id => r.board.usedQuestions.includes(id)), false);   // the newest half never comes back
});

test('difficulty is learned once a question has enough answers', () => {
  const q = Q.ALL.find(x => x.level === 'medium');
  for (let i = 0; i < stats.MIN_ATTEMPTS - 1; i++) stats.record(q.id, true);
  assert.equal(stats.levelOf(q), 'medium');          // not enough answers yet
  stats.record(q.id, true);
  assert.equal(stats.levelOf(q), 'easy');            // everyone gets it right
  for (let i = 0; i < 30; i++) stats.record(q.id, false);
  assert.equal(stats.levelOf(q), 'hard');            // now most get it wrong
});

test('the engine records the active player and play-along answers, and stats survive a restart', () => {
  const r = room(3);
  let now = toTurn(r);
  engine.roll(r, 'p0', now, seq(0));
  engine.choose(r, 'p0', {option: r.board.moveOptions.findIndex(o => o.target === 1)}, now);
  now += 5000; engine.tick(r, now, seq()); now += 5000; engine.tick(r, now, seq());
  engine.choose(r, 'p0', {option: 'safe'}, now, seq());
  const id = r.board.question.id, q = Q.get(id);
  engine.answer(r, 'p1', {choice: q.correct}, now + 100);
  engine.answer(r, 'p0', {choice: q.correct}, now + 900);
  now += 5000; engine.tick(r, now, seq());
  const saved = JSON.parse(stats.snapshot());
  assert.deepEqual(saved.results[id], [2, 2]);        // active player + one play-along, both right
  stats.reset();
  assert.ok(stats.load(JSON.stringify(saved)));
  assert.equal(stats.isRecent(id), true);
  assert.deepEqual(JSON.parse(stats.snapshot()).results[id], [2, 2]);
});

test('player feedback is totted up and survives a restart', () => {
  stats.addFeedback({fun: 5, best: ['Final Round'], drag: [], note: 'Great'});
  stats.addFeedback({fun: 3, best: ['Final Round', 'Alec'], drag: ['Too long'], note: ''});
  const s = stats.feedbackSummary();
  assert.equal(s.responses, 2);
  assert.equal(s.averageFun, 4);
  assert.equal(s.bestBits['Final Round'], 2);
  assert.deepEqual(s.latestNotes, ['Great']);
  const saved = stats.snapshot();
  stats.reset();
  stats.load(saved);
  assert.equal(stats.feedbackSummary().responses, 2);
});

test('new rooms start at the Sociable pace', () => {
  const {GameRooms} = require('../server/rooms');
  const rooms = new GameRooms({now: () => 100, randomInt: () => 0});
  assert.equal(rooms.create('tv-host').state.settings.timerSpeed, 'sociable');
});

test('leisurely turns keep questions and answers visible, and only the host can safely advance between turns', () => {
  const r = room(3, {timerSpeed: 'relaxed'});
  const start = 100000;
  engine.start(r, start, seq());
  assert.equal(r.board.deadline - start, 6500);
  engine.tick(r, r.board.deadline, seq());
  assert.equal(r.board.deadline - r.board.stepStartedAt, 45000);
  const rolledAt = r.board.stepStartedAt + 1000;
  engine.roll(r, 'p0', rolledAt, seq(0));
  engine.choose(r, 'p0', {option: r.board.moveOptions.findIndex(o => o.target === 1)}, rolledAt);
  engine.tick(r, rolledAt + 5000, seq());
  engine.tick(r, rolledAt + 10000, seq());
  assert.equal(r.board.step, 'risk');
  engine.choose(r, 'p0', {option: 'safe'}, rolledAt + 10000, seq());
  // Every question is read together first: question only, no options, no answers yet.
  assert.equal(r.board.step, 'reading');
  assert.equal(engine.publicBoard(r, false, 'p0').question.options, null);
  assert.throws(() => engine.answer(r, 'p0', {choice: 0}, rolledAt + 10100), {code: 'STEP'});
  const readUntil = r.board.deadline;
  engine.tick(r, readUntil, seq());
  assert.equal(r.board.step, 'question');
  assert.equal(r.board.deadline - r.board.stepStartedAt, 36000);
  assert.throws(() => engine.hostNextTurn(r, readUntil), {code: 'STEP'});
  const question = Q.get(r.board.question.id);
  engine.answer(r, 'p0', {choice: question.correct}, readUntil + 1000);
  assert.equal(r.board.step, 'question');
  assert.equal(r.board.deadline, readUntil + 1000 + engine.T.ALONG_LAST);
  engine.tick(r, r.board.deadline, seq());
  assert.equal(r.board.step, 'reveal');
  assert.equal(r.board.deadline - r.board.stepStartedAt, engine.PACE.relaxed.reveal);
  engine.tick(r, r.board.deadline, seq());
  assert.equal(r.board.step, 'turnEnd');
  assert.equal(r.board.deadline - r.board.stepStartedAt, engine.PACE.relaxed.chat);   // Leisurely: a chat after every turn
  engine.hostPause(r, r.board.stepStartedAt + 100);
  assert.throws(() => engine.hostNextTurn(r, r.board.stepStartedAt + 200), {code: 'PAUSED'});
  engine.hostResume(r, r.board.stepStartedAt + 300);
  engine.hostNextTurn(r, r.board.stepStartedAt + 400);
  assert.equal(r.board.step, 'turn');
  assert.equal(r.board.activeId, 'p1');
});

test('mini-game instructions and Majority Rules results remain available for discussion', () => {
  const r = room(3, {timerSpeed: 'relaxed'});
  engine.start(r, 100000, seq());
  engine.debugStart(r, 'majority-rules', 101000, seq());
  const m = r.board.minigame;
  assert.equal(m.phase, 'intro');
  assert.ok(m.introUntil - 101000 >= 12000);
  engine.tick(r, m.deadline, seq());
  assert.equal(m.phase, 'play');
  const first = m.question;
  const at = m.deadline - 1000;
  const key = m.roundKey;
  for (const p of r.players) engine.minigameInput(r, p.id, 0, key, at);
  assert.equal(m.phase, 'reveal');
  assert.equal(m.lastResult.question, first);
  assert.ok(m.deadline - at >= 8000);
  engine.tick(r, m.deadline, seq());
  assert.equal(m.phase, 'play');
  assert.equal(m.round, 2);
});

test('Buzzer Battle holds the correct answer on screen before the next question', () => {
  const r = room(3, {timerSpeed: 'relaxed'});
  engine.start(r, 100000, seq());
  engine.debugStart(r, 'buzzer', 101000, seq());
  const m = r.board.showdown;
  engine.tick(r, m.deadline, seq());
  assert.equal(m.phase, 'buzz');
  assert.equal(engine.publicBoard(r, true).showdown.display.correctText, null);
  const key = m.roundKey, now = m.questionAt;
  engine.minigameInput(r, 'p0', {action: 'buzz', reactionMs: 200}, key, now + 250);
  engine.minigameInput(r, 'p1', {action: 'buzz', reactionMs: 300}, key, now + 350);
  assert.equal(m.phase, 'answer');
  const answer = m.question.choices[m.question.correct];
  engine.minigameInput(r, 'p0', m.question.correct, key, now + 500);
  assert.equal(m.phase, 'reveal');
  assert.equal(engine.publicBoard(r, true).showdown.display.correctText, answer);
  assert.equal(m.questionIndex, 1);
  engine.tick(r, m.deadline, seq());
  assert.equal(m.phase, 'buzz');
  assert.equal(m.questionIndex, 2);
});

test('reading-heavy Close Call gets a full reading and answering window', () => {
  const r = room(3, {timerSpeed: 'relaxed'});
  engine.start(r, 100000, seq());
  engine.debugStart(r, 'close-call', 101000, seq());
  const m = r.board.minigame;
  assert.equal(m.introUntil - 101000, 12000);
  assert.ok(m.deadline - m.openAt >= 25000);
});

/** Play one Play Safe question for p0 on space 1, answering right or wrong. */
function oneQuestion(r, right) {
  let now = toTurn(r);
  engine.roll(r, 'p0', now, seq(0));
  engine.choose(r, 'p0', {option: r.board.moveOptions.findIndex(o => o.target === 1)}, now);
  now += 5000; engine.tick(r, now, seq()); now += 5000; engine.tick(r, now, seq());
  engine.choose(r, 'p0', {option: 'safe'}, now, seq());
  if (r.board.step === 'reading') { now = r.board.deadline; engine.tick(r, now, seq()); }
  const q = Q.get(r.board.question.id);
  engine.answer(r, 'p0', {choice: right ? q.correct : (q.correct + 1) % q.opts.length}, now + 500);
  if (r.board.step === 'question') engine.tick(r, r.board.deadline, seq());
  engine.tick(r, r.board.deadline, seq());               // reveal ends
  if (r.board.step === 'steal') engine.tick(r, r.board.deadline, seq());
  if (r.board.step === 'groupReveal') engine.tick(r, r.board.deadline, seq());
  return r.board;
}

test('Sociable pace: longer chat after a big moment, shorter chat after an ordinary turn', () => {
  const won = oneQuestion(room(3, {timerSpeed: 'sociable'}), true);    // wins a new token
  assert.equal(won.step, 'turnEnd');
  assert.ok(won.chat);
  assert.equal(won.deadline - won.stepStartedAt, engine.PACE.sociable.bigChat);
  const quiet = room(3, {timerSpeed: 'sociable'});
  quiet.players.forEach(p => { p.socketId = null; });                 // nobody to steal it
  quiet.players[0].socketId = 's0';
  const b = oneQuestion(quiet, false);
  assert.equal(b.step, 'turnEnd');
  assert.ok(b.chat);
  assert.equal(b.deadline - b.stepStartedAt, engine.PACE.sociable.chat);
});

test('Brisk pace never pauses for a chat', () => {
  const b = oneQuestion(room(3, {timerSpeed: 'normal'}), true);
  assert.equal(b.step, 'turnEnd');
  assert.equal(b.chat, null);
});

test('when most players tap "We\'re ready", the next turn starts', () => {
  const r = room(3, {timerSpeed: 'sociable'});
  const b = oneQuestion(r, true);
  assert.equal(b.step, 'turnEnd');
  const at = b.stepStartedAt + 1000;
  engine.playerReady(r, 'p1', at);
  assert.equal(r.board.step, 'turnEnd');                               // 1 of 2 needed
  assert.equal(engine.publicBoard(r, false, 'p1').chat.mine, true);
  engine.playerReady(r, 'p2', at + 100);
  assert.equal(r.board.step, 'turn');                                  // 2 of 3: carry on
  assert.equal(r.board.activeId, 'p1');
  assert.throws(() => engine.playerReady(r, 'p0', at + 200), {code: 'STEP'});
});

test('authorised TV host can return an unfinished game to the same lobby', () => {
  const {GameRooms} = require('../server/rooms');
  const rooms = new GameRooms({now: () => 1234, randomInt: () => 0});
  const created = rooms.create('tv-host');
  const room = rooms.find(created.code);
  room.phase = 'board';
  room.board = {step:'minigame',deadline:999999};
  room.players = [{id:'p1',name:'Guest',ready:true,position:4,brains:8,tokens:['sport'],socketId:'guest'}];
  assert.throws(() => rooms.backToLobby(created.code,'unapproved'), {code:'AUTH'});
  assert.equal(room.phase,'board','Guest cannot cancel a game');
  const state = rooms.backToLobby(created.code,'tv-host');
  assert.equal(state.phase,'lobby');
  assert.equal(room.board,null,'Old game engine state cleared');
  assert.equal(state.players.length,1,'Connected player seat retained');
  assert.equal(room.players[0].ready,false,'Lobby readiness reset');
  assert.equal(room.players[0].position,undefined,'Board position cleared');
  assert.equal(room.players[0].brains,undefined,'Scoring cleared');
});

test('play-along waits for the last connected phone and a missed answer stays secret through the steal', () => {
  const r = room(4, {timerSpeed: 'sociable'});
  const now = toTurn(r);
  const item = Q.ALL[0];
  r.board.step = 'question';
  r.board.deadline = now + 25000;
  r.board.question = {kind:'turn', category:item.category, id:item.id, mode:'choice', forId:'p0', answers:{}, revealed:false};
  engine.answer(r, 'p0', {choice:(item.correct + 1) % item.opts.length}, now + 100);
  assert.equal(r.board.step, 'question');
  assert.equal(r.board.deadline, now + 100 + engine.T.ALONG_LAST);
  engine.answer(r, 'p1', {choice:item.correct}, now + 200);
  engine.tick(r, now + 100 + engine.T.ALONG_LAST);
  assert.equal(r.board.step, 'reveal');
  for (const viewer of [null,'p0','p1','p2']) {
    const q = engine.publicBoard(r, viewer === null, viewer).question;
    assert.equal(q.revealed, false);
    assert.equal(q.answer, undefined);
    assert.equal(q.correct, undefined);
    assert.equal(q.answers.p0.correct, undefined);
  }
  engine.tick(r, r.board.deadline);
  assert.equal(r.board.step,'steal');
  assert.equal(engine.publicBoard(r,true).question.answer,undefined);
  assert.throws(() => engine.answer(r,'p1',{choice:0},r.board.stepStartedAt), {code:'DONE'});
  engine.tick(r, r.board.deadline);
  assert.equal(engine.publicBoard(r,true).question.answer,item.answer);
  engine.tick(r, r.board.deadline);
  assert.equal(r.board.step,'turnEnd');
  assert.equal(engine.publicBoard(r,true).question.answer,item.answer);
});

test('a first briefing waits for the host and preserves the full activity clock', () => {
  for (const id of ['close-call','caption-this','buzzer']) {
    const r = room(4, {timerSpeed:'sociable',guidedIntros:true});
    const now = toTurn(r);
    engine.debugStart(r,id,now,seq());
    assert.equal(r.board.awaitingStart,true);
    engine.tick(r,now+90000);
    const game = r.board.minigame || r.board.showdown;
    assert.equal(game.phase,'intro');
    engine.startActivity(r,now+90000);
    assert.notEqual(game.phase,'intro');
    assert.ok(game.deadline > now+90000);
    engine.debugStart(r,id,now+100000,seq());
    assert.equal(r.board.awaitingStart,false);
  }
});

test('a first briefing starts by itself if nobody presses Start, and the wait pauses with the game', () => {
  for (const id of ['close-call','buzzer']) {
    const r = room(4, {timerSpeed:'sociable',guidedIntros:true});
    const now = toTurn(r);
    engine.debugStart(r,id,now,seq());
    const until = r.board.briefingUntil;
    assert.equal(until, now + engine.T.BRIEFING * engine.PACE.sociable.slow);
    assert.equal(engine.publicBoard(r,true).briefingUntil, until);
    engine.hostPause(r,until-1000);
    engine.tick(r,until+5000);
    assert.equal(r.board.awaitingStart,true);
    engine.hostResume(r,until+60000);
    engine.tick(r,until+60000);
    assert.equal(r.board.awaitingStart,true);
    engine.tick(r,until+61000);
    assert.equal(r.board.awaitingStart,false);
    const game = r.board.minigame || r.board.showdown;
    assert.ok(game.deadline > until+61000);
    assert.equal(engine.publicBoard(r,true).briefingUntil, null);
  }
});

test('a sleeping phone resumes its original lobby seat after 45 minutes and mid-game after two hours', () => {
  const {GameRooms} = require('../server/rooms');
  let clock = 10000;
  const rooms = new GameRooms({now: () => clock});
  const {code} = rooms.create('tv');
  const first = rooms.join({code, name:'Jo', avatarId:1, socketId:'old'});
  const reclaim = socketId => rooms.resume({code, token:first.token, role:'player', socketId});
  rooms.disconnect(code,'old');
  clock += 45 * 60000;
  rooms.sweep();
  assert.equal(reclaim('new').playerId,first.playerId);
  rooms.join({code,name:'Mo',avatarId:2,socketId:'other'});
  rooms.setReady(code,'new',true);
  rooms.setReady(code,'other',true);
  rooms.startGame(code,'tv');
  const room = rooms.find(code);
  const player = room.players.find(p => p.id === first.playerId);
  player.brains = 7;
  rooms.disconnect(code,'new');
  clock += 120 * 60000;
  rooms.sweep();
  const resumed = reclaim('awake');
  assert.equal(resumed.state.you,first.playerId);
  assert.equal(resumed.state.players.find(p => p.id === first.playerId).brains,7);
  assert.equal(resumed.state.players.length,2);
});

test('new rooms select First Game with Friends and the host can choose six tokens', () => {
  const {GameRooms} = require('../server/rooms');
  const rooms = new GameRooms();
  const {code, state} = rooms.create('tv');
  assert.equal(state.settings.quickGame, true);
  assert.equal(state.settings.level, 'family');
  assert.equal(state.settings.guidedIntros, true);
  assert.equal(state.settings.timerSpeed, 'sociable');
  assert.equal(state.settings.previewQuestions, false);
  assert.equal(engine.required(rooms.find(code)), 4);
  rooms.setSettings(code, 'tv', {quickGame: false});
  assert.equal(engine.required(rooms.find(code)), 6);
});

/* ---------- v0.18: reading time, kinder group rounds, Allow it?, bets, Ask a mate, Pub mode ---------- */
const typedItem = () => Q.ALL.find(q => q.answer && q.answer.length > 3 && /^[A-Za-z ]+$/.test(q.answer));
function liveQuestion(r, now, q) {
  r.board.step = 'question';
  r.board.stepStartedAt = now;
  r.board.deadline = now + 25000;
  r.board.question = {answers: {}, revealed: false, forId: 'p0', ...q};
}

test('every question is read together first at Sociable pace, for longer when it is longer', () => {
  const r = room(3, {timerSpeed: 'sociable'});
  const now = toTurn(r);
  const short = Q.ALL.find(q => q.q.split(/\s+/).length <= 6), long = Q.ALL.find(q => q.q.split(/\s+/).length >= 25);
  r.board.question = {kind: 'turn', category: short.category, id: short.id, mode: 'choice', forId: 'p0', answers: {}, revealed: false};
  r.board.step = 'risk';
  r.board.question.id = null;
  engine.choose(r, 'p0', {option: 'safe'}, now, seq());
  assert.equal(r.board.step, 'reading');
  const ms = r.board.deadline - now;
  assert.ok(ms >= engine.T.READ_MIN && ms <= engine.T.READ_MAX);
  assert.equal(engine.publicBoard(r, true).question.options, null, 'no options while reading');
  // The formula: 2s plus 0.3s a word, between 3 and 12 seconds.
  const words = Q.get(r.board.question.id).q.trim().split(/\s+/).length;
  assert.equal(ms, Math.max(3000, Math.min(12000, 2000 + 300 * words)));
  assert.ok(short && long);
});

test('Brisk pace keeps the quick-fire start with no reading step', () => {
  const r = room(3, {timerSpeed: 'normal'});
  const now = toTurn(r);
  r.board.step = 'risk';
  r.board.question = {kind: 'turn', category: 'sport', id: null, mode: null, forId: 'p0', answers: {}, revealed: false};
  engine.choose(r, 'p0', {option: 'safe'}, now, seq());
  assert.equal(r.board.step, 'question');
});

test('Lightning and Free-for-All: everyone who is right scores, the fastest score more', () => {
  for (const [kind, expected] of [['lightning', [3, 2, 1, 1, 1]], ['freeforall', [3, 1, 1, 1, 1]]]) {
    const r = room(6);
    const now = toTurn(r);
    const item = Q.ALL[5];
    r.board.question = {kind, category: item.category, id: item.id, mode: 'choice', forId: null, participants: r.players.map(p => p.id), answers: {}, revealed: false};
    r.board.step = 'group'; r.board.deadline = now + 20000;
    ['p0', 'p1', 'p2', 'p3', 'p4'].forEach((id, i) => engine.answer(r, id, {choice: item.correct}, now + 100 * (i + 1)));
    engine.answer(r, 'p5', {choice: (item.correct + 1) % item.opts.length}, now + 900);
    assert.equal(r.board.step, 'groupReveal');
    assert.deepEqual(['p0', 'p1', 'p2', 'p3', 'p4'].map(id => r.players.find(p => p.id === id).brains), expected, kind);
    assert.equal(r.players.find(p => p.id === 'p5').brains, 0);
  }
});

function wrongTypedThenSteal(r) {
  const now = toTurn(r);
  const item = typedItem();
  liveQuestion(r, now, {kind: 'turn', category: item.category, id: item.id, mode: 'typed'});
  engine.answer(r, 'p0', {text: 'zzzz nonsense'}, now + 100);
  if (r.board.step === 'question') engine.tick(r, r.board.deadline, seq());   // play-along wait
  assert.equal(r.board.step, 'reveal');
  engine.tick(r, r.board.deadline, seq());        // reveal -> steal
  assert.equal(r.board.step, 'steal');
  engine.tick(r, r.board.deadline, seq());        // nobody steals -> groupReveal
  assert.equal(r.board.step, 'groupReveal');
  engine.tick(r, r.board.deadline, seq());        // -> the table votes
  assert.equal(r.board.step, 'appeal');
  return item;
}

test('Allow it?: the table can overrule a typed answer marked wrong, after the steal', () => {
  const r = room(4);
  const item = wrongTypedThenSteal(r);
  const pub = engine.publicBoard(r, false, 'p1').question;
  assert.equal(pub.appeal.text, 'zzzz nonsense');
  assert.equal(pub.answer, item.answer, 'the real answer is shown so people can argue');
  assert.throws(() => engine.choose(r, 'p0', {option: 'yes'}, r.board.stepStartedAt), {code: 'TURN'});
  const at = r.board.stepStartedAt;
  engine.choose(r, 'p1', {option: 'yes'}, at + 100);
  engine.choose(r, 'p2', {option: 'yes'}, at + 200);
  engine.choose(r, 'p3', {option: 'no'}, at + 300);
  assert.equal(r.board.step, 'appealResult');
  assert.ok(r.players[0].tokens.includes(item.category));
  assert.equal(r.players[0].brains, engine.BRAINS.SMART_NEW_BONUS);
  engine.tick(r, r.board.deadline, seq());
  assert.equal(r.board.step, 'turnEnd');
});

test('Allow it?: a tie or no votes means the marking stands', () => {
  const r = room(3);
  const item = wrongTypedThenSteal(r);
  engine.choose(r, 'p1', {option: 'yes'}, r.board.stepStartedAt + 10);
  engine.choose(r, 'p2', {option: 'no'}, r.board.stepStartedAt + 20);
  assert.equal(r.board.step, 'appealResult');
  assert.equal(r.board.question.appeal.outcome, 'denied');
  assert.ok(!r.players[0].tokens.includes(item.category));
  const quiet = room(3);
  wrongTypedThenSteal(quiet);
  engine.tick(quiet, quiet.board.deadline, seq());
  assert.equal(quiet.board.question.appeal.outcome, 'denied');
});

test('Double or Nothing: everyone watching can bet; right bets win a Brain', () => {
  const r = room(4);
  const now = toTurn(r);
  const item = typedItem();
  r.players[0].brains = 5;
  r.board.special = {type: 'double', bet: 3};
  liveQuestion(r, now, {kind: 'double', category: item.category, id: item.id, mode: 'typed'});
  assert.throws(() => engine.choose(r, 'p0', {action: 'bet', option: 'yes'}, now), {code: 'TURN'});
  engine.choose(r, 'p1', {action: 'bet', option: 'yes'}, now + 10);
  engine.choose(r, 'p2', {action: 'bet', option: 'no'}, now + 20);
  assert.throws(() => engine.choose(r, 'p1', {action: 'bet', option: 'no'}, now + 30), {code: 'DONE'});
  assert.equal(engine.publicBoard(r, false, 'p3').question.bets.p1, true, 'others only see that a bet was placed');
  engine.answer(r, 'p0', {text: item.answer}, now + 100);
  assert.equal(r.board.step, 'reveal');
  assert.equal(r.players[0].brains, 8);
  assert.equal(r.players[1].brains, 1);
  assert.equal(r.players[2].brains, 0);
});

test('Ask a mate: once a game, more time, and the mate shares a right answer', () => {
  const r = room(3);
  const now = toTurn(r);
  const item = Q.ALL[7];
  liveQuestion(r, now, {kind: 'turn', category: item.category, id: item.id, mode: 'choice'});
  const before = r.board.deadline;
  engine.choose(r, 'p0', {action: 'mate', option: 2}, now + 10);       // seat 2 is p1
  assert.equal(r.board.question.mate, 'p1');
  assert.equal(r.board.deadline, before + engine.T.MATE_EXTRA);
  assert.throws(() => engine.answer(r, 'p1', {choice: 0}, now + 20), {code: 'TURN'}, 'the mate helps out loud instead of playing along');
  engine.answer(r, 'p0', {choice: item.correct}, now + 30);
  if (r.board.step === 'question') engine.tick(r, r.board.deadline, seq());
  assert.equal(r.players[1].brains, engine.BRAINS.MATE);
  // Only once per game.
  const item2 = Q.ALL[8];
  liveQuestion(r, now + 60000, {kind: 'turn', category: item2.category, id: item2.id, mode: 'choice'});
  assert.throws(() => engine.choose(r, 'p0', {action: 'mate', option: 3}, now + 60010), {code: 'DONE'});
});

test('Pub mode is off by default; when on, forfeits are capped and the winner hands out sips', () => {
  const off = room(3);
  const now = toTurn(off);
  const item = Q.ALL[3];
  liveQuestion(off, now, {kind: 'turn', category: item.category, id: item.id, mode: 'choice'});
  engine.answer(off, 'p0', {choice: (item.correct + 1) % item.opts.length}, now + 10);
  assert.deepEqual(engine.publicBoard(off, true).forfeits, []);

  const on = room(3, {pubMode: true});
  const t = toTurn(on);
  liveQuestion(on, t, {kind: 'turn', category: item.category, id: item.id, mode: 'choice'});
  engine.answer(on, 'p0', {choice: (item.correct + 1) % item.opts.length}, t + 10);
  if (on.board.step === 'question') engine.tick(on, on.board.deadline, seq());
  const f = engine.publicBoard(on, true).forfeits;
  assert.ok(f.some(x => x.who === 'p0' && x.sips === 1));
  for (const x of f) assert.ok(!/\bmust drink\b/i.test(x.text));
  // Never more than 3 sips for one person in one turn.
  on.board.forfeits = []; on.board.sipCount = {p0: 3};
  on.board.step = 'question';
  on.board.question = {kind: 'turn', category: item.category, id: item.id, mode: 'choice', forId: 'p0', answers: {}, revealed: false};
  on.board.deadline = t + 99999;
  engine.answer(on, 'p0', {choice: (item.correct + 1) % item.opts.length}, t + 20);
  assert.ok(!engine.publicBoard(on, true).forfeits.some(x => x.who === 'p0'));
});

test('chat pauses come with a fun fact, written as a sentence', () => {
  const r = room(3, {timerSpeed: 'sociable'});
  const b = oneQuestion(r, true);
  assert.equal(b.step, 'turnEnd');
  const fact = engine.publicBoard(r, true).fact;
  assert.ok(fact && !fact.includes('___'), fact);
});

test('Pub mode: an answer the table allows cancels its "wrong answer" sip', () => {
  const r = room(3, {pubMode: true});
  wrongTypedThenSteal(r);
  assert.ok(r.board.forfeits.some(f => f.who === 'p0' && f.tag === 'wrong'));
  engine.choose(r, 'p1', {option: 'yes'}, r.board.stepStartedAt + 10);
  engine.choose(r, 'p2', {option: 'yes'}, r.board.stepStartedAt + 20);
  assert.equal(r.board.question.appeal.outcome, 'allowed');
  assert.ok(!r.board.forfeits.some(f => f.who === 'p0' && f.tag === 'wrong'));
});

test('a 30-minute game lets the table finish reading and chatting before the result', () => {
  const r = room(3, {timerSpeed: 'sociable', timeLimit: 30});
  const now = toTurn(r);
  const question = Q.ALL.find(q => q.opts?.length >= 2);
  const limit = r.board.timeLimitAt;
  r.board.step = 'reading';
  r.board.stepStartedAt = limit - 200;
  r.board.deadline = limit + 2000;
  r.board.question = {id: question.id, kind: 'turn', forId: 'p0', answers: {}, along: {}, mode: 'choice'};
  engine.tick(r, limit, seq());
  assert.equal(r.phase, 'board');
  assert.equal(r.board.step, 'reading');
  r.board.step = 'turnEnd';
  r.board.chat = {ready: []};
  engine.tick(r, limit + 1000, seq());
  assert.equal(r.phase, 'board');
  engine.tick(r, limit + 2000, seq());
  assert.equal(r.phase, 'over');
  assert.equal(r.board.endReason, 'time');
  assert(now < limit);
});
