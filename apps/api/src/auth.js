import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { HttpError } from './http.js';

const scryptAsync = promisify(crypto.scrypt);
const SCRYPT_KEY_LENGTH = 64;
const HASH_PREFIX = 'scrypt';
const DEFAULT_EXPIRES_IN_SECONDS = 60 * 60 * 24 * 7;

export async function hashPassword(password) {
  if (typeof password !== 'string' || password.length === 0) {
    throw new TypeError('Password must be a non-empty string');
  }
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = await scryptAsync(password, salt, SCRYPT_KEY_LENGTH);
  return `${HASH_PREFIX}$${salt}$${derived.toString('hex')}`;
}

export async function verifyPassword(password, storedHash) {
  if (typeof password !== 'string' || typeof storedHash !== 'string') {
    return false;
  }
  const parts = storedHash.split('$');
  if (parts.length !== 3 || parts[0] !== HASH_PREFIX) {
    return false;
  }
  const [, salt, expectedHex] = parts;
  if (!salt || !expectedHex || !/^[0-9a-f]+$/i.test(expectedHex)) {
    return false;
  }
  const expected = Buffer.from(expectedHex, 'hex');
  const derived = await scryptAsync(password, salt, expected.length);
  if (derived.length !== expected.length) {
    return false;
  }
  return crypto.timingSafeEqual(derived, expected);
}

function encodeBase64Url(input) {
  return Buffer.from(input)
    .toString('base64')
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '');
}

function decodeBase64Url(input) {
  if (typeof input !== 'string' || !/^[A-Za-z0-9_-]+$/.test(input)) {
    throw new HttpError(401, 'Invalid authentication token');
  }
  const padded = input + '='.repeat((4 - (input.length % 4)) % 4);
  return Buffer.from(padded.replaceAll('-', '+').replaceAll('_', '/'), 'base64');
}

function signSegment(data, secret) {
  return encodeBase64Url(crypto.createHmac('sha256', secret).update(data).digest());
}

export function signJwt(
  payload,
  secret,
  {
    expiresInSeconds = DEFAULT_EXPIRES_IN_SECONDS,
    nowSeconds = Math.floor(Date.now() / 1000),
  } = {},
) {
  if (!secret || typeof secret !== 'string') {
    throw new HttpError(503, 'Authentication is not configured');
  }
  const header = encodeBase64Url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const claims = {
    ...payload,
    iat: nowSeconds,
    exp: nowSeconds + expiresInSeconds,
  };
  const body = encodeBase64Url(JSON.stringify(claims));
  const signingInput = `${header}.${body}`;
  const signature = signSegment(signingInput, secret);
  return `${signingInput}.${signature}`;
}

export function verifyJwt(token, secret, { nowSeconds = Math.floor(Date.now() / 1000) } = {}) {
  if (!secret || typeof secret !== 'string') {
    throw new HttpError(503, 'Authentication is not configured');
  }
  if (typeof token !== 'string') {
    throw new HttpError(401, 'Invalid authentication token');
  }
  const segments = token.split('.');
  if (segments.length !== 3) {
    throw new HttpError(401, 'Invalid authentication token');
  }
  const [headerSeg, bodySeg, signatureSeg] = segments;

  let header;
  try {
    header = JSON.parse(decodeBase64Url(headerSeg).toString('utf8'));
  } catch {
    throw new HttpError(401, 'Invalid authentication token');
  }
  if (!header || header.alg !== 'HS256' || (header.typ && header.typ !== 'JWT')) {
    throw new HttpError(401, 'Unsupported token algorithm');
  }

  const expectedSig = signSegment(`${headerSeg}.${bodySeg}`, secret);
  const actualBuf = Buffer.from(signatureSeg, 'utf8');
  const expectedBuf = Buffer.from(expectedSig, 'utf8');
  if (actualBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(actualBuf, expectedBuf)) {
    throw new HttpError(401, 'Invalid authentication token');
  }

  let claims;
  try {
    claims = JSON.parse(decodeBase64Url(bodySeg).toString('utf8'));
  } catch {
    throw new HttpError(401, 'Invalid authentication token');
  }

  if (!claims || typeof claims !== 'object' || typeof claims.exp !== 'number') {
    throw new HttpError(401, 'Invalid authentication token');
  }
  if (nowSeconds >= claims.exp) {
    throw new HttpError(401, 'Authentication token has expired');
  }

  return claims;
}

export function extractBearerToken(authorizationHeader) {
  if (typeof authorizationHeader !== 'string') return null;
  const match = authorizationHeader.match(/^Bearer\s+(\S+)$/i);
  return match ? match[1] : null;
}

export function createAuthMiddleware(jwtSecret) {
  return (request, response, next) => {
    if (!jwtSecret) {
      next(new HttpError(503, 'Authentication is not configured'));
      return;
    }
    const token = extractBearerToken(request.headers.authorization);
    if (!token) {
      next(new HttpError(401, 'Authentication required'));
      return;
    }
    try {
      const claims = verifyJwt(token, jwtSecret);
      if (claims.sub === undefined || (claims.role !== 'fan' && claims.role !== 'admin')) {
        next(new HttpError(401, 'Invalid authentication token'));
        return;
      }
      request.user = {
        id: claims.sub,
        email: claims.email,
        name: claims.name,
        role: claims.role,
      };
      next();
    } catch (error) {
      next(error);
    }
  };
}

// For a public route that adds the caller's own data: no header is fine, a bad one is not.
export function allowAnonymous(requireAuth) {
  return (request, response, next) => {
    if (request.headers.authorization === undefined) next();
    else requireAuth(request, response, next);
  };
}

export function requireRole(...allowedRoles) {
  return (request, response, next) => {
    if (!request.user) {
      next(new HttpError(401, 'Authentication required'));
      return;
    }
    if (!allowedRoles.includes(request.user.role)) {
      next(new HttpError(403, 'Forbidden: insufficient permissions'));
      return;
    }
    next();
  };
}
