// Phase 3.3 acceptance evals: prediction engine. Written from the roadmap checklist and the
// owner's rules. They need a real PostgreSQL, because locking is what they check. Only
// TEST_DATABASE_URL is used, never DATABASE_URL, so they cannot touch real data by accident.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { DEMO_MATCH, createPool, runMigrations, seedDemoMatch } from '../src/db.js';
import { applyDelivery } from '../src/engine.js';
import { startSimulator } from '../src/simulator.js';
import { createPgStore } from '../src/store.js';
import { startServer } from './support.js';

const url = process.env.TEST_DATABASE_URL;
const options = { skip: url ? false : 'Set TEST_DATABASE_URL', timeout: 60_000 };

const run = (runs) => ({ kind: 'legal', totalRuns: runs, batterRuns: runs, wicket: false });
const wide = { kind: 'wide', totalRuns: 1, batterRuns: 0, wicket: false };
const out = { kind: 'legal', totalRuns: 0, batterRuns: 0, wicket: true, dismissalKind: 'bowled' };

let counter = 0;

// A match of its own, a server, and a simulator that only bowls when told to.
async function setup(t, { overs = 2, maxWickets = 10 } = {}) {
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
  const { origin } = await startServer(t, { store });

  let outcome;
  function startBowling() {
    simulator = startSimulator({
      store,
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

  async function signUp(count) {
    const users = await Promise.all(
      Array.from({ length: count }, async (_, i) => {
        const email = `${id}-${(counter += 1)}@example.test`;
        const { body } = await post('auth/signup', { email, password: 'password', name: `F${i}` });
        return body;
      }),
    );
    return users.map(({ token, user }) => ({
      id: user.id,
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

  return { id, pool, store, post, signUp, stored, bowl, restart };
}

// Runs `action` just before the first statement that starts with `prefix`. It can wait, to
// keep the ball's transaction open, or throw, as if the database had failed there.
function before(client, prefix, action) {
  return {
    query: async (sql, values) => {
      if (sql.startsWith(prefix)) await action();
      return client.query(sql, values);
    },
  };
}

// --- Correctness ---

test('correctness: 10 for the bucket, 3 for either neighbour, 0 otherwise', options, async (t) => {
  const { signUp, bowl, stored } = await setup(t, { overs: 4 });
  const [low, middle, high] = await signUp(3);
  // Runs at each edge of the buckets, and the points for 0-5, 6-10 and 11+.
  const table = [
    [
      [1, 1, 1, 1, 1, 0],
      [10, 3, 0],
    ], // 5
    [
      [1, 1, 1, 1, 1, 1],
      [3, 10, 3],
    ], // 6
    [
      [4, 4, 2, 0, 0, 0],
      [3, 10, 3],
    ], // 10
    [
      [4, 4, 3, 0, 0, 0],
      [0, 3, 10],
    ], // 11
  ];
  for (const [index, [runs, expected]] of table.entries()) {
    const over = index + 1;
    const created = await low.predict(1, over, '0-5');
    assert.equal(created.status, 201);
    assert.equal(created.body.prediction.status, 'pending');
    assert.equal((await middle.predict(1, over, '6-10')).status, 201);
    assert.equal((await high.predict(1, over, '11+')).status, 201);
    await bowl(...runs.map(run));
    const rows = await stored(`AND over_number = ${over}`);
    const points = [low, middle, high].map((fan) => rows.find((r) => r.fan === fan.id).points);
    assert.deepEqual(points, expected, `over ${over}`);
  }
});

test('correctness: only the next over is open, all the way through a game', options, async (t) => {
  const { signUp, bowl } = await setup(t, { overs: 2 });
  const fans = await signUp(9);
  const next = () => fans.pop();
  const status = async (innings, over) => (await next().predict(innings, over)).status;
  const zeros = Array(5).fill(run(0));

  assert.equal(await status(1, 2), 409); // Too early.
  assert.equal(await status(1, 1), 201);
  await bowl(wide); // Starts the over without a legal ball.
  assert.equal(await status(1, 1), 409);
  assert.equal(await status(1, 2), 201);
  await bowl(run(1), ...zeros);
  assert.equal(await status(1, 2), 201); // Between overs: still not started.
  await bowl(run(1));
  assert.equal(await status(2, 1), 201); // Last over of innings 1 opens innings 2.
  await bowl(...zeros);
  assert.equal(await status(2, 1), 201); // Innings break.
  await bowl(...zeros, run(0), run(0)); // Innings 2 over 2, the last over, has started.

  // Closed whatever the over, then open again for the new game.
  const fan = next();
  for (const [innings, over] of [
    [1, 1],
    [1, 2],
    [2, 1],
    [2, 2],
  ]) {
    assert.equal((await fan.predict(innings, over)).status, 409);
  }
  const last = await bowl(...zeros);
  assert.equal(last.match.currentGame, 2);
  const reopened = await fan.predict(1, 1);
  assert.equal(reopened.status, 201);
  assert.equal(reopened.body.prediction.game, 2);
});

test('correctness: extras count, and only six legal balls complete an over', options, async (t) => {
  const { signUp, bowl, stored } = await setup(t);
  const [fan] = await signUp(1);
  await fan.predict(1, 1, '6-10');
  await bowl(wide, run(1), run(1), run(1), run(0), run(0), wide, wide);
  assert.equal((await stored())[0].status, 'pending');
  await bowl(run(0)); // 3 off the bat and 3 wides make 6.
  const [row] = await stored();
  assert.deepEqual([row.status, row.points], ['scored', 10]);
});

test('correctness: bad requests get clear 4xx answers and store nothing', options, async (t) => {
  const { id, post, signUp, stored } = await setup(t);
  const [fan] = await signUp(1);
  const good = { innings: 1, over: 1, bucket: '0-5' };
  const bad = [
    {},
    { ...good, innings: 3 },
    { ...good, innings: '1' },
    { ...good, over: 0 },
    { ...good, over: 3 },
    { ...good, over: 1.5 },
    { ...good, bucket: '0–5' },
    { ...good, bucket: '11' },
    { ...good, bucket: null },
  ];
  for (const body of bad) {
    const response = await post(`matches/${id}/predictions`, body, fan.token);
    assert.equal(response.status, 400, JSON.stringify(body));
    assert.ok(response.body.error);
  }
  assert.equal((await post(`matches/${id}/predictions`, good)).status, 401);
  assert.equal((await post(`matches/${id}/predictions`, good, 'x.y.z')).status, 401);
  assert.equal((await post('matches/none/predictions', good, fan.token)).status, 404);
  assert.deepEqual(await stored(), []);
  // Neither the game nor the points can be set by the client.
  const forged = { ...good, game: 9, points: 10, status: 'scored', userId: 1 };
  const { body } = await post(`matches/${id}/predictions`, forged, fan.token);
  assert.equal(body.prediction.game, 1);
  assert.equal(body.prediction.points, null);
  assert.equal((await stored())[0].fan, fan.id);
});

// --- Edge cases ---

test('edge: 30 simultaneous predictions from one fan store exactly one', options, async (t) => {
  const { signUp, stored } = await setup(t);
  const [fan] = await signUp(1);
  const buckets = ['0-5', '6-10', '11+'];
  const answers = await Promise.all(
    Array.from({ length: 30 }, (_, i) => fan.predict(1, 1, buckets[i % 3])),
  );
  const accepted = answers.filter((a) => a.status === 201);
  assert.equal(accepted.length, 1);
  assert.equal(answers.filter((a) => a.status === 409).length, 29);
  const rows = await stored();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].bucket, accepted[0].body.prediction.bucket);
});

test('edge: the database refuses a duplicate even without the API', options, async (t) => {
  const { id, pool, signUp } = await setup(t);
  const [fan] = await signUp(1);
  await fan.predict(1, 1);
  await assert.rejects(
    pool.query(
      `INSERT INTO predictions (user_id, match_id, game_number, innings, over_number, bucket)
       VALUES ($1, $2, 1, 1, 1, '11+')`,
      [fan.id, id],
    ),
    { code: '23505' },
  );
});

test(
  'edge: a prediction sent while the first ball is being saved is refused',
  options,
  async (t) => {
    const { id, pool, store, signUp, stored } = await setup(t);
    const [fan] = await signUp(1);
    const client = await pool.connect();
    const saving = Promise.withResolvers();
    const release = Promise.withResolvers();
    try {
      const ball = store.commitNextBall(
        id,
        (match) => applyDelivery(match, run(4)),
        before(client, 'COMMIT', async () => {
          saving.resolve();
          await release.promise;
        }),
      );
      await saving.promise;
      // Nobody can see this ball yet, but the over has begun.
      let answered = false;
      const answer = fan.predict(1, 1).finally(() => {
        answered = true;
      });
      await delay(300);
      assert.equal(answered, false, 'the prediction must wait for the ball');
      release.resolve();
      await ball;
      assert.equal((await answer).status, 409);
      assert.deepEqual(await stored(), []);
    } finally {
      release.resolve();
      client.release();
    }
  },
);

test('edge: an over cut short is void, and so is one never played', options, async (t) => {
  const { signUp, bowl, stored } = await setup(t, { maxWickets: 1 });
  const [first, second, third] = await signUp(3);
  await first.predict(1, 1, '0-5');
  await bowl(run(1), run(1));
  await second.predict(1, 2, '0-5');
  await bowl(out); // All out after three balls.
  assert.deepEqual(
    (await stored()).map((r) => [r.over, r.status, r.points]),
    [
      [1, 'void', null],
      [2, 'void', null],
    ],
  );
  await third.predict(2, 1, '0-5');
  await bowl(run(4)); // Target 3 reached on the first ball: the game is over.
  const [chase] = await stored('AND innings = 2');
  assert.deepEqual([chase.status, chase.points], ['void', null]);
});

test('edge: a wicket on the sixth ball completes the over and is scored', options, async (t) => {
  const { signUp, bowl, stored } = await setup(t, { maxWickets: 1 });
  const [first, second] = await signUp(2);
  await first.predict(1, 1, '0-5');
  await bowl(run(1), run(0));
  await second.predict(1, 2, '0-5');
  await bowl(run(0), run(0), run(0), out);
  assert.deepEqual(
    (await stored()).map((r) => [r.over, r.status, r.points]),
    [
      [1, 'scored', 10],
      [2, 'void', null],
    ],
  );
});

// Failing only at COMMIT would not notice scoring that happens after it.
test('edge: the last ball and its points are saved together or not at all', options, async (t) => {
  const { id, pool, store, signUp, bowl, stored } = await setup(t);
  const [fan] = await signUp(1);
  await fan.predict(1, 1, '0-5');
  await bowl(...Array(5).fill(run(1)));
  for (const statement of ['UPDATE predictions', 'COMMIT']) {
    const client = await pool.connect();
    try {
      await assert.rejects(
        store.commitNextBall(
          id,
          (match) => applyDelivery(match, run(0)),
          before(client, statement, () => {
            throw new Error('connection lost');
          }),
        ),
        /connection lost/,
      );
    } finally {
      client.release();
    }
    assert.equal((await store.getMatch(id)).lastSeq, 5, `ball undone after ${statement}`);
    assert.equal((await stored())[0].status, 'pending');
  }
  await bowl(run(0));
  assert.deepEqual([(await stored())[0].status, (await stored())[0].points], ['scored', 10]);
});

test('edge: a prediction that already has points is never scored again', options, async (t) => {
  const { id, pool, signUp, bowl, stored } = await setup(t);
  const fans = await signUp(2);
  for (const fan of fans) await fan.predict(1, 1, '0-5');
  await pool.query(
    `UPDATE predictions SET status = 'scored', points = 3, scored_at = NOW()
     WHERE match_id = $1 AND user_id = $2`,
    [id, fans[0].id],
  );
  await bowl(...Array(6).fill(run(0)));
  const points = Object.fromEntries((await stored()).map((row) => [row.fan, row.points]));
  assert.deepEqual(points, { [fans[0].id]: 3, [fans[1].id]: 10 });
});

// --- End to end ---

test('end to end: fans play three random games through a simulator restart', options, async (t) => {
  const { id, pool, signUp, stored, bowl, restart } = await setup(t, { maxWickets: 3 });
  const fans = await signUp(8);
  const buckets = ['0-5', '6-10', '11+'];
  // A fixed seed, so a failure can be repeated.
  let seed = 7;
  const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const deliveries = [run(0), run(1), run(1), run(2), run(4), run(6), wide, wide, out];

  let accepted = 0;
  let tick;
  for (let ball = 1; tick?.match.currentGame !== 4; ball += 1) {
    assert.ok(ball < 400, 'three games must finish');
    // Fans blindly try every over at once, while the next ball is bowled.
    const tries = fans
      .filter(() => random() < 0.5)
      .flatMap((fan) =>
        [1, 2].flatMap((innings) =>
          [1, 2].map((over) => [fan, innings, over, buckets[Math.floor(random() * 3)]]),
        ),
      );
    const delivery = deliveries[Math.floor(random() * deliveries.length)];
    const [bowled, ...answers] = await Promise.all([
      bowl(delivery),
      ...tries.map(([fan, ...prediction]) => fan.predict(...prediction)),
    ]);
    tick = bowled;
    for (const answer of answers) assert.ok([201, 409].includes(answer.status), answer.status);
    accepted += answers.filter((answer) => answer.status === 201).length;
    if (ball === 20) await restart();
  }

  // Work the points out again from nothing but the stored balls.
  const { rows: balls } = await pool.query('SELECT * FROM balls WHERE match_id = $1', [id]);
  const rows = await stored('AND game_number <= 3');
  for (const row of rows) {
    const over = balls.filter(
      (b) => b.game_number === row.game && b.innings === row.innings && b.over_number === row.over,
    );
    if (over.filter((b) => b.kind === 'legal').length < 6) {
      assert.deepEqual([row.status, row.points], ['void', null]);
      continue;
    }
    const runs = over.reduce((sum, b) => sum + b.total_runs, 0);
    const actual = runs < 6 ? 0 : runs < 11 ? 1 : 2;
    const apart = Math.abs(actual - buckets.indexOf(row.bucket));
    assert.deepEqual([row.status, row.points], ['scored', apart === 0 ? 10 : apart === 1 ? 3 : 0]);
  }
  assert.equal((await stored()).length, accepted);
  const count = (status) => rows.filter((row) => row.status === status).length;
  t.diagnostic(`${count('scored')} scored and ${count('void')} void, from ${balls.length} balls`);
  assert.ok(count('scored') > 10 && count('void') > 0, 'the games must exercise both');
});
