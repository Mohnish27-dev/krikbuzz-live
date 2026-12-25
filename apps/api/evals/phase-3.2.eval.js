// Phase 3.2 acceptance evals: reliable missed-ball recovery. Written from the roadmap checklist.
import test, { after, before, describe } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { applyDelivery } from '../src/engine.js';
import { createStore, range, seqs, startServer, until } from './support.js';

const single = { kind: 'legal', totalRuns: 1, batterRuns: 1, wicket: false };

// Stored but never broadcast, as when the database connection fails just after COMMIT.
const loseBall = (store) => store.commitNextBall('demo', (match) => applyDelivery(match, single));

// --- Correctness ---

test('correctness: replay, buffered and live balls arrive once and in order', async (t) => {
  const store = createStore();
  const { hub, connect, bowl } = await startServer(t, { store });
  for (let i = 0; i < 42; i += 1) await bowl();
  const before = connect('matchId=demo&since=40');
  await until(() => seqs(before).at(-1) === 42, 'first connection');
  before.socket.terminate();
  const missed = [await bowl(), await bowl(), await bowl()]; // 43 to 45

  // Hold the storage read open, so 46 and 47 are bowled while the client is replaying.
  const read = store.getSnapshotAndBallsSince;
  let reading = false;
  store.getSnapshotAndBallsSince = async (...args) => {
    const result = await read(...args);
    reading = true;
    await delay(150);
    return result;
  };
  const back = connect(`matchId=demo&since=${seqs(before).at(-1)}`);
  await until(() => reading, 'replay read');
  await bowl();
  hub.publishBall('demo', missed[2]);
  await bowl();
  assert.deepEqual(back.messages, [], 'live balls must wait for the replay');
  await until(() => seqs(back).includes(47), 'buffered balls');
  hub.publishBall('demo', missed[0]);
  await bowl();
  await until(() => seqs(back).includes(48), 'live ball');
  assert.equal(back.messages[0].type, 'snapshot');
  assert.deepEqual(seqs(back), range(43, 48));
});

// This client has missed nothing, so gap recovery cannot hide a missing buffer.
test('correctness: a ball bowled during connection waits behind the snapshot', async (t) => {
  const store = createStore();
  const { connect, bowl } = await startServer(t, { store });
  await bowl();
  const read = store.getSnapshotAndBallsSince;
  const reading = Promise.withResolvers();
  store.getSnapshotAndBallsSince = async (...args) => {
    const result = await read(...args);
    reading.resolve();
    await delay(150);
    return result;
  };
  const client = connect('matchId=demo&since=1');
  await reading.promise;
  await bowl();
  await until(() => seqs(client).length === 1, 'buffered ball');
  assert.deepEqual(
    client.messages.map(({ type, seq }) => [type, seq]),
    [
      ['snapshot', 1],
      ['ball', 2],
    ],
  );
});

test('correctness: REST and WebSocket replay return the same balls', async (t) => {
  const { origin, connect, bowl } = await startServer(t);
  for (let i = 0; i < 30; i += 1) await bowl();
  const client = connect('matchId=demo&since=12');
  await until(() => seqs(client).length === 18, 'replay');
  const response = await fetch(`http://${origin}/api/matches/demo/balls?since=12`);
  const { balls } = await response.json();
  assert.deepEqual(
    client.messages.slice(1).map(({ type: _type, ...ball }) => ball),
    balls,
  );
});

// --- Edge cases ---

test('edge: a ball that was stored but not broadcast still reaches 50 live fans', async (t) => {
  const store = createStore();
  const { connect, bowl } = await startServer(t, { store });
  const fans = Array.from({ length: 50 }, () => connect('matchId=demo&since=0'));
  await until(() => fans.every((fan) => fan.messages.length === 1), 'snapshots');
  await bowl();
  await loseBall(store);
  await loseBall(store);
  const publishedAt = Date.now();
  await bowl();
  await until(() => fans.every((fan) => seqs(fan).at(-1) === 4), 'recovery');
  t.diagnostic(`50 fans recovered in ${Date.now() - publishedAt} ms`);
  assert.ok(Date.now() - publishedAt < 1000);
  for (const fan of fans) assert.deepEqual(seqs(fan), range(1, 4));
});

test('edge: repeated losses while fans come and go leave no gap or duplicate', async (t) => {
  const store = createStore();
  const { connect, bowl } = await startServer(t, { store });
  const fans = [];
  for (let i = 1; i <= 200; i += 1) {
    if (i % 5 === 1) fans.push({ since: i - 1, client: connect(`matchId=demo&since=${i - 1}`) });
    // One ball in seven is lost, plus a run of three. The last one is always broadcast.
    if (i !== 200 && (i % 7 === 0 || (i >= 100 && i <= 102))) await loseBall(store);
    else await bowl();
    if (i % 3 === 0) await delay(2);
  }
  await until(() => fans.every(({ client }) => seqs(client).at(-1) === 200), 'catch up');
  for (const { since, client } of fans) assert.deepEqual(seqs(client), range(since + 1, 200));
});

// --- End to end: what a viewer sees, in a real browser on real timers ---

// Runs in the page. Keeps every status and score that was on screen, however briefly.
const recorder = `
  window.seen = { status: [], score: [] };
  new MutationObserver(() => {
    const note = (list, value) => value && value !== list.at(-1) && list.push(value);
    const text = (selector) => document.querySelector(selector)?.textContent;
    note(seen.status, text('.badge'));
    note(seen.status, text('.retry') && 'error bar');
    note(seen.score, text('.score strong'));
  }).observe(document, { subtree: true, childList: true, characterData: true, attributes: true });
`;

describe('end to end', { concurrency: true, timeout: 60_000 }, () => {
  let browser;
  before(async () => {
    browser = await chromium.launch({ executablePath: process.env.BROWSER_EXE });
  });
  after(() => browser?.close());

  // Opens the match with one ball bowled, then starts recording from a steady Live page.
  async function watchMatch(t) {
    const store = createStore();
    const server = await startServer(t, {
      store,
      staticDir: fileURLToPath(new URL('../../web/dist/', import.meta.url)),
    });
    await server.bowl();
    const context = await browser.newContext();
    t.after(() => context.close());
    const page = await context.newPage();
    const cursors = [];
    page.on('websocket', (ws) => cursors.push(new URL(ws.url()).searchParams.get('since')));
    await page.addInitScript(recorder);
    await page.goto(`http://${server.origin}/?match=demo`);
    const badge = (name, timeout = 5000) => page.locator(`.badge.${name}`).waitFor({ timeout });
    const score = (value, timeout = 5000) =>
      page.locator(`.score strong:text-is("${value}")`).first().waitFor({ timeout });
    await badge('Live');
    await score('1/0');
    await page.evaluate(`seen.status = ['Live']; seen.score = ['1/0'];`);
    return {
      ...server,
      store,
      context,
      page,
      cursors,
      badge,
      score,
      seen: () => page.evaluate('seen'),
    };
  }

  test('a silently dead connection recovers without the viewer noticing', async (t) => {
    const { hub, bowl, cursors, score, seen } = await watchMatch(t);
    // The socket stays open, but nothing gets through in either direction.
    for (const socket of hub.wss.clients) {
      socket.send = () => {};
      socket.pause();
    }
    for (let i = 0; i < 5; i += 1) await bowl();
    await score('6/0', 20_000);
    await bowl();
    await score('7/0', 1000);
    assert.deepEqual(cursors, ['1', '1'], 'reconnects from the last ball on screen');
    const { status, score: scores } = await seen();
    assert.deepEqual(status, ['Live']);
    assert.deepEqual(scores, ['1/0', '6/0', '7/0'], 'missed balls are painted once');
  });

  test('a paused match shows a steady Live', async (t) => {
    const { bowl, cursors, score, seen } = await watchMatch(t);
    await until(() => cursors.length >= 3, 'two quiet replacements', 40_000);
    await delay(500);
    await bowl();
    await score('2/0', 1000);
    const { status, score: scores } = await seen();
    assert.deepEqual(status, ['Live']);
    assert.deepEqual(scores, ['1/0', '2/0']);
  });

  test('losing the network is shown at once and recovers at once', async (t) => {
    const { hub, bowl, context, badge, score, seen } = await watchMatch(t);
    await context.setOffline(true);
    await badge('Reconnecting', 1000);
    await until(() => hub.clientCount('demo') === 0, 'server cleanup');
    await delay(7000); // Long enough for retries to fail and the backoff to grow.
    for (let i = 0; i < 3; i += 1) await bowl();
    await context.setOffline(false);
    await badge('Live', 1500);
    await score('4/0', 1000);
    assert.deepEqual((await seen()).score, ['1/0', '4/0']);
  });

  test('Retry during an outage keeps the real score', async (t) => {
    const { hub, store, bowl, page, badge, score, seen } = await watchMatch(t);
    const { getMatch, getSnapshotAndBallsSince } = store;
    store.getMatch = store.getSnapshotAndBallsSince = async () => {
      throw new Error('outage');
    };
    for (const socket of hub.wss.clients) socket.terminate();
    await badge('Reconnecting');
    for (let i = 0; i < 2; i += 1) {
      await page.getByRole('button', { name: 'Retry' }).click();
      await badge('Reconnecting');
    }
    await score('1/0', 1000);
    Object.assign(store, { getMatch, getSnapshotAndBallsSince });
    await bowl();
    await page.getByRole('button', { name: 'Retry' }).click();
    await badge('Live');
    await score('2/0');
    const { status, score: scores } = await seen();
    assert.ok(!status.includes('Preview'));
    assert.deepEqual(scores, ['1/0', '2/0']);
  });
});
