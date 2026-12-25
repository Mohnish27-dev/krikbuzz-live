// Functions passed to the page run in the browser, where these exist.
/* global window, document, sessionStorage, history, location */
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import http from 'node:http';
import { fileURLToPath, URL } from 'node:url';
import process from 'node:process';
import { chromium } from 'playwright';
import { createApp } from '../../api/src/app.js';
import { hashPassword, signJwt } from '../../api/src/auth.js';
import { attachWebSocketHub } from '../../api/src/ws.js';
import { applyDelivery } from '../../api/src/engine.js';
import { DEMO_MATCH } from '../../api/src/db.js';

const SECRET = 'test-only';
const SCREENS = [
  ['live', 'Live'],
  ['scorecard', 'Scorecard'],
  ['commentary', 'Commentary'],
  ['predict', 'Predict'],
  ['leaderboard', 'Leaderboard'],
  ['chat', 'Fan chat'],
  ['ask', 'Ask the match'],
  ['admin', 'Admin'],
];
const TOP = 'Who is the highest run scorer?';
const SIXES = 'How many sixes have been hit?';

let browser;
before(async () => {
  browser = await chromium.launch({ executablePath: process.env.BROWSER_EXE });
});
after(() => browser?.close());

// The real engine, app and hub over arrays. An innings and a half has been bowled.
function memoryStore({ predictions = [] } = {}) {
  let match = {
    ...DEMO_MATCH,
    oversPerInnings: 2,
    currentGame: 1,
    currentInnings: 1,
    runs: 0,
    wickets: 0,
    legalBalls: 0,
    lastSeq: 0,
    strikerIndex: 0,
    nonStrikerIndex: 1,
    nextBatterIndex: 2,
    bowlerIndex: 0,
    target: null,
    updatedAt: new Date().toISOString(),
  };
  const balls = [];
  const users = [];
  const current = () => balls.filter((ball) => ball.gameNumber === match.currentGame);
  function bowl(runs) {
    const delivery = { kind: 'legal', totalRuns: runs, batterRuns: runs, wicket: false };
    const { ball, nextMatch } = applyDelivery(match, delivery);
    const event = { ...ball, seq: balls.length + 1, recordedAt: new Date().toISOString() };
    balls.push(event);
    match = { ...match, ...nextMatch, lastSeq: event.seq, updatedAt: event.recordedAt };
    return event;
  }
  for (let i = 0; i < 12; i++) bowl(4);
  for (let i = 0; i < 3; i++) bowl(1);
  const since = (seq) => balls.filter((ball) => ball.seq > seq);
  const store = {
    getMatch: (id) => (id === DEMO_MATCH.id ? match : null),
    getBallsSince: (_, seq) => ({ balls: since(seq) }),
    getSnapshotAndBallsSince: (id, seq) =>
      id === DEMO_MATCH.id ? { match, highestSeq: match.lastSeq, balls: since(seq) } : null,
    getScorecardSnapshot: () => ({ match, gameBalls: current(), recentResults: [] }),
    getLeaderboard: (_, userId) => ({
      game: match.currentGame,
      asOf: match.lastSeq,
      players: 1,
      entries: [],
      lastGame: null,
      me: userId ? { userId, name: 'Asha', rank: 4, points: 13, predictions: 3 } : null,
    }),
    listPredictions: () => predictions,
    listChatMessages: () => [],
    listCommentary: () => [],
    listSummaries: () => [],
    listAiUsage: () => [],
    findUserByEmail: (email) => users.find((u) => u.email === email),
    createUser: ({ email, passwordHash, name, role }) => {
      const user = { id: String(users.length + 1), email, name, role };
      users.push({ ...user, passwordHash });
      return user;
    },
  };
  return { store, users, bowl };
}

const profile = (role = 'fan', expiresInSeconds = 3600) => ({
  id: '1',
  name: 'Asha',
  email: 'asha@example.test',
  role,
  token: signJwt({ sub: '1', name: 'Asha', role }, SECRET, { expiresInSeconds }),
});

async function setup(t, options = {}) {
  const { path = '/?match=demo', stored, routes = [], ready = '.badge.Live' } = options;
  const data = memoryStore(options);
  const server = http.createServer(
    createApp({
      store: data.store,
      jwtSecret: SECRET,
      staticDir: fileURLToPath(new URL('../dist/', import.meta.url)),
      logger: null,
    }),
  );
  const hub = attachWebSocketHub(server, { store: data.store, logger: { error() {} } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const context = await browser.newContext({
    viewport: options.viewport ?? { width: 390, height: 844 },
    reducedMotion: 'reduce',
    // Routes are faked here, which a service worker would answer around.
    serviceWorkers: 'block',
  });
  t.after(async () => {
    server.closeAllConnections();
    await context.close();
    await hub.close();
    server.close();
  });
  const page = await context.newPage();
  page.setDefaultTimeout(7000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  t.after(() => assert.deepEqual(errors, []));
  let sockets = 0;
  page.on('websocket', () => sockets++);
  const sent = [];
  page.on('request', (request) => {
    if (request.method() === 'POST') sent.push(new URL(request.url()).pathname);
  });
  if (stored)
    await page.addInitScript((value) => {
      // Once, so that signing out is not undone by a reload.
      if (!sessionStorage.getItem('seeded'))
        sessionStorage.setItem('krik-user', JSON.stringify(value));
      sessionStorage.setItem('seeded', '1');
    }, stored);
  for (const route of routes) await page.route(...route);
  const origin = 'http://127.0.0.1:' + server.address().port;
  await page.goto(origin + path);
  const see = (selector) => page.locator(selector).first().waitFor();
  if (ready) await see(ready);
  const button = (name) => page.getByRole('button', { name, exact: true }).first();
  const click = (name) => button(name).click();
  const at = () => page.evaluate(() => location.pathname + location.search);
  const heading = () => page.locator('h1').textContent();
  function publish(runs) {
    hub.publishBall(DEMO_MATCH.id, data.bowl(runs));
  }
  const focused = () => page.evaluate(() => document.activeElement.tagName);
  return {
    ...data,
    page,
    origin,
    see,
    button,
    click,
    at,
    heading,
    publish,
    focused,
    sent,
    sockets: () => sockets,
  };
}

test('the landing page shows the live score and enters the match on the same connection', async (t) => {
  const { page, see, click, at, heading, publish, sockets } = await setup(t, { path: '/' });
  assert.equal(await heading(), 'Watch the match. Call the next over.');
  assert.equal(await page.locator('h1').count(), 1);
  assert.equal(await page.title(), 'Home · Krikbuzz Live');
  await see('.preview .score strong:text-is("3/0")');
  await see('.preview .score strong:text-is("48/0")');
  await see('.preview .equation:has-text("46 runs")');
  assert.equal(await page.locator('.preview .recent .ball').count(), 3);
  publish(1);
  await see('.preview .score strong:text-is("4/0")');
  await click('Watch live');
  assert.equal(await at(), '/?match=demo');
  await see('.hero .score strong:text-is("4/0")');
  publish(1);
  await see('.hero .score strong:text-is("5/0")');
  await click('Krikbuzz home');
  assert.equal(await at(), '/');
  await see('.preview .score strong:text-is("5/0")');
  assert.equal(sockets(), 1);
});

test('the four cards and the header lead straight to their screens', async (t) => {
  const { page, see, click, at, focused } = await setup(t, { path: '/' });
  for (const [name, screen] of [
    ['Predict', 'predict'],
    ['Fan chat', 'chat'],
    ['Ask the match', 'ask'],
    ['Leaderboard', 'leaderboard'],
  ]) {
    await page.locator('.feature:has-text("' + name + '")').click();
    await see('.columns[data-screen="' + screen + '"]');
    assert.equal(await at(), '/?match=demo&screen=' + screen);
    // The card is gone, so the focus moves to the page's heading and not to the page.
    assert.equal(await focused(), 'H1');
    await click('Krikbuzz home');
    await see('.preview');
  }
  // From home, the header leads into the demo match too, and marks nothing before that.
  assert.equal(await page.locator('header [aria-current]').count(), 0);
  await page.getByRole('navigation').getByRole('button', { name: 'Scorecard' }).click();
  assert.equal(await at(), '/?match=demo&screen=scorecard');
});

test('every screen has an address that survives a reload, and names itself', async (t) => {
  const { page, see, at, heading, origin } = await setup(t, { stored: profile('admin') });
  for (const [screen, name] of SCREENS) {
    await page.getByRole('navigation').getByRole('button', { name, exact: true }).click();
    const address = screen === 'live' ? '/?match=demo' : '/?match=demo&screen=' + screen;
    assert.equal(await at(), address);
    await page.goto(origin + address);
    await see('.badge.Live');
    await see('.columns[data-screen="' + screen + '"]');
    assert.equal(await heading(), name + ' · RCB v MI');
    assert.equal(await page.title(), name + ' · RCB 3/0 · Krikbuzz Live');
    assert.deepEqual(await page.locator('nav [aria-current="page"]').allTextContents(), [name]);
    const box = await page.locator('nav [aria-current="page"]').boundingBox();
    assert.ok(box.height >= 40, name + ' is ' + box.height + ' px high');
  }
});

test('Back and Forward move through the screens, and an open screen adds nothing', async (t) => {
  const { page, see, click, at } = await setup(t, { path: '/' });
  const entries = () => page.evaluate(() => history.length);
  await click('Watch live');
  await click('Scorecard');
  await click('Commentary');
  const before = await entries();
  await click('Commentary');
  assert.equal(await entries(), before);
  await page.goBack();
  await see('.columns[data-screen="scorecard"]');
  await page.goBack();
  await see('.columns[data-screen="live"]');
  await page.goBack();
  await see('.preview');
  assert.equal(await at(), '/');
  await page.goForward();
  await see('.columns[data-screen="live"]');
  await page.goForward();
  await see('.columns[data-screen="scorecard"]');
});

test('an unknown screen is Live, and an unknown match says so', async (t) => {
  const { page, see, click, at, heading, origin } = await setup(t, {
    path: '/?match=demo&screen=bogus',
  });
  await see('.columns[data-screen="live"]');
  assert.equal(await heading(), 'Live · RCB v MI');
  await page.goto(origin + '/?match=nothing&screen=chat');
  await see('h1:text-is("Match not found")');
  assert.equal(await page.title(), 'Match not found · Krikbuzz Live');
  // No sample match stands in for a wrong address.
  assert.equal(await page.locator('.hero, .badge').count(), 0);
  await click('Watch the demo match');
  assert.equal(await at(), '/?match=demo');
  await see('.badge.Live');
});

test('a phone shows a slim score away from Live, and a desktop the whole one', async (t) => {
  const { page, see, click } = await setup(t);
  const shown = (selector) => page.locator(selector).isVisible();
  assert.ok((await shown('.rates')) && (await shown('.hero .recent')));
  await click('Scorecard');
  await see('.columns[data-screen="scorecard"]');
  assert.ok(!(await shown('.rates')) && !(await shown('.hero .recent')));
  assert.ok((await shown('.hero .badge')) && (await shown('.equation')));
  const top = (await page.locator('.columns').boundingBox()).y;
  assert.ok(top < 400, 'the scorecard starts at ' + top);
  await page.setViewportSize({ width: 1280, height: 860 });
  assert.ok((await shown('.rates')) && (await shown('.hero .recent')));
});

test('Commentary holds every ball of the match, both innings, with a filter', async (t) => {
  const { page, see, click } = await setup(t);
  assert.equal(await page.locator('.delivery').count(), 12);
  await click('Commentary');
  await see('.columns[data-screen="commentary"]');
  assert.equal(await page.locator('.delivery').count(), 15);
  assert.deepEqual(await page.locator('.overHeading').allTextContents(), [
    'RCB innings · Over 1 · 3 runs',
    'MI innings · Over 2 · 24 runs',
    'MI innings · Over 1 · 24 runs',
  ]);
  assert.equal(await page.getByRole('button', { name: 'Show more deliveries' }).count(), 0);
  await page.getByLabel('Filter deliveries').selectOption('Boundaries');
  assert.equal(await page.locator('.delivery').count(), 12);
});

const PASSWORD = 'test-password';

test('the account form says what is wrong at each field, before asking the server', async (t) => {
  const { page, click, sent } = await setup(t);
  await click('Sign in');
  await click('Create an account');
  const dialog = page.getByRole('dialog');
  const field = (name) => dialog.getByLabel(name, { exact: true });
  const said = async (name) => {
    const input = field(name);
    const ids = (await input.getAttribute('aria-describedby')) ?? '';
    return {
      invalid: await input.getAttribute('aria-invalid'),
      text: ids ? await page.locator('[id="' + ids + '"]').textContent() : null,
    };
  };
  assert.deepEqual(await said('Password'), { invalid: null, text: 'At least 8 characters' });
  await field('Name').fill('Asha');
  await field('Password').fill('short');
  await dialog.locator('.primary').click();
  assert.deepEqual(await said('Name'), { invalid: null, text: null });
  assert.deepEqual(await said('Email'), {
    invalid: 'true',
    text: 'A valid email address is required',
  });
  assert.equal((await said('Password')).text, 'Password must be at least 8 characters long');
  const isFocused = (name) => field(name).evaluate((el) => el === document.activeElement);
  await page.waitForFunction(() => document.activeElement.name === 'email');
  assert.ok(await isFocused('Email'));
  // Corrected fields stop complaining as they are typed.
  await field('Email').fill('asha@example.test');
  assert.deepEqual(await said('Email'), { invalid: null, text: null });
  await field('Password').fill(PASSWORD);
  assert.deepEqual(await said('Password'), { invalid: null, text: 'At least 8 characters' });
  await field('Name').fill('   ');
  assert.equal((await said('Name')).text, 'Name is required');
  assert.deepEqual(sent, []);

  const reveal = dialog.getByRole('button', { name: 'Show password' });
  assert.equal(await field('Password').getAttribute('type'), 'password');
  await reveal.click();
  assert.equal(await field('Password').getAttribute('type'), 'text');
  assert.equal(await reveal.getAttribute('aria-pressed'), 'true');

  // The server's own refusal of a name lands on the name.
  await field('Name').fill('Fuck You');
  await dialog.locator('.primary').click();
  await dialog.getByText('Choose another name').waitFor();
  assert.equal((await said('Name')).text, 'Choose another name');
  await page.waitForFunction(() => document.activeElement.name === 'name');

  await click('Back to sign in');
  assert.equal(await field('Email').inputValue(), 'asha@example.test');
  assert.equal(await field('Password').inputValue(), '');
  assert.equal(await dialog.locator('[aria-invalid]').count(), 0);
});

test('server answers show where they belong, and one form is sent once', async (t) => {
  const { page, click, users, sent } = await setup(t);
  users.push({
    id: '7',
    name: 'Taken',
    email: 'taken@example.test',
    role: 'fan',
    passwordHash: await hashPassword(PASSWORD),
  });
  await click('Sign in');
  const dialog = page.getByRole('dialog');
  const email = dialog.getByLabel('Email', { exact: true });
  await email.fill('taken@example.test');
  await dialog.getByLabel('Password', { exact: true }).fill('wrong-password');
  await dialog.locator('.primary').click();
  await dialog.getByRole('alert').waitFor();
  assert.equal(await dialog.getByRole('alert').textContent(), 'Invalid email or password');

  await click('Create an account');
  await dialog.getByLabel('Name', { exact: true }).fill('Asha');
  await dialog.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await dialog.locator('.primary').click();
  await dialog.getByText('An account with this email already exists').waitFor();
  assert.equal(await email.getAttribute('aria-invalid'), 'true');

  await page.route('**/api/auth/signup', (route) => route.abort());
  await email.fill('asha@example.test');
  await dialog.locator('.primary').click();
  await dialog.getByText('Could not reach the server.').waitFor();

  await page.unroute('**/api/auth/signup');
  let release;
  const held = new Promise((resolve) => (release = resolve));
  await page.route('**/api/auth/signup', async (route) => {
    await held;
    await route.continue();
  });
  sent.length = 0;
  const submit = dialog.locator('.primary');
  await submit.click();
  await dialog.getByText('Please wait…').waitFor();
  assert.equal(await submit.getAttribute('aria-disabled'), 'true');
  await submit.click({ force: true });
  await email.press('Enter');
  release();
  await dialog.waitFor({ state: 'detached' });
  assert.deepEqual(sent, ['/api/auth/signup']);
});

test('the other form stays closed while an answer is on its way', async (t) => {
  const { page, click } = await setup(t);
  let release;
  const held = new Promise((resolve) => (release = resolve));
  await page.route('**/api/auth/signup', async (route) => {
    await held;
    const details = { name: 'Choose another name' };
    await route.fulfill({ status: 400, json: { error: 'Validation failed', details } });
  });
  await click('Sign in');
  await click('Create an account');
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Name', { exact: true }).fill('Asha');
  await dialog.getByLabel('Email', { exact: true }).fill('asha@example.test');
  await dialog.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await dialog.locator('.primary').click();
  await dialog.getByText('Please wait…').waitFor();
  await dialog.locator('.link').click({ force: true });
  release();
  await dialog.getByText('Choose another name').waitFor();
  assert.equal(await page.evaluate(() => document.activeElement.name), 'name');
  await dialog.locator('.link').click();
  await dialog.locator('h2:text-is("Sign in")').waitFor();
});

test('closing the dialog while signing in leaves the fan signed out', async (t) => {
  const { page, click, users } = await setup(t);
  const passwordHash = await hashPassword(PASSWORD);
  users.push({ id: '7', name: 'Asha', email: 'asha@example.test', role: 'fan', passwordHash });
  let release;
  const held = new Promise((resolve) => (release = resolve));
  await page.route('**/api/auth/login', async (route) => {
    await held;
    await route.continue();
  });
  await click('Sign in');
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Email', { exact: true }).fill('asha@example.test');
  await dialog.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await dialog.locator('.primary').click();
  await dialog.getByText('Please wait…').waitFor();
  await click('Close');
  const answered = page.waitForResponse('**/api/auth/login');
  release();
  assert.equal((await answered).status(), 200);
  await (await answered).finished();
  // Time for the page to have used the answer, if it were going to.
  await delay(100);
  assert.equal(await page.locator('.login span').textContent(), 'Sign in');
  assert.equal(await page.evaluate(() => sessionStorage.getItem('krik-user')), null);
});

test('a pasted password that is too long is refused, not cut short', async (t) => {
  const { page, click, sent } = await setup(t);
  await click('Sign in');
  await click('Create an account');
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Name', { exact: true }).fill('Asha');
  await dialog.getByLabel('Email', { exact: true }).fill('asha@example.test');
  const password = dialog.getByLabel('Password', { exact: true });
  await password.focus();
  await page.keyboard.insertText('p'.repeat(140));
  await dialog.locator('.primary').click();
  await dialog.getByText('Password must be at most 128 characters long').waitFor();
  assert.deepEqual(sent, []);
});

test('signing in from the landing page stays there, and the focus is not lost', async (t) => {
  const { page, click, see, at, users, focused } = await setup(t, { path: '/' });
  users.push({
    id: '7',
    name: 'Boss',
    email: 'boss@example.test',
    role: 'admin',
    passwordHash: await hashPassword(PASSWORD),
  });
  await click('Sign in or create account');
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Email', { exact: true }).fill('boss@example.test');
  await dialog.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await dialog.locator('.primary').click();
  await see('.welcome:has-text("Welcome, Boss")');
  assert.equal(await at(), '/');
  assert.equal(await focused(), 'H1');
  // The role the server gave is kept for the tab, so the admin screen is offered.
  await click('Watch live');
  await page.reload();
  await see('.moreScreens button:has-text("Admin")');
});

test('the dialog says why it opened', async (t) => {
  const { page, click } = await setup(t, { path: '/?match=demo&screen=chat' });
  await click('Sign in to chat');
  assert.equal(await page.locator('dialog h2').textContent(), 'Sign in to chat');
  await click('Close');
  await page.locator('.login').click();
  assert.equal(await page.locator('dialog h2').textContent(), 'Sign in');
});

test('a stored profile without a role is a fan', async (t) => {
  const { page } = await setup(t, { stored: { ...profile('fan'), role: undefined } });
  assert.equal(await page.locator('.login span').textContent(), 'Asha');
  assert.equal(await page.locator('.moreScreens button').count(), 2);
});

test('a stored profile with broken content counts as signed out', async (t) => {
  const { page } = await setup(t, { stored: { ...profile('fan'), name: { first: 'Asha' } } });
  assert.equal(await page.locator('.login span').textContent(), 'Sign in');
});

const mine = (over, status, points, game = 1) => ({
  game,
  innings: 1,
  over,
  bucket: '0-5',
  status,
  points,
});

test('Your performance counts this match, and void overs count for nothing', async (t) => {
  const predictions = [
    mine(1, 'scored', 10),
    mine(2, 'scored', 3),
    mine(3, 'scored', 0),
    mine(4, 'void', null),
    mine(5, 'pending', null),
    mine(6, 'scored', 10, 9),
  ];
  const { page, see } = await setup(t, {
    path: '/?match=demo&screen=leaderboard',
    stored: profile(),
    predictions,
  });
  await see('.stats dd:text-is("#4")');
  const stats = await page
    .locator('.stats div')
    .evaluateAll((rows) => rows.map((row) => [...row.children].map((c) => c.textContent)));
  assert.deepEqual(stats, [
    ['Rank', '#4'],
    ['Points', '13'],
    ['Overs scored', '3'],
    ['Exact hits', '1'],
    ['Near hits', '1'],
    ['Still waiting', '1'],
  ]);
});

test('Your performance invites a guest and a newcomer, and never invents zeros', async (t) => {
  const path = '/?match=demo&screen=leaderboard';
  const guest = await setup(t, { path });
  await guest.click('Sign in to see your performance');
  assert.equal(
    await guest.page.locator('dialog h2').textContent(),
    'Sign in to see your performance',
  );
  const newcomer = await setup(t, { path, stored: profile() });
  await newcomer.see('.performance p:has-text("No predictions in match 1 yet")');
  await newcomer.click('Make a prediction');
  assert.equal(await newcomer.at(), '/?match=demo&screen=predict');
  const failing = await setup(t, {
    path,
    stored: profile(),
    routes: [['**/predictions', (route) => route.fulfill({ status: 500, json: { error: 'x' } })]],
  });
  await failing.see('.performance p:has-text("Could not load your predictions")');
  assert.equal(await failing.page.locator('.stats').count(), 0);
});

test('the conversation is shared by Live and the Ask screen, and survives moving', async (t) => {
  const { page, see, click, at } = await setup(t);
  const settled = () => see('.ask .prompt[aria-disabled="false"]');
  const questions = () => page.locator('.response b').allTextContents();
  assert.equal(await page.getByRole('button', { name: 'Open conversation' }).count(), 0);
  await click(TOP);
  await settled();
  await click(SIXES);
  await settled();
  assert.deepEqual(await questions(), [SIXES]);
  await page.getByRole('textbox', { name: 'Ask the match' }).fill('half typed');
  await click('Open conversation');
  assert.equal(await at(), '/?match=demo&screen=ask');
  assert.deepEqual(await questions(), [TOP, SIXES]);
  assert.equal(
    await page.getByRole('textbox', { name: 'Ask the match' }).inputValue(),
    'half typed',
  );
});

test('an answer that arrives on another screen is in the conversation on return', async (t) => {
  let release;
  const held = new Promise((resolve) => (release = resolve));
  const route = [
    '**/ask',
    async (request) => {
      await held;
      await request.continue();
    },
  ];
  const { page, see, click } = await setup(t, { routes: [route] });
  await click(TOP);
  await click('Scorecard');
  const answered = page.waitForResponse((r) => r.url().endsWith('/ask'));
  release();
  await (await answered).finished();
  await click('Ask the match');
  await see('.response:has-text("in Match 1")');
});

test('a failure for the last match says nothing in the new one', async (t) => {
  let release;
  const held = new Promise((resolve) => (release = resolve));
  let first = true;
  const route = [
    '**/ask',
    async (request) => {
      if (!first) return request.continue();
      first = false;
      await held;
      await request.fulfill({ status: 500, json: { error: 'Too late' } });
    },
  ];
  const { page, see, click, publish } = await setup(t, { routes: [route] });
  await click(TOP);
  // Enough sixes to win the chase.
  for (let i = 0; i < 8; i++) publish(6);
  await see('.meta:has-text("Match 2")');
  await click(SIXES);
  await see('.response b:text-is("' + SIXES + '")');
  const late = page.waitForResponse((r) => r.status() === 500);
  release();
  await (await late).finished();
  // Nothing should happen, so give it a moment in which it could.
  await delay(300);
  assert.equal(await page.locator('.ask [role="alert"]').count(), 0);
  assert.equal(await page.getByRole('textbox', { name: 'Ask the match' }).inputValue(), '');
});

test('the conversation keeps 30 pairs and scrolls inside its panel only', async (t) => {
  const { page, see, button } = await setup(t, { path: '/?match=demo&screen=ask' });
  for (let i = 0; i < 31; i++) {
    // The first is another question, so that it can be seen to have gone.
    await button(i ? SIXES : TOP).click();
    await see('.ask .prompt[aria-disabled="false"]');
  }
  assert.equal(await page.locator('.response').count(), 30);
  assert.equal(await page.locator('.response:has-text("' + TOP + '") b').count(), 0);
  const box = page.locator('.conversation');
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.evaluate(() => (document.querySelector('.conversation').scrollTop = 0));
  // Sent by script, which does not scroll the page as a click would.
  await page.locator('.ask form').evaluate((form) => {
    form.closest('.ask').querySelectorAll('.prompt')[0].click();
  });
  await see('.ask .prompt[aria-disabled="false"]');
  await page.waitForFunction(() => document.querySelector('.conversation').scrollTop > 0);
  assert.equal(await page.evaluate(() => window.scrollY), 0);
  const inView = await box.evaluate((element) => {
    const outer = element.getBoundingClientRect();
    const newest = element.querySelector('.response:last-child').getBoundingClientRect();
    return newest.top >= outer.top - 1 && newest.bottom <= outer.bottom + 1;
  });
  assert.ok(inView);
});

test('an expired session leaves every screen standing, and says why', async (t) => {
  for (const [screen, name] of SCREENS) {
    const { page, see } = await setup(t, {
      path: '/?match=demo&screen=' + screen,
      stored: profile('admin', -60),
    });
    await see('.login:has-text("Sign in")');
    await see('.columns[data-screen="' + screen + '"]');
    const notice = page.getByRole('alert').filter({ hasText: 'Your session expired.' });
    await notice.waitFor();
    // In view on a phone, at the top of the screen and after reading down to its end.
    for (const y of [0, 5000]) {
      await page.evaluate((top) => window.scrollTo(0, top), y);
      const box = await notice.boundingBox();
      assert.ok(box.y >= 0 && box.y + box.height < 700, `${screen} at ${y}: ${box.y}`);
    }
    assert.equal(await page.locator('h1').textContent(), name + ' · RCB v MI');
  }
});

test('every screen stands in the preview, without the API', async (t) => {
  const route = ['**/api/matches/demo', (request) => request.abort()];
  for (const [screen] of SCREENS) {
    const { see } = await setup(t, {
      path: '/?match=demo&screen=' + screen,
      routes: [route],
      stored: profile('admin'),
      ready: '.badge.Preview',
    });
    await see('.columns[data-screen="' + screen + '"] .panel');
  }
  const landing = await setup(t, { path: '/', routes: [route], ready: '.badge.Preview' });
  await landing.see('.preview .retry:has-text("Local simulation")');
});

test('the landing page holds a long name at 320 px', async (t) => {
  const { page } = await setup(t, {
    path: '/',
    viewport: { width: 320, height: 700 },
    stored: { ...profile(), name: 'W'.repeat(80) },
  });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320);
});
