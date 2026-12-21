import { createPool, runMigrations, seedAdminUser, seedDemoMatch } from './db.js';
import { validateEnv } from './env.js';

const config = validateEnv(process.env);
if (!config.databaseUrl) {
  console.error('DATABASE_URL is required to run migrations.');
  process.exit(1);
}

const pool = createPool(config.databaseUrl);
try {
  await runMigrations(pool);
  await seedDemoMatch(pool);
  if (config.adminSeed) {
    const createdAdmin = await seedAdminUser(pool, config.adminSeed);
    console.log(
      createdAdmin
        ? `Admin user seeded: ${createdAdmin.email}`
        : `Admin user already exists: ${config.adminSeed.email}`,
    );
  }
  console.log('Migrations applied and demo match seeded.');
} finally {
  await pool.end();
}
