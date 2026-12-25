// Functions passed to the page run in the browser, where these exist.
/* global window, document, navigator, Event, sessionStorage, history, location, getComputedStyle, MutationObserver */
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import http from 'node:http';
import { fileURLToPath, URL } from 'node:url';
import process from 'node:process';
import { chromium } from 'playwright';
import { createApp } from '../../api/src/app.js';
import { signJwt } from '../../api/src/auth.js';
import { attachWebSocketHub } from '../../api/src/ws.js';
import { applyDelivery } from '../../api/src/engine.js';
import { DEMO_MATCH } from '../../api/src/db.js';

const SECRET = 'test-only';

let browser;
before(async () => {
  browser = await chromium.launch({ executablePath: process.env.BROWSER_EXE });
});
after(() => browser?.close());

// The real engine, app and hub over arrays.
function memoryStore({ overs = 20, start = [] } = {}) {
  let match = {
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
  const balls = [];
  const results = [];
  function bowl(outcome) {
    const given = typeof outcome === 'number' ? { batterRuns: outcome } : outcome;
    const delivery = { kind: 'legal', batterRuns: 0, wicket: false, ...given };
    delivery.totalRuns ??= delivery.batterRuns;
    const { ball, nextMatch, result } = applyDelivery(match, delivery);
    const event = { ...ball, seq: balls.length + 1, recordedAt: new Date().toISOString() };
    balls.push(event);
    if (result) results.unshift({ ...result, finalSeq: event.seq });
    match = { ...match, ...nextMatch, lastSeq: event.seq, updatedAt: event.recordedAt };
    return event;
  }
  start.forEach(bowl);
  const since = (seq) => balls.filter((ball) => ball.seq > seq);
  const store = {
    getMatch: (id) => (id === DEMO_MATCH.id ? { ...match, lastResult: results[0] } : null),
    getBallsSince: (_, seq) => ({ balls: since(seq) }),
    getSnapshotAndBallsSince: (_, seq) => ({ match, highestSeq: match.lastSeq, balls: since(seq) }),
    getScorecardSnapshot: () => ({ match, gameBalls: balls, recentResults: results }),
    getLeaderboard: () => ({
      game: match.currentGame,
      asOf: match.lastSeq,
      players: 0,
      entries: [],
      lastGame: null,
      me: null,
    }),
    listPredictions: () => [],
    listChatMessages: () => [],
    listCommentary: () => [],
    listSummaries: () => [],
    listAiUsage: () => [],
  };
  return { store, bowl };
}

const profile = (role = 'fan') => ({
  id: '1',
  name: 'Asha',
  email: 'asha@example.test',
  role,
  token: signJwt({ sub: '1', name: 'Asha', role }, SECRET, { expiresInSeconds: 3600 }),
});

// Runs in the page: what the announcer said, and how each skeleton looked when it arrived.
function record() {
  window.said = [];
  window.born = [];
  new MutationObserver((changes) => {
    const text = document.querySelector('.announcer')?.textContent;
    if (text && text !== window.said.at(-1)) window.said.push(text);
    for (const node of changes.flatMap((change) => [...change.addedNodes])) {
      const found = node.querySelector?.('.skeleton') ?? null;
      const skeleton = node.classList?.contains('skeleton') ? node : found;
      if (skeleton) window.born.push(getComputedStyle(skeleton).visibility);
    }
  }).observe(document, { subtree: true, childList: true, characterData: true });
}

async function setup(t, options = {}) {
  const { path = '/?match=demo', stored, routes = [], ready = '.badge.Live', init } = options;
  const data = memoryStore(options);
  const server = http.createServer(
    createApp({
      store: data.store,
      jwtSecret: SECRET,
      staticDir: fileURLToPath(new URL('../dist/', import.meta.url)),
      logger: null,
    }),
  );
  const hub = attachWebSocketHub(server, { store: data.store, logger: { error() {} } });
  // A test can make the next connections misbehave.
  const link = { tamper: null };
  hub.wss.prependListener('connection', (socket) => link.tamper?.(socket));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const context = await browser.newContext({
    viewport: options.viewport ?? { width: 390, height: 844 },
    reducedMotion: options.reducedMotion,
    hasTouch: options.touch,
    isMobile: options.touch,
    // Routes are faked here, which a service worker would answer around.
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
  await page.addInitScript(record);
  if (init) await page.addInitScript(init);
  if (stored)
    await page.addInitScript(
      (value) => sessionStorage.setItem('krik-user', value),
      JSON.stringify(stored),
    );
  for (const route of routes) await page.route(...route);
  const origin = 'http://127.0.0.1:' + server.address().port;
  await page.goto(origin + path);
  const see = (selector) => page.locator(selector).first().waitFor();
  const gone = (selector) => page.locator(selector).waitFor({ state: 'detached' });
  const count = (selector) => page.locator(selector).count();
  const button = (name) => page.getByRole('button', { name, exact: true }).first();
  const click = (name) => button(name).click();
  if (ready) await see(ready);
  const publish = (outcome) => hub.publishBall(DEMO_MATCH.id, data.bowl(outcome));
  const score = (value) => see('.score strong:text-is("' + value + '")');
  const said = () => page.evaluate(() => window.said);
  const hears = (text) => page.waitForFunction((value) => window.said.includes(value), text);
  // Something that must not happen needs time in which it could.
  const quiet = () => delay(400);
  return {
    ...{ page, context, hub, link, origin, bowl: data.bowl, publish },
    ...{ see, gone, count, button, click, score, said, hears, quiet },
  };
}

const overlap = (a, b) =>
  a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

test('a live four is celebrated, added beside the score and announced', async (t) => {
  const client = await setup(t, { start: [1] });
  const { page, publish, see, gone, count, score, hears } = client;
  assert.equal(await count('.celebration, .added'), 0);
  publish(4);
  await score('5/0');
  await see('.celebration.four b:text-is("Four!")');
  assert.equal(await page.locator('.added').textContent(), '+4');
  await hears('Four! I. Kishan. MI 5 for 0');
  assert.equal(await page.locator('.celebration').getAttribute('aria-hidden'), 'true');
  assert.equal(await page.locator('.added').getAttribute('aria-hidden'), 'true');
  // It goes by itself.
  await gone('.celebration');
  await gone('.added');
});

test('a celebration never covers a score, takes no click and moves nothing', async (t) => {
  for (const [width, path] of [
    [320, '/?match=demo'],
    [390, '/?match=demo'],
    [390, '/?match=demo&screen=scorecard'],
    [1280, '/?match=demo'],
  ]) {
    const { page, publish, see } = await setup(t, {
      path,
      viewport: { width, height: 800 },
      start: [1],
    });
    const places = () =>
      page.evaluate(() =>
        [...document.querySelectorAll('.score strong, .waiting, .equation, .columns')].map((e) => {
          const { x, y, width, height } = e.getBoundingClientRect();
          // The column slides in when the screen opens, which is not what is measured here.
          return e.matches('.columns') ? { x, width } : { x, y, width, height };
        }),
      );
    await page.evaluate(() =>
      Promise.all(
        document
          .querySelector('.columns')
          .getAnimations()
          .map((a) => a.finished),
      ),
    );
    const before = await places();
    publish(6);
    await see('.celebration.six');
    await page.evaluate(() =>
      document
        .querySelectorAll('.teams .pop')
        .forEach((e) => e.getAnimations().forEach((a) => a.finish())),
    );
    await page.evaluate(() =>
      document
        .querySelector('.celebration')
        .getAnimations()
        .forEach((a) => {
          a.pause();
          // Its resting place, between the entrance and the exit.
          a.currentTime = 900;
        }),
    );
    const banner = await page.locator('.celebration').boundingBox();
    for (const selector of ['.score strong', '.team h2', '.equation']) {
      for (const box of await page.locator(selector).all())
        assert.ok(!overlap(banner, await box.boundingBox()), selector + ' is covered at ' + width);
    }
    assert.equal(
      await page.locator('.celebration').evaluate((e) => getComputedStyle(e).pointerEvents),
      'none',
    );
    // The score itself changed, so only its place is compared.
    const now = await places();
    assert.deepEqual(
      now.map(({ y }) => y),
      before.map(({ y }) => y),
      'the layout moved at ' + width,
    );
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
  }
});

test('a six looks its own, and each new boundary replaces the last at once', async (t) => {
  const { page, publish, see, count, score } = await setup(t, { start: [1] });
  publish(4);
  await see('.celebration.four');
  const fill = () => page.locator('.celebration').evaluate((e) => getComputedStyle(e).background);
  const four = await fill();
  await page.evaluate(() => (document.querySelector('.celebration').first = true));
  publish(4);
  await score('9/0');
  // A new element, so its animation starts again.
  await page.waitForFunction(() => !document.querySelector('.celebration').first);
  publish(6);
  await see('.celebration.six b:text-is("Six!")');
  assert.equal(await count('.celebration'), 1);
  assert.notEqual(await fill(), four);
});

test('runs that did not come off the bat are no four, and a dot adds nothing', async (t) => {
  const { publish, see, gone, count, score, quiet } = await setup(t, { start: [1] });
  publish({ totalRuns: 4, batterRuns: 0 });
  await score('5/0');
  await see('.added:text-is("+4")');
  await quiet();
  assert.equal(await count('.celebration'), 0);
  publish(0);
  await gone('.added');
  publish({ kind: 'no-ball', totalRuns: 7, batterRuns: 6 });
  await see('.celebration.six');
  await see('.added:text-is("+7")');
});

test('a wicket names the batter and how out', async (t) => {
  const { page, publish, see, hears, count } = await setup(t, { start: [1] });
  publish({ wicket: true, dismissalKind: 'caught' });
  await see('.celebration.wicket b:text-is("Wicket!")');
  const detail = await page.locator('.celebration span').textContent();
  assert.match(detail, /^I\. Kishan · caught off \S/);
  await hears('Wicket! ' + detail.replace(' · ', ' ') + '. MI 1 for 1');
  assert.equal(await count('.added'), 0);
});

test('a wicket on the last ball of an innings is described as it was bowled', async (t) => {
  const { page, publish, see, count, said } = await setup(t, { overs: 1, start: [1, 0, 0, 0, 0] });
  publish({ wicket: true });
  // The state on screen is already the next innings.
  await see('.equation:has-text("RCB need")');
  await see('.celebration.wicket span:has-text("I. Kishan · bowled by")');
  await page.waitForFunction(() => window.said.length > 0);
  assert.match(
    (await said()).at(-1),
    /^Wicket! I\. Kishan bowled by .+\. End of innings: MI 1 for 1$/,
  );
  assert.equal(await count('.added'), 0);
});

test('runs that end an innings are not shown beside the next score', async (t) => {
  const { publish, see, count, score } = await setup(t, { overs: 1, start: [1, 0, 0, 0, 0] });
  publish(4);
  await see('.equation:has-text("RCB need")');
  await score('0/0');
  // The four is still celebrated, but nothing has been added to the new innings.
  await see('.celebration.four');
  assert.equal(await count('.added'), 0);
});

test('the announcer speaks at the end of an over, an innings and a match, not on dots', async (t) => {
  const { page, publish, said, quiet } = await setup(t, { overs: 2, start: [1, 0, 0, 0] });
  const next = async (outcome) => {
    const before = (await said()).length;
    publish(outcome);
    await page.waitForFunction((n) => window.said.length > n, before);
    return (await said()).at(-1);
  };
  publish(0);
  await quiet();
  assert.deepEqual(await said(), []);
  assert.equal(await next(0), 'End of over 1: MI 1 for 0');
  for (let i = 0; i < 5; i++) publish(0);
  assert.equal(await next(1), 'End of innings: MI 2 for 0');
  assert.equal(await page.locator('.announcer').count(), 1);
  assert.equal(await page.locator('.teams[aria-live], .teams [aria-live]').count(), 0);
  // The winning runs: the result is said with the ball that brought them.
  assert.equal(await next(6), 'Six! V. Kohli. End of innings: RCB 6 for 0. RCB won by 10 wickets');
});

test('after a loss the viewer is told what was caught up, once, without a replay', async (t) => {
  const client = await setup(t, { start: [1] });
  const { page, hub, link, bowl, see, gone, count, score, said, hears, quiet } = client;
  link.tamper = (socket) => socket.terminate();
  hub.wss.clients.forEach((socket) => socket.terminate());
  await see('.badge.Reconnecting');
  await hears('Connection lost');
  // The server is down, the browser is not offline.
  assert.equal(await count('.netbar'), 0);
  bowl(4);
  bowl({ wicket: true });
  bowl(6);
  link.tamper = null;
  await score('11/1');
  await see('.netbar.back:has-text("Back online · 3 balls caught up")');
  await hears('Back online, 3 balls caught up. MI 11 for 1');
  await quiet();
  assert.equal(await count('.celebration, .added'), 0);
  assert.deepEqual(await said(), [
    'Connection lost',
    'Back online, 3 balls caught up. MI 11 for 1',
  ]);
  assert.equal(await page.locator('.netbar [role], .netbar[role]').count(), 0);
  // About four seconds later the bar leaves.
  await gone('.netbar');
});

test('one ball is counted as one, and none is not counted', async (t) => {
  for (const [balls, words] of [
    [1, 'Back online · 1 ball caught up'],
    [0, 'Back online'],
  ]) {
    const { page, hub, bowl, see } = await setup(t, { start: [1] });
    hub.wss.clients.forEach((socket) => socket.terminate());
    await see('.badge.Reconnecting');
    for (let i = 0; i < balls; i++) bowl(1);
    await see('.netbar.back');
    assert.equal(await page.locator('.netbar.back').textContent(), words);
  }
});

test('a ball missed and replayed quietly shows no bar and says nothing', async (t) => {
  const { hub, publish, score, count, said, quiet } = await setup(t, { start: [1] });
  const [socket] = hub.wss.clients;
  const send = socket.send;
  socket.send = () => {};
  publish(4);
  socket.send = send;
  publish(2);
  await score('7/0');
  await quiet();
  assert.equal(await count('.netbar, .celebration, .added'), 0);
  assert.deepEqual(await said(), []);
});

test('offline has its own bar on every page, over the lost connection, until it is back', async (t) => {
  const client = await setup(t, { start: [1] });
  const { page, context, hub, link, see, gone, count, click, hears, said, score } = client;
  await context.setOffline(true);
  link.tamper = (socket) => socket.terminate();
  hub.wss.clients.forEach((socket) => socket.terminate());
  await see('.netbar.offline');
  assert.match(
    await page.locator('.netbar').textContent(),
    /^You are offline · Last updated \d\d:\d\d:\d\d$/,
  );
  await see('.badge.Reconnecting');
  await score('1/0');
  assert.equal(await count('.retry'), 0);
  await hears('You are offline');
  for (const name of ['Scorecard', 'Fan chat', 'Krikbuzz home']) {
    await click(name);
    await see('.netbar.offline');
  }
  // The network returns while the server is still down.
  await context.setOffline(false);
  await gone('.netbar');
  await see('.retry');
  assert.equal((await said()).filter((line) => line === 'Connection lost').length, 0);
});

test('a celebration never waits for a hidden page, and leaving drops it', async (t) => {
  const { page, publish, see, count, click, score, quiet } = await setup(t, { start: [1] });
  const hidden = (value) =>
    page.evaluate(
      (state) =>
        Object.defineProperty(document, 'visibilityState', {
          configurable: true,
          get: () => state,
        }),
      value,
    );
  await hidden('hidden');
  publish(4);
  await score('5/0');
  await quiet();
  assert.equal(await count('.celebration, .added'), 0);
  await hidden('visible');
  publish(6);
  await see('.celebration.six');
  await click('Krikbuzz home');
  await click('Watch live');
  await see('.hero .score');
  assert.equal(await count('.celebration'), 0);
});

test('with reduced motion a celebration is a still label for the same time', async (t) => {
  const { page, publish, see, gone } = await setup(t, { reducedMotion: 'reduce', start: [1] });
  const began = Date.now();
  publish(4);
  await see('.celebration.four');
  const still = await page.evaluate(() => ({
    moving: document.querySelector('.hero').getAnimations({ subtree: true }).length,
    opacity: getComputedStyle(document.querySelector('.celebration')).opacity,
  }));
  assert.deepEqual(still, { moving: 0, opacity: '1' });
  await see('.added:text-is("+4")');
  await gone('.celebration');
  assert.ok(Date.now() - began > 1500, 'it left after ' + (Date.now() - began) + ' ms');
});

test('the simulated preview celebrates its own balls too', async (t) => {
  const { see, page } = await setup(t, {
    routes: [['**/api/matches/demo', (route) => route.abort()]],
    ready: '.badge.Preview',
    // The same outcome every time: the one in the table that is a four.
    init: () => (Math.random = () => 0.7),
  });
  await see('.celebration');
  assert.ok(await page.locator('.celebration b').textContent());
});

test('nothing on the score pops on first load, and a new ball does', async (t) => {
  const { page, publish, score, click, see } = await setup(t, { start: [1, 4, 6] });
  const animated = (selector) =>
    page.evaluate(
      (value) =>
        [...document.querySelectorAll(value)].filter(
          (e) => getComputedStyle(e).animationName !== 'none',
        ).length,
      selector,
    );
  assert.equal(await animated('.recent .ball, .score strong'), 0);
  publish(2);
  await score('13/0');
  assert.equal(await animated('.recent .ball'), 1);
  assert.equal(await animated('.score strong'), 1);
  await click('Krikbuzz home');
  await see('.preview .recent');
  assert.equal(await animated('.recent .ball, .score strong'), 0);
});

// Holds a request until the test lets it go.
function hold(pattern) {
  let release;
  const held = new Promise((resolve) => (release = resolve));
  const route = [
    pattern,
    async (request) => {
      await held;
      await request.continue();
    },
  ];
  return { route, release };
}

test('loading shows a skeleton in shape, only after a moment, with words to read', async (t) => {
  for (const reducedMotion of ['no-preference', 'reduce']) {
    const match = hold('**/api/matches/demo');
    const { page, see, count, gone } = await setup(t, {
      routes: [match.route],
      ready: null,
      reducedMotion,
    });
    await see('.skeleton.scoreboard');
    assert.equal(await count('.skeleton:not([aria-hidden="true"])'), 0);
    await see('[role="status"]:text-is("Loading match…")');
    // Every one was held back when it arrived, so a quick load shows no grey.
    assert.deepEqual([...new Set(await page.evaluate(() => window.born))], ['hidden']);
    const shimmer = await page
      .locator('.skeleton span')
      .first()
      .evaluate((e) => e.getAnimations().length);
    assert.equal(shimmer, reducedMotion === 'reduce' ? 0 : 1);
    match.release();
    await gone('.skeleton.scoreboard');
  }
});

for (const [screen, pattern, panel, words] of [
  ['live', '**/api/matches/demo', '.preview', 'Loading match…'],
  ['chat', '**/api/matches/demo/chat', '.chat', 'Loading messages…'],
  ['leaderboard', '**/api/matches/demo/leaderboard', '.leaderboard', 'Loading the leaderboard…'],
  ['predict', '**/api/matches/demo/predictions', '.history', 'Loading your predictions…'],
  ['leaderboard', '**/api/matches/demo/predictions', '.performance', 'Loading your performance…'],
  ['admin', '**/api/ai/usage', '.aiUsage', 'Loading the AI usage…'],
]) {
  test('a skeleton stands for the loading ' + panel.slice(1), async (t) => {
    const held = hold(pattern);
    const landing = panel === '.preview';
    const { see, gone } = await setup(t, {
      path: landing ? '/' : '/?match=demo&screen=' + screen,
      stored: profile(screen === 'admin' ? 'admin' : 'fan'),
      routes: [held.route],
      ready: null,
    });
    const scope = landing ? '.landing' : panel;
    await see(scope + ' .skeleton');
    await see(scope + ' [role="status"]:text-is("' + words + '")');
    held.release();
    await gone(scope + ' .skeleton');
  });
}

test('each empty panel says what will appear there', async (t) => {
  const { page, see, count, click } = await setup(t, { stored: profile() });
  const feed = () => page.locator('.feed > p').textContent();
  assert.equal(await feed(), 'No balls yet. Each delivery appears here as it is bowled.');
  const filter = page.getByLabel('Filter deliveries');
  await filter.selectOption('Boundaries');
  assert.match(await feed(), /^No boundaries yet\. Fours and sixes appear here/);
  await filter.selectOption('Wickets');
  assert.match(await feed(), /^No wickets yet\. Each dismissal appears here/);
  await click('Scorecard');
  await see('.noSummary :text("appears here once it ends")');
  await see('p:has-text("Waiting for the first delivery. The figures fill in")');
  await see('p:has-text("Each one is listed here with the score it fell at.")');
  assert.equal(await count('.summary'), 0);
  await click('Predict');
  await see('.history p:has-text("Lock a range and it shows here")');
});

test('one boundary is written in the singular on the scorecard', async (t) => {
  const { page } = await setup(t, { path: '/?match=demo&screen=scorecard', start: [4, 6] });
  assert.match(await page.locator('.totals').textContent(), /Boundaries1 four · 1 six/);
});

const focused = (page) =>
  page.evaluate(() => {
    const e = document.activeElement;
    return e.tagName + ' ' + (e.getAttribute('aria-label') || e.textContent).trim();
  });

for (const [panel, screen, after] of [
  ['.performance', 'leaderboard', 'H2 Your performance'],
  ['.history', 'predict', 'H3 My predictions'],
]) {
  test('a failed load in ' + panel.slice(1) + ' can be retried and keeps focus', async (t) => {
    let fail = true;
    const route = [
      '**/api/matches/demo/predictions',
      (request) =>
        fail ? request.fulfill({ status: 500, json: { error: 'x' } }) : request.continue(),
    ];
    const { page, see, gone } = await setup(t, {
      path: '/?match=demo&screen=' + screen,
      stored: profile(),
      routes: [route],
    });
    await see(panel + ' [role="alert"]:has-text("Could not load your predictions")');
    fail = false;
    await page.locator(panel).getByRole('button', { name: 'Try again' }).press('Enter');
    await gone(panel + ' [role="alert"]');
    assert.equal(await focused(page), after);
  });
}

test('a question that failed can be tried again', async (t) => {
  let asked = 0;
  const route = [
    '**/api/matches/demo/ask',
    (request) =>
      ++asked === 1
        ? request.fulfill({ status: 500, json: { error: 'Broken' } })
        : request.fulfill({ json: { answer: 'Forty-two.' } }),
  ];
  const { page, see, click } = await setup(t, { routes: [route], start: [1] });
  await click('Who is the highest run scorer?');
  await see('.ask [role="alert"]:has-text("Broken")');
  await page.locator('.ask').getByRole('button', { name: 'Try again' }).press('Enter');
  await see('.response:has-text("Forty-two.")');
  assert.equal(asked, 2);
  assert.equal(await focused(page), 'H2 Ask the match');
});

test('the Retry button stays while it connects and hands focus on when it works', async (t) => {
  const client = await setup(t, { start: [1] });
  const { page, hub, link, see, gone, button } = client;
  link.tamper = (socket) => socket.terminate();
  hub.wss.clients.forEach((socket) => socket.terminate());
  await see('.retry');
  // The next connection is left unanswered, so the retry stays in flight.
  let pending;
  link.tamper = (socket) => {
    const send = socket.send.bind(socket);
    const kept = [];
    socket.send = (message) => kept.push(message);
    pending = () => kept.forEach((message) => send(message));
  };
  await button('Retry').focus();
  await page.keyboard.press('Enter');
  await see('.badge.Connecting');
  assert.equal(await focused(page), 'BUTTON Retry');
  await page.waitForFunction(() => document.querySelector('.retry button'));
  await delay(200);
  pending();
  await see('.badge.Live');
  await gone('.retry');
  assert.match(await focused(page), /^H1 Live · /);
});

test('Retry from the simulated preview hands focus on, though the match is a new one', async (t) => {
  let down = true;
  const { page, see, button } = await setup(t, {
    path: '/?match=demo&screen=scorecard',
    routes: [['**/api/matches/demo', (route) => (down ? route.abort() : route.continue())]],
    ready: '.badge.Preview',
    start: [1],
  });
  down = false;
  await button('Retry').focus();
  await page.keyboard.press('Enter');
  await see('.badge.Live');
  await page.waitForFunction(() => document.activeElement.tagName === 'H1');
});

test('a live match is never called offline, whatever the browser says', async (t) => {
  const { page, see, count, publish, score, said } = await setup(t, { start: [1] });
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => false });
    window.dispatchEvent(new Event('offline'));
  });
  await see('.badge.Reconnecting');
  await see('.netbar.offline');
  // The server is on this machine, so the match comes back without a network.
  await see('.badge.Live');
  publish(4);
  await score('5/0');
  assert.equal(await count('.netbar.offline'), 0);
  // Nor while it loads.
  await page.addInitScript(() =>
    Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => false }),
  );
  await page.reload();
  await see('.badge.Live');
  assert.deepEqual(await said(), []);
});

test('a second time offline is announced again', async (t) => {
  const { page, context, hub, link, see, gone, hears } = await setup(t, { start: [1] });
  link.tamper = (socket) => socket.terminate();
  await context.setOffline(true);
  hub.wss.clients.forEach((socket) => socket.terminate());
  await hears('You are offline');
  await context.setOffline(false);
  await gone('.netbar');
  // Emptied in between: the same words in the same place would not be read out again.
  const announcer = page.locator('.announcer');
  assert.equal(await announcer.textContent(), '');
  await context.setOffline(true);
  await see('.netbar.offline');
  assert.equal(await announcer.textContent(), 'You are offline');
});

test('the offline bar leaves the expired notice in view', async (t) => {
  const { page, context, hub, see } = await setup(t, {
    path: '/?match=demo&screen=scorecard',
    stored: { id: '1', name: 'Asha', email: 'a@example.test', role: 'fan', token: 'x.y.z' },
    start: [1],
  });
  await see('.expired');
  await context.setOffline(true);
  hub.wss.clients.forEach((socket) => socket.terminate());
  await see('.netbar.offline');
  for (const width of [320, 1280]) {
    await page.setViewportSize({ width, height: 500 });
    await page.evaluate(() => window.scrollTo(0, 300));
    const [notice, bar] = [
      await page.locator('.expired').boundingBox(),
      await page.locator('.netbar').boundingBox(),
    ];
    assert.ok(!overlap(notice, bar), `at ${width}: ${notice.y}+${notice.height}, ${bar.y}`);
  }
});

test('a screen that breaks says so, keeps the header and can be left or reloaded', async (t) => {
  let broken = true;
  const route = [
    '**/api/matches/demo/leaderboard',
    // Not what the screen expects, so drawing it throws.
    (request) => (broken ? request.fulfill({ json: { asOf: 1 } }) : request.continue()),
  ];
  const { page, see, click, count } = await setup(t, {
    path: '/?match=demo&screen=leaderboard',
    routes: [route],
    ready: 'h1:text-is("Something went wrong")',
  });
  await see('[role="alert"]:text-is("This screen could not be shown.")');
  assert.equal(await page.title(), 'Something went wrong · Krikbuzz Live');
  assert.equal(await count('header nav button'), 5);
  await click('Scorecard');
  await see('.totals');
  await click('Leaderboard');
  await see('h1:text-is("Something went wrong")');
  broken = false;
  await click('Reload the page');
  await see('.leaderboard :text("No points yet")');
});

test('a skip link comes first and leads to the content without a history step', async (t) => {
  const { page } = await setup(t);
  const entries = await page.evaluate(() => history.length);
  const skip = page.getByRole('link', { name: 'Skip to content' });
  assert.ok((await skip.boundingBox()).y < 0);
  await page.keyboard.press('Tab');
  assert.equal(await focused(page), 'A Skip to content');
  assert.ok((await skip.boundingBox()).y >= 0);
  await page.keyboard.press('Enter');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'content');
  assert.equal(await page.evaluate(() => history.length), entries);
  assert.equal(await page.evaluate(() => location.hash), '');
});

test('a chosen screen keeps focus on its button and is named, Back included', async (t) => {
  const { page, button, hears, see } = await setup(t, { start: [1] });
  await button('Scorecard').focus();
  await page.keyboard.press('Enter');
  await hears('Scorecard · MI v RCB');
  assert.equal(await focused(page), 'BUTTON Scorecard');
  await button('Fan chat').focus();
  await page.keyboard.press('Enter');
  await hears('Fan chat · MI v RCB');
  await page.goBack();
  await see('.columns[data-screen="scorecard"]');
  await page.waitForFunction(() => window.said.at(-1) === 'Scorecard · MI v RCB');
  assert.equal(await focused(page), 'BUTTON Fan chat');
});

test('Escape closes the dialog and gives focus back, also while offline', async (t) => {
  const { page, context, button, see, gone } = await setup(t);
  await button('Sign in').focus();
  await page.keyboard.press('Enter');
  await see('dialog[open]');
  await context.setOffline(true);
  await see('.netbar.offline');
  await page.keyboard.press('Escape');
  await gone('dialog');
  assert.equal(await focused(page), 'BUTTON Sign in');
});

test('the bottom bar has big targets, hides nothing and leaves a text field alone', async (t) => {
  const { page, see, click } = await setup(t, { touch: true, start: [1, 1, 1, 1, 1, 1] });
  const bar = page.locator('header nav');
  for (const item of await bar.getByRole('button').all()) {
    const box = await item.boundingBox();
    assert.ok(box.width >= 48 && box.height >= 48, JSON.stringify(box));
  }
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  const top = (await bar.boundingBox()).y;
  const last = await page.locator('.ask .prompt').last().boundingBox();
  const bottom = await page.locator('main').evaluate((main) => {
    const boxes = [...main.querySelectorAll('.panel')].map((e) => e.getBoundingClientRect().bottom);
    return Math.max(...boxes);
  });
  assert.ok(bottom <= top, 'content ends at ' + bottom + ', the bar starts at ' + top);
  assert.ok(last);
  await page.getByRole('textbox', { name: 'Ask the match' }).focus();
  assert.ok(!(await bar.isVisible()));
  await page.getByRole('textbox', { name: 'Ask the match' }).blur();
  assert.ok(await bar.isVisible());
  await page.setViewportSize({ width: 1280, height: 800 });
  await click('Scorecard');
  await see('.totals');
  await page.getByRole('button', { name: 'Ask the match' }).first().click();
  await page.getByRole('textbox', { name: 'Ask the match' }).focus();
  assert.ok(await bar.isVisible());
  assert.match(await page.locator('meta[name="viewport"]').getAttribute('content'), /cover/);
});

test('a narrow window without a touch screen keeps its bar while typing', async (t) => {
  const { page } = await setup(t);
  await page.getByRole('textbox', { name: 'Ask the match' }).focus();
  assert.ok(await page.locator('header nav').isVisible());
});

test('headings keep their order and tables name their columns, on every screen', async (t) => {
  const { page, see } = await setup(t, { start: [4, 1], stored: profile('admin') });
  for (const screen of [
    'live',
    'scorecard',
    'commentary',
    'predict',
    'leaderboard',
    'chat',
    'ask',
    'admin',
  ]) {
    await page.goto(page.url().replace(/match=demo.*/, 'match=demo&screen=' + screen));
    await see('.columns[data-screen="' + screen + '"] .panel');
    const levels = await page
      .locator('h1, h2, h3, h4')
      .evaluateAll((list) => list.map((e) => Number(e.tagName[1])));
    assert.equal(levels.filter((level) => level === 1).length, 1, screen);
    levels.forEach((level, i) =>
      assert.ok(!i || level <= levels[i - 1] + 1, screen + ' skips a level: ' + levels),
    );
    assert.equal(await page.locator('table:not(:has(caption))').count(), 0, screen);
    assert.equal(await page.locator('thead th:not([scope="col"])').count(), 0, screen);
    assert.equal(await page.locator('.vs:not([aria-hidden="true"])').count(), 0, screen);
  }
});

test('abbreviations are read out by their names', async (t) => {
  const { page } = await setup(t, { start: [4, 1] });
  const table = page.getByRole('table', { name: 'Mumbai Indians batting' });
  for (const name of ['Runs', 'Balls', 'Fours', 'Sixes', 'Strike rate'])
    assert.equal(await table.getByRole('columnheader', { name, exact: true }).count(), 1, name);
  for (const name of ['Overs', 'Wickets', 'Economy'])
    assert.equal(await page.getByRole('columnheader', { name, exact: true }).count(), 1, name);
  assert.match(await page.locator('.rates').ariaSnapshot(), /Current run rate/);
  assert.doesNotMatch(await page.locator('.rates').ariaSnapshot(), /CRR/);
});

test('live again after a start from a saved score is announced, and so is the next loss', async (t) => {
  const { page, hub, link, hears, see, button } = await setup(t, { start: [1] });
  await page.route('**/api/matches/demo', (route) => route.abort());
  await page.reload();
  await see('.savedNote');
  await hears('Connection lost');
  await page.unroute('**/api/matches/demo');
  await button('Retry').click();
  await see('.badge.Live');
  await hears('Back online. MI 1 for 0');
  link.tamper = (socket) => socket.terminate();
  hub.wss.clients.forEach((socket) => socket.terminate());
  await hears('Connection lost');
});
