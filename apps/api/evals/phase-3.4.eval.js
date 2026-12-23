// Phase 3.4 acceptance evals: live leaderboard. Written from the roadmap checklist and the
// owner's decisions: ties share a rank (1-1-3), the board covers the current game and shows the
// last game's top 3, and the server pushes a new board after each scored over.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { DEMO_MATCH, seedDemoMatch } from '../src/db.js';
import { options, out, run, startMatch, until, wide } from './support.js';

const BUCKETS = ['0-5', '6-10', '11+'];
const dots = Array(6).fill(run(0));
const sixes = Array(6).fill(run(6));

const board = (match, token) => match.get(`matches/${match.id}/leaderboard`, token);
const history = (match, token) => match.get(`matches/${match.id}/predictions`, token);
const pushes = (client) => client.messages.filter((message) => message.type === 'leaderboard');
const short = (rows) => rows.map((row) => [row.rank, row.name, row.points]);

// Every fan predicts the over with their own bucket, or sits it out with null.
async function predictAll(fans, innings, over, buckets) {
  const answers = await Promise.all(
    fans.map((fan, i) => buckets[i] && fan.predict(innings, over, buckets[i])),
  );
  for (const answer of answers) if (answer) assert.equal(answer.status, 201);
}

// Connects to the match and waits until the client is receiving live events.
async function watch(match, since) {
  const client = match.connect(`matchId=${match.id}&since=${since}`);
  await until(() => client.messages.some((m) => m.type === 'snapshot'), 'snapshot');
  await delay(50);
  return client;
}

// --- Correctness ---

test('correctness: points add up over the game and ties rank 1-1-3', options, async (t) => {
  const match = await startMatch(t);
  const names = ['Dev', 'Asha', 'Chen', 'Bea'];
  const fans = await match.signUp(4, (i) => names[i]);

  const empty = await board(match);
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.body.entries, []);
  assert.equal(empty.body.players, 0);
  assert.equal(empty.body.lastGame, null);

  await predictAll(fans, 1, 1, ['0-5', '6-10', '6-10', '11+']);
  await match.bowl(...dots); // 10, 3, 3, 0
  assert.deepEqual(short((await board(match)).body.entries), [
    [1, 'Dev', 10],
    [2, 'Asha', 3],
    [2, 'Chen', 3],
    [4, 'Bea', 0],
  ]);

  await predictAll(fans, 1, 2, ['0-5', '11+', '6-10', null]);
  await match.bowl(...sixes); // 0, 10, 3, not played
  const { body } = await board(match);
  assert.deepEqual(short(body.entries), [
    [1, 'Asha', 13],
    [2, 'Dev', 10],
    [3, 'Chen', 6],
    [4, 'Bea', 0],
  ]);
  assert.deepEqual(
    body.entries.map((row) => row.predictions),
    [2, 2, 2, 1],
  );
  assert.equal(body.players, 4);

  await predictAll(fans, 2, 1, [null, null, '11+', '0-5']);
  await match.bowl(...dots); // Chen 6, Bea 10: ties with Dev
  assert.deepEqual(short((await board(match)).body.entries), [
    [1, 'Asha', 13],
    [2, 'Bea', 10],
    [2, 'Dev', 10],
    [4, 'Chen', 6],
  ]);
});

test('correctness: a fan sees their own position, even far down the board', options, async (t) => {
  const match = await startMatch(t);
  const fans = await match.signUp(14, (i) => `Fan ${String(i).padStart(2, '0')}`);
  const late = fans[13];
  // Twelve exact, one wrong, one who has not played.
  await predictAll(fans, 1, 1, [...Array(12).fill('0-5'), '11+', null]);
  await match.bowl(...dots);

  const { body } = await board(match, fans[12].token);
  assert.equal(body.players, 13);
  assert.equal(body.entries.length, 10);
  assert.ok(body.entries.every((row) => row.rank === 1 && row.points === 10));
  assert.deepEqual(
    [body.me.userId, body.me.rank, body.me.points, body.me.predictions],
    [fans[12].id, 13, 0, 1],
  );
  assert.equal((await board(match, late.token)).body.me, null);
  assert.equal((await board(match)).body.me, null);

  // Nobody can ask for somebody else's position.
  const forged = await match.get(
    `matches/${match.id}/leaderboard?userId=${fans[0].id}`,
    fans[12].token,
  );
  assert.equal(forged.body.me.userId, fans[12].id);
});

test('correctness: history lists only my predictions, newest first', options, async (t) => {
  const match = await startMatch(t, { maxWickets: 1 });
  const [fan, other] = await match.signUp(2);
  await fan.predict(1, 1, '6-10');
  await other.predict(1, 1, '0-5');
  await match.bowl(...dots);
  await fan.predict(1, 2, '0-5');
  await match.bowl(out); // Cut short: void.
  await fan.predict(2, 1, '11+');

  const { status, body } = await history(match, fan.token);
  assert.equal(status, 200);
  assert.deepEqual(
    body.predictions.map((p) => [p.innings, p.over, p.bucket, p.status, p.points]),
    [
      [2, 1, '11+', 'pending', null],
      [1, 2, '0-5', 'void', null],
      [1, 1, '6-10', 'scored', 3],
    ],
  );
  assert.equal((await history(match, other.token)).body.predictions.length, 1);
});

test('correctness: access rules and no private data', options, async (t) => {
  const match = await startMatch(t);
  const [fan] = await match.signUp(1);
  await fan.predict(1, 1, '0-5');
  await match.bowl(...dots);

  assert.equal((await board(match, 'x.y.z')).status, 401);
  assert.equal((await history(match)).status, 401);
  assert.equal((await history(match, 'x.y.z')).status, 401);
  assert.equal((await match.get('matches/none/leaderboard')).status, 404);
  assert.equal((await match.get('matches/none/predictions', fan.token)).status, 404);
  const text = JSON.stringify([await board(match, fan.token), await history(match, fan.token)]);
  assert.doesNotMatch(text, /@|email|password|role/i);
});

// --- Edge cases ---

test('edge: waiting and void predictions do not list a fan, a zero does', options, async (t) => {
  const match = await startMatch(t, { maxWickets: 1 });
  const fans = await match.signUp(2, (i) => ['Zero', 'Void'][i]);
  await predictAll(fans, 1, 1, ['11+', null]);
  assert.deepEqual((await board(match)).body.entries, []);
  await match.bowl(...dots);
  await predictAll(fans, 1, 2, [null, '0-5']);
  await match.bowl(out);
  assert.deepEqual(short((await board(match)).body.entries), [[1, 'Zero', 0]]);
});

test('edge: a new game starts empty and keeps the last top 3', options, async (t) => {
  const match = await startMatch(t, { overs: 1 });
  const fans = await match.signUp(5, (i) => ['Ana', 'Bo', 'Cy', 'Di', 'Ed'][i]);
  await predictAll(fans, 1, 1, ['0-5', '0-5', '6-10', '6-10', '11+']);
  await match.bowl(...dots);
  await match.bowl(run(1)); // One run wins the chase: game 2 begins.

  const { body } = await board(match, fans[0].token);
  assert.equal(body.game, 2);
  assert.deepEqual([body.entries, body.players, body.me], [[], 0, null]);
  assert.equal(body.lastGame.game, 1);
  // Both fans in third place are there, and nobody below it.
  assert.deepEqual(short(body.lastGame.entries), [
    [1, 'Ana', 10],
    [1, 'Bo', 10],
    [3, 'Cy', 3],
    [3, 'Di', 3],
  ]);

  // Points of the old game do not leak into the new one.
  await predictAll(fans, 1, 1, [null, null, null, null, '6-10']);
  await match.bowl(...dots);
  assert.deepEqual(short((await board(match)).body.entries), [[1, 'Ed', 3]]);

  // Game 3 shows game 2, not the older winners.
  await match.bowl(run(1));
  const next = (await board(match)).body;
  assert.deepEqual([next.game, next.lastGame.game], [3, 2]);
  assert.deepEqual(short(next.lastGame.entries), [[1, 'Ed', 3]]);
});

test('edge: two matches never share points', options, async (t) => {
  const first = await startMatch(t);
  const second = await startMatch(t);
  const [fan] = await first.signUp(1);
  await fan.predict(1, 1, '0-5');
  await first.bowl(...dots);
  await second.bowl(...dots);
  assert.equal((await board(first)).body.players, 1);
  const { body } = await board(second, fan.token);
  assert.deepEqual([body.players, body.me], [0, null]);
  assert.deepEqual((await history(second, fan.token)).body.predictions, []);
});

test('edge: a board is pushed only when it changed', options, async (t) => {
  const match = await startMatch(t);
  const [fan] = await match.signUp(1);
  const client = await watch(match, 0);
  await match.bowl(...dots); // Nobody predicted.
  await fan.predict(1, 2, '0-5');
  await match.bowl(wide, ...dots.slice(1));
  await delay(200);
  assert.equal(pushes(client).length, 0);
  await match.bowl(run(0));
  await until(() => pushes(client).length === 1, 'the pushed board');
  await delay(200);
  assert.equal(pushes(client).length, 1);
});

test('edge: a board never reaches the viewers of another match', options, async (t) => {
  const match = await startMatch(t);
  const [fan] = await match.signUp(1);
  // A second match on the same server, so both share one hub.
  const other = match.id + '-other';
  await seedDemoMatch(match.pool, { ...DEMO_MATCH, id: other });
  try {
    const mine = await watch(match, 0);
    const theirs = await watch({ ...match, id: other }, 0);
    await fan.predict(1, 1, '0-5');
    await match.bowl(...dots);
    await until(() => pushes(mine).length === 1, 'the board of this match');
    await delay(200);
    assert.deepEqual(
      theirs.messages.map((message) => message.type),
      ['snapshot'],
    );
  } finally {
    await match.pool.query('DELETE FROM matches WHERE id = $1', [other]);
  }
});

test('edge: a slow or failing board never holds up a ball', options, async (t) => {
  const match = await startMatch(t);
  const [fan] = await match.signUp(1);
  const client = await watch(match, 0);
  const real = match.store.getLeaderboard;
  const never = Promise.withResolvers();
  let reads = 0;
  match.store.getLeaderboard = () => {
    reads += 1;
    return reads === 1 ? never.promise : Promise.reject(new Error('database is down'));
  };
  await fan.predict(1, 1, '0-5');
  await match.bowl(...dots); // This read never finishes.
  await fan.predict(1, 2, '0-5');
  await match.bowl(...dots); // This one fails.
  await fan.predict(2, 1, '0-5');
  match.store.getLeaderboard = real;
  await match.bowl(...dots);
  assert.equal(reads, 2);
  await until(() => pushes(client).length === 1, 'the next board');
  assert.equal(pushes(client)[0].entries[0].points, 30);
  const balls = client.messages.filter((message) => message.type === 'ball');
  assert.deepEqual(
    balls.map((ball) => ball.seq),
    Array.from({ length: 18 }, (_, i) => i + 1),
  );
  never.resolve(null);
});

// Without an error listener on the pool, a dropped connection ends the whole process.
test('edge: losing the database connections does not stop the match', options, async (t) => {
  const match = await startMatch(t);
  const [fan] = await match.signUp(1);
  const client = await watch(match, 0);
  await fan.predict(1, 1, '0-5');
  await match.bowl(...dots);
  await until(() => pushes(client).length === 1, 'the first board');

  // Open four connections of this match's own pool, then end three of them while they are
  // idle, as a database restart would.
  const opened = await Promise.all(
    Array.from({ length: 4 }, () =>
      match.pool.query('SELECT pg_backend_pid() AS pid, pg_sleep(0.1)'),
    ),
  );
  const admin = await match.pool.connect();
  const lost = opened.map(({ rows }) => rows[0].pid).filter((pid) => pid !== admin.processID);
  const before = match.pool.totalCount;
  await admin.query('SELECT pg_terminate_backend(pid) FROM unnest($1::int[]) AS pid', [lost]);
  admin.release();
  assert.ok(lost.length >= 3);
  await until(() => match.pool.totalCount <= before - lost.length, 'the lost connections');

  assert.equal((await board(match, fan.token)).body.me.points, 10);
  await fan.predict(1, 2, '0-5');
  await match.bowl(...dots);
  await until(() => pushes(client).length === 2, 'the next board');
  assert.equal(pushes(client)[1].entries[0].points, 20);
});

// --- End to end ---

test(
  'end to end: every viewer sees the right board live, through three games',
  options,
  async (t) => {
    const match = await startMatch(t, { maxWickets: 3 });
    const fans = await match.signUp(12);
    const viewers = await Promise.all(Array.from({ length: 50 }, () => watch(match, 0)));
    let seed = 11; // Fixed, so a failure can be repeated.
    const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    const deliveries = [run(0), run(1), run(1), run(2), run(4), run(6), wide, out];

    let tick;
    for (let ball = 1; tick?.match.currentGame !== 4; ball += 1) {
      assert.ok(ball < 400, 'three games must finish');
      // Most tries are for an over that is not open. Those are refused, which is fine here.
      if (ball % 3 === 1) {
        await Promise.all(
          fans.flatMap((fan) =>
            [1, 2].flatMap((innings) =>
              [1, 2].map(
                (over) =>
                  random() < 0.6 && fan.predict(innings, over, BUCKETS[Math.floor(random() * 3)]),
              ),
            ),
          ),
        );
      }
      tick = await match.bowl(deliveries[Math.floor(random() * deliveries.length)]);
    }
    const final = (await board(match)).body;
    await until(
      () => viewers.every((viewer) => pushes(viewer).at(-1)?.asOf === tick.seq),
      'the last board for all 50 viewers',
    );

    // Work every board out again from nothing but the stored rows.
    const rows = await match.stored();
    const names = new Map(fans.map((fan) => [fan.id, fan.name]));
    const { rows: balls } = await match.pool.query(
      'SELECT seq, game_number, innings, over_number, kind FROM balls WHERE match_id = $1',
      [match.id],
    );
    const scoredBy = (row) =>
      balls
        .filter(
          (b) =>
            b.game_number === row.game && b.innings === row.innings && b.over_number === row.over,
        )
        .reduce((last, b) => Math.max(last, b.seq), 0);
    function expected(game, asOf) {
      const totals = new Map();
      for (const row of rows) {
        if (row.game !== game || row.status !== 'scored' || scoredBy(row) > asOf) continue;
        totals.set(row.fan, (totals.get(row.fan) ?? 0) + row.points);
      }
      return [...totals].map(([fan, points]) => ({
        userId: fan,
        name: names.get(fan),
        points,
        rank: 1 + [...totals.values()].filter((other) => other > points).length,
      }));
    }
    const key = (row) => `${row.rank} ${row.userId} ${row.name} ${row.points}`;
    function check(shown, game, asOf, limit) {
      const all = expected(game, asOf);
      assert.equal(shown.players, all.length);
      const allowed = new Set(all.map(key));
      for (const row of shown.entries) assert.ok(allowed.has(key(row)), key(row));
      const listed = limit ? all.filter((row) => row.rank <= limit) : all;
      assert.equal(shown.entries.length, Math.min(listed.length, 10));
      const ranks = shown.entries.map((row) => row.rank);
      assert.deepEqual(
        ranks,
        listed
          .map((row) => row.rank)
          .sort((a, b) => a - b)
          .slice(0, 10),
      );
    }

    const seen = pushes(viewers[0]);
    assert.ok(seen.length >= 6, `only ${seen.length} boards`);
    for (const pushed of seen) {
      check(pushed, pushed.game, pushed.asOf);
      if (pushed.lastGame) check(pushed.lastGame, pushed.lastGame.game, pushed.asOf, 3);
    }
    const { me, ...open } = final;
    assert.equal(me, null);
    assert.deepEqual(seen.at(-1), { type: 'leaderboard', ...open });

    for (const viewer of viewers) {
      // Never an older board after a newer one, nor a board before the ball that caused it.
      let lastBall = 0;
      let lastBoard = 0;
      for (const message of viewer.messages) {
        if (message.type === 'ball') lastBall = message.seq;
        if (message.type !== 'leaderboard') continue;
        assert.ok(message.asOf > lastBoard, 'boards in order');
        assert.ok(message.asOf <= lastBall, 'ball before its board');
        lastBoard = message.asOf;
      }
      const count = viewer.messages.filter((message) => message.type === 'ball').length;
      assert.equal(count, tick.seq, 'every ball still arrives');
    }
    t.diagnostic(`${seen.length} boards for ${viewers.length} viewers over ${tick.seq} balls`);
  },
);
