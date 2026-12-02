'use strict';
/**
 * Alec's voice. Plays one line at a time from /voice/, picks a random take
 * where there are several, never repeats the last take, drops lines that have
 * waited too long, and lowers the music while he talks.
 */
window.AlecVoice = (() => {
  const GROUPS = {
    welcome: 3, join: 3, start: 2, 'turn-any': 3, roll: 2, smart: 2, right: 6, token: 3, wrong: 6,
    timeout: 2, steal: 3, 'steal-won': 2, nobody: 2, minigame: 3, 'mini-win': 2, 'final-unlock': 2,
    'final-start': 2, 'final-win': 2, 'final-lose': 2,
  };
  const MAX_WAIT_MS = 6000;
  // Chatter that can be cut short when something that matters happens (a right or wrong answer, a steal...).
  const LOW = /^(turn|roll|land-|choose|safe|smart|join|pass-go|catchup|welcome)/;
  let enabled = SA.store.get('sa-voice') !== false;
  let current = null;
  const queue = [];
  const lastTake = {};

  function file(name) {
    const takes = GROUPS[name];
    if (!takes) return name;
    let n;
    do { n = 1 + Math.floor(Math.random() * takes); } while (takes > 1 && n === lastTake[name]);
    lastTake[name] = n;
    return `${name}-${n}`;
  }

  /* Questions are read out by the browser's own speech voice (works offline on
     most TVs and laptops). A British voice is preferred when there is one. */
  const synth = 'speechSynthesis' in window ? window.speechSynthesis : null;
  let britishVoice = null;
  function pickVoice() {
    const voices = synth?.getVoices() || [];
    britishVoice = voices.find(v => /en[-_]GB/i.test(v.lang) && /male|daniel|george|arthur|oliver/i.test(v.name))
      || voices.find(v => /en[-_]GB/i.test(v.lang)) || voices.find(v => /^en/i.test(v.lang)) || null;
  }
  if (synth) { pickVoice(); synth.addEventListener?.('voiceschanged', pickVoice); }
  function speakNow(item, done) {
    if (!synth) { done(); return null; }
    const u = new SpeechSynthesisUtterance(item.text);
    if (britishVoice) u.voice = britishVoice;
    u.lang = britishVoice?.lang || 'en-GB';
    u.rate = 0.95;
    u.onend = done; u.onerror = done;
    // A stand-in with the same shape as an <audio> element, so the queue can treat both alike.
    const handle = {low: item.low, speech: true, pause: () => { u.onend = u.onerror = null; synth.cancel(); }};
    synth.cancel();
    synth.speak(u);
    return handle;
  }

  function next() {
    if (current) return;
    while (queue.length && Date.now() - queue[0].at > (queue[0].text ? MAX_WAIT_MS * 2 : MAX_WAIT_MS)) queue.shift();
    const item = queue.shift();
    if (!item) { SA.duck(false); return; }
    if (item.text) {
      SA.duck(true);
      let handle = null;
      const finished = () => { if (current === handle) { current = null; next(); } };
      handle = speakNow(item, finished);
      if (!handle) { next(); return; }
      current = handle;
      return;
    }
    const audio = new Audio(`/voice/${item.file}.mp3`);
    audio.low = item.low;
    current = audio;
    SA.duck(true);
    const done = () => { if (current === audio) { current = null; next(); } };
    audio.addEventListener('ended', done);
    audio.addEventListener('error', done);
    audio.play().catch(done);
  }

  /** Queue a line. `interrupt` cuts off whatever he is saying (big moments only). */
  function say(name, {interrupt = false} = {}) {
    if (!enabled || SA.isMuted() || !name) return;
    if (interrupt) { queue.length = 0; if (current) { current.pause(); current = null; } }
    if (queue.length >= 2) queue.shift();
    const low = LOW.test(name);
    if (!low) {
      // An important line clears any queued chatter and cuts off chatter already playing.
      for (let i = queue.length - 1; i >= 0; i--) if (queue[i].low) queue.splice(i, 1);
      if (current && current.low) { current.pause(); current = null; }
    }
    queue.push({file: file(name), at: Date.now(), low});
    next();
  }

  /** Read a question out loud, after whatever Alec is already saying. */
  function speak(text) {
    if (!enabled || SA.isMuted() || !synth || !text) return;
    if (queue.length >= 2) queue.shift();
    queue.push({text, at: Date.now(), low: false});
    next();
  }
  /** Stop reading a question (it has been answered, or the game moved on). */
  function stopSpeech() {
    for (let i = queue.length - 1; i >= 0; i--) if (queue[i].text) queue.splice(i, 1);
    if (current?.speech) { current.pause(); current = null; next(); }
  }

  function setEnabled(on) {
    enabled = on;
    SA.store.set('sa-voice', on);
    if (!on) { queue.length = 0; if (current) { current.pause(); current = null; } synth?.cancel(); SA.duck(false); }
  }

  return {say, speak, stopSpeech, setEnabled, isEnabled: () => enabled, chance: p => Math.random() < p};
})();
