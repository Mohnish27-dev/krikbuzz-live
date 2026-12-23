import { STATUS_CODES } from 'node:http';
import { BUCKETS } from './predictions.js';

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

export function validateSignupInput(body) {
  const details = {};
  const source = body && typeof body === 'object' && !Array.isArray(body) ? body : {};

  const email = typeof source.email === 'string' ? source.email.trim().toLowerCase() : '';
  const password = typeof source.password === 'string' ? source.password : '';
  const name = typeof source.name === 'string' ? source.name.trim() : '';

  if (!email || !EMAIL_PATTERN.test(email)) {
    details.email = 'A valid email address is required';
  }
  if (password.length < 8) {
    details.password = 'Password must be at least 8 characters long';
  } else if (password.length > 128) {
    details.password = 'Password must be at most 128 characters long';
  }
  if (!name) {
    details.name = 'Name is required';
  } else if (name.length > 80) {
    details.name = 'Name must be at most 80 characters long';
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
