import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import { answerFrom, classify, createAskLimiter, knownIntent, rosterPlayers } from './ask.js';
import { createModerator } from './chat.js';
import { estimateCostUsd } from './providers.js';
import { matchScorecard, matchSummary } from './scorecard.js';
import { SimulatorConflict } from './simulator.js';
import { PUSH_HOSTS } from './webpush.js';
import {
  allowAnonymous,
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
  validateAskInput,
  validateChatInput,
  validateLoginInput,
  validatePredictionInput,
  validatePushEndpoint,
  validatePushInput,
  validateSignupInput,
} from './http.js';

const PREDICTION_CONFLICTS = {
  duplicate: 'You have already predicted this over',
  started: 'This over has already started or finished',
  'not-open': 'This over is not open for predictions yet',
  closed: 'Predictions are closed until the next game starts',
};

export function createApp({
  store = null,
  getSimulator = () => null,
  getHub = () => null,
  limiter = null,
  staticDir = null,
  ai = null,
  jwtSecret = null,
  jwtExpiresInSeconds = 60 * 60 * 24 * 7,
  corsOrigins = [],
  pushPublicKey = null,
  // Only tests pass their own list; it cannot be set from the environment.
  pushHosts = PUSH_HOSTS,
  logger = console,
} = {}) {
  const application = express();
  // Caddy runs on the same machine, so only its forwarded address is believed.
  application.set('trust proxy', 'loopback');
  const requireAuth = createAuthMiddleware(jwtSecret);
  const optionalAuth = allowAnonymous(requireAuth);
  const isAbusive = createModerator(ai);
  const chatLimiter = limiter ?? { allow: (userId) => store.allowChatMessage(userId) };
  const askLimiter = createAskLimiter();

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

  async function pushMatch(matchId) {
    requireStore();
    if (!pushPublicKey) {
      throw new HttpError(503, 'Wicket alerts are not available on this server');
    }
    const match = await store.getMatch(matchId);
    if (!match) throw new HttpError(404, 'Match not found');
    return match;
  }

  const accountGone = () => new HttpError(401, 'This account no longer exists');

  // Counted before moderation, so that abuse cannot spend the AI quota.
  async function takeChatTurn(userId, response) {
    const { allowed, retryAfterMs, gone } = await chatLimiter.allow(userId);
    if (gone) throw accountGone();
    if (allowed) return;
    response.set('Retry-After', String(Math.max(1, Math.ceil(retryAfterMs / 1000))));
    throw new HttpError(429, 'You are sending messages too fast. Try again in a few seconds.');
  }

  // A known phrasing needs no AI, so only the other questions are counted and limited.
  async function chooseIntent(question, match, request, response) {
    const known = knownIntent(question);
    if (known) return { intent: known };
    const retryAfterMs = ai ? askLimiter.take(request.ip) : 0;
    if (retryAfterMs > 0) {
      response.set('Retry-After', String(Math.ceil(retryAfterMs / 1000)));
      throw new HttpError(429, 'You are asking too fast. Try again in a minute.');
    }
    return classify(ai, question, rosterPlayers(match));
  }

  // The message is already stored, so a failure here must not fail the request.
  function broadcastChat(matchId, message) {
    try {
      getHub()?.publishChat(matchId, message);
    } catch (error) {
      logger?.error?.('Could not broadcast a chat message:', error.message);
    }
  }

  // Runs for every route with :id. PostgreSQL text cannot hold a NUL byte, so no match has one.
  application.param('id', (request, response, next, id) => {
    next(id.includes('\0') ? new HttpError(404, 'Match not found') : undefined);
  });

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
    response.json({ matches: matches.map(matchSummary) });
  });

  application.get('/api/matches/:id', async (request, response) => {
    requireStore();
    const match = await store.getMatch(request.params.id);
    if (!match) {
      throw new HttpError(404, 'Match not found');
    }
    response.json({ match: matchSummary(match) });
  });

  application.get('/api/matches/:id/scorecard', async (request, response) => {
    requireStore();
    const snapshot = await store.getScorecardSnapshot(request.params.id);
    if (!snapshot) throw new HttpError(404, 'Match not found');
    response.json({ scorecard: matchScorecard(snapshot) });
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

  application.get('/api/matches/:id/commentary', async (request, response) => {
    requireStore();
    const since = parseNonNegativeIntQuery(request.query.since, 'since');
    const match = await store.getMatch(request.params.id);
    if (!match) throw new HttpError(404, 'Match not found');
    const commentary = await store.listCommentary(match.id, since);
    response.set('Cache-Control', 'no-store').json({ commentary });
  });

  application.get('/api/matches/:id/summaries', async (request, response) => {
    requireStore();
    const match = await store.getMatch(request.params.id);
    if (!match) throw new HttpError(404, 'Match not found');
    const summaries = await store.listSummaries(match.id);
    response.set('Cache-Control', 'no-store').json({ summaries });
  });

  application.get('/api/matches/:id/leaderboard', optionalAuth, async (request, response) => {
    requireStore();
    const board = await store.getLeaderboard(request.params.id, request.user?.id);
    if (!board) throw new HttpError(404, 'Match not found');
    // `me` depends on the token, so a shared cache must not keep the answer.
    response.set('Cache-Control', 'no-store').json(board);
  });

  application.get('/api/matches/:id/predictions', requireAuth, async (request, response) => {
    requireStore();
    const match = await store.getMatch(request.params.id);
    if (!match) throw new HttpError(404, 'Match not found');
    const predictions = await store.listPredictions(match.id, request.user.id);
    response.set('Cache-Control', 'no-store').json({ predictions });
  });

  application.post('/api/matches/:id/predictions', requireAuth, async (request, response) => {
    requireStore();
    const match = await store.getMatch(request.params.id);
    if (!match) {
      throw new HttpError(404, 'Match not found');
    }
    const input = validatePredictionInput(request.body, match.oversPerInnings);
    const { prediction, rejected } = await store.createPrediction({
      ...input,
      userId: request.user.id,
      matchId: match.id,
    });
    if (rejected === 'no-user') {
      throw accountGone();
    }
    if (rejected) {
      throw new HttpError(409, PREDICTION_CONFLICTS[rejected]);
    }
    response.status(201).json({ prediction });
  });

  application.get('/api/matches/:id/chat', async (request, response) => {
    requireStore();
    const match = await store.getMatch(request.params.id);
    if (!match) throw new HttpError(404, 'Match not found');
    const messages = await store.listChatMessages(match.id);
    response.set('Cache-Control', 'no-store').json({ messages });
  });

  // The order of the checks is part of the contract.
  application.post('/api/matches/:id/chat', requireAuth, async (request, response) => {
    requireStore();
    const match = await store.getMatch(request.params.id);
    if (!match) throw new HttpError(404, 'Match not found');
    const { text } = validateChatInput(request.body);
    await takeChatTurn(request.user.id, response);
    if (await isAbusive(text)) {
      throw new HttpError(422, 'This message looks abusive and was not sent');
    }
    const message = await store.addChatMessage({
      matchId: match.id,
      userId: request.user.id,
      text,
    });
    if (!message) throw accountGone();
    broadcastChat(match.id, message);
    response.status(201).json({ message });
  });

  application.post('/api/matches/:id/ask', async (request, response) => {
    requireStore();
    const match = await store.getMatch(request.params.id);
    if (!match) throw new HttpError(404, 'Match not found');
    const { question } = validateAskInput(request.body);
    const choice = await chooseIntent(question, match, request, response);
    // Read after the AI has answered, so that the facts are the latest ones.
    const snapshot = await store.getScorecardSnapshot(match.id);
    response.json({ answer: answerFrom(snapshot, choice, logger) });
  });

  application.get('/api/push/key', (request, response) => {
    response.set('Cache-Control', 'no-store').json({ publicKey: pushPublicKey });
  });

  // An endpoint is a secret, so it is sent in a body and never in a URL, which is logged.
  application.post('/api/matches/:id/push/lookup', requireAuth, async (request, response) => {
    const match = await pushMatch(request.params.id);
    const { endpoint } = validatePushEndpoint(request.body, pushHosts);
    const preferences = await store.getPushPreferences(request.user.id, match.id, endpoint);
    response.set('Cache-Control', 'no-store').json({ preferences });
  });

  application.put('/api/matches/:id/push', requireAuth, async (request, response) => {
    const match = await pushMatch(request.params.id);
    const input = validatePushInput(request.body, match, pushHosts);
    const preferences = await store.savePushSubscription({
      ...input,
      userId: request.user.id,
      matchId: match.id,
    });
    if (!preferences) throw accountGone();
    response.json({ preferences });
  });

  application.delete('/api/matches/:id/push', requireAuth, async (request, response) => {
    const match = await pushMatch(request.params.id);
    const { endpoint } = validatePushEndpoint(request.body, pushHosts);
    const removed = await store.deletePushSubscription(request.user.id, match.id, endpoint);
    response.json({ removed });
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
      const action = request.body === undefined ? 'status' : request.body?.action;
      if (!['status', 'step', 'pause', 'resume', 'restart'].includes(action)) {
        throw new HttpError(400, 'Expected action status, step, pause, resume or restart');
      }
      const simulator = getSimulator(match.id);
      if (!simulator) throw new HttpError(503, 'No simulator configured for this match');
      try {
        const result = await simulator.control(action);
        response.json({ action, requestedBy: request.user.id, ...result });
      } catch (error) {
        if (error instanceof SimulatorConflict) throw new HttpError(409, error.message);
        throw error;
      }
    },
  );

  application.get('/api/ai/usage', requireAuth, requireRole('admin'), async (request, response) => {
    requireStore();
    const providers = ai ? await ai.status() : [];
    const usage = (await store.listAiUsage()).map((row) => ({
      ...row,
      costUsd: estimateCostUsd(row.model, row.inputTokens, row.outputTokens),
    }));
    response.set('Cache-Control', 'no-store').json({ providers, usage });
  });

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
