// Phase 3.5 acceptance evals: Redis fan-out. They start real server processes with
// src/index.js, the way production does, sharing one PostgreSQL and one Redis. They need
// TEST_DATABASE_URL and TEST_REDIS_URL, and never use DATABASE_URL or REDIS_URL.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import net from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import { createPool } from '../src/db.js';
import { range, until } from './support.js';

const databaseUrl = process.env.TEST_DATABASE_URL;
const redisUrl = process.env.TEST_REDIS_URL;
const options = {
  skip: databaseUrl && redisUrl ? false : 'Set TEST_DATABASE_URL and TEST_REDIS_URL',
  timeout: 60_000,
};
const entry = fileURLToPath(new URL('../src/index.js', import.meta.url));

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

async function freePort() {
  const server = net.createServer();
  const port = await listen(server);
  await new Promise((resolve) => server.close(resolve));
  return port;
}

// Stands between a server and Redis, so a test can cut the line without touching Redis.
async function redisLine(t) {
  const { hostname, port } = new URL(redisUrl);
  const sockets = new Set();
  let up = true;
  const server = net.createServer((near) => {
    if (!up) return near.destroy();
    const far = net.connect(Number(port), hostname);
    for (const [one, two] of [
      [near, far],
      [far, near],
    ]) {
      sockets.add(one);
      one.on('error', () => {});
      one.on('close', () => {
        sockets.delete(one);
        two.destroy();
      });
      one.pipe(two);
    }
  });
  const url = `redis://127.0.0.1:${await listen(server)}`;
  function cut() {
    up = false;
    for (const socket of sockets) socket.destroy();
  }
  t.after(() => {
    cut();
    server.close();
  });
  return { url, cut, restore: () => (up = true) };
}

let counter = 0;

// A database of its own, because every server process plays the match called "demo".
async function setup(t, { intervalMs = 200 } = {}) {
  const name = `eval_${process.pid}_${(counter += 1)}`;
  const admin = createPool(databaseUrl);
  const url = new URL(databaseUrl);
  url.pathname = `/${name}`;
  const servers = [];
  const clients = [];
  t.after(async () => {
    for (const { socket } of clients) socket.terminate();
    await Promise.all(servers.map((server) => server.kill()));
    await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await admin.end();
  });
  await admin.query(`CREATE DATABASE ${name}`);

  async function start(redis) {
    const port = await freePort();
    // Not the whole environment: the owner's DATABASE_URL must never reach a server here.
    const { PATH, Path, SystemRoot } = process.env;
    const child = spawn(process.execPath, [entry], {
      env: {
        ...(PATH && { PATH }),
        ...(Path && { Path }),
        ...(SystemRoot && { SystemRoot }),
        NODE_ENV: 'test',
        PORT: String(port),
        DATABASE_URL: url.href,
        JWT_SECRET: 'evals-only-secret',
        SIMULATOR_INTERVAL_MS: String(intervalMs),
        ...(redis && { REDIS_URL: redis }),
      },
    });
    const server = {
      child,
      port,
      log: '',
      ownsMatch: () => /demo seq=/.test(server.log),
      async kill(signal = 'SIGKILL') {
        if (child.exitCode !== null || child.signalCode !== null) return;
        const exited = once(child, 'exit');
        child.kill(signal);
        await exited;
      },
      watch(since = 0) {
        const socket = new WebSocket(`ws://127.0.0.1:${port}/ws?matchId=demo&since=${since}`);
        const client = { socket, balls: [], boards: [], closed: false };
        socket.on('error', () => {});
        socket.on('close', () => (client.closed = true));
        socket.on('message', (data) => {
          const text = data.toString();
          const message = JSON.parse(text);
          if (message.type === 'leaderboard') client.boards.push(message);
          if (message.type !== 'ball') return;
          const lateMs = Date.now() - Date.parse(message.recordedAt);
          client.balls.push({ seq: message.seq, text, lateMs });
        });
        clients.push(client);
        return client;
      },
    };
    for (const stream of [child.stdout, child.stderr]) {
      stream.on('data', (chunk) => (server.log += chunk));
    }
    servers.push(server);
    await until(() => /listening on port/.test(server.log) || child.exitCode !== null, 'start');
    assert.equal(child.exitCode, null, server.log);
    return server;
  }
  return { start };
}

const seqsOf = (client) => client.balls.map((ball) => ball.seq);
const lastSeq = (client) => client.balls.at(-1)?.seq ?? 0;

function assertComplete(client, since = 0) {
  assert.deepEqual(seqsOf(client), range(since + 1, lastSeq(client)));
}

async function startPair(t, redisForB = redisUrl) {
  const { start } = await setup(t);
  const a = await start(redisUrl);
  await until(() => a.ownsMatch(), 'the first server to own the match');
  const b = await start(redisForB);
  return { start, a, b };
}

// --- Correctness ---

test('correctness: 50 fans on two servers get every ball within 1 s', options, async (t) => {
  const { a, b } = await startPair(t);
  const early = Array.from({ length: 50 }, (_, i) => (i % 2 ? a : b).watch());
  await until(() => early.every((client) => lastSeq(client) > 0), 'every fan to be connected');
  await delay(300); // Replay done: from here every ball is live.
  const from = Math.max(...early.map(lastSeq)) + 1;
  await until(() => early.every((client) => lastSeq(client) >= from + 30), '30 live balls', 20_000);

  assert.ok(a.ownsMatch() && !b.ownsMatch(), 'one simulator only');
  for (const client of early) assertComplete(client);
  // The same bytes on both servers.
  const frames = (client) =>
    client.balls.filter(({ seq }) => seq >= from && seq <= from + 30).map(({ text }) => text);
  for (const client of early) assert.deepEqual(frames(client), frames(early[0]));
  const late = early.flatMap((client) =>
    client.balls.filter(({ seq }) => seq >= from).map(({ lateMs }) => lateMs),
  );
  const worst = Math.max(...late);
  t.diagnostic(`slowest of ${late.length} live deliveries: ${worst} ms`);
  assert.ok(worst < 1000, `${worst} ms`);
});

test('correctness: a prediction made on B shows on the boards of both', options, async (t) => {
  const { a, b } = await startPair(t);
  const [onA, onB] = [a.watch(), b.watch()];
  const post = async (path, body, token) => {
    const response = await fetch(`http://127.0.0.1:${b.port}/api/${path}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(token && { Authorization: `Bearer ${token}` }),
      },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
  const account = { email: 'fan@example.test', password: 'password', name: 'Fan on B' };
  const { body: session } = await post('auth/signup', account);
  const listed = (client) =>
    client.boards.some(({ entries }) => entries.some(({ name }) => name === 'Fan on B'));
  // The match goes on by itself, so keep trying every over until one is scored.
  const deadline = Date.now() + 40_000;
  while (!(listed(onA) && listed(onB))) {
    assert.ok(Date.now() < deadline, 'no board on both servers');
    for (const innings of [1, 2]) {
      for (const over of [1, 2]) {
        await post('matches/demo/predictions', { innings, over, bucket: '0-5' }, session.token);
      }
    }
    await delay(150);
  }
  assertComplete(onA);
  assertComplete(onB);
});

// --- Edge cases ---

test('edge: losing Redis hurts nobody on the owner and loses no ball on B', options, async (t) => {
  const line = await redisLine(t);
  const { a, b } = await startPair(t, line.url);
  const [onA, onB] = [a.watch(), b.watch()];
  await until(() => lastSeq(onA) > 5 && lastSeq(onB) > 5, 'both to be live');

  line.cut();
  await delay(300);
  const stuckAt = lastSeq(onB);
  await until(() => lastSeq(onA) >= stuckAt + 10, 'the owner to carry on');
  assert.equal(lastSeq(onB), stuckAt, 'the line must really be cut');
  // B still answers and replays from PostgreSQL.
  const health = await fetch(`http://127.0.0.1:${b.port}/api/health`);
  assert.deepEqual(await health.json(), { status: 'ok' });
  const fresh = b.watch(stuckAt);
  await until(() => lastSeq(fresh) >= stuckAt + 10, 'a new fan on B to catch up');

  line.restore();
  await until(() => lastSeq(onB) >= lastSeq(onA) - 1 && lastSeq(onB) > stuckAt + 10, 'recovery');
  assertComplete(onA);
  assertComplete(onB);
  assertComplete(fresh, stuckAt);
  assert.ok(!onA.closed && !onB.closed, 'nobody was disconnected');
  assert.ok(!b.log.includes(line.url), 'the address stays out of the log');
});

test('edge: the fans of the owner do not depend on its own Redis line', options, async (t) => {
  const line = await redisLine(t);
  const { start } = await setup(t);
  const owner = await start(line.url);
  const client = owner.watch();
  await until(() => lastSeq(client) > 5, 'live balls');
  line.cut();
  const cutAt = lastSeq(client);
  await until(() => lastSeq(client) >= cutAt + 15, 'balls without Redis');
  assertComplete(client);
  const slowest = Math.max(...client.balls.filter((b) => b.seq > cutAt).map((b) => b.lateMs));
  assert.ok(slowest < 1000, `${slowest} ms`);
  assert.ok(!client.closed);
});

test('edge: a server starts without Redis and joins once it is there', options, async (t) => {
  const line = await redisLine(t);
  line.cut();
  const { a, b } = await startPair(t, line.url);
  const onB = b.watch();
  await until(() => lastSeq(onB) > 0, 'the replay');
  line.restore();
  const seen = lastSeq(onB);
  await until(() => lastSeq(onB) >= seen + 10, 'live balls after Redis appeared');
  assertComplete(onB);
  assert.ok(a.ownsMatch());
});

test('edge: without REDIS_URL one server works alone', options, async (t) => {
  const { start } = await setup(t);
  const alone = await start(null);
  const client = alone.watch();
  await until(() => lastSeq(client) >= 10, 'ten balls');
  assertComplete(client);
});

// --- End to end ---

test('end to end: the owner dies and its fans carry on with the other', options, async (t) => {
  const { a, b } = await startPair(t);
  const lost = a.watch();
  const stayed = b.watch();
  await until(() => lastSeq(lost) > 8 && lastSeq(stayed) > 8, 'both to be live');
  await a.kill();
  await until(() => lost.closed, 'the fan to notice');
  assertComplete(lost);

  // As the page does: reconnect with the last seq, here to the other server.
  const since = lastSeq(lost);
  const back = b.watch(since);
  await until(() => lastSeq(back) >= since + 15 && lastSeq(stayed) >= since + 15, 'new balls');
  assert.ok(b.ownsMatch(), 'the standby took over');
  assertComplete(back, since);
  assertComplete(stayed);
});
