function parsePort(raw, fallback = 3000) {
  if (raw === undefined || raw === '') return fallback;
  if (!/^\d+$/.test(String(raw))) {
    throw new Error(`Invalid PORT "${raw}": must be an integer between 1 and 65535`);
  }
  const port = Number(raw);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid PORT "${raw}": must be an integer between 1 and 65535`);
  }
  return port;
}

function parsePositiveInt(name, raw, fallback) {
  if (raw === undefined || raw === '') return fallback;
  if (!/^\d+$/.test(String(raw))) {
    throw new Error(`Invalid ${name} "${raw}": must be a positive integer`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`Invalid ${name} "${raw}": must be a positive integer`);
  }
  return value;
}

function parseCorsOrigins(raw) {
  if (raw === undefined || String(raw).trim() === '') return [];
  return String(raw)
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);
}

function parseDatabaseUrl(raw) {
  if (raw === undefined || String(raw).trim() === '') return null;
  const trimmed = String(raw).trim();
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Invalid DATABASE_URL: must be a valid PostgreSQL connection URL');
  }
  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
    throw new Error('Invalid DATABASE_URL: protocol must be postgres:// or postgresql://');
  }
  return trimmed;
}

// The URL can hold a password, so no message may include it.
function parseRedisUrl(raw) {
  if (raw === undefined || String(raw).trim() === '') return null;
  const trimmed = String(raw).trim();
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Invalid REDIS_URL: must be a valid Redis connection URL');
  }
  if (parsed.protocol !== 'redis:' && parsed.protocol !== 'rediss:') {
    throw new Error('Invalid REDIS_URL: protocol must be redis:// or rediss://');
  }
  // The same two things the library refuses, caught here so the message names the setting.
  if (parsed.pathname.length > 1 && Number.isNaN(Number(parsed.pathname.slice(1)))) {
    throw new Error('Invalid REDIS_URL: the path must be a database number');
  }
  try {
    decodeURIComponent(parsed.username);
    decodeURIComponent(parsed.password);
  } catch {
    throw new Error('Invalid REDIS_URL: bad percent-encoding in the user name or password');
  }
  return trimmed;
}

export function validateEnv(env = process.env) {
  const nodeEnv = env.NODE_ENV ?? 'development';
  const port = parsePort(env.PORT, 3000);
  const databaseUrl = parseDatabaseUrl(env.DATABASE_URL);
  const redisUrl = parseRedisUrl(env.REDIS_URL);
  const simulatorIntervalMs = parsePositiveInt(
    'SIMULATOR_INTERVAL_MS',
    env.SIMULATOR_INTERVAL_MS,
    2500,
  );
  const corsOrigins = parseCorsOrigins(env.CORS_ORIGIN);

  const rawJwtSecret = env.JWT_SECRET?.trim() || null;
  const warnings = [];

  if (nodeEnv === 'production' && databaseUrl && !rawJwtSecret) {
    throw new Error('JWT_SECRET is required in production when DATABASE_URL is configured');
  }
  if (rawJwtSecret && rawJwtSecret.length < 16) {
    throw new Error('Invalid JWT_SECRET: must be at least 16 characters long');
  }
  if (nodeEnv === 'production' && rawJwtSecret && rawJwtSecret.length < 32) {
    warnings.push('JWT_SECRET should be at least 32 characters long in production.');
  }
  if (!rawJwtSecret && databaseUrl && nodeEnv !== 'production') {
    warnings.push(
      'JWT_SECRET is not set; auth endpoints will return 503 until JWT_SECRET is configured.',
    );
  }

  const jwtExpiresInSeconds = parsePositiveInt(
    'JWT_EXPIRES_IN_SECONDS',
    env.JWT_EXPIRES_IN_SECONDS,
    60 * 60 * 24 * 7,
  );

  const adminEmail = env.ADMIN_EMAIL?.trim().toLowerCase() || null;
  const adminPassword = env.ADMIN_PASSWORD || null;
  const adminName = env.ADMIN_NAME?.trim() || 'Admin';

  if ((adminEmail && !adminPassword) || (!adminEmail && adminPassword)) {
    throw new Error('ADMIN_EMAIL and ADMIN_PASSWORD must both be set when seeding an admin user');
  }

  return {
    nodeEnv,
    port,
    databaseUrl,
    redisUrl,
    simulatorIntervalMs,
    corsOrigins,
    jwtSecret: rawJwtSecret,
    jwtExpiresInSeconds,
    adminSeed:
      adminEmail && adminPassword
        ? { email: adminEmail, password: adminPassword, name: adminName }
        : null,
    warnings,
  };
}
