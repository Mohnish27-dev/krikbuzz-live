import fs from 'node:fs';
import path from 'node:path';
import express from 'express';

function parseSinceQuery(raw) {
  if (raw === undefined || raw === '') return 0;
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) return null;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

export function createApp({ store = null, staticDir = null } = {}) {
  const application = express();

  application.get('/api/health', (request, response) => {
    response.json({ status: 'ok' });
  });

  function requireStore(response) {
    if (!store) {
      response.status(503).json({ error: 'Database is not configured' });
      return false;
    }
    return true;
  }

  application.get('/api/matches', async (request, response) => {
    if (!requireStore(response)) return;
    const matches = await store.listMatches();
    response.json({ matches });
  });

  application.get('/api/matches/:id', async (request, response) => {
    if (!requireStore(response)) return;
    const match = await store.getMatch(request.params.id);
    if (!match) {
      response.status(404).json({ error: 'Match not found' });
      return;
    }
    response.json({ match });
  });

  application.get('/api/matches/:id/balls', async (request, response) => {
    if (!requireStore(response)) return;
    const since = parseSinceQuery(request.query.since);
    if (since === null) {
      response.status(400).json({ error: 'Query parameter "since" must be a non-negative integer' });
      return;
    }

    const result = await store.getBallsSince(request.params.id, since);
    if (!result) {
      response.status(404).json({ error: 'Match not found' });
      return;
    }
    response.json({ balls: result.balls });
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

  application.use((error, request, response, next) => {
    console.error('Unhandled API error:', error);
    if (response.headersSent) {
      next(error);
      return;
    }
    response.status(500).json({ error: 'Internal server error' });
  });

  return application;
}

export const app = createApp();
