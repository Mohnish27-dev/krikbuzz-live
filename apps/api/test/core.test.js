import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { app } from '../src/app.js';
import { scoreInnings } from '../src/score.js';

test('GET /api/health matches the contract', async (t) => {
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/health`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { status: 'ok' });
});

const ball = (totalRuns, kind = 'legal', wicket = false) => ({ totalRuns, kind, wicket });

test('empty innings has no rate yet', () => {
  assert.deepEqual(scoreInnings([]), {
    runs: 0,
    wickets: 0,
    legalBalls: 0,
    overs: '0.0',
    runRate: null,
  });
});

test('wide before the first legal ball', () => {
  assert.deepEqual(scoreInnings([ball(1, 'wide')]), {
    runs: 1,
    wickets: 0,
    legalBalls: 0,
    overs: '0.0',
    runRate: null,
  });
});

test('eight deliveries can make a six-ball over', () => {
  const over = [
    ball(1, 'wide'),
    ball(4),
    ball(0),
    ball(3, 'no-ball'),
    ball(1),
    ball(0, 'legal', true),
    ball(2),
    ball(1),
  ];
  assert.equal(scoreInnings(over.slice(0, 7)).overs, '0.5');
  assert.deepEqual(scoreInnings(over), {
    runs: 12,
    wickets: 1,
    legalBalls: 6,
    overs: '1.0',
    runRate: 12,
  });
});

test('ninth delivery worth six legal runs extends into the second over', () => {
  const innings = [
    ball(1, 'wide'),
    ball(4),
    ball(0),
    ball(3, 'no-ball'),
    ball(1),
    ball(0, 'legal', true),
    ball(2),
    ball(1),
    ball(6),
  ];
  assert.deepEqual(scoreInnings(innings), {
    runs: 18,
    wickets: 1,
    legalBalls: 7,
    overs: '1.1',
    runRate: 108 / 7,
  });
});

test('run rate uses legal balls, even in a partial over', () => {
  const eight = Array.from({ length: 8 }, () => ball(1));
  assert.equal(scoreInnings(eight).overs, '1.2');
  assert.equal(scoreInnings(eight).runRate, 6);
});

test('malformed deliveries fail visibly', () => {
  for (const invalid of [
    ball(-1),
    ball(0, 'wide'),
    ball(2, 'typo'),
    ball('4'),
    ball(0, 'legal', 'false'),
  ]) {
    assert.throws(() => scoreInnings([invalid]), TypeError);
  }
});
