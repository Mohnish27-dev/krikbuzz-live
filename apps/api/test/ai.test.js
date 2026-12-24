import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { AiUnavailable, createAi } from '../src/ai.js';
import { createApp } from '../src/app.js';
import { signJwt } from '../src/auth.js';
import { createPool, runMigrations } from '../src/db.js';
import { validateEnv } from '../src/env.js';
import { moderationPrompt } from '../src/prompts.js';
import {
  AiError,
  createGatewayProvider,
  createGeminiProvider,
  createProviders,
} from '../src/providers.js';
import { createPgStore, pacificDay } from '../src/store.js';

const GEMINI_KEY = 'gem-key-SECRET';
const GATEWAY_KEY = 'gw-key-SECRET';
const MESSAGE = 'private-fan-message';
const LIMIT = { timeout: 10_000 };

const geminiBody = (text, extra = {}) => ({
  candidates: [{ content: { parts: [{ text }] }, finishReason: 'STOP' }],
  usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 4, thoughtsTokenCount: 2 },
  ...extra,
});
const gatewayBody = (content, finish = 'stop') => ({
  choices: [{ message: { content }, finish_reason: finish }],
  usage: { prompt_tokens: 20, completion_tokens: 5 },
});
const GOOD = '{"abusive":false}';

// Replies are used in order and the last one repeats. A reply is
// { status, headers, body }, or a function that writes the response itself.
async function fakeProvider(t, ...replies) {
  const requests = [];
  const server = http.createServer(async (request, response) => {
    let raw = '';
    for await (const chunk of request) raw += chunk;
    requests.push({ url: request.url, headers: request.headers, body: JSON.parse(raw) });
    const reply = replies[Math.min(requests.length, replies.length) - 1];
    if (typeof reply === 'function') return reply(response);
    const { status = 200, headers = {}, body = {} } = reply;
    response.writeHead(status, headers);
    response.end(typeof body === 'string' ? body : JSON.stringify(body));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  return { requests, url: `http://127.0.0.1:${server.address().port}` };
}

const gemini = (fake, extra) =>
  createGeminiProvider({ apiKey: GEMINI_KEY, model: 'g-model', baseUrl: fake.url, ...extra });
const gateway = (fake, extra) =>
  createGatewayProvider({ apiKey: GATEWAY_KEY, model: 'w/model', url: `${fake.url}/v1`, ...extra });

// Counts like the store does, in memory.
function memoryUsage() {
  const rows = [];
  return {
    rows,
    recordAiUsage: async (row) => void rows.push(row),
    countAiRequests: async (name) => rows.filter((row) => row.provider === name).length,
    listAiUsage: async () => [],
  };
}

function setup(providers, options = {}) {
  const logs = [];
  const log = (...args) => logs.push(args.join(' '));
  const ai = createAi({
    providers,
    logger: { log, warn: log, error: log },
    wait: async () => {},
    ...options,
  });
  const ask = (extra) =>
    ai.generate({
      feature: 'moderation',
      prompt: moderationPrompt(MESSAGE),
      validate: (value) => (typeof value.abusive === 'boolean' ? value : undefined),
      ...extra,
    });
  return { ai, ask, logs };
}

const codes = (error) => error.failures.map(({ provider, code }) => `${provider} ${code}`);

async function rejection(promise) {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  assert.fail('expected a rejection');
}

test('Gemini gets the key in a header and the message only as user data', LIMIT, async (t) => {
  const fake = await fakeProvider(t, { body: geminiBody(GOOD) });
  const { ask } = setup([gemini(fake)]);
  assert.deepEqual(await ask(), {
    value: { abusive: false },
    provider: 'gemini',
    model: 'g-model',
  });

  const [{ url, headers, body }] = fake.requests;
  assert.equal(url, '/v1beta/models/g-model:generateContent');
  assert.equal(headers['x-goog-api-key'], GEMINI_KEY);
  const prompt = moderationPrompt(MESSAGE);
  assert.deepEqual(body.systemInstruction, { parts: [{ text: prompt.system }] });
  assert.ok(!prompt.system.includes(MESSAGE));
  assert.deepEqual(body.contents, [{ role: 'user', parts: [{ text: prompt.input }] }]);
  assert.deepEqual(body.generationConfig, {
    responseMimeType: 'application/json',
    responseJsonSchema: prompt.schema,
    maxOutputTokens: prompt.maxOutputTokens,
    thinkingConfig: { thinkingLevel: 'MINIMAL' },
  });
  assert.deepEqual(
    body.safetySettings.map(({ category, threshold }) => `${category} ${threshold}`),
    [
      'HARM_CATEGORY_HATE_SPEECH OFF',
      'HARM_CATEGORY_SEXUALLY_EXPLICIT OFF',
      'HARM_CATEGORY_DANGEROUS_CONTENT OFF',
      'HARM_CATEGORY_HARASSMENT OFF',
    ],
  );
});

test('the gateway gets a chat completion request with a bearer key', LIMIT, async (t) => {
  const fake = await fakeProvider(t, { body: gatewayBody(GOOD) });
  const { ask } = setup([gateway(fake)]);
  assert.equal((await ask()).provider, 'gateway');

  const [{ url, headers, body }] = fake.requests;
  const prompt = moderationPrompt(MESSAGE);
  assert.equal(url, '/v1/chat/completions');
  assert.equal(headers.authorization, `Bearer ${GATEWAY_KEY}`);
  assert.deepEqual(body, {
    model: 'w/model',
    messages: [
      { role: 'system', content: prompt.system },
      { role: 'user', content: prompt.input },
    ],
    max_tokens: prompt.maxOutputTokens,
    response_format: {
      type: 'json_schema',
      json_schema: { name: 'moderation', strict: true, schema: prompt.schema },
    },
  });
});

test('fenced JSON is read and thought parts are skipped', LIMIT, async (t) => {
  const fenced = await fakeProvider(t, { body: gatewayBody('```json\n{"abusive":true}\n```') });
  assert.deepEqual((await setup([gateway(fenced)]).ask()).value, { abusive: true });

  const thinking = await fakeProvider(t, {
    body: geminiBody('', {
      candidates: [
        {
          content: { parts: [{ text: 'hmm', thought: true }, { text: GOOD }] },
          finishReason: 'STOP',
        },
      ],
    }),
  });
  assert.deepEqual((await setup([gemini(thinking)]).ask()).value, { abusive: false });
});

for (const [name, first] of [
  ['a server error', { status: 503 }],
  ['a lost connection', (response) => response.socket.destroy()],
  ['unreadable JSON', { body: geminiBody('not json') }],
  ['an answer that fails validation', { body: geminiBody('{"abusive":"yes"}') }],
  [
    'a cut-off answer that still parses',
    {
      body: geminiBody(GOOD, {
        candidates: [{ content: { parts: [{ text: GOOD }] }, finishReason: 'MAX_TOKENS' }],
      }),
    },
  ],
]) {
  test(`${name} is retried once after a wait`, LIMIT, async (t) => {
    const fake = await fakeProvider(t, first, { body: geminiBody(GOOD) });
    const waits = [];
    const { ask, logs } = setup([gemini(fake)], { wait: async (ms) => void waits.push(ms) });
    assert.equal((await ask()).provider, 'gemini');
    assert.equal(fake.requests.length, 2);
    assert.ok(waits.length === 1 && waits[0] >= 200 && waits[0] < 400);
    assert.deepEqual(logs, []);
  });
}

test('a 429 goes to the fallback at once and cools down for Retry-After', LIMIT, async (t) => {
  const first = await fakeProvider(
    t,
    { status: 429, headers: { 'Retry-After': '120' } },
    { body: geminiBody(GOOD) },
  );
  const second = await fakeProvider(t, { body: gatewayBody(GOOD) });
  let time = 1000;
  const { ai, ask, logs } = setup([gemini(first), gateway(second)], { now: () => time });

  assert.equal((await ask()).provider, 'gateway');
  assert.equal(first.requests.length, 1);
  time += 119_999;
  assert.equal((await ask()).provider, 'gateway');
  assert.equal(first.requests.length, 1);
  assert.deepEqual(
    (await ai.status()).map((provider) => provider.state),
    ['cooling-down', 'ok'],
  );
  time += 1;
  assert.equal((await ask()).provider, 'gemini');
  // One line for the outage and one for the recovery.
  assert.deepEqual(logs, [
    'AI provider gemini is failing: rate-limited',
    'AI provider gemini has recovered',
  ]);
});

for (const [name, replies, attempts, cooldownMs] of [
  ['a 429 without Retry-After', [{ status: 429 }], 1, 60_000],
  ['a huge Retry-After', [{ status: 429, headers: { 'Retry-After': '999999' } }], 1, 3_600_000],
  ['a rejected key', [{ status: 401 }], 1, 300_000],
  ['an unpaid account', [{ status: 402 }], 1, 300_000],
  ['a forbidden key', [{ status: 403 }], 1, 300_000],
  ['an unknown model', [{ status: 404 }], 1, 300_000],
  ['bad output then a server error', [{ body: geminiBody('junk') }, { status: 500 }], 2, 15_000],
  ['two failures', [{ status: 500 }], 2, 15_000],
]) {
  test(`${name} skips the provider for ${cooldownMs} ms`, LIMIT, async (t) => {
    // The same replies again for the call after the cooldown.
    const fake = await fakeProvider(t, ...replies, ...replies);
    let time = 1000;
    const { ask, logs } = setup([gemini(fake)], { now: () => time });
    await rejection(ask());
    assert.equal(fake.requests.length, attempts);
    time += cooldownMs - 1;
    assert.deepEqual(codes(await rejection(ask())), ['gemini cooling-down']);
    assert.equal(fake.requests.length, attempts);
    time += 1;
    await rejection(ask());
    assert.equal(fake.requests.length, attempts * 2);
    // The outage is logged once, not for each call.
    assert.equal(logs.length, 1);
  });
}

for (const [name, replies, attempts] of [
  ['an unusable answer', [{ body: geminiBody('junk') }], 2],
  ['a server error then an unusable answer', [{ status: 500 }, { body: geminiBody('junk') }], 2],
  ['HTTP 400', [{ status: 400 }], 1],
  ['HTTP 422', [{ status: 422 }], 1],
]) {
  test(`${name} does not cool the provider down or log`, LIMIT, async (t) => {
    const first = await fakeProvider(t, ...replies, ...replies);
    const second = await fakeProvider(t, { body: gatewayBody(GOOD) });
    const { ai, ask, logs } = setup([gemini(first), gateway(second)]);
    assert.equal((await ask()).provider, 'gateway');
    assert.equal((await ai.status())[0].state, 'ok');
    await ask();
    assert.equal(first.requests.length, attempts * 2);
    assert.deepEqual(logs, []);
  });
}

test('a provider that hangs until the deadline is skipped by the next call', LIMIT, async (t) => {
  const first = await fakeProvider(t, () => {});
  const second = await fakeProvider(t, { body: gatewayBody(GOOD) });
  const { ask } = setup([gemini(first), gateway(second)]);
  const limits = { timeoutMs: 5000, deadlineMs: 150 };
  await rejection(ask(limits));
  assert.equal((await ask(limits)).provider, 'gateway');
  assert.equal(first.requests.length, 1);
});

for (const [name, error] of [
  ['error.code', { code: 'content_filter' }],
  ['error.type', { type: 'content_policy_violation' }],
  ['error.innererror.code', { innererror: { code: 'ResponsibleAIPolicyViolation' } }],
]) {
  test(`a gateway 400 naming a filter in ${name} is blocked`, LIMIT, async (t) => {
    const first = await fakeProvider(t, { status: 400, body: { error } });
    const second = await fakeProvider(t, { body: geminiBody(GOOD) });
    const { ask, logs } = setup([gateway(first), gemini(second)]);
    const failure = await rejection(ask());
    assert.equal(failure.code, 'blocked');
    assert.equal(failure.message, 'gateway blocked (HTTP 400)');
    assert.equal(first.requests.length, 1);
    assert.equal(second.requests.length, 0);
    assert.deepEqual(logs, []);
  });
}

for (const [name, metadata] of [
  ['reasons', { reasons: ['harassment'] }],
  ['flagged_input', { flagged_input: 'x' }],
]) {
  test(`a gateway 403 with error.metadata.${name} is blocked`, LIMIT, async (t) => {
    const fake = await fakeProvider(
      t,
      { status: 403, body: { error: { code: 403, metadata } } },
      { body: gatewayBody(GOOD) },
    );
    const { ask } = setup([gateway(fake)]);
    assert.equal((await rejection(ask())).code, 'blocked');
    assert.equal((await ask()).provider, 'gateway');
  });
}

test('any other gateway 403 moves on without a cooldown', LIMIT, async (t) => {
  const first = await fakeProvider(t, { status: 403, body: { error: { code: 403 } } });
  const second = await fakeProvider(t, { body: geminiBody(GOOD) });
  const { ask } = setup([gateway(first), gemini(second)]);
  assert.equal((await ask()).provider, 'gemini');
  assert.equal((await ask()).provider, 'gemini');
  assert.equal(first.requests.length, 2);
});

// Answers after a delay that outlasts the leftover time of the first call.
const slow = (ms, body) => (response) => {
  setTimeout(() => response.end(JSON.stringify(body)), ms);
};

test('a healthy fallback given only leftover time is not cooled', LIMIT, async (t) => {
  const first = await fakeProvider(t, () => {});
  const second = await fakeProvider(t, slow(600, gatewayBody(GOOD)));
  const { ai, ask } = setup([gemini(first), gateway(second)]);
  const limits = { timeoutMs: 1000, deadlineMs: 2300 };
  assert.deepEqual(codes(await rejection(ask(limits))), ['gemini timeout', 'gateway timeout']);
  assert.deepEqual(
    (await ai.status()).map((provider) => provider.state),
    ['cooling-down', 'ok'],
  );
  assert.equal((await ask(limits)).provider, 'gateway');
});

test('a retry cut short by the deadline does not cool the provider', LIMIT, async (t) => {
  // More than the longest retry wait (400 ms) is left after the first answer.
  const fake = await fakeProvider(t, slow(300, geminiBody('junk')), () => {});
  const { ai, ask, logs } = setup([gemini(fake)]);
  const error = await rejection(ask({ timeoutMs: 800, deadlineMs: 1000 }));
  assert.deepEqual(codes(error), ['gemini timeout']);
  assert.equal(fake.requests.length, 2);
  assert.equal((await ai.status())[0].state, 'ok');
  assert.deepEqual(logs, []);
});

test('a full timeout still cools when the retry is cut short', LIMIT, async (t) => {
  const fake = await fakeProvider(t, () => {});
  const { ai, ask } = setup([gemini(fake)]);
  await rejection(ask({ timeoutMs: 700, deadlineMs: 1300 }));
  assert.equal(fake.requests.length, 2);
  assert.equal((await ai.status())[0].state, 'cooling-down');
});

test('a gateway that refuses our account is cooled', LIMIT, async (t) => {
  for (const status of [401, 402, 404]) {
    const fake = await fakeProvider(t, { status });
    const { ai, ask } = setup([gateway(fake)]);
    await rejection(ask());
    assert.equal((await ai.status())[0].state, 'cooling-down', `HTTP ${status}`);
  }
});

test('a fallback that hangs with its full time is cooled', LIMIT, async (t) => {
  const first = await fakeProvider(t, { status: 400 });
  const second = await fakeProvider(t, () => {});
  const { ai, ask } = setup([gemini(first), gateway(second)]);
  await rejection(ask({ timeoutMs: 100 }));
  assert.deepEqual(
    (await ai.status()).map((provider) => provider.state),
    ['ok', 'cooling-down'],
  );
});

test('Retry-After may be a date', LIMIT, async (t) => {
  const date = new Date(Date.now() + 120_000).toUTCString();
  const fake = await fakeProvider(t, { status: 429, headers: { 'Retry-After': date } });
  let time = 1000;
  const { ask } = setup([gemini(fake)], { now: () => time });
  await rejection(ask());
  time += 110_000;
  assert.deepEqual(codes(await rejection(ask())), ['gemini cooling-down']);
  time += 10_000;
  assert.deepEqual(codes(await rejection(ask())), ['gemini rate-limited']);
});

test('a shorter cooldown does not replace a longer one', LIMIT, async (t) => {
  const held = [];
  let bothArrived;
  const arrived = new Promise((resolve) => (bothArrived = resolve));
  const hold = (response) => {
    held.push(response);
    if (held.length === 2) bothArrived();
  };
  const fake = await fakeProvider(t, hold);
  let time = 1000;
  const { ask } = setup([gemini(fake)], { now: () => time });
  const calls = [rejection(ask()), rejection(ask())];
  await arrived;
  held[0].writeHead(429, { 'Retry-After': '120' }).end();
  await Promise.race(calls);
  held[1].writeHead(429, { 'Retry-After': '5' }).end();
  await Promise.all(calls);
  time += 10_000;
  assert.deepEqual(codes(await rejection(ask())), ['gemini cooling-down']);
});

test('the body of a gateway 400 is read within the timeout', LIMIT, async (t) => {
  const fake = await fakeProvider(t, (response) => {
    response.writeHead(400);
    response.write('{"error":');
  });
  const error = await rejection(setup([gateway(fake)]).ask({ timeoutMs: 100 }));
  assert.deepEqual(codes(error), ['gateway timeout']);
});

for (const [name, reply] of [
  ['no headers', () => {}],
  [
    'a stalled body',
    (response) => {
      response.writeHead(200);
      response.write('{"candidates":');
    },
  ],
]) {
  test(`${name} times out, is retried, and the fallback answers`, LIMIT, async (t) => {
    const first = await fakeProvider(t, reply);
    const second = await fakeProvider(t, { body: gatewayBody(GOOD) });
    const { ask, logs } = setup([gemini(first), gateway(second)]);
    assert.equal((await ask({ timeoutMs: 100 })).provider, 'gateway');
    assert.equal(first.requests.length, 2);
    assert.deepEqual(logs, ['AI provider gemini is failing: timeout']);
  });
}

test('the deadline cuts an attempt short and stops the others', LIMIT, async (t) => {
  const first = await fakeProvider(t, () => {});
  const second = await fakeProvider(t, { body: gatewayBody(GOOD) });
  const { ask } = setup([gemini(first), gateway(second)]);
  const startedAt = Date.now();
  const error = await rejection(ask({ timeoutMs: 5000, deadlineMs: 150 }));
  assert.ok(Date.now() - startedAt < 3000);
  assert.deepEqual(codes(error), ['gemini timeout', 'gateway deadline']);
  assert.equal(first.requests.length, 1);
  assert.equal(second.requests.length, 0);
});

test('a redirect is not followed, so the key stays with its host', LIMIT, async (t) => {
  const elsewhere = await fakeProvider(t, { body: geminiBody(GOOD) });
  const fake = await fakeProvider(t, { status: 307, headers: { Location: elsewhere.url } });
  const error = await rejection(setup([gemini(fake)]).ask());
  assert.deepEqual(codes(error), ['gemini network']);
  assert.equal(elsewhere.requests.length, 0);
});

for (const [name, make, body] of [
  ['a blocked prompt', gemini, { promptFeedback: { blockReason: 'OTHER' } }],
  ['a safety finish', gemini, { candidates: [{ finishReason: 'SAFETY' }] }],
  ['a content filter', gateway, gatewayBody(null, 'content_filter')],
]) {
  test(`${name} is an answer: no retry and no fallback`, LIMIT, async (t) => {
    const first = await fakeProvider(t, { body });
    const second = await fakeProvider(t, { body: gatewayBody(GOOD) });
    const usage = memoryUsage();
    const { ask } = setup([make(first), gateway(second)], { usage });
    const error = await rejection(ask());
    assert.ok(error instanceof AiError && error.code === 'blocked');
    assert.equal('status' in error, false);
    assert.equal(first.requests.length, 1);
    assert.equal(second.requests.length, 0);
    assert.equal(usage.rows.length, 1);
    assert.equal(usage.rows[0].failed, true);
  });
}

test('when both fail nothing leaks into errors or logs', LIMIT, async (t) => {
  const echo = `${GEMINI_KEY} ${GATEWAY_KEY} ${MESSAGE}`;
  const first = await fakeProvider(t, { status: 400, body: echo });
  const second = await fakeProvider(t, { body: gatewayBody(echo) });
  const usage = memoryUsage();
  usage.recordAiUsage = async () => {
    throw new Error('disk full');
  };
  const providers = [gemini(first), gateway(second)];
  const { ask, logs } = setup(providers, { usage });
  const error = await rejection(ask());

  assert.ok(error instanceof AiUnavailable);
  assert.equal('status' in error, false);
  assert.deepEqual(codes(error), ['gemini rejected', 'gateway bad-output']);
  assert.ok(logs.some((line) => line.includes('disk full')));
  const single = await rejection(providers[0].call(moderationPrompt(MESSAGE)));
  assert.equal(single.message, 'gemini rejected (HTTP 400)');
  assert.equal('status' in single, false);
  const seen = [error.message, error.stack, single.stack, JSON.stringify(single), ...logs].join(
    ' ',
  );
  for (const secret of [GEMINI_KEY, GATEWAY_KEY, MESSAGE]) assert.ok(!seen.includes(secret));
});

test('each attempt is recorded with its tokens, billed failures included', LIMIT, async (t) => {
  const fake = await fakeProvider(t, { body: geminiBody('junk') }, { body: geminiBody(GOOD) });
  const usage = memoryUsage();
  await setup([gemini(fake)], { usage }).ask();
  const row = { provider: 'gemini', model: 'g-model', feature: 'moderation' };
  assert.deepEqual(usage.rows, [
    { ...row, inputTokens: 10, outputTokens: 6, failed: true },
    { ...row, inputTokens: 10, outputTokens: 6, failed: false },
  ]);
});

test('a provider at its daily limit is skipped for the fallback', LIMIT, async (t) => {
  const first = await fakeProvider(t, { body: geminiBody(GOOD) });
  const second = await fakeProvider(t, { body: gatewayBody(GOOD) });
  const usage = memoryUsage();
  const { ai, ask } = setup([gemini(first, { dailyLimit: 1 }), gateway(second)], { usage });
  assert.equal((await ask()).provider, 'gemini');
  assert.equal((await ask()).provider, 'gateway');
  assert.equal(first.requests.length, 1);
  assert.deepEqual(await ai.status(), [
    { name: 'gemini', model: 'g-model', dailyLimit: 1, usedToday: 1, state: 'over-limit' },
    { name: 'gateway', model: 'w/model', dailyLimit: null, usedToday: 1, state: 'ok' },
  ]);
});

for (const [name, countAiRequests] of [
  [
    'failing',
    async () => {
      throw new Error('database down');
    },
  ],
  ['hanging', () => new Promise(() => {})],
]) {
  test(`a ${name} usage store does not stop or hold up the answer`, LIMIT, async (t) => {
    const fake = await fakeProvider(t, { body: geminiBody(GOOD) });
    const usage = { countAiRequests, recordAiUsage: () => new Promise(() => {}) };
    const { ask, logs } = setup([gemini(fake, { dailyLimit: 1 })], { usage });
    const startedAt = Date.now();
    assert.equal((await ask({ deadlineMs: 5000 })).provider, 'gemini');
    assert.ok(Date.now() - startedAt < 4000);
    assert.equal(logs.length, 1);
    assert.match(logs[0], /Could not read AI usage/);
  });
}

test('validateEnv reads the AI settings and never repeats a secret', () => {
  assert.deepEqual(validateEnv({}).ai, { gemini: null, gateway: null, warning: null });
  const database = { DATABASE_URL: 'postgres://localhost/krik' };
  assert.match(validateEnv(database).ai.warning, /No AI provider/);

  const fallback = {
    AI_FALLBACK_URL: 'https://host.example/v1/',
    AI_FALLBACK_API_KEY: 'k2',
    AI_FALLBACK_MODEL: 'vendor/model:free',
  };
  const { ai } = validateEnv({ ...database, ...fallback, GEMINI_API_KEY: ' k1 ' });
  assert.deepEqual(ai, {
    gemini: { apiKey: 'k1', model: 'gemini-3.1-flash-lite', dailyLimit: null },
    gateway: {
      url: 'https://host.example/v1',
      apiKey: 'k2',
      model: 'vendor/model:free',
      dailyLimit: null,
    },
    warning: null,
  });
  assert.deepEqual(
    createProviders(ai).map((provider) => provider.name),
    ['gemini', 'gateway'],
  );
  const limited = validateEnv({
    ...fallback,
    AI_FALLBACK_DAILY_LIMIT: '7',
    GEMINI_API_KEY: 'k1',
    GEMINI_DAILY_LIMIT: '500',
  }).ai;
  assert.deepEqual([limited.gemini.dailyLimit, limited.gateway.dailyLimit], [500, 7]);

  for (const name of Object.keys(fallback)) {
    assert.throws(() => validateEnv({ ...fallback, [name]: '' }), /must be set together/);
  }
  for (const [name, value] of [
    ['AI_FALLBACK_URL', 'ftp://SECRET.example'],
    ['AI_FALLBACK_URL', 'https://user:SECRET@host.example/v1'],
    ['AI_FALLBACK_URL', 'https://host.example/v1?key=SECRET'],
    ['AI_FALLBACK_URL', 'SECRET'],
    ['AI_FALLBACK_API_KEY', 'SECRET\nSECRET'],
    ['GEMINI_API_KEY', 'SECRET SECRET'],
    ['GEMINI_MODEL', '../SECRET'],
    ['AI_FALLBACK_MODEL', 'SECRET?x=1'],
  ]) {
    assert.throws(
      () => validateEnv({ ...fallback, [name]: value }),
      (error) => error.message.includes(name) && !error.message.includes('SECRET'),
      `${name}=${value}`,
    );
  }
  for (const name of ['GEMINI_DAILY_LIMIT', 'AI_FALLBACK_DAILY_LIMIT']) {
    assert.throws(() => validateEnv({ [name]: '0' }), new RegExp(name));
  }
});

const SECRET = 'test-secret-key-that-is-at-least-32-bytes-long';

async function serve(t, options) {
  const server = createApp({ jwtSecret: SECRET, logger: null, ...options }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return async (role) => {
    const headers = role ? { Authorization: `Bearer ${signJwt({ sub: '1', role }, SECRET)}` } : {};
    const url = `http://127.0.0.1:${server.address().port}/api/ai/usage`;
    const response = await fetch(url, { headers });
    return { status: response.status, body: await response.json() };
  };
}

test('GET /api/ai/usage is for admins and estimates the cost', LIMIT, async (t) => {
  const tokens = { inputTokens: 1_000_000, outputTokens: 2_000_000 };
  const store = {
    listAiUsage: async () => [
      { model: 'gemini-3.1-flash-lite', ...tokens },
      { model: 'constructor', ...tokens },
    ],
  };
  const providers = [{ name: 'gemini', state: 'ok' }];
  const get = await serve(t, { store, ai: { status: async () => providers } });
  assert.equal((await get()).status, 401);
  assert.equal((await get('fan')).status, 403);
  const { status, body } = await get('admin');
  assert.equal(status, 200);
  assert.deepEqual(body.providers, providers);
  assert.deepEqual(
    body.usage.map((row) => row.costUsd),
    [3.25, null],
  );

  const without = await serve(t, { store });
  assert.deepEqual((await without('admin')).body.providers, []);
});

// The environment is built from nothing, so no real key can reach the script.
function runCheck(env) {
  const script = fileURLToPath(new URL('../src/ai-check.js', import.meta.url));
  const base = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot };
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [script],
      { env: { ...base, ...env }, timeout: 8000 },
      (error, stdout) => resolve({ code: error?.code ?? 0, stdout }),
    );
  });
}

test('ai:check checks every feature and sets the exit code', { timeout: 30_000 }, async (t) => {
  const good = {
    moderation: { abusive: false },
    commentary: { line: '{bowler} to {batter}: {result}.' },
    ask: { intent: 'at_crease', player: 'none' },
    summary: {
      highlights: ['total', 'fours', 'dots'].map((fact) => ({ fact, line: 'Note: {fact}.' })),
    },
  };
  let answers = good;
  let status = 200;
  const fake = await fakeProvider(t, (response) => {
    const feature = fake.requests.at(-1).body.response_format.json_schema.name;
    response.writeHead(status);
    response.end(JSON.stringify(gatewayBody(JSON.stringify(answers[feature]))));
  });
  const env = {
    AI_FALLBACK_URL: `${fake.url}/v1`,
    AI_FALLBACK_API_KEY: GATEWAY_KEY,
    AI_FALLBACK_MODEL: 'w/model',
  };
  const features = Object.keys(good);
  // The outcome printed for each feature, in order.
  const outcomes = ({ stdout }) =>
    [...stdout.matchAll(/^gateway w\/model (\w+) (.+?), \d+ ms, tokens \d+ in, \d+ out$/gm)].map(
      (line) => `${line[1]} ${line[2]}`,
    );

  const passed = await runCheck(env);
  assert.equal(passed.code, 0);
  assert.deepEqual(
    outcomes(passed),
    features.map((feature) => `${feature} ok`),
  );
  assert.match(passed.stdout, /moderation ok, \d+ ms, tokens 20 in, 5 out/);
  assert.equal(fake.requests.length, 4, 'one request for each feature');

  // Each answer is judged by its own feature's checks.
  const bad = {
    moderation: { abusive: 'no' },
    commentary: { line: 'No placeholders.' },
    ask: { intent: 'made_up', player: 'none' },
    summary: { highlights: good.summary.highlights.slice(0, 2) },
  };
  for (const broken of features) {
    answers = { ...good, [broken]: bad[broken] };
    const failed = await runCheck(env);
    assert.equal(failed.code, 1, broken);
    assert.deepEqual(
      outcomes(failed),
      features.map((feature) => `${feature} ${feature === broken ? 'failed: bad-output' : 'ok'}`),
    );
  }

  status = 401;
  const refused = await runCheck(env);
  assert.equal(refused.code, 1);
  assert.deepEqual(
    outcomes(refused),
    features.map((feature) => `${feature} failed: rejected (HTTP 401)`),
  );
  assert.ok(!refused.stdout.includes(GATEWAY_KEY) && !refused.stdout.includes(fake.url));

  const sent = fake.requests.length;
  const none = await runCheck({});
  assert.equal(none.code, 1);
  assert.match(none.stdout, /No AI provider is configured/);
  assert.equal(fake.requests.length, sent);
});

// Creates and drops a database, so it only ever runs on a server meant for tests.
const testDbUrl = process.env.TEST_DATABASE_URL;
const skip = !testDbUrl && 'Set TEST_DATABASE_URL to run the scratch database test';

test('PostgreSQL: usage is summed per Pacific day and provider', { skip }, async (t) => {
  const admin = createPool(testDbUrl);
  const name = `ai_usage_${process.pid}_${Date.now()}`;
  const url = new URL(testDbUrl);
  url.pathname = name;
  const pool = createPool(url.href);
  t.after(async () => {
    await pool.end();
    await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await admin.end();
  });
  await admin.query(`CREATE DATABASE ${name}`);
  // A session zone whose date differs from the Pacific one right now, so that a query using
  // the session's date fails at any hour. One of these two always differs.
  const dayIn = (timeZone) => new Intl.DateTimeFormat('en-CA', { timeZone }).format(new Date());
  const today = dayIn('America/Los_Angeles');
  const zone = ['Pacific/Kiritimati', 'Etc/GMT+12'].find((other) => dayIn(other) !== today);
  await admin.query(`ALTER DATABASE ${name} SET timezone = '${zone}'`);
  await runMigrations(pool);
  const store = createPgStore(pool);

  // Midnight in Los Angeles is 08:00 UTC in winter and 07:00 UTC in summer.
  for (const [instant, day] of [
    ['2026-01-15T07:59:59Z', '2026-01-14'],
    ['2026-01-15T08:00:00Z', '2026-01-15'],
    ['2026-07-15T06:59:59Z', '2026-07-14'],
    ['2026-07-15T07:00:00Z', '2026-07-15'],
  ]) {
    const sql = `SELECT to_char(${pacificDay('$1::timestamptz')}, 'YYYY-MM-DD') AS day`;
    assert.equal((await pool.query(sql, [instant])).rows[0].day, day, instant);
  }

  const row = {
    provider: 'gemini',
    model: 'g-model',
    feature: 'moderation',
    inputTokens: 10,
    outputTokens: 3,
  };
  await Promise.all(
    Array.from({ length: 25 }, (_, i) => store.recordAiUsage({ ...row, failed: i < 5 })),
  );
  await store.recordAiUsage({ ...row, feature: 'summary', failed: false });
  await store.recordAiUsage({ ...row, provider: 'gateway', failed: false });
  await pool.query(
    `INSERT INTO ai_usage (day, provider, model, feature, requests)
     SELECT (NOW() AT TIME ZONE 'America/Los_Angeles')::date - ago, 'gemini', 'g-model', 'old', 100
     FROM unnest(ARRAY[1, 6, 7]) AS ago`,
  );

  assert.equal(await store.countAiRequests('gemini'), 26);
  assert.equal(await store.countAiRequests('gateway'), 1);
  assert.equal(await store.countAiRequests('nobody'), 0);

  const listed = await store.listAiUsage();
  const oldest = new Date(Date.parse(today) - 6 * 86_400_000).toISOString().slice(0, 10);
  assert.deepEqual(
    listed.find((entry) => entry.provider === 'gemini' && entry.feature === 'moderation'),
    {
      day: today,
      provider: 'gemini',
      model: 'g-model',
      feature: 'moderation',
      requests: 25,
      failures: 5,
      inputTokens: 250,
      outputTokens: 75,
    },
  );
  // Newest first, and the row from 7 days ago is left out.
  assert.equal(listed.length, 5);
  assert.equal(listed[0].day, today);
  assert.equal(listed.at(-1).day, oldest);

  // A locked table stands for a hung database: the statement limit ends the wait.
  const locker = await pool.connect();
  try {
    await locker.query('BEGIN');
    await locker.query('LOCK TABLE ai_usage');
    const late = Symbol('late');
    const results = await Promise.race([
      Promise.allSettled([
        store.countAiRequests('gemini'),
        store.recordAiUsage({ ...row, failed: false }),
      ]),
      sleep(5000, late, { ref: false }),
    ]);
    assert.notEqual(results, late);
    assert.deepEqual(
      results.map((result) => result.status),
      ['rejected', 'rejected'],
    );
  } finally {
    await locker.query('ROLLBACK');
    locker.release();
  }
});
