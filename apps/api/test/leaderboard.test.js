import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { WebSocket } from 'ws';
import { createApp } from '../src/app.js';
import { signJwt } from '../src/auth.js';
import { DEMO_MATCH, createPool, runMigrations, seedDemoMatch } from '../src/db.js';
import { computeNextDelivery, startSimulator } from '../src/simulator.js';
import { createPgStore } from '../src/store.js';
import { attachWebSocketHub } from '../src/ws.js';

const SECRET = 'test-secret-key-that-is-at-least-32-bytes-long';
const tokenFor = (userId) => signJwt({ sub: String(userId), role: 'fan' }, SECRET);
const bearer = (token) => ({ Authorization: `Bearer ${token}` });

async function serve(t, store, jwtSecret = SECRET) {
  const server = createApp({ store, jwtSecret, logger: null }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

async function get(url, headers = {}) {
  const response = await fetch(url, { headers });
  return {
    status: response.status,
    cache: response.headers.get('cache-control'),
    body: await response.json(),
  };
}

test('the leaderboard is public and takes `me` from the token only', async (t) => {
  const asked = [];
  const baseUrl = await serve(t, {
    getLeaderboard: async (matchId, userId) => {
      asked.push([matchId, userId]);
      return matchId === 'demo' ? { game: 1, entries: [], me: null } : null;
    },
  });
  const url = `${baseUrl}/api/matches/demo/leaderboard`;

  const anonymous = await get(`${url}?userId=9&me=9`);
  assert.deepEqual(anonymous, {
    status: 200,
    cache: 'no-store',
    body: { game: 1, entries: [], me: null },
  });
  assert.equal((await get(`${url}?userId=9`, bearer(tokenFor(7)))).status, 200);
  assert.deepEqual(asked, [
    ['demo', undefined],
    ['demo', '7'],
  ]);

  const expired = signJwt({ sub: '7', role: 'fan' }, SECRET, { expiresInSeconds: -1 });
  for (const authorization of ['', 'Basic abc', 'Bearer not-a-token', `Bearer ${expired}`]) {
    const refused = await get(url, { Authorization: authorization });
    assert.equal(refused.status, 401, authorization);
  }
  assert.equal(asked.length, 2);
  assert.equal((await get(`${baseUrl}/api/matches/nope/leaderboard`)).status, 404);
});

test('the leaderboard needs a JWT secret only when a token is sent', async (t) => {
  const baseUrl = await serve(t, { getLeaderboard: async () => ({ game: 1 }) }, null);
  const url = `${baseUrl}/api/matches/demo/leaderboard`;
  assert.equal((await get(url)).status, 200);
  assert.equal((await get(url, bearer(tokenFor(1)))).status, 503);
});

test('a fan reads only their own predictions, and needs a token', async (t) => {
  const asked = [];
  const baseUrl = await serve(t, {
    getMatch: async (id) => (id === 'demo' ? { id } : null),
    listPredictions: async (matchId, userId) => {
      asked.push([matchId, userId]);
      return [{ over: 1 }];
    },
  });
  const url = `${baseUrl}/api/matches/demo/predictions`;

  assert.equal((await get(url)).status, 401);
  assert.equal((await get(url, bearer('not-a-token'))).status, 401);
  const missing = await get(`${baseUrl}/api/matches/nope/predictions`, bearer(tokenFor(7)));
  assert.equal(missing.status, 404);
  assert.deepEqual(asked, []);

  assert.deepEqual(await get(`${url}?userId=9`, bearer(tokenFor(7))), {
    status: 200,
    cache: 'no-store',
    body: { predictions: [{ over: 1 }] },
  });
  assert.deepEqual(asked, [['demo', '7']]);
});

test('both routes answer 503 without a database', async (t) => {
  const baseUrl = await serve(t, null);
  for (const route of ['leaderboard', 'predictions']) {
    const response = await get(`${baseUrl}/api/matches/demo/${route}`, bearer(tokenFor(1)));
    assert.equal(response.status, 503, route);
  }
});

// A store that only commits balls; `changed` lists the seqs that change the board.
function ballStore(changed) {
  let seq = 0;
  return {
    async commitNextBall() {
      seq += 1;
      return { ball: { seq }, leaderboardChanged: changed.includes(seq) };
    },
  };
}

test('the simulator pushes a board only after a ball that changed it', async (t) => {
  const calls = [];
  const sim = startSimulator({
    store: ballStore([2, 4]),
    hub: {
      publishBall: (id, ball) => calls.push(`ball ${ball.seq}`),
      publishLeaderboard: (id) => calls.push(`board ${id}`),
    },
    matchId: 'board-order',
    intervalMs: 60_000,
  });
  t.after(() => sim.stop());
  for (let i = 0; i < 4; i += 1) await sim.step();
  assert.deepEqual(calls, [
    'ball 1',
    'ball 2',
    'board board-order',
    'ball 3',
    'ball 4',
    'board board-order',
  ]);
});

for (const name of ['failing', 'never-finishing']) {
  test(`a ${name} board read does not stop balls`, { timeout: 5000 }, async (t) => {
    const matchId = `board-${name}`;
    const errors = [];
    const hung = [];
    const getLeaderboard = () =>
      name === 'failing'
        ? Promise.reject(new Error('read failed'))
        : new Promise((resolve) => hung.push(resolve));
    const server = http.createServer();
    const hub = attachWebSocketHub(server, {
      store: {
        getSnapshotAndBallsSince: async () => ({ match: {}, highestSeq: 0, balls: [] }),
        getLeaderboard,
      },
      logger: { error: (message) => errors.push(message) },
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const client = new WebSocket(`ws://127.0.0.1:${server.address().port}/ws?matchId=${matchId}`);
    const messages = [];
    client.on('message', (data) => messages.push(JSON.parse(data)));
    const sim = startSimulator({ store: ballStore([1, 2, 3]), hub, matchId, intervalMs: 60_000 });
    t.after(async () => {
      for (const resolve of hung) resolve();
      await sim.stop();
      client.terminate();
      await hub.close();
      await new Promise((resolve) => server.close(resolve));
    });
    while (messages.length < 1) await once(client, 'message');

    for (let i = 0; i < 3; i += 1) await sim.step();
    while (messages.length < 4) await once(client, 'message');
    assert.deepEqual(
      messages.slice(1).map((m) => [m.type, m.seq]),
      [
        ['ball', 1],
        ['ball', 2],
        ['ball', 3],
      ],
    );
    assert.equal(errors.length, name === 'failing' ? 3 : 0);
  });
}

const liveDbUrl = process.env.TEST_DATABASE_URL;
const skip = !liveDbUrl && 'Set TEST_DATABASE_URL to run live Postgres test';

let matchCount = 0;

// A private database setup: matches and fans, all deleted when the test ends.
async function liveBoard(t, { names = ['Fan'], ...overrides } = {}) {
  const pool = createPool(liveDbUrl);
  const store = createPgStore(pool);
  const prefix = `board-${process.pid}-${Date.now()}-${++matchCount}`;
  const matchIds = [];
  const userIds = [];
  const closers = [];
  t.after(async () => {
    for (const close of closers) await close();
    await pool.query('DELETE FROM matches WHERE id = ANY($1)', [matchIds]);
    await pool.query('DELETE FROM users WHERE id = ANY($1)', [userIds]);
    await pool.end();
  });
  await runMigrations(pool);

  async function addMatch() {
    const id = `${prefix}-m${matchIds.length}`;
    await seedDemoMatch(pool, { ...DEMO_MATCH, id, ...overrides });
    matchIds.push(id);
    return id;
  }
  const matchId = await addMatch();
  for (const [i, name] of names.entries()) {
    const email = `${prefix}-${i}@example.com`;
    userIds.push((await store.createUser({ email, passwordHash: 'unused', name })).id);
  }

  // Writes a prediction row directly. `points` of 'pending' or 'void' sets that status.
  async function give(fan, points, { match = matchId, game = 1, innings = 1, over = 1 } = {}) {
    const scored = typeof points === 'number';
    await pool.query(
      `INSERT INTO predictions
         (user_id, match_id, game_number, innings, over_number, bucket, status, points, scored_at)
       VALUES ($1, $2, $3, $4, $5, '0-5', $6, $7, $8)`,
      [
        userIds[fan],
        match,
        game,
        innings,
        over,
        scored ? 'scored' : points,
        scored ? points : null,
        scored ? new Date() : null,
      ],
    );
  }
  const setGame = (game) =>
    pool.query('UPDATE matches SET current_game = $2 WHERE id = $1', [matchId, game]);
  const predictAs = (fan, innings, over, bucket = '0-5') =>
    store.createPrediction({ userId: userIds[fan], matchId, innings, over, bucket });
  const delivery = (totalRuns) => (match) =>
    computeNextDelivery(match, {
      pickOutcome: () => ({ kind: 'legal', totalRuns, batterRuns: totalRuns, wicket: false }),
    });
  const bowl = async (...runs) => {
    const changed = [];
    for (const totalRuns of runs) {
      const committed = await store.commitNextBall(matchId, delivery(totalRuns));
      changed.push(committed.leaderboardChanged);
    }
    return changed;
  };
  return {
    pool,
    store,
    matchId,
    userIds,
    addMatch,
    give,
    setGame,
    predictAs,
    delivery,
    bowl,
    beforeClose: (close) => closers.push(close),
  };
}

const standings = (entries) => entries.map((e) => [e.rank, e.name, e.points, e.predictions]);
const dots = [0, 0, 0, 0, 0, 0];

test(
  'PostgreSQL: points add up over overs, and only scored fans are listed',
  { skip },
  async (t) => {
    const names = ['Asha', 'Zero', 'Pending', 'Void'];
    const { store, matchId, userIds, predictAs, bowl, give } = await liveBoard(t, { names });
    await predictAs(0, 1, 1, '0-5');
    await predictAs(1, 1, 1, '11+');
    await bowl(...dots);
    await predictAs(0, 1, 2, '6-10');
    await bowl(...dots);
    await give(2, 'pending', { innings: 2 });
    await give(3, 'void', { innings: 2 });

    assert.deepEqual(await store.getLeaderboard(matchId), {
      game: 1,
      asOf: 12,
      players: 2,
      entries: [
        { rank: 1, userId: userIds[0], name: 'Asha', points: 13, predictions: 2 },
        { rank: 2, userId: userIds[1], name: 'Zero', points: 0, predictions: 1 },
      ],
      lastGame: null,
      me: null,
    });
    assert.equal((await store.getLeaderboard(matchId, userIds[2])).me, null);
    assert.equal(await store.getLeaderboard(`${matchId}-unknown`), null);
  },
);

test('PostgreSQL: ties share a rank and are listed by name, then id', { skip }, async (t) => {
  // Name order differs from id order, and there are too many Bos to fall into id order by chance.
  const names = ['Cy', ...Array(8).fill('Bo'), 'Al'];
  const { store, matchId, userIds, give } = await liveBoard(t, { names });
  for (let fan = 8; fan >= 0; fan -= 1) await give(fan, 10);
  await give(9, 3);
  const { entries } = await store.getLeaderboard(matchId);
  assert.deepEqual(
    entries.map((e) => [e.rank, e.userId]),
    [...userIds.slice(1, 9).map((id) => [1, id]), [1, userIds[0]], [10, userIds[9]]],
  );
});

test('PostgreSQL: ten rows are returned, with `me` even below them', { skip }, async (t) => {
  const names = Array.from({ length: 13 }, (_, i) => `Fan ${String(i).padStart(2, '0')}`);
  const { store, matchId, userIds, give } = await liveBoard(t, { names });
  // Fans 0 to 11 have falling totals; fan 12 has not been scored.
  for (let fan = 0; fan < 12; fan += 1) {
    for (let over = 1; over <= 12 - fan; over += 1) await give(fan, 3, { over });
  }
  const board = await store.getLeaderboard(matchId, userIds[11]);
  assert.equal(board.players, 12);
  assert.deepEqual(
    board.entries.map((e) => e.name),
    names.slice(0, 10),
  );
  assert.deepEqual(board.me, {
    rank: 12,
    userId: userIds[11],
    name: 'Fan 11',
    points: 3,
    predictions: 1,
  });
  assert.equal((await store.getLeaderboard(matchId, userIds[1])).me.rank, 2);
  assert.equal((await store.getLeaderboard(matchId, userIds[12])).me, null);
  assert.equal((await store.getLeaderboard(matchId)).me, null);
});

test('PostgreSQL: games and matches are kept apart', { skip }, async (t) => {
  const names = ['Ann', 'Ben', 'Cat', 'Dan', 'Eve'];
  const { store, matchId, userIds, addMatch, give, setGame } = await liveBoard(t, { names });
  const other = await addMatch();
  await setGame(3);
  // Game 1 and another match hold large totals that belong to neither board.
  for (const fan of [0, 1, 2, 3, 4]) {
    await give(fan, 10, { game: 1, over: 1 });
    await give(fan, 10, { game: 3, over: 1, match: other });
    await give(fan, 10, { game: 2, over: 1, match: other });
  }
  // Last game: Ann 20, then Ben and Cat tied on 10, so Dan is fourth.
  await give(0, 10, { game: 2, over: 1 });
  await give(0, 10, { game: 2, over: 2 });
  await give(1, 10, { game: 2 });
  await give(2, 10, { game: 2 });
  await give(3, 3, { game: 2 });
  await give(4, 3, { game: 3 });

  const board = await store.getLeaderboard(matchId, userIds[0]);
  assert.deepEqual(standings(board.entries), [[1, 'Eve', 3, 1]]);
  assert.equal(board.players, 1);
  // Ann scored in the last game only.
  assert.equal(board.me, null);
  assert.equal(board.lastGame.game, 2);
  assert.equal(board.lastGame.players, 4);
  assert.deepEqual(standings(board.lastGame.entries), [
    [1, 'Ann', 20, 2],
    [2, 'Ben', 10, 1],
    [2, 'Cat', 10, 1],
  ]);

  // Nobody scored in game 3, the last game of game 4.
  await setGame(5);
  assert.deepEqual((await store.getLeaderboard(matchId)).lastGame, {
    game: 4,
    players: 0,
    entries: [],
  });
});

test('PostgreSQL: a long tie for the last game is cut at ten rows', { skip }, async (t) => {
  const names = Array(11).fill('Fan');
  const { store, matchId, give, setGame } = await liveBoard(t, { names });
  for (let fan = 0; fan < 11; fan += 1) await give(fan, 10);
  await setGame(2);
  const { lastGame } = await store.getLeaderboard(matchId);
  assert.equal(lastGame.players, 11);
  assert.equal(lastGame.entries.length, 10);
});

test('PostgreSQL: only scoring and a game change report a changed board', { skip }, async (t) => {
  const { store, matchId, predictAs, bowl } = await liveBoard(t, { oversPerInnings: 2 });
  // An over nobody predicted.
  assert.deepEqual(await bowl(...dots), Array(6).fill(false));
  await predictAs(0, 1, 2);
  assert.deepEqual(await bowl(...dots), [false, false, false, false, false, true]);
  // The chase ends on its first ball, which only voids the prediction.
  await predictAs(0, 2, 1);
  const chase = await liveBoard(t, { oversPerInnings: 1 });
  await chase.bowl(...dots);
  await chase.predictAs(0, 2, 1);
  // Target 1: this ball ends the innings and the game.
  assert.deepEqual(await chase.bowl(1), [true]);
  const board = await chase.store.getLeaderboard(chase.matchId);
  assert.equal(board.game, 2);
  assert.equal(board.asOf, 7);
  assert.deepEqual([board.players, board.entries], [0, []]);
  assert.equal((await store.getLeaderboard(matchId)).players, 1);
});

test('PostgreSQL: an innings that only voids predictions changes nothing', { skip }, async (t) => {
  const { pool, store, matchId, predictAs, delivery } = await liveBoard(t);
  await pool.query('UPDATE matches SET max_wickets = 1 WHERE id = $1', [matchId]);
  await predictAs(0, 1, 1);
  const committed = await store.commitNextBall(matchId, (match) =>
    computeNextDelivery(match, {
      pickOutcome: () => ({ kind: 'legal', totalRuns: 0, batterRuns: 0, wicket: true }),
    }),
  );
  assert.equal(committed.match.currentInnings, 2);
  assert.equal(committed.leaderboardChanged, false);
  assert.deepEqual(await store.commitNextBall(matchId, delivery(0)).then(Object.keys), [
    'ball',
    'match',
    'result',
    'commentaryJob',
    'leaderboardChanged',
  ]);
});

test("PostgreSQL: history is a fan's own, newest over first, at most 50", { skip }, async (t) => {
  const names = ['Ann', 'Ben'];
  const { store, matchId, userIds, addMatch, give } = await liveBoard(t, { names });
  const other = await addMatch();
  // Inserted oldest first: 2 games x 2 innings x 13 overs = 52 rows.
  for (const game of [1, 2]) {
    for (const innings of [1, 2]) {
      for (let over = 1; over <= 13; over += 1) {
        const points = over === 13 ? 'pending' : over === 12 ? 'void' : 10;
        await give(0, points, { game, innings, over });
      }
    }
  }
  await give(1, 10, { game: 3 });
  await give(0, 10, { game: 3, match: other });

  const history = await store.listPredictions(matchId, userIds[0]);
  const expected = [];
  for (const game of [2, 1]) {
    for (const innings of [2, 1]) {
      for (let over = 13; over >= 1; over -= 1) expected.push([game, innings, over]);
    }
  }
  assert.deepEqual(
    history.map((p) => [p.game, p.innings, p.over]),
    expected.slice(0, 50),
  );
  assert.deepEqual(
    history.slice(0, 3).map((p) => [p.status, p.points]),
    [
      ['pending', null],
      ['void', null],
      ['scored', 10],
    ],
  );
  assert.ok(history.every((p) => p.matchId === matchId));
});

test('PostgreSQL: the routes answer with no email', { skip }, async (t) => {
  const { store, matchId, userIds, give } = await liveBoard(t);
  await give(0, 10);
  const url = `${await serve(t, store)}/api/matches/${matchId}`;
  const headers = bearer(tokenFor(userIds[0]));

  const board = await get(`${url}/leaderboard`, headers);
  assert.equal(board.body.me.userId, userIds[0]);
  const history = await get(`${url}/predictions`, headers);
  assert.equal(history.body.predictions.length, 1);
  for (const response of [board, history]) {
    assert.ok(!JSON.stringify(response.body).includes('@'));
  }
});

const e2e = { skip, timeout: 10000 };
test('PostgreSQL: a scored over reaches an open page after its ball', e2e, async (t) => {
  const { store, matchId, predictAs, beforeClose } = await liveBoard(t);
  const server = http.createServer();
  const hub = attachWebSocketHub(server, { store });
  const sim = startSimulator({
    store,
    hub,
    matchId,
    intervalMs: 60_000,
    pickOutcome: () => ({ kind: 'legal', totalRuns: 0, batterRuns: 0, wicket: false }),
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const client = new WebSocket(`ws://127.0.0.1:${server.address().port}/ws?matchId=${matchId}`);
  const messages = [];
  client.on('message', (data) => messages.push(JSON.parse(data)));
  beforeClose(async () => {
    await sim.stop();
    client.terminate();
    await hub.close();
    await new Promise((resolve) => server.close(resolve));
  });

  while (messages.length < 1) await once(client, 'message');
  await predictAs(0, 1, 1);
  for (let i = 0; i < 6; i += 1) await sim.step();
  while (messages.length < 8) await once(client, 'message');
  assert.deepEqual(
    messages.map((m) => m.type),
    ['snapshot', 'ball', 'ball', 'ball', 'ball', 'ball', 'ball', 'leaderboard'],
  );
  assert.equal(messages[7].asOf, 6);
  assert.equal(messages[7].entries[0].points, 10);
});

// A pool that calls `before` and `after` around every query, however the store sends it.
function watchedPool(pool, { before = () => {}, after = () => {} }) {
  const run = async (target, sql, params) => {
    await before(sql, target);
    const result = await target.query(sql, params);
    await after(sql, target);
    return result;
  };
  return {
    query: (sql, params) => run(pool, sql, params),
    async connect() {
      const client = await pool.connect();
      return {
        query: (sql, params) => run(client, sql, params),
        release: (destroy) => client.release(destroy),
      };
    },
  };
}

test('PostgreSQL: a ball committed during a board read is not half in it', { skip }, async (t) => {
  const { pool, store, matchId, predictAs, bowl } = await liveBoard(t, { oversPerInnings: 1 });
  await predictAs(0, 1, 1);
  await bowl(...dots);
  await predictAs(0, 2, 1);
  await bowl(0, 0, 0, 0, 0);
  const before = await store.getLeaderboard(matchId);

  // The last ball scores the over and ends the game, right after the match row is read.
  let committed = false;
  const reader = createPgStore(
    watchedPool(pool, {
      async after(sql) {
        if (committed || !sql.includes('FROM matches')) return;
        committed = true;
        await bowl(1);
      },
    }),
  );
  assert.deepEqual(await reader.getLeaderboard(matchId), before);
  const next = await store.getLeaderboard(matchId);
  assert.deepEqual([next.game, next.asOf, next.lastGame.entries[0].predictions], [2, 12, 2]);
});

test('PostgreSQL: only board queries are given a time limit', { skip }, async (t) => {
  const { pool, matchId, setGame } = await liveBoard(t);
  await setGame(2);
  const usual = (await pool.query('SHOW statement_timeout')).rows[0].statement_timeout;
  const seen = [];
  const store = createPgStore(
    watchedPool(pool, {
      async before(sql, client) {
        const kind = sql.includes('WITH ranked') ? 'board' : sql.includes('FROM balls') && 'replay';
        if (!kind) return;
        seen.push([kind, (await client.query('SHOW statement_timeout')).rows[0].statement_timeout]);
      },
    }),
  );
  await store.getLeaderboard(matchId);
  // Reuses the connection the board used.
  await pool.query('UPDATE matches SET last_seq = 1 WHERE id = $1', [matchId]);
  await store.getSnapshotAndBallsSince(matchId, 0);
  assert.deepEqual(seen, [
    ['board', '5s'],
    ['board', '5s'],
    ['replay', usual],
  ]);
});

// A pool whose connections carry a name of their own, so a test can end them and no others.
async function doomedPool(t) {
  const setup = await liveBoard(t);
  const url = new URL(liveDbUrl);
  url.searchParams.set('application_name', setup.matchId);
  const pool = createPool(url.href);
  setup.beforeClose(() => pool.end());
  const terminate = () =>
    setup.pool.query(
      'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = $1',
      [setup.matchId],
    );
  return { ...setup, doomed: pool, terminate };
}

const lossTest = { skip, timeout: 10000 };

test('PostgreSQL: losing an idle connection does not stop the server', lossTest, async (t) => {
  const { matchId, doomed, terminate } = await doomedPool(t);
  const logged = t.mock.method(console, 'error', () => {});
  const store = createPgStore(doomed);
  await store.getLeaderboard(matchId);
  assert.equal(doomed.idleCount, 1);

  // Not events.once: it would listen for 'error' itself and hide the missing listener.
  const removed = new Promise((resolve) => doomed.once('remove', resolve));
  await terminate();
  await removed;
  assert.equal(doomed.totalCount, 0);
  assert.equal(logged.mock.callCount(), 1);
  assert.equal((await store.getLeaderboard(matchId)).game, 1);
});

test('PostgreSQL: losing a connection during a board read fails that read', lossTest, async (t) => {
  const { matchId, doomed, terminate } = await doomedPool(t);
  let lose = true;
  const reader = createPgStore({
    async connect() {
      const client = await doomed.connect();
      return {
        async query(sql, params) {
          if (lose && sql.includes('WITH ranked')) {
            lose = false;
            const ended = new Promise((resolve) => client.once('end', resolve));
            await terminate();
            await ended;
          }
          return client.query(sql, params);
        },
        release: () => client.release(),
      };
    },
  });
  await assert.rejects(reader.getLeaderboard(matchId));
  assert.equal(doomed.totalCount, 0);
  assert.equal((await reader.getLeaderboard(matchId)).game, 1);
});

test('PostgreSQL: a lost simulator connection is noticed and replaced', lossTest, async (t) => {
  const { matchId, doomed, terminate, delivery } = await doomedPool(t);
  const store = createPgStore(doomed);
  const lost = Promise.withResolvers();
  const owner = await store.tryAcquireSimulator(matchId, lost.resolve);
  await terminate();
  await lost.promise;
  assert.throws(() => owner.commitNextBall(matchId, delivery(0)), /No simulator lock/);

  const next = await store.tryAcquireSimulator(matchId, () => {});
  try {
    assert.equal((await next.commitNextBall(matchId, delivery(0))).ball.seq, 1);
  } finally {
    await next.release();
  }
});
