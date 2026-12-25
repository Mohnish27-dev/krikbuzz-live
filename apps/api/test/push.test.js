import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createDecipheriv, createECDH, createHmac, createPublicKey, verify } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { createApp } from '../src/app.js';
import { signJwt } from '../src/auth.js';
import { DEMO_MATCH, createPool, runMigrations, seedDemoMatch } from '../src/db.js';
import { validateEnv } from '../src/env.js';
import { createPush, wicketMessage } from '../src/push.js';
import { startSimulator } from '../src/simulator.js';
import { createPgStore } from '../src/store.js';
import {
  encryptPayload,
  endpointAllowed,
  generateVapidKeys,
  isAuthSecret,
  isPublicKey,
  keysMatch,
  vapidHeader,
} from '../src/webpush.js';

const SECRET = 'test-secret-key-that-is-at-least-32-bytes-long';
const VAPID = { ...generateVapidKeys(), subject: 'mailto:owner@example.com' };
const ORIGIN = 'https://fcm.googleapis.com';
const [MI, RCB] = [DEMO_MATCH.teamBatting, DEMO_MATCH.teamBowling];
const b64 = (value) => Buffer.from(value, 'base64url');

// A browser's side of a subscription: what it sends to the server, and its private key.
function browser(name = 'one') {
  const pair = createECDH('prime256v1');
  pair.generateKeys();
  const auth = Buffer.alloc(16, name).toString('base64url');
  return {
    endpoint: `${ORIGIN}/fcm/send/${name}-${process.pid}-${Math.random().toString(36).slice(2)}`,
    p256dh: pair.getPublicKey('base64url'),
    auth,
    privateKey: pair.getPrivateKey(),
  };
}

const subscriptionOf = ({ endpoint, p256dh, auth }) => ({ endpoint, keys: { p256dh, auth } });

// Decrypts the way the pseudocode of RFC 8291 section 3.4 spells it out, with plain HMAC,
// so that it does not share the server's key derivation.
function decrypt(body, { privateKey, auth }) {
  const hmac = (key, ...data) => createHmac('sha256', key).update(Buffer.concat(data)).digest();
  const expand = (prk, info, length) =>
    hmac(prk, Buffer.from(info), Buffer.from([1])).subarray(0, length);
  const salt = body.subarray(0, 16);
  assert.equal(body.readUInt32BE(16), 4096);
  assert.equal(body[20], 65);
  const senderPublic = body.subarray(21, 86);
  const pair = createECDH('prime256v1');
  pair.setPrivateKey(privateKey);
  const prkKey = hmac(b64(auth), pair.computeSecret(senderPublic));
  const info = Buffer.concat([Buffer.from('WebPush: info\0'), pair.getPublicKey(), senderPublic]);
  const prk = hmac(salt, expand(prkKey, info, 32));
  const decipher = createDecipheriv(
    'aes-128-gcm',
    expand(prk, 'Content-Encoding: aes128gcm\0', 16),
    expand(prk, 'Content-Encoding: nonce\0', 12),
  );
  decipher.setAuthTag(body.subarray(-16));
  const record = Buffer.concat([decipher.update(body.subarray(86, -16)), decipher.final()]);
  assert.equal(record.at(-1), 2, 'last record delimiter');
  return record.subarray(0, -1).toString();
}

function readVapid(header) {
  const [, token, key] = header.match(/^vapid t=([\w.-]+), k=([\w-]+)$/);
  const [head, claims, signature] = token.split('.');
  const point = b64(key);
  const publicKey = createPublicKey({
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
    { key: publicKey, dsaEncoding: 'ieee-p1363' },
    b64(signature),
  );
  return { signed, key, head: JSON.parse(b64(head)), claims: JSON.parse(b64(claims)) };
}

// Stands in for Google's or Mozilla's push service: it records every request and answers
// what `answer` says for the endpoint.
function pushService(answer = () => 201) {
  const requests = [];
  const waiting = [];
  return {
    requests,
    fetch: async (url, options) => {
      requests.push({ url, ...options });
      for (const resolve of waiting.splice(0)) resolve();
      const status = await answer(url, options);
      return new Response(null, { status });
    },
    // Resolves once `count` requests have arrived.
    async received(count) {
      while (requests.length < count) await new Promise((resolve) => waiting.push(resolve));
    },
  };
}

// A push service that never answers, but lets the request be cancelled, as fetch does.
const never = (url, { signal }) =>
  new Promise((resolve, reject) => {
    if (signal.aborted) reject(signal.reason);
    else signal.addEventListener('abort', () => reject(signal.reason));
  });

const tickFor = (over = {}) => ({
  ball: {
    matchId: 'demo',
    gameNumber: 1,
    innings: 1,
    seq: 62,
    batterName: 'V. Kohli',
    bowlerName: 'J. Bumrah',
    wicket: true,
    dismissalKind: 'caught',
    ...over,
  },
  match: { currentInnings: 1, teamBatting: RCB, teamBowling: MI },
});

function memoryStore(recipients) {
  const calls = { claimed: [], removed: [] };
  return {
    calls,
    getInningsScore: async (ball) => ({ runs: ball.seq, wickets: 3, legalBalls: 62 }),
    claimPushRecipients: async (matchId, team) => {
      calls.claimed.push([matchId, team]);
      return recipients;
    },
    removeGonePushSubscription: async (endpoint) => calls.removed.push(endpoint),
  };
}

function quietPush(t, options) {
  const lines = [];
  const logger = {
    log: (...a) => lines.push(a.join(' ')),
    error: (...a) => lines.push(a.join(' ')),
  };
  const push = createPush({ keys: VAPID, logger, ...options });
  // A real server's sockets keep the process up; the send time limit's timer does not.
  const alive = setInterval(() => {}, 1000);
  t.after(async () => {
    await push.close();
    clearInterval(alive);
  });
  return { push, lines };
}

// RFC 8291 section 5 and appendix A.
const RFC = {
  plaintext: 'When I grow up, I want to be a watermelon',
  auth: 'BTBZMqHH6r4Tts7J_aSIgg',
  receiverPrivate: 'q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94',
  receiverPublic:
    'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
  senderPrivate: 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw',
  salt: 'DGv6ra1nlYgDCS1FRnbzlw',
  body:
    'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmY' +
    'WAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexS' +
    'gSxsj_Qulcy4a-fN',
};

test('the example of RFC 8291 is encrypted byte for byte', () => {
  const body = encryptPayload(
    RFC.plaintext,
    { p256dh: RFC.receiverPublic, auth: RFC.auth },
    { salt: RFC.salt, privateKey: RFC.senderPrivate },
  );
  assert.equal(body.toString('base64url'), RFC.body);
  assert.equal(body.length, 144);
  const receiver = { privateKey: b64(RFC.receiverPrivate), auth: RFC.auth };
  assert.equal(decrypt(b64(RFC.body), receiver), RFC.plaintext);
});

test('every real message has its own salt and sender key, and a limited length', () => {
  const fan = browser();
  const [first, second] = [encryptPayload('a', fan), encryptPayload('a', fan)];
  assert.notDeepEqual(first.subarray(0, 16), second.subarray(0, 16));
  assert.notDeepEqual(first.subarray(21, 86), second.subarray(21, 86));
  assert.equal(decrypt(encryptPayload('é'.repeat(1996), fan), fan), 'é'.repeat(1996));
  assert.equal(encryptPayload('a'.repeat(3993), fan).length, 4096);
  assert.throws(() => encryptPayload('a'.repeat(3994), fan), RangeError);
});

test('the VAPID header is a signed token for that push service only', () => {
  const now = Date.UTC(2026, 0, 1);
  const read = readVapid(vapidHeader('https://web.push.apple.com/abc/def', VAPID, now));
  assert.equal(read.signed, true);
  assert.equal(read.key, VAPID.publicKey);
  assert.deepEqual(read.head, { typ: 'JWT', alg: 'ES256' });
  assert.deepEqual(read.claims, {
    aud: 'https://web.push.apple.com',
    exp: now / 1000 + 12 * 60 * 60,
    sub: VAPID.subject,
  });
});

test('generated keys are a matching pair of full length', () => {
  // Enough pairs that a private key with a leading zero byte is likely to be among them.
  for (let i = 0; i < 600; i++) {
    const { publicKey, privateKey } = generateVapidKeys();
    assert.equal(privateKey.length, 43);
    assert.ok(keysMatch(publicKey, privateKey));
  }
  assert.equal(keysMatch(VAPID.publicKey, generateVapidKeys().privateKey), false);
});

test('only real push services over plain https are accepted', () => {
  for (const endpoint of [
    'https://fcm.googleapis.com/fcm/send/abc:def',
    'https://updates.push.services.mozilla.com/wpush/v2/abc',
    'https://wns2-par02p.notify.windows.com/w/?token=BQYAAAC%2b',
    'https://web.push.apple.com/QGuQyv',
  ]) {
    assert.equal(endpointAllowed(endpoint), true, endpoint);
  }
  for (const endpoint of [
    'http://fcm.googleapis.com/x',
    'https://fcm.googleapis.com:8443/x',
    'https://fcm.googleapis.com:443/x',
    'https://user:pw@fcm.googleapis.com/x',
    'https://user@fcm.googleapis.com/x',
    'https://fcm.googleapis.com.evil.example/x',
    'https://evilfcm.googleapis.com/x',
    'https://evil.example/fcm.googleapis.com',
    'https://evil.example/?.push.apple.com',
    'https://evil.example#.push.apple.com',
    'https://evil.example\\@fcm.googleapis.com/x',
    'https://push.apple.com/x',
    'https://notify.windows.com.evil.example/x',
    'https://127.0.0.1/x',
    'https://[::1]/x',
    'https://localhost/x',
    'https://169.254.169.254/latest/meta-data',
    'https://FCM.googleapis.com/x',
    'https://fcm.googleapis.com/x#1',
    'https://fcm.googleapis.com/x#',
    ' https://fcm.googleapis.com/x',
    'https://fcm.googleapis.com/x\n',
    `https://fcm.googleapis.com/${'a'.repeat(2048)}`,
    'file:///etc/passwd',
    'not a url',
    '',
    null,
    ['https://fcm.googleapis.com/x'],
  ]) {
    assert.equal(endpointAllowed(endpoint), false, String(endpoint));
  }
});

test('subscription keys must be a point on the curve and 16 bytes', () => {
  const { p256dh, auth } = browser();
  assert.equal(isPublicKey(p256dh), true);
  assert.equal(isAuthSecret(auth), true);
  const offCurve = b64(p256dh);
  offCurve[64] ^= 1;
  const compressed = createECDH('prime256v1');
  compressed.generateKeys();
  const hybrid = b64(p256dh);
  hybrid[0] = 6 + (hybrid[64] & 1);
  for (const key of [
    offCurve.toString('base64url'),
    hybrid.toString('base64url'),
    compressed.getPublicKey('base64url', 'compressed'),
    Buffer.alloc(65, 4).toString('base64url'),
    p256dh.slice(0, -2),
    `${p256dh}=`,
    `${p256dh.slice(0, -1)}!`,
    undefined,
    7,
  ]) {
    assert.equal(isPublicKey(key), false, String(key));
  }
  for (const value of [auth.slice(2), `${auth}AA`, `${auth}==`, '', null]) {
    assert.equal(isAuthSecret(value), false, String(value));
  }
});

test('the VAPID settings are all or none, checked, and never repeated', () => {
  const env = {
    VAPID_PUBLIC_KEY: ` ${VAPID.publicKey} `,
    VAPID_PRIVATE_KEY: VAPID.privateKey,
    VAPID_SUBJECT: VAPID.subject,
  };
  assert.equal(validateEnv({}).push, null);
  assert.equal(validateEnv({ VAPID_PUBLIC_KEY: '', VAPID_SUBJECT: ' ' }).push, null);
  assert.deepEqual(validateEnv(env).push, VAPID);
  assert.ok(validateEnv({ ...env, VAPID_SUBJECT: 'https://krikbuzz.example/' }).push);

  for (const name of Object.keys(env)) {
    assert.throws(() => validateEnv({ ...env, [name]: '' }), /must be set together/, name);
  }

  const other = generateVapidKeys();
  const bad = [
    { VAPID_PRIVATE_KEY: other.privateKey },
    { VAPID_PUBLIC_KEY: other.publicKey },
    { VAPID_PRIVATE_KEY: 'secret-value' },
    { VAPID_SUBJECT: 'owner@example.com' },
    { VAPID_SUBJECT: 'http://krikbuzz.example' },
    { VAPID_SUBJECT: 'mailto:<me@x.com>' },
    { VAPID_SUBJECT: 'mailto:me@x.com,' },
    { VAPID_SUBJECT: 'mailto:me@localhost' },
    { VAPID_SUBJECT: 'https://localhost' },
    { VAPID_SUBJECT: 'https://127.0.0.1/' },
    { VAPID_SUBJECT: 'https://krikbuzz.example,' },
  ];
  for (const change of bad) {
    assert.throws(
      () => validateEnv({ ...env, ...change }),
      (error) =>
        /VAPID_/.test(error.message) &&
        !error.message.includes(VAPID.privateKey) &&
        !error.message.includes(other.privateKey) &&
        !error.message.includes('secret-value'),
      JSON.stringify(Object.keys(change)),
    );
  }
});

test('push:keys prints a pair that the settings accept', () => {
  const script = fileURLToPath(new URL('../src/push-keys.js', import.meta.url));
  const output = execFileSync(process.execPath, [script], { encoding: 'utf8' });
  const env = Object.fromEntries(
    output
      .split('\n')
      .filter((line) => line.startsWith('VAPID_'))
      .map((line) => line.trim().split('=')),
  );
  assert.ok(validateEnv({ ...env, VAPID_SUBJECT: VAPID.subject }).push);
});

test('the notification says who was out and how the innings stood', () => {
  const score = { runs: 82, wickets: 3, legalBalls: 62 };
  assert.deepEqual(wicketMessage(tickFor().ball, RCB, score), {
    title: 'WICKET! V. Kohli caught, b J. Bumrah',
    body: 'RCB 82/3 (10.2 ov)',
    tag: 'wicket-demo',
    url: '/?match=demo',
  });
  const bowled = wicketMessage(tickFor({ dismissalKind: 'bowled' }).ball, 'Titans', score);
  assert.equal(bowled.title, 'WICKET! V. Kohli b J. Bumrah');
  assert.equal(bowled.body, 'Titans 82/3 (10.2 ov)');
  const unknown = wicketMessage(tickFor({ dismissalKind: null }).ball, MI, score);
  assert.equal(unknown.title, 'WICKET! V. Kohli out');
});

test('each subscriber gets an encrypted, signed, short-lived message', async (t) => {
  const fans = [browser('a'), browser('b')];
  const store = memoryStore(fans);
  const service = pushService();
  const { push, lines } = quietPush(t, { store, fetch: service.fetch });
  push.wicketFell(tickFor());
  await push.settled();

  assert.deepEqual(store.calls.claimed, [['demo', RCB]]);
  assert.equal(service.requests.length, 2);
  for (const fan of fans) {
    const request = service.requests.find(({ url }) => url === fan.endpoint);
    assert.equal(request.method, 'POST');
    assert.equal(request.redirect, 'error');
    const { Authorization, ...headers } = request.headers;
    assert.deepEqual(headers, {
      'Content-Encoding': 'aes128gcm',
      'Content-Type': 'application/octet-stream',
      TTL: '60',
      Urgency: 'high',
      Topic: 'wicket',
    });
    const vapid = readVapid(Authorization);
    assert.equal(vapid.signed, true);
    assert.equal(vapid.claims.aud, ORIGIN);
    assert.deepEqual(JSON.parse(decrypt(request.body, fan)), {
      title: 'WICKET! V. Kohli caught, b J. Bumrah',
      body: 'RCB 62/3 (10.2 ov)',
      tag: 'wicket-demo',
      url: '/?match=demo',
    });
  }
  assert.deepEqual(lines, ['Wicket push: 2 sent, 0 gone, 0 failed']);
});

test('gone subscriptions are removed, other failures are left, and nothing is retried', async (t) => {
  const fans = ['404', '410', '429', '500', '403', 'net', '201', 'bad'].map((name) =>
    browser(name),
  );
  fans.at(-1).endpoint = 'https://internal.example/secret';
  const store = memoryStore(fans);
  const service = pushService((url) => {
    const name = url.split('/').at(-1).split('-')[0];
    if (name === 'net') throw new Error(`connect failed for ${url}`);
    return Number(name);
  });
  const { push, lines } = quietPush(t, { store, fetch: service.fetch });
  push.wicketFell(tickFor());
  await push.settled();

  assert.deepEqual(store.calls.removed.sort(), [fans[0].endpoint, fans[1].endpoint].sort());
  // Every allowed endpoint once; the address outside the list is never called.
  assert.deepEqual(
    service.requests.map(({ url }) => url).sort(),
    fans
      .slice(0, -1)
      .map(({ endpoint }) => endpoint)
      .sort(),
  );
  assert.deepEqual(lines, ['Wicket push: 1 sent, 2 gone, 5 failed']);
});

test('sends are bounded in number, and a silent service is given up after a limit', async (t) => {
  const fans = Array.from({ length: 7 }, (_, i) => browser(`f${i}`));
  let inFlight = 0;
  let most = 0;
  const service = pushService(async (url, options) => {
    most = Math.max(most, ++inFlight);
    try {
      return await never(url, options);
    } finally {
      inFlight--;
    }
  });
  const { push, lines } = quietPush(t, {
    store: memoryStore(fans),
    fetch: service.fetch,
    sendersPerService: 3,
    timeoutMs: 40,
  });
  push.wicketFell(tickFor());
  await push.settled();
  assert.equal(service.requests.length, 7);
  assert.equal(most, 3);
  assert.deepEqual(lines, ['Wicket push: 0 sent, 0 gone, 7 failed']);
});

test('a silent push service does not hold up the others', { timeout: 10_000 }, async (t) => {
  const silent = Array.from({ length: 25 }, (_, i) => ({
    ...browser(`s${i}`),
    endpoint: `https://updates.push.services.mozilla.com/wpush/s${i}`,
  }));
  const healthy = Array.from({ length: 12 }, (_, i) => browser(`h${i}`));
  const service = pushService((url, options) =>
    url.startsWith(ORIGIN) ? 201 : never(url, options),
  );
  const { push } = quietPush(t, {
    store: memoryStore([...silent, ...healthy]),
    fetch: service.fetch,
    timeoutMs: 60_000,
    roundMs: 60_000,
    closeMs: 10,
  });
  push.wicketFell(tickFor());
  // Ten to the silent service, and all twelve of the other, without any time limit passing.
  await service.received(22);
  const toHealthy = service.requests.filter(({ url }) => url.startsWith(ORIGIN));
  assert.equal(toHealthy.length, 12);
  assert.equal(service.requests.length - toHealthy.length, 10);
});

test('many subdomains of one push service share its senders', { timeout: 10_000 }, async (t) => {
  const fans = Array.from({ length: 30 }, (_, i) => ({
    ...browser(`w${i}`),
    endpoint: `https://made-up-${i}.notify.windows.com/w/${i}`,
  }));
  const service = pushService(never);
  const { push, lines } = quietPush(t, {
    store: memoryStore(fans),
    fetch: service.fetch,
    timeoutMs: 60_000,
    roundMs: 100,
  });
  push.wicketFell(tickFor());
  await push.settled();
  assert.equal(service.requests.length, 10);
  assert.deepEqual(lines, ['Wicket push: 0 sent, 0 gone, 10 failed, 20 not sent in time']);
});

test(
  'a round ends at its deadline, with requests in flight cut off',
  { timeout: 10_000 },
  async (t) => {
    const service = pushService(never);
    const fans = Array.from({ length: 25 }, (_, i) => browser(`d${i}`));
    const { push, lines } = quietPush(t, {
      store: memoryStore(fans),
      fetch: service.fetch,
      timeoutMs: 60_000,
      roundMs: 100,
    });
    push.wicketFell(tickFor());
    await push.settled();
    assert.equal(service.requests.length, 10);
    assert.ok(service.requests.every(({ signal }) => signal.aborted));
    assert.deepEqual(lines, ['Wicket push: 0 sent, 0 gone, 10 failed, 15 not sent in time']);
  },
);

test('the deadline and the TTL count from the wicket, waiting included', async (t) => {
  let clock = 1_000_000;
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  const service = pushService(async () => {
    if (service.requests.length === 1) clock += 12_500;
    else await gate;
    return 201;
  });
  const fans = [browser('a'), browser('b'), browser('c')];
  const store = memoryStore(fans);
  const { push, lines } = quietPush(t, {
    store,
    fetch: service.fetch,
    sendersPerService: 1,
    now: () => clock,
  });
  push.wicketFell(tickFor());
  await service.received(2);
  push.wicketFell(tickFor({ seq: 63 }));
  // Both wickets are now more than 30 seconds old.
  clock += 30_000;
  release();
  await push.settled();
  assert.deepEqual(
    service.requests.map(({ headers }) => headers.TTL),
    ['60', '48'],
  );
  // The third fan was not sent to, and the waiting wicket claimed nobody.
  assert.equal(store.calls.claimed.length, 1);
  assert.deepEqual(lines, ['Wicket push: 2 sent, 0 gone, 0 failed, 1 not sent in time']);
});

test('nothing is left over from a request once it is answered', async (t) => {
  const any = t.mock.method(AbortSignal, 'any');
  const service = pushService();
  const fan = browser();
  const { push } = quietPush(t, {
    store: memoryStore(Array.from({ length: 100 }, () => fan)),
    fetch: service.fetch,
    timeoutMs: 200,
  });
  for (let round = 0; round < 3; round++) {
    push.wicketFell(tickFor());
    await push.settled();
  }
  assert.equal(push.inFlight(), 0);
  // Each request had a signal of its own, joined to no longer-lived one.
  assert.equal(new Set(service.requests.map(({ signal }) => signal)).size, 300);
  assert.equal(any.mock.callCount(), 0);
  // Its timer was cleared too, so the time limit passing now changes nothing.
  await delay(300);
  assert.equal(service.requests.filter(({ signal }) => signal.aborted).length, 0);
});

test('while a round is being sent only the newest wicket waits', async (t) => {
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  const service = pushService(async () => {
    await gate;
    return 201;
  });
  const fan = browser();
  const { push } = quietPush(t, { store: memoryStore([fan]), fetch: service.fetch });
  push.wicketFell(tickFor({ seq: 1 }));
  await service.received(1);
  for (const seq of [2, 3, 4]) push.wicketFell(tickFor({ seq }));
  release();
  await push.settled();
  const bodies = service.requests.map(({ body }) => JSON.parse(decrypt(body, fan)).body);
  assert.deepEqual(bodies, ['RCB 1/3 (10.2 ov)', 'RCB 4/3 (10.2 ov)']);
  // And the next wicket after that is sent as usual.
  push.wicketFell(tickFor({ seq: 5 }));
  await push.settled();
  assert.equal(service.requests.length, 3);
});

test('a failing database never throws into the caller, and the next wicket is sent', async (t) => {
  const store = memoryStore([browser()]);
  const read = store.getInningsScore;
  let failures = 1;
  store.getInningsScore = (ball) => {
    if (failures-- > 0) throw new Error('database is down');
    return read(ball);
  };
  const service = pushService();
  const { push, lines } = quietPush(t, { store, fetch: service.fetch });
  assert.equal(push.wicketFell(tickFor()), undefined);
  await push.settled();
  assert.deepEqual(lines, ['Could not send wicket notifications: database is down']);
  push.wicketFell(tickFor());
  await push.settled();
  assert.equal(service.requests.length, 1);
});

test('close waits briefly, cancels what is left and sends nothing more', async (t) => {
  const service = pushService(never);
  const fans = [browser('a'), browser('b')];
  const { push, lines } = quietPush(t, {
    store: memoryStore(fans),
    fetch: service.fetch,
    sendersPerService: 1,
    timeoutMs: 60_000,
    closeMs: 30,
  });
  push.wicketFell(tickFor());
  await service.received(1);
  await push.close();
  assert.equal(service.requests[0].signal.aborted, true);
  await push.settled();
  push.wicketFell(tickFor());
  await push.settled();
  assert.equal(service.requests.length, 1);
  assert.deepEqual(lines, ['Wicket push: 0 sent, 0 gone, 1 failed, 1 not sent in time']);
});

test('close lets a round that can finish in time do so', async (t) => {
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  const service = pushService(async () => {
    await gate;
    return 201;
  });
  const { push, lines } = quietPush(t, {
    store: memoryStore([browser('a'), browser('b')]),
    fetch: service.fetch,
    sendersPerService: 1,
    closeMs: 60_000,
  });
  push.wicketFell(tickFor());
  await service.received(1);
  // A second wicket is waiting; close drops it.
  push.wicketFell(tickFor({ seq: 63 }));
  const closing = push.close();
  release();
  await closing;
  await push.settled();
  assert.equal(service.requests.length, 2);
  assert.deepEqual(lines, ['Wicket push: 2 sent, 0 gone, 0 failed']);
});

test('a redirect from a push service is not followed', async (t) => {
  const paths = [];
  const server = http.createServer((request, response) => {
    paths.push(request.url);
    request.resume();
    response.writeHead(request.url === '/start' ? 307 : 201, { Location: '/elsewhere' }).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const local = `http://127.0.0.1:${server.address().port}/start`;
  // The real fetch, pointed at a local server.
  const { push, lines } = quietPush(t, {
    store: memoryStore([browser()]),
    fetch: (url, options) => fetch(local, options),
  });
  push.wicketFell(tickFor());
  await push.settled();
  assert.deepEqual(paths, ['/start']);
  assert.deepEqual(lines, ['Wicket push: 0 sent, 0 gone, 1 failed']);
});

async function serve(t, store, options = {}) {
  const app = createApp({
    store,
    jwtSecret: SECRET,
    pushPublicKey: VAPID.publicKey,
    logger: null,
    ...options,
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

const tokenFor = (userId) => signJwt({ sub: String(userId), role: 'fan' }, SECRET);

async function call(baseUrl, method, path, userId, body) {
  const response = await fetch(`${baseUrl}/api${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(userId && { Authorization: `Bearer ${tokenFor(userId)}` }),
    },
    body: body && JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

test('the push routes check the token, the server, the match and the body', async (t) => {
  const saved = [];
  const store = {
    getMatch: async (id) => (id === 'demo' ? { id, teamBatting: MI, teamBowling: RCB } : null),
    getPushPreferences: async () => null,
    deletePushSubscription: async () => false,
    savePushSubscription: async (input) => {
      saved.push(input);
      return input.userId === '9' ? null : { team: input.team, everyMinutes: input.everyMinutes };
    },
  };
  const on = await serve(t, store);
  const off = await serve(t, store, { pushPublicKey: null });
  const fan = browser();
  const good = { subscription: subscriptionOf(fan), team: null, everyMinutes: 0 };
  const routes = [
    ['POST', '/matches/demo/push/lookup', { endpoint: fan.endpoint }],
    ['PUT', '/matches/demo/push', good],
    ['DELETE', '/matches/demo/push', { endpoint: fan.endpoint }],
  ];

  assert.deepEqual(await call(on, 'GET', '/push/key'), {
    status: 200,
    body: { publicKey: VAPID.publicKey },
  });
  assert.deepEqual(await call(off, 'GET', '/push/key'), {
    status: 200,
    body: { publicKey: null },
  });
  for (const [method, path, body] of routes) {
    assert.equal((await call(on, method, path, null, body)).status, 401, method);
    assert.deepEqual(await call(off, method, path, 1, body), {
      status: 503,
      body: { error: 'Wicket alerts are not available on this server' },
    });
    const missing = path.replace('demo', 'nope');
    assert.equal((await call(on, method, missing, 1, body)).status, 404, method);
    const invalid = await call(on, method, path, 1, {});
    assert.equal(invalid.status, 400, method);
    assert.ok(invalid.body.details.endpoint, method);
  }
  assert.equal(saved.length, 0);

  const keys = good.subscription.keys;
  for (const [field, change] of [
    ['endpoint', { subscription: { endpoint: 'https://evil.example/x', keys } }],
    ['keys', { subscription: { endpoint: fan.endpoint } }],
    ['keys', { subscription: { endpoint: fan.endpoint, keys: { ...keys, auth: 'AAAA' } } }],
    ['keys', { subscription: { endpoint: fan.endpoint, keys: { ...keys, p256dh: 'AAAA' } } }],
    ['team', { team: 'Chennai Super Kings' }],
    ['team', { team: '' }],
    ['team', { team: undefined }],
    ['everyMinutes', { everyMinutes: 1 }],
    ['everyMinutes', { everyMinutes: '5' }],
    ['everyMinutes', { everyMinutes: undefined }],
  ]) {
    const invalid = await call(on, 'PUT', '/matches/demo/push', 1, { ...good, ...change });
    assert.equal(invalid.status, 400, JSON.stringify(change));
    assert.equal(invalid.body.error, 'Invalid notification settings');
    assert.deepEqual(Object.keys(invalid.body.details), [field]);
  }
  assert.equal(saved.length, 0);

  for (const [team, everyMinutes] of [
    [MI, 5],
    [RCB, 15],
  ]) {
    const answer = await call(on, 'PUT', '/matches/demo/push', 1, { ...good, team, everyMinutes });
    assert.deepEqual(answer, { status: 200, body: { preferences: { team, everyMinutes } } });
  }
  assert.deepEqual(saved[0], {
    endpoint: fan.endpoint,
    p256dh: fan.p256dh,
    auth: fan.auth,
    team: MI,
    everyMinutes: 5,
    userId: '1',
    matchId: 'demo',
  });
  assert.equal((await call(on, 'PUT', '/matches/demo/push', 9, good)).status, 401);
});

test('a test may give the app its own list of push hosts', async (t) => {
  const store = {
    getMatch: async (id) => ({ id }),
    getPushPreferences: async () => null,
  };
  const baseUrl = await serve(t, store, { pushHosts: ['push.test'] });
  const lookup = (endpoint) => call(baseUrl, 'POST', '/matches/demo/push/lookup', 1, { endpoint });
  assert.equal((await lookup('https://push.test/x')).status, 200);
  assert.equal((await lookup(`${ORIGIN}/x`)).status, 400);
});

test('cross-origin PUT and DELETE are allowed', async (t) => {
  const baseUrl = await serve(t, {}, { corsOrigins: ['http://app.example'] });
  const response = await fetch(`${baseUrl}/api/matches/demo/push`, {
    method: 'OPTIONS',
    headers: { Origin: 'http://app.example' },
  });
  const allowed = response.headers.get('access-control-allow-methods').split(',');
  assert.ok(allowed.includes('PUT') && allowed.includes('DELETE'));
});

const liveDbUrl = process.env.TEST_DATABASE_URL;
const skip = !liveDbUrl && 'Set TEST_DATABASE_URL to run live Postgres test';

let count = 0;

// Matches and fans of this test only, all deleted when it ends.
async function liveSetup(t) {
  const pool = createPool(liveDbUrl);
  const store = createPgStore(pool);
  const prefix = `push-${process.pid}-${Date.now()}-${++count}`;
  const matchIds = [];
  const userIds = [];
  const closers = [];
  t.after(async () => {
    for (const close of closers) await close();
    await pool.query('DELETE FROM matches WHERE id = ANY($1::text[])', [matchIds]);
    await pool.query('DELETE FROM users WHERE id = ANY($1::bigint[])', [userIds]);
    await pool.end();
  });
  await runMigrations(pool);

  async function match(overrides = {}) {
    const id = `${prefix}-${matchIds.length + 1}`;
    matchIds.push(id);
    await seedDemoMatch(pool, { ...DEMO_MATCH, id, ...overrides });
    return id;
  }
  async function user() {
    const account = await store.createUser({
      email: `${prefix}-${userIds.length}@example.com`,
      passwordHash: 'x',
      name: 'Push fan',
    });
    userIds.push(account.id);
    return account.id;
  }
  const save = (userId, matchId, fan, preferences = {}) =>
    store.savePushSubscription({
      endpoint: fan.endpoint,
      p256dh: fan.p256dh,
      auth: fan.auth,
      userId,
      matchId,
      team: null,
      everyMinutes: 0,
      ...preferences,
    });
  const claim = async (matchId, team) =>
    (await store.claimPushRecipients(matchId, team)).map(({ endpoint }) => endpoint).sort();
  const sentAgo = (fan, minutes) =>
    pool.query(
      `UPDATE push_subscriptions SET last_sent_at = NOW() - $2 * INTERVAL '1 second'
       WHERE endpoint = $1`,
      [fan.endpoint, minutes * 60],
    );
  const rows = async (userId) =>
    (await pool.query('SELECT * FROM push_subscriptions WHERE user_id = $1 ORDER BY id', [userId]))
      .rows;
  return { pool, store, match, user, save, claim, sentAgo, rows, closers };
}

const endpoints = (...fans) => fans.map(({ endpoint }) => endpoint).sort();

test('team and time preferences choose who is told', { skip }, async (t) => {
  const { match, user, save, claim, sentAgo } = await liveSetup(t);
  const [matchId, otherMatch] = [await match(), await match()];
  const userId = await user();
  const [all, miOnly, rcbOnly, five, fifteen, elsewhere] = Array.from({ length: 6 }, (_, i) =>
    browser(`p${i}`),
  );
  await save(userId, matchId, all);
  await save(userId, matchId, miOnly, { team: MI });
  await save(userId, matchId, rcbOnly, { team: RCB });
  await save(userId, matchId, five, { everyMinutes: 5 });
  await save(userId, matchId, fifteen, { everyMinutes: 15 });
  await save(userId, otherMatch, elsewhere);

  // A first wicket reaches the time-limited ones too.
  assert.deepEqual(await claim(matchId, MI), endpoints(all, miOnly, five, fifteen));
  assert.deepEqual(await claim(matchId, RCB), endpoints(all, rcbOnly));

  for (const [minutes, expected] of [
    [4.9, [all]],
    [5.1, [all, five]],
    [14.9, [all, five]],
    [15.1, [all, five, fifteen]],
  ]) {
    await sentAgo(five, minutes);
    await sentAgo(fifteen, minutes);
    assert.deepEqual(await claim(matchId, 'nobody'), endpoints(...expected), `${minutes} min`);
  }
  // Claiming marked them, so the next wicket within the limit passes them by.
  assert.deepEqual(await claim(matchId, 'nobody'), endpoints(all));
  assert.deepEqual(await claim(otherMatch, MI), endpoints(elsewhere));
});

test('two wickets at once cannot both pass a time limit', { skip }, async (t) => {
  const { match, user, save, claim, sentAgo } = await liveSetup(t);
  const matchId = await match();
  const userId = await user();
  const fans = Array.from({ length: 8 }, (_, i) => browser(`r${i}`));
  for (const fan of fans) await save(userId, matchId, fan, { everyMinutes: 5 });
  for (let round = 0; round < 15; round++) {
    for (const fan of fans) await sentAgo(fan, 6);
    const claimed = await Promise.all([claim(matchId, MI), claim(matchId, MI)]);
    assert.deepEqual(claimed.flat().sort(), endpoints(...fans), `round ${round}`);
  }
});

test('a claim leaves out a row being written rather than waiting for it', { skip }, async (t) => {
  const { pool, match, user, save, claim } = await liveSetup(t);
  const matchId = await match();
  const userId = await user();
  const [busy, free] = [browser('busy'), browser('free')];
  await save(userId, matchId, busy);
  await save(userId, matchId, free);
  const writer = await pool.connect();
  try {
    await writer.query('BEGIN');
    await writer.query('SELECT 1 FROM push_subscriptions WHERE endpoint = $1 FOR UPDATE', [
      busy.endpoint,
    ]);
    // Waiting here is what let a claim and a save deadlock.
    assert.deepEqual(await claim(matchId, MI), endpoints(free));
  } finally {
    await writer.query('ROLLBACK');
    writer.release();
  }
  assert.deepEqual(await claim(matchId, MI), endpoints(busy, free));
});

test('a claim on a stuck table gives up after its time limit', { skip }, async (t) => {
  const { pool, match, claim } = await liveSetup(t);
  const matchId = await match();
  const blocker = await pool.connect();
  let claimed;
  try {
    await blocker.query('BEGIN');
    await blocker.query('LOCK TABLE push_subscriptions IN EXCLUSIVE MODE');
    claimed = claim(matchId, MI).then(
      () => 'finished',
      (error) => error.code,
    );
    const deadline = delay(6000, 'still waiting', { ref: false });
    // 57014 is PostgreSQL's "cancelled by statement timeout".
    assert.equal(await Promise.race([claimed, deadline]), '57014');
  } finally {
    await blocker.query('ROLLBACK');
    blocker.release();
    await claimed;
  }
});

test('trimming never removes a row that has just moved to another fan', { skip }, async (t) => {
  const { pool, match, user, save, rows } = await liveSetup(t);
  const matchId = await match();
  const [first, second] = [await user(), await user()];
  const fans = Array.from({ length: 10 }, (_, i) => browser(`t${i}`));
  for (const fan of fans) await save(first, matchId, fan);

  const mover = await pool.connect();
  let saving;
  try {
    await mover.query('BEGIN');
    // The oldest row, which the next save will want to trim.
    await mover.query('UPDATE push_subscriptions SET user_id = $1 WHERE endpoint = $2', [
      second,
      fans[0].endpoint,
    ]);
    saving = save(first, matchId, browser('t10'));
    const blocked = `SELECT 1 FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock'
        AND query LIKE '%DELETE FROM push_subscriptions%'`;
    const giveUp = Date.now() + 5000;
    while ((await pool.query(blocked)).rowCount === 0) {
      assert.ok(Date.now() < giveUp, 'the trim never waited for the row');
      await delay(10);
    }
  } finally {
    await mover.query('COMMIT');
    mover.release();
  }
  await saving;
  assert.deepEqual(
    (await rows(second)).map((row) => row.endpoint),
    [fans[0].endpoint],
  );
  assert.equal((await rows(first)).length, 10);
});

test('saving again updates one row, and keeps its time limit', { skip }, async (t) => {
  const { match, user, save, claim, rows, store } = await liveSetup(t);
  const [matchId, otherMatch] = [await match(), await match()];
  const [first, second] = [await user(), await user()];
  const fan = browser();

  assert.deepEqual(await save(first, matchId, fan, { everyMinutes: 5 }), {
    team: null,
    everyMinutes: 5,
  });
  assert.deepEqual(await claim(matchId, MI), endpoints(fan));
  const [before] = await rows(first);
  assert.deepEqual(await save(first, matchId, fan, { team: MI, everyMinutes: 15 }), {
    team: MI,
    everyMinutes: 15,
  });
  const [after, ...rest] = await rows(first);
  assert.equal(rest.length, 0);
  assert.deepEqual(
    [after.id, after.last_sent_at, after.created_at],
    [before.id, before.last_sent_at, before.created_at],
  );

  // Another match, then another fan: the row moves, with a fresh time limit.
  await save(first, otherMatch, fan);
  assert.equal((await rows(first))[0].last_sent_at, null);
  assert.equal(await store.getPushPreferences(first, matchId, fan.endpoint), null);
  await claim(otherMatch, MI);
  await save(second, otherMatch, fan);
  assert.equal((await rows(first)).length, 0);
  const [moved] = await rows(second);
  assert.equal(moved.last_sent_at, null);
  assert.ok(moved.created_at > before.created_at);
  assert.equal(await save('999999999999', matchId, browser()), null);
});

test('a fan cannot read or remove another fan’s subscription', { skip }, async (t) => {
  const { store, match, user, rows } = await liveSetup(t);
  const [matchId, otherMatch] = [await match(), await match()];
  const [owner, other] = [await user(), await user()];
  const baseUrl = await serve(t, store);
  const fan = browser();
  const url = `/matches/${matchId}/push`;
  const endpoint = { endpoint: fan.endpoint };
  const preferences = { team: RCB, everyMinutes: 5 };

  assert.deepEqual(
    await call(baseUrl, 'PUT', url, owner, { subscription: subscriptionOf(fan), ...preferences }),
    { status: 200, body: { preferences } },
  );
  assert.deepEqual((await call(baseUrl, 'POST', `${url}/lookup`, owner, endpoint)).body, {
    preferences,
  });
  assert.deepEqual((await call(baseUrl, 'POST', `${url}/lookup`, other, endpoint)).body, {
    preferences: null,
  });
  assert.deepEqual((await call(baseUrl, 'DELETE', url, other, endpoint)).body, { removed: false });
  const wrongMatch = `/matches/${otherMatch}/push`;
  assert.deepEqual((await call(baseUrl, 'DELETE', wrongMatch, owner, endpoint)).body, {
    removed: false,
  });
  assert.equal((await rows(owner)).length, 1);
  assert.deepEqual((await call(baseUrl, 'DELETE', url, owner, endpoint)).body, { removed: true });
  assert.deepEqual((await call(baseUrl, 'DELETE', url, owner, endpoint)).body, { removed: false });
  assert.equal((await rows(owner)).length, 0);
});

test('a fan keeps at most ten subscriptions, and the oldest goes', { skip }, async (t) => {
  const { match, user, save, rows, pool } = await liveSetup(t);
  const matchId = await match();
  const [userId, other] = [await user(), await user()];
  await save(other, matchId, browser('theirs'));
  const fans = Array.from({ length: 10 }, (_, i) => browser(`m${i}`));
  for (const fan of fans) await save(userId, matchId, fan);
  // Saving the oldest again adds nothing, so nothing goes.
  await save(userId, matchId, fans[0]);
  assert.equal((await rows(userId)).length, 10);

  const eleventh = browser('m10');
  await save(userId, matchId, eleventh);
  const kept = (await rows(userId)).map((row) => row.endpoint);
  assert.deepEqual(kept.sort(), endpoints(...fans.slice(1), eleventh));
  assert.equal((await rows(other)).length, 1);

  // Saves at the same moment take turns. The connections are opened first, or the saves
  // would run one after another while the pool connects.
  await Promise.all(Array.from({ length: 6 }, () => pool.query('SELECT pg_sleep(0.05)')));
  for (let round = 0; round < 5; round++) {
    await Promise.all(Array.from({ length: 6 }, () => save(userId, matchId, browser('at-once'))));
    assert.equal((await rows(userId)).length, 10, `round ${round}`);
  }
  // A deleted account takes its subscriptions with it.
  await pool.query('DELETE FROM users WHERE id = $1', [userId]);
  assert.equal((await rows(userId)).length, 0);
});

test('the database refuses values the routes would never send', { skip }, async (t) => {
  const { match, user, save } = await liveSetup(t);
  const matchId = await match();
  const userId = await user();
  const fan = browser();
  for (const change of [
    { everyMinutes: 1 },
    { team: '' },
    { p256dh: 'short' },
    { auth: 'short' },
    { endpoint: 'http://fcm.googleapis.com/x' },
  ]) {
    await assert.rejects(save(userId, matchId, { ...fan, ...change }, change), { code: '23514' });
  }
});

test(
  'a wicket on the last ball of an innings or a game is described as it fell',
  { skip },
  async (t) => {
    const { store, match, user, save, rows, closers } = await liveSetup(t);
    const matchId = await match({ oversPerInnings: 1, maxWickets: 2 });
    const userId = await user();
    const fan = browser('all');
    const gone = browser('gone');
    const miOnly = browser('mi');
    await save(userId, matchId, fan);
    await save(userId, matchId, gone);
    await save(userId, matchId, miOnly, { team: MI });
    const service = pushService((url) => (url === gone.endpoint ? 410 : 201));
    const { push } = quietPush(t, { store, fetch: service.fetch });

    const ball = (totalRuns, extra = {}) => ({
      kind: 'legal',
      totalRuns,
      batterRuns: totalRuns,
      wicket: false,
      ...extra,
    });
    const wicket = ball(0, { wicket: true, dismissalKind: 'caught' });
    const script = [
      ...[ball(4), wicket, wicket],
      ...[ball(1), ball(1, { kind: 'wide', batterRuns: 0 }), wicket, wicket],
      wicket,
    ];
    const simulator = startSimulator({
      store,
      matchId,
      intervalMs: 60_000,
      pickOutcome: () => script.shift(),
      logger: null,
      // As index.js does.
      onTick: ({ ball: bowled, match: after }) => {
        if (bowled.wicket) push.wicketFell({ ball: bowled, match: after });
      },
    });
    closers.push(() => simulator.stop());

    while (script.length > 0) {
      await simulator.step();
      await push.settled();
    }
    const bodiesFor = ({ endpoint, ...keys }) =>
      service.requests
        .filter(({ url }) => url === endpoint)
        .map(({ body }) => JSON.parse(decrypt(body, keys)).body);
    assert.deepEqual(bodiesFor(fan), [
      'MI 4/1 (0.2 ov)',
      'MI 4/2 (0.3 ov)', // the innings ended
      'RCB 2/1 (0.2 ov)',
      'RCB 2/2 (0.3 ov)', // the game ended
      'MI 0/1 (0.1 ov)', // the next game
    ]);
    assert.deepEqual(bodiesFor(miOnly), ['MI 4/1 (0.2 ov)', 'MI 4/2 (0.3 ov)', 'MI 0/1 (0.1 ov)']);
    // Read after eight more balls, the first wicket's score is still the score it saw.
    const first = { matchId, gameNumber: 1, innings: 1, seq: 2 };
    assert.deepEqual(await store.getInningsScore(first), { runs: 4, wickets: 1, legalBalls: 2 });
    // The service said it was gone, so it was tried once and removed.
    assert.equal(bodiesFor(gone).length, 1);
    assert.deepEqual(
      (await rows(userId)).map((row) => row.endpoint).sort(),
      endpoints(fan, miOnly),
    );
  },
);

test('a push service that hangs does not delay the next ball', { skip }, async (t) => {
  const { store, match, user, save, closers } = await liveSetup(t);
  const matchId = await match();
  const fan = browser();
  await save(await user(), matchId, fan);
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  // The first request hangs until released.
  const service = pushService(async () => {
    if (service.requests.length === 1) await gate;
    return 201;
  });
  const { push } = quietPush(t, { store, fetch: service.fetch, timeoutMs: 60_000, closeMs: 10 });
  const returned = [];
  const simulator = startSimulator({
    store,
    matchId,
    intervalMs: 60_000,
    pickOutcome: () => ({
      kind: 'legal',
      totalRuns: 0,
      batterRuns: 0,
      wicket: true,
      dismissalKind: 'bowled',
    }),
    logger: null,
    onTick: ({ ball, match: after }) => returned.push(push.wicketFell({ ball, match: after })),
  });
  closers.push(() => simulator.stop());
  await simulator.step();
  await service.received(1);
  for (let i = 0; i < 3; i++) await simulator.step();
  // Nothing to await: not even a promise comes back.
  assert.deepEqual(returned, [undefined, undefined, undefined, undefined]);
  assert.equal(service.requests.length, 1);
  release();
  await push.settled();
  // The newest of the wickets that fell meanwhile was accepted, and is sent.
  assert.equal(service.requests.length, 2);
  assert.match(JSON.parse(decrypt(service.requests[1].body, fan)).body, /0\/4 \(0\.4 ov\)$/);
});

// A real server, on a database of its own: it plays the match "demo".
test('index.js turns push on and tells it about wickets', { skip, timeout: 60_000 }, async (t) => {
  const name = `push_index_${process.pid}_${Date.now()}`;
  const admin = new pg.Client({ connectionString: liveDbUrl });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  const url = new URL(liveDbUrl);
  url.pathname = `/${name}`;
  let child = null;
  let pool = null;
  t.after(async () => {
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill();
      await once(child, 'exit');
    }
    await pool?.end();
    await admin.query(`DROP DATABASE ${name} WITH (FORCE)`);
    await admin.end();
  });

  pool = createPool(url.href);
  await runMigrations(pool);
  await seedDemoMatch(pool);
  const store = createPgStore(pool);
  const user = await store.createUser({ email: 'a@b.co', passwordHash: 'x', name: 'Fan' });
  // An address outside the list, so the server must not call it, yet reports the round.
  const fan = browser();
  await store.savePushSubscription({
    ...fan,
    endpoint: 'https://push.invalid/x',
    userId: user.id,
    matchId: 'demo',
    team: null,
    everyMinutes: 0,
  });

  const entry = fileURLToPath(new URL('../src/index.js', import.meta.url));
  // A port the system says is free: a made-up number can fall in a range Windows reserves.
  const probe = http.createServer().listen(0);
  await once(probe, 'listening');
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  child = spawn(process.execPath, [entry], {
    env: {
      SystemRoot: process.env.SystemRoot,
      DATABASE_URL: url.href,
      PORT: String(port),
      SIMULATOR_INTERVAL_MS: '20',
      VAPID_PUBLIC_KEY: VAPID.publicKey,
      VAPID_PRIVATE_KEY: VAPID.privateKey,
      VAPID_SUBJECT: VAPID.subject,
    },
  });
  let output = '';
  const round = /Wicket push: 0 sent, 0 gone, 1 failed/g;
  const seen = new Promise((resolve, reject) => {
    const read = (chunk) => {
      output += chunk;
      // Enough balls that telling about every one would show.
      if (output.match(round) && output.includes('demo seq=40 ')) resolve();
    };
    child.stdout.on('data', read);
    child.stderr.on('data', read);
    child.on('exit', () => reject(new Error(`The server stopped: ${output}`)));
    setTimeout(() => reject(new Error(`No push round: ${output}`)), 30_000).unref();
  });
  await seen;
  assert.match(output, /^Wicket push is on$/m);
  assert.ok(!output.includes(VAPID.privateKey));
  const response = await fetch(`http://127.0.0.1:${port}/api/push/key`);
  assert.deepEqual(await response.json(), { publicKey: VAPID.publicKey });
  child.kill();
  await once(child, 'exit');
  const { rows } = await pool.query('SELECT COUNT(*)::int AS wickets FROM balls WHERE wicket');
  const rounds = output.match(round).length;
  assert.ok(rounds <= rows[0].wickets, `${rounds} rounds for ${rows[0].wickets} wickets`);
});
