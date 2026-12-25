import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import { fileURLToPath, URL } from 'node:url';
import { performance } from 'node:perf_hooks';
import process from 'node:process';
import { chromium } from 'playwright';
import { createApp } from '../../api/src/app.js';
import { attachWebSocketHub } from '../../api/src/ws.js';
import { applyDelivery } from '../../api/src/engine.js';
import { DEMO_MATCH } from '../../api/src/db.js';

test('live centre, account and reconnect through the API and WebSocket hub', async (t) => {
  let match = {
    ...DEMO_MATCH,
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
  let user;
  const store = {
    findUserByEmail: () => user,
    createUser: (account) => {
      user = { id: '1', ...account };
      return { id: user.id, email: user.email, name: user.name, role: user.role };
    },
    getMatch: () => match,
    getBallsSince: (_, since) => ({ balls: balls.filter((ball) => ball.seq > since) }),
    getSnapshotAndBallsSince: (_, since) => ({
      match,
      highestSeq: match.lastSeq,
      ...store.getBallsSince(_, since),
    }),
  };
  store.getScorecardSnapshot = () => ({ match, gameBalls: balls, recentResults: [] });
  store.getLeaderboard = () => ({
    game: match.currentGame,
    asOf: match.lastSeq,
    players: 0,
    entries: [],
    lastGame: null,
    me: null,
  });
  const server = http.createServer(
    createApp({
      store,
      jwtSecret: 'test-only',
      staticDir: fileURLToPath(new URL('../dist/', import.meta.url)),
      logger: null,
    }),
  );
  const hub = attachWebSocketHub(server, { store });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await hub.close();
    server.close();
  });
  function bowl(runs, kind = 'legal', wicket = false) {
    const { ball, nextMatch } = applyDelivery(match, {
      kind,
      totalRuns: runs,
      batterRuns: kind === 'legal' ? runs : runs - 1,
      wicket,
    });
    const event = { ...ball, seq: balls.length + 1, recordedAt: new Date().toISOString() };
    balls.push(event);
    match = { ...match, ...nextMatch, lastSeq: event.seq, updatedAt: event.recordedAt };
    hub.publishBall(match.id, event);
  }
  bowl(4);
  const browser = await chromium.launch({ executablePath: process.env.BROWSER_EXE });
  t.after(() => browser.close());
  const page = await browser.newPage({
    viewport: { width: 390, height: 844 },
    // Routes are faked here, which a service worker would answer around.
    serviceWorkers: 'block',
  });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.setDefaultTimeout(7000);
  const url = 'http://127.0.0.1:' + server.address().port + '/?match=demo';
  await page.goto(url);
  const visible = (selector) => page.locator(selector).first().waitFor();
  const click = (name) => page.getByRole('button', { name, exact: true }).first().click();
  const score = (value) => visible('.score strong:text-is("' + value + '")');
  await visible('.Live');
  await score('4/0');
  const start = performance.now();
  bowl(1, 'wide');
  await score('5/0');
  t.diagnostic('Local publish to DOM observed in ' + Math.round(performance.now() - start) + ' ms');
  bowl(3, 'no-ball');
  await visible('.recent :text-is("Nb+2")');
  for (const client of hub.wss.clients) client.close();
  await visible('.Reconnecting');
  bowl(0, 'legal', true);
  await visible('.Live');
  await score('8/1');
  for (let i = 0; i < 10; i++) bowl(0);
  await visible('.equation:has-text("9 runs")');
  await click('Leaderboard');
  await visible('.leaderboard :text("No points yet")');
  await click('Scorecard');
  await click('MI · 1st');
  await visible('.totals:has-text("8/1")');
  for (const width of [320, 375, 560, 800, 920, 1360]) {
    await page.setViewportSize({ width, height: 880 });
    assert.equal(await page.locator('body').evaluate((body) => body.scrollWidth), width);
  }
  await click('Sign in');
  await click('Create an account');
  await page.getByLabel('Name', { exact: true }).fill('Cricket fan');
  await page.getByLabel('Email', { exact: true }).fill('fan@example.test');
  await page.getByLabel('Password', { exact: true }).fill('test-password');
  await click('Create account');
  await click('Cricket fan');
  await click('Sign out');
  await click('Fan chat');
  // Signed out by now: a guest can only read. Sending is covered in chat.test.mjs.
  await visible('.chat button:text-is("Sign in to chat")');
  await click('Live');
  await click('Who is the highest run scorer?');
  await visible('.response:has-text("in Match")');
  bowl(6);
  await score('6/0');
  bowl(4);
  await visible('.meta:has-text("Match 2")');
  await score('0/0');
  await visible('.previous:has-text("RCB won")');
  // The preview is for a fan with no saved score: the live visit above has just saved one.
  await page.addInitScript(() => globalThis.localStorage.removeItem('krik-saved'));
  await page.route('**/api/matches/demo', (route) =>
    route.fulfill({ status: 503, json: { error: 'test' } }),
  );
  await page.reload();
  await visible('.Preview');
  await page.unroute('**/api/matches/demo');
  await click('Retry');
  await visible('.Live');
  assert.deepEqual(errors, []);
});
