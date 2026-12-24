import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { createClient } from 'redis';
import { WebSocket } from 'ws';
import { createAi } from '../src/ai.js';
import { createApp } from '../src/app.js';
import { createCommentary } from '../src/commentary-queue.js';
import { DEMO_MATCH, createPool, runMigrations, seedDemoMatch } from '../src/db.js';
import { applyDelivery } from '../src/engine.js';
import { SUMMARY_EXAMPLES, summaryPrompt } from '../src/prompts.js';
import { createGatewayProvider } from '../src/providers.js';
import { createRelay } from '../src/relay.js';
import { createPgStore } from '../src/store.js';
import { checkHighlights, inningsFacts } from '../src/summary.js';
import { attachWebSocketHub } from '../src/ws.js';

const LIMIT = { timeout: 40_000 };
const testDbUrl = process.env.TEST_DATABASE_URL;
const redisUrl = process.env.TEST_REDIS_URL;
const needsDb = { ...LIMIT, skip: !testDbUrl && 'Set TEST_DATABASE_URL to run this test' };
const needsRedis = { ...LIMIT, skip: !redisUrl && 'Set TEST_REDIS_URL to run this test' };
const needsBoth = { ...LIMIT, skip: needsDb.skip || needsRedis.skip };

const runsBy = (runs) => ({ kind: 'legal', totalRuns: runs, batterRuns: runs, wicket: false });
const dot = runsBy(0);
const one = runsBy(1);
const four = runsBy(4);
const six = runsBy(6);
const wide = { kind: 'wide', totalRuns: 1, batterRuns: 0, wicket: false };
const noBall = { kind: 'no-ball', totalRuns: 3, batterRuns: 2, wicket: false };
const bowled = { ...dot, wicket: true, dismissalKind: 'bowled' };
const caught = { ...dot, wicket: true, dismissalKind: 'caught' };
const times = (count, outcome) => Array.from({ length: count }, () => outcome);

// An innings counted by hand: 22 for 2 in 2 overs, 14 from the first and 8 from the second.
const COUNTED = [
  ...[four, one, wide, six, bowled, runsBy(2), dot],
  ...[four, dot, caught, noBall, one, dot, dot],
];
const COUNTED_FACTS = [
  ['total', 'total', '22 runs for 2 wickets in 2.0 overs'],
  ['top_scorer', 'top_scorer', 'a top score of 9 runs by R. Sharma'],
  ['strike_rate', 'strike_rate', 'the quickest scoring, by I. Kishan with 6 runs off 2 balls'],
  ['most_wickets', 'most_wickets', '1 wicket each for L. Ferguson and Y. Dayal'],
  ['fours', 'fours', '2 fours off the bat'],
  ['sixes', 'sixes', '1 six off the bat'],
  ['best_over', 'best_over', '14 runs in over 1, the most in any over'],
  ['extras', 'extras', '2 runs in extras'],
  ['partnership', 'partnership', 'a best partnership of 12 runs'],
  ['dots', 'dots', '6 dot balls'],
];

const START = {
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

// The balls the engine makes of these outcomes.
function innings(outcomes, start = START) {
  let match = start;
  return outcomes.map((outcome) => {
    const { ball, nextMatch } = applyDelivery(match, outcome);
    match = nextMatch;
    return ball;
  });
}

const rows = (facts) => facts.map(({ id, kind, text }) => [id, kind, text]);
const textOf = (facts, id) => facts.find((fact) => fact.id === id)?.text;

test('the facts of an innings match a count by hand', () => {
  assert.deepEqual(rows(inningsFacts(innings(COUNTED))), COUNTED_FACTS);
});

test('ties are shared, and facts that do not apply are left out', () => {
  // Two batters with 5 off 2 each.
  const level = inningsFacts(innings([one, four, one, four]));
  assert.equal(
    textOf(level, 'top_scorer'),
    'a shared top score of 5 runs each by R. Sharma and I. Kishan',
  );
  assert.equal(
    textOf(level, 'strike_rate'),
    'the quickest scoring, by R. Sharma with 5 runs off 2 balls and I. Kishan with 5 runs off 2 balls',
  );
  const overs = inningsFacts(innings([four, ...times(5, dot), four, ...times(5, dot)]));
  assert.equal(textOf(overs, 'best_over'), '4 runs in each of overs 1 and 2, the most in any over');

  // No wicket, no six, no four and no extra.
  const quiet = inningsFacts(innings(times(12, one)));
  assert.deepEqual(
    quiet.map((fact) => fact.id),
    ['total', 'top_scorer', 'strike_rate', 'best_over', 'partnership'],
  );
  assert.deepEqual(quiet[0], {
    id: 'total',
    kind: 'no-wicket',
    text: 'a total of 12 runs without loss in 2.0 overs',
  });

  // The emptiest innings there can be still has three facts.
  assert.deepEqual(
    inningsFacts(innings(times(12, dot))).map((fact) => fact.id),
    ['total', 'best_over', 'partnership', 'dots'],
  );
  const allOut = inningsFacts(innings(times(10, bowled)));
  assert.equal(textOf(allOut, 'total'), '0 all out in 1.4 overs');
  assert.equal(allOut[0].kind, 'all-out');
});

test('a second innings says who won, or that it was a tie', () => {
  const balls = innings([six], { ...START, currentInnings: 2, target: 3 });
  const result = (outcome, winner, margin) =>
    inningsFacts(balls, { outcome, winner, margin, firstRuns: 6 }).at(-1);
  assert.deepEqual(result('wickets', 'Mumbai Indians', 10), {
    id: 'result',
    kind: 'chased',
    text: 'a win for Mumbai Indians by 10 wickets',
  });
  assert.deepEqual(result('runs', 'Royal Challengers Bengaluru', 1), {
    id: 'result',
    kind: 'defended',
    text: 'a win for Royal Challengers Bengaluru by 1 run',
  });
  assert.deepEqual(result('tie', null, 0), {
    id: 'result',
    kind: 'tied',
    text: 'a tie, with 6 runs to each side',
  });
});

// ---- The checks on the model's answer ----

const FACTS = inningsFacts(innings(COUNTED));
const answer = (lines, ids = ['total', 'top_scorer', 'dots']) => ({
  highlights: ids.map((fact, i) => ({ fact, line: lines[i] ?? 'Worth noting: {fact}.' })),
});

test('three known, different facts, each with a sentence, are filled in', () => {
  assert.deepEqual(
    checkHighlights(answer(['{fact} set the tone.', 'Built on {fact}!', ' Also: {fact}. ']), FACTS),
    [
      '22 runs for 2 wickets in 2.0 overs set the tone.',
      'Built on a top score of 9 runs by R. Sharma!',
      'Also: 6 dot balls.',
    ],
  );
  const refused = [
    undefined,
    {},
    { highlights: 'three' },
    answer([], ['total', 'dots']),
    answer([], ['total', 'dots', 'fours', 'sixes']),
    answer([], ['total', 'total', 'dots', 'fours']),
    answer([], ['total', 'total', 'dots']),
    answer([], ['total', 'dots', 'made-up']),
    { highlights: [null, null, null] },
    { highlights: answer([]).highlights.map(({ fact }) => ({ fact })) },
  ];
  for (const bad of refused) {
    assert.equal(checkHighlights(bad, FACTS), undefined, JSON.stringify(bad));
  }
});

const KINDS = [
  'total',
  'all-out',
  'no-wicket',
  'top_scorer',
  'strike_rate',
  'most_wickets',
  'fours',
  'sixes',
  'best_over',
  'extras',
  'partnership',
  'dots',
  'chased',
  'defended',
  'tied',
];

// Whether a sentence with these words is accepted for a fact of this kind.
function accepts(words, kind) {
  const facts = [{ id: 'a', kind, text: 'it' }, ...FACTS];
  const lines = answer([`Say ${words}: {fact}.`], ['a', 'top_scorer', 'dots']);
  // The other two sentences hold no claim word, so only the first can be refused.
  return Boolean(checkHighlights(lines, facts));
}

test('the shape of a sentence is checked', () => {
  const check = (line) => Boolean(checkHighlights(answer([line]), FACTS));
  const sized = (length) => `{fact} ${'a'.repeat(length - 7)}`;
  assert.ok(check(sized(160)));
  assert.ok(!check(sized(161)));
  assert.ok(check("Here's the thing - {fact}; truly!"));
  for (const line of [
    'No placeholder at all.',
    '{fact} and {fact}.',
    '{fact} {batter}.',
    '{fact} a brace}',
    '{fact}\nsecond',
    '**{fact}**',
    '"{fact}"',
    "'{fact}'",
    '{fact} see krik.live',
    '{fact} www',
    '{fact} 👏',
    '{fact} 4',
    'Kohli loved it: {fact}.',
    'Virat loved it: {fact}.',
    'A day for Dhoni: {fact}.',
    'Mumbai loved it: {fact}.',
  ]) {
    assert.ok(!check(line), line);
  }
});

test('numbers and what we do not store are refused for every fact', () => {
  const refused = [
    'one',
    'first',
    'seventeen',
    'fifty',
    'half',
    'record',
    'ever',
    'history',
    'season',
    'again',
    'streak',
    'final',
    'last',
    'milestone',
    'unbeaten',
    'not out',
    'caught',
    'lbw',
    'wide',
    'no-ball',
    'review',
    'dropped',
    'cover',
    'point',
    'keeper',
    'yorker',
    'pace',
    'win',
    'lost',
    'defeat',
    'chase',
    'target',
    'defended',
    'fell short',
    'sealed the game',
    'super over',
    'triumphed',
    'over the line',
    'a trio',
    'leg-byes',
    'powerplay',
    'captain',
    'du Plessis',
    'Bengaluru',
  ];
  for (const kind of KINDS) {
    for (const words of refused) assert.ok(!accepts(words, kind), `${words} on ${kind}`);
  }
});

test('a sentence cannot contradict the result it holds', () => {
  const result = { outcome: 'wickets', winner: 'Mumbai Indians', margin: 9, firstRuns: 15 };
  const ball = { gameNumber: 1, innings: 2, overNumber: 1, batterId: 'mm-1', kind: 'legal' };
  const names = { batterName: 'R. Sharma', bowlerId: 'bb-9', bowlerName: 'M. Siraj' };
  const six = { ...ball, ...names, totalRuns: 6, batterRuns: 6, wicket: false };
  const fact = inningsFacts([six], result).at(-1);
  assert.equal(fact.text, 'a win for Mumbai Indians by 9 wickets');
  const says = (line) =>
    Boolean(checkHighlights(answer([line], ['result', 'top_scorer', 'dots']), [fact, ...FACTS]));
  assert.ok(says('It ended with {fact}.'));
  for (const line of [
    'A failed chase: {fact}.',
    'The batting side lost: {fact}.',
    'They never got near the target: {fact}.',
    'The bowlers won it: {fact}.',
    'They took it home: {fact}.',
  ]) {
    assert.ok(!says(line), line);
  }
});

test('a claim word is allowed only for a fact that supports it', () => {
  const claims = {
    four: ['fours'],
    fours: ['fours'],
    six: ['sixes'],
    maximum: ['sixes'],
    boundaries: ['fours', 'sixes'],
    dot: ['dots'],
    extras: ['extras'],
    partnership: ['partnership'],
    'strike rate': ['strike_rate'],
    wicket: ['most_wickets', 'total', 'all-out'],
    out: ['most_wickets', 'all-out'],
    bowled: ['most_wickets', 'all-out', 'best_over', 'dots'],
    'all out': ['all-out'],
    'bowled out': ['all-out'],
    collapse: ['all-out'],
    'without loss': ['no-wicket'],
    tie: ['tied'],
    level: ['tied'],
  };
  for (const [words, kinds] of Object.entries(claims)) {
    for (const kind of KINDS) {
      assert.equal(accepts(words, kind), kinds.includes(kind), `${words} on ${kind}`);
    }
  }
});

test('ordinary sentences are not refused', () => {
  const lines = [
    'What stood out here',
    'Standing out in this effort',
    'A high point of the innings',
    'The talking point',
    'This helped set the pace',
    'Adding to the final total',
    'The side will remember this',
    'Runs that kept the scoreboard moving',
    'The bowlers made their mark',
    'A big moment in the match',
    'The biggest story of the overs',
  ];
  for (const kind of KINDS) {
    const facts = ['a', 'b', 'c'].map((id) => ({ id, kind, text: `fact ${id}` }));
    for (const words of lines) {
      const same = Array(3).fill(`${words}: {fact}.`);
      assert.ok(checkHighlights(answer(same, ['a', 'b', 'c']), facts), `${words} on ${kind}`);
    }
  }
});

test('the examples in the prompt pass the checks for every kind of fact', () => {
  for (const kind of KINDS) {
    const facts = ['a', 'b', 'c'].map((id) => ({ id, kind, text: `fact ${id}` }));
    const highlights = checkHighlights(answer(SUMMARY_EXAMPLES, ['a', 'b', 'c']), facts);
    assert.ok(highlights, kind);
    assert.equal(highlights[2], 'Fact c, and that deserves a mention.');
  }
});

test('the prompt offers the facts and a schema strict providers accept', () => {
  const { system, input, schema, schemaName } = summaryPrompt(FACTS);
  assert.deepEqual(
    JSON.parse(input).facts,
    FACTS.map(({ id, text }) => ({ id, fact: text })),
  );
  assert.deepEqual(
    schema.properties.highlights.items.properties.fact.enum,
    FACTS.map((fact) => fact.id),
  );
  assert.doesNotMatch(JSON.stringify(schema), /anyOf|minItems|maxItems|null/);
  assert.equal(schemaName, 'summary');
  assert.match(system, /three/);
});

// ---- With PostgreSQL ----

async function until(condition) {
  const deadline = Date.now() + 15_000;
  while (!(await condition())) {
    assert.ok(Date.now() < deadline, `gave up waiting for ${condition}`);
    await delay(10);
  }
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

// A database of its own for each test: the sweep reads every match in it.
async function database(t) {
  const name = `krik_summary_${randomUUID().replaceAll('-', '')}`;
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

  async function bowl(outcomes, matchId = 'demo') {
    for (const outcome of outcomes) {
      await store.commitNextBall(matchId, (match) => applyDelivery(match, outcome));
    }
  }
  async function summaryRows() {
    const found = await pool.query(
      `SELECT match_id, game_number, innings, team, final_seq, status, attempts
       FROM innings_summaries ORDER BY match_id, final_seq`,
    );
    return found.rows;
  }
  return { pool, store, running, bowl, summaryRows };
}

test('the ball that ends an innings makes its row, and no other ball does', needsDb, async (t) => {
  const db = await database(t);
  await db.bowl(COUNTED.slice(0, -1));
  assert.deepEqual(await db.summaryRows(), []);
  await db.bowl(COUNTED.slice(-1)); // the overs are used up
  await db.bowl(times(10, caught)); // all out, which also ends the game
  await db.bowl(times(12, dot)); // game 2: the teams have swapped once more
  await db.bowl([one]); // the target of 1 is chased
  await db.bowl([...times(11, dot), four, ...times(11, dot), four]); // game 3: a tie

  const MI = 'Mumbai Indians';
  const RCB = 'Royal Challengers Bengaluru';
  const found = await db.summaryRows();
  assert.deepEqual(
    found.map((row) => [row.game_number, row.innings, row.team, row.final_seq, row.status]),
    [
      [1, 1, MI, 14, 'pending'],
      [1, 2, RCB, 24, 'pending'],
      [2, 1, MI, 36, 'pending'],
      [2, 2, RCB, 37, 'pending'],
      [3, 1, MI, 49, 'pending'],
      [3, 2, RCB, 61, 'pending'],
    ],
  );

  // Facts come from that innings' own balls, though the match has moved on.
  const first = await db.store.getSummaryJob('demo', 1, 1);
  assert.equal(first.result, null);
  assert.deepEqual(rows(inningsFacts(first.balls, first.result)), COUNTED_FACTS);
  const factsOf = async (game) => {
    const job = await db.store.getSummaryJob('demo', game, 2);
    return inningsFacts(job.balls, job.result).at(-1).text;
  };
  assert.equal(await factsOf(1), `a win for ${MI} by 22 runs`);
  assert.equal(await factsOf(2), `a win for ${RCB} by 10 wickets`);
  assert.equal(await factsOf(3), 'a tie, with 4 runs to each side');
  assert.equal(await db.store.getSummaryJob('demo', 9, 1), null);
});

test('the row is written together with the ball, or not at all', needsDb, async (t) => {
  const db = await database(t);
  await db.bowl(times(11, one));
  await db.pool.query('ALTER TABLE innings_summaries ADD CHECK (final_seq < 0)');
  await assert.rejects(db.bowl([one]));
  const { rows: left } = await db.pool.query('SELECT COUNT(*)::int AS balls FROM balls');
  assert.equal(left[0].balls, 11);
});

test('each match gets its own rows and summaries', needsDb, async (t) => {
  const db = await database(t);
  await seedDemoMatch(db.pool, { ...DEMO_MATCH, id: 'other' });
  await db.bowl(times(12, one));
  await db.bowl(times(12, four), 'other');
  const job = await db.store.getSummaryJob('demo', 1, 1);
  assert.equal(inningsFacts(job.balls)[0].text, 'a total of 12 runs without loss in 2.0 overs');

  const saved = await db.store.saveSummary('demo', 1, 1, ['a', 'b', 'c']);
  assert.equal(saved.runs, 12);
  assert.equal(await db.store.saveSummary('demo', 1, 1, ['d', 'e', 'f']), null, 'only once');
  assert.deepEqual(await db.store.listSummaries('demo'), [saved]);
  assert.deepEqual(await db.store.listSummaries('other'), []);
  assert.deepEqual(await db.store.listPendingSummaries(0, 50), [
    { matchId: 'other', game: 1, innings: 1 },
  ]);
});

test('the route returns the newest four finished summaries', needsDb, async (t) => {
  const db = await database(t);
  await db.bowl(COUNTED);
  // Five more innings, which also gives games and innings with other numbers in them.
  for (let i = 0; i < 5; i += 1) await db.bowl(times(12, dot));
  const origin = await listen(t, http.createServer(createApp({ store: db.store, logger: null })));
  const get = async (matchId) => {
    const response = await fetch(`http://${origin}/api/matches/${matchId}/summaries`);
    return { status: response.status, body: await response.json() };
  };
  assert.deepEqual((await get('demo')).body, { summaries: [] });
  assert.equal((await get('nope')).status, 404);

  for (const [game, side] of [
    [1, 1],
    [1, 2],
    [2, 1],
    [2, 2],
    [3, 1],
  ]) {
    await db.store.saveSummary('demo', game, side, ['a', 'b', 'c']);
  }
  const { summaries } = (await get('demo')).body;
  assert.deepEqual(
    summaries.map((summary) => `${summary.game}-${summary.innings}`),
    ['3-1', '2-2', '2-1', '1-2'],
  );
  await db.pool.query(`UPDATE innings_summaries SET status = 'pending', highlights = NULL
    WHERE NOT (game_number = 1 AND innings = 1)`);
  assert.deepEqual((await get('demo')).body.summaries, [
    {
      game: 1,
      innings: 1,
      team: 'Mumbai Indians',
      runs: 22,
      wickets: 2,
      overs: '2.0',
      highlights: ['a', 'b', 'c'],
      seq: 14,
    },
  ]);
});

// ---- The worker, with Redis ----

const goodSummary = (ids) => ({
  highlights: ids.slice(0, 3).map((fact) => ({ fact, line: 'Worth noting: {fact}.' })),
});

// A real AI service whose only provider is a local fake gateway. It writes commentary lines
// too. reply(ids) returns the summary answer, { status } or null to hang.
async function fakeAi(t) {
  const fake = { summaryCalls: 0, skipped: 0, reply: goodSummary };
  const server = http.createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    const { name, schema } = JSON.parse(body).response_format.json_schema;
    let value = { line: '{bowler} to {batter}: {result}.' };
    if (name === 'summary') {
      fake.summaryCalls += 1;
      value = await fake.reply(schema.properties.highlights.items.properties.fact.enum);
    }
    if (!value) return;
    response.writeHead(value.status ?? 200, { 'Content-Type': 'application/json' });
    const message = { content: JSON.stringify(value) };
    response.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message }] }));
  });
  const url = `http://${await listen(t, server)}`;
  const provider = createGatewayProvider({ url, apiKey: 'secret-key', model: 'm' });
  // The clock can be moved, to end a provider's cooldown without waiting for it.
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
  const commentary = createCommentary({
    store: db.store,
    redisUrl,
    logger: null,
    publish: () => {},
    publishSummary: (matchId, summary) => published.push({ matchId, ...summary }),
    sweepMs: 100,
    minAgeMs: 0,
    backoffMs: 50,
    ...options,
  });
  let closed;
  const close = () => (closed ??= commentary.close());
  db.running.push(close);
  return { ...commentary, close, published };
}

// No sweep, so only the enqueued job can write the summary.
const noSweep = { sweepMs: 60_000, minAgeMs: 60_000 };

test('an enqueued innings is summed up and published once', needsBoth, async (t) => {
  const db = await database(t);
  const fake = await fakeAi(t);
  const prefix = prefixFor(t);
  const first = start(db, { ai: fake.ai, prefix, ...noSweep });
  const second = start(db, { ai: fake.ai, prefix, ...noSweep });
  await db.bowl(COUNTED);
  await delay(300); // adding is skipped until the queue's connection is ready
  for (const instance of [first, second, first]) instance.enqueueSummary('demo', 1, 1);
  const published = () => [...first.published, ...second.published];
  await until(() => published().length === 1);
  first.enqueueSummary('demo', 1, 1); // a late duplicate
  await delay(300);
  assert.equal(fake.summaryCalls, 1);
  assert.deepEqual(published(), [
    {
      matchId: 'demo',
      game: 1,
      innings: 1,
      team: 'Mumbai Indians',
      runs: 22,
      wickets: 2,
      overs: '2.0',
      highlights: [
        'Worth noting: 22 runs for 2 wickets in 2.0 overs.',
        'Worth noting: a top score of 9 runs by R. Sharma.',
        'Worth noting: the quickest scoring, by I. Kishan with 6 runs off 2 balls.',
      ],
      seq: 14,
    },
  ]);
  const { matchId, ...summary } = published()[0];
  assert.deepEqual(await db.store.listSummaries(matchId), [summary]);
});

test('two queues writing one innings save and publish it once', needsBoth, async (t) => {
  const db = await database(t);
  const fake = await fakeAi(t);
  // Both queues must have asked before either gets an answer.
  fake.reply = async (ids) => {
    await until(() => fake.summaryCalls === 2);
    return goodSummary(ids);
  };
  await db.bowl(times(12, one));
  const first = start(db, { ai: fake.ai, prefix: prefixFor(t) });
  const second = start(db, { ai: fake.ai, prefix: prefixFor(t) });
  await until(() => first.published.length + second.published.length === 1);
  await delay(300);
  assert.equal(first.published.length + second.published.length, 1);
});

test('an innings that ended with no job is swept up after a restart', needsBoth, async (t) => {
  const db = await database(t);
  const fake = await fakeAi(t);
  await db.bowl(times(12, one)); // committed, and the process died before enqueueing
  await db.bowl(times(12, dot));
  const instance = start(db, { ai: fake.ai, prefix: prefixFor(t), sweepMs: 60_000 });
  await until(() => instance.published.length === 2);
  assert.deepEqual(instance.published.map((summary) => summary.innings).sort(), [1, 2]);
});

test('an AI outage leaves the row pending until the AI is back', needsBoth, async (t) => {
  const db = await database(t);
  const fake = await fakeAi(t);
  fake.reply = () => ({ status: 500 });
  await db.bowl(times(12, one));
  const instance = start(db, { ai: fake.ai, prefix: prefixFor(t) });
  await until(() => fake.summaryCalls >= 2);
  await delay(600); // the job's retries and more sweeps
  const [row] = await db.summaryRows();
  assert.deepEqual([row.status, row.attempts], ['pending', 0]);
  assert.equal(instance.published.length, 0);

  fake.reply = goodSummary;
  fake.skipped = 60_000;
  await until(() => instance.published.length === 1);
});

test('five answers that fail the checks give the innings up', needsBoth, async (t) => {
  const db = await database(t);
  const fake = await fakeAi(t);
  fake.reply = (ids) => goodSummary(ids.slice(0, 2));
  await db.bowl(times(12, one));
  const instance = start(db, { ai: fake.ai, prefix: prefixFor(t) });
  await until(async () => (await db.summaryRows())[0].status === 'failed');
  const calls = fake.summaryCalls;
  await delay(400);
  assert.equal(fake.summaryCalls, calls, 'a failed innings is not tried again');
  assert.equal((await db.summaryRows())[0].attempts, 5);
  assert.equal(instance.published.length, 0);
});

test('the sweep leaves innings older than an hour alone', needsDb, async (t) => {
  const db = await database(t);
  await db.bowl(times(12, one));
  assert.equal((await db.store.listPendingSummaries(0, 50)).length, 1);
  assert.deepEqual(await db.store.listPendingSummaries(60_000, 50), [], 'too new to be swept');
  await db.pool.query("UPDATE innings_summaries SET created_at = NOW() - INTERVAL '61 minutes'");
  assert.deepEqual(await db.store.listPendingSummaries(0, 50), []);
});

test('a summary reaches the fans of both instances, and junk does not', needsRedis, async (t) => {
  const matchId = `test-${randomUUID()}`;
  const warnings = [];
  const instance = async () => {
    const server = http.createServer();
    const hub = attachWebSocketHub(server, {
      store: { getSnapshotAndBallsSince: async () => ({ match: {}, highestSeq: 0, balls: [] }) },
    });
    const logger = { warn: (line) => warnings.push(line), log() {}, error() {} };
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
    return { relay, received: () => messages.slice(1) };
  };
  const first = await instance();
  const second = await instance();
  const publisher = createClient({ url: redisUrl });
  await publisher.connect();
  t.after(() => publisher.destroy());
  const channel = `krikbuzz:match:${matchId}`;
  // Until both instances are subscribed. PUBLISH returns the number of subscribers.
  await until(async () => (await publisher.publish(`${channel}x`, '{}')) >= 2);

  const summary = {
    game: 1,
    innings: 2,
    team: 'Mumbai Indians',
    runs: 4,
    wickets: 0,
    overs: '0.1',
    highlights: ['a', 'b', 'c'],
    seq: 13,
  };
  first.relay.publishSummary(matchId, summary);
  await until(() => second.received().length === 1);
  assert.deepEqual(first.received(), [{ type: 'summary', summary }]);
  assert.deepEqual(second.received(), [{ type: 'summary', summary }]);

  const junk = [
    { ...summary, seq: '13' },
    { ...summary, team: undefined },
    { ...summary, highlights: ['a', 'b'] },
    { ...summary, highlights: ['a', 'b', 3] },
    undefined,
  ];
  for (const bad of junk) {
    await publisher.publish(
      channel,
      JSON.stringify({ from: 'other', type: 'summary', summary: bad }),
    );
  }
  // Each of the two instances drops each one. The probes above were on another channel.
  const dropped = () => warnings.filter((line) => line.includes(`"${channel}"`));
  await until(() => dropped().length === junk.length * 2);
  assert.equal(second.received().length, 1);
});
