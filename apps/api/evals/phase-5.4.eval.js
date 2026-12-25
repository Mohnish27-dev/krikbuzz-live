// Phase 5.4 acceptance evals: offline scorecard, voice questions and wicket notifications.
// Written from the roadmap checklist. The offline and voice evals need a browser (see
// BROWSER_EXE); the notification evals also need TEST_DATABASE_URL.
/* global caches, document, self, window */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createDecipheriv,
  createECDH,
  createPublicKey,
  hkdfSync,
  randomBytes,
  verify,
} from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createPush } from '../src/push.js';
import { createPgStore } from '../src/store.js';
import { generateVapidKeys } from '../src/webpush.js';
import { lowContrast, staticDir, useBrowser } from './browser.js';
import { createWorld, options as serverOptions } from './server.js';
import {
  createStore,
  options as pgOptions,
  out,
  run,
  startMatch,
  startServer,
  until,
} from './support.js';

const options = { timeout: 90_000 };
const open = useBrowser();
const live = (page) => page.locator('.badge.Live').waitFor();
const score = (page, value) => page.locator(`.score strong:text-is("${value}")`).first().waitFor();
const nav = (page, name) => page.getByRole('navigation').getByRole('button', { name, exact: true });
const asString = (page) => page.locator('body').innerText();

// ---- Bonus 1: offline scorecard ----

// Waits until the service worker is in charge, as it is on a fan's second visit.
async function installed(page) {
  await page.evaluate(() => navigator.serviceWorker.ready);
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
}

test('PWA: the page can be installed', options, async (t) => {
  const { origin } = await startServer(t, { staticDir });
  const { page } = await open(t, `http://${origin}/?match=demo`);
  await live(page);
  const href = await page.locator('link[rel="manifest"]').getAttribute('href');
  const response = await page.request.get(new URL(href, page.url()).href);
  assert.equal(response.status(), 200);
  const manifest = await response.json();
  assert.ok(manifest.name && manifest.short_name && manifest.start_url);
  assert.equal(manifest.display, 'standalone');
  assert.ok(manifest.icons.some((icon) => /maskable/.test(icon.purpose ?? '')));
  for (const icon of manifest.icons) {
    const real = await page.evaluate(
      async (src) => {
        const image = new window.Image();
        image.src = src;
        await image.decode();
        return `${image.naturalWidth}x${image.naturalHeight}`;
      },
      new URL(icon.src, new URL(href, page.url())).href,
    );
    if (icon.sizes !== 'any') assert.equal(real, icon.sizes, icon.src);
  }
  for (const size of ['192x192', '512x512']) {
    assert.ok(
      manifest.icons.some((icon) => icon.sizes === size && icon.type === 'image/png'),
      size,
    );
  }
});

test('PWA: the last scorecard is there with no network and no server', options, async (t) => {
  const { origin, bowl, hub } = await startServer(t, { staticDir });
  const { page, context, errors } = await open(t, `http://${origin}/?match=demo`);
  await live(page);
  await installed(page);
  for (const ball of [run(4), out, run(6), run(1)]) {
    await bowl('demo', ball);
    await delay(50);
  }
  await score(page, '11/1');
  await delay(6000); // Longer than the few seconds between two saves.
  const last = await bowl('demo', run(2));
  await score(page, '13/1');
  await page.reload(); // Leaving the page saves what is on screen.
  await live(page);

  await context.setOffline(true);
  await delay(2000); // So that the time of the score and the time of the visit differ.
  await page.reload();
  await score(page, '13/1');
  assert.equal(await page.locator('.badge.Live').count(), 0);
  assert.equal(await page.locator('.badge.Preview').count(), 0, 'real data, not the simulation');
  assert.match(await asString(page), /offline/i);
  const at = new Date(last.recordedAt).toTimeString().slice(0, 8);
  assert.match(await asString(page), new RegExp(`last updated[^]{0,20}${at}`, 'i'));
  await nav(page, 'Scorecard').click();
  assert.match(
    (await page.locator('main').innerText()).replace(/\s+/g, ' '),
    /Fall of wickets.*4\/1/i,
  );
  await nav(page, 'Commentary').click();
  assert.equal(await page.locator('#feed .delivery').count(), 5);
  await nav(page, 'Predict').click();
  assert.equal(await page.locator('.prediction .primary').getAttribute('aria-disabled'), 'true');
  // It opens at the address of the installed app and at any other one too.
  await page.goto(`http://${origin}/?match=demo&screen=scorecard`);
  await score(page, '13/1');

  await bowl('demo', run(4));
  await context.setOffline(false);
  await live(page);
  await score(page, '17/1');
  assert.ok(hub.wss.clients.size >= 1);
  assert.deepEqual(errors, []);
});

test('PWA: scores, chat and tokens never enter its cache', options, async (t) => {
  const { origin, bowl } = await startServer(t, { staticDir });
  const { page } = await open(t, `http://${origin}/?match=demo`);
  await live(page);
  await installed(page);
  await bowl();
  await page.reload();
  await live(page);
  await nav(page, 'Fan chat').click();
  await delay(500);
  const kept = await page.evaluate(async () => {
    const all = [];
    for (const name of await caches.keys()) {
      for (const request of await (await caches.open(name)).keys())
        all.push(new URL(request.url).pathname);
    }
    return all;
  });
  assert.ok(kept.length >= 4, kept.join());
  assert.deepEqual(
    kept.filter((path) => path.startsWith('/api') || path.startsWith('/ws')),
    [],
  );
});

test('PWA: a damaged saved scorecard is ignored', options, async (t) => {
  const { origin, bowl } = await startServer(t, { staticDir });
  await bowl();
  const { page, context, errors } = await open(t, `http://${origin}/?match=demo`);
  await live(page);
  await installed(page);
  await page.reload();
  await live(page);
  const keys = await page.evaluate(() => Object.keys(window.localStorage));
  const saved = await page.evaluate(() =>
    Object.keys(window.localStorage).filter((k) => window.localStorage[k].includes('gameBalls')),
  );
  assert.ok(saved.length > 0, keys.join());
  await context.setOffline(true);
  const damage = [
    (text) => text.slice(0, text.length / 2),
    () => 'null',
    () => '{"match":{},"gameBalls":[{}],"recentResults":[]}',
    (text) => text.replace(/"gameBalls":\[/, '"gameBalls":[{"innings":7},'),
    (text) => text.replace(/"bowlerIndex":\d+/, '"bowlerIndex":"x"'),
    (text) => text.replaceAll(/"bowlerName":"[^"]*"/g, '"bowlerName":{}'),
  ];
  const original = await page.evaluate((k) => window.localStorage[k], saved[0]);
  for (const [i, change] of damage.entries()) {
    assert.notEqual(change(original), original, `damage ${i} changes nothing`);
    // Written before the app runs, as leaving the page saves the good one again. Only once, so
    // that a reload shows what the app itself left behind.
    const next = await context.newPage();
    await next.addInitScript(
      ([key, value]) => {
        if (window.sessionStorage.getItem('damaged')) return;
        window.sessionStorage.setItem('damaged', 'yes');
        window.localStorage.setItem(key, value);
      },
      [saved[0], change(original)],
    );
    next.on('pageerror', (error) => errors.push(`${i}: ${error.message}`));
    await next.goto(`http://${origin}/?match=demo`);
    const broken = next.getByRole('button', { name: 'Reload the page' });
    await next.locator('.badge').first().or(broken).first().waitFor();
    // Damage that no check foresaw may cost one reload, but never the screen for good.
    if (await broken.isVisible()) await broken.click();
    await next.locator('.badge').first().waitFor();
    assert.equal(await broken.count(), 0, `damage ${i}`);
    assert.notEqual(await next.locator('main').innerText(), '', `damage ${i}`);
    await next.close();
  }
  assert.deepEqual(errors, []);
});

// ---- Bonus 2: voice questions ----

// Headless browsers have no speech, so the evals bring a recogniser and a voice of their own.
const speech = () => {
  window.spoken = [];
  window.ears = [];
  window.cancelled = 0;
  class Recognition {
    start() {
      window.ears.push(this);
      this.live = true;
      setTimeout(() => this.onstart?.(new window.Event('start')));
    }
    stop() {
      this.end();
    }
    abort() {
      this.end();
    }
    end() {
      if (!this.live) return;
      this.live = false;
      setTimeout(() => this.onend?.(new window.Event('end')));
    }
    addEventListener(type, listener) {
      this[`on${type}`] = listener;
    }
    removeEventListener(type) {
      this[`on${type}`] = null;
    }
    hear(transcript, isFinal) {
      const result = Object.assign([{ transcript, confidence: 0.9 }], { isFinal });
      this.onresult?.({ resultIndex: 0, results: [result] });
      if (isFinal) this.end();
    }
    fail(error) {
      this.onerror?.({ error, message: '' });
      this.end();
    }
  }
  window.SpeechRecognition = window.webkitSpeechRecognition = Recognition;
  const voice = {
    speaking: false,
    getVoices: () => [],
    addEventListener() {},
    removeEventListener() {},
    speak: (words) => window.spoken.push(words.text),
    cancel: () => (window.cancelled += 1),
  };
  Object.defineProperty(window, 'speechSynthesis', { value: voice, configurable: true });
  window.SpeechSynthesisUtterance = class {
    constructor(text) {
      this.text = text;
    }
    addEventListener() {}
  };
};
const deaf = () => {
  delete window.SpeechRecognition;
  delete window.webkitSpeechRecognition;
  Object.defineProperty(window, 'SpeechRecognition', { value: undefined });
  Object.defineProperty(window, 'webkitSpeechRecognition', { value: undefined });
};

async function askPage(t, script) {
  const store = createStore();
  store.getScorecardSnapshot = async (id) => ({
    match: await store.getMatch(id),
    gameBalls: (await store.getBallsSince(id, 0)).balls,
    recentResults: [],
  });
  const server = await startServer(t, { staticDir, store });
  await server.bowl('demo', run(6));
  const { context, page, errors } = await open(t, `http://${server.origin}/api/health`);
  await context.addInitScript(script);
  const asked = [];
  page.on('request', (request) => {
    if (request.url().endsWith('/ask')) asked.push(request.postDataJSON().question);
  });
  await page.goto(`http://${server.origin}/?match=demo&screen=ask`);
  await live(page);
  const box = page.getByRole('textbox', { name: 'Ask the match' });
  const mic = page.getByRole('button', { name: /voice|microphone|speak|mic\b|listen/i }).first();
  const hear = (words, final) =>
    page.evaluate(([w, f]) => window.ears.at(-1).hear(w, f), [words, final]);
  return { ...server, page, errors, asked, box, mic, hear };
}

test('voice: a spoken question is written, asked and answered aloud', options, async (t) => {
  const { page, errors, asked, box, mic, hear } = await askPage(t, speech);
  await mic.click();
  await page.waitForFunction(() => window.ears.length === 1);
  await page.locator('[aria-pressed="true"]').first().waitFor();
  await hear('how many', false);
  await page.waitForFunction(() =>
    [...document.querySelectorAll('.ask input')].some((e) => e.value === 'how many'),
  );
  assert.deepEqual(asked, [], 'nothing is asked before the fan has finished');
  await hear('How many sixes have been hit?', true);
  const answer = page.locator('.response').filter({ hasText: /sixes/i }).filter({ hasText: /1/ });
  await answer.waitFor();
  await page.waitForFunction(() => window.spoken.length === 1);
  assert.deepEqual(asked, ['How many sixes have been hit?']);
  const said = await page.evaluate(() => window.spoken[0]);
  assert.match(said, /1|one/i);
  assert.equal(await box.inputValue(), '');
  // Asking by voice has switched the reading on, and the button says so until it is pressed.
  const aloud = page.getByRole('button', { name: /aloud/i });
  assert.equal(await aloud.getAttribute('aria-pressed'), 'true');
  const stops = await page.evaluate(() => window.cancelled);
  await aloud.click();
  assert.equal(await aloud.getAttribute('aria-pressed'), 'false');
  assert.ok((await page.evaluate(() => window.cancelled)) > stops, 'and it stops at once');
  await box.fill('Who is the highest run scorer?');
  await page.keyboard.press('Enter');
  await page
    .locator('.response')
    .filter({ hasText: /highest run scorer/i })
    .filter({ hasText: /6/ })
    .waitFor();
  await delay(300);
  assert.equal(await page.evaluate(() => window.spoken.length), 1);
  assert.deepEqual(errors, []);
});

test('voice: every failure is explained and typing goes on', options, async (t) => {
  const { page, errors, asked, box, mic } = await askPage(t, speech);
  const messages = new Set();
  for (const [i, code] of ['not-allowed', 'audio-capture', 'no-speech', 'network'].entries()) {
    await box.fill('my own words');
    await mic.click();
    await page.waitForFunction((n) => window.ears.length === n, i + 1);
    await page.evaluate((error) => window.ears.at(-1).fail(error), code);
    const alert = page
      .locator('.ask')
      .locator('[role="alert"], [role="status"]')
      .filter({ hasText: /\w{4}/ });
    await alert.first().waitFor();
    messages.add((await alert.allInnerTexts()).join(' '));
    await page.getByRole('button', { name: /by voice|microphone/i, pressed: false }).waitFor();
    assert.equal(await box.inputValue(), 'my own words', code);
  }
  assert.ok(messages.size >= 3, [...messages].join('\n'));
  assert.deepEqual(asked, []);
  assert.deepEqual(errors, []);
});

test('voice: a browser without it says so and keeps the text box', options, async (t) => {
  const { page, errors, mic, box } = await askPage(t, deaf);
  assert.equal(await mic.count(), 0);
  assert.match(
    await page.locator('.ask').innerText(),
    /voice[^]*(not supported|does not support|isn.t supported|not available)|(not support|doesn.t support)[^]*voice/i,
  );
  await box.fill('How many sixes have been hit?');
  await page.keyboard.press('Enter');
  await page.locator('.response').filter({ hasText: /1/ }).first().waitFor();
  assert.deepEqual(errors, []);
});

test(
  'voice: leaving the screen stops listening, and late words ask nothing',
  options,
  async (t) => {
    const { page, asked, mic, hear, errors } = await askPage(t, speech);
    await mic.click();
    await page.waitForFunction(() => window.ears.length === 1);
    await nav(page, 'Scorecard').click();
    await page.waitForFunction(() => window.ears[0].live === false);
    await hear('How many sixes have been hit?', true);
    await delay(400);
    assert.deepEqual(asked, []);
    assert.deepEqual((await lowContrast(page)).found, []);
    assert.deepEqual(errors, []);
  },
);

// ---- Bonus 3: wicket notifications ----

// Opens a message the way a browser does, written from RFC 8291 and RFC 8188 and not from
// our own code, and checks the sender's token as a push service does (RFC 8292).
function readPush({ headers, body, url }, browser, publicKey) {
  const [, jwt, k] = headers.Authorization.match(/^vapid t=([\w.-]+), ?k=([\w-]+)$/);
  assert.equal(k, publicKey);
  const [head, claims, signature] = jwt.split('.');
  const point = Buffer.from(k, 'base64url');
  const key = createPublicKey({
    format: 'jwk',
    key: {
      kty: 'EC',
      crv: 'P-256',
      x: point.subarray(1, 33).toString('base64url'),
      y: point.subarray(33).toString('base64url'),
    },
  });
  const signed = verify(
    'sha256',
    Buffer.from(`${head}.${claims}`),
    { key, dsaEncoding: 'ieee-p1363' },
    Buffer.from(signature, 'base64url'),
  );
  assert.ok(signed, 'the token is signed with our key');
  const { aud, exp, sub } = JSON.parse(Buffer.from(claims, 'base64url'));
  assert.equal(aud, new URL(url).origin);
  assert.ok(exp * 1000 > Date.now() && exp * 1000 <= Date.now() + 24 * 3_600_000);
  assert.match(sub, /^(mailto:|https:)/);

  const salt = body.subarray(0, 16);
  const idLength = body[20];
  const sender = body.subarray(21, 21 + idLength);
  const sealed = body.subarray(21 + idLength);
  const secret = browser.ecdh.computeSecret(sender);
  const info = Buffer.concat([Buffer.from('WebPush: info\0'), browser.ecdh.getPublicKey(), sender]);
  const ikm = Buffer.from(hkdfSync('sha256', secret, browser.auth, info, 32));
  const cek = Buffer.from(hkdfSync('sha256', ikm, salt, 'Content-Encoding: aes128gcm\0', 16));
  const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, 'Content-Encoding: nonce\0', 12));
  const open = createDecipheriv('aes-128-gcm', cek, nonce);
  open.setAuthTag(sealed.subarray(-16));
  const padded = Buffer.concat([open.update(sealed.subarray(0, -16)), open.final()]);
  return JSON.parse(padded.subarray(0, padded.lastIndexOf(2)).toString());
}

let browsers = 0;
function makeBrowser() {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  const auth = randomBytes(16);
  browsers += 1;
  const endpoint = `https://push.eval.test/send/${process.pid}-${browsers}`;
  const keys = {
    p256dh: ecdh.getPublicKey('base64url'),
    auth: auth.toString('base64url'),
  };
  return { ecdh, auth, endpoint, subscription: { endpoint, keys } };
}

// A match whose wickets are pushed to a push service that lives in this file.
async function pushWorld(t, { overs = 2, answer = () => 201 } = {}) {
  const keys = { ...generateVapidKeys(), subject: 'mailto:eval@example.test' };
  const posts = [];
  const hosts = ['push.eval.test'];
  const app = { pushPublicKey: keys.publicKey, pushHosts: hosts };
  const match = await startMatch(t, { overs, staticDir, app });
  const push = createPush({
    store: match.store,
    keys,
    hosts,
    logger: { log() {}, warn() {}, error() {} },
    fetch: async (url, request) => {
      posts.push({ url: String(url), ...request, body: Buffer.from(request.body) });
      return new Response(null, { status: await answer(posts.length, String(url)) });
    },
  });
  t.after(() => push.close());
  async function call(method, path, fan, body) {
    const response = await fetch(`http://${match.origin}/api/${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(fan && { Authorization: `Bearer ${fan.token}` }),
      },
      body: body && JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  }
  const path = `matches/${match.id}/push`;
  return {
    ...match,
    keys,
    posts,
    push,
    call,
    path,
    turnOn: (fan, device, team = null, everyMinutes = 0) =>
      call('PUT', path, fan, { subscription: device.subscription, team, everyMinutes }),
    async wicket(outcome = out) {
      const tick = await match.bowl(outcome);
      push.wicketFell(tick);
      await push.settled();
      return tick;
    },
    read: (post, device) => readPush(post, device, keys.publicKey),
  };
}

test('push: a wicket reaches a fan, encrypted, and says who is out', pgOptions, async (t) => {
  const world = await pushWorld(t);
  const [fan] = await world.signUp(1);
  const device = makeBrowser();
  assert.equal((await world.call('GET', 'push/key')).body.publicKey, world.keys.publicKey);
  assert.equal((await world.turnOn(fan, device)).status, 200);
  await world.bowl(run(4));
  const { ball, match } = await world.wicket();
  assert.equal(world.posts.length, 1);
  assert.equal(world.posts[0].url, device.endpoint);
  assert.equal(world.posts[0].body.includes(Buffer.from(ball.batterName)), false, 'unreadable');
  const message = world.read(world.posts[0], device);
  assert.match(message.title, new RegExp(ball.batterName.replaceAll('.', '\\.')));
  assert.match(message.title, new RegExp(ball.bowlerName.replaceAll('.', '\\.')));
  assert.match(message.body, /4\/1 \(0\.2 ov\)/);
  assert.equal(new URL(message.url, 'https://site.test').searchParams.get('match'), match.id);
});

test(
  'push: the running server tells of every wicket and of nothing else',
  serverOptions,
  async (t) => {
    const world = await createWorld(t);
    const keys = generateVapidKeys();
    const server = await world.start({
      env: {
        VAPID_PUBLIC_KEY: keys.publicKey,
        VAPID_PRIVATE_KEY: keys.privateKey,
        VAPID_SUBJECT: 'mailto:eval@example.test',
      },
    });
    assert.equal((await server.call('push/key')).body.publicKey, keys.publicKey);
    const fan = await server.signUp('Asha');
    // No push service has this address, so nothing leaves the computer, but the log tells.
    const { endpoint, subscription } = makeBrowser();
    await createPgStore(world.pool).savePushSubscription({
      ...{ endpoint, ...subscription.keys, userId: fan.id, matchId: 'demo' },
      ...{ team: null, everyMinutes: 0 },
    });
    const login = { email: 'admin@example.test', password: 'password' };
    const { token } = (await server.call('auth/login', { body: login })).body;
    const told = () => server.log.match(/Wicket push: 0 sent, 0 gone, 1 failed/g)?.length ?? 0;
    let wickets = 0;
    let others = 0;
    for (let i = 0; i < 400 && (wickets < 3 || others < 10); i += 1) {
      const step = await server.call('matches/demo/simulate', { token, body: { action: 'step' } });
      if (step.body.tick.ball.wicket) wickets += 1;
      else others += 1;
      await until(() => told() >= wickets, `alert ${wickets}`);
    }
    await delay(300);
    assert.ok(wickets >= 3 && others >= 10, `${wickets} wickets, ${others} other balls`);
    assert.equal(told(), wickets);
  },
);

test('push: the preferences decide who is told, and how often', pgOptions, async (t) => {
  const world = await pushWorld(t);
  const { teamBatting, teamBowling } = await world.store.getMatch(world.id);
  const [fan] = await world.signUp(1);
  const [all, batting, bowling, seldom] = Array.from({ length: 4 }, makeBrowser);
  await world.turnOn(fan, all);
  await world.turnOn(fan, batting, teamBatting);
  await world.turnOn(fan, bowling, teamBowling);
  await world.turnOn(fan, seldom, null, 5);
  const told = () =>
    world.posts
      .splice(0)
      .map((post) => post.url)
      .sort();
  const urls = (...devices) => devices.map((device) => device.endpoint).sort();
  await world.wicket();
  assert.deepEqual(told(), urls(all, batting, seldom));
  await world.wicket();
  assert.deepEqual(told(), urls(all, batting));
  // Five minutes later, told by the database and not by waiting.
  await world.pool.query(
    "UPDATE push_subscriptions SET last_sent_at = last_sent_at - INTERVAL '5 minutes' WHERE match_id = $1",
    [world.id],
  );
  await world.wicket();
  assert.deepEqual(told(), urls(all, batting, seldom));
  // Changed at once, and off means off.
  await world.turnOn(fan, all, teamBowling);
  const off = await world.call('DELETE', world.path, fan, { endpoint: batting.endpoint });
  assert.equal(off.status, 200);
  await world.wicket();
  assert.deepEqual(told(), []);
});

test(
  'push: a wicket that ends the innings or the game is told as it fell',
  pgOptions,
  async (t) => {
    const world = await pushWorld(t, { overs: 1 });
    const [fan] = await world.signUp(1);
    const device = makeBrowser();
    await world.turnOn(fan, device);
    await world.bowl(run(6), ...Array(4).fill(run(1)));
    const first = (await world.store.getMatch(world.id)).teamBatting;
    await world.wicket(); // The last ball of the first innings.
    const short = (team) =>
      team
        .split(' ')
        .map((word) => word[0])
        .join('');
    assert.match(
      world.read(world.posts[0], device).body,
      new RegExp(`^${short(first)} 10/1 \\(1\\.0 ov\\)`),
    );
    await world.bowl(...Array(5).fill(run(1)));
    const second = (await world.store.getMatch(world.id)).teamBatting;
    assert.notEqual(second, first);
    await world.wicket(); // The last ball of the game.
    assert.match(
      world.read(world.posts[1], device).body,
      new RegExp(`^${short(second)} 5/1 \\(1\\.0 ov\\)`),
    );
  },
);

test('push: a stuck push service never holds up the match', pgOptions, async (t) => {
  let free;
  const stuck = new Promise((resolve) => (free = resolve));
  const world = await pushWorld(t, { answer: () => stuck.then(() => 201) });
  const [fan] = await world.signUp(1);
  await world.turnOn(fan, makeBrowser());
  const started = Date.now();
  world.push.wicketFell(await world.bowl(out));
  await until(() => world.posts.length === 1, 'the first push');
  for (let i = 0; i < 5; i += 1) world.push.wicketFell(await world.bowl(out));
  assert.ok(Date.now() - started < 2000, 'six wickets were bowled meanwhile');
  assert.equal(world.posts.length, 1);
  free();
  await world.push.settled();
  assert.equal(world.posts.length, 2, 'only the newest wicket was still worth telling');
});

test('push: gone browsers are forgotten and others are kept', pgOptions, async (t) => {
  const statuses = { gone: 410, busy: 503 };
  const devices = { gone: makeBrowser(), busy: makeBrowser() };
  const world = await pushWorld(t, {
    answer: (_, url) =>
      statuses[Object.keys(devices).find((name) => devices[name].endpoint === url)],
  });
  const [fan] = await world.signUp(1);
  await world.turnOn(fan, devices.gone);
  await world.turnOn(fan, devices.busy);
  await world.wicket();
  await world.wicket();
  assert.deepEqual(
    world.posts.map((post) => post.url).sort(),
    [devices.gone, devices.busy, devices.busy].map((d) => d.endpoint).sort(),
  );
});

test('push: nobody can use it to call other machines or touch other fans', pgOptions, async (t) => {
  const world = await pushWorld(t);
  const [fan, other] = await world.signUp(2);
  const device = makeBrowser();
  const bad = [
    'http://push.eval.test/x',
    'https://127.0.0.1/x',
    'https://localhost/x',
    'https://push.eval.test.evil.test/x',
    'https://evil.test/push.eval.test',
    'https://user:pass@push.eval.test/x',
    'https://push.eval.test:8443/x',
    'https://push.eval.test@evil.test/x',
    'file:///etc/passwd',
    '',
    null,
  ];
  for (const endpoint of bad) {
    const subscription = { ...device.subscription, endpoint };
    const { status } = await world.turnOn(fan, { subscription });
    assert.equal(status, 400, String(endpoint));
  }
  assert.equal((await world.turnOn(null, device)).status, 401);
  await world.turnOn(fan, device);
  const body = { endpoint: device.endpoint };
  assert.equal(
    (await world.call('POST', `${world.path}/lookup`, other, body)).body.preferences,
    null,
  );
  assert.equal((await world.call('DELETE', world.path, other, body)).body.removed, false);
  assert.deepEqual((await world.call('POST', `${world.path}/lookup`, fan, body)).body.preferences, {
    team: null,
    everyMinutes: 0,
  });
  await world.wicket();
  assert.equal(world.posts.length, 1);
});

// A browser that may ask, and whose push service is the one in this file. The site's own
// service worker is the real one.
const pushingBrowser = ({ endpoint, keys }) => {
  window.permissionAsked = 0;
  window.Notification = class {
    static permission = window.sessionStorage.getItem('may') ?? 'default';
    static async requestPermission() {
      window.permissionAsked += 1;
      window.sessionStorage.setItem('may', 'granted');
      return (window.Notification.permission = 'granted');
    }
  };
  // Kept for the tab, as a browser keeps it: a reload must find it again.
  const store = window.sessionStorage;
  let key = store.getItem('key') && new Uint8Array(JSON.parse(store.getItem('key')));
  const keep = (value) => {
    key = value;
    if (key) store.setItem('key', JSON.stringify([...key]));
    else store.removeItem('key');
  };
  const subscription = {
    endpoint,
    get options() {
      return { applicationServerKey: key.buffer, userVisibleOnly: true };
    },
    toJSON: () => ({ endpoint, expirationTime: null, keys }),
    async unsubscribe() {
      keep(null);
      return true;
    },
  };
  const manager = window.PushManager.prototype;
  manager.getSubscription = async () => (key ? subscription : null);
  manager.subscribe = async ({ applicationServerKey }) => {
    keep(new Uint8Array(applicationServerKey));
    return subscription;
  };
};

// Hands a message to the site's own service worker, as the browser does when a push arrives, and
// returns what it shows. Headless browsers show no notifications, so the last step is noted.
async function delivered(context, page, message) {
  const { origin } = new URL(page.url());
  const cdp = await context.newCDPSession(page);
  let registrationId;
  cdp.on('ServiceWorker.workerRegistrationUpdated', ({ registrations }) => {
    const own = registrations.find((r) => r.scopeURL === `${origin}/` && !r.isDeleted);
    registrationId = own?.registrationId ?? registrationId;
  });
  await cdp.send('ServiceWorker.enable');
  await until(() => registrationId && context.serviceWorkers().length > 0, 'the service worker');
  const [worker] = context.serviceWorkers();
  await worker.evaluate(() => {
    self.shown = [];
    self.arrived = new Promise((resolve) => {
      self.registration.showNotification = async (title, { body, data }) =>
        resolve(self.shown.push({ title, body, url: data.url }));
      setTimeout(resolve, 7000);
    });
  });
  const data = JSON.stringify(message);
  await cdp.send('ServiceWorker.deliverPushMessage', { origin, registrationId, data });
  return worker.evaluate(() => self.arrived.then(() => self.shown));
}

test('push: a guest turns alerts on, chooses, and is shown the wicket', pgOptions, async (t) => {
  const world = await pushWorld(t, { overs: 4 });
  const device = makeBrowser();
  const { context, page, errors } = await open(t, `http://${world.origin}/api/health`);
  await context.addInitScript(pushingBrowser, device.subscription);
  await page.goto(`http://${world.origin}/?match=${world.id}`);
  await live(page);
  await page.getByRole('button', { name: /wicket alerts/i }).click();
  assert.equal(await page.evaluate(() => window.permissionAsked), 0, 'never asked unprompted');
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: 'Create an account' }).click();
  await dialog.getByLabel('Name', { exact: true }).fill('Asha');
  await dialog.getByLabel('Email', { exact: true }).fill(`${world.id}-asha@example.test`);
  await dialog.getByLabel('Password', { exact: true }).fill('password');
  await dialog.getByRole('button', { name: 'Create account', exact: true }).click();
  // Signing in was only a step on the way to the alerts.
  await dialog.getByRole('button', { name: 'Turn on' }).click();
  await dialog.getByRole('button', { name: 'Turn off' }).waitFor();
  await dialog.getByLabel(/how often/i).selectOption({ label: 'Every wicket' });
  await dialog.getByText(/^saved/i).waitFor();
  const { teamBatting } = await world.store.getMatch(world.id);
  const team = dialog.getByLabel(/wickets lost by/i);
  const kept = page.waitForResponse((response) => response.request().method() === 'PUT');
  await team.selectOption(teamBatting);
  assert.equal((await kept).status(), 200);
  await page.keyboard.press('Escape');

  const { ball } = await world.wicket();
  await until(() => world.posts.length === 1, 'the push');
  const message = world.read(world.posts[0], device);
  assert.ok(message.title.includes(ball.batterName), message.title);
  assert.equal(message.url, `/?match=${world.id}`);
  const { title, body, url } = message;
  assert.deepEqual(await delivered(context, page, message), [{ title, body, url }]);

  // A reload asks the server and shows what is true.
  await page.reload();
  await live(page);
  await page.getByRole('button', { name: /wicket alerts/i }).click();
  await dialog.getByRole('button', { name: 'Turn off' }).waitFor();
  const often = dialog.getByLabel(/how often/i);
  assert.equal(await often.locator('option:checked').innerText(), 'Every wicket');
  assert.equal(await team.inputValue(), teamBatting);
  assert.deepEqual((await lowContrast(page)).found, []);
  assert.deepEqual(errors, []);
});

test('push: alerts turned off, or a fan signed out, send nothing more', pgOptions, async (t) => {
  const world = await pushWorld(t, { overs: 4 });
  for (const leave of ['Turn off', 'Sign out']) {
    const device = makeBrowser();
    const [fan] = await world.signUp(1, () => 'Ravi');
    const { context, page } = await open(t, `http://${world.origin}/api/health`);
    await context.addInitScript(pushingBrowser, device.subscription);
    await page.evaluate(
      (user) => window.sessionStorage.setItem('krik-user', JSON.stringify(user)),
      { ...fan, predict: undefined, email: 'ravi@example.test', role: 'fan' },
    );
    await page.goto(`http://${world.origin}/?match=${world.id}`);
    await live(page);
    await page.getByRole('button', { name: /wicket alerts/i }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('button', { name: 'Turn on' }).click();
    await dialog.getByRole('button', { name: 'Turn off' }).waitFor();
    // Otherwise the time limit alone would keep the second wicket from being sent.
    await dialog.getByLabel(/how often/i).selectOption({ label: 'Every wicket' });
    await dialog.getByText(/^saved/i).waitFor();
    await world.wicket();
    const before = world.posts.length;
    assert.ok(before > 0, 'it was on');
    const removed = page.waitForResponse((response) => response.request().method() === 'DELETE');
    await dialog.getByRole('button', { name: leave }).click();
    assert.equal((await removed).status(), 200);
    await world.wicket();
    assert.equal(world.posts.length, before, leave);
  }
});
