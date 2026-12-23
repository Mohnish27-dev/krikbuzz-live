// Phase 3.1 acceptance evals: WebSocket server. Written from the roadmap checklist.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import { chromium } from 'playwright';
import { createApp } from '../src/app.js';
import { DEMO_MATCH } from '../src/db.js';
import { applyDelivery } from '../src/engine.js';
import { startSimulator } from '../src/simulator.js';
import { attachWebSocketHub } from '../src/ws.js';

const single = { kind: 'legal', totalRuns: 1, batterRuns: 1, wicket: false };

// Same interface as the PostgreSQL store, limited to what these evals use.
function createStore(matchIds = ['demo']) {
  const rows = new Map(
    matchIds.map((id) => [
      id,
      {
        balls: [],
        match: {
          ...DEMO_MATCH,
          id,
          oversPerInnings: 500,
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
        },
      },
    ]),
  );
  return {
    async getMatch(id) {
      return rows.get(id)?.match ?? null;
    },
    async getBallsSince(id, since) {
      const row = rows.get(id);
      return row ? { balls: row.balls.filter((ball) => ball.seq > since) } : null;
    },
    async getSnapshotAndBallsSince(id, since) {
      const row = rows.get(id);
      if (!row) return null;
      // A real query takes time on both sides of its snapshot. A ball published before
      // the snapshot is replayed and buffered; one published after it is only buffered.
      await delay(5);
      const { match } = row;
      const balls = row.balls.filter((ball) => ball.seq > since);
      await delay(5);
      return { match, highestSeq: match.lastSeq, balls };
    },
    async commitNextBall(id, buildNext) {
      const row = rows.get(id);
      const { ball, nextMatch, result } = buildNext(row.match);
      const seq = row.match.lastSeq + 1;
      const recordedAt = new Date().toISOString();
      const stored = { matchId: id, seq, ...ball, recordedAt };
      row.balls.push(stored);
      row.match = { ...row.match, ...nextMatch, lastSeq: seq, updatedAt: recordedAt };
      return { ball: stored, match: row.match, result };
    },
  };
}

async function startServer(t, { store = createStore(), staticDir = null, ...options } = {}) {
  const server = http.createServer(createApp({ store, staticDir, logger: null }));
  const hub = attachWebSocketHub(server, { store, logger: { error() {} }, ...options });
  const clients = [];
  t.after(async () => {
    for (const { socket } of clients) socket.terminate();
    await hub.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `127.0.0.1:${server.address().port}`;

  function connect(query, clientOptions) {
    const socket = new WebSocket(`ws://${origin}/ws?${query}`, clientOptions);
    const client = { socket, messages: [], code: null };
    socket.on('error', () => {});
    socket.on('message', (data) => client.messages.push(JSON.parse(data)));
    socket.on('close', (code) => {
      client.code = code;
    });
    clients.push(client);
    return client;
  }

  async function bowl(id = 'demo', outcome = single) {
    const { ball } = await store.commitNextBall(id, (match) => applyDelivery(match, outcome));
    hub.publishBall(id, ball);
    return ball;
  }

  return { store, hub, origin, connect, bowl };
}

async function until(condition, label, ms = 10_000) {
  const deadline = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > deadline) assert.fail(`Timed out waiting for: ${label}`);
    await delay(5);
  }
}

const seqs = (client) => client.messages.filter((m) => m.type === 'ball').map((m) => m.seq);
const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

// --- Correctness ---

test('correctness: the contract URL replays after 42, then streams live balls', async (t) => {
  const { connect, bowl } = await startServer(t);
  for (let i = 0; i < 45; i += 1) await bowl();
  const client = connect('matchId=demo&since=42');
  await until(() => seqs(client).length === 3, 'replay');
  await bowl();
  await until(() => seqs(client).length === 4, 'live ball');
  assert.equal(client.messages[0].type, 'snapshot');
  assert.equal(client.messages[0].seq, 45);
  assert.deepEqual(seqs(client), [43, 44, 45, 46]);
  assert.ok(client.messages.slice(1).every((m) => m.type === 'ball' && Number.isInteger(m.seq)));
});

test('correctness: matches are isolated and clients are counted per match', async (t) => {
  const { hub, connect, bowl } = await startServer(t, { store: createStore(['demo', 'other']) });
  const fans = [connect('matchId=demo&since=0'), connect('matchId=demo&since=0')];
  const other = connect('matchId=other&since=0');
  await until(() => [...fans, other].every((c) => c.messages.length === 1), 'snapshots');
  assert.equal(hub.clientCount('demo'), 2);
  assert.equal(hub.clientCount('other'), 1);

  await bowl('demo');
  await bowl('demo');
  await bowl('other');
  await until(() => fans.every((c) => seqs(c).length === 2) && seqs(other).length, 'broadcast');
  for (const fan of fans) assert.deepEqual(seqs(fan), [1, 2]);
  assert.deepEqual(seqs(other), [1]);
  assert.equal(other.messages.at(-1).matchId, 'other');

  fans[0].socket.close();
  await until(() => hub.clientCount('demo') === 1, 'cleanup');
});

test('correctness: a delivery published twice reaches the client once', async (t) => {
  const { hub, connect, bowl } = await startServer(t);
  const client = connect('matchId=demo&since=0');
  await until(() => client.messages.length === 1, 'snapshot');
  const first = await bowl();
  hub.publishBall('demo', first);
  await bowl();
  hub.publishBall('demo', first);
  await bowl();
  await until(() => seqs(client).includes(3), 'last ball');
  assert.deepEqual(seqs(client), [1, 2, 3]);
});

// --- Edge cases ---

test('edge: bad requests close cleanly and the server keeps serving', async (t) => {
  const { hub, connect } = await startServer(t);
  const longId = 'a'.repeat(500);
  const queries = [
    '',
    'since=0',
    'matchId=demo&since=-1',
    'matchId=demo&since=1.5',
    'matchId=demo&since=99999999999999999999',
    'matchId=missing',
    `matchId=${longId}`,
    `matchId=${encodeURIComponent('🏏'.repeat(100))}`,
  ];
  const bad = queries.map((query) => connect(query));
  await until(() => bad.every((c) => c.code !== null), 'rejections');
  assert.deepEqual(
    bad.map((c) => c.code),
    queries.map(() => 1008),
  );
  assert.equal(hub.clientCount('demo') + hub.clientCount('missing') + hub.clientCount(longId), 0);
  const good = connect('matchId=demo');
  await until(() => good.messages.length === 1, 'healthy client');
});

test('edge: the heartbeat drops a silent client and keeps one that answers', async (t) => {
  const { hub, connect } = await startServer(t, { heartbeatMs: 200 });
  const healthy = connect('matchId=demo');
  const silent = connect('matchId=demo', { autoPong: false });
  await until(() => healthy.messages.length + silent.messages.length === 2, 'snapshots');
  await until(() => silent.code !== null, 'silent client dropped');
  await delay(600); // Three more heartbeats.
  assert.equal(healthy.socket.readyState, WebSocket.OPEN);
  assert.equal(hub.clientCount('demo'), 1);
});

// The heartbeat stays at 30 s here, so only the send queue limit can drop the client.
test('edge: a client that stops reading is dropped while healthy ones miss nothing', async (t) => {
  const { hub, connect } = await startServer(t, { maxBufferedBytes: 256 * 1024 });
  const healthy = Array.from({ length: 5 }, () => connect('matchId=demo&since=0'));
  const stalled = connect('matchId=demo&since=0');
  await until(() => [...healthy, stalled].every((c) => c.messages.length === 1), 'snapshots');
  stalled.socket._socket.pause();

  const pad = 'x'.repeat(100 * 1024);
  const last = 200;
  for (let seq = 1; seq <= last; seq += 1) {
    hub.publishBall('demo', { seq, pad });
    await delay(5);
  }
  assert.equal(hub.clientCount('demo'), healthy.length);
  await until(() => healthy.every((c) => seqs(c).length === last), 'healthy delivery');
  for (const client of healthy) assert.deepEqual(seqs(client), range(1, last));
});

test('edge: clients joining at any cursor during live play see no gap or duplicate', async (t) => {
  const { connect, bowl } = await startServer(t);
  for (let i = 0; i < 50; i += 1) await bowl();
  const joined = [];
  for (let i = 0; i < 100; i += 1) {
    if (i % 4 === 0) {
      const since = (i * 7) % 50;
      joined.push({ since, client: connect(`matchId=demo&since=${since}`) });
    }
    await bowl();
    await delay(1);
  }
  await until(() => joined.every(({ client }) => seqs(client).at(-1) === 150), 'catch up');
  for (const { since, client } of joined) assert.deepEqual(seqs(client), range(since + 1, 150));
});

// --- End to end ---

test('end to end: a fan drops during simulator play and resumes from the last seq', async (t) => {
  const { store, hub, connect } = await startServer(t);
  const simulator = startSimulator({ store, hub, intervalMs: 15, logger: { error() {} } });
  t.after(() => simulator.stop());

  const steady = connect('matchId=demo&since=0');
  const received = [];
  for (let session = 0; session < 4; session += 1) {
    const client = connect(`matchId=demo&since=${received.at(-1) ?? 0}`);
    await until(() => seqs(client).length >= 10, `session ${session}`);
    client.socket.terminate();
    received.push(...seqs(client));
    await delay(60); // Balls are bowled while this fan is away.
  }
  assert.deepEqual(received, range(1, received.length));
  await until(() => seqs(steady).length >= received.length, 'steady client');
  assert.deepEqual(seqs(steady), range(1, seqs(steady).length));
});

test(
  'end to end: the browser reconnects with exponential backoff and catches up',
  { timeout: 60_000 },
  async (t) => {
    const store = createStore();
    const replay = store.getSnapshotAndBallsSince;
    const { hub, origin, bowl } = await startServer(t, {
      store,
      staticDir: fileURLToPath(new URL('../../web/dist/', import.meta.url)),
    });
    await bowl();
    const browser = await chromium.launch({ executablePath: process.env.BROWSER_EXE });
    t.after(() => browser.close());
    const page = await browser.newPage();
    const attempts = [];
    page.on('websocket', (ws) => attempts.push({ at: Date.now(), url: new URL(ws.url()) }));
    await page.goto(`http://${origin}`);
    await page.locator('.Live').first().waitFor();
    assert.equal(attempts.length, 1);

    // The outage: every connection fails until the store recovers.
    store.getSnapshotAndBallsSince = async () => {
      throw new Error('outage');
    };
    for (const client of hub.wss.clients) client.terminate();
    const droppedAt = Date.now();
    await page.locator('.Reconnecting').first().waitFor();
    await bowl();
    await bowl();
    await until(() => attempts.length === 3, 'two failed retries', 15_000);
    // Let the second retry fail before recovering, so the third one succeeds.
    await until(() => hub.wss.clients.size === 0, 'second retry closed');
    store.getSnapshotAndBallsSince = replay;
    await until(() => attempts.length === 4, 'third retry', 15_000);

    const times = [droppedAt, ...attempts.slice(1).map((a) => a.at)];
    const gaps = times.slice(1).map((at, i) => at - times[i]);
    t.diagnostic(`Reconnect gaps: ${gaps.join(', ')} ms`);
    // Base delays 2, 4 and 8 s plus up to 0.8 s of jitter. Allow for scheduling.
    for (const [i, base] of [2000, 4000, 8000].entries()) {
      assert.ok(gaps[i] >= base - 100 && gaps[i] <= base + 2000, `gap ${i + 1}: ${gaps[i]} ms`);
    }
    // No missed ball was applied yet, so every retry must ask from the same cursor.
    assert.deepEqual(
      attempts.map((a) => a.url.searchParams.get('since')),
      ['1', '1', '1', '1'],
    );

    await page.locator('.Live').first().waitFor();
    await page.locator('.score strong:text-is("3/0")').first().waitFor();
  },
);
