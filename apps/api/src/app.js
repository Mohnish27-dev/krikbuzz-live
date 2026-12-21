import express from 'express';

export const app = express();

app.get('/api/health', (request, response) => {
  response.json({ status: 'ok' });
});
