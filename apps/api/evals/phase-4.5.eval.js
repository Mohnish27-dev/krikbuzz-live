// Phase 4.5 acceptance evals: the AI innings summary (G2) on real server processes, PostgreSQL
// and Redis, with a fake AI provider. Facts are checked with SQL, not with the app's code.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { TEAM_ROSTERS } from '../src/engine.js';
import { startFakeAi } from './fake-ai.js';
import { createWorld, options } from './server.js';
import { until } from './support.js';

const comment = { json: { line: '{bowler} runs in, {batter} watches it closely: {result}.' } };
const isSummary = (call) => /highlights/.test(JSON.stringify(call.body.response_format ?? {}));
// The ids of the facts the server offers, wherever they stand in the prompt.
function factIds(call) {
  const schema = JSON.stringify(call.body.response_format);
  const offered = /"enum":\s*(\[[^\]]+\])/.exec(schema);
  if (offered) return JSON.parse(offered[1]);
  return [...call.input.matchAll(/"id":\s*"([^"]+)"/g)].map((match) => match[1]);
}
const pick = (ids) => ({
  json: { highlights: ids.map((fact) => ({ fact, line: 'What stood out here: {fact}.' })) },
});
const honest = (call) => pick(factIds(call).slice(0, 3));

async function world(t, reply = honest) {
  const ai = await startFakeAi(t, (call, count) =>
    isSummary(call) ? reply(call, count) : comment,
  );
  const made = await createWorld(t, { aiUrl: ai.url });
  return { ...made, asked: () => ai.calls.filter(isSummary) };
}

const summaries = async (server) => (await server.call('matches/demo/summaries')).body.summaries;
const key = ({ game, innings }) => `${game}-${innings}`;

// Bowls until `count` innings have ended and returns the balls.
async function playInnings(server, count) {
  const balls = [];
  for (let i = 0; i < 40 * count; i += 1) {
    const [ball] = await server.bowl();
    balls.push(ball);
    const seen = new Set(balls.map((b) => `${b.gameNumber}-${b.innings}`));
    if (seen.size > count) return balls;
  }
  throw new Error('The innings never ended');
}

// ---- Correctness ----

test(
  'correctness: each finished innings gets one summary with three true highlights',
  options,
  async (t) => {
    const { start, pool, asked } = await world(t);
    const server = await start();
    const viewer = await server.watch();
    await playInnings(server, 3);
    await until(() => viewer.of('summary').length >= 3, 'three summaries', 20_000);
    await delay(300);
    assert.equal(viewer.of('summary').length, 3, 'none twice');
    assert.equal(asked().length, 3);

    const stored = await summaries(server);
    assert.deepEqual(stored.map(key), ['2-1', '1-2', '1-1'], 'newest first');
    const { rows } = await pool.query(`SELECT game_number, innings, SUM(total_runs)::int AS runs,
      COUNT(*) FILTER (WHERE wicket)::int AS wickets,
      COUNT(*) FILTER (WHERE kind = 'legal')::int AS legal, MAX(seq) AS last,
      array_agg(DISTINCT batter_name) || array_agg(DISTINCT bowler_name) AS names
    FROM balls GROUP BY 1, 2`);
    for (const summary of stored) {
      const row = rows.find((r) => key(summary) === `${r.game_number}-${r.innings}`);
      assert.deepEqual(
        [summary.runs, summary.wickets, summary.seq],
        [row.runs, row.wickets, row.last],
      );
      assert.equal(summary.overs, `${Math.floor(row.legal / 6)}.${row.legal % 6}`);
      assert.equal(summary.highlights.length, 3);
      assert.equal(new Set(summary.highlights).size, 3);
      for (const line of summary.highlights) {
        assert.doesNotMatch(line, /[{}]|undefined|NaN|null/, line);
        for (const { name } of Object.values(TEAM_ROSTERS).flat()) {
          if (line.includes(name)) assert.ok(row.names.includes(name), `${name}: "${line}"`);
        }
      }
    }
    // The batting side of innings 1 and of innings 2 are not the same team.
    assert.notEqual(stored[1].team, stored[2].team);
  },
);

test('correctness: every fact on offer is true', options, async (t) => {
  // Asks for each fact in turn, over as many innings as that takes.
  let turn = 0;
  const { start, pool } = await world(t, (call) => {
    const ids = factIds(call);
    const from = (turn++ * 3) % ids.length;
    return pick([0, 1, 2].map((i) => ids[(from + i) % ids.length]));
  });
  const server = await start();
  await playInnings(server, 4);
  let all = [];
  for (let i = 0; i < 100 && all.length < 4; i += 1) {
    await delay(200);
    all = await summaries(server);
  }
  assert.equal(all.length, 4);
  for (const { game, innings, highlights } of all) {
    const { rows } = await pool.query(
      `SELECT batter_name, bowler_name, over_number, kind, total_runs, batter_runs, wicket
       FROM balls WHERE game_number = $1 AND innings = $2 ORDER BY seq`,
      [game, innings],
    );
    // Every number that can be true of this innings: totals for the side, each player, over
    // and partnership.
    const sum = (list, field) => list.reduce((total, ball) => total + ball[field], 0);
    const legal = rows.filter((ball) => ball.kind === 'legal');
    const real = new Set([
      ...[
        sum(rows, 'total_runs'),
        legal.length,
        rows.filter((b) => b.wicket).length,
        innings,
        game,
      ],
      ...[
        rows.filter((b) => b.batter_runs === 4).length,
        rows.filter((b) => b.batter_runs === 6).length,
      ],
      ...[
        legal.filter((b) => b.total_runs === 0).length,
        sum(rows, 'total_runs') - sum(rows, 'batter_runs'),
      ],
      ...[
        rows.filter((b) => b.batter_runs >= 4).length,
        rows.filter((b) => b.kind === 'wide').length,
      ],
      ...[
        rows.filter((b) => b.kind === 'no-ball').length,
        Math.floor(legal.length / 6),
        legal.length % 6,
      ],
    ]);
    for (const field of ['batter_name', 'bowler_name', 'over_number']) {
      for (const value of new Set(rows.map((ball) => ball[field]))) {
        const own = rows.filter((ball) => ball[field] === value);
        const faced = own.filter((ball) => ball.kind !== 'wide').length;
        const runs = sum(own, 'batter_runs');
        const wickets = own.filter((ball) => ball.wicket).length;
        const conceded = sum(own, 'total_runs');
        for (const n of [faced, runs, wickets, conceded]) real.add(n);
        const bowled = own.filter((ball) => ball.kind === 'legal').length;
        real.add(Math.floor(bowled / 6)).add(bowled % 6);
        if (field === 'over_number') real.add(value);
        if (faced) real.add(Number(((runs * 100) / faced).toFixed(2)));
        if (faced) real.add(Number(((runs * 100) / faced).toFixed(1)));
        if (faced) real.add(Math.round((runs * 100) / faced));
      }
    }
    let stand = [];
    for (const ball of rows) {
      stand.push(ball);
      real.add(sum(stand, 'total_runs')).add(stand.filter((b) => b.kind === 'legal').length);
      if (ball.wicket) stand = [];
    }
    const result = await pool.query('SELECT * FROM game_results WHERE game_number = $1', [game]);
    if (result.rows[0]) {
      const { margin, first_runs: first, second_runs: second } = result.rows[0];
      real
        .add(margin)
        .add(first)
        .add(second)
        .add(first + 1);
    }
    for (const line of highlights) {
      for (const number of line.replace(/[A-Z]\. [A-Za-z ]+/g, '').match(/\d+(\.\d+)?/g) ?? []) {
        const parts = number.split('.').map(Number);
        const known = real.has(Number(number)) || parts.every((part) => real.has(part));
        assert.ok(known, `${number} in "${line}"`);
      }
    }
  }
});

test('correctness: the right people get the credit', options, async (t) => {
  const { start, pool } = await world(t, (call) => {
    const ids = factIds(call);
    const wanted = ['top_scorer', 'most_wickets', 'result'].filter((id) => ids.includes(id));
    return pick([...new Set([...wanted, ...ids])].slice(0, 3));
  });
  const server = await start();
  const viewer = await server.watch();
  await playInnings(server, 4);
  await until(() => viewer.of('summary').length >= 4, 'four summaries', 20_000);
  const leaders = async (player, value, { game, innings }) =>
    (
      await pool.query(
        `WITH each AS (SELECT ${player} AS name, ${value}::int AS n FROM balls
           WHERE game_number = $1 AND innings = $2 GROUP BY 1)
         SELECT name, n FROM each WHERE n > 0 AND n = (SELECT MAX(n) FROM each)`,
        [game, innings],
      )
    ).rows;
  const everyone = Object.values(TEAM_ROSTERS)
    .flat()
    .map(({ name }) => name);
  for (const { summary } of viewer.of('summary')) {
    const text = summary.highlights;
    for (const [line, rows] of [
      [text[0], await leaders('batter_name', 'SUM(batter_runs)', summary)],
      [text[1], await leaders('bowler_name', 'COUNT(*) FILTER (WHERE wicket)', summary)],
    ]) {
      if (rows.length === 0) continue; // No run off the bat, or no wicket: another fact.
      const named = everyone.filter((name) => line.includes(name));
      assert.deepEqual(named.sort(), rows.map(({ name }) => name).sort(), line);
      assert.match(line, new RegExp(`\\b${rows[0].n}\\b`), line);
    }
    if (summary.innings === 1) continue;
    const { rows } = await pool.query('SELECT winner FROM game_results WHERE game_number = $1', [
      summary.game,
    ]);
    assert.ok(
      text.some((line) => (rows[0].winner ? line.includes(rows[0].winner) : /tie/.test(line))),
    );
  }
});

// ---- Edge cases ----

test('edge: each kind of false sentence is refused by its own rule', options, async (t) => {
  // One fault each, in one sentence of three, so removing any one check lets one of them out.
  const lies = [
    'Kohli had a hand in it: {fact}.',
    'All seven of them saw it: {fact}.',
    'The chasing side lost: {fact}.',
    'With plenty of extras: {fact}.',
  ];
  const told = [];
  const { start } = await world(t, (call) => {
    const answer = honest(call);
    // The first answer for each innings lies, and the next is honest.
    if (told.length < lies.length && told.at(-1) !== call.input) {
      told.push(call.input);
      answer.json.highlights[0] = {
        fact: factIds(call).find((id) => id === 'partnership'),
        line: lies[told.length - 1],
      };
      answer.json.highlights[1].fact = 'total';
      answer.json.highlights[2].fact = 'best_over';
    }
    return answer;
  });
  const server = await start();
  const viewer = await server.watch();
  await playInnings(server, lies.length);
  await until(() => viewer.of('summary').length >= lies.length, 'every summary', 30_000);
  assert.equal(told.length, lies.length);
  for (const { summary } of viewer.of('summary')) {
    for (const line of summary.highlights) assert.match(line, /^What stood out here: /, line);
  }
});

test('edge: two servers finding the same unwritten innings ask once', options, async (t) => {
  const { start, asked, pool } = await world(t, async (call) => {
    await delay(700);
    return honest(call);
  });
  const plain = await start({ redis: null });
  await playInnings(plain, 2);
  await plain.kill();
  await pool.query(`UPDATE innings_summaries SET created_at = NOW() - INTERVAL '1 minute'`);
  const [server] = await Promise.all([start(), start()]);
  for (let i = 0; i < 100 && (await summaries(server)).length < 2; i += 1) await delay(200);
  await delay(1000);
  assert.deepEqual((await summaries(server)).map(key), ['1-2', '1-1']);
  assert.equal(asked().length, 2);
});

test('edge: a model that invents, repeats or miscounts gets nothing out', options, async (t) => {
  const lies = [
    (ids) => pick(ids.slice(0, 2)),
    (ids) => pick(ids.slice(0, 4)),
    (ids) => pick([ids[0], ids[0], ids[1]]),
    () => pick(['made-up', 'also-made-up', 'and-this']),
    (ids) => ({
      json: {
        highlights: ids.slice(0, 3).map((fact) => ({ fact, line: 'Kohli made 500: {fact}.' })),
      },
    }),
    (ids) => ({
      json: {
        highlights: ids.slice(0, 3).map((fact) => ({ fact, line: 'A record crowd saw it.' })),
      },
    }),
  ];
  let count = 0;
  const { start } = await world(t, (call) => lies[count++ % lies.length](factIds(call)));
  const server = await start();
  const viewer = await server.watch();
  await playInnings(server, 3);
  await until(() => count >= 12, 'every lie to be told twice', 40_000);
  assert.equal(viewer.of('summary').length, 0);
  assert.deepEqual(await summaries(server), []);
});

test('edge: an innings that ends while nobody can write is summed up later', options, async (t) => {
  const { start, pool } = await world(t);
  const plain = await start({ redis: null });
  await playInnings(plain, 2);
  assert.deepEqual(await summaries(plain), []);
  await plain.kill();
  await pool.query(`UPDATE innings_summaries SET created_at = NOW() - INTERVAL '5 minutes'`);
  const server = await start();
  let found = [];
  for (let i = 0; i < 100 && found.length < 2; i += 1) {
    await delay(200);
    found = await summaries(server);
  }
  assert.deepEqual(found.map(key), ['1-2', '1-1']);
});

test('edge: two servers write each summary once, and all fans get it', options, async (t) => {
  const { start, asked } = await world(t);
  const [first, second] = [await start(), await start()];
  await delay(1000); // Both subscribed.
  const viewers = [await first.watch(), await second.watch()];
  await playInnings(first, 2);
  await until(() => viewers.every((v) => v.of('summary').length >= 2), 'summaries', 20_000);
  await delay(300);
  for (const viewer of viewers) assert.equal(viewer.of('summary').length, 2);
  assert.equal(asked().length, 2);
  assert.equal((await first.call('matches/nope/summaries')).status, 404);
});

// ---- End to end ----

test('e2e: the summary appears on the live page and stays on the scorecard', options, async (t) => {
  const { start } = await world(t);
  const server = await start();
  const browser = await chromium.launch({ executablePath: process.env.BROWSER_EXE });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 360, height: 800 } });
  page.setDefaultTimeout(10_000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`http://${server.origin}/?match=demo`, { timeout: 30_000 });
  await page.locator('.badge.Live').waitFor();
  assert.equal(await page.getByText('What stood out here').count(), 0);
  await playInnings(server, 1);
  await page.getByText('What stood out here').first().waitFor();
  assert.equal(await page.getByText('What stood out here').count(), 3);
  await page.reload();
  await page.locator('.badge.Live').waitFor();
  await page.getByRole('navigation').getByRole('button', { name: 'Scorecard' }).click();
  await page.getByText('What stood out here').first().waitFor();
  const wide = await page.evaluate('document.documentElement.scrollWidth > innerWidth');
  assert.equal(wide, false);
  assert.deepEqual(errors, []);
});
