// Phase 4.3 acceptance evals: AI commentary on real server processes, PostgreSQL and Redis,
// with a fake AI provider. Written from the roadmap checklist and the organiser's rules: one
// line for every ball, from the ball data only, never blocking the live feed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { TEAM_ROSTERS } from '../src/engine.js';
import { startFakeAi } from './fake-ai.js';
import { createWorld, options, withRedis } from './server.js';
import { range, until } from './support.js';

const honest = { json: { line: '{bowler} runs in, {batter} watches it closely: {result}.' } };
const surnames = Object.values(TEAM_ROSTERS)
  .flat()
  .map((player) => player.name);

async function world(t, reply = () => honest, settings = {}) {
  const ai = await startFakeAi(t, reply);
  return { ai, ...(await createWorld(t, { aiUrl: ai.url, ...settings })) };
}

const lines = async (server, since = 0) =>
  (await server.call(`matches/demo/commentary?since=${since}`)).body.commentary;
// The end of an innings also asks for a summary, which is not counted here.
const asked = (ai) =>
  ai.calls.filter((call) => !/highlights/.test(JSON.stringify(call.body.response_format ?? {})));
const seqs = (rows) => rows.map((row) => row.seq);
const statuses = async (pool) =>
  (await pool.query('SELECT status FROM commentary_jobs ORDER BY seq')).rows.map((r) => r.status);

// ---- Correctness ----

test('correctness: every ball gets one line, made of its own facts', options, async (t) => {
  const { start, ai, pool } = await world(t);
  const server = await start();
  const viewer = await server.watch();
  const balls = await server.bowl(20);
  await until(() => viewer.of('commentary').length >= 20, 'twenty lines', 20_000);
  await delay(300);

  const pushed = viewer.of('commentary').sort((a, b) => a.seq - b.seq);
  assert.deepEqual(seqs(pushed), range(1, 20), 'one line per ball, none twice');
  assert.equal(asked(ai).length, 20, 'one request per ball');
  for (const [i, { text }] of pushed.entries()) {
    const ball = balls[i];
    const named = surnames.filter((name) => text.includes(name)).sort();
    assert.deepEqual(named, [ball.batterName, ball.bowlerName].sort(), text);
    assert.doesNotMatch(text, /[{}]/);
    if (ball.wicket) assert.match(text, /out/i);
    else if (ball.batterRuns === 4) assert.match(text, /four/i);
    else if (ball.batterRuns === 6) assert.match(text, /six/i);
    else assert.doesNotMatch(text, /\b(out|four|six)\b/i);
  }
  const stored = await lines(server);
  assert.deepEqual(
    stored,
    pushed.map(({ seq, text }) => ({ seq, text })),
  );
  assert.deepEqual(seqs(await lines(server, 15)), range(16, 20));
  assert.deepEqual(new Set(await statuses(pool)), new Set(['done']));
  const keys = await withRedis((client) => client.keys('krikbuzz:commentary:*'));
  assert.ok(keys.length > 0, 'the work went through the queue');
  // Balls themselves are as before: complete, in order and without commentary fields.
  assert.deepEqual(seqs(viewer.of('ball')), range(1, 20));
});

test('correctness: an AI that never answers does not hold up a ball', options, async (t) => {
  const { start, ai } = await world(t, () => null);
  const server = await start({ env: { SIMULATOR_INTERVAL_MS: '200' } });
  const viewer = await server.watch();
  await until(() => viewer.of('ball').length >= 25, '25 balls', 15_000);
  const balls = viewer.of('ball');
  assert.deepEqual(seqs(balls), range(1, balls.length));
  const gaps = balls
    .slice(1)
    .map((b, i) => Date.parse(b.recordedAt) - Date.parse(balls[i].recordedAt));
  assert.ok(Math.max(...gaps) < 1000, `longest gap ${Math.max(...gaps)} ms`);
  assert.ok(asked(ai).length > 0, 'the AI was asked and is keeping the worker waiting');
  assert.equal(viewer.of('commentary').length, 0);
});

test('correctness: two servers write one line per ball and all fans get it', options, async (t) => {
  const { start, ai } = await world(t);
  const first = await start();
  const second = await start();
  await delay(1000); // Both subscribed.
  const viewers = [await first.watch(), await second.watch()];
  await first.bowl(12);
  await until(() => viewers.every((v) => v.of('commentary').length >= 12), 'lines', 20_000);
  await delay(300);
  for (const viewer of viewers) {
    assert.deepEqual(
      seqs(viewer.of('commentary')).sort((a, b) => a - b),
      range(1, 12),
    );
  }
  assert.equal(asked(ai).length, 12);
});

// ---- Edge cases ----

test('edge: invented names, numbers and events never get out', options, async (t) => {
  const lies = [
    'Kohli smashes {bowler} for 6, {batter} looks on: {result}.',
    '{batter} brings up a century off {bowler}: {result}.',
    '{bowler} to {batter}, his third wicket today: {result}.',
    '{batter} is dropped at slip off {bowler}: {result}.',
    '{bowler} to {batter}, 47 runs needed now: {result}.',
    'What a delivery that was from the big man.',
    '{bowler} to {batter}: {result}. {score} on the board.',
  ];
  let count = 0;
  const { start, pool } = await world(t, () => ({ json: { line: lies[count++ % lies.length] } }));
  const server = await start();
  const viewer = await server.watch();
  await server.bowl(4);
  await until(() => count >= 14, 'several refused answers', 20_000);
  assert.equal(viewer.of('commentary').length, 0);
  assert.deepEqual(await lines(server), []);
  assert.ok((await statuses(pool)).every((status) => status !== 'done'));
});

test('edge: each kind of false line is refused by its own rule', options, async (t) => {
  // Each lie has one fault only, so removing any one check lets one of them out.
  const lies = [
    () => '{bowler} tells Kohli all about {batter}: {result}.',
    () => '{bowler} thinks about seven things, {batter} waits: {result}.',
    ({ batterRuns }) => batterRuns !== 6 && '{batter} hits {bowler} for a six: {result}.',
    ({ batterRuns }) => batterRuns !== 4 && '{batter} hits {bowler} for a four: {result}.',
    ({ wicket }) => !wicket && '{bowler} knows {batter} is out: {result}.',
    ({ kind }) => kind !== 'wide' && '{bowler} to {batter}, wide: {result}.',
  ];
  let lie = null;
  const { start, ai } = await world(t, ({ input }) => {
    const line = lie?.(JSON.parse(input));
    lie = null; // The next answer is honest.
    return line ? { json: { line } } : honest;
  });
  const server = await start();
  const viewer = await server.watch();
  for (const next of lies) {
    const told = asked(ai).length;
    lie = next;
    const [ball] = await server.bowl();
    const pushed = () => viewer.of('commentary').find(({ seq }) => seq === ball.seq);
    await until(pushed, `the line of ball ${ball.seq}`, 20_000);
    assert.match(pushed().text, / runs in, .+ watches it closely: /, `after ${next}`);
    const possible = Boolean(next(ball));
    assert.equal(asked(ai).length - told, possible ? 2 : 1, `the lie was told: ${next}`);
  }
});

test('edge: two servers finding the same unwritten balls ask once for each', options, async (t) => {
  const { start, ai, pool } = await world(t, async () => {
    await delay(700);
    return honest;
  });
  const plain = await start({ redis: null });
  await plain.bowl(8);
  await plain.kill();
  await pool.query(`UPDATE commentary_jobs SET created_at = NOW() - INTERVAL '1 minute'`);
  const [server] = await Promise.all([start(), start()]);
  for (let i = 0; i < 100 && (await lines(server)).length < 8; i += 1) await delay(200);
  await delay(1000);
  assert.deepEqual(seqs(await lines(server)), range(1, 8));
  assert.equal(asked(ai).length, 8);
});

test('edge: lines missed while the AI was down arrive when it is back', options, async (t) => {
  let down = true;
  const { start } = await world(t, () =>
    down ? { status: 429, headers: { 'Retry-After': '1' }, raw: {} } : honest,
  );
  const server = await start();
  const viewer = await server.watch();
  await server.bowl(3);
  await delay(500);
  assert.equal(viewer.of('ball').length, 3);
  assert.deepEqual(await lines(server), []);
  down = false;
  await until(() => viewer.of('commentary').length >= 3, 'the late lines', 45_000);
  assert.deepEqual(seqs(await lines(server)), [1, 2, 3]);
});

test('edge: jobs lost with Redis are found again, the old backlog is not', options, async (t) => {
  const { start, pool, ai } = await world(t);
  // Bowled by a server without Redis: saved in PostgreSQL, never queued.
  const plain = await start({ redis: null });
  await plain.bowl(6);
  assert.match(plain.log, /commentary/i, 'the owner must be told that commentary is off');
  assert.deepEqual(await statuses(pool), Array(6).fill('pending'));
  await plain.kill();
  await pool.query(`UPDATE commentary_jobs SET created_at = NOW() -
    CASE WHEN seq <= 3 THEN INTERVAL '2 hours' ELSE INTERVAL '5 minutes' END`);

  const server = await start();
  let found = [];
  for (let i = 0; i < 200 && found.length < 3; i += 1) {
    await delay(200);
    found = await lines(server);
  }
  await delay(500);
  assert.deepEqual(seqs(await lines(server)), [4, 5, 6]);
  assert.equal(asked(ai).length, 3);
});

test('edge: a dead Redis at the start does not stop the match', options, async (t) => {
  const { start } = await world(t);
  const server = await start({ redis: 'redis://127.0.0.1:1' });
  const viewer = await server.watch();
  await server.bowl(3);
  await until(() => viewer.of('ball').length === 3, 'the balls');
  assert.deepEqual(await lines(server), []);
  assert.ok(server.log.split('\n').length < 60, 'an outage must not flood the log');
});

test('edge: no provider, bad requests', options, async (t) => {
  const { start } = await createWorld(t);
  const server = await start();
  await server.bowl(2);
  assert.deepEqual(await lines(server), []);
  assert.match(server.log, /commentary/i);
  assert.equal((await server.call('matches/nope/commentary')).status, 404);
  for (const since of ['-1', 'x', '1.5']) {
    assert.equal((await server.call(`matches/demo/commentary?since=${since}`)).status, 400);
  }
  assert.deepEqual((await server.call('matches/demo/commentary?since=9007199254740991')).body, {
    commentary: [],
  });
});

// ---- End to end ----

test(
  'e2e: the line shows under its ball, marked as AI, and survives a reload',
  options,
  async (t) => {
    const { start } = await world(t);
    const server = await start();
    const browser = await chromium.launch({ executablePath: process.env.BROWSER_EXE });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 360, height: 800 } });
    page.setDefaultTimeout(8000);
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.goto(`http://${server.origin}/?match=demo`, { timeout: 30_000 });
    await page.locator('.badge.Live').waitFor();
    const [ball] = await server.bowl();
    const row = page.locator('#feed .delivery').first();
    const line = `${ball.bowlerName} runs in, ${ball.batterName} watches it closely`;
    await row.getByText(line).waitFor();
    assert.match(await row.innerText(), /\bAI\b/);
    await page.reload();
    await page.locator('#feed .delivery').first().getByText(line).waitFor();
    const wide = await page.evaluate('document.documentElement.scrollWidth > innerWidth');
    assert.equal(wide, false);
    assert.deepEqual(errors, []);
  },
);
