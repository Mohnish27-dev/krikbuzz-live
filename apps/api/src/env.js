import { keysMatch } from './webpush.js';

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

// Gemini's model name goes into a URL path, so only plain characters are allowed.
const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,99}$/;

function parseModel(name, raw, fallback = null) {
  const model = raw?.trim() || fallback;
  if (model && !MODEL_PATTERN.test(model)) {
    throw new Error(`Invalid ${name}: use letters, digits and . _ : / @ - only`);
  }
  return model;
}

// A key goes into a request header. fetch repeats a header it refuses in its error message,
// so a bad one is stopped here, without printing it.
function parseApiKey(name, raw) {
  const key = raw?.trim() || null;
  if (key && !/^[\x21-\x7e]+$/.test(key)) {
    throw new Error(`Invalid ${name}: must be printable characters without spaces`);
  }
  return key;
}

// Like REDIS_URL, the value may hold a secret, so no message may include it.
function parseBaseUrl(name, raw) {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid ${name}: must be a URL such as https://host/v1`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Invalid ${name}: protocol must be http:// or https://`);
  }
  // The request path is appended to it, and credentials belong in the API key.
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error(`Invalid ${name}: must not contain credentials, a query or a fragment`);
  }
  return parsed.href.replace(/\/+$/, '');
}

// A plain address at a public host name. Push services refuse angle brackets and localhost.
const PUBLIC_HOST = String.raw`(?:[a-z0-9-]+\.)+[a-z][a-z0-9-]+`;
const VAPID_SUBJECT_PATTERN = new RegExp(
  String.raw`^(?:mailto:[a-z0-9._%+-]+@${PUBLIC_HOST}|https://${PUBLIC_HOST}(?:/[^\s<>,]*)?)$`,
  'i',
);

// Wicket notifications need all three or none. The private key is a secret, so no message
// may include a value.
function parsePush(env) {
  const publicKey = env.VAPID_PUBLIC_KEY?.trim() || null;
  const privateKey = env.VAPID_PRIVATE_KEY?.trim() || null;
  const subject = env.VAPID_SUBJECT?.trim() || null;
  const given = [publicKey, privateKey, subject].filter(Boolean).length;
  if (given === 0) return null;
  if (given !== 3) {
    throw new Error('VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY and VAPID_SUBJECT must be set together');
  }
  if (!keysMatch(publicKey, privateKey)) {
    throw new Error(
      'Invalid VAPID_PUBLIC_KEY or VAPID_PRIVATE_KEY: make a pair with `npm run push:keys`',
    );
  }
  if (!VAPID_SUBJECT_PATTERN.test(subject)) {
    throw new Error('Invalid VAPID_SUBJECT: must be a mailto: address or an https:// URL');
  }
  return { publicKey, privateKey, subject };
}

function parseAi(env, hasDatabase) {
  const geminiKey = parseApiKey('GEMINI_API_KEY', env.GEMINI_API_KEY);
  const geminiModel = parseModel('GEMINI_MODEL', env.GEMINI_MODEL, 'gemini-3.1-flash-lite');
  const geminiLimit = parsePositiveInt('GEMINI_DAILY_LIMIT', env.GEMINI_DAILY_LIMIT, null);
  const url = parseBaseUrl('AI_FALLBACK_URL', env.AI_FALLBACK_URL);
  const apiKey = parseApiKey('AI_FALLBACK_API_KEY', env.AI_FALLBACK_API_KEY);
  const model = parseModel('AI_FALLBACK_MODEL', env.AI_FALLBACK_MODEL);
  const dailyLimit = parsePositiveInt('AI_FALLBACK_DAILY_LIMIT', env.AI_FALLBACK_DAILY_LIMIT, null);

  const given = [url, apiKey, model].filter(Boolean).length;
  if (given !== 0 && given !== 3) {
    throw new Error(
      'AI_FALLBACK_URL, AI_FALLBACK_API_KEY and AI_FALLBACK_MODEL must be set together',
    );
  }

  const gemini = geminiKey
    ? { apiKey: geminiKey, model: geminiModel, dailyLimit: geminiLimit }
    : null;
  const gateway = url ? { url, apiKey, model, dailyLimit } : null;
  // Kept apart from `warnings`: the site is complete without AI, only these features are off.
  const warning =
    hasDatabase && !gemini && !gateway
      ? 'No AI provider is configured (GEMINI_API_KEY or AI_FALLBACK_URL); AI features are unavailable.'
      : null;
  return { gemini, gateway, warning };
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
    ai: parseAi(env, Boolean(databaseUrl)),
    push: parsePush(env),
    jwtSecret: rawJwtSecret,
    jwtExpiresInSeconds,
    adminSeed:
      adminEmail && adminPassword
        ? { email: adminEmail, password: adminPassword, name: adminName }
        : null,
    warnings,
  };
}
