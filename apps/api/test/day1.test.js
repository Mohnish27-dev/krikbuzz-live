import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createApp } from '../src/app.js';
import { hashPassword, signJwt, verifyJwt, verifyPassword } from '../src/auth.js';
import { DEMO_MATCH, createPool, runMigrations, seedAdminUser, seedDemoMatch } from '../src/db.js';
import { validateEnv } from '../src/env.js';
import { createPgStore } from '../src/store.js';
import { startSimulator } from '../src/simulator.js';

const TEST_JWT_SECRET = 'test-secret-key-that-is-at-least-32-bytes-long';

function createMemoryAuthAndMatchStore() {
  const users = new Map();
  let nextUserId = 1;
  const matches = new Map([
    [
      'demo',
      {
        ...DEMO_MATCH,
        currentGame: 1,
        lastSeq: 0,
        currentInnings: 1,
        runs: 0,
        wickets: 0,
        legalBalls: 0,
        overs: '0.0',
        runRate: null,
        target: null,
        strikerIndex: 0,
        nonStrikerIndex: 1,
        nextBatterIndex: 2,
        bowlerIndex: 0,
        updatedAt: new Date().toISOString(),
      },
    ],
  ]);

  return {
    users,
    async createUser({ email, passwordHash, name, role = 'fan' }) {
      const normalized = email.trim().toLowerCase();
      if (users.has(normalized)) {
        const err = new Error('duplicate key');
        err.code = '23505';
        throw err;
      }
      const user = {
        id: String(nextUserId++),
        email: normalized,
        name: name.trim(),
        role,
        createdAt: new Date().toISOString(),
        passwordHash,
      };
      users.set(normalized, user);
      return {
        id: user.id,
        email: user.email,
        name: user.name,
        role: user.role,
        createdAt: user.createdAt,
      };
    },
    async findUserByEmail(email) {
      const found = users.get(email.trim().toLowerCase());
      return found ? { ...found } : null;
    },
    async findUserById(id) {
      for (const user of users.values()) {
        if (user.id === String(id)) {
          return {
            id: user.id,
            email: user.email,
            name: user.name,
            role: user.role,
            createdAt: user.createdAt,
          };
        }
      }
      return null;
    },
    async listMatches() {
      return [...matches.values()];
    },
    async getMatch(matchId) {
      return matches.get(matchId) ?? null;
    },
    async getBallsSince() {
      return { highestSeq: 0, balls: [] };
    },
  };
}

async function startTestServer(t, options = {}) {
  const logs = [];
  const logger = {
    log: (line) => logs.push(line),
    error: () => {},
  };
  const app = createApp({ logger, ...options });
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    logs,
  };
}

test('validateEnv parses valid config and rejects invalid values', () => {
  const defaults = validateEnv({});
  assert.equal(defaults.port, 3000);
  assert.equal(defaults.databaseUrl, null);
  assert.equal(defaults.simulatorIntervalMs, 2500);
  assert.deepEqual(defaults.corsOrigins, []);

  const configured = validateEnv({
    PORT: '4000',
    DATABASE_URL: 'postgresql://postgres:secret@localhost:5432/krikbuzz',
    JWT_SECRET: TEST_JWT_SECRET,
    CORS_ORIGIN: 'http://localhost:5173, https://krikbuzz.example',
    SIMULATOR_INTERVAL_MS: '1000',
  });
  assert.equal(configured.port, 4000);
  assert.deepEqual(configured.corsOrigins, ['http://localhost:5173', 'https://krikbuzz.example']);
  assert.equal(configured.simulatorIntervalMs, 1000);
  assert.equal(configured.warnings.length, 0);

  assert.throws(() => validateEnv({ PORT: '99999' }), /Invalid PORT/);
  assert.throws(() => validateEnv({ DATABASE_URL: 'http://not-postgres' }), /DATABASE_URL/);
  assert.throws(() => validateEnv({ JWT_SECRET: 'short' }), /Invalid JWT_SECRET/);
  assert.throws(
    () =>
      validateEnv({
        NODE_ENV: 'production',
        DATABASE_URL: 'postgres://localhost:5432/krikbuzz',
      }),
    /JWT_SECRET is required in production/,
  );
  assert.throws(
    () => validateEnv({ ADMIN_EMAIL: 'admin@example.com' }),
    /ADMIN_EMAIL and ADMIN_PASSWORD must both be set/,
  );
});

test('validateEnv accepts only a Redis URL in REDIS_URL and never repeats it', () => {
  assert.equal(validateEnv({}).redisUrl, null);
  assert.equal(validateEnv({ REDIS_URL: '  ' }).redisUrl, null);
  for (const url of ['redis://localhost:6379', 'rediss://:hunter2@cache.example:6380/0']) {
    assert.equal(validateEnv({ REDIS_URL: ` ${url} ` }).redisUrl, url);
  }
  const refused = [
    'http://:hunter2@cache.example',
    'hunter2 is not a url',
    'redis://cache.example/hunter2',
    'redis://cache.example/0/hunter2',
    'redis://:hunter2%zz@cache.example',
    'redis://hunter2%E0%A4%A@cache.example',
  ];
  for (const url of refused) {
    assert.throws(
      () => validateEnv({ REDIS_URL: url }),
      (error) => error.message.startsWith('Invalid REDIS_URL') && !/hunter2/.test(error.stack),
    );
  }
});

test('hashPassword and verifyPassword use random salts and validate securely', async () => {
  const hash1 = await hashPassword('StrongPass123!');
  const hash2 = await hashPassword('StrongPass123!');
  assert.notEqual(hash1, hash2);
  assert.ok(hash1.startsWith('scrypt$'));
  assert.equal(await verifyPassword('StrongPass123!', hash1), true);
  assert.equal(await verifyPassword('WrongPass123!', hash1), false);
  assert.equal(await verifyPassword('StrongPass123!', 'not-a-valid-hash'), false);
});

test('signJwt and verifyJwt reject tampered, expired, and unsupported tokens', () => {
  const token = signJwt({ sub: '42', email: 'fan@example.com', role: 'fan' }, TEST_JWT_SECRET, {
    nowSeconds: 1000,
    expiresInSeconds: 60,
  });

  const claims = verifyJwt(token, TEST_JWT_SECRET, { nowSeconds: 1030 });
  assert.equal(claims.sub, '42');
  assert.equal(claims.role, 'fan');

  assert.throws(
    () => verifyJwt(token, TEST_JWT_SECRET, { nowSeconds: 1060 }),
    (error) => error.status === 401,
  );
  assert.throws(
    () => verifyJwt(`${token}tamper`, TEST_JWT_SECRET, { nowSeconds: 1010 }),
    (error) => error.status === 401,
  );

  const noneHeader = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
  const fakeBody = Buffer.from(JSON.stringify({ sub: '1', role: 'admin', exp: 9999 })).toString(
    'base64url',
  );
  assert.throws(
    () => verifyJwt(`${noneHeader}.${fakeBody}.`, TEST_JWT_SECRET, { nowSeconds: 1010 }),
    (error) => error.status === 401,
  );
});

test('signup cleans the name and refuses an invisible or abusive one', async (t) => {
  const store = createMemoryAuthAndMatchStore();
  const { baseUrl } = await startTestServer(t, { store, jwtSecret: TEST_JWT_SECRET });
  const signup = async (name) => {
    const response = await fetch(`${baseUrl}/api/auth/signup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'name@example.com', password: 'Password123!', name }),
    });
    return { status: response.status, body: await response.json() };
  };

  for (const [name, problem] of [
    ['\u200b\u3164 \u200d', 'Name is required'],
    ['you b.a.s.t.a.r.d', 'Choose another name'],
    ['x'.repeat(81), 'Name must be at most 80 characters long'],
    [`x${' '.repeat(1000)}`, 'Name must be at most 80 characters long'],
  ]) {
    const { status, body } = await signup(name);
    assert.equal(status, 400);
    assert.equal(body.details.name, problem);
  }
  // Over 80 as typed, 80 once cleaned.
  const { status, body } = await signup(`  \u202e${'x'.repeat(80)}\u200b `);
  assert.equal(status, 201);
  assert.equal(body.user.name, 'x'.repeat(80));
});

test('signup ignores client role, rejects duplicates and invalid payloads, and login verifies password', async (t) => {
  const store = createMemoryAuthAndMatchStore();
  const { baseUrl } = await startTestServer(t, { store, jwtSecret: TEST_JWT_SECRET });

  const invalidRes = await fetch(`${baseUrl}/api/auth/signup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'bad-email', password: 'short', name: '' }),
  });
  assert.equal(invalidRes.status, 400);
  const invalidBody = await invalidRes.json();
  assert.ok(invalidBody.details.email);
  assert.ok(invalidBody.details.password);
  assert.ok(invalidBody.details.name);

  const signupRes = await fetch(`${baseUrl}/api/auth/signup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email: 'Fan@Example.com',
      password: 'Password123!',
      name: 'Cricket Fan',
      role: 'admin',
    }),
  });
  assert.equal(signupRes.status, 201);
  const signupBody = await signupRes.json();
  assert.equal(typeof signupBody.token, 'string');
  assert.equal(signupBody.user.email, 'fan@example.com');
  assert.equal(signupBody.user.role, 'fan');
  assert.equal(signupBody.user.passwordHash, undefined);

  const dupRes = await fetch(`${baseUrl}/api/auth/signup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email: 'fan@example.com',
      password: 'Password123!',
      name: 'Duplicate',
    }),
  });
  assert.equal(dupRes.status, 409);

  const badLoginRes = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'fan@example.com', password: 'WrongPassword' }),
  });
  assert.equal(badLoginRes.status, 401);

  const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'FAN@example.com', password: 'Password123!' }),
  });
  assert.equal(loginRes.status, 200);
  const loginBody = await loginRes.json();
  assert.equal(typeof loginBody.token, 'string');
  assert.equal(loginBody.user.role, 'fan');
});

test('POST /api/matches/:id/simulate restricts simulator controls to admins', async (t) => {
  const store = createMemoryAuthAndMatchStore();
  const match = await store.getMatch('demo');
  store.commitNextBall = async (id, build) => {
    const { ball, nextMatch } = build(match);
    Object.assign(match, nextMatch);
    return { ball: { ...ball, seq: ++match.lastSeq }, match };
  };
  const simulator = startSimulator({ store, intervalMs: 60000 });
  t.after(() => simulator.stop());
  const { baseUrl } = await startTestServer(t, {
    store,
    jwtSecret: TEST_JWT_SECRET,
    getSimulator: (id) => id === 'demo' && simulator,
  });

  const adminHash = await hashPassword('AdminPass123!');
  await store.createUser({
    email: 'admin@example.com',
    passwordHash: adminHash,
    name: 'Admin User',
    role: 'admin',
  });

  const anonRes = await fetch(`${baseUrl}/api/matches/demo/simulate`, { method: 'POST' });
  assert.equal(anonRes.status, 401);

  const badTokenRes = await fetch(`${baseUrl}/api/matches/demo/simulate`, {
    method: 'POST',
    headers: { Authorization: 'Bearer invalid.token.here' },
  });
  assert.equal(badTokenRes.status, 401);

  const fanSignup = await fetch(`${baseUrl}/api/auth/signup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'viewer@example.com', password: 'Password123!', name: 'Viewer' }),
  });
  const { token: fanToken } = await fanSignup.json();

  const fanRes = await fetch(`${baseUrl}/api/matches/demo/simulate`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${fanToken}` },
  });
  assert.equal(fanRes.status, 403);

  const adminLogin = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'admin@example.com', password: 'AdminPass123!' }),
  });
  const { token: adminToken } = await adminLogin.json();

  const missingMatchRes = await fetch(`${baseUrl}/api/matches/missing/simulate`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  assert.equal(missingMatchRes.status, 404);

  const adminRes = await fetch(`${baseUrl}/api/matches/demo/simulate`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  assert.equal(adminRes.status, 200);
  const body = await adminRes.json();
  assert.equal(body.state, 'running');
  assert.equal(body.matchId, 'demo');
  async function control(action, expected = 200) {
    const res = await fetch(`${baseUrl}/api/matches/demo/simulate`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action }),
    });
    assert.equal(res.status, expected);
    return res.json();
  }
  await control('reset', 400);
  assert.equal((await control('pause')).state, 'paused');
  const step = await control('step');
  assert.equal(step.tick.seq, 1);
  assert.equal((await control('status')).state, 'paused');
  assert.equal((await control('resume')).state, 'running');
  await control('pause');
  assert.equal((await control('restart')).state, 'running');
  assert.equal(match.lastSeq, 1);
});

test('Phase 1.2 middleware handles CORS, logging, malformed JSON, unknown API routes, and missing JWT secret', async (t) => {
  const store = createMemoryAuthAndMatchStore();
  const { baseUrl, logs } = await startTestServer(t, {
    store,
    jwtSecret: null,
    corsOrigins: ['http://localhost:5173'],
  });

  const allowedRes = await fetch(`${baseUrl}/api/health`, {
    headers: { Origin: 'http://localhost:5173' },
  });
  assert.equal(allowedRes.status, 200);
  assert.equal(allowedRes.headers.get('access-control-allow-origin'), 'http://localhost:5173');

  const blockedPreflight = await fetch(`${baseUrl}/api/health`, {
    method: 'OPTIONS',
    headers: { Origin: 'https://evil.example' },
  });
  assert.equal(blockedPreflight.status, 403);

  const malformedJson = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{not-valid-json',
  });
  assert.equal(malformedJson.status, 400);

  const notFound = await fetch(`${baseUrl}/api/does-not-exist`);
  assert.equal(notFound.status, 404);

  const unconfiguredAuth = await fetch(`${baseUrl}/api/auth/signup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'a@b.com', password: 'Password123!', name: 'Test' }),
  });
  assert.equal(unconfiguredAuth.status, 503);

  assert.ok(logs.some((line) => line.startsWith('GET /api/health 200 ')));
});

const liveDbUrl = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;

test(
  'PostgreSQL users migration, case-insensitive uniqueness, and admin seed',
  { skip: !liveDbUrl ? 'Set TEST_DATABASE_URL or DATABASE_URL to run live Postgres test' : false },
  async () => {
    const pool = createPool(liveDbUrl);
    const fanEmail = `fan-${Date.now()}@example.com`;
    const adminEmail = `admin-${Date.now()}@example.com`;
    try {
      await runMigrations(pool);
      await seedDemoMatch(pool);

      const pgStore = createPgStore(pool);
      const fanHash = await hashPassword('FanPassword123!');
      const createdFan = await pgStore.createUser({
        email: fanEmail.toUpperCase(),
        passwordHash: fanHash,
        name: 'PG Fan',
      });
      assert.equal(createdFan.role, 'fan');
      assert.equal(createdFan.email, fanEmail);

      const found = await pgStore.findUserByEmail(fanEmail);
      assert.equal(found.id, createdFan.id);
      assert.equal(await verifyPassword('FanPassword123!', found.passwordHash), true);

      await assert.rejects(
        () =>
          pgStore.createUser({
            email: fanEmail,
            passwordHash: fanHash,
            name: 'Dup Fan',
          }),
        (error) => error.code === '23505',
      );

      const seededAdmin = await seedAdminUser(pool, {
        email: adminEmail,
        password: 'AdminPassword123!',
        name: 'PG Admin',
      });
      assert.equal(seededAdmin.role, 'admin');

      const seededAgain = await seedAdminUser(pool, {
        email: adminEmail,
        password: 'AdminPassword123!',
        name: 'PG Admin',
      });
      assert.equal(seededAgain, null);
    } finally {
      await pool.query('DELETE FROM users WHERE lower(email) = ANY($1)', [[fanEmail, adminEmail]]);
      await pool.end();
    }
  },
);
