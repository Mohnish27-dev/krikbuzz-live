import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { createApp } from '../src/app.js';
import { signJwt } from '../src/auth.js';
import { DEMO_MATCH, createPool, runMigrations, seedDemoMatch } from '../src/db.js';
import { createErrorHandler } from '../src/http.js';
import { BUCKETS, bucketFor, openOver, pointsFor, rejectionFor } from '../src/predictions.js';
import { computeNextDelivery } from '../src/simulator.js';
import { createPgStore } from '../src/store.js';

const SECRET = 'test-secret-key-that-is-at-least-32-bytes-long';

test('run totals fall into the three buckets', () => {
  assert.deepEqual([0, 5, 6, 10, 11, 36].map(bucketFor), [
    '0-5',
    '0-5',
    '6-10',
    '6-10',
    '11+',
    '11+',
  ]);
});

test('points are 10 for the exact bucket, 3 for a neighbour and 0 for two apart', () => {
  const table = [0, 6, 11].map((runs) => BUCKETS.map((bucket) => pointsFor(bucket, runs)));
  assert.deepEqual(table, [
    [10, 3, 0],
    [3, 10, 3],
    [0, 3, 10],
  ]);
});

test('only the next over is open', () => {
  const open = (currentInnings, legalBalls, started) =>
    openOver({ currentInnings, legalBalls, oversPerInnings: 2 }, started);
  // Start of an innings, then mid-over.
  assert.deepEqual(open(1, 0, false), { innings: 1, over: 1 });
  assert.deepEqual(open(2, 0, false), { innings: 2, over: 1 });
  assert.deepEqual(open(1, 3, true), { innings: 1, over: 2 });
  // Only a wide so far, then between overs.
  assert.deepEqual(open(1, 0, true), { innings: 1, over: 2 });
  assert.deepEqual(open(1, 6, false), { innings: 1, over: 2 });
  // Last over of each innings.
  assert.deepEqual(open(1, 6, true), { innings: 2, over: 1 });
  assert.deepEqual(open(1, 11, true), { innings: 2, over: 1 });
  assert.equal(open(2, 6, true), null);
  assert.equal(open(2, 11, true), null);
});

test('a request is rejected by where it stands against the open over', () => {
  const open = { innings: 1, over: 2 };
  assert.equal(rejectionFor({ innings: 1, over: 2 }, open), null);
  assert.equal(rejectionFor({ innings: 1, over: 1 }, open), 'started');
  assert.equal(rejectionFor({ innings: 2, over: 1 }, open), 'not-open');
  assert.equal(rejectionFor({ innings: 1, over: 2 }, { innings: 2, over: 1 }), 'started');
  assert.equal(rejectionFor({ innings: 1, over: 1 }, null), 'closed');
});

async function serve(t, store) {
  const server = createApp({ store, jwtSecret: SECRET, logger: null }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

const tokenFor = (userId, role = 'fan') => signJwt({ sub: String(userId), role }, SECRET);

async function predict(baseUrl, matchId, token, body) {
  const response = await fetch(`${baseUrl}/api/matches/${matchId}/predictions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(token && { Authorization: `Bearer ${token}` }),
    },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

const FIRST_OVER = { innings: 1, over: 1, bucket: '6-10' };

test('prediction requests are authenticated, validated and mapped to status codes', async (t) => {
  let outcome;
  const received = [];
  const baseUrl = await serve(t, {
    getMatch: async (id) => (id === 'demo' ? { id, oversPerInnings: 2 } : null),
    createPrediction: async (input) => {
      received.push(input);
      return outcome;
    },
  });
  const token = tokenFor(7);

  assert.equal((await predict(baseUrl, 'demo', null, FIRST_OVER)).status, 401);
  assert.equal((await predict(baseUrl, 'demo', 'not-a-token', FIRST_OVER)).status, 401);
  assert.equal((await predict(baseUrl, 'missing', token, FIRST_OVER)).status, 404);

  for (const [field, value] of [
    ['innings', 3],
    ['innings', '1'],
    ['over', 0],
    ['over', 3],
    ['over', 1.5],
    ['over', '1'],
    ['bucket', '11'],
    ['bucket', undefined],
  ]) {
    const invalid = await predict(baseUrl, 'demo', token, { ...FIRST_OVER, [field]: value });
    assert.equal(invalid.status, 400, `${field}=${value}`);
    assert.deepEqual(Object.keys(invalid.body.details), [field]);
  }
  assert.equal((await predict(baseUrl, 'demo', token, [])).status, 400);
  assert.equal(received.length, 0);

  outcome = { prediction: { matchId: 'demo' } };
  for (const role of ['fan', 'admin']) {
    const accepted = await predict(baseUrl, 'demo', tokenFor(7, role), { ...FIRST_OVER, game: 99 });
    assert.equal(accepted.status, 201);
    assert.deepEqual(accepted.body, outcome);
  }
  assert.deepEqual(received[0], { ...FIRST_OVER, userId: '7', matchId: 'demo' });

  const messages = new Set();
  for (const rejected of ['duplicate', 'started', 'not-open', 'closed']) {
    outcome = { rejected };
    const conflict = await predict(baseUrl, 'demo', token, FIRST_OVER);
    assert.equal(conflict.status, 409);
    messages.add(conflict.body.error);
  }
  assert.equal(messages.size, 4);
  outcome = { rejected: 'no-user' };
  assert.equal((await predict(baseUrl, 'demo', token, FIRST_OVER)).status, 401);
});

test('a match id with a NUL byte is not found on every match route', async (t) => {
  // Any store call would fail the request with 500, as PostgreSQL does for a NUL byte.
  const baseUrl = await serve(t, {});
  const headers = { Authorization: `Bearer ${tokenFor(1, 'admin')}` };
  for (const [method, path] of [
    ['GET', ''],
    ['GET', '/scorecard'],
    ['GET', '/balls'],
    ['POST', '/predictions'],
    ['POST', '/simulate'],
  ]) {
    const response = await fetch(`${baseUrl}/api/matches/a%00b${path}`, { method, headers });
    assert.equal(response.status, 404, `${method} ${path}`);
    assert.deepEqual(await response.json(), { error: 'Match not found' });
  }
});

test('a request the libraries refuse keeps its 4xx status and a generic message', async (t) => {
  const baseUrl = await serve(t, {});
  const post = (path, headers) =>
    fetch(`${baseUrl}${path}`, { method: 'POST', headers, body: '{}' });
  const json = { 'Content-Type': 'application/json' };

  for (const [response, status, error] of [
    [await post('/api/matches/%E0%A4%A/predictions', json), 400, 'Bad Request'],
    [
      await post('/api/auth/login', { 'Content-Type': 'application/json; charset=klingon' }),
      415,
      'Unsupported Media Type',
    ],
    [
      await post('/api/auth/login', { ...json, 'Content-Encoding': 'compress' }),
      415,
      'Unsupported Media Type',
    ],
  ]) {
    assert.equal(response.status, status);
    assert.deepEqual(await response.json(), { error });
  }
});

test('a library message with a 5xx status is never sent to the client', () => {
  const sent = {};
  const response = {
    status(code) {
      sent.status = code;
      return this;
    },
    json(body) {
      sent.body = body;
    },
  };
  const error = Object.assign(new Error('secret detail'), { status: 503 });
  createErrorHandler(null)(error, {}, response);
  assert.deepEqual(sent, { status: 500, body: { error: 'Internal server error' } });
});

test('a failed prediction query is rolled back and its connection released', async () => {
  const failure = new Error('connection lost');
  const queries = [];
  let released = 0;
  const store = createPgStore({
    async connect() {
      return {
        async query(sql) {
          queries.push(sql);
          if (sql.startsWith('SELECT')) throw failure;
          return { rows: [], rowCount: 0 };
        },
        release: () => released++,
      };
    },
  });
  await assert.rejects(store.createPrediction({ userId: '1', ...FIRST_OVER }), failure);
  assert.equal(queries.at(-1), 'ROLLBACK');
  assert.equal(released, 1);
});

const liveDbUrl = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
const skip = !liveDbUrl && 'Set TEST_DATABASE_URL or DATABASE_URL to run live Postgres test';

let matchCount = 0;

// A private match and fans, all deleted when the test ends.
async function liveMatch(t, { fans = 1, ...overrides } = {}) {
  const pool = createPool(liveDbUrl);
  const store = createPgStore(pool);
  const matchId = `predict-${process.pid}-${Date.now()}-${++matchCount}`;
  const userIds = [];
  t.after(async () => {
    await pool.query('DELETE FROM matches WHERE id = $1', [matchId]);
    await pool.query('DELETE FROM users WHERE id = ANY($1)', [userIds]);
    await pool.end();
  });
  await runMigrations(pool);
  await seedDemoMatch(pool, { ...DEMO_MATCH, id: matchId, ...overrides });
  for (let i = 0; i < fans; i++) {
    const email = `${matchId}-${i}@example.com`;
    userIds.push((await store.createUser({ email, passwordHash: 'unused', name: 'Fan' })).id);
  }

  const predictAs = (fan, innings, over, bucket = '0-5', using = store) =>
    using.createPrediction({ userId: userIds[fan], matchId, innings, over, bucket });
  const delivery =
    (totalRuns, { kind = 'legal', wicket = false } = {}) =>
    (match) =>
      computeNextDelivery(match, {
        pickOutcome: () => ({
          kind,
          totalRuns,
          batterRuns: kind === 'legal' ? totalRuns : 0,
          wicket,
        }),
      });
  const bowl = async (...runs) => {
    for (const totalRuns of runs) await store.commitNextBall(matchId, delivery(totalRuns));
  };
  // Every prediction of this match, in over then fan order.
  const rows = async () => {
    const result = await pool.query(
      `SELECT user_id, game_number, innings, over_number, status, points, scored_at
       FROM predictions WHERE match_id = $1 ORDER BY game_number, innings, over_number, user_id`,
      [matchId],
    );
    return result.rows;
  };
  const results = async () =>
    (await rows()).map((row) => [row.innings, row.over_number, row.status, row.points]);
  return { pool, store, matchId, userIds, predictAs, delivery, bowl, rows, results };
}

test(
  'PostgreSQL: one fan sending 20 identical requests gets one prediction',
  { skip },
  async (t) => {
    const { store, matchId, userIds, rows } = await liveMatch(t);
    const baseUrl = await serve(t, store);
    const token = tokenFor(userIds[0]);

    const responses = await Promise.all(
      Array.from({ length: 20 }, () => predict(baseUrl, matchId, token, FIRST_OVER)),
    );
    const statuses = responses.map((r) => r.status).sort();
    assert.deepEqual(statuses, [201, ...Array(19).fill(409)]);
    const { prediction } = responses.find((r) => r.status === 201).body;
    assert.deepEqual(prediction, {
      ...FIRST_OVER,
      matchId,
      game: 1,
      status: 'pending',
      points: null,
      createdAt: new Date(prediction.createdAt).toISOString(),
    });

    const second = await predict(baseUrl, matchId, token, { ...FIRST_OVER, bucket: '11+' });
    assert.equal(second.status, 409);
    assert.equal(second.body.error, 'You have already predicted this over');
    assert.equal((await rows()).length, 1);
  },
);

test('PostgreSQL: many fans predict at once and are all scored', { skip }, async (t) => {
  const fans = 30;
  const { predictAs, bowl, results } = await liveMatch(t, { fans });
  const outcomes = await Promise.all(
    Array.from({ length: fans }, (_, fan) => predictAs(fan, 1, 1, BUCKETS[fan % 3])),
  );
  assert.ok(outcomes.every((outcome) => outcome.prediction));
  await bowl(0, 0, 0, 0, 0, 0);
  const points = (await results()).map((row) => row[3]);
  assert.deepEqual(
    [10, 3, 0].map((value) => points.filter((p) => p === value).length),
    [10, 10, 10],
  );
});

test('PostgreSQL: a deleted user with a valid token gets 401', { skip }, async (t) => {
  const { pool, store, matchId, userIds, rows } = await liveMatch(t);
  const baseUrl = await serve(t, store);
  await pool.query('DELETE FROM users WHERE id = $1', [userIds[0]]);
  const response = await predict(baseUrl, matchId, tokenFor(userIds[0]), FIRST_OVER);
  assert.equal(response.status, 401);
  assert.deepEqual(await rows(), []);
});

test('PostgreSQL: a wide starts the over', { skip }, async (t) => {
  const { store, matchId, predictAs, delivery } = await liveMatch(t);
  await store.commitNextBall(matchId, delivery(1, { kind: 'wide' }));
  assert.deepEqual(await predictAs(0, 1, 1), { rejected: 'started' });
  assert.equal((await predictAs(0, 1, 2)).prediction.over, 2);
});

test('PostgreSQL: an over is scored once, with its extras', { skip }, async (t) => {
  const { pool, store, matchId, userIds, predictAs, delivery, bowl, rows, results } =
    await liveMatch(t, { fans: 4 });
  for (const [fan, bucket] of ['11+', '6-10', '0-5', '11+'].entries()) {
    await predictAs(fan, 1, 1, bucket);
  }
  // Already settled rows must be left alone.
  await pool.query(
    `UPDATE predictions SET status = 'scored', points = 0, scored_at = NOW()
     WHERE match_id = $1 AND user_id = $2`,
    [matchId, userIds[3]],
  );
  // 11 runs with the wide, 10 without it.
  await store.commitNextBall(matchId, delivery(1, { kind: 'wide' }));
  await predictAs(0, 1, 2);
  await bowl(2, 2, 2, 2, 2);
  assert.ok((await results()).slice(0, 3).every((row) => row[2] === 'pending'));
  await bowl(0);

  const settled = await rows();
  assert.deepEqual(await results(), [
    [1, 1, 'scored', 10],
    [1, 1, 'scored', 3],
    [1, 1, 'scored', 0],
    [1, 1, 'scored', 0],
    [1, 2, 'pending', null],
  ]);
  await bowl(0);
  assert.deepEqual(await rows(), settled);
});

test('PostgreSQL: an early innings end voids this and later overs', { skip }, async (t) => {
  const { store, matchId, predictAs, delivery, bowl, results } = await liveMatch(t, {
    fans: 2,
    maxWickets: 1,
  });
  await predictAs(0, 1, 1);
  await bowl(1);
  await predictAs(1, 1, 2);
  await store.commitNextBall(matchId, delivery(0, { wicket: true }));
  assert.deepEqual(await results(), [
    [1, 1, 'void', null],
    [1, 2, 'void', null],
  ]);
});

test(
  'PostgreSQL: the next innings survives, and a finished chase voids the rest',
  { skip },
  async (t) => {
    const { predictAs, bowl, rows, results } = await liveMatch(t, { fans: 2 });
    await bowl(0, 0, 0, 0, 0, 0, 0);
    await predictAs(0, 2, 1);
    await bowl(0, 0, 0, 0, 0);
    // Innings 1 has ended: the prediction for innings 2 is still waiting.
    assert.deepEqual(await results(), [[2, 1, 'pending', null]]);
    await bowl(0);
    await predictAs(1, 2, 2);
    // The target is 1, reached on the sixth legal ball.
    await bowl(0, 0, 0, 0, 1);
    assert.deepEqual(await results(), [
      [2, 1, 'scored', 10],
      [2, 2, 'void', null],
    ]);
    // The new game reopens the same innings and over for the same fan.
    assert.equal((await predictAs(0, 1, 1)).prediction.game, 2);
    assert.equal((await rows()).at(-1).game_number, 2);
  },
);

test('PostgreSQL: a rolled-back scoring ball leaves predictions pending', { skip }, async (t) => {
  const { store, matchId, predictAs, delivery, bowl, results } = await liveMatch(t);
  await predictAs(0, 1, 1);
  await bowl(0, 0, 0, 0, 0);
  const before = await store.getMatch(matchId);
  await assert.rejects(
    store.commitNextBall(matchId, (match) => {
      const transition = delivery(0)(match);
      // Fails the match update, which runs after the predictions are settled.
      transition.nextMatch.runs = -1;
      return transition;
    }),
    { code: '23514' },
  );
  assert.deepEqual(await store.getMatch(matchId), before);
  assert.deepEqual(await results(), [[1, 1, 'pending', null]]);
  await bowl(0);
  assert.deepEqual(await results(), [[1, 1, 'scored', 10]]);
});

// A store whose transaction stops after the first statement containing `marker`.
function pausingStore(pool, marker) {
  const paused = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const store = createPgStore({
    async connect() {
      const client = await pool.connect();
      return {
        async query(sql, params) {
          const response = await client.query(sql, params);
          if (sql.includes(marker)) {
            paused.resolve(client.processID);
            await resume.promise;
          }
          return response;
        },
        release: () => client.release(),
      };
    },
  });
  return { store, paused: paused.promise, resume: resume.resolve };
}

// 'blocked' once PostgreSQL shows `work` waiting on the paused transaction.
async function blockedOrDone(pool, blockerPid, work) {
  let done = false;
  work.finally(() => (done = true)).catch(() => {});
  while (!done) {
    const { rowCount } = await pool.query(
      'SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))',
      [blockerPid],
    );
    if (rowCount > 0) return 'blocked';
    await delay(5);
  }
  return 'done';
}

test('PostgreSQL: a prediction arriving during the first ball is refused', { skip }, async (t) => {
  const { pool, matchId, predictAs, delivery, rows } = await liveMatch(t);
  const ball = pausingStore(pool, 'INSERT INTO balls');
  const commit = ball.store.commitNextBall(matchId, delivery(0));
  const pid = await ball.paused;
  const request = predictAs(0, 1, 1);
  try {
    assert.equal(await blockedOrDone(pool, pid, request), 'blocked');
  } finally {
    ball.resume();
    await Promise.allSettled([commit, request]);
  }
  assert.deepEqual(await request, { rejected: 'started' });
  assert.deepEqual(await rows(), []);
});

test(
  'PostgreSQL: the first ball waits for a prediction already in progress',
  { skip },
  async (t) => {
    const { pool, store, matchId, predictAs, delivery, rows } = await liveMatch(t);
    // Paused after it has decided the over has not started, before it inserts.
    const fan = pausingStore(pool, 'SELECT 1 FROM balls');
    const request = predictAs(0, 1, 1, '0-5', fan.store);
    const pid = await fan.paused;
    const commit = store.commitNextBall(matchId, delivery(0));
    try {
      assert.equal(await blockedOrDone(pool, pid, commit), 'blocked');
    } finally {
      fan.resume();
      await Promise.allSettled([commit, request]);
    }
    assert.ok((await request).prediction);
    assert.equal((await commit).ball.seq, 1);
    assert.equal((await rows()).length, 1);
  },
);

test('PostgreSQL: extras after the fifth legal ball do not end the over', { skip }, async (t) => {
  const { store, matchId, predictAs, delivery, bowl, results } = await liveMatch(t);
  await predictAs(0, 1, 1, '11+');
  await bowl(2, 2, 2, 2, 2);
  await store.commitNextBall(matchId, delivery(1, { kind: 'wide' }));
  await store.commitNextBall(matchId, delivery(1, { kind: 'no-ball' }));
  assert.deepEqual(await results(), [[1, 1, 'pending', null]]);
  // 12 runs with the two extras, 10 without them.
  await bowl(0);
  assert.deepEqual(await results(), [[1, 1, 'scored', 10]]);
});

test('PostgreSQL: an over is totalled within its innings and game', { skip }, async (t) => {
  const { predictAs, bowl, rows } = await liveMatch(t, { oversPerInnings: 1 });
  await bowl(2, 2, 2, 2, 2, 2);
  await predictAs(0, 2, 1, '0-5');
  await bowl(0, 0, 0, 0, 0, 0);
  await predictAs(0, 1, 1, '0-5');
  await bowl(0, 0, 0, 0, 0, 0);
  // Both overs had no runs, although game 1 innings 1 had 12.
  assert.deepEqual(
    (await rows()).map((row) => [row.game_number, row.innings, row.status, row.points]),
    [
      [1, 2, 'scored', 10],
      [2, 1, 'scored', 10],
    ],
  );
});

test('PostgreSQL: innings 2 over 1 is open at the innings break', { skip }, async (t) => {
  const { predictAs, bowl } = await liveMatch(t);
  await bowl(0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0);
  assert.equal((await predictAs(0, 2, 1)).prediction?.innings, 2);
});

// Creates and drops a database, so it only ever runs on a server meant for tests.
const testDbUrl = process.env.TEST_DATABASE_URL;
const skipScratch = !testDbUrl && 'Set TEST_DATABASE_URL to run the scratch database test';
test(
  'PostgreSQL: parallel migrations of an empty database all succeed',
  { skip: skipScratch },
  async (t) => {
    const admin = createPool(testDbUrl);
    const name = `predict_migrate_${process.pid}_${Date.now()}`;
    const url = new URL(testDbUrl);
    url.pathname = name;
    const pool = createPool(url.href);
    t.after(async () => {
      await pool.end();
      await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await admin.end();
    });
    await admin.query(`CREATE DATABASE ${name}`);

    const runs = await Promise.allSettled(Array.from({ length: 5 }, () => runMigrations(pool)));
    assert.deepEqual(
      runs.filter((run) => run.status === 'rejected').map((run) => run.reason.message),
      [],
    );
  },
);
