import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocket } from 'ws';
import { attachWebSocketHub } from '../src/ws.js';

const match = { id: 'demo' };
const replayOf = (balls = []) => ({ match, highestSeq: balls.length, balls });
const storeOf = (balls) => ({ getSnapshotAndBallsSince: async () => replayOf(balls) });
const ballsOfSize = (count, bytes) =>
  Array.from({ length: count }, (_, i) => ({ seq: i + 1, pad: 'x'.repeat(bytes) }));

// events.once() would add its own 'error' listener and hide an unhandled 'error'.
const closed = (emitter) => new Promise((resolve) => emitter.once('close', resolve));

async function startHub(t, options = {}) {
  const server = http.createServer();
  const hub = attachWebSocketHub(server, {
    store: storeOf([]),
    logger: { error() {} },
    ...options,
  });
  const clients = [];
  t.after(async () => {
    for (const client of clients) client.terminate();
    await hub.close();
    await new Promise((resolve) => server.close(resolve));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');

  // Returns both ends of one connection, plus every message the client receives.
  async function connect(query = '?matchId=demo', clientOptions, onOpen) {
    const accepted = once(hub.wss, 'connection');
    const client = new WebSocket(
      `ws://127.0.0.1:${server.address().port}/ws${query}`,
      clientOptions,
    );
    clients.push(client);
    if (onOpen) client.once('open', () => onOpen(client));
    client.on('error', () => {});
    const messages = [];
    client.on('message', (data) => messages.push(JSON.parse(data.toString())));
    const clientClosed = new Promise((resolve) => client.once('close', resolve));
    const opened = once(client, 'open');
    const [socket] = await accepted;
    const serverClosed = closed(socket);
    await opened;
    return { client, socket, messages, clientClosed, serverClosed };
  }

  return { hub, connect };
}

async function until(condition) {
  while (!condition()) await delay(5);
}

const seqsOf = (messages) => messages.filter((m) => m.type === 'ball').map((m) => m.seq);

test(
  'heartbeat terminates a silent peer and keeps one that answers',
  { timeout: 5000 },
  async (t) => {
    const { hub, connect } = await startHub(t, { heartbeatMs: 100 });
    const healthy = await connect();
    const dead = await connect('?matchId=demo', { autoPong: false });
    const chatty = await connect('?matchId=demo', { autoPong: false });
    const chatter = setInterval(() => chatty.client.send('hi'), 20);
    t.after(() => clearInterval(chatter));

    assert.equal(await dead.clientClosed, 1006);
    await dead.serverClosed;
    for (let i = 0; i < 3; i += 1) await once(healthy.client, 'ping');
    assert.equal(healthy.client.readyState, WebSocket.OPEN);
    assert.equal(chatty.client.readyState, WebSocket.OPEN);
    assert.equal(hub.clientCount('demo'), 2);
  },
);

test('a slow live client is terminated without affecting others', { timeout: 20000 }, async (t) => {
  const { hub, connect } = await startHub(t, { maxBufferedBytes: 64 * 1024 });
  const slow = await connect();
  const healthy = await connect();
  await until(() => healthy.messages.length === 1);
  slow.client._socket.pause();

  // Loopback kernel buffers absorb several MB before anything queues in Node.
  const pad = 'x'.repeat(256 * 1024);
  let seq = 0;
  while (hub.clientCount('demo') === 2 && seq < 400) {
    const received = once(healthy.client, 'message');
    hub.publishBall('demo', { seq: (seq += 1), pad });
    await received;
  }

  assert.equal(hub.clientCount('demo'), 1);
  slow.client._socket.resume();
  await slow.serverClosed;
  assert.equal(healthy.client.readyState, WebSocket.OPEN);
  assert.deepEqual(
    seqsOf(healthy.messages),
    Array.from({ length: seq }, (_, i) => i + 1),
  );
});

test(
  'a large replay survives the live limit and heartbeat while it drains',
  { timeout: 30000 },
  async (t) => {
    const count = 20000;
    const { hub, connect } = await startHub(t, {
      store: storeOf(ballsOfSize(count, 1024)),
      maxBufferedBytes: 64 * 1024,
      heartbeatMs: 500,
    });
    // No pongs: only the replay making progress can keep this client alive.
    const { client, socket, messages } = await connect('?matchId=demo', { autoPong: false });
    let reads = 0;
    client.on('message', () => {
      reads += 1;
      if (reads % 500 === 0) {
        client._socket.pause();
        setTimeout(() => client._socket.resume(), 50);
      }
    });
    const startedAt = Date.now();

    await until(() => socket.bufferedAmount > 0);
    hub.publishBall('demo', { seq: count + 1 });
    await until(() => messages.length === count + 2 || client.readyState === WebSocket.CLOSED);

    assert.ok(Date.now() - startedAt > 1500, 'replay must outlast several heartbeats');
    assert.deepEqual(
      seqsOf(messages),
      Array.from({ length: count + 1 }, (_, i) => i + 1),
    );
  },
);

test('a client that stops reading a replay is terminated', { timeout: 10000 }, async (t) => {
  const { hub, connect } = await startHub(t, {
    store: storeOf(ballsOfSize(20000, 1024)),
    heartbeatMs: 100,
  });
  const { client, serverClosed } = await connect();
  client._socket.pause();

  await serverClosed;
  assert.equal(hub.clientCount('demo'), 0);
});

test(
  'events arriving while buffered events are sent are not lost',
  { timeout: 30000 },
  async (t) => {
    const read = Promise.withResolvers();
    const initial = 20000;
    const { hub, connect } = await startHub(t, {
      store: { getSnapshotAndBallsSince: () => read.promise },
      maxBufferedEvents: initial * 2,
    });
    const { client, socket, messages } = await connect();
    client._socket.pause();

    let seq = 0;
    const publish = (pad) => hub.publishBall('demo', { seq: (seq += 1), pad });
    for (const ball of ballsOfSize(initial, 1024)) publish(ball.pad);
    read.resolve(replayOf([]));
    // The paused client now holds up the first batch; keep publishing behind it.
    await until(() => socket.bufferedAmount > 0);
    const publisher = setInterval(publish, 5);
    t.after(() => clearInterval(publisher));
    await until(() => seq >= initial + 10);
    client._socket.resume();

    await until(() => messages.at(-1)?.seq > initial);
    clearInterval(publisher);
    await until(() => messages.at(-1).seq === seq);
    assert.deepEqual(
      seqsOf(messages),
      Array.from({ length: seq }, (_, i) => i + 1),
    );
  },
);

test('an unknown matchId too long for a close reason is rejected', { timeout: 5000 }, async (t) => {
  const store = {
    getSnapshotAndBallsSince: async (matchId) => (matchId === 'demo' ? replayOf([]) : null),
  };
  const { connect } = await startHub(t, { store });
  const unknown = await connect(`?matchId=${'a'.repeat(200)}`);
  assert.equal(await unknown.clientClosed, 1008);

  const other = await connect();
  await until(() => other.messages.length === 1);
  assert.equal(other.messages[0].type, 'snapshot');
});

test('heartbeat terminates a peer that never finishes closing', { timeout: 5000 }, async (t) => {
  const { hub, connect } = await startHub(t, { heartbeatMs: 100 });
  const { client, socket, serverClosed } = await connect();
  client._socket.pause();
  socket.close(1008, 'test');

  await serverClosed;
  assert.equal(hub.clientCount('demo'), 0);
});

test('too many events during the storage read closes with 1013', { timeout: 5000 }, async (t) => {
  const read = Promise.withResolvers();
  const { hub, connect } = await startHub(t, {
    store: { getSnapshotAndBallsSince: () => read.promise },
    maxBufferedEvents: 3,
  });
  const { clientClosed, messages } = await connect();

  for (let seq = 1; seq <= 3; seq += 1) hub.publishBall('demo', { seq });
  assert.equal(hub.clientCount('demo'), 1);
  hub.publishBall('demo', { seq: 4 });
  assert.equal(hub.clientCount('demo'), 0);
  read.resolve(replayOf([]));

  assert.equal(await clientClosed, 1013);
  assert.deepEqual(messages, []);
});

test('a malformed frame from a rejected socket is handled', { timeout: 5000 }, async (t) => {
  const { connect } = await startHub(t);
  // Client frames must be masked; this one is not. It has to be written as soon as the
  // socket opens, before the client processes the 1008 close and stops writing.
  const { serverClosed } = await connect('', {}, (client) =>
    client._socket.write(Buffer.from([0x81, 0x01, 0x41])),
  );
  await serverClosed;
});

test('a client message above 16 KiB closes with 1009', { timeout: 5000 }, async (t) => {
  const { connect } = await startHub(t);
  const { client, clientClosed } = await connect();
  client.send('x'.repeat(16 * 1024 + 1));
  assert.equal(await clientClosed, 1009);
});

test('clients are removed however they leave', { timeout: 5000 }, async (t) => {
  const store = {
    async getSnapshotAndBallsSince(matchId) {
      if (matchId === 'broken') throw new Error('query failed');
      return matchId === 'demo' ? replayOf([]) : null;
    },
  };
  const { hub, connect } = await startHub(t, { store });
  const leavers = {
    close: (c) => c.client.close(),
    terminate: (c) => c.client.terminate(),
    error: (c) => c.client._socket.write(Buffer.from([0x81, 0x01, 0x41])),
  };
  for (const leave of Object.values(leavers)) {
    const connection = await connect();
    assert.equal(hub.clientCount('demo'), 1);
    leave(connection);
    await connection.serverClosed;
    assert.equal(hub.clientCount('demo'), 0);
  }

  for (const [query, id, code] of [
    ['?matchId=demo&since=-1', 'demo', 1008],
    ['?matchId=missing', 'missing', 1008],
    ['?matchId=broken', 'broken', 1011],
  ]) {
    const { clientClosed } = await connect(query);
    assert.equal(await clientClosed, code);
    assert.equal(hub.clientCount(id), 0);
  }
});

test(
  'close resolves when a client never answers, and can be called twice',
  { timeout: 5000 },
  async (t) => {
    const { hub, connect } = await startHub(t);
    const { client, serverClosed } = await connect();
    client._socket.pause();

    await Promise.all([hub.close(), hub.close()]);
    await serverClosed;
    await hub.close();
    assert.equal(hub.clientCount('demo'), 0);
  },
);
