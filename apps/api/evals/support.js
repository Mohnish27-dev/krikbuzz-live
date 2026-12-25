// Shared by the phase evals: an in-memory store, a real HTTP and WebSocket server, and a
// match in a real PostgreSQL.
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocket } from 'ws';
import { createApp } from '../src/app.js';
import { DEMO_MATCH, createPool, runMigrations, seedDemoMatch } from '../src/db.js';
import { applyDelivery } from '../src/engine.js';
import { startSimulator } from '../src/simulator.js';
import { createPgStore } from '../src/store.js';
import { attachWebSocketHub } from '../src/ws.js';

const single = { kind: 'legal', totalRuns: 1, batterRuns: 1, wicket: false };

// Same interface as the PostgreSQL store, limited to what these evals use.
export function createStore(matchIds = ['demo']) {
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

export async function startServer(
  t,
  { store = createStore(), staticDir = null, ai = null, app = {}, ...options } = {},
) {
  const server = http.createServer(
    createApp({ store, staticDir, ai, jwtSecret: 'evals-only-secret', logger: null, ...app }),
  );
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

export async function until(condition, label, ms = 10_000) {
  const deadline = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > deadline) assert.fail(`Timed out waiting for: ${label}`);
    await delay(5);
  }
}

export const seqs = (client) => client.messages.filter((m) => m.type === 'ball').map((m) => m.seq);
export const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

// Only TEST_DATABASE_URL is used, never DATABASE_URL, so real data is safe.
const url = process.env.TEST_DATABASE_URL;
export const options = { skip: url ? false : 'Set TEST_DATABASE_URL', timeout: 60_000 };

export const run = (runs) => ({ kind: 'legal', totalRuns: runs, batterRuns: runs, wicket: false });
export const wide = { kind: 'wide', totalRuns: 1, batterRuns: 0, wicket: false };
export const out = {
  kind: 'legal',
  totalRuns: 0,
  batterRuns: 0,
  wicket: true,
  dismissalKind: 'bowled',
};

let counter = 0;

// A match of its own in PostgreSQL, a server, and a simulator that only bowls when told to.
// `app` holds more settings for createApp.
export async function startMatch(
  t,
  { overs = 2, maxWickets = 10, staticDir = null, app = {} } = {},
) {
  const pool = createPool(url);
  const id = `eval-${process.pid}-${Date.now()}-${(counter += 1)}`;
  let simulator;
  t.after(async () => {
    // The simulator holds a connection, so the pool cannot close before it stops.
    await simulator?.stop();
    await pool.query('DELETE FROM matches WHERE id = $1', [id]);
    await pool.query('DELETE FROM users WHERE email LIKE $1', [`${id}-%`]);
    await pool.end();
  });
  await runMigrations(pool);
  await seedDemoMatch(pool, { ...DEMO_MATCH, id, oversPerInnings: overs, maxWickets });
  const store = createPgStore(pool);
  const { origin, hub, connect } = await startServer(t, { store, staticDir, app });

  let outcome;
  function startBowling() {
    simulator = startSimulator({
      store,
      hub,
      matchId: id,
      intervalMs: 3_600_000,
      pickOutcome: () => outcome,
      logger: { error() {}, warn() {} },
    });
  }
  startBowling();

  async function bowl(...outcomes) {
    let tick;
    for (const next of outcomes) {
      outcome = next;
      tick = await simulator.step();
    }
    return tick;
  }

  async function post(path, body, token) {
    const response = await fetch(`http://${origin}/api/${path}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(token && { Authorization: `Bearer ${token}` }),
      },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  }

  async function get(path, token) {
    const response = await fetch(`http://${origin}/api/${path}`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    return { status: response.status, body: await response.json() };
  }

  async function signUp(count, nameOf = (i) => `F${i}`) {
    const users = await Promise.all(
      Array.from({ length: count }, async (_, i) => {
        const email = `${id}-${(counter += 1)}@example.test`;
        const { body } = await post('auth/signup', {
          email,
          password: 'password',
          name: nameOf(i),
        });
        return body;
      }),
    );
    return users.map(({ token, user }) => ({
      id: user.id,
      name: user.name,
      token,
      predict: (innings, over, bucket = '0-5') =>
        post(`matches/${id}/predictions`, { innings, over, bucket }, token),
    }));
  }

  async function stored(where = '') {
    const { rows } = await pool.query(
      `SELECT user_id::text AS fan, game_number AS game, innings, over_number AS over, bucket,
         status, points
       FROM predictions WHERE match_id = $1 ${where}
       ORDER BY game_number, innings, over_number, user_id`,
      [id],
    );
    return rows;
  }

  async function restart() {
    await simulator.stop();
    startBowling();
  }

  return { id, pool, store, origin, hub, connect, get, post, signUp, stored, bowl, restart };
}
