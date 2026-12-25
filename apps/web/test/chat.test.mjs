// Functions passed to the page run in the browser, where these exist.
/* global window, document, sessionStorage, MutationObserver, AbortSignal */
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import { fileURLToPath, URL } from 'node:url';
import process from 'node:process';
import { chromium } from 'playwright';
import { AiUnavailable } from '../../api/src/ai.js';
import { createApp } from '../../api/src/app.js';
import { hashPassword, signJwt } from '../../api/src/auth.js';
import { attachWebSocketHub } from '../../api/src/ws.js';
import { DEMO_MATCH } from '../../api/src/db.js';

const SECRET = 'test-only';
const HISTORY = '**/api/matches/demo/chat';
const UNREACHABLE = 'Could not reach the server. Try again.';
let browser;
before(async () => {
  browser = await chromium.launch({ executablePath: process.env.BROWSER_EXE });
});
after(() => browser.close());

function memoryStore() {
  const users = [],
    messages = [],
    sentAt = new Map();
  const match = {
    ...DEMO_MATCH,
    oversPerInnings: 20,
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
  const store = {
    findUserByEmail: (email) => users.find((u) => u.email === email),
    getMatch: () => match,
    getBallsSince: () => ({ balls: [] }),
    getSnapshotAndBallsSince: () => ({ match, highestSeq: match.lastSeq, balls: [] }),
    getLeaderboard: () => ({
      game: 1,
      asOf: match.lastSeq,
      players: 0,
      entries: [],
      lastGame: null,
      me: null,
    }),
    listPredictions: () => [],
    addChatMessage: ({ userId, text }) =>
      add(
        users.find((u) => u.id === userId),
        text,
      ),
    listChatMessages: () => messages.slice(-50),
    allowChatMessage: (userId) => {
      const recent = (sentAt.get(userId) ?? []).filter((at) => Date.now() - at < 10_000);
      if (recent.length >= 5) return { allowed: false, retryAfterMs: 10_000 };
      sentAt.set(userId, [...recent, Date.now()]);
      return { allowed: true, retryAfterMs: 0 };
    },
  };
  function add(user, text) {
    const message = {
      id: messages.length + 1,
      matchId: match.id,
      userId: user.id,
      name: user.name,
      text,
      createdAt: new Date().toISOString(),
    };
    messages.push(message);
    return message;
  }
  function player(name) {
    const id = String(users.length + 1);
    users.push({ id, name, email: id + '@example.test', role: 'fan' });
    return users.at(-1);
  }
  return { store, users, player, add, messages };
}

// Judges a message as the AI would: 'rubbish' is abuse, and `down` is an outage.
function fakeAi(chat) {
  return {
    generate: async ({ prompt, validate }) => {
      if (chat.down) throw new AiUnavailable([]);
      const { message } = JSON.parse(prompt.input);
      return { value: validate({ abusive: message.includes('rubbish') }) };
    },
  };
}

// The page clock is paused, as in predictions.test.mjs. `signedIn` is a user to start as.
async function setup(t, { signedIn, seed, viewport, routes = [], open = true } = {}) {
  const { store, users, player, add, messages } = memoryStore();
  // `push: false` loses the broadcast, so only the answer to the sender is left.
  const chat = { add, messages, down: false, push: true };
  let hub = null;
  const server = http.createServer(
    createApp({
      store,
      ai: fakeAi(chat),
      getHub: () => (chat.push ? hub : null),
      jwtSecret: SECRET,
      staticDir: fileURLToPath(new URL('../dist/', import.meta.url)),
      logger: null,
    }),
  );
  hub = attachWebSocketHub(server, { store, logger: { error() {} } });
  chat.publish = (message) => hub.publishChat(DEMO_MATCH.id, message);
  seed?.({ chat, player });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const context = await browser.newContext({
    viewport: viewport ?? { width: 390, height: 844 },
    // Routes are faked here, which a service worker would answer around.
    serviceWorkers: 'block',
  });
  t.after(async () => {
    await context.close();
    await hub.close();
    server.close();
  });
  const page = await context.newPage();
  page.setDefaultTimeout(7000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  t.after(() => assert.deepEqual(errors, []));
  await page.clock.install({ time: 0 });
  await page.clock.pauseAt(1000);
  await page.addInitScript(() => {
    // How many chat events the page has been given.
    window.chatHeard = 0;
    window.WebSocket = class extends window.WebSocket {
      constructor(...args) {
        super(...args);
        this.addEventListener('message', ({ data }) => {
          if (JSON.parse(data).type === 'chat') window.chatHeard++;
        });
      }
    };
    // The time limit of every chat request the client makes.
    window.chatRequests = [];
    const limits = new WeakMap();
    const realTimeout = AbortSignal.timeout.bind(AbortSignal);
    AbortSignal.timeout = (ms) => {
      const signal = realTimeout(ms);
      limits.set(signal, ms);
      return signal;
    };
    const realFetch = window.fetch;
    window.fetch = (url, options) => {
      if (String(url).endsWith('/chat'))
        window.chatRequests.push((options.method ?? 'GET') + ' ' + limits.get(options.signal));
      return realFetch(url, options);
    };
    // What a screen reader would be told: only additions to a log already on the page.
    window.announced = [];
    new MutationObserver((changes) => {
      for (const { target, addedNodes } of changes)
        if (target.getAttribute?.('role') === 'log')
          for (const node of addedNodes) window.announced.push(node.textContent);
    }).observe(document, { childList: true, subtree: true });
  });

  const tokenFor = (user) =>
    signJwt({ sub: user.id, name: user.name, role: 'fan' }, SECRET, { expiresInSeconds: 3600 });
  let me = null;
  if (signedIn) {
    me = player(signedIn);
    await page.addInitScript(
      (value) => {
        if (!sessionStorage.getItem('krik-user')) sessionStorage.setItem('krik-user', value);
      },
      JSON.stringify({ ...me, token: tokenFor(me) }),
    );
  }
  for (const route of routes) await page.route(...route);
  await page.goto('http://127.0.0.1:' + server.address().port + '/?match=demo');
  const see = (selector) => page.locator(selector).first().waitFor();
  await see('.badge.Live');
  const click = (name) => page.getByRole('button', { name, exact: true }).first().click();
  if (open) await click('Fan chat');

  const input = page.getByLabel('Chat message');
  const button = page.getByRole('button', { name: 'Send message' });
  async function say(text) {
    await input.fill(text);
    await input.press('Enter');
  }
  const texts = () =>
    page.locator('.message').evaluateAll((list) => list.map((m) => m.lastChild.textContent.trim()));
  const requests = () => page.evaluate(() => window.chatRequests);
  const reads = async () => (await requests()).filter((r) => r.startsWith('GET')).length;
  const alert = (text) => see('.chat [role="alert"]:text-is("' + text + '")');
  // Publishes a message and waits until the page has been given it.
  async function push(message) {
    const heard = await page.evaluate(() => window.chatHeard);
    chat.publish(message);
    await page.waitForFunction((n) => window.chatHeard > n, heard, { polling: 20 });
  }
  async function reconnect() {
    for (const socket of hub.wss.clients) socket.close();
    await see('.badge.Reconnecting');
  }
  async function back() {
    const connected = once(hub.wss, 'connection', { signal: AbortSignal.timeout(7000) });
    await page.evaluate(() => window.dispatchEvent(new window.Event('online')));
    await connected;
    await see('.badge.Live');
  }
  const focused = (locator) => locator.evaluate((element) => element === document.activeElement);
  return {
    page,
    chat,
    hub,
    users,
    player,
    me,
    see,
    click,
    input,
    button,
    say,
    texts,
    requests,
    reads,
    alert,
    push,
    reconnect,
    back,
    focused,
  };
}

// Holds the next matching request until released. The server answers it first when `early`;
// `answer` is given in place of the server's.
async function hold(page, { method, early = false, answer }) {
  let arrived;
  const waiting = new Promise((resolve) => (arrived = resolve));
  let held = false;
  await page.route(HISTORY, async (route) => {
    if (held || route.request().method() !== method) return route.fallback();
    held = true;
    const response = early ? await route.fetch() : null;
    arrived(async () => {
      const done = page.waitForResponse((r) => r.request() === route.request());
      if (response || answer) await route.fulfill(answer ?? { response });
      else await route.continue();
      await (await done).finished();
    });
  });
  return () => waiting;
}

test('a guest reads the history as plain text and is asked to sign in', async (t) => {
  const markup = '<img src=x onerror="window.hacked = true">';
  const long = 'x'.repeat(230);
  const { page, texts, see, click } = await setup(t, {
    viewport: { width: 360, height: 780 },
    seed: ({ chat, player }) => {
      const ravi = player('Ravi');
      chat.add(ravi, 'First ball!');
      chat.add(ravi, markup);
      chat.add(ravi, long);
    },
  });
  await see('.message >> nth=2');
  assert.deepEqual(await texts(), [long, markup, 'First ball!']);
  assert.equal(await page.locator('.chat img').count(), 0);
  assert.equal(await page.evaluate(() => window.hacked), undefined);
  // The long word wraps inside its bubble, and nothing is wider than the phone.
  const widths = await page
    .locator('.message')
    .first()
    .evaluate((m) => [m.scrollWidth - m.clientWidth, document.body.scrollWidth]);
  assert.deepEqual(widths, [0, 360]);
  assert.equal(await page.getByLabel('Chat message').count(), 0);
  await click('Sign in to chat');
  await see('dialog[aria-label="Account"]');
});

test('a sent message is shown once, the box is cleared and focus stays', async (t) => {
  const client = await setup(t, { signedIn: 'Asha' });
  const { page, input, button, say, see, texts, requests, focused, chat } = client;
  await see('.chat p:text-is("No messages yet. Start the conversation.")');
  assert.equal(await input.getAttribute('maxlength'), '240');
  const answered = page.waitForResponse((r) => r.request().method() === 'POST');
  await say('What a shot');
  await (await answered).finished();
  await see('.message.mine small:has-text("Asha · You")');
  await page.waitForFunction(() => window.chatHeard === 1, null, { polling: 20 });
  assert.deepEqual(await texts(), ['What a shot']);
  assert.equal(await input.inputValue(), '');
  assert.ok(await focused(input));
  // Moderation may take 8 s, so sending waits longer than the history does.
  assert.deepEqual(await requests(), ['GET 6000', 'POST 12000']);
  await input.fill('class act');
  await button.click();
  await see('.message >> nth=1');
  assert.ok(await focused(button));
  assert.equal(chat.messages.length, 2);
});

test('the answer alone shows the message of its sender', async (t) => {
  const { chat, say, see, input } = await setup(t, { signedIn: 'Asha' });
  chat.push = false;
  await say('No push for this one');
  await see('.message:has-text("No push for this one")');
  assert.equal(await input.inputValue(), '');
});

test('a lost answer keeps the text, and the push still shows the message', async (t) => {
  const { page, say, see, alert, input, texts } = await setup(t, { signedIn: 'Asha' });
  await page.route(HISTORY, async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    await route.fetch();
    await route.abort();
  });
  await say('Did this arrive?');
  await alert(UNREACHABLE);
  await see('.message.mine');
  assert.deepEqual(await texts(), ['Did this arrive?']);
  assert.equal(await input.inputValue(), 'Did this arrive?');
});

test('a refused message keeps its text and says why, until one gets through', async (t) => {
  const { page, chat, say, alert, input, texts, see } = await setup(t, { signedIn: 'Asha' });
  await say('you rubbish');
  await alert('This message looks abusive and was not sent');
  assert.equal(await input.inputValue(), 'you rubbish');
  chat.down = true;
  await say('pass it');
  await alert('Chat is unavailable for a moment. Try again shortly.');
  assert.equal(await input.inputValue(), 'pass it');
  chat.down = false;
  await input.press('Enter');
  await see('.message:has-text("pass it")');
  assert.equal(await page.locator('.chat [role="alert"]').count(), 0);
  await say('four');
  await see('.message >> nth=1');
  await say('five');
  await see('.message >> nth=2');
  await say('six');
  await alert('You are sending messages too fast. Try again in a few seconds.');
  assert.equal(await input.inputValue(), 'six');
  assert.deepEqual(await texts(), ['five', 'four', 'pass it']);
});

test('one message goes at a time, and text typed meanwhile is kept', async (t) => {
  const { page, input, button, say, see, requests } = await setup(t, { signedIn: 'Asha' });
  const sent = await hold(page, { method: 'POST' });
  await say('first');
  const release = await sent();
  assert.equal(await button.getAttribute('aria-disabled'), 'true');
  await input.press('Enter');
  await button.click({ force: true });
  await input.fill('second, half typed');
  await release();
  await see('.message:has-text("first")');
  await see('.chat button[aria-disabled="false"]');
  assert.equal(await input.inputValue(), 'second, half typed');
  assert.equal((await requests()).filter((r) => r.startsWith('POST')).length, 1);
});

test('an expired session signs out, keeps the draft and does not lose focus', async (t) => {
  const { page, say, click, see, input, focused, me } = await setup(t, { signedIn: 'Asha' });
  me.passwordHash = await hashPassword('test-password');
  await page.route(HISTORY, (route) =>
    route.request().method() === 'POST'
      ? route.fulfill({ status: 401, json: { error: 'Authentication token has expired' } })
      : route.fallback(),
  );
  await say('keep me');
  await see('.login:has-text("Sign in")');
  await see('.chat button:text-is("Sign in to chat")');
  assert.ok(await focused(page.locator('.chat h2')));
  await click('Sign in to chat');
  await page.getByLabel('Email', { exact: true }).fill(me.email);
  await page.getByLabel('Password', { exact: true }).fill('test-password');
  await page.locator('dialog .primary').click();
  await input.waitFor();
  assert.equal(await input.inputValue(), 'keep me');
  assert.ok(await focused(input));
});

test('a late 401 for one account leaves the next one signed in, with no draft', async (t) => {
  const { page, say, click, see, input, button, player } = await setup(t, { signedIn: 'Asha' });
  const bina = player('Bina');
  bina.passwordHash = await hashPassword('test-password');
  const expired = { status: 401, json: { error: 'Authentication token has expired' } };
  const sent = await hold(page, { method: 'POST', answer: expired });
  await say('from Asha');
  const release = await sent();
  await click('Asha');
  await click('Sign out');
  await click('Sign in');
  await page.getByLabel('Email', { exact: true }).fill(bina.email);
  await page.getByLabel('Password', { exact: true }).fill('test-password');
  await page.locator('dialog .primary').click();
  await see('.login:has-text("Bina")');
  await input.waitFor();
  assert.equal(await input.inputValue(), '');
  await release();
  await page.clock.runFor(100);
  await see('.login:has-text("Bina")');
  assert.equal(await input.count(), 1);
  assert.equal(await button.getAttribute('aria-disabled'), 'false');
});

test('pushed messages arriving together all show, and only 50 are kept', async (t) => {
  const { page, chat, see, texts, player } = await setup(t, {
    seed: ({ chat, player }) => {
      const ravi = player('Ravi');
      for (let i = 1; i <= 50; i++) chat.add(ravi, 'old ' + i);
    },
  });
  await see('.message >> nth=49');
  // The history that was already there is not read out.
  assert.deepEqual(await page.evaluate(() => window.announced), []);
  const mina = player('Mina');
  const both = [chat.add(mina, 'new 1'), chat.add(mina, 'new 2')];
  for (const message of both) chat.publish(message);
  await see('.message:has-text("new 2")');
  const shown = await texts();
  assert.deepEqual(shown.slice(0, 3), ['new 2', 'new 1', 'old 50']);
  assert.equal(shown.length, 50);
  assert.equal(shown.at(-1), 'old 3');
  assert.equal((await page.evaluate(() => window.announced)).length, 2);
});

test('a history answer that arrives late does not drop a newer message', async (t) => {
  const { page, chat, click, see, push, texts, player, reads } = await setup(t, {
    open: false,
    seed: ({ chat, player }) => chat.add(player('Ravi'), 'before'),
  });
  const sent = await hold(page, { method: 'GET', early: true });
  await click('Fan chat');
  const release = await sent();
  await see('.chat [role="status"]:text-is("Loading messages…")');
  await push(chat.add(player('Mina'), 'meanwhile'));
  await release();
  await see('.message:has-text("before")');
  assert.deepEqual(await texts(), ['meanwhile', 'before']);
  assert.equal(await reads(), 1);
});

test('messages missed while disconnected are read again, at a random moment', async (t) => {
  const client = await setup(t, {
    seed: ({ chat, player }) => chat.add(player('Ravi'), 'before'),
  });
  const { page, chat, see, texts, reads, reconnect, back, player } = client;
  await see('.message');
  await reconnect();
  chat.add(player('Mina'), 'while you were away');
  await back();
  // Not at once: hundreds of fans reconnect together.
  assert.equal(await reads(), 1);
  await page.clock.runFor(1100);
  await see('.message:has-text("while you were away")');
  assert.deepEqual(await texts(), ['while you were away', 'before']);
  assert.equal(await reads(), 2);
});

test('after a database restore the lower ids replace the old messages', async (t) => {
  const client = await setup(t, {
    seed: ({ chat, player }) => {
      const ravi = player('Ravi');
      for (let i = 1; i <= 50; i++) chat.add(ravi, 'old ' + i);
    },
  });
  const { page, chat, see, texts, reconnect, back, player } = client;
  await see('.message >> nth=49');
  await reconnect();
  chat.messages.length = 0;
  chat.add(player('Mina'), 'after the restore');
  await back();
  await page.clock.runFor(1100);
  await see('.message:has-text("after the restore")');
  assert.deepEqual(await texts(), ['after the restore']);
});

test('a message sent while the history is loading survives its answer', async (t) => {
  const client = await setup(t, {
    signedIn: 'Asha',
    open: false,
    seed: ({ chat, player }) => chat.add(player('Ravi'), 'before'),
  });
  const { page, chat, click, see, say, texts } = client;
  chat.push = false;
  const sent = await hold(page, { method: 'GET', early: true });
  await click('Fan chat');
  const release = await sent();
  const answered = page.waitForResponse((r) => r.request().method() === 'POST');
  await say('while loading');
  await (await answered).finished();
  await see('.chat input[aria-label="Chat message"][value=""]');
  await release();
  await see('.message:has-text("before")');
  assert.deepEqual(await texts(), ['while loading', 'before']);
});

test('chat counts as hearing from the server and leaves the match alone', async (t) => {
  const { page, chat, hub, see, push, player, reads } = await setup(t);
  await see('.score strong:text-is("0/0")');
  let connections = 0;
  hub.wss.on('connection', () => connections++);
  const mina = player('Mina');
  // Longer than the 15 s of silence that replaces a connection, with only chat in between.
  for (let i = 1; i <= 3; i++) {
    await page.clock.runFor(10_000);
    await push(chat.add(mina, 'still here ' + i));
  }
  await see('.message >> nth=2');
  await page.clock.runFor(1100);
  assert.equal(connections, 0);
  assert.equal(await reads(), 1);
  assert.equal(await page.locator('.score strong').first().textContent(), '0/0');
  await see('.badge.Live');
});

test('a history that cannot be loaded can be tried again without losing focus', async (t) => {
  let failing = true;
  const route = [
    HISTORY,
    (request) =>
      failing ? request.fulfill({ status: 500, json: { error: 'x' } }) : request.fallback(),
  ];
  const { page, alert, click, see, focused, reads } = await setup(t, {
    routes: [route],
    seed: ({ chat, player }) => chat.add(player('Ravi'), 'found you'),
  });
  await alert('Could not load the messages.');
  assert.equal(await page.locator('.chat :text("No messages yet")').count(), 0);
  failing = false;
  await click('Try again');
  await see('.message:has-text("found you")');
  assert.ok(await focused(page.locator('.chat h2')));
  assert.equal(await page.locator('.chat [role="alert"]').count(), 0);
  assert.equal(await reads(), 2);
  assert.deepEqual(await page.evaluate(() => window.announced), []);
});

test('the simulated preview has no chat and asks for none', async (t) => {
  const { page, see, click, reads } = await setup(t, { signedIn: 'Asha', open: false });
  // The preview is for a fan with no saved score: the live visit above has just saved one.
  await page.addInitScript(() => window.localStorage.removeItem('krik-saved'));
  await page.route('**/api/matches/demo', (route) => route.fulfill({ status: 503, json: {} }));
  await page.reload();
  await see('.badge.Preview');
  await click('Fan chat');
  await see('.chat p:text-is("Chat is off in this simulated preview.")');
  assert.equal(await page.getByLabel('Chat message').count(), 0);
  assert.equal(await reads(), 0);
});
