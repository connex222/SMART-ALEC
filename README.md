# Smart Alec

A TV quiz-show board game for 2–8 players. The TV shows the 40-space board; every phone is a private controller.
Win one token in each of 6 categories, then get 6 questions right in 60 seconds in the Final Round.

Built from NOGGIN (rooms, join by QR, reconnect, pause, sounds, the 16 mini-games and 4 Showdowns in `server/games/`) and Pub Quiz Powerhouse (the question banks, A–D option builder and typed-answer marking).

## Play

1. Open `/tv/` on the TV and press **Start a new game**.
2. Everyone scans the QR code (or opens `/play/` and types the room code).
3. Pick a name and character, press **I'm ready**, then **Start the show** on the TV.

TV controls appear when you move the mouse: Pause (or Space bar), Skip waiting, Sound, End game.

### Pace

Choose the pace in the lobby. **Sociable** is the default: every question is read together first, about 25% more answer time, results held long enough to react, and a **Time for a chat** bar after big moments (a token won or stolen, a steal, a mini-game or Showdown result, a missed Final Round). Phones show **We're ready**: when more than half the players tap it, the next turn starts; the TV's **Next turn** button does the same. **Leisurely** gives lots of time and a chat after every turn (games run much longer). **Brisk** is the original quick-fire timing with no chat pauses.

Sociable Quick Game averaged 23 minutes with four and 41 with eight in 30 Family simulations per headcount. These are bot timings. With the time limit on, play finishes at the end of the current turn so the reading and chat still fit. `tools/check-pacing.js` fails the automatic checks if a 6-player Sociable full game averages over 78 minutes.

## Run it on your own computer (Windows)

1. Install Node.js 22 LTS from https://nodejs.org (tick every default).
2. Open the project folder, click the address bar, type `cmd` and press Enter.
3. Type `npm install` and press Enter (first time only).
4. Type `npm start` and press Enter.
5. Open the TV address it prints. Phones must be on the same Wi-Fi.

## Deploy on Render

1. In Render choose **New → Blueprint** and pick the `SMART-ALEC` repository.
2. Render reads `render.yaml` and creates one free web service. Press **Apply**.
3. When it says Live, open `https://<your-service>.onrender.com/tv/`.

The free plan sleeps after 15 minutes idle; the first visit takes about a minute to wake it.

## Checks

`npm run verify` runs everything GitHub runs: code syntax, `tools/validate-questions.js`, `tools/check-assets.js`, the rule tests and `tools/smoke.js`. On GitHub, the **Actions** tab shows a green tick or a red cross for every upload.

## Saving games

Set `REDIS_URL` on Render to a Key Value instance's internal URL and games survive deploys and restarts. Without it, games are saved to `runtime/rooms.json`, which only survives a restart on the same machine.

## Questions

- `data/questions.json` is built from the three banks in `source-banks/`. Rebuild with `npm run questions`.
- Questions from the 2020–2026 editorial preview and any new `source-banks/smart-alec-*.json` pack are tagged `preview` until you sign them off. New rooms and First Game with Friends exclude these packs. Use **Unreviewed questions** to opt into editorial preview.
- `npm run questions` also writes `data/weak-options.csv`: questions whose wrong options look nothing like the right answer, worst first. `node tools/score-options.js` refreshes it.
- To remove a question entirely, add its id to the `_exclude` list in `data/option-overrides.json`.
- `data/options-review.csv` lists every question with its A–D options. To fix weak wrong options, add the question's id to `data/option-overrides.json`, e.g. `{"QD228-Q01": ["Corfu", "Crete", "Kos"]}`, then rebuild.

## Checks

- `npm test` runs the rule tests.
- `npm run simulate` plays hundreds of bot games to prove none get stuck.

## Status (v0.1.0)

Done: board, turns, Play Safe / Go Smart, Bonus Steal, tokens, Brains, all 8 special spaces, Final Round with predictions, Quick Game, time limit, catch-up dice, pause, reconnect, sound.

v0.2.0: Alec on the TV (4 poses, drawn stand-in until the art arrives), 123 questions with hand-written wrong options, smarter automatic options, 52 new Music questions.

v0.3.0: all 16 NOGGIN mini-games on Mini-game spaces and all 4 NOGGIN Showdowns on the Showdown space, played on the TV and phones exactly as in NOGGIN but paying Brains (every mini-game winner +3; Showdown winner takes up to 4 from the loser; correct backers +1). Music now 350 questions (5 new batches awaiting review).

v0.4.0: 2,474 questions. 598 questions now have hand-written wrong options (every Screen Time and Sport question, most of Time & Place and Brainbox). Eight new packs add 441 questions across Screen Time, Sport, Time & Place and Brainbox (awaiting review).

v0.5.0: 2,639 questions. Every question now has hand-written or hand-checked wrong options (1,521 hand-written; the rest are number questions with sensible nearby numbers). 13 broken "The Link?" and ambiguous questions removed. Three more packs: Time & Place 3, Brainbox 3, Sport 3.

v0.5.1: the ChatGPT art is in: logo, Alec's four poses, all backgrounds, board icons, special-space badges, category tokens (shown as won tokens on the scoreboard) and 27 avatar poses. The board track now sits on the art's cream rim, and the Final Round has its own spotlight stage.

v0.5.2: the twelve characters and their names on the title screen; the Smart Alec logo on the phone join and lobby screens.

v0.6.0: Alec talks. 96 narration lines in public/voice/ play on the TV for turns, landings, right and wrong answers, steals, specials, mini-games, Showdowns and the Final Round. Lines never overlap, important lines cut off chatter, music dips while he speaks, and an "Alec's voice" button in the lobby (and the host bar) turns him off.

v0.6.1: Full screen buttons (TV title screen, TV host bar, phone join screen where the browser allows it) and "Where does Smart Alec come from?" on the TV title screen and the phone lobby.

v0.7.0: How to Play, an 18-step narrated tutorial on the TV (title screen and lobby). It plays public/voice/tut-01.mp3 to tut-18.mp3 when they exist; until then the browser's British voice reads the captions, or the captions wait long enough to read. Back, Pause, Next, Close, clickable steps, and the arrow keys or TV remote work.

v0.7.1: all twelve "lose" avatar poses in place.

v0.8.0: How to Play is fully narrated by Alec (tut-01 to tut-18 in public/voice/).

v0.9.0: Final Round now needs 5 of 6 (Quick Game 3 of 4) and a failed attempt costs nothing but the turn; a typical family game drops from about 100 minutes to about 40-60. Everyone else plays along on every question on their phones; if the active player is wrong, those answers count first in the Bonus Steal.

v0.10.0: Save-and-restore. Live games are saved every few seconds and on shutdown, to Render Key Value when REDIS_URL is set, otherwise to runtime/rooms.json. After a restart or redeploy, games come back paused with no time lost; phones and the TV rejoin by themselves and the host presses Resume. Every question is tagged easy, medium or hard, with a lobby setting: Mixed (all), Family (easy and medium) or Quiz buffs (medium and hard). The Final Round never uses hard questions except for quiz buffs. Change any question's level in data/difficulty-overrides.json.

v0.10.1: phone mini-game and Showdown screens now show normal sentence case instead of NOGGIN's capitals, matching the rest of Smart Alec.

v0.10.2: merged the outside screen changes (Alec's Academy tutorial, Web Audio effects, one-handed phone layout, tap feedback) with v0.10.1. Music is now streamed rather than decoded into memory, and phones no longer download the music at all.

v0.11.0: Question clean-up. Cut 162 weak formula questions from the 2020-26 preview (Olympic medal counts, science Nobels, obscure BAFTA and director questions, most "which service premiered" questions); tidied the wording of the ones kept (data/question-edits.json). Fact-checked all Smart Alec packs line by line: no wrong answers; five reworded so they stay true. Difficulty re-rated by the question itself. New packs: Sport 4 and Screen Time 3 (95 family questions). 2,572 questions.

v0.12.0: Checked the 280-question import (smart-alec-quiz-import-stage4.json). Kept 131 good, unique questions; cut 149 (duplicates of existing questions, duplicates inside the pack, obscure US or video-game trivia, clumsy wording, one ambiguous answer). Wrote wrong options for the 52 kept questions that had none, and rated their difficulty. Added CREDITS.md and a Credits page (title screen) for the CC BY and CC BY-SA sources. The ~2,000 candidates in docs/editorial are not in the game. 2,703 questions.

v0.13.0: 316 open-licence questions added (source-banks/smart-alec-open-import-2026-11.json): 234 from the Open Trivia Database and 82 from OpenTriviaQA, chosen from about 15,000 candidates, fact-checked, reworded for a UK family audience, with new wrong options and difficulty levels. The question builder now respects a level set inside a pack. 3,019 questions.

v0.14.0: Automatic checks on GitHub (.github/workflows/check.yml run `npm run verify` on every upload: code syntax, question bank, every voice/art/sound file, the 19 rule tests, a server smoke test, and that data/questions.json matches the question packs). TVs and phones now report browser errors to the server log, tagged with the room code.

v0.15.0: Question review page (https://claude.ai/artifact/MKMT289a4jmaGWgAUUtK7k) with Keep / Fix / Cut decisions applied through data/review-decisions.json. No repeats between games: the last 1,500 questions asked are avoided while fresher ones exist. Difficulty is learned from play: after 8 answers a question is re-rated by how often it is answered correctly (75%+ easy, 40-75% medium, under 40% hard). Both are saved with the games (server/stats.js). See /api/stats.

v0.16.0: A 30-second feedback card on every phone after each game (fun rating, best bits, what dragged, optional note). Each response is written to the server log as a `[feedback]` line with the game's length, player count and settings, and totted up at /api/stats.

v0.17.0: Three paces (Sociable default, Leisurely, Brisk). Chat pauses only after big moments at Sociable pace, shown as a bar so the board stays visible; any phone can vote "We're ready". Buzzer Battle capped at 2 minutes. Automatic game-length check.

v0.18.0: Family-and-friends pass, built from a play-test review.
- **Reading time.** At Sociable and Leisurely pace every question is first shown alone ("Read it together") for 2 s + 0.3 s a word (3–12 s), and Alec reads it out with the browser's own voice (offline; British voice when there is one). Then the options and the clock appear. Brisk is unchanged.
- **Fairer timings.** Everyone else now gets 12 s (was 8 s) to play along after the active player answers. Lightning and Free-for-All pay everyone who is right, with more for the fastest, so slower readers still score. Answers stay on screen longer, and big moments get a 15 s chat (ordinary turns 5 s).
- **TV fixes.** The countdown moves above the question card instead of hiding behind it. The board sits inside the TV-safe area (no more GO cut off at the edge). Pieces are 92 px with a ring in the character's colour and a name tag on whoever's turn it is; a crowded space fans every piece out instead of hiding them behind a number. Direction labels are bigger, Alec no longer covers the answers, and the turn panel is solid.
- **Heads up** (on by default): phones show four big A–D buttons and "Look at the TV", so everyone looks up together. Anyone can tap "Show the words on my phone".
- **Allow it?** A typed Go Smart answer marked wrong goes to a table vote after the Bonus Steal; a majority 👍 gives the token after all.
- **Heckles:** 😂 🙄 😱 👏 👎 (and 🍺 in Pub mode) on every phone float up the TV.
- **Who picked what:** every reveal shows faces on the options (including the player whose question was stolen), plus call-outs like "Only Nan knew it!" and "Everyone fell for B!". The answering player's big win or lose face appears on the card.
- **Did you know?** A fun fact in each chat pause.
- **Will they get it?** On Double or Nothing everyone else bets 👍/👎; right bets win a Brain.
- **Ask a mate:** once per game, the player answering can pick someone to confer with out loud (+10 s); if right, the mate gets a Brain.
- **Party mini-games first:** drawing, caption and guess-together games come up twice as often as reflex games.
- **Pub mode (18+, off by default)** and a **Pub night** preset (30-minute Quick Game). "Sip or Skip" forfeits: wrong answer 1 sip; the stealer hands out 2; "Nobody got it" everyone 1; losing Double or Nothing or a Showdown 2; a missed Final Round earns one of Alec's forfeits; the winner hands out a sip to everyone. Never more than 3 sips each per turn, any drink counts, skipping is always fine, and Alec calls a water break every 20 minutes.
- Game length: a 6-player full game at Sociable pace now averages about 70 minutes in simulation (was about 56); Quick Game stays at about 25. `tools/check-pacing.js` now allows up to 78.

Next: playtest, your review of the new packs.
