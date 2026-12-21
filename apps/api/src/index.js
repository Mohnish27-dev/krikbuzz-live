import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from './app.js';
import { createPool, runMigrations, seedDemoMatch } from './db.js';
import { createPgStore } from './store.js';
import { startSimulator } from './simulator.js';
import { attachWebSocketHub } from './ws.js';

const port = Number(process.env.PORT ?? 3000);
const databaseUrl = process.env.DATABASE_URL;
const staticDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../web/dist',
);

const pool = databaseUrl ? createPool(databaseUrl) : null;
const store = pool ? createPgStore(pool) : null;

if (pool) {
  await runMigrations(pool);
  await seedDemoMatch(pool);
} else {
  console.warn('DATABASE_URL is not set; starting with /api/health only (no DB, WS replay, or simulator).');
}

const app = createApp({ store, staticDir });
const server = http.createServer(app);
const hub = store ? attachWebSocketHub(server, { store, path: '/ws' }) : null;

let simulator = null;

server.listen(port, () => {
  console.log(`Krikbuzz API listening on port ${port}`);
  if (store) {
    simulator = startSimulator({
      store,
      hub,
      matchId: 'demo',
      intervalMs: Number(process.env.SIMULATOR_INTERVAL_MS ?? 2500),
      onTick: ({ seq, gameNumber, innings, commitMs, actualGapMs }) => {
        const gap = actualGapMs === null ? 'first' : `${actualGapMs}ms`;
        console.log(`demo seq=${seq} game=${gameNumber} inn=${innings} commit=${commitMs}ms gap=${gap}`);
      },
    });
  }
});

async function shutdown(signal) {
  console.log(`Received ${signal}; shutting down...`);
  if (simulator) await simulator.stop();
  if (hub) await hub.close();
  await new Promise((resolve) => server.close(resolve));
  if (pool) await pool.end();
  process.exit(0);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
