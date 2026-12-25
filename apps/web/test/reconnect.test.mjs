// Functions passed to the page run in the browser, where `window` exists.
/* global window, AbortSignal */
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import { setTimeout, clearTimeout } from 'node:timers';
import { fileURLToPath, URL } from 'node:url';
import process from 'node:process';
import { chromium } from 'playwright';
import { createApp } from '../../api/src/app.js';
import { attachWebSocketHub } from '../../api/src/ws.js';
import { applyDelivery } from '../../api/src/engine.js';
import { DEMO_MATCH } from '../../api/src/db.js';

let browser;
before(async () => {
  browser = await chromium.launch({ executablePath: process.env.BROWSER_EXE });
});
after(() => browser.close());

// Runs in the page. Keeps every status, score and flash the viewer could have seen, and
// every long timer, connection attempt and message, which show what the client is doing.
function record() {
  window.seen = { status: [], score: [], flash: [], timers: [], sockets: 0, messages: 0 };
  window.WebSocket = class extends window.WebSocket {
    constructor(...args) {
      super(...args);
      window.seen.sockets++;
      this.addEventListener('message', () => window.seen.messages++);
    }
  };
  const realSetTimeout = window.setTimeout;
  window.setTimeout = (callback, ms, ...args) => {
    if (ms >= 2000) window.seen.timers.push(ms);
    return realSetTimeout(callback, ms, ...args);
  };
  const note = (list, value) => {
    if (value && value !== list.at(-1)) list.push(value);
  };
  new window.MutationObserver(() => {
    const text = (selector) => window.document.querySelector(selector)?.textContent;
    note(window.seen.status, text('.badge'));
    note(window.seen.status, text('.retry') && 'error bar');
    note(window.seen.score, text('.score strong'));
    note(window.seen.flash, text('.celebration'));
  }).observe(window.document, {
    subtree: true,
    childList: true,
    characterData: true,
    attributes: true,
  });
}

// The page clock is paused, so no client timer fires unless a test advances it.
async function setup(t) {
  let match = {
    ...DEMO_MATCH,
    // Long enough that no test ends the innings.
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
  const store = {
    getMatch: () => match,
    getBallsSince: (_, since) => ({ balls: balls.filter((ball) => ball.seq > since) }),
    getSnapshotAndBallsSince: (_, since) => ({
      match,
      highestSeq: match.lastSeq,
      ...store.getBallsSince(_, since),
    }),
  };
  const server = http.createServer(
    createApp({
      store,
      staticDir: fileURLToPath(new URL('../dist/', import.meta.url)),
      logger: null,
    }),
  );
  const hub = attachWebSocketHub(server, { store });
  // Each new connection is logged with its cursor, and a test can tamper with it.
  const link = { since: [], tamper: null };
  hub.wss.prependListener('connection', (socket, request) => {
    link.since.push(Number(new URL(request.url, 'http://x').searchParams.get('since')));
    link.tamper?.(socket);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  function bowl(runs) {
    const { ball, nextMatch } = applyDelivery(match, {
      kind: 'legal',
      totalRuns: runs,
      batterRuns: runs,
      wicket: false,
    });
    const event = { ...ball, seq: balls.length + 1, recordedAt: new Date().toISOString() };
    balls.push(event);
    match = { ...match, ...nextMatch, lastSeq: event.seq, updatedAt: event.recordedAt };
    hub.publishBall(match.id, event);
  }
  bowl(1);

  // Routes are faked here, which a service worker would answer around.
  const context = await browser.newContext({ serviceWorkers: 'block' });
  t.after(async () => {
    await context.close();
    await hub.close();
    server.close();
  });
  const page = await context.newPage();
  page.setDefaultTimeout(7000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.clock.install({ time: 0 });
  await page.clock.pauseAt(1000);
  await page.addInitScript(record);

  const seen = () => page.evaluate(() => window.seen);
  const armed = async (ms) => (await seen()).timers.filter((value) => value === ms).length;
  const until = (check, arg) => page.waitForFunction(check, arg, { polling: 20 });
  // Resolves once the client has handled a message on a live connection after `action`.
  async function heard(action) {
    const count = await armed(15000);
    await action();
    await until((n) => window.seen.timers.filter((ms) => ms === 15000).length > n, count);
  }
  const score = (value) =>
    page
      .locator('.score strong:text-is("' + value + '")')
      .first()
      .waitFor();
  const badge = (value) => page.locator('.badge.' + value).waitFor();
  // Advances the clock and waits for the connection that this causes.
  async function connection(action) {
    const connected = once(hub.wss, 'connection', { signal: AbortSignal.timeout(7000) });
    await action();
    await connected;
  }
  const dispatch = (name) =>
    page.evaluate((type) => window.dispatchEvent(new window.Event(type)), name);
  const visibility = (value) =>
    page.evaluate((state) => {
      Object.defineProperty(window.document, 'visibilityState', {
        configurable: true,
        get: () => state,
      });
      window.document.dispatchEvent(new window.Event('visibilitychange'));
    }, value);
  // Counted in the page as they are made, so a late one cannot be missed.
  const attempts = async () => (await seen()).sockets;
  const retry = () => page.getByRole('button', { name: 'Retry' }).click();
  // Backoff delays carry random jitter, so they are the only fractional timers.
  const backoffs = async () => (await seen()).timers.filter((ms) => !Number.isInteger(ms));
  async function nextBackoff(n) {
    await until((count) => window.seen.timers.filter((ms) => ms % 1).length > count, n);
    return (await backoffs())[n];
  }
  // Closes the connection from the server, leaving the client waiting out a backoff.
  async function disconnect() {
    for (const socket of hub.wss.clients) socket.close();
    await badge('Reconnecting');
  }

  await page.goto('http://127.0.0.1:' + server.address().port + '/?match=demo');
  await until(() => window.seen.timers.includes(15000));
  await score('1/0');
  // Forget the initial load, so only what happens during the test is asserted.
  await page.evaluate(() => {
    for (const name of ['status', 'score', 'flash']) window.seen[name].splice(0);
    window.seen.status.push('Live');
    window.seen.score.push('1/0');
  });
  t.after(() => assert.deepEqual(errors, []));
  return {
    page,
    hub,
    link,
    bowl,
    seen,
    armed,
    until,
    heard,
    score,
    badge,
    connection,
    dispatch,
    visibility,
    attempts,
    retry,
    backoffs,
    nextBackoff,
    disconnect,
  };
}

// A dead network: nothing arrives, and a close() from the browser is never answered.
function kill(hub) {
  for (const socket of hub.wss.clients) {
    socket.send = () => {};
    socket._socket.pause();
  }
}

// Sends one message at a time, far enough apart for the page to paint each one. With
// `dropAfter`, the connection dies once that many messages have been written.
function trickle(socket, dropAfter = Infinity) {
  const send = socket.send.bind(socket);
  let queued = 0,
    timer;
  socket.send = (message) => {
    const n = ++queued;
    if (n > dropAfter) return;
    timer = setTimeout(
      () => send(message, () => n === dropAfter && setTimeout(() => socket.terminate(), 100)),
      n * 20,
    );
  };
  socket.on('close', () => clearTimeout(timer));
}

test('a dead connection is replaced after 15 s and the viewer stays Live', async (t) => {
  const { page, hub, link, bowl, seen, score, heard } = await setup(t);
  kill(hub);
  bowl(2);
  bowl(1);
  await page.clock.runFor(14_900);
  assert.equal(link.since.length, 1);
  await heard(() => page.clock.runFor(100));
  await score('4/0');
  assert.deepEqual(link.since, [1, 1]);
  assert.deepEqual((await seen()).status, ['Live']);
});

test('every message postpones the watchdog', async (t) => {
  const { page, link, bowl, heard } = await setup(t);
  await page.clock.runFor(10_000);
  await heard(() => bowl(1));
  await page.clock.runFor(10_000);
  await heard(() => bowl(1));
  assert.equal(link.since.length, 1);
});

test('a paused feed stays Live through several replacements', async (t) => {
  const { page, link, seen, heard } = await setup(t);
  for (let i = 0; i < 4; i++) await heard(() => page.clock.runFor(15_000));
  assert.equal(link.since.length, 5);
  assert.deepEqual((await seen()).status, ['Live']);
});

test('a silent replacement gets 5 s before the viewer is told', async (t) => {
  const { page, hub, link, badge, connection, seen } = await setup(t);
  kill(hub);
  link.tamper = (socket) => (socket.send = () => {});
  await connection(() => page.clock.runFor(15_000));
  await page.clock.runFor(4900);
  assert.deepEqual((await seen()).status, ['Live']);
  await page.clock.runFor(100);
  await badge('Reconnecting');
});

test('a replacement that is closed shows Reconnecting', async (t) => {
  const { page, hub, link, badge } = await setup(t);
  kill(hub);
  link.tamper = (socket) => socket.terminate();
  await page.clock.runFor(15_000);
  await badge('Reconnecting');
});

test('offline shows at once and online retries without waiting', async (t) => {
  const { dispatch, badge, link, seen } = await setup(t);
  await dispatch('offline');
  await badge('Reconnecting');
  // The clock is paused, so only the event can bring the connection back.
  await dispatch('online');
  await badge('Live');
  assert.equal(link.since.length, 2);
  assert.deepEqual((await seen()).status, ['Live', 'Reconnecting', 'error bar', 'Live']);
});

test('becoming visible retries at once, and becoming hidden does nothing', async (t) => {
  const { page, visibility, badge, attempts, disconnect } = await setup(t);
  await disconnect();
  await visibility('hidden');
  assert.equal(await attempts(), 1);
  // The clock is paused, so only the event can bring the connection back.
  await visibility('visible');
  assert.equal(await attempts(), 2);
  await badge('Live');
  // The backoff that was waiting must be gone, or it would connect again.
  await page.clock.runFor(3000);
  assert.equal(await attempts(), 2);
});

test('no event or button starts a second attempt while one is in flight', async (t) => {
  const { page, link, dispatch, visibility, retry, attempts, disconnect } = await setup(t);
  await disconnect();
  link.tamper = (socket) => (socket.send = () => {});
  await dispatch('online');
  assert.equal(await attempts(), 2);
  await dispatch('online');
  await visibility('visible');
  await retry();
  await page.locator('.badge.Connecting').waitFor();
  assert.equal(await attempts(), 2);
});

test('becoming visible after a long silence replaces the socket quietly', async (t) => {
  const { page, hub, bowl, visibility, score, attempts, seen, heard } = await setup(t);
  await visibility('visible');
  assert.equal(await attempts(), 1);
  kill(hub);
  bowl(2);
  // Moves the time on without firing timers, as in a suspended page.
  await page.clock.setSystemTime(60_000);
  await visibility('hidden');
  assert.equal(await attempts(), 1);
  await heard(() => visibility('visible'));
  await score('3/0');
  assert.equal(await attempts(), 2);
  assert.deepEqual((await seen()).status, ['Live']);
});

test('a recent message means the socket is kept when the page is shown', async (t) => {
  const { page, bowl, visibility, attempts, heard } = await setup(t);
  await page.clock.setSystemTime(60_000);
  await heard(() => bowl(1));
  await visibility('visible');
  assert.equal(await attempts(), 1);
});

test('a connecting socket that stays silent is given up after 10 s', async (t) => {
  const { page, link, dispatch, attempts, backoffs, disconnect } = await setup(t);
  await disconnect();
  link.tamper = (socket) => (socket.send = () => {});
  await dispatch('online');
  assert.equal(await attempts(), 2);
  const before = (await backoffs()).length;
  await page.clock.runFor(9900);
  assert.equal((await backoffs()).length, before);
  await page.clock.runFor(100);
  assert.equal((await backoffs()).length, before + 1);
});

test('a slow catch-up is not cut off while messages keep arriving', async (t) => {
  const { page, link, bowl, dispatch, score, badge, attempts, until, disconnect } = await setup(t);
  await disconnect();
  bowl(1);
  bowl(1);
  // The server's messages are held back, and released by hand.
  const held = [];
  let written;
  const queued = new Promise((resolve) => (written = resolve));
  link.tamper = (socket) => {
    const send = socket.send.bind(socket);
    socket.send = (message) => {
      held.push(() => send(message));
      if (held.length === 3) written();
    };
  };
  const received = await page.evaluate(() => window.seen.messages);
  await dispatch('online');
  await queued;
  for (const [i, release] of held.entries()) {
    await page.clock.runFor(8000);
    release();
    await until((n) => window.seen.messages > n, received + i);
  }
  await badge('Live');
  await score('3/0');
  assert.equal(await attempts(), 2);
});

// The first connection from now on is wrong in the way `spoil` makes it.
async function assertFullRefresh(t, spoil) {
  const client = await setup(t);
  const { page, hub, link, bowl, score, badge, attempts, nextBackoff, heard } = client;
  const requests = [];
  page.on('request', (request) => requests.push(new URL(request.url()).pathname));
  kill(hub);
  bowl(2);
  bowl(2);
  link.tamper = spoil;
  await page.clock.runFor(15_000);
  await badge('Reconnecting');
  const delay = await nextBackoff(0);
  // No tight loop: nothing more happens until the backoff ends.
  assert.equal(await attempts(), 2);
  assert.deepEqual(requests, []);
  link.tamper = null;
  await heard(() => page.clock.runFor(Math.ceil(delay)));
  await score('5/0');
  assert.ok(requests.includes('/api/matches/demo'));
}

test('a gap before live does a full refresh after a backoff', (t) =>
  assertFullRefresh(t, (socket) => {
    const send = socket.send.bind(socket);
    let sent = 0;
    // The second message is the first replayed ball.
    socket.send = (message) => ++sent !== 2 && send(message);
  }));

test('a snapshot behind our cursor does a full refresh after a backoff', (t) =>
  assertFullRefresh(t, (socket) => {
    const send = socket.send.bind(socket);
    socket.send = (message) => {
      const event = JSON.parse(message);
      if (event.type === 'snapshot') send(JSON.stringify({ ...event, seq: 0 }));
    };
  }));

test('online, a shown page and Retry each start the backoff again', async (t) => {
  const { page, hub, link, dispatch, visibility, retry, nextBackoff } = await setup(t);
  let count = 0;
  const next = () => nextBackoff(count++);
  link.tamper = (socket) => socket.terminate();
  for (const socket of hub.wss.clients) socket.terminate();
  for (const wake of [() => dispatch('online'), () => visibility('visible'), retry]) {
    await page.clock.runFor(Math.ceil(await next()));
    await page.clock.runFor(Math.ceil(await next()));
    assert.ok((await next()) >= 8000);
    await wake();
    const delay = await next();
    assert.ok(delay < 2800, delay + ' is not about 2000');
    await page.clock.runFor(Math.ceil(delay));
    await next();
    await dispatch('online');
  }
});

test('online during an attempt starts the backoff again if that attempt fails', async (t) => {
  const { page, hub, link, dispatch, connection, nextBackoff } = await setup(t);
  link.tamper = (socket) => socket.terminate();
  for (const socket of hub.wss.clients) socket.terminate();
  await page.clock.runFor(Math.ceil(await nextBackoff(0)));
  await page.clock.runFor(Math.ceil(await nextBackoff(1)));
  const delay = await nextBackoff(2);
  let pending;
  link.tamper = (socket) => {
    socket.send = () => {};
    pending = socket;
  };
  await connection(() => page.clock.runFor(Math.ceil(delay)));
  await dispatch('online');
  pending.terminate();
  assert.ok((await nextBackoff(3)) < 2800);
});

test('Retry with the API down keeps the real score, then recovers', async (t) => {
  const { page, link, bowl, score, badge, retry, seen, heard, disconnect } = await setup(t);
  await page.route('**/api/**', (route) => route.fulfill({ status: 503, json: {} }));
  // A snapshot behind the client makes the next attempts fetch from the API again.
  link.tamper = (socket) => {
    socket.send = socket.send.bind(socket, JSON.stringify({ type: 'snapshot', seq: 0 }));
  };
  await disconnect();
  await retry();
  await badge('Reconnecting');
  const failed = page.waitForResponse('**/api/matches/demo');
  await retry();
  await failed;
  await badge('Reconnecting');
  let { status, score: scores } = await seen();
  assert.ok(status.includes('Connecting'));
  assert.ok(!status.includes('Preview'));
  assert.deepEqual(scores, ['1/0']);
  await page.unroute('**/api/**');
  link.tamper = null;
  bowl(2);
  await heard(retry);
  await score('3/0');
  assert.deepEqual((await seen()).score, ['1/0', '3/0']);
});

test('Retry in the preview shows Connecting and returns to Preview if it fails', async (t) => {
  const { page, badge, retry, score } = await setup(t);
  // The preview is for a fan with no saved score: the live visit above has just saved one.
  await page.addInitScript(() => window.localStorage.removeItem('krik-saved'));
  await page.route('**/api/**', (route) => route.fulfill({ status: 503, json: {} }));
  await page.reload();
  await badge('Preview');
  await page.evaluate(() => window.seen.status.splice(0));
  const failed = page.waitForResponse('**/api/matches/demo');
  await retry();
  await failed;
  await badge('Preview');
  assert.ok(await page.evaluate(() => window.seen.status.includes('Connecting')));
  await page.unroute('**/api/**');
  await retry();
  await badge('Live');
  await score('1/0');
});

test('a long catch-up paints once and replays no old flash', async (t) => {
  const { page, hub, link, bowl, seen, score, heard } = await setup(t);
  kill(hub);
  for (let i = 0; i < 32; i++) bowl(i === 5 ? 4 : i === 10 ? 6 : 0);
  link.tamper = trickle;
  await heard(() => page.clock.runFor(15_000));
  await score('11/0');
  const { score: scores, flash, status } = await seen();
  assert.deepEqual(scores, ['1/0', '11/0']);
  assert.deepEqual(flash, []);
  assert.deepEqual(status, ['Live']);
});

test('a catch-up cut halfway resumes from the applied balls', async (t) => {
  const { page, hub, link, bowl, seen, score, badge, heard } = await setup(t);
  kill(hub);
  for (let i = 0; i < 30; i++) bowl(1);
  // The snapshot and ten balls arrive.
  link.tamper = (socket) => trickle(socket, 11);
  await page.clock.runFor(15_000);
  await badge('Reconnecting');
  link.tamper = trickle;
  await heard(() => page.clock.runFor(3000));
  await score('31/0');
  assert.deepEqual(link.since, [1, 1, 11]);
  assert.deepEqual((await seen()).score, ['1/0', '31/0']);
});

test('a ball missed on a live connection is recovered quietly', async (t) => {
  const { hub, link, bowl, seen, score, heard } = await setup(t);
  const [socket] = hub.wss.clients;
  const send = socket.send;
  socket.send = () => {};
  bowl(2);
  socket.send = send;
  await heard(() => bowl(3));
  await score('6/0');
  assert.deepEqual(link.since, [1, 1]);
  assert.deepEqual((await seen()).status, ['Live']);
});

test('retries back off to 30 s and start again after success', async (t) => {
  const { page, hub, link, badge, nextBackoff, heard } = await setup(t);
  link.tamper = (socket) => socket.terminate();
  for (const socket of hub.wss.clients) socket.terminate();
  const expected = [2000, 4000, 8000, 16000, 30000, 30000];
  for (const [i, base] of expected.entries()) {
    const delay = await nextBackoff(i);
    assert.ok(delay >= base && delay < base + 800, delay + ' is not about ' + base);
    if (i === expected.length - 1) link.tamper = null;
    if (i < expected.length - 1) await page.clock.runFor(Math.ceil(delay));
    else await heard(() => page.clock.runFor(Math.ceil(delay)));
  }
  await badge('Live');
  for (const socket of hub.wss.clients) socket.terminate();
  const delay = await nextBackoff(expected.length);
  assert.ok(delay >= 2000 && delay < 2800, delay + ' is not about 2000');
});
