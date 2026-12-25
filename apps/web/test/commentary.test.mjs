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
import { applyDelivery } from '../../api/src/engine.js';
import { DEMO_MATCH } from '../../api/src/db.js';

const HISTORY = '**/api/matches/demo/commentary?*';
let browser;
before(async () => {
  browser = await chromium.launch({ executablePath: process.env.BROWSER_EXE });
});
after(() => browser.close());

// Saved lines, as PostgreSQL would hold them, behind the server's own route and push.
function memoryCommentary() {
  const lines = new Map();
  const asked = [];
  return {
    lines,
    asked,
    save: (seq, text) => lines.set(seq, text),
    list(since) {
      asked.push(since);
      return [...lines]
        .filter(([seq]) => seq > since)
        .sort(([a], [b]) => a - b)
        .map(([seq, text]) => ({ seq, text }));
    },
  };
}

// The real engine bowls into memory, and the real hub tells the page.
function memoryMatch() {
  const start = {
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
  let match = start;
  const balls = [];
  const since = (seq) => balls.filter((ball) => ball.seq > seq);
  const store = {
    getMatch: () => match,
    getBallsSince: (_, seq) => ({ balls: since(seq) }),
    getSnapshotAndBallsSince: (_, seq) => ({ match, highestSeq: match.lastSeq, balls: since(seq) }),
    getLeaderboard: () => ({
      game: match.currentGame,
      asOf: match.lastSeq,
      players: 0,
      entries: [],
      lastGame: null,
      me: null,
    }),
    listPredictions: () => [],
  };
  function bowl(runs = 0, wicket = false) {
    const outcome = { kind: 'legal', totalRuns: runs, batterRuns: runs, wicket };
    const { ball, nextMatch, result } = applyDelivery(match, outcome);
    const event = { ...ball, seq: match.lastSeq + 1, recordedAt: new Date().toISOString() };
    balls.push(event);
    match = { ...match, ...nextMatch, lastSeq: event.seq, updatedAt: event.recordedAt };
    if (result) match.lastResult = { ...result, finalSeq: event.seq };
    return event;
  }
  // The database goes back to before its first ball.
  function restore() {
    match = start;
    balls.length = 0;
  }
  return { store, bowl, restore, current: () => match };
}

// The page clock is paused, as in chat.test.mjs.
async function setup(t, { seed, routes = [], viewport, live = true } = {}) {
  const { store, bowl, restore, current } = memoryMatch();
  const commentary = memoryCommentary();
  const server = http.createServer(
    createApp({
      store: { ...store, listCommentary: (_, since) => commentary.list(since) },
      jwtSecret: 'test-only',
      staticDir: fileURLToPath(new URL('../dist/', import.meta.url)),
      logger: null,
    }),
  );
  const hub = attachWebSocketHub(server, { store, logger: { error() {} } });
  seed?.({ bowl, commentary });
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
    // How many commentary events the page has been given.
    window.linesHeard = 0;
    window.WebSocket = class extends window.WebSocket {
      constructor(...args) {
        super(...args);
        this.addEventListener('message', ({ data }) => {
          if (JSON.parse(data).type === 'commentary') window.linesHeard++;
        });
      }
    };
  });
  for (const route of routes) await page.route(...route);
  await page.goto('http://127.0.0.1:' + server.address().port + '/?match=demo');
  const see = (selector) => page.locator(selector).first().waitFor();
  await see(live ? '.badge.Live' : '.badge.Preview');

  const rows = page.locator('.delivery');
  // Newest ball first: the text of its line without the label, or null.
  const lines = () =>
    rows.evaluateAll((list) =>
      list.map((row) => row.querySelector('.commentary')?.lastChild.textContent ?? null),
    );
  const line = (text) => see('.commentary:has-text("' + text + '")');
  const click = (name) => page.getByRole('button', { name, exact: true }).first().click();
  // Publishes a line and waits until the page has been given it.
  async function push(seq, text) {
    const heard = await page.evaluate(() => window.linesHeard);
    commentary.save(seq, text);
    hub.publishCommentary(DEMO_MATCH.id, { seq, text });
    await page.waitForFunction((n) => window.linesHeard > n, heard, { polling: 20 });
  }
  const bowlLive = (runs, wicket) => {
    const ball = bowl(runs, wicket);
    hub.publishBall(DEMO_MATCH.id, ball);
    return ball;
  };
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
    page,
    commentary,
    bowl,
    bowlLive,
    restore,
    current,
    see,
    rows,
    lines,
    line,
    click,
    push,
    reconnect,
    back,
  };
}

test('each ball shows its saved line under the facts, marked as AI and not announced', async (t) => {
  const { page, commentary, rows, lines, line } = await setup(t, {
    viewport: { width: 320, height: 700 },
    seed: ({ bowl, commentary }) => {
      bowl(4);
      bowl(1);
      commentary.save(1, 'Cracked away to the boundary ' + 'x'.repeat(120));
    },
  });
  await line('Cracked away');
  assert.deepEqual(await lines(), [null, 'Cracked away to the boundary ' + 'x'.repeat(120)]);
  assert.deepEqual(commentary.asked, [0]);
  assert.match(await rows.nth(1).textContent(), /to .*FOUR!.*AI Cracked away/);
  assert.equal(await page.getByRole('img', { name: 'AI commentary' }).count(), 1);
  // A ball without a line looks as it did before there was commentary.
  assert.equal(await rows.nth(0).locator('p').count(), 0);
  const live = '.commentary';
  assert.equal(
    await page.locator(live).evaluate((p) => !!p.closest('[aria-live], [role=status], [role=log]')),
    false,
  );
  assert.equal(await page.evaluate(() => document.body.scrollWidth), 320);
});

test('pushed lines join their balls, also when the line comes first', async (t) => {
  const { bowlLive, push, line, lines, commentary } = await setup(t, {
    seed: ({ bowl }) => bowl(4),
  });
  await push(1, 'First line');
  await line('First line');
  await push(2, 'Early line');
  assert.deepEqual(await lines(), ['First line']);
  bowlLive(1);
  await line('Early line');
  assert.deepEqual(await lines(), ['Early line', 'First line']);
  assert.equal(commentary.asked.length, 1);
});

test('a line pushed while another tab is open is there on return', async (t) => {
  const { page, see, click, push, line } = await setup(t, { seed: ({ bowl }) => bowl(4) });
  await click('Predict');
  await page.locator('.feed').waitFor({ state: 'detached' });
  await push(1, 'Heard from afar');
  await click('Live');
  await see('.feed');
  await line('Heard from afar');
});

test('a line arriving above does not move the row being read', async (t) => {
  const { page, rows, push, line } = await setup(t, {
    seed: ({ bowl }) => {
      for (let i = 0; i < 12; i++) bowl(0);
    },
  });
  const read = rows.nth(6);
  await read.evaluate((row) => {
    row.scrollIntoView();
    window.readRow = row;
  });
  // Rows slide in when first shown, so wait until they have come to rest.
  await page.waitForFunction(
    () =>
      !document
        .getAnimations()
        .some((a) => a.playState === 'running' && a.effect.getTiming().iterations === 1),
    null,
    { polling: 50 },
  );
  const top = () => page.evaluate(() => window.readRow.getBoundingClientRect().top);
  const before = await top();
  await push(12, 'Newest ball, far above the reader. '.repeat(4));
  await line('Newest ball');
  assert.ok(Math.abs((await top()) - before) < 1);
  assert.equal(await read.evaluate((row) => row === window.readRow), true);
});

test('lines missed while disconnected are read again, at a random moment', async (t) => {
  const { page, commentary, bowl, line, lines, reconnect, back } = await setup(t, {
    seed: ({ bowl, commentary }) => {
      bowl(4);
      commentary.save(1, 'Before the drop');
    },
  });
  await line('Before the drop');
  await reconnect();
  bowl(1);
  commentary.save(2, 'While you were away');
  await back();
  // Not at once: hundreds of fans reconnect together.
  assert.equal(commentary.asked.length, 1);
  await page.clock.runFor(1100);
  await line('While you were away');
  assert.deepEqual(await lines(), ['While you were away', 'Before the drop']);
  assert.equal(commentary.asked.length, 2);
});

test('a failed load says nothing and is tried again after the next reconnect', async (t) => {
  let failing = true;
  const reads = new EventEmitter();
  const failed = once(reads, 'failed', { signal: AbortSignal.timeout(7000) });
  const route = [
    HISTORY,
    async (request) => {
      if (!failing) return request.fallback();
      failing = false;
      await request.fulfill({ status: 500, json: { error: 'x' } });
      reads.emit('failed');
    },
  ];
  const { page, line, lines, reconnect, back } = await setup(t, {
    routes: [route],
    seed: ({ bowl, commentary }) => {
      bowl(4);
      commentary.save(1, 'Second time lucky');
    },
  });
  await failed;
  assert.deepEqual(await lines(), [null]);
  assert.equal(await page.getByRole('alert').count(), 0);
  await reconnect();
  await back();
  await page.clock.runFor(1100);
  await line('Second time lucky');
});

test('a new game starts without the old lines and asks only for its own', async (t) => {
  const client = await setup(t, {
    seed: ({ bowl, commentary }) => {
      bowl(4);
      commentary.save(1, 'Old game');
    },
  });
  const { page, commentary, bowlLive, current, see, lines, line, push, reconnect, back } = client;
  await line('Old game');
  while (current().currentGame === 1) bowlLive(6);
  await see('.meta:has-text("Match 2")');
  const finalSeq = current().lastSeq;
  await push(finalSeq + 1, 'New game');
  bowlLive(1);
  await line('New game');
  assert.deepEqual(await lines(), ['New game']);
  await reconnect();
  await back();
  const asked = page.waitForResponse((r) => r.url().includes('/commentary'));
  await page.clock.runFor(1100);
  await asked;
  assert.deepEqual(commentary.asked, [0, finalSeq]);
});

test('lines are forgotten when the match goes backwards', async (t) => {
  const client = await setup(t, {
    seed: ({ bowl, commentary }) => {
      bowl(4);
      bowl(4);
      commentary.save(1, 'Before the restore');
    },
  });
  const { page, commentary, bowl, restore, rows, lines, line, reconnect, back } = client;
  await line('Before the restore');
  await reconnect();
  restore();
  commentary.lines.clear();
  bowl(1);
  // The first connection finds the server behind, and the next one starts over.
  const refused = page.waitForEvent('websocket').then((socket) => socket.waitForEvent('close'));
  await page.evaluate(() => window.dispatchEvent(new window.Event('online')));
  await refused;
  await back();
  await rows.nth(1).waitFor({ state: 'detached' });
  assert.deepEqual(await lines(), [null]);
});

test('the preview match shows no lines and asks for none', async (t) => {
  const route = ['**/api/matches/demo', (request) => request.abort()];
  const { page, commentary, rows, lines } = await setup(t, { routes: [route], live: false });
  await rows.first().waitFor();
  await page.clock.runFor(5000);
  assert.ok((await lines()).every((text) => text === null));
  assert.deepEqual(commentary.asked, []);
});
