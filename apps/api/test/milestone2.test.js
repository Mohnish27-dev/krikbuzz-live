import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { WebSocket } from 'ws';
import { createApp } from '../src/app.js';
import { DEMO_MATCH, createPool, formatOvers, runMigrations, seedDemoMatch } from '../src/db.js';
import { createPgStore } from '../src/store.js';
import { computeNextDelivery, startSimulator } from '../src/simulator.js';
import { attachWebSocketHub } from '../src/ws.js';
import { scoreInnings } from '../src/score.js';

// Small in-memory double matching the store interface for fast deterministic tests.
function createMemoryStore(initialMatch = { ...DEMO_MATCH }) {
  const matches = new Map();
  const ballsByMatch = new Map();
  const jobsByMatch = new Map();

  const seed = (m) => {
    matches.set(m.id, {
      id: m.id,
      title: m.title,
      teamBatting: m.teamBatting,
      teamBowling: m.teamBowling,
      oversPerInnings: m.oversPerInnings,
      maxWickets: m.maxWickets,
      currentGame: m.currentGame ?? 1,
      lastSeq: m.lastSeq ?? 0,
      currentInnings: m.currentInnings ?? 1,
      runs: m.runs ?? 0,
      wickets: m.wickets ?? 0,
      legalBalls: m.legalBalls ?? 0,
      overs: formatOvers(m.legalBalls ?? 0),
      runRate: (m.legalBalls ?? 0) === 0 ? null : ((m.runs ?? 0) * 6) / m.legalBalls,
      target: m.target ?? null,
      strikerIndex: m.strikerIndex ?? 0,
      nonStrikerIndex: m.nonStrikerIndex ?? 1,
      nextBatterIndex: m.nextBatterIndex ?? 2,
      bowlerIndex: m.bowlerIndex ?? 0,
      updatedAt: new Date().toISOString(),
    });
    ballsByMatch.set(m.id, []);
    jobsByMatch.set(m.id, []);
  };

  seed(initialMatch);

  return {
    matches,
    ballsByMatch,
    jobsByMatch,
    async listMatches() {
      return Promise.all([...matches.keys()].map((id) => this.getMatch(id)));
    },
    async getMatch(matchId) {
      const m = matches.get(matchId);
      if (!m) return null;
      const recentBalls = ballsByMatch
        .get(matchId)
        .filter((b) => b.gameNumber === m.currentGame && b.innings === m.currentInnings)
        .slice(-6)
        .map(({ seq, kind, totalRuns, wicket }) => ({ seq, kind, totalRuns, wicket }));
      return { ...m, recentBalls };
    },
    async getScorecardSnapshot(matchId) {
      const match = matches.get(matchId);
      if (!match) return null;
      return { match, gameBalls: ballsByMatch.get(matchId), recentResults: [] };
    },
    async getBallsSince(matchId, since = 0) {
      const m = matches.get(matchId);
      if (!m) return null;
      const balls = ballsByMatch.get(matchId).filter((b) => b.seq > since);
      return { highestSeq: m.lastSeq, balls: balls.map((b) => ({ ...b })) };
    },
    async getSnapshotAndBallsSince(matchId, since = 0) {
      const m = matches.get(matchId);
      if (!m) return null;
      const highestSeq = m.lastSeq;
      const balls = ballsByMatch.get(matchId).filter((b) => b.seq > since && b.seq <= highestSeq);
      return { match: { ...m }, highestSeq, balls: balls.map((b) => ({ ...b })) };
    },
    async commitNextBall(matchId, buildNext) {
      const current = matches.get(matchId);
      if (!current) throw new Error(`Match not found: ${matchId}`);
      const { ball, nextMatch } = buildNext({ ...current });
      const seq = current.lastSeq + 1;
      const storedBall = {
        matchId,
        seq,
        ...ball,
        recordedAt: new Date().toISOString(),
      };
      const updatedMatch = {
        ...current,
        ...nextMatch,
        lastSeq: seq,
        overs: formatOvers(nextMatch.legalBalls),
        runRate: nextMatch.legalBalls === 0 ? null : (nextMatch.runs * 6) / nextMatch.legalBalls,
        updatedAt: new Date().toISOString(),
      };
      matches.set(matchId, updatedMatch);
      ballsByMatch.get(matchId).push(storedBall);
      const job = { matchId, seq, status: 'pending' };
      jobsByMatch.get(matchId).push(job);
      return { ball: { ...storedBall }, match: { ...updatedMatch }, commentaryJob: job };
    },
  };
}

test('computeNextDelivery distinguishes batterRuns from totalRuns on extras and wickets', () => {
  const baseMatch = {
    ...DEMO_MATCH,
    currentGame: 1,
    currentInnings: 1,
    runs: 0,
    wickets: 0,
    legalBalls: 0,
    target: null,
    strikerIndex: 0,
    nonStrikerIndex: 1,
    nextBatterIndex: 2,
    bowlerIndex: 0,
  };

  const wide = computeNextDelivery(baseMatch, {
    pickOutcome: () => ({ kind: 'wide', totalRuns: 1, batterRuns: 0, wicket: false }),
  });
  assert.equal(wide.ball.totalRuns, 1);
  assert.equal(wide.ball.batterRuns, 0);
  assert.equal(wide.nextMatch.legalBalls, 0);

  const noBall = computeNextDelivery(baseMatch, {
    pickOutcome: () => ({ kind: 'no-ball', totalRuns: 3, batterRuns: 2, wicket: false }),
  });
  assert.equal(noBall.ball.totalRuns, 3);
  assert.equal(noBall.ball.batterRuns, 2);
  assert.equal(noBall.nextMatch.legalBalls, 0);

  const wicket = computeNextDelivery(baseMatch, {
    pickOutcome: () => ({
      kind: 'legal',
      totalRuns: 0,
      batterRuns: 0,
      wicket: true,
      dismissalKind: 'bowled',
    }),
  });
  assert.equal(wicket.ball.wicket, true);
  assert.equal(wicket.ball.dismissalKind, 'bowled');
  assert.equal(wicket.ball.dismissedBatterId, wicket.ball.batterId);
  assert.equal(wicket.nextMatch.wickets, 1);
  assert.equal(wicket.nextMatch.legalBalls, 1);
  assert.equal(wicket.nextMatch.strikerIndex, 2);

  // Default weighted outcome picker must work when no custom pickOutcome is passed.
  const defaultDelivery = computeNextDelivery(baseMatch);
  assert.ok(['legal', 'wide', 'no-ball'].includes(defaultDelivery.ball.kind));
  assert.ok(
    Number.isSafeInteger(defaultDelivery.ball.totalRuns) && defaultDelivery.ball.totalRuns >= 0,
  );
  assert.ok(
    defaultDelivery.ball.batterRuns >= 0 &&
      defaultDelivery.ball.batterRuns <= defaultDelivery.ball.totalRuns,
  );
});

test('two full game loops advance currentGame while seq increases strictly', async () => {
  const store = createMemoryStore({ ...DEMO_MATCH, oversPerInnings: 1 });
  // Legal dots/singles: 6 balls per innings, 2 innings per game -> 24 balls for 2 full games.
  const sim = startSimulator({
    store,
    matchId: 'demo',
    intervalMs: 60_000,
    pickOutcome: () => ({ kind: 'legal', totalRuns: 1, batterRuns: 1, wicket: false }),
  });

  try {
    for (let i = 0; i < 24; i += 1) {
      await sim.step();
    }
  } finally {
    await sim.stop();
  }

  const balls = store.ballsByMatch.get('demo');
  assert.equal(balls.length, 24);
  assert.deepEqual(
    balls.map((b) => b.seq),
    Array.from({ length: 24 }, (_, i) => i + 1),
  );
  // First 12 balls are game 1 (6 inn 1, 6 inn 2); next 12 are game 2; match rolls to game 3.
  assert.equal(balls[0].gameNumber, 1);
  assert.equal(balls[0].innings, 1);
  assert.equal(balls[6].gameNumber, 1);
  assert.equal(balls[6].innings, 2);
  assert.equal(balls[12].gameNumber, 2);
  assert.equal(balls[12].innings, 1);
  assert.equal(balls[18].gameNumber, 2);
  assert.equal(balls[18].innings, 2);

  const matchAfter = await store.getMatch('demo');
  assert.equal(matchAfter.currentGame, 3);
  assert.equal(matchAfter.currentInnings, 1);
  assert.equal(matchAfter.lastSeq, 24);
  assert.equal(matchAfter.runs, 0);
  assert.equal(matchAfter.legalBalls, 0);
  assert.equal(matchAfter.target, null);
  assert.equal(store.jobsByMatch.get('demo').length, 24);
});

test('process restart resumes cleanly from persisted match state and seq', async () => {
  const store = createMemoryStore({ ...DEMO_MATCH, oversPerInnings: 2 });
  const pickOutcome = () => ({ kind: 'legal', totalRuns: 2, batterRuns: 2, wicket: false });

  const sim1 = startSimulator({ store, matchId: 'demo', intervalMs: 60_000, pickOutcome });
  for (let i = 0; i < 5; i += 1) {
    await sim1.step();
  }
  await sim1.stop();

  // Simulate a fresh process creating a new simulator over the same persisted store.
  const sim2 = startSimulator({ store, matchId: 'demo', intervalMs: 60_000, pickOutcome });
  for (let i = 0; i < 4; i += 1) {
    await sim2.step();
  }
  await sim2.stop();

  const balls = store.ballsByMatch.get('demo');
  assert.equal(balls.length, 9);
  assert.deepEqual(
    balls.map((b) => b.seq),
    [1, 2, 3, 4, 5, 6, 7, 8, 9],
  );

  const matchAfter = await store.getMatch('demo');
  const expectedScore = scoreInnings(balls);
  assert.equal(matchAfter.runs, expectedScore.runs);
  assert.equal(matchAfter.legalBalls, expectedScore.legalBalls);
  assert.equal(matchAfter.overs, expectedScore.overs);
  assert.equal(matchAfter.lastSeq, 9);
});

test('pause, manual step and restart maintain one automatic timer', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const store = createMemoryStore();
  const sim = startSimulator({ store, intervalMs: 100 });
  t.after(() => sim.stop());
  async function advance(ms, expected) {
    t.mock.timers.tick(ms);
    await sim.control('status'); // Drain any queued timer tick.
    assert.equal((await store.getMatch('demo')).lastSeq, expected);
  }
  await sim.control('pause');
  await advance(500, 0);
  await sim.step();
  await advance(500, 1);
  await sim.control('resume');
  await advance(50, 1);
  await sim.control('resume');
  await advance(50, 2);
  await advance(50, 2);
  await sim.control('restart');
  await advance(99, 2);
  await advance(1, 3);
  await sim.stop();
  t.mock.timers.tick(500);
  assert.equal((await store.getMatch('demo')).lastSeq, 3);
});

test('per-match guard stays active through shutdown and steps never overlap', async () => {
  const { promise, resolve } = Promise.withResolvers();
  let started = 0;
  const store = {
    async commitNextBall() {
      const seq = ++started;
      await promise;
      return { ball: { seq } };
    },
  };
  const sim = startSimulator({ store });
  assert.throws(() => startSimulator({ store }), /already started/);
  const other = startSimulator({ store, matchId: 'other' });
  await other.stop();
  const first = sim.step();
  const second = sim.step();
  await new Promise((done) => setImmediate(done));
  assert.equal(started, 1);
  const stopping = sim.stop();
  assert.throws(() => startSimulator({ store }), /already started/);
  resolve();
  assert.equal((await first).seq, 1);
  assert.equal((await second).seq, 2);
  await stopping;
  await assert.rejects(sim.step(), /stopping/);
  await startSimulator({ store }).stop();
});

test('simulator does not publish when transaction commit fails', async () => {
  const published = [];
  const failingStore = {
    async commitNextBall() {
      throw new Error('Simulated DB rollback');
    },
  };
  const sim = startSimulator({
    store: failingStore,
    hub: { publishBall: (id, ball) => published.push({ id, ball }) },
    matchId: 'demo',
    intervalMs: 60_000,
  });

  await assert.rejects(() => sim.step(), /Simulated DB rollback/);
  await sim.stop();
  assert.equal(published.length, 0);
});

test('scorecard exposes both innings, active players, extras and dismissals', async (t) => {
  const store = createMemoryStore({ ...DEMO_MATCH, oversPerInnings: 1 });
  const server = createApp({ store, logger: null }).listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port + '/api/matches/';
  const read = async () => {
    const res = await fetch(base + 'demo/scorecard');
    assert.equal(res.status, 200);
    return (await res.json()).scorecard;
  };
  assert.equal((await fetch(base + 'missing/scorecard')).status, 404);
  assert.equal((await fetch(base + 'missing')).status, 404);
  const empty = await read();
  assert.equal(empty.previousInnings, null);
  assert.equal(empty.lastResult, null);
  assert.deepEqual(empty.recentResults, []);
  assert.equal(empty.batters.length, 2);
  for (const runs of [4, 1, 0, 0, 1, 0, 'W', 'Wd', 1]) {
    const outcome = {
      kind: runs === 'Wd' ? 'wide' : 'legal',
      wicket: runs === 'W',
      totalRuns: runs === 'Wd' ? 1 : Number(runs) || 0,
      batterRuns: Number(runs) || 0,
    };
    await store.commitNextBall('demo', (m) =>
      computeNextDelivery(m, { pickOutcome: () => outcome }),
    );
  }
  const card = await read();
  assert.equal(card.lastSeq, 9);
  assert.equal(card.battingTeam, DEMO_MATCH.teamBowling);
  assert.equal(card.previousInnings.battingTeam, card.bowlingTeam);
  assert.equal(card.previousInnings.boundaries.fours, 1);
  assert.equal(card.previousInnings.bowlers[0].overs, '1.0');
  assert.ok(card.previousInnings.batters.every((b) => !b.isStriker && !b.isNonStriker));
  assert.deepEqual(card.recentSix, ['W', 'Wd', '1']);
  assert.equal(card.fallOfWickets[0].seq, 7);
  assert.equal(card.extras.wides, 1);
  assert.equal(card.bowlers[0].id, card.bowler.id);
  assert.equal(card.batters.find((b) => b.isStriker).id, card.striker.id);
  assert.equal(card.batters.find((b) => b.isNonStriker).id, card.nonStriker.id);
  const { match } = await (await fetch(base + 'demo')).json();
  assert.deepEqual(match.recentSix, card.recentSix);
  assert.equal(match.remainingBalls, 4);
  assert.equal(match.requiredRunRate, 7.5);
  assert.deepEqual(match.striker, card.striker);
});

test('GET /api/matches and GET /api/matches/:id/balls?since=N follow the contract', async (t) => {
  const store = createMemoryStore({ ...DEMO_MATCH, oversPerInnings: 2 });
  for (let i = 0; i < 5; i += 1) {
    await store.commitNextBall('demo', (m) =>
      computeNextDelivery(m, {
        pickOutcome: () => ({ kind: 'legal', totalRuns: 1, batterRuns: 1, wicket: false }),
      }),
    );
  }

  const app = createApp({ store });
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const matchesRes = await fetch(`${baseUrl}/api/matches`);
  assert.equal(matchesRes.status, 200);
  const matchesBody = await matchesRes.json();
  assert.ok(matchesBody.matches.some((m) => m.id === 'demo'));

  const ballsRes = await fetch(`${baseUrl}/api/matches/demo/balls?since=2`);
  assert.equal(ballsRes.status, 200);
  const ballsBody = await ballsRes.json();
  assert.deepEqual(
    ballsBody.balls.map((b) => b.seq),
    [3, 4, 5],
  );

  for (const value of ['-1', '1.5', '1&since=2', '9007199254740992', 'abc']) {
    const badSince = await fetch(baseUrl + '/api/matches/demo/balls?since=' + value);
    assert.equal(badSince.status, 400);
  }

  const missingMatch = await fetch(`${baseUrl}/api/matches/unknown/balls?since=0`);
  assert.equal(missingMatch.status, 404);
});

test('WebSocket replay race delivers exactly 43, 44, 45, 46 with no gaps or duplicates', async (t) => {
  const store = createMemoryStore({ ...DEMO_MATCH, oversPerInnings: 10 });
  for (let i = 0; i < 45; i += 1) {
    await store.commitNextBall('demo', (m) =>
      computeNextDelivery(m, {
        pickOutcome: () => ({ kind: 'legal', totalRuns: 1, batterRuns: 1, wicket: false }),
      }),
    );
  }

  // Gate the replay query so we can deterministically publish ball 46 mid-query.
  let releaseReplay;
  let replayStarted;
  const replayStartedPromise = new Promise((resolve) => {
    replayStarted = resolve;
  });
  const replayGate = new Promise((resolve) => {
    releaseReplay = resolve;
  });

  const gatedStore = {
    ...store,
    async getSnapshotAndBallsSince(matchId, since) {
      const result = await store.getSnapshotAndBallsSince(matchId, since);
      replayStarted();
      await replayGate;
      return result;
    },
  };

  const server = http.createServer(createApp({ store: gatedStore }));
  const hub = attachWebSocketHub(server, { store: gatedStore, path: '/ws' });
  t.after(async () => {
    await hub.close();
    await new Promise((resolve) => server.close(resolve));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;

  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?matchId=demo&since=42`);
  const received = [];
  const done = new Promise((resolve) => {
    ws.on('message', (data) => {
      const parsed = JSON.parse(data.toString());
      received.push(parsed);
      if (received.filter((m) => m.type === 'ball').length === 4) {
        resolve();
      }
    });
  });

  await replayStartedPromise;
  // Commit and broadcast 46 (plus a duplicate of 45) while the replay query is in flight.
  const ball45 = store.ballsByMatch.get('demo')[44];
  hub.publishBall('demo', ball45);
  const committed46 = await store.commitNextBall('demo', (m) =>
    computeNextDelivery(m, {
      pickOutcome: () => ({ kind: 'legal', totalRuns: 4, batterRuns: 4, wicket: false }),
    }),
  );
  hub.publishBall('demo', committed46.ball);

  releaseReplay();
  await done;
  ws.close();

  const snapshot = received.find((m) => m.type === 'snapshot');
  assert.equal(snapshot.seq, 45);
  const ballSeqs = received.filter((m) => m.type === 'ball').map((m) => m.seq);
  assert.deepEqual(ballSeqs, [43, 44, 45, 46]);
});

const liveDbUrl = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;

test(
  'PostgreSQL standby rejects steps and takes over when the owner releases its session',
  { skip: !liveDbUrl, timeout: 10000 },
  async () => {
    const pool = createPool(liveDbUrl);
    const store = createPgStore(pool);
    const matchId = `standby-${Date.now()}`;
    let owner;
    let standby;
    try {
      await runMigrations(pool);
      await seedDemoMatch(pool, { ...DEMO_MATCH, id: matchId });
      owner = await store.tryAcquireSimulator(matchId, assert.fail);
      const first = Promise.withResolvers();
      standby = startSimulator({
        store,
        matchId,
        intervalMs: 25,
        logger: { error: first.reject },
        onTick: first.resolve,
      });
      assert.equal((await standby.control('status')).state, 'standby');
      await assert.rejects(standby.step(), /Another instance/);
      assert.equal((await store.getMatch(matchId)).lastSeq, 0);
      await owner.release();
      assert.equal((await first.promise).seq, 1);
      assert.equal((await standby.control('status')).state, 'running');
    } finally {
      await standby?.stop();
      await owner?.release();
      await pool.query('DELETE FROM matches WHERE id = $1', [matchId]);
      await pool.end();
    }
  },
);

test(
  'PostgreSQL store migration, seed, locked commit, and snapshot replay',
  { skip: !liveDbUrl ? 'Set TEST_DATABASE_URL or DATABASE_URL to run live Postgres test' : false },
  async () => {
    const pool = createPool(liveDbUrl);
    const matchId = `test-${Date.now()}`;
    try {
      await runMigrations(pool);
      await seedDemoMatch(pool);
      await seedDemoMatch(pool, { ...DEMO_MATCH, id: matchId, oversPerInnings: 1 });

      const pgStore = createPgStore(pool);
      const demo = await pgStore.getMatch('demo');
      assert.equal(demo.id, 'demo');

      const sim = startSimulator({
        store: pgStore,
        matchId,
        intervalMs: 60_000,
        pickOutcome: () => ({ kind: 'legal', totalRuns: 1, batterRuns: 1, wicket: false }),
      });
      try {
        assert.equal((await sim.control('pause')).state, 'paused');
        const contender = createPgStore(pool);
        assert.equal(await contender.tryAcquireSimulator(matchId, assert.fail), null);
        await sim.step();
        await sim.step();
      } finally {
        await sim.stop();
      }
      const takeover = await pgStore.tryAcquireSimulator(matchId, assert.fail);
      assert.ok(takeover);
      await takeover.release();

      const replay = await pgStore.getSnapshotAndBallsSince(matchId, 0);
      assert.equal(replay.highestSeq, 2);
      assert.deepEqual(
        replay.balls.map((b) => b.seq),
        [1, 2],
      );

      const jobs = await pool.query(
        'SELECT seq, status FROM commentary_jobs WHERE match_id = $1 ORDER BY seq ASC',
        [matchId],
      );
      assert.deepEqual(jobs.rows, [
        { seq: 1, status: 'pending' },
        { seq: 2, status: 'pending' },
      ]);

      const restarted = createPgStore(pool);
      const single = (match) =>
        computeNextDelivery(match, {
          pickOutcome: () => ({ kind: 'legal', totalRuns: 1, batterRuns: 1, wicket: false }),
        });
      for (let i = 2; i < 11; i++) await restarted.commitNextBall(matchId, single);
      const before = await restarted.getMatch(matchId);
      assert.deepEqual(
        before.recentBalls.map((b) => b.seq),
        [7, 8, 9, 10, 11],
      );
      assert.equal(before.lastResult, null);
      assert.equal((await restarted.getScorecardSnapshot(matchId)).gameBalls.length, 11);
      assert.equal(await restarted.getScorecardSnapshot('missing-' + matchId), null);
      assert.deepEqual((await restarted.getBallsSince(matchId, Number.MAX_SAFE_INTEGER)).balls, []);
      assert.equal(before.strikerIndex, 1);
      assert.equal(before.nonStrikerIndex, 0);
      assert.equal(before.nextBatterIndex, 2);
      await assert.rejects(
        restarted.commitNextBall(matchId, (match) => {
          const transition = single(match);
          transition.result.margin = -1;
          return transition;
        }),
        { code: '23514' },
      );
      assert.deepEqual(await restarted.getMatch(matchId), before);
      assert.deepEqual((await restarted.getBallsSince(matchId, 11)).balls, []);
      // Commit the tying ball on a second connection after the reader sees game 1.
      const concurrentReader = createPgStore({
        async connect() {
          const client = await pool.connect();
          return {
            async query(sql, params) {
              const response = await client.query(sql, params);
              if (sql.includes('FROM matches')) await restarted.commitNextBall(matchId, single);
              return response;
            },
            release: () => client.release(),
          };
        },
      });
      const during = await concurrentReader.getScorecardSnapshot(matchId);
      assert.equal(during.match.lastSeq, 11);
      assert.equal(during.gameBalls.length, 11);
      assert.deepEqual(during.recentResults, []);
      await restarted.commitNextBall(matchId, single);
      const results = await pool.query(
        'SELECT game_number, final_seq, outcome, margin, winner, first_runs, second_runs FROM game_results WHERE match_id=$1',
        [matchId],
      );
      assert.deepEqual(results.rows, [
        {
          game_number: 1,
          final_seq: 12,
          outcome: 'tie',
          margin: 0,
          winner: null,
          first_runs: 6,
          second_runs: 6,
        },
      ]);
      assert.equal((await restarted.getMatch(matchId)).currentGame, 2);
      const next = startSimulator({
        store: restarted,
        matchId,
        intervalMs: 60000,
        pickOutcome: () => ({ kind: 'legal', totalRuns: 1, batterRuns: 1, wicket: false }),
      });
      try {
        for (let i = 13; i < 23; i++) await next.step();
        const final = await next.step();
        assert.equal(final.result.gameNumber, 2);
        assert.equal(final.match.currentGame, 3);
        assert.equal(final.match.lastSeq, 24);
        const snapshot = await restarted.getScorecardSnapshot(matchId);
        assert.deepEqual(snapshot.gameBalls, []);
        assert.deepEqual(
          snapshot.recentResults.map((r) => r.finalSeq),
          [24, 12],
        );
        const summary = await restarted.getMatch(matchId);
        assert.deepEqual(
          summary,
          (await restarted.listMatches()).find((m) => m.id === matchId),
        );
        assert.deepEqual(summary.recentBalls, []);
        assert.deepEqual(summary.lastResult, snapshot.recentResults[0]);
        assert.equal(summary.lastResult.outcome, 'tie');
        const history = await pool.query(
          'SELECT final_seq FROM game_results WHERE match_id=$1 ORDER BY game_number',
          [matchId],
        );
        assert.deepEqual(history.rows, [{ final_seq: 12 }, { final_seq: 24 }]);
      } finally {
        await next.stop();
      }
    } finally {
      await pool.query('DELETE FROM matches WHERE id = $1', [matchId]);
      await pool.end();
    }
  },
);
