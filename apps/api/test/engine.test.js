import test from 'node:test';
import assert from 'node:assert/strict';
import { applyDelivery } from '../src/engine.js';

const start = Object.freeze({
  teamBatting: 'Mumbai Indians',
  teamBowling: 'Royal Challengers Bengaluru',
  currentGame: 4,
  currentInnings: 1,
  oversPerInnings: 2,
  maxWickets: 10,
  legalBalls: 0,
  runs: 0,
  wickets: 0,
  target: null,
  strikerIndex: 0,
  nonStrikerIndex: 1,
  nextBatterIndex: 2,
  bowlerIndex: 0,
});
const legal = (totalRuns) => ({ kind: 'legal', totalRuns, batterRuns: totalRuns, wicket: false });
const wicket = Object.freeze({ ...legal(0), wicket: true, dismissalKind: 'caught' });
const wide = { ...legal(0), kind: 'wide', totalRuns: 1 };
const lineup = (m) => [m.strikerIndex, m.nonStrikerIndex, m.nextBatterIndex];

test('pure transitions keep both openers through singles and replace only the dismissed striker', () => {
  const single = Object.freeze(legal(1));
  const first = applyDelivery(start, single);
  assert.deepEqual(first, applyDelivery(start, single));
  assert.deepEqual(lineup(first.nextMatch), [1, 0, 2]);
  assert.deepEqual(lineup(applyDelivery(first.nextMatch, single).nextMatch), [0, 1, 2]);
  const out = applyDelivery(first.nextMatch, wicket);
  assert.equal(out.ball.dismissedBatterId, 'mm-2');
  assert.deepEqual(lineup(out.nextMatch), [2, 0, 3]);
  assert.equal(applyDelivery(out.nextMatch, legal(2)).ball.batterId, 'mm-3');
});

test('last legal ball changes ends after runs or replacement, extras do not finish an over', () => {
  const five = { ...start, legalBalls: 5 };
  for (const [outcome, expected] of [
    [legal(0), [1, 0, 2]],
    [legal(3), [0, 1, 2]],
    [wicket, [1, 2, 3]],
  ]) {
    const { nextMatch } = applyDelivery(five, outcome);
    assert.deepEqual(lineup(nextMatch), expected);
    assert.equal(nextMatch.bowlerIndex, 1);
  }
  for (const extra of [
    wide,
    { ...wide, totalRuns: 2 },
    { ...legal(1), kind: 'no-ball', totalRuns: 2 },
  ]) {
    const { nextMatch } = applyDelivery(five, extra);
    assert.equal(nextMatch.legalBalls, 5);
    assert.equal(nextMatch.strikerIndex, extra.totalRuns - 1);
    assert.equal(nextMatch.bowlerIndex, 0);
  }
  assert.throws(() => applyDelivery(start, { ...wide, wicket: true }), TypeError);
  assert.throws(() => applyDelivery(start, { ...wide, batterRuns: 1 }), TypeError);
});

test('all out never wraps the lineup and resets the chase with fresh openers', () => {
  let match = start;
  const dismissed = new Set();
  for (let i = 0; i < 10; i++) {
    const step = applyDelivery(match, wicket);
    dismissed.add(step.ball.dismissedBatterId);
    assert.equal(step.result, null);
    match = step.nextMatch;
  }
  assert.equal(dismissed.size, 10);
  assert.equal(match.currentInnings, 2);
  assert.equal(match.target, 1);
  assert.deepEqual(lineup(match), [0, 1, 2]);
  assert.equal(match.bowlerIndex, 0);
  assert.equal(applyDelivery(match, wide).ball.batterId, 'bb-1');
});

test('winning extra, successful defence, tie and boundary retain the finished game score', () => {
  const chase = applyDelivery({ ...start, runs: 15, legalBalls: 11 }, legal(0)).nextMatch;
  for (const [runs, delivery, outcome, margin, winner] of [
    [15, wide, 'wickets', 9, start.teamBowling],
    [11, legal(6), 'wickets', 9, start.teamBowling],
    [12, wicket, 'runs', 3, start.teamBatting],
    [14, legal(1), 'tie', 0, null],
  ]) {
    const { result, nextMatch } = applyDelivery(
      {
        ...chase,
        runs,
        wickets: 1,
        strikerIndex: 2,
        nextBatterIndex: 3,
        legalBalls: delivery === wide ? 2 : 11,
      },
      delivery,
    );
    assert.deepEqual(result, {
      gameNumber: 4,
      firstTeam: start.teamBatting,
      firstRuns: 15,
      secondTeam: start.teamBowling,
      secondRuns: runs + delivery.totalRuns,
      winner,
      outcome,
      margin,
    });
    assert.deepEqual(nextMatch, { ...start, currentGame: 5, legacyDismissals: [] });
  }
});

test('mid-innings upgrades skip players dismissed out of order by the old simulator', () => {
  const { nextMatch } = applyDelivery({ ...start, wickets: 1, legacyDismissals: [3] }, wicket);
  assert.deepEqual(lineup(nextMatch), [2, 1, 4]);
});
