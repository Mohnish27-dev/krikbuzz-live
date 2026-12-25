import { STATUS_CODES } from 'node:http';
import { cleanText, hasBannedWord } from './chat.js';
import { BUCKETS } from './predictions.js';
import { endpointAllowed, isAuthSecret, isPublicKey } from './webpush.js';

export class HttpError extends Error {
  constructor(status, message, details = undefined) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.details = details;
  }
}

export function createRequestLogger(logger = console) {
  return (request, response, next) => {
    if (!logger?.log) {
      next();
      return;
    }
    const startedAt = Date.now();
    response.on('finish', () => {
      const durationMs = Date.now() - startedAt;
      logger.log(
        `${request.method} ${request.originalUrl || request.url} ${response.statusCode} ${durationMs}ms`,
      );
    });
    next();
  };
}

export function createCorsMiddleware(allowedOrigins = []) {
  const allowAll = allowedOrigins.includes('*');
  const originSet = new Set(allowedOrigins.filter((origin) => origin !== '*'));

  return (request, response, next) => {
    const requestOrigin = request.headers.origin;
    if (requestOrigin && (allowAll || originSet.has(requestOrigin))) {
      response.setHeader('Access-Control-Allow-Origin', allowAll ? '*' : requestOrigin);
      if (!allowAll) {
        response.setHeader('Vary', 'Origin');
      }
      response.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
      response.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization');
    }

    if (request.method === 'OPTIONS') {
      if (requestOrigin && !allowAll && !originSet.has(requestOrigin)) {
        response.status(403).json({ error: 'Origin not allowed by CORS' });
        return;
      }
      response.status(204).end();
      return;
    }

    next();
  };
}

export function createErrorHandler(logger = console) {
  return (error, request, response, next) => {
    if (response.headersSent) {
      next(error);
      return;
    }

    if (error instanceof HttpError) {
      const body = { error: error.message };
      if (error.details !== undefined) {
        body.details = error.details;
      }
      response.status(error.status).json(body);
      return;
    }

    if (error?.type === 'entity.parse.failed') {
      response.status(400).json({ error: 'Malformed JSON request body' });
      return;
    }

    if (error?.type === 'entity.too.large') {
      response.status(413).json({ error: 'Request body is too large' });
      return;
    }

    if (error?.code === '23505') {
      response.status(409).json({ error: 'Resource already exists' });
      return;
    }

    // Express and its parsers mark a bad request with a 4xx status. Their message can
    // repeat request data, so answer with the standard name of the status instead.
    if (Number.isInteger(error?.status) && error.status >= 400 && error.status < 500) {
      response.status(error.status).json({ error: STATUS_CODES[error.status] ?? 'Bad Request' });
      return;
    }

    logger?.error?.('Unhandled API error:', error);
    response.status(500).json({ error: 'Internal server error' });
  };
}

export function parseNonNegativeIntQuery(raw, name) {
  if (raw === undefined || raw === '') return 0;
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) {
    throw new HttpError(400, `Query parameter "${name}" must be a non-negative integer`);
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed)) {
    throw new HttpError(400, `Query parameter "${name}" must be a non-negative integer`);
  }
  return parsed;
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
// Joiners and other invisible characters alone would show as nothing.
const VISIBLE = /[\p{L}\p{N}\p{P}\p{S}]/u;
// Longer input is not cleaned, so that nobody makes us work through a huge string.
const MAX_RAW_TEXT_LENGTH = 1000;

export function validateSignupInput(body) {
  const details = {};
  const source = body && typeof body === 'object' && !Array.isArray(body) ? body : {};

  const email = typeof source.email === 'string' ? source.email.trim().toLowerCase() : '';
  const password = typeof source.password === 'string' ? source.password : '';
  // Shown beside every chat message and on the leaderboard, so cleaned like a message.
  const rawName = typeof source.name === 'string' ? source.name : '';
  const name = rawName.length <= MAX_RAW_TEXT_LENGTH ? cleanText(rawName) : rawName;

  if (!email || !EMAIL_PATTERN.test(email)) {
    details.email = 'A valid email address is required';
  }
  if (password.length < 8) {
    details.password = 'Password must be at least 8 characters long';
  } else if (password.length > 128) {
    details.password = 'Password must be at most 128 characters long';
  }
  if (!VISIBLE.test(name)) {
    details.name = 'Name is required';
  } else if (name.length > 80) {
    details.name = 'Name must be at most 80 characters long';
  } else if (hasBannedWord(name)) {
    details.name = 'Choose another name';
  }

  if (Object.keys(details).length > 0) {
    throw new HttpError(400, 'Invalid signup payload', details);
  }

  // Intentionally ignore any client-supplied role; signup always creates a fan.
  return { email, password, name };
}

export function validatePredictionInput(body, oversPerInnings) {
  const details = {};
  const source = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  const { innings, over, bucket } = source;

  if (innings !== 1 && innings !== 2) {
    details.innings = 'Innings must be 1 or 2';
  }
  if (!Number.isInteger(over) || over < 1 || over > oversPerInnings) {
    details.over = `Over must be a whole number from 1 to ${oversPerInnings}`;
  }
  if (!BUCKETS.includes(bucket)) {
    details.bucket = `Bucket must be one of ${BUCKETS.join(', ')}`;
  }

  if (Object.keys(details).length > 0) {
    throw new HttpError(400, 'Invalid prediction payload', details);
  }

  // The game number is the server's, so any sent by the client is dropped here.
  return { innings, over, bucket };
}

const MAX_CHAT_CHARS = 240;
const MAX_QUESTION_CHARS = 300;

// Returns the cleaned text a user typed, or '' when there is nothing usable in it.
function readTypedText(raw) {
  const text = typeof raw === 'string' && raw.length <= MAX_RAW_TEXT_LENGTH ? cleanText(raw) : '';
  return VISIBLE.test(text) ? text : '';
}

// Code points, as PostgreSQL counts them: an emoji is not two characters.
const tooLong = (text, max) => [...text].length > max;

export function validateChatInput(body) {
  const text = readTypedText(body?.text);
  if (!text || tooLong(text, MAX_CHAT_CHARS)) {
    throw new HttpError(400, `A message must be 1 to ${MAX_CHAT_CHARS} characters long`);
  }
  return { text };
}

export function validateAskInput(body) {
  const question = readTypedText(body?.question);
  if (!question || tooLong(question, MAX_QUESTION_CHARS)) {
    throw new HttpError(400, `A question must be 1 to ${MAX_QUESTION_CHARS} characters long`);
  }
  return { question };
}

const PUSH_INTERVALS = [0, 5, 15];
const BAD_ENDPOINT = "This browser's push service is not supported";

export function validatePushEndpoint(body, hosts) {
  const endpoint = body?.endpoint;
  if (!endpointAllowed(endpoint, hosts)) {
    throw new HttpError(400, 'Invalid notification request', { endpoint: BAD_ENDPOINT });
  }
  return { endpoint };
}

// `match` gives the two team names a fan may choose from; null means every wicket.
export function validatePushInput(body, match, hosts) {
  const details = {};
  const { endpoint, keys } = body?.subscription ?? {};
  const { team, everyMinutes } = body ?? {};
  const teams = [match.teamBatting, match.teamBowling];

  if (!endpointAllowed(endpoint, hosts)) {
    details.endpoint = BAD_ENDPOINT;
  }
  if (!isPublicKey(keys?.p256dh) || !isAuthSecret(keys?.auth)) {
    details.keys = 'The subscription keys are not valid';
  }
  if (team !== null && !teams.includes(team)) {
    details.team = `Choose all wickets, ${teams.join(' or ')}`;
  }
  if (!PUSH_INTERVALS.includes(everyMinutes)) {
    details.everyMinutes = 'Choose every wicket, or at most one every 5 or 15 minutes';
  }

  if (Object.keys(details).length > 0) {
    throw new HttpError(400, 'Invalid notification settings', details);
  }

  return { endpoint, p256dh: keys.p256dh, auth: keys.auth, team, everyMinutes };
}

export function validateLoginInput(body) {
  const details = {};
  const source = body && typeof body === 'object' && !Array.isArray(body) ? body : {};

  const email = typeof source.email === 'string' ? source.email.trim().toLowerCase() : '';
  const password = typeof source.password === 'string' ? source.password : '';

  if (!email || !EMAIL_PATTERN.test(email)) {
    details.email = 'A valid email address is required';
  }
  if (!password) {
    details.password = 'Password is required';
  }

  if (Object.keys(details).length > 0) {
    throw new HttpError(400, 'Invalid login payload', details);
  }

  return { email, password };
}
