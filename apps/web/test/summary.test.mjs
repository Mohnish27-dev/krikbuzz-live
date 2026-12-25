// Functions passed to the page run in the browser, where these exist.
/* global window, document, AbortSignal */
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import http from 'node:http';
import { fileURLToPath, URL } from 'node:url';
import process from 'node:process';
import { chromium } from 'playwright';
import { createApp } from '../../api/src/app.js';
import { attachWebSocketHub } from '../../api/src/ws.js';
import { DEMO_MATCH } from '../../api/src/db.js';

let browser;
before(async () => {
  browser = await chromium.launch({ executablePath: process.env.BROWSER_EXE });
});
after(() => browser.close());

// A match before its first ball: the summaries do not depend on what has been bowled.
const match = {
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

const summary = (game, innings, extra) => ({
  game,
  innings,
  team: innings === 1 ? 'Mumbai Indians' : 'Royal Challengers Bengaluru',
  runs: 150 + game,
  wickets: 6,
  overs: '20.0',
  highlights: ['first', 'second', 'third'].map((n) => `The ${n} point of ${game}.${innings}.`),
  seq: game * 1000 + innings * 100,
  ...extra,
});

const heading = (game, innings) =>
  `Match ${game} · ${innings === 1 ? '1st' : '2nd'} innings summary AI`;

// The page clock is paused, as in chat.test.mjs.
async function setup(t, { saved = [], answer, viewport, live = true } = {}) {
  const store = {
    getMatch: () => match,
    getBallsSince: () => ({ balls: [] }),
    getSnapshotAndBallsSince: () => ({ match, highestSeq: 0, balls: [] }),
    getLeaderboard: () => ({
      game: 1,
      asOf: 0,
      players: 0,
      entries: [],
      lastGame: null,
      me: null,
    }),
    listPredictions: () => [],
    // The newest four, as PostgreSQL would return them.
    listSummaries: () => [...saved].sort((a, b) => b.seq - a.seq).slice(0, 4),
  };
  const asked = [];
  const server = http.createServer(
    createApp({
      store,
      jwtSecret: 'test-only',
      staticDir: fileURLToPath(new URL('../dist/', import.meta.url)),
      logger: null,
    }),
  );
  const hub = attachWebSocketHub(server, { store, logger: { error() {} } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const context = await browser.newContext({
    viewport: viewport ?? { width: 390, height: 844 },
    // Routes are faked here, which a service worker would answer around.
    serviceWorkers: 'block',
  });
  t.after(async () => {
    await context.close();
    await hub.close();
    server.close();
  });
  const page = await context.newPage();
  page.setDefaultTimeout(7000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  t.after(() => assert.deepEqual(errors, []));
  await page.clock.install({ time: 0 });
  await page.clock.pauseAt(1000);
  await page.addInitScript(() => {
    // How many summary events the page has been given.
    window.summariesHeard = 0;
    window.WebSocket = class extends window.WebSocket {
      constructor(...args) {
        super(...args);
        this.addEventListener('message', ({ data }) => {
          if (JSON.parse(data).type === 'summary') window.summariesHeard++;
        });
      }
    };
  });

  // `answer` stands for a read that fails or is slow; otherwise the server's own route answers.
  const reads = new EventEmitter();
  await page.route('**/api/matches/demo/summaries', async (route) => {
    const reply = answer?.(asked.length + 1);
    asked.push(true);
    if (reply) await route.fulfill(await reply);
    else await route.fulfill({ response: await route.fetch() });
    reads.emit('answered');
  });
  if (!live) await page.route('**/api/matches/demo', (route) => route.abort());

  const nextRead = () => once(reads, 'answered', { signal: AbortSignal.timeout(7000) });
  const first = live && nextRead();
  await page.goto('http://127.0.0.1:' + server.address().port + '/?match=demo');
  const see = (selector) => page.locator(selector).first().waitFor();
  await see(live ? '.badge.Live' : '.badge.Preview');

  const cards = page.locator('.summary article');
  const titles = () => cards.locator('h3').allTextContents();
  const click = (name) => page.getByRole('button', { name, exact: true }).first().click();
  // Publishes a summary and waits until the page has been given it.
  async function push(row) {
    const heard = await page.evaluate(() => window.summariesHeard);
    saved.push(row);
    hub.publishSummary(DEMO_MATCH.id, row);
    await page.waitForFunction((n) => window.summariesHeard > n, heard, { polling: 20 });
  }
  async function reconnect() {
    for (const socket of hub.wss.clients) socket.close();
    await see('.badge.Reconnecting');
  }
  async function back() {
    const connected = once(hub.wss, 'connection', { signal: AbortSignal.timeout(7000) });
    await page.evaluate(() => window.dispatchEvent(new window.Event('online')));
    await connected;
    await see('.badge.Live');
  }
  return { page, saved, asked, first, nextRead, see, cards, titles, click, push, reconnect, back };
}

test('without a finished innings no summary card is shown', async (t) => {
  const { page, first, click, see } = await setup(t);
  await first;
  assert.equal(await page.locator('.summary').count(), 0);
  await click('Scorecard');
  await see('h2:has-text("Scorecard")');
  assert.equal(await page.locator('.summary').count(), 0);
  assert.equal(await page.getByRole('alert').count(), 0);
});

test('a pushed summary shows below the score with its innings, AI mark and lines', async (t) => {
  const { page, first, cards, push } = await setup(t, { viewport: { width: 360, height: 800 } });
  await first;
  const heroTop = () => page.locator('.hero').evaluate((e) => e.getBoundingClientRect().top);
  const before = await heroTop();
  await push(summary(1, 1, { highlights: ['A'.repeat(140), 'Second point.', 'Third point.'] }));
  await cards.first().waitFor();
  assert.equal(await cards.locator('h3').textContent(), heading(1, 1));
  assert.equal(await cards.locator('p').textContent(), 'Mumbai Indians 151/6 (20.0 ov)');
  assert.deepEqual(await cards.locator('li').allTextContents(), [
    'A'.repeat(140),
    'Second point.',
    'Third point.',
  ]);
  assert.equal(await page.getByRole('img', { name: 'AI summary' }).count(), 1);
  assert.equal(await heroTop(), before);
  const order = await page.evaluate(
    () =>
      document.querySelector('.hero').getBoundingClientRect().bottom <=
      document.querySelector('.summary').getBoundingClientRect().top,
  );
  assert.ok(order);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 360);
});

test('Live shows the newest innings and Scorecard all of them, newest first', async (t) => {
  const saved = [summary(1, 1), summary(1, 2)];
  const { page, titles, click, cards } = await setup(t, {
    saved,
    viewport: { width: 320, height: 700 },
  });
  await cards.first().waitFor();
  assert.deepEqual(await titles(), [heading(1, 2)]);
  await click('Scorecard');
  await cards.nth(1).waitFor();
  assert.deepEqual(await titles(), [heading(1, 2), heading(1, 1)]);
  assert.equal(await page.evaluate(() => document.body.scrollWidth), 320);
});

test('pushes join the history once each, in innings order, and four are kept', async (t) => {
  const saved = [summary(1, 2), summary(2, 1)];
  const { page, titles, click, cards, push } = await setup(t, { saved });
  await cards.first().waitFor();
  await click('Predict');
  await page.locator('.summary').waitFor({ state: 'detached' });
  // Heard on another tab: one already held, one older and two newer.
  for (const row of [summary(2, 1), summary(1, 1), summary(3, 1), summary(2, 2)]) await push(row);
  await click('Scorecard');
  await page.locator('.summary h3:has-text("Match 3")').waitFor();
  assert.deepEqual(await titles(), [heading(3, 1), heading(2, 2), heading(2, 1), heading(1, 2)]);
});

test('a summary pushed while the history is on its way is not lost', async (t) => {
  const held = new EventEmitter();
  const asking = once(held, 'asked', { signal: AbortSignal.timeout(7000) });
  // The answer was read before the pushed innings ended, so it holds only the earlier one.
  const answer = () => {
    const release = once(held, 'release');
    held.emit('asked');
    return release.then(() => ({ json: { summaries: [summary(1, 1)] } }));
  };
  const { titles, click, cards, push } = await setup(t, { answer });
  await asking;
  await push(summary(1, 2));
  await cards.first().waitFor();
  held.emit('release');
  await click('Scorecard');
  await cards.nth(1).waitFor();
  assert.deepEqual(await titles(), [heading(1, 2), heading(1, 1)]);
});

test('a reconnect reads again at a random moment and takes what the server has', async (t) => {
  const saved = [summary(2, 1)];
  const client = await setup(t, { saved });
  const { page, asked, nextRead, titles, cards, reconnect, back } = client;
  await cards.first().waitFor();
  await reconnect();
  // As after a restored database: the match shown is gone and an earlier one is the latest.
  saved.splice(0, 1, summary(1, 1));
  await back();
  // Not at once: hundreds of fans reconnect together. The page gets time to do it wrong.
  await page.waitForTimeout(300);
  assert.equal(asked.length, 1);
  const read = nextRead();
  await page.clock.runFor(1100);
  await read;
  await page.locator('.summary h3:has-text("Match 1")').waitFor();
  assert.deepEqual(await titles(), [heading(1, 1)]);
});

test('a failed load is silent on Live and can be tried again on Scorecard', async (t) => {
  const answer = (count) => (count === 1 ? { status: 500, json: { error: 'x' } } : undefined);
  const client = await setup(t, { saved: [summary(1, 1)], answer });
  const { page, first, click, cards } = client;
  await first;
  await click('Scorecard');
  await page.getByRole('alert').waitFor();
  assert.equal(
    await page.getByRole('alert').textContent(),
    'Could not load the innings summaries.',
  );
  await click('Live');
  await page.locator('.feed').waitFor();
  assert.equal(await page.getByRole('alert').count(), 0);
  assert.equal(await page.locator('.summary').count(), 0);
  await click('Scorecard');
  await page.getByRole('button', { name: 'Try again' }).press('Enter');
  await cards.first().waitFor();
  await page.getByRole('alert').waitFor({ state: 'detached' });
  // The button is gone, so the focus moves to the heading and not to the page.
  assert.equal(await page.evaluate(() => document.activeElement.textContent), 'Scorecard');
});

test('the preview match asks for no summaries and shows none', async (t) => {
  const { page, asked, click } = await setup(t, { live: false });
  await page.clock.runFor(5000);
  await click('Scorecard');
  assert.equal(await page.locator('.summary').count(), 0);
  assert.deepEqual(asked, []);
});
