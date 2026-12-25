// Functions passed to the page run in the browser, where these exist.
/* global sessionStorage, window, document, localStorage, caches, fetch, Storage, DOMException */
import test, { after, before, mock } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, URL } from 'node:url';
import process from 'node:process';
import { chromium } from 'playwright';
import { createApp } from '../../api/src/app.js';
import { attachWebSocketHub } from '../../api/src/ws.js';
import { applyDelivery } from '../../api/src/engine.js';
import { DEMO_MATCH } from '../../api/src/db.js';
import { createSaver, lastUpdated, loadMatch, saveMatch } from '../src/savedMatch.js';
import viteConfig from '../vite.config.js';

const built = fileURLToPath(new URL('../dist/', import.meta.url));

let browser;
before(async () => {
  browser = await chromium.launch({ executablePath: process.env.BROWSER_EXE });
});
after(() => browser?.close());

// The real engine, app and hub over arrays.
function memoryStore() {
  let match = {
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
  const balls = [];
  function bowl(runs) {
    const delivery = { kind: 'legal', totalRuns: runs, batterRuns: runs, wicket: false };
    const { ball, nextMatch } = applyDelivery(match, delivery);
    const event = { ...ball, seq: balls.length + 1, recordedAt: new Date().toISOString() };
    balls.push(event);
    match = { ...match, ...nextMatch, lastSeq: event.seq, updatedAt: event.recordedAt };
    return event;
  }
  const since = (seq) => balls.filter((ball) => ball.seq > seq);
  const store = {
    getMatch: (id) => (id === DEMO_MATCH.id ? match : null),
    getBallsSince: (_, seq) => ({ balls: since(seq) }),
    getSnapshotAndBallsSince: (_, seq) => ({ match, highestSeq: match.lastSeq, balls: since(seq) }),
    getScorecardSnapshot: () => ({ match, gameBalls: balls, recentResults: [] }),
    getLeaderboard: () => ({
      game: 1,
      asOf: match.lastSeq,
      players: 0,
      entries: [],
      lastGame: null,
      me: null,
    }),
    listPredictions: () => [],
    listChatMessages: () => [],
    listCommentary: () => [],
    listSummaries: () => [],
  };
  return { store, bowl, state: () => ({ match, gameBalls: balls, recentResults: [] }) };
}

// waitForFunction takes a promise for true, so async conditions are polled from here.
async function until(check) {
  const end = Date.now() + 10_000;
  while (!(await check())) {
    assert.ok(Date.now() < end, 'timed out');
    await delay(50);
  }
}

const registrations = (page) =>
  page.evaluate(async () => (await window.navigator.serviceWorker.getRegistrations()).length);
// No worker is on its way in.
const settled = (page) =>
  page.evaluate(async () => {
    const found = await window.navigator.serviceWorker.getRegistration();
    return !found.installing && !found.waiting;
  });

// The build writes dist/sw.js with this plugin; a test uses it again to make a second version.
function writeWorker(dir) {
  const config = viteConfig({ mode: 'production', command: 'build' });
  const plugin = config.plugins.flat().find((p) => p.name === 'krikbuzz-service-worker');
  plugin.configResolved({ root: dir, build: { outDir: '.' } });
  plugin.closeBundle();
}

// A copy of the build that a test may deploy over.
function copyBuild(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'krik-offline-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.cpSync(built, dir, { recursive: true });
  return dir;
}

async function setup(t, options = {}) {
  const { query = '/?match=demo', init, worker = 'allow', balls = [1], hook } = options;
  const dir = copyBuild(t);
  const data = memoryStore();
  balls.forEach(data.bowl);
  const app = createApp({ store: data.store, staticDir: dir, logger: null });
  // A test can hold back the answer to a page load, or answer a request in the server's place.
  const link = { stall: false, since: [], hook };
  const server = http.createServer((request, response) => {
    if (link.stall && request.url.startsWith('/?')) return;
    if (link.hook?.(request, response, () => app(request, response), dir)) return;
    app(request, response);
  });
  const hub = attachWebSocketHub(server, { store: data.store, logger: { error() {} } });
  hub.wss.on('connection', (socket, request) =>
    link.since.push(Number(new URL(request.url, 'http://x').searchParams.get('since'))),
  );
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    serviceWorkers: worker,
  });
  const stop = () => {
    if (!server.listening) return;
    hub.wss.clients.forEach((socket) => socket.terminate());
    server.close();
    server.closeAllConnections();
  };
  const start = async () => {
    server.listen(port, '127.0.0.1');
    await once(server, 'listening');
  };
  t.after(async () => {
    await context.close();
    stop();
    await hub.close();
  });
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  t.after(() => assert.deepEqual(errors, []));
  if (init) await page.addInitScript(init);
  const origin = 'http://127.0.0.1:' + port;
  await page.goto(origin + query);
  const see = (selector) => page.locator(selector).first().waitFor();
  const count = (selector) => page.locator(selector).count();
  const text = (selector) => page.locator(selector).first().textContent();
  const score = (value) => see('.score strong:text-is("' + value + '")');
  const click = (name) => page.getByRole('button', { name, exact: true }).first().click();
  const publish = (runs) => hub.publishBall(DEMO_MATCH.id, data.bowl(runs));
  // The worker has all its files and answers for this page.
  const controlled = () => page.waitForFunction(() => !!window.navigator.serviceWorker.controller);
  const keys = () => page.evaluate(() => caches.keys());
  const stored = () =>
    page.evaluate(() => JSON.parse(localStorage.getItem('krik-saved'))?.matches ?? []);
  async function goOffline() {
    await context.setOffline(true);
    stop();
  }
  return {
    ...{ page, context, hub, link, data, dir, origin, stop, start, goOffline, controlled, keys },
    ...{ see, count, text, score, click, publish, stored },
  };
}

test('the app can be installed, and the server lets the worker be checked again', async (t) => {
  const { page, context, origin, see } = await setup(t);
  await see('.badge.Live');
  const session = await context.newCDPSession(page);
  const manifest = await session.send('Page.getAppManifest');
  assert.deepEqual(manifest.errors, []);
  assert.match(manifest.url, /manifest\.webmanifest$/);
  const { installabilityErrors } = await session.send('Page.getInstallabilityErrors');
  // A test context is private, which Chrome never installs from.
  assert.deepEqual(
    installabilityErrors.map((e) => e.errorId).filter((id) => id !== 'in-incognito'),
    [],
  );
  const data = JSON.parse(manifest.data);
  assert.equal(data.start_url, '/?match=demo');
  assert.equal(data.display, 'standalone');
  for (const icon of [...data.icons, { src: '/icons/apple-touch-icon.png', sizes: '180x180' }]) {
    const size = await page.evaluate(
      (src) =>
        new Promise((done, fail) => {
          const image = new window.Image();
          image.onload = () => done(image.naturalWidth + 'x' + image.naturalHeight);
          image.onerror = fail;
          image.src = src;
        }),
      icon.src,
    );
    assert.equal(size, icon.sizes);
  }
  const worker = await fetch(origin + '/sw.js');
  assert.match(worker.headers.get('content-type'), /javascript/);
  assert.match(worker.headers.get('cache-control'), /max-age=0/);
  // Not fetch, which adds its own `Cache-Control: no-cache` to a conditional request.
  const [again] = await once(
    http.get(origin + '/sw.js', { headers: { 'If-None-Match': worker.headers.get('etag') } }),
    'response',
  );
  again.resume();
  assert.equal(again.statusCode, 304);
  const sheet = await fetch(origin + '/manifest.webmanifest');
  assert.match(sheet.headers.get('content-type'), /application\/manifest\+json/);
  assert.match(await worker.text(), /^importScripts\('\/sw-push\.js'\);\n/);
});

test('offline, a reload shows the saved scorecard, and the live match returns fresh', async (t) => {
  const client = await setup(t);
  const { page, context, link, see, count, text, score, click, publish, keys } = client;
  await see('.badge.Live');
  await client.controlled();
  // Bowled just after the first save, so only the save on leaving the page has them.
  publish(4);
  publish(6);
  await score('11/0');

  await client.goOffline();
  await page.reload();
  await score('11/0');
  await see('.badge.Reconnecting');
  assert.match(await text('.savedNote b'), /^Last updated \d\d:\d\d:\d\d$/);
  assert.equal(
    (await text('.netbar')).replace('You are offline · ', ''),
    await text('.savedNote b'),
  );
  assert.equal(await count('.updated, .badge.Preview, .retry, .celebration'), 0);
  await see('.ask:has-text("Ask the match needs a connection")');
  await see('.savedNote:has-text("Chat and questions need a connection")');
  assert.equal(await count('.delivery'), 3);
  await see('.prediction button.primary[aria-disabled="true"]');
  await click('Scorecard');
  await see('.totals:has-text("11/0")');
  // The note stays on the slim score of the other screens, within a phone's first view.
  await page.locator('.savedNote').waitFor();
  assert.ok((await page.locator('.savedNote').boundingBox()).y < 844);

  // Nothing of the API is kept, so asking for it offline fails.
  const paths = await page.evaluate(async () => {
    const found = [];
    for (const name of await caches.keys())
      for (const request of await (await caches.open(name)).keys())
        found.push(new window.URL(request.url).pathname);
    return found;
  });
  assert.ok(paths.includes('/index.html'));
  assert.deepEqual(
    paths.filter((p) => p.startsWith('/api') || p === '/ws'),
    [],
  );
  assert.equal(
    await page.evaluate(() =>
      fetch('/api/health').then(
        () => 'answered',
        () => 'failed',
      ),
    ),
    'failed',
  );
  assert.equal((await keys()).length, 1);

  // The match went on meanwhile.
  client.data.bowl(2);
  link.since.length = 0;
  await client.start();
  await context.setOffline(false);
  await see('.badge.Live');
  await see('.totals:has-text("13/0")');
  assert.equal(await count('.savedNote, .netbar.offline'), 0);
  // Loaded afresh and followed from there, never from what was saved.
  assert.deepEqual(link.since, [4]);
});

test('beside a saved score no panel loads for ever or offers what cannot work', async (t) => {
  const { page, see, count, stop, controlled } = await setup(t);
  await see('.badge.Live');
  await controlled();
  const asha = { id: '1', name: 'Asha', email: 'a@example.test', role: 'fan', token: 'x.y.z' };
  await page.evaluate((fan) => sessionStorage.setItem('krik-user', JSON.stringify(fan)), asha);
  stop();
  for (const [screen, panel, words] of [
    ['chat', '.chat', 'Chat needs a connection'],
    ['leaderboard', '.leaderboard', 'The leaderboard appears when the live feed is back'],
    ['leaderboard', '.performance', 'Your performance appears when the live feed is back'],
    ['predict', '.history', 'Your predictions appear when the live feed is back'],
  ]) {
    await page.goto(page.url().split('/?')[0] + '/?match=demo&screen=' + screen);
    await see(panel + ':has-text("' + words + '")');
    assert.equal(await count(panel + ' .skeleton, ' + panel + ' [role="alert"]'), 0, panel);
  }
});

test('with only the server gone, it is a lost connection, and the home page says when', async (t) => {
  const { page, see, count, text, score, stop, start, controlled } = await setup(t);
  await see('.badge.Live');
  await controlled();
  stop();
  await page.reload();
  await score('1/0');
  await see('.retry:has-text("Connection lost")');
  await see('.savedNote b:has-text("Last updated")');
  assert.equal(await count('.netbar'), 0);
  await page.getByRole('button', { name: 'Krikbuzz home' }).click();
  await see('.preview .savedNote b');
  assert.match(await text('.preview .savedNote b'), /^Last updated \d\d/);
  await start();
  await page.getByRole('button', { name: 'Retry' }).click();
  await see('.badge.Live');
  assert.equal(await count('.savedNote'), 0);
});

test('Retry from a saved score leaves the keyboard on the heading', async (t) => {
  const { page, see, stop, start, controlled } = await setup(t);
  await see('.badge.Live');
  await controlled();
  stop();
  await page.reload();
  await see('.savedNote');
  await start();
  await page.getByRole('button', { name: 'Retry' }).focus();
  await page.keyboard.press('Enter');
  await see('.badge.Live');
  await page.waitForFunction(() => document.activeElement.tagName === 'H1');
});

test('a hidden page saves what it has at once', async (t) => {
  const { page, see, score, publish, stored } = await setup(t);
  await see('.badge.Live');
  publish(4);
  await score('5/0');
  assert.equal((await stored())[0].state.match.runs, 1);
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    document.dispatchEvent(new window.Event('visibilitychange'));
  });
  assert.equal((await stored())[0].state.match.runs, 5);
});

for (const [name, saved] of [
  ['is not JSON', '{oops'],
  [
    'has the wrong shape',
    '{"version":1,"matches":[{"id":"demo","state":{"match":{"id":"demo"}}}]}',
  ],
  ['is from another version', '{"version":2,"matches":[]}'],
]) {
  test('saved data that ' + name + ' leaves the preview', async (t) => {
    const { page, see, count } = await setup(t, { worker: 'block' });
    await see('.badge.Live');
    await page.addInitScript((value) => {
      localStorage.setItem('krik-saved', value);
    }, saved);
    await page.route('**/api/**', (route) => route.abort());
    await page.reload();
    await see('.badge.Preview');
    assert.equal(await count('.savedNote'), 0);
  });
}

test('full storage changes nothing while live', async (t) => {
  const init = () => {
    Storage.prototype.setItem = () => {
      throw new DOMException('full', 'QuotaExceededError');
    };
  };
  const { see, score, publish, stored } = await setup(t, { init, worker: 'block' });
  await see('.badge.Live');
  publish(4);
  await score('5/0');
  assert.deepEqual(await stored(), []);
});

test('a wrong address says so, whatever is saved for it', async (t) => {
  const { page, origin, see, count } = await setup(t, { worker: 'block' });
  await see('.badge.Live');
  await page.evaluate(() => {
    const saved = JSON.parse(localStorage.getItem('krik-saved'));
    saved.matches[0].id = saved.matches[0].state.match.id = 'other';
    window.addEventListener('pagehide', () =>
      localStorage.setItem('krik-saved', JSON.stringify(saved)),
    );
  });
  await page.goto(origin + '/?match=other');
  await see('h1:text-is("Match not found")');
  assert.equal(await count('.savedNote'), 0);
});

test('a new deployment arrives on the next load, and a broken one is not installed', async (t) => {
  const client = await setup(t);
  const { page, dir, see, keys, goOffline, controlled } = client;
  await see('.badge.Live');
  await controlled();
  const [first] = await keys();

  const index = path.join(dir, 'index.html');
  const html = fs.readFileSync(index, 'utf8');
  fs.writeFileSync(
    index,
    html.replace('<title>Krikbuzz Live</title>', '<meta name="v" content="2">'),
  );
  writeWorker(dir);
  await page.reload();
  assert.equal(await page.locator('meta[name="v"]').getAttribute('content'), '2');
  // The old cache goes when the second version takes over.
  await until(async () => {
    const names = await keys();
    return names.length === 1 && names[0] !== first;
  });
  const second = await keys();

  // A third version that names a file the server does not have, which it answers with the page.
  const worker = path.join(dir, 'sw.js');
  fs.writeFileSync(
    worker,
    fs
      .readFileSync(worker, 'utf8')
      .replace(/const VERSION = "\w+";/, 'const VERSION = "broken";')
      .replace('const FILES = [', 'const FILES = ["/assets/missing.js",'),
  );
  const outcome = await page.evaluate(async () => {
    const registration = await window.navigator.serviceWorker.getRegistration();
    const found = new Promise((done) =>
      registration.addEventListener('updatefound', () => done(registration.installing), {
        once: true,
      }),
    );
    await registration.update();
    const next = await found;
    // Either end: a worker that was wrongly installed must fail the test, not hang it.
    const over = () => ['redundant', 'activated'].includes(next.state);
    if (!over())
      await new Promise((done) => next.addEventListener('statechange', () => over() && done()));
    return next.state;
  });
  assert.equal(outcome, 'redundant');
  assert.ok((await keys()).includes(second[0]));

  await goOffline();
  await page.reload();
  assert.equal(await page.locator('meta[name="v"]').getAttribute('content'), '2');
  await see('.savedNote');
});

test('a page load that gets no answer is served from the kept page', async (t) => {
  const { page, link, see, controlled } = await setup(t);
  await see('.badge.Live');
  await controlled();
  link.stall = true;
  const start = Date.now();
  await page.reload({ timeout: 8000 });
  assert.ok(Date.now() - start >= 2900, 'the server was given its three seconds');
  await see('.badge.Live');
});

// The next build: its script has another name, and the page names that one.
function deploy(dir) {
  const assets = path.join(dir, 'assets');
  const old = fs.readdirSync(assets).find((name) => name.endsWith('.js'));
  const next = 'index-next.js';
  fs.writeFileSync(
    path.join(assets, next),
    fs.readFileSync(path.join(assets, old), 'utf8') + '\nwindow.build = 2;',
  );
  fs.rmSync(path.join(assets, old));
  const index = path.join(dir, 'index.html');
  fs.writeFileSync(index, fs.readFileSync(index, 'utf8').replace(old, next));
  writeWorker(dir);
}

const answer = (response, status, headers, body = '') => {
  response.writeHead(status, headers);
  response.end(body);
  return true;
};
const HTML = { 'Content-Type': 'text/html; charset=utf-8' };

// The app of the next build, from the kept files alone.
async function nextBuildOffline({ page, see, goOffline }) {
  await goOffline();
  await page.reload();
  await see('.savedNote');
  assert.equal(await page.evaluate(() => window.build), 2);
}

test('a deployment during the first install is not kept half, and the next load installs', async (t) => {
  let deployed = false;
  // The new build lands between the worker's script and its copy of the page.
  const hook = (request, response, serve, dir) => {
    if (deployed || request.url !== '/index.html') return false;
    deployed = true;
    deploy(dir);
    return false;
  };
  const client = await setup(t, { hook });
  const { page, see } = client;
  await see('.badge.Live');
  await until(async () => deployed && (await registrations(page)) === 0);
  await page.reload();
  await see('.badge.Live');
  await client.controlled();
  await nextBuildOffline(client);
});

test('a page that is not the app is not kept', async (t) => {
  let odd = 0;
  const hook = (request, response) =>
    request.url === '/index.html' && ++odd === 1 && answer(response, 200, HTML, 'Back soon');
  const { page, see, controlled, goOffline } = await setup(t, { hook });
  await see('.badge.Live');
  await until(async () => odd === 1 && (await registrations(page)) === 0);
  await page.reload();
  await controlled();
  await goOffline();
  await page.reload();
  await see('.savedNote');
});

for (const slow of [false, true]) {
  const when = slow ? 'and a slow load then still works' : 'and the next load installs';
  test('one old page during an update is not kept, ' + when, async (t) => {
    const client = await setup(t);
    const { page, dir, link, see, keys, controlled } = client;
    await see('.badge.Live');
    await controlled();
    const first = await keys();
    const old = fs.readFileSync(path.join(dir, 'index.html'));
    deploy(dir);
    let stale = false;
    link.hook = (request, response) => {
      if (stale || request.url !== '/index.html') return false;
      stale = true;
      return answer(response, 200, HTML, old);
    };
    await page.reload();
    await until(async () => stale && (await settled(page)));
    assert.ok((await keys()).includes(first[0]), 'the old worker is still in charge');
    if (slow) {
      // The kept page is the old one, and so must be the script kept beside it.
      link.stall = true;
      await page.reload();
      await see('.badge.Live');
      link.stall = false;
    }
    await page.reload();
    await until(async () => {
      const names = await keys();
      return names.length === 1 && names[0] !== first[0];
    });
    await nextBuildOffline(client);
  });
}

test('an error for the page itself is answered with the kept page, a redirect is followed', async (t) => {
  const { page, origin, link, see, controlled } = await setup(t);
  await see('.badge.Live');
  await controlled();
  for (const status of [502, 404]) {
    link.hook = (request, response) =>
      request.url.startsWith('/?') && answer(response, status, HTML, '<h1>No page</h1>');
    await page.reload();
    await see('.badge.Live');
  }
  link.hook = (request, response) =>
    request.url === '/?old=1' && answer(response, 302, { Location: '/?match=demo' });
  await page.goto(origin + '/?old=1');
  await see('.badge.Live');
  assert.equal(page.url(), origin + '/?match=demo');
});

test('a new version asks the server for its files, not the browser cache', async (t) => {
  // Served as a file that may be kept for an hour, which the install must not believe.
  const hook = (request, response, serve, dir) =>
    request.url === '/ball.svg' &&
    answer(
      response,
      200,
      { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'max-age=3600', Vary: 'Origin' },
      fs.readFileSync(path.join(dir, 'ball.svg')),
    );
  const { page, dir, see, keys, controlled } = await setup(t, { hook });
  await see('.badge.Live');
  await controlled();
  const [first] = await keys();
  fs.appendFileSync(path.join(dir, 'ball.svg'), '<!-- two -->');
  writeWorker(dir);
  await page.reload();
  await until(async () => {
    const names = await keys();
    return names.length === 1 && names[0] !== first;
  });
  const kept = await page.evaluate(async () => (await caches.match('/ball.svg')).text());
  assert.match(kept, /<!-- two -->/);
});

// The worker looks its files up by path, so no header that a server or proxy varies on matters.
test('kept files are found offline, whatever headers the server varies on', async (t) => {
  const vary = 'Origin, Accept-Encoding, Accept, User-Agent';
  const hook = (request, response) => {
    response.setHeader('Vary', vary);
    return false;
  };
  const { page, see, controlled, goOffline } = await setup(t, { hook });
  await see('.badge.Live');
  await controlled();
  const kept = await page.evaluate(async () => {
    const script = document.querySelector('script[type="module"]').src;
    return (await caches.match(new window.URL(script).pathname)).headers.get('Vary');
  });
  assert.match(kept, /User-Agent/);
  await goOffline();
  await page.reload();
  await see('.savedNote');
});

test('leaving the page saves what is waiting', async (t) => {
  const { page, see, score, publish, stored } = await setup(t, { worker: 'block' });
  await see('.badge.Live');
  publish(4);
  await score('5/0');
  await page.evaluate(() => window.dispatchEvent(new window.Event('pagehide')));
  assert.equal((await stored())[0].state.match.runs, 5);
});

test('saved data that breaks the screen is forgotten, so a reload starts clean', async (t) => {
  const { page, see, count, stored } = await setup(t, { worker: 'block' });
  await see('.badge.Live');
  const saved = await page.evaluate(() => localStorage.getItem('krik-saved'));
  const damaged = saved.replace('"bowlerIndex":0', '"bowlerIndex":"x"');
  assert.notEqual(damaged, saved);
  await page.addInitScript((value) => {
    if (sessionStorage.getItem('damaged')) return;
    sessionStorage.setItem('damaged', '1');
    window.addEventListener('DOMContentLoaded', () => localStorage.setItem('krik-saved', value));
    localStorage.setItem('krik-saved', value);
  }, damaged);
  await page.route('**/api/**', (route) => route.abort());
  await page.reload();
  await see('h1:text-is("Something went wrong")');
  assert.deepEqual(await stored(), []);
  await page.getByRole('button', { name: 'Reload the page' }).click();
  await see('.badge.Preview');
  assert.equal(await count('.savedNote'), 0);
});

test('the version follows the content of the files', (t) => {
  const dir = copyBuild(t);
  const version = () => {
    writeWorker(dir);
    return fs.readFileSync(path.join(dir, 'sw.js'), 'utf8').match(/VERSION = "(\w+)"/)[1];
  };
  const first = version();
  assert.equal(version(), first);
  fs.appendFileSync(path.join(dir, 'ball.svg'), ' ');
  const second = version();
  assert.notEqual(second, first);
  fs.appendFileSync(path.join(dir, 'sw-push.js'), '//');
  assert.notEqual(version(), second);
});

// The browser's storage, for the parts that need no page.
function fakeStorage(t) {
  const items = new Map();
  globalThis.localStorage = {
    getItem: (key) => items.get(key) ?? null,
    setItem: (key, value) => items.set(key, value),
  };
  t.after(() => delete globalThis.localStorage);
  return items;
}
const scored = (runs, updatedAt, id = 'demo') => {
  const data = memoryStore();
  for (let i = 0; i < runs; i++) data.bowl(1);
  const state = data.state();
  return { ...state, match: { ...state.match, id, updatedAt } };
};
const noon = '2026-12-25T12:00:00.000Z';

test('only a state the page can draw is read back', (t) => {
  const items = fakeStorage(t);
  const good = scored(2, noon);
  saveMatch('demo', good);
  assert.equal(loadMatch('demo').match.runs, 2);
  assert.equal(loadMatch('other'), null);
  const spoil = [
    (s) => (s.match.id = 'other'),
    (s) => (s.match.updatedAt = 'yesterday'),
    (s) => delete s.match.teamBatting,
    (s) => delete s.match.oversPerInnings,
    (s) => (s.match.lastSeq = 'x'),
    (s) => (s.gameBalls = null),
    (s) => (s.gameBalls = [null]),
    (s) => delete s.gameBalls[0].batterName,
    (s) => (s.gameBalls[0].batterRuns = -1),
    (s) => (s.recentResults = [3]),
  ];
  for (const change of spoil) {
    const state = JSON.parse(JSON.stringify(good));
    change(state);
    items.set('krik-saved', JSON.stringify({ version: 1, matches: [{ id: 'demo', state }] }));
    assert.equal(loadMatch('demo'), null, String(change));
  }
  for (const value of ['{', 'null', '7', '{"version":1}', '{"version":1,"matches":[null]}']) {
    items.set('krik-saved', value);
    assert.equal(loadMatch('demo'), null, value);
  }
  globalThis.localStorage = {
    getItem() {
      throw new Error('blocked');
    },
    setItem() {
      throw new Error('full');
    },
  };
  assert.equal(loadMatch('demo'), null);
  saveMatch('demo', good);
});

test('the latest few matches are kept, and an older score never replaces a newer', (t) => {
  fakeStorage(t);
  for (const id of ['a', 'b', 'c', 'd']) saveMatch(id, scored(1, noon, id));
  assert.deepEqual(
    ['a', 'b', 'c', 'd'].map((id) => !!loadMatch(id)),
    [false, true, true, true],
  );
  saveMatch('d', scored(5, '2026-12-25T12:05:00.000Z', 'd'));
  saveMatch('d', scored(3, noon, 'd'));
  assert.equal(loadMatch('d').match.runs, 5);
});

test('saving is at once, then at most every five seconds', (t) => {
  fakeStorage(t);
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 100_000 });
  t.after(() => mock.timers.reset());
  const saver = createSaver('demo');
  const runs = () => loadMatch('demo').match.runs;
  saver.keep(scored(1, noon));
  assert.equal(runs(), 1);
  saver.keep(scored(2, noon));
  mock.timers.tick(4000);
  saver.keep(scored(3, noon));
  assert.equal(runs(), 1);
  mock.timers.tick(1000);
  assert.equal(runs(), 3);
  saver.keep(scored(4, noon));
  saver.flush();
  assert.equal(runs(), 4);
});

test('the date is named when the update was not today', () => {
  const at = new Date(2026, 11, 24, 23, 59, 5);
  assert.equal(lastUpdated(at, new Date(2026, 11, 24, 23, 59, 30)), 'Last updated 23:59:05');
  assert.equal(
    lastUpdated(at, new Date(2026, 11, 25, 0, 0, 1)),
    'Last updated 24 Dec 2026, 23:59:05',
  );
});

test('with nothing saved, the preview stays as it was', async (t) => {
  const { page, see, count, controlled, goOffline } = await setup(t);
  await see('.badge.Live');
  await controlled();
  await page.evaluate(() => {
    window.addEventListener('pagehide', () => localStorage.clear());
  });
  await goOffline();
  await page.reload();
  await see('.badge.Preview');
  await delay(300);
  assert.equal(await count('.savedNote'), 0);
});
