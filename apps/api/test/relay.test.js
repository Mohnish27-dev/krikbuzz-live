import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocket } from 'ws';
import { createRelay } from '../src/relay.js';
import { attachWebSocketHub } from '../src/ws.js';

// Gives up: a loop that outlives its timed-out test would keep the process running.
async function until(condition) {
  const deadline = Date.now() + 8000;
  while (!condition()) {
    assert.ok(Date.now() < deadline, `gave up waiting for ${condition}`);
    await delay(10);
  }
}

function collectingLogger() {
  const lines = { log: [], warn: [], error: [] };
  return {
    lines,
    log: (line) => lines.log.push(line),
    warn: (line) => lines.warn.push(line),
    error: (line) => lines.error.push(line),
  };
}

function recordingHub() {
  const balls = [];
  const boards = [];
  return {
    balls,
    boards,
    publishBall: (matchId, ball) => balls.push({ matchId, ball }),
    publishLeaderboard: async (matchId) => boards.push(matchId),
  };
}

const ballOf = (matchId, seq) => ({ matchId, seq, totalRuns: 4, dismissalKind: null });

function startRelay(t, url, hub = recordingHub()) {
  const logger = collectingLogger();
  const relay = createRelay({ hub, url, logger });
  t.after(() => relay.close());
  return { relay, hub, logger };
}

// A TCP server on a free port that can be taken down and brought back.
async function tcpServer(t, onConnection, port = 0) {
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.on('close', () => sockets.delete(socket));
    onConnection(socket);
  });
  async function stop() {
    for (const socket of sockets) socket.destroy();
    if (server.listening) await new Promise((resolve) => server.close(resolve));
  }
  async function start() {
    server.listen(port, '127.0.0.1');
    await once(server, 'listening');
    port = server.address().port;
  }
  await start();
  t.after(stop);
  return { sockets, start, stop, port, url: `redis://127.0.0.1:${port}` };
}

const bulk = (text) => `$${Buffer.byteLength(text)}\r\n${text}\r\n`;

// Splits what the client sent into commands, each an array of strings.
function readCommands(state, chunk) {
  state.text += chunk;
  const commands = [];
  for (;;) {
    const lines = state.text.split('\r\n');
    const count = Number(lines[0]?.slice(1));
    const used = 1 + count * 2;
    if (!state.text.startsWith('*') || lines.length <= used) return commands;
    commands.push(Array.from({ length: count }, (_, i) => lines[2 + i * 2]));
    state.text = lines.slice(used).join('\r\n');
  }
}

// Just enough of Redis to test without it. All test data is ASCII.
async function fakeRedis(t) {
  const fake = { connections: 0, published: [], silent: false, held: [], subscriber: null };
  Object.assign(fake, { refusing: false, refused: 0 });
  // PUBLISH can be refused, or left unanswered together with everything after it.
  Object.assign(fake, { refusingPublish: false, mutePublish: false, probes: 0, publisher: null });
  Object.assign(fake, { refusingProbe: false });
  const server = await tcpServer(t, (socket) => {
    fake.connections += 1;
    const state = { text: '' };
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => {
      for (const [command, ...args] of readCommands(state, chunk)) {
        // The library sends subscribe commands in lower case.
        const name = command.toUpperCase();
        let reply = '+OK\r\n';
        if (name === 'HELLO') reply = `%1\r\n${bulk('proto')}:3\r\n`;
        if (name === 'PING') reply = '+PONG\r\n';
        if (name === 'PUBLISH') {
          fake.publisher = socket;
          if (args[0] === 'krikbuzz:probe') fake.probes += 1;
          else fake.published.push({ channel: args[0], message: args[1] });
          const refused =
            fake.refusingPublish || (fake.refusingProbe && args[0] === 'krikbuzz:probe');
          reply = refused ? '-NOPERM no hunter2\r\n' : ':1\r\n';
          socket.muted ||= fake.mutePublish;
        }
        if (name === 'PSUBSCRIBE' && fake.refusing) {
          fake.refused += 1;
          reply = '-NOPERM not allowed\r\n';
        } else if (name === 'PSUBSCRIBE') {
          fake.subscriber = socket;
          reply = `>3\r\n${bulk('psubscribe')}${bulk(args[0])}:1\r\n`;
        }
        if (socket.muted) continue;
        if (fake.silent) fake.held.push(() => socket.write(reply));
        else socket.write(reply);
      }
    });
  });
  // Delivers events to the subscriber, all in one write.
  fake.deliver = (...events) => {
    const frames = events.map(
      ([channel, message]) =>
        `>4\r\n${bulk('pmessage')}${bulk('krikbuzz:match:*')}${bulk(channel)}${bulk(message)}`,
    );
    fake.subscriber.write(frames.join(''));
  };
  fake.answer = () => {
    fake.silent = false;
    for (const write of fake.held.splice(0)) write();
  };
  return Object.assign(fake, server);
}

const remoteBall = (matchId, seq) =>
  JSON.stringify({ from: 'another', type: 'ball', ball: ballOf(matchId, seq) });

test('the hub is served at once while Redis is down', { timeout: 20000 }, async (t) => {
  let attempts = 0;
  const server = await tcpServer(t, (socket) => {
    attempts += 1;
    socket.destroy();
  });
  const url = `redis://:hunter2@127.0.0.1:${server.port}`;
  const { relay, hub, logger } = startRelay(t, url);

  assert.equal(relay.publishBall('m', ballOf('m', 1)), undefined);
  assert.equal(relay.publishLeaderboard('m'), undefined);
  assert.deepEqual(hub.balls, [{ matchId: 'm', ball: ballOf('m', 1) }]);
  assert.deepEqual(hub.boards, ['m']);

  // Both connections keep retrying, and the outage is still one line.
  await until(() => attempts >= 6);
  relay.publishBall('m', ballOf('m', 2));
  assert.equal(hub.balls.length, 2);
  assert.equal(logger.lines.error.length, 1);
  assert.doesNotMatch(logger.lines.error[0], /hunter2|redis:\/\//);
});

test('a relay started before Redis subscribes when it appears', { timeout: 20000 }, async (t) => {
  const fake = await fakeRedis(t);
  await fake.stop();
  const { hub, logger } = startRelay(t, fake.url);
  await until(() => logger.lines.error.length === 1);

  await fake.start();
  await until(() => fake.subscriber && logger.lines.log.length === 1);
  fake.deliver(['krikbuzz:match:m', remoteBall('m', 1)]);
  await until(() => hub.balls.length === 1);
  assert.deepEqual(logger.lines.log, ['Redis fan-out restored']);
});

test('a relay ignores its own events', { timeout: 10000 }, async (t) => {
  const fake = await fakeRedis(t);
  const { relay, hub, logger } = startRelay(t, fake.url);
  await until(() => fake.subscriber);
  // The publisher may not be ready yet.
  await until(() => {
    if (fake.published.length === 0) relay.publishBall('m', ballOf('m', 1));
    return fake.published.length > 0;
  });
  relay.publishLeaderboard('m');
  await until(() => fake.published.at(-1).message.includes('leaderboard'));
  const own = fake.published.map(({ channel, message }) => [channel, message]);
  const callsBefore = [hub.balls.length, hub.boards.length];

  fake.deliver(...own, ['krikbuzz:match:m', remoteBall('m', 2)]);
  await until(() => hub.balls.at(-1).ball.seq === 2);

  assert.deepEqual([hub.balls.length, hub.boards.length], [callsBefore[0] + 1, callsBefore[1]]);
  assert.deepEqual(logger.lines.warn, []);
});

test('malformed events are logged and dropped', { timeout: 10000 }, async (t) => {
  const fake = await fakeRedis(t);
  const { hub, logger } = startRelay(t, fake.url);
  await until(() => fake.subscriber);
  const bad = [
    'not json',
    'null',
    '{"type":"surprise"}',
    '{"type":"ball"}',
    JSON.stringify({ type: 'ball', ball: { matchId: 'm', seq: '1' } }),
    JSON.stringify({ type: 'ball', ball: { matchId: 'm', seq: 1.5 } }),
    remoteBall('other', 1),
  ];

  fake.deliver(...bad.map((message) => ['krikbuzz:match:m', message]), [
    'krikbuzz:match:m',
    remoteBall('m', 7),
  ]);
  await until(() => hub.balls.length > 0);

  assert.deepEqual(hub.balls, [{ matchId: 'm', ball: ballOf('m', 7) }]);
  assert.deepEqual(hub.boards, []);
  assert.equal(logger.lines.warn.length, bad.length);
});

test('events published while connecting are dropped, not queued', { timeout: 10000 }, async (t) => {
  const fake = await fakeRedis(t);
  fake.silent = true;
  const { relay, logger } = startRelay(t, fake.url);
  await until(() => fake.held.length >= 2);
  for (let seq = 1; seq <= 50; seq += 1) relay.publishBall('m', ballOf('m', seq));

  fake.answer();
  await until(() => fake.subscriber);
  await until(() => {
    if (fake.published.length === 0) relay.publishBall('m', ballOf('m', 99));
    return fake.published.length > 0;
  });
  assert.ok(fake.published.every(({ message }) => JSON.parse(message).ball.seq === 99));
  // Failing to publish while not yet connected is no outage.
  assert.deepEqual(logger.lines.error, []);
});

test(
  'a connection that stops answering is replaced, even while publishing',
  { timeout: 20000 },
  async (t) => {
    const fake = await fakeRedis(t);
    const { relay, logger } = startRelay(t, fake.url);
    await until(() => fake.subscriber);
    const first = [...fake.sockets];
    const publisher = setInterval(() => relay.publishBall('m', ballOf('m', 1)), 500);
    t.after(() => clearInterval(publisher));

    fake.silent = true;
    await until(() => first.every((socket) => socket.destroyed));
    fake.answer();
    await until(() => logger.lines.log.length === 1);
    assert.equal(logger.lines.error.length, 1);

    // The new connections answer, so two more rounds of PING must leave them alone.
    const connections = fake.connections;
    await delay(4500);
    assert.equal(fake.connections, connections);
  },
);

test(
  'a refused subscribe is repeated and not reported as restored',
  { timeout: 20000 },
  async (t) => {
    const fake = await fakeRedis(t);
    fake.refusing = true;
    const { hub, logger } = startRelay(t, fake.url);
    await until(() => fake.refused >= 2);

    // Both connections drop and come back, still without a subscription.
    for (const socket of fake.sockets) socket.destroy();
    const refused = fake.refused;
    await until(() => fake.refused >= refused + 2);
    assert.equal(logger.lines.error.length, 1);
    assert.deepEqual(logger.lines.log, []);

    fake.refusing = false;
    await until(() => logger.lines.log.length === 1);
    fake.deliver(['krikbuzz:match:m', remoteBall('m', 1)]);
    await until(() => hub.balls.length === 1);
  },
);

test(
  'a handshake that is never answered is given up and retried',
  { timeout: 20000 },
  async (t) => {
    const fake = await fakeRedis(t);
    fake.silent = true;
    const { logger } = startRelay(t, fake.url);
    await until(() => fake.connections >= 4);
    assert.equal(logger.lines.error.length, 1);
  },
);

// A relay with a healthy fake Redis, both directions working.
async function connectedRelay(t) {
  const fake = await fakeRedis(t);
  const started = startRelay(t, fake.url);
  await until(() => fake.probes === 1 && fake.subscriber);
  return { fake, ...started };
}

test('a refused publish is logged once, and restored once one works', async (t) => {
  const { fake, relay, logger } = await connectedRelay(t);

  fake.refusingPublish = true;
  relay.publishBall('m', ballOf('m', 1));
  relay.publishBall('m', ballOf('m', 2));
  await until(() => fake.published.length === 2 && logger.lines.error.length === 1);
  assert.match(logger.lines.error[0], /\(NOPERM\)/);
  assert.doesNotMatch(logger.lines.error[0], /hunter2/);
  assert.deepEqual(logger.lines.log, []);

  // A working subscription is not enough while publishes are refused.
  const subscriber = fake.subscriber;
  subscriber.destroy();
  await until(() => fake.subscriber !== subscriber);
  await delay(100);
  assert.deepEqual(logger.lines.log, []);

  fake.refusingPublish = false;
  relay.publishBall('m', ballOf('m', 3));
  await until(() => logger.lines.log.length === 1);
  assert.equal(logger.lines.error.length, 1);
});

test('balls that get through end the probing of a refused probe', async (t) => {
  const fake = await fakeRedis(t);
  fake.refusingProbe = true; // As with a Redis user that may only use the match channels.
  const { relay, logger } = startRelay(t, fake.url);
  await until(() => logger.lines.error.length === 1 && fake.subscriber);
  relay.publishBall('demo', ballOf('demo', 1));
  await until(() => logger.lines.log.length === 1);
  const probes = fake.probes;
  await delay(1300); // Longer than the retry.
  assert.equal(fake.probes, probes);
  assert.equal(logger.lines.error.length, 1);
});

test('a refused probe is repeated about once a second, also after a reconnect', async (t) => {
  const fake = await fakeRedis(t);
  fake.refusingPublish = true;
  startRelay(t, fake.url);
  await until(() => fake.probes === 1);
  for (const socket of fake.sockets) socket.destroy();
  await until(() => fake.probes >= 2);
  const probes = fake.probes;
  await delay(2500);
  const more = fake.probes - probes;
  assert.ok(more >= 1 && more <= 3, `${more} probes in 2.5 s`);
});

test('a refused probe is repeated and not reported as restored', async (t) => {
  const fake = await fakeRedis(t);
  fake.refusingPublish = true;
  const { logger } = startRelay(t, fake.url);
  await until(() => fake.probes >= 3);
  assert.equal(logger.lines.error.length, 1);
  assert.deepEqual(logger.lines.log, []);

  fake.refusingPublish = false;
  await until(() => logger.lines.log.length === 1);
  const probes = fake.probes;
  // Longer than the retry delay: one success ends the probing.
  await delay(1500);
  assert.equal(fake.probes, probes);
});

test('a standby is restored after an outage without publishing a ball', async (t) => {
  const { fake, logger } = await connectedRelay(t);
  await fake.stop();
  await until(() => logger.lines.error.length === 1);

  await fake.start();
  await until(() => logger.lines.log.length === 1);
  assert.deepEqual(fake.published, []);
});

// The two connections are dropped half a second apart, so one is back well before the other.
test('not restored before the new publisher connection has published', async (t) => {
  const { fake, logger } = await connectedRelay(t);
  const subscriber = fake.subscriber;
  fake.mutePublish = true;
  fake.publisher.destroy();
  await delay(500);
  subscriber.destroy();

  await until(() => fake.subscriber !== subscriber);
  await delay(100);
  assert.equal(fake.probes, 2);
  assert.deepEqual(logger.lines.log, []);
});

test('not restored while the publisher is still disconnected', async (t) => {
  const { fake, logger } = await connectedRelay(t);
  const subscriber = fake.subscriber;
  const publisher = fake.publisher;
  subscriber.destroy();
  await delay(500);
  publisher.destroy();

  await until(() => fake.subscriber !== subscriber);
  await delay(100);
  assert.equal(fake.probes, 1);
  assert.deepEqual(logger.lines.log, []);
  await until(() => logger.lines.log.length === 1);
});

test('close stops the PING intervals', async (t) => {
  const fake = await fakeRedis(t);
  const started = t.mock.method(globalThis, 'setInterval');
  const stopped = t.mock.method(globalThis, 'clearInterval');
  const { relay } = startRelay(t, fake.url);
  await relay.close();

  const intervals = started.mock.calls.map((call) => call.result);
  assert.equal(intervals.length, 2);
  assert.deepEqual(
    stopped.mock.calls.map((call) => call.arguments[0]),
    intervals,
  );
});

// The child process below cannot see these: once one fires, nothing holds the loop for the reply.
test("the timers that repeat a refused command are unref'd", async (t) => {
  const fake = await fakeRedis(t);
  Object.assign(fake, { refusing: true, refusingPublish: true });
  const timeouts = t.mock.method(globalThis, 'setTimeout');
  startRelay(t, fake.url);
  await until(() => fake.refused >= 2 && fake.probes >= 2);

  // 1000 ms is the relay's retry delay.
  const retries = timeouts.mock.calls.filter((call) => call.arguments[1] === 1000);
  assert.ok(retries.length >= 2);
  assert.ok(retries.every((call) => !call.result.hasRef()));
});

// Runs a relay in its own process, which has nothing else to do after 1.5 s.
async function exitsByItself(t, url) {
  const script = `
    import { createRelay } from ${JSON.stringify(new URL('../src/relay.js', import.meta.url))};
    createRelay({ hub: {}, url: ${JSON.stringify(url)}, logger: {} });
    setTimeout(() => {}, 1500);
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  t.after(() => child.kill());
  // Commands the library has sent can hold the process for a few seconds more.
  const [code] = await once(child, 'exit', { signal: AbortSignal.timeout(12_000) });
  assert.equal(code, 0);
}

test('a relay does not keep the process alive', { timeout: 30000 }, async (t) => {
  const reachable = await fakeRedis(t);
  const refusing = await fakeRedis(t);
  refusing.refusing = true;
  refusing.refusingPublish = true;
  const frozen = await fakeRedis(t);
  frozen.silent = true;
  const unreachable = await fakeRedis(t);
  await unreachable.stop();

  await Promise.all(
    [reachable, refusing, frozen, unreachable].map(({ url }) => exitsByItself(t, url)),
  );
  assert.ok(reachable.probes > 0 && frozen.held.length > 0);
});

test('close while connecting drops both connections', { timeout: 10000 }, async (t) => {
  const fake = await fakeRedis(t);
  fake.silent = true;
  const { relay, logger } = startRelay(t, fake.url);
  await until(() => fake.held.length >= 2);

  const closedAt = Date.now();
  await relay.close();
  await until(() => fake.sockets.size === 0);
  // At once, not when the socket timeout gives up on them seconds later.
  assert.ok(Date.now() - closedAt < 2000);
  // Longer than the retry delay: nothing may connect again.
  await delay(1500);
  assert.equal(fake.connections, 2);
  assert.deepEqual(logger.lines.error, []);
});

test('close while Redis is down stops the retries', { timeout: 10000 }, async (t) => {
  let attempts = 0;
  const server = await tcpServer(t, (socket) => {
    attempts += 1;
    socket.destroy();
  });
  const { relay, logger } = startRelay(t, server.url);
  await until(() => attempts === 2 && logger.lines.error.length === 1);
  await delay(100);

  await relay.close();
  await delay(1500);
  assert.equal(attempts, 2);
});

test('nothing reaches the hub after close', { timeout: 10000 }, async (t) => {
  const fake = await fakeRedis(t);
  const hub = recordingHub();
  const { relay } = startRelay(t, fake.url, hub);
  const record = hub.publishBall;
  hub.publishBall = (matchId, ball) => {
    record(matchId, ball);
    // Only once: the library re-reads the chunk after a destroy() from inside a listener.
    if (hub.balls.length === 1) relay.close();
  };
  await until(() => fake.subscriber);

  // Both events arrive in one write, so the second is already read when close() runs.
  fake.deliver(['krikbuzz:match:m', remoteBall('m', 1)], ['krikbuzz:match:m', remoteBall('m', 2)]);
  await until(() => fake.sockets.size === 0);
  assert.equal(hub.balls.length, 1);
});

const redisUrl = process.env.TEST_REDIS_URL;
const skip = !redisUrl && 'Set TEST_REDIS_URL to run live Redis test';

// A real hub behind a relay, with the balls of one match "committed" in memory.
async function startInstance(t, url, balls) {
  const server = http.createServer();
  const store = {
    getSnapshotAndBallsSince: async (matchId, since) => {
      const rows = balls.filter((ball) => ball.matchId === matchId && ball.seq > since);
      return { match: { id: matchId }, highestSeq: rows.at(-1)?.seq ?? since, balls: rows };
    },
    getLeaderboard: async () => ({ game: 1, asOf: 0, players: 0, entries: [], lastGame: null }),
  };
  const hub = attachWebSocketHub(server, { store, logger: collectingLogger() });
  const boards = [];
  const relayed = [];
  const { relay, logger } = startRelay(t, url, {
    publishBall: (matchId, ball) => {
      relayed.push(matchId);
      hub.publishBall(matchId, ball);
    },
    publishLeaderboard: (matchId) => {
      boards.push(matchId);
      return hub.publishLeaderboard(matchId);
    },
  });
  const clients = [];
  t.after(async () => {
    for (const client of clients) client.terminate();
    await hub.close();
    await new Promise((resolve) => server.close(resolve));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');

  // Resolves once the fan is live, with every frame it receives as text.
  async function watch(matchId) {
    const client = new WebSocket(
      `ws://127.0.0.1:${server.address().port}/ws?matchId=${matchId}&since=0`,
    );
    clients.push(client);
    const frames = [];
    client.on('message', (data) => frames.push(data.toString()));
    await until(() => frames.length > 0);
    return frames;
  }

  return { relay, logger, boards, relayed, watch };
}

// Publishes board events until one arrives: from then on the other side is listening.
async function linked(from, to) {
  const probe = `probe-${randomUUID()}`;
  await until(() => {
    from.relay.publishLeaderboard(probe);
    return to.boards.includes(probe);
  });
}

const ballFrames = (frames) => frames.filter((frame) => JSON.parse(frame).type === 'ball');
const seqs = (frames) => ballFrames(frames).map((frame) => JSON.parse(frame).seq);

test('balls and boards reach the other instance', { skip, timeout: 20000 }, async (t) => {
  const matchId = `relay-${randomUUID()}`;
  const otherId = `relay-${randomUUID()}`;
  const balls = [];
  const a = await startInstance(t, redisUrl, balls);
  const b = await startInstance(t, redisUrl, balls);
  await linked(a, b);
  const fanA = await a.watch(matchId);
  const fanB = await b.watch(matchId);
  const otherFan = await b.watch(otherId);

  for (let seq = 1; seq <= 5; seq += 1) a.relay.publishBall(matchId, ballOf(matchId, seq));
  a.relay.publishLeaderboard(matchId);
  a.relay.publishBall(otherId, ballOf(otherId, 1));
  await until(() => seqs(otherFan).length === 1 && seqs(fanB).length === 5);
  await until(() => fanB.some((frame) => JSON.parse(frame).type === 'leaderboard'));

  assert.deepEqual(seqs(fanB), [1, 2, 3, 4, 5]);
  assert.deepEqual(ballFrames(fanB), ballFrames(fanA));
  assert.deepEqual(seqs(otherFan), [1]);
  assert.ok(b.boards.includes(matchId));
  // A has seen nothing come back: its own events are ignored.
  assert.deepEqual(a.relayed, [matchId, matchId, matchId, matchId, matchId, otherId]);
  assert.equal(seqs(fanA).length, 5);
});

test(
  'events resume after a lost connection and the missed ball is recovered',
  { skip, timeout: 30000 },
  async (t) => {
    const matchId = `relay-${randomUUID()}`;
    const target = new URL(redisUrl);
    const proxy = await tcpServer(t, (socket) => {
      const upstream = net.connect(Number(target.port || 6379), target.hostname);
      upstream.on('error', () => socket.destroy());
      socket.on('close', () => upstream.destroy());
      upstream.on('close', () => socket.destroy());
      socket.pipe(upstream).pipe(socket);
    });
    const proxyUrl = new URL(redisUrl);
    proxyUrl.hostname = '127.0.0.1';
    proxyUrl.port = String(proxy.port);
    const balls = [];
    const a = await startInstance(t, redisUrl, balls);
    const b = await startInstance(t, proxyUrl.href, balls);
    await linked(a, b);
    const fanB = await b.watch(matchId);
    const publish = (seq) => {
      balls.push(ballOf(matchId, seq));
      a.relay.publishBall(matchId, balls.at(-1));
    };
    publish(1);
    await until(() => seqs(fanB).length === 1);

    await proxy.stop();
    await until(() => b.logger.lines.error.length === 1);
    publish(2);
    await proxy.start();
    await linked(a, b);
    assert.deepEqual(seqs(fanB), [1]);
    publish(3);
    await until(() => seqs(fanB).length === 3);

    assert.deepEqual(seqs(fanB), [1, 2, 3]);
    assert.deepEqual(b.logger.lines.log, ['Redis fan-out restored']);
  },
);
