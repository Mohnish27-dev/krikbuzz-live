// Phase 5.2 acceptance evals: every screen exists, has an address and does its job. A real
// browser, server process parts and PostgreSQL. Written from the roadmap checklist.
// Needs TEST_DATABASE_URL and a browser (see BROWSER_EXE).
/* global document, history, innerHeight */
import test from 'node:test';
import assert from 'node:assert/strict';
import { lowContrast, noSidewaysScroll, settled, staticDir, useBrowser } from './browser.js';
import { startServer, startMatch, options as pgOptions, out, run, until, wide } from './support.js';

const options = { ...pgOptions, timeout: 90_000 };
const light = { timeout: 90_000 };
const open = useBrowser();
const SCREENS = {
  scorecard: 'Scorecard',
  commentary: 'Commentary',
  predict: 'Predict',
  leaderboard: 'Leaderboard',
  chat: 'Fan chat',
  ask: 'Ask the match',
};

const nav = (page, name) => page.getByRole('navigation').getByRole('button', { name, exact: true });
const screenOf = (page) => new URL(page.url()).searchParams.get('screen');
const live = (page) => page.locator('.badge.Live').waitFor();
const text = async (page, selector = 'main') =>
  (await page.locator(selector).innerText()).replace(/\s+/g, ' ');

async function signUp(page, { name = 'Asha', email, password = 'password' }) {
  const dialog = page.getByRole('dialog');
  if (!(await dialog.getByLabel('Name', { exact: true }).count())) {
    await dialog.getByRole('button', { name: 'Create an account' }).click();
  }
  await dialog.getByLabel('Name', { exact: true }).fill(name);
  await dialog.getByLabel('Email', { exact: true }).fill(email);
  await dialog.getByLabel('Password', { exact: true }).fill(password);
  await dialog.getByRole('button', { name: 'Create account', exact: true }).click();
}

test(
  'correctness: the landing page previews the live match and leads into it',
  light,
  async (t) => {
    const { origin, bowl, hub } = await startServer(t, { staticDir });
    await bowl();
    const { page, errors } = await open(t, `http://${origin}/`);
    await live(page);
    assert.equal(await page.getByRole('heading', { level: 1 }).count(), 1);
    assert.match(await text(page), /1\/0/);
    await bowl('demo', run(4)); // The preview is live, not a picture of the first load.
    await page.getByText('5/0').first().waitFor();
    const sockets = hub.wss.clients.size;
    await page
      .getByRole('button', { name: /watch live/i })
      .first()
      .click();
    await page.locator('#feed .delivery').first().waitFor();
    assert.equal(new URL(page.url()).searchParams.get('match'), 'demo');
    assert.equal(await page.locator('.badge.Live').count(), 1);
    assert.equal(hub.wss.clients.size, sockets, 'entering opens no second connection');
    await page.goBack();
    await page
      .getByRole('button', { name: /watch live/i })
      .first()
      .waitFor();
    assert.deepEqual(errors, []);
  },
);

test('correctness: every screen has its own address, a reload and Back work', light, async (t) => {
  const { origin, bowl } = await startServer(t, { staticDir });
  await bowl();
  const { page, errors } = await open(t, `http://${origin}/?match=demo`);
  await live(page);
  for (const [screen, name] of Object.entries(SCREENS)) {
    await nav(page, name).click();
    assert.equal(screenOf(page), screen);
    assert.equal(await nav(page, name).getAttribute('aria-current'), 'page');
    assert.match(await page.title(), new RegExp(name, 'i'));
    await page.reload();
    await live(page);
    assert.equal(await nav(page, name).getAttribute('aria-current'), 'page', `${name} reloaded`);
  }
  const before = await page.evaluate(() => history.length);
  await nav(page, 'Ask the match').click();
  assert.equal(await page.evaluate(() => history.length), before, 'the open screen again');
  await page.goBack();
  await until(() => screenOf(page) === 'chat', 'Back');
  assert.equal(await nav(page, 'Fan chat').getAttribute('aria-current'), 'page');
  await page.goto(`http://${origin}/?match=demo&screen=nonsense`);
  await live(page);
  assert.equal(await nav(page, 'Live').getAttribute('aria-current'), 'page');
  assert.deepEqual(errors, []);
});

test('correctness: scorecard and commentary cover the whole match so far', options, async (t) => {
  const match = await startMatch(t, { overs: 1, staticDir });
  await match.bowl(run(4), wide, out, run(6), run(1), run(0), run(2)); // 14/1, innings over.
  await match.bowl(run(1), run(0));
  const url = `http://${match.origin}/?match=${match.id}`;
  const { page } = await open(t, `${url}&screen=scorecard`);
  await live(page);
  await page.getByRole('button', { name: /1st/ }).click();
  const card = await text(page);
  assert.match(card, /14\/1/);
  assert.match(card, /Extras ?1 /);
  assert.match(card, /Fall of wickets.*5\/1/i);
  // Worked out by hand from the balls above: R B 4s 6s SR, and O R W Econ.
  const rows = (await page.locator('main tr').allInnerTexts()).map((r) => r.replace(/\s+/g, ' '));
  for (const [name, figures] of [
    ['R. Sharma', '4 2 1 0 200.00'],
    ['I. Kishan', '2 2 0 0 100.00'],
    ['S. Yadav', '7 2 0 1 350.00'],
    ['L. Ferguson', '1.0 14 1 14.00'],
  ]) {
    const row = rows.find((r) => r.startsWith(name));
    assert.ok(row?.trim().endsWith(' ' + figures), `${name}: ${row}`);
  }
  await page.goto(`${url}&screen=commentary`);
  await live(page);
  assert.equal(await page.locator('#feed .delivery').count(), 9, 'both innings');
  assert.equal(await page.locator('#feed .overHeading').count(), 2);
  await page.getByLabel('Filter deliveries').selectOption('Wickets');
  assert.equal(await page.locator('#feed .delivery').count(), 1);
});

test('correctness: the forms explain each mistake at its field', options, async (t) => {
  const match = await startMatch(t, { staticDir });
  const { page } = await open(t, `http://${match.origin}/`);
  await live(page);
  let posts = 0;
  page.on('request', (request) => (posts += request.url().includes('/api/auth/') ? 1 : 0));
  await page.getByRole('button', { name: 'Sign in', exact: true }).first().click();
  const dialog = page.getByRole('dialog');
  await signUp(page, { name: '  ', email: 'not-an-email', password: 'short' });
  for (const label of ['Name', 'Email', 'Password']) {
    const field = dialog.getByLabel(label, { exact: true });
    assert.equal(await field.getAttribute('aria-invalid'), 'true', label);
    const ids = (await field.getAttribute('aria-describedby')).split(' ');
    const words = await Promise.all(ids.map((id) => page.locator(`[id="${id}"]`).innerText()));
    assert.ok(words.join('').length > 5, `${label} says what is wrong`);
  }
  assert.equal(
    await dialog.getByLabel('Name', { exact: true }).evaluate((e) => e === document.activeElement),
    true,
  );
  assert.equal(posts, 0, 'nothing is sent while a field is wrong');

  const email = `${match.id}-asha@example.test`;
  await signUp(page, { email });
  await dialog.waitFor({ state: 'detached' });
  await page.getByText(/asha/i).first().waitFor();
  assert.equal(new URL(page.url()).search, '', 'signing in on the landing page stays there');

  await page.getByRole('button', { name: 'Asha', exact: true }).click();
  await page.getByRole('button', { name: 'Sign out' }).click();
  await page.getByRole('button', { name: 'Sign in', exact: true }).first().click();
  await signUp(page, { email }); // The address is taken.
  await dialog.locator('[aria-invalid="true"]').waitFor();
  assert.equal(
    await dialog.getByLabel('Email', { exact: true }).getAttribute('aria-invalid'),
    'true',
  );
  assert.match(await dialog.innerText(), /already exists/i);

  await dialog.getByRole('button', { name: 'Back to sign in' }).click();
  await dialog.getByLabel('Password', { exact: true }).fill('wrong-password');
  await dialog.getByRole('button', { name: 'Sign in', exact: true }).click();
  await dialog.getByText(/invalid email or password/i).waitFor();
  await dialog.getByLabel('Password', { exact: true }).fill('password');
  await dialog.getByRole('button', { name: 'Sign in', exact: true }).click();
  await dialog.waitFor({ state: 'detached' });
  await page.getByRole('button', { name: 'Asha', exact: true }).waitFor();
});

test('correctness: the leaderboard shows rankings and the own performance', options, async (t) => {
  const match = await startMatch(t, { overs: 4, staticDir });
  const [rival] = await match.signUp(1, () => 'Rival');
  const { page } = await open(t, `http://${match.origin}/?match=${match.id}&screen=predict`);
  await live(page);
  await page.getByRole('button', { name: /sign in to predict/i }).click();
  await signUp(page, { email: `${match.id}-me@example.test` });
  const lock = async (over, bucket) => {
    await page.getByText(new RegExp(`Locks when over ${over} starts`)).waitFor();
    await page.locator('.choices button', { hasText: bucket }).click();
    await page.getByRole('button', { name: 'Lock prediction' }).click();
    await page.getByRole('button', { name: 'Prediction locked' }).waitFor();
  };
  await lock(1, '0–5');
  await rival.predict(1, 1, '11+');
  await match.bowl(...Array(6).fill(run(0))); // Exact: 10.
  await lock(2, '6–10');
  await match.bowl(...Array(6).fill(run(0))); // Next to it: 3.
  await lock(3, '0–5');
  await nav(page, 'Leaderboard').click();
  const own = page.locator('.panel', {
    has: page.getByRole('heading', { name: /your performance/i }),
  });
  await page.waitForFunction(() =>
    /your performance[^]*\b13\b/i.test(document.querySelector('main').innerText),
  );
  const words = (await own.innerText()).replace(/\s+/g, ' ');
  assert.match(words, /exact[^\d]*1|1[^\d]*exact/i);
  assert.match(words, /waiting[^\d]*1|1[^\d]*waiting/i);
  assert.match(await text(page), /#1.*Asha.*#2.*Rival/);
});

test('correctness: Ask the match keeps a conversation across screens', light, async (t) => {
  const { origin, bowl } = await startServer(t, { staticDir, store: await askStore() });
  await bowl('demo', run(6));
  const { page } = await open(t, `http://${origin}/?match=demo&screen=ask`);
  await live(page);
  for (const question of ['Who is the highest run scorer?', 'How many sixes have been hit?']) {
    await page.getByRole('textbox', { name: 'Ask the match' }).fill(question);
    await page.keyboard.press('Enter');
    await page
      .locator('.response', { hasText: question })
      .filter({ hasText: /match 1/i })
      .waitFor();
  }
  await nav(page, 'Live').click();
  await nav(page, 'Ask the match').click();
  const pairs = await page.locator('.response').allInnerTexts();
  assert.equal(pairs.length, 2);
  assert.match(pairs[0], /highest run scorer/);
  assert.match(pairs[1], /sixes/);
});

// The in-memory store has no scorecard snapshot, which the answers are worked out from.
async function askStore() {
  const { createStore } = await import('./support.js');
  const store = createStore();
  store.getScorecardSnapshot = async (id) => ({
    match: await store.getMatch(id),
    gameBalls: (await store.getBallsSince(id, 0)).balls,
    recentResults: [],
  });
  return store;
}

test('correctness: an admin runs the simulator from the dashboard', options, async (t) => {
  const match = await startMatch(t, { staticDir });
  const calls = [];
  const { page, errors } = await adminPage(t, match, calls);
  await page
    .getByText(/running/i)
    .first()
    .waitFor();
  await page.getByRole('button', { name: /^pause/i }).click();
  await page
    .getByText(/paused/i)
    .first()
    .waitFor();
  await page.getByRole('button', { name: /bowl one ball/i }).click();
  await page.locator('.score strong:text-is("4/0")').first().waitFor();
  await page.getByRole('button', { name: /^resume/i }).click();
  await page
    .getByText(/running/i)
    .first()
    .waitFor();
  assert.ok(
    calls.includes('pause') && calls.includes('step') && calls.includes('resume'),
    calls.join(),
  );
  assert.deepEqual(errors, []);
});

// A server whose simulator is reachable through the API, and a page signed in as `role`.
async function adminPage(t, match, calls, role = 'admin') {
  const { createApp } = await import('../src/app.js');
  const { attachWebSocketHub } = await import('../src/ws.js');
  const { startSimulator } = await import('../src/simulator.js');
  const http = await import('node:http');
  const { signJwt } = await import('../src/auth.js');
  const { DEMO_MATCH, createPool, seedDemoMatch } = await import('../src/db.js');
  const { createPgStore } = await import('../src/store.js');
  // A pool of its own: the match's pool closes first and would wait for this simulator.
  const pool = createPool(process.env.TEST_DATABASE_URL);
  const store = createPgStore(pool);
  const id = `${match.id}-admin`;
  await seedDemoMatch(pool, { ...DEMO_MATCH, id });
  let hub;
  let simulator;
  const server = http.createServer(
    createApp({
      store,
      staticDir,
      jwtSecret: 'evals-only-secret',
      logger: null,
      getSimulator: () => ({
        control: (action) => {
          calls.push(action);
          return simulator.control(action);
        },
      }),
    }),
  );
  hub = attachWebSocketHub(server, { store, logger: { error() {} } });
  simulator = startSimulator({
    store,
    hub,
    matchId: id,
    intervalMs: 3_600_000,
    pickOutcome: () => run(4),
    logger: { error() {}, warn() {} },
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await simulator.stop();
    await hub.close();
    server.closeAllConnections();
    server.close();
    await pool.query('DELETE FROM matches WHERE id = $1', [id]);
    await pool.end();
  });
  const [fan] = await match.signUp(1, () => 'Boss');
  await match.pool.query('UPDATE users SET role = $1 WHERE id = $2', [role, fan.id]);
  const token = signJwt({ sub: fan.id, name: 'Boss', role }, 'evals-only-secret', {
    expiresInSeconds: 600,
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const opened = await open(t, `${origin}/api/health`);
  await opened.page.evaluate(
    (profile) => sessionStorage.setItem('krik-user', JSON.stringify(profile)),
    { id: fan.id, name: 'Boss', email: 'boss@example.test', role, token },
  );
  await opened.page.goto(`${origin}/?match=${encodeURIComponent(id)}&screen=admin`);
  await live(opened.page);
  return opened;
}

test('edge: a fan sees no admin entry, and the address alone gives nothing', options, async (t) => {
  const match = await startMatch(t, { staticDir });
  const calls = [];
  const { page, errors } = await adminPage(t, match, calls, 'fan');
  await page
    .getByText(/admins?\b/i)
    .first()
    .waitFor();
  assert.equal(await nav(page, 'Admin').count(), 0);
  assert.equal(await page.getByRole('button', { name: /bowl one ball/i }).count(), 0);
  // A profile edited by hand shows the controls at most; the server still refuses.
  await page.evaluate(() => {
    const profile = JSON.parse(sessionStorage.getItem('krik-user'));
    sessionStorage.setItem('krik-user', JSON.stringify({ ...profile, role: 'admin' }));
  });
  await page.reload();
  await live(page);
  await page.getByRole('alert').first().waitFor();
  assert.deepEqual(calls, []);
  assert.deepEqual(errors, []);
});

test('edge: an expired session is explained on every screen', options, async (t) => {
  const match = await startMatch(t, { staticDir });
  const [fan] = await match.signUp(1, () => 'Old');
  const { page, errors } = await open(t, `http://${match.origin}/api/health`);
  for (const screen of ['live', 'predict', 'leaderboard', 'chat', 'admin']) {
    await page.evaluate(
      (id) =>
        sessionStorage.setItem(
          'krik-user',
          JSON.stringify({
            id,
            name: 'Old',
            email: 'o@example.test',
            role: 'admin',
            token: 'a.b.c',
          }),
        ),
      fan.id,
    );
    await page.goto(`http://${match.origin}/?match=${match.id}&screen=${screen}`);
    await live(page);
    await page.getByRole('button', { name: 'Sign in', exact: true }).first().waitFor();
    const notice = page.getByText(/session (has )?expired/i).first();
    await notice.waitFor();
    const { y } = await notice.boundingBox();
    assert.ok(y > 0 && y < 700, `${screen}: the notice is ${y}px down a phone screen`);
  }
  assert.deepEqual(errors, []);
});

for (const colorScheme of ['light', 'dark']) {
  test(`edge: every screen fits and is readable (${colorScheme})`, light, async (t) => {
    const { origin, bowl } = await startServer(t, { staticDir });
    await bowl();
    await bowl('demo', { kind: 'legal', totalRuns: 0, batterRuns: 0, wicket: true });
    const { page } = await open(t, `http://${origin}/`, { colorScheme, reducedMotion: 'reduce' });
    for (const query of ['', ...Object.keys(SCREENS).map((s) => `?match=demo&screen=${s}`)]) {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(`http://${origin}/${query}`);
      await live(page);
      await settled(page);
      assert.deepEqual((await lowContrast(page)).found, [], query);
      await noSidewaysScroll(page, [320, 390, 800, 1360]);
    }
  });
}

test('edge: on a phone each screen starts with its own content in view', light, async (t) => {
  const { origin, bowl } = await startServer(t, { staticDir });
  await bowl();
  const { page } = await open(t, `http://${origin}/?match=demo`);
  await live(page);
  for (const [screen, name] of Object.entries(SCREENS)) {
    await nav(page, name).click();
    const top = await page
      .locator('.columns .panel')
      .first()
      .evaluate((e) => e.getBoundingClientRect().top / innerHeight);
    assert.ok(top < 0.5, `${screen} starts at ${Math.round(top * 100)}% of the screen`);
    await page.locator('.badge.Live').waitFor();
  }
});
