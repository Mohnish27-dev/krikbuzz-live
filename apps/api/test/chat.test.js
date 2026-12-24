import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { createClient } from 'redis';
import { WebSocket } from 'ws';
import { createAi } from '../src/ai.js';
import { createApp } from '../src/app.js';
import { signJwt } from '../src/auth.js';
import { cleanText, createModerator, hasBannedWord } from '../src/chat.js';
import { DEMO_MATCH, createPool, runMigrations, seedDemoMatch } from '../src/db.js';
import { createLimiter } from '../src/limiter.js';
import { createGatewayProvider } from '../src/providers.js';
import { createRelay } from '../src/relay.js';
import { createPgStore } from '../src/store.js';
import { attachWebSocketHub } from '../src/ws.js';

const SECRET = 'test-secret-key-that-is-at-least-32-bytes-long';
const LIMIT = { timeout: 30_000 };
const testDbUrl = process.env.TEST_DATABASE_URL;
const redisUrl = process.env.TEST_REDIS_URL;
const needsDb = { ...LIMIT, skip: !testDbUrl && 'Set TEST_DATABASE_URL to run this test' };
const needsRedis = { ...LIMIT, skip: !redisUrl && 'Set TEST_REDIS_URL to run this test' };
const needsBoth = { ...LIMIT, skip: needsDb.skip || needsRedis.skip };

// Gives up: a loop that outlives its timed-out test would keep the process running.
async function until(condition) {
  const deadline = Date.now() + 8000;
  while (!(await condition())) {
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
    error: (...parts) => lines.error.push(parts.join(' ')),
  };
}

const tokenFor = (userId) => signJwt({ sub: String(userId), role: 'fan' }, SECRET);

async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections?.(); // a TCP proxy has none
    return new Promise((resolve) => server.close(resolve));
  });
  return `http://127.0.0.1:${server.address().port}`;
}

async function post(baseUrl, matchId, userId, text) {
  const response = await fetch(`${baseUrl}/api/matches/${matchId}/chat`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(userId && { Authorization: `Bearer ${tokenFor(userId)}` }),
    },
    body: JSON.stringify({ text }),
  });
  return { status: response.status, headers: response.headers, body: await response.json() };
}

async function history(baseUrl, matchId) {
  const response = await fetch(`${baseUrl}/api/matches/${matchId}/chat`);
  return { status: response.status, headers: response.headers, body: await response.json() };
}

// An AI service that passes everything and counts what it was asked.
function passingAi() {
  const requests = [];
  return {
    requests,
    generate: async (request) => {
      requests.push(request);
      return { value: false };
    },
  };
}

// A real AI service whose only providers are local fake gateways. reply(message) returns
// { status, body } or null to hang.
async function fakeProvider(t, reply) {
  const asked = [];
  const server = http.createServer(async (request, response) => {
    let text = '';
    for await (const chunk of request) text += chunk;
    const { message } = JSON.parse(JSON.parse(text).messages[1].content);
    asked.push(message);
    const answer = reply(message);
    if (!answer) return;
    response.writeHead(answer.status, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify(answer.body));
  });
  const url = await listen(t, server);
  return { asked, provider: createGatewayProvider({ url, apiKey: 'k', model: 'm' }) };
}

const completion = (content, finishReason = 'stop') => ({
  status: 200,
  body: { choices: [{ finish_reason: finishReason, message: { content } }] },
});
const abusive = (value) => completion(JSON.stringify({ abusive: value }));

// A store in memory with one match, for what does not depend on the database.
function memoryStore() {
  const messages = [];
  const counts = new Map();
  return {
    messages,
    getMatch: async (id) => (id === 'demo' ? { id } : null),
    allowChatMessage: async (userId) => {
      counts.set(userId, (counts.get(userId) ?? 0) + 1);
      return { allowed: counts.get(userId) <= 5, retryAfterMs: 200 };
    },
    addChatMessage: async (input) => {
      const message = { id: messages.length + 1, ...input };
      messages.push(message);
      return message;
    },
    listChatMessages: async () => messages,
  };
}

function serve(t, options) {
  const app = createApp({ jwtSecret: SECRET, logger: null, ...options });
  return listen(t, http.createServer(app));
}

test('text is cleaned without losing emoji or Indian scripts', () => {
  assert.equal(cleanText('  what \n\t a\u00a0 shot  '), 'what a shot');
  assert.equal(cleanText('a\u0000b\u0007c\u0085d'), 'abcd');
  assert.equal(cleanText('\u202eevil\u202c \u2066x\u2069 ze\u200bro\ufeff'), 'evil x zero');
  const family = '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}';
  assert.equal(cleanText(family), family);
  assert.equal(cleanText('क्\u200Cष'), 'क्\u200Cष');
  assert.equal(cleanText('e\u0301'), '\u00e9');
  assert.equal(cleanText('lone \ud800 half'), 'lone \ufffd half');
  assert.equal(cleanText('<b>&'), '<b>&');
  assert.equal(cleanText('a\u00adb\u200ec\u200fd\u2060e\u115ff\u1160g\u3164h\u2800i'), 'abcdefghi');
});

test('stacked accents are cut to four, and real words keep theirs', () => {
  const acute = '\u0301';
  // The first accent composes with the letter, so four more marks may follow.
  assert.equal(cleanText(`a${acute.repeat(40)}b`), `\u00e1${acute.repeat(4)}b`);
  const joined = cleanText(`x${`${acute}\u200d`.repeat(40)}`);
  assert.equal(joined.match(/\p{M}/gu).length, 4);
  const real = [
    'क्रिकेट',
    'हिंदी में बोलिए',
    'दुःख',
    'हूँ',
    'क्\u200dष',
    'விளையாட்டு',
    'ஸ்ரீ',
    'நன்றி',
    '❤\ufe0f\u200d🔥',
    '1\ufe0f\u20e3',
    '👍🏽',
    '🏳\ufe0f\u200d🌈',
  ];
  assert.deepEqual(real.map(cleanText), real);
});

test('unmistakable abuse is found however it is spelled', () => {
  const found = [
    'you bastard',
    'FUCK!',
    'fuuuuck this',
    'f.u.c.k',
    'what the f u c k',
    'b-i-t-c-h',
    'a$$hole',
    'b1tch',
    'sh... b!tch',
    'fúck',
    'fu\u200bck',
    'ＦＵＣＫ',
    'saala chutiya',
    'M@darch0d',
    'तू चूतिया है',
    'भोसड़ीके',
    'रंडी',
    'he fucks up',
    'fuckers',
    'you bastards',
    'sluts',
    'whores',
    'motherfucking umpire',
  ];
  assert.deepEqual(
    found.filter((text) => !hasBannedWord(text)),
    [],
  );
});

test('ordinary cricket talk is not taken for abuse', () => {
  const clean = [
    'Scunthorpe are chasing',
    'Dickson and Cook open',
    'an assassin with the ball',
    'pass it',
    'class act',
    'out for a duck',
    'What a shot!',
    'he was killed by that bouncer',
    'as good as it gets',
    '455 for 5 at 4.5 overs',
    'D R S - n o t out',
    'क्या शॉट है',
    'Randi opens the bowling',
  ];
  assert.deepEqual(clean.filter(hasBannedWord), []);
});

test('the moderator asks the AI only about text the word list passes', LIMIT, async () => {
  const ai = passingAi();
  const isAbusive = createModerator(ai);
  assert.equal(await isAbusive('you bastard'), true);
  assert.equal(ai.requests.length, 0);
  assert.equal(await isAbusive('nice over'), false);
  const [{ feature, timeoutMs, deadlineMs, prompt }] = ai.requests;
  assert.deepEqual([feature, timeoutMs, deadlineMs], ['moderation', 2500, 8000]);
  assert.deepEqual(JSON.parse(prompt.input), { message: 'nice over' });
});

test('the AI verdict decides the answer, and unchecked text is never stored', LIMIT, async (t) => {
  const { provider } = await fakeProvider(t, (message) => {
    if (message === 'down') return { status: 500, body: {} };
    if (message === 'refused') return completion('', 'content_filter');
    return abusive(message === 'rude');
  });
  const store = memoryStore();
  const ai = createAi({ providers: [provider], logger: null });
  const baseUrl = await serve(t, { store, ai });

  assert.equal((await post(baseUrl, 'demo', 1, 'fine')).status, 201);
  assert.equal((await post(baseUrl, 'demo', 1, 'rude')).status, 422);
  assert.equal((await post(baseUrl, 'demo', 1, 'refused')).status, 422);
  const down = await post(baseUrl, 'demo', 1, 'down');
  assert.equal(down.status, 503);
  assert.equal(down.body.error, 'Chat is unavailable for a moment. Try again shortly.');
  assert.deepEqual(
    store.messages.map(({ text }) => text),
    ['fine'],
  );
});

test('without an AI provider only listed abuse gets an answer', LIMIT, async (t) => {
  const store = memoryStore();
  const baseUrl = await serve(t, { store });
  assert.equal((await post(baseUrl, 'demo', 1, 'nice over')).status, 503);
  assert.equal((await post(baseUrl, 'demo', 1, 'you bastard')).status, 422);
  assert.deepEqual(store.messages, []);
});

test('a hanging primary still leaves time for the fallback', LIMIT, async (t) => {
  const primary = await fakeProvider(t, () => null);
  const fallback = await fakeProvider(t, () => abusive(false));
  const providers = [primary.provider, { ...fallback.provider, name: 'second' }];
  const isAbusive = createModerator(createAi({ providers, logger: null }));
  assert.equal(await isAbusive('nice over'), false);
  assert.equal(primary.asked.length, 2);
  assert.equal(fallback.asked.length, 1);
});

test('the checks run in the order of the contract', LIMIT, async (t) => {
  const store = memoryStore();
  const ai = passingAi();
  const baseUrl = await serve(t, { store, ai });

  assert.equal((await post(baseUrl, 'missing', null, '')).status, 401);
  assert.equal((await post(baseUrl, 'missing', 1, '')).status, 404);
  const invalid = [
    undefined,
    7,
    ['a'],
    '',
    '\u200d\u200c',
    ' \u200b ',
    'x'.repeat(241),
    ' '.repeat(1000) + 'x',
  ];
  for (const text of invalid) {
    assert.equal((await post(baseUrl, 'demo', 1, text)).status, 400, JSON.stringify(text));
  }
  // 240 emoji are 480 UTF-16 units but 240 characters.
  assert.equal((await post(baseUrl, 'demo', 1, '🏏'.repeat(240))).status, 201);
  assert.equal((await post(baseUrl, 'demo', 1, ' '.repeat(999) + 'x')).status, 201);
  for (let n = 0; n < 3; n += 1) await post(baseUrl, 'demo', 1, 'you bastard');
  // Invalid text was not counted, abuse was: this is the sixth counted message.
  const sixth = await post(baseUrl, 'demo', 1, 'you bastard');
  assert.equal(sixth.status, 429);
  assert.equal(sixth.headers.get('retry-after'), '1');
  assert.equal((await post(baseUrl, 'demo', 2, 'you bastard')).status, 422);
});

test('a broadcast that fails after storing still answers 201', LIMIT, async (t) => {
  const logger = collectingLogger();
  const getHub = () => ({
    publishChat: () => {
      throw new Error('socket gone');
    },
  });
  const baseUrl = await serve(t, { store: memoryStore(), ai: passingAi(), getHub, logger });
  assert.equal((await post(baseUrl, 'demo', 1, 'hello')).status, 201);
  assert.match(logger.lines.error[0], /socket gone/);
});

// Opens a socket for one match and keeps the chat messages it receives.
async function watch(t, wsUrl, matchId) {
  const socket = new WebSocket(`${wsUrl}/ws?matchId=${matchId}&since=0`);
  t.after(() => socket.terminate());
  const chat = [];
  const all = [];
  socket.on('message', (data) => {
    const event = JSON.parse(data);
    all.push(event);
    if (event.type === 'chat') chat.push(event);
  });
  await once(socket, 'open');
  return { socket, chat, all };
}

async function startHub(t, getSnapshotAndBallsSince, options) {
  const server = http.createServer();
  const hub = attachWebSocketHub(server, { store: { getSnapshotAndBallsSince }, ...options });
  // Before listen's hook: the server cannot close while the hub holds sockets.
  t.after(() => hub.close());
  const url = await listen(t, server);
  return { hub, wsUrl: url.replace('http', 'ws') };
}

test('chat reaches only its match, also while a client is replaying', LIMIT, async (t) => {
  // Never answers, so every client stays in its replay.
  const { hub, wsUrl } = await startHub(t, () => new Promise(() => {}));
  const a = await watch(t, wsUrl, 'a');
  const b = await watch(t, wsUrl, 'b');
  await until(() => hub.clientCount('a') === 1 && hub.clientCount('b') === 1);

  hub.publishChat('a', { id: 1 });
  hub.publishChat('b', { id: 2 });
  await until(() => a.chat.length === 1 && b.chat.length === 1);
  assert.deepEqual(a.chat, [{ type: 'chat', message: { id: 1 } }]);
  assert.deepEqual(b.chat, [{ type: 'chat', message: { id: 2 } }]);
});

test('chat is not queued for a client that is too far behind', LIMIT, async (t) => {
  const snapshot = async () => ({ match: {}, highestSeq: 0, balls: [] });
  // Every queue, even an empty one, is over this limit.
  const { hub, wsUrl } = await startHub(t, snapshot, { maxBufferedBytes: -1 });
  const fan = await watch(t, wsUrl, 'a');
  await until(() => fan.all.length === 1);

  hub.publishChat('a', { id: 1 });
  const closed = once(fan.socket, 'close');
  await hub.close();
  await closed;
  assert.deepEqual(fan.chat, []);
});

// A scratch match and fans in the real database, removed afterwards.
async function database(t) {
  const pool = createPool(testDbUrl);
  const matches = [];
  const users = [];
  t.after(async () => {
    await pool.query('DELETE FROM matches WHERE id = ANY($1)', [matches]);
    await pool.query('DELETE FROM users WHERE id = ANY($1)', [users]);
    await pool.end();
  });
  await runMigrations(pool);
  const store = createPgStore(pool);
  return {
    pool,
    store,
    async match() {
      const id = `chat-${randomUUID()}`;
      await seedDemoMatch(pool, { ...DEMO_MATCH, id });
      matches.push(id);
      return id;
    },
    async fan(name = 'Fan') {
      const email = `${randomUUID()}@example.com`;
      const user = await store.createUser({ email, passwordHash: 'x', name });
      users.push(user.id);
      return user.id;
    },
  };
}

// Moves a fan's counted messages into the past, which is quicker than waiting.
const agePg = (pool, userId, ms) =>
  pool.query(
    `UPDATE chat_limits SET recent =
       ARRAY(SELECT t - $2 * INTERVAL '1 millisecond' FROM unnest(recent) t)
     WHERE user_id = $1`,
    [userId, ms],
  );

test('the PostgreSQL limit rolls, and a refusal does not lengthen it', needsDb, async (t) => {
  const db = await database(t);
  const user = await db.fan();
  const other = await db.fan();
  const allow = async (id) => (await db.store.allowChatMessage(id)).allowed;

  assert.equal(await allow(user), true);
  await agePg(db.pool, user, 6000);
  for (let n = 2; n <= 5; n += 1) assert.equal(await allow(user), true, `message ${n}`);

  // The oldest is 6 s old, so about 4 s are left, however often the fan tries.
  for (let n = 0; n < 3; n += 1) {
    const { allowed, retryAfterMs } = await db.store.allowChatMessage(user);
    assert.equal(allowed, false);
    assert.ok(retryAfterMs > 3000 && retryAfterMs <= 4000, `${retryAfterMs}`);
  }
  assert.equal(await allow(other), true);

  // Only the first message leaves the window.
  await agePg(db.pool, user, 4000);
  assert.equal(await allow(user), true);
  assert.equal(await allow(user), false);
  const { rows } = await db.pool.query(
    'SELECT cardinality(recent) AS kept FROM chat_limits WHERE user_id = $1',
    [user],
  );
  assert.equal(rows[0].kept, 5);
});

// A client for looking at, and changing, what the limiter keeps in Redis.
async function redisAdmin(t) {
  const client = createClient({ url: redisUrl });
  client.on('error', () => {});
  await client.connect();
  t.after(() => client.destroy());
  return client;
}

// A limiter whose fallback only counts its calls.
function startLimiter(t, url) {
  const fallbacks = [];
  const logger = collectingLogger();
  const fallback = async (userId) => {
    fallbacks.push(userId);
    return { allowed: true, retryAfterMs: 0 };
  };
  const limiter = createLimiter({ url, fallback, logger });
  t.after(() => limiter.close());
  return { limiter, fallbacks, logger };
}

// The connection is not ready at once; until then the fallback answers.
async function redisReady({ limiter, fallbacks }) {
  await until(async () => {
    const before = fallbacks.length;
    await limiter.allow(`ready-${randomUUID()}`);
    return fallbacks.length === before;
  });
}

test('the Redis limit rolls, and a refusal does not lengthen it', needsRedis, async (t) => {
  const redis = await redisAdmin(t);
  const started = startLimiter(t, redisUrl);
  const { limiter, fallbacks } = started;
  await redisReady(started);
  const user = randomUUID();
  const key = `krikbuzz:chat:${user}`;
  const readyFallbacks = fallbacks.length;
  const age = async (ms) => {
    for (const { value, score } of await redis.zRangeWithScores(key, 0, -1)) {
      await redis.zAdd(key, { value, score: score - ms });
    }
  };

  assert.equal((await limiter.allow(user)).allowed, true);
  await age(6000);
  for (let n = 2; n <= 5; n += 1) assert.equal((await limiter.allow(user)).allowed, true);
  for (let n = 0; n < 3; n += 1) {
    const { allowed, retryAfterMs } = await limiter.allow(user);
    assert.equal(allowed, false);
    assert.ok(retryAfterMs > 3000 && retryAfterMs <= 4000, `${retryAfterMs}`);
  }
  assert.equal((await limiter.allow(randomUUID())).allowed, true);
  const ttl = await redis.pTTL(key);
  assert.ok(ttl > 0 && ttl <= 10_000, `${ttl}`);

  await age(4000);
  assert.equal((await limiter.allow(user)).allowed, true);
  assert.equal((await limiter.allow(user)).allowed, false);
  assert.equal(await redis.zCard(key), 5);
  assert.equal(fallbacks.length, readyFallbacks);
});

async function twentyAtOnce(baseUrl, matchId, userId) {
  const sent = Array.from({ length: 20 }, (_, n) => post(baseUrl, matchId, userId, `no ${n}`));
  const statuses = (await Promise.all(sent)).map(({ status }) => status);
  return [201, 429].map((status) => statuses.filter((s) => s === status).length);
}

test('twenty posts at once let five through, counted in PostgreSQL', needsDb, async (t) => {
  const db = await database(t);
  const [matchId, user] = [await db.match(), await db.fan()];
  const baseUrl = await serve(t, { store: db.store, ai: passingAi() });
  assert.deepEqual(await twentyAtOnce(baseUrl, matchId, user), [5, 15]);
  assert.equal((await db.store.listChatMessages(matchId)).length, 5);
});

test('twenty posts at once let five through, counted in Redis', needsBoth, async (t) => {
  const db = await database(t);
  const [matchId, user] = [await db.match(), await db.fan()];
  const redis = await redisAdmin(t);
  const started = startLimiter(t, redisUrl);
  await redisReady(started);
  await redis.del(`krikbuzz:chat:${user}`);
  const baseUrl = await serve(t, { store: db.store, ai: passingAi(), limiter: started.limiter });
  assert.deepEqual(await twentyAtOnce(baseUrl, matchId, user), [5, 15]);
  assert.equal(await redis.zCard(`krikbuzz:chat:${user}`), 5);
});

// A TCP proxy to the real Redis that can be cut, or made to stop answering.
async function redisProxy(t) {
  const { hostname, port } = new URL(redisUrl);
  const sockets = new Set();
  const state = { mode: 'ok', refused: 0 };
  const server = net.createServer((socket) => {
    if (state.mode === 'cut') {
      state.refused += 1;
      return socket.destroy();
    }
    const upstream = net.connect(Number(port || 6379), hostname);
    for (const [from, to] of [
      [socket, upstream],
      [upstream, socket],
    ]) {
      sockets.add(from);
      from.on('error', () => {});
      from.on('close', () => to.destroy());
      from.on('data', (chunk) => {
        if (state.mode !== 'mute' || from === socket) to.write(chunk);
      });
    }
  });
  const cut = () => {
    state.mode = 'cut';
    for (const socket of sockets) socket.destroy();
  };
  t.after(cut);
  const url = (await listen(t, server)).replace('http', 'redis');
  return { url, state, cut };
}

test('a cut Redis hands the limit to the fallback, and takes it back', needsRedis, async (t) => {
  const proxy = await redisProxy(t);
  const started = startLimiter(t, proxy.url);
  const { limiter, fallbacks, logger } = started;
  await redisReady(started);

  proxy.cut();
  // A second attempt starts only after the first has failed: two errors in one outage.
  await until(() => proxy.state.refused >= 2);
  const before = fallbacks.length;
  assert.deepEqual(await limiter.allow('cut'), { allowed: true, retryAfterMs: 0 });
  await limiter.allow('cut');
  assert.equal(fallbacks.length, before + 2);

  proxy.state.mode = 'ok';
  await redisReady(started);
  assert.equal(logger.lines.error.length, 1);
  assert.deepEqual(logger.lines.log, ['Redis chat limit restored']);
});

test('a Redis that does not answer in time is not waited for', needsRedis, async (t) => {
  const proxy = await redisProxy(t);
  const started = startLimiter(t, proxy.url);
  await redisReady(started);
  const before = started.fallbacks.length;

  proxy.state.mode = 'mute';
  const sentAt = Date.now();
  await started.limiter.allow('slow');
  const waited = Date.now() - sentAt;
  assert.ok(waited >= 450 && waited < 1500, `${waited} ms`);
  assert.equal(started.fallbacks.length, before + 1);
  assert.match(started.logger.lines.error[0], /\(no answer\)/);
});

test('messages are stored, broadcast and listed per match', needsDb, async (t) => {
  const db = await database(t);
  const [first, second] = [await db.match(), await db.match()];
  const user = await db.fan('Asha');
  const server = http.createServer();
  const hub = attachWebSocketHub(server, { store: db.store });
  server.on(
    'request',
    createApp({
      store: db.store,
      ai: passingAi(),
      getHub: () => hub,
      jwtSecret: SECRET,
      logger: null,
    }),
  );
  t.after(() => hub.close());
  const baseUrl = await listen(t, server);
  const wsUrl = baseUrl.replace('http', 'ws');
  const here = await watch(t, wsUrl, first);
  const there = await watch(t, wsUrl, second);
  await until(() => here.all.length === 1 && there.all.length === 1);

  const sent = await post(baseUrl, first, user, ' <img src=x> ');
  assert.equal(sent.status, 201);
  const { id, createdAt, ...rest } = sent.body.message;
  assert.deepEqual(rest, { matchId: first, userId: user, name: 'Asha', text: '<img src=x>' });
  assert.equal(typeof id, 'number');
  assert.ok(Date.parse(createdAt));
  await until(() => here.chat.length === 1);
  assert.deepEqual(here.chat[0], { type: 'chat', message: sent.body.message });

  const listed = await history(baseUrl, first);
  assert.equal(listed.headers.get('cache-control'), 'no-store');
  assert.deepEqual(listed.body, { messages: [sent.body.message] });
  assert.deepEqual((await history(baseUrl, second)).body, { messages: [] });
  assert.equal((await history(baseUrl, 'missing')).status, 404);
  // The other match's first chat event is its own, so nothing leaked to it before.
  await post(baseUrl, second, user, 'over here');
  await until(() => there.chat.length === 1);
  assert.equal(there.chat[0].message.matchId, second);
});

test('history is the last 50 messages, oldest first', needsDb, async (t) => {
  const db = await database(t);
  const [matchId, userId] = [await db.match(), await db.fan()];
  for (let n = 1; n <= 52; n += 1) {
    await db.store.addChatMessage({ matchId, userId, text: `no ${n}` });
  }
  const texts = (await db.store.listChatMessages(matchId)).map(({ text }) => text);
  assert.deepEqual(
    texts,
    Array.from({ length: 50 }, (_, n) => `no ${n + 3}`),
  );
});

test('nothing is stored for refused or unchecked messages', needsDb, async (t) => {
  const db = await database(t);
  const [matchId, user] = [await db.match(), await db.fan()];
  const baseUrl = await serve(t, { store: db.store });
  assert.equal((await post(baseUrl, matchId, user, 'you bastard')).status, 422);
  assert.equal((await post(baseUrl, matchId, user, 'nice over')).status, 503);
  assert.deepEqual(await db.store.listChatMessages(matchId), []);
});

test('a deleted account is answered with 401', needsDb, async (t) => {
  const db = await database(t);
  const matchId = await db.match();
  const gone = '999999999999';
  const baseUrl = await serve(t, { store: db.store, ai: passingAi() });
  const answer = await post(baseUrl, matchId, gone, 'hello');
  assert.equal(answer.status, 401);
  assert.equal(answer.body.error, 'This account no longer exists');
  assert.equal(await db.store.addChatMessage({ matchId, userId: gone, text: 'hello' }), null);

  // With Redis counting, the account is found missing only when storing.
  const limiter = { allow: async () => ({ allowed: true }) };
  const other = await serve(t, { store: db.store, ai: passingAi(), limiter });
  assert.equal((await post(other, matchId, gone, 'hello')).status, 401);
});

test('chat crosses the relay, and only well-formed events', needsRedis, async (t) => {
  const redis = await redisAdmin(t);
  const matchId = `chat-${randomUUID()}`;
  const start = () => {
    const chat = [];
    const logger = collectingLogger();
    const hub = { publishChat: (id, message) => chat.push({ id, message }) };
    const relay = createRelay({ hub, url: redisUrl, logger });
    t.after(() => relay.close());
    return { relay, chat, logger };
  };
  const one = start();
  const two = start();
  const message = { id: 1, matchId, userId: '7', name: 'Asha', text: 'hi', createdAt: 'now' };

  // Publishing works once both are connected and subscribed.
  await until(async () => {
    one.relay.publishChat(matchId, message);
    await delay(20);
    return two.chat.length > 0;
  });
  assert.deepEqual(two.chat[0], { id: matchId, message });
  // Our own hub got every message once: Redis's echo is ignored.
  const sent = one.chat.length;
  assert.ok(sent > 0);

  const bad = [
    undefined,
    { ...message, matchId: 'other' },
    { ...message, id: '1' },
    { ...message, userId: 7 },
    { ...message, name: null },
    { ...message, text: {} },
    { ...message, createdAt: 1 },
  ];
  const publish = (payload) =>
    redis.publish(
      `krikbuzz:match:${matchId}`,
      JSON.stringify({ from: 'x', type: 'chat', message: payload }),
    );
  for (const payload of bad) await publish(payload);
  await publish({ ...message, id: 2 });
  await until(() => two.chat.at(-1).message.id === 2);
  assert.equal(two.logger.lines.warn.length, bad.length);
  assert.ok(two.chat.slice(0, -1).every((event) => event.message.id === 1));
  assert.equal(one.chat.filter((event) => event.message.id === 1).length, sent);
});
