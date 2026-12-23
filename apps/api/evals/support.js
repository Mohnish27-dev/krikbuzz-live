// Shared by the phase evals: an in-memory store and a real HTTP and WebSocket server.
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocket } from 'ws';
import { createApp } from '../src/app.js';
import { DEMO_MATCH } from '../src/db.js';
import { applyDelivery } from '../src/engine.js';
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

export async function startServer(t, { store = createStore(), staticDir = null, ...options } = {}) {
  const server = http.createServer(
    createApp({ store, staticDir, jwtSecret: 'evals-only-secret', logger: null }),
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
