// Starts src/index.js as a real process, the way production does, with a database of its own
// and only fake AI providers. Uses TEST_DATABASE_URL and TEST_REDIS_URL, never the owner's.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { createClient } from 'redis';
import { WebSocket } from 'ws';
import { createPool } from '../src/db.js';
import { until } from './support.js';

const databaseUrl = process.env.TEST_DATABASE_URL;
// Only database 15 is used, because it is emptied before every eval.
export const redisUrl = process.env.TEST_REDIS_URL
  ? new URL('/15', process.env.TEST_REDIS_URL).href
  : null;
export const options = {
  skip: databaseUrl && redisUrl ? false : 'Set TEST_DATABASE_URL and TEST_REDIS_URL',
  timeout: 60_000,
};
const entry = fileURLToPath(new URL('../src/index.js', import.meta.url));

async function freePort() {
  const server = net.createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

export async function withRedis(use) {
  const client = createClient({ url: redisUrl });
  client.on('error', () => {});
  await client.connect();
  try {
    return await use(client);
  } finally {
    await client.close();
  }
}

let counter = 0;

// aiUrl is the fake gateway. Without it no provider is configured.
export async function createWorld(t, { aiUrl = null, intervalMs = 3_600_000 } = {}) {
  const name = `eval_${process.pid}_${(counter += 1)}`;
  const admin = createPool(databaseUrl);
  const url = new URL(databaseUrl);
  url.pathname = `/${name}`;
  const servers = [];
  const sockets = [];
  let pool;
  t.after(async () => {
    for (const socket of sockets) socket.terminate();
    await Promise.all(servers.map((server) => server.kill()));
    await pool?.end();
    await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await admin.end();
  });
  // User ids and ball numbers start again in every new database, so what Redis holds about
  // them must not outlive it.
  await withRedis((client) => client.flushDb());
  await admin.query(`CREATE DATABASE ${name}`);
  pool = createPool(url.href);

  async function start({ redis = redisUrl, ai = aiUrl, env = {} } = {}) {
    const port = await freePort();
    // Not the whole environment: the owner's settings must never reach a server here.
    const { PATH, Path, SystemRoot } = process.env;
    const child = spawn(process.execPath, [entry], {
      env: {
        ...(PATH && { PATH }),
        ...(Path && { Path }),
        ...(SystemRoot && { SystemRoot }),
        NODE_ENV: 'test',
        PORT: String(port),
        DATABASE_URL: url.href,
        JWT_SECRET: 'evals-only-secret',
        SIMULATOR_INTERVAL_MS: String(intervalMs),
        ADMIN_EMAIL: 'admin@example.test',
        ADMIN_PASSWORD: 'password',
        ...(redis && { REDIS_URL: redis }),
        ...(ai && {
          AI_FALLBACK_URL: ai,
          AI_FALLBACK_API_KEY: 'gateway-key-0123456789',
          AI_FALLBACK_MODEL: 'fake',
        }),
        ...env,
      },
    });
    const origin = `127.0.0.1:${port}`;
    const server = {
      origin,
      log: '',
      async kill() {
        if (child.exitCode !== null || child.signalCode !== null) return;
        const exited = once(child, 'exit');
        child.kill('SIGKILL');
        await exited;
      },
      async watch(matchId = 'demo', since = 0) {
        const socket = new WebSocket(
          `ws://${origin}/ws?matchId=${encodeURIComponent(matchId)}&since=${since}`,
        );
        const messages = [];
        socket.on('error', () => {});
        socket.on('message', (data) => messages.push(JSON.parse(data)));
        sockets.push(socket);
        await until(() => messages.length > 0, 'the snapshot');
        return { messages, of: (type) => messages.filter((message) => message.type === type) };
      },
      async call(path, { token, body } = {}) {
        const response = await fetch(`http://${origin}/api/${path}`, {
          method: body === undefined ? 'GET' : 'POST',
          headers: {
            ...(body !== undefined && { 'Content-Type': 'application/json' }),
            ...(token && { Authorization: `Bearer ${token}` }),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        return {
          status: response.status,
          headers: response.headers,
          body: await response.json(),
        };
      },
      async signUp(fan) {
        const email = `${fan.toLowerCase()}-${(counter += 1)}@example.test`;
        const { body } = await server.call('auth/signup', {
          body: { email, password: 'password', name: fan },
        });
        return { ...body.user, token: body.token };
      },
      async bowl(times = 1) {
        const login = { email: 'admin@example.test', password: 'password' };
        const { token } = (await server.call('auth/login', { body: login })).body;
        const balls = [];
        for (let i = 0; i < times; i += 1) {
          const body = { action: 'step' };
          const answer = await server.call('matches/demo/simulate', { token, body });
          assert.equal(answer.status, 200, JSON.stringify(answer.body));
          balls.push(answer.body.tick.ball);
        }
        return balls;
      },
    };
    for (const stream of [child.stdout, child.stderr]) {
      stream.on('data', (chunk) => (server.log += chunk));
    }
    servers.push(server);
    await until(() => /listening on port/.test(server.log) || child.exitCode !== null, 'start');
    assert.equal(child.exitCode, null, server.log);
    return server;
  }

  return { pool, start };
}
