import test from 'node:test';
import assert from 'node:assert/strict';
import { applyDelivery } from '../src/engine.js';
import { computeScorecard } from '../src/scorecard.js';

const start = Object.freeze({
  id: 'demo',
  teamBatting: 'Mumbai Indians',
  teamBowling: 'Royal Challengers Bengaluru',
  currentGame: 2,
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
const legal = (batterRuns) => ({ kind: 'legal', batterRuns, totalRuns: batterRuns, wicket: false });
const wide = { ...legal(0), kind: 'wide', totalRuns: 1 };
const noBall = (runs) => ({ ...legal(runs), kind: 'no-ball', totalRuns: runs + 1 });
const wicket = { ...legal(0), wicket: true, dismissalKind: 'caught' };

function play(outcomes, initial = start) {
  let match = initial;
  const balls = outcomes.map((outcome, i) => {
    const { ball, nextMatch } = applyDelivery(match, outcome);
    match = { ...nextMatch, id: initial.id };
    return Object.freeze({ ...ball, matchId: match.id, seq: 101 + i });
  });
  return { match: Object.freeze(match), balls: Object.freeze(balls) };
}

test('empty innings and illegal deliveries have well-defined rates', () => {
  const empty = computeScorecard(start, []);
  assert.equal(empty.runRate, null);
  assert.equal(empty.requiredRunRate, null);
  assert.equal(empty.remainingBalls, 12);
  assert.deepEqual(
    empty.batters.map((b) => b.id),
    ['mm-1', 'mm-2'],
  );
  assert.deepEqual(empty.recentSix, []);
  const { match, balls } = play([wide, noBall(4)]);
  const card = computeScorecard(match, balls);
  assert.equal(card.runRate, null);
  assert.equal(card.bowlers[0].economy, null);
  assert.equal(card.batters[0].strikeRate, 400);
  assert.equal(card.batters[1].strikeRate, null);
  assert.deepEqual(card.partnership, { runs: 6, balls: 0 });
  assert.deepEqual(card.recentSix, ['Wd', 'Nb+4']);
});

test('ordered replay keeps player figures, wickets and partnerships consistent without mutation', () => {
  const { match, balls } = play([
    legal(4),
    wide,
    noBall(2),
    wicket,
    legal(0),
    legal(6),
    legal(0),
    wicket,
    wide,
    noBall(2),
    legal(1),
  ]);
  const input = Object.freeze([...balls].reverse());
  const card = computeScorecard(match, input);
  assert.deepEqual(card, computeScorecard(match, balls));
  assert.equal(card.runRate, (19 * 6) / 7);
  assert.equal(card.remainingBalls, 5);
  assert.deepEqual(card.extras, { total: 4, wides: 2, noBalls: 2, other: 0 });
  assert.deepEqual(card.boundaries, { fours: 1, sixes: 1, total: 2 });
  assert.deepEqual(card.partnership, { runs: 5, balls: 1 });
  assert.deepEqual(card.recentSix, ['6', '0', 'W', 'Wd', 'Nb+2', '1']);
  assert.deepEqual(card.batters[0], {
    id: 'mm-1',
    name: 'R. Sharma',
    runs: 6,
    balls: 3,
    fours: 1,
    sixes: 0,
    strikeRate: 200,
    out: true,
    dismissal: { kind: 'caught', bowlerId: 'bb-11', bowlerName: 'L. Ferguson', seq: 104 },
  });
  assert.equal(card.batters.find((b) => b.id === 'mm-2').out, false);
  assert.deepEqual(card.bowlers[0], {
    id: 'bb-11',
    name: 'L. Ferguson',
    runsConceded: 14,
    legalBalls: 6,
    overs: '1.0',
    wickets: 2,
    economy: 14,
  });
  assert.equal(card.bowlers[1].economy, 30);
  assert.deepEqual(
    card.fallOfWickets.map((w) => [
      w.wicket,
      w.score,
      w.overs,
      w.dismissedBatterId,
      w.dismissalKind,
      w.bowlerId,
      w.seq,
    ]),
    [
      [1, 8, '0.2', 'mm-1', 'caught', 'bb-11', 104],
      [2, 14, '1.0', 'mm-3', 'caught', 'bb-11', 108],
    ],
  );
});

test('innings transition preserves first innings and isolates chase from unrelated games', () => {
  const { match, balls } = play([legal(6), wicket, legal(1)], { ...start, maxWickets: 1 });
  const card = computeScorecard(match, [
    ...balls,
    { ...balls[2], gameNumber: 1 },
    { ...balls[2], matchId: 'other' },
  ]);
  assert.equal(card.previousInnings.runs, 6);
  assert.deepEqual(
    card.previousInnings.batters.map((b) => [b.id, b.balls]),
    [
      ['mm-1', 2],
      ['mm-2', 0],
    ],
  );
  assert.equal(card.previousInnings.fallOfWickets.length, 1);
  assert.equal(card.previousInnings.requiredRunRate, null);
  assert.equal(card.target, 7);
  assert.equal(card.requiredRunRate, 36 / 11);
  assert.deepEqual(card.recentSix, ['1']);
  assert.deepEqual(card.fallOfWickets, []);
});

test('required rate handles missing targets, successful chases and exhausted limits', () => {
  const chase = { ...start, currentInnings: 2, target: 10, oversPerInnings: 1 };
  const balls = Array.from({ length: 7 }, (_, i) => ({
    ...legal(1),
    seq: i + 1,
    innings: 2,
    batterId: 'a',
    bowlerId: 'b',
  }));
  const rate = (target, count) =>
    computeScorecard({ ...chase, target }, balls.slice(0, count)).requiredRunRate;
  assert.equal(rate(null, 1), null);
  assert.equal(rate(10, 0), 10);
  assert.equal(rate(10, 6), null);
  assert.equal(rate(6, 6), 0);
  assert.equal(rate(1, 2), 0);
  assert.equal(computeScorecard(chase, balls).remainingBalls, 0);
});

test('legal extras stay separate from bowling figures and invalid splits fail', () => {
  const { match, balls } = play([{ ...legal(0), totalRuns: 4 }]);
  const card = computeScorecard(match, balls);
  assert.equal(card.extras.other, 4);
  assert.equal(card.bowlers[0].runsConceded, 0);
  assert.equal(card.boundaries.total, 0);
  assert.throws(() => computeScorecard(match, [{ ...balls[0], batterRuns: 5 }]), TypeError);
});
