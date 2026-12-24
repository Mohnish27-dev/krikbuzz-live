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
import { createCommentary } from '../src/commentary-queue.js';
import { checkLine, resultText } from '../src/commentary.js';
import { DEMO_MATCH, createPool, runMigrations, seedDemoMatch } from '../src/db.js';
import { applyDelivery } from '../src/engine.js';
import { COMMENTARY_EXAMPLES, commentaryPrompt } from '../src/prompts.js';
import { createGatewayProvider } from '../src/providers.js';
import { createRelay } from '../src/relay.js';
import { pickWeightedOutcome, startSimulator } from '../src/simulator.js';
import { createPgStore } from '../src/store.js';
import { attachWebSocketHub } from '../src/ws.js';

const LIMIT = { timeout: 40_000 };
const testDbUrl = process.env.TEST_DATABASE_URL;
const redisUrl = process.env.TEST_REDIS_URL;
const needsDb = { ...LIMIT, skip: !testDbUrl && 'Set TEST_DATABASE_URL to run this test' };
const needsRedis = { ...LIMIT, skip: !redisUrl && 'Set TEST_REDIS_URL to run this test' };
const needsBoth = { ...LIMIT, skip: needsDb.skip || needsRedis.skip };

const GOOD_LINE = '{bowler} to {batter}: {result}.';
const single = { kind: 'legal', totalRuns: 1, batterRuns: 1, wicket: false };

// Gives up: a loop that outlives its timed-out test would keep the process running.
async function until(condition, waitMs = 15_000) {
  const deadline = Date.now() + waitMs;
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

async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  return `127.0.0.1:${server.address().port}`;
}

// ---- The rules, without any service ----

// One ball of every kind the simulator can produce: its weights add up to 100.
function simulatorBalls() {
  const outcomes = new Map();
  for (let i = 0; i < 100; i += 1) {
    const outcome = pickWeightedOutcome(() => (i + 0.5) / 100);
    outcomes.set(JSON.stringify(outcome), outcome);
  }
  const match = {
    ...DEMO_MATCH,
    currentGame: 1,
    currentInnings: 1,
    runs: 0,
    wickets: 0,
    legalBalls: 0,
    strikerIndex: 0,
    nonStrikerIndex: 1,
    nextBatterIndex: 2,
    bowlerIndex: 0,
    target: null,
  };
  return [...outcomes.values()].map((outcome) => applyDelivery(match, outcome).ball);
}

test('the result reads correctly for every kind of ball', () => {
  assert.deepEqual(simulatorBalls().map(resultText), [
    'no run',
    '1 run',
    '2 runs',
    '3 runs',
    'FOUR',
    'SIX',
    'OUT, caught',
    'OUT, bowled',
    'a wide',
    'a no-ball',
    'a no-ball and 2 runs',
  ]);
  const extra = (kind, totalRuns, batterRuns = 0) =>
    resultText({ kind, totalRuns, batterRuns, wicket: false });
  assert.equal(extra('wide', 2), 'a wide and 1 run');
  assert.equal(extra('no-ball', 5, 4), 'a no-ball and FOUR');
});

test('the examples in the prompt pass the checks for every ball and are filled in', () => {
  for (const ball of simulatorBalls()) {
    for (const example of COMMENTARY_EXAMPLES) {
      const text = checkLine(example, ball);
      assert.ok(text, `${example} on ${resultText(ball)}`);
      assert.ok(text.includes(ball.batterName) && text.includes(ball.bowlerName));
      assert.ok(text.toLowerCase().includes(resultText(ball).toLowerCase()));
      assert.doesNotMatch(text, /[{}]/);
    }
  }
  const [dot] = simulatorBalls();
  assert.equal(
    checkLine('{result} from {bowler}, watched by {batter}.', dot),
    `No run from ${dot.bowlerName}, watched by ${dot.batterName}.`,
  );
});

test('a claim word is allowed only on a ball it is true of', () => {
  const claims = {
    four: (b) => b.batterRuns === 4,
    six: (b) => b.batterRuns === 6,
    maximum: (b) => b.batterRuns === 6,
    boundary: (b) => b.batterRuns === 4 || b.batterRuns === 6,
    rope: (b) => b.batterRuns === 4 || b.batterRuns === 6,
    out: (b) => b.wicket,
    wicket: (b) => b.wicket,
    gone: (b) => b.wicket,
    departs: (b) => b.wicket,
    caught: (b) => b.dismissalKind === 'caught',
    bowled: (b) => b.dismissalKind === 'bowled',
    lbw: () => false,
    stumped: () => false,
    wide: (b) => b.kind === 'wide',
    'no-ball': (b) => b.kind === 'no-ball',
    extra: (b) => b.kind !== 'legal',
    dot: (b) => b.totalRuns === 0,
    runs: (b) => b.totalRuns > (b.kind === 'legal' ? 0 : 1),
    'gets a run': (b) => b.totalRuns > (b.kind === 'legal' ? 0 : 1),
    'into the stands': (b) => b.batterRuns === 6,
    'to the fence': (b) => b.batterRuns === 4 || b.batterRuns === 6,
    smashed: (b) => b.batterRuns === 4 || b.batterRuns === 6,
    strikes: (b) => b.wicket || b.batterRuns === 4 || b.batterRuns === 6,
    'trudges off': (b) => b.wicket,
    'sends him packing': (b) => b.wicket,
    'has to go': (b) => b.wicket,
    'back to the pavilion': (b) => b.wicket,
    breakthrough: (b) => b.wicket,
    'gets rid of him': (b) => b.wicket,
    'removes him': (b) => b.wicket,
    'holes out': (b) => b.dismissalKind === 'caught',
    'knocks over the woodwork': (b) => b.dismissalKind === 'bowled',
    'sends the bails flying': (b) => b.dismissalKind === 'bowled',
    'traps him leg before': () => false,
  };
  for (const ball of simulatorBalls()) {
    for (const [word, isTrue] of Object.entries(claims)) {
      const line = `{batter} and {bowler}, ${word}! {result}.`;
      assert.equal(Boolean(checkLine(line, ball)), isTrue(ball), `${word} on ${resultText(ball)}`);
    }
  }
});

test('a run-up is not a claim that runs were scored', () => {
  for (const ball of simulatorBalls()) {
    for (const words of ['runs in', 'running in', 'runs up']) {
      assert.ok(checkLine(`{bowler} ${words} to {batter}: {result}.`, ball), words);
    }
  }
  const [dot] = simulatorBalls();
  assert.equal(checkLine('{batter} and {bowler} run hard: {result}.', dot), undefined);
});

test('numbers, names and things we do not store are refused on every ball', () => {
  const refused = [
    'one',
    'twelve',
    'seventeen',
    'fifty',
    'hundred',
    'single',
    'double',
    'duck',
    'brace',
    'hat-trick',
    'half-century',
    'century',
    'again',
    'record',
    'milestone',
    'winning',
    'review',
    'dropped',
    'free hit',
    'cover',
    'point',
    'mid-on',
    'third man',
    'slip',
    'long-on',
    'deep',
    'keeper',
    'driven',
    'yorker',
    'caught behind',
    'not out',
    'run out',
    'survives',
    'on the pads',
    'a big shout',
    'the crowd roars',
    'swings and misses',
    'Virat watches',
    'watched by Dhoni',
    'a personal best',
    'Kohli',
    'sharma',
    'du Plessis',
    'Bumrah',
    'Mumbai',
    'Bengaluru',
    '4',
    '१',
  ];
  for (const ball of simulatorBalls()) {
    for (const word of refused) {
      assert.equal(checkLine(`{batter} and {bowler}, ${word}: {result}.`, ball), undefined, word);
    }
  }
});

test('ordinary good lines are not refused', () => {
  const [dot, one, , , four, six, caught, bowled, wide, noBall] = simulatorBalls();
  for (const [ball, line] of [
    [dot, 'Solid from {batter}, who blocks {bowler} with care: {result}.'],
    [dot, '{bowler} to {batter}… {result}.'],
    [one, '{batter} works {bowler} away and rotates the strike with {result}.'],
    [four, 'What a shot! {batter} cracks {bowler} to the fence for {result}!'],
    [six, '{result}! {batter} launches {bowler} into orbit!'],
    [caught, '{bowler} strikes! {batter} has to walk back: {result}.'],
    [bowled, '{bowler} knocks over the stumps! {batter} is {result}.'],
    [wide, '{bowler} strays and {batter} lets it go: {result}.'],
    [noBall, '{bowler} oversteps against {batter}: {result}.'],
  ]) {
    assert.ok(checkLine(line, ball), line);
  }
});

test('the shape of a line is checked', () => {
  const [ball] = simulatorBalls();
  const ok = (line) => Boolean(checkLine(line, ball));
  const base = '{batter} {bowler} {result}';
  assert.ok(ok(`${base} indeed`));
  assert.ok(ok(`{batter}'s turn: {bowler} - {result}!`));
  // Length, measured before the placeholders are filled.
  const sized = (length) => `${base} ${'a'.repeat(length - base.length - 1)}`;
  assert.ok(ok(sized(160)));
  assert.ok(!ok(sized(161)));
  assert.ok(!ok('{batter}{bowler}'));
  for (const line of [
    'calm stuff from {bowler}: {result}.',
    'calm stuff for {batter}: {result}.',
    'calm stuff, {batter} and {bowler}.',
    `${base} {result}`,
    `${base} {team}`,
    `${base} a brace}`,
    `${base}\nsecond`,
    `**${base}**`,
    `_${base}_`,
    `"${base}"`,
    `'${base}'`,
    `${base} see krik.live`,
    `${base} www`,
    `${base} 👏`,
  ]) {
    assert.ok(!ok(line), line);
  }
  assert.equal(checkLine(undefined, ball), undefined);
  assert.equal(checkLine(42, ball), undefined);
});

test('the model is told the event and no name, team or score', () => {
  for (const ball of simulatorBalls()) {
    const { system, input } = commentaryPrompt(ball);
    assert.deepEqual(Object.keys(JSON.parse(input)).sort(), [
      'batterRuns',
      'dismissalKind',
      'kind',
      'result',
      'runs',
      'wicket',
    ]);
    for (const secret of [ball.batterName, ball.bowlerName, 'Mumbai', 'Bengaluru']) {
      assert.ok(!`${system}${input}`.includes(secret), secret);
    }
  }
});

test('the route refuses a bad since and an unknown match', LIMIT, async (t) => {
  const store = {
    getMatch: async (id) => (id === 'demo' ? { id } : null),
    listCommentary: async (id, since) => [{ seq: since + 1, text: id }],
  };
  const origin = await listen(t, http.createServer(createApp({ store, logger: null })));
  const get = async (path) => {
    const response = await fetch(`http://${origin}/api/matches/${path}`);
    return { status: response.status, body: await response.json() };
  };
  assert.deepEqual((await get('demo/commentary?since=4')).body, {
    commentary: [{ seq: 5, text: 'demo' }],
  });
  assert.equal((await get('demo/commentary?since=-1')).status, 400);
  assert.equal((await get('demo/commentary?since=x')).status, 400);
  assert.equal((await get('nope/commentary')).status, 404);
});

// ---- With PostgreSQL and Redis ----

// A database of its own for each test: the sweep reads every match in it.
async function database(t) {
  const name = `krik_commentary_${randomUUID().replaceAll('-', '')}`;
  const admin = createPool(testDbUrl);
  await admin.query(`CREATE DATABASE ${name}`);
  const url = new URL(testDbUrl);
  url.pathname = `/${name}`;
  const pool = createPool(url.href);
  const running = [];
  // One hook, so that nothing uses the pool after it is closed.
  t.after(async () => {
    for (const stop of running) await stop();
    await pool.end();
    await admin.query(`DROP DATABASE ${name} WITH (FORCE)`);
    await admin.end();
  });
  await runMigrations(pool);
  await seedDemoMatch(pool);
  const store = createPgStore(pool);

  async function bowl(outcome = single) {
    const { ball } = await store.commitNextBall('demo', (match) => applyDelivery(match, outcome));
    return ball;
  }
  async function jobs() {
    const { rows } = await pool.query(
      'SELECT seq, status, attempts, commentary FROM commentary_jobs ORDER BY seq',
    );
    return rows;
  }
  const statuses = async () => (await jobs()).map((job) => job.status);
  return { pool, store, running, bowl, jobs, statuses };
}

// A real AI service whose only provider is a local fake gateway. reply(number) returns
// { line }, { status }, { blocked: true } or null to hang. It can be changed at any time.
async function fakeAi(t, reply = () => ({ line: GOOD_LINE })) {
  const fake = { calls: 0, held: [], reply };
  const server = http.createServer(async (request, response) => {
    request.resume();
    fake.calls += 1;
    const answer = await fake.reply(fake.calls, response);
    if (!answer) return;
    const content = JSON.stringify({ line: answer.line });
    const finish = answer.blocked ? 'content_filter' : 'stop';
    response.writeHead(answer.status ?? 200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ choices: [{ finish_reason: finish, message: { content } }] }));
  });
  const url = `http://${await listen(t, server)}`;
  const provider = createGatewayProvider({ url, apiKey: 'secret-key', model: 'm' });
  // The clock can be moved, to end a provider's cooldown without waiting for it.
  fake.skipped = 0;
  fake.ai = createAi({
    providers: [provider],
    logger: null,
    now: () => Date.now() + fake.skipped,
  });
  return fake;
}

function prefixFor(t) {
  const prefix = `test-${randomUUID()}`;
  t.after(async () => {
    const client = createClient({ url: redisUrl });
    await client.connect();
    for await (const keys of client.scanIterator({ MATCH: `${prefix}:*`, COUNT: 500 })) {
      if (keys.length > 0) await client.del(keys);
    }
    client.destroy();
  });
  return prefix;
}

// An instance that is closed with its test database. Quick timings unless a test sets them.
function start(db, options) {
  const published = [];
  const logger = collectingLogger();
  const commentary = createCommentary({
    store: db.store,
    redisUrl,
    logger,
    publish: (matchId, line) => published.push({ matchId, ...line }),
    sweepMs: 100,
    minAgeMs: 0,
    backoffMs: 50,
    ...options,
  });
  let closed;
  const close = () => (closed ??= commentary.close());
  db.running.push(close);
  return { ...commentary, close, published, logger };
}

// A way to Redis that can be cut and restored.
async function proxy(t) {
  const { hostname, port: redisPort } = new URL(redisUrl);
  const sockets = new Set();
  const server = net.createServer((socket) => {
    const redis = net.connect(Number(redisPort), hostname);
    for (const [one, other] of [
      [socket, redis],
      [redis, socket],
    ]) {
      sockets.add(one);
      one.on('error', () => {});
      one.on('close', () => {
        sockets.delete(one);
        other.destroy();
      });
      one.pipe(other);
    }
  });
  let port = 0;
  async function up() {
    server.listen(port, '127.0.0.1');
    await once(server, 'listening');
    port = server.address().port;
  }
  async function down() {
    for (const socket of sockets) socket.destroy();
    if (server.listening) await new Promise((resolve) => server.close(resolve));
  }
  // Open connections stay open and say nothing more. New ones work.
  function silence() {
    for (const socket of sockets) socket.unpipe();
  }
  await up();
  t.after(down);
  return {
    up,
    down,
    silence,
    count: () => sockets.size,
    url: `redis://:hunter2@127.0.0.1:${port}`,
  };
}

test('one line per ball under duplicate enqueues and two instances', needsBoth, async (t) => {
  const db = await database(t);
  const fake = await fakeAi(t);
  const prefix = prefixFor(t);
  const first = start(db, { ai: fake.ai, prefix });
  const second = start(db, { ai: fake.ai, prefix });
  const balls = [];
  for (let i = 0; i < 5; i += 1) {
    const ball = await db.bowl();
    balls.push(ball);
    for (const instance of [first, second, first]) instance.enqueue('demo', ball.seq);
  }

  const published = () => [...first.published, ...second.published];
  await until(async () => (await db.statuses()).every((status) => status === 'done'));
  await delay(300); // several sweeps and late duplicates
  assert.deepEqual(
    published()
      .map((line) => line.seq)
      .sort(),
    [1, 2, 3, 4, 5],
  );
  assert.equal(fake.calls, 5);
  const { batterName, bowlerName } = balls[0];
  const [stored] = await db.jobs();
  assert.equal(stored.commentary, `${bowlerName} to ${batterName}: 1 run.`);
  assert.equal(published().find((line) => line.seq === 1).text, stored.commentary);
});

test('a ball written twice at once is saved and published once', needsBoth, async (t) => {
  const db = await database(t);
  // Both queues must have asked before either gets an answer.
  const fake = await fakeAi(t, async () => {
    await until(() => fake.calls === 2);
    return { line: GOOD_LINE };
  });
  const ball = await db.bowl();
  // Two prefixes are two queues, so job ids cannot be what prevents the second line.
  const first = start(db, { ai: fake.ai, prefix: prefixFor(t), sweepMs: 60_000 });
  const second = start(db, { ai: fake.ai, prefix: prefixFor(t), sweepMs: 60_000 });
  first.enqueue('demo', ball.seq);
  second.enqueue('demo', ball.seq);
  await until(() => fake.calls === 2);
  await until(() => first.published.length + second.published.length === 1);
  await delay(200);
  assert.equal(first.published.length + second.published.length, 1);
  assert.equal(await db.store.saveCommentary('demo', ball.seq, 'other'), false);
});

test('a match id with any characters gets its line', needsBoth, async (t) => {
  const db = await database(t);
  const fake = await fakeAi(t);
  const matchId = 'ipl:2026 final/ü';
  await seedDemoMatch(db.pool, { ...DEMO_MATCH, id: matchId });
  await db.store.commitNextBall(matchId, (match) => applyDelivery(match, single));
  const instance = start(db, { ai: fake.ai, prefix: prefixFor(t), sweepMs: 60_000 });
  await until(() => instance.published.length === 1);
  assert.equal(instance.published[0].matchId, matchId);
});

test('an AI that hangs does not delay the balls', needsBoth, async (t) => {
  const db = await database(t);
  const fake = await fakeAi(t, () => null);
  const instance = start(db, { ai: fake.ai, prefix: prefixFor(t) });
  const sent = [];
  const simulator = startSimulator({
    store: db.store,
    hub: { publishBall: (matchId, ball) => sent.push({ seq: ball.seq, at: Date.now() }) },
    intervalMs: 50,
    logger: null,
    onTick: ({ seq }) => instance.enqueue('demo', seq),
  });
  db.running.unshift(() => simulator.stop());
  await until(() => sent.length >= 12);
  assert.ok(fake.calls >= 3, 'commentary was being written meanwhile');
  const gaps = sent.slice(1).map((ball, i) => ball.at - sent[i].at);
  assert.ok(Math.max(...gaps) < 1000, `gaps: ${gaps}`);
});

for (const how of ['enqueued', 'swept']) {
  test(`new balls are written before older ${how} ones`, needsBoth, async (t) => {
    const db = await database(t);
    const fake = await fakeAi(t, async () => {
      await new Promise((release) => fake.held.push(release));
      return { line: GOOD_LINE };
    });
    const release = () => fake.held.splice(0).forEach((resolve) => resolve());
    const swept = how === 'swept';
    const instance = start(db, {
      ai: fake.ai,
      prefix: prefixFor(t),
      sweepMs: swept ? 100 : 60_000,
      minAgeMs: swept ? 0 : 60_000,
    });
    // Adding is skipped until the queue's connection is ready.
    await delay(300);
    const bowlAndAdd = async (count) => {
      for (let i = 0; i < count; i += 1) {
        const ball = await db.bowl();
        if (!swept) instance.enqueue('demo', ball.seq);
      }
    };
    await bowlAndAdd(3);
    await until(() => fake.held.length === 3); // every worker slot is now busy
    await bowlAndAdd(6);
    await delay(400);
    release();
    await until(() => fake.held.length === 3);
    release();
    await until(() => instance.published.length === 6);
    const secondBatch = instance.published.slice(3).map((line) => line.seq);
    assert.deepEqual(secondBatch.sort(), [7, 8, 9]);
    fake.reply = () => ({ line: GOOD_LINE });
    release();
  });
}

test('an AI outage changes nothing, and the line comes when it is back', needsBoth, async (t) => {
  const db = await database(t);
  const fake = await fakeAi(t, () => ({ status: 500 }));
  const instance = start(db, { ai: fake.ai, prefix: prefixFor(t) });
  const ball = await db.bowl();
  instance.enqueue('demo', ball.seq);
  await until(() => fake.calls >= 2);
  await delay(600); // the job's retries and more sweeps
  assert.deepEqual(await db.jobs(), [{ seq: 1, status: 'pending', attempts: 0, commentary: null }]);
  assert.equal(instance.published.length, 0);

  fake.reply = () => ({ line: GOOD_LINE });
  fake.skipped = 60_000;
  await until(() => instance.published.length === 1);
  assert.deepEqual(await db.statuses(), ['done']);
});

for (const [name, answer] of [
  ['an answer that fails the checks', { line: '{batter} hits 6 off {bowler}: {result}' }],
  ['a refused answer', { blocked: true }],
]) {
  test(`${name}, five times, fails the ball for good`, needsBoth, async (t) => {
    const db = await database(t);
    const fake = await fakeAi(t, () => answer);
    const instance = start(db, { ai: fake.ai, prefix: prefixFor(t) });
    const ball = await db.bowl();
    instance.enqueue('demo', ball.seq);
    await until(async () => (await db.statuses())[0] === 'failed');
    const calls = fake.calls;
    await delay(400);
    assert.equal(fake.calls, calls, 'a failed ball is not tried again');
    assert.deepEqual(await db.jobs(), [
      { seq: 1, status: 'failed', attempts: 5, commentary: null },
    ]);
    assert.equal(instance.published.length, 0);
  });
}

test('the sweep takes the newest 50 recent pending balls', needsDb, async (t) => {
  const db = await database(t);
  for (let i = 0; i < 55; i += 1) await db.bowl();
  const sweep = (minAgeMs) => db.store.listPendingCommentary(minAgeMs, 50);
  assert.deepEqual(
    (await sweep(0)).map((job) => job.seq),
    Array.from({ length: 50 }, (_, i) => 55 - i),
  );
  assert.deepEqual(await sweep(60_000), [], 'too new to be swept');
});

test('the old backlog is left alone', needsBoth, async (t) => {
  const db = await database(t);
  const fake = await fakeAi(t);
  await db.bowl();
  await db.bowl();
  await db.pool.query("UPDATE commentary_jobs SET created_at = NOW() - INTERVAL '61 minutes'");
  await db.bowl();
  const instance = start(db, { ai: fake.ai, prefix: prefixFor(t) });
  await until(() => instance.published.length === 1);
  await delay(300);
  assert.deepEqual(await db.statuses(), ['pending', 'pending', 'done']);
  assert.equal(fake.calls, 1);
});

test(
  'after a restart, missed balls are written and finished ones are not',
  needsBoth,
  async (t) => {
    const db = await database(t);
    const fake = await fakeAi(t);
    const prefix = prefixFor(t);
    const before = start(db, { ai: fake.ai, prefix });
    await db.bowl();
    await until(() => before.published.length === 1);
    await before.close();
    await db.bowl();
    const after = start(db, { ai: fake.ai, prefix, sweepMs: 60_000 });
    await until(() => after.published.length === 1);
    assert.equal(after.published[0].seq, 2);
    assert.equal(fake.calls, 2);
  },
);

test('a ball bowled while Redis is down is recovered, and logged once', needsBoth, async (t) => {
  const db = await database(t);
  const fake = await fakeAi(t);
  const redis = await proxy(t);
  const instance = start(db, {
    ai: fake.ai,
    prefix: prefixFor(t),
    redisUrl: redis.url,
    sweepMs: 60_000,
  });
  const before = await db.bowl();
  await delay(300);
  instance.enqueue('demo', before.seq);
  await until(() => instance.published.length === 1);

  await redis.down();
  await until(() => instance.logger.lines.error.length === 1);
  const ball = await db.bowl();
  assert.equal(instance.enqueue('demo', ball.seq), undefined);
  await delay(1500); // several failed reconnects
  assert.equal(instance.published.length, 1);

  await redis.up();
  await until(() => instance.published.length === 2);
  await until(() => instance.logger.lines.log.length === 1);
  assert.equal(instance.logger.lines.error.length, 1);
  assert.doesNotMatch(JSON.stringify(instance.logger.lines), /hunter2|127\.0\.0\.1|redis:/);
});

test('jobs are not held in memory for a Redis that is away', needsBoth, async (t) => {
  const db = await database(t);
  const fake = await fakeAi(t);
  const redis = await proxy(t);
  await redis.down();
  // Too young to be swept, so only a job kept in memory could write this ball.
  const instance = start(db, {
    ai: fake.ai,
    prefix: prefixFor(t),
    redisUrl: redis.url,
    minAgeMs: 60_000,
  });
  const ball = await db.bowl();
  instance.enqueue('demo', ball.seq);
  await redis.up();
  await delay(2000); // long enough to reconnect
  assert.equal(fake.calls, 0);
  instance.enqueue('demo', ball.seq);
  await until(() => instance.published.length === 1);
});

test('a database outage in the sweep is logged once', needsRedis, async (t) => {
  let broken = true;
  let sweeps = 0;
  const store = {
    listPendingCommentary: async () => {
      sweeps += 1;
      if (broken) throw Object.assign(new Error('password in here'), { code: '57P01' });
      return [];
    },
    listPendingSummaries: async () => [],
  };
  const logger = collectingLogger();
  const commentary = createCommentary({
    store,
    redisUrl,
    logger,
    prefix: prefixFor(t),
    sweepMs: 20,
  });
  t.after(() => commentary.close());
  await until(() => sweeps >= 4);
  assert.deepEqual(logger.lines.error, ['Commentary cannot use the database (57P01)']);
  broken = false;
  await until(() => logger.lines.log.length === 1);
});

test('a worker whose connections go silent recovers', needsBoth, async (t) => {
  const db = await database(t);
  const fake = await fakeAi(t);
  const link = await proxy(t);
  const options = { ai: fake.ai, redisUrl: link.url, prefix: prefixFor(t), silenceMs: 7000 };
  const instance = start(db, options);
  await db.bowl();
  await until(() => instance.published.length === 1);
  link.silence();
  await db.bowl();
  await until(() => instance.published.length === 2, 30_000);
});

test('closing while Redis comes back leaves no connection open', needsRedis, async (t) => {
  const store = {
    listPendingCommentary: async () => [],
    listPendingSummaries: async () => [],
  };
  const prefix = prefixFor(t);
  // BullMQ may be reconnecting when it is closed, so many are closed at different moments.
  async function closeDuringOutage(_, i) {
    const link = await proxy(t);
    const commentary = createCommentary({ store, redisUrl: link.url, logger: null, prefix });
    await delay(800);
    await link.down();
    await delay(i * 75);
    await commentary.close();
    await link.up();
    await delay(1500);
    return link.count();
  }
  const open = await Promise.all(Array.from({ length: 40 }, closeDuringOutage));
  assert.deepEqual(new Set(open), new Set([0]));
});

test('closing does not wait for a hanging AI call', needsBoth, async (t) => {
  const db = await database(t);
  const fake = await fakeAi(t, () => null);
  const instance = start(db, { ai: fake.ai, prefix: prefixFor(t) });
  await db.bowl();
  await until(() => fake.calls === 1);
  const started = Date.now();
  await instance.close();
  assert.ok(Date.now() - started < 3000);
});

test('closing does not wait for a Redis that is not there', LIMIT, async (t) => {
  // One refuses the connection, the other accepts it and never answers.
  const silent = net.createServer((socket) => socket.on('error', () => {}));
  const sockets = [];
  silent.on('connection', (socket) => sockets.push(socket));
  silent.listen(0, '127.0.0.1');
  await once(silent, 'listening');
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    return new Promise((resolve) => silent.close(resolve));
  });
  for (const url of ['redis://127.0.0.1:1', `redis://127.0.0.1:${silent.address().port}`]) {
    const commentary = createCommentary({
      store: { listPendingCommentary: async () => [], listPendingSummaries: async () => [] },
      redisUrl: url,
      logger: null,
    });
    await delay(300);
    assert.equal(commentary.enqueue('demo', 1), undefined);
    const started = Date.now();
    await commentary.close();
    assert.ok(Date.now() - started < 3000, url);
  }
});

test('the route returns finished lines after since, at most the newest', needsDb, async (t) => {
  const db = await database(t);
  for (let i = 0; i < 4; i += 1) await db.bowl();
  for (const seq of [3, 1, 4]) await db.store.saveCommentary('demo', seq, `line ${seq}`);
  const origin = await listen(t, http.createServer(createApp({ store: db.store, logger: null })));
  const get = async (query) => {
    const response = await fetch(`http://${origin}/api/matches/demo/commentary${query}`);
    return (await response.json()).commentary;
  };
  assert.deepEqual(await get(''), [
    { seq: 1, text: 'line 1' },
    { seq: 3, text: 'line 3' },
    { seq: 4, text: 'line 4' },
  ]);
  assert.deepEqual(await get('?since=3'), [{ seq: 4, text: 'line 4' }]);
  assert.deepEqual(await get('?since=9000000000'), []);

  // 1005 more finished balls, made directly: only the newest 1000 are returned.
  await db.pool.query(
    `INSERT INTO balls (match_id, seq, game_number, innings, over_number, batter_id, batter_name,
       bowler_id, bowler_name, kind, total_runs, batter_runs)
     SELECT 'demo', s, 1, 1, 1, 'a', 'a', 'b', 'b', 'legal', 0, 0 FROM generate_series(5, 1009) s`,
  );
  await db.pool.query(
    `INSERT INTO commentary_jobs (match_id, seq, status, commentary)
     SELECT 'demo', s, 'done', 'x' FROM generate_series(5, 1009) s`,
  );
  const newest = await get('');
  assert.equal(newest.length, 1000);
  assert.equal(newest[0].seq, 10);
  assert.equal(newest.at(-1).seq, 1009);
});

test('a line reaches the fans of both instances, and junk does not', needsRedis, async (t) => {
  const matchId = `test-${randomUUID()}`;
  const instance = async () => {
    const server = http.createServer();
    const hub = attachWebSocketHub(server, {
      store: { getSnapshotAndBallsSince: async () => ({ match: {}, highestSeq: 0, balls: [] }) },
    });
    const logger = collectingLogger();
    const relay = createRelay({ hub, url: redisUrl, logger });
    let socket;
    // Registered before listen's hook: the server cannot close while a fan is connected.
    t.after(async () => {
      socket.terminate();
      await relay.close();
      await hub.close();
    });
    const origin = await listen(t, server);
    socket = new WebSocket(`ws://${origin}/ws?matchId=${matchId}&since=0`);
    const messages = [];
    socket.on('message', (data) => messages.push(JSON.parse(data)));
    await until(() => messages.length === 1);
    return { relay, logger, lines: () => messages.slice(1) };
  };
  const first = await instance();
  const second = await instance();
  const publisher = createClient({ url: redisUrl });
  await publisher.connect();
  t.after(() => publisher.destroy());
  const send = (line) =>
    publisher.publish(
      `krikbuzz:match:${matchId}`,
      JSON.stringify({ from: 'other', type: 'commentary', line }),
    );
  // Until both instances are subscribed. PUBLISH returns the number of subscribers.
  await until(async () => (await publisher.publish(`krikbuzz:match:${matchId}x`, '{}')) >= 2);

  first.relay.publishCommentary(matchId, { seq: 7, text: 'hello' });
  const expected = [{ type: 'commentary', seq: 7, text: 'hello' }];
  await until(() => second.lines().length === 1);
  assert.deepEqual(first.lines(), expected);
  assert.deepEqual(second.lines(), expected);

  await send({ seq: '8', text: 'bad seq' });
  await send({ seq: 8 });
  await send(undefined);
  await until(() => second.logger.lines.warn.filter((w) => w.includes('malformed')).length >= 3);
  assert.equal(second.lines().length, 1);
});
