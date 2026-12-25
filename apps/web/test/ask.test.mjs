// Functions passed to the page run in the browser, where these exist.
/* global window, document, AbortSignal */
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import { fileURLToPath, URL } from 'node:url';
import process from 'node:process';
import { chromium } from 'playwright';
import { createApp } from '../../api/src/app.js';
import { attachWebSocketHub } from '../../api/src/ws.js';
import { applyDelivery } from '../../api/src/engine.js';
import { AiUnavailable } from '../../api/src/ai.js';
import { DEMO_MATCH } from '../../api/src/db.js';

const TOP = 'Who is the highest run scorer?';
const SIXES = 'How many sixes have been hit?';
const UNREACHABLE = 'Could not reach the server. Try again.';
let browser;
before(async () => {
  browser = await chromium.launch({ executablePath: process.env.BROWSER_EXE });
});
after(() => browser.close());

// The real engine bowls into memory, and the real app answers from it.
function memoryMatch() {
  let match = {
    ...DEMO_MATCH,
    oversPerInnings: 20,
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
  const balls = [];
  const results = [];
  const since = (seq) => balls.filter((ball) => ball.seq > seq);
  const store = {
    getMatch: () => match,
    getBallsSince: (_, seq) => ({ balls: since(seq) }),
    getSnapshotAndBallsSince: (_, seq) => ({ match, highestSeq: match.lastSeq, balls: since(seq) }),
    getScorecardSnapshot: () => ({
      match,
      gameBalls: balls.filter((ball) => ball.gameNumber === match.currentGame),
      recentResults: results,
    }),
    getLeaderboard: () => ({
      game: match.currentGame,
      asOf: match.lastSeq,
      players: 0,
      entries: [],
      lastGame: null,
      me: null,
    }),
  };
  function bowl(runs, wicket = false) {
    const delivery = { kind: 'legal', totalRuns: runs, batterRuns: runs, wicket };
    const { ball, nextMatch, result } = applyDelivery(match, delivery);
    const event = { ...ball, seq: balls.length + 1, recordedAt: new Date().toISOString() };
    balls.push(event);
    if (result) results.unshift({ ...result, finalSeq: event.seq });
    match = { ...match, ...nextMatch, lastSeq: event.seq, updatedAt: event.recordedAt };
    if (result) match.lastResult = results[0];
    return event;
  }
  return { store, bowl };
}

// Stands in for the AI provider only. It knows no fixed phrasing, so it is asked about the rest.
function fakeAi() {
  const ai = { calls: 0, down: false, gate: null, intent: 'unsupported' };
  ai.generate = async ({ validate }) => {
    ai.calls++;
    await ai.gate;
    if (ai.down) throw new AiUnavailable([]);
    return { value: validate({ intent: ai.intent, player: null }) };
  };
  // Holds the next answers back until the returned function is called.
  ai.hold = () => {
    let release;
    ai.gate = new Promise((resolve) => (release = resolve));
    return release;
  };
  return ai;
}

async function setup(t) {
  const { store, bowl } = memoryMatch();
  const ai = fakeAi();
  bowl(6);
  bowl(4);
  const server = http.createServer(
    createApp({
      store,
      ai,
      jwtSecret: 'test-only',
      staticDir: fileURLToPath(new URL('../dist/', import.meta.url)),
      logger: null,
    }),
  );
  const hub = attachWebSocketHub(server, { store, logger: { error() {} } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    // Routes are faked here, which a service worker would answer around.
    serviceWorkers: 'block',
  });
  t.after(async () => {
    // A test that failed while the AI was held must not keep the server open.
    server.closeAllConnections();
    await context.close();
    await hub.close();
    server.close();
  });
  const page = await context.newPage();
  page.setDefaultTimeout(7000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  t.after(() => assert.deepEqual(errors, []));
  await page.addInitScript(() => {
    // The time limit of every question the client sends.
    window.asked = [];
    const limits = new WeakMap();
    const realTimeout = AbortSignal.timeout.bind(AbortSignal);
    AbortSignal.timeout = (ms) => {
      const signal = realTimeout(ms);
      limits.set(signal, ms);
      return signal;
    };
    const realFetch = window.fetch;
    window.fetch = (url, options) => {
      if (String(url).endsWith('/ask')) window.asked.push(limits.get(options.signal));
      return realFetch(url, options);
    };
  });
  await page.goto('http://127.0.0.1:' + server.address().port + '/?match=demo');
  const see = (selector) => page.locator(selector).first().waitFor();
  await see('.badge.Live');

  const input = page.getByRole('textbox', { name: 'Ask the match' });
  const button = page.getByRole('button', { name: 'Ask', exact: true });
  const suggestion = (name) => page.getByRole('button', { name, exact: true });
  async function say(text) {
    await input.fill(text);
    await input.press('Enter');
  }
  function publish(runs, wicket) {
    hub.publishBall(DEMO_MATCH.id, bowl(runs, wicket));
  }
  const answer = () =>
    page.locator('.ask [role="status"] .response').evaluate((box) => box.lastChild.textContent);
  // The whole alert: the question that failed, then why.
  async function alert(question, why) {
    await see('.ask [role="alert"]:has-text("' + why + '")');
    assert.equal(await page.locator('.ask [role="alert"]').textContent(), question + ' ' + why);
  }
  const asked = () => page.evaluate(() => window.asked);
  const focused = (locator) => locator.evaluate((element) => element === document.activeElement);
  return { page, ai, see, input, button, suggestion, say, publish, answer, alert, asked, focused };
}

test('a suggested question is answered by the server from the stored balls', async (t) => {
  const { page, ai, see, suggestion, input, answer, asked } = await setup(t);
  // On the page before anything is asked, or a screen reader would miss the first answer.
  assert.equal(await page.locator('.ask [role="status"]').count(), 1);
  assert.equal(await input.getAttribute('maxlength'), '300');
  const names = await page.locator('.ask .prompt').allTextContents();
  assert.equal(names.length, 4);
  for (const name of names) {
    const answered = page.waitForResponse((r) => r.url().endsWith('/ask'));
    await suggestion(name).click();
    assert.equal((await answered).status(), 200, name);
    await see('.response b:text-is("' + name + '")');
    await see('.ask .prompt[aria-disabled="false"]');
  }
  await suggestion(TOP).click();
  await see('.response:has-text("10")');
  assert.match(await answer(), /in Match 1/);
  await suggestion(SIXES).click();
  await see('.response:has-text("1 six.")');
  assert.equal(await input.inputValue(), '');
  // Fixed phrasings cost no AI call, and the server may take longer than other requests.
  assert.equal(ai.calls, 0);
  assert.deepEqual(await asked(), Array(6).fill(12_000));
});

test('a typed question is shown as text with the refusal, and the box is cleared', async (t) => {
  const { page, ai, see, say, input, answer } = await setup(t);
  const markup = '<img src=x onerror="window.hacked = true">';
  await say(markup);
  await see(".response b:text-is('" + markup + "')");
  await page.waitForFunction(() => !document.querySelector('.response').textContent.includes('…'));
  assert.ok((await answer()).length > 20);
  assert.equal(await page.locator('.ask img').count(), 0);
  assert.equal(await page.locator('.ask [role="alert"]').count(), 0);
  assert.equal(await input.inputValue(), '');
  assert.equal(ai.calls, 1);
});

test('one question is asked at a time, and focus and newly typed text are kept', async (t) => {
  const { ai, see, say, input, button, suggestion, asked, focused } = await setup(t);
  const release = ai.hold();
  await input.fill('Will it rain?');
  await button.click();
  await see('.response:has-text("Checking the scorecard…")');
  assert.ok(await focused(button));
  assert.equal(await button.getAttribute('aria-disabled'), 'true');
  assert.equal(await suggestion(TOP).getAttribute('aria-disabled'), 'true');
  await button.click({ force: true });
  await suggestion(TOP).click({ force: true });
  await say('half typed');
  assert.equal((await asked()).length, 1);
  release();
  await see('.ask .prompt[aria-disabled="false"]');
  await see('.response b:text-is("Will it rain?")');
  assert.equal(await input.inputValue(), 'half typed');
  await suggestion(SIXES).click();
  await see('.response b:text-is("' + SIXES + '")');
  assert.ok(await focused(suggestion(SIXES)));
});

test('a refusal from the server keeps the question and says why', async (t) => {
  const { page, ai, see, say, alert, input } = await setup(t);
  ai.down = true;
  await say('Will it rain?');
  await alert(
    'Will it rain?',
    "I can't work out that question right now. Try again shortly, or pick one of the suggested questions.",
  );
  assert.equal(await input.inputValue(), 'Will it rain?');
  assert.equal(await page.locator('.response').count(), 0);
  ai.down = false;
  await input.press('Enter');
  await see('.response b:text-is("Will it rain?")');
  await see('.ask .prompt[aria-disabled="false"]');
  assert.equal(await page.locator('.ask [role="alert"]').count(), 0);
});

test('a failure names its question when something new has been typed', async (t) => {
  const { ai, see, say, input } = await setup(t);
  ai.down = true;
  const release = ai.hold();
  await say('Will it rain?');
  await see('.response:has-text("Checking the scorecard…")');
  await input.fill('half typed');
  release();
  await see('.ask [role="alert"] b:text-is("Will it rain?")');
  assert.equal(await input.inputValue(), 'half typed');
});

test('an innings that ends while the answer is awaited leaves no old label', async (t) => {
  const { page, ai, see, say, publish, answer } = await setup(t);
  ai.intent = 'score';
  const release = ai.hold();
  await say('Give me the tally');
  await see('.response:has-text("Checking the scorecard…")');
  for (let i = 0; i < 10; i++) publish(0, true);
  await see('.score strong:text-is("0/0")');
  release();
  await see('.ask .prompt[aria-disabled="false"]');
  assert.ok((await answer()).includes(DEMO_MATCH.teamBowling));
  const panel = await page.locator('.ask').textContent();
  assert.doesNotMatch(panel, /Inn 1|first innings/i);
});

test('a question that never reaches the server can be sent again', async (t) => {
  const { page, see, alert, suggestion, input } = await setup(t);
  await page.route('**/api/matches/demo/ask', (route) => route.abort());
  await suggestion(TOP).click();
  await alert(TOP, UNREACHABLE);
  assert.equal(await input.inputValue(), TOP);
  await page.unroute('**/api/matches/demo/ask');
  await input.press('Enter');
  await see('.response:has-text("in Match")');
  assert.equal(await input.inputValue(), '');
});

test('a new game clears the answer, and a late one for the old game is dropped', async (t) => {
  const { page, ai, see, say, suggestion, publish } = await setup(t);
  await suggestion(TOP).click();
  await see('.response:has-text("in Match")');
  const release = ai.hold();
  await say('Will it rain?');
  await see('.response:has-text("Checking the scorecard…")');
  // All out, then one run is enough to win the chase.
  for (let i = 0; i < 10; i++) publish(0, true);
  publish(6);
  publish(6);
  await see('.meta:has-text("Match 2")');
  assert.equal(await page.locator('.response').count(), 0);
  const late = page.waitForResponse((r) => r.url().endsWith('/ask'));
  release();
  await (await late).finished();
  // Another round trip gives the late answer time to be handled.
  await suggestion(SIXES).click();
  await see('.response b:text-is("' + SIXES + '")');
  assert.equal(await page.locator('.response').count(), 1);
});

test('the simulated preview says Ask the match needs the live match', async (t) => {
  const { page, see, asked } = await setup(t);
  // The preview is for a fan with no saved score: the live visit above has just saved one.
  await page.addInitScript(() => window.localStorage.removeItem('krik-saved'));
  await page.route('**/api/matches/demo', (route) => route.fulfill({ status: 503, json: {} }));
  await page.reload();
  await see('.badge.Preview');
  await see('.ask p:has-text("needs the live match")');
  assert.equal(await page.locator('.ask input, .ask .prompt').count(), 0);
  assert.deepEqual(await asked(), []);
});
