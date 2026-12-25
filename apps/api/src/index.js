import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAi } from './ai.js';
import { createApp } from './app.js';
import { createCommentary } from './commentary-queue.js';
import { createPool, runMigrations, seedAdminUser, seedDemoMatch } from './db.js';
import { validateEnv } from './env.js';
import { createLimiter } from './limiter.js';
import { createProviders } from './providers.js';
import { createPush } from './push.js';
import { createRelay } from './relay.js';
import { createPgStore } from './store.js';
import { startSimulator } from './simulator.js';
import { attachWebSocketHub } from './ws.js';

const config = validateEnv(process.env);
for (const warning of [...config.warnings, config.ai.warning].filter(Boolean)) {
  console.warn(`Config warning: ${warning}`);
}

const staticDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../web/dist');

const pool = config.databaseUrl ? createPool(config.databaseUrl) : null;
const store = pool ? createPgStore(pool) : null;

if (pool) {
  await runMigrations(pool);
  await seedDemoMatch(pool);
  if (config.adminSeed) {
    await seedAdminUser(pool, config.adminSeed);
  }
} else {
  console.warn(
    'DATABASE_URL is not set; starting with /api/health only (no DB, auth, WS replay, or simulator).',
  );
}

const providers = createProviders(config.ai);
const ai = createAi({ providers, usage: store });
const providerList = providers.map(({ name, model }) => `${name} (${model})`).join(', ');
console.log(`AI providers: ${providerList || 'none'}`);

// Without Redis the app counts the chat limit in PostgreSQL.
const limiter =
  store && config.redisUrl
    ? createLimiter({ url: config.redisUrl, fallback: (id) => store.allowChatMessage(id) })
    : null;

// Sent only by the instance that owns the simulator, so nobody is told twice.
const push = store && config.push ? createPush({ store, keys: config.push }) : null;
console.log(
  push
    ? 'Wicket push is on'
    : 'Wicket push is off: it needs DATABASE_URL and the VAPID settings (`npm run push:keys`)',
);

let simulator = null;
const app = createApp({
  store,
  getSimulator: (id) => (simulator?.matchId === id ? simulator : null),
  // The hub and relay are created after the app.
  getHub: () => relay ?? hub,
  limiter,
  staticDir,
  jwtSecret: config.jwtSecret,
  jwtExpiresInSeconds: config.jwtExpiresInSeconds,
  corsOrigins: config.corsOrigins,
  pushPublicKey: push ? config.push.publicKey : null,
  ai,
});
const server = http.createServer(app);
const hub = store ? attachWebSocketHub(server, { store, path: '/ws' }) : null;
// Takes the simulator's events to our own fans and, through Redis, to the other instances.
const relay = store && config.redisUrl ? createRelay({ hub, url: config.redisUrl }) : null;
console.log(`Redis fan-out is ${relay ? 'on' : 'off'}`);

// Every instance runs a commentary worker; they share one queue in Redis.
const commentary =
  store && config.redisUrl && providers.length > 0
    ? createCommentary({
        store,
        ai,
        publish: (matchId, line) => (relay ?? hub).publishCommentary(matchId, line),
        publishSummary: (matchId, summary) => (relay ?? hub).publishSummary(matchId, summary),
        redisUrl: config.redisUrl,
      })
    : null;
if (!commentary) {
  console.warn(
    'AI commentary and innings summaries are off: they need DATABASE_URL, REDIS_URL and an AI provider.',
  );
}

server.listen(config.port, () => {
  console.log(`Krikbuzz API listening on port ${config.port}`);
  if (store) {
    simulator = startSimulator({
      store,
      hub: relay ?? hub,
      matchId: 'demo',
      intervalMs: config.simulatorIntervalMs,
      onTick: ({ seq, gameNumber, innings, ball, match, commitMs, actualGapMs }) => {
        // Returns at once too.
        if (ball.wicket) push?.wicketFell({ ball, match });
        // Returns at once: the ball has already been sent.
        commentary?.enqueue('demo', seq);
        // The match has moved on, so this ball ended its innings.
        if (match.currentInnings !== innings) {
          commentary?.enqueueSummary('demo', gameNumber, innings);
        }
        const gap = actualGapMs === null ? 'first' : `${actualGapMs}ms`;
        console.log(
          `demo seq=${seq} game=${gameNumber} inn=${innings} commit=${commitMs}ms gap=${gap}`,
        );
      },
    });
  }
});

async function shutdown(signal) {
  console.log(`Received ${signal}; shutting down...`);
  if (simulator) await simulator.stop().catch(console.error);
  if (push) await push.close();
  if (commentary) await commentary.close();
  if (relay) await relay.close();
  if (limiter) await limiter.close();
  if (hub) await hub.close();
  await new Promise((resolve) => server.close(resolve));
  if (pool) await pool.end();
  process.exit(0);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
