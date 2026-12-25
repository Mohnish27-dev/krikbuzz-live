// Functions passed to the page run in the browser, where these exist.
/* global document, sessionStorage */
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, URL } from 'node:url';
import process from 'node:process';
import { chromium } from 'playwright';
import { createApp } from '../../api/src/app.js';
import { signJwt } from '../../api/src/auth.js';
import { attachWebSocketHub } from '../../api/src/ws.js';
import { startSimulator } from '../../api/src/simulator.js';
import { DEMO_MATCH } from '../../api/src/db.js';

const SECRET = 'test-only';
const DOT = { kind: 'legal', totalRuns: 4, batterRuns: 4, wicket: false };

let browser;
before(async () => {
  browser = await chromium.launch({ executablePath: process.env.BROWSER_EXE });
});
after(() => browser?.close());

function memoryStore() {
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
  const since = (seq) => balls.filter((ball) => ball.seq > seq);
  const usage = {
    day: '2026-12-25',
    provider: 'gemini',
    model: 'gemini-3.1-flash-lite',
    feature: 'commentary',
    requests: 12,
    failures: 1,
    inputTokens: 1500,
    outputTokens: 500,
  };
  return {
    getMatch: () => match,
    getBallsSince: (_, seq) => ({ balls: since(seq) }),
    getSnapshotAndBallsSince: (_, seq) => ({ match, highestSeq: match.lastSeq, balls: since(seq) }),
    getLeaderboard: () => ({
      game: 1,
      asOf: match.lastSeq,
      players: 0,
      entries: [],
      lastGame: null,
      me: null,
    }),
    listPredictions: () => [],
    listCommentary: () => [],
    listSummaries: () => [],
    listAiUsage: () => [usage],
    commitNextBall(_, build) {
      const { ball, nextMatch } = build(match);
      const event = { ...ball, seq: balls.length + 1, recordedAt: new Date().toISOString() };
      balls.push(event);
      match = { ...match, ...nextMatch, lastSeq: event.seq, updatedAt: event.recordedAt };
      return { ball: event, match };
    },
  };
}

const AI = {
  status: async () => [
    {
      name: 'gemini',
      model: 'gemini-3.1-flash-lite',
      dailyLimit: 500,
      usedToday: 12,
      state: 'ok',
    },
  ],
};

const token = (role, expiresInSeconds = 3600) =>
  signJwt({ sub: '1', name: 'Boss', role }, SECRET, { expiresInSeconds });
const account = (role = 'admin', tokenRole = role, expiresInSeconds) => ({
  id: '1',
  name: 'Boss',
  email: 'boss@example.test',
  role,
  token: token(tokenRole, expiresInSeconds),
});

async function setup(t, options = {}) {
  const { stored = account(), routes = [], standby, noSimulator, viewport } = options;
  const store = memoryStore();
  // Another instance holds the match's lock.
  if (standby) store.tryAcquireSimulator = () => null;
  let simulator = null;
  const server = http.createServer(
    createApp({
      store,
      ai: AI,
      getSimulator: () => simulator,
      jwtSecret: SECRET,
      staticDir: fileURLToPath(new URL('../dist/', import.meta.url)),
      logger: null,
    }),
  );
  const hub = attachWebSocketHub(server, { store, logger: { error() {} } });
  // Too slow to bowl by itself during a test, so every ball here was asked for.
  if (!noSimulator)
    simulator = startSimulator({
      store,
      hub,
      intervalMs: 600_000,
      pickOutcome: () => DOT,
      logger: {},
    });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const context = await browser.newContext({
    viewport: viewport ?? { width: 390, height: 844 },
    // Routes are faked here, which a service worker would answer around.
    serviceWorkers: 'block',
  });
  t.after(async () => {
    server.closeAllConnections();
    await context.close();
    await hub.close();
    server.close();
    await simulator?.stop();
  });
  const page = await context.newPage();
  page.setDefaultTimeout(7000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  t.after(() => assert.deepEqual(errors, []));
  const asked = [];
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname;
    if (path.endsWith('/simulate')) asked.push(request.postDataJSON().action);
    if (path.endsWith('/ai/usage')) asked.push('usage');
  });
  if (stored)
    await page.addInitScript((value) => {
      if (!sessionStorage.getItem('seeded'))
        sessionStorage.setItem('krik-user', JSON.stringify(value));
      sessionStorage.setItem('seeded', '1');
    }, stored);
  for (const route of routes) await page.route(...route);
  await page.goto('http://127.0.0.1:' + server.address().port + '/?match=demo&screen=admin');
  const see = (selector) => page.locator(selector).first().waitFor();
  await see('.badge.Live');
  const button = (name) => page.getByRole('button', { name, exact: true });
  const click = (name) => button(name).click();
  const news = (text) => see('.simulator [role="status"]:text-is("' + text + '")');
  const alert = (text) => see('.simulator [role="alert"]:text-is("' + text + '")');
  const state = (text) => see('.facts dd:text-is("' + text + '")');
  return { page, simulator, see, button, click, news, alert, state, asked };
}

test('an admin pauses, bowls, resumes and restarts, and hears each result', async (t) => {
  const { page, button, click, news, state, see, asked } = await setup(t);
  await state('Running');
  await state('600 s between balls');
  await state('No ball yet in this match');
  await click('Pause');
  await news('Simulator paused.');
  await state('Paused');
  // The same button, now offering the opposite, and still focused.
  assert.ok(await button('Resume').evaluate((el) => el === document.activeElement));
  await click('Bowl one ball');
  await news('Match 1, bowled 0.1: 4 runs.');
  await state('Paused');
  await state('0.1 · 4 runs · L. Ferguson to R. Sharma');
  await see('.score strong:text-is("4/0")');
  await click('Resume');
  await news('Simulator resumed.');
  await state('Running');
  await click('Restart timer');
  await news('The simulator is running with a fresh ball timer.');
  assert.deepEqual(asked.filter((a) => a !== 'usage').slice(1), [
    'pause',
    'step',
    'resume',
    'restart',
  ]);
  assert.equal(await page.locator('.simulator [role="alert"]').count(), 0);
});

test('Refresh finds a simulator that was paused elsewhere', async (t) => {
  const { simulator, click, news, state } = await setup(t);
  await state('Running');
  await simulator.control('pause');
  await click('Refresh');
  await news('Simulator state refreshed.');
  await state('Paused');
});

test('one command runs at a time, and its button keeps the focus', async (t) => {
  let release;
  const held = new Promise((resolve) => (release = resolve));
  const route = [
    '**/simulate',
    async (request) => {
      if (request.request().postDataJSON().action === 'step') await held;
      await request.continue();
    },
  ];
  const { button, news, asked, state } = await setup(t, { routes: [route] });
  await state('Running');
  await button('Bowl one ball').click();
  assert.equal(await button('Pause').getAttribute('aria-disabled'), 'true');
  await button('Bowl one ball').click({ force: true });
  await button('Pause').click({ force: true });
  assert.ok(await button('Pause').evaluate((el) => el === document.activeElement));
  release();
  await news('Match 1, bowled 0.1: 4 runs.');
  assert.deepEqual(
    asked.filter((a) => a !== 'usage'),
    ['status', 'step'],
  );
});

test('a fan and a guest are told the screen is for admins, and ask for nothing', async (t) => {
  for (const stored of [account('fan'), null]) {
    const { page, see, button, asked } = await setup(t, { stored, noSimulator: true });
    await see('.panel p:text-is("This screen is for admins.")');
    assert.equal(await button('Admin').count(), 0);
    assert.equal(await button('Sign in as an admin').count(), stored ? 0 : 1);
    assert.equal(await page.locator('.simulator, .aiUsage').count(), 0);
    assert.deepEqual(asked, []);
  }
});

test('the server has the last word on who is an admin', async (t) => {
  // The tab still says admin, and the server no longer does.
  const { alert, click, state, see } = await setup(t, { stored: account('admin', 'fan') });
  await alert('This account is not allowed to run the simulator. Sign out and in again.');
  await state('Unknown');
  await see('.aiUsage [role="alert"]');
  await click('Pause');
  await alert('This account is not allowed to run the simulator. Sign out and in again.');
});

test('a simulator held by another server, or missing, is said in plain words', async (t) => {
  const held = await setup(t, { standby: true });
  await held.state('Standby');
  await held.click('Pause');
  await held.alert(
    'Another server is running this match, so this one cannot change its simulator.',
  );
  await held.state('Standby');
  const none = await setup(t, { noSimulator: true });
  await none.alert('The simulator is not available on this server right now.');
});

test('a command that never arrives can be sent again', async (t) => {
  const { page, click, alert, news, state } = await setup(t);
  await state('Running');
  await page.route('**/simulate', (route) => route.abort());
  await click('Pause');
  await alert('Could not reach the server. Try again.');
  await state('Unknown');
  await page.unroute('**/simulate');
  await click('Pause');
  await news('Simulator paused.');
});

test('an expired admin session signs out and leaves the screen standing', async (t) => {
  const { see, button } = await setup(t, { stored: account('admin', 'admin', -60) });
  await see('[role="alert"]:text-is("Your session expired. Sign in again.")');
  await see('.panel p:text-is("This screen is for admins.")');
  assert.equal(await button('Sign in as an admin').count(), 1);
  assert.equal(await button('Admin').count(), 0);
});

test('a command the server refuses as expired signs out at once', async (t) => {
  const { page, see, click, state } = await setup(t);
  await state('Running');
  // Only this route refuses, so nothing else on the page can be what signs out.
  await page.route('**/simulate', (route) =>
    route.fulfill({ status: 401, json: { error: 'Authentication token has expired' } }),
  );
  await click('Pause');
  await see('.panel p:text-is("This screen is for admins.")');
  await see('[role="alert"]:text-is("Your session expired. Sign in again.")');
});

test('a refusal that arrives after leaving the screen signs nobody out', async (t) => {
  let release;
  const held = new Promise((resolve) => (release = resolve));
  const route = [
    '**/simulate',
    async (request) => {
      await held;
      await request.fulfill({ status: 401, json: { error: 'Authentication token has expired' } });
    },
  ];
  const { page, click, see } = await setup(t, { routes: [route] });
  await click('Scorecard');
  const answered = page.waitForResponse((r) => r.url().endsWith('/simulate'));
  release();
  await (await answered).finished();
  // Nothing should happen, so give it a moment in which it could.
  await delay(300);
  await see('.login:has-text("Boss")');
});

test('AI usage shows each provider and feature, and fits a 320 px phone', async (t) => {
  const { page, see, click, asked } = await setup(t, { viewport: { width: 320, height: 700 } });
  await see('.providers li:has-text("gemini")');
  await see('.providers li:has-text("12 of 500 requests today")');
  await see('.providers .state:text-is("Ready")');
  const cells = await page.locator('.usage tbody tr > *').allTextContents();
  assert.deepEqual(cells.slice(0, 6), ['2026-12-25', 'commentary', 'gemini', '12', '1', '2,000']);
  assert.match(cells[6], /^\$0\.\d{4}$/);
  const region = page.getByRole('region', { name: 'AI usage by feature' });
  assert.equal(await region.getAttribute('tabindex'), '0');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320);
  const before = asked.filter((a) => a === 'usage').length;
  const again = page.waitForResponse((r) => r.url().endsWith('/ai/usage'));
  await click('Refresh usage');
  await again;
  assert.equal(asked.filter((a) => a === 'usage').length, before + 1);
});
