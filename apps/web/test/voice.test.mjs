// Functions passed to the page run in the browser, where these exist.
/* global window, document, localStorage */
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import { fileURLToPath, URL } from 'node:url';
import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { createApp } from '../../api/src/app.js';
import { attachWebSocketHub } from '../../api/src/ws.js';
import { applyDelivery } from '../../api/src/engine.js';
import { DEMO_MATCH } from '../../api/src/db.js';
import { spokenText } from '../src/useVoice.js';

const SCORE = 'What is the score?';

let browser;
before(async () => {
  browser = await chromium.launch({ executablePath: process.env.BROWSER_EXE });
});
after(() => browser?.close());

// One ball of four, so that the score answer holds a "4/0".
function memoryStore(overs = 20) {
  const start = {
    ...DEMO_MATCH,
    oversPerInnings: overs,
    currentGame: 1,
    currentInnings: 1,
    runs: 0,
    wickets: 0,
    legalBalls: 0,
    lastSeq: 0,
    strikerIndex: 0,
    nonStrikerIndex: 1,
    nextBatterIndex: 2,
    bowlerIndex: 0,
    target: null,
    updatedAt: new Date().toISOString(),
  };
  const four = { kind: 'legal', totalRuns: 4, batterRuns: 4, wicket: false };
  const { ball, nextMatch } = applyDelivery(start, four);
  const balls = [{ ...ball, seq: 1, recordedAt: start.updatedAt }];
  let match = { ...start, ...nextMatch, lastSeq: 1 };
  function bowl(runs) {
    const next = applyDelivery(match, {
      kind: 'legal',
      totalRuns: runs,
      batterRuns: runs,
      wicket: false,
    });
    const event = { ...next.ball, seq: balls.length + 1, recordedAt: start.updatedAt };
    balls.push(event);
    match = { ...match, ...next.nextMatch, lastSeq: event.seq };
    return event;
  }
  const since = (seq) => balls.filter((b) => b.seq > seq);
  const store = {
    getMatch: () => match,
    getBallsSince: (_, seq) => ({ balls: since(seq) }),
    getSnapshotAndBallsSince: (_, seq) => ({ match, highestSeq: match.lastSeq, balls: since(seq) }),
    getScorecardSnapshot: () => ({ match, gameBalls: balls, recentResults: [] }),
    getLeaderboard: () => ({
      game: 1,
      asOf: 1,
      players: 0,
      entries: [],
      lastGame: null,
      me: null,
    }),
    listPredictions: () => [],
    listChatMessages: () => [],
    listCommentary: () => [],
    listSummaries: () => [],
  };
  return { store, bowl };
}

// Headless browsers have no speech, so the page gets a recogniser a test drives by hand and a
// synthesiser that only writes down what it was asked to say.
function fakeSpeech({ recognise = true, speak = true }) {
  window.mics = [];
  window.spoken = [];
  window.hushed = 0;
  class Recognition {
    constructor() {
      window.mics.push(this);
    }
    start() {
      if (window.refuseStart) throw new Error('InvalidStateError');
      this.on = true;
    }
    stop() {
      this.stopped = true;
    }
    abort() {
      this.on = false;
      this.aborted = true;
    }
    // A browser may still report after an abort, so these work on an aborted session too.
    hear(text, isFinal) {
      this.onresult({ results: [Object.assign([{ transcript: text }], { isFinal })] });
    }
    finish() {
      this.on = false;
      this.onend();
    }
    fail(error) {
      this.onerror({ error });
      this.finish();
    }
  }
  const define = (name, value) => Object.defineProperty(window, name, { value, writable: true });
  define('SpeechRecognition', undefined);
  define('webkitSpeechRecognition', recognise ? Recognition : undefined);
  define(
    'SpeechSynthesisUtterance',
    class {
      constructor(text) {
        this.text = text;
      }
    },
  );
  define(
    'speechSynthesis',
    speak
      ? {
          speak: (utterance) => window.spoken.push([utterance.text, utterance.lang]),
          cancel: () => window.hushed++,
        }
      : undefined,
  );
}

async function setup(t, { screen = 'ask', overs, ...speech } = {}) {
  const { store, bowl } = memoryStore(overs);
  const server = http.createServer(
    createApp({
      store,
      staticDir: fileURLToPath(new URL('../dist/', import.meta.url)),
      logger: null,
    }),
  );
  const hub = attachWebSocketHub(server, { store, logger: { error() {} } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  // Routes are faked below, which a service worker would answer around.
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    serviceWorkers: 'block',
  });
  t.after(async () => {
    server.closeAllConnections();
    await context.close();
    await hub.close();
    server.close();
  });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  t.after(() => assert.deepEqual(errors, []));
  const asked = [];
  page.on('request', (request) => {
    if (request.url().endsWith('/ask')) asked.push(request.postDataJSON().question);
  });
  await page.addInitScript(fakeSpeech, speech);
  const origin = 'http://127.0.0.1:' + server.address().port;
  await page.goto(origin + '/?match=demo&screen=' + screen);
  await page.locator('.badge.Live').waitFor();

  const see = (selector) => page.locator(selector).first().waitFor();
  const count = (selector) => page.locator(selector).count();
  const button = (name) => page.getByRole('button', { name, exact: true }).first();
  const mic = button('Ask by voice');
  const toggle = button('Read answers aloud');
  const box = page.getByRole('textbox', { name: 'Ask the match' });
  const pressed = (locator) => locator.getAttribute('aria-pressed');
  // Drives the newest recogniser.
  const session = (call, ...args) =>
    page.evaluate(([name, rest]) => window.mics.at(-1)[name](...rest), [call, args]);
  const state = () =>
    page.evaluate(() => ({
      made: window.mics.length,
      on: window.mics.filter((m) => m.on).length,
      last: window.mics.at(-1) && {
        lang: window.mics.at(-1).lang,
        interim: window.mics.at(-1).interimResults,
        stopped: !!window.mics.at(-1).stopped,
        aborted: !!window.mics.at(-1).aborted,
      },
      spoken: window.spoken,
      hushed: window.hushed,
    }));
  // The page redraws a moment after the recogniser reports.
  const holds = (value) =>
    page.waitForFunction(
      (want) => document.querySelector('[aria-label="Ask the match"]').value === want,
      value,
    );
  async function say(text) {
    await mic.click();
    await session('hear', text, true);
    await session('finish');
  }
  const answers = (n) =>
    page.waitForFunction(
      (want) =>
        [...document.querySelectorAll('.response')].filter(
          (r) => !r.textContent.includes('Checking'),
        ).length >= want,
      n,
    );
  return {
    ...{ page, context, origin, asked, see, count, button, mic, toggle, box, pressed },
    ...{ session, state, say, answers, holds },
    bowl: (runs) => hub.publishBall(DEMO_MATCH.id, bowl(runs)),
  };
}

test('speech appears in the box, is asked as typed, and the answer is read', async (t) => {
  const client = await setup(t);
  const { see, mic, box, pressed, session, state, asked, answers, toggle } = client;
  assert.equal(await pressed(mic), 'false');
  assert.equal(await pressed(toggle), 'false');
  const note = await mic.getAttribute('aria-describedby');
  assert.match(
    await client.page.locator('[id="' + note + '"]').textContent(),
    /browser may send the audio to its own speech service. We never record or store it/,
  );
  await mic.click();
  assert.equal(await pressed(mic), 'true');
  await see('.voice [aria-live]:has-text("Listening")');
  assert.deepEqual(await state().then((s) => [s.on, s.last.lang, s.last.interim]), [
    1,
    'en-IN',
    true,
  ]);
  await session('hear', 'what is', false);
  assert.equal(await box.inputValue(), 'what is');
  assert.deepEqual(asked, []);
  await session('hear', SCORE, true);
  await session('finish');
  await answers(1);
  assert.equal(await pressed(mic), 'false');
  assert.deepEqual(asked, [SCORE]);
  assert.equal(await box.inputValue(), '');
  const [[text, lang]] = (await state()).spoken;
  assert.match(text, /are 4 for 0 after/);
  assert.equal(lang, 'en-IN');
  // The switch shows that answers are now being read.
  assert.equal(await pressed(toggle), 'true');
});

test('the switch reads every answer or none, is remembered and followed by other tabs', async (t) => {
  const client = await setup(t);
  const { page, context, origin, box, toggle, pressed, state, say, answers } = client;
  const type = async () => {
    await box.fill(SCORE);
    await box.press('Enter');
  };
  await type();
  await answers(1);
  assert.equal((await state()).spoken.length, 0);
  const before = (await state()).hushed;
  await toggle.click();
  assert.ok((await state()).hushed > before, 'the switch stops what is being said');
  assert.equal(await pressed(toggle), 'true');
  await type();
  await answers(2);
  assert.equal((await state()).spoken.length, 1);
  await toggle.click();
  assert.equal(await pressed(toggle), 'false');
  await say(SCORE);
  await answers(3);
  assert.equal((await state()).spoken.length, 1);
  assert.equal(await pressed(toggle), 'false');

  await page.reload();
  await page.locator('.badge.Live').waitFor();
  assert.equal(await pressed(toggle), 'false');
  await say(SCORE);
  await answers(1);
  assert.equal((await state()).spoken.length, 0);

  const other = await context.newPage();
  await other.goto(origin + '/?match=demo&screen=ask');
  await other.getByRole('button', { name: 'Read answers aloud' }).click();
  await page.waitForFunction(
    () => document.querySelector('.voice button').getAttribute('aria-pressed') === 'true',
  );
  assert.equal(await page.evaluate(() => localStorage.getItem('krik-read-aloud')), 'on');
});

test('pressing again finishes, and speech stops for the mic and a new question', async (t) => {
  const client = await setup(t);
  const { mic, box, session, state, asked, answers, button, pressed } = client;
  await box.fill('my own words');
  let before = (await state()).hushed;
  await mic.click();
  assert.ok((await state()).hushed > before, 'the mic stops what is being said');
  await mic.click();
  assert.deepEqual(await state().then((s) => [s.made, s.last.stopped, s.last.aborted]), [
    1,
    true,
    false,
  ]);
  await session('hear', SCORE, true);
  before = (await state()).hushed;
  await session('finish');
  await answers(1);
  assert.ok((await state()).hushed > before, 'a new question stops what is being said');
  assert.deepEqual(asked, [SCORE]);
  // The words typed before speaking are still there.
  assert.equal(await box.inputValue(), 'my own words');

  // A suggestion while listening ends that session, and its late words are ignored.
  await mic.click();
  await session('hear', 'half a sen', false);
  await button('What is the current partnership?').click();
  await answers(2);
  assert.equal((await state()).last.aborted, true);
  assert.equal(await pressed(mic), 'false');
  await session('hear', 'late words', true);
  await session('finish');
  assert.equal(await box.inputValue(), 'my own words');
  assert.equal(asked.length, 2);

  // Typing takes over from the microphone.
  await mic.click();
  await box.fill('typed instead');
  assert.equal((await state()).last.aborted, true);
  await session('hear', 'late words', true);
  assert.equal(await box.inputValue(), 'typed instead');
  assert.equal(await pressed(mic), 'false');
});

test('errors are told in plain words and the typed text stays', async (t) => {
  const client = await setup(t);
  const { page, mic, box, session, state, pressed, asked, holds } = client;
  const alert = () => page.locator('.voice [role="alert"]').textContent();
  await box.fill('keep me');
  for (const [error, words] of [
    ['not-allowed', /permission was refused/],
    ['service-not-allowed', /permission was refused/],
    ['audio-capture', /No microphone was found/],
    ['no-speech', /Nothing was heard/],
    ['network', /speech service could not be reached/],
    ['language-not-supported', /did not work/],
  ]) {
    await mic.click();
    assert.equal(await page.locator('.voice [role="alert"]').count(), 0);
    await session('hear', 'partly', false);
    await session('fail', error);
    assert.match(await alert(), words);
    assert.equal(await box.inputValue(), 'keep me');
    assert.equal(await pressed(mic), 'false');
  }
  await mic.click();
  await session('finish');
  assert.match(await alert(), /Nothing was heard/);
  assert.equal(await pressed(mic), 'false');
  // Words the browser never settled on are not asked: they stay, after what was typed.
  await mic.click();
  await session('hear', 'unsure', false);
  await session('finish');
  await holds('keep me unsure');
  assert.equal(await alert(), 'Check the words, then press Ask.');
  // With an empty box, a final part followed by an unfinished one is left the same way. A result
  // that comes after the end changes nothing.
  await box.fill('');
  await mic.click();
  await page.evaluate(() =>
    window.mics.at(-1).onresult({
      results: [
        Object.assign([{ transcript: 'who is ' }], { isFinal: true }),
        Object.assign([{ transcript: 'batting' }], { isFinal: false }),
      ],
    }),
  );
  await session('finish');
  await holds('who is batting');
  await session('hear', 'who is batting now', true);
  await delay(200);
  assert.equal(await box.inputValue(), 'who is batting');
  assert.equal(await alert(), 'Check the words, then press Ask.');
  await page.evaluate(() => (window.refuseStart = true));
  await mic.click();
  assert.match(await alert(), /did not work/);
  assert.equal(await pressed(mic), 'false');
  await box.fill('edited');
  assert.equal(await page.locator('.voice [role="alert"]').count(), 0);
  assert.deepEqual(asked, []);
  assert.equal((await state()).on, 0);
  assert.equal(await page.locator('.voice [aria-live]').textContent(), '');
});

test('speaking again replaces unsure words, but not words the fan corrected', async (t) => {
  const { mic, box, session, asked, answers, holds, say } = await setup(t);
  const mumble = async (words) => {
    await mic.click();
    await session('hear', words, false);
    await session('finish');
  };
  await box.fill('typed');
  await mumble('what is');
  await holds('typed what is');
  await mumble('what is the');
  await holds('typed what is the');
  await say(SCORE);
  await answers(1);
  await holds('typed');
  await mumble('what is');
  await holds('typed what is');
  await box.fill('typed what was');
  await say(SCORE);
  await answers(2);
  await holds('typed what was');
  assert.deepEqual(asked, [SCORE, SCORE]);
});

test('an ended session reports nothing more, and leaving the page stops the voice', async (t) => {
  const client = await setup(t);
  const { page, mic, box, session, state, pressed, count } = client;
  await box.fill('typed before');
  await mic.click();
  await box.fill('typed after');
  await session('hear', 'late', true);
  await session('fail', 'network');
  await delay(200);
  assert.equal(await box.inputValue(), 'typed after');
  assert.equal(await count('.voice [role="alert"]'), 0);
  // The late end of an old session leaves the new one listening.
  await mic.click();
  await page.evaluate(() => window.mics[0].onend());
  await delay(200);
  assert.equal(await pressed(mic), 'true');
  assert.equal(await box.inputValue(), 'typed after');
  assert.equal(await count('.voice [role="alert"]'), 0);
  const before = (await state()).hushed;
  await page.evaluate(() => window.dispatchEvent(new window.Event('pagehide')));
  assert.ok((await state()).hushed > before);
});

test('an answer for a game that has ended is not read', async (t) => {
  const client = await setup(t, { overs: 1 });
  const { page, see, box, toggle, state, bowl } = client;
  await toggle.click();
  let release;
  const held = new Promise((resolve) => (release = resolve));
  await page.route('**/ask', async (route) => {
    await held;
    await route.fulfill({ json: { answer: 'An answer about match 1.' } });
  });
  await box.fill(SCORE);
  await box.press('Enter');
  await see('.response:has-text("Checking")');
  // Both innings of six dots each.
  for (let i = 0; i < 11; i++) bowl(0);
  await see('.meta:has-text("Match 2")');
  const answered = page.waitForResponse('**/ask');
  release();
  await (await answered).finished();
  await delay(300);
  assert.equal((await state()).spoken.length, 0);
});

test('one microphone at a time, none while waiting, none after leaving', async (t) => {
  const client = await setup(t, { screen: 'live' });
  const { page, see, mic, state, button, session, box, asked } = client;
  await mic.click();
  await button('Ask the match').click();
  await see('.columns[data-screen="ask"]');
  // The side card has gone, and its session with it.
  assert.deepEqual(await state().then((s) => [s.on, s.last.aborted]), [0, true]);
  // The new form is drawn a moment before it hears that the old session ended.
  await see('.mic[aria-pressed="false"]');
  await mic.click();
  assert.deepEqual(await state().then((s) => [s.made, s.on]), [2, 1]);
  await button('Predict').click();
  await see('.columns[data-screen="predict"]');
  assert.equal((await state()).on, 0);

  let release;
  const held = new Promise((resolve) => (release = resolve));
  await page.route('**/ask', async (route) => {
    await held;
    await route.continue();
  });
  await button('Ask the match').click();
  await box.fill(SCORE);
  await box.press('Enter');
  await see('.response:has-text("Checking")');
  assert.equal(await mic.getAttribute('aria-disabled'), 'true');
  // aria-disabled, so Playwright would wait for it.
  await mic.dispatchEvent('click');
  assert.equal((await state()).made, 2);
  release();
  await see('.response:has-text("after")');
  assert.equal(asked.length, 1);

  await mic.click();
  const before = (await state()).hushed;
  await button('Krikbuzz home').click();
  await see('.landing');
  assert.deepEqual(await state().then((s) => [s.on, s.last.aborted]), [0, true]);
  assert.ok((await state()).hushed > before, 'leaving the match stops the voice');
  await session('hear', SCORE, true);
  await session('finish');
  await delay(300);
  assert.equal(asked.length, 1);
});

test('an answer that arrives after leaving the match is not read', async (t) => {
  const client = await setup(t);
  const { page, see, box, button, toggle, state } = client;
  await toggle.click();
  let release;
  const held = new Promise((resolve) => (release = resolve));
  await page.route('**/ask', async (route) => {
    await held;
    await route.continue();
  });
  await box.fill(SCORE);
  await box.press('Enter');
  await see('.response:has-text("Checking")');
  await button('Krikbuzz home').click();
  await see('.landing');
  const answered = page.waitForResponse('**/ask');
  release();
  await answered;
  await delay(300);
  assert.equal((await state()).spoken.length, 0);
});

test('without recognition there is no microphone, one line says so, and typing works', async (t) => {
  const client = await setup(t, { recognise: false });
  const { see, count, box, answers, toggle, state, page } = client;
  assert.equal(await count('.mic'), 0);
  await see('.voice:has-text("Voice is not supported in this browser")');
  await toggle.click();
  await box.fill(SCORE);
  await box.press('Enter');
  await answers(1);
  assert.equal((await state()).spoken.length, 1);
  // The side card stays short.
  await page.getByRole('button', { name: 'Live', exact: true }).click();
  await see('.columns[data-screen="live"] .ask');
  assert.equal(await count('.voice:has-text("not supported")'), 0);
});

test('without speech synthesis there is no switch, and voice still asks', async (t) => {
  const { count, say, answers, asked } = await setup(t, { speak: false });
  await say(SCORE);
  await answers(1);
  assert.deepEqual(asked, [SCORE]);
  assert.equal(await count('.voice button'), 0);
});

test('a score is spoken as cricket says it', () => {
  assert.equal(
    spokenText('RCB are 124/3 after 12.2 overs.'),
    'RCB are 124 for 3 after 12.2 overs.',
  );
  assert.equal(spokenText('0/0 and 7/10'), '0 for 0 and 7 for 10');
  assert.equal(spokenText('No score here.'), 'No score here.');
});
