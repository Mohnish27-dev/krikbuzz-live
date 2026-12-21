import { createPool, runMigrations, seedDemoMatch } from './db.js';

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error('DATABASE_URL is required to run migrations.');
  process.exit(1);
}

const pool = createPool(databaseUrl);
try {
  await runMigrations(pool);
  await seedDemoMatch(pool);
  console.log('Migrations applied and demo match seeded.');
} finally {
  await pool.end();
}
