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

// Answers each read with the next response, and records the seq it was asked from.
function scriptedStore(...responses) {
  const reads = [];
  return {
    reads,
    async getSnapshotAndBallsSince(matchId, since) {
      reads.push(since);
      // Running out means an unexpected read, so a retry loop fails instead of spinning.
      if (responses.length === 0) throw new Error('unexpected read');
      return responses.shift();
    },
  };
}
const rowsUpTo = (highestSeq, ...seqs) => ({
  match,
  highestSeq,
  balls: seqs.map((seq) => ({ seq })),
});
const snapshotsOf = (messages) => messages.filter((m) => m.type === 'snapshot').length;

test(
  'a gap is filled from storage in order, ahead of newer balls',
  { timeout: 5000 },
  async (t) => {
    const read = Promise.withResolvers();
    const store = scriptedStore(rowsUpTo(0), read.promise);
    const { hub, connect } = await startHub(t, { store });
    const { client, messages } = await connect();
    await until(() => messages.length === 1);

    for (const seq of [1, 3, 4, 3, 5]) hub.publishBall('demo', { seq });
    read.resolve(rowsUpTo(3, 2, 3));
    await until(() => seqsOf(messages).includes(5) || client.readyState !== WebSocket.OPEN);
    hub.publishBall('demo', { seq: 6 });
    await until(() => seqsOf(messages).includes(6) || client.readyState !== WebSocket.OPEN);

    assert.deepEqual(seqsOf(messages), [1, 2, 3, 4, 5, 6]);
    assert.equal(snapshotsOf(messages), 1);
    assert.deepEqual(store.reads, [0, 1]);
  },
);

test('contiguous, duplicate and older balls do not read storage', { timeout: 5000 }, async (t) => {
  const store = scriptedStore(rowsUpTo(0));
  const { hub, connect } = await startHub(t, { store });
  const { messages } = await connect();
  await until(() => messages.length === 1);

  for (const seq of [1, 2, 2, 1, 3]) hub.publishBall('demo', { seq });
  await until(() => seqsOf(messages).includes(3));

  assert.deepEqual(seqsOf(messages), [1, 2, 3]);
  assert.deepEqual(store.reads, [0]);
});

test('a failed gap read closes only that client with 1011', { timeout: 5000 }, async (t) => {
  const store = scriptedStore(rowsUpTo(0), rowsUpTo(2));
  const { hub, connect } = await startHub(t, { store });
  const behind = await connect();
  await until(() => behind.messages.length === 1);
  const current = await connect('?matchId=demo&since=2');
  await until(() => current.messages.length === 1);

  // A gap for the first client only. The store has no response left, so its read throws.
  hub.publishBall('demo', { seq: 3 });

  assert.equal(await behind.clientClosed, 1011);
  assert.equal(hub.clientCount('demo'), 1);
  hub.publishBall('demo', { seq: 4 });
  await until(() => seqsOf(current.messages).includes(4));
  assert.deepEqual(seqsOf(current.messages), [3, 4]);
});

test(
  'a ball missing from storage is skipped without a retry loop',
  { timeout: 5000 },
  async (t) => {
    const store = scriptedStore(rowsUpTo(0), rowsUpTo(2));
    const { hub, connect } = await startHub(t, { store });
    const { client, messages } = await connect();
    await until(() => messages.length === 1);

    hub.publishBall('demo', { seq: 1 });
    hub.publishBall('demo', { seq: 3 });
    hub.publishBall('demo', { seq: 4 });
    await until(() => seqsOf(messages).includes(4) || client.readyState !== WebSocket.OPEN);

    assert.deepEqual(seqsOf(messages), [1, 3, 4]);
    assert.deepEqual(store.reads, [0, 1]);
  },
);

test('a gap among balls buffered during a read is read again', { timeout: 5000 }, async (t) => {
  const read = Promise.withResolvers();
  const store = scriptedStore(read.promise, rowsUpTo(3, 2, 3));
  const { hub, connect } = await startHub(t, { store });
  const { client, messages } = await connect();

  // Ball 2 is committed after the read and never published; only ball 3 is.
  hub.publishBall('demo', { seq: 3 });
  read.resolve(rowsUpTo(1, 1));
  await until(() => seqsOf(messages).includes(3) || client.readyState !== WebSocket.OPEN);

  assert.deepEqual(seqsOf(messages), [1, 2, 3]);
  assert.equal(snapshotsOf(messages), 1);
  assert.deepEqual(store.reads, [0, 1]);
});

test(
  'a client that leaves or overflows during gap recovery is removed',
  { timeout: 5000 },
  async (t) => {
    const read = Promise.withResolvers();
    const store = scriptedStore(rowsUpTo(0), rowsUpTo(0), read.promise, read.promise);
    const { hub, connect } = await startHub(t, { store, maxBufferedEvents: 3 });
    const leaver = await connect();
    await until(() => leaver.messages.length === 1);
    const stayer = await connect();
    await until(() => stayer.messages.length === 1);

    hub.publishBall('demo', { seq: 2 });
    leaver.client.close();
    await leaver.serverClosed;
    assert.equal(hub.clientCount('demo'), 1);
    for (const seq of [3, 4, 5]) hub.publishBall('demo', { seq });
    assert.equal(hub.clientCount('demo'), 0);
    read.resolve(rowsUpTo(5, 1, 2, 3, 4, 5));

    assert.equal(await stayer.clientClosed, 1013);
    assert.deepEqual(seqsOf(stayer.messages), []);
  },
);

test(
  'a client ahead of the server receives nothing until the sequence passes it',
  { timeout: 5000 },
  async (t) => {
    const store = scriptedStore(rowsUpTo(2));
    const { hub, connect } = await startHub(t, { store });
    const { messages } = await connect('?matchId=demo&since=5');
    await until(() => messages.length === 1);

    for (const seq of [3, 4, 5, 6]) hub.publishBall('demo', { seq });
    await until(() => seqsOf(messages).includes(6));

    assert.deepEqual(seqsOf(messages), [6]);
    assert.deepEqual(store.reads, [5]);
  },
);

test('storage behind the published balls is read only once', { timeout: 5000 }, async (t) => {
  const store = scriptedStore(rowsUpTo(1, 1), rowsUpTo(1));
  const { hub, connect } = await startHub(t, { store });
  const { client, messages } = await connect();
  await until(() => seqsOf(messages).includes(1));

  hub.publishBall('demo', { seq: 3 });
  hub.publishBall('demo', { seq: 4 });
  await until(() => seqsOf(messages).includes(4) || client.readyState !== WebSocket.OPEN);
  hub.publishBall('demo', { seq: 5 });
  await until(() => seqsOf(messages).includes(5) || client.readyState !== WebSocket.OPEN);

  assert.deepEqual(seqsOf(messages), [1, 3, 4, 5]);
  assert.deepEqual(store.reads, [0, 1]);
});

test('an old buffered ball does not cause another read', { timeout: 5000 }, async (t) => {
  const read = Promise.withResolvers();
  const store = scriptedStore(read.promise);
  const { hub, connect } = await startHub(t, { store });
  const { client, messages } = await connect('?matchId=demo&since=5');

  hub.publishBall('demo', { seq: 3 });
  hub.publishBall('demo', { seq: 6 });
  read.resolve(rowsUpTo(2));
  await until(() => seqsOf(messages).includes(6) || client.readyState !== WebSocket.OPEN);

  assert.deepEqual(seqsOf(messages), [6]);
  assert.deepEqual(store.reads, [5]);
});

const boardAt = (asOf) => ({
  game: 1,
  asOf,
  players: 1,
  entries: [{ rank: 1, userId: '1', name: 'Fan', points: asOf, predictions: 1 }],
  lastGame: null,
});
const boardsOf = (messages) => messages.filter((m) => m.type === 'leaderboard').map((m) => m.asOf);
const orderOf = (messages) =>
  messages.map((m) => (m.type === 'leaderboard' ? `board ${m.asOf}` : `${m.type} ${m.seq}`));

const oneRead = { timeout: 5000 };
test('a board is read once for all clients and is not sent on connect', oneRead, async (t) => {
  let reads = 0;
  const store = {
    ...storeOf([]),
    async getLeaderboard() {
      reads += 1;
      return { ...boardAt(0), me: { userId: '1' }, seq: 9 };
    },
  };
  const { hub, connect } = await startHub(t, { store });
  await hub.publishLeaderboard('demo');
  assert.equal(reads, 0);

  const first = await connect();
  const second = await connect();
  await until(() => first.messages.length === 1 && second.messages.length === 1);
  const stringify = t.mock.method(JSON, 'stringify');
  await hub.publishLeaderboard('demo');
  assert.equal(stringify.mock.callCount(), 1);
  stringify.mock.restore();
  assert.equal(reads, 1);
  await until(() => first.messages.length === 2 && second.messages.length === 2);
  // Exactly these fields: no `me` and no `seq`.
  assert.deepEqual(first.messages[1], { type: 'leaderboard', ...boardAt(0) });
  assert.deepEqual(second.messages[1], first.messages[1]);

  const late = await connect();
  hub.publishBall('demo', { seq: 1 });
  await until(() => seqsOf(late.messages).includes(1));
  assert.deepEqual(orderOf(late.messages), ['snapshot 0', 'ball 1']);
});

test('a board one ball ahead waits for that ball', { timeout: 5000 }, async (t) => {
  const store = { ...storeOf([]), getLeaderboard: async () => boardAt(2) };
  const { hub, connect } = await startHub(t, { store });
  const { messages } = await connect();
  await until(() => messages.length === 1);

  hub.publishBall('demo', { seq: 1 });
  // Ball 2 is committed, so the read sees it, but it is not published yet.
  await hub.publishLeaderboard('demo');
  hub.publishBall('demo', { seq: 2 });
  hub.publishBall('demo', { seq: 3 });
  await until(() => seqsOf(messages).includes(3));
  assert.deepEqual(orderOf(messages), ['snapshot 0', 'ball 1', 'ball 2', 'board 2', 'ball 3']);
});

test('a board as old as the last one is not sent again', { timeout: 5000 }, async (t) => {
  const store = { ...storeOf([]), getLeaderboard: async () => boardAt(0) };
  const { hub, connect } = await startHub(t, { store });
  const { messages } = await connect();
  await until(() => messages.length === 1);

  await hub.publishLeaderboard('demo');
  await hub.publishLeaderboard('demo');
  hub.publishBall('demo', { seq: 1 });
  await until(() => seqsOf(messages).includes(1));
  assert.deepEqual(orderOf(messages), ['snapshot 0', 'board 0', 'ball 1']);
});

test('an older board read that finishes late is not sent', { timeout: 5000 }, async (t) => {
  const reads = [Promise.withResolvers(), Promise.withResolvers()];
  let next = 0;
  const store = { ...storeOf([]), getLeaderboard: () => reads[next++].promise };
  const { hub, connect } = await startHub(t, { store });
  const { messages } = await connect();
  await until(() => messages.length === 1);
  hub.publishBall('demo', { seq: 1 });
  const older = hub.publishLeaderboard('demo');
  hub.publishBall('demo', { seq: 2 });
  const newer = hub.publishLeaderboard('demo');

  reads[1].resolve(boardAt(2));
  await newer;
  reads[0].resolve(boardAt(1));
  await older;
  hub.publishBall('demo', { seq: 3 });
  await until(() => seqsOf(messages).includes(3));
  assert.deepEqual(boardsOf(messages), [2]);
});

const buffering = { timeout: 5000 };
test('a buffering client gets only the newest board, after its balls', buffering, async (t) => {
  const read = Promise.withResolvers();
  let asOf = 0;
  const store = {
    getSnapshotAndBallsSince: () => read.promise,
    getLeaderboard: async () => boardAt((asOf += 1)),
  };
  const { hub, connect } = await startHub(t, { store });
  const { messages } = await connect();

  for (const seq of [1, 2]) {
    hub.publishBall('demo', { seq });
    await hub.publishLeaderboard('demo');
  }
  hub.publishBall('demo', { seq: 3 });
  read.resolve(replayOf([]));
  await until(() => seqsOf(messages).includes(3));
  hub.publishBall('demo', { seq: 4 });
  await until(() => seqsOf(messages).includes(4));
  assert.deepEqual(orderOf(messages), [
    'snapshot 0',
    'ball 1',
    'ball 2',
    'ball 3',
    'board 2',
    'ball 4',
  ]);
});

test('a board waits for a client that is still buffering', { timeout: 5000 }, async (t) => {
  const read = Promise.withResolvers();
  const store = {
    getSnapshotAndBallsSince: () => read.promise,
    getLeaderboard: async () => boardAt(3),
  };
  const { hub, connect } = await startHub(t, { store });
  // Reconnecting with every ball the board includes, so only buffering holds it back.
  const { messages } = await connect('?matchId=demo&since=5');

  await hub.publishLeaderboard('demo');
  read.resolve(replayOf([]));
  await until(() => messages.length === 2);
  assert.deepEqual(orderOf(messages), ['snapshot 0', 'board 3']);
});

test('a client over the send limit is not sent the board', { timeout: 20000 }, async (t) => {
  let asOf = 0;
  const store = { ...storeOf([]), getLeaderboard: async () => boardAt(asOf) };
  const { hub, connect } = await startHub(t, { store, maxBufferedBytes: 64 * 1024 });
  const { client, socket, messages } = await connect();
  await until(() => messages.length === 1);
  client._socket.pause();

  // Loopback kernel buffers absorb several MB before anything queues in Node.
  const pad = 'x'.repeat(256 * 1024);
  while (socket.bufferedAmount <= 64 * 1024 && asOf < 400) {
    hub.publishBall('demo', { seq: (asOf += 1), pad });
    await delay(5);
  }
  assert.ok(socket.bufferedAmount > 64 * 1024);
  await hub.publishLeaderboard('demo');

  client._socket.resume();
  await until(() => seqsOf(messages).includes(asOf) && socket.bufferedAmount === 0);
  hub.publishBall('demo', { seq: asOf + 1 });
  await until(() => seqsOf(messages).includes(asOf + 1));
  assert.deepEqual(boardsOf(messages), []);
});

test('a failed board read is logged and never rejects', { timeout: 5000 }, async (t) => {
  const failure = new Error('read failed');
  const logged = [];
  const store = { ...storeOf([]), getLeaderboard: () => Promise.reject(failure) };
  const { hub, connect } = await startHub(t, {
    store,
    logger: { error: (...args) => logged.push(args) },
  });
  const { client, messages } = await connect();
  await until(() => messages.length === 1);

  await hub.publishLeaderboard('demo');
  assert.equal(logged.length, 1);
  assert.equal(logged[0][1], failure);
  assert.equal(client.readyState, WebSocket.OPEN);
});
