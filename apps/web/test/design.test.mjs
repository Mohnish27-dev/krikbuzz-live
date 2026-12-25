// Functions passed to the page run in the browser, where these exist.
/* global window, document, localStorage, sessionStorage, getComputedStyle */
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import { fileURLToPath, URL } from 'node:url';
import process from 'node:process';
import { chromium } from 'playwright';
import { createApp } from '../../api/src/app.js';
import { attachWebSocketHub } from '../../api/src/ws.js';
import { applyDelivery } from '../../api/src/engine.js';
import { DEMO_MATCH } from '../../api/src/db.js';

const WIDTHS = [320, 375, 560, 800, 920, 1360];
const TABS = [
  'Live',
  'Scorecard',
  'Predict',
  'Leaderboard',
  'Fan chat',
  'Commentary',
  'Ask the match',
];
const FAN = { id: '1', name: 'Asha', email: 'asha@example.test', token: 'test-token' };

let browser, server, hub, url;

// A second innings with a result behind it, and one delivery of every colour.
function playedMatch() {
  let match = {
    ...DEMO_MATCH,
    currentGame: 1,
    currentInnings: 1,
    oversPerInnings: 2,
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
  const bowl = (runs, kind = 'legal', wicket = false) => {
    const { ball, nextMatch } = applyDelivery(match, {
      kind,
      totalRuns: runs,
      batterRuns: kind === 'legal' ? runs : runs - 1,
      wicket,
    });
    const event = { ...ball, seq: balls.length + 1, recordedAt: new Date().toISOString() };
    balls.push(event);
    match = { ...match, ...nextMatch, lastSeq: event.seq, updatedAt: event.recordedAt };
  };
  for (const runs of [6, 6, 6, 6, 6, 6, 4, 4, 4, 4, 4, 4]) bowl(runs);
  bowl(4);
  bowl(6);
  bowl(0, 'legal', true);
  bowl(1, 'wide');
  bowl(1);
  return { match, balls };
}

before(async () => {
  const { match, balls } = playedMatch();
  const store = {
    getMatch: () => match,
    getBallsSince: (_, since) => ({ balls: balls.filter((ball) => ball.seq > since) }),
    getSnapshotAndBallsSince: (_, since) => ({
      match,
      highestSeq: match.lastSeq,
      ...store.getBallsSince(_, since),
    }),
  };
  server = http.createServer(
    createApp({
      store,
      jwtSecret: 'test-only',
      staticDir: fileURLToPath(new URL('../dist/', import.meta.url)),
      logger: null,
    }),
  );
  hub = attachWebSocketHub(server, { store, logger: { error() {} } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  url = 'http://127.0.0.1:' + server.address().port;
  browser = await chromium.launch({ executablePath: process.env.BROWSER_EXE });
});
after(async () => {
  await browser?.close();
  await hub?.close();
  server?.close();
});

// What the fan's own routes answer, so that every state of the screens can be shown.
async function stubFanRoutes(page) {
  const row = (userId, name, rank) => ({ userId, name, rank, points: 13, predictions: 2 });
  const rows = [row('2', 'Ravi', 1), row(FAN.id, FAN.name, 2)];
  const answers = {
    leaderboard: {
      game: 1,
      asOf: 1,
      players: 2,
      entries: rows,
      me: rows[1],
      lastGame: null,
    },
    predictions: {
      predictions: [{ game: 1, innings: 2, over: 2, bucket: '6-10', status: 'pending' }],
    },
    chat: {
      messages: [
        { id: 1, userId: '2', name: 'Ravi', text: 'What a start', createdAt: new Date() },
        { id: 2, userId: FAN.id, name: FAN.name, text: 'Big six', createdAt: new Date() },
      ],
    },
    commentary: { commentary: [{ seq: 17, text: 'Pushed into the gap for one.' }] },
    summaries: {
      summaries: [
        {
          game: 1,
          innings: 1,
          seq: 12,
          team: 'Mumbai Indians',
          runs: 60,
          wickets: 0,
          overs: '2.0',
          highlights: ['Six sixes in the first over.'],
        },
      ],
    },
    ask: { answer: 'Rohit Sharma, in Match 1.' },
    simulate: { state: 'running', intervalMs: 2500 },
  };
  const provider = { name: 'gemini', model: 'm', dailyLimit: 500, usedToday: 1 };
  const spent = { day: '2026-12-25', provider: 'gemini', model: 'm', feature: 'ask' };
  await page.route('**/api/ai/usage', (route) =>
    route.fulfill({
      json: {
        providers: [
          { ...provider, state: 'ok' },
          { ...provider, name: 'gateway', state: 'cooling-down' },
        ],
        usage: [{ ...spent, requests: 2, failures: 0, inputTokens: 9, outputTokens: 9 }],
      },
    }),
  );
  await page.route(/\/api\/matches\/demo\/(\w+)/, (route) => {
    const what = new URL(route.request().url()).pathname.split('/').at(-1);
    if (what === 'balls') return route.fallback();
    if (what === 'chat' && route.request().method() === 'POST')
      return route.fulfill({ status: 500, json: { error: 'That message could not be sent.' } });
    return route.fulfill({ json: answers[what] });
  });
  await page.route('**/api/auth/login', (route) =>
    route.fulfill({ status: 401, json: { error: 'Wrong email or password' } }),
  );
}

async function open(t, options = {}) {
  const { colorScheme = 'light', viewport, signedIn, init, ready = '.badge.Live' } = options;
  const context = await browser.newContext({
    colorScheme,
    viewport: viewport ?? { width: 390, height: 844 },
    reducedMotion: options.reducedMotion,
    // Routes are faked here, which a service worker would answer around.
    serviceWorkers: 'block',
  });
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(7000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  t.after(() => assert.deepEqual(errors, []));
  if (init) await page.addInitScript(init);
  if (signedIn)
    await page.addInitScript((fan) => sessionStorage.setItem('krik-user', JSON.stringify(fan)), {
      ...FAN,
      role: options.role,
    });
  await stubFanRoutes(page);
  await page.goto(url + (options.path ?? '/?match=demo'));
  const see = (selector) => page.locator(selector).first().waitFor();
  const click = (name) => page.getByRole('button', { name, exact: true }).first().click();
  if (ready) await see(ready);
  const theme = () => page.evaluate(() => document.documentElement.dataset.theme);
  const becomes = (name) =>
    page.waitForFunction((n) => document.documentElement.dataset.theme === n, name, {
      timeout: 7000,
    });
  const barColour = () => page.locator('meta[name="theme-color"]').getAttribute('content');
  return { page, see, click, theme, becomes, barColour };
}

const colourScheme = (page) =>
  page.evaluate(() => getComputedStyle(document.documentElement).colorScheme);

// Changes the system theme and waits for the page to hear of it. Two changes with no frame
// between them would reach the page as none.
async function systemTurns(page, colorScheme) {
  await page.evaluate(() => {
    window.turned = false;
    const system = window.matchMedia('(prefers-color-scheme: dark)');
    // Added after the app's own listener, so the app has acted by the time this runs.
    system.addEventListener('change', () => (window.turned = true), { once: true });
  });
  await page.emulateMedia({ colorScheme });
  await page.waitForFunction(() => window.turned);
}

test('the theme follows the system while no choice is stored', async (t) => {
  const { page, theme, becomes, barColour } = await open(t, { colorScheme: 'dark' });
  assert.equal(await theme(), 'dark');
  assert.equal(await colourScheme(page), 'dark');
  const darkBar = await barColour();
  await page.emulateMedia({ colorScheme: 'light' });
  await becomes('light');
  assert.equal(await colourScheme(page), 'light');
  assert.notEqual(await barColour(), darkBar);
});

test('the header button switches the theme, and the choice is kept', async (t) => {
  const { page, see, click, theme, becomes, barColour } = await open(t);
  const lightBar = await barColour();
  const lightPage = await page.evaluate(() => getComputedStyle(document.body.parentNode).color);
  await click('Switch to dark theme');
  await becomes('dark');
  assert.notEqual(await barColour(), lightBar);
  assert.notEqual(
    await page.evaluate(() => getComputedStyle(document.body.parentNode).color),
    lightPage,
  );
  assert.equal(await page.evaluate(() => localStorage.getItem('krik-theme')), 'dark');
  // The system says light, and keeps saying it: the choice wins, also after a reload.
  await page.reload();
  await see('.badge.Live');
  assert.equal(await theme(), 'dark');
  // The system changes back and forth: only the stored choice explains staying dark.
  await systemTurns(page, 'dark');
  await systemTurns(page, 'light');
  assert.equal(await theme(), 'dark');
  await click('Switch to light theme');
  await becomes('light');
  await systemTurns(page, 'dark');
  assert.equal(await theme(), 'light');
});

test('a theme chosen in one tab reaches the other open tab', async (t) => {
  const { page, theme, becomes } = await open(t);
  const other = await page.context().newPage();
  await other.goto(page.url());
  await other.getByRole('button', { name: 'Switch to dark theme' }).click();
  await becomes('dark');
  // It counts as a choice here too.
  await systemTurns(page, 'dark');
  await systemTurns(page, 'light');
  assert.equal(await theme(), 'dark');
});

test('a junk stored theme falls back to the system', async (t) => {
  const init = () => localStorage.setItem('krik-theme', '{blue');
  const { theme, becomes, page } = await open(t, { colorScheme: 'dark', init });
  assert.equal(await theme(), 'dark');
  await page.emulateMedia({ colorScheme: 'light' });
  await becomes('light');
});

test('blocked storage still gives a working page and switch', async (t) => {
  const init = () =>
    Object.defineProperty(window, 'localStorage', {
      get() {
        throw new Error('blocked');
      },
    });
  const { page, click, theme, becomes } = await open(t, { colorScheme: 'dark', init });
  assert.equal(await theme(), 'dark');
  await click('Switch to light theme');
  await becomes('light');
  // The choice holds for this visit, though it could not be saved.
  await systemTurns(page, 'light');
  await systemTurns(page, 'dark');
  assert.equal(await theme(), 'light');
});

test('the theme is set before the app bundle runs', async (t) => {
  for (const [colorScheme, stored, expected] of [
    ['dark', null, 'dark'],
    ['light', 'dark', 'dark'],
    ['dark', 'light', 'light'],
  ]) {
    // Routes are faked here, which a service worker would answer around.
    const context = await browser.newContext({ colorScheme, serviceWorkers: 'block' });
    t.after(() => context.close());
    const page = await context.newPage();
    if (stored)
      await page.addInitScript((value) => localStorage.setItem('krik-theme', value), stored);
    await page.route('**/assets/*.js', (route) => route.abort());
    await page.goto(url + '/?match=demo');
    assert.equal(await page.locator('#root').innerHTML(), '');
    assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), expected);
  }
});

// Every piece of text on screen with a contrast below what WCAG asks, from computed styles.
// Behind a gradient every stop counts. The stadium drawing cannot be read this way, so the hero
// is measured against its own colour under it.
function lowContrast() {
  const parse = (colour) => {
    const [r, g, b, a = 1] = colour.match(/[\d.]+/g).map(Number);
    return { r, g, b, a };
  };
  const over = (top, under) => ({
    r: top.r * top.a + under.r * (1 - top.a),
    g: top.g * top.a + under.g * (1 - top.a),
    b: top.b * top.a + under.b * (1 - top.a),
    a: 1,
  });
  const light = ({ r, g, b }) => {
    const [x, y, z] = [r, g, b].map((part) => {
      const v = part / 255;
      return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * x + 0.7152 * y + 0.0722 * z;
  };
  const ratio = (one, two) => {
    const [low, high] = [light(one), light(two)].sort((a, b) => a - b);
    return (high + 0.05) / (low + 0.05);
  };
  function backgrounds(element) {
    const chain = [];
    for (let node = element; node; node = node.parentElement) chain.unshift(node);
    let found = [{ r: 255, g: 255, b: 255, a: 1 }];
    for (const node of chain) {
      const { backgroundColor, backgroundImage } = getComputedStyle(node);
      found = found.map((under) => over(parse(backgroundColor), under));
      const stops = (backgroundImage.match(/rgba?\([^)]+\)/g) ?? []).map(parse);
      found = found.flatMap((under) => [under, ...stops.map((stop) => over(stop, under))]);
      // Enough to hold the lightest and darkest, without growing for ever.
      found.sort((a, b) => light(a) - light(b));
      if (found.length > 6) found = [...found.slice(0, 3), ...found.slice(-3)];
    }
    return found;
  }
  const bad = [];
  let checked = 0;
  // An open dialog covers the rest of the page.
  const root = document.querySelector('dialog[open]') ?? document.body;
  for (const element of [root, ...root.querySelectorAll('*')]) {
    if (element.closest('svg, option, .sr-only') || !element.getClientRects().length) continue;
    const text = [...element.childNodes]
      .filter((node) => node.nodeType === 3)
      .map((node) => node.textContent)
      .join('')
      .trim();
    const field = element.matches('input, select');
    if (!text && !field) continue;
    let opacity = 1;
    for (let node = element; node; node = node.parentElement)
      opacity *= Number(getComputedStyle(node).opacity);
    if (!opacity) continue;
    const style = getComputedStyle(element);
    const placeholder = element.matches('input') && !element.value;
    const colour = placeholder
      ? getComputedStyle(element, '::placeholder').color
      : getComputedStyle(element).color;
    if (placeholder && !element.placeholder) continue;
    const size = parseFloat(style.fontSize);
    const large = size >= 24 || (size >= 19 && Number(style.fontWeight) >= 700);
    const worst = Math.min(
      ...backgrounds(element).map((under) => {
        const top = parse(colour);
        return ratio(over({ ...top, a: top.a * opacity }, under), under);
      }),
    );
    checked++;
    if (worst < (large ? 3 : 4.5))
      bad.push((element.className || element.tagName) + ' "' + text + '" ' + worst.toFixed(2));
  }
  return { bad, checked };
}

// The focus ring against everything it is drawn on.
function faintFocusRing() {
  const probe = document.createElement('i');
  document.body.append(probe);
  const read = (name) => {
    probe.style.color = 'var(--' + name + ')';
    return getComputedStyle(probe).color.match(/\d+/g).map(Number);
  };
  const light = (colour) => {
    const [r, g, b] = colour.map((part) => {
      const v = part / 255;
      return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const ring = light(read('focus-ring'));
  const faint = ['page', 'surface', 'surface-raised', 'surface-inset', 'hero'].filter((name) => {
    const [low, high] = [ring, light(read(name))].sort((a, b) => a - b);
    return (high + 0.05) / (low + 0.05) < 3;
  });
  probe.remove();
  return faint;
}

for (const colorScheme of ['light', 'dark']) {
  test('text is readable on every screen in the ' + colorScheme + ' theme', async (t) => {
    // Without motion nothing is caught half faded or half way between two colours.
    const options = { colorScheme, reducedMotion: 'reduce', viewport: { width: 390, height: 844 } };
    const { page, see, click } = await open(t, { ...options, signedIn: true });
    async function readable(screen) {
      const { bad, checked } = await page.evaluate(lowContrast);
      assert.ok(checked > 3, screen + ': only ' + checked + ' texts found');
      assert.deepEqual(bad, [], screen);
    }
    assert.deepEqual(await page.evaluate(faintFocusRing), []);
    await click('Who is the highest run scorer?');
    await see('.response:has-text("Rohit")');
    await see('.commentary');
    await see('.summary article');
    await readable('live');
    await click('Scorecard');
    await see('.totals');
    await readable('scorecard');
    await click('Predict');
    await see('.history .fall');
    await see('.standing.mine');
    await readable('predictions, locked');
    await click('Leaderboard');
    await see('.standing.mine');
    await readable('leaderboard');
    await click('Fan chat');
    await see('.message.mine');
    await readable('chat');
    await page.getByLabel('Chat message').fill('Hello');
    await click('Send message');
    await see('.chat [role="alert"]');
    await readable('chat alert');
    await click('Asha');
    await see('dialog[open]');
    await readable('account');
    await click('Sign out');
    await see('.chat .signIn');
    await readable('signed out');
    await click('Commentary');
    await see('.feed .commentary');
    await readable('commentary');
    await click('Ask the match');
    await see('.conversation .response');
    await readable('ask');
    await click('Leaderboard');
    await see('.performance .primary');
    await readable('performance, signed out');
    await click('Krikbuzz home');
    await see('.preview .teams');
    await readable('landing');
    await click('Predict');
    await see('.prediction .primary');
    await readable('predictions, signed out');
    await click('Sign in');
    await page.getByLabel('Email', { exact: true }).fill('a@example.test');
    await page.getByLabel('Password', { exact: true }).fill('wrong');
    await page.locator('dialog .primary').click();
    await see('dialog [role="alert"]');
    await readable('sign in refused');
    await click('Close');
    // The connection is lost, which brings up the retry bar and closes the prediction.
    await page.routeWebSocket(/\/ws/, (socket) => socket.close());
    for (const client of hub.wss.clients) client.close();
    await see('.retry');
    await readable('reconnecting');
  });
}

for (const colorScheme of ['light', 'dark']) {
  test('the admin screen is readable and fits in the ' + colorScheme + ' theme', async (t) => {
    const path = '/?match=demo&screen=admin';
    const options = { colorScheme, reducedMotion: 'reduce', signedIn: true, role: 'admin', path };
    const { page, see } = await open(t, options);
    await see('.usage tbody tr');
    await see('.facts dd.running');
    const { bad, checked } = await page.evaluate(lowContrast);
    assert.ok(checked > 20, 'only ' + checked + ' texts found');
    assert.deepEqual(bad, []);
    for (const width of WIDTHS) {
      await page.setViewportSize({ width, height: 880 });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
    }
  });
}

test('no screen scrolls sideways at any width, in either theme', async (t) => {
  const init = () =>
    sessionStorage.setItem(
      'krik-user',
      JSON.stringify({ id: '1', name: 'W'.repeat(60), email: 'w@example.test', token: 'x' }),
    );
  for (const colorScheme of ['light', 'dark']) {
    const { page, click } = await open(t, { colorScheme, init });
    for (const width of WIDTHS) {
      await page.setViewportSize({ width, height: 880 });
      for (const tab of ['Krikbuzz home', ...TABS]) {
        await click(tab);
        assert.equal(
          await page.evaluate(() => document.documentElement.scrollWidth),
          width,
          tab + ' at ' + width + ', ' + colorScheme,
        );
      }
      // The header stays on one line, and the switch stays big enough to tap.
      const box = await page.getByRole('button', { name: /Switch to/ }).boundingBox();
      assert.ok(box.width >= 40 && box.height >= 40, JSON.stringify(box));
      const login = await page.locator('.login').boundingBox();
      const brand = await page.locator('header .brand').boundingBox();
      assert.ok(Math.abs(box.y + box.height / 2 - (login.y + login.height / 2)) < 2);
      assert.ok(brand.x + brand.width <= box.x, 'the logo runs into the switch at ' + width);
      assert.ok(login.x + login.width <= width, 'the account button is cut at ' + width);
    }
  }
});

test('interface icons are hidden from assistive technology', async (t) => {
  const { page, click } = await open(t, { signedIn: true });
  for (const tab of TABS) {
    await click(tab);
    assert.ok((await page.locator('.lucide').count()) > 5);
    assert.equal(await page.locator('.lucide:not([aria-hidden="true"])').count(), 0, tab);
  }
});

test('reduced motion turns every animation and transition off', async (t) => {
  const { page } = await open(t);
  const moving = () =>
    page.evaluate(() =>
      [...document.querySelectorAll('*')].reduce(
        (count, element) => {
          const style = getComputedStyle(element);
          return {
            animations: count.animations + (style.animationName !== 'none'),
            transitions: count.transitions + /[1-9]/.test(style.transitionDuration),
          };
        },
        { animations: 0, transitions: 0 },
      ),
    );
  const before = await moving();
  assert.ok(before.animations > 3 && before.transitions > 3, JSON.stringify(before));
  await page.emulateMedia({ reducedMotion: 'reduce' });
  assert.deepEqual(await moving(), { animations: 0, transitions: 0 });
});

const source = async (name) =>
  (await readFile(new URL('../src/' + name, import.meta.url), 'utf8')).replace(
    /\/\*[\s\S]*?\*\//g,
    '',
  );

test('styles.css holds no raw colour, duration, radius or font size', async () => {
  const styles = await source('styles.css');
  const declarations = [...styles.matchAll(/([\w-]+):\s*([^;{}]+);/g)];
  assert.ok(declarations.length > 200);
  const named = /(?<![\w-])(white|black|red|green|blue|yellow|orange|purple|gray|grey|silver)\b/i;
  const raw = declarations.filter(([, property, value]) => {
    if (/#[\da-f]{3,8}\b|\b(rgba?|hsla?|oklch|oklab)\(/i.test(value) || named.test(value))
      return true;
    if (property === 'font-size') return /\dpx/.test(value.replace('27px, 7vw', ''));
    if (property === 'border-radius') return /[1-9]/.test(value.replace(/var\([^)]*\)/g, ''));
    return /^(animation|transition)/.test(property) && /\d(s|ms)\b/.test(value);
  });
  assert.deepEqual(
    raw.map(([text]) => text),
    [],
  );
});

test('every variable styles.css reads is one tokens.css defines', async () => {
  const [styles, tokens] = await Promise.all([source('styles.css'), source('tokens.css')]);
  const used = [...styles.matchAll(/var\((--[\w-]+)/g)].map((match) => match[1]);
  assert.ok(used.length > 100);
  assert.deepEqual(
    used.filter((name) => !tokens.includes(name + ':')),
    [],
  );
});
