// Phase 4.1 acceptance evals: fan chat on real server processes, PostgreSQL and Redis, with a
// fake AI provider. Written from the roadmap checklist and the organiser's contract.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { startFakeAi } from './fake-ai.js';
import { createWorld, options, withRedis } from './server.js';
import { until } from './support.js';

const say = (server, fan, text, match = 'demo') =>
  server.call(`matches/${match}/chat`, { token: fan?.token, body: { text } });
const history = async (server, match = 'demo') =>
  (await server.call(`matches/${match}/chat`)).body.messages;
const texts = (messages) => messages.map((message) => message.text);

const redisCount = (key) => withRedis((client) => client.zCard(key));

// Calls a message abusive when it holds "NASTY", the way a real model would for real abuse.
async function chatWorld(t, reply = (call) => ({ json: { abusive: /NASTY/.test(call.input) } })) {
  const ai = await startFakeAi(t, reply);
  const world = await createWorld(t, { aiUrl: ai.url });
  return { ai, ...world };
}

// ---- Correctness ----

test('correctness: the four required answers', options, async (t) => {
  const { start } = await chatWorld(t);
  const server = await start();
  const viewer = await server.watch();
  const fan = await server.signUp('Asha');

  assert.equal((await say(server, null, 'hello')).status, 401);
  const sent = await say(server, fan, 'What a shot!');
  assert.equal(sent.status, 201);
  assert.equal(sent.body.message.text, 'What a shot!');
  assert.equal(sent.body.message.name, 'Asha');
  assert.equal((await say(server, fan, 'you NASTY person')).status, 422);
  for (const text of ['3', '4', '5']) assert.equal((await say(server, fan, text)).status, 201);
  const sixth = await say(server, fan, '6');
  assert.equal(sixth.status, 429);
  const wait = Number(sixth.headers.get('retry-after'));
  assert.ok(Number.isInteger(wait) && wait >= 1 && wait <= 10, `Retry-After ${wait}`);

  await until(() => viewer.of('chat').length >= 4, 'the broadcasts');
  await delay(200);
  const wanted = ['What a shot!', '3', '4', '5'];
  assert.deepEqual(texts(viewer.of('chat').map(({ message }) => message)), wanted);
  assert.deepEqual(texts(await history(server)), wanted);
  assert.ok(viewer.of('chat').every((event) => event.seq === undefined));
});

test('correctness: the limit is a rolling window for each fan', options, async (t) => {
  const { start } = await chatWorld(t);
  const server = await start();
  const [one, two] = [await server.signUp('One'), await server.signUp('Two')];
  const answers = await Promise.all(
    Array.from({ length: 20 }, (_, i) => say(server, one, `m${i}`)),
  );
  const count = (status) => answers.filter((answer) => answer.status === status).length;
  assert.deepEqual([count(201), count(429)], [5, 15]);
  assert.equal((await say(server, two, 'mine')).status, 201);
  // Redis counts by its own clock, which can differ a little from ours, so no exact second.
  await delay(8000);
  assert.equal((await say(server, one, 'too soon')).status, 429);
  await delay(2200);
  // Being refused must not have made the wait longer.
  let answer;
  for (let i = 0; i < 6 && answer?.status !== 201; i += 1) {
    await delay(300);
    answer = await say(server, one, 'again');
  }
  assert.equal(answer.status, 201);
});

test(
  'correctness: a fan on another server sees it live, and history survives',
  options,
  async (t) => {
    const { start, pool } = await chatWorld(t);
    const first = await start();
    const second = await start();
    const viewer = await second.watch();
    // The relay needs a moment to subscribe; a message lost to that is still in the history.
    await delay(1000);
    const fan = await first.signUp('Asha');
    await say(first, fan, 'across');
    await until(() => viewer.of('chat').length === 1, 'the message on the other server');
    // PostgreSQL would give the same answers, so look at who did the counting.
    assert.equal(await redisCount(`krikbuzz:chat:${fan.id}`), 1);
    assert.equal((await pool.query('SELECT 1 FROM chat_limits')).rowCount, 0);
    // One limit for a fan, whichever server they reach.
    const more = await Promise.all(
      Array.from({ length: 8 }, (_, i) => say(i % 2 ? first : second, fan, `n${i}`)),
    );
    assert.equal(more.filter((answer) => answer.status === 201).length, 4);
    await first.kill();
    await second.kill();
    const third = await start();
    assert.equal((await history(third)).length, 5);
  },
);

// ---- Edge cases ----

test('edge: matches are separate rooms and unknown ones answer 404', options, async (t) => {
  const { start, pool } = await chatWorld(t);
  const server = await start();
  await pool.query(
    `INSERT INTO matches (id, title, team_batting, team_bowling) VALUES ('other', 'x', 'A', 'B')`,
  );
  const fan = await server.signUp('Asha');
  const viewer = await server.watch('demo');
  const other = await server.watch('other');
  await say(server, fan, 'only for other', 'other');
  await until(() => other.of('chat').length === 1, 'the message');
  await delay(200);
  assert.equal(viewer.of('chat').length, 0);
  assert.deepEqual(await history(server, 'demo'), []);
  assert.equal((await say(server, fan, 'x', 'nope')).status, 404);
  assert.equal((await server.call('matches/nope/chat')).status, 404);
});

test('edge: bad text is refused without spending the limit or the AI', options, async (t) => {
  const { start, ai } = await chatWorld(t);
  const server = await start();
  const fan = await server.signUp('Asha');
  const bad = [
    undefined,
    null,
    5,
    {},
    ['a'],
    '',
    '   ',
    '\u200b\u0000\n',
    '\u200d\u200c',
    'x'.repeat(241),
  ];
  for (const text of bad) {
    assert.equal((await say(server, fan, text)).status, 400, JSON.stringify(text));
  }
  assert.equal(ai.calls.length, 0);
  assert.equal((await say(server, fan, '🏏'.repeat(240))).status, 201);
});

test('edge: hidden characters go, real writing and markup stay as text', options, async (t) => {
  const { start } = await chatWorld(t);
  const server = await start();
  const fan = await server.signUp('Asha');
  const cases = [
    ['  a \u0000\u0007 b\u202e\n\nc  ', 'a b c'],
    ['<img src=x onerror=alert(1)>', '<img src=x onerror=alert(1)>'],
    ['क्‍या शॉट है 👨‍👩‍👧', 'क्‍या शॉट है 👨‍👩‍👧'],
  ];
  for (const [text, wanted] of cases) {
    const answer = await say(server, fan, text);
    assert.equal(answer.body.message?.text, wanted);
  }
});

test('edge: clear abuse is blocked by the word list, without the AI', options, async (t) => {
  const { start, ai } = await chatWorld(t, () => ({ status: 500, raw: {} }));
  const server = await start();
  const fan = await server.signUp('Asha');
  for (const text of ['fuck you', 'F.U.C.K off', 'fuuuck']) {
    assert.equal((await say(server, fan, text)).status, 422, text);
  }
  assert.equal(ai.calls.length, 0);
});

test('edge: with the AI down nothing unchecked is stored or shown', options, async (t) => {
  let down = true;
  const { start } = await chatWorld(t, () =>
    down ? { status: 429, headers: { 'Retry-After': '1' }, raw: {} } : { json: { abusive: false } },
  );
  const server = await start();
  const viewer = await server.watch();
  const fan = await server.signUp('Asha');
  const refused = await say(server, fan, 'hello');
  assert.equal(refused.status, 503);
  assert.match(refused.body.error, /try again/i);
  assert.deepEqual(await history(server), []);
  assert.equal(viewer.of('chat').length, 0);
  // The score is not affected, and chat comes back by itself.
  await server.bowl();
  await until(() => viewer.of('ball').length === 1, 'a ball');
  down = false;
  await delay(1200);
  assert.equal((await say(server, fan, 'hello again')).status, 201);
});

test(
  'edge: without Redis the limit still holds, and a public history is bare',
  options,
  async (t) => {
    const { start } = await chatWorld(t);
    const server = await start({ redis: null });
    const fan = await server.signUp('Asha');
    const answers = await Promise.all(
      Array.from({ length: 12 }, (_, i) => say(server, fan, `m${i}`)),
    );
    assert.equal(answers.filter((answer) => answer.status === 201).length, 5);
    const [message] = await history(server);
    assert.deepEqual(Object.keys(message).sort(), [
      'createdAt',
      'id',
      'matchId',
      'name',
      'text',
      'userId',
    ]);
  },
);

test('edge: history is the last 50, oldest first', options, async (t) => {
  const { start, pool } = await chatWorld(t);
  const server = await start();
  const fan = await server.signUp('Asha');
  await pool.query(
    `INSERT INTO chat_messages (match_id, user_id, text)
     SELECT 'demo', $1, 'm' || i FROM generate_series(1, 60) i ORDER BY i`,
    [fan.id],
  );
  const messages = texts(await history(server));
  assert.deepEqual([messages.length, messages[0], messages.at(-1)], [50, 'm11', 'm60']);
});

// ---- End to end ----

test('e2e: two fans talk through real browsers', options, async (t) => {
  const { start } = await chatWorld(t);
  // The page needs balls now and then, or it takes the silence for a dead connection.
  const server = await start({ env: { SIMULATOR_INTERVAL_MS: '1000' } });
  const browser = await chromium.launch({ executablePath: process.env.BROWSER_EXE });
  t.after(() => browser.close());
  const errors = [];

  async function open(name) {
    const context = await browser.newContext({ viewport: { width: 360, height: 800 } });
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('dialog', () => errors.push('a message ran as code'));
    await page.goto(`http://${server.origin}/?match=demo`);
    await page.locator('.badge.Live').waitFor();
    await page.getByRole('navigation').getByRole('button', { name: 'Fan chat' }).click();
    if (name) {
      await page.getByRole('button', { name: 'Sign in to chat' }).click();
      await page.getByRole('button', { name: 'Create an account' }).click();
      await page.getByLabel('Email', { exact: true }).fill(`${name.toLowerCase()}@example.test`);
      await page.getByLabel('Password', { exact: true }).fill('password');
      // A name is public too, and the fan is told what is wrong with it.
      await page.getByLabel('Name', { exact: true }).fill('Fuck You');
      await page.getByRole('button', { name: 'Create account', exact: true }).click();
      await page.getByRole('dialog').getByText('Choose another name').waitFor();
      await page.getByLabel('Name', { exact: true }).fill(name);
      await page.getByRole('button', { name: 'Create account', exact: true }).click();
      await page.getByRole('dialog').waitFor({ state: 'detached' });
    }
    const box = page.getByLabel('Chat message');
    const send = async (text) => {
      await box.fill(text);
      await box.press('Enter');
    };
    return { page, box, send, log: page.getByRole('log') };
  }

  const [asha, ravi, guest] = await Promise.all([open('Asha'), open('Ravi'), open()]);
  await asha.send('What a <b>shot</b><img src=x onerror=alert(1)>');
  for (const { log } of [asha, ravi, guest]) {
    await log.getByText('What a <b>shot</b><img src=x onerror=alert(1)>').waitFor();
    assert.equal(await log.getByText('What a').count(), 1);
  }
  await ravi.send('you NASTY person');
  await ravi.page.locator('.chat').getByRole('alert').waitFor();
  assert.equal(await ravi.box.inputValue(), 'you NASTY person');
  assert.equal(await asha.log.getByText('NASTY').count(), 0);

  await guest.page.reload();
  await guest.page.getByRole('navigation').getByRole('button', { name: 'Fan chat' }).click();
  await guest.log.getByText('What a <b>shot</b>').waitFor();
  const wide = await guest.page.evaluate('document.documentElement.scrollWidth > innerWidth');
  assert.equal(wide, false, 'the page must not scroll sideways on a small phone');
  assert.deepEqual(errors, []);
});
