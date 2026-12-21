import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import {
  createAuthMiddleware,
  hashPassword,
  requireRole,
  signJwt,
  verifyPassword,
} from './auth.js';
import {
  HttpError,
  createCorsMiddleware,
  createErrorHandler,
  createRequestLogger,
  parseNonNegativeIntQuery,
  validateLoginInput,
  validateSignupInput,
} from './http.js';

export function createApp({
  store = null,
  staticDir = null,
  jwtSecret = null,
  jwtExpiresInSeconds = 60 * 60 * 24 * 7,
  corsOrigins = [],
  logger = console,
} = {}) {
  const application = express();
  const requireAuth = createAuthMiddleware(jwtSecret);

  application.use(createRequestLogger(logger));
  application.use(createCorsMiddleware(corsOrigins));
  application.use(express.json({ limit: '64kb' }));

  function requireStore() {
    if (!store) {
      throw new HttpError(503, 'Database is not configured');
    }
  }

  function requireJwtSecret() {
    if (!jwtSecret) {
      throw new HttpError(503, 'Authentication is not configured');
    }
  }

  function issueAuthResponse(user) {
    const token = signJwt(
      {
        sub: String(user.id),
        email: user.email,
        name: user.name,
        role: user.role,
      },
      jwtSecret,
      { expiresInSeconds: jwtExpiresInSeconds },
    );
    return { token, user };
  }

  application.get('/api/health', (request, response) => {
    response.json({ status: 'ok' });
  });

  application.post('/api/auth/signup', async (request, response) => {
    requireStore();
    requireJwtSecret();
    const { email, password, name } = validateSignupInput(request.body);
    const existing = await store.findUserByEmail(email);
    if (existing) {
      throw new HttpError(409, 'An account with this email already exists');
    }

    const passwordHash = await hashPassword(password);
    // Always assign the 'fan' role regardless of any role sent by the client.
    const user = await store.createUser({ email, passwordHash, name, role: 'fan' });
    response.status(201).json(issueAuthResponse(user));
  });

  application.post('/api/auth/login', async (request, response) => {
    requireStore();
    requireJwtSecret();
    const { email, password } = validateLoginInput(request.body);
    const account = await store.findUserByEmail(email);
    if (!account) {
      throw new HttpError(401, 'Invalid email or password');
    }
    const valid = await verifyPassword(password, account.passwordHash);
    if (!valid) {
      throw new HttpError(401, 'Invalid email or password');
    }

    const user = {
      id: String(account.id),
      email: account.email,
      name: account.name,
      role: account.role,
      createdAt: account.createdAt,
    };
    response.json(issueAuthResponse(user));
  });

  application.get('/api/matches', async (request, response) => {
    requireStore();
    const matches = await store.listMatches();
    response.json({ matches });
  });

  application.get('/api/matches/:id', async (request, response) => {
    requireStore();
    const match = await store.getMatch(request.params.id);
    if (!match) {
      throw new HttpError(404, 'Match not found');
    }
    response.json({ match });
  });

  application.get('/api/matches/:id/balls', async (request, response) => {
    requireStore();
    const since = parseNonNegativeIntQuery(request.query.since, 'since');
    const result = await store.getBallsSince(request.params.id, since);
    if (!result) {
      throw new HttpError(404, 'Match not found');
    }
    response.json({ balls: result.balls });
  });

  application.post(
    '/api/matches/:id/simulate',
    requireAuth,
    requireRole('admin'),
    async (request, response) => {
      requireStore();
      const match = await store.getMatch(request.params.id);
      if (!match) {
        throw new HttpError(404, 'Match not found');
      }
      response.status(202).json({
        status: 'authorized',
        matchId: match.id,
        requestedBy: request.user.id,
        message: 'Simulation endpoint is protected for admins; trigger action will be wired next.',
      });
    },
  );

  if (staticDir && fs.existsSync(staticDir)) {
    const indexHtml = path.join(staticDir, 'index.html');
    application.use(express.static(staticDir));
    // Express 5 catch-all syntax for SPA fallback (skip API and WebSocket paths).
    application.get('/{*splat}', (request, response, next) => {
      if (request.path.startsWith('/api/') || request.path === '/ws') {
        next();
        return;
      }
      if (fs.existsSync(indexHtml)) {
        response.sendFile(indexHtml);
        return;
      }
      next();
    });
  }

  application.use('/api/{*splat}', (request, response, next) => {
    next(new HttpError(404, `Route not found: ${request.method} ${request.originalUrl}`));
  });

  application.use(createErrorHandler(logger));

  return application;
}

export const app = createApp({ logger: null });
