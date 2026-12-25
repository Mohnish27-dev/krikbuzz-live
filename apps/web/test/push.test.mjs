// Functions passed to the page run in the browser, where these exist.
/* global window, document, navigator, localStorage, sessionStorage, Notification, PushManager, self, atob, btoa, DOMException, BroadcastChannel, MutationObserver */
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { createECDH, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, URL } from 'node:url';
import process from 'node:process';
import vm from 'node:vm';
import { chromium } from 'playwright';
import { createApp } from '../../api/src/app.js';
import { hashPassword, signJwt } from '../../api/src/auth.js';
import { attachWebSocketHub } from '../../api/src/ws.js';
import { DEMO_MATCH } from '../../api/src/db.js';

const SECRET = 'test-only';
const ENDPOINT = 'https://fcm.googleapis.com/fcm/send/';
const TEAMS = [DEMO_MATCH.teamBatting, DEMO_MATCH.teamBowling].sort();

function publicKey() {
  const pair = createECDH('prime256v1');
  return pair.generateKeys().toString('base64url');
}
const SERVER_KEY = publicKey();
const BROWSER = { p256dh: publicKey(), auth: randomBytes(16).toString('base64url') };

let browser;
before(async () => {
  browser = await chromium.launch({ executablePath: process.env.BROWSER_EXE });
});
after(() => browser?.close());

const PASSWORD = 'test-password';
// The fan who comes after, on the same browser.
const NEXT = { id: '2', name: 'Ravi', email: 'ravi@example.test', role: 'fan' };
const nextHash = await hashPassword(PASSWORD);

// The real app over the fans' rows.
function memoryStore() {
  const match = {
    ...DEMO_MATCH,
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
  const rows = new Map();
  const users = [{ ...NEXT, passwordHash: nextHash }];
  const mine = (userId, endpoint) => rows.get(endpoint)?.userId === userId;
  const preferencesOf = ({ team, everyMinutes }) => ({ team, everyMinutes });
  const store = {
    findUserByEmail: (email) => users.find((user) => user.email === email),
    createUser({ email, passwordHash, name, role }) {
      const user = { id: String(users.length + 2), email, name, role };
      users.push({ ...user, passwordHash });
      return user;
    },
    getMatch: (id) => (id === DEMO_MATCH.id ? match : null),
    getBallsSince: () => ({ balls: [] }),
    getSnapshotAndBallsSince: () => ({ match, highestSeq: 0, balls: [] }),
    getLeaderboard: () => ({ game: 1, asOf: 0, players: 0, entries: [], me: null, lastGame: null }),
    listPredictions: () => [],
    listCommentary: () => [],
    listSummaries: () => [],
    savePushSubscription(row) {
      rows.set(row.endpoint, row);
      return preferencesOf(row);
    },
    getPushPreferences: (userId, _, endpoint) =>
      mine(userId, endpoint) ? preferencesOf(rows.get(endpoint)) : null,
    deletePushSubscription: (userId, _, endpoint) =>
      mine(userId, endpoint) && rows.delete(endpoint),
  };
  return { store, rows };
}

const NEXT_TAB = {
  id: '2',
  name: 'Ravi',
  email: 'ravi@example.test',
  role: 'fan',
  token: signJwt({ sub: '2', name: 'Ravi', role: 'fan' }, SECRET, { expiresInSeconds: 3600 }),
};

const FAN = {
  id: '1',
  name: 'Asha',
  email: 'asha@example.test',
  role: 'fan',
  token: signJwt({ sub: '1', name: 'Asha', role: 'fan' }, SECRET, { expiresInSeconds: 3600 }),
};

// Stands in for the browser's push service and permission prompt. What it holds is kept in
// localStorage, as a real subscription outlives the page.
function fakeBrowser({ permission, answer, subscription, serverKey, p256dh, auth, endpoint }) {
  const read = (name, fallback) => JSON.parse(localStorage.getItem(name)) ?? fallback;
  const write = (name, value) => localStorage.setItem(name, JSON.stringify(value));
  if (!localStorage.getItem('fake-seeded')) {
    write('fake-permission', permission);
    if (subscription) write('fake-sub', { ...subscription, key: subscription.key ?? serverKey });
    write('fake-seeded', true);
  }
  window.asked = 0;
  window.answer = answer;
  window.unsubscribed = [];
  const text = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes)));
  const url = (bytes) => text(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
  const wrap = (saved) =>
    saved && {
      endpoint: saved.endpoint,
      options: {
        applicationServerKey: Uint8Array.from(
          atob(saved.key.replace(/-/g, '+').replace(/_/g, '/')),
          (c) => c.charCodeAt(0),
        ).buffer,
      },
      toJSON: () => ({ endpoint: saved.endpoint, keys: { p256dh, auth } }),
      // As in a browser, an old object removes whatever the registration holds now.
      async unsubscribe() {
        const current = read('fake-sub', null);
        if (!current) return false;
        window.unsubscribed.push(current.endpoint);
        localStorage.removeItem('fake-sub');
        return true;
      },
    };
  Object.defineProperty(Notification, 'permission', {
    get: () => read('fake-permission', 'default'),
  });
  Notification.requestPermission = () => {
    window.asked++;
    const decide = (value) => {
      write('fake-permission', value);
      return value;
    };
    if (window.answer !== 'later') return Promise.resolve(decide(window.answer));
    return new Promise((resolve) => (window.allow = () => resolve(decide('granted'))));
  };
  PushManager.prototype.getSubscription = async () => wrap(read('fake-sub', null));
  PushManager.prototype.subscribe = async ({ userVisibleOnly, applicationServerKey }) => {
    if (!userVisibleOnly) throw new DOMException('must be visible', 'NotAllowedError');
    if (window.slowSubscribe) {
      window.slowSubscribe = false;
      await new Promise((resolve) => (window.finishSubscribe = resolve));
    }
    // One subscription for each registration.
    const old = read('fake-sub', null);
    if (old && old.key !== url(applicationServerKey))
      throw new DOMException('another key', 'InvalidStateError');
    if (old) return wrap(old);
    const made = read('fake-made', 0) + 1;
    write('fake-made', made);
    write('fake-sub', { endpoint: endpoint + 'new-' + made, key: url(applicationServerKey) });
    return wrap(read('fake-sub'));
  };
}

// What a test does with one tab.
function controls(page) {
  const panel = page.locator('dialog .alerts');
  const see = (selector) => page.locator(selector).first().waitFor();
  return {
    panel,
    status: (words) => see('dialog .alerts [role="status"]:has-text("' + words + '")'),
    alert: (words) => see('dialog .alerts [role="alert"]:has-text("' + words + '")'),
    openPanel: () => page.getByRole('button', { name: 'Wicket alerts' }).click(),
    press: (name) => panel.getByRole('button', { name, exact: true }).click(),
    close: () => page.getByRole('button', { name: 'Close', exact: true }).click(),
    signOut: () => page.getByRole('button', { name: 'Sign out' }).click(),
    browserSub: () =>
      page.evaluate(() => JSON.parse(localStorage.getItem('fake-sub'))?.endpoint ?? null),
    focused: () => page.evaluate(() => document.activeElement.textContent),
    // Waits for this many finished changes, this tab's own included.
    finished: (count) => page.waitForFunction((n) => window.news >= n, count),
    // From the header, which closes the dialog once signed in.
    async signInNext() {
      await page.locator('.login').click();
      await page.getByLabel('Email', { exact: true }).fill(NEXT.email);
      await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
      await page.locator('dialog .primary').click();
      await see('.login:has-text("Ravi")');
      await page.locator('dialog').waitFor({ state: 'detached' });
    },
  };
}

async function setup(t, options = {}) {
  const { signedIn = true, key = SERVER_KEY, sw = true, permission = 'default' } = options;
  const { answer = 'granted', subscription = null, row = null, viewport } = options;
  const data = memoryStore();
  if (row) data.rows.set(row.endpoint, row);
  const app = createApp({
    store: data.store,
    jwtSecret: SECRET,
    pushPublicKey: key,
    staticDir: fileURLToPath(new URL('../dist/', import.meta.url)),
    logger: null,
  });
  const server = http.createServer((request, response) => {
    if (request.url !== '/sw.js') return app(request, response);
    // The site's own worker belongs to another part; this one only takes the push handlers.
    response.writeHead(sw ? 200 : 404, { 'Content-Type': 'text/javascript' });
    response.end(sw ? "importScripts('/sw-push.js');" : '');
  });
  const hub = attachWebSocketHub(server, { store: data.store, logger: { error() {} } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const context = await browser.newContext({
    viewport: viewport ?? { width: 390, height: 844 },
    reducedMotion: 'reduce',
    colorScheme: options.colorScheme,
    userAgent: options.userAgent,
  });
  t.after(async () => {
    server.closeAllConnections();
    await context.close();
    await hub.close();
    server.close();
  });
  const errors = [];
  t.after(() => assert.deepEqual(errors, []));
  async function newPage() {
    const page = await context.newPage();
    page.setDefaultTimeout(7000);
    page.on('pageerror', (e) => errors.push(e.message));
    await page.addInitScript(fakeBrowser, {
      permission,
      answer,
      subscription,
      serverKey: SERVER_KEY,
      endpoint: ENDPOINT,
      ...BROWSER,
    });
    // Counts the news between panels, which also marks the end of a change.
    await page.addInitScript(() => {
      window.news = 0;
      if (window.BroadcastChannel)
        new BroadcastChannel('krik-push').onmessage = () => window.news++;
    });
    return page;
  }
  const signedInAs = (page, fan) =>
    page.addInitScript((value) => {
      if (!sessionStorage.getItem('seeded'))
        sessionStorage.setItem('krik-user', JSON.stringify(value));
      sessionStorage.setItem('seeded', '1');
    }, fan);
  const page = await newPage();
  // Every push request the page makes, as "METHOD path" with its body.
  const sent = [];
  page.on('request', (request) => {
    const { pathname } = new URL(request.url());
    if (!pathname.includes('/push') || pathname === '/sw-push.js') return;
    if (request.method() !== 'GET')
      sent.push({
        what: request.method() + ' ' + pathname.split('/push')[1],
        body: request.postDataJSON(),
      });
  });
  if (signedIn) await signedInAs(page, FAN);
  if (options.init) await page.addInitScript(options.init);
  if (options.clock) await page.clock.install();
  for (const route of options.routes ?? []) await page.route(...route);
  await page.goto(origin + '/?match=demo');
  const see = (selector) => page.locator(selector).first().waitFor();
  await see('.badge.Live');
  // As the site does once the page has loaded.
  const register = () => page.evaluate(() => navigator.serviceWorker.register('/sw.js'));
  if (sw) await register();
  // Another tab of the same browser, with its own sign-in.
  async function openTab(fan) {
    const tab = await newPage();
    await signedInAs(tab, fan);
    await tab.goto(origin + '/?match=demo');
    await tab.locator('.badge.Live').waitFor();
    return { page: tab, ...controls(tab) };
  }
  const what = () => sent.map((request) => request.what);
  return {
    ...data,
    ...controls(page),
    page,
    context,
    origin,
    see,
    openTab,
    sent,
    what,
  };
}

const saved = (over) => ({
  endpoint: ENDPOINT + 'old',
  userId: '1',
  matchId: 'demo',
  team: null,
  everyMinutes: 15,
  ...BROWSER,
  ...over,
});

test('the permission prompt appears only after Turn on, which subscribes and saves', async (t) => {
  const { page, rows, panel, status, openPanel, browserSub, sent, what, focused } = await setup(t);
  assert.equal(await page.evaluate(() => window.asked), 0);
  await openPanel();
  await status('Off.');
  assert.equal(await page.evaluate(() => window.asked), 0);
  // By keyboard.
  await panel.getByRole('button', { name: 'Turn on' }).focus();
  await page.keyboard.press('Enter');
  await status('On for this browser.');
  assert.equal(await page.evaluate(() => window.asked), 1);
  // The same button, now with the other name, so the focus stays.
  assert.equal(await focused(), 'Turn off');
  assert.equal(await browserSub(), ENDPOINT + 'new-1');
  assert.deepEqual(sent.at(-1).body, {
    subscription: { endpoint: ENDPOINT + 'new-1', keys: BROWSER },
    team: null,
    everyMinutes: 5,
  });
  assert.deepEqual(what(), ['PUT ']);
  assert.equal(rows.size, 1);
});

test('preferences are saved at once and are still there after a reload', async (t) => {
  const { page, rows, panel, status, openPanel, see, finished, what } = await setup(t, {
    permission: 'granted',
    subscription: { endpoint: ENDPOINT + 'old' },
    row: saved(),
  });
  await openPanel();
  await status('On for this browser.');
  const team = panel.getByLabel('Wickets lost by');
  const often = panel.getByLabel('How often');
  assert.deepEqual(await team.locator('option').allTextContents(), ['Either team', ...TEAMS]);
  assert.equal(await often.inputValue(), '15');
  await team.selectOption(TEAMS[0]);
  await status('Saved.');
  await often.selectOption('0');
  await finished(2);
  // Its own news is skipped: nothing is read again, and the word stays.
  await delay(300);
  await status('Saved.');
  assert.equal(what().at(-1), 'PUT ');
  assert.equal(await often.inputValue(), '0');
  assert.equal(rows.get(ENDPOINT + 'old').team, TEAMS[0]);
  assert.equal(rows.get(ENDPOINT + 'old').everyMinutes, 0);
  await page.reload();
  await see('.badge.Live');
  await openPanel();
  await status('On for this browser.');
  assert.equal(await team.inputValue(), TEAMS[0]);
  assert.equal(await often.inputValue(), '0');
  await team.selectOption('Either team');
  await status('Saved.');
  assert.equal(rows.get(ENDPOINT + 'old').team, null);
});

test('a change made while another is being saved is sent after it', async (t) => {
  let release;
  const held = new Promise((resolve) => (release = resolve));
  let puts = 0;
  const hold = async (route) => {
    if (route.request().method() === 'PUT' && ++puts === 1) await held;
    await route.continue();
  };
  const { rows, panel, status, openPanel, sent } = await setup(t, {
    permission: 'granted',
    subscription: { endpoint: ENDPOINT + 'old' },
    row: saved(),
    routes: [['**/api/matches/demo/push', hold]],
  });
  await openPanel();
  await status('On for this browser.');
  await panel.getByLabel('How often').selectOption('5');
  await status('Saving…');
  assert.equal(
    await panel.getByRole('button', { name: 'Turn off' }).getAttribute('aria-disabled'),
    'true',
  );
  await panel.getByLabel('Wickets lost by').selectOption(TEAMS[1]);
  release();
  await status('Saved.');
  assert.deepEqual(
    sent.filter((request) => request.what === 'PUT ').map(({ body }) => body.team),
    [null, TEAMS[1]],
  );
  assert.equal(rows.get(ENDPOINT + 'old').team, TEAMS[1]);
  assert.equal(rows.get(ENDPOINT + 'old').everyMinutes, 5);
});

test('a preference that could not be saved goes back and says why', async (t) => {
  const refuse = (route) =>
    route.request().method() === 'PUT'
      ? route.fulfill({ status: 500, json: { error: 'Could not save that.' } })
      : route.continue();
  const { panel, status, openPanel, see } = await setup(t, {
    permission: 'granted',
    subscription: { endpoint: ENDPOINT + 'old' },
    row: saved(),
    routes: [['**/api/matches/demo/push', refuse]],
  });
  await openPanel();
  await status('On for this browser.');
  await panel.getByLabel('How often').selectOption('0');
  await see('dialog .alerts [role="alert"]:has-text("Could not save that.")');
  assert.equal(await panel.getByLabel('How often').inputValue(), '15');
});

test('Turn off removes the subscription from the server and the browser', async (t) => {
  const { rows, status, openPanel, press, browserSub, what } = await setup(t, {
    permission: 'granted',
    subscription: { endpoint: ENDPOINT + 'old' },
    row: saved(),
  });
  await openPanel();
  await status('On for this browser.');
  await press('Turn off');
  await status('Off.');
  assert.equal(rows.size, 0);
  assert.equal(await browserSub(), null);
  assert.deepEqual(what(), ['POST /lookup', 'DELETE ']);
});

test('Turn off still stops the alerts when the server cannot be reached', async (t) => {
  const lost = (route) =>
    route.request().method() === 'DELETE' ? route.abort() : route.continue();
  const { status, openPanel, press, browserSub } = await setup(t, {
    permission: 'granted',
    subscription: { endpoint: ENDPOINT + 'old' },
    row: saved(),
    routes: [['**/api/matches/demo/push', lost]],
  });
  await openPanel();
  await status('On for this browser.');
  await press('Turn off');
  await status('Off.');
  assert.equal(await browserSub(), null);
});

test("another account's subscription shows as off, and Turn on moves it", async (t) => {
  const { rows, status, openPanel, press, browserSub } = await setup(t, {
    permission: 'granted',
    subscription: { endpoint: ENDPOINT + 'old' },
    row: saved({ userId: '2' }),
  });
  await openPanel();
  await status('Off.');
  await press('Turn on');
  await status('On for this browser.');
  assert.equal(await browserSub(), ENDPOINT + 'old');
  assert.equal(rows.get(ENDPOINT + 'old').userId, '1');
});

test("after a change of the server's key, Turn on subscribes again", async (t) => {
  const { page, rows, status, openPanel, press, browserSub, what } = await setup(t, {
    permission: 'granted',
    subscription: { endpoint: ENDPOINT + 'old', key: publicKey() },
    row: saved(),
  });
  await openPanel();
  await status('Off.');
  assert.deepEqual(what(), []);
  await press('Turn on');
  await status('On for this browser.');
  assert.deepEqual(await page.evaluate(() => window.unsubscribed), [ENDPOINT + 'old']);
  assert.equal(await browserSub(), ENDPOINT + 'new-1');
  assert.ok(rows.has(ENDPOINT + 'new-1'));
});

test('a blocked permission says how to change it, at the start and at the prompt', async (t) => {
  await t.test('already blocked', async (t) => {
    const { page, panel, status, openPanel, press } = await setup(t, { permission: 'denied' });
    await openPanel();
    await status('Notifications are blocked');
    assert.equal(await panel.getByRole('button', { name: 'Turn on' }).count(), 0);
    // Allowed in the browser's settings meanwhile.
    await page.evaluate(() => localStorage.setItem('fake-permission', '"default"'));
    await press('Try again');
    await status('Off.');
  });
  await t.test('blocked at the prompt', async (t) => {
    const { page, status, openPanel, press, what } = await setup(t, { answer: 'denied' });
    await openPanel();
    await status('Off.');
    await press('Turn on');
    await status('Notifications are blocked');
    // The button that had the focus is gone.
    assert.equal(await page.evaluate(() => document.activeElement.tagName), 'H2');
    assert.deepEqual(what(), []);
  });
  await t.test('prompt closed without an answer', async (t) => {
    const { status, openPanel, press, browserSub, what } = await setup(t, { answer: 'default' });
    await openPanel();
    await status('Off.');
    await press('Turn on');
    await status('Notifications were not allowed');
    assert.equal(await browserSub(), null);
    assert.deepEqual(what(), []);
  });
});

test('a server without keys and a browser without push say so', async (t) => {
  await t.test('no keys', async (t) => {
    const { panel, status, openPanel } = await setup(t, { key: null });
    await openPanel();
    await status('not available on this server');
    assert.equal(await panel.getByRole('button').count(), 0);
  });
  const init = () => delete window.PushManager;
  await t.test('no push', async (t) => {
    const { panel, status, openPanel } = await setup(t, { init });
    await openPanel();
    await status('This browser does not support notifications.');
    assert.equal(await panel.getByRole('button').count(), 0);
  });
  await t.test('iPhone Safari', async (t) => {
    const userAgent = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Safari/604.1';
    const { status, openPanel } = await setup(t, { init, userAgent });
    await openPanel();
    await status('add this site to the Home Screen');
  });
});

test('without a service worker the panel says so instead of waiting for ever', async (t) => {
  const { page, status, openPanel } = await setup(t, { sw: false, clock: true });
  await openPanel();
  await status('Checking wicket alerts');
  // The limit starts after the server has answered for its key.
  await page.waitForLoadState('networkidle');
  await page.clock.runFor(11_000);
  await status('could not start in this browser');
  await page.locator('dialog .alerts button:text-is("Try again")').waitFor();
});

test('a guest is asked to sign in first', async (t) => {
  const { page, openPanel } = await setup(t, { signedIn: false });
  await openPanel();
  assert.equal(await page.locator('dialog h2').textContent(), 'Sign in for wicket alerts');
  assert.equal(await page.locator('.alerts').count(), 0);
  assert.equal(await page.evaluate(() => window.asked), 0);
});

test('signing out removes the subscription without waiting for the server', async (t) => {
  // The DELETE is never answered.
  const hang = (route) => route.request().method() !== 'DELETE' && route.continue();
  const { page, status, openPanel, see, what } = await setup(t, {
    permission: 'granted',
    subscription: { endpoint: ENDPOINT + 'old' },
    row: saved(),
    routes: [['**/api/matches/demo/push', hang]],
  });
  await openPanel();
  await status('On for this browser.');
  const asked = page.waitForRequest((request) => request.method() === 'DELETE');
  await page.getByRole('button', { name: 'Sign out' }).click();
  await see('.login:has-text("Sign in")');
  assert.equal(await page.locator('dialog').count(), 0);
  await asked;
  // Well inside the request's own time limit.
  await page.waitForFunction(() => !localStorage.getItem('fake-sub'), null, { timeout: 3000 });
  assert.equal(what().at(-1), 'DELETE ');
});

test('signing out while the permission is being asked leaves nothing behind', async (t) => {
  const { page, rows, status, openPanel, press, browserSub, what, finished } = await setup(t, {
    answer: 'later',
  });
  await openPanel();
  await status('Off.');
  await press('Turn on');
  await status('Turning on…');
  await page.getByRole('button', { name: 'Sign out' }).click();
  await finished(1);
  await page.evaluate(() => window.allow());
  await finished(2);
  assert.equal(await page.evaluate(() => localStorage.getItem('fake-made')), null);
  assert.equal(await browserSub(), null);
  assert.equal(rows.size, 0);
  assert.deepEqual(what(), []);
});

test('an expired session closes the dialog and keeps the subscription', async (t) => {
  const expired = (route) =>
    route.fulfill({ status: 401, json: { error: 'Invalid or expired token' } });
  const { page, see, openPanel, browserSub } = await setup(t, {
    permission: 'granted',
    subscription: { endpoint: ENDPOINT + 'old' },
    routes: [['**/api/matches/demo/push/lookup', expired]],
  });
  await openPanel();
  await see('.expired:has-text("Your session expired")');
  assert.equal(await page.locator('dialog').count(), 0);
  assert.equal(await browserSub(), ENDPOINT + 'old');
});

test('the bell and the panel fit a narrow phone in both themes, with large targets', async (t) => {
  for (const colorScheme of ['light', 'dark']) {
    await t.test(colorScheme, async (t) => {
      const { page, panel, status, openPanel } = await setup(t, {
        colorScheme,
        viewport: { width: 320, height: 640 },
        permission: 'granted',
        subscription: { endpoint: ENDPOINT + 'old' },
        row: saved(),
      });
      const fits = () => page.evaluate(() => document.documentElement.scrollWidth);
      const bell = await page.getByRole('button', { name: 'Wicket alerts' }).boundingBox();
      assert.ok(bell.width >= 40 && bell.height >= 40, JSON.stringify(bell));
      assert.equal(await fits(), 320);
      if (process.env.SHOTS)
        await page.screenshot({ path: `${process.env.SHOTS}/live-${colorScheme}.png` });
      await openPanel();
      await status('On for this browser.');
      for (const control of await panel.locator('button, select').all()) {
        const box = await control.boundingBox();
        assert.ok(box.height >= 40, JSON.stringify(box));
      }
      const dialog = page.locator('dialog');
      assert.equal(await dialog.evaluate((e) => e.scrollWidth - e.clientWidth), 0);
      assert.equal(await fits(), 320);
      if (process.env.SHOTS)
        await page.screenshot({ path: `${process.env.SHOTS}/panel-${colorScheme}.png` });
    });
  }
});

// Holds the first such request until release(). With `early`, the server answers at once and
// the answer is what waits.
async function hold(page, method, path, { early = false } = {}) {
  let release, reached;
  const held = new Promise((resolve) => (release = resolve));
  const seen = new Promise((resolve) => (reached = resolve));
  let first = true;
  await page.route('**/api/matches/demo/' + path, async (route) => {
    if (!first || route.request().method() !== method) return route.fallback();
    first = false;
    const response = early ? await route.fetch() : null;
    reached(true);
    const instead = await held;
    if (instead) await route.fulfill(instead);
    else if (response) await route.fulfill({ response });
    else await route.fallback();
  });
  const arrived = async () =>
    assert.ok(await Promise.race([seen, delay(7000, false, { ref: false })]), 'no ' + method);
  return { release, arrived };
}

const REFUSED = { status: 401, json: { error: 'Invalid or expired token' } };
const on = { permission: 'granted', subscription: { endpoint: ENDPOINT + 'old' } };

// The next fan turns alerts on, and what is theirs is checked to be still there at the end.
async function nextFanTurnsOn(tab) {
  await tab.signInNext();
  await tab.openPanel();
  await tab.status('Off.');
  await tab.press('Turn on');
  await tab.status('On for this browser.');
}
async function nextFanKeeps(tab, rows) {
  const endpoint = await tab.browserSub();
  assert.ok(endpoint, 'the subscription of the next fan is gone');
  assert.equal(rows.get(endpoint).userId, NEXT.id);
  await tab.close();
  await tab.openPanel();
  await tab.status('On for this browser.');
}

test('a prompt answered after a sign-out leaves the next fan subscribed', async (t) => {
  const tab = await setup(t, { answer: 'later' });
  const { page, rows, status, openPanel, press, signOut, finished, what } = tab;
  await openPanel();
  await status('Off.');
  await press('Turn on');
  await status('Turning on…');
  await signOut();
  await page.evaluate(() => (window.answer = 'granted'));
  // The first prompt is still open.
  const answerFirst = await page.evaluateHandle(() => window.allow);
  await nextFanTurnsOn(tab);
  await finished(2);
  await answerFirst.evaluate((allow) => allow());
  await finished(3);
  assert.deepEqual(what(), ['PUT ']);
  await nextFanKeeps(tab, rows);
});

test('a save still on its way at a sign-out leaves the next fan subscribed', async (t) => {
  const tab = await setup(t);
  const { page, rows, status, openPanel, press, signOut, finished } = tab;
  const put = await hold(page, 'PUT', 'push');
  await openPanel();
  await status('Off.');
  await press('Turn on');
  await put.arrived();
  await signOut();
  await nextFanTurnsOn(tab);
  put.release();
  await finished(3);
  await nextFanKeeps(tab, rows);
});

test('a sign-out while the browser is subscribing leaves nothing behind', async (t) => {
  const tab = await setup(t);
  const { page, status, openPanel, press, signOut, finished, browserSub, what } = tab;
  await openPanel();
  await status('Off.');
  await page.evaluate(() => (window.slowSubscribe = true));
  await press('Turn on');
  await page.waitForFunction(() => window.finishSubscribe);
  await signOut();
  await page.evaluate(() => window.finishSubscribe());
  await finished(2);
  assert.equal(await browserSub(), null);
  // Removed again, and never saved.
  assert.deepEqual(what(), ['DELETE ']);
});

test('a next fan turning on while the last one is still subscribing keeps theirs', async (t) => {
  const tab = await setup(t);
  const { page, rows, status, openPanel, press, signOut, finished, signInNext } = tab;
  await openPanel();
  await status('Off.');
  await page.evaluate(() => (window.slowSubscribe = true));
  await press('Turn on');
  await page.waitForFunction(() => window.finishSubscribe);
  await signOut();
  await signInNext();
  await openPanel();
  await status('Off.');
  await press('Turn on');
  await status('Turning on…');
  await page.evaluate(() => window.finishSubscribe());
  await status('On for this browser.');
  await finished(3);
  await nextFanKeeps(tab, rows);
});

test('a late 401 for a fan who has left changes nothing for a guest or the next fan', async (t) => {
  // The request that is refused late, and what sends it.
  const cases = [
    ['reading', 'POST', 'push/lookup', on, null],
    ['turning on', 'PUT', 'push', {}, 'Turn on'],
    ['turning off', 'DELETE', 'push', { ...on, row: saved() }, 'Turn off'],
  ];
  for (const [name, method, path, options, button] of cases)
    for (const next of [false, true])
      await t.test(name + (next ? ', next fan' : ', guest'), async (t) => {
        const tab = await setup(t, options);
        const { page, openPanel, press, signOut, signInNext } = tab;
        const late = await hold(page, method, path);
        await openPanel();
        if (button) await press(button);
        await late.arrived();
        await signOut();
        if (next) await signInNext();
        const answered = page.waitForResponse((response) => response.status() === 401);
        late.release(REFUSED);
        await answered;
        // Long enough for the page to act on it, if it were going to.
        await delay(300);
        assert.equal(await page.locator('.expired').count(), 0);
        assert.equal(await page.locator('.login span').textContent(), next ? 'Ravi' : 'Sign in');
      });
});

test('a lost answer is followed by a fresh read, not by a guess', async (t) => {
  // The server does the work, and the answer never arrives.
  const lose = (page) =>
    page.route('**/api/matches/demo/push', async (route) => {
      if (route.request().method() !== 'PUT') return route.fallback();
      await route.fetch();
      await route.abort();
    });
  await t.test('turning on', async (t) => {
    const { page, status, alert, openPanel, press, finished } = await setup(t);
    await lose(page);
    await openPanel();
    await status('Off.');
    await press('Turn on');
    await finished(1);
    await status('On for this browser.');
    await alert('Could not reach the server');
  });
  await t.test('saving', async (t) => {
    const { page, panel, status, alert, openPanel, finished } = await setup(t, {
      ...on,
      row: saved(),
    });
    await lose(page);
    await openPanel();
    await status('On for this browser.');
    await panel.getByLabel('How often').selectOption('0');
    await finished(1);
    await alert('Could not reach the server');
    await status('On for this browser.');
    assert.equal(await panel.getByLabel('How often').inputValue(), '0');
  });
  await t.test('and the read fails too', async (t) => {
    const { page, panel, status, alert, openPanel, press, finished } = await setup(t);
    await openPanel();
    await status('Off.');
    await lose(page);
    await page.route('**/api/push/key', (route) => route.abort());
    await press('Turn on');
    await finished(1);
    await alert('Could not reach the server');
    await panel.getByRole('button', { name: 'Try again' }).waitFor();
    assert.equal(await panel.getByRole('button', { name: /Turn/ }).count(), 0);
  });
});

test('a dialog reopened while alerts are turning on catches up', async (t) => {
  const { page, status, openPanel, press, close } = await setup(t);
  const put = await hold(page, 'PUT', 'push');
  await openPanel();
  await status('Off.');
  await press('Turn on');
  await put.arrived();
  await close();
  await openPanel();
  await status('Off.');
  put.release();
  await status('On for this browser.');
});

test("an open panel follows another tab, and keeps the fan's place", async (t) => {
  const first = await setup(t, { ...on, row: saved() });
  const second = await first.openTab(FAN);
  await first.openPanel();
  await first.status('On for this browser.');
  await second.openPanel();
  await second.status('On for this browser.');
  const often = first.panel.getByLabel('How often');
  await often.focus();

  await second.panel.getByLabel('How often').selectOption('5');
  await second.status('Saved.');
  await first.page.waitForFunction(() => document.querySelector('#alerts-often').value === '5');
  assert.equal(await first.page.evaluate(() => document.activeElement.id), 'alerts-often');
  // Reading tells nobody, so the two do not keep each other busy.
  const reads = first.what().length;
  await delay(500);
  assert.equal(first.what().length, reads);
  assert.equal(await second.page.evaluate(() => window.news), 1);

  await second.press('Turn off');
  await first.status('Off.');
  // The field that had the focus is gone.
  assert.equal(await first.page.evaluate(() => document.activeElement.tagName), 'H2');
  await second.press('Turn on');
  await first.status('On for this browser.');
  await second.signOut();
  await first.status('Off.');
});

test('an open panel notices that another fan has taken the browser over', async (t) => {
  const first = await setup(t, { ...on, row: saved() });
  const second = await first.openTab(NEXT_TAB);
  await first.openPanel();
  await first.status('On for this browser.');
  await second.openPanel();
  await second.status('Off.');
  await second.press('Turn on');
  await second.status('On for this browser.');
  await first.status('Off.');
});

test('news that arrives during a save is read after it', async (t) => {
  const first = await setup(t, { ...on, row: saved() });
  const second = await first.openTab(FAN);
  const put = await hold(first.page, 'PUT', 'push');
  await first.openPanel();
  await first.status('On for this browser.');
  await first.panel.getByLabel('How often').selectOption('0');
  await put.arrived();
  await second.openPanel();
  await second.status('On for this browser.');
  await second.press('Turn off');
  await first.finished(1);
  // Not read yet: it would be read before our own save had landed.
  await delay(300);
  await first.status('Saving…');
  put.release();
  await first.finished(2);
  await first.status('Off.');
});

test('an older answer never replaces a newer change', async (t) => {
  const first = await setup(t, { ...on, row: saved() });
  const second = await first.openTab(FAN);
  await first.openPanel();
  await first.status('On for this browser.');
  const old = await hold(first.page, 'POST', 'push/lookup', { early: true });
  await second.openPanel();
  await second.status('On for this browser.');
  await second.panel.getByLabel('How often').selectOption('5');
  await old.arrived();
  const put = await hold(first.page, 'PUT', 'push');
  await first.panel.getByLabel('How often').selectOption('0');
  await put.arrived();
  // The old answer arrives while the newer change is still on its way.
  const answered = first.page.waitForResponse('**/push/lookup');
  old.release();
  await answered;
  await delay(300);
  await first.status('Saving…');
  assert.equal(await first.panel.getByLabel('How often').inputValue(), '0');
  put.release();
  await first.finished(2);
  await first.status('Saved.');
  assert.equal(await first.panel.getByLabel('How often').inputValue(), '0');
});

test('without BroadcastChannel the panel still works', async (t) => {
  const init = () => delete window.BroadcastChannel;
  const { panel, status, openPanel, press } = await setup(t, { init });
  await openPanel();
  await status('Off.');
  await press('Turn on');
  await status('On for this browser.');
  await panel.getByLabel('How often').selectOption('0');
  await status('Saved.');
  await press('Turn off');
  await status('Off.');
});

test('a subscription removed outside the panel is never reported as saved', async (t) => {
  const { page, panel, status, openPanel, what, finished } = await setup(t, {
    ...on,
    row: saved(),
  });
  await openPanel();
  await status('On for this browser.');
  // Every text the status takes from now on.
  await page.evaluate(() => {
    const line = document.querySelector('dialog .alerts [role="status"]');
    window.said = [];
    const note = () => window.said.push(line.textContent);
    new MutationObserver(note).observe(line, {
      childList: true,
      characterData: true,
      subtree: true,
    });
    localStorage.removeItem('fake-sub');
  });
  await panel.getByLabel('How often').selectOption('0');
  await finished(1);
  await status('Off.');
  assert.ok(!(await page.evaluate(() => window.said)).includes('Saved.'));
  assert.ok(!what().includes('PUT '));
});

test('a choice made while the panel is reading again is sent, and the old read is dropped', async (t) => {
  const { page, rows, panel, status, openPanel, finished, what } = await setup(t, {
    ...on,
    row: saved(),
  });
  await openPanel();
  await status('On for this browser.');
  const refused = await hold(page, 'PUT', 'push');
  const again = await hold(page, 'POST', 'push/lookup', { early: true });
  const often = panel.getByLabel('How often');
  await often.selectOption('5');
  refused.release({ status: 500, json: { error: 'Could not save that.' } });
  await again.arrived();
  await often.selectOption('0');
  await status('Saved.');
  again.release();
  await finished(2);
  await delay(300);
  await status('Saved.');
  assert.equal(await often.inputValue(), '0');
  assert.equal(rows.get(ENDPOINT + 'old').everyMinutes, 0);
  assert.equal(what().filter((request) => request === 'PUT ').length, 2);
});

test('of three quick choices none is lost', async (t) => {
  const { page, rows, panel, status, openPanel, finished } = await setup(t, {
    ...on,
    row: saved(),
  });
  await openPanel();
  await status('On for this browser.');
  const first = await hold(page, 'PUT', 'push');
  const often = panel.getByLabel('How often');
  const team = panel.getByLabel('Wickets lost by');
  await often.selectOption('5');
  await first.arrived();
  await team.selectOption(TEAMS[1]);
  const second = await hold(page, 'PUT', 'push');
  first.release();
  // The first has been answered with the old team, which must not come back.
  await second.arrived();
  await often.selectOption('0');
  second.release();
  await finished(1);
  await status('Saved.');
  assert.deepEqual([await team.inputValue(), await often.inputValue()], [TEAMS[1], '0']);
  const { team: kept, everyMinutes } = rows.get(ENDPOINT + 'old');
  assert.deepEqual([kept, everyMinutes], [TEAMS[1], 0]);
});

test('a session that expires during a change says so, and turning off still counts', async (t) => {
  for (const [name, method, options, change] of [
    ['turning on', 'PUT', {}, (tab) => tab.press('Turn on')],
    ['turning off', 'DELETE', { ...on, row: saved() }, (tab) => tab.press('Turn off')],
    [
      'saving',
      'PUT',
      { ...on, row: saved() },
      (tab) => tab.panel.getByLabel('How often').selectOption('0'),
    ],
  ])
    await t.test(name, async (t) => {
      const tab = await setup(t, options);
      const answer = await hold(tab.page, method, 'push');
      answer.release(REFUSED);
      await tab.openPanel();
      await change(tab);
      await tab.see('.expired:has-text("Your session expired")');
      assert.equal(await tab.page.locator('dialog').count(), 0);
      if (method === 'DELETE') assert.equal(await tab.browserSub(), null);
    });
});

test('a change waiting to be sent is dropped at a sign-out', async (t) => {
  const tab = await setup(t, { ...on, row: saved() });
  const { page, rows, panel, status, openPanel, signOut, finished, what } = tab;
  const put = await hold(page, 'PUT', 'push');
  await openPanel();
  await status('On for this browser.');
  await panel.getByLabel('How often').selectOption('5');
  await put.arrived();
  await panel.getByLabel('How often').selectOption('0');
  await signOut();
  await nextFanTurnsOn(tab);
  put.release();
  await finished(3);
  // The held one and the next fan's: the waiting change was not sent.
  assert.equal(what().filter((request) => request === 'PUT ').length, 2);
  await nextFanKeeps(tab, rows);
});

test('a second press while turning on does nothing', async (t) => {
  const { page, status, openPanel } = await setup(t, { answer: 'later' });
  await openPanel();
  await status('Off.');
  await page.evaluate(() => {
    const button = document.querySelector('dialog .alerts button');
    button.click();
    button.click();
  });
  await status('Turning on…');
  assert.equal(await page.evaluate(() => window.asked), 1);
});

test('a subscription without permission shows as off', async (t) => {
  const { status, openPanel, what } = await setup(t, {
    subscription: { endpoint: ENDPOINT + 'old' },
    row: saved(),
  });
  await openPanel();
  await status('Off.');
  assert.deepEqual(what(), []);
});

test('only an iPhone or iPad in the browser is told about the Home Screen', async (t) => {
  const phone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Safari/604.1';
  const mac = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Safari/605.1.15';
  const cases = [
    ['iPad calling itself a Mac', mac, { maxTouchPoints: 5 }, 'add this site to the Home Screen'],
    ['Mac', mac, { maxTouchPoints: 0 }, 'does not support notifications'],
    ['iPhone, from the Home Screen', phone, { standalone: true }, 'does not support'],
  ];
  for (const [name, userAgent, device, words] of cases)
    await t.test(name, async (t) => {
      const { page, status, openPanel } = await setup(t, { userAgent });
      await page.addInitScript((values) => {
        delete window.PushManager;
        for (const [key, value] of Object.entries(values))
          Object.defineProperty(navigator, key, { get: () => value });
      }, device);
      await page.reload();
      await page.locator('.badge.Live').waitFor();
      await openPanel();
      await status(words);
    });
});

test('signing in or up from the bell stays, with the focus on the alerts', async (t) => {
  for (const [name, up] of [
    ['sign in', false],
    ['sign up', true],
  ])
    await t.test(name, async (t) => {
      const { page, status, openPanel, focused } = await setup(t, { signedIn: false });
      await openPanel();
      if (up) {
        await page.getByRole('button', { name: 'Create an account' }).click();
        await page.getByLabel('Name', { exact: true }).fill('Meera');
      }
      await page.getByLabel('Email', { exact: true }).fill(up ? 'meera@example.test' : NEXT.email);
      await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
      await page.locator('dialog .primary').click();
      await status('Off.');
      assert.equal(await focused(), 'Wicket alerts');
      assert.equal(await page.evaluate(() => window.asked), 0);
    });
});

// The worker file alone, with a stand-in for the worker's own globals.
async function loadWorker({ tabs = [] } = {}) {
  const listeners = {};
  const done = [];
  const shown = [];
  const opened = [];
  const self = {
    location: { origin: 'https://krik.example' },
    addEventListener: (type, listener) => (listeners[type] = listener),
    registration: { showNotification: async (title, options) => shown.push({ title, ...options }) },
    clients: { matchAll: async () => tabs, openWindow: async (url) => opened.push(url) },
  };
  const file = new URL('../public/sw-push.js', import.meta.url);
  vm.runInNewContext(await readFile(file, 'utf8'), { self, URL });
  async function fire(type, event) {
    listeners[type]({ ...event, waitUntil: (promise) => done.push(promise) });
    await Promise.all(done);
  }
  const click = (url) => fire('notificationclick', { notification: { data: { url }, close() {} } });
  return { fire, click, shown, opened };
}

test('a click focuses an open tab of the app', async () => {
  let focused = 0;
  const { click, opened } = await loadWorker({ tabs: [{ focus: async () => focused++ }] });
  await click('/?match=demo');
  assert.equal(focused, 1);
  assert.deepEqual(opened, []);
});

test('with no tab open a click opens the address, on this site only', async () => {
  const { click, opened } = await loadWorker();
  await click('/?match=demo');
  await click('https://elsewhere.example/?match=demo');
  await click('//elsewhere.example/x');
  await click('http://[');
  assert.deepEqual(opened, [
    'https://krik.example/?match=demo',
    'https://krik.example/',
    'https://krik.example/',
    'https://krik.example/',
  ]);
});

test('every push shows a notification, also one with a broken payload', async (t) => {
  const { page, context, origin } = await setup(t, { signedIn: false });
  const cdp = await context.newCDPSession(page);
  const registrationId = new Promise((resolve) =>
    cdp.on('ServiceWorker.workerRegistrationUpdated', ({ registrations }) => {
      const found = registrations.find((r) => r.scopeURL === origin + '/' && !r.isDeleted);
      if (found) resolve(found.registrationId);
    }),
  );
  await page.evaluate(() => navigator.serviceWorker.ready.then(() => true));
  await cdp.send('ServiceWorker.enable');
  const id = await Promise.race([registrationId, delay(7000, null, { ref: false })]);
  assert.ok(id, 'no registration was reported');
  const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'));
  // The headless shell refuses notification permission, so what the worker asks to show is
  // noted here instead. The push event and its handler are the real ones.
  await worker.evaluate(() => {
    self.shown = [];
    self.registration.showNotification = async (title, options) =>
      self.shown.push({ title, ...options });
  });
  // Delivers one push and waits for what it shows.
  async function push(data) {
    await worker.evaluate(() => (self.shown = []));
    await cdp.send('ServiceWorker.deliverPushMessage', { origin, registrationId: id, data });
    for (const end = Date.now() + 7000; Date.now() < end; await delay(50)) {
      const shown = await worker.evaluate(() => self.shown);
      if (shown.length) return shown;
    }
    return [];
  }
  const notification = (title, body, tag, url) => ({
    title,
    body,
    tag,
    renotify: true,
    data: { url },
  });
  const sent = ['WICKET! Virat Kohli out', 'RCB 82/3 (10.2 ov)', 'wicket-demo', '/?match=demo'];
  const [title, body, tag, url] = sent;
  assert.deepEqual(await push(JSON.stringify({ title, body, tag, url })), [notification(...sent)]);
  const fallback = notification('Wicket!', 'Open Krikbuzz Live for the score.', 'wicket', '/');
  for (const broken of ['not json{', 'null', '{"title":5}', ''])
    assert.deepEqual(await push(broken), [fallback], JSON.stringify(broken));
});
