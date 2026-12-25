// Functions passed to the page run in the browser, where these exist.
/* global window, document, sessionStorage, getComputedStyle, AbortSignal */
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import { fileURLToPath, URL } from 'node:url';
import process from 'node:process';
import { chromium } from 'playwright';
import { createApp } from '../../api/src/app.js';
import { hashPassword, signJwt } from '../../api/src/auth.js';
import { attachWebSocketHub } from '../../api/src/ws.js';
import { applyDelivery } from '../../api/src/engine.js';
import { openOver, pointsFor, rejectionFor } from '../../api/src/predictions.js';
import { DEMO_MATCH } from '../../api/src/db.js';

const SECRET = 'test-only';
let browser;
before(async () => {
  browser = await chromium.launch({ executablePath: process.env.BROWSER_EXE });
});
after(() => browser.close());

// The API's rules over arrays. The routes, tokens and WebSocket hub are the real ones.
function memoryStore(game) {
  const users = [],
    predictions = [],
    balls = [];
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
    ...game,
  };
  const overNumber = () => Math.floor(match.legalBalls / 6) + 1;

  function board(number, userId) {
    const totals = new Map();
    for (const p of predictions) {
      if (p.game !== number || p.status !== 'scored') continue;
      const row = totals.get(p.userId) ?? { userId: p.userId, points: 0, predictions: 0 };
      row.points += p.points;
      row.predictions++;
      totals.set(p.userId, row);
    }
    const rows = [...totals.values()].map((row) => ({
      ...row,
      name: users.find((u) => u.id === row.userId).name,
    }));
    rows.sort((a, b) => b.points - a.points || a.name.localeCompare(b.name));
    for (const row of rows) row.rank = 1 + rows.filter((o) => o.points > row.points).length;
    return {
      players: rows.length,
      entries: rows.slice(0, 10),
      me: rows.find((row) => row.userId === userId) ?? null,
    };
  }

  const start = match;
  function rewind() {
    balls.length = 0;
    match = start;
  }

  const store = {
    findUserByEmail: (email) => users.find((u) => u.email === email),
    createUser: ({ email, passwordHash, name, role }) => {
      const id = String(users.length + 1);
      users.push({ id, email, passwordHash, name, role });
      return { id, email, name, role };
    },
    getMatch: () => match,
    getBallsSince: (_, since) => ({ balls: balls.filter((ball) => ball.seq > since) }),
    getSnapshotAndBallsSince: (_, since) => ({
      match,
      highestSeq: match.lastSeq,
      ...store.getBallsSince(_, since),
    }),
    getLeaderboard: (_, userId) => {
      const number = match.currentGame;
      const { players, entries, me } = board(number, userId);
      const last = number > 1 ? board(number - 1) : null;
      const lastGame = last && {
        game: number - 1,
        players: last.players,
        entries: last.entries.filter((row) => row.rank <= 3),
      };
      return { game: number, asOf: match.lastSeq, players, entries, lastGame, me };
    },
    listPredictions: (_, userId) =>
      predictions
        .filter((p) => p.userId === userId)
        .reverse()
        .map((p) => ({ ...p, userId: undefined })),
    createPrediction: ({ userId, innings, over, bucket }) => {
      const started = balls.some(
        (b) =>
          b.gameNumber === match.currentGame &&
          b.innings === match.currentInnings &&
          b.overNumber === overNumber(),
      );
      const rejected = rejectionFor({ innings, over }, openOver(match, started));
      if (rejected) return { rejected };
      const prediction = add(userId, { innings, over, bucket });
      return prediction ? { prediction } : { rejected: 'duplicate' };
    },
  };

  function add(userId, fields) {
    const row = {
      userId,
      game: match.currentGame,
      innings: 1,
      over: 1,
      bucket: '0-5',
      status: 'pending',
      points: null,
      ...fields,
    };
    const same = (p) =>
      p.userId === userId &&
      p.game === row.game &&
      p.innings === row.innings &&
      p.over === row.over;
    if (predictions.some(same)) return null;
    predictions.push(row);
    return row;
  }

  // A fan with points already on the board.
  function player(name, points, fields) {
    const id = String(users.length + 1);
    users.push({ id, name, email: id + '@example.test', role: 'fan' });
    if (points != null) add(id, { status: 'scored', points, ...fields });
    return users.at(-1);
  }

  function deliver(outcome) {
    const before = match;
    const { ball, nextMatch } = applyDelivery(before, outcome);
    const event = { ...ball, seq: balls.length + 1, recordedAt: new Date().toISOString() };
    balls.push(event);
    match = { ...match, ...nextMatch, lastSeq: event.seq, updatedAt: event.recordedAt };
    const sameOver = (p) =>
      p.status === 'pending' && p.game === ball.gameNumber && p.innings === ball.innings;
    let scored = 0;
    if (ball.kind === 'legal' && (before.legalBalls + 1) % 6 === 0) {
      const runs = balls
        .filter(
          (b) =>
            b.gameNumber === ball.gameNumber &&
            b.innings === ball.innings &&
            b.overNumber === ball.overNumber,
        )
        .reduce((sum, b) => sum + b.totalRuns, 0);
      for (const p of predictions.filter((p) => sameOver(p) && p.over === ball.overNumber)) {
        Object.assign(p, { status: 'scored', points: pointsFor(p.bucket, runs) });
        scored++;
      }
    }
    if (nextMatch.currentInnings !== before.currentInnings)
      for (const p of predictions.filter((p) => sameOver(p) && p.over >= ball.overNumber))
        p.status = 'void';
    return { event, changed: scored > 0 || nextMatch.currentGame !== before.currentGame };
  }

  const lastSeq = () => match.lastSeq;
  return { store, users, predictions, add, player, deliver, rewind, lastSeq };
}

// The page clock is paused, as in reconnect.test.mjs. `signedIn` is a user to start as.
async function setup(t, options = {}) {
  const { game, signedIn, profile, seed, raw, init, viewport, routes } = options;
  const data = memoryStore(game);
  const { store, deliver } = data;
  seed?.(data);
  const server = http.createServer(
    createApp({
      store,
      jwtSecret: SECRET,
      staticDir: fileURLToPath(new URL('../dist/', import.meta.url)),
      logger: null,
    }),
  );
  const hub = attachWebSocketHub(server, { store, logger: { error() {} } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const context = await browser.newContext({
    viewport,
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
    window.heard = 0;
    window.WebSocket = class extends window.WebSocket {
      constructor(...args) {
        super(...args);
        this.addEventListener('message', ({ data }) => {
          window.heard = Math.max(window.heard, JSON.parse(data).seq ?? 0);
        });
      }
    };
    window.started = [];
    // Every request for the board or the predictions, noted as the client makes it. The
    // browser can hold back an identical second one, so the network would not show it.
    window.asked = [];
    const realFetch = window.fetch;
    window.fetch = (url, options) => {
      const found = String(url).match(/leaderboard|predictions/);
      if (found) window.asked.push((options?.method ?? 'GET') + ' ' + found[0]);
      return realFetch(url, options);
    };
    window.addEventListener(
      'animationstart',
      (e) => window.started.push(e.animationName + ' ' + e.target.tagName),
      true,
    );
  });

  const tokenFor = (user, options) =>
    signJwt({ sub: user.id, name: user.name, role: 'fan' }, SECRET, options);
  const stored =
    profile?.(data, tokenFor) ??
    (signedIn && { ...data.player(signedIn), token: tokenFor(data.users.at(-1)) });
  if (stored)
    await page.addInitScript(
      (value) => {
        if (!sessionStorage.getItem('krik-user')) sessionStorage.setItem('krik-user', value);
      },
      raw ? stored : JSON.stringify(stored),
    );
  if (init) await page.addInitScript(...init);

  async function bowl(runs, kind = 'legal', wicket = false) {
    const { event, changed } = deliver({
      kind,
      totalRuns: runs,
      batterRuns: kind === 'legal' ? runs : 0,
      wicket,
    });
    hub.publishBall(DEMO_MATCH.id, event);
    if (changed) await hub.publishLeaderboard(DEMO_MATCH.id);
    await page.waitForFunction((seq) => window.heard >= seq, event.seq, { polling: 20 });
  }
  for (const route of routes ?? []) await page.route(...route);
  const url = 'http://127.0.0.1:' + server.address().port;
  await page.goto(url + '/?match=demo');
  const see = (selector) => page.locator(selector).first().waitFor();
  await see('.badge.Live');

  const click = (name) => page.getByRole('button', { name, exact: true }).first().click();
  const status = (text) => see('.lockStatus:text-is("' + text + '")');
  const pressed = () => page.locator('.choices [aria-pressed="true"]').allTextContents();
  const main = page.locator('.prediction .primary');
  const rows = () =>
    page
      .locator('.leaderboard .standing')
      .evaluateAll((list) =>
        list.map((li) => [...li.children].map((child) => child.textContent).join(' ')),
      );
  // Fires the client's spread-out reloads until what is expected appears. The steps add up
  // to less than the 15 s watchdog, whose new connection would reload things by itself.
  async function wait(selector) {
    for (let i = 0; i < 10; i++) {
      await page.clock.runFor(1100);
      if (await page.locator(selector).first().isVisible()) return;
    }
    await see(selector);
  }
  const asked = () => page.evaluate(() => window.asked);
  const boardReads = async () => (await asked()).filter((r) => r === 'GET leaderboard').length;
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
  return {
    ...data,
    page,
    hub,
    bowl,
    see,
    wait,
    click,
    status,
    pressed,
    main,
    rows,
    asked,
    boardReads,
    reconnect,
    back,
  };
}

// Holds the next matching request until released. `early` lets the server answer it first.
async function hold(page, pattern, { method = 'GET', early = false } = {}) {
  let arrived;
  const waiting = new Promise((resolve) => (arrived = resolve));
  let held = false;
  await page.route(pattern, async (route) => {
    if (held || route.request().method() !== method) return route.fallback();
    held = true;
    const response = early ? await route.fetch() : null;
    arrived(async () => {
      const done = page.waitForResponse((r) => r.request() === route.request());
      if (response) await route.fulfill({ response });
      else await route.continue();
      await (await done).finished();
    });
  });
  return () => waiting;
}

const LEADERBOARD = '**/api/matches/demo/leaderboard';
const PREDICTIONS = '**/api/matches/demo/predictions';
const boardMessage = () => ({
  type: 'leaderboard',
  game: 1,
  players: 0,
  entries: [],
  lastGame: null,
});
const sixDots = async (bowl) => {
  for (let i = 0; i < 6; i++) await bowl(0);
};

test('a fan signs in from the card and locks the bucket already chosen', async (t) => {
  const { page, click, status, pressed, main, see, predictions } = await setup(t, {
    // A profile from the old version has no token.
    profile: () => ({ id: '9', name: 'Old fan', email: 'old@example.test' }),
  });
  await see('.login:has-text("Sign in")');
  await status('Locks when over 1 starts');
  await click('6–10');
  await click('Sign in to predict');
  await click('Create an account');
  await page.getByLabel('Name', { exact: true }).fill('Cricket fan');
  await page.getByLabel('Email', { exact: true }).fill('fan@example.test');
  await page.getByLabel('Password', { exact: true }).fill('test-password');
  await click('Create account');
  await see('.prediction .primary:text-is("Lock prediction")');
  assert.deepEqual(await pressed(), ['6–10']);
  // Focus is back on the button that opened the dialog, and stays there through the lock.
  assert.ok(await main.evaluate((button) => button === document.activeElement));
  await page.keyboard.press('Enter');
  await status('Locked: 6–10 runs for over 1');
  assert.ok(await main.evaluate((button) => button === document.activeElement));
  assert.equal(await main.getAttribute('aria-disabled'), 'true');
  await see('[role="status"]:text-is("Prediction locked: 6–10 runs for over 1")');
  await page.getByRole('button', { name: '0–5' }).click({ force: true });
  assert.deepEqual(await pressed(), ['6–10']);
  assert.equal(predictions.length, 1);
  assert.equal(predictions[0].bucket, '6-10');
});

test('a locked prediction is still locked after a reload', async (t) => {
  const { page, click, status, pressed } = await setup(t, { signedIn: 'Asha' });
  await click('11+');
  await click('Lock prediction');
  await status('Locked: 11+ runs for over 1');
  await page.reload();
  await status('Locked: 11+ runs for over 1');
  assert.deepEqual(await pressed(), ['11+']);
});

test('a prediction made in another tab is shown as locked', async (t) => {
  const client = await setup(t, { signedIn: 'Asha' });
  const { page, click, status, see, add, users, pressed } = client;
  add(users[0].id, { bucket: '11+' });
  await click('0–5');
  await click('Lock prediction');
  await see('[role="alert"]:text-is("You have already predicted this over")');
  await status('Locked: 11+ runs for over 1');
  assert.deepEqual(await pressed(), ['11+']);
  // A click on a locked bucket is not a new pick, so the server's answer stays.
  await page.getByRole('button', { name: '0–5' }).click({ force: true });
  await see('[role="alert"]:text-is("You have already predicted this over")');
});

test('a lost answer is not shown as locked, and trying again finds it', async (t) => {
  const { page, click, status, see, main, predictions } = await setup(t, { signedIn: 'Asha' });
  let lost = false;
  await page.route(PREDICTIONS, async (route) => {
    if (lost || route.request().method() !== 'POST') return route.fallback();
    lost = true;
    await route.fetch();
    await route.abort();
  });
  await click('6–10');
  await click('Lock prediction');
  await see('[role="alert"]:text-is("Could not reach the server. Try again.")');
  await status('Locks when over 1 starts');
  assert.equal(await main.getAttribute('aria-disabled'), 'false');
  assert.equal(predictions.length, 1);
  await click('Lock prediction');
  await status('Locked: 6–10 runs for over 1');
});

test('an expired token signs out quietly and leaves the public board', async (t) => {
  const { click, see, rows } = await setup(t, {
    seed: (data) => data.player('Ravi', 10),
    profile: ({ player }, tokenFor) => {
      const user = player('Asha');
      return { ...user, token: tokenFor(user, { nowSeconds: 1, expiresInSeconds: 1 }) };
    },
  });
  await see('[role="alert"]:text-is("Your session expired. Sign in again.")');
  await see('.login:has-text("Sign in")');
  await see('.score strong:text-is("0/0")');
  await click('Leaderboard');
  await see('.standing');
  assert.deepEqual(await rows(), ['#1 Ravi 1 over 10 pts']);
});

test('a session that expires on lock keeps the chosen bucket', async (t) => {
  const { page, click, see, pressed } = await setup(t, { signedIn: 'Asha' });
  await page.route(PREDICTIONS, (route) =>
    route.request().method() === 'POST'
      ? route.fulfill({ status: 401, json: { error: 'Authentication token has expired' } })
      : route.fallback(),
  );
  await click('0–5');
  await click('Lock prediction');
  await see('[role="alert"]:text-is("Your session expired. Sign in again.")');
  await see('.prediction .primary:text-is("Sign in to predict")');
  assert.deepEqual(await pressed(), ['0–5']);
});

test('predictions close for the last over and reopen with the next game', async (t) => {
  const { bowl, status, see, main } = await setup(t, {
    signedIn: 'Asha',
    game: { oversPerInnings: 1 },
  });
  await sixDots(bowl);
  await bowl(0);
  await status('Predictions reopen when the next match starts');
  await see('.eyebrow:text-is("PICKS CLOSED")');
  assert.equal(await main.getAttribute('aria-disabled'), 'true');
  assert.equal(await main.page().locator('.choices [aria-disabled="true"]').count(), 3);
  await main.page().getByRole('button', { name: '11+' }).click({ force: true });
  assert.equal(await main.page().locator('.choices [aria-pressed="true"]').count(), 0);
  for (let i = 0; i < 5; i++) await bowl(0);
  await status('Locks when over 1 starts');
  await see('.eyebrow:text-is("1ST INNINGS · OVER 1")');
});

test('a wide starts the over, and a pick that was not locked is cleared', async (t) => {
  const { bowl, click, status, pressed, see } = await setup(t, { signedIn: 'Asha' });
  await click('0–5');
  assert.deepEqual(await pressed(), ['0–5']);
  await bowl(1, 'wide');
  await status('Locks when over 2 starts · 6 balls left in over 1');
  await see('.eyebrow:text-is("1ST INNINGS · OVER 2")');
  assert.deepEqual(await pressed(), []);
  for (let i = 0; i < 5; i++) await bowl(0);
  await status('Locks when over 2 starts · 1 ball left in over 1');
});

test('a late answer belongs to the over it was sent for', async (t) => {
  const client = await setup(t, { signedIn: 'Asha' });
  const { page, bowl, click, status, see, pressed, main, asked } = client;
  const sent = await hold(page, PREDICTIONS, { method: 'POST' });
  await click('6–10');
  await click('Lock prediction');
  const release = await sent();
  await status('Sending your prediction…');
  // A second press while the first is on its way sends nothing.
  await main.click({ force: true });
  assert.equal((await asked()).filter((r) => r === 'POST predictions').length, 1);
  await bowl(0);
  await status('Locks when over 2 starts · 5 balls left in over 1');
  await release();
  await see('[role="alert"]:text-is("Over 1: This over has already started or finished")');
  assert.deepEqual(await pressed(), []);
});

test('a rejection stays on screen when the over moves on just after it', async (t) => {
  const { page, bowl, click, see } = await setup(t, { signedIn: 'Asha' });
  const error = 'This over has already started or finished';
  await page.route(PREDICTIONS, (route) =>
    route.request().method() === 'POST'
      ? route.fulfill({ status: 409, json: { error } })
      : route.fallback(),
  );
  await click('6–10');
  await click('Lock prediction');
  await see('[role="alert"]:text-is("' + error + '")');
  await bowl(0);
  await see('[role="alert"]:text-is("Over 1: ' + error + '")');
});

test('an accepted answer that arrives late does not lock the next over', async (t) => {
  const { page, bowl, click, status, see, main } = await setup(t, { signedIn: 'Asha' });
  const sent = await hold(page, PREDICTIONS, { method: 'POST', early: true });
  await click('6–10');
  await click('Lock prediction');
  const release = await sent();
  await bowl(0);
  await status('Locks when over 2 starts · 5 balls left in over 1');
  await release();
  await click('Predict');
  await see('.history .fall:has-text("Over 1 · 6–10")');
  await status('Locks when over 2 starts · 5 balls left in over 1');
  assert.equal(await main.textContent(), 'Lock prediction');
});

test('a list read before the lock does not unlock the card', async (t) => {
  const { page, click, status, see } = await setup(t, { signedIn: 'Asha' });
  const sent = await hold(page, PREDICTIONS, { early: true });
  await page.reload();
  await see('.badge.Live');
  const release = await sent();
  await click('6–10');
  await click('Lock prediction');
  await status('Locked: 6–10 runs for over 1');
  await release();
  await page.clock.runFor(100);
  await status('Locked: 6–10 runs for over 1');
});

test('points appear after the over without a reload', async (t) => {
  const { bowl, click, status, see, wait, page } = await setup(t, { signedIn: 'Asha' });
  await click('0–5');
  await click('Lock prediction');
  await status('Locked: 0–5 runs for over 1');
  await click('Predict');
  await see('.history .fall:has-text("Waiting")');
  for (let i = 0; i < 5; i++) await bowl(1);
  await page.clock.runFor(1100);
  await bowl(0);
  await wait('.history .fall:has-text("+10 pts")');
  await see('[role="status"]:text-is("Over 1 result: +10 pts")');
  await wait('.standing.mine:has-text("10 pts")');
});

test('an over cut short is shown as void', async (t) => {
  const { bowl, click, status, wait } = await setup(t, {
    signedIn: 'Asha',
    game: { maxWickets: 1 },
  });
  await click('0–5');
  await click('Lock prediction');
  await status('Locked: 0–5 runs for over 1');
  await click('Predict');
  // Nothing is scored, so no board is pushed: the new innings is what reloads the list.
  await bowl(0, 'legal', true);
  await wait('.history .fall:has-text("Void: over cut short")');
});

test('a new over shows a prediction made elsewhere', async (t) => {
  const { bowl, add, users, status, page, see } = await setup(t, { signedIn: 'Asha' });
  await status('Locks when over 1 starts');
  add(users[0].id, { over: 2, bucket: '11+' });
  await bowl(0);
  await see('.eyebrow:text-is("1ST INNINGS · OVER 2")');
  await page.clock.runFor(1100);
  await status('Locked: 11+ runs for over 2');
});

test('earlier games come after the current one and are marked', async (t) => {
  const { page, click, see } = await setup(t, {
    game: { currentGame: 2 },
    profile: ({ player, add }, tokenFor) => {
      const user = player('Asha');
      add(user.id, { game: 1, status: 'scored', points: 3 });
      add(user.id, { game: 2 });
      return { ...user, token: tokenFor(user) };
    },
  });
  await click('Predict');
  await see('.history .fall:has-text("+3 pts")');
  assert.deepEqual(await page.locator('.history .fall').allTextContents(), [
    'Inn 1 · Over 1 · 0–5Waiting',
    'Inn 1 · Over 1 · 0–5Earlier: match 1+3 pts',
  ]);
});

test('nothing can be locked while the score is not live', async (t) => {
  const { click, status, main, reconnect, page } = await setup(t, { signedIn: 'Asha' });
  await click('0–5');
  await reconnect();
  await status('Reconnecting. You can lock once the score is live');
  assert.equal(await main.getAttribute('aria-disabled'), 'true');
  await main.click({ force: true });
  assert.equal(await main.textContent(), 'Lock prediction');
  assert.equal(await page.locator('.lockStatus:has-text("Sending")').count(), 0);
});

test('the simulated preview offers no prediction', async (t) => {
  const { page, see, status, main } = await setup(t, { signedIn: 'Asha' });
  // The preview is for a fan with no saved score: the live visit above has just saved one.
  await page.addInitScript(() => window.localStorage.removeItem('krik-saved'));
  await page.route('**/api/matches/demo', (route) => route.fulfill({ status: 503, json: {} }));
  await page.reload();
  await see('.badge.Preview');
  await status('Predictions are off in this simulated preview');
  assert.equal(await main.getAttribute('aria-disabled'), 'true');
  assert.equal(await page.locator('.choices [aria-disabled="true"]').count(), 3);
});

test('a pushed board updates the screen, and an older one is ignored', async (t) => {
  const { hub, bowl, click, see, rows, player, lastSeq } = await setup(t);
  await click('Leaderboard');
  await see('.leaderboard :text("No points yet")');
  player('Ravi', 10);
  await hub.publishLeaderboard('demo');
  await see('.standing:has-text("Ravi")');
  const older = {
    type: 'leaderboard',
    game: 1,
    asOf: lastSeq() - 1,
    players: 0,
    entries: [],
    lastGame: null,
  };
  for (const socket of hub.wss.clients) socket.send(JSON.stringify(older));
  // The ball arrives after the old board, so the old board has been handled by now.
  await bowl(1);
  await see('.score strong:text-is("1/0")');
  assert.deepEqual(await rows(), ['#1 Ravi 1 over 10 pts']);
});

test('a slow GET does not replace a newer pushed board', async (t) => {
  const { page, hub, bowl, click, see, rows, player, reconnect, back } = await setup(t);
  await click('Leaderboard');
  await see('.leaderboard :text("No points yet")');
  await reconnect();
  const sent = await hold(page, LEADERBOARD, { early: true });
  await back();
  await page.clock.runFor(1100);
  const release = await sent();
  player('Ravi', 10);
  await bowl(1);
  await hub.publishLeaderboard('demo');
  await see('.standing:has-text("Ravi")');
  await release();
  await bowl(1);
  await see('.score strong:text-is("2/0")');
  assert.deepEqual(await rows(), ['#1 Ravi 1 over 10 pts']);
});

test('a board pushed while disconnected is read after reconnecting', async (t) => {
  const { click, see, wait, player, reconnect, back } = await setup(t);
  await click('Leaderboard');
  await see('.leaderboard :text("No points yet")');
  await reconnect();
  player('Ravi', 10);
  await back();
  await wait('.standing:has-text("Ravi")');
});

test('a silent replacement reads the board too', async (t) => {
  const { page, hub, click, see, wait, player } = await setup(t);
  await click('Leaderboard');
  await see('.leaderboard :text("No points yet")');
  player('Ravi', 10);
  for (const socket of hub.wss.clients) {
    socket.send = () => {};
    socket._socket.pause();
  }
  await page.clock.runFor(15_000);
  await wait('.standing:has-text("Ravi")');
});

test('reloads after a push are spread out and never doubled', async (t) => {
  const { page, hub, click, see, player, boardReads } = await setup(t, { signedIn: 'Asha' });
  await click('Leaderboard');
  await see('.leaderboard :text("No points yet")');
  await page.clock.runFor(1100);
  const before = await boardReads();
  const sent = await hold(page, LEADERBOARD);
  async function push(name) {
    player(name, 10);
    await hub.publishLeaderboard('demo');
    // The hub only sends a newer board, so each push needs a newer ball.
    await see('.standing:has-text("' + name + '")');
  }
  await push('Ravi');
  // The pushed board is on screen, but the fan's own reload waits for its random moment.
  assert.equal(await boardReads(), before);
  await page.clock.runFor(1100);
  const release = await sent();
  assert.equal(await boardReads(), before + 1);
  const row = { rank: 1, userId: '99', name: 'Meera', points: 10, predictions: 1 };
  for (const socket of hub.wss.clients)
    socket.send(JSON.stringify({ ...boardMessage(), asOf: 1000, entries: [row] }));
  await see('.standing:has-text("Meera")');
  await page.clock.runFor(1100);
  assert.equal(await boardReads(), before + 1);
  await release();
  await page.clock.runFor(1100);
  assert.equal(await boardReads(), before + 2);
});

test('ties share a rank, and the own row follows when outside the top ten', async (t) => {
  const { click, see, rows, page } = await setup(t, {
    seed: ({ player }) => {
      player('Asha', 30);
      player('Bina', 30);
      // The same name as the signed-in fan, who is told apart by id only.
      player('Ravi', 20);
      for (let i = 1; i <= 8; i++) player('Fan ' + i, 10);
    },
    profile: ({ player, add }, tokenFor) => {
      const user = player('Ravi');
      add(user.id, { status: 'scored', points: 3 });
      return { ...user, token: tokenFor(user) };
    },
  });
  await click('Leaderboard');
  await see('.standing.mine');
  const list = await rows();
  assert.equal(list.length, 11);
  assert.deepEqual(list.slice(0, 4), [
    '#1 Asha 1 over 30 pts',
    '#1 Bina 1 over 30 pts',
    '#3 Ravi 1 over 20 pts',
    '#4 Fan 1 1 over 10 pts',
  ]);
  assert.equal(list[10], '#12 Ravi You 1 over 3 pts');
  assert.equal(await page.locator('.standing.mine').count(), 1);
});

test('the own row is highlighted once inside the top ten', async (t) => {
  const { click, see, rows, page } = await setup(t, {
    profile: ({ player }, tokenFor) => {
      const user = player('Asha', 10);
      return { ...user, token: tokenFor(user) };
    },
  });
  await click('Leaderboard');
  await see('.standing.mine');
  assert.deepEqual(await rows(), ['#1 Asha You 1 over 10 pts']);
  assert.equal(await page.locator('.leaderboard :text("Your place")').count(), 0);
});

test('the last match shows its top three', async (t) => {
  const { click, see, page } = await setup(t, {
    game: { currentGame: 2 },
    seed: ({ player }) => {
      for (const [name, points] of [
        ['Asha', 30],
        ['Bina', 20],
        ['Chitra', 10],
        ['Dev', 3],
      ])
        player(name, points, { game: 1 });
    },
  });
  await click('Leaderboard');
  await see('.lastGame .standing');
  assert.deepEqual(await page.locator('.lastGame .who').allTextContents(), [
    'Asha',
    'Bina',
    'Chitra',
  ]);
  await see(
    '.leaderboard :text("No points yet. The first scores appear when an over is completed.")',
  );
});

test('the board has loading and error states, and a failed refresh keeps it', async (t) => {
  let fail = true,
    release;
  const gate = new Promise((resolve) => (release = resolve));
  const client = await setup(t, {
    seed: ({ player }) => player('Ravi', 10),
    routes: [
      [
        LEADERBOARD,
        async (route) => {
          await gate;
          if (fail) await route.fulfill({ status: 500, json: { error: 'x' } });
          else await route.continue();
        },
      ],
    ],
  });
  const { page, click, see, reconnect, back } = client;
  await click('Leaderboard');
  await see('.leaderboard [role="status"]:text-is("Loading the leaderboard…")');
  release();
  await see('.leaderboard [role="alert"]:text-is("Could not load the leaderboard.")');
  fail = false;
  await click('Try again');
  await see('.standing:has-text("Ravi")');
  fail = true;
  await reconnect();
  const failed = page.waitForResponse(LEADERBOARD);
  await back();
  await page.clock.runFor(1100);
  await (await failed).finished();
  await page.clock.runFor(100);
  await see('.standing:has-text("Ravi")');
  assert.equal(await page.locator('.leaderboard [role="alert"]').count(), 0);
});

test('switching account drops the late answer of the previous one', async (t) => {
  const { page, click, see, add, users, player } = await setup(t, { signedIn: 'Asha' });
  add(users[0].id, { bucket: '11+' });
  const sent = await hold(page, PREDICTIONS, { early: true });
  await page.reload();
  await see('.badge.Live');
  const release = await sent();
  // The second account signs in through the real route.
  player('Bina');
  const bina = users.at(-1);
  bina.email = 'bina@example.test';
  bina.passwordHash = await hashPassword('test-password');
  add(bina.id, { bucket: '0-5' });
  await click('Asha');
  await click('Sign out');
  await click('Sign in');
  await page.getByLabel('Email', { exact: true }).fill('bina@example.test');
  await page.getByLabel('Password', { exact: true }).fill('test-password');
  await page.locator('dialog .primary').click();
  await see('.lockStatus:has-text("Locked: 0–5")');
  await release();
  await page.clock.runFor(100);
  await see('.lockStatus:has-text("Locked: 0–5")');
});

test('a long name is cut and nothing scrolls sideways at 320 px', async (t) => {
  const name = 'W'.repeat(80);
  const { page, click, see } = await setup(t, {
    viewport: { width: 320, height: 640 },
    seed: ({ player }) => player(name, 100, { game: 1 }),
    profile: ({ player }, tokenFor) => {
      const user = player(name, 10);
      return { ...user, token: tokenFor(user) };
    },
  });
  for (const tab of ['Predict', 'Leaderboard']) {
    await click(tab);
    await see('.standing .who');
    assert.equal(await page.locator('body').evaluate((body) => body.scrollWidth), 320);
    const who = await page
      .locator('.standing .who')
      .first()
      .evaluate((el) => ({ cut: el.scrollWidth > el.clientWidth, width: el.clientWidth }));
    assert.ok(who.cut && who.width > 40, JSON.stringify(who));
    // The points at the end of the row are still inside the panel.
    const inside = await page
      .locator('.standing')
      .first()
      .evaluate(
        (row) =>
          row.lastElementChild.getBoundingClientRect().right <= row.getBoundingClientRect().right,
      );
    assert.ok(inside);
    // The name gives way, not the rank, which stays on one line.
    const rank = await page
      .locator('.standing b')
      .first()
      .evaluate((el) => el.getClientRects()[0].height);
    assert.ok(rank < 30, 'rank is ' + rank + ' px high');
  }
});

test('a name with markup is shown as text', async (t) => {
  const name = '<img src=x onerror="window.injected=1">';
  const { page, click, see } = await setup(t, { seed: ({ player }) => player(name, 10) });
  await click('Leaderboard');
  await see('.standing .who');
  assert.equal(await page.locator('.standing .who').textContent(), name);
  assert.equal(await page.locator('.leaderboard img').count(), 0);
});

// Animations running on the batting team's score right now.
const popping = (page) =>
  page.evaluate(() => document.querySelector('.score strong').getAnimations().length);
const popped = (page, times) =>
  page.waitForFunction(
    (n) => window.started.filter((s) => s === 'pop STRONG').length === n,
    times,
    { polling: 20 },
  );

test('the score animates once for a live ball, and not for a catch-up', async (t) => {
  const { page, hub, bowl, see, click, reconnect, back, deliver } = await setup(t);
  assert.equal(await popping(page), 0);
  await bowl(1);
  await see('.score strong.pop:text-is("1/0")');
  await popped(page, 1);
  // The same element stays through a tab change, so its animation cannot run again.
  const shown = await page.locator('.score strong').first().elementHandle();
  await click('Predict');
  await click('Live');
  assert.ok(await shown.evaluate((el) => el === document.querySelector('.score strong')));

  await reconnect();
  deliver({ kind: 'legal', totalRuns: 2, batterRuns: 2, wicket: false });
  await back();
  await see('.score strong:text-is("3/0")');
  assert.equal(await popping(page), 0);

  for (const socket of hub.wss.clients) {
    socket.send = () => {};
    socket._socket.pause();
  }
  deliver({ kind: 'legal', totalRuns: 4, batterRuns: 4, wicket: false });
  await page.clock.runFor(15_000);
  await see('.score strong:text-is("7/0")');
  assert.equal(await popping(page), 0);

  await bowl(1);
  await see('.score strong.pop:text-is("8/0")');
  await popped(page, 2);

  // A snapshot behind the client makes it fetch the match again before it reconnects.
  for (const socket of hub.wss.clients) socket.send(JSON.stringify({ type: 'snapshot', seq: 0 }));
  await see('.badge.Reconnecting');
  deliver({ kind: 'legal', totalRuns: 1, batterRuns: 1, wicket: false });
  // The new socket says nothing, so the fetched score is on screen before the client is Live.
  hub.wss.prependListener('connection', (socket) => (socket.send = () => {}));
  await page.evaluate(() => window.dispatchEvent(new window.Event('online')));
  await see('.score strong:text-is("9/0")');
  await see('.badge.Connecting');
  assert.equal(await popping(page), 0);
});

test('reduced motion turns the score and delivery animations off', async (t) => {
  const { page, bowl, see } = await setup(t);
  await bowl(1);
  await see('.score strong.pop');
  await see('.delivery');
  const names = () =>
    page.evaluate(() =>
      ['.score strong.pop', '.delivery'].map(
        (s) => getComputedStyle(document.querySelector(s)).animationName,
      ),
    );
  assert.deepEqual(await names(), ['pop', 'slide']);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  assert.deepEqual(await names(), ['none', 'none']);
});

test('the timeline has a heading with the runs of each over', async (t) => {
  const { page, bowl, see } = await setup(t);
  for (let i = 0; i < 6; i++) await bowl(i === 0 ? 1 : 0);
  await bowl(1, 'wide');
  await see('.overHeading:text-is("Over 2 · 1 run")');
  await bowl(4);
  await see('.overHeading:text-is("Over 2 · 5 runs")');
  assert.deepEqual(await page.locator('.overHeading').allTextContents(), [
    'Over 2 · 5 runs',
    'Over 1 · 1 run',
  ]);
});

test('only the first join reads at once; later ones wait a random moment', async (t) => {
  const { page, see, reconnect, back, boardReads } = await setup(t);
  assert.equal(await boardReads(), 1);
  await reconnect();
  await back();
  assert.equal(await boardReads(), 1);
  await page.clock.runFor(1100);
  await see('.badge.Live');
  assert.equal(await boardReads(), 2);
});

test('the own predictions are read again after a reconnection', async (t) => {
  const { add, users, status, wait, reconnect, back } = await setup(t, { signedIn: 'Asha' });
  await status('Locks when over 1 starts');
  await reconnect();
  add(users[0].id, { bucket: '11+' });
  await back();
  await wait('.lockStatus:text-is("Locked: 11+ runs for over 1")');
});

test('after a database restore the next board replaces the one on screen', async (t) => {
  const client = await setup(t);
  const { page, click, see, bowl, player, rewind, deliver, reconnect } = client;
  player('Ravi', 10);
  for (let i = 0; i < 3; i++) await bowl(0);
  await page.reload();
  await see('.badge.Live');
  await click('Leaderboard');
  await see('.standing:has-text("Ravi")');
  await reconnect();
  rewind();
  deliver({ kind: 'legal', totalRuns: 1, batterRuns: 1, wicket: false });
  player('Meera', 20);
  await page.evaluate(() => window.dispatchEvent(new window.Event('online')));
  // The first connection finds the match behind, and the next one reads it all again.
  for (let i = 0; i < 10; i++) {
    await page.clock.runFor(1100);
    if (await page.locator('.standing:has-text("Meera")').isVisible()) return;
  }
  await see('.standing:has-text("Meera")');
});

for (const value of ['{broken', '"text"', 'null']) {
  test('a stored profile of ' + value + ' counts as signed out', async (t) => {
    const { see, main } = await setup(t, { profile: () => value, raw: true });
    await see('.login:has-text("Sign in")');
    assert.equal(await main.textContent(), 'Sign in to predict');
  });
}

for (const method of ['getItem', 'setItem']) {
  test('blocked storage (' + method + ') still lets a fan sign in', async (t) => {
    const { page, click, see, status, player, users } = await setup(t, {
      init: [
        (name) => {
          window.Storage.prototype[name] = () => {
            throw new window.DOMException('blocked', 'SecurityError');
          };
        },
        method,
      ],
    });
    player('Asha');
    users.at(-1).passwordHash = await hashPassword('test-password');
    await click('Sign in');
    await page.getByLabel('Email', { exact: true }).fill(users.at(-1).email);
    await page.getByLabel('Password', { exact: true }).fill('test-password');
    await page.locator('dialog .primary').click();
    await see('.login:has-text("Asha")');
    await click('6–10');
    await click('Lock prediction');
    await status('Locked: 6–10 runs for over 1');
  });
}

test('a retry that works keeps focus in the panel, and only if the button had it', async (t) => {
  let fail = true;
  const route = [
    LEADERBOARD,
    (request) =>
      fail ? request.fulfill({ status: 500, json: { error: 'x' } }) : request.continue(),
  ];
  const { page, click, see } = await setup(t, { routes: [route] });
  await click('Leaderboard');
  const retry = page.getByRole('button', { name: 'Try again' });
  await retry.focus();
  fail = false;
  await page.keyboard.press('Enter');
  await see('.leaderboard :text("No points yet")');
  assert.equal(await page.evaluate(() => document.activeElement.textContent), 'Leaderboard');
  assert.equal(await page.evaluate(() => document.activeElement.tagName), 'H2');

  // The same board arriving while focus is elsewhere leaves it there.
  fail = true;
  await page.reload();
  await see('.badge.Live');
  await click('Leaderboard');
  await retry.waitFor();
  const elsewhere = page.getByRole('button', { name: 'Krikbuzz home' });
  await elsewhere.focus();
  // React puts focus back after an update, so a jump to the heading shows only as an event.
  await page.evaluate(() => {
    window.focused = [];
    window.addEventListener('focusin', (e) => window.focused.push(e.target.tagName), true);
  });
  fail = false;
  // Pressed by script, which does not move focus.
  await retry.evaluate((button) => button.click());
  await see('.leaderboard :text("No points yet")');
  assert.ok(await elsewhere.evaluate((button) => button === document.activeElement));
  assert.ok(!(await page.evaluate(() => window.focused)).includes('H2'));
});

test('the locked button looks inactive and is still readable', async (t) => {
  const { click, status, main } = await setup(t, { signedIn: 'Asha' });
  await click('0–5');
  const style = () =>
    main.evaluate((button) => {
      const light = (colour) => {
        const [r, g, b] = colour.match(/[\d.]+/g).map((part) => {
          const v = part / 255;
          return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
        });
        return 0.2126 * r + 0.7152 * g + 0.0722 * b;
      };
      const { color, backgroundColor, opacity } = getComputedStyle(button);
      const [low, high] = [light(color), light(backgroundColor)].sort((a, b) => a - b);
      return { contrast: (high + 0.05) / (low + 0.05), opacity, backgroundColor };
    });
  // The colour changes in a short transition.
  await main.evaluate((button) => Promise.all(button.getAnimations().map((a) => a.finished)));
  const active = await style();
  await click('Lock prediction');
  await status('Locked: 0–5 runs for over 1');
  await main.evaluate((button) => Promise.all(button.getAnimations().map((a) => a.finished)));
  const locked = await style();
  assert.equal(locked.opacity, '1');
  assert.ok(locked.contrast >= 4.5, 'contrast ' + locked.contrast);
  assert.notEqual(locked.backgroundColor, active.backgroundColor);
});

test('a lost answer is forgotten once the list shows the prediction', async (t) => {
  const { page, click, status, see, wait, reconnect, back } = await setup(t, { signedIn: 'Asha' });
  await page.route(PREDICTIONS, async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    await route.fetch();
    await route.abort();
  });
  await click('6–10');
  await click('Lock prediction');
  await see('[role="alert"]:text-is("Could not reach the server. Try again.")');
  await reconnect();
  await back();
  await wait('.lockStatus:text-is("Locked: 6–10 runs for over 1")');
  await status('Locked: 6–10 runs for over 1');
  assert.equal(await page.locator('.prediction [role="alert"]').count(), 0);
});

test('an innings that ends in its last over shows the void at once', async (t) => {
  const { bowl, click, status, see, wait } = await setup(t, {
    signedIn: 'Asha',
    game: { oversPerInnings: 2, maxWickets: 1 },
  });
  await bowl(0);
  await click('0–5');
  await click('Lock prediction');
  await status('Locked: 0–5 runs for over 2');
  await click('Predict');
  for (let i = 0; i < 6; i++) await bowl(0);
  // The next innings is already the open one, and nothing is scored when this one ends.
  await see('.eyebrow:text-is("2ND INNINGS · OVER 1")');
  await wait('.history .fall:has-text("Waiting")');
  await bowl(0, 'legal', true);
  await wait('.history .fall:has-text("Void: over cut short")');
});

test('the rocket art stays clear of the buckets at every width', async (t) => {
  const { page, click } = await setup(t, { signedIn: 'Asha' });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await click('Predict');
  for (const width of [320, 390, 560, 800, 1000, 1360, 1920]) {
    await page.setViewportSize({ width, height: 900 });
    const gap = await page.evaluate(
      () =>
        document.querySelector('.choices').getBoundingClientRect().top -
        document.querySelector('.rocket').getBoundingClientRect().bottom,
    );
    // The art floats a few pixels when motion is allowed.
    assert.ok(gap > 10, gap + ' px between them at ' + width);
  }
});

test('a late answer after an account switch is dropped', async (t) => {
  const { page, click, see, add, users, player, predictions } = await setup(t, {
    signedIn: 'Asha',
  });
  player('Bina');
  const bina = users.at(-1);
  bina.passwordHash = await hashPassword('test-password');
  add(bina.id, { over: 9, bucket: '11+' });
  const sent = await hold(page, PREDICTIONS, { method: 'POST', early: true });
  await click('6–10');
  await click('Lock prediction');
  const release = await sent();
  await click('Asha');
  await click('Sign out');
  await click('Sign in');
  await page.getByLabel('Email', { exact: true }).fill(bina.email);
  await page.getByLabel('Password', { exact: true }).fill('test-password');
  await page.locator('dialog .primary').click();
  await click('Predict');
  await see('.history .fall:has-text("Over 9")');
  await release();
  await page.clock.runFor(100);
  assert.equal(predictions.length, 2);
  assert.equal(await page.locator('.history .fall').count(), 1);
  await see('.history .fall:has-text("Over 9")');
  await see('.lockStatus:has-text("Locks when over 1 starts")');
});

test('the own row of one game is not shown beside the board of another', async (t) => {
  const { hub, click, see, page } = await setup(t, {
    seed: ({ player }) => {
      for (let i = 1; i <= 10; i++) player('Fan ' + i, 10);
    },
    profile: ({ player }, tokenFor) => {
      const user = player('Asha', 3);
      return { ...user, token: tokenFor(user) };
    },
  });
  await click('Leaderboard');
  await see('.standing.mine');
  const next = { ...boardMessage(), game: 2, asOf: 1000 };
  for (const socket of hub.wss.clients) socket.send(JSON.stringify(next));
  await see('.leaderboard :text("Match 2 ·")');
  assert.equal(await page.locator('.standing.mine').count(), 0);
});

test('predictions that cannot be loaded are said to have failed', async (t) => {
  const route = [PREDICTIONS, (request) => request.fulfill({ status: 500, json: { error: 'x' } })];
  const { click, see } = await setup(t, { signedIn: 'Asha', routes: [route] });
  await click('Predict');
  await see('.history :text-is("Could not load your predictions.")');
});

test('only the new delivery is animated', async (t) => {
  const { page, bowl, see } = await setup(t);
  for (let i = 0; i < 6; i++) await bowl(0);
  await see('.delivery >> nth=5');
  // The earlier rows must have finished entering before anything is counted.
  await page.waitForFunction(
    () => !document.getAnimations().some((a) => a.effect.target.matches('.delivery')),
    null,
    { polling: 20 },
  );
  await page.evaluate(() => {
    window.entered = [];
    window.addEventListener(
      'animationstart',
      (e) => e.target.matches('.delivery') && window.entered.push(e.target.textContent),
      true,
    );
  });
  // Two balls: one that opens a new over and one that joins it.
  for (const [runs, total] of [
    [4, 1],
    [2, 2],
  ]) {
    await bowl(runs);
    await page.waitForFunction((n) => window.entered.length >= n, total, { polling: 20 });
    const entered = await page.evaluate(() => window.entered);
    assert.equal(entered.length, total);
    assert.equal(entered.at(-1), await page.locator('.delivery').first().textContent());
  }
});
